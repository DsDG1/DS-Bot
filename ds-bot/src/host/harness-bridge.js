// L3 Bot <-> DeepSeek Harness Bridge.
// Unifies managed Harness projects (/workspace/projects/* backed by DSH
// ctx.workspaceRegistry), Bot/Group project assignments, sandbox metadata,
// Harness session inspection (L2), and sandboxed coding task dispatch (L3).
//
// Zero static imports of sibling stateful host modules to keep the host
// dependency graph acyclic.
import { execFile as execFileCb } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { mkdir as mkdirAsync, chmod as chmodAsync } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  clipText as clip,
  createWriteQueue,
  isPrivateBot,
  readJsonSync,
  writeJsonAtomic,
} from './local-store.js'

const execFile = promisify(execFileCb)
const output = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] }

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,47}$/
const MAX_TASKS = 100
const MAX_SESSION_ITEMS = 40
const DEFAULT_ROUTES_FILE = '/sandbox-router/routes.json'
const DEFAULT_TASK_TIMEOUT_SEC = 120
const MAX_TASK_TIMEOUT_SEC = 300
const MIN_TASK_TIMEOUT_SEC = 15
const MAX_PROMPT_CHARS = 8_000

const badRequest = (message, code = 'bot/invalid') => Object.assign(new Error(message), { code })
const notFound = (message, code = 'bot/not-found') => Object.assign(new Error(message), { code })
const forbidden = (message, code = 'bot/refused') => Object.assign(new Error(message), { code })
const makeTaskId = () => `htask-${randomUUID().replace(/-/g, '').slice(0, 12)}`

function isWithinDir(target, root) {
  if (!target || !root) return false
  if (target === root) return true
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`
  return target.startsWith(prefix)
}

function slugifyName(name) {
  const cleaned = String(name ?? '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return cleaned
}

function uniqueStrings(list) {
  if (!Array.isArray(list)) return []
  const seen = new Set()
  const out = []
  for (const raw of list) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

function createRoutesMetaFallback(routesFile = DEFAULT_ROUTES_FILE) {
  let lastMtimeMs = -1
  let cached = []
  return {
    listRoutes() {
      try {
        const info = statSync(routesFile)
        if (info.mtimeMs !== lastMtimeMs) {
          const parsed = JSON.parse(readFileSync(routesFile, 'utf8'))
          const raw = Array.isArray(parsed?.routes) ? parsed.routes : []
          cached = raw
            .filter(r => r && typeof r.name === 'string' && typeof r.root === 'string' && typeof r.host === 'string' && r.port)
            .map(r => ({
              name: r.name,
              root: resolve(r.root),
              host: r.host,
              port: Number(r.port),
            }))
            .sort((a, b) => b.root.length - a.root.length)
          lastMtimeMs = info.mtimeMs
        }
      } catch {
        // routes.json absent (e.g. unit tests or non-Docker host)
      }
      return cached.map(r => ({ ...r }))
    },
    matchRoute(targetPath) {
      if (!targetPath) return undefined
      const norm = resolve(String(targetPath))
      return this.listRoutes().find(route => isWithinDir(norm, route.root))
    },
  }
}

function extractTextFromContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const part of content) {
    if (!part || typeof part !== 'object') continue
    if (part.type === 'text' && typeof part.text === 'string') parts.push(part.text)
    else if (part.type === 'tool_use' || part.type === 'tool-call') {
      parts.push(`[tool: ${part.name ?? 'unknown'}]`)
    } else if (part.type === 'tool_result' || part.type === 'tool-result') {
      parts.push(`[tool_result: ${clip(typeof part.content === 'string' ? part.content : JSON.stringify(part.content ?? ''), 240)}]`)
    }
  }
  return parts.join('\n').trim()
}

function formatSandboxInfo(route) {
  if (!route) return null
  return {
    name: route.name,
    host: route.host,
    root: route.root,
    dedicated: route.name !== 'harness' && route.name !== 'bot',
  }
}

export function harnessBridgeRoutes(rt) {
  return {
    'harness-projects-status': {
      readOnly: true,
      handler: async () => {
        await rt.load()
        await rt.projectsReady?.()
        return rt.harnessProjectsStatusView()
      },
    },
    'harness-project-create': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        await rt.projectsReady?.()
        return rt.createHarnessProject({
          name: body.name,
          slug: body.slug,
          vision: body.vision,
          riskPolicy: body.riskPolicy,
        }, { isHostUi: true })
      },
    },
    'harness-assign': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        await rt.projectsReady?.()
        const targetType = body.targetType === 'room' ? 'room' : 'bot'
        const targetId = String(body.targetId ?? '').trim()
        const projectIds = Array.isArray(body.projectIds) ? body.projectIds : (body.projectId ? [String(body.projectId)] : [])
        const mode = body.mode === 'add' || body.mode === 'remove' ? body.mode : 'replace'
        return rt.assignHarnessProjects({ targetType, targetId, projectIds, mode }, { isHostUi: true })
      },
    },
    'harness-tasks': {
      readOnly: true,
      handler: async ({ body }) => {
        await rt.load()
        return { tasks: await rt.harnessTasksList({ projectId: body?.projectId, isHostUi: true }) }
      },
    },
    'harness-task-cancel': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load()
        return rt.cancelHarnessTask(String(body.taskId ?? ''), { isHostUi: true })
      },
    },
  }
}

export function install(rt) {
  const { ctx } = rt
  const tasksPath = join(rt.home, 'harness-tasks.json')
  const writeQueue = createWriteQueue()
  const fallbackRoutes = createRoutesMetaFallback(rt.config?.routesFile ?? DEFAULT_ROUTES_FILE)
  const liveWaiters = new Map() // taskId -> { resolve, timer }
  const taskRuntime = new Map() // taskId -> { sessionId, lastAssistantText }
  const sessionToTaskId = new Map()
  const liveAgents = new Map() // sessionId -> agent
  const rootDisposers = new Map() // sessionId -> Array<() => void>

  const stored = readJsonSync(tasksPath, null)
  let tasks = Array.isArray(stored?.tasks) ? stored.tasks.slice(-MAX_TASKS) : []

  const persistTasks = () => writeQueue(async () => {
    tasks = tasks.slice(-MAX_TASKS)
    await writeJsonAtomic(tasksPath, rt.home, { version: 1, tasks, updatedAt: Date.now() })
  })

  const redact = (text) => {
    const raw = String(text ?? '')
    return typeof rt.redactSecrets === 'function' ? rt.redactSecrets(raw) : raw
  }

  const requireProjectAssignApproval = () => rt.state?.prefs?.requireProjectAssignApproval !== false

  const sandboxMeta = () => ctx.get?.('containerSandboxMeta') ?? ctx.containerSandboxMeta ?? fallbackRoutes

  const sandboxInfoForPath = (dir) => {
    if (!dir) return null
    try {
      const hit = sandboxMeta().matchRoute?.(dir)
      return formatSandboxInfo(hit)
    } catch {
      return null
    }
  }

  const allProjects = () => (typeof rt.projectsList === 'function' ? rt.projectsList() : [])

  const resolveProject = (ref) => {
    const query = String(ref ?? '').trim()
    if (!query) return undefined
    const list = allProjects()
    return list.find(p => p.id === query)
      ?? list.find(p => p.name.toLowerCase() === query.toLowerCase())
      ?? list.find(p => p.rootDir === query)
  }

  const projectById = (id) => {
    if (!id) return undefined
    return (typeof rt.projectGet === 'function' ? rt.projectGet(id) : undefined)
      ?? allProjects().find(p => p.id === id)
  }

  const assignedProjectIdsOf = ({ botId, roomId } = {}) => {
    const valid = new Set(allProjects().map(p => p.id))
    const rawIds = []
    const room = roomId ? rt.roomOf?.(roomId) : undefined
    if (room && Array.isArray(room.assignedProjects)) rawIds.push(...room.assignedProjects)
    const bot = botId ? rt.botOf?.(botId) : undefined
    if (bot && Array.isArray(bot.assignedProjects)) rawIds.push(...bot.assignedProjects)
    // Also honor legacy workDir/extraDirs that match a registered Harness project root exactly
    // (avoid escalating subfolder access into full parent project write access).
    const registeredProjects = allProjects()
    for (const dir of [room?.workDir, ...(room?.extraDirs ?? []), bot?.workDir, ...(bot?.extraDirs ?? [])]) {
      if (!dir) continue
      const resolvedDir = resolve(dir)
      const match = registeredProjects.find(p => p.rootDir && resolve(p.rootDir) === resolvedDir)
      if (match?.id) rawIds.push(match.id)
    }
    return uniqueStrings(rawIds).filter(id => valid.has(id))
  }

  const assignedProjectsOf = (scope = {}) => (
    assignedProjectIdsOf(scope).map(id => projectById(id)).filter(Boolean)
  )

  const canAccessHarnessProject = (callerBotId, projectId, { roomId, isHostUi = false } = {}) => {
    if (!projectId) return false
    if (isHostUi === true) return true
    if (callerBotId === undefined) return false // Fail closed on unresolved tool callers
    const bot = rt.botOf?.(callerBotId)
    if (!bot) return false
    if (isPrivateBot(bot)) return false
    if (rt.isMain?.(callerBotId) === true) return true
    return assignedProjectIdsOf({ botId: callerBotId, roomId }).includes(projectId)
  }

  const assignedProjectsPromptBlock = (sessionId) => {
    const botId = rt.selfOf?.(sessionId)
    const bot = rt.botOf?.(botId)
    if (!bot || isPrivateBot(bot) || rt.isMain?.(botId) === true) return ''
    const roomId = rt.groupOwners?.get?.(sessionId)?.roomId ?? rt.taskOwners?.get?.(sessionId)?.roomId
    const projects = assignedProjectsOf({ botId, roomId })
    if (projects.length === 0) return ''
    const lines = [
      '<assigned_harness_projects>',
      'You are assigned to manage the following DeepSeek Harness project(s). You may inspect their sessions/status with inspect_harness_project / read_harness_session and dispatch sandboxed coding tasks with run_harness_task:',
      ...projects.map(p => `- ${p.name} (id: ${p.id}, folder: ${p.rootDir})`),
      'You cannot switch to or access unassigned Harness projects.',
      '</assigned_harness_projects>',
    ]
    return lines.join('\n')
  }

  const projectAssignmentsOf = (projectId) => {
    const bots = []
    for (const bot of Object.values(rt.state?.bots ?? {})) {
      if (isPrivateBot(bot)) continue
      if (Array.isArray(bot.assignedProjects) && bot.assignedProjects.includes(projectId)) {
        bots.push({ id: bot.id, name: bot.name, main: rt.isMain?.(bot.id) === true })
      }
    }
    const rooms = []
    for (const room of Object.values(rt.state?.rooms ?? {})) {
      if (Array.isArray(room.assignedProjects) && room.assignedProjects.includes(projectId)) {
        rooms.push({ id: room.id, name: room.name })
      }
    }
    return { bots, rooms }
  }

  const harnessProjectsStatusView = () => {
    const projects = allProjects().map(project => ({
      ...project,
      sandbox: sandboxInfoForPath(project.rootDir),
      assigned: projectAssignmentsOf(project.id),
    }))
    const bots = Object.values(rt.state?.bots ?? {})
      .filter(b => !isPrivateBot(b))
      .map(b => ({
        id: b.id,
        name: b.name,
        main: rt.isMain?.(b.id) === true,
        assignedProjects: uniqueStrings(b.assignedProjects ?? []),
      }))
    const rooms = Object.values(rt.state?.rooms ?? {})
      .filter(r => !r.archivedAt)
      .map(r => ({
        id: r.id,
        name: r.name,
        assignedProjects: uniqueStrings(r.assignedProjects ?? []),
      }))
    return {
      projectsRoot: rt.projectsRoot?.() ?? '/workspace/projects',
      requireProjectAssignApproval: requireProjectAssignApproval(),
      projects,
      bots,
      rooms,
      tasks: tasks.slice(-20).reverse(),
    }
  }

  const requestGateApproval = async (exec, { kind, reasonEn, reasonZh, evidence }) => {
    if (!requireProjectAssignApproval()) return
    if (typeof rt.requestActionApproval !== 'function' || !exec?.agent) {
      throw forbidden('Approval is required for this action, but no approval channel is available.')
    }
    const outcome = await rt.requestActionApproval({
      agent: exec.agent,
      toolName: exec.name,
      ...(exec.callId !== undefined ? { callId: exec.callId } : {}),
      reason: reasonEn,
      displayReason: { en: reasonEn, zh: reasonZh },
      ...(exec.signal ? { signal: exec.signal } : {}),
    }, { kind, ...evidence }, { directLocal: true })
    if (outcome !== 'allowed-once') {
      throw forbidden(outcome === 'cancelled'
        ? 'The approval was cancelled, so nothing changed.'
        : 'The user did not approve this Harness action, so nothing changed.')
    }
  }

  const ensureProjectDir = async (dir) => {
    await mkdirAsync(dir, { recursive: true })
    await chmodAsync(dir, 0o2775).catch(() => {})
  }

  async function createHarnessProject({ name, slug, vision, riskPolicy } = {}, { actorId, exec, isHostUi = false } = {}) {
    if (!isHostUi) {
      if (!actorId || rt.isMain?.(actorId) !== true) {
        throw forbidden('Only the user or a Main Bot can create Harness projects.')
      }
    }
    const cleanName = String(name ?? slug ?? '').trim()
    if (!cleanName) throw badRequest('Provide a project name or slug.')
    const cleanSlug = String(slug ?? slugifyName(cleanName)).trim().toLowerCase()
    if (!SLUG_RE.test(cleanSlug)) {
      throw badRequest(`Invalid project slug "${cleanSlug}". Use lowercase letters, digits, and hyphens (max 48 chars).`)
    }
    const rootBase = resolve(rt.projectsRoot?.() ?? '/workspace/projects')
    const targetDir = resolve(join(rootBase, cleanSlug))
    if (!isWithinDir(targetDir, rootBase) || targetDir === rootBase) {
      throw badRequest('Project directory must be a direct subfolder inside the Harness projects root.')
    }
    if (!isHostUi) {
      await requestGateApproval(exec, {
        kind: 'harness-project-create',
        reasonEn: `Create Harness project "${cleanName}" at ${targetDir}?`,
        reasonZh: `允许创建 Harness 项目「${cleanName}」（路径：${targetDir}）吗？`,
        evidence: { slug: cleanSlug, name: cleanName, path: targetDir },
      })
    }
    await ensureProjectDir(targetDir)
    const created = await rt.projectCreate({
      name: cleanName,
      rootDir: targetDir,
      vision,
      riskPolicy,
    })
    return {
      project: created.project,
      sandbox: sandboxInfoForPath(created.project.rootDir),
      projects: created.projects,
    }
  }

  async function assignHarnessProjects({ targetType = 'bot', targetId, projectIds = [], mode = 'replace' } = {}, { actorId, exec, isHostUi = false } = {}) {
    if (!isHostUi) {
      if (!actorId || rt.isMain?.(actorId) !== true) {
        throw forbidden('Only the user or a Main Bot can assign Harness projects.')
      }
    }
    const isRoom = targetType === 'room'
    const target = isRoom
      ? (rt.roomOf?.(targetId) ?? rt.findRooms?.(targetId)?.[0])
      : (rt.botOf?.(targetId) ?? rt.findBot?.(targetId))
    if (!target) throw notFound(`${isRoom ? 'Group' : 'Bot'} not found: ${targetId}`)
    if (!isRoom && isPrivateBot(target)) {
      throw forbidden(`Private Bot "${target.name}" cannot be assigned shared Harness projects.`)
    }

    const resolvedProjects = []
    for (const ref of uniqueStrings(projectIds)) {
      const proj = resolveProject(ref)
      if (!proj) throw notFound(`Harness project not found: ${ref}`)
      resolvedProjects.push(proj)
    }
    const existingIds = uniqueStrings(target.assignedProjects ?? [])
    let nextIds
    if (mode === 'add') {
      nextIds = uniqueStrings([...existingIds, ...resolvedProjects.map(p => p.id)])
    } else if (mode === 'remove') {
      const removing = new Set(resolvedProjects.map(p => p.id))
      nextIds = existingIds.filter(id => !removing.has(id))
    } else {
      nextIds = uniqueStrings(resolvedProjects.map(p => p.id))
    }
    const nextProjects = nextIds.map(id => projectById(id)).filter(Boolean)
    const nextWorkDir = nextProjects[0]?.rootDir ?? ''
    const nextExtraDirs = nextProjects.slice(1).map(p => p.rootDir)

    if (!isHostUi) {
      const label = nextProjects.length > 0
        ? nextProjects.map(p => `${p.name} (${p.rootDir})`).join(', ')
        : 'none (returns to /workspace/bot)'
      const labelZh = nextProjects.length > 0
        ? nextProjects.map(p => `${p.name}（${p.rootDir}）`).join('、')
        : '无（退回 /workspace/bot）'
      await requestGateApproval(exec, {
        kind: 'harness-project-assign',
        reasonEn: `Assign Harness project(s) [${label}] to ${isRoom ? 'group' : 'Bot'} "${target.name}"?`,
        reasonZh: `允许将 Harness 项目 [${labelZh}] 分配给${isRoom ? '群聊' : 'Bot'}「${target.name}」吗？`,
        evidence: { targetType, targetId: target.id, targetName: target.name, projectIds: nextIds },
      })
    }

    const effectiveActorId = isHostUi ? undefined : actorId
    if (isRoom) {
      await rt.updateRoom(target.id, {
        assignedProjects: nextIds,
        workDir: nextWorkDir,
        extraDirs: nextExtraDirs,
      }, effectiveActorId)
    } else {
      await rt.updateBot(target.id, {
        assignedProjects: nextIds,
        workDir: nextWorkDir,
        extraDirs: nextExtraDirs,
      }, effectiveActorId, exec?.agent?.id)
    }
    syncHarnessWritableRoots()

    return {
      targetType,
      targetId: target.id,
      targetName: target.name,
      assignedProjects: nextProjects.map(p => ({ id: p.id, name: p.name, rootDir: p.rootDir, sandbox: sandboxInfoForPath(p.rootDir) })),
      workDir: nextWorkDir || (rt.teamFolder?.() ?? '/workspace/bot'),
      extraDirs: nextExtraDirs,
    }
  }

  async function pruneDeletedHarnessProject(projectId) {
    if (!projectId) return
    let changed = false
    for (const bot of Object.values(rt.state?.bots ?? {})) {
      if (!Array.isArray(bot.assignedProjects) || !bot.assignedProjects.includes(projectId)) continue
      const nextIds = bot.assignedProjects.filter(id => id !== projectId)
      const nextProjects = nextIds.map(id => projectById(id)).filter(Boolean)
      await rt.updateBot(bot.id, {
        assignedProjects: nextIds,
        workDir: nextProjects[0]?.rootDir ?? '',
        extraDirs: nextProjects.slice(1).map(p => p.rootDir),
      }).catch(err => rt.warn?.('ds-bot: prune project from bot %s failed: %s', bot.name, err?.message ?? err))
      changed = true
    }
    for (const room of Object.values(rt.state?.rooms ?? {})) {
      if (!Array.isArray(room.assignedProjects) || !room.assignedProjects.includes(projectId)) continue
      const nextIds = room.assignedProjects.filter(id => id !== projectId)
      const nextProjects = nextIds.map(id => projectById(id)).filter(Boolean)
      await rt.updateRoom(room.id, {
        assignedProjects: nextIds,
        workDir: nextProjects[0]?.rootDir ?? '',
        extraDirs: nextProjects.slice(1).map(p => p.rootDir),
      }).catch(err => rt.warn?.('ds-bot: prune project from room %s failed: %s', room.name, err?.message ?? err))
      changed = true
    }
    if (changed) syncHarnessWritableRoots()
    return changed
  }

  const disposeWritableRoots = (sessionId) => {
    const prev = rootDisposers.get(sessionId)
    if (!prev) return
    rootDisposers.delete(sessionId)
    for (const dispose of prev) {
      try { dispose?.() } catch { /* already disposed */ }
    }
  }

  const syncSessionWritableRoots = (agent) => {
    const session = agent?.session
    const sessionId = session?.id ?? agent?.id
    if (!session || !sessionId) return
    disposeWritableRoots(sessionId)
    const sandboxPolicy = agent?.ctx?.get?.('sandboxPolicy') ?? ctx.get?.('sandboxPolicy')
    if (typeof sandboxPolicy?.registerWritableRoot !== 'function') return
    const botId = rt.selfOf?.(sessionId)
    const roomId = rt.groupOwners?.get?.(sessionId)?.roomId ?? rt.taskOwners?.get?.(sessionId)?.roomId
    const extras = [
      ...(rt.extraDirsOfSession?.(sessionId) ?? []),
      ...assignedProjectsOf({ botId, roomId }).map(p => p.rootDir),
    ]
    const primaryCwd = session.header?.cwd ? resolve(session.header.cwd) : ''
    const uniqueDirs = uniqueStrings(extras)
      .map(d => resolve(d))
      .filter(d => d !== primaryCwd)
    const deduped = uniqueStrings(uniqueDirs)
    if (deduped.length === 0) return
    const disposers = []
    for (const dir of deduped) {
      try {
        const dispose = sandboxPolicy.registerWritableRoot(session, dir)
        if (typeof dispose === 'function') disposers.push(dispose)
      } catch (err) {
        rt.warn?.('ds-bot: registerWritableRoot failed for %s: %s', dir, err?.message ?? err)
      }
    }
    if (disposers.length > 0) rootDisposers.set(sessionId, disposers)
  }

  const syncHarnessWritableRoots = () => {
    for (const agent of liveAgents.values()) syncSessionWritableRoots(agent)
  }

  ctx.on?.('agent/created', ({ agent } = {}) => {
    const sessionId = agent?.session?.id ?? agent?.id
    if (!sessionId) return
    liveAgents.set(sessionId, agent)
    syncSessionWritableRoots(agent)
  })

  ctx.on?.('agent/disposed', ({ agent } = {}) => {
    const sessionId = agent?.session?.id ?? agent?.id
    if (!sessionId) return
    liveAgents.delete(sessionId)
    disposeWritableRoots(sessionId)
  })

  ctx.effect?.(() => () => {
    for (const sid of rootDisposers.keys()) disposeWritableRoots(sid)
    liveAgents.clear()
    taskRuntime.clear()
    sessionToTaskId.clear()
    for (const waiter of liveWaiters.values()) {
      clearTimeout(waiter.timer)
      try { waiter.resolve({ status: 'interrupted', error: 'Plugin shutting down.' }) } catch {}
    }
    liveWaiters.clear()
  }, 'ds-bot: harness-bridge')

  const isForeignBotSession = (sessionId) => {
    if (rt.botOf?.(sessionId)) return true
    if (rt.roomOf?.(sessionId)) return true
    if (rt.groupOwners?.has?.(sessionId)) return true
    if (rt.taskOwners?.has?.(sessionId)) return true
    return false
  }

  const runGitRead = async (rootDir, args) => {
    const sandbox = ctx.get?.('sandbox')
    let program = 'git'
    let execArgs = args
    if (sandbox && typeof sandbox.confine === 'function') {
      try {
        const confined = await sandbox.confine(['git', ...args], { mode: 'read-only', workspaceRoot: rootDir })
        if (Array.isArray(confined?.argv) && confined.argv.length > 0) {
          program = confined.argv[0]
          execArgs = confined.argv.slice(1)
        }
      } catch {
        // fallback if sandbox unavailable in unit test
      }
    }
    try {
      const { stdout } = await execFile(program, execArgs, {
        cwd: rootDir,
        timeout: 8_000,
        maxBuffer: 128 * 1024,
        windowsHide: true,
      })
      return clip(String(stdout ?? '').trim(), 2_000)
    } catch {
      return null
    }
  }

  async function inspectHarnessProject(projectRef, { callerBotId, roomId, isHostUi = false } = {}) {
    const project = resolveProject(projectRef)
    if (!project) throw notFound(`Harness project not found: ${projectRef}`)
    if (!canAccessHarnessProject(callerBotId, project.id, { roomId, isHostUi })) {
      throw forbidden(`You do not have access to Harness project "${project.name}".`)
    }
    const workspace = ctx.workspaceRegistry?.get?.(project.id)
    const archivedSet = new Set(ctx.workspaceRegistry?.archivedSessionIds ?? [])
    const rawIds = Array.isArray(workspace?.sessionIds) ? workspace.sessionIds : []
    const sessions = []
    for (const sid of rawIds.slice(-30)) {
      if (isForeignBotSession(sid)) continue
      let title = sid
      let updatedAt = null
      try {
        const header = await rt.readSessionHeader?.(sid)
        if (header?.title) title = header.title
        if (header?.updatedAt) updatedAt = header.updatedAt
      } catch {
        // optional
      }
      sessions.push({
        sessionId: sid,
        title: redact(title),
        archived: archivedSet.has(sid),
        updatedAt,
        fromTask: tasks.find(t => t.sessionId === sid)?.taskId ?? null,
      })
    }
    const [gitStatus, gitLog] = await Promise.all([
      runGitRead(project.rootDir, ['status', '--short', '--branch']),
      runGitRead(project.rootDir, ['log', '-n', '5', '--oneline']),
    ])
    return {
      project,
      sandbox: sandboxInfoForPath(project.rootDir),
      assigned: projectAssignmentsOf(project.id),
      sessions: sessions.reverse(),
      git: {
        status: gitStatus ?? '(not a git repository or unavailable)',
        recentCommits: gitLog ?? '(no commits)',
      },
      recentTasks: tasks.filter(t => t.projectId === project.id).slice(-10).reverse(),
    }
  }

  async function readHarnessSession(projectRef, sessionId, { callerBotId, roomId, limit = 12, isHostUi = false } = {}) {
    const project = resolveProject(projectRef)
    if (!project) throw notFound(`Harness project not found: ${projectRef}`)
    if (!canAccessHarnessProject(callerBotId, project.id, { roomId, isHostUi })) {
      throw forbidden(`You do not have access to Harness project "${project.name}".`)
    }
    const sid = String(sessionId ?? '').trim()
    if (!sid) throw badRequest('Provide a sessionId.')
    const workspace = ctx.workspaceRegistry?.get?.(project.id)
    const wsSessions = Array.isArray(workspace?.sessionIds) ? workspace.sessionIds : []
    if (!wsSessions.includes(sid) && !tasks.some(t => t.projectId === project.id && t.sessionId === sid)) {
      throw forbidden(`Session "${sid}" does not belong to Harness project "${project.name}".`)
    }
    if (isForeignBotSession(sid)) {
      throw forbidden(`Session "${sid}" is a Bot conversation and cannot be read through read_harness_session.`)
    }
    const maxItems = Math.max(1, Math.min(Number(limit) || 12, MAX_SESSION_ITEMS))
    let messages = []
    if (typeof ctx.sessionController?.page === 'function') {
      try {
        const page = await ctx.sessionController.page({
          address: { kind: 'session', sessionId: sid },
          maxMessages: maxItems,
        }, new AbortController().signal)
        const records = Array.isArray(page?.records)
          ? page.records
          : (Array.isArray(page?.events) ? page.events.map(e => ({ event: e })) : [])
        for (const rec of records) {
          const ev = rec?.event ?? rec
          if (!ev || typeof ev !== 'object') continue
          let role
          let text = ''
          if (ev.type === 'user/message') {
            role = 'user'
            text = extractTextFromContent(ev.data?.content ?? ev.data?.message?.content ?? ev.content ?? '')
          } else if (ev.type === 'assistant/message') {
            role = 'assistant'
            text = extractTextFromContent(ev.data?.message?.content ?? ev.data?.content ?? ev.content ?? '')
          } else if (ev.type === 'tool/call') {
            role = 'tool_call'
            text = `[tool: ${ev.data?.name ?? 'unknown'}] ${clip(ev.data?.arguments ?? '', 240)}`
          } else if (ev.type === 'tool/result') {
            role = 'tool_result'
            text = extractTextFromContent(ev.data?.content ?? ev.data?.result ?? '')
          } else if (ev.type === 'message' || ev.type === 'user' || ev.type === 'assistant' || ev.role) {
            role = ev.role ?? ev.data?.role ?? ev.type
            text = extractTextFromContent(ev.content ?? ev.data?.message?.content ?? ev.data?.content ?? ev.text ?? '')
          }
          if (role && text) messages.push({ role, text: redact(clip(text, 1_000)) })
        }
      } catch (err) {
        rt.warn?.('ds-bot: readHarnessSession page failed: %s', err?.message ?? err)
      }
    }
    if (messages.length === 0 && typeof rt.observeSession === 'function') {
      try {
        const observed = await rt.observeSession(sid, obs => obs?.messages ?? obs?.events ?? [])
        for (const ev of (Array.isArray(observed) ? observed : []).slice(-maxItems)) {
          const text = extractTextFromContent(ev?.content ?? ev?.data?.content ?? ev?.text ?? '')
          if (text) messages.push({ role: ev?.role ?? ev?.type ?? 'event', text: redact(clip(text, 1_000)) })
        }
      } catch {
        // ignore
      }
    }
    return {
      projectId: project.id,
      projectName: project.name,
      sessionId: sid,
      messages: messages.slice(-maxItems),
    }
  }

  const settleTask = async (taskId, { status, summary, error, changedFiles } = {}) => {
    const task = tasks.find(t => t.taskId === taskId)
    if (!task || task.status !== 'running') return task
    task.status = status
    task.finishedAt = Date.now()
    if (summary !== undefined) task.summary = redact(clip(summary, 4_000))
    if (error !== undefined) task.error = redact(clip(String(error), 1_000))
    if (Array.isArray(changedFiles)) task.changedFiles = changedFiles.slice(0, 50)
    await persistTasks()

    const waiter = liveWaiters.get(taskId)
    taskRuntime.delete(taskId)
    sessionToTaskId.delete(task.sessionId)
    if (waiter) {
      clearTimeout(waiter.timer)
      liveWaiters.delete(taskId)
      waiter.resolve(task)
    } else if (task.notifyOnDone && task.requestedByBotId) {
      // Async completion wakeup: notify calling Bot concisely without crashing.
      const msg = [
        `[Harness Task ${task.taskId} ${task.status}]`,
        `Project: ${task.projectName} (${task.sessionId})`,
        task.summary ? `Summary: ${clip(task.summary, 1_500)}` : '',
        task.error ? `Error: ${task.error}` : '',
        task.changedFiles?.length ? `Changed files: ${task.changedFiles.join(', ')}` : '',
      ].filter(Boolean).join('\n')
      void rt.sendUser?.({
        sessionId: task.requestedByBotId,
        content: [{ type: 'text', text: msg }],
        mode: 'queue',
        requestId: randomUUID(),
      })?.catch?.(() => {})
    }
    return task
  }

  ctx.on?.('session/event', (session, event) => {
    const sid = session?.id
    if (!sid) return
    const taskId = sessionToTaskId.get(sid)
    if (!taskId) return
    const runtime = taskRuntime.get(taskId)
    if (event?.type === 'assistant/message') {
      const txt = extractTextFromContent(event?.data?.message?.content ?? event?.data?.content ?? event?.data?.text)
      if (txt && runtime) runtime.lastAssistantText = txt
    } else if (event?.type === 'message/complete' || (event?.type === 'message' && event?.data?.role === 'assistant')) {
      const txt = extractTextFromContent(event?.data?.message?.content ?? event?.data?.content ?? event?.data?.text)
      if (txt && runtime) runtime.lastAssistantText = txt
    }
    if (event?.type === 'session/error') {
      void settleTask(taskId, {
        status: 'failed',
        error: event?.data?.message ?? event?.data?.error ?? 'Harness session error',
        summary: runtime?.lastAssistantText,
      })
    } else if (event?.type === 'turn/end') {
      const task = tasks.find(t => t.taskId === taskId)
      const lastText = runtime?.lastAssistantText
      const isErr = event?.data?.reason === 'error'
      void (async () => {
        const changes = task?.projectRootDir
          ? await runGitRead(task.projectRootDir, ['status', '--short'])
          : null
        const changedFiles = changes
          ? changes.split('\n').map(l => l.trim()).filter(Boolean)
          : []
        await settleTask(taskId, {
          status: isErr ? 'failed' : 'done',
          summary: lastText || (isErr ? 'Harness turn ended with error.' : 'Completed turn.'),
          changedFiles,
        })
      })()
    }
  })

  async function runHarnessTask({
    project: projectRef,
    prompt,
    title,
    sessionId: existingSessionId,
    wait = true,
    timeoutSec = DEFAULT_TASK_TIMEOUT_SEC,
  } = {}, { callerBotId, roomId, exec, isHostUi = false } = {}) {
    const project = resolveProject(projectRef)
    if (!project) throw notFound(`Harness project not found: ${projectRef}`)
    if (!canAccessHarnessProject(callerBotId, project.id, { roomId, isHostUi })) {
      throw forbidden(`You do not have access to Harness project "${project.name}".`)
    }
    const promptText = clip(String(prompt ?? '').trim(), MAX_PROMPT_CHARS)
    if (!promptText) throw badRequest('Provide a coding task prompt for DeepSeek Harness.')

    if (!isHostUi) {
      await requestGateApproval(exec, {
        kind: 'harness-task-run',
        reasonEn: `Dispatch coding task to DeepSeek Harness in project "${project.name}"? Task: ${clip(promptText, 180)}`,
        reasonZh: `允许向项目「${project.name}」的 DeepSeek Harness 派发编程任务吗？任务：${clip(promptText, 180)}`,
        evidence: { projectId: project.id, projectName: project.name, prompt: clip(promptText, 500) },
      })
    }

    if (typeof ctx.sessionController?.create !== 'function' || typeof ctx.sessionController?.prompt !== 'function') {
      throw badRequest('DeepSeek Harness sessionController is unavailable.', 'bot/unavailable')
    }

    let sessionId = typeof existingSessionId === 'string' && existingSessionId.trim() !== ''
      ? existingSessionId.trim()
      : undefined

    if (sessionId) {
      const ws = ctx.workspaceRegistry?.get?.(project.id)
      const wsSessions = Array.isArray(ws?.sessionIds) ? ws.sessionIds : []
      if (!wsSessions.includes(sessionId)) {
        throw forbidden(`Session "${sessionId}" does not belong to project "${project.name}".`)
      }
      if (isForeignBotSession(sessionId)) {
        throw forbidden(`Session "${sessionId}" belongs to a Bot and cannot receive Harness tasks.`)
      }
      if (sessionToTaskId.has(sessionId)) {
        throw badRequest(`Harness session "${sessionId}" already has a running task. Wait for it to finish or start a new session.`, 'bot/busy')
      }
    } else {
      const created = await ctx.sessionController.create({ workspaceId: project.id })
      sessionId = created?.sessionId
      if (!sessionId) throw new Error('Failed to create DeepSeek Harness session.')
      // Adopt into DSH Agent if one exists so the user can observe/intervene in the sidebar.
      const dshAgent = Object.values(rt.state?.agents ?? {})[0]
      if (dshAgent && typeof rt.adoptAgentSession === 'function') {
        await rt.adoptAgentSession(dshAgent.id, sessionId).catch(() => {})
      }
    }

    // Lock the Harness coding session to container-sandbox (never danger-full-access).
    const allowUnsandboxed = rt.config?.allowUnsandboxedHarnessTask === true
    const permService = ctx.get?.('permissionPresets')
    let pinned = false
    if (permService && typeof rt.resolveAgent === 'function') {
      try {
        const agent = await rt.resolveAgent(sessionId)
        if (agent?.status === 'running' && existingSessionId) {
          throw badRequest(`Harness session "${sessionId}" is currently busy with another turn.`, 'bot/busy')
        }
        const opts = permService.catalog?.()?.options ?? []
        if (opts.some(o => o.value === 'container-sandbox')) {
          permService.set(agent.session, 'container-sandbox')
          pinned = true
        }
      } catch (err) {
        if (err?.code === 'bot/busy') throw err
        rt.warn?.('ds-bot: could not pin container-sandbox on Harness session %s: %s', sessionId, err?.message ?? err)
      }
    }
    if (!pinned && !allowUnsandboxed) {
      throw badRequest('Could not lock Harness session to container-sandbox (fail-closed).', 'bot/unavailable')
    }

    const taskId = makeTaskId()
    const task = {
      taskId,
      projectId: project.id,
      projectName: project.name,
      projectRootDir: project.rootDir,
      workspaceId: project.id,
      sessionId,
      requestedByBotId: callerBotId ?? null,
      title: clip(String(title ?? promptText).trim(), 80),
      prompt: promptText,
      status: 'running',
      notifyOnDone: wait === false,
      createdAt: Date.now(),
      finishedAt: null,
      summary: '',
      changedFiles: [],
      error: null,
    }
    tasks.push(task)
    await persistTasks()

    taskRuntime.set(taskId, { sessionId, lastAssistantText: '' })
    sessionToTaskId.set(sessionId, taskId)

    const clampedSec = Math.max(MIN_TASK_TIMEOUT_SEC, Math.min(Number(timeoutSec) || DEFAULT_TASK_TIMEOUT_SEC, MAX_TASK_TIMEOUT_SEC))
    let settlePromise
    let removeAbortListener
    if (wait !== false) {
      const waiterObj = { resolve: () => {}, timer: null }
      settlePromise = new Promise((resolveDone) => {
        waiterObj.resolve = (value) => {
          removeAbortListener?.()
          resolveDone(value)
        }
        waiterObj.timer = setTimeout(() => {
          if (liveWaiters.has(taskId)) {
            // Keep taskRuntime & sessionToTaskId intact so completion still notifies the caller.
            liveWaiters.delete(taskId)
            removeAbortListener?.()
            task.notifyOnDone = true
            void persistTasks()
            resolveDone({ ...task, timedOutWaiting: true })
          }
        }, clampedSec * 1000)
        waiterObj.timer.unref?.()
        if (exec?.signal) {
          const onAbort = () => {
            if (liveWaiters.has(taskId)) {
              clearTimeout(waiterObj.timer)
              liveWaiters.delete(taskId)
              task.notifyOnDone = true
              void persistTasks()
              resolveDone({ ...task, abortedWaiting: true })
            }
          }
          if (exec.signal.aborted) onAbort()
          else {
            exec.signal.addEventListener('abort', onAbort, { once: true })
            removeAbortListener = () => exec.signal.removeEventListener('abort', onAbort)
          }
        }
      })
      liveWaiters.set(taskId, waiterObj)
    }

    try {
      await ctx.sessionController.prompt({
        sessionId,
        requestId: randomUUID(),
        mode: 'queue',
        content: [{ type: 'text', text: promptText }],
      }, exec?.signal ?? new AbortController().signal)
    } catch (err) {
      await settleTask(taskId, { status: 'failed', error: err?.message ?? String(err) })
      throw err
    }

    if (wait === false) {
      return {
        taskId,
        status: 'running',
        projectId: project.id,
        projectName: project.name,
        sessionId,
        sandbox: sandboxInfoForPath(project.rootDir),
        message: 'Dispatched asynchronously to DeepSeek Harness. Use harness_task_status to inspect or cancel.',
      }
    }

    const done = await settlePromise
    return {
      taskId: done.taskId,
      status: done.status,
      projectId: done.projectId,
      projectName: done.projectName,
      sessionId: done.sessionId,
      sandbox: sandboxInfoForPath(project.rootDir),
      summary: done.summary ?? '',
      changedFiles: done.changedFiles ?? [],
      ...(done.error ? { error: done.error } : {}),
      ...(done.timedOutWaiting ? { message: `Still running after ${clampedSec}s; use harness_task_status to check or cancel.` } : {}),
    }
  }

  async function cancelHarnessTask(taskId, { callerBotId, roomId, isHostUi = false } = {}) {
    const task = tasks.find(t => t.taskId === taskId)
    if (!task) throw notFound(`Harness task not found: ${taskId}`)
    if (!canAccessHarnessProject(callerBotId, task.projectId, { roomId, isHostUi })) {
      throw forbidden('You do not have access to this Harness task.')
    }
    if (task.status === 'running') {
      try {
        await ctx.sessionController?.cancel?.({ sessionId: task.sessionId })
      } catch (err) {
        rt.warn?.('ds-bot: cancelHarnessTask failed: %s', err?.message ?? err)
      }
      await settleTask(task.taskId, { status: 'cancelled', summary: 'Cancelled.' })
    }
    return task
  }

  async function harnessTasksList({ projectId, callerBotId, roomId, isHostUi = false } = {}) {
    return tasks
      .filter((t) => {
        if (projectId && t.projectId !== projectId) return false
        return canAccessHarnessProject(callerBotId, t.projectId, { roomId, isHostUi })
      })
      .slice(-30)
      .reverse()
  }

  const callerContext = (exec) => {
    const callerBotId = rt.selfOf?.(exec?.agent?.id)
    const roomId = rt.groupOwners?.get?.(exec?.agent?.id)?.roomId ?? rt.taskOwners?.get?.(exec?.agent?.id)?.roomId
    return { callerBotId, roomId, isHostUi: false }
  }

  // --- Register Bot Tools ---

  rt.teamTools.push(defineTool({
    name: 'list_harness_projects',
    description: 'List DeepSeek Harness coding projects under /workspace/projects. Main Bot sees all projects and assignments; Worker Bots see only their assigned projects.',
    parameters: {},
    output,
    async execute(_args, exec) {
      await rt.load()
      await rt.projectsReady?.()
      const { callerBotId, roomId } = callerContext(exec)
      const isMain = rt.isMain?.(callerBotId) === true
      const list = isMain
        ? allProjects()
        : assignedProjectsOf({ botId: callerBotId, roomId })
      const enriched = list.map(p => ({
        id: p.id,
        name: p.name,
        rootDir: p.rootDir,
        vision: p.vision,
        sandbox: sandboxInfoForPath(p.rootDir),
        ...(isMain ? { assigned: projectAssignmentsOf(p.id) } : {}),
      }))
      return JSON.stringify({
        projectsRoot: rt.projectsRoot?.() ?? '/workspace/projects',
        requireApproval: requireProjectAssignApproval(),
        projects: enriched,
      }, null, 2)
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'create_harness_project',
    description: 'Main Bot only. Create a new DeepSeek Harness project directory under /workspace/projects/<slug> and register it as a DSH workspace. Requests user approval when enabled.',
    parameters: {
      name: { type: 'string', required: true, description: 'Human-readable project name' },
      slug: { type: 'string', description: 'Optional lowercase folder slug (e.g. "my-app")' },
      vision: { type: 'string', description: 'Optional short project goal/vision' },
      risk_policy: { type: 'string', enum: ['low-auto', 'balanced', 'strict'], description: 'Optional risk policy' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      await rt.projectsReady?.()
      const { callerBotId } = callerContext(exec)
      try {
        const res = await createHarnessProject({
          name: args.name,
          slug: args.slug,
          vision: args.vision,
          riskPolicy: args.risk_policy,
        }, { actorId: callerBotId, exec })
        return JSON.stringify(res, null, 2)
      } catch (err) {
        return `Could not create Harness project: ${err.message}`
      }
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'assign_harness_project',
    description: 'Main Bot only. Assign, add, or remove DeepSeek Harness project(s) for a Bot or group chat. Automatically updates workDir/extraDirs and sandbox authorized roots. Requests user approval when enabled.',
    parameters: {
      target_type: { type: 'string', enum: ['bot', 'room'], description: 'Whether to assign to a Bot or group chat (default: "bot")' },
      target: { type: 'string', required: true, description: 'Exact Bot name/id or group chat name/id' },
      projects: { type: 'array', required: true, items: { type: 'string' }, description: 'Harness project names or IDs' },
      mode: { type: 'string', enum: ['replace', 'add', 'remove'], description: 'How to update assigned projects (default: "replace")' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      await rt.projectsReady?.()
      const { callerBotId } = callerContext(exec)
      try {
        const res = await assignHarnessProjects({
          targetType: args.target_type === 'room' ? 'room' : 'bot',
          targetId: args.target,
          projectIds: args.projects,
          mode: args.mode ?? 'replace',
        }, { actorId: callerBotId, exec })
        return JSON.stringify(res, null, 2)
      } catch (err) {
        return `Could not assign Harness project: ${err.message}`
      }
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'inspect_harness_project',
    description: 'Inspect a DeepSeek Harness project you have access to: sandbox route, assigned Bots/groups, DSH Harness coding sessions, and git status/recent commits.',
    parameters: {
      project: { type: 'string', required: true, description: 'Harness project name or ID' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      await rt.projectsReady?.()
      const { callerBotId, roomId } = callerContext(exec)
      try {
        return JSON.stringify(await inspectHarnessProject(args.project, { callerBotId, roomId }), null, 2)
      } catch (err) {
        return `Could not inspect Harness project: ${err.message}`
      }
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'read_harness_session',
    description: 'Read recent messages and tool summaries from a DeepSeek Harness coding session belonging to a project you have access to.',
    parameters: {
      project: { type: 'string', required: true, description: 'Harness project name or ID' },
      session_id: { type: 'string', required: true, description: 'DSH Harness sessionId from inspect_harness_project' },
      limit: { type: 'number', description: 'Number of recent entries to read (1-40, default 12)' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      await rt.projectsReady?.()
      const { callerBotId, roomId } = callerContext(exec)
      try {
        return JSON.stringify(await readHarnessSession(args.project, args.session_id, { callerBotId, roomId, limit: args.limit }), null, 2)
      } catch (err) {
        return `Could not read Harness session: ${err.message}`
      }
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'run_harness_task',
    description: 'Dispatch a coding task to a sandboxed DeepSeek Harness session in an authorized project. Requests user approval when enabled. Always pinned to container-sandbox.',
    parameters: {
      project: { type: 'string', required: true, description: 'Harness project name or ID' },
      prompt: { type: 'string', required: true, description: 'Clear coding instruction for DeepSeek Harness' },
      title: { type: 'string', description: 'Optional short task title' },
      session_id: { type: 'string', description: 'Optional existing Harness sessionId to continue' },
      wait: { type: 'boolean', description: 'Wait for completion up to timeout_sec (default true); false runs asynchronously' },
      timeout_sec: { type: 'number', description: 'Max seconds to wait when wait=true (15-300, default 120)' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      await rt.projectsReady?.()
      const { callerBotId, roomId } = callerContext(exec)
      try {
        const res = await runHarnessTask({
          project: args.project,
          prompt: args.prompt,
          title: args.title,
          sessionId: args.session_id,
          wait: args.wait !== false,
          timeoutSec: args.timeout_sec,
        }, { callerBotId, roomId, exec })
        return JSON.stringify(res, null, 2)
      } catch (err) {
        return `Could not run Harness task: ${err.message}`
      }
    },
  }))

  rt.teamTools.push(defineTool({
    name: 'harness_task_status',
    description: 'List, inspect, or cancel DeepSeek Harness coding tasks dispatched by Bots.',
    parameters: {
      action: { type: 'string', enum: ['list', 'get', 'cancel'], description: 'Action to perform (default: "list")' },
      task_id: { type: 'string', description: 'Required for "get" or "cancel"' },
      project: { type: 'string', description: 'Optional project name or ID filter for "list"' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      await rt.projectsReady?.()
      const { callerBotId, roomId } = callerContext(exec)
      const action = args.action ?? 'list'
      try {
        if (action === 'cancel') {
          return JSON.stringify(await cancelHarnessTask(String(args.task_id ?? ''), { callerBotId, roomId }), null, 2)
        }
        if (action === 'get') {
          const all = await harnessTasksList({ callerBotId, roomId })
          const hit = all.find(t => t.taskId === String(args.task_id ?? ''))
          if (!hit) return `Harness task not found: ${args.task_id}`
          return JSON.stringify(hit, null, 2)
        }
        const project = args.project ? resolveProject(args.project) : undefined
        return JSON.stringify({ tasks: await harnessTasksList({ projectId: project?.id, callerBotId, roomId }) }, null, 2)
      } catch (err) {
        return `Harness task error: ${err.message}`
      }
    },
  }))

  Object.assign(rt, {
    requireProjectAssignApproval,
    sandboxInfoForPath,
    assignedProjectIdsOf,
    assignedProjectsOf,
    canAccessHarnessProject,
    assignedProjectsPromptBlock,
    syncHarnessWritableRoots,
    harnessProjectsStatusView,
    createHarnessProject,
    assignHarnessProjects,
    pruneDeletedHarnessProject,
    inspectHarnessProject,
    readHarnessSession,
    runHarnessTask,
    cancelHarnessTask,
    harnessTasksList,
  })
}

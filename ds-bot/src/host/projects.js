// Project registry unified with DeepSeek Harness workspaces.
// DS Bot derives each project's id/name/folder from ctx.workspaceRegistry and keeps
// only the extra metadata (vision, riskPolicy) under <home>/projects/index.json.
// Never writes files inside any project's source repository directory.
import { readFile, readdir, realpath, rename, stat } from 'node:fs/promises'
import { basename, join, resolve, sep } from 'node:path'
import {
  clipText as clip,
  createWriteQueue,
  isPrivateBot,
  readJson,
  readJsonSync,
  writeJsonAtomic,
  writeTextAtomic,
} from './local-store.js'

const RISK_POLICIES = new Set(['low-auto', 'balanced', 'strict'])
const MAX_NAME_CHARS = 80
const MAX_VISION_CHARS = 500
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{1,63}$/
const SCOPED_META = 2
const badRequest = (message, code = 'bot/invalid') => Object.assign(new Error(message), { code })
const notFound = (message, code = 'bot/not-found') => Object.assign(new Error(message), { code })

function normalizeDir(raw) {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 4096 || trimmed.includes('\0')) return undefined
  return resolve(trimmed)
}

function isWithinDir(target, root) {
  if (!target || !root) return false
  if (target === root) return true
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`
  return target.startsWith(prefix)
}

function normalizeMetaEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return undefined
  return {
    vision: clip(entry.vision ?? '', MAX_VISION_CHARS),
    riskPolicy: RISK_POLICIES.has(entry.riskPolicy) ? entry.riskPolicy : 'balanced',
    updatedAt: Number.isFinite(entry.updatedAt) ? entry.updatedAt : Date.now(),
  }
}

function normalizeMetaMap(value) {
  const out = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out
  for (const [id, entry] of Object.entries(value)) {
    if (!SAFE_ID.test(id)) continue
    const normalized = normalizeMetaEntry(entry)
    if (normalized) out[id] = normalized
  }
  return out
}

function rewriteId(value, aliases) {
  if (typeof value !== 'string') return value
  return aliases.get(value) ?? value
}

function rewriteScopeKey(value, aliases) {
  if (typeof value !== 'string' || !value.startsWith('project:')) return value
  const old = value.slice('project:'.length)
  const next = aliases.get(old)
  return next ? `project:${next}` : value
}

function rewriteScope(scope, aliases) {
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) return scope
  let changed = false
  const next = { ...scope }
  if (next.projectId !== undefined) {
    const id = rewriteId(next.projectId, aliases)
    if (id !== next.projectId) {
      next.projectId = id
      changed = true
    }
  }
  if (next.scopeKey !== undefined) {
    const key = rewriteScopeKey(next.scopeKey, aliases)
    if (key !== next.scopeKey) {
      next.scopeKey = key
      changed = true
    }
  }
  return changed ? next : scope
}

// One-time migration for project data written before DSH workspaces became the
// source of truth: project ids were local `proj-*` tokens, so every reference in
// Wiki, Proactive and Envisager files has to move to the workspace id.
async function migrateReferences(rt, aliases) {
  if (!aliases || aliases.size === 0) return
  const home = rt.home
  const warn = (message, error) => rt.warn?.(`ds-bot: ${message}: %s`, error?.message ?? error)

  const wikiRoot = join(home, 'wiki')
  const wikiProjectsDir = join(wikiRoot, 'projects')
  for (const [oldId, newId] of aliases) {
    if (!SAFE_ID.test(oldId) || !SAFE_ID.test(newId) || oldId === newId) continue
    const oldDir = join(wikiProjectsDir, oldId)
    const newDir = join(wikiProjectsDir, newId)
    try {
      const info = await stat(oldDir)
      if (!info.isDirectory()) continue
      const targetExists = await stat(newDir).then(() => true, () => false)
      if (targetExists) {
        warn(`both legacy and current Wiki folders exist for project ${newId}`)
        continue
      }
      await rename(oldDir, newDir)
    } catch (error) {
      if (error?.code !== 'ENOENT') warn('moving legacy Wiki folder failed', error)
    }
  }

  const negativePath = join(wikiRoot, 'negative.json')
  const negative = await readJson(negativePath, null)
  if (Array.isArray(negative?.items)) {
    let changed = false
    const seen = new Set()
    const items = []
    for (const item of negative.items) {
      if (!item || typeof item !== 'object') continue
      const scopeKey = rewriteScopeKey(item.scopeKey || 'global', aliases)
      const nextItem = scopeKey === (item.scopeKey || 'global') ? item : { ...item, scopeKey }
      if (nextItem !== item) changed = true
      const dedupeKey = `${scopeKey}::${String(nextItem.label ?? '').toLowerCase()}`
      if (seen.has(dedupeKey)) {
        changed = true
        continue
      }
      seen.add(dedupeKey)
      items.push(nextItem)
    }
    if (changed) await writeJsonAtomic(negativePath, wikiRoot, { ...negative, items })
  }

  const proposalsPath = join(wikiRoot, 'proposals.json')
  const proposals = await readJson(proposalsPath, null)
  if (Array.isArray(proposals?.items)) {
    let changed = false
    const items = proposals.items.map((item) => {
      if (!item || typeof item !== 'object') return item
      const projectId = rewriteId(item.projectId, aliases)
      if (projectId === item.projectId) return item
      changed = true
      return { ...item, projectId }
    })
    if (changed) await writeJsonAtomic(proposalsPath, wikiRoot, { ...proposals, items })
  }

  const journalPath = join(wikiRoot, 'journal.jsonl')
  let journalRaw = ''
  try {
    journalRaw = await readFile(journalPath, 'utf8')
  } catch {
    journalRaw = ''
  }
  if (journalRaw.trim() !== '') {
    let changed = false
    const lines = journalRaw.split('\n').filter(line => line.trim() !== '')
    const nextLines = lines.map((line) => {
      try {
        const entry = JSON.parse(line)
        if (!entry || typeof entry !== 'object') return line
        const projectId = rewriteId(entry.projectId, aliases)
        if (projectId === entry.projectId) return line
        changed = true
        return JSON.stringify({ ...entry, projectId })
      } catch {
        return line
      }
    })
    if (changed) await writeTextAtomic(journalPath, wikiRoot, `${nextLines.join('\n')}\n`)
  }

  const proactiveRoot = join(home, 'proactive')
  const configPath = join(proactiveRoot, 'config.json')
  const config = await readJson(configPath, null)
  if (config?.inspectionsByProject && typeof config.inspectionsByProject === 'object' && !Array.isArray(config.inspectionsByProject)) {
    let changed = false
    const next = {}
    for (const [oldKey, value] of Object.entries(config.inspectionsByProject)) {
      const newKey = rewriteId(oldKey, aliases)
      if (newKey !== oldKey) changed = true
      if (Object.hasOwn(next, newKey)) {
        next[newKey] = { ...value, ...next[newKey] }
        changed = true
      } else {
        next[newKey] = value
      }
    }
    if (changed) await writeJsonAtomic(configPath, proactiveRoot, { ...config, inspectionsByProject: next })
  }

  const findingsPath = join(proactiveRoot, 'findings.json')
  const findings = await readJson(findingsPath, null)
  if (Array.isArray(findings?.items)) {
    let changed = false
    const items = findings.items.map((item) => {
      if (!item || typeof item !== 'object') return item
      const projectId = rewriteId(item.projectId, aliases)
      if (projectId === item.projectId) return item
      changed = true
      return { ...item, projectId }
    })
    if (changed) await writeJsonAtomic(findingsPath, proactiveRoot, { ...findings, items })
  }

  const idlePath = join(proactiveRoot, 'idle-pool.json')
  const idle = await readJson(idlePath, null)
  if (Array.isArray(idle?.tasks)) {
    let changed = false
    const tasks = idle.tasks.map((task) => {
      if (!task || typeof task !== 'object') return task
      const projectId = task.projectId === undefined ? undefined : rewriteId(task.projectId, aliases)
      if (projectId === task.projectId) return task
      changed = true
      return { ...task, projectId }
    })
    if (changed) await writeJsonAtomic(idlePath, proactiveRoot, { ...idle, tasks })
  }

  const envisagerRoot = join(home, 'envisager')
  const exclusionsPath = join(envisagerRoot, 'exclusions.json')
  const exclusions = await readJson(exclusionsPath, null)
  if (Array.isArray(exclusions?.items)) {
    let changed = false
    const items = exclusions.items.map((item) => {
      if (!item || typeof item !== 'object') return item
      const scopeKey = rewriteScopeKey(item.scopeKey, aliases)
      if (scopeKey === item.scopeKey) return item
      changed = true
      return { ...item, scopeKey }
    })
    if (changed) await writeJsonAtomic(exclusionsPath, envisagerRoot, { ...exclusions, items })
  }

  const treesDir = join(envisagerRoot, 'trees')
  let treeNames = []
  try {
    const dir = await stat(treesDir)
    if (dir.isDirectory()) treeNames = (await readdir(treesDir)).filter(name => name.endsWith('.json'))
  } catch {
    treeNames = []
  }
  for (const name of treeNames) {
    const treePath = join(treesDir, name)
    const tree = await readJson(treePath, null)
    if (!tree || typeof tree !== 'object') continue
    const scope = rewriteScope(tree.scope, aliases)
    if (scope !== tree.scope) await writeJsonAtomic(treePath, treesDir, { ...tree, scope })
  }

  const indexData = await readJson(join(envisagerRoot, 'index.json'), null)
  if (Array.isArray(indexData?.trees)) {
    let changed = false
    const trees = indexData.trees.map((entry) => {
      if (!entry || typeof entry !== 'object') return entry
      const scope = rewriteScope(entry.scope, aliases)
      if (scope === entry.scope) return entry
      changed = true
      return { ...entry, scope }
    })
    if (changed) await writeJsonAtomic(join(envisagerRoot, 'index.json'), envisagerRoot, { ...indexData, trees })
  }

  // Migrate managed OpenWiki directory and openwiki-config.json keys.
  const owManagedRoot = join(wikiRoot, 'openwiki')
  for (const [oldId, newId] of aliases) {
    if (!SAFE_ID.test(oldId) || !SAFE_ID.test(newId)) continue
    const oldDir = join(owManagedRoot, oldId)
    const newDir = join(owManagedRoot, newId)
    try {
      const oldStat = await stat(oldDir)
      if (oldStat.isDirectory() && !(await stat(newDir).catch(() => undefined))) {
        await rename(oldDir, newDir)
      }
    } catch { /* absent */ }
  }
  const owCfgPath = join(wikiRoot, 'openwiki-config.json')
  const owCfg = await readJson(owCfgPath, null)
  if (owCfg && typeof owCfg === 'object' && !Array.isArray(owCfg)) {
    let changed = false
    const nextCfg = {}
    for (const [key, val] of Object.entries(owCfg)) {
      const mapped = rewriteId(key, aliases)
      if (mapped !== key) changed = true
      if (!Object.hasOwn(nextCfg, mapped)) nextCfg[mapped] = val
    }
    if (changed) await writeJsonAtomic(owCfgPath, wikiRoot, nextCfg)
  }
  rt.proactiveInvalidateCaches?.()
}

export function projectRoutes(rt) {
  const requireReady = async () => {
    await rt.load()
    await rt.projectsReady?.()
  }
  return {
    'projects-list': {
      readOnly: true,
      handler: async () => {
        await requireReady()
        return { projects: rt.projectsList() }
      },
    },
    'projects-create': {
      readOnly: false,
      handler: async ({ body }) => {
        await requireReady()
        return rt.projectCreate({
          name: body.name,
          rootDir: body.rootDir,
          vision: body.vision,
          riskPolicy: body.riskPolicy,
        })
      },
    },
    'projects-update': {
      readOnly: false,
      handler: async ({ body }) => {
        await requireReady()
        return rt.projectUpdate(String(body.id ?? ''), {
          name: body.name,
          rootDir: body.rootDir,
          vision: body.vision,
          riskPolicy: body.riskPolicy,
        })
      },
    },
    'projects-delete': {
      readOnly: false,
      handler: async ({ body }) => {
        await requireReady()
        return rt.projectDelete(String(body.id ?? ''))
      },
    },
  }
}

export function install(rt) {
  const rootDir = join(rt.home, 'projects')
  const indexPath = join(rootDir, 'index.json')
  const serialized = createWriteQueue()

  let meta = {}
  let legacyRecords = []
  let readyPromise = null

  const stored = readJsonSync(indexPath, null)
  if (stored !== null && typeof stored === 'object') {
    if (Array.isArray(stored.projects)) {
      legacyRecords = stored.projects.filter(record => record && typeof record === 'object' && !Array.isArray(record))
    } else if (stored.version === SCOPED_META) {
      meta = normalizeMetaMap(stored.projects)
    }
  }

  const registryMaybe = () => {
    const found = rt.ctx?.workspaceRegistry
    if (!found || typeof found.list !== 'function' || typeof found.create !== 'function' || typeof found.delete !== 'function') return undefined
    return found
  }

  const registry = () => {
    const found = registryMaybe()
    if (!found) throw badRequest('DeepSeek Harness workspace registry is unavailable', 'bot/unavailable')
    return found
  }

  const isTeamWorkspace = workspace => (
    typeof rt.state?.workspaceId === 'string'
    && rt.state.workspaceId !== ''
    && workspace?.id === rt.state.workspaceId
  )

  const metaOf = id => {
    const entry = meta[id]
    return entry && typeof entry === 'object' ? entry : undefined
  }

  const toProject = (workspace) => {
    const extra = metaOf(workspace.id)
    const name = typeof workspace.title === 'string' && workspace.title.trim() !== ''
      ? workspace.title
      : (basename(workspace.path) || workspace.path)
    const created = Date.parse(workspace.createdAt)
    const updated = Date.parse(workspace.updatedAt)
    return {
      id: workspace.id,
      name,
      rootDir: workspace.path,
      vision: extra?.vision ?? '',
      riskPolicy: RISK_POLICIES.has(extra?.riskPolicy) ? extra.riskPolicy : 'balanced',
      createdAt: Number.isFinite(created) ? created : 0,
      updatedAt: Number.isFinite(updated) ? updated : (Number.isFinite(created) ? created : 0),
    }
  }

  const visibleWorkspaces = () => (registryMaybe()?.list?.() ?? []).filter(workspace => !isTeamWorkspace(workspace))

  const projectsList = () => visibleWorkspaces().map(toProject)

  const projectGet = (id) => {
    if (typeof id !== 'string' || id.trim() === '') return undefined
    const workspace = registryMaybe()?.get?.(id.trim())
    if (!workspace || isTeamWorkspace(workspace)) return undefined
    return toProject(workspace)
  }

  const projectForWorkDir = (workDir) => {
    const target = normalizeDir(workDir)
    if (!target) return undefined
    let best
    let bestLen = -1
    for (const workspace of visibleWorkspaces()) {
      const root = normalizeDir(workspace.path)
      if (!root) continue
      if (isWithinDir(target, root) && root.length > bestLen) {
        best = workspace
        bestLen = root.length
      }
    }
    return best ? toProject(best) : undefined
  }

  const projectForSession = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    const selfId = rt.selfOf?.(sessionId) ?? sessionId
    const bot = rt.botOf?.(selfId) ?? rt.state?.bots?.[selfId]
    if (bot && isPrivateBot(bot)) return undefined
    const workspaces = visibleWorkspaces()
    // A Session DSH attached to a workspace follows that workspace even when the
    // workspace path is nested inside another registered workspace.
    const owned = workspaces.find(workspace => Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(sessionId))
    if (owned) return toProject(owned)
    const groupOwner = rt.groupOwners?.get?.(sessionId)
    const room = groupOwner?.roomId
      ? (rt.roomOf?.(groupOwner.roomId) ?? rt.state?.rooms?.[groupOwner.roomId])
      : (rt.roomOf?.(sessionId) ?? rt.state?.rooms?.[sessionId])
    if (room?.workDir) {
      const byRoom = projectForWorkDir(room.workDir)
      if (byRoom) return byRoom
    }
    if (bot?.workDir) return projectForWorkDir(bot.workDir)
    return undefined
  }

  const persistMeta = async () => {
    await writeJsonAtomic(indexPath, rootDir, {
      version: SCOPED_META,
      projects: meta,
      updatedAt: Date.now(),
    })
  }

  const assertUniqueTitle = (reg, id, title) => {
    if (reg.list().some(candidate => candidate.id !== id && candidate.title === title)) {
      throw badRequest(`Workspace name '${title}' is already in use`, 'workspace/name-conflict')
    }
  }

  const migrateLegacyRecords = async () => {
    if (legacyRecords.length === 0) return
    const reg = registry()
    const aliases = new Map()
    for (const record of legacyRecords) {
      const dir = normalizeDir(record.rootDir)
      if (!dir) continue
      const canonical = await realpath(dir).catch(() => undefined)
      if (!canonical) {
        rt.warn?.('ds-bot: skipping legacy project whose folder is gone: %s', dir)
        continue
      }
      let workspace
      try {
        workspace = await reg.resolveByPath?.(canonical)
        if (!workspace) {
          const name = clip(record.name || basename(canonical) || canonical, MAX_NAME_CHARS)
          workspace = await reg.create(canonical, name || basename(canonical))
        }
      } catch (error) {
        rt.warn?.('ds-bot: registering legacy project workspace failed: %s', error?.message ?? error)
        continue
      }
      const oldId = typeof record.id === 'string' ? record.id.trim() : ''
      if (oldId !== '' && oldId !== workspace.id) aliases.set(oldId, workspace.id)
      if (!isTeamWorkspace(workspace) && !meta[workspace.id]) {
        meta[workspace.id] = normalizeMetaEntry({
          vision: record.vision,
          riskPolicy: record.riskPolicy,
          updatedAt: record.updatedAt,
        })
      }
    }
    await migrateReferences(rt, aliases)
    legacyRecords = []
    await persistMeta()
  }

  function projectsReady() {
    if (rt.readOnly?.() !== undefined) return Promise.resolve()
    if (readyPromise !== null) return readyPromise
    if (legacyRecords.length === 0) {
      readyPromise = Promise.resolve()
      return readyPromise
    }
    readyPromise = serialized(async () => {
      try {
        await migrateLegacyRecords()
      } catch (error) {
        readyPromise = null
        rt.warn?.('ds-bot: migrating legacy projects failed: %s', error?.message ?? error)
      }
    })
    return readyPromise
  }

  async function projectCreate({ name, rootDir: inputDir, vision, riskPolicy } = {}) {
    return serialized(async () => {
      const reg = registry()
      const normalizedDir = normalizeDir(inputDir)
      if (!normalizedDir) throw badRequest('Provide a project folder path')
      const canonical = await realpath(normalizedDir).catch(() => undefined)
      if (!canonical) throw badRequest('There is no folder at this path')
      if (rt.inData?.(canonical)) {
        throw badRequest('DS Bot internal data folders cannot be registered as projects', 'bot/refused')
      }
      if (rt.privateOwnerOf?.(canonical) !== undefined) {
        throw badRequest('Private Bot folders cannot be registered as projects', 'bot/refused')
      }
      const info = await stat(canonical).catch(() => undefined)
      if (!info?.isDirectory()) throw badRequest('Project path is not a folder')
      const providedName = typeof name === 'string' && name.trim() !== ''
      const cleanName = clip(providedName ? name : (basename(canonical) || canonical), MAX_NAME_CHARS)
      if (!cleanName) throw badRequest('Provide a project name')
      let workspace = await reg.resolveByPath?.(canonical)
      if (workspace && isTeamWorkspace(workspace)) {
        throw badRequest('The team workspace is managed separately and cannot be registered as a project')
      }
      if (!workspace) {
        if (providedName) assertUniqueTitle(reg, undefined, cleanName)
        workspace = await reg.create(canonical, cleanName)
      } else if (providedName && cleanName !== workspace.title) {
        assertUniqueTitle(reg, workspace.id, cleanName)
        await workspace.setTitle(cleanName)
      }
      const existing = metaOf(workspace.id)
      const hasVision = typeof vision === 'string' && vision.trim() !== ''
      meta[workspace.id] = {
        vision: hasVision ? clip(vision, MAX_VISION_CHARS) : (existing?.vision ?? ''),
        riskPolicy: RISK_POLICIES.has(riskPolicy)
          ? riskPolicy
          : (RISK_POLICIES.has(existing?.riskPolicy) ? existing.riskPolicy : 'balanced'),
        updatedAt: Date.now(),
      }
      await persistMeta()
      return { project: toProject(reg.get?.(workspace.id) ?? workspace), projects: projectsList() }
    })
  }

  async function projectUpdate(id, patch = {}) {
    return serialized(async () => {
      const reg = registry()
      const safeId = typeof id === 'string' ? id.trim() : ''
      const workspace = safeId !== '' ? reg.get?.(safeId) : undefined
      if (!workspace || isTeamWorkspace(workspace)) throw notFound('Project not found')
      if (patch.name !== undefined) {
        const cleanName = clip(patch.name, MAX_NAME_CHARS)
        if (!cleanName) throw badRequest('Project name cannot be empty')
        if (cleanName !== workspace.title) {
          assertUniqueTitle(reg, workspace.id, cleanName)
          await workspace.setTitle(cleanName)
        }
      }
      if (patch.rootDir !== undefined) {
        const normalized = normalizeDir(patch.rootDir)
        if (!normalized) throw badRequest('Project folder path cannot be empty')
        const canonical = await realpath(normalized).catch(() => undefined)
        if (!canonical || canonical !== workspace.path) {
          throw badRequest('A project folder is managed by the DSH workspace and cannot be changed here')
        }
      }
      if (patch.riskPolicy !== undefined && !RISK_POLICIES.has(patch.riskPolicy)) {
        throw badRequest('Invalid risk policy')
      }
      const current = metaOf(workspace.id)
      const next = {
        vision: current?.vision ?? '',
        riskPolicy: RISK_POLICIES.has(current?.riskPolicy) ? current.riskPolicy : 'balanced',
        updatedAt: Date.now(),
      }
      if (patch.vision !== undefined) next.vision = clip(patch.vision, MAX_VISION_CHARS)
      if (patch.riskPolicy !== undefined) next.riskPolicy = patch.riskPolicy
      meta[workspace.id] = next
      await persistMeta()
      return { project: toProject(reg.get?.(workspace.id) ?? workspace), projects: projectsList() }
    })
  }

  async function projectDelete(id) {
    return serialized(async () => {
      const reg = registry()
      const safeId = typeof id === 'string' ? id.trim() : ''
      const workspace = safeId !== '' ? reg.get?.(safeId) : undefined
      if (!workspace || isTeamWorkspace(workspace)) throw notFound('Project not found')
      const deleted = await reg.delete(safeId)
      if (!deleted) throw notFound('Project not found')
      if (meta[safeId]) {
        delete meta[safeId]
        await persistMeta()
      }
      await rt.pruneDeletedHarnessProject?.(safeId)
      return { deleted: safeId, projects: projectsList() }
    })
  }

  Object.assign(rt, {
    projectsList,
    projectGet,
    projectCreate,
    projectUpdate,
    projectDelete,
    projectForWorkDir,
    projectForSession,
    projectsReady,
  })

  if (legacyRecords.length > 0 && rt.readOnly?.() === undefined) void projectsReady()
}

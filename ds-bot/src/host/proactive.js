// Web-only Proactive Inspector, Zero-History Outsider Review, Inbox Throttling,
// Role Model Routing, Idle Task Pool, and Bi-Weekly Read-Only Self-Maintenance.
// Stored cleanly under <home>/proactive/ without modifying state.json or source repos.
import { execFile as execFileCb } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { stableCacheKey } from './cache-key.js'
import { createProjectHarnessTools, runDeepHarness } from './deep-harness.js'
import { collectProjectContext, persistentMainBotId, resolveScope } from './envisager-context.js'
import { isLocalAgentRoute } from './local-agents/engines.js'
import { localRetentionPolicy } from './local-retention.js'
import {
  clipText as clip,
  createWriteQueue,
  parseJsonObject,
  readJson,
  readJsonSync,
  readTextPrefix,
  writeJsonAtomic,
} from './local-store.js'
import { assembleLlmStream } from './models.js'
import {
  DEFAULT_CONFIG,
  INSPECTION_CHECKS,
  ROLE_SLOTS,
  canRunIdleTask,
  normalizeConfig,
  resolveRoleModel,
  shouldSurfaceInInbox,
} from './proactive-policy.js'
import { splitRef, stripReasoning } from './text.js'

const execFile = promisify(execFileCb)
const MODEL_TIMEOUT_MS = 90_000
const DEFAULT_MAX_TOKENS = 2_048
const MAX_FINDINGS = 200
const MAX_IDLE_TASKS = 100
const DEFAULT_TIMER_MS = 60 * 60_000
const GIT_TIMEOUT_MS = 10_000

const PERSONA_PROMPTS = {
  'first-time-user': 'A brand-new user who has never seen this project before and has zero context about how it was built.',
  'picky-veteran': 'A picky long-time power user who notices friction, inconsistency, and unnecessary steps immediately.',
  'migrating-learner': 'A user switching from a popular competing tool who expects familiar, smooth onboarding.',
}

const badRequest = (message, code = 'bot/invalid') => Object.assign(new Error(message), { code })
const notFound = (message, code = 'bot/not-found') => Object.assign(new Error(message), { code })
const makeId = prefix => `${prefix}-${randomUUID().replace(/-/g, '').slice(0, 12)}`
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

export function proactiveRoutes(rt) {
  const requireReady = async () => {
    await rt.load()
    await rt.projectsReady?.()
  }
  return {
    'proactive-state': {
      readOnly: true,
      handler: async () => {
        await requireReady()
        return rt.proactiveState()
      },
    },
    'proactive-config': {
      readOnly: false,
      handler: async ({ body }) => {
        await requireReady()
        return rt.proactiveSetConfig(body ?? {})
      },
    },
    'proactive-inspect': {
      readOnly: false,
      handler: async ({ body }) => {
        await requireReady()
        return rt.proactiveRunInspection({
          projectId: String(body.projectId ?? ''),
          checks: Array.isArray(body.checks) ? body.checks.map(String) : undefined,
          language: typeof body.language === 'string' ? body.language : undefined,
          async: body.async === true,
        })
      },
    },
    'proactive-outsider': {
      readOnly: false,
      handler: async ({ body }) => {
        await requireReady()
        return rt.proactiveRunOutsider({
          projectId: typeof body.projectId === 'string' && body.projectId ? body.projectId : undefined,
          persona: typeof body.persona === 'string' ? body.persona : 'first-time-user',
          targetHint: typeof body.targetHint === 'string' ? body.targetHint : undefined,
          language: typeof body.language === 'string' ? body.language : undefined,
          async: body.async === true,
        })
      },
    },
    'proactive-finding-act': {
      readOnly: false,
      handler: async ({ body }) => {
        await requireReady()
        return rt.proactiveActFinding({
          id: String(body.id ?? ''),
          action: String(body.action ?? ''),
          language: typeof body.language === 'string' ? body.language : undefined,
        })
      },
    },
    'proactive-finding-delete': {
      readOnly: false,
      handler: async ({ body }) => {
        await requireReady()
        return rt.proactiveDeleteFinding(String(body.id ?? ''))
      },
    },
    'proactive-clear-dismissed': {
      readOnly: false,
      handler: async () => {
        await requireReady()
        return rt.proactiveClearDismissed()
      },
    },
    'proactive-digest': {
      readOnly: false,
      handler: async () => {
        await requireReady()
        return rt.proactiveBuildDigest()
      },
    },
    'proactive-idle-add': {
      readOnly: false,
      handler: async ({ body }) => {
        await requireReady()
        return rt.proactiveIdleAdd({
          projectId: typeof body.projectId === 'string' && body.projectId ? body.projectId : undefined,
          title: body.title,
          kind: body.kind,
          prompt: body.prompt,
        })
      },
    },
    'proactive-idle-remove': {
      readOnly: false,
      handler: async ({ body }) => {
        await requireReady()
        return rt.proactiveIdleRemove(String(body.id ?? ''))
      },
    },
    'proactive-idle-run': {
      readOnly: false,
      handler: async ({ body }) => {
        await requireReady()
        return rt.proactiveIdleRun({
          force: body.force === true,
          taskId: typeof body.taskId === 'string' && body.taskId ? body.taskId : undefined,
          language: typeof body.language === 'string' ? body.language : undefined,
          async: body.async === true,
        })
      },
    },
    'proactive-self-maintenance': {
      readOnly: false,
      handler: async ({ body }) => {
        await requireReady()
        return rt.proactiveRunSelfMaintenance({
          repoDir: typeof body.repoDir === 'string' && body.repoDir.trim() ? body.repoDir.trim() : undefined,
          fetchUpstream: body.fetchUpstream === true,
          language: typeof body.language === 'string' ? body.language : undefined,
        })
      },
    },
  }
}

export function install(rt) {
  const { ctx } = rt
  const rootDir = join(rt.home, 'proactive')
  const configPath = join(rootDir, 'config.json')
  const findingsPath = join(rootDir, 'findings.json')
  const idlePath = join(rootDir, 'idle-pool.json')

  let configCache = null
  let findingsCache = null
  const serialized = createWriteQueue()
  let idleInFlight = null
  let maintenanceInFlight = null
  let tickInFlight = false
  const inspectionsInFlight = new Set()
  const expandInFlight = new Set()
  const proactiveInvalidateCaches = () => {
    configCache = null
    findingsCache = null
  }

  const getConfigSync = () => {
    if (configCache === null) {
      configCache = normalizeConfig(readJsonSync(configPath, DEFAULT_CONFIG))
    }
    return configCache
  }

  const getFindingsSync = () => {
    if (findingsCache === null) {
      const data = readJsonSync(findingsPath, { items: [] })
      findingsCache = Array.isArray(data?.items) ? data.items : []
    }
    return findingsCache
  }

  const saveConfig = async (cfg) => {
    const normalized = normalizeConfig(cfg)
    await writeJsonAtomic(configPath, rootDir, normalized)
    configCache = normalized
    return normalized
  }

  const saveFindings = async (items) => {
    const trimmed = items.slice(0, MAX_FINDINGS)
    await writeJsonAtomic(findingsPath, rootDir, { items: trimmed })
    findingsCache = trimmed
    return trimmed
  }

  const readIdleTasks = async () => {
    const data = await readJson(idlePath, { tasks: [] })
    return Array.isArray(data?.tasks) ? data.tasks : []
  }
  const saveIdleTasks = async (tasks) => {
    const trimmed = tasks.slice(0, MAX_IDLE_TASKS)
    await writeJsonAtomic(idlePath, rootDir, { tasks: trimmed })
    return trimmed
  }

  function isValidAuxRef(ref) {
    if (typeof ref !== 'string' || ref.trim() === '') return false
    const { provider, model } = splitRef(ref.trim())
    if (!provider || !model) return false
    return !isLocalAgentRoute(provider)
  }

  function modelForRole(role) {
    const ref = resolveRoleModel(getConfigSync().roleModels, role)
    return isValidAuxRef(ref) ? ref : undefined
  }

  async function resolveAuxModelRef(role) {
    const routed = modelForRole(role)
    if (routed) return routed
    const prefDefault = rt.state?.prefs?.defaultBotModel
    if (isValidAuxRef(prefDefault)) return prefDefault
    const mainId = persistentMainBotId(rt)
    const mainModel = mainId ? rt.state?.bots?.[mainId]?.model : undefined
    if (isValidAuxRef(mainModel)) return mainModel
    if (typeof rt.defaultRef === 'function') {
      const def = rt.defaultRef()
      if (isValidAuxRef(def)) return def
    }
    return undefined
  }

  async function callAuxText(role, system, user, cacheTag, { signal } = {}) {
    const modelRef = await resolveAuxModelRef(role)
    if (!modelRef) throw badRequest('No available non-CLI model configured', 'bot/no-model')
    const route = splitRef(modelRef)
    const timeoutSignal = AbortSignal.timeout(MODEL_TIMEOUT_MS)
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
    const callOptions = {
      provider: route.provider,
      model: route.model,
      sessionId: stableCacheKey('proactive', cacheTag),
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
      maxTokens: DEFAULT_MAX_TOKENS,
      signal: combinedSignal,
    }
    const assembler = await (rt.assembleLlm
      ? rt.assembleLlm(callOptions)
      : assembleLlmStream(ctx, callOptions, { backoff: rt.config?.llmRetryBackoff }))
    if (assembler?.finish?.kind === 'error' || assembler?.finish?.kind === 'aborted') {
      throw new Error(assembler.finish.failure?.message ?? assembler.finish.kind)
    }
    const raw = (assembler?.blocks?.() ?? [])
      .filter(block => block?.type === 'text' && typeof block.text === 'string')
      .map(block => block.text)
      .join('\n')
      .trim()
    return { raw, modelRef }
  }

  async function callAuxHarness(role, system, user, cacheTag, { tools = [], maxSteps = 8, signal, runCtx } = {}) {
    const modelRef = await resolveAuxModelRef(role)
    if (!modelRef) throw badRequest('No available non-CLI model configured', 'bot/no-model')
    const route = splitRef(modelRef)
    if (tools.length === 0) {
      const { raw } = await callAuxText(role, system, user, cacheTag, { signal })
      return { raw, modelRef, toolCallCount: 0, evidence: [] }
    }
    const res = await runDeepHarness(rt, {
      route,
      system,
      user,
      tools,
      maxSteps,
      maxTokens: DEFAULT_MAX_TOKENS,
      cacheTag,
      signal,
      runCtx,
    })
    return {
      raw: res.text,
      modelRef,
      toolCallCount: res.toolCallCount,
      evidence: res.evidence,
    }
  }

  async function todayTokensUsed() {
    try {
      if (typeof rt.usageDayRows !== 'function') return 0
      const today = new Date().toISOString().slice(0, 10)
      const rows = await rt.usageDayRows(today)
      if (!Array.isArray(rows)) return 0
      return rows.reduce((sum, row) => {
        const parts = (Number(row?.input) || 0) + (Number(row?.output) || 0) + (Number(row?.cacheRead) || 0) + (Number(row?.cacheWrite) || 0)
        return sum + (parts > 0 ? parts : (Number(row?.total) || 0))
      }, 0)
    } catch {
      return 0
    }
  }

  async function pushFindings(newOnes) {
    if (newOnes.length === 0) return []
    const saved = await serialized(async () => {
      const current = [...getFindingsSync()]
      const merged = [...newOnes, ...current]
      return saveFindings(merged)
    })
    rt.inboxChanged?.()
    return saved
  }

  async function proactiveState() {
    const config = getConfigSync()
    const findings = getFindingsSync()
    const idleTasks = await readIdleTasks()
    const rawCatalog = typeof rt.cachedCatalog === 'function' ? rt.cachedCatalog() : []
    const availableModels = (Array.isArray(rawCatalog) ? rawCatalog : [])
      .filter(entry => entry && !entry.needsKey && isValidAuxRef(entry.ref))
      .map(entry => ({
        ref: entry.ref,
        name: entry.name ?? entry.id ?? entry.ref,
        provider: entry.provider,
        providerName: entry.providerName ?? entry.provider,
      }))
    return {
      config,
      findings,
      idleTasks,
      todayTokens: await todayTokensUsed(),
      projects: rt.projectsList?.() ?? [],
      availableModels,
    }
  }

  async function proactiveSetConfig(rawPatch = {}) {
    const patch = isRecord(rawPatch) ? rawPatch : {}
    const updated = await serialized(async () => {
      const prev = getConfigSync()
      const mergedRoleModels = { ...prev.roleModels }
      if (isRecord(patch.roleModels)) {
        for (const slot of ROLE_SLOTS) {
          if (Object.hasOwn(patch.roleModels, slot)) {
            const val = patch.roleModels[slot]
            if (val === null || val === undefined || String(val).trim() === '') {
              delete mergedRoleModels[slot]
            } else {
              const trimmed = String(val).trim()
              if (!isValidAuxRef(trimmed)) throw badRequest(`Invalid model route for ${slot} (local CLI agents are not supported)`)
              mergedRoleModels[slot] = trimmed
            }
          }
        }
      }
      const inspectionsByProject = { ...prev.inspectionsByProject }
      if (isRecord(patch.inspectionsByProject)) {
        for (const [projectId, cfg] of Object.entries(patch.inspectionsByProject)) {
          if (projectId === '__proto__' || projectId === 'constructor' || projectId === 'prototype') continue
          if (cfg === null) {
            delete inspectionsByProject[projectId]
          } else if (isRecord(cfg)) {
            inspectionsByProject[projectId] = { ...inspectionsByProject[projectId], ...cfg }
          }
        }
      }
      const next = {
        notificationPolicy: isRecord(patch.notificationPolicy)
          ? { ...prev.notificationPolicy, ...patch.notificationPolicy }
          : prev.notificationPolicy,
        roleModels: mergedRoleModels,
        idlePool: isRecord(patch.idlePool)
          ? { ...prev.idlePool, ...patch.idlePool }
          : prev.idlePool,
        selfMaintenance: isRecord(patch.selfMaintenance)
          ? { ...prev.selfMaintenance, ...patch.selfMaintenance }
          : prev.selfMaintenance,
        inspectionsByProject,
      }
      return saveConfig(next)
    })
    rt.inboxChanged?.()
    return { config: updated }
  }

  async function proactiveRunInspection({ projectId, checks, language, async: runAsync = false } = {}) {
    const proj = rt.projectGet?.(projectId)
    if (!proj) throw notFound('Select a registered project first')
    const safeChecks = Array.isArray(checks) && checks.length > 0
      ? [...new Set(checks.filter(item => INSPECTION_CHECKS.includes(item)))]
      : [...INSPECTION_CHECKS]
    if (safeChecks.length === 0) throw badRequest('Choose at least one valid inspection check')
    if (inspectionsInFlight.has(proj.id)) throw badRequest('A project inspection is already running')
    inspectionsInFlight.add(proj.id)

    const executeInspect = async (runCtx) => {
      try {
        const exclusions = typeof rt.wikiNegativeList === 'function' ? await rt.wikiNegativeList() : []
        const scope = resolveScope(rt, { kind: 'project', projectId: proj.id })
        const context = await collectProjectContext(rt, scope, exclusions)
        const tools = createProjectHarnessTools(rt, {
          projectId: proj.id,
          workDir: proj.rootDir,
          profile: proj.riskPolicy === 'strict' ? 'project-readonly' : 'project-verify',
          allowPropose: true,
        })

        const system = [
          'You are a quiet-first proactive project inspector with real inspection tools.',
          'Before reporting anything, use the provided tools to verify actual source files, git diffs/hotspots, package scripts, tests, Living Wiki, and OpenWiki pages.',
          'If you discover verified doc/OpenWiki drift, you may submit a concise reviewable update via wiki_propose.',
          'Only report REAL, high-signal issues or genuinely valuable opportunities backed by tool evidence.',
          'Most projects are fine most of the time: prefer {"hasFindings":false} over noise or nitpicks.',
          'Output ONE raw JSON object only:',
          '{"hasFindings":false}',
          'OR:',
          '{"hasFindings":true,"findings":[{"kind":"inspection"|"opportunity","severity":"info"|"warn"|"critical","title":"...","summary":"...","details":"...","evidence":["file:line or wiki ref"]}]}',
          ...(language ? [`Write text fields in ${language}.`] : []),
        ].join('\n')
        const user = `Project: ${proj.name}\nChecks: ${safeChecks.join(', ')}\n\nContext:\n${context}`
        const { raw, modelRef, toolCallCount, evidence: traceEvidence } = await callAuxHarness(
          'inspector',
          system,
          user,
          `inspect:${proj.id}`,
          { tools, maxSteps: 8, signal: runCtx?.signal, runCtx },
        )
        const parsed = parseJsonObject(raw) ?? parseJsonObject(stripReasoning(raw))

        await serialized(async () => {
          const cfg = getConfigSync()
          const existing = cfg.inspectionsByProject[proj.id] ?? { enabled: false, checks: safeChecks, intervalHours: 24 }
          await saveConfig({
            ...cfg,
            inspectionsByProject: {
              ...cfg.inspectionsByProject,
              [proj.id]: { ...existing, checks: safeChecks, lastRunAt: Date.now() },
            },
          })
        })

        if (!parsed || parsed.hasFindings !== true || !Array.isArray(parsed.findings) || parsed.findings.length === 0) {
          return { quiet: true, added: [], modelRef, toolCallCount, summary: 'All quiet — no urgent findings.' }
        }

        const now = Date.now()
        const added = parsed.findings
          .filter(item => item && typeof item === 'object' && clip(item.title, 100))
          .slice(0, 5)
          .map(item => {
            const itemEvidence = Array.isArray(item.evidence)
              ? item.evidence.map(e => clip(e, 160)).filter(Boolean).slice(0, 10)
              : []
            const mergedEvidence = itemEvidence.length > 0 ? itemEvidence : traceEvidence.slice(0, 6)
            return {
              id: makeId('find'),
              projectId: proj.id,
              projectName: proj.name,
              kind: item.kind === 'opportunity' ? 'opportunity' : 'inspection',
              severity: item.severity === 'critical' || item.severity === 'warn' ? item.severity : 'info',
              title: clip(item.title, 100),
              summary: clip(item.summary ?? '', 260),
              details: clip(item.details ?? '', 1_200),
              ...(runCtx?.runId ? { runId: runCtx.runId } : {}),
              ...(toolCallCount > 0 ? { toolCallCount } : {}),
              ...(mergedEvidence.length > 0 ? { evidence: mergedEvidence } : {}),
              status: 'open',
              createdAt: now,
            }
          })
        if (added.length === 0) return { quiet: true, added: [], modelRef, toolCallCount, summary: 'All quiet.' }
        await pushFindings(added)
        return {
          quiet: false,
          added,
          modelRef,
          toolCallCount,
          summary: `Found ${added.length} item(s) to review.`,
        }
      } finally {
        inspectionsInFlight.delete(proj.id)
      }
    }

    if (runAsync && typeof rt.harnessStartAsync === 'function') {
      try {
        const started = await rt.harnessStartAsync({
          kind: 'proactive-inspect',
          title: `Inspect: ${proj.name}`,
          projectId: proj.id,
          scopeKey: `project:${proj.id}`,
          meta: { checks: safeChecks },
          execute: executeInspect,
        })
        return { async: true, runId: started.runId, run: started.run }
      } catch (err) {
        inspectionsInFlight.delete(proj.id)
        throw err
      }
    }
    return executeInspect(undefined)
  }

  async function proactiveRunOutsider({ projectId, persona = 'first-time-user', targetHint = '', language, async: runAsync = false } = {}) {
    const proj = projectId ? rt.projectGet?.(projectId) : undefined
    const personaValue = typeof persona === 'string' && persona.trim() !== '' ? persona.trim() : 'first-time-user'
    const personaDesc = PERSONA_PROMPTS[personaValue] ?? clip(personaValue, 300)
    const hint = clip(targetHint, 400)

    const executeOutsider = async (runCtx) => {
      // Deliberate ZERO-HISTORY isolation: do NOT load Living Wiki, memory, decisions, or git log.
      let readmeSurface = ''
      if (proj?.rootDir) {
        const readmePath = join(proj.rootDir, 'README.md')
        const info = await lstat(readmePath).catch(() => undefined)
        if (info?.isFile() && !info.isSymbolicLink()) {
          const rawReadme = await readTextPrefix(readmePath, 1_200 * 4 + 16)
          if (rawReadme.trim()) readmeSurface = clip(rawReadme, 1_200)
        }
      }
      const tools = proj?.rootDir
        ? createProjectHarnessTools(rt, { workDir: proj.rootDir, profile: 'outsider' })
        : []
      const system = [
        'You are an outsider reviewer with ZERO knowledge of this project\'s history or internal decisions.',
        `Adopt this persona: ${personaDesc}`,
        ...(tools.length > 0
          ? ['You may inspect public-facing documentation and entrypoints using the provided public tools (never internal history/decisions).']
          : []),
        'Identify the top moments of confusion or friction a real person like you might hit.',
        'Frame findings honestly as hypotheses to validate with real users.',
        'Output ONE raw JSON object only:',
        '{"title":"...","summary":"...","details":"bulleted list of potential confusion points","evidence":["public doc ref"]}',
        ...(language ? [`Write text fields in ${language}.`] : []),
      ].join('\n')

      const parts = []
      if (proj) parts.push(`Product name: ${proj.name}`)
      if (hint) parts.push(`What I am trying to do: ${hint}`)
      if (readmeSurface) parts.push(`Public README excerpt:\n${readmeSurface}`)
      if (parts.length === 0) throw badRequest('Select a project or describe what the outsider should try')

      const { raw, modelRef, toolCallCount, evidence: traceEvidence } = await callAuxHarness(
        'outsider',
        system,
        parts.join('\n\n'),
        `outsider:${proj?.id ?? 'general'}`,
        { tools, maxSteps: 5, signal: runCtx?.signal, runCtx },
      )
      const parsed = parseJsonObject(raw) ?? parseJsonObject(stripReasoning(raw))
      const itemEvidence = Array.isArray(parsed?.evidence)
        ? parsed.evidence.map(e => clip(e, 160)).filter(Boolean).slice(0, 8)
        : []
      const mergedEvidence = itemEvidence.length > 0 ? itemEvidence : traceEvidence.slice(0, 6)
      const finding = {
        id: makeId('find'),
        ...(proj ? { projectId: proj.id, projectName: proj.name } : {}),
        kind: 'outsider',
        severity: 'info',
        title: clip(parsed?.title || `Outsider review (${personaValue})`, 100),
        summary: clip(parsed?.summary || 'Simulated outsider hypotheses (verify with real users).', 260),
        details: clip(parsed?.details || raw, 1_600),
        persona: personaValue,
        hypothesis: true,
        ...(runCtx?.runId ? { runId: runCtx.runId } : {}),
        ...(toolCallCount > 0 ? { toolCallCount } : {}),
        ...(mergedEvidence.length > 0 ? { evidence: mergedEvidence } : {}),
        status: 'open',
        createdAt: Date.now(),
      }
      await pushFindings([finding])
      return { finding, modelRef, toolCallCount, summary: finding.title }
    }

    if (runAsync && typeof rt.harnessStartAsync === 'function') {
      const started = await rt.harnessStartAsync({
        kind: 'proactive-outsider',
        title: `Outsider review: ${proj?.name ?? personaValue}`,
        projectId: proj?.id,
        meta: { persona: personaValue },
        execute: executeOutsider,
      })
      return { async: true, runId: started.runId, run: started.run }
    }
    return executeOutsider(undefined)
  }

  async function proactiveActFinding({ id, action, language } = {}) {
    const targetId = String(id ?? '').trim()
    const current = getFindingsSync().find(item => item.id === targetId)
    if (!current) throw notFound('Finding not found')
    const finding = { ...current }

    let treeId
    if (action === 'exclude') {
      const scopeKey = finding.projectId ? `project:${finding.projectId}` : 'global'
      if (typeof rt.wikiNegativeAdd === 'function') {
        await rt.wikiNegativeAdd({ scopeKey, label: finding.title, reason: finding.summary, source: 'proactive' })
      } else if (typeof rt.envisagerExclude === 'function') {
        await rt.envisagerExclude({ scopeKey, label: finding.title, reason: finding.summary })
      }
      finding.status = 'excluded'
    } else if (action === 'expand') {
      if (typeof rt.envisagerStart !== 'function') throw badRequest('Envisager is unavailable')
      if (expandInFlight.has(finding.id)) {
        throw badRequest('This finding is already being expanded into a Wish Tree', 'bot/busy')
      }
      expandInFlight.add(finding.id)
      try {
        const scope = finding.projectId ? { kind: 'project', projectId: finding.projectId } : { kind: 'blank' }
        const started = await rt.envisagerStart({
          mode: finding.kind === 'opportunity' ? 'explore' : 'project',
          scope,
          prompt: `${finding.title}\n${finding.summary}`,
          ...(language ? { language } : {}),
        })
        treeId = started?.tree?.id
        finding.status = 'expanded'
        if (treeId) finding.treeId = treeId
      } finally {
        expandInFlight.delete(finding.id)
      }
    } else if (action === 'dismiss') {
      finding.status = 'dismissed'
    } else {
      throw badRequest(`Unknown finding action: ${action}`)
    }

    finding.updatedAt = Date.now()
    let finalFinding = finding
    const saved = await serialized(() => {
      const fresh = getFindingsSync()
      const index = fresh.findIndex(item => item.id === finding.id)
      if (index === -1) throw notFound('Finding not found')
      finalFinding = { ...fresh[index], status: finding.status, updatedAt: finding.updatedAt, ...(treeId ? { treeId } : {}) }
      return saveFindings(fresh.map(item => (item.id === finalFinding.id ? finalFinding : item)))
    })
    rt.inboxChanged?.()
    return { finding: finalFinding, findings: saved, ...(treeId ? { treeId } : {}) }
  }

  async function proactiveDeleteFinding(id) {
    const targetId = String(id ?? '').trim()
    const next = await serialized(() => saveFindings(getFindingsSync().filter(item => item.id !== targetId)))
    rt.inboxChanged?.()
    return { findings: next }
  }

  async function proactiveClearDismissed() {
    const next = await serialized(() => saveFindings(getFindingsSync().filter(item => item.status === 'open')))
    rt.inboxChanged?.()
    return { findings: next }
  }

  async function proactiveBuildDigest() {
    const open = getFindingsSync().filter(item => item.status === 'open' && item.kind !== 'digest')
    const reportsRes = typeof rt.ephemeralReports === 'function' ? await rt.ephemeralReports({ limit: 5 }).catch(() => ({ reports: [] })) : { reports: [] }
    const reports = Array.isArray(reportsRes?.reports) ? reportsRes.reports : []
    const wikiStateRes = typeof rt.wikiState === 'function' ? await rt.wikiState().catch(() => ({ pendingProposals: 0 })) : { pendingProposals: 0 }
    const lines = []
    if (open.length > 0) {
      lines.push(`Open findings (${open.length}):`)
      for (const item of open.slice(0, 8)) lines.push(`- [${item.kind}] ${item.title}: ${item.summary}`)
    }
    if (reports.length > 0) {
      lines.push('', `Recent ephemeral wrap-ups (${reports.length}):`)
      for (const r of reports) lines.push(`- ${r.roomName}: recycled ${r.recycledCount}, lessons ${r.lessonsCount}`)
    }
    if (wikiStateRes.pendingProposals > 0) {
      lines.push('', `Pending Wiki proposals: ${wikiStateRes.pendingProposals}`)
    }
    if (lines.length === 0) lines.push('All quiet — no open findings, wrap-ups, or pending proposals.')
    const finding = {
      id: makeId('find'),
      kind: 'digest',
      severity: 'info',
      title: `Daily digest (${new Date().toISOString().slice(0, 10)})`,
      summary: `${open.length} open finding(s), ${reports.length} wrap-up(s), ${wikiStateRes.pendingProposals || 0} proposal(s)`,
      details: lines.join('\n'),
      status: 'open',
      createdAt: Date.now(),
    }
    await pushFindings([finding])
    return { finding }
  }

  async function proactiveIdleAdd({ projectId, title, kind = 'tests', prompt = '' } = {}) {
    const cleanTitle = clip(title, 100)
    if (!cleanTitle) throw badRequest('Provide a title for the idle task')
    const cleanProjectId = typeof projectId === 'string' ? projectId.trim() : ''
    if (cleanProjectId && !rt.projectGet?.(cleanProjectId)) throw notFound('Unknown project')
    const task = {
      id: makeId('idle'),
      ...(cleanProjectId ? { projectId: cleanProjectId } : {}),
      kind: clip(kind, 40) || 'tests',
      title: cleanTitle,
      prompt: clip(prompt, 1_200),
      status: 'queued',
      createdAt: Date.now(),
    }
    const tasks = await serialized(async () => {
      const list = await readIdleTasks()
      list.push(task)
      return saveIdleTasks(list)
    })
    return { task, idleTasks: tasks }
  }

  async function proactiveIdleRemove(id) {
    const target = String(id ?? '').trim()
    if (!target) throw badRequest('Missing idle task ID')
    const tasks = await serialized(async () => {
      const list = await readIdleTasks()
      if (list.some(item => item?.id === target && item.status === 'running')) {
        throw badRequest('Wait for the running idle task to finish before removing it')
      }
      return saveIdleTasks(list.filter(item => item.id !== target))
    })
    return { idleTasks: tasks }
  }

  async function updateIdleTask(id, patch) {
    return serialized(async () => {
      const list = await readIdleTasks()
      const index = list.findIndex(item => item?.id === id)
      if (index === -1) return { found: false, idleTasks: list }
      const task = { ...list[index], ...patch }
      list[index] = task
      return { found: true, task, idleTasks: await saveIdleTasks(list) }
    })
  }

  async function proactiveIdleRun({ force = false, taskId, language, async: runAsync = false } = {}) {
    if (idleInFlight !== null) return { ran: false, reason: 'busy', todayTokens: await todayTokensUsed() }
    const token = { active: true }
    idleInFlight = token
    let handedOff = false
    try {
      const cfg = getConfigSync()
      const tokens = await todayTokensUsed()
      const gate = canRunIdleTask(cfg.idlePool, tokens, new Date(), { force })
      if (!gate.allowed) return { ran: false, reason: gate.reason, todayTokens: tokens }

      const claimed = await serialized(async () => {
        const tasks = await readIdleTasks()
        const now = Date.now()
        const staleBefore = now - MODEL_TIMEOUT_MS - 60_000
        let staleChanged = false
        for (const item of tasks) {
          if (item?.status === 'running' && (!Number.isFinite(item.startedAt) || item.startedAt < staleBefore)) {
            item.status = 'queued'
            item.error = 'interrupted'
            delete item.startedAt
            staleChanged = true
          }
        }
        const wanted = typeof taskId === 'string' && taskId.trim() !== '' ? taskId.trim() : undefined
        const index = wanted
          ? tasks.findIndex(item => item?.id === wanted && item.status === 'queued')
          : tasks.findIndex(item => item?.status === 'queued')
        if (index === -1) {
          return { task: undefined, idleTasks: staleChanged ? await saveIdleTasks(tasks) : tasks }
        }
        const task = {
          ...tasks[index],
          status: 'running',
          startedAt: now,
          attempts: (Number(tasks[index].attempts) || 0) + 1,
        }
        delete task.error
        tasks[index] = task
        return { task, idleTasks: await saveIdleTasks(tasks) }
      })
      if (claimed.task === undefined) return { ran: false, reason: 'empty-queue', todayTokens: tokens }
      const task = claimed.task

      const executeIdle = async (runCtx) => {
        let proj
        try {
          let context = ''
          let tools = []
          if (task.projectId) {
            proj = rt.projectGet?.(task.projectId)
            if (proj) {
              const exclusions = typeof rt.wikiNegativeList === 'function' ? await rt.wikiNegativeList() : []
              context = await collectProjectContext(rt, resolveScope(rt, { kind: 'project', projectId: proj.id }), exclusions)
              tools = createProjectHarnessTools(rt, {
                projectId: proj.id,
                workDir: proj.rootDir,
                profile: proj.riskPolicy === 'strict' ? 'project-readonly' : 'project-verify',
                allowPropose: true,
              })
            }
          }
          const system = [
            'You are running a low-priority background research/check task from the idle pool.',
            ...(tools.length > 0
              ? ['Use the provided tools to inspect the actual codebase, run allowlisted read-only checks, and check Living Wiki / OpenWiki before writing your note. You may call wiki_propose if you find clear doc drift.']
              : []),
            'Provide a concise, evidence-grounded actionable note the user can review later.',
            ...(language ? [`Write in ${language}.`] : []),
          ].join('\n')
          const user = `Task (${task.kind}): ${task.title}\n${task.prompt || ''}${context ? `\n\nContext:\n${context}` : ''}`
          const { raw, toolCallCount, evidence } = await callAuxHarness(
            'researcher',
            system,
            user,
            `idle:${task.id}`,
            { tools, maxSteps: 10, signal: runCtx?.signal, runCtx },
          )
          const finished = await updateIdleTask(task.id, {
            status: 'done',
            finishedAt: Date.now(),
            resultSummary: clip(raw, 400),
            ...(runCtx?.runId ? { runId: runCtx.runId } : {}),
            ...(toolCallCount > 0 ? { toolCallCount } : {}),
            ...(evidence.length > 0 ? { evidence: evidence.slice(0, 10) } : {}),
          })
          const finalTask = finished.found ? finished.task : { ...task, status: 'done' }

          const finding = {
            id: makeId('find'),
            ...(proj ? { projectId: proj.id, projectName: proj.name } : {}),
            kind: 'idle',
            severity: 'info',
            title: `Idle task: ${task.title}`,
            summary: clip(raw, 260),
            details: clip(raw, 1_600),
            ...(runCtx?.runId ? { runId: runCtx.runId } : {}),
            ...(toolCallCount > 0 ? { toolCallCount } : {}),
            ...(evidence.length > 0 ? { evidence: evidence.slice(0, 10) } : {}),
            status: 'open',
            createdAt: Date.now(),
          }
          await pushFindings([finding])
          return { ran: true, task: finalTask, finding, idleTasks: finished.idleTasks, summary: finding.title }
        } catch (error) {
          const message = clip(error?.message ?? 'failed', 200)
          const failed = await updateIdleTask(task.id, { status: 'failed', error: message, finishedAt: Date.now() })
          const finalTask = failed.found ? failed.task : { ...task, status: 'failed', error: message }
          return { ran: false, reason: 'error', error: message, task: finalTask, idleTasks: failed.idleTasks }
        }
      }

      if (runAsync && typeof rt.harnessStartAsync === 'function') {
        try {
          const started = await rt.harnessStartAsync({
            kind: 'proactive-idle',
            title: `Idle: ${task.title}`,
            projectId: task.projectId,
            meta: { taskId: task.id, kind: task.kind },
            execute: async (runCtx) => {
              try {
                return await executeIdle(runCtx)
              } finally {
                if (idleInFlight === token) idleInFlight = null
              }
            },
          })
          handedOff = true
          await updateIdleTask(task.id, { runId: started.runId })
          return { ran: true, async: true, runId: started.runId, run: started.run, task: { ...task, runId: started.runId } }
        } catch (err) {
          await updateIdleTask(task.id, { status: 'failed', error: clip(err?.message ?? 'failed', 200), finishedAt: Date.now() }).catch(() => {})
          throw err
        }
      }

      return await executeIdle(undefined)
    } finally {
      if (!handedOff && idleInFlight === token) idleInFlight = null
    }
  }

  async function proactiveRunSelfMaintenance({ repoDir, fetchUpstream = false } = {}) {
    if (maintenanceInFlight !== null) throw badRequest('A self-maintenance check is already running')
    const run = (async () => {
      // Strictly read-only: NEVER checks out branches, edits files, or restarts Docker.
      const cfg = getConfigSync()
      const requestedDir = typeof repoDir === 'string' && repoDir.trim() !== '' ? repoDir.trim() : cfg.selfMaintenance.repoDir
      const targetDir = resolve(requestedDir || process.cwd())
      const runGit = async (args) => {
        const { stdout } = await execFile('git', args, { cwd: targetDir, timeout: GIT_TIMEOUT_MS, maxBuffer: 256 * 1024, windowsHide: true })
        return String(stdout ?? '').trim()
      }

      let gitRoot
      try {
        gitRoot = await runGit(['rev-parse', '--show-toplevel'])
      } catch (error) {
        throw badRequest(`Not a git repository: ${targetDir} (${error.message})`)
      }

      let fetchStatus = 'skipped'
      if (fetchUpstream) {
        try {
          await execFile('git', [
            '-c', 'core.fsmonitor=false',
            '-c', 'core.hooksPath=/dev/null',
            '-c', 'core.sshCommand=false',
            '-c', 'credential.helper=',
            'fetch', 'origin',
          ], { cwd: gitRoot, timeout: 15_000, windowsHide: true })
          fetchStatus = 'ok'
        } catch (error) {
          fetchStatus = `failed: ${clip(error?.message ?? 'fetch error', 120)}`
        }
      }

      let upstreamLog = ''
      let aheadSource = 'HEAD..origin/main'
      try {
        upstreamLog = await runGit(['log', '--oneline', '-n', '30', 'HEAD..origin/main'])
      } catch {
        aheadSource = 'recent HEAD'
        upstreamLog = await runGit(['log', '--oneline', '-n', '15']).catch(() => '')
      }
      const commitLines = upstreamLog ? upstreamLog.split('\n').filter(Boolean) : []
      const customPath = join(gitRoot, 'CUSTOMIZATION.md')
      const customInfo = await lstat(customPath).catch(() => undefined)
      const customDoc = customInfo?.isFile() && !customInfo.isSymbolicLink()
        ? await readTextPrefix(customPath, 1_200 * 4 + 16)
        : ''
      const customExcerpt = customDoc.trim() ? clip(customDoc, 1_200) : 'No CUSTOMIZATION.md found.'

      const summary = commitLines.length > 0 && aheadSource === 'HEAD..origin/main'
        ? `Found ${commitLines.length} upstream commit(s) to review against local customizations.`
        : `Repository checked read-only (fetch: ${fetchStatus}). Local customizations documented.`
      const safetyNote = fetchStatus === 'ok'
        ? 'Safety note: No files, branches, or running containers were modified (git fetch updated remote-tracking refs only).'
        : 'Safety note: No files, branches, or running containers were modified.'
      const details = [
        `Repository: ${gitRoot}`,
        `Fetch status: ${fetchStatus}`,
        `Log source: ${aheadSource} (${commitLines.length} commit(s))`,
        commitLines.length > 0 ? `\nCommits:\n${commitLines.join('\n')}` : '\nNo new upstream commits found.',
        `\nCUSTOMIZATION.md excerpt:\n${customExcerpt}`,
        `\n${safetyNote}`,
      ].join('\n')

      const finding = {
        id: makeId('find'),
        kind: 'maintenance',
        severity: 'info',
        title: `Self-maintenance report (${new Date().toISOString().slice(0, 10)})`,
        summary,
        details,
        status: 'open',
        createdAt: Date.now(),
      }
      await serialized(async () => {
        const latest = getConfigSync()
        await saveConfig({
          ...latest,
          selfMaintenance: { ...latest.selfMaintenance, lastRunAt: Date.now() },
        })
      })
      await pushFindings([finding])
      return { finding, commitCount: commitLines.length, fetchStatus }
    })()
    maintenanceInFlight = run
    try {
      return await run
    } finally {
      if (maintenanceInFlight === run) maintenanceInFlight = null
    }
  }

  async function proactiveSweep({ now = Date.now(), maxAgeMs } = {}) {
    const ageMs = Number.isFinite(maxAgeMs) ? maxAgeMs : localRetentionPolicy(rt.config).proactiveMs
    if (!(ageMs > 0)) return { skipped: true, findingsRemoved: 0, idleTasksRemoved: 0 }
    const result = await serialized(async () => {
      const findings = getFindingsSync()
      const keptFindings = findings.filter(item => {
        const at = Number.isFinite(item?.updatedAt) ? item.updatedAt : (Number.isFinite(item?.createdAt) ? item.createdAt : 0)
        if (at <= 0) return true
        return now - at < ageMs
      })
      const removedFindingIds = findings
        .filter(item => !keptFindings.includes(item))
        .map(item => item?.id)
        .filter(Boolean)
      if (removedFindingIds.length > 0) await saveFindings(keptFindings)

      const tasks = await readIdleTasks()
      const terminal = new Set(['done', 'failed'])
      const keptTasks = tasks.filter(item => {
        if (!item || !terminal.has(item.status)) return true
        const at = Number.isFinite(item?.finishedAt) ? item.finishedAt : (Number.isFinite(item?.createdAt) ? item.createdAt : 0)
        if (at <= 0) return true
        return now - at < ageMs
      })
      const removedTaskIds = tasks
        .filter(item => !keptTasks.includes(item))
        .map(item => item?.id)
        .filter(Boolean)
      if (removedTaskIds.length > 0) await saveIdleTasks(keptTasks)

      return {
        findingsRemoved: removedFindingIds.length,
        idleTasksRemoved: removedTaskIds.length,
        removedFindingIds,
        removedTaskIds,
      }
    })
    if (result.findingsRemoved > 0) rt.inboxChanged?.()
    return result
  }

  // Register custom Inbox source so surfaced proactive items respect throttling live.
  const removeInboxSource = rt.addInboxSource?.(() => {
    const cfg = getConfigSync()
    const items = getFindingsSync()
    const out = []
    for (const f of items) {
      if (!shouldSurfaceInInbox(cfg.notificationPolicy, f)) continue
      out.push({
        kind: 'proactive',
        group: 'suggest',
        ref: f.id,
        at: f.createdAt,
        text: `${f.title}: ${f.summary}`,
      })
    }
    return out
  })

  // Periodic background tick (disabled when proactiveTimerMs === 0 or read-only).
  const timerMs = Number.isFinite(rt.config?.proactiveTimerMs) && rt.config.proactiveTimerMs >= 0
    ? rt.config.proactiveTimerMs
    : DEFAULT_TIMER_MS
  let timer
  if (timerMs > 0) {
    timer = setInterval(() => {
      if (tickInFlight || rt.readOnly?.() !== undefined) return
      tickInFlight = true
      void (async () => {
        try {
          await rt.load?.()
          await rt.projectsReady?.()
          if (rt.readOnly?.() !== undefined) return
          await proactiveIdleRun({ force: false }).catch(() => {})
          const cfg = getConfigSync()
          const now = Date.now()
          const maint = cfg.selfMaintenance
          if (maint.enabled) {
            const intervalMs = (maint.intervalDays || 15) * 24 * 60 * 60_000
            if (!maint.lastRunAt || now - maint.lastRunAt >= intervalMs) {
              await proactiveRunSelfMaintenance({ fetchUpstream: false }).catch(() => {})
            }
          }
          for (const [projectId, entry] of Object.entries(cfg.inspectionsByProject ?? {})) {
            if (entry?.enabled !== true) continue
            const intervalMs = (entry.intervalHours || 24) * 3_600_000
            if (entry.lastRunAt && now - entry.lastRunAt < intervalMs) continue
            await proactiveRunInspection({ projectId, checks: entry.checks }).catch(() => {})
          }
        } finally {
          tickInFlight = false
        }
      })()
    }, timerMs)
    timer.unref?.()
  }

  ctx.effect?.(() => () => {
    if (timer !== undefined) clearInterval(timer)
    removeInboxSource?.()
  }, 'ds-bot: proactive')

  Object.assign(rt, {
    proactiveState,
    proactiveSetConfig,
    proactiveRunInspection,
    proactiveRunOutsider,
    proactiveActFinding,
    proactiveDeleteFinding,
    proactiveClearDismissed,
    proactiveBuildDigest,
    proactiveIdleAdd,
    proactiveIdleRemove,
    proactiveIdleRun,
    proactiveRunSelfMaintenance,
    proactiveSweep,
    proactiveInvalidateCaches,
    modelForRole,
  })
}

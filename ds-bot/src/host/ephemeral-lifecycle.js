// Ephemeral Agents & Project Room lifecycle pipeline.
// Runs automatically when a Goal completes in an ephemeral project room (or a room
// with bound ephemeral workers), or manually via `ephemeral-wrap-up`:
//   1. Distill concise lessons & failed-approach exclusions (best-effort aux LLM call)
//   2. Clean clean git worktrees (preserving dirty ones)
//   3. Immediately recycle bound ephemeral workers via rt.recycleBot
//   4. Archive the project room so the active sidebar stays clean
//   5. Persist a structured wrap-up report under <home>/ephemeral/
import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, readdir, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { stableCacheKey } from './cache-key.js'
import { cleanupWorktree, createWorktree } from './ephemeral-worktree.js'
import { isLocalAgentRoute } from './local-agents/engines.js'
import { localRetentionPolicy } from './local-retention.js'
import {
  clipText as clip,
  createWriteQueue,
  isPrivateBot,
  parseJsonObject,
  readJson,
  writeJsonAtomic,
} from './local-store.js'
import { assembleLlmStream } from './models.js'
import { splitRef, stripReasoning } from './text.js'

const MODEL_TIMEOUT_MS = 90_000
const DEFAULT_MAX_TOKENS = 2_048
const MAX_REPORTS = 100
const MAX_CONTEXT_CHARS = 8_000
const DEFAULT_RETRY_DELAY_MS = 1_500
const DEFAULT_RETRY_ATTEMPTS = 3

const badRequest = (message, code = 'bot/invalid') => Object.assign(new Error(message), { code })
const notFound = (message, code = 'room/not-found') => Object.assign(new Error(message), { code })
const sleep = ms => (ms > 0 ? new Promise(resolve => setTimeout(resolve, ms)) : Promise.resolve())

function parseDistillationJson(raw) {
  const obj = parseJsonObject(raw)
  if (!obj) return undefined
  const summary = clip(obj.summary ?? '', 500)
  const lessons = Array.isArray(obj.lessons)
    ? obj.lessons.map(item => clip(item, 240)).filter(Boolean).slice(0, 10)
    : []
  const exclusions = Array.isArray(obj.exclusions)
    ? obj.exclusions
        .filter(item => item && typeof item === 'object')
        .map(item => ({ label: clip(item.label ?? '', 140), reason: clip(item.reason ?? '', 240) }))
        .filter(item => item.label !== '')
        .slice(0, 8)
    : []
  const decisions = Array.isArray(obj.decisions)
    ? obj.decisions.map(item => clip(item, 240)).filter(Boolean).slice(0, 6)
    : []
  if (!summary && lessons.length === 0 && decisions.length === 0 && exclusions.length === 0) return undefined
  return { summary, lessons, decisions, exclusions }
}

export function ephemeralRoutes(rt) {
  const requireReady = async () => { await rt.load() }
  return {
    'ephemeral-wrap-up': {
      readOnly: false,
      handler: async ({ body }) => {
        await requireReady()
        const roomId = String(body.roomId ?? '').trim()
        if (!roomId) throw badRequest('Choose a group chat first')
        return rt.wrapUpRoom(roomId, {
          archiveRoom: body.archiveRoom !== false,
          recycleWorkers: body.recycleWorkers !== false,
          distill: body.distill !== false,
          trigger: 'manual',
        })
      },
    },
    'ephemeral-archive-room': {
      readOnly: false,
      handler: async ({ body }) => {
        await requireReady()
        const roomId = String(body.roomId ?? '').trim()
        if (!roomId) throw badRequest('Choose a group chat first')
        const archived = body.archived !== false
        if (archived) return rt.archiveRoom(roomId)
        return rt.unarchiveRoom(roomId)
      },
    },
    'ephemeral-reports': {
      readOnly: true,
      handler: async ({ body }) => {
        await requireReady()
        return rt.ephemeralReports({
          roomId: typeof body.roomId === 'string' && body.roomId.trim() ? body.roomId.trim() : undefined,
          limit: Number.isInteger(body.limit) && body.limit > 0 ? Math.min(body.limit, MAX_REPORTS) : 30,
        })
      },
    },
  }
}

export function install(rt) {
  const { ctx } = rt
  const rootDir = join(rt.home, 'ephemeral')
  const reportsDir = join(rootDir, 'reports')
  const indexPath = join(reportsDir, 'index.json')
  const lessonsPath = join(rootDir, 'lessons.md')
  const wrapping = new Set()

  const serialized = createWriteQueue()

  function isValidAuxRef(ref) {
    if (typeof ref !== 'string' || ref.trim() === '') return false
    const { provider, model } = splitRef(ref.trim())
    if (!provider || !model) return false
    return !isLocalAgentRoute(provider)
  }

  async function resolveAuxModelRef() {
    const prefDefault = rt.state?.prefs?.defaultBotModel
    if (isValidAuxRef(prefDefault)) return prefDefault
    const mainId = rt.state?.persistentBotId ?? rt.state?.mainBotIds?.[0]
    const mainModel = mainId ? rt.state?.bots?.[mainId]?.model : undefined
    if (isValidAuxRef(mainModel)) return mainModel
    if (typeof rt.defaultRef === 'function') {
      const def = rt.defaultRef()
      if (isValidAuxRef(def)) return def
    }
    return undefined
  }

  function scopeKeyForRoom(room) {
    if (typeof room?.workDir === 'string' && room.workDir.trim() !== '') return `dir:${room.workDir.trim()}`
    return `room:${room?.id ?? 'unknown'}`
  }

  async function distillRoomOutcome(room, goal) {
    const logLines = Array.isArray(room?.log)
      ? room.log
          .filter(line => line && typeof line.text === 'string' && line.text.trim() !== '')
          .slice(-40)
          .map(line => `${line.who || 'Bot'}: ${clip(line.text, 280)}`)
      : []

    const parts = []
    if (goal) {
      if (goal.title) parts.push(`Goal: ${goal.title}`)
      if (goal.objective) parts.push(`Objective: ${goal.objective}`)
      if (goal.summary) parts.push(`Summary: ${goal.summary}`)
      if (goal.evidence) parts.push(`Evidence: ${clip(goal.evidence, 1_500)}`)
      if (Array.isArray(goal.constraints) && goal.constraints.length > 0) {
        parts.push(`Constraints:\n${goal.constraints.map(c => `- ${c}`).join('\n')}`)
      }
    }
    if (logLines.length > 0) parts.push(`Recent group log:\n${logLines.join('\n')}`)
    const contextText = clip(parts.join('\n\n'), MAX_CONTEXT_CHARS)
    if (!contextText) return { status: 'skipped', reason: 'empty-context' }

    const modelRef = await resolveAuxModelRef()
    if (!modelRef) return { status: 'skipped', reason: 'no-model' }
    const route = splitRef(modelRef)
    const system = [
      'You distill durable knowledge when a temporary project group wraps up.',
      'Return ONE raw JSON object only, with NO surrounding prose:',
      '{"summary":"1-2 sentences","lessons":["short reusable insight"],"decisions":["important architectural or product decision worth review"],"exclusions":[{"label":"failed approach to avoid","reason":"why it failed"}]}',
      '- Only include genuine reusable lessons, key decisions, and clearly refuted/rejected approaches.',
      '- Empty arrays are preferred over filler.',
    ].join('\n')

    const callOptions = {
      provider: route.provider,
      model: route.model,
      sessionId: stableCacheKey('ephemeral-distill', room.id),
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: contextText }] }],
      maxTokens: DEFAULT_MAX_TOKENS,
      signal: AbortSignal.timeout(MODEL_TIMEOUT_MS),
    }

    try {
      const assembler = await (rt.assembleLlm
        ? rt.assembleLlm(callOptions)
        : assembleLlmStream(ctx, callOptions, { backoff: rt.config?.llmRetryBackoff }))
      if (assembler?.finish?.kind === 'error' || assembler?.finish?.kind === 'aborted') {
        return { status: 'failed', reason: assembler.finish.failure?.message ?? assembler.finish.kind }
      }
      const raw = (assembler?.blocks?.() ?? [])
        .filter(block => block?.type === 'text' && typeof block.text === 'string')
        .map(block => block.text)
        .join('\n')
        .trim()
      const parsed = parseDistillationJson(raw) ?? parseDistillationJson(stripReasoning(raw))
      if (!parsed) return { status: 'failed', reason: 'invalid-json' }

      if (parsed.lessons.length > 0 || parsed.summary) {
        await serialized(async () => {
          await mkdir(rootDir, { recursive: true })
          const date = new Date().toISOString().slice(0, 10)
          const heading = `## ${date} · ${room.name}${goal?.title ? ` — ${goal.title}` : ''}`
          const lines = [heading]
          if (parsed.summary) lines.push('', parsed.summary)
          if (parsed.lessons.length > 0) {
            lines.push('', ...parsed.lessons.map(item => `- ${item}`))
          }
          lines.push('')
          await appendFile(lessonsPath, `${lines.join('\n')}\n`, 'utf8')
        })
      }

      const addedExclusions = []
      const matchedProject = room.workDir ? rt.projectForWorkDir?.(room.workDir) : undefined
      const scopeKey = matchedProject ? `project:${matchedProject.id}` : scopeKeyForRoom(room)

      if (matchedProject && parsed.lessons.length > 0 && typeof rt.wikiAppendDoc === 'function') {
        const date = new Date().toISOString().slice(0, 10)
        const block = `### ${date} · ${room.name}${goal?.title ? ` — ${goal.title}` : ''}\n${parsed.lessons.map(item => `- ${item}`).join('\n')}`
        await rt.wikiAppendDoc({
          scope: 'project',
          projectId: matchedProject.id,
          docKey: 'architecture',
          text: block,
          reason: `Distilled from completed group "${room.name}"`,
          by: 'ephemeral',
        }).catch(() => {})
      }

      if (matchedProject && Array.isArray(parsed.decisions) && parsed.decisions.length > 0 && typeof rt.wikiPropose === 'function') {
        for (const decision of parsed.decisions) {
          await rt.wikiPropose({
            projectId: matchedProject.id,
            docKey: 'decisions',
            title: clip(decision, 80),
            proposedAppend: decision,
            reason: `Proposed during wrap-up of "${room.name}"`,
          }).catch(() => {})
        }
      }

      for (const item of parsed.exclusions) {
        try {
          if (typeof rt.wikiNegativeAdd === 'function') {
            const res = await rt.wikiNegativeAdd({ scopeKey, label: item.label, reason: item.reason, source: 'ephemeral' })
            if (res?.item) addedExclusions.push(res.item.label)
          } else if (typeof rt.envisagerExclude === 'function') {
            const res = await rt.envisagerExclude({ scopeKey, label: item.label, reason: item.reason })
            if (res?.exclusion) addedExclusions.push(res.exclusion.label)
          }
        } catch {
          // best-effort negative memory feed
        }
      }

      return {
        status: 'ok',
        summary: parsed.summary,
        lessons: parsed.lessons,
        decisions: parsed.decisions ?? [],
        exclusions: addedExclusions,
      }
    } catch (error) {
      return { status: 'failed', reason: error?.message ?? 'distillation-error' }
    }
  }

  function boundWorkersOf(roomId) {
    return Object.values(rt.state?.bots ?? {}).filter(bot => (
      bot
      && bot.ephemeral?.roomId === roomId
      && bot.ephemeral?.recycleOnComplete !== false
      && !isPrivateBot(bot)
      && rt.state?.persistentBotId !== bot.id
      && rt.isMain?.(bot.id) !== true
    ))
  }

  async function recycleBoundWorkers(roomId) {
    const workers = boundWorkersOf(roomId)
    const recycled = []
    const deferred = []
    const worktrees = []
    const retryDelayMs = Number.isFinite(rt.config?.ephemeralRecycleRetryMs) && rt.config.ephemeralRecycleRetryMs >= 0
      ? rt.config.ephemeralRecycleRetryMs
      : DEFAULT_RETRY_DELAY_MS
    const retryAttempts = Number.isInteger(rt.config?.ephemeralRecycleAttempts) && rt.config.ephemeralRecycleAttempts >= 1
      ? rt.config.ephemeralRecycleAttempts
      : DEFAULT_RETRY_ATTEMPTS

    for (const bot of workers) {
      const eph = bot.ephemeral
      let done = false
      let lastReason = 'unknown'
      for (let attempt = 0; attempt < retryAttempts; attempt += 1) {
        try {
          const res = await rt.recycleBot(bot.id, { automatic: false })
          if (res?.recycled === false || res?.deferred === true || res?.reason) {
            lastReason = res.reason ?? 'guarded'
          } else {
            recycled.push({ botId: bot.id, name: bot.name, role: eph?.role ?? null })
            done = true
            break
          }
        } catch (error) {
          lastReason = error?.reason ?? error?.code ?? error?.message ?? 'error'
          if (error?.reason !== 'busy') break
        }
        if (lastReason === 'busy' && attempt < retryAttempts - 1) {
          await sleep(retryDelayMs)
        } else {
          break
        }
      }
      if (done) {
        if (eph?.worktreePath) {
          const wtResult = await cleanupWorktree({
            home: rt.home,
            baseDir: eph.worktreeBaseDir,
            worktreePath: eph.worktreePath,
            branch: eph.worktreeBranch,
          }).catch(error => ({ cleaned: false, dirty: false, error: error?.message ?? 'cleanup-failed', path: eph.worktreePath }))
          worktrees.push({ botId: bot.id, name: bot.name, ...wtResult })
        }
      } else {
        deferred.push({ botId: bot.id, name: bot.name, reason: lastReason })
      }
    }

    return { recycled, deferred, worktrees }
  }

  async function saveReport(report) {
    return serialized(async () => {
      const filePath = join(reportsDir, `${report.id}.json`)
      await writeJsonAtomic(filePath, reportsDir, report)
      const index = await readJson(indexPath, { reports: [] })
      const list = Array.isArray(index.reports) ? index.reports.filter(entry => entry?.id !== report.id) : []
      list.unshift({
        id: report.id,
        roomId: report.roomId,
        roomName: report.roomName,
        trigger: report.trigger,
        archived: report.archived,
        recycledCount: report.recycled.length,
        deferredCount: report.deferred.length,
        dirtyWorktrees: report.worktrees.filter(wt => wt.dirty).length,
        summary: report.distillation?.summary ?? '',
        lessonsCount: report.distillation?.lessons?.length ?? 0,
        at: report.at,
      })
      await writeJsonAtomic(indexPath, reportsDir, { reports: list.slice(0, MAX_REPORTS) })
      return report.id
    })
  }

  async function wrapUpRoom(roomId, { goal, archiveRoom = true, recycleWorkers = true, distill = true, trigger = 'manual' } = {}) {
    const room = rt.roomOf?.(roomId) ?? rt.state?.rooms?.[roomId]
    if (!room) throw notFound('Unknown group chat')
    if (wrapping.has(roomId)) {
      return { roomId, skipped: true, reason: 'already-wrapping-up' }
    }
    wrapping.add(roomId)
    try {
      const targetGoal = goal ?? room.goal ?? room.pastGoals?.at(-1)
      const distillation = distill
        ? await distillRoomOutcome(room, targetGoal)
        : { status: 'skipped', reason: 'disabled' }
      const workerResult = recycleWorkers
        ? await recycleBoundWorkers(room.id)
        : { recycled: [], deferred: [], worktrees: [] }

      let archived = Boolean(room.archivedAt)
      if (archiveRoom && typeof rt.archiveRoom === 'function') {
        await rt.archiveRoom(room.id)
        archived = true
      }

      const report = {
        id: `wrap-${randomUUID().replace(/-/g, '').slice(0, 12)}`,
        roomId: room.id,
        roomName: room.name,
        trigger,
        goalTitle: targetGoal?.title ?? null,
        archived,
        recycled: workerResult.recycled,
        deferred: workerResult.deferred,
        worktrees: workerResult.worktrees,
        distillation,
        at: Date.now(),
      }
      const reportId = await saveReport(report)

      const summaryParts = ['Wrap-up complete']
      if (workerResult.recycled.length > 0) summaryParts.push(`recycled ${workerResult.recycled.length} temporary Bot(s)`)
      if (workerResult.deferred.length > 0) summaryParts.push(`deferred ${workerResult.deferred.length} busy/guarded Bot(s)`)
      const dirtyCount = workerResult.worktrees.filter(wt => wt.dirty).length
      if (dirtyCount > 0) summaryParts.push(`kept ${dirtyCount} dirty worktree(s)`)
      if (archived) summaryParts.push('archived group')
      if (distillation.status === 'ok' && distillation.lessons?.length > 0) {
        summaryParts.push(`saved ${distillation.lessons.length} lesson(s)`)
      }
      rt.logRoom?.(room, { who: 'DS Bot', kind: 'notice', text: `${summaryParts.join(' · ')}.` })

      return {
        reportId,
        roomId: room.id,
        archived,
        recycled: workerResult.recycled,
        deferred: workerResult.deferred,
        worktrees: workerResult.worktrees,
        distillation,
      }
    } finally {
      wrapping.delete(roomId)
    }
  }

  async function onGoalCompleted(room, goal) {
    if (!room?.id) return undefined
    const isEphemeralRoom = room.ephemeral !== undefined && room.ephemeral !== null
    const hasWorkers = boundWorkersOf(room.id).length > 0
    if (!isEphemeralRoom && !hasWorkers) return undefined
    return wrapUpRoom(room.id, {
      goal,
      archiveRoom: isEphemeralRoom && room.ephemeral?.archiveOnComplete !== false,
      recycleWorkers: true,
      distill: true,
      trigger: 'goal-complete',
    })
  }

  async function ephemeralReports({ roomId, limit = 30 } = {}) {
    const index = await readJson(indexPath, { reports: [] })
    const all = Array.isArray(index.reports) ? index.reports : []
    const filtered = roomId ? all.filter(entry => entry?.roomId === roomId) : all
    return { reports: filtered.slice(0, limit) }
  }

  async function ephemeralSweepReports({ now = Date.now(), maxAgeMs } = {}) {
    const ageMs = Number.isFinite(maxAgeMs) ? maxAgeMs : localRetentionPolicy(rt.config).ephemeralReportMs
    if (!(ageMs > 0)) return { skipped: true, removed: [], kept: 0 }
    return serialized(async () => {
      const index = await readJson(indexPath, { reports: [] })
      const list = Array.isArray(index.reports) ? index.reports : []
      const kept = []
      const removed = []
      const removedSet = new Set()
      const keptIds = new Set()
      const dropReport = async (id) => {
        if (!id || !/^wrap-[a-z0-9-]+$/i.test(id)) return
        await unlink(join(reportsDir, `${id}.json`)).catch(() => {})
        if (!removedSet.has(id)) {
          removedSet.add(id)
          removed.push(id)
        }
      }
      for (const entry of list) {
        const id = typeof entry?.id === 'string' ? entry.id : ''
        const at = Number.isFinite(entry?.at) ? entry.at : 0
        if (!id || (at > 0 && now - at >= ageMs) || kept.length >= MAX_REPORTS) {
          await dropReport(id)
          continue
        }
        kept.push(entry)
        keptIds.add(id)
      }
      let dirEntries = []
      try {
        dirEntries = await readdir(reportsDir, { withFileTypes: true })
      } catch {
        dirEntries = []
      }
      for (const dirent of dirEntries) {
        if (!dirent.isFile() || !/^wrap-[a-z0-9-]+\.json$/i.test(dirent.name)) continue
        const id = dirent.name.slice(0, -'.json'.length)
        if (keptIds.has(id)) continue
        const info = await stat(join(reportsDir, dirent.name)).catch(() => undefined)
        if (info && now - info.mtimeMs < ageMs) continue
        await dropReport(id)
      }
      if (removed.length > 0 || kept.length !== list.length) {
        await writeJsonAtomic(indexPath, reportsDir, { reports: kept })
      }
      return { removed, kept: kept.length }
    })
  }

  Object.assign(rt, {
    createEphemeralWorktree: options => createWorktree({ home: rt.home, ...options }),
    cleanupEphemeralWorktree: cleanupWorktree,
    wrapUpRoom,
    ephemeralReports,
    ephemeralSweepReports,
    onGoalCompleted,
  })
}

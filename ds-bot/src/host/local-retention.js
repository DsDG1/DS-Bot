// Periodic auto-cleanup for locally added data stores: Wish Tree snapshots,
// ephemeral wrap-up reports, proactive findings / idle tasks, and Wiki journal /
// settled proposals. Upstream Bot retention (recycle bin) stays in bot-retention.js.
// For these cleanup knobs 0 means "disabled" (unlike the recycle bin's 0-day grace).

export const DAY_MS = 24 * 60 * 60_000
export const MAX_RETENTION_DAYS = 3650
export const DEFAULT_WISH_TREE_DAYS = 30
export const DEFAULT_EPHEMERAL_REPORT_DAYS = 90
export const DEFAULT_PROACTIVE_DAYS = 30
export const DEFAULT_WIKI_JOURNAL_DAYS = 180
export const DEFAULT_SWEEP_MS = 60 * 60_000
export const DEFAULT_STARTUP_DELAY_MS = 30_000

function retentionDays(value, fallback) {
  if (value === null || value === undefined || typeof value === 'boolean') return fallback
  if (typeof value === 'string' && value.trim() === '') return fallback
  const number = Number(value)
  if (!Number.isFinite(number) || number < 0) return fallback
  return Math.min(number, MAX_RETENTION_DAYS)
}

const MAX_TIMER_MS = 2_147_483_647

function durationMs(value, fallback) {
  if (value === null || value === undefined || typeof value === 'boolean') return fallback
  if (typeof value === 'string' && value.trim() === '') return fallback
  const number = Number(value)
  if (!Number.isFinite(number) || number < 0) return fallback
  return Math.min(number, MAX_TIMER_MS)
}

export function localRetentionPolicy(config = {}, env = process.env) {
  const source = config !== null && typeof config === 'object' ? config : {}
  const vars = env !== null && typeof env === 'object' ? env : {}
  const days = (configKey, envKey, fallback) => retentionDays(source[configKey] ?? vars[envKey], fallback)
  const toMs = value => (value > 0 ? value * DAY_MS : 0)
  const wishTreeDays = days('localWishTreeDays', 'DS_BOT_WISH_TREE_DAYS', DEFAULT_WISH_TREE_DAYS)
  const ephemeralReportDays = days('localEphemeralReportDays', 'DS_BOT_EPHEMERAL_REPORT_DAYS', DEFAULT_EPHEMERAL_REPORT_DAYS)
  const proactiveDays = days('localProactiveDays', 'DS_BOT_PROACTIVE_DAYS', DEFAULT_PROACTIVE_DAYS)
  const wikiJournalDays = days('localWikiJournalDays', 'DS_BOT_WIKI_JOURNAL_DAYS', DEFAULT_WIKI_JOURNAL_DAYS)
  return {
    wishTreeDays,
    wishTreeMs: toMs(wishTreeDays),
    ephemeralReportDays,
    ephemeralReportMs: toMs(ephemeralReportDays),
    proactiveDays,
    proactiveMs: toMs(proactiveDays),
    wikiJournalDays,
    wikiJournalMs: toMs(wikiJournalDays),
  }
}

export function install(rt) {
  const { ctx } = rt
  const config = () => (rt.config !== null && typeof rt.config === 'object' ? rt.config : {})
  const policy = () => localRetentionPolicy(config())
  const sweepMs = durationMs(config().localSweepMs, DEFAULT_SWEEP_MS)
  const startupDelayMs = durationMs(config().localStartupDelayMs, DEFAULT_STARTUP_DELAY_MS)
  let sweeping = false
  let lastSweepAt = 0

  async function sweepLocalRetention({ now = Date.now(), policy: override } = {}) {
    const active = override !== null && typeof override === 'object' ? override : policy()
    if (rt.readOnly?.() !== undefined) return { skipped: 'read-only', at: now }
    if (sweeping) return { skipped: 'in-progress', at: now }
    sweeping = true
    const errors = {}
    const runStep = async (name, fn) => {
      if (typeof fn !== 'function') return undefined
      try {
        return await fn()
      } catch (error) {
        errors[name] = String(error?.message ?? error)
        return undefined
      }
    }
    try {
      const wishTrees = await runStep('wishTrees', () => rt.envisagerSweep?.({ now, maxAgeMs: active.wishTreeMs }))
      const ephemeralReports = await runStep('ephemeralReports', () => rt.ephemeralSweepReports?.({ now, maxAgeMs: active.ephemeralReportMs }))
      const proactive = await runStep('proactive', () => rt.proactiveSweep?.({ now, maxAgeMs: active.proactiveMs }))
      const harnessRuns = await runStep('harnessRuns', () => rt.harnessSweep?.({ now, maxAgeMs: active.proactiveMs }))
      const wiki = await runStep('wiki', () => rt.wikiSweep?.({ now, maxAgeMs: active.wikiJournalMs }))
      lastSweepAt = now
      return {
        at: now,
        policy: active,
        ...(wishTrees !== undefined ? { wishTrees } : {}),
        ...(ephemeralReports !== undefined ? { ephemeralReports } : {}),
        ...(proactive !== undefined ? { proactive } : {}),
        ...(harnessRuns !== undefined ? { harnessRuns } : {}),
        ...(wiki !== undefined ? { wiki } : {}),
        ...(Object.keys(errors).length > 0 ? { errors } : {}),
      }
    } finally {
      sweeping = false
    }
  }

  let disposed = false
  const runScheduled = () => {
    if (disposed || rt.readOnly?.() !== undefined) return
    void sweepLocalRetention().then(res => {
      if (res?.errors && Object.keys(res.errors).length > 0) {
        rt.warn?.('ds-bot: local retention sweep encountered errors: %s', JSON.stringify(res.errors))
      }
    }).catch(error => {
      rt.warn?.('ds-bot: local retention sweep failed: %s', error?.message ?? error)
    })
  }

  let timer
  let startupTimer
  ctx.effect?.(() => {
    disposed = false
    if (sweepMs > 0) {
      timer = setInterval(runScheduled, sweepMs)
      timer.unref?.()
      if (startupDelayMs >= 0) {
        startupTimer = setTimeout(runScheduled, startupDelayMs)
        startupTimer.unref?.()
      }
    }
    return () => {
      disposed = true
      if (timer !== undefined) clearInterval(timer)
      if (startupTimer !== undefined) clearTimeout(startupTimer)
    }
  }, 'ds-bot: local-retention')

  Object.assign(rt, {
    sweepLocalRetention,
    localRetentionPolicy: policy,
    localRetentionStatus: () => ({ policy: policy(), lastSweepAt, running: sweeping }),
  })
}

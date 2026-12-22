// Retention policy for temporary Bots: idle days before entering the recycle bin and
// days a recycled Bot stays restorable. Kept free of host imports so store, roster,
// channel views and the retention sweeper all read the same defaults.

export const DAY_MS = 24 * 60 * 60_000
export const DEFAULT_RECYCLE_IDLE_DAYS = 3
export const DEFAULT_RECYCLE_PURGE_DAYS = 30

function positiveNumber(value, fallback, max = 3650) {
  if (value === null || value === undefined || typeof value === 'boolean') return fallback
  const number = typeof value === 'string' && value.trim() === '' ? Number.NaN : Number(value)
  if (!Number.isFinite(number) || number < 0) return fallback
  return Math.min(number, max)
}

export function recyclePolicy(config = {}, env = process.env) {
  const cfg = config !== null && typeof config === 'object' ? config : {}
  const environ = env !== null && typeof env === 'object' ? env : {}
  const idleDays = positiveNumber(cfg.recycleIdleDays ?? environ.DS_BOT_RECYCLE_DAYS, DEFAULT_RECYCLE_IDLE_DAYS)
  const purgeDays = positiveNumber(cfg.recyclePurgeDays ?? environ.DS_BOT_RECYCLE_PURGE_DAYS, DEFAULT_RECYCLE_PURGE_DAYS)
  const idleMs = Number.isFinite(cfg.recycleIdleMs) && cfg.recycleIdleMs >= 0
    ? cfg.recycleIdleMs
    : idleDays * DAY_MS
  const purgeMs = Number.isFinite(cfg.recyclePurgeMs) && cfg.recyclePurgeMs >= 0
    ? cfg.recyclePurgeMs
    : purgeDays * DAY_MS
  return { idleDays, purgeDays, idleMs, purgeMs }
}

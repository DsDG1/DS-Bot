// Retention policy for temporary Bots: idle days before entering the recycle bin and
// days a recycled Bot stays restorable. Kept free of host imports so store, roster,
// channel views and the retention sweeper all read the same defaults.

export const DAY_MS = 24 * 60 * 60_000
export const DEFAULT_RECYCLE_IDLE_DAYS = 3
export const DEFAULT_RECYCLE_PURGE_DAYS = 30

function positiveNumber(value, fallback, max = 3650) {
  const number = typeof value === 'string' && value.trim() === '' ? Number.NaN : Number(value)
  if (!Number.isFinite(number) || number < 0) return fallback
  return Math.min(number, max)
}

export function recyclePolicy(config = {}, env = process.env) {
  const idleDays = positiveNumber(config.recycleIdleDays ?? env.DS_BOT_RECYCLE_DAYS, DEFAULT_RECYCLE_IDLE_DAYS)
  const purgeDays = positiveNumber(config.recyclePurgeDays ?? env.DS_BOT_RECYCLE_PURGE_DAYS, DEFAULT_RECYCLE_PURGE_DAYS)
  const idleMs = Number.isFinite(config.recycleIdleMs) && config.recycleIdleMs >= 0
    ? config.recycleIdleMs
    : idleDays * DAY_MS
  const purgeMs = Number.isFinite(config.recyclePurgeMs) && config.recyclePurgeMs >= 0
    ? config.recyclePurgeMs
    : purgeDays * DAY_MS
  return { idleDays, purgeDays, idleMs, purgeMs }
}

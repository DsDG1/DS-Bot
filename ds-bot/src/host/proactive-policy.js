// Pure notification throttling, idle-pool budget/window gates, and role routing helpers.

export const NOTIFICATION_MODES = Object.freeze(['quiet', 'daily', 'active', 'autonomous', 'dnd'])
export const ROLE_SLOTS = Object.freeze(['executor', 'verifier', 'inspector', 'outsider', 'researcher'])
export const INSPECTION_CHECKS = Object.freeze([
  'bugs', 'tests', 'docs', 'dependencies', 'stale', 'goal-drift', 'opportunities',
])

export const DEFAULT_CONFIG = Object.freeze({
  notificationPolicy: {
    mode: 'daily',
    quietHoursStart: 23,
    quietHoursEnd: 8,
  },
  roleModels: {},
  idlePool: {
    enabled: false,
    dailyTokenLimit: 500_000,
    windowStartHour: 1,
    windowEndHour: 6,
  },
  selfMaintenance: {
    enabled: false,
    intervalDays: 15,
    lastRunAt: null,
  },
  inspectionsByProject: {},
})

function clampHour(value, fallback) {
  const num = Number(value)
  if (!Number.isInteger(num) || num < 0 || num > 23) return fallback
  return num
}

export function isInQuietHours(policy, date = new Date()) {
  const start = clampHour(policy?.quietHoursStart, 23)
  const end = clampHour(policy?.quietHoursEnd, 8)
  if (start === end) return false
  const hour = date.getHours()
  if (start < end) return hour >= start && hour < end
  return hour >= start || hour < end
}

export function shouldSurfaceInInbox(policy, finding, date = new Date()) {
  if (!finding || finding.status !== 'open') return false
  const mode = NOTIFICATION_MODES.includes(policy?.mode) ? policy.mode : 'daily'
  if (mode === 'dnd') return false
  if (isInQuietHours(policy, date)) return finding.severity === 'critical'
  if (mode === 'quiet') return finding.severity === 'critical'
  if (mode === 'daily' || mode === 'autonomous') {
    return finding.severity === 'critical'
      || finding.kind === 'digest'
      || finding.kind === 'maintenance'
  }
  return true
}

function strictNonNegativeInt(value, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (value === null || value === undefined || typeof value === 'boolean') return fallback
  if (typeof value === 'string' && value.trim() === '') return fallback
  const n = Number(value)
  if (!Number.isFinite(n) || n < min) return fallback
  return Math.min(Math.trunc(n), max)
}

export function canRunIdleTask(idleConfig, todayTokens = 0, date = new Date(), { force = false } = {}) {
  if (force === true) return { allowed: true }
  if (!idleConfig?.enabled) return { allowed: false, reason: 'disabled' }
  const start = clampHour(idleConfig.windowStartHour, 1)
  const end = clampHour(idleConfig.windowEndHour, 6)
  if (!isInQuietHours({ quietHoursStart: start, quietHoursEnd: end }, date)) {
    return { allowed: false, reason: 'outside-window' }
  }
  const limit = strictNonNegativeInt(idleConfig.dailyTokenLimit, DEFAULT_CONFIG.idlePool.dailyTokenLimit)
  if (todayTokens >= limit) {
    return { allowed: false, reason: 'budget-reached' }
  }
  return { allowed: true }
}

export function resolveRoleModel(roleModels = {}, role) {
  if (!roleModels || typeof roleModels !== 'object' || typeof role !== 'string') return undefined
  const normalized = role.trim().toLowerCase()
  const ref = roleModels[normalized]
  return typeof ref === 'string' && ref.trim() !== '' ? ref.trim() : undefined
}

export function normalizeConfig(raw = {}) {
  const input = raw !== null && typeof raw === 'object' ? raw : {}
  const notif = input.notificationPolicy ?? {}
  const idle = input.idlePool ?? {}
  const maint = input.selfMaintenance ?? {}
  const roleModels = {}
  if (input.roleModels && typeof input.roleModels === 'object') {
    for (const slot of ROLE_SLOTS) {
      const value = input.roleModels[slot]
      if (typeof value === 'string' && value.trim() !== '') roleModels[slot] = value.trim()
    }
  }
  const inspectionsByProject = {}
  if (input.inspectionsByProject && typeof input.inspectionsByProject === 'object') {
    for (const [projectId, cfg] of Object.entries(input.inspectionsByProject)) {
      if (!cfg || typeof cfg !== 'object') continue
      if (projectId === '__proto__' || projectId === 'constructor' || projectId === 'prototype') continue
      const checks = Array.isArray(cfg.checks)
        ? [...new Set(cfg.checks.filter(item => INSPECTION_CHECKS.includes(item)))]
        : [...INSPECTION_CHECKS]
      inspectionsByProject[projectId] = {
        enabled: cfg.enabled === true,
        checks,
        intervalHours: strictNonNegativeInt(cfg.intervalHours, 24, { min: 1, max: 168 }),
        lastRunAt: Number.isFinite(cfg.lastRunAt) ? cfg.lastRunAt : null,
      }
    }
  }
  return {
    notificationPolicy: {
      mode: NOTIFICATION_MODES.includes(notif.mode) ? notif.mode : DEFAULT_CONFIG.notificationPolicy.mode,
      quietHoursStart: clampHour(notif.quietHoursStart, DEFAULT_CONFIG.notificationPolicy.quietHoursStart),
      quietHoursEnd: clampHour(notif.quietHoursEnd, DEFAULT_CONFIG.notificationPolicy.quietHoursEnd),
    },
    roleModels,
    idlePool: {
      enabled: idle.enabled === true,
      dailyTokenLimit: strictNonNegativeInt(idle.dailyTokenLimit, DEFAULT_CONFIG.idlePool.dailyTokenLimit, { min: 0 }),
      windowStartHour: clampHour(idle.windowStartHour, DEFAULT_CONFIG.idlePool.windowStartHour),
      windowEndHour: clampHour(idle.windowEndHour, DEFAULT_CONFIG.idlePool.windowEndHour),
    },
    selfMaintenance: {
      enabled: maint.enabled === true,
      intervalDays: strictNonNegativeInt(maint.intervalDays, DEFAULT_CONFIG.selfMaintenance.intervalDays, { min: 1, max: 90 }),
      lastRunAt: Number.isFinite(maint.lastRunAt) ? maint.lastRunAt : null,
      ...(typeof maint.repoDir === 'string' && maint.repoDir.trim() !== '' ? { repoDir: maint.repoDir.trim().slice(0, 1000) } : {}),
    },
    inspectionsByProject,
  }
}

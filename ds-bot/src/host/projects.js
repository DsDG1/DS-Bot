// Centralized project registry stored strictly under <home>/projects/index.json.
// Never writes files inside any project's source repository directory.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, unlink } from 'node:fs/promises'
import { basename, join, resolve, sep } from 'node:path'
import { replaceFile, writeFileFlushed } from './files.js'

const RISK_POLICIES = new Set(['low-auto', 'balanced', 'strict'])
const MAX_PROJECTS = 100
const MAX_NAME_CHARS = 80
const MAX_VISION_CHARS = 500
const badRequest = (message, code = 'bot/invalid') => Object.assign(new Error(message), { code })
const notFound = (message, code = 'bot/not-found') => Object.assign(new Error(message), { code })
const clip = (text, max) => String(text ?? '').trim().slice(0, max)
const isPrivateBot = bot => bot?.private === true || Boolean(bot?.keptPrivate)
const makeProjectId = () => `proj-${randomUUID().replace(/-/g, '').slice(0, 12)}`

function normalizeDir(raw) {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  return resolve(trimmed)
}

function isWithinDir(target, root) {
  if (!target || !root) return false
  if (target === root) return true
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`
  return target.startsWith(prefix)
}

function readProjectsSync(filePath) {
  try {
    const raw = readFileSync(filePath, 'utf8')
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed?.projects) ? parsed.projects : []
  } catch {
    return []
  }
}

async function writeJsonAtomic(filePath, dirPath, value) {
  await mkdir(dirPath, { recursive: true })
  const tempPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  try {
    await writeFileFlushed(tempPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
    await replaceFile(tempPath, filePath)
  } catch (error) {
    await unlink(tempPath).catch(() => {})
    throw error
  }
}

export function projectRoutes(rt) {
  const requireReady = async () => { await rt.load() }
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
  let cache = null
  let writeChain = Promise.resolve()

  const ensureLoaded = () => {
    if (cache === null) cache = readProjectsSync(indexPath)
    return cache
  }

  const serialized = (fn) => {
    const next = writeChain.then(fn, fn)
    writeChain = next.catch(() => {})
    return next
  }

  const save = async (list) => {
    const trimmed = list.slice(0, MAX_PROJECTS)
    await writeJsonAtomic(indexPath, rootDir, { projects: trimmed, updatedAt: Date.now() })
    cache = trimmed
    return trimmed
  }

  const projectsList = () => [...ensureLoaded()]

  const projectGet = (id) => {
    if (typeof id !== 'string' || id.trim() === '') return undefined
    return ensureLoaded().find(entry => entry.id === id.trim())
  }

  const projectForWorkDir = (workDir) => {
    const target = normalizeDir(workDir)
    if (!target) return undefined
    let best
    let bestLen = -1
    for (const proj of ensureLoaded()) {
      const root = normalizeDir(proj?.rootDir)
      if (!root) continue
      if (isWithinDir(target, root) && root.length > bestLen) {
        best = proj
        bestLen = root.length
      }
    }
    return best
  }

  const projectForSession = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    const selfId = rt.selfOf?.(sessionId) ?? sessionId
    const bot = rt.botOf?.(selfId) ?? rt.state?.bots?.[selfId]
    if (bot && isPrivateBot(bot)) return undefined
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

  async function projectCreate({ name, rootDir: inputDir, vision = '', riskPolicy = 'balanced' } = {}) {
    return serialized(async () => {
      const list = [...ensureLoaded()]
      const normalizedDir = normalizeDir(inputDir)
      if (!normalizedDir) throw badRequest('Provide a project folder path')
      const cleanName = clip(name || basename(normalizedDir), MAX_NAME_CHARS)
      if (!cleanName) throw badRequest('Provide a project name')
      const policy = RISK_POLICIES.has(riskPolicy) ? riskPolicy : 'balanced'
      const now = Date.now()
      const project = {
        id: makeProjectId(),
        name: cleanName,
        rootDir: normalizedDir,
        vision: clip(vision, MAX_VISION_CHARS),
        riskPolicy: policy,
        createdAt: now,
        updatedAt: now,
      }
      list.unshift(project)
      const saved = await save(list)
      return { project, projects: [...saved] }
    })
  }

  async function projectUpdate(id, patch = {}) {
    return serialized(async () => {
      const list = [...ensureLoaded()]
      const idx = list.findIndex(entry => entry.id === id)
      if (idx === -1) throw notFound('Project not found')
      const current = list[idx]
      const next = { ...current }
      if (patch.name !== undefined) {
        const cleanName = clip(patch.name, MAX_NAME_CHARS)
        if (!cleanName) throw badRequest('Project name cannot be empty')
        next.name = cleanName
      }
      if (patch.rootDir !== undefined) {
        const normalizedDir = normalizeDir(patch.rootDir)
        if (!normalizedDir) throw badRequest('Project folder path cannot be empty')
        next.rootDir = normalizedDir
      }
      if (patch.vision !== undefined) next.vision = clip(patch.vision, MAX_VISION_CHARS)
      if (patch.riskPolicy !== undefined) {
        if (!RISK_POLICIES.has(patch.riskPolicy)) throw badRequest('Invalid risk policy')
        next.riskPolicy = patch.riskPolicy
      }
      next.updatedAt = Date.now()
      list[idx] = next
      const saved = await save(list)
      return { project: next, projects: [...saved] }
    })
  }

  async function projectDelete(id) {
    return serialized(async () => {
      const list = ensureLoaded()
      if (!list.some(entry => entry.id === id)) throw notFound('Project not found')
      const next = list.filter(entry => entry.id !== id)
      const saved = await save(next)
      return { deleted: id, projects: [...saved] }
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
  })
}

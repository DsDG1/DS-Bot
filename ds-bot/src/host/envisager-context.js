// Context collector for Envisager (Wish Tree). Strictly read-only with bounded
// file/character budgets, and strictly excludes private Bots from scope resolution
// and memory reads so privacy boundaries match the rest of DS Bot.
import { execFile as execFileCb } from 'node:child_process'
import { lstat, readdir, stat } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { readTextPrefix } from './local-store.js'
import { openWikiPromptBlock, searchOpenWiki } from './openwiki.js'

const execFile = promisify(execFileCb)

const IGNORE_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', '.next', 'coverage',
  '.turbo', '.cache', '.venv', 'venv', '__pycache__', 'target',
])
const MAX_TREE_ENTRIES = 80
const MAX_DOC_CHARS = 2_400
const MAX_MEMORY_CHARS = 2_400
const MAX_GIT_CHARS = 1_400
const MAX_OPENWIKI_CHARS = 1_500
const MAX_TOTAL_CHARS = 13_500
const GIT_TIMEOUT_MS = 3_000
const DOC_FILES = ['README.md', 'README.zh.md', 'AGENTS.md']

const clip = (text, max) => {
  const s = String(text ?? '').trim()
  if (s.length <= max) return s
  return `${s.slice(0, Math.max(0, max - 2)).trimEnd()} …`
}

const isPrivateBot = bot => bot?.private === true || Boolean(bot?.keptPrivate)

const own = (table, key) => (table != null && Object.hasOwn(table, key) ? table[key] : undefined)

export function normalizeFolderPath(raw) {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  return resolve(trimmed)
}

export function scopeKeyFor(resolved) {
  if (!resolved) return 'global'
  if (resolved.kind === 'project' && resolved.projectId) return `project:${resolved.projectId}`
  if (resolved.workDir) return `dir:${resolved.workDir}`
  if (resolved.kind === 'room' && resolved.roomId) return `room:${resolved.roomId}`
  if (resolved.kind === 'bot' && resolved.botId) return `bot:${resolved.botId}`
  return 'global'
}

export function persistentMainBotId(rt) {
  const state = rt.state
  const bots = state?.bots ?? {}
  const isEligible = (id) => {
    if (typeof id !== 'string' || id === '') return false
    const bot = own(bots, id)
    return bot !== undefined && !isPrivateBot(bot) && rt.isMain?.(id) === true
  }
  if (isEligible(state?.persistentBotId)) return state.persistentBotId
  for (const bot of Object.values(bots)) {
    if (bot?.id && isEligible(bot.id)) return bot.id
  }
  return undefined
}

export function resolveScope(rt, input = {}) {
  const raw = input !== null && typeof input === 'object' ? input : {}
  const kind = raw.kind === 'project' || raw.kind === 'folder' || raw.kind === 'bot' || raw.kind === 'room' ? raw.kind : 'blank'
  const state = rt.state ?? {}

  if (kind === 'project') {
    const projectId = typeof raw.projectId === 'string' ? raw.projectId.trim() : ''
    const proj = projectId ? rt.projectGet?.(projectId) : undefined
    if (!proj) throw Object.assign(new Error('Unknown project'), { code: 'bot/not-found' })
    const workDir = normalizeFolderPath(proj.rootDir)
    const out = {
      kind: 'project',
      projectId: proj.id,
      label: proj.name || proj.id,
      ...(workDir ? { workDir } : {}),
    }
    out.scopeKey = scopeKeyFor(out)
    return out
  }

  if (kind === 'bot') {
    const botId = typeof raw.botId === 'string' ? raw.botId.trim() : ''
    const bot = botId ? own(state.bots, botId) : undefined
    if (bot === undefined) throw Object.assign(new Error('Unknown Bot'), { code: 'bot/not-found' })
    if (isPrivateBot(bot)) throw Object.assign(new Error('Private Bots cannot be used in Envisager'), { code: 'bot/forbidden' })
    const workDir = normalizeFolderPath(bot.workDir)
    const out = {
      kind: 'bot',
      botId: bot.id,
      label: bot.name || bot.id,
      ...(workDir ? { workDir } : {}),
    }
    out.scopeKey = scopeKeyFor(out)
    return out
  }

  if (kind === 'room') {
    const roomId = typeof raw.roomId === 'string' ? raw.roomId.trim() : ''
    const room = roomId ? own(state.rooms, roomId) : undefined
    if (room === undefined) throw Object.assign(new Error('Unknown group chat'), { code: 'room/not-found' })
    const workDir = normalizeFolderPath(room.workDir)
    const out = {
      kind: 'room',
      roomId: room.id,
      label: room.name || room.id,
      ...(workDir ? { workDir } : {}),
    }
    out.scopeKey = scopeKeyFor(out)
    return out
  }

  if (kind === 'folder') {
    const workDir = normalizeFolderPath(raw.folder ?? raw.workDir)
    if (!workDir) throw Object.assign(new Error('Choose a valid folder path'), { code: 'bot/invalid' })
    if (rt.inData?.(workDir)) {
      throw Object.assign(new Error('DS Bot internal data folders cannot be used as Wish Tree context'), { code: 'bot/refused' })
    }
    if (rt.privateOwnerOf?.(workDir) !== undefined) {
      throw Object.assign(new Error('Private Bot folders cannot be used as Wish Tree context'), { code: 'bot/refused' })
    }
    const out = {
      kind: 'folder',
      workDir,
      label: basename(workDir) || workDir,
    }
    out.scopeKey = scopeKeyFor(out)
    return out
  }

  return {
    kind: 'blank',
    scopeKey: 'global',
    label: 'General',
  }
}

export function matchingExclusions(exclusions = [], scopeKey = 'global', extraKeys = []) {
  const keys = new Set(['global'])
  if (typeof scopeKey === 'string' && scopeKey !== '') keys.add(scopeKey)
  for (const key of extraKeys) {
    if (typeof key === 'string' && key !== '') keys.add(key)
  }
  return exclusions.filter(item => item && keys.has(item.scopeKey || 'global'))
}

async function readDirectoryTree(rootDir) {
  const st = await stat(rootDir).catch(() => undefined)
  if (!st?.isDirectory()) return undefined
  const lines = []
  const topEntries = await readdir(rootDir, { withFileTypes: true }).catch(() => [])
  topEntries.sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of topEntries) {
    if (lines.length >= MAX_TREE_ENTRIES) break
    if (IGNORE_DIRS.has(entry.name) || entry.isSymbolicLink()) continue
    if (entry.isDirectory()) {
      lines.push(`${entry.name}/`)
      const subDir = join(rootDir, entry.name)
      const subEntries = await readdir(subDir, { withFileTypes: true }).catch(() => [])
      subEntries.sort((a, b) => a.name.localeCompare(b.name))
      for (const sub of subEntries) {
        if (lines.length >= MAX_TREE_ENTRIES) break
        if (IGNORE_DIRS.has(sub.name) || sub.isSymbolicLink()) continue
        lines.push(`  ${sub.name}${sub.isDirectory() ? '/' : ''}`)
      }
    } else {
      lines.push(entry.name)
    }
  }
  if (lines.length === 0) return undefined
  return lines.join('\n')
}

async function readDocExcerpts(rootDir) {
  const sections = []
  let used = 0
  for (const name of DOC_FILES) {
    if (used >= MAX_DOC_CHARS) break
    const filePath = join(rootDir, name)
    const info = await lstat(filePath).catch(() => undefined)
    if (!info?.isFile() || info.isSymbolicLink()) continue
    const raw = await readTextPrefix(filePath, MAX_DOC_CHARS * 4).catch(() => '')
    if (raw.trim() === '') continue
    const remain = MAX_DOC_CHARS - used
    const excerpt = clip(raw, Math.min(remain, 1_400))
    sections.push(`### ${name}\n${excerpt}`)
    used += excerpt.length
  }
  return sections.length > 0 ? sections.join('\n\n') : undefined
}

async function readGitLog(rootDir) {
  try {
    const { stdout } = await execFile('git', ['log', '-n', '15', '--oneline'], {
      cwd: rootDir,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 128 * 1024,
      windowsHide: true,
    })
    const trimmed = String(stdout ?? '').trim()
    return trimmed === '' ? undefined : clip(trimmed, MAX_GIT_CHARS)
  } catch {
    return undefined
  }
}

async function readMemoryExcerpt(rt, resolvedScope) {
  const home = rt.home
  if (typeof home !== 'string' || home === '') return undefined
  const candidates = []
  if (resolvedScope.kind === 'room' && resolvedScope.roomId) {
    candidates.push({ label: `Group memory (${resolvedScope.label})`, file: join(home, 'memory', 'groups', resolvedScope.roomId, 'MEMORY.md') })
  } else if (resolvedScope.kind === 'bot' && resolvedScope.botId) {
    const bot = own(rt.state?.bots, resolvedScope.botId)
    if (bot && !isPrivateBot(bot)) {
      candidates.push({ label: `Bot memory (${resolvedScope.label})`, file: join(home, 'memory', 'bots', resolvedScope.botId, 'MEMORY.md') })
    }
  } else {
    const mainId = persistentMainBotId(rt)
    if (mainId) {
      candidates.push({ label: 'Primary assistant memory', file: join(home, 'memory', 'bots', mainId, 'MEMORY.md') })
    }
  }
  const chunks = []
  let used = 0
  for (const item of candidates) {
    if (used >= MAX_MEMORY_CHARS) break
    const info = await lstat(item.file).catch(() => undefined)
    if (!info?.isFile() || info.isSymbolicLink()) continue
    const raw = await readTextPrefix(item.file, MAX_MEMORY_CHARS * 4).catch(() => '')
    if (raw.trim() === '') continue
    const excerpt = clip(raw, MAX_MEMORY_CHARS - used)
    chunks.push(`### ${item.label}\n${excerpt}`)
    used += excerpt.length
  }
  return chunks.length > 0 ? chunks.join('\n\n') : undefined
}

export async function collectProjectContext(rt, resolvedScope, exclusions = []) {
  const sections = []
  const matchedProject = resolvedScope.projectId
    ? rt.projectGet?.(resolvedScope.projectId)
    : (resolvedScope.workDir ? rt.projectForWorkDir?.(resolvedScope.workDir) : undefined)

  if (resolvedScope.workDir) {
    const [tree, docs, gitLog] = await Promise.all([
      readDirectoryTree(resolvedScope.workDir),
      readDocExcerpts(resolvedScope.workDir),
      readGitLog(resolvedScope.workDir),
    ])
    sections.push(`## Bound folder\nPath: ${resolvedScope.workDir}`)
    if (tree) sections.push(`## Directory layout (depth 2)\n${tree}`)
    if (docs) sections.push(`## Project docs\n${docs}`)
    if (gitLog) sections.push(`## Recent git commits\n${gitLog}`)
  }

  const managedDir = matchedProject?.id ? rt.wikiManagedOpenWikiDir?.(matchedProject.id) : undefined
  const openwikiRoots = [resolvedScope.workDir, matchedProject?.rootDir]
    .filter((dir, index, list) => typeof dir === 'string' && dir !== '' && list.indexOf(dir) === index)
  for (const root of openwikiRoots) {
    const block = openWikiPromptBlock(root, { maxChars: MAX_OPENWIKI_CHARS, now: Date.now(), managedDir })
    if (block) {
      sections.push(block)
      break
    }
  }

  const memory = await readMemoryExcerpt(rt, resolvedScope)
  if (memory) sections.push(`## Relevant memory\n${memory}`)

  if (typeof rt.wikiReadDoc === 'function') {
    const personal = await rt.wikiReadDoc({ scope: 'personal' }).catch(() => null)
    if (personal?.content?.trim()) {
      sections.push(`## Personal Wiki preferences\n${clip(personal.content, 1_000)}`)
    }
    if (matchedProject) {
      const wikiChunks = []
      if (matchedProject.vision) wikiChunks.push(`Vision: ${matchedProject.vision}`)
      for (const docKey of ['vision', 'architecture', 'decisions', 'known-issues']) {
        const doc = await rt.wikiReadDoc({ scope: 'project', projectId: matchedProject.id, docKey }).catch(() => null)
        if (doc?.content?.trim()) {
          wikiChunks.push(`### ${docKey}\n${clip(doc.content, 900)}`)
        }
      }
      if (wikiChunks.length > 0) {
        sections.push(`## Living Wiki (${matchedProject.name})\n${clip(wikiChunks.join('\n\n'), 2_800)}`)
      }
    }
  }

  if (resolvedScope.kind === 'blank') {
    const visibleBots = Object.values(rt.state?.bots ?? {})
      .filter(bot => bot && !isPrivateBot(bot))
      .map(bot => `- ${bot.name}${bot.role ? ` (${bot.role})` : ''}`)
      .slice(0, 12)
    const visibleRooms = Object.values(rt.state?.rooms ?? {})
      .filter(room => room?.name)
      .map(room => `- ${room.name}`)
      .slice(0, 12)
    if (visibleBots.length > 0) sections.push(`## Available non-private Bots\n${visibleBots.join('\n')}`)
    if (visibleRooms.length > 0) sections.push(`## Existing groups\n${visibleRooms.join('\n')}`)
  }

  const extraKeys = []
  if (resolvedScope.workDir) extraKeys.push(`dir:${resolvedScope.workDir}`)
  if (matchedProject?.id) extraKeys.push(`project:${matchedProject.id}`)
  if (matchedProject?.rootDir) extraKeys.push(`dir:${matchedProject.rootDir}`)
  const matched = matchingExclusions(exclusions, resolvedScope.scopeKey, extraKeys)
  if (matched.length > 0) {
    const lines = matched.slice(-40).map(item => (item.reason ? `- ${item.label} (reason: ${item.reason})` : `- ${item.label}`))
    sections.push(`## Hard exclusions (do NOT propose these again)\n${lines.join('\n')}`)
  }

  return clip(sections.join('\n\n'), MAX_TOTAL_CHARS)
}

/**
 * Retrieve targeted Living Wiki + OpenWiki excerpts matching terms from the
 * currently selected wish branch so fast `grow`/`reroll` steps stay grounded.
 */
export async function collectBranchKnowledge(rt, resolvedScope, queryText = '', { maxChars = 1_600 } = {}) {
  const rawTerms = String(queryText ?? '')
    .replace(/[^\p{L}\p{N}_-]+/gu, ' ')
    .split(/\s+/)
    .map(token => token.trim())
    .filter(token => token.length >= 2)
  if (rawTerms.length === 0) return ''

  const terms = [...new Set(rawTerms)].slice(0, 5)
  const matchedProject = resolvedScope?.projectId
    ? rt.projectGet?.(resolvedScope.projectId)
    : (resolvedScope?.workDir ? rt.projectForWorkDir?.(resolvedScope.workDir) : undefined)
  const managedDir = matchedProject?.id ? rt.wikiManagedOpenWikiDir?.(matchedProject.id) : undefined
  const snippets = []
  const seen = new Set()
  let used = 0

  const addSnippet = (label, snippet) => {
    const clean = clip(snippet, 260)
    const key = `${label}::${clean.toLowerCase()}`
    if (!clean || seen.has(key) || used >= maxChars) return
    const line = `- [${label}] ${clean}`
    if (used + line.length + 1 > maxChars) return
    seen.add(key)
    snippets.push(line)
    used += line.length + 1
  }

  for (const term of terms) {
    if (used >= maxChars) break
    if (typeof rt.wikiSearch === 'function') {
      const res = await rt.wikiSearch({
        query: term,
        ...(matchedProject?.id ? { projectId: matchedProject.id } : {}),
      }).catch(() => ({ hits: [] }))
      for (const hit of Array.isArray(res?.hits) ? res.hits.slice(0, 3) : []) {
        addSnippet(hit.label ?? hit.docKey ?? 'wiki', hit.snippet ?? '')
      }
    } else if (resolvedScope?.workDir || managedDir) {
      const hits = searchOpenWiki(resolvedScope?.workDir ?? '', {
        query: term,
        projectId: matchedProject?.id,
        limit: 3,
        managedDir,
      })
      for (const hit of hits) {
        addSnippet(`OpenWiki: ${hit.title ?? hit.path}`, hit.snippet ?? '')
      }
    }
  }

  return snippets.length > 0
    ? `## Relevant knowledge hits for this branch\n${snippets.join('\n')}`
    : ''
}

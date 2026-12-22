// Read-only adapter for project-bundled OpenWiki (OKF v0.3) knowledge bases.
// OpenWiki keeps a Markdown wiki inside the repository (default `openwiki/`, or the
// directory named by `.openwiki.json`). DS Bot only reads those files; it never
// writes into a project repository.
import { execFile as execFileCb } from 'node:child_process'
import { closeSync, existsSync, lstatSync, openSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { writeJsonAtomic, writeTextAtomic } from './local-store.js'

const execFile = promisify(execFileCb)

export const OPENWIKI_CONFIG_FILE = '.openwiki.json'
export const DEFAULT_OPENWIKI_DIR = 'openwiki'
export const OPENWIKI_IGNORE_FILE = '.openwikiignore'
const CLI_CACHE_TTL_MS = 60_000
let cliProbeCache = null

const MAX_CONFIG_BYTES = 8 * 1024
const MAX_INDEX_BYTES = 32 * 1024
const MAX_GUIDE_BYTES = 16 * 1024
const MAX_PAGE_HEAD_BYTES = 8 * 1024
const MAX_PAGE_BYTES = 64 * 1024
const MAX_PAGES = 200
const MAX_PROMPT_PAGES = 14
const MAX_WALK_ENTRIES = 600
const MAX_WALK_DEPTH = 4
const MAX_SEARCH_SCAN_BYTES = 1024 * 1024
const MAX_DIGEST_EXCERPT = 900

const SPECIAL_FILES = ['index.md', 'quickstart.md', 'INSTRUCTIONS.md']

const hasControlChars = (text) => {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

const clip = (text, max) => {
  const value = String(text ?? '').trim()
  if (value.length <= max) return value
  return `${value.slice(0, Math.max(0, max - 1)).trimEnd()}…`
}

const cleanExcerpt = (text, max) => clip(
  String(text ?? '').replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim(),
  max,
)

function readTextPrefixSync(filePath, maxBytes) {
  const limit = Number.isFinite(maxBytes) ? Math.floor(maxBytes) : 0
  if (limit <= 0) return ''
  let fd
  try {
    const info = lstatSync(filePath)
    if (!info.isFile() || info.isSymbolicLink() || info.size <= 0) return ''
    fd = openSync(filePath, 'r')
    const size = Math.min(info.size, limit)
    const buffer = Buffer.allocUnsafe(size)
    const bytesRead = readSync(fd, buffer, 0, size, 0)
    return buffer.toString('utf8', 0, bytesRead)
  } catch {
    return ''
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
  }
}

function safeStat(filePath) {
  try {
    const info = lstatSync(filePath)
    return info.isSymbolicLink() ? undefined : info
  } catch {
    return undefined
  }
}

function safeRootStat(filePath) {
  try {
    return statSync(filePath)
  } catch {
    return undefined
  }
}

export function validateWikiDirectory(raw) {
  if (typeof raw !== 'string') return undefined
  const text = raw.replace(/\\/g, '/')
  if (text === '' || text.length > 240) return undefined
  if (hasControlChars(text)) return undefined
  if (text.startsWith('/') || /^[A-Za-z]:/.test(text)) return undefined
  const segments = text.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..' || segment === '.git') return undefined
    if (segment !== segment.trim()) return undefined
    if (/[<>:"|?*]/.test(segment)) return undefined
  }
  return segments.join('/')
}

function assertContainedNoSymlink(rootDir, targetPath) {
  const root = resolve(String(rootDir ?? ''))
  const target = resolve(String(targetPath ?? ''))
  if (!(target === root || target.startsWith(`${root}${sep}`))) return false
  let rootReal
  try {
    rootReal = realpathSync(root)
  } catch {
    return false
  }
  const rel = target.slice(root.length).replace(/^[\\/]+/, '')
  if (rel !== '') {
    let cursor = root
    for (const seg of rel.split(/[\\/]+/)) {
      if (!seg || seg === '.') continue
      if (seg === '..') return false
      cursor = join(cursor, seg)
      try {
        const st = lstatSync(cursor)
        if (st.isSymbolicLink()) return false
      } catch (err) {
        if (err?.code === 'ENOENT') break
        return false
      }
    }
  }
  let check = target
  while (true) {
    try {
      const resolved = realpathSync(check)
      return resolved === rootReal || resolved.startsWith(`${rootReal}${sep}`)
    } catch (err) {
      if (err?.code !== 'ENOENT') return false
      const parent = resolve(check, '..')
      if (parent === check) return false
      check = parent
    }
  }
}

function unquoteScalar(raw) {
  const text = String(raw ?? '').trim()
  if (text === '') return ''
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    const inner = text.slice(1, -1)
    if (text.startsWith('"')) {
      return inner.replace(/\\([\\nrt"'])/g, (_m, ch) => {
        if (ch === 'n') return '\n'
        if (ch === 'r') return '\r'
        if (ch === 't') return '\t'
        return ch
      })
    }
    return inner.replace(/''/g, "'")
  }
  if (text === 'true') return true
  if (text === 'false') return false
  if (text === 'null' || text === '~') return null
  if (/^-?(?:\d+|\d*\.\d+)(?:e[+-]?\d+)?$/i.test(text)) return Number(text)
  return text
}

function splitFlowList(inner) {
  const parts = []
  let current = ''
  let quote = ''
  let depth = 0
  for (const ch of inner) {
    if (quote !== '') {
      current += ch
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      current += ch
      continue
    }
    if (ch === '[' || ch === '{') depth += 1
    if (ch === ']' || ch === '}') depth = Math.max(0, depth - 1)
    if (ch === ',' && depth === 0) {
      parts.push(current)
      current = ''
      continue
    }
    current += ch
  }
  if (current.trim() !== '') parts.push(current)
  return parts.map(part => unquoteScalar(part.trim()))
}

function parseScalarOrFlow(raw) {
  const text = String(raw ?? '').trim()
  if (text.startsWith('[') && text.endsWith(']')) {
    const inner = text.slice(1, -1).trim()
    return inner === '' ? [] : splitFlowList(inner)
  }
  return unquoteScalar(text)
}

function parseKeyValueLine(line) {
  const match = /^([A-Za-z0-9_.-]+):(?:[ \t]*(.*))?$/.exec(line)
  if (!match) return undefined
  return { key: match[1], value: match[2] ?? '' }
}

function parseListBlock(lines) {
  const items = []
  let current
  let scalarItem = false
  const flush = () => {
    if (current !== undefined && current !== null) items.push(current)
    current = undefined
    scalarItem = false
  }
  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    if (trimmed === '-' || trimmed.startsWith('- ')) {
      flush()
      const rest = trimmed === '-' ? '' : trimmed.slice(2).trim()
      const pair = parseKeyValueLine(rest)
      if (rest === '') {
        current = {}
      } else if (pair) {
        current = { [pair.key]: parseScalarOrFlow(pair.value) }
      } else {
        current = parseScalarOrFlow(rest)
        scalarItem = true
      }
      continue
    }
    if (scalarItem) continue
    if (current === undefined) current = {}
    if (current !== null && typeof current === 'object' && !Array.isArray(current)) {
      const pair = parseKeyValueLine(trimmed)
      if (pair) current[pair.key] = parseScalarOrFlow(pair.value)
    }
  }
  flush()
  return items
}

function parseObjectBlock(lines) {
  const out = {}
  let pendingKey
  let pendingLines = []
  const flushPending = () => {
    if (pendingKey === undefined) return
    const nested = pendingLines.filter(line => line.trim() !== '')
    if (nested.some(line => /^\s*-/.test(line))) out[pendingKey] = parseListBlock(nested)
    else if (nested.length > 0) out[pendingKey] = parseObjectBlock(nested)
    pendingKey = undefined
    pendingLines = []
  }
  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    const pair = parseKeyValueLine(trimmed)
    if (!pair) {
      pendingLines.push(rawLine)
      continue
    }
    flushPending()
    if (pair.value.trim() === '' && !rawLine.endsWith(':')) {
      // handled below
    }
    if (pair.value.trim() === '') {
      pendingKey = pair.key
      pendingLines = []
    } else {
      out[pair.key] = parseScalarOrFlow(pair.value)
    }
  }
  flushPending()
  return out
}

function parseNestedValue(rawValue, nestedLines) {
  const inline = rawValue.trim()
  if (inline === '|' || inline === '>' || inline === '|-' || inline === '>-') {
    const joined = nestedLines.map(line => line.trim()).filter(Boolean)
    return inline.startsWith('>') ? joined.join(' ') : joined.join('\n')
  }
  if (inline !== '') return parseScalarOrFlow(inline)
  if (nestedLines.length === 0) return ''
  if (nestedLines.some(line => /^\s*-/.test(line))) return parseListBlock(nestedLines)
  return parseObjectBlock(nestedLines)
}

function parseFrontmatterYaml(raw) {
  const meta = {}
  const lines = String(raw ?? '').replace(/\r\n/g, '\n').split('\n')
  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    index += 1
    if (line.trim() === '' || line.trim().startsWith('#')) continue
    if (/^[ \t]/.test(line)) continue
    const match = /^([A-Za-z0-9_.-]+):(?:[ \t]*(.*))?$/.exec(line)
    if (!match) continue
    const key = match[1]
    const inline = match[2] ?? ''
    const nested = []
    while (index < lines.length) {
      const next = lines[index]
      if (next.trim() === '') {
        nested.push(next)
        index += 1
        continue
      }
      if (next.trim().startsWith('#')) {
        index += 1
        continue
      }
      if (/^[ \t]/.test(next) || next.trim().startsWith('-')) {
        nested.push(next)
        index += 1
        continue
      }
      break
    }
    meta[key] = parseNestedValue(inline, nested)
  }
  return meta
}

export function parseOpenWikiFrontmatter(raw) {
  const text = String(raw ?? '').replace(/\r\n/g, '\n')
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(text)
  if (!match) return { meta: {}, body: text }
  return { meta: parseFrontmatterYaml(match[1]), body: text.slice(match[0].length) }
}

function parseTime(value) {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const parsed = Date.parse(value.trim())
  return Number.isFinite(parsed) ? parsed : undefined
}

function pageMetaOf(meta, relPath, body, now) {
  const title = clip(
    typeof meta.title === 'string' && meta.title.trim() !== ''
      ? meta.title
      : (firstHeading(body) || relPath.split('/').pop().replace(/\.md$/i, '')),
    120,
  )
  const description = typeof meta.description === 'string' ? clip(meta.description, 240) : ''
  const type = typeof meta.type === 'string' ? clip(meta.type, 60) : ''
  const status = typeof meta.status === 'string' ? clip(meta.status.toLowerCase(), 40) : ''
  const staleAfter = typeof meta.stale_after === 'string' && meta.stale_after.trim() !== ''
    ? clip(meta.stale_after, 60)
    : ''
  const staleAt = parseTime(staleAfter)
  const stale = staleAt !== undefined && staleAt < now
  const tags = Array.isArray(meta.tags)
    ? meta.tags.map(tag => clip(String(tag ?? ''), 40)).filter(Boolean).slice(0, 12)
    : []
  const generated = meta.generated !== null && typeof meta.generated === 'object' ? meta.generated : undefined
  const sources = Array.isArray(meta.sources)
    ? meta.sources
        .filter(item => item !== null && item !== undefined)
        .map(item => {
          if (typeof item === 'string') return { id: clip(item, 200) }
          if (typeof item === 'object') {
            return {
              ...(typeof item.id === 'string' ? { id: clip(item.id, 200) } : {}),
              ...(typeof item.resource === 'string' ? { resource: clip(item.resource, 300) } : {}),
            }
          }
          return null
        })
        .filter(Boolean)
        .slice(0, 20)
    : []
  return {
    title,
    description,
    type,
    status,
    staleAfter,
    stale,
    tags,
    ...(sources.length > 0 ? { sources } : {}),
    ...(generated ? { generated } : {}),
  }
}

function firstHeading(body) {
  const match = /^#\s+(.+)$/m.exec(String(body ?? ''))
  return match ? match[1].trim() : ''
}

function walkMarkdownFiles(dir) {
  const out = []
  let scanned = 0
  const walk = (currentDir, relParts, depth) => {
    if (out.length >= MAX_PAGES || depth > MAX_WALK_DEPTH) return
    let entries
    try {
      entries = readdirSync(currentDir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (out.length >= MAX_PAGES || scanned >= MAX_WALK_ENTRIES) break
      const name = entry.name
      if (name.startsWith('.') || name === 'node_modules' || name === '.git') continue
      if (entry.isSymbolicLink()) continue
      scanned += 1
      const nextParts = [...relParts, name]
      if (entry.isDirectory()) {
        walk(join(currentDir, name), nextParts, depth + 1)
        continue
      }
      if (!entry.isFile()) continue
      if (!name.toLowerCase().endsWith('.md')) continue
      if (relParts.length === 0 && SPECIAL_FILES.includes(name)) continue
      out.push(nextParts.join('/'))
    }
  }
  walk(dir, [], 0)
  return out
}

export function discoverOpenWiki(rootDir) {
  if (typeof rootDir !== 'string' || rootDir.trim() === '') {
    return { detected: false, reason: 'no-root', configured: false }
  }
  const root = resolve(rootDir.trim())
  const rootStat = safeRootStat(root)
  if (!rootStat?.isDirectory()) {
    return { detected: false, reason: 'no-root', configured: false }
  }
  let configured = false
  let dirRelative = DEFAULT_OPENWIKI_DIR
  let configError = ''
  const configPath = join(root, OPENWIKI_CONFIG_FILE)
  if (safeStat(configPath)?.isFile()) {
    const raw = readTextPrefixSync(configPath, MAX_CONFIG_BYTES)
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      parsed = undefined
      configError = 'invalid-config'
    }
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (parsed.wikiDirectory === undefined) {
        // OpenWiki treats a missing field as the default directory.
      } else if (typeof parsed.wikiDirectory === 'string') {
        const validated = validateWikiDirectory(parsed.wikiDirectory)
        if (validated !== undefined) {
          dirRelative = validated
          configured = true
        } else {
          configError = 'invalid-wiki-directory'
        }
      } else {
        configError = 'invalid-wiki-directory'
      }
    } else if (parsed !== undefined && parsed !== null && (typeof parsed !== 'object' || Array.isArray(parsed))) {
      configError = 'invalid-config'
    }
  }

  const dir = resolve(root, dirRelative)
  if (!(dir === root || dir.startsWith(`${root}${sep}`)) || !assertContainedNoSymlink(root, dir)) {
    return { detected: false, reason: 'invalid-wiki-directory', root, rootDir: root, configured: false, configError: configError || 'symlink-escape' }
  }
  const dirStat = safeStat(dir)
  if (!dirStat?.isDirectory()) {
    return { detected: false, reason: 'missing', root, rootDir: root, dirRelative, dir, configured, ...(configError ? { configError } : {}) }
  }
  const hasKnown = SPECIAL_FILES.some(name => safeStat(join(dir, name))?.isFile())
    || safeStat(join(dir, '.page-manifest.json'))?.isFile()
  if (!hasKnown && walkMarkdownFiles(dir).length === 0) {
    return { detected: false, reason: 'empty', root, rootDir: root, dirRelative, dir, configured, ...(configError ? { configError } : {}) }
  }
  return {
    detected: true,
    root,
    rootDir: root,
    dirRelative,
    dir,
    configured,
    ...(configError ? { configError } : {}),
  }
}

function resolvePageTarget(info, inputPath) {
  if (typeof inputPath !== 'string') return undefined
  const raw = inputPath.trim()
  if (raw === '' || hasControlChars(raw)) return undefined
  let normalized = raw.replace(/\\/g, '/')
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) return undefined
  if (info.dirRelative && normalized.startsWith(`${info.dirRelative}/`)) {
    normalized = normalized.slice(info.dirRelative.length + 1)
  }
  const segments = normalized.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..' || segment === '.git') return undefined
  }
  if (!normalized.toLowerCase().endsWith('.md')) return undefined
  const filePath = resolve(info.dir, ...segments)
  if (!(filePath === info.dir || filePath.startsWith(`${info.dir}${sep}`))) return undefined
  if (!assertContainedNoSymlink(info.dir, filePath)) return undefined
  return { relPath: segments.join('/'), filePath }
}

function readPage(info, relPath, { full = false, now = Date.now() } = {}) {
  const target = resolvePageTarget(info, relPath)
  if (!target) return undefined
  if (!safeStat(target.filePath)?.isFile()) return undefined
  const raw = readTextPrefixSync(target.filePath, full ? MAX_PAGE_BYTES : MAX_PAGE_HEAD_BYTES)
  if (raw.trim() === '') return undefined
  const { meta, body } = parseOpenWikiFrontmatter(raw)
  const parsed = pageMetaOf(meta, target.relPath, body, now)
  return {
    path: target.relPath,
    ...parsed,
    body,
    excerpt: cleanExcerpt(body, 180),
    ...(full ? { content: body.trim(), meta } : {}),
  }
}

function resolveManagedOpenWiki(managedDir) {
  if (typeof managedDir !== 'string' || managedDir.trim() === '') return undefined
  const dir = resolve(managedDir.trim())
  const dirStat = safeStat(dir)
  if (!dirStat?.isDirectory()) return undefined
  const hasKnown = SPECIAL_FILES.some(name => safeStat(join(dir, name))?.isFile())
    || safeStat(join(dir, '.last-update.json'))?.isFile()
  if (!hasKnown && walkMarkdownFiles(dir).length === 0) return undefined
  return {
    detected: true,
    source: 'managed',
    root: dir,
    rootDir: dir,
    dirRelative: DEFAULT_OPENWIKI_DIR,
    dir,
    configured: false,
  }
}

export function detectRepoOpenWikiSignals(rootDir) {
  if (typeof rootDir !== 'string' || rootDir.trim() === '') return { detected: false, signals: [] }
  const root = resolve(rootDir.trim())
  if (!safeRootStat(root)?.isDirectory()) return { detected: false, signals: [] }
  const signals = []
  const info = discoverOpenWiki(root)
  if (safeStat(join(root, OPENWIKI_CONFIG_FILE))?.isFile()) signals.push('.openwiki.json')
  if (safeStat(join(root, OPENWIKI_IGNORE_FILE))?.isFile()) signals.push('.openwikiignore')
  if (info.detected) {
    signals.push(`${info.dirRelative}/`)
    if (safeStat(join(info.dir, '.page-manifest.json'))?.isFile()) signals.push('.page-manifest.json')
    if (safeStat(join(info.dir, '.last-update.json'))?.isFile()) signals.push('.last-update.json')
  }
  for (const agentDoc of ['AGENTS.md', 'CLAUDE.md']) {
    const filePath = join(root, agentDoc)
    if (!safeStat(filePath)?.isFile()) continue
    const head = readTextPrefixSync(filePath, 16 * 1024)
    if (/\bopenwiki\b/i.test(head)) signals.push(`${agentDoc} (openwiki)`)
  }
  return {
    detected: info.detected || signals.length > 0,
    wikiDetected: info.detected,
    ...(info.detected ? { dirRelative: info.dirRelative, configured: info.configured } : {}),
    signals,
  }
}

export async function detectOpenWikiCli({ pathEnv = process.env.PATH, extraDirs = [], skipVersion = false, refresh = false } = {}) {
  const now = Date.now()
  if (!refresh && !skipVersion && pathEnv === process.env.PATH && extraDirs.length === 0 && cliProbeCache && now - cliProbeCache.checkedAt < CLI_CACHE_TTL_MS) {
    return cliProbeCache.value
  }
  const home = homedir()
  const searchDirs = [
    ...(typeof pathEnv === 'string' ? pathEnv.split(delimiter) : []),
    ...extraDirs,
    join(home, '.npm-global', 'bin'),
    '/usr/local/bin',
    join(home, '.local', 'bin'),
    join(home, '.bun', 'bin'),
  ].filter((dir, idx, list) => typeof dir === 'string' && dir.trim() !== '' && list.indexOf(dir) === idx)

  const binNames = process.platform === 'win32' ? ['openwiki.cmd', 'openwiki.exe', 'openwiki'] : ['openwiki']
  let foundPath = null
  for (const dir of searchDirs) {
    for (const name of binNames) {
      const candidate = join(dir, name)
      try {
        if (existsSync(candidate) && statSync(candidate).isFile()) {
          foundPath = candidate
          break
        }
      } catch {
        // ignore unreadable entries
      }
    }
    if (foundPath) break
  }

  let version = null
  if (foundPath && !skipVersion) {
    try {
      const { stdout, stderr } = await execFile(foundPath, ['--version'], {
        timeout: 2_000,
        maxBuffer: 32 * 1024,
        windowsHide: true,
      })
      const raw = String(stdout || stderr || '').trim().split('\n')[0]
      if (raw) version = clip(raw, 80)
    } catch {
      version = null
    }
  }

  const value = {
    installed: Boolean(foundPath),
    ...(foundPath ? { path: foundPath } : {}),
    ...(version ? { version } : {}),
  }
  if (!skipVersion && pathEnv === process.env.PATH && extraDirs.length === 0) {
    cliProbeCache = { checkedAt: now, value }
  }
  return value
}

export function discoverGlobalOpenWiki({ openwikiHome, now = Date.now(), maxPages = 60 } = {}) {
  const base = typeof openwikiHome === 'string' && openwikiHome.trim() !== ''
    ? resolve(openwikiHome.trim())
    : (typeof process.env.OPENWIKI_HOME === 'string' && process.env.OPENWIKI_HOME.trim() !== ''
        ? resolve(process.env.OPENWIKI_HOME.trim())
        : join(homedir(), '.openwiki'))
  const baseStat = safeRootStat(base)
  if (!baseStat?.isDirectory()) {
    return { detected: false, homeDir: base, hasConfig: false, hasInstructions: false, hasWiki: false, pages: [], pageCount: 0, staleCount: 0 }
  }
  const hasConfig = Boolean(safeStat(join(base, 'config.json'))?.isFile())
  const hasInstructions = Boolean(safeStat(join(base, 'INSTRUCTIONS.md'))?.isFile())
  const wikiDir = join(base, 'wiki')
  const wikiInfo = resolveManagedOpenWiki(wikiDir)
  let pages = []
  let pageCount = 0
  let staleCount = 0
  let indexExcerpt = ''
  if (wikiInfo) {
    const idxRaw = readTextPrefixSync(join(wikiDir, 'index.md'), MAX_INDEX_BYTES)
    if (idxRaw.trim()) {
      indexExcerpt = cleanExcerpt(parseOpenWikiFrontmatter(idxRaw).body, MAX_DIGEST_EXCERPT)
    }
    const files = walkMarkdownFiles(wikiDir)
    pageCount = files.length
    for (const relPath of files.slice(0, maxPages)) {
      const page = readPage(wikiInfo, relPath, { full: false, now })
      if (!page) continue
      pages.push({
        path: page.path,
        title: page.title,
        description: page.description,
        type: page.type,
        status: page.status,
        stale: page.stale,
        staleAfter: page.staleAfter,
        tags: page.tags,
        excerpt: page.excerpt,
      })
    }
    staleCount = pages.filter(p => p.stale).length
  }
  const instructionsExcerpt = hasInstructions
    ? cleanExcerpt(parseOpenWikiFrontmatter(readTextPrefixSync(join(base, 'INSTRUCTIONS.md'), MAX_GUIDE_BYTES)).body, 600)
    : ''
  return {
    detected: hasConfig || hasInstructions || Boolean(wikiInfo),
    homeDir: base,
    hasConfig,
    hasInstructions,
    hasWiki: Boolean(wikiInfo),
    ...(wikiInfo ? { wikiDir } : {}),
    ...(indexExcerpt ? { indexExcerpt } : {}),
    ...(instructionsExcerpt ? { instructionsExcerpt } : {}),
    pages,
    pageCount,
    staleCount,
  }
}

export function readOpenWikiPageFromDir(wikiRootDir, relPath, { now = Date.now(), source = 'personal' } = {}) {
  const info = resolveManagedOpenWiki(wikiRootDir)
  if (!info) return undefined
  const page = readPage(info, relPath, { full: true, now })
  if (!page) return undefined
  return {
    path: page.path,
    source,
    title: page.title,
    description: page.description,
    type: page.type,
    status: page.status,
    stale: page.stale,
    staleAfter: page.staleAfter,
    tags: page.tags,
    ...(page.sources ? { sources: page.sources } : {}),
    content: page.content,
    meta: page.meta,
  }
}

function resolveEffectiveOpenWiki(rootDir, managedDir) {
  const repoInfo = rootDir ? discoverOpenWiki(rootDir) : { detected: false, reason: 'no-root', configured: false }
  const managedInfo = resolveManagedOpenWiki(managedDir)
  if (repoInfo.detected) {
    return {
      active: { ...repoInfo, source: 'repo' },
      repoDetected: true,
      managedDetected: Boolean(managedInfo),
    }
  }
  if (managedInfo) {
    return {
      active: managedInfo,
      repoDetected: false,
      managedDetected: true,
    }
  }
  return {
    active: repoInfo,
    repoDetected: false,
    managedDetected: false,
  }
}

function sanitizeOkfRelativePath(rawPath) {
  const cleaned = String(rawPath ?? '').trim().replace(/\\/g, '/').replace(/^openwiki\//i, '')
  if (!cleaned || cleaned.length > 180 || hasControlChars(cleaned)) return undefined
  if (cleaned.startsWith('/') || /^[A-Za-z]:/.test(cleaned)) return undefined
  const normalized = cleaned.toLowerCase().endsWith('.md') ? cleaned : `${cleaned}.md`
  const segments = normalized.split('/')
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..' || segment === '.git') return undefined
    if (/[<>:"|?*]/.test(segment)) return undefined
  }
  return segments.join('/')
}

function yamlQuote(value) {
  return JSON.stringify(String(value ?? '').replace(/\s+/g, ' ').trim())
}

function formatOkfPage({ type = 'concept', title, description = '', tags = [], status = 'stable', staleAfter, sources = [], commitSha, nowIso, body }) {
  const fm = ['---', 'okf_version: "0.3"']
  if (type) fm.push(`type: ${yamlQuote(clip(type, 40))}`)
  if (title) fm.push(`title: ${yamlQuote(clip(title, 120))}`)
  if (description) fm.push(`description: ${yamlQuote(clip(description, 240))}`)
  const cleanTags = Array.isArray(tags) ? tags.map(t => clip(String(t ?? ''), 40)).filter(Boolean).slice(0, 12) : []
  if (cleanTags.length > 0) {
    fm.push('tags:')
    for (const tag of cleanTags) fm.push(`  - ${yamlQuote(tag)}`)
  }
  const safeStatus = /^[a-z0-9_-]{1,32}$/i.test(String(status || '').trim())
    ? String(status).trim()
    : yamlQuote(clip(String(status || 'stable').replace(/[\r\n]+/g, ' '), 40))
  fm.push(`status: ${safeStatus}`)
  if (staleAfter) fm.push(`stale_after: ${staleAfter}`)
  fm.push('generated:')
  fm.push('  by: ds-bot-openwiki')
  fm.push(`  at: ${nowIso}`)
  if (commitSha) fm.push(`  commit: ${yamlQuote(clip(commitSha, 40))}`)
  const cleanSources = Array.isArray(sources)
    ? sources
        .map(src => (typeof src === 'string' ? clip(src, 200) : clip(src?.id ?? src?.resource ?? '', 200)))
        .filter(Boolean)
        .slice(0, 16)
    : []
  if (cleanSources.length > 0) {
    fm.push('sources:')
    for (const src of cleanSources) fm.push(`  - id: ${yamlQuote(src)}`)
  }
  fm.push('---', '')
  const trimmedBody = String(body ?? '').trim()
  return `${fm.join('\n')}\n${trimmedBody}\n`
}

export async function writeOkfPages(targetDir, { title = 'Project Wiki', quickstart = '', pages = [], commitSha = '', staleDays = 90 } = {}) {
  const root = resolve(String(targetDir ?? ''))
  try {
    if (existsSync(root) && lstatSync(root).isSymbolicLink()) {
      throw new Error(`Refusing to write OpenWiki into symlink directory: ${root}`)
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err
  }
  const now = new Date()
  const nowIso = now.toISOString()
  const staleAfter = new Date(now.getTime() + staleDays * 24 * 60 * 60_000).toISOString().slice(0, 10)
  const written = []
  const dirs = new Set()

  for (const rawPage of Array.isArray(pages) ? pages.slice(0, 40) : []) {
    if (!rawPage || typeof rawPage !== 'object') continue
    const relPath = sanitizeOkfRelativePath(rawPage.path || rawPage.title)
    if (!relPath || SPECIAL_FILES.includes(relPath)) continue
    const pageTitle = clip(rawPage.title || relPath.split('/').pop().replace(/\.md$/i, ''), 120)
    const content = String(rawPage.content ?? rawPage.body ?? '').trim()
    if (!pageTitle || !content) continue
    const outPath = resolve(root, ...relPath.split('/'))
    if (!(outPath === root || outPath.startsWith(`${root}${sep}`))) continue
    if (existsSync(root) && !assertContainedNoSymlink(root, outPath)) continue
    const outDir = resolve(outPath, '..')
    const formatted = formatOkfPage({
      type: rawPage.type || 'concept',
      title: pageTitle,
      description: rawPage.description || '',
      tags: rawPage.tags || [],
      status: rawPage.status || 'stable',
      staleAfter,
      sources: rawPage.sources || [],
      commitSha,
      nowIso,
      body: content,
    })
    await writeTextAtomic(outPath, outDir, formatted)
    written.push({ path: relPath, title: pageTitle, description: clip(rawPage.description ?? '', 180) })
    const topDir = relPath.includes('/') ? relPath.split('/')[0] : ''
    if (topDir) dirs.add(topDir)
  }

  const quickstartBody = String(quickstart ?? '').trim()
    || `# ${clip(title, 80)} Quickstart\n\nGenerated by DS Bot built-in OpenWiki (OKF v0.3). Browse the pages listed in \`index.md\`.\n`
  await writeTextAtomic(
    join(root, 'quickstart.md'),
    root,
    formatOkfPage({
      type: 'guide',
      title: `${clip(title, 80)} Quickstart`,
      description: 'Entry-point orientation guide.',
      tags: ['quickstart'],
      staleAfter,
      commitSha,
      nowIso,
      body: quickstartBody,
    }),
  )

  const indexLines = [
    `# ${clip(title, 80)}`,
    '',
    '## Files',
    '- quickstart.md',
  ]
  for (const item of written.filter(w => !w.path.includes('/'))) {
    indexLines.push(`- ${item.path} — ${item.title}${item.description ? `: ${item.description}` : ''}`)
  }
  if (dirs.size > 0) {
    indexLines.push('', '## Directories')
    for (const dir of [...dirs].sort()) {
      indexLines.push(`- ${dir}/`)
      for (const item of written.filter(w => w.path.startsWith(`${dir}/`))) {
        indexLines.push(`  - ${item.path} — ${item.title}${item.description ? `: ${item.description}` : ''}`)
      }
    }
  }
  await writeTextAtomic(
    join(root, 'index.md'),
    root,
    formatOkfPage({
      type: 'index',
      title: `${clip(title, 80)} Wiki`,
      description: 'OKF v0.3 knowledge index maintained by DS Bot.',
      tags: ['index'],
      staleAfter,
      commitSha,
      nowIso,
      body: indexLines.join('\n'),
    }),
  )

  const meta = {
    updatedAt: nowIso,
    commitSha: commitSha || null,
    generator: 'ds-bot-openwiki',
    okfVersion: '0.3',
    pageCount: written.length,
  }
  await writeJsonAtomic(join(root, '.last-update.json'), root, meta)
  return { ...meta, pages: written }
}

export function readOpenWikiDigest(rootDir, { now = Date.now(), maxPages = MAX_PAGES, managedDir } = {}) {
  const { active: info, repoDetected, managedDetected } = resolveEffectiveOpenWiki(rootDir, managedDir)
  if (!info.detected) {
    return {
      detected: false,
      source: null,
      repoDetected,
      managedDetected,
      reason: info.reason,
      configured: Boolean(info.configured),
      ...(info.dirRelative ? { dirRelative: info.dirRelative } : {}),
      pages: [],
      pageCount: 0,
      staleCount: 0,
    }
  }
  const readGuide = (name, byteLimit) => {
    const raw = readTextPrefixSync(join(info.dir, name), byteLimit)
    if (raw.trim() === '') return undefined
    const { meta, body } = parseOpenWikiFrontmatter(raw)
    return { meta, body, excerpt: cleanExcerpt(body, MAX_DIGEST_EXCERPT) }
  }
  const indexDoc = readGuide('index.md', MAX_INDEX_BYTES)
  const quickstartDoc = readGuide('quickstart.md', MAX_GUIDE_BYTES)
  const instructionsDoc = readGuide('INSTRUCTIONS.md', MAX_GUIDE_BYTES)
  const files = walkMarkdownFiles(info.dir)
  const pageLimit = Number.isFinite(maxPages) && maxPages >= 0 ? Math.floor(maxPages) : MAX_PAGES
  const pages = []
  for (const relPath of files.slice(0, pageLimit)) {
    const page = readPage(info, relPath, { full: false, now })
    if (!page) continue
    pages.push({
      path: page.path,
      title: page.title,
      description: page.description,
      type: page.type,
      status: page.status,
      stale: page.stale,
      staleAfter: page.staleAfter,
      tags: page.tags,
      ...(page.sources ? { sources: page.sources } : {}),
      excerpt: page.excerpt,
    })
  }
  return {
    detected: true,
    source: info.source ?? 'repo',
    repoDetected,
    managedDetected,
    dirRelative: info.dirRelative,
    configured: info.configured,
    ...(info.configError ? { configError: info.configError } : {}),
    indexExcerpt: indexDoc?.excerpt ?? '',
    quickstartExcerpt: quickstartDoc?.excerpt ?? '',
    ...(instructionsDoc?.meta?.title ? { instructionsTitle: clip(instructionsDoc.meta.title, 120) } : {}),
    pages,
    pageCount: files.length,
    staleCount: pages.filter(page => page.stale).length,
  }
}

export function readOpenWikiPage(rootDir, relPath, { now = Date.now(), managedDir } = {}) {
  const { active: info } = resolveEffectiveOpenWiki(rootDir, managedDir)
  if (!info.detected) return undefined
  const page = readPage(info, relPath, { full: true, now })
  if (!page) return undefined
  return {
    path: page.path,
    source: info.source ?? 'repo',
    title: page.title,
    description: page.description,
    type: page.type,
    status: page.status,
    stale: page.stale,
    staleAfter: page.staleAfter,
    tags: page.tags,
    ...(page.sources ? { sources: page.sources } : {}),
    content: page.content,
    meta: page.meta,
  }
}

export function openWikiPromptBlock(rootDir, { maxChars = 1_200, now = Date.now(), managedDir } = {}) {
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : 1_200
  const digest = readOpenWikiDigest(rootDir, { now, maxPages: 80, managedDir })
  if (!digest.detected) return ''
  const sourceLabel = digest.source === 'managed'
    ? 'DS Bot built-in OKF wiki (read-only)'
    : 'project-bundled, read-only'
  const header = `## OpenWiki (${sourceLabel})\nWiki directory: ${digest.dirRelative}${digest.configured ? ' (from .openwiki.json)' : ''}`
  const chunks = [header]
  let used = header.length
  const appendSection = (heading, text, cap) => {
    if (!text) return
    const room = limit - used - heading.length - 2
    if (room < 32) return
    const excerpt = clip(text, Math.max(0, Math.min(cap, room)))
    chunks.push(`${heading}\n${excerpt}`)
    used += heading.length + excerpt.length + 2
  }
  appendSection('Index excerpt:', digest.indexExcerpt, Math.floor(limit * 0.35))
  appendSection('Quickstart excerpt:', digest.quickstartExcerpt, Math.floor(limit * 0.25))
  const pageLines = []
  for (const page of digest.pages) {
    if (pageLines.length >= MAX_PROMPT_PAGES) break
    const details = []
    if (page.type) details.push(page.type)
    if (page.status && page.status !== 'stable') details.push(page.status)
    if (page.stale) details.push('stale')
    const suffix = details.length > 0 ? ` (${details.join(', ')})` : ''
    const description = page.description ? `: ${clip(page.description, 120)}` : ''
    const line = `- ${page.path} — ${page.title}${suffix}${description}`
    if (used + line.length + 1 > limit - 8) break
    pageLines.push(line)
    used += line.length + 1
  }
  if (pageLines.length > 0) chunks.push(`Pages:\n${pageLines.join('\n')}`)
  return clip(chunks.join('\n\n'), limit)
}

export function searchOpenWiki(rootDir, { query = '', projectId, now = Date.now(), limit = 12, managedDir } = {}) {
  const q = String(query ?? '').trim().toLowerCase()
  const maxHits = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 40) : 12
  if (q === '') return []
  const { active: info } = resolveEffectiveOpenWiki(rootDir, managedDir)
  if (!info.detected) return []
  const targets = []
  for (const name of SPECIAL_FILES) {
    if (safeStat(join(info.dir, name))?.isFile()) targets.push(name)
  }
  targets.push(...walkMarkdownFiles(info.dir))
  const hits = []
  let scannedChars = 0
  for (const relPath of targets) {
    if (hits.length >= maxHits || scannedChars >= MAX_SEARCH_SCAN_BYTES) break
    const target = resolvePageTarget(info, relPath)
    if (!target) continue
    const raw = readTextPrefixSync(target.filePath, MAX_PAGE_BYTES)
    if (raw === '') continue
    scannedChars += raw.length
    const { meta, body } = parseOpenWikiFrontmatter(raw)
    const parsed = pageMetaOf(meta, target.relPath, body, now)
    const lines = body.split('\n')
    let pageHits = 0
    for (let i = 0; i < lines.length && hits.length < maxHits && pageHits < 2; i += 1) {
      if (!lines[i].toLowerCase().includes(q)) continue
      pageHits += 1
      hits.push({
        kind: 'openwiki',
        scope: 'project',
        source: info.source ?? 'repo',
        ...(projectId ? { projectId } : {}),
        path: target.relPath,
        docKey: target.relPath,
        title: parsed.title,
        line: i + 1,
        snippet: clip(lines[i], 200),
        content: clip(body.trim(), 1_600),
      })
    }
    if (pageHits === 0 && hits.length < maxHits && `${parsed.title} ${parsed.description}`.toLowerCase().includes(q)) {
      hits.push({
        kind: 'openwiki',
        scope: 'project',
        source: info.source ?? 'repo',
        ...(projectId ? { projectId } : {}),
        path: target.relPath,
        docKey: target.relPath,
        title: parsed.title,
        line: 1,
        snippet: clip(parsed.description || parsed.title, 200),
        content: clip(body.trim(), 1_600),
      })
    }
  }
  return hits
}

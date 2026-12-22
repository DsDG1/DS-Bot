// Standalone Async Deep-Dive Harness for DS Bot's Personal Assistant modules.
// Provides a lightweight, non-polluting multi-turn tool-calling engine on top of
// `assembleLlmStream`, safe local toolsets (project-readonly, project-verify,
// outsider), persisted step traces under <home>/harness-runs/, live SSE updates
// via `publishLocalFeed('harness-run', ...)`, cancellation, and retention sweeping.
//
// Zero static imports of sibling stateful modules (wiki, envisager, proactive,
// projects) to keep the host dependency graph acyclic.
import { execFile as execFileCb } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, readdir, readFile, stat, unlink } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
} from '@deepseek-ai/dsh-llm'
import { stableCacheKey } from './cache-key.js'
import { localRetentionPolicy } from './local-retention.js'
import {
  clipText as clip,
  createWriteQueue,
  parseJsonObject,
  readJson,
  readTextPrefix,
  writeJsonAtomic,
} from './local-store.js'
import { assembleLlmStream } from './models.js'
import {
  readOpenWikiDigest,
  readOpenWikiPage,
  searchOpenWiki,
} from './openwiki.js'
import { splitRef } from './text.js'

const execFile = promisify(execFileCb)

const MAX_RUN_SUMMARIES = 150
const MAX_STEP_TRACES = 60
const MAX_TOOL_OUTPUT_CHARS = 8_000
const MAX_READ_LINES = 250
const MAX_FILE_BYTES = 256 * 1024
const MAX_LIST_ENTRIES = 120
const MAX_GLOB_RESULTS = 80
const MAX_GREP_MATCHES = 40
const MAX_EVIDENCE_ITEMS = 40
const MAX_PROPOSALS_PER_RUN = 3
const FEED_THROTTLE_MS = 350
const TOOL_EXEC_TIMEOUT_MS = 15_000
const CHECK_EXEC_TIMEOUT_MS = 45_000
const DEFAULT_RUN_TIMEOUT_MS = 150_000
const DEFAULT_STEP_TIMEOUT_MS = 45_000
const DEFAULT_MAX_TOKENS = 4_096

const IGNORE_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', '.next', '.nuxt', 'coverage',
  '.turbo', '.cache', '.venv', 'venv', '__pycache__', 'target', '.output',
  '.svelte-kit', 'out',
])

const ALLOWED_SCRIPT_RE = /^(?:test|lint|check|typecheck)(?::[\w-]+)?$/i
const SECRET_ENV_KEY_RE = /(?:KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL|AUTH)/i

const RUN_ID_RE = /^run-[a-z0-9]{6,24}$/i
const badRequest = (message, code = 'bot/invalid') => Object.assign(new Error(message), { code })
const notFound = (message, code = 'bot/not-found') => Object.assign(new Error(message), { code })
const makeRunId = () => `run-${randomUUID().replace(/-/g, '').slice(0, 12)}`

function isSecretRelativePath(relPath) {
  const normalized = String(relPath ?? '').replace(/\\/g, '/')
  const parts = normalized.split('/').filter(Boolean)
  const name = (parts.at(-1) ?? '').toLowerCase()
  if (name === '.env' || name.startsWith('.env.')) {
    if (name === '.env.example' || name === '.env.sample' || name === '.env.template') return false
    return true
  }
  if (name.endsWith('.pem') || name.endsWith('.key') || name.endsWith('.p12') || name.endsWith('.pfx')) return true
  if (name === 'secrets.json' || name === 'credentials.json' || name === '.npmrc' || name === '.pypirc') return true
  if (name === 'id_rsa' || name === 'id_ed25519' || name === 'id_ecdsa') return true
  if (parts.includes('.git') && name === 'config') return true
  if (parts.includes('.git') && name === 'credentials') return true
  return false
}

function isWithinDir(target, root) {
  if (!target || !root) return false
  if (target === root) return true
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`
  return target.startsWith(prefix)
}

function resolveContainedPath(rootDir, inputPath = '', { allowRoot = true, blockSecret = true, blockInternal = false } = {}) {
  const root = resolve(String(rootDir ?? ''))
  const raw = String(inputPath ?? '').trim()
  if (raw.includes('\0')) throw badRequest('Invalid path')
  if (raw === '' || raw === '.') {
    if (!allowRoot) throw badRequest('Provide a relative file path')
    return { absPath: root, relPath: '' }
  }
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) {
    throw badRequest('Absolute paths are not allowed; use a path relative to the project root')
  }
  const normalized = raw.replace(/\\/g, '/')
  const segments = normalized.split('/').filter(Boolean)
  for (const segment of segments) {
    if (segment === '..' || segment === '.git') throw badRequest(`Path segment "${segment}" is not allowed`)
  }
  const relPath = segments.join('/')
  if (blockSecret && isSecretRelativePath(relPath)) {
    throw badRequest(`Refusing to access sensitive file: ${relPath}`)
  }
  if (blockInternal && isInternalPathForOutsider(relPath)) {
    throw badRequest(`Outsider mode cannot inspect internal path: ${relPath}`)
  }
  const absPath = resolve(root, ...segments)
  if (!isWithinDir(absPath, root)) throw badRequest('Path escapes project root')
  return { absPath, relPath }
}

function isInternalPathForOutsider(relPath) {
  const norm = String(relPath ?? '').replace(/\\/g, '/').toLowerCase()
  const parts = norm.split('/').filter(Boolean)
  if (parts.length === 0) return false
  const first = parts[0]
  if (first === 'openwiki' || first === '.openwiki' || first === '.openwiki.json' || first === '.openwikiignore') return true
  if (first === 'memory' || first === '.git' || first === 'envisager' || first === 'proactive' || first === 'wiki') return true
  const name = parts.at(-1) ?? ''
  if (name === 'memory.md' || name === 'decisions.md' || name === 'known-issues.md' || name === 'changelog.md') return true
  if (name === 'customization.md' || name === '.page-manifest.json' || name === '.last-update.json') return true
  return false
}

function isPublicDocPathForOutsider(relPath) {
  const norm = String(relPath ?? '').replace(/\\/g, '/')
  if (isInternalPathForOutsider(norm)) return false
  const lower = norm.toLowerCase()
  const parts = lower.split('/').filter(Boolean)
  if (parts.length === 0) return false
  const name = parts.at(-1)
  if (parts.length === 1) {
    if (/^readme(\.[a-z-]+)?\.md$/i.test(name)) return true
    if (/^(package\.json|start\.(sh|cmd|ps1|command)|docker-compose(\.[\w-]+)?\.ya?ml|dockerfile|contributing(\.[a-z-]+)?\.md|quickstart\.md|getting[-_]?started\.md)$/i.test(name)) {
      return true
    }
    return false
  }
  if (parts[0] === 'docs' && name.endsWith('.md') && !parts.includes('plans') && !parts.includes('internal')) return true
  if (parts[0] === 'examples' && (name.endsWith('.md') || name.endsWith('.json') || name.endsWith('.sh'))) return true
  return false
}

async function assertNotSymlinkEscape(rootDir, absPath) {
  const root = resolve(rootDir)
  let current = root
  const rel = relative(root, absPath)
  if (rel === '' || rel === '.') return lstat(root)
  const parts = rel.split(sep).filter(Boolean)
  let lastInfo
  for (const part of parts) {
    current = join(current, part)
    const info = await lstat(current)
    if (info.isSymbolicLink()) {
      throw badRequest(`Symlinks are skipped for safety: ${rel}`)
    }
    lastInfo = info
  }
  return lastInfo
}

function globToRegex(pattern) {
  let raw = String(pattern ?? '').trim().replace(/\\/g, '/')
  if (!raw || raw.length > 200) return undefined
  raw = raw.replace(/(?:\*\*\/)+/g, '**/').replace(/\*{3,}/g, '**')
  let out = '^'
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]
    if (ch === '*') {
      if (raw[i + 1] === '*') {
        if (raw[i + 2] === '/') {
          out += '(?:.*/)?'
          i += 2
        } else {
          out += '.*'
          i += 1
        }
      } else {
        out += '[^/]*'
      }
    } else if (ch === '?') {
      out += '[^/]'
    } else if ('.+^${}()|[]\\'.includes(ch)) {
      out += `\\${ch}`
    } else {
      out += ch
    }
  }
  out += '$'
  try {
    return new RegExp(out, 'i')
  } catch {
    return undefined
  }
}

function sanitizedCheckEnv(baseEnv = process.env) {
  const env = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value !== 'string') continue
    if (key.startsWith('DSH_SECRET_')) continue
    if (SECRET_ENV_KEY_RE.test(key)) continue
    env[key] = value
  }
  env.CI = 'true'
  env.NO_COLOR = '1'
  return env
}

function summarizeArgs(args) {
  if (!args || typeof args !== 'object') return ''
  const parts = []
  for (const [k, v] of Object.entries(args)) {
    if (v === undefined || v === null || v === '') continue
    const str = typeof v === 'string' ? v : JSON.stringify(v)
    parts.push(`${k}=${clip(str, 60)}`)
    if (parts.length >= 4) break
  }
  return parts.join(', ')
}

function parseToolArgs(rawArgs) {
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) return rawArgs
  if (typeof rawArgs !== 'string' || rawArgs.trim() === '') return {}
  try {
    const parsed = JSON.parse(rawArgs)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return parseJsonObject(rawArgs) ?? {}
  }
}

function runWithTimeout(fn, timeoutMs, signal) {
  if (!(timeoutMs > 0)) return Promise.resolve().then(() => fn(signal))
  const timeout = AbortSignal.timeout(timeoutMs)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  return new Promise((res, rej) => {
    const onAbort = () => {
      rej(new Error(timeout.aborted ? `Tool timed out after ${Math.round(timeoutMs / 1000)}s` : 'Cancelled'))
    }
    if (combined.aborted) {
      onAbort()
      return
    }
    combined.addEventListener('abort', onAbort, { once: true })
    Promise.resolve()
      .then(() => fn(combined))
      .then(res, rej)
      .finally(() => combined.removeEventListener('abort', onAbort))
  })
}

async function listDirTree(rootDir, relDir = '', maxDepth = 2, { skipInternal = false } = {}) {
  const { absPath, relPath } = resolveContainedPath(rootDir, relDir, {
    allowRoot: true,
    blockSecret: true,
    blockInternal: skipInternal,
  })
  const info = await assertNotSymlinkEscape(rootDir, absPath)
  if (!info?.isDirectory()) throw badRequest('Target path is not a directory')

  const depthLimit = Math.max(1, Math.min(Number(maxDepth) || 2, 3))
  const lines = []
  const walk = async (dir, prefix, depth) => {
    if (lines.length >= MAX_LIST_ENTRIES || depth > depthLimit) return
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (lines.length >= MAX_LIST_ENTRIES) break
      const name = entry.name
      if (IGNORE_DIRS.has(name) || entry.isSymbolicLink()) continue
      const childRel = prefix ? `${prefix}/${name}` : name
      if (isSecretRelativePath(childRel)) continue
      if (skipInternal && isInternalPathForOutsider(childRel)) continue
      lines.push(`${childRel}${entry.isDirectory() ? '/' : ''}`)
      if (entry.isDirectory() && depth < depthLimit) {
        await walk(join(dir, name), childRel, depth + 1)
      }
    }
  }
  await walk(absPath, relPath, 1)
  return lines.length > 0 ? lines.join('\n') : '(empty directory)'
}

async function globProjectFiles(rootDir, pattern, limit = MAX_GLOB_RESULTS) {
  const regex = globToRegex(pattern || '**/*')
  if (!regex) throw badRequest('Invalid glob pattern')
  const maxItems = Math.max(1, Math.min(Number(limit) || MAX_GLOB_RESULTS, MAX_GLOB_RESULTS))
  const root = resolve(rootDir)
  const matches = []
  let visited = 0
  const walk = async (dir, prefix, depth) => {
    if (matches.length >= maxItems || visited >= 3000 || depth > 6) return
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (matches.length >= maxItems || visited >= 3000) break
      const name = entry.name
      if (IGNORE_DIRS.has(name) || entry.isSymbolicLink()) continue
      visited += 1
      const rel = prefix ? `${prefix}/${name}` : name
      if (isSecretRelativePath(rel)) continue
      if (entry.isDirectory()) {
        await walk(join(dir, name), rel, depth + 1)
      } else if (entry.isFile() && regex.test(rel)) {
        matches.push(rel)
      }
    }
  }
  await walk(root, '', 1)
  return matches.length > 0 ? matches.join('\n') : `No files matched "${pattern}"`
}

async function grepProjectFiles(rootDir, query, { glob, maxMatches = MAX_GREP_MATCHES, signal } = {}) {
  const needle = String(query ?? '').trim()
  if (!needle) throw badRequest('Provide a search query')
  const limit = Math.max(1, Math.min(Number(maxMatches) || MAX_GREP_MATCHES, MAX_GREP_MATCHES))
  const root = resolve(rootDir)

  const rgArgs = [
    '--line-number', '--no-heading', '--color', 'never',
    '--fixed-strings', '--smart-case',
    '--max-count', '5',
  ]
  if (typeof glob === 'string' && glob.trim() !== '') {
    rgArgs.push('--glob', glob.trim())
  }
  rgArgs.push(
    '--glob', '!.git', '--glob', '!node_modules', '--glob', '!dist', '--glob', '!build',
    '--glob', '!.env', '--glob', '!.env.*', '--glob', '!*.pem', '--glob', '!*.key',
    '--glob', '!secrets.json', '--glob', '!credentials.json',
  )
  rgArgs.push('--', needle, '.')

  try {
    const { stdout } = await execFile('rg', rgArgs, {
      cwd: root,
      timeout: 8_000,
      maxBuffer: 256 * 1024,
      signal,
      windowsHide: true,
    })
    const lines = String(stdout ?? '')
      .split('\n')
      .map(line => line.replace(/^\.\//, ''))
      .filter(Boolean)
      .filter(line => !isSecretRelativePath(line.split(':')[0] ?? ''))
      .slice(0, limit)
    return {
      text: lines.length > 0 ? lines.join('\n') : `No matches for "${needle}"`,
      refs: lines.slice(0, 6).map(line => line.split(':').slice(0, 2).join(':')).filter(Boolean),
    }
  } catch (err) {
    if (signal?.aborted || err?.name === 'AbortError') throw err
    // rg exits with code 1 when there are zero matches.
    if (err?.code === 1 && !err?.killed) {
      return { text: `No matches for "${needle}"`, refs: [] }
    }
    // Fall back to pure-JS walk when rg is missing from PATH.
    const globRe = glob ? globToRegex(glob) : undefined
    const needleLower = needle.toLowerCase()
    const hits = []
    let scanned = 0
    const walk = async (dir, prefix, depth) => {
      if (signal?.aborted || hits.length >= limit || scanned >= 400 || depth > 5) return
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
      for (const entry of entries) {
        if (signal?.aborted || hits.length >= limit || scanned >= 400) break
        const name = entry.name
        if (IGNORE_DIRS.has(name) || entry.isSymbolicLink()) continue
        const rel = prefix ? `${prefix}/${name}` : name
        if (isSecretRelativePath(rel)) continue
        if (entry.isDirectory()) {
          await walk(join(dir, name), rel, depth + 1)
          continue
        }
        if (!entry.isFile()) continue
        if (globRe && !globRe.test(rel) && !globRe.test(name)) continue
        scanned += 1
        const st = await stat(join(dir, name)).catch(() => undefined)
        if (!st || st.size > 128 * 1024) continue
        const raw = await readFile(join(dir, name), 'utf8').catch(() => '')
        if (raw.includes('\0')) continue
        const lines = raw.split('\n')
        let perFile = 0
        for (let i = 0; i < lines.length && hits.length < limit && perFile < 5; i += 1) {
          if (!lines[i].toLowerCase().includes(needleLower)) continue
          perFile += 1
          hits.push(`${rel}:${i + 1}:${clip(lines[i], 200)}`)
        }
      }
    }
    await walk(root, '', 1)
    if (signal?.aborted) throw signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' })
    return {
      text: hits.length > 0 ? hits.join('\n') : `No matches for "${needle}"`,
      refs: hits.slice(0, 6).map(line => line.split(':').slice(0, 2).join(':')).filter(Boolean),
    }
  }
}

async function readContainedFile(rootDir, relInput, { startLine = 1, endLine, blockInternal = false, publicOnly = false } = {}) {
  const { absPath, relPath } = resolveContainedPath(rootDir, relInput, {
    allowRoot: false,
    blockSecret: true,
    blockInternal,
  })
  if (publicOnly && !isPublicDocPathForOutsider(relPath)) {
    throw badRequest(`Outsider mode can only read public documentation and entrypoints (refused: ${relPath})`)
  }
  const info = await assertNotSymlinkEscape(rootDir, absPath)
  if (!info?.isFile()) throw badRequest(`Not a file: ${relPath}`)
  const raw = await readTextPrefix(absPath, MAX_FILE_BYTES + 1)
  const truncated = raw.length > MAX_FILE_BYTES
  const bounded = truncated ? raw.slice(0, MAX_FILE_BYTES) : raw
  if (bounded.includes('\0')) throw badRequest(`Binary file skipped: ${relPath}`)
  const lines = bounded.replace(/\r\n/g, '\n').split('\n')
  const start = Math.max(1, Number.isInteger(Number(startLine)) ? Number(startLine) : 1)
  const requestedEnd = Number.isInteger(Number(endLine)) ? Number(endLine) : (start + MAX_READ_LINES - 1)
  const end = Math.min(lines.length, Math.min(requestedEnd, start + MAX_READ_LINES - 1))
  const numbered = []
  for (let i = start; i <= end; i += 1) {
    numbered.push(`${i}: ${lines[i - 1]}`)
  }
  const header = `[${relPath} lines ${start}-${Math.max(start, end)} of ${lines.length}${truncated ? ' (file truncated)' : ''}]`
  return {
    relPath,
    ref: `${relPath}:${start}-${Math.max(start, end)}`,
    text: clip(`${header}\n${numbered.join('\n')}`, MAX_TOOL_OUTPUT_CHARS),
  }
}

async function runGitInspect(rootDir, { action = 'log', ref, limit = 20, signal } = {}) {
  const root = resolve(rootDir)
  const maxItems = Math.max(1, Math.min(Number(limit) || 20, 50))
  const safeGitConfig = [
    '-c', 'core.fsmonitor=false',
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.sshCommand=false',
    '-c', 'credential.helper=',
  ]
  const safeRef = (raw) => {
    if (typeof raw !== 'string') return undefined
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith('-')) return undefined
    return /^[A-Za-z0-9][A-Za-z0-9._/~^-]{0,79}$/.test(trimmed) ? trimmed : undefined
  }
  const run = async (args) => {
    const { stdout } = await execFile('git', [...safeGitConfig, ...args], {
      cwd: root,
      timeout: 8_000,
      maxBuffer: 256 * 1024,
      signal,
      windowsHide: true,
    })
    return clip(String(stdout ?? '').trim(), MAX_TOOL_OUTPUT_CHARS)
  }

  switch (action) {
    case 'status':
      return (await run(['status', '--short', '--branch'])) || '(clean working tree)'
    case 'log':
      return (await run(['log', `-n`, String(maxItems), '--oneline'])) || '(no commits)'
    case 'diff_stat': {
      const targetRef = safeRef(ref)
      if (ref !== undefined && String(ref).trim() !== '' && !targetRef) {
        throw badRequest(`Invalid git ref: ${ref}`)
      }
      const args = targetRef ? ['diff', '--stat', targetRef, '--'] : ['diff', '--stat']
      return (await run(args)) || '(no diff)'
    }
    case 'show_commit': {
      const targetRef = ref !== undefined && String(ref).trim() !== '' ? safeRef(ref) : 'HEAD'
      if (!targetRef) throw badRequest(`Invalid git ref: ${ref}`)
      return (await run(['show', '--stat', '--summary', targetRef, '--'])) || '(empty commit)'
    }
    case 'hotspots': {
      const raw = await run(['log', '-n', '40', '--name-only', '--pretty=format:'])
      const counts = new Map()
      for (const line of raw.split('\n')) {
        const file = line.trim()
        if (!file || isSecretRelativePath(file)) continue
        counts.set(file, (counts.get(file) ?? 0) + 1)
      }
      const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, maxItems)
      return sorted.length > 0
        ? sorted.map(([file, count]) => `${count}\t${file}`).join('\n')
        : '(no hotspots found)'
    }
    default:
      throw badRequest(`Unsupported git_inspect action: ${action}`)
  }
}

async function runReadonlyCheck(rt, { workDir, projectId, check = 'package-scripts', script, signal } = {}) {
  const root = resolve(workDir)
  if (check === 'openwiki-status') {
    const managedDir = projectId ? rt.wikiManagedOpenWikiDir?.(projectId) : undefined
    const digest = readOpenWikiDigest(root, { now: Date.now(), maxPages: 60, managedDir })
    if (!digest.detected) return 'OpenWiki: not detected for this project.'
    const stale = digest.pages.filter(p => p.stale).map(p => p.path)
    return JSON.stringify({
      source: digest.source ?? 'repo',
      dir: digest.dirRelative,
      pageCount: digest.pageCount,
      staleCount: digest.staleCount,
      stalePages: stale.slice(0, 15),
    }, null, 2)
  }

  const pkgPath = join(root, 'package.json')
  const pkg = await readJson(pkgPath, null)

  if (check === 'package-scripts') {
    if (!pkg) return 'No package.json found at project root.'
    return JSON.stringify({
      name: pkg.name ?? null,
      version: pkg.version ?? null,
      scripts: pkg.scripts ?? {},
    }, null, 2)
  }

  if (check === 'deps-summary') {
    if (!pkg) return 'No package.json found at project root.'
    return JSON.stringify({
      name: pkg.name ?? null,
      dependencies: Object.keys(pkg.dependencies ?? {}).slice(0, 60),
      devDependencies: Object.keys(pkg.devDependencies ?? {}).slice(0, 60),
      engines: pkg.engines ?? null,
    }, null, 2)
  }

  if (check === 'npm-test' || check === 'npm-lint' || check === 'node-test') {
    let args
    if (check === 'npm-test') {
      if (!pkg?.scripts?.test) return 'No "test" script defined in package.json.'
      args = ['test']
    } else if (check === 'npm-lint') {
      if (!pkg?.scripts?.lint) return 'No "lint" script defined in package.json.'
      args = ['run', 'lint']
    } else {
      const target = typeof script === 'string' && script.trim() !== '' ? script.trim() : ''
      if (target && ALLOWED_SCRIPT_RE.test(target) && pkg?.scripts?.[target]) {
        args = ['run', target]
      } else if (pkg?.scripts?.check) {
        args = ['run', 'check']
      } else {
        return `Refused or missing check script "${target}". Allowed scripts match /^(test|lint|check|typecheck)(:[\\w-]+)?$/.`
      }
    }
    try {
      const sandbox = rt?.ctx?.get?.('sandbox')
      const allowUnsandboxed = rt?.config?.allowUnsandboxedChecks === true
      let program = 'npm'
      let execArgs = args
      if (sandbox && typeof sandbox.confine === 'function') {
        const confined = await sandbox.confine(['npm', ...args], {
          mode: 'workspace-write',
          workspaceRoot: root,
        }, signal)
        if (!Array.isArray(confined?.argv) || confined.argv.length === 0) {
          throw new Error('Sandbox confinement returned empty command.')
        }
        program = confined.argv[0]
        execArgs = confined.argv.slice(1)
      } else if (!allowUnsandboxed) {
        return `Refused npm ${args.join(' ')}: container sandbox is unavailable (fail-closed).`
      }
      const { stdout, stderr } = await execFile(program, execArgs, {
        cwd: root,
        env: sanitizedCheckEnv(),
        timeout: CHECK_EXEC_TIMEOUT_MS,
        maxBuffer: 512 * 1024,
        signal,
        windowsHide: true,
      })
      const output = [stdout, stderr].filter(Boolean).join('\n').trim()
      return clip(`Exit 0 (npm ${args.join(' ')})\n${output}`, 6_000)
    } catch (err) {
      if (err?.name === 'AbortError' || signal?.aborted) throw err
      const code = err?.code ?? 'error'
      const output = [err?.stdout, err?.stderr, err?.message].filter(Boolean).join('\n').trim()
      return clip(`Exit ${code} (npm ${args.join(' ')})\n${output}`, 6_000)
    }
  }

  throw badRequest(`Unsupported check: ${check}`)
}

async function inspectPublicEntrypoints(rootDir) {
  const root = resolve(rootDir)
  const sections = []
  for (const readmeName of ['README.md', 'README.zh.md']) {
    const abs = join(root, readmeName)
    const info = await assertNotSymlinkEscape(root, abs).catch(() => undefined)
    if (!info?.isFile()) continue
    const raw = await readTextPrefix(abs, 64 * 1024).catch(() => '')
    if (!raw.trim()) continue
    const headings = raw.split('\n').filter(line => /^#{1,3}\s+/.test(line)).slice(0, 20)
    if (headings.length > 0) sections.push(`## ${readmeName} headings\n${headings.join('\n')}`)
  }
  const pkgPath = join(root, 'package.json')
  const pkgInfo = await assertNotSymlinkEscape(root, pkgPath).catch(() => undefined)
  const pkgRaw = pkgInfo?.isFile() ? await readTextPrefix(pkgPath, 64 * 1024).catch(() => '') : ''
  let pkg = null
  if (pkgRaw) {
    try { pkg = JSON.parse(pkgRaw) } catch { pkg = null }
  }
  if (pkg) {
    sections.push(`## package.json\n${JSON.stringify({
      name: pkg.name ?? null,
      description: pkg.description ?? null,
      bin: pkg.bin ?? null,
      scripts: Object.keys(pkg.scripts ?? {}),
    }, null, 2)}`)
  }
  const entries = await readdir(root).catch(() => [])
  const starters = entries.filter(name => /^start\.(sh|cmd|ps1|command)$|^docker-compose.*\.ya?ml$/i.test(name))
  if (starters.length > 0) sections.push(`## Entry scripts\n${starters.join('\n')}`)
  return sections.length > 0 ? sections.join('\n\n') : 'No obvious public entrypoints found.'
}

/**
 * Create a scoped, safe toolset for the Async Deep-Dive Harness.
 * Profiles:
 * - `'project-readonly'`: fs read/search + git inspect + Living Wiki + OpenWiki + wishes
 * - `'project-verify'`: extends `'project-readonly'` with allowlisted `run_readonly_check`
 * - `'outsider'`: strictly zero-history isolated public-surface tools only
 */
export function createProjectHarnessTools(rt, {
  projectId,
  workDir,
  profile = 'project-readonly',
  allowPropose = false,
} = {}) {
  const tools = []
  let proposalCount = 0
  const hasRoot = typeof workDir === 'string' && workDir.trim() !== ''
  const resolvedRoot = hasRoot ? resolve(workDir.trim()) : undefined

  const addTool = (spec) => { tools.push(spec) }

  if (profile === 'outsider') {
    if (resolvedRoot) {
      addTool({
        name: 'list_public_files',
        description: 'List top-level and public docs/ files in the product directory (no internal memory, wiki, or git history).',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Optional relative subfolder such as "docs".' },
          },
        },
        execute: async (args) => {
          const text = await listDirTree(resolvedRoot, args.path ?? '', 2, { skipInternal: true })
          return { text, evidence: args.path ? [String(args.path)] : [] }
        },
      })
      addTool({
        name: 'read_public_doc',
        description: 'Read a public-facing doc or entrypoint file (README, docs/*.md, package.json, start scripts, docker-compose). Internal wiki/memory/decisions are blocked.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative path to the public file.' },
            startLine: { type: 'number' },
            endLine: { type: 'number' },
          },
          required: ['path'],
        },
        execute: async (args) => {
          const res = await readContainedFile(resolvedRoot, args.path, {
            startLine: args.startLine,
            endLine: args.endLine,
            blockInternal: true,
            publicOnly: true,
          })
          return { text: res.text, evidence: [res.ref] }
        },
      })
      addTool({
        name: 'inspect_public_entrypoints',
        description: 'Summarize public README headings, package.json scripts/bin, and starter scripts.',
        parameters: { type: 'object', properties: {} },
        execute: async () => ({
          text: await inspectPublicEntrypoints(resolvedRoot),
          evidence: ['README.md'],
        }),
      })
    }
    return tools
  }

  // project-readonly & project-verify
  if (resolvedRoot) {
    addTool({
      name: 'list_dir',
      description: 'List files and folders inside the project directory (depth 1-3, skips node_modules/.git/dist).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative directory path; omit for root.' },
          depth: { type: 'number', description: 'Traversal depth (1-3, default 2).' },
        },
      },
      execute: async (args) => ({
        text: await listDirTree(resolvedRoot, args.path ?? '', args.depth ?? 2),
        evidence: [],
      }),
    })
    addTool({
      name: 'glob_files',
      description: 'Find relative file paths matching a glob pattern (e.g. "**/*.test.js", "src/**/*.js").',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string' },
          limit: { type: 'number' },
        },
        required: ['pattern'],
      },
      execute: async (args) => ({
        text: await globProjectFiles(resolvedRoot, args.pattern, args.limit),
        evidence: [],
      }),
    })
    addTool({
      name: 'grep_search',
      description: 'Search literal text inside project files (uses ripgrep when available).',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          glob: { type: 'string', description: 'Optional glob filter (e.g. "*.js").' },
          maxMatches: { type: 'number' },
        },
        required: ['query'],
      },
      execute: async (args, signal) => {
        const res = await grepProjectFiles(resolvedRoot, args.query, { glob: args.glob, maxMatches: args.maxMatches, signal })
        return { text: res.text, evidence: res.refs }
      },
    })
    addTool({
      name: 'read_file',
      description: 'Read a bounded line range from a text file in the project (max 250 lines). Sensitive files (.env, *.pem, *.key, secrets.json) are blocked.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          startLine: { type: 'number' },
          endLine: { type: 'number' },
        },
        required: ['path'],
      },
      execute: async (args) => {
        const res = await readContainedFile(resolvedRoot, args.path, {
          startLine: args.startLine,
          endLine: args.endLine,
        })
        return { text: res.text, evidence: [res.ref] }
      },
    })
    addTool({
      name: 'git_inspect',
      description: 'Inspect repository git history read-only.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['status', 'log', 'diff_stat', 'show_commit', 'hotspots'] },
          ref: { type: 'string', description: 'Optional commit/branch ref for diff_stat or show_commit.' },
          limit: { type: 'number' },
        },
        required: ['action'],
      },
      execute: async (args, signal) => ({
        text: await runGitInspect(resolvedRoot, { action: args.action, ref: args.ref, limit: args.limit, signal }),
        evidence: [`git:${args.action}`],
      }),
    })
  }

  if (typeof rt?.wikiSearch === 'function') {
    addTool({
      name: 'wiki_search',
      description: 'Search the Living Wiki, OpenWiki pages, and unified negative exclusions.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query'],
      },
      execute: async (args) => {
        const res = await rt.wikiSearch({
          query: String(args.query ?? ''),
          ...(projectId ? { projectId } : {}),
        })
        const hits = Array.isArray(res?.hits) ? res.hits.slice(0, 15) : []
        return {
          text: hits.length > 0 ? JSON.stringify(hits, null, 2) : 'No Wiki matches found.',
          evidence: hits.slice(0, 4).map(h => `wiki:${h.docKey ?? h.path ?? h.label}`),
        }
      },
    })
  }

  if (typeof rt?.wikiReadDoc === 'function') {
    addTool({
      name: 'wiki_read',
      description: 'Read a Living Wiki document (personal, project docKey, or openwiki page).',
      parameters: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['personal', 'project', 'openwiki'] },
          doc_key: { type: 'string', description: 'vision|architecture|decisions|known-issues for project, or relative .md path for openwiki.' },
        },
        required: ['scope'],
      },
      execute: async (args) => {
        const scope = args.scope === 'project' || args.scope === 'openwiki' ? args.scope : 'personal'
        if (scope !== 'personal' && !projectId) return { text: 'No registered project ID is bound.', evidence: [] }
        const doc = await rt.wikiReadDoc({
          scope,
          ...(scope === 'personal' ? {} : { projectId, docKey: String(args.doc_key ?? '') }),
        })
        const label = scope === 'personal' ? 'wiki:personal' : `${scope}:${args.doc_key}`
        return {
          text: doc?.content ? clip(doc.content, MAX_TOOL_OUTPUT_CHARS) : '(empty document)',
          evidence: doc?.content ? [label] : [],
        }
      },
    })
  }

  if (resolvedRoot || projectId) {
    const managedDirOf = () => (projectId ? rt?.wikiManagedOpenWikiDir?.(projectId) : undefined)
    addTool({
      name: 'openwiki_digest',
      description: 'Inspect the project OpenWiki digest (repo-bundled or DS Bot managed OKF v0.3 pages, stale status).',
      parameters: { type: 'object', properties: {} },
      execute: async () => {
        const digest = readOpenWikiDigest(resolvedRoot ?? '', { now: Date.now(), maxPages: 80, managedDir: managedDirOf() })
        if (!digest.detected) return { text: 'No OpenWiki knowledge base detected for this project.', evidence: [] }
        return {
          text: clip(JSON.stringify({
            source: digest.source ?? 'repo',
            dir: digest.dirRelative,
            pageCount: digest.pageCount,
            staleCount: digest.staleCount,
            indexExcerpt: digest.indexExcerpt,
            quickstartExcerpt: digest.quickstartExcerpt,
            pages: digest.pages.map(p => ({ path: p.path, title: p.title, type: p.type, stale: p.stale, description: p.description })),
          }, null, 2), MAX_TOOL_OUTPUT_CHARS),
          evidence: [`openwiki:${digest.dirRelative}`],
        }
      },
    })
    addTool({
      name: 'openwiki_search',
      description: 'Search inside the project OpenWiki knowledge base.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query'],
      },
      execute: async (args) => {
        const hits = searchOpenWiki(resolvedRoot ?? '', {
          query: String(args.query ?? ''),
          projectId,
          limit: 12,
          managedDir: managedDirOf(),
        })
        return {
          text: hits.length > 0 ? JSON.stringify(hits, null, 2) : 'No OpenWiki matches found.',
          evidence: hits.slice(0, 4).map(h => `openwiki:${h.path}`),
        }
      },
    })
    addTool({
      name: 'openwiki_read',
      description: 'Read a full OpenWiki page including OKF frontmatter sources and freshness.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Relative .md path inside OpenWiki.' } },
        required: ['path'],
      },
      execute: async (args) => {
        const page = readOpenWikiPage(resolvedRoot ?? '', String(args.path ?? ''), {
          now: Date.now(),
          managedDir: managedDirOf(),
        })
        if (!page) return { text: `OpenWiki page not found: ${args.path}`, evidence: [] }
        return {
          text: clip(JSON.stringify({
            path: page.path,
            source: page.source ?? 'repo',
            title: page.title,
            type: page.type,
            status: page.status,
            stale: page.stale,
            tags: page.tags,
            sources: page.sources ?? [],
            content: page.content,
          }, null, 2), MAX_TOOL_OUTPUT_CHARS),
          evidence: [`openwiki:${page.path}`],
        }
      },
    })
  }

  if (typeof rt?.envisagerListForProject === 'function' && (projectId || resolvedRoot)) {
    addTool({
      name: 'envisager_list_wishes',
      description: 'List Wish Trees (Envisager) linked to this project.',
      parameters: { type: 'object', properties: {} },
      execute: async () => {
        const wishes = await rt.envisagerListForProject(projectId, resolvedRoot)
        return {
          text: wishes.length > 0 ? JSON.stringify(wishes.slice(0, 20), null, 2) : 'No wish trees linked to this project yet.',
          evidence: [],
        }
      },
    })
  }

  if (allowPropose && projectId && typeof rt?.wikiPropose === 'function') {
    addTool({
      name: 'wiki_propose',
      description: `Submit a reviewable Living Wiki update proposal for this project (max ${MAX_PROPOSALS_PER_RUN} per run). Never modifies repo files directly.`,
      parameters: {
        type: 'object',
        properties: {
          doc_key: { type: 'string', enum: ['vision', 'architecture', 'decisions', 'known-issues'] },
          title: { type: 'string' },
          content: { type: 'string' },
          reason: { type: 'string' },
        },
        required: ['doc_key', 'title', 'content'],
      },
      execute: async (args) => {
        if (proposalCount >= MAX_PROPOSALS_PER_RUN) {
          return { text: `Proposal limit reached (${MAX_PROPOSALS_PER_RUN} per run).`, evidence: [] }
        }
        const docKey = ['vision', 'architecture', 'decisions', 'known-issues'].includes(args.doc_key) ? args.doc_key : 'decisions'
        const res = await rt.wikiPropose({
          projectId,
          docKey,
          title: String(args.title ?? ''),
          proposedAppend: String(args.content ?? ''),
          reason: String(args.reason ?? 'Proposed by Deep-Dive Harness'),
        })
        proposalCount += 1
        return {
          text: `Submitted Wiki proposal ${res?.proposal?.id ?? ''} for ${docKey}.`,
          evidence: [`proposal:${docKey}`],
        }
      },
    })
  }

  if (profile === 'project-verify' && resolvedRoot) {
    addTool({
      name: 'run_readonly_check',
      description: 'Run an allowlisted read-only verification check (package-scripts, deps-summary, openwiki-status, npm-test, npm-lint, node-test). Env secrets are stripped.',
      parameters: {
        type: 'object',
        properties: {
          check: { type: 'string', enum: ['package-scripts', 'deps-summary', 'openwiki-status', 'npm-test', 'npm-lint', 'node-test'] },
          script: { type: 'string', description: 'Optional script name for node-test matching /^(test|lint|check|typecheck)(:[\\w-]+)?$/.' },
        },
        required: ['check'],
      },
      execute: async (args, signal) => {
        const text = await runReadonlyCheck(rt, { workDir: resolvedRoot, projectId, check: args.check, script: args.script, signal })
        return { text, evidence: [`check:${args.check}`] }
      },
    })
  }

  return tools
}

/**
 * Multi-turn tool-calling loop on top of `assembleLlmStream`.
 * Gracefully finishes on step 1 when a model (or 1-turn unit-test mock) emits no tool calls.
 */
export async function runDeepHarness(rt, {
  route,
  system,
  user,
  tools = [],
  maxSteps = 8,
  maxTokens = DEFAULT_MAX_TOKENS,
  timeoutMs = DEFAULT_RUN_TIMEOUT_MS,
  stepTimeoutMs = DEFAULT_STEP_TIMEOUT_MS,
  cacheTag = 'harness',
  signal,
  runCtx,
} = {}) {
  if (!route?.provider || !route?.model) {
    throw badRequest('Invalid model route for Deep-Dive Harness', 'bot/no-model')
  }
  const info = await rt?.ctx?.llm?.resolveModelInfo?.(route.provider, route.model).catch(() => undefined)
  const efforts = info?.reasoning?.efforts ?? []
  const effort = efforts.some(entry => entry.id === 'off') ? 'off' : efforts.at(0)?.id
  const runAbort = AbortSignal.timeout(timeoutMs)
  const overallSignal = signal ? AbortSignal.any([signal, runAbort]) : runAbort
  const cacheSessionId = stableCacheKey('deep-harness', cacheTag)

  const toolMap = new Map()
  const toolSchemas = []
  for (const tool of Array.isArray(tools) ? tools : []) {
    if (!tool?.name || typeof tool.execute !== 'function') continue
    toolMap.set(tool.name, tool)
    toolSchemas.push({
      name: tool.name,
      description: tool.description ?? '',
      parameters: tool.parameters ?? { type: 'object', properties: {} },
    })
  }

  const messages = [
    createUserMessage({
      content: [{ type: 'text', text: String(user ?? '') }],
      source: { kind: 'user' },
    }),
  ]
  const steps = []
  const evidence = []
  const seenEvidence = new Set()
  const pushEvidence = (item) => {
    const clean = clip(String(item ?? ''), 160)
    if (!clean || seenEvidence.has(clean) || evidence.length >= MAX_EVIDENCE_ITEMS) return
    seenEvidence.add(clean)
    evidence.push(clean)
  }

  let toolCallCount = 0
  let lastText = ''
  const totalSteps = Math.max(1, Math.min(Number(maxSteps) || 8, 16))

  for (let stepIdx = 0; stepIdx < totalSteps; stepIdx += 1) {
    if (overallSignal.aborted) {
      throw new Error(signal?.aborted ? 'Run cancelled' : `Deep-Dive Harness timed out after ${Math.round(timeoutMs / 1000)}s`)
    }
    const isFinalStep = stepIdx === totalSteps - 1
    if (isFinalStep && toolCallCount > 0) {
      messages.push(createUserMessage({
        content: [{ type: 'text', text: 'You have reached the tool step limit. Produce the final answer now strictly following the requested format, grounded only in the evidence gathered above.' }],
        source: { kind: 'user' },
      }))
    }
    const stepSignal = AbortSignal.any([overallSignal, AbortSignal.timeout(stepTimeoutMs)])
    const callOptions = {
      provider: route.provider,
      model: route.model,
      ...(cacheSessionId ? { sessionId: cacheSessionId } : {}),
      ...(effort ? { reasoningEffort: effort } : {}),
      system,
      messages,
      ...(toolSchemas.length > 0 && !isFinalStep ? { tools: toolSchemas } : {}),
      maxTokens,
      signal: stepSignal,
    }
    const assembler = await (rt.assembleLlm
      ? rt.assembleLlm(callOptions)
      : assembleLlmStream(rt.ctx, callOptions, { backoff: rt.config?.llmRetryBackoff }))
    const finish = assembler?.finish
    if (finish?.kind === 'aborted') {
      throw new Error(signal?.aborted ? 'Run cancelled' : `${route.provider}/${route.model} timed out`)
    }
    if (finish?.kind === 'error') {
      const failure = finish.failure
      const label = [failure?.code, failure?.status].filter(Boolean).join(' ')
      throw new Error(`Model error${label ? ` (${label})` : ''}: ${failure?.message ?? 'unknown error'}`)
    }

    const blocks = Array.isArray(assembler?.blocks?.()) ? assembler.blocks() : []
    const text = blocks
      .filter(block => block?.type === 'text' && typeof block.text === 'string')
      .map(block => block.text)
      .join('\n')
      .trim()
    if (text) lastText = text

    const toolCalls = blocks.filter(block => block?.type === 'tool-call' && typeof block.name === 'string')
    if (toolCalls.length === 0 || isFinalStep) {
      return {
        text: lastText,
        steps,
        toolCallCount,
        evidence,
        stepCount: stepIdx + 1,
      }
    }

    messages.push(createAssistantMessage({
      content: blocks,
      source: { provider: route.provider, model: route.model },
    }))

    for (const call of toolCalls) {
      if (overallSignal.aborted) {
        throw new Error(signal?.aborted ? 'Run cancelled' : 'Deep-Dive Harness timed out')
      }
      toolCallCount += 1
      const callId = typeof call.id === 'string' && call.id !== '' ? call.id : `call_${toolCallCount}`
      const args = parseToolArgs(call.arguments)
      const argsSummary = summarizeArgs(args)
      const toolDef = toolMap.get(call.name)
      const startedAt = Date.now()
      let ok = true
      let outputText = ''

      await runCtx?.setAction?.(`${call.name}${argsSummary ? ` (${argsSummary})` : ''}`)

      if (!toolDef) {
        ok = false
        outputText = `Unknown tool: ${call.name}`
      } else {
        try {
          const perToolTimeout = call.name === 'run_readonly_check' ? CHECK_EXEC_TIMEOUT_MS + 5_000 : TOOL_EXEC_TIMEOUT_MS
          const result = await runWithTimeout(sig => toolDef.execute(args, sig), perToolTimeout, overallSignal)
          if (result && typeof result === 'object') {
            outputText = clip(String(result.text ?? ''), MAX_TOOL_OUTPUT_CHARS)
            if (Array.isArray(result.evidence)) {
              for (const item of result.evidence) pushEvidence(item)
            }
          } else {
            outputText = clip(String(result ?? ''), MAX_TOOL_OUTPUT_CHARS)
          }
        } catch (err) {
          ok = false
          outputText = clip(`Error: ${err?.message ?? err}`, 1_000)
        }
      }

      const durationMs = Math.max(0, Date.now() - startedAt)
      const stepRecord = {
        index: toolCallCount,
        tool: call.name,
        args: argsSummary,
        ok,
        durationMs,
        summary: clip(outputText.replace(/\s+/g, ' '), 240),
        at: Date.now(),
      }
      steps.push(stepRecord)
      await runCtx?.recordStep?.(stepRecord, evidence)

      messages.push(createToolResultMessage({
        callId,
        content: [{ type: 'text', text: outputText }],
        isError: !ok,
      }))
    }
  }

  return {
    text: lastText,
    steps,
    toolCallCount,
    evidence,
    stepCount: totalSteps,
  }
}

export function harnessRoutes(rt) {
  const requireReady = async () => {
    await rt.load?.()
    await rt.projectsReady?.()
  }
  return {
    'harness-runs': {
      readOnly: true,
      handler: async ({ body }) => {
        await requireReady()
        return rt.harnessListRuns({
          kind: typeof body?.kind === 'string' && body.kind ? body.kind : undefined,
          projectId: typeof body?.projectId === 'string' && body.projectId ? body.projectId : undefined,
          limit: Number.isInteger(body?.limit) && body.limit > 0 ? Math.min(body.limit, 100) : 30,
        })
      },
    },
    'harness-run': {
      readOnly: true,
      handler: async ({ body }) => {
        await requireReady()
        return rt.harnessGetRun(String(body?.runId ?? ''))
      },
    },
    'harness-cancel': {
      readOnly: false,
      handler: async ({ body }) => {
        await requireReady()
        return rt.harnessCancelRun(String(body?.runId ?? ''))
      },
    },
  }
}

export function install(rt) {
  const rootDir = join(rt.home, 'harness-runs')
  const indexPath = join(rootDir, 'index.json')
  const serialized = createWriteQueue()
  const activeRuns = new Map() // runId -> { controller, promise, record }
  let lastFeedAt = new Map()

  const assertRunId = (raw) => {
    const safe = String(raw ?? '').trim()
    if (!RUN_ID_RE.test(safe)) throw badRequest('Invalid run ID')
    return safe
  }

  const runPathOf = runId => join(rootDir, `${assertRunId(runId)}.json`)

  const summaryOf = run => ({
    id: run.id,
    kind: run.kind,
    title: run.title,
    status: run.status,
    ...(run.projectId ? { projectId: run.projectId } : {}),
    ...(run.scopeKey ? { scopeKey: run.scopeKey } : {}),
    stepCount: Array.isArray(run.steps) ? run.steps.length : (Number(run.stepCount) || 0),
    currentAction: run.currentAction ?? '',
    ...(run.error ? { error: run.error } : {}),
    ...(run.resultSummary ? { resultSummary: run.resultSummary } : {}),
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    ...(run.finishedAt ? { finishedAt: run.finishedAt } : {}),
  })

  const emitFeed = (run, { force = false } = {}) => {
    const now = Date.now()
    const prev = lastFeedAt.get(run.id) ?? 0
    if (!force && now - prev < FEED_THROTTLE_MS) return
    lastFeedAt.set(run.id, now)
    if (run.status !== 'running') lastFeedAt.delete(run.id)
    rt.publishLocalFeed?.('harness-run', {
      runId: run.id,
      kind: run.kind,
      status: run.status,
      stepCount: Array.isArray(run.steps) ? run.steps.length : 0,
      currentAction: run.currentAction ?? '',
      ...(run.projectId ? { projectId: run.projectId } : {}),
    })
  }

  const readIndex = async () => {
    const data = await readJson(indexPath, { runs: [] })
    return Array.isArray(data?.runs) ? data.runs : []
  }

  const persistRun = async (run) => serialized(async () => {
    await writeJsonAtomic(runPathOf(run.id), rootDir, run)
    const runs = await readIndex()
    const next = [summaryOf(run), ...runs.filter(item => item?.id !== run.id)].slice(0, MAX_RUN_SUMMARIES)
    await writeJsonAtomic(indexPath, rootDir, { runs: next, updatedAt: Date.now() })
  })

  let reconciledRunning = false
  const reconcileStaleRuns = async () => {
    if (reconciledRunning || rt.readOnly?.() !== undefined) return
    reconciledRunning = true
    try {
      await serialized(async () => {
        const runs = await readIndex()
        let changed = false
        const now = Date.now()
        const next = []
        for (const item of runs) {
          if (item && item.status === 'running' && !activeRuns.has(item.id)) {
            changed = true
            const updated = { ...item, status: 'interrupted', currentAction: '', finishedAt: now, updatedAt: now }
            next.push(updated)
            if (RUN_ID_RE.test(String(item.id ?? ''))) {
              const saved = await readJson(runPathOf(item.id), null)
              if (saved && saved.status === 'running') {
                await writeJsonAtomic(runPathOf(item.id), rootDir, {
                  ...saved,
                  status: 'interrupted',
                  currentAction: '',
                  finishedAt: now,
                  updatedAt: now,
                }).catch(() => {})
              }
            }
          } else {
            next.push(item)
          }
        }
        if (changed) {
          await writeJsonAtomic(indexPath, rootDir, { runs: next, updatedAt: now })
        }
      })
    } catch {
      reconciledRunning = false
    }
  }

  async function harnessListRuns({ kind, projectId, limit = 30 } = {}) {
    await reconcileStaleRuns()
    const runs = await readIndex()
    const filtered = runs
      .filter(item => item && (!kind || item.kind === kind) && (!projectId || item.projectId === projectId))
      .map(item => {
        const active = activeRuns.get(item.id)
        return active ? summaryOf(active.record) : item
      })
      .slice(0, limit)
    return { runs: filtered }
  }

  async function harnessGetRun(runId) {
    const safe = assertRunId(runId)
    const active = activeRuns.get(safe)
    if (active) return { run: structuredClone(active.record) }
    await reconcileStaleRuns()
    const saved = await readJson(runPathOf(safe), null)
    if (!saved || !saved.id) throw notFound('Harness run not found')
    return { run: saved }
  }

  async function harnessCancelRun(runId) {
    const safe = assertRunId(runId)
    const active = activeRuns.get(safe)
    if (active) {
      active.record.status = 'cancelled'
      active.record.currentAction = 'Cancelling…'
      active.record.updatedAt = Date.now()
      active.controller.abort()
      await persistRun(active.record).catch(() => {})
      emitFeed(active.record, { force: true })
      return { ok: true, status: 'cancelled', run: structuredClone(active.record) }
    }
    const saved = await readJson(runPathOf(safe), null)
    if (!saved || !saved.id) throw notFound('Harness run not found')
    if (saved.status === 'running' && rt.readOnly?.() === undefined) {
      const now = Date.now()
      const cancelled = { ...saved, status: 'cancelled', currentAction: '', finishedAt: now, updatedAt: now }
      await persistRun(cancelled).catch(() => {})
      emitFeed(cancelled, { force: true })
      return { ok: true, status: 'cancelled', run: cancelled }
    }
    return { ok: true, status: saved.status, run: saved }
  }

  async function harnessStartAsync({ kind = 'task', title = 'Background task', projectId, scopeKey, meta, execute } = {}) {
    if (typeof execute !== 'function') throw badRequest('harnessStartAsync requires an execute function')
    const runId = makeRunId()
    const now = Date.now()
    const controller = new AbortController()
    const record = {
      id: runId,
      kind: clip(kind, 48) || 'task',
      title: clip(title, 120) || 'Background task',
      status: 'running',
      ...(projectId ? { projectId } : {}),
      ...(scopeKey ? { scopeKey } : {}),
      ...(meta ? { meta } : {}),
      currentAction: 'Starting…',
      steps: [],
      evidence: [],
      result: null,
      resultSummary: '',
      error: null,
      createdAt: now,
      updatedAt: now,
    }

    await persistRun(record)
    emitFeed(record, { force: true })

    const runCtx = {
      runId,
      signal: controller.signal,
      setAction: async (action) => {
        if (controller.signal.aborted) return
        record.currentAction = clip(action, 160)
        record.updatedAt = Date.now()
        emitFeed(record)
      },
      recordStep: async (step, evList) => {
        if (record.steps.length < MAX_STEP_TRACES) record.steps.push(step)
        if (Array.isArray(evList)) {
          record.evidence = evList.slice(0, MAX_EVIDENCE_ITEMS)
        }
        record.updatedAt = Date.now()
        await persistRun(record).catch(() => {})
        emitFeed(record)
      },
    }

    const promise = (async () => {
      let finalStatus = 'completed'
      try {
        const result = await execute(runCtx)
        if (controller.signal.aborted || record.status === 'cancelled') {
          finalStatus = 'cancelled'
        } else {
          finalStatus = 'completed'
          record.result = result ?? null
          if (typeof result?.summary === 'string') record.resultSummary = clip(result.summary, 240)
          else if (typeof result?.finding?.title === 'string') record.resultSummary = clip(result.finding.title, 240)
          else if (typeof result?.tree?.title === 'string') record.resultSummary = clip(result.tree.title, 240)
        }
      } catch (err) {
        if (controller.signal.aborted || record.status === 'cancelled') {
          finalStatus = 'cancelled'
        } else {
          finalStatus = 'failed'
          record.error = clip(err?.message ?? String(err), 400)
        }
      } finally {
        const finishedAt = Date.now()
        record.finishedAt = finishedAt
        record.updatedAt = finishedAt
        record.currentAction = ''
        const finalRecord = { ...record, status: finalStatus }
        await persistRun(finalRecord).catch(() => {})
        record.status = finalStatus
        activeRuns.delete(runId)
        emitFeed(record, { force: true })
      }
    })()

    activeRuns.set(runId, { controller, promise, record })
    return { runId, run: structuredClone(record) }
  }

  async function harnessSweep({ now = Date.now(), maxAgeMs } = {}) {
    const ageMs = Number.isFinite(maxAgeMs) ? maxAgeMs : localRetentionPolicy(rt.config).proactiveMs
    if (!(ageMs > 0)) return { skipped: true, removed: 0 }
    return serialized(async () => {
      const runs = await readIndex()
      const kept = []
      let removed = 0
      const knownIds = new Set()
      for (const item of runs) {
        const id = typeof item?.id === 'string' ? item.id : ''
        if (!RUN_ID_RE.test(id)) continue
        knownIds.add(id)
        const active = activeRuns.has(id) || item.status === 'running'
        const ts = Number.isFinite(item.finishedAt) ? item.finishedAt : (Number.isFinite(item.updatedAt) ? item.updatedAt : (Number.isFinite(item.createdAt) ? item.createdAt : 0))
        if (active || ts <= 0 || now - ts < ageMs) {
          kept.push(item)
          continue
        }
        await unlink(join(rootDir, `${id}.json`)).catch(() => {})
        removed += 1
      }
      const files = await readdir(rootDir).catch(() => [])
      for (const file of files) {
        if (!file.endsWith('.json') || file === 'index.json') continue
        const id = file.slice(0, -'.json'.length)
        if (!RUN_ID_RE.test(id) || knownIds.has(id) || activeRuns.has(id)) continue
        const data = await readJson(join(rootDir, file), null)
        const ts = Number.isFinite(data?.finishedAt) ? data.finishedAt : (Number.isFinite(data?.updatedAt) ? data.updatedAt : 0)
        if (data?.status === 'running' || ts <= 0 || now - ts < ageMs) continue
        await unlink(join(rootDir, file)).catch(() => {})
        removed += 1
      }
      if (removed > 0 || kept.length !== runs.length) {
        await writeJsonAtomic(indexPath, rootDir, { runs: kept, updatedAt: now })
      }
      return { removed }
    })
  }

  rt.ctx?.effect?.(() => () => {
    for (const entry of activeRuns.values()) {
      entry.controller.abort()
    }
    activeRuns.clear()
  }, 'ds-bot: deep-harness')

  Object.assign(rt, {
    harnessListRuns,
    harnessGetRun,
    harnessCancelRun,
    harnessStartAsync,
    harnessSweep,
  })
}

export { splitRef }

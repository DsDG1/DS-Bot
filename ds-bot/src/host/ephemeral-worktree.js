// Isolated git worktree helper for ephemeral executor Bots.
// Keeps parallel temporary workers from colliding on the same working tree,
// and never deletes a dirty worktree or an unmerged branch during cleanup.
import { execFile as execFileCb } from 'node:child_process'
import { mkdir, stat } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFile = promisify(execFileCb)
const GIT_TIMEOUT_MS = 10_000

const badRequest = (message, code = 'bot/invalid') => Object.assign(new Error(message), { code })

function slugify(label) {
  const cleaned = String(label ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
  return cleaned || 'worker'
}

const STRIPPED_GIT_ENV_RE = /^(?:GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_COMMON_DIR|GIT_OBJECT_DIRECTORY|GIT_ALTERNATE_OBJECT_DIRECTORIES|GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_\d+|GIT_CONFIG_VALUE_\d+)$/

function sanitizedGitEnv() {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== 'string' || STRIPPED_GIT_ENV_RE.test(key)) continue
    env[key] = value
  }
  env.GIT_TERMINAL_PROMPT = '0'
  return env
}

async function runGit(args, cwd) {
  try {
    return await execFile('git', args, {
      cwd,
      env: sanitizedGitEnv(),
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 512 * 1024,
      windowsHide: true,
    })
  } catch (error) {
    const detail = String(error?.stderr || error?.message || 'git command failed').trim()
    throw badRequest(`Git worktree operation failed: ${detail}`)
  }
}

export async function createWorktree({ home, baseDir, label = 'worker' }) {
  if (typeof home !== 'string' || home.trim() === '') throw badRequest('Missing runtime home directory')
  if (typeof baseDir !== 'string' || baseDir.trim() === '') throw badRequest('Choose a git repository folder first')

  const absBase = resolve(baseDir.trim())
  const st = await stat(absBase).catch(() => undefined)
  if (!st?.isDirectory()) throw badRequest(`Folder does not exist: ${absBase}`)

  const { stdout: rootOut } = await runGit(['rev-parse', '--show-toplevel'], absBase)
  const repoRoot = String(rootOut ?? '').trim()
  if (!repoRoot) throw badRequest('Folder is not inside a git repository')

  const token = randomUUID().replace(/-/g, '').slice(0, 8)
  const slug = slugify(label)
  const branch = `ephemeral/${slug}-${token}`
  const worktreeRoot = join(home, 'worktrees')
  const worktreePath = join(worktreeRoot, `${slug}-${token}`)

  await mkdir(worktreeRoot, { recursive: true })
  await runGit(['worktree', 'add', '-b', branch, '--', worktreePath, 'HEAD'], repoRoot)

  return {
    worktreePath,
    worktreeBranch: branch,
    worktreeBaseDir: repoRoot,
  }
}

export async function cleanupWorktree({ home, baseDir, worktreePath, branch }) {
  if (!worktreePath || typeof worktreePath !== 'string') return { cleaned: true, skipped: true }
  const resolvedWt = resolve(worktreePath)
  if (typeof home === 'string' && home.trim() !== '') {
    const allowedRoot = resolve(home.trim(), 'worktrees')
    if (!resolvedWt.startsWith(`${allowedRoot}/`) && !resolvedWt.startsWith(`${allowedRoot}\\`)) {
      return { cleaned: false, dirty: false, error: 'Refusing to remove worktree outside <home>/worktrees', path: worktreePath }
    }
  }
  const repoRoot = typeof baseDir === 'string' && baseDir.trim() !== '' ? resolve(baseDir.trim()) : undefined
  const deleteBranchSafely = async () => {
    if (!repoRoot || typeof branch !== 'string' || !branch.startsWith('ephemeral/')) return false
    try {
      await runGit(['branch', '-d', '--', branch], repoRoot)
      return true
    } catch {
      return false
    }
  }

  const st = await stat(resolvedWt).catch(() => undefined)
  if (!st?.isDirectory()) {
    if (repoRoot) {
      await runGit(['worktree', 'prune'], repoRoot).catch(() => {})
    }
    const branchDeleted = await deleteBranchSafely()
    return { cleaned: true, missing: true, branchDeleted }
  }

  try {
    const { stdout: statusOut } = await runGit(['status', '--porcelain'], resolvedWt)
    if (String(statusOut ?? '').trim() !== '') {
      return { cleaned: false, dirty: true, path: worktreePath, branch: branch ?? null }
    }
  } catch (error) {
    return { cleaned: false, dirty: false, error: error.message, path: worktreePath, branch: branch ?? null }
  }

  if (!repoRoot) {
    return { cleaned: false, dirty: false, error: 'Missing repository root for worktree cleanup', path: worktreePath }
  }

  await runGit(['worktree', 'remove', '--', resolvedWt], repoRoot)
  await runGit(['worktree', 'prune'], repoRoot).catch(() => {})

  const branchDeleted = await deleteBranchSafely()
  return { cleaned: true, dirty: false, path: worktreePath, branch: branch ?? null, branchDeleted }
}

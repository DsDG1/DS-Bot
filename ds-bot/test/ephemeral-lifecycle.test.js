import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, test } from 'node:test'
import { cleanupWorktree, createWorktree } from '../src/host/ephemeral-worktree.js'
import { ephemeralRoutes, install as installEphemeral } from '../src/host/ephemeral-lifecycle.js'

const execFile = promisify(execFileCb)
const tempDirs = []

async function makeTempDir(prefix = 'ds-bot-ephemeral-') {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

async function initGitRepo(repoDir) {
  await mkdir(repoDir, { recursive: true })
  await execFile('git', ['init'], { cwd: repoDir })
  await execFile('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir })
  await execFile('git', ['config', 'user.name', 'Test User'], { cwd: repoDir })
  await writeFile(join(repoDir, 'README.md'), '# Repo\n')
  await execFile('git', ['add', 'README.md'], { cwd: repoDir })
  await execFile('git', ['commit', '-m', 'init'], { cwd: repoDir })
}

function makeFakeRt({ home, bots, rooms, persistentBotId = 'chief', prefs = {}, llmReply, recycleBehavior }) {
  const recycled = []
  const archivedRooms = []
  const exclusions = []
  const logs = []
  const state = {
    bots: { ...bots },
    rooms: { ...rooms },
    prefs: { ...prefs },
    persistentBotId,
    mainBotIds: ['chief'],
  }

  const rt = {
    home,
    state,
    config: { ephemeralRecycleRetryMs: 0, ephemeralRecycleAttempts: 3 },
    ctx: {},
    load: async () => {},
    roomOf: id => state.rooms[id],
    isMain: id => state.mainBotIds.includes(id),
    defaultRef: () => 'relay/fast',
    assembleLlm: async () => ({
      finish: { kind: 'stop' },
      blocks: () => [{ type: 'text', text: llmReply ?? '{"summary":"Shipped cafe flow","lessons":["Keep verification separate from implementation"],"exclusions":[{"label":"Forced timers","reason":"Creates stress during first lesson"}]}' }],
    }),
    envisagerExclude: async (entry) => {
      exclusions.push(entry)
      return { exclusion: { id: `excl-${exclusions.length}`, ...entry } }
    },
    recycleBot: async (id) => {
      if (typeof recycleBehavior === 'function') return recycleBehavior(id, recycled)
      recycled.push(id)
      delete state.bots[id]
      return { recycled: true }
    },
    archiveRoom: async (roomId) => {
      archivedRooms.push(roomId)
      state.rooms[roomId].archivedAt = Date.now()
      return { room: state.rooms[roomId] }
    },
    unarchiveRoom: async (roomId) => {
      delete state.rooms[roomId].archivedAt
      return { room: state.rooms[roomId] }
    },
    logRoom: (room, line) => {
      logs.push({ roomId: room.id, line })
    },
  }
  installEphemeral(rt)
  return { rt, recycled, archivedRooms, exclusions, logs }
}

test('createWorktree and cleanupWorktree remove clean worktrees and preserve dirty ones', async () => {
  const home = await makeTempDir()
  const repoDir = join(home, 'repo')
  await initGitRepo(repoDir)

  const clean = await createWorktree({ home, baseDir: repoDir, label: 'Clean Worker' })
  assert.ok(existsSync(clean.worktreePath))
  assert.match(clean.worktreeBranch, /^ephemeral\/clean-worker-/)
  const cleanRes = await cleanupWorktree({
    baseDir: clean.worktreeBaseDir,
    worktreePath: clean.worktreePath,
    branch: clean.worktreeBranch,
  })
  assert.equal(cleanRes.cleaned, true)
  assert.equal(cleanRes.dirty, false)
  assert.equal(existsSync(clean.worktreePath), false)

  const dirty = await createWorktree({ home, baseDir: repoDir, label: 'Dirty Worker' })
  await writeFile(join(dirty.worktreePath, 'uncommitted.txt'), 'keep me\n')
  const dirtyRes = await cleanupWorktree({
    baseDir: dirty.worktreeBaseDir,
    worktreePath: dirty.worktreePath,
    branch: dirty.worktreeBranch,
  })
  assert.equal(dirtyRes.cleaned, false)
  assert.equal(dirtyRes.dirty, true)
  assert.equal(existsSync(dirty.worktreePath), true)
})

test('onGoalCompleted distills lessons, feeds exclusions, recycles bound workers, archives ephemeral room, and writes report', async () => {
  const home = await makeTempDir()
  const repoDir = join(home, 'repo')
  await initGitRepo(repoDir)
  const wt = await createWorktree({ home, baseDir: repoDir, label: 'Exec' })

  const { rt, recycled, archivedRooms, exclusions, logs } = makeFakeRt({
    home,
    bots: {
      chief: { id: 'chief', name: 'Chief', main: true, model: 'relay/fast' },
      exec: {
        id: 'exec', name: 'Exec', main: false,
        ephemeral: { roomId: 'room-1', role: 'executor', recycleOnComplete: true, ...wt },
      },
      keep: {
        id: 'keep', name: 'Keep', main: false,
        ephemeral: { roomId: 'room-1', role: 'advisor', recycleOnComplete: false },
      },
    },
    rooms: {
      'room-1': {
        id: 'room-1',
        name: 'Cafe Lesson',
        workDir: repoDir,
        members: ['chief', 'exec', 'keep'],
        ephemeral: { source: 'envisager', treeId: 'wish-123456', archiveOnComplete: true },
        log: [{ who: 'Exec', text: 'Implemented greeting flow and ran tests.' }],
      },
    },
  })

  const res = await rt.onGoalCompleted(rt.state.rooms['room-1'], {
    title: 'Cafe First Lesson',
    objective: 'Order coffee in two minutes',
    summary: 'Passed all checks',
  })

  assert.equal(res.archived, true)
  assert.deepEqual(archivedRooms, ['room-1'])
  assert.deepEqual(recycled, ['exec'])
  assert.equal(res.recycled.length, 1)
  assert.equal(res.worktrees[0].cleaned, true)
  assert.equal(exclusions.length, 1)
  assert.equal(exclusions[0].scopeKey, `dir:${repoDir}`)
  assert.equal(exclusions[0].label, 'Forced timers')

  const lessons = await readFile(join(home, 'ephemeral', 'lessons.md'), 'utf8')
  assert.match(lessons, /Keep verification separate from implementation/)
  assert.equal(logs.length, 1)

  const reports = await rt.ephemeralReports()
  assert.equal(reports.reports.length, 1)
  assert.equal(reports.reports[0].roomId, 'room-1')
  assert.equal(reports.reports[0].recycledCount, 1)
})

test('recycleBoundWorkers retries transient busy and defers guarded workers without failing wrap-up', async () => {
  const home = await makeTempDir()
  let execAttempts = 0
  const { rt } = makeFakeRt({
    home,
    bots: {
      chief: { id: 'chief', name: 'Chief', main: true, model: 'relay/fast' },
      exec: { id: 'exec', name: 'Exec', ephemeral: { roomId: 'room-2', recycleOnComplete: true } },
      busyBot: { id: 'busyBot', name: 'BusyBot', ephemeral: { roomId: 'room-2', recycleOnComplete: true } },
    },
    rooms: {
      'room-2': { id: 'room-2', name: 'Temp Room', members: ['chief', 'exec', 'busyBot'], ephemeral: { archiveOnComplete: true } },
    },
    recycleBehavior: async (id, recycledList) => {
      if (id === 'exec') {
        execAttempts += 1
        if (execAttempts === 1) throw Object.assign(new Error('busy'), { reason: 'busy' })
        recycledList.push(id)
        return { recycled: true }
      }
      return { recycled: false, deferred: true, reason: 'coordination' }
    },
  })

  const res = await rt.wrapUpRoom('room-2', { distill: false })
  assert.equal(execAttempts, 2)
  assert.equal(res.recycled.length, 1)
  assert.equal(res.recycled[0].botId, 'exec')
  assert.equal(res.deferred.length, 1)
  assert.equal(res.deferred[0].botId, 'busyBot')
  assert.equal(res.deferred[0].reason, 'coordination')
  assert.equal(res.archived, true)
})

test('onGoalCompleted leaves ordinary non-ephemeral groups untouched', async () => {
  const home = await makeTempDir()
  const { rt, archivedRooms, recycled } = makeFakeRt({
    home,
    bots: {
      chief: { id: 'chief', name: 'Chief', main: true },
      helper: { id: 'helper', name: 'Helper' },
    },
    rooms: {
      'room-std': { id: 'room-std', name: 'Regular Group', members: ['chief', 'helper'] },
    },
  })

  const res = await rt.onGoalCompleted(rt.state.rooms['room-std'], { title: 'Standard Goal' })
  assert.equal(res, undefined)
  assert.equal(archivedRooms.length, 0)
  assert.equal(recycled.length, 0)
})

test('ephemeralRoutes sets read-only flags properly', () => {
  const routes = ephemeralRoutes({ load: async () => {} })
  assert.equal(routes['ephemeral-reports'].readOnly, true)
  assert.equal(routes['ephemeral-wrap-up'].readOnly, false)
  assert.equal(routes['ephemeral-archive-room'].readOnly, false)
})

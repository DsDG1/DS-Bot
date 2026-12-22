import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, test } from 'node:test'
import { install as installProjects } from '../src/host/projects.js'
import { install as installWiki } from '../src/host/wiki.js'
import { install as installEnvisager } from '../src/host/envisager.js'
import { install as installEphemeral } from '../src/host/ephemeral-lifecycle.js'
import { install as installInbox } from '../src/host/inbox.js'
import { install as installProactive } from '../src/host/proactive.js'
import { createFakeWorkspaceRegistry } from './fake-workspace-registry.js'

const execFile = promisify(execFileCb)
const tempDirs = []

async function makeTempDir(prefix = 'corvelle-e2e-') {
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

test('full Corvelle PA loop across Stages 1-4 keeps source repo clean and enforces isolation', async () => {
  const home = await makeTempDir('corvelle-home-')
  const projRoot = await makeTempDir('corvelle-repo-')

  await execFile('git', ['init'], { cwd: projRoot })
  await execFile('git', ['config', 'user.email', 'test@example.com'], { cwd: projRoot })
  await execFile('git', ['config', 'user.name', 'Test User'], { cwd: projRoot })
  await writeFile(join(projRoot, 'README.md'), '# DemoApp\nPublic overview only.\n')
  await execFile('git', ['add', 'README.md'], { cwd: projRoot })
  await execFile('git', ['commit', '-m', 'init'], { cwd: projRoot })

  const state = {
    bots: {
      chief: { id: 'chief', name: 'Chief', main: true, workDir: projRoot, model: 'relay/fast' },
      secretBot: { id: 'secretBot', name: 'Private', private: true, workDir: projRoot, model: 'relay/fast' },
      outsiderBot: { id: 'outsiderBot', name: 'FreshEyes', workDir: projRoot, ephemeral: { outsider: true, role: 'outsider' } },
    },
    rooms: {},
    prefs: { defaultBotModel: 'relay/fast' },
    persistentBotId: 'chief',
    mainBotIds: ['chief'],
  }

  const llmCalls = []
  const recycled = []
  const goalBriefs = []
  const roomNotices = []
  let roomSeq = 0
  let botSeq = 0

  const llmQueue = [
    // 1. Envisager start bubbles
    JSON.stringify({ bubbles: [1, 2, 3, 4, 5].map(i => ({ title: `Idea ${i}`, summary: `Benefit ${i}`, rationale: `Why ${i}`, ready: false })) }),
    // 2. Envisager synthesize
    JSON.stringify({
      title: 'Quick Audio Mode',
      wish: 'Listen passively to generated clips.',
      experience: 'Open app and press play without creating a course.',
      scope: ['Reuse TTS pipeline'],
      excluded: ['No forced leaderboards'],
      acceptance: ['Plays smoothly on mobile'],
    }),
    // 3. Ephemeral wrap-up distillation
    JSON.stringify({
      summary: 'Shipped quick audio playback using existing TTS clips.',
      lessons: ['Stream chunks instead of buffering the whole chapter.'],
      decisions: ['Keep audio mode stateless without user accounts.'],
      exclusions: [{ label: 'Eager pre-render all chapters', reason: 'Too slow on startup' }],
    }),
    // 4. Proactive inspection finding
    JSON.stringify({
      hasFindings: true,
      findings: [{ kind: 'opportunity', severity: 'critical', title: 'Cache TTS clips', summary: 'Avoid duplicate synthesis.', details: 'Reuse clip hash key.' }],
    }),
    // 5. Outsider review
    JSON.stringify({ title: 'Button wording unclear', summary: 'Unclear first click', details: '- Rename Launch button' }),
  ]
  let llmIdx = 0

  const rt = {
    home,
    state,
    config: { proactiveTimerMs: 0, ephemeralRecycleRetryMs: 0, ephemeralRecycleAttempts: 1 },
    ctx: { effect: () => {}, workspaceRegistry: createFakeWorkspaceRegistry() },
    load: async () => {},
    selfOf: id => id,
    botOf: id => state.bots[id],
    roomOf: id => state.rooms[id],
    isMain: id => state.mainBotIds.includes(id),
    findRooms: name => Object.values(state.rooms).filter(r => r.name.toLowerCase() === name.toLowerCase()),
    cachedCatalog: () => [
      { ref: 'relay/fast', provider: 'relay', name: 'Fast' },
      { ref: 'openai/smart', provider: 'openai', name: 'Smart' },
    ],
    defaultRef: () => 'relay/fast',
    usageDayRows: async (dayUtc) => {
      assert.match(dayUtc, /^\d{4}-\d{2}-\d{2}$/)
      return [{ session: 's1', owner: 'chief', provider: 'relay', input: 400_000, cacheRead: 200_000, cacheWrite: 0, output: 0, calls: 2 }]
    },
    createBot: async (opts) => {
      const id = `tmp-bot-${++botSeq}`
      const bot = { id, ...opts }
      state.bots[id] = bot
      return bot
    },
    updateBot: async (id, patch) => {
      state.bots[id] = { ...state.bots[id], ...patch }
      return state.bots[id]
    },
    recycleBot: async (id) => {
      recycled.push(id)
      delete state.bots[id]
      return { recycled: true }
    },
    createRoom: async (opts) => {
      const id = `room-${++roomSeq}`
      const room = { id, name: opts.name, members: opts.members, admin: opts.admin, ephemeral: opts.ephemeral, log: [] }
      state.rooms[id] = room
      return room
    },
    updateRoom: async (id, patch) => {
      state.rooms[id] = { ...state.rooms[id], ...patch }
      return state.rooms[id]
    },
    archiveRoom: async (id) => {
      state.rooms[id].archivedAt = Date.now()
      return state.rooms[id]
    },
    unarchiveRoom: async (id) => {
      delete state.rooms[id].archivedAt
      return state.rooms[id]
    },
    goalDraft: async (roomId, brief) => {
      goalBriefs.push({ roomId, brief })
      return { ok: true }
    },
    logRoom: (room, notice) => roomNotices.push({ roomId: room.id, ...notice }),
    assembleLlm: async (opts) => {
      llmCalls.push(opts)
      const text = llmQueue[llmIdx++] ?? '{"hasFindings":false}'
      return { finish: { kind: 'stop' }, blocks: () => [{ type: 'text', text }] }
    },
  }

  installProjects(rt)
  installWiki(rt)
  installEnvisager(rt)
  installEphemeral(rt)
  installInbox(rt)
  installProactive(rt)

  // 1. Register project & write Living Wiki (never inside source repo)
  const { project } = await rt.projectCreate({ name: 'DemoApp', rootDir: projRoot, vision: 'SECRET_PROJECT_VISION' })
  await rt.wikiWriteDoc({ scope: 'personal', content: 'Prefer calm, minimal UI.' })
  await rt.wikiWriteDoc({ scope: 'project', projectId: project.id, docKey: 'decisions', content: 'SECRET_WIKI_DECISION' })

  const chiefBlock = rt.wikiPromptBlock('chief')
  assert.match(chiefBlock, /Prefer calm, minimal UI/)
  assert.match(chiefBlock, /SECRET_WIKI_DECISION/)
  // Frozen cache check: updating personal doc does not mutate frozen block until cleared
  await rt.wikiWriteDoc({ scope: 'personal', content: 'MUTATED_AFTER_FREEZE' })
  assert.doesNotMatch(rt.wikiPromptBlock('chief'), /MUTATED_AFTER_FREEZE/)
  // Private and outsider Bots receive zero Living Wiki
  assert.equal(rt.wikiPromptBlock('secretBot'), '')
  assert.equal(rt.wikiPromptBlock('outsiderBot'), '')

  // 2. Envisager start -> exclude -> synthesize -> dispatch goal (auto-recruits temp Bot)
  const started = await rt.envisagerStart({ mode: 'project', scope: { kind: 'project', projectId: project.id } })
  const firstBubble = started.tree.batches[started.tree.rootId].nodeIds[0]
  await rt.envisagerExclude({ treeId: started.tree.id, nodeId: firstBubble, reason: 'Avoid social gimmicks' })
  const synth = await rt.envisagerSynthesize({ treeId: started.tree.id, nodeId: firstBubble })
  assert.equal(synth.synthesis.title, 'Quick Audio Mode')

  const dispatched = await rt.envisagerDispatch({ treeId: started.tree.id, mode: 'goal' })
  assert.equal(dispatched.mode, 'goal')
  assert.ok(dispatched.recruitedBotId)
  assert.match(goalBriefs[0].brief, /No forced leaderboards/)
  assert.ok(state.rooms[dispatched.roomId].ephemeral)

  // 3. Goal completion -> distill with evidence -> update Wiki -> proposal -> negative memory -> recycle -> archive
  const wrapRes = await rt.onGoalCompleted(state.rooms[dispatched.roomId], {
    title: 'Quick Audio Mode',
    objective: 'Listen passively',
    summary: 'Completed audio playback prototype.',
    evidence: 'Verified with 12 streaming unit tests passing.',
  })
  assert.equal(wrapRes.archived, true)
  assert.equal(recycled.length, 1)
  assert.equal(recycled[0], dispatched.recruitedBotId)
  assert.ok(state.rooms[dispatched.roomId].archivedAt)

  const distillPrompt = llmCalls[2].messages[0].content[0].text
  assert.match(distillPrompt, /Verified with 12 streaming unit tests passing/)

  const archDoc = await rt.wikiReadDoc({ scope: 'project', projectId: project.id, docKey: 'architecture' })
  assert.match(archDoc.content, /Stream chunks instead of buffering/)

  const wikiSt = await rt.wikiState({ projectId: project.id })
  // 1 proposal from envisagerDispatch write-back + 1 from ephemeral wrap-up distillation.
  assert.equal(wikiSt.pendingProposals, 2)
  assert.ok(wikiSt.negative.some(item => item.label === 'Eager pre-render all chapters'))

  // 4. Proactive inspection + zero-history outsider + real Inbox + async idle budget gate
  await rt.proactiveRunInspection({ projectId: project.id })
  const inboxView = rt.inboxView()
  assert.equal(inboxView.items.length, 1)
  assert.equal(inboxView.items[0].kind, 'proactive')
  assert.equal(inboxView.items[0].botId, undefined)
  assert.match(inboxView.items[0].text, /Cache TTS clips/)

  await rt.proactiveRunOutsider({ projectId: project.id, persona: 'first-time-user' })
  const outsiderPrompt = llmCalls[4].messages[0].content[0].text
  assert.doesNotMatch(outsiderPrompt, /SECRET_PROJECT_VISION/)
  assert.doesNotMatch(outsiderPrompt, /SECRET_WIKI_DECISION/)
  assert.match(outsiderPrompt, /Public overview only/)

  const hour = new Date().getHours()
  await rt.proactiveSetConfig({
    idlePool: { enabled: true, dailyTokenLimit: 500_000, windowStartHour: hour, windowEndHour: (hour + 2) % 24 },
  })
  await rt.proactiveIdleAdd({ kind: 'tests', title: 'Low priority cleanup' })
  const idleBlocked = await rt.proactiveIdleRun({ force: false })
  assert.equal(idleBlocked.ran, false)
  assert.equal(idleBlocked.reason, 'budget-reached')
  assert.equal(idleBlocked.todayTokens, 600_000)

  // 5. Verify source repository stayed 100% clean (zero pollution)
  const { stdout } = await execFile('git', ['status', '--porcelain'], { cwd: projRoot })
  assert.equal(stdout.trim(), '')
})

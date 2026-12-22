import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { install as installApprovals } from '../src/host/approvals.js'
import { install as installHarnessBridge, harnessBridgeRoutes } from '../src/host/harness-bridge.js'
import { install as installProjects } from '../src/host/projects.js'

function createFakeWorkspaceRegistry(initial = []) {
  const map = new Map()
  const archivedSessionIds = []
  let seq = 0
  const makeWs = (path, title) => {
    const id = `ws-${++seq}`
    const ws = {
      id,
      path,
      title,
      sessionIds: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      async setTitle(next) { this.title = next },
    }
    map.set(id, ws)
    return ws
  }
  for (const item of initial) makeWs(item.path, item.title)
  return {
    archivedSessionIds,
    list: () => [...map.values()],
    get: id => map.get(id),
    async resolveByPath(path) {
      return [...map.values()].find(ws => ws.path === path)
    },
    async create(path, title) {
      return makeWs(path, title)
    },
    async delete(id) {
      return map.delete(id)
    },
  }
}

async function createBridgeHarness({ requireApproval } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'ds-bot-harness-bridge-'))
  const home = join(dir, 'bot')
  const projectsRoot = join(dir, 'projects')
  const ctx = new EventEmitter()
  const workspaceRegistry = createFakeWorkspaceRegistry()
  const teamWs = await workspaceRegistry.create(join(dir, 'bot-workspace'), 'DS Bot')

  const sessions = new Map()
  let sessionSeq = 0
  const presetPins = new Map()
  const promptRequests = []
  const pageRequests = []
  const sentNotices = []
  const writableGrants = new Map() // sessionId -> Set<dir>
  const sandboxPolicy = {
    registerWritableRoot(session, rootDir) {
      let set = writableGrants.get(session.id)
      if (!set) { set = new Set(); writableGrants.set(session.id, set) }
      set.add(rootDir)
      return () => {
        set.delete(rootDir)
        if (set.size === 0) writableGrants.delete(session.id)
      }
    },
  }
  const permissionPresets = {
    catalog: () => ({ options: [{ value: 'container-sandbox' }, { value: 'danger-full-access' }] }),
    set(session, preset) { presetPins.set(session.id, preset) },
  }
  const sessionController = {
    async create({ workspaceId }) {
      const id = `h-sess-${++sessionSeq}`
      const ws = workspaceRegistry.get(workspaceId)
      ws.sessionIds.push(id)
      sessions.set(id, { id, workspaceId, session: { id, header: { cwd: ws.path } }, records: [], cancelled: false })
      return { sessionId: id }
    },
    async prompt(req) {
      // Real DSH SessionPromptRequest requires mode: 'queue' | 'steer'
      assert.equal(req.mode, 'queue', 'sessionController.prompt must include mode: "queue"')
      promptRequests.push(req)
      const s = sessions.get(req.sessionId)
      s.records.push({ event: { type: 'user/message', data: { content: req.content } } })
      setImmediate(() => {
        const assistantEvent = {
          type: 'assistant/message',
          data: {
            turn: 1,
            step: 1,
            message: { content: [{ type: 'text', text: 'Done implementing feature.' }] },
            stream: [],
          },
        }
        s.records.push({ event: assistantEvent })
        ctx.emit('session/event', s.session, assistantEvent)
        ctx.emit('session/event', s.session, { type: 'turn/end', data: { turn: 1, reason: 'stop' } })
      })
      return { accepted: true }
    },
    async cancel({ sessionId }) {
      const s = sessions.get(sessionId)
      if (s) s.cancelled = true
    },
    async page(req) {
      // Real DSH SessionPageRequest requires address: { kind: 'session', sessionId } and returns { records }
      assert.equal(req?.address?.kind, 'session', 'sessionController.page must pass address.kind = "session"')
      assert.ok(typeof req?.address?.sessionId === 'string')
      assert.ok(Number.isInteger(req?.maxMessages))
      pageRequests.push(req)
      const s = sessions.get(req.address.sessionId)
      return { records: s?.records ?? [], cursor: 0 }
    },
  }

  ctx.workspaceRegistry = workspaceRegistry
  ctx.sessionController = sessionController
  ctx.get = (name) => {
    if (name === 'permissionPresets') return permissionPresets
    if (name === 'sandboxPolicy') return sandboxPolicy
    if (name === 'sandbox') return undefined
    if (name === 'containerSandboxMeta') {
      return {
        listRoutes: () => [{ name: 'harness', root: projectsRoot, host: 'sandbox-harness', port: 2222 }],
        matchRoute: p => (p.startsWith(projectsRoot) ? { name: 'harness', root: projectsRoot, host: 'sandbox-harness', port: 2222 } : undefined),
      }
    }
    return undefined
  }
  ctx.on = (event, fn) => {
    EventEmitter.prototype.on.call(ctx, event, fn)
    return () => EventEmitter.prototype.off.call(ctx, event, fn)
  }

  const approvalCalls = []
  let approvalOutcome = 'allowed-once'

  const state = {
    workspaceId: teamWs.id,
    mainBotIds: ['bot-main'],
    bots: {
      'bot-main': { id: 'bot-main', name: 'Chief', main: true, private: false },
      'bot-worker': { id: 'bot-worker', name: 'Coder', private: false },
      'bot-other': { id: 'bot-other', name: 'Writer', private: false },
      'bot-priv': { id: 'bot-priv', name: 'SecretBot', private: true },
    },
    rooms: {},
    agents: { 'dsh-agent': { id: 'dsh-agent', name: 'DSH Agent', sessions: [] } },
    prefs: requireApproval === undefined ? {} : { requireProjectAssignApproval: requireApproval },
  }

  const rt = {
    ctx,
    home,
    config: { projectsRoot },
    state,
    teamTools: [],
    groupOwners: new Map(),
    taskOwners: new Map(),
    load: async () => {},
    save: async () => {},
    warn: () => {},
    teamFolder: () => teamWs.path,
    projectsRoot: () => projectsRoot,
    botOf: id => state.bots[id],
    findBot: name => Object.values(state.bots).find(b => b.id === name || b.name === name),
    roomOf: id => state.rooms[id],
    findRooms: name => Object.values(state.rooms).filter(r => r.id === name || r.name === name),
    selfOf: id => (state.bots[id] ? id : undefined),
    isMain: id => state.mainBotIds.includes(id),
    extraDirsOfSession: id => state.bots[id]?.extraDirs ?? [],
    resolveAgent: async id => sessions.get(id) ?? { id, session: { id } },
    adoptAgentSession: async (agentId, sid) => { state.agents[agentId].sessions.push(sid) },
    sendUser: async (payload) => { sentNotices.push(payload) },
    redactSecrets: s => s,
    updateBot: async (id, patch) => {
      const bot = state.bots[id]
      if (patch.assignedProjects !== undefined) bot.assignedProjects = patch.assignedProjects
      if (patch.workDir !== undefined) {
        if (patch.workDir === '') delete bot.workDir
        else bot.workDir = patch.workDir
      }
      if (patch.extraDirs !== undefined) bot.extraDirs = patch.extraDirs
      return bot
    },
    updateRoom: async (id, patch) => {
      const room = state.rooms[id]
      if (patch.assignedProjects !== undefined) room.assignedProjects = patch.assignedProjects
      return { room, changes: [] }
    },
    requestActionApproval: async (req, evidence, options) => {
      approvalCalls.push({ req, evidence, options })
      return approvalOutcome
    },
  }

  installProjects(rt)
  installHarnessBridge(rt)

  return {
    dir,
    home,
    projectsRoot,
    rt,
    ctx,
    state,
    presetPins,
    promptRequests,
    pageRequests,
    sentNotices,
    writableGrants,
    approvalCalls,
    setApprovalOutcome: v => { approvalOutcome = v },
    cleanup: () => rm(dir, { recursive: true, force: true }),
  }
}

test('requireProjectAssignApproval defaults to true and gates Main Bot project creation/assignment', async () => {
  const h = await createBridgeHarness()
  try {
    assert.equal(h.rt.requireProjectAssignApproval(), true)
    const execMain = { name: 'create_harness_project', callId: 'c1', agent: { id: 'bot-main', session: { id: 'bot-main' } } }

    h.setApprovalOutcome('rejected')
    await assert.rejects(
      () => h.rt.createHarnessProject({ name: 'Alpha', slug: 'alpha' }, { actorId: 'bot-main', exec: execMain }),
      /did not approve/i,
    )
    assert.equal(h.approvalCalls.length, 1)
    assert.equal(h.approvalCalls[0].options.directLocal, true)

    h.setApprovalOutcome('allowed-once')
    const created = await h.rt.createHarnessProject({ name: 'Alpha', slug: 'alpha' }, { actorId: 'bot-main', exec: execMain })
    assert.equal(created.project.name, 'Alpha')
    assert.equal(created.sandbox.name, 'harness')
    assert.equal((await stat(join(h.projectsRoot, 'alpha'))).isDirectory(), true)

    h.state.prefs.requireProjectAssignApproval = false
    assert.equal(h.rt.requireProjectAssignApproval(), false)
    const before = h.approvalCalls.length
    const created2 = await h.rt.createHarnessProject({ name: 'Beta', slug: 'beta' }, { actorId: 'bot-main', exec: execMain })
    assert.equal(created2.project.name, 'Beta')
    assert.equal(h.approvalCalls.length, before)

    await assert.rejects(
      () => h.rt.createHarnessProject({ name: 'Gamma', slug: 'gamma' }, { actorId: 'bot-worker', exec: execMain }),
      /Main Bot/i,
    )
    await assert.rejects(
      () => h.rt.assignHarnessProjects({ targetType: 'bot', targetId: 'bot-worker', projectIds: ['alpha'] }, { actorId: 'bot-worker', exec: execMain }),
      /Main Bot/i,
    )
  } finally {
    await h.cleanup()
  }
})

test('multi-project assignment registers writable roots, enforces L2/L3 real DSH contracts, and notifies async completion', async () => {
  const h = await createBridgeHarness({ requireApproval: false })
  try {
    const p1 = await h.rt.createHarnessProject({ name: 'App One', slug: 'app-one' }, { isHostUi: true })
    const p2 = await h.rt.createHarnessProject({ name: 'App Two', slug: 'app-two' }, { isHostUi: true })

    // Simulate live worker agent started in p1
    const workerAgent = { id: 'bot-worker', session: { id: 'bot-worker', header: { cwd: p1.project.rootDir } } }
    h.ctx.emit('agent/created', { agent: workerAgent })

    await assert.rejects(
      () => h.rt.assignHarnessProjects({ targetType: 'bot', targetId: 'bot-priv', projectIds: [p1.project.id] }, { isHostUi: true }),
      /Private Bot/i,
    )

    // Assign both projects to Coder -> p2 must be registered as writable root on live session
    const assigned = await h.rt.assignHarnessProjects({
      targetType: 'bot',
      targetId: 'bot-worker',
      projectIds: [p1.project.id, p2.project.id],
      mode: 'replace',
    }, { isHostUi: true })
    assert.equal(assigned.assignedProjects.length, 2)
    assert.equal(h.state.bots['bot-worker'].workDir, p1.project.rootDir)
    assert.deepEqual(h.state.bots['bot-worker'].extraDirs, [p2.project.rootDir])
    assert.equal(h.writableGrants.get('bot-worker')?.has(p2.project.rootDir), true, 'p2 must be registered via sandboxPolicy.registerWritableRoot')

    const block = h.rt.assignedProjectsPromptBlock('bot-worker')
    assert.match(block, /App One/)
    assert.match(block, /App Two/)

    assert.equal(h.rt.canAccessHarnessProject('bot-worker', p1.project.id), true)
    assert.equal(h.rt.canAccessHarnessProject('bot-other', p1.project.id), false)
    assert.equal(h.rt.canAccessHarnessProject('bot-priv', p1.project.id), false)
    await assert.rejects(
      () => h.rt.inspectHarnessProject(p1.project.id, { callerBotId: 'bot-other' }),
      /do not have access/i,
    )

    // L3 sync task dispatch with real DSH prompt mode + assistant/message shape
    const execWorker = { name: 'run_harness_task', callId: 't1', agent: { id: 'bot-worker', session: { id: 'bot-worker' } } }
    const taskRes = await h.rt.runHarnessTask({
      project: p1.project.id,
      prompt: 'Add hello world endpoint',
      wait: true,
      timeoutSec: 15,
    }, { callerBotId: 'bot-worker', exec: execWorker })

    assert.equal(taskRes.status, 'done')
    assert.match(taskRes.summary, /Done implementing feature/)
    assert.equal(h.presetPins.get(taskRes.sessionId), 'container-sandbox')
    assert.ok(h.state.agents['dsh-agent'].sessions.includes(taskRes.sessionId))

    // L3 async task dispatch (wait: false) must notify calling Bot via rt.sendUser on turn/end
    const asyncRes = await h.rt.runHarnessTask({
      project: p1.project.id,
      prompt: 'Run async refactor',
      wait: false,
    }, { callerBotId: 'bot-worker', exec: execWorker })
    assert.equal(asyncRes.status, 'running')
    await new Promise(r => setTimeout(r, 40))
    assert.equal(h.sentNotices.length, 1, 'async task completion must notify caller via rt.sendUser')
    assert.match(h.sentNotices[0].content[0].text, /Done implementing feature/)
    assert.equal(h.sentNotices[0].sessionId, 'bot-worker')

    // L2 read_harness_session uses real DSH page({ address, maxMessages }) and parses records
    const readRes = await h.rt.readHarnessSession(p1.project.id, taskRes.sessionId, { callerBotId: 'bot-worker' })
    assert.ok(readRes.messages.length >= 2)
    assert.equal(readRes.messages[0].role, 'user')
    assert.equal(readRes.messages[1].role, 'assistant')
    assert.match(readRes.messages[1].text, /Done implementing feature/)
    await assert.rejects(
      () => h.rt.readHarnessSession(p1.project.id, taskRes.sessionId, { callerBotId: 'bot-other' }),
      /do not have access/i,
    )

    const routes = harnessBridgeRoutes(h.rt)
    const statusView = await routes['harness-projects-status'].handler({ body: {} })
    assert.equal(statusView.projects.length, 2)
    assert.equal(statusView.tasks.length, 2)

    // Deleting p1 prunes references and revokes old writableRoot grant when p2 becomes primary
    await h.rt.projectDelete(p1.project.id)
    assert.deepEqual(h.state.bots['bot-worker'].assignedProjects, [p2.project.id])
    assert.equal(h.state.bots['bot-worker'].workDir, p2.project.rootDir)
    assert.equal(h.writableGrants.get('bot-worker')?.has(p1.project.rootDir) ?? false, false)

    // Disposing agent clears remaining writable grants
    h.ctx.emit('agent/disposed', { agent: workerAgent })
    assert.equal(h.writableGrants.has('bot-worker'), false)
  } finally {
    await h.cleanup()
  }
})

test('approvals requestActionApproval uses directLocal even when effectivePolicy is never', async () => {
  const ctx = new EventEmitter()
  ctx.on = (ev, fn) => {
    EventEmitter.prototype.on.call(ctx, ev, fn)
    return () => EventEmitter.prototype.off.call(ctx, ev, fn)
  }
  ctx.emit = (ev, ...args) => EventEmitter.prototype.emit.call(ctx, ev, ...args)
  let dshRequestCalled = false
  ctx.get = (name) => {
    if (name === 'approval') {
      return {
        effectivePolicy: () => 'never',
        request: async () => { dshRequestCalled = true; return 'rejected' },
      }
    }
    return undefined
  }
  const rt = {
    ctx,
    state: { bots: { 'bot-main': { id: 'bot-main', name: 'Chief' } }, rooms: {}, approvalPolicies: {} },
    groupOwners: new Map(),
    pastOwners: new Map(),
    taskOwners: new Map(),
    chatOwners: new Map([['bot-main', 'bot-main']]),
    selfOf: id => (id === 'bot-main' ? 'bot-main' : undefined),
    botOf: id => (id === 'bot-main' ? rt.state.bots['bot-main'] : undefined),
    roomOf: () => undefined,
    isFullAccessSession: () => false,
    hasLoaded: () => true,
    load: async () => {},
    save: async () => {},
    warn: () => {},
    redactSecrets: s => s,
    coordDb: null,
  }
  installApprovals(rt)

  const reqPromise = rt.requestActionApproval(
    {
      agent: { id: 'bot-main', session: { id: 'bot-main' } },
      toolName: 'assign_harness_project',
      callId: 'call-1',
      reason: 'Assign Alpha to Coder?',
    },
    { kind: 'harness-project-assign' },
    { directLocal: true },
  )

  await new Promise(r => setTimeout(r, 15))
  assert.equal(dshRequestCalled, false, 'must NOT hit DSH approval.request() when directLocal is true')
  const list = rt.approvalsView()
  assert.equal(list.length, 1)
  await rt.answerApproval(list[0].id, 'allow')
  const outcome = await reqPromise
  assert.equal(outcome, 'allowed-once')
})

test('harness-bridge fails closed for unresolved callers and missing container-sandbox preset', async () => {
  const h = await createBridgeHarness({ requireApproval: false })
  try {
    const p1 = await h.rt.createHarnessProject({ name: 'Guarded', slug: 'guarded' }, { isHostUi: true })
    // Unresolved caller without isHostUi must be rejected on every privileged method
    assert.equal(h.rt.canAccessHarnessProject(undefined, p1.project.id), false)
    await assert.rejects(() => h.rt.createHarnessProject({ name: 'Evil', slug: 'evil' }), /Main Bot/i)
    await assert.rejects(() => h.rt.assignHarnessProjects({ targetType: 'bot', targetId: 'bot-worker', projectIds: [p1.project.id] }), /Main Bot/i)
    await assert.rejects(() => h.rt.inspectHarnessProject(p1.project.id, {}), /do not have access/i)
    await assert.rejects(() => h.rt.runHarnessTask({ project: p1.project.id, prompt: 'hack' }, {}), /do not have access/i)

    // Missing container-sandbox preset must fail closed
    h.ctx.get = () => undefined
    await assert.rejects(
      () => h.rt.runHarnessTask({ project: p1.project.id, prompt: 'run unsandboxed' }, { isHostUi: true }),
      /container-sandbox/i,
    )
  } finally {
    await h.cleanup()
  }
})

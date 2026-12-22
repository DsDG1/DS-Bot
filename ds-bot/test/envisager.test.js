import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import { install as installEnvisager, envisagerRoutes } from '../src/host/envisager.js'
import { collectProjectContext, resolveScope } from '../src/host/envisager-context.js'
import { formatGoalBrief, MAX_BRIEF_CHARS, parseBubblesJson } from '../src/host/envisager-prompt.js'

const tempDirs = []

async function makeTempDir(prefix = 'ds-bot-envisager-') {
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

function makeBubblesReply(prefix = 'Idea') {
  return JSON.stringify({
    bubbles: [1, 2, 3, 4, 5].map(i => ({
      title: `${prefix} ${i}`,
      summary: `Plain user-facing benefit ${i}`,
      rationale: `Worth trying because ${i}`,
      ready: i === 5,
    })),
  })
}

function makeFakeRt({ home, bots, rooms = {}, persistentBotId, prefs = {}, llmReplies = [], catalog = [] }) {
  const calls = []
  const createdBots = []
  const createdRooms = []
  const updatedRooms = []
  const draftedGoals = []
  const sentMessages = []
  let replyIndex = 0

  const state = {
    bots: { ...bots },
    rooms: { ...rooms },
    prefs: { ...prefs },
    persistentBotId,
  }

  const rt = {
    home,
    state,
    config: {},
    ctx: {
      llm: {
        resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'off' }, { id: 'low' }] } }),
      },
    },
    load: async () => {},
    isMain: id => state.bots[id]?.main === true,
    cachedCatalog: () => catalog,
    catalog: async () => catalog,
    defaultRef: () => 'default-prov/default-model',
    findRooms: name => Object.values(state.rooms).filter(r => r.name.toLowerCase() === String(name).toLowerCase()),
    assembleLlm: async (opts) => {
      calls.push(opts)
      const next = replyIndex < llmReplies.length ? llmReplies[replyIndex++] : makeBubblesReply(`Auto${replyIndex}`)
      const text = typeof next === 'function' ? next(opts, replyIndex) : next
      return {
        finish: { kind: 'stop' },
        blocks: () => [{ type: 'text', text }],
      }
    },
    createBot: async (opts) => {
      const id = `bot-temp-${createdBots.length + 1}`
      const bot = { id, name: opts.name, role: opts.role, model: opts.model, workDir: opts.workDir, main: false }
      state.bots[id] = bot
      createdBots.push(bot)
      return bot
    },
    createRoom: async (opts) => {
      const id = `room-${createdRooms.length + 1}`
      const room = { id, name: opts.name, members: [...opts.members], admin: opts.admin }
      state.rooms[id] = room
      createdRooms.push(room)
      return room
    },
    updateRoom: async (id, patch) => {
      updatedRooms.push({ id, patch })
      if (state.rooms[id]) Object.assign(state.rooms[id], patch)
      return { room: state.rooms[id], changes: Object.keys(patch) }
    },
    goalDraft: async (roomId, text) => {
      draftedGoals.push({ roomId, text })
      return {}
    },
    sendUser: async (payload) => {
      sentMessages.push(payload)
      return { ok: true }
    },
  }

  installEnvisager(rt)
  return { rt, calls, createdBots, createdRooms, updatedRooms, draftedGoals, sentMessages }
}

test('independent model config persists and fallback skips local-agent routes', async () => {
  const home = await makeTempDir()
  const { rt, calls } = makeFakeRt({
    home,
    persistentBotId: 'chief',
    bots: {
      chief: { id: 'chief', name: 'Chief', main: true, model: 'local-claude-code/default' },
    },
    prefs: { defaultBotModel: 'openai/gpt-fallback' },
    catalog: [
      { ref: 'local-claude-code/default', provider: 'local-claude-code', name: 'Claude CLI' },
      { ref: 'relay/fast-model', provider: 'relay', name: 'Fast Relay' },
      { ref: 'openai/gpt-fallback', provider: 'openai', name: 'GPT Fallback' },
    ],
    llmReplies: [makeBubblesReply('Fallback'), makeBubblesReply('Custom')],
  })

  const state0 = await rt.envisagerState()
  assert.equal(state0.effectiveModelRef, 'openai/gpt-fallback')
  assert.equal(state0.availableModels.some(m => m.provider === 'local-claude-code'), false)
  assert.equal(state0.availableModels.some(m => m.ref === 'relay/fast-model'), true)

  await assert.rejects(() => rt.envisagerSetConfig({ modelRef: 'local-claude-code/default' }), /local CLI/i)

  await rt.envisagerStart({ mode: 'blank' })
  assert.equal(calls[0].provider, 'openai')
  assert.equal(calls[0].model, 'gpt-fallback')
  assert.equal(calls[0].reasoningEffort, 'off')

  await rt.envisagerSetConfig({ modelRef: 'relay/fast-model' })
  await rt.envisagerStart({ mode: 'blank' })
  assert.equal(calls[1].provider, 'relay')
  assert.equal(calls[1].model, 'fast-model')

  // Reload runtime against same home to confirm persistence.
  const { rt: rt2 } = makeFakeRt({
    home,
    persistentBotId: 'chief',
    bots: { chief: { id: 'chief', name: 'Chief', main: true } },
  })
  const state2 = await rt2.envisagerState()
  assert.equal(state2.config.modelRef, 'relay/fast-model')
  assert.equal(state2.trees.length, 2)
})

test('context collector reads bounded folder info, injects exclusions, and blocks private Bots', async () => {
  const home = await makeTempDir()
  const projectDir = join(home, 'sample-proj')
  await mkdir(join(projectDir, 'src'), { recursive: true })
  await mkdir(join(projectDir, 'node_modules', 'pkg'), { recursive: true })
  await writeFile(join(projectDir, 'README.md'), '# Sample Project\nHelps users learn quickly.\n')
  await writeFile(join(projectDir, 'src', 'index.js'), 'export const ok = true\n')
  await mkdir(join(home, 'memory', 'bots', 'chief'), { recursive: true })
  await writeFile(join(home, 'memory', 'bots', 'chief', 'MEMORY.md'), '- User prefers calm UI [pinned: true]\n')

  const { rt } = makeFakeRt({
    home,
    persistentBotId: 'chief',
    bots: {
      chief: { id: 'chief', name: 'Chief', main: true, workDir: projectDir },
      secret: { id: 'secret', name: 'Secret', private: true, workDir: projectDir },
    },
  })

  assert.throws(() => resolveScope(rt, { kind: 'bot', botId: 'secret' }), /Private Bots/i)

  const resolved = resolveScope(rt, { kind: 'bot', botId: 'chief' })
  const ctx = await collectProjectContext(rt, resolved, [
    { scopeKey: resolved.scopeKey, label: 'Leaderboards', reason: 'No forced competition' },
    { scopeKey: 'global', label: 'Daily streak guilt', reason: 'Keep learning gentle' },
    { scopeKey: 'dir:/other', label: 'Unrelated exclusion' },
  ])
  assert.match(ctx, /Sample Project/)
  assert.match(ctx, /src\//)
  assert.doesNotMatch(ctx, /node_modules/)
  assert.match(ctx, /calm UI/)
  assert.match(ctx, /Leaderboards/)
  assert.match(ctx, /Daily streak guilt/)
  assert.doesNotMatch(ctx, /Unrelated exclusion/)
})

test('DAG supports single grow, multi-select merge, branching, reroll seenTitles, exclusions, and retry', async () => {
  const home = await makeTempDir()
  const { rt, calls } = makeFakeRt({
    home,
    persistentBotId: 'chief',
    bots: {
      chief: { id: 'chief', name: 'Chief', main: true, model: 'relay/m' },
    },
    llmReplies: [
      'not valid json at all',
      '```json\n' + makeBubblesReply('Root') + '\n```',
      makeBubblesReply('BranchA'),
      makeBubblesReply('BranchB'),
      makeBubblesReply('Merged'),
      makeBubblesReply('Rerolled'),
    ],
  })

  // Start recovers from first malformed response with 1 retry.
  const started = await rt.envisagerStart({ mode: 'complaint', prompt: 'Card generation is too slow' })
  assert.equal(calls.length, 2)
  const treeId = started.tree.id
  const rootBatch = started.tree.batches.n0.nodeIds
  assert.equal(rootBatch.length, 5)

  // Exclude one bubble and verify it persists and reaches later prompts.
  const exclRes = await rt.envisagerExclude({ treeId, nodeId: rootBatch[4], reason: 'No forced timers' })
  assert.equal(exclRes.exclusions.length, 1)
  assert.equal(exclRes.tree.nodes[rootBatch[4]].status, 'excluded')

  // Single grow on bubble 0 -> BranchA
  const growA = await rt.envisagerGrow({ treeId, parentIds: [rootBatch[0]] })
  const branchAKey = rootBatch[0]
  assert.equal(growA.tree.batches[branchAKey].nodeIds.length, 5)
  assert.match(calls[2].messages[0].content[0].text, /No forced timers/)

  // Backtrack & branch on bubble 1 -> BranchB (BranchA stays intact)
  const growB = await rt.envisagerGrow({ treeId, parentIds: [rootBatch[1]] })
  assert.equal(growB.tree.batches[branchAKey].nodeIds.length, 5)
  assert.equal(growB.tree.batches[rootBatch[1]].nodeIds.length, 5)

  // Multi-select merge grow on bubble 0 + bubble 2
  const mergeKey = [rootBatch[0], rootBatch[2]].sort().join('+')
  const merged = await rt.envisagerGrow({ treeId, parentIds: [rootBatch[0], rootBatch[2]], userNote: 'Combine speed and calm UX' })
  assert.equal(merged.tree.batches[mergeKey].nodeIds.length, 5)
  assert.match(calls[4].messages[0].content[0].text, /Combine\/synthesize/)

  // Reroll root batch records previous titles in seenTitles
  const rerolled = await rt.envisagerReroll({ treeId, parentIds: ['n0'] })
  assert.ok(rerolled.tree.batches.n0.seenTitles.includes('Root 1'))
  assert.match(calls[5].messages[0].content[0].text, /Root 1/)

  // Undo exclusion restores node status
  const unexcl = await rt.envisagerUnexclude(exclRes.exclusion.id)
  assert.equal(unexcl.exclusions.length, 0)
  const reloaded = await rt.envisagerGetTree(treeId)
  assert.equal(reloaded.tree.nodes[rootBatch[4]].status, 'active')
})

test('dispatch goal auto-recruits helper when team has 1 Bot and preserves exclusions in brief', async () => {
  const home = await makeTempDir()
  const projectDir = join(home, 'proj')
  await mkdir(projectDir, { recursive: true })

  const synthJson = JSON.stringify({
    title: 'Cafe First Lesson',
    wish: 'Let learners order a coffee in two minutes without creating a course first.',
    experience: 'Open the app, greet the barista, listen and repeat, save the phrases.',
    scope: ['Two-minute interactive cafe dialogue', 'Audio playback for every phrase'],
    excluded: [],
    acceptance: ['Completes under 2 minutes', 'No leaderboard appears'],
  })

  const { rt, createdBots, createdRooms, updatedRooms, draftedGoals, sentMessages } = makeFakeRt({
    home,
    persistentBotId: 'chief',
    bots: {
      chief: { id: 'chief', name: 'Chief', main: true, model: 'relay/m' },
    },
    llmReplies: [makeBubblesReply('First'), synthJson],
  })

  const started = await rt.envisagerStart({ mode: 'project', scope: { kind: 'folder', folder: projectDir } })
  await rt.envisagerExclude({ treeId: started.tree.id, nodeId: started.tree.batches.n0.nodeIds[0], reason: 'No streak pressure' })
  const synth = await rt.envisagerSynthesize({ treeId: started.tree.id, nodeId: started.tree.batches.n0.nodeIds[1] })
  assert.ok(synth.synthesis.excluded.some(item => /No streak pressure/.test(item)))

  const dispatched = await rt.envisagerDispatch({ treeId: started.tree.id, mode: 'goal' })
  assert.equal(dispatched.mode, 'goal')
  assert.equal(createdBots.length, 1)
  assert.equal(createdRooms.length, 1)
  assert.equal(createdRooms[0].members.length, 2)
  assert.equal(createdRooms[0].admin, 'chief')
  assert.deepEqual(updatedRooms[0], { id: createdRooms[0].id, patch: { workDir: projectDir } })
  assert.equal(draftedGoals.length, 1)
  assert.ok(draftedGoals[0].text.length <= MAX_BRIEF_CHARS)
  assert.match(draftedGoals[0].text, /DO NOT:.*No streak pressure/)

  const proto = await rt.envisagerDispatch({ treeId: started.tree.id, mode: 'prototype' })
  assert.equal(proto.mode, 'prototype')
  assert.equal(proto.botId, 'chief')
  assert.equal(sentMessages.length, 1)
  assert.match(sentMessages[0].content[0].text, /open_canvas/)
  assert.match(sentMessages[0].content[0].text, /No streak pressure/)
})

test('parseBubblesJson rejects wrong count and formatGoalBrief enforces length limit', () => {
  assert.equal(parseBubblesJson('{"bubbles":[{"title":"Only one"}]}').ok, false)
  const huge = formatGoalBrief({
    title: 'Long Wish',
    wish: 'W'.repeat(800),
    experience: 'E'.repeat(1_500),
    scope: Array.from({ length: 10 }, (_, i) => `Scope item ${i} ${'x'.repeat(80)}`),
    excluded: ['No social feed', 'No dark patterns'],
    acceptance: Array.from({ length: 10 }, (_, i) => `Check ${i} ${'y'.repeat(80)}`),
  }, { scope: { workDir: '/tmp/app' } })
  assert.ok(huge.length <= MAX_BRIEF_CHARS)
  assert.match(huge, /DO NOT: No social feed/)
  assert.match(huge, /DO NOT: No dark patterns/)
})

test('envisagerRoutes marks read-only vs mutating endpoints properly', () => {
  const routes = envisagerRoutes({ load: async () => {} })
  assert.equal(Object.keys(routes).length, 14)
  assert.equal(routes['envisager-state'].readOnly, true)
  assert.equal(routes['envisager-tree'].readOnly, true)
  for (const name of ['envisager-config', 'envisager-start', 'envisager-grow', 'envisager-reroll', 'envisager-exclude', 'envisager-unexclude', 'envisager-save', 'envisager-synthesize', 'envisager-update-synthesis', 'envisager-promote-wiki', 'envisager-dispatch', 'envisager-delete']) {
    assert.equal(routes[name].readOnly, false, `${name} must be mutating`)
  }
})

test('envisager deeply integrates with Living Wiki (synthesize context, promote proposal, list for project)', async () => {
  const home = await makeTempDir('ds-bot-ev-wiki-home-')
  const projDir = await makeTempDir('ds-bot-ev-wiki-proj-')
  await writeFile(join(projDir, 'README.md'), '# Study App\n')
  const proposals = []
  const wikiReads = []
  const llmPrompts = []
  const project = { id: 'proj-study', name: 'Study App', rootDir: projDir, vision: 'Calm evening practice' }

  const { rt } = makeFakeRt({
    home,
    bots: { chief: { id: 'chief', name: 'Chief', main: true, model: 'relay/fast' } },
    persistentBotId: 'chief',
    llmReplies: [
      makeBubblesReply('Study'),
      JSON.stringify({
        title: 'Gentle Evening Cue',
        wish: 'Remind softly once in the evening',
        experience: 'Open to one ready card',
        scope: ['One gentle reminder'],
        excluded: ['No loud popups'],
        acceptance: ['Quiet after dismissal'],
      }),
    ],
  })
  rt.projectGet = id => (id === project.id ? project : undefined)
  rt.projectsList = () => [project]
  rt.projectForWorkDir = dir => (dir === projDir ? project : undefined)
  rt.wikiReadDoc = async ({ scope, docKey }) => {
    wikiReads.push({ scope, docKey })
    if (scope === 'project' && docKey === 'decisions') return { content: 'NO_GAMIFICATION_POLICY' }
    return { content: '' }
  }
  rt.wikiPropose = async (payload) => {
    const proposal = { id: `prop-${proposals.length + 1}`, ...payload, status: 'pending' }
    proposals.push(proposal)
    return { proposal }
  }
  const origAssemble = rt.assembleLlm
  rt.assembleLlm = async (opts) => {
    llmPrompts.push(opts.messages.map(m => m.content?.map(c => c.text ?? '').join('')).join('\n'))
    return origAssemble(opts)
  }

  const started = await rt.envisagerStart({ mode: 'project', scope: { kind: 'project', projectId: project.id } })
  assert.match(llmPrompts[0], /NO_GAMIFICATION_POLICY/)

  const synth = await rt.envisagerSynthesize({ treeId: started.tree.id, nodeId: started.tree.batches.n0.nodeIds[0] })
  assert.match(llmPrompts[1], /NO_GAMIFICATION_POLICY/)
  assert.equal(synth.synthesis.title, 'Gentle Evening Cue')

  const promoted = await rt.envisagerPromoteToWiki({ treeId: started.tree.id, docKey: 'decisions' })
  assert.equal(proposals.length, 1)
  assert.equal(proposals[0].projectId, project.id)
  assert.equal(promoted.tree.wikiProposalId, 'prop-1')

  const related = await rt.envisagerListForProject(project.id, projDir)
  assert.equal(related.length, 1)
  assert.equal(related[0].id, started.tree.id)
})

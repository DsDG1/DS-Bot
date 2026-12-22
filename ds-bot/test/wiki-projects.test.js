import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import { install as installProjects, projectRoutes } from '../src/host/projects.js'
import { install as installWiki, wikiRoutes } from '../src/host/wiki.js'
import { install as installEnvisager } from '../src/host/envisager.js'
import { install as installEphemeral } from '../src/host/ephemeral-lifecycle.js'
import { collectProjectContext, resolveScope } from '../src/host/envisager-context.js'

const tempDirs = []

async function makeTempDir(prefix = 'ds-bot-wiki-') {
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

function makeFakeRt(home, projectDir, extra = {}) {
  const state = {
    bots: {
      chief: { id: 'chief', name: 'Chief', main: true, workDir: projectDir, model: 'relay/fast' },
      secret: { id: 'secret', name: 'Secret', private: true, workDir: projectDir },
      ...(extra.bots ?? {}),
    },
    rooms: {
      ...(extra.rooms ?? {}),
    },
    prefs: { defaultBotModel: 'relay/fast' },
    persistentBotId: 'chief',
    mainBotIds: ['chief'],
  }
  const rt = {
    home,
    state,
    config: { ephemeralRecycleRetryMs: 0, ephemeralRecycleAttempts: 1 },
    ctx: {},
    load: async () => {},
    selfOf: id => (id === 'group-sess-1' ? 'chief' : id),
    botOf: id => state.bots[id],
    roomOf: id => state.rooms[id],
    groupOwners: new Map([['group-sess-1', { roomId: 'room-1', botId: 'chief' }]]),
    isMain: id => state.mainBotIds.includes(id),
    defaultRef: () => 'relay/fast',
    capabilityLibraryView: () => ({ skills: [{ name: 'release-checks' }] }),
    recycleBot: async (id) => { delete state.bots[id]; return { recycled: true } },
    archiveRoom: async (id) => { state.rooms[id].archivedAt = Date.now(); return { room: state.rooms[id] } },
    unarchiveRoom: async (id) => { delete state.rooms[id].archivedAt; return { room: state.rooms[id] } },
    assembleLlm: extra.assembleLlm ?? (async () => ({
      finish: { kind: 'stop' },
      blocks: () => [{ type: 'text', text: '{"summary":"Built import flow","lessons":["Validate CSV headers before parsing"],"decisions":["Use streaming parser for large files"],"exclusions":[{"label":"Blocking modal spinner","reason":"Freezes interaction"}]}' }],
    })),
  }
  installProjects(rt)
  installWiki(rt)
  installEnvisager(rt)
  installEphemeral(rt)
  return rt
}

test('projects CRUD, longest-prefix matching, private isolation, and zero repo pollution', async () => {
  const home = await makeTempDir('ds-bot-wiki-home-')
  const projRoot = await makeTempDir('ds-bot-sample-repo-')
  const subDir = join(projRoot, 'packages', 'web')
  await mkdir(subDir, { recursive: true })
  await writeFile(join(projRoot, 'README.md'), '# Sample Repo\n')

  const rt = makeFakeRt(home, subDir)
  const created = await rt.projectCreate({
    name: 'Sample',
    rootDir: projRoot,
    vision: 'Make learning calm and effortless',
    riskPolicy: 'balanced',
  })
  const nested = await rt.projectCreate({
    name: 'Sample Web',
    rootDir: subDir,
    vision: 'Snappy browser UX',
  })

  assert.equal(rt.projectForWorkDir(subDir).id, nested.project.id)
  assert.equal(rt.projectForWorkDir(join(projRoot, 'src')).id, created.project.id)
  assert.equal(rt.projectForSession('chief').id, nested.project.id)
  assert.equal(rt.projectForSession('secret'), undefined)

  // Write Wiki doc and confirm source repo stays completely clean (zero extra files).
  await rt.wikiWriteDoc({
    scope: 'project',
    projectId: created.project.id,
    docKey: 'architecture',
    content: '# Architecture\nUses clean modular services.\n',
    reason: 'Initial doc',
  })
  const repoEntries = await readdir(projRoot)
  assert.deepEqual(repoEntries.sort(), ['README.md', 'packages'])
})

test('wiki read/write/search/journal/revert and proposal approve/reject flow', async () => {
  const home = await makeTempDir()
  const projRoot = await makeTempDir()
  const rt = makeFakeRt(home, projRoot)
  const { project } = await rt.projectCreate({ name: 'Turna', rootDir: projRoot, vision: 'Calm Turkish practice' })

  await rt.wikiWriteDoc({ scope: 'personal', content: '- Prefers short answers\n', reason: 'Init personal' })
  const first = await rt.wikiWriteDoc({
    scope: 'project',
    projectId: project.id,
    docKey: 'vision',
    content: 'Version 1 vision',
    reason: 'v1',
  })
  await rt.wikiWriteDoc({
    scope: 'project',
    projectId: project.id,
    docKey: 'vision',
    content: 'Version 2 vision with audio radio',
    reason: 'v2',
  })

  const hits = await rt.wikiSearch({ query: 'audio radio' })
  assert.equal(hits.hits.length, 1)
  assert.equal(hits.hits[0].docKey, 'vision')

  // Revert back to v1 by reverting the v2 journal entry
  const journal = await rt.wikiJournal({ projectId: project.id })
  const v2Entry = journal.entries.find(e => e.reason === 'v2')
  assert.ok(v2Entry)
  assert.ok(first.journalEntry)
  await rt.wikiRevert(v2Entry.id)
  const afterRevert = await rt.wikiReadDoc({ scope: 'project', projectId: project.id, docKey: 'vision' })
  assert.equal(afterRevert.content, 'Version 1 vision')

  // Proposal approve & reject
  const prop1 = await rt.wikiPropose({
    projectId: project.id,
    docKey: 'decisions',
    title: 'Adopt offline cache',
    proposedAppend: 'Use local cache for audio clips.',
    reason: 'Faster playback',
  })
  const prop2 = await rt.wikiPropose({
    projectId: project.id,
    docKey: 'decisions',
    title: 'Add mandatory leaderboard',
    proposedAppend: 'Rank users globally.',
    reason: 'Experiment',
  })

  await rt.wikiAnswerProposal({ id: prop1.proposal.id, decision: 'approve' })
  await rt.wikiAnswerProposal({ id: prop2.proposal.id, decision: 'reject' })
  const decisions = await rt.wikiReadDoc({ scope: 'project', projectId: project.id, docKey: 'decisions' })
  assert.match(decisions.content, /Adopt offline cache/)
  assert.doesNotMatch(decisions.content, /mandatory leaderboard/)
})

test('idempotent migration of legacy envisager exclusions and frozen prompt block injection', async () => {
  const home = await makeTempDir()
  const projRoot = await makeTempDir()
  const envisagerDir = join(home, 'envisager')
  await mkdir(envisagerDir, { recursive: true })
  await writeFile(join(envisagerDir, 'exclusions.json'), JSON.stringify({
    items: [{ id: 'excl-old-1', scopeKey: 'global', label: 'Daily streak guilt', reason: 'Keep gentle' }],
  }))

  const rt = makeFakeRt(home, projRoot)
  const { project } = await rt.projectCreate({ name: 'Turna', rootDir: projRoot, vision: 'Gentle language learning' })
  await rt.wikiWriteDoc({ scope: 'personal', content: 'Keep UI calm.', reason: 'pref' })
  await rt.wikiWriteDoc({ scope: 'project', projectId: project.id, docKey: 'architecture', content: 'Modular host plugins.' })

  // Prompt block is sync, bounded, includes personal + project + migrated negative memory, and freezes per session.
  const block1 = rt.wikiPromptBlock('chief')
  assert.match(block1, /<living_wiki>/)
  assert.match(block1, /Keep UI calm/)
  assert.match(block1, /Modular host plugins/)
  assert.match(block1, /Daily streak guilt/)
  assert.equal(rt.wikiPromptBlock('secret'), '')

  // Mutating personal doc does not bust already-frozen session block until cache is cleared.
  await rt.wikiWriteDoc({ scope: 'personal', content: 'UPDATED PREFERENCE' })
  assert.equal(rt.wikiPromptBlock('chief'), block1)
  rt.wikiClearCache('chief')
  assert.match(rt.wikiPromptBlock('chief'), /UPDATED PREFERENCE/)

  // Envisager context reads Living Wiki & migrated exclusions via project scope.
  const scope = resolveScope(rt, { kind: 'project', projectId: project.id })
  const negs = await rt.wikiNegativeList()
  assert.ok(negs.some(item => item.label === 'Daily streak guilt'))
  const ctx = await collectProjectContext(rt, scope, negs)
  assert.match(ctx, /Living Wiki \(Turna\)/)
  assert.match(ctx, /UPDATED PREFERENCE/)
  assert.match(ctx, /Daily streak guilt/)
})

test('ephemeral Goal completion routes lessons to architecture, decisions to proposals, and exclusions to unified negative memory', async () => {
  const home = await makeTempDir()
  const projRoot = await makeTempDir()
  const rt = makeFakeRt(home, projRoot, {
    bots: {
      tempExec: { id: 'tempExec', name: 'TempExec', ephemeral: { roomId: 'room-1', recycleOnComplete: true } },
    },
    rooms: {
      'room-1': {
        id: 'room-1',
        name: 'Import Sprint',
        workDir: projRoot,
        members: ['chief', 'tempExec'],
        ephemeral: { source: 'envisager', archiveOnComplete: true },
        log: [{ who: 'TempExec', text: 'Shipped streaming CSV import.' }],
      },
    },
  })
  const { project } = await rt.projectCreate({ name: 'Turna', rootDir: projRoot })

  await rt.onGoalCompleted(rt.state.rooms['room-1'], { title: 'Batch Import', summary: 'Done' })

  const arch = await rt.wikiReadDoc({ scope: 'project', projectId: project.id, docKey: 'architecture' })
  assert.match(arch.content, /Validate CSV headers before parsing/)

  const state = await rt.wikiState({ projectId: project.id })
  assert.equal(state.pendingProposals, 1)
  assert.match(state.proposals[0].title, /streaming parser/i)
  assert.ok(state.negative.some(item => item.label === 'Blocking modal spinner' && item.scopeKey === `project:${project.id}`))
})

test('project and wiki route tables mark read-only flags properly', () => {
  const pRoutes = projectRoutes({ load: async () => {} })
  assert.equal(pRoutes['projects-list'].readOnly, true)
  for (const k of ['projects-create', 'projects-update', 'projects-delete']) assert.equal(pRoutes[k].readOnly, false)

  const wRoutes = wikiRoutes({ load: async () => {} })
  for (const k of ['wiki-state', 'wiki-read', 'wiki-search', 'wiki-journal']) assert.equal(wRoutes[k].readOnly, true)
  for (const k of ['wiki-write', 'wiki-revert', 'wiki-negative-add', 'wiki-negative-remove', 'wiki-proposal-answer', 'wiki-clear-cache']) {
    assert.equal(wRoutes[k].readOnly, false)
  }
})

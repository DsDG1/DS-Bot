import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import { install as installProjects, projectRoutes } from '../src/host/projects.js'
import { install as installWiki, wikiRoutes } from '../src/host/wiki.js'
import { install as installEnvisager } from '../src/host/envisager.js'
import { install as installEphemeral } from '../src/host/ephemeral-lifecycle.js'
import { collectProjectContext, resolveScope } from '../src/host/envisager-context.js'
import { createFakeWorkspaceRegistry } from './fake-workspace-registry.js'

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
    ctx: { workspaceRegistry: extra.workspaceRegistry ?? createFakeWorkspaceRegistry() },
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

test('DSH workspaces are the single project registry; team workspace is hidden and edits sync both ways', async () => {
  const home = await makeTempDir()
  const teamDir = await makeTempDir()
  const projDir = await makeTempDir()
  const otherDir = await makeTempDir()
  const thirdDir = await makeTempDir()
  const rt = makeFakeRt(home, projDir)
  const registry = rt.ctx.workspaceRegistry

  const team = await registry.create(teamDir, 'DS Bot')
  rt.state.workspaceId = team.id
  const external = await registry.create(projDir, 'Turna')
  const other = await registry.create(otherDir, 'Other')

  // DSH-marked workspaces appear directly; the team workspace stays hidden.
  assert.deepEqual(rt.projectsList().map(project => project.id), [other.id, external.id])
  assert.equal(rt.projectGet(team.id), undefined)
  assert.equal(rt.projectForWorkDir(projDir).id, external.id)
  assert.equal(rt.projectForSession('chief').id, external.id)
  assert.equal(rt.projectGet(external.id).name, 'Turna')
  const wikiSt = await rt.wikiState()
  assert.deepEqual(wikiSt.projects.map(project => project.id), [other.id, external.id])
  assert.equal(wikiSt.activeProjectId, other.id)

  // Bot updates flow into the DSH workspace; the folder path stays owned by DSH.
  const updated = await rt.projectUpdate(external.id, { name: 'Turna 2', vision: 'Calm practice', riskPolicy: 'strict' })
  assert.equal(updated.project.name, 'Turna 2')
  assert.equal(updated.project.vision, 'Calm practice')
  assert.equal(updated.project.riskPolicy, 'strict')
  assert.equal(registry.get(external.id).title, 'Turna 2')
  await assert.rejects(() => rt.projectUpdate(external.id, { rootDir: thirdDir }), /cannot be changed/i)
  await assert.rejects(() => rt.projectUpdate(other.id, { name: 'Turna 2' }), /already in use/i)

  // Creating in Bot registers a DSH workspace, and re-registering the same folder reuses it.
  const created = await rt.projectCreate({ name: 'Fresh', rootDir: thirdDir, vision: 'New vision', riskPolicy: 'low-auto' })
  const workspace = await registry.resolveByPath(thirdDir)
  assert.equal(created.project.id, workspace.id)
  assert.equal(workspace.title, 'Fresh')
  const again = await rt.projectCreate({ name: 'Fresh 2', rootDir: thirdDir, vision: '' })
  assert.equal(again.project.id, workspace.id)
  assert.equal(registry.get(workspace.id).title, 'Fresh 2')
  assert.equal(again.project.vision, 'New vision')
  assert.equal(again.project.riskPolicy, 'low-auto')

  // Deleting in Bot removes the DSH workspace registration, not the team workspace.
  await rt.projectDelete(external.id)
  assert.equal(registry.get(external.id), undefined)
  assert.ok(registry.get(team.id))
  assert.equal(rt.projectsList().some(project => project.id === external.id), false)
  await assert.rejects(() => rt.projectDelete(team.id), /not found/i)
  // DSH-side deletion immediately disappears from the Bot list.
  await registry.delete(other.id)
  assert.equal(rt.projectsList().some(project => project.id === other.id), false)

  const meta = JSON.parse(await readFile(join(home, 'projects', 'index.json'), 'utf8'))
  assert.equal(meta.version, 2)
  assert.equal(meta.projects[workspace.id].vision, 'New vision')
})

test('legacy local project records and cross-module references migrate to DSH workspace ids', async () => {
  const home = await makeTempDir()
  const projDir = await makeTempDir()
  const createdDir = await makeTempDir()
  const legacyId = 'proj-legacy123'
  const createdId = 'proj-created456'
  const registry = createFakeWorkspaceRegistry()
  const workspace = await registry.create(projDir, 'DSH Title')

  await mkdir(join(home, 'projects'), { recursive: true })
  await mkdir(join(home, 'wiki', 'projects', legacyId), { recursive: true })
  await mkdir(join(home, 'proactive'), { recursive: true })
  await mkdir(join(home, 'envisager', 'trees'), { recursive: true })
  await writeFile(join(home, 'projects', 'index.json'), JSON.stringify({
    projects: [
      { id: legacyId, name: 'Legacy Title', rootDir: projDir, vision: 'Legacy vision', riskPolicy: 'strict', updatedAt: 100 },
      { id: createdId, name: 'Created Legacy', rootDir: createdDir, vision: 'Second vision', riskPolicy: 'low-auto', updatedAt: 200 },
    ],
  }))
  await writeFile(join(home, 'wiki', 'projects', legacyId, 'vision.md'), 'Legacy wiki vision')
  await writeFile(join(home, 'wiki', 'proposals.json'), JSON.stringify({
    items: [{ id: 'prop-1', projectId: legacyId, docKey: 'decisions', title: 't', proposedAppend: 'x', status: 'pending' }],
  }))
  await writeFile(join(home, 'wiki', 'journal.jsonl'), `${JSON.stringify({ id: 'jrnl-1', at: 1, projectId: legacyId, docKey: 'vision', by: 'user' })}\n`)
  await writeFile(join(home, 'wiki', 'negative.json'), JSON.stringify({
    items: [
      { id: 'neg-1', scopeKey: `project:${legacyId}`, label: 'Avoid X' },
      { id: 'neg-global', scopeKey: 'global', label: 'Global' },
    ],
  }))
  await writeFile(join(home, 'proactive', 'config.json'), JSON.stringify({
    inspectionsByProject: { [legacyId]: { enabled: true, checks: ['bugs'] } },
  }))
  await writeFile(join(home, 'proactive', 'findings.json'), JSON.stringify({
    items: [{ id: 'f1', projectId: legacyId, title: 'x' }],
  }))
  await writeFile(join(home, 'proactive', 'idle-pool.json'), JSON.stringify({
    tasks: [{ id: 't1', projectId: legacyId, title: 'x' }],
  }))
  const legacyScope = { kind: 'project', projectId: legacyId, scopeKey: `project:${legacyId}`, label: 'Legacy' }
  await writeFile(join(home, 'envisager', 'trees', 'wish-legacy123.json'), JSON.stringify({
    id: 'wish-legacy123', title: 'Legacy wish', mode: 'project', scope: legacyScope, nodes: {}, rootId: 'n0',
  }))
  await writeFile(join(home, 'envisager', 'index.json'), JSON.stringify({
    trees: [{ id: 'wish-legacy123', scope: legacyScope }],
    updatedAt: 1,
  }))

  const rt = makeFakeRt(home, projDir, { workspaceRegistry: registry })
  await rt.projectsReady()

  const migrated = rt.projectGet(workspace.id)
  assert.equal(migrated.name, 'DSH Title')
  assert.equal(migrated.vision, 'Legacy vision')
  assert.equal(migrated.riskPolicy, 'strict')
  const createdWs = await registry.resolveByPath(createdDir)
  assert.ok(createdWs)
  assert.equal(createdWs.title, 'Created Legacy')
  assert.equal(rt.projectGet(createdWs.id).vision, 'Second vision')
  assert.equal(rt.projectsList().length, 2)

  const doc = await rt.wikiReadDoc({ scope: 'project', projectId: workspace.id, docKey: 'vision' })
  assert.equal(doc.content, 'Legacy wiki vision')
  await assert.rejects(() => stat(join(home, 'wiki', 'projects', legacyId)))

  const proposals = JSON.parse(await readFile(join(home, 'wiki', 'proposals.json'), 'utf8'))
  assert.equal(proposals.items[0].projectId, workspace.id)
  const journal = (await readFile(join(home, 'wiki', 'journal.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.equal(journal[0].projectId, workspace.id)
  const negative = JSON.parse(await readFile(join(home, 'wiki', 'negative.json'), 'utf8'))
  assert.equal(negative.items[0].scopeKey, `project:${workspace.id}`)
  assert.equal(negative.items[1].scopeKey, 'global')
  const config = JSON.parse(await readFile(join(home, 'proactive', 'config.json'), 'utf8'))
  assert.deepEqual(config.inspectionsByProject[workspace.id], { enabled: true, checks: ['bugs'] })
  assert.equal(config.inspectionsByProject[legacyId], undefined)
  const findings = JSON.parse(await readFile(join(home, 'proactive', 'findings.json'), 'utf8'))
  assert.equal(findings.items[0].projectId, workspace.id)
  const idle = JSON.parse(await readFile(join(home, 'proactive', 'idle-pool.json'), 'utf8'))
  assert.equal(idle.tasks[0].projectId, workspace.id)
  const tree = JSON.parse(await readFile(join(home, 'envisager', 'trees', 'wish-legacy123.json'), 'utf8'))
  assert.equal(tree.scope.projectId, workspace.id)
  assert.equal(tree.scope.scopeKey, `project:${workspace.id}`)
  const index = JSON.parse(await readFile(join(home, 'envisager', 'index.json'), 'utf8'))
  assert.equal(index.trees[0].scope.projectId, workspace.id)
  const meta = JSON.parse(await readFile(join(home, 'projects', 'index.json'), 'utf8'))
  assert.equal(meta.version, 2)
  assert.equal(meta.projects[legacyId], undefined)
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

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import { install as installEnvisager } from '../src/host/envisager.js'
import { install as installEphemeral } from '../src/host/ephemeral-lifecycle.js'
import { install as installLocalRetention, localRetentionPolicy, DAY_MS, DEFAULT_WISH_TREE_DAYS, DEFAULT_EPHEMERAL_REPORT_DAYS, DEFAULT_PROACTIVE_DAYS, DEFAULT_WIKI_JOURNAL_DAYS } from '../src/host/local-retention.js'
import { collectProjectContext, resolveScope } from '../src/host/envisager-context.js'
import { discoverOpenWiki, openWikiPromptBlock, parseOpenWikiFrontmatter, readOpenWikiDigest, readOpenWikiPage, searchOpenWiki, validateWikiDirectory } from '../src/host/openwiki.js'
import { install as installProjects } from '../src/host/projects.js'
import { install as installProactive } from '../src/host/proactive.js'
import { install as installWiki } from '../src/host/wiki.js'
import { createFakeWorkspaceRegistry } from './fake-workspace-registry.js'

const tempDirs = []

async function makeTempDir(prefix = 'ds-bot-openwiki-') {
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

function makeFakeRt(home, workDir, extra = {}) {
  const state = {
    bots: {
      chief: { id: 'chief', name: 'Chief', main: true, workDir, model: 'relay/fast' },
      secret: { id: 'secret', name: 'Secret', private: true, workDir },
      outsider: { id: 'outsider', name: 'FreshEyes', workDir, ephemeral: { outsider: true, role: 'outsider' } },
    },
    rooms: {},
    prefs: { defaultBotModel: 'relay/fast' },
    persistentBotId: 'chief',
    mainBotIds: ['chief'],
  }
  let inboxChanges = 0
  const effectCleanups = []
  const rt = {
    home,
    state,
    config: { proactiveTimerMs: 0, localSweepMs: 0, ...extra.config },
    ctx: {
      effect: (register) => {
        if (typeof register === 'function') {
          const dispose = register()
          if (typeof dispose === 'function') effectCleanups.push(dispose)
        }
      },
      workspaceRegistry: extra.workspaceRegistry ?? createFakeWorkspaceRegistry(),
    },
    load: async () => {},
    selfOf: id => id,
    botOf: id => state.bots[id],
    roomOf: id => state.rooms[id],
    isMain: id => state.mainBotIds.includes(id),
    defaultRef: () => 'relay/fast',
    addInboxSource: () => () => {},
    inboxChanged: () => { inboxChanges += 1 },
    usageDayRows: async () => [],
  }
  installProjects(rt)
  installWiki(rt)
  installEnvisager(rt)
  installEphemeral(rt)
  installProactive(rt)
  if (extra.withRetention !== false) installLocalRetention(rt)
  return { rt, getInboxChanges: () => inboxChanges, effectCleanups }
}

async function writeOpenWikiFixture(root, { dir = 'openwiki', config } = {}) {
  if (config !== undefined) {
    await writeFile(join(root, '.openwiki.json'), `${JSON.stringify(config)}\n`)
  }
  const wikiDir = join(root, ...dir.split('/'))
  await mkdir(join(wikiDir, 'architecture'), { recursive: true })
  await mkdir(join(wikiDir, 'concepts'), { recursive: true })
  await writeFile(join(wikiDir, 'index.md'), [
    '---',
    'okf_version: "0.3"',
    'title: "Fixture Wiki"',
    '---',
    '',
    '# Files',
    '- quickstart.md',
    '',
    '# Directories',
    '- architecture/',
    '- concepts/',
  ].join('\n'))
  await writeFile(join(wikiDir, 'quickstart.md'), '# Quickstart\n\nOpen the architecture overview before changing routing.\n')
  await writeFile(join(wikiDir, 'architecture', 'overview.md'), [
    '---',
    'type: concept',
    'title: "Architecture Overview"',
    'description: "How requests flow through the router and modules."',
    'tags:',
    '  - architecture',
    '  - routing',
    'status: stable',
    'stale_after: 2035-01-01',
    'generated:',
    '  by: openwiki',
    '  at: 2026-01-01T00:00:00Z',
    'sources:',
    '  - id: repo://src/router.ts',
    '    resource: https://example.test/router',
    '---',
    '',
    '# Architecture Overview',
    '',
    'Feature routing lives in `src/router.ts` and must stay dependency-free.',
  ].join('\n'))
  await writeFile(join(wikiDir, 'concepts', 'legacy.md'), [
    '---',
    'type: concept',
    'title: "Legacy Queue"',
    'description: "Deprecated queue notes."',
    'status: deprecated',
    'stale_after: 2020-01-01',
    '---',
    '',
    '# Legacy Queue',
    '',
    'Old queue code has been retired.',
  ].join('\n'))
}

async function snapshotTree(dir) {
  const entries = []
  const walk = async (current, rel) => {
    const list = await readdir(current, { withFileTypes: true })
    list.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of list) {
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        entries.push(`${nextRel}/`)
        await walk(join(current, entry.name), nextRel)
      } else if (entry.isFile()) {
        entries.push(`${nextRel}:${(await readFile(join(current, entry.name), 'utf8')).length}`)
      }
    }
  }
  await walk(dir, '')
  return entries
}

test('localRetentionPolicy parses env/config overrides, clamps, and treats 0 as disabled', () => {
  const defaults = localRetentionPolicy({}, {})
  assert.equal(defaults.wishTreeDays, DEFAULT_WISH_TREE_DAYS)
  assert.equal(defaults.ephemeralReportDays, DEFAULT_EPHEMERAL_REPORT_DAYS)
  assert.equal(defaults.proactiveDays, DEFAULT_PROACTIVE_DAYS)
  assert.equal(defaults.wikiJournalDays, DEFAULT_WIKI_JOURNAL_DAYS)
  assert.equal(defaults.wishTreeMs, DEFAULT_WISH_TREE_DAYS * DAY_MS)

  const env = localRetentionPolicy({}, {
    DS_BOT_WISH_TREE_DAYS: '7',
    DS_BOT_EPHEMERAL_REPORT_DAYS: '0',
    DS_BOT_PROACTIVE_DAYS: '9999',
    DS_BOT_WIKI_JOURNAL_DAYS: 'not-a-number',
  })
  assert.equal(env.wishTreeDays, 7)
  assert.equal(env.wishTreeMs, 7 * DAY_MS)
  assert.equal(env.ephemeralReportDays, 0)
  assert.equal(env.ephemeralReportMs, 0)
  assert.equal(env.proactiveDays, 3650)
  assert.equal(env.wikiJournalDays, DEFAULT_WIKI_JOURNAL_DAYS)

  const invalid = localRetentionPolicy({}, {
    DS_BOT_WISH_TREE_DAYS: '-1',
    DS_BOT_EPHEMERAL_REPORT_DAYS: '  ',
  })
  assert.equal(invalid.wishTreeDays, DEFAULT_WISH_TREE_DAYS)
  assert.equal(invalid.ephemeralReportDays, DEFAULT_EPHEMERAL_REPORT_DAYS)

  const fromConfig = localRetentionPolicy(
    { localWishTreeDays: 2, localEphemeralReportDays: 3, localProactiveDays: 4, localWikiJournalDays: 5 },
    { DS_BOT_WISH_TREE_DAYS: '99' },
  )
  assert.equal(fromConfig.wishTreeDays, 2)
  assert.equal(fromConfig.ephemeralReportDays, 3)
  assert.equal(fromConfig.proactiveDays, 4)
  assert.equal(fromConfig.wikiJournalDays, 5)
})

test('OpenWiki discovery, frontmatter parsing, prompt digest, page reading, and search are read-only', async () => {
  const repo = await makeTempDir()
  await writeOpenWikiFixture(repo)
  const before = await snapshotTree(repo)

  const info = discoverOpenWiki(repo)
  assert.equal(info.detected, true)
  assert.equal(info.dirRelative, 'openwiki')
  assert.equal(info.configured, false)

  const parsed = parseOpenWikiFrontmatter(`---\ntype: concept\ntitle: "Hello"\ntags:\n  - a\n  - b\ngenerated:\n  by: openwiki\n  at: 2026-01-01T00:00:00Z\nsources:\n  - id: repo://src/a.ts\n    resource: https://example.test/a\n---\nbody\n`)
  assert.equal(parsed.meta.type, 'concept')
  assert.equal(parsed.meta.title, 'Hello')
  assert.deepEqual(parsed.meta.tags, ['a', 'b'])
  assert.equal(parsed.meta.generated.by, 'openwiki')
  assert.equal(parsed.meta.sources[0].id, 'repo://src/a.ts')
  assert.equal(parsed.body.trim(), 'body')

  const now = Date.parse('2026-06-01T00:00:00Z')
  const digest = readOpenWikiDigest(repo, { now })
  assert.equal(digest.detected, true)
  assert.equal(digest.pageCount, 2)
  assert.equal(digest.staleCount, 1)
  assert.match(digest.indexExcerpt, /# Directories/)
  assert.match(digest.quickstartExcerpt, /architecture overview/)
  const overview = digest.pages.find(page => page.path === 'architecture/overview.md')
  assert.equal(overview.title, 'Architecture Overview')
  assert.equal(overview.type, 'concept')
  assert.equal(overview.status, 'stable')
  assert.equal(overview.stale, false)
  assert.deepEqual(overview.tags, ['architecture', 'routing'])
  const legacy = digest.pages.find(page => page.path === 'concepts/legacy.md')
  assert.equal(legacy.stale, true)
  assert.equal(legacy.status, 'deprecated')

  const prompt = openWikiPromptBlock(repo, { maxChars: 900, now })
  assert.ok(prompt.length <= 900)
  assert.match(prompt, /## OpenWiki \(project-bundled, read-only\)/)
  assert.match(prompt, /Wiki directory: openwiki/)
  assert.match(prompt, /architecture\/overview\.md/)
  assert.match(prompt, /concepts\/legacy\.md.*stale/)
  assert.match(prompt, /Quickstart excerpt/)

  const page = readOpenWikiPage(repo, 'architecture/overview.md', { now })
  assert.equal(page.title, 'Architecture Overview')
  assert.match(page.content, /src\/router\.ts/)
  assert.equal(readOpenWikiPage(repo, '../outside.md'), undefined)
  assert.equal(readOpenWikiPage(repo, '/etc/passwd.md'), undefined)
  assert.equal(readOpenWikiPage(repo, 'openwiki/concepts/legacy.md')?.title, 'Legacy Queue')

  const hits = searchOpenWiki(repo, { query: 'ROUTER', projectId: 'proj-1', now })
  assert.ok(hits.length >= 1)
  const hit = hits.find(item => item.path === 'architecture/overview.md')
  assert.ok(hit)
  assert.equal(hit.kind, 'openwiki')
  assert.equal(hit.projectId, 'proj-1')
  assert.equal(hit.title, 'Architecture Overview')
  assert.match(hit.snippet, /router/i)
  const metaHits = searchOpenWiki(repo, { query: 'Deprecated queue notes', now })
  assert.ok(metaHits.some(item => item.path === 'concepts/legacy.md'))
  assert.deepEqual(searchOpenWiki(repo, { query: '' }), [])

  const after = await snapshotTree(repo)
  assert.deepEqual(after, before, 'OpenWiki reads must never modify the project repository')
})

test('OpenWiki respects .openwiki.json custom directories and rejects invalid paths', async () => {
  const repo = await makeTempDir()
  await writeOpenWikiFixture(repo, { dir: 'docs/knowledge', config: { wikiDirectory: 'docs/knowledge' } })
  const info = discoverOpenWiki(repo)
  assert.equal(info.detected, true)
  assert.equal(info.dirRelative, 'docs/knowledge')
  assert.equal(info.configured, true)
  assert.match(openWikiPromptBlock(repo, { maxChars: 500 }), /Wiki directory: docs\/knowledge \(from \.openwiki\.json\)/)

  assert.equal(validateWikiDirectory('docs/knowledge'), 'docs/knowledge')
  assert.equal(validateWikiDirectory('/abs/path'), undefined)
  assert.equal(validateWikiDirectory('../escape'), undefined)
  assert.equal(validateWikiDirectory('docs//knowledge'), undefined)
  assert.equal(validateWikiDirectory(' docs/knowledge'), undefined)
  assert.equal(validateWikiDirectory('.git/wiki'), undefined)

  const escapeRepo = await makeTempDir()
  const sibling = await makeTempDir()
  await mkdir(join(sibling, 'outside'), { recursive: true })
  await writeFile(join(sibling, 'outside', 'index.md'), '# Outside\n')
  await writeFile(join(escapeRepo, '.openwiki.json'), JSON.stringify({ wikiDirectory: '../outside' }))
  const escaped = discoverOpenWiki(escapeRepo)
  assert.equal(escaped.detected, false)
  assert.equal(escaped.configError, 'invalid-wiki-directory')

  const emptyRepo = await makeTempDir()
  await writeFile(join(emptyRepo, 'README.md'), '# Empty\n')
  assert.equal(discoverOpenWiki(emptyRepo).detected, false)
  assert.equal(openWikiPromptBlock(emptyRepo), '')
})

test('Wiki state, search, page reading, prompt block, and Envisager context adapt project OpenWiki docs', async () => {
  const home = await makeTempDir()
  const repo = await makeTempDir()
  await writeOpenWikiFixture(repo)
  const before = await snapshotTree(repo)
  const { rt } = makeFakeRt(home, repo)
  const { project } = await rt.projectCreate({ name: 'RouterApp', rootDir: repo, vision: 'Fast routing' })
  await rt.wikiWriteDoc({ scope: 'project', projectId: project.id, docKey: 'architecture', content: 'Living Wiki architecture notes.' })

  const state = await rt.wikiState({ projectId: project.id })
  assert.equal(state.openwiki.detected, true)
  assert.equal(state.openwiki.dir, 'openwiki')
  assert.equal(state.openwiki.pageCount, 2)
  assert.equal(state.openwiki.staleCount, 1)
  assert.ok(state.openwiki.pages.some(page => page.path === 'architecture/overview.md'))

  const search = await rt.wikiSearch({ query: 'router', projectId: project.id })
  const openwikiHit = search.hits.find(hit => hit.kind === 'openwiki')
  assert.ok(openwikiHit)
  assert.equal(openwikiHit.projectId, project.id)
  assert.match(openwikiHit.label, /RouterApp \/ OpenWiki: Architecture Overview/)

  const page = await rt.wikiReadDoc({ scope: 'openwiki', projectId: project.id, docKey: 'architecture/overview.md' })
  assert.equal(page.scope, 'openwiki')
  assert.match(page.content, /src\/router\.ts/)
  assert.equal(page.openwiki.title, 'Architecture Overview')
  await assert.rejects(() => rt.wikiReadDoc({ scope: 'openwiki', projectId: project.id, docKey: '../escape.md' }), /not found/i)

  const block = rt.wikiPromptBlock('chief')
  assert.match(block, /<living_wiki>/)
  assert.match(block, /OpenWiki \(project-bundled, read-only\)/)
  assert.match(block, /architecture\/overview\.md/)
  assert.match(block, /Quickstart excerpt/)
  assert.ok(block.length <= 3_500)
  assert.equal(rt.wikiPromptBlock('secret'), '')
  assert.equal(rt.wikiPromptBlock('outsider'), '')

  // Prompt caching stays frozen until explicitly cleared.
  await writeFile(join(repo, 'openwiki', 'quickstart.md'), '# Quickstart\n\nUPDATED OPENWIKI GUIDANCE\n')
  assert.equal(rt.wikiPromptBlock('chief'), block)
  rt.wikiClearCache('chief')
  assert.match(rt.wikiPromptBlock('chief'), /UPDATED OPENWIKI GUIDANCE/)

  const scope = resolveScope(rt, { kind: 'project', projectId: project.id })
  const ctx = await collectProjectContext(rt, scope, await rt.wikiNegativeList())
  assert.match(ctx, /## OpenWiki \(project-bundled, read-only\)/)
  assert.match(ctx, /Architecture Overview/)
  assert.match(ctx, /Living Wiki \(RouterApp\)/)
  assert.ok(ctx.length <= 13_500)

  const folderScope = resolveScope(rt, { kind: 'folder', folder: repo })
  const folderCtx = await collectProjectContext(rt, folderScope, [])
  assert.match(folderCtx, /OpenWiki \(project-bundled, read-only\)/)

  const after = await snapshotTree(repo)
  const pathsOf = entries => entries.map(entry => entry.split(':')[0])
  assert.deepEqual(pathsOf(after), pathsOf(before), 'DS Bot must not create extra files in the project repository')
})

test('envisagerSweep auto-deletes stale unsaved trees and preserves fresh, saved, and dispatched trees', async () => {
  const home = await makeTempDir()
  const workDir = await makeTempDir()
  const now = Date.now()
  const day = DAY_MS
  const treesDir = join(home, 'envisager', 'trees')
  await mkdir(treesDir, { recursive: true })
  const makeTree = (id, updatedAt, extra = {}) => ({
    id,
    title: id,
    mode: 'project',
    scope: { kind: 'blank', scopeKey: 'global' },
    rootId: 'n0',
    activeNodeId: 'n0',
    saved: false,
    nodes: {
      n0: { id: 'n0', parentIds: [], depth: 0, title: 'root', status: 'active', saved: false, createdAt: updatedAt, updatedAt },
      ...extra.nodes,
    },
    batches: {},
    createdAt: updatedAt,
    updatedAt,
    ...extra.tree,
  })
  const ids = {
    old: 'wish-old001',
    fresh: 'wish-fresh01',
    saved: 'wish-saved01',
    savedNode: 'wish-savedn1',
    dispatched: 'wish-dispat1',
    orphan: 'wish-orphan1',
  }
  const fixtures = {
    [ids.old]: makeTree(ids.old, now - 40 * day),
    [ids.fresh]: makeTree(ids.fresh, now - 1 * day),
    [ids.saved]: makeTree(ids.saved, now - 40 * day, { tree: { saved: true } }),
    [ids.savedNode]: makeTree(ids.savedNode, now - 40 * day, { nodes: { n1: { id: 'n1', parentIds: ['n0'], depth: 1, title: 'kept', status: 'saved', saved: true } } }),
    [ids.dispatched]: makeTree(ids.dispatched, now - 40 * day, { tree: { dispatch: { mode: 'prototype', at: now - 40 * day } } }),
    [ids.orphan]: makeTree(ids.orphan, now - 40 * day),
  }
  for (const [id, tree] of Object.entries(fixtures)) {
    await writeFile(join(treesDir, `${id}.json`), JSON.stringify(tree))
  }
  const indexed = [ids.old, ids.fresh, ids.saved, ids.savedNode, ids.dispatched].map(id => ({ id, title: id }))
  await writeFile(join(home, 'envisager', 'index.json'), JSON.stringify({ trees: indexed, updatedAt: now - 40 * day }))

  const { rt } = makeFakeRt(home, workDir, { withRetention: false })

  const disabled = await rt.envisagerSweep({ now, maxAgeMs: 0 })
  assert.equal(disabled.skipped, true)
  assert.equal((await stat(join(treesDir, `${ids.old}.json`))).isFile(), true)

  const result = await rt.envisagerSweep({ now, maxAgeMs: 30 * day })
  assert.deepEqual(result.removed.sort(), [ids.old, ids.orphan].sort())
  assert.equal(result.kept, 4)
  assert.equal(result.orphansRemoved, 1)
  await assert.rejects(() => stat(join(treesDir, `${ids.old}.json`)))
  await assert.rejects(() => stat(join(treesDir, `${ids.orphan}.json`)))
  for (const id of [ids.fresh, ids.saved, ids.savedNode, ids.dispatched]) {
    assert.equal((await stat(join(treesDir, `${id}.json`))).isFile(), true)
  }
  const index = JSON.parse(await readFile(join(home, 'envisager', 'index.json'), 'utf8'))
  assert.deepEqual(index.trees.map(entry => entry.id).sort(), [ids.fresh, ids.saved, ids.savedNode, ids.dispatched].sort())
})

test('ephemeralSweepReports removes expired report files and orphaned reports', async () => {
  const home = await makeTempDir()
  const workDir = await makeTempDir()
  const now = Date.now()
  const day = DAY_MS
  const reportsDir = join(home, 'ephemeral', 'reports')
  await mkdir(reportsDir, { recursive: true })
  const entries = [
    { id: 'wrap-old', roomId: 'r1', at: now - 120 * day },
    { id: 'wrap-new', roomId: 'r2', at: now - 2 * day },
  ]
  await writeFile(join(home, 'ephemeral', 'reports', 'index.json'), JSON.stringify({ reports: entries }))
  await writeFile(join(reportsDir, 'wrap-old.json'), '{"id":"wrap-old"}')
  await writeFile(join(reportsDir, 'wrap-new.json'), '{"id":"wrap-new"}')
  await writeFile(join(reportsDir, 'wrap-orphan.json'), '{"id":"wrap-orphan"}')
  const old = new Date(now - 120 * day)
  await utimes(join(reportsDir, 'wrap-orphan.json'), old, old)

  const { rt } = makeFakeRt(home, workDir, { withRetention: false })
  assert.equal((await rt.ephemeralSweepReports({ now, maxAgeMs: 0 })).skipped, true)
  const result = await rt.ephemeralSweepReports({ now, maxAgeMs: 90 * day })
  assert.deepEqual(result.removed.sort(), ['wrap-old', 'wrap-orphan'].sort())
  assert.equal(result.kept, 1)
  await assert.rejects(() => stat(join(reportsDir, 'wrap-old.json')))
  await assert.rejects(() => stat(join(reportsDir, 'wrap-orphan.json')))
  assert.equal((await stat(join(reportsDir, 'wrap-new.json'))).isFile(), true)
  const index = JSON.parse(await readFile(join(reportsDir, 'index.json'), 'utf8'))
  assert.deepEqual(index.reports.map(entry => entry.id), ['wrap-new'])
  const listed = await rt.ephemeralReports()
  assert.deepEqual(listed.reports.map(entry => entry.id), ['wrap-new'])
})

test('proactiveSweep removes old findings and terminal idle tasks while keeping active work', async () => {
  const home = await makeTempDir()
  const workDir = await makeTempDir()
  const now = Date.now()
  const day = DAY_MS
  const proactiveDir = join(home, 'proactive')
  await mkdir(proactiveDir, { recursive: true })
  const findings = [
    { id: 'find-old-open', title: 'Old open', status: 'open', createdAt: now - 60 * day },
    { id: 'find-old-dismissed', title: 'Old dismissed', status: 'dismissed', createdAt: now - 60 * day, updatedAt: now - 55 * day },
    { id: 'find-fresh', title: 'Fresh', status: 'open', createdAt: now - 2 * day },
    { id: 'find-undated', title: 'Undated', status: 'open' },
  ]
  const idleTasks = [
    { id: 'idle-done-old', title: 'Done old', status: 'done', finishedAt: now - 60 * day },
    { id: 'idle-failed-old', title: 'Failed old', status: 'failed', createdAt: now - 70 * day },
    { id: 'idle-done-fresh', title: 'Done fresh', status: 'done', finishedAt: now - 2 * day },
    { id: 'idle-queued-old', title: 'Queued old', status: 'queued', createdAt: now - 90 * day },
    { id: 'idle-running-old', title: 'Running old', status: 'running', startedAt: now - 90 * day },
  ]
  await writeFile(join(proactiveDir, 'findings.json'), JSON.stringify({ items: findings }))
  await writeFile(join(proactiveDir, 'idle-pool.json'), JSON.stringify({ tasks: idleTasks }))

  const { rt, getInboxChanges } = makeFakeRt(home, workDir, { withRetention: false })
  assert.equal((await rt.proactiveSweep({ now, maxAgeMs: 0 })).skipped, true)
  const changesBefore = getInboxChanges()
  const result = await rt.proactiveSweep({ now, maxAgeMs: 30 * day })
  assert.deepEqual(result.removedFindingIds.sort(), ['find-old-dismissed', 'find-old-open'].sort())
  assert.deepEqual(result.removedTaskIds.sort(), ['idle-done-old', 'idle-failed-old'].sort())
  assert.equal(result.findingsRemoved, 2)
  assert.equal(result.idleTasksRemoved, 2)
  assert.ok(getInboxChanges() > changesBefore)

  const state = await rt.proactiveState()
  assert.deepEqual(state.findings.map(item => item.id), ['find-fresh', 'find-undated'])
  assert.deepEqual(state.idleTasks.map(item => item.id).sort(), ['idle-done-fresh', 'idle-queued-old', 'idle-running-old'].sort())
})

test('wikiSweep prunes expired journal entries and settled proposals but keeps pending proposals', async () => {
  const home = await makeTempDir()
  const workDir = await makeTempDir()
  const now = Date.now()
  const day = DAY_MS
  const wikiDir = join(home, 'wiki')
  await mkdir(wikiDir, { recursive: true })
  const journalLines = [
    JSON.stringify({ id: 'j-old', at: now - 240 * day, scope: 'personal', docKey: 'personal', by: 'user', before: 'a', after: 'b' }),
    'not-json-preserved',
    JSON.stringify({ id: 'j-fresh', at: now - 5 * day, scope: 'personal', docKey: 'personal', by: 'user', before: 'b', after: 'c' }),
  ]
  await writeFile(join(wikiDir, 'journal.jsonl'), `${journalLines.join('\n')}\n`)
  await writeFile(join(wikiDir, 'proposals.json'), JSON.stringify({
    items: [
      { id: 'prop-pending-old', status: 'pending', createdAt: now - 240 * day },
      { id: 'prop-approved-old', status: 'approved', createdAt: now - 240 * day, settledAt: now - 220 * day },
      { id: 'prop-rejected-fresh', status: 'rejected', createdAt: now - 20 * day, settledAt: now - 5 * day },
    ],
  }))

  const { rt } = makeFakeRt(home, workDir, { withRetention: false })
  assert.equal((await rt.wikiSweep({ now, maxAgeMs: 0 })).skipped, true)
  const result = await rt.wikiSweep({ now, maxAgeMs: 180 * day })
  assert.equal(result.journalRemoved, 1)
  assert.equal(result.proposalsRemoved, 1)
  const journalRaw = await readFile(join(wikiDir, 'journal.jsonl'), 'utf8')
  assert.doesNotMatch(journalRaw, /j-old/)
  assert.match(journalRaw, /j-fresh/)
  assert.match(journalRaw, /not-json-preserved/)
  const proposals = JSON.parse(await readFile(join(wikiDir, 'proposals.json'), 'utf8'))
  assert.deepEqual(proposals.items.map(item => item.id), ['prop-pending-old', 'prop-rejected-fresh'])
  const state = await rt.wikiState()
  assert.equal(state.proposals.length, 2)
})

test('sweepLocalRetention orchestrates all retention categories using configured policy', async () => {
  const home = await makeTempDir()
  const workDir = await makeTempDir()
  const now = Date.now()
  const day = DAY_MS

  // Envisager old tree
  await mkdir(join(home, 'envisager', 'trees'), { recursive: true })
  await writeFile(join(home, 'envisager', 'index.json'), JSON.stringify({ trees: [{ id: 'wish-ret001' }], updatedAt: now - 30 * day }))
  await writeFile(join(home, 'envisager', 'trees', 'wish-ret001.json'), JSON.stringify({
    id: 'wish-ret001', title: 'old', rootId: 'n0', nodes: { n0: { id: 'n0' } }, createdAt: now - 30 * day, updatedAt: now - 30 * day,
  }))
  // Ephemeral old report
  await mkdir(join(home, 'ephemeral', 'reports'), { recursive: true })
  await writeFile(join(home, 'ephemeral', 'reports', 'index.json'), JSON.stringify({ reports: [{ id: 'wrap-ret001', at: now - 30 * day }] }))
  await writeFile(join(home, 'ephemeral', 'reports', 'wrap-ret001.json'), '{}')
  // Proactive old finding
  await mkdir(join(home, 'proactive'), { recursive: true })
  await writeFile(join(home, 'proactive', 'findings.json'), JSON.stringify({ items: [{ id: 'find-ret001', title: 'old', status: 'open', createdAt: now - 30 * day }] }))
  await writeFile(join(home, 'proactive', 'idle-pool.json'), JSON.stringify({ tasks: [] }))
  // Wiki old journal
  await mkdir(join(home, 'wiki'), { recursive: true })
  await writeFile(join(home, 'wiki', 'journal.jsonl'), `${JSON.stringify({ id: 'jrnl-ret001', at: now - 30 * day, scope: 'personal', docKey: 'personal' })}\n`)
  await writeFile(join(home, 'wiki', 'proposals.json'), JSON.stringify({ items: [] }))

  const { rt, effectCleanups } = makeFakeRt(home, workDir, {
    config: {
      localSweepMs: 0,
      localWishTreeDays: 10,
      localEphemeralReportDays: 10,
      localProactiveDays: 10,
      localWikiJournalDays: 10,
    },
  })
  assert.equal(typeof rt.localRetentionPolicy, 'function')
  assert.equal(rt.localRetentionPolicy().wishTreeDays, 10)
  assert.equal(rt.localRetentionStatus().running, false)
  assert.ok(effectCleanups.length >= 1)
  for (const cleanup of effectCleanups) cleanup()

  const result = await rt.sweepLocalRetention({ now })
  assert.equal(result.policy.wishTreeDays, 10)
  assert.deepEqual(result.wishTrees.removed, ['wish-ret001'])
  assert.deepEqual(result.ephemeralReports.removed, ['wrap-ret001'])
  assert.deepEqual(result.proactive.removedFindingIds, ['find-ret001'])
  assert.equal(result.wiki.journalRemoved, 1)
  assert.equal(result.errors, undefined)
  await assert.rejects(() => stat(join(home, 'envisager', 'trees', 'wish-ret001.json')))
  const index = JSON.parse(await readFile(join(home, 'envisager', 'index.json'), 'utf8'))
  assert.deepEqual(index.trees, [])
})

test('OpenWiki built-in OKF sync writes to managed central dir without polluting repo, and exposes Bot tools', async () => {
  const home = await makeTempDir('ds-bot-ow-managed-home-')
  const workDir = await makeTempDir('ds-bot-ow-managed-repo-')
  const owHome = await makeTempDir('ds-bot-ow-global-')
  await writeFile(join(workDir, 'README.md'), '# Managed Repo\n')
  await mkdir(join(owHome, 'wiki'), { recursive: true })
  await writeFile(join(owHome, 'wiki', 'index.md'), '# Personal Index\n\nPrefer concise TypeScript.\n')
  await writeFile(join(owHome, 'wiki', 'prefs.md'), '---\ntitle: Coding Prefs\n---\nAlways use pure ESM.\n')

  const { rt } = makeFakeRt(home, workDir)
  rt.teamTools = []
  // Re-install wiki with teamTools present to verify tool registration.
  installWiki(rt)
  const toolNames = rt.teamTools.map(t => t.name)
  assert.ok(toolNames.includes('wiki_search'))
  assert.ok(toolNames.includes('wiki_read'))
  assert.ok(toolNames.includes('openwiki_status'))
  assert.ok(toolNames.includes('wiki_propose'))

  // Private & outsider Bots must be refused.
  const searchTool = rt.teamTools.find(t => t.name === 'wiki_search')
  assert.match(await searchTool.execute({ query: 'test' }, { agent: { id: 'secret' } }), /disabled/i)
  assert.match(await searchTool.execute({ query: 'test' }, { agent: { id: 'outsider' } }), /disabled/i)

  const { project } = await rt.projectCreate({ name: 'Managed', rootDir: workDir })
  rt.assembleLlm = async () => ({
    finish: { kind: 'stop' },
    blocks: () => [{
      type: 'text',
      text: JSON.stringify({
        quickstart: '# Managed Quickstart\n\nBuilt-in OKF guide.',
        pages: [{
          path: 'architecture/core.md',
          type: 'concept',
          title: 'Core Architecture',
          description: 'How the core module works.',
          tags: ['core'],
          sources: ['README.md'],
          content: '# Core\n\nEverything stays clean.',
        }],
      }),
    }],
  })

  const synced = await rt.wikiOpenWikiSync({ projectId: project.id })
  assert.equal(synced.ok, true)
  assert.equal(synced.source, 'managed')
  assert.equal(synced.pageCount, 1)

  // Repo must remain untouched (zero pollution).
  await assert.rejects(() => stat(join(workDir, 'openwiki')))

  // Managed OpenWiki is transparently readable and searchable via wiki APIs.
  const st = await rt.wikiState({ projectId: project.id })
  assert.equal(st.openwiki.detected, true)
  assert.equal(st.openwiki.source, 'managed')
  const page = await rt.wikiReadDoc({ scope: 'openwiki', projectId: project.id, docKey: 'architecture/core.md' })
  assert.match(page.content, /Everything stays clean/)
  assert.equal(page.openwiki.source, 'managed')
  assert.equal(page.openwiki.sources[0].id, 'README.md')

  // Environment scan discovers global personal OpenWiki and unregistered candidate folder.
  const candDir = await makeTempDir('ds-bot-ow-cand-')
  await writeOpenWikiFixture(candDir)
  rt.state.bots.helper = { id: 'helper', name: 'Helper', workDir: candDir }
  const scan = await rt.wikiOpenWikiScan({ refresh: true, openwikiHome: owHome })
  assert.equal(scan.globalPersonal.detected, true)
  assert.equal(scan.globalPersonal.hasWiki, true)
  assert.ok(scan.unregisteredCandidates.some(c => c.dir === candDir))

  // Import personal OpenWiki into personal.md.
  const imp = await rt.wikiImportPersonalOpenWiki({ openwikiHome: owHome })
  assert.equal(imp.imported, 1)
  const personal = await rt.wikiReadDoc({ scope: 'personal' })
  assert.match(personal.content, /Always use pure ESM/)
})

test('openwiki blocks intermediate-directory symlink read/write escapes and sanitizes YAML status', async () => {
  const { symlink } = await import('node:fs/promises')
  const repoDir = await makeTempDir('ds-bot-ow-sym-')
  const outsideDir = await makeTempDir('ds-bot-ow-out-')
  await writeOpenWikiFixture(repoDir)
  await writeFile(join(outsideDir, 'secret.md'), '# Secret\n\nTOP_SECRET_DATA\n')
  await symlink(outsideDir, join(repoDir, 'openwiki', 'escape'))

  const escaped = readOpenWikiPage(repoDir, 'escape/secret.md')
  assert.equal(escaped, undefined, 'must not follow intermediate symlink directory on read')

  const { writeOkfPages } = await import('../src/host/openwiki.js')
  const res = await writeOkfPages(join(repoDir, 'openwiki'), {
    title: 'Safe',
    pages: [
      { path: 'escape/pwn.md', title: 'Pwn', content: 'nope' },
      { path: 'normal.md', title: 'Normal', status: 'stable\ninjected: true', content: 'ok' },
    ],
  })
  assert.equal(res.pages.length, 1)
  await assert.rejects(() => stat(join(outsideDir, 'pwn.md')))
  const normal = await readFile(join(repoDir, 'openwiki', 'normal.md'), 'utf8')
  assert.doesNotMatch(normal, /\ninjected:/m)
})

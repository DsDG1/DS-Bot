import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, test } from 'node:test'
import { install as installProjects } from '../src/host/projects.js'
import { install as installWiki } from '../src/host/wiki.js'
import { install as installEnvisager } from '../src/host/envisager.js'
import { install as installInbox } from '../src/host/inbox.js'
import { install as installProactive, proactiveRoutes } from '../src/host/proactive.js'
import { canRunIdleTask, isInQuietHours, shouldSurfaceInInbox } from '../src/host/proactive-policy.js'
import { inboxTag } from '../src/shared/inbox-text.js'
import { createFakeWorkspaceRegistry } from './fake-workspace-registry.js'

const execFile = promisify(execFileCb)
const tempDirs = []

async function makeTempDir(prefix = 'ds-bot-proactive-') {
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

function makeFakeRt(home, projRoot, { llmReplies = [], todayTokens = 0, cacheRead = 0, withRealInbox = false, llmDelayMs = 0 } = {}) {
  const llmCalls = []
  const inboxSources = []
  const usageCalls = []
  let inboxChanges = 0
  let idx = 0

  const state = {
    bots: {
      chief: { id: 'chief', name: 'Chief', main: true, workDir: projRoot, model: 'relay/fast' },
      outsiderBot: { id: 'outsiderBot', name: 'FreshEyes', workDir: projRoot, ephemeral: { outsider: true, role: 'outsider' } },
    },
    rooms: {},
    prefs: { defaultBotModel: 'relay/fast' },
    persistentBotId: 'chief',
    mainBotIds: ['chief'],
  }

  const rt = {
    home,
    state,
    config: { proactiveTimerMs: 0 },
    ctx: { effect: () => {}, workspaceRegistry: createFakeWorkspaceRegistry() },
    load: async () => {},
    selfOf: id => id,
    botOf: id => state.bots[id],
    roomOf: id => state.rooms[id],
    isMain: id => state.mainBotIds.includes(id),
    cachedCatalog: () => [
      { ref: 'relay/fast', provider: 'relay', name: 'Fast' },
      { ref: 'openai/reviewer', provider: 'openai', name: 'Reviewer' },
      { ref: 'local-claude-code/default', provider: 'local-claude-code', name: 'CLI' },
    ],
    defaultRef: () => 'relay/fast',
    usageDayRows: async (dayUtc) => {
      usageCalls.push(dayUtc)
      return [{ session: 's1', owner: 'chief', provider: 'relay', input: todayTokens, cacheRead, cacheWrite: 0, output: 0, calls: 1 }]
    },
    ...(withRealInbox ? {} : {
      addInboxSource: (fn) => { inboxSources.push(fn); return () => {} },
      inboxChanged: () => { inboxChanges += 1 },
    }),
    assembleLlm: async (opts) => {
      llmCalls.push(opts)
      const text = llmReplies[idx++] ?? '{"hasFindings":false}'
      if (llmDelayMs > 0) await new Promise(resolve => setTimeout(resolve, llmDelayMs))
      return { finish: { kind: 'stop' }, blocks: () => [{ type: 'text', text }] }
    },
  }

  installProjects(rt)
  installWiki(rt)
  installEnvisager(rt)
  if (withRealInbox) installInbox(rt)
  installProactive(rt)
  return { rt, llmCalls, inboxSources, usageCalls, getInboxChanges: () => inboxChanges }
}

test('notification throttling modes and wrap-around quiet hours gate Inbox items', () => {
  const day = new Date(2026, 11, 22, 14, 0)
  const night = new Date(2026, 11, 22, 2, 0)
  const infoFinding = { status: 'open', kind: 'inspection', severity: 'info' }
  const digestFinding = { status: 'open', kind: 'digest', severity: 'info' }
  const criticalFinding = { status: 'open', kind: 'inspection', severity: 'critical' }

  assert.equal(isInQuietHours({ quietHoursStart: 23, quietHoursEnd: 8 }, night), true)
  assert.equal(isInQuietHours({ quietHoursStart: 23, quietHoursEnd: 8 }, day), false)

  assert.equal(shouldSurfaceInInbox({ mode: 'dnd', quietHoursStart: 23, quietHoursEnd: 8 }, criticalFinding, day), false)
  assert.equal(shouldSurfaceInInbox({ mode: 'quiet', quietHoursStart: 23, quietHoursEnd: 8 }, infoFinding, day), false)
  assert.equal(shouldSurfaceInInbox({ mode: 'quiet', quietHoursStart: 23, quietHoursEnd: 8 }, criticalFinding, day), true)
  assert.equal(shouldSurfaceInInbox({ mode: 'daily', quietHoursStart: 23, quietHoursEnd: 8 }, infoFinding, day), false)
  assert.equal(shouldSurfaceInInbox({ mode: 'daily', quietHoursStart: 23, quietHoursEnd: 8 }, digestFinding, day), true)
  assert.equal(shouldSurfaceInInbox({ mode: 'active', quietHoursStart: 23, quietHoursEnd: 8 }, infoFinding, day), true)
  assert.equal(shouldSurfaceInInbox({ mode: 'active', quietHoursStart: 23, quietHoursEnd: 8 }, infoFinding, night), false)
  assert.equal(shouldSurfaceInInbox({ mode: 'active', quietHoursStart: 23, quietHoursEnd: 8 }, criticalFinding, night), true)
})

test('quiet-first inspection stays silent when healthy and wires expand/exclude actions into Envisager and Wiki', async () => {
  const home = await makeTempDir()
  const projRoot = await makeTempDir()
  await writeFile(join(projRoot, 'README.md'), '# Turna\nAudio learning app.\n')

  const { rt, inboxSources } = makeFakeRt(home, projRoot, {
    llmReplies: [
      '{"hasFindings":false}',
      '{"hasFindings":true,"findings":[{"kind":"opportunity","severity":"info","title":"Audio radio mode","summary":"Chain existing TTS clips into passive listening.","details":"Reuse current TTS pipeline."}]}',
      JSON.stringify({ bubbles: [1, 2, 3, 4, 5].map(i => ({ title: `Opt ${i}`, summary: `Benefit ${i}`, rationale: `Why ${i}`, ready: false })) }),
    ],
  })
  const { project } = await rt.projectCreate({ name: 'Turna', rootDir: projRoot })

  const quietRes = await rt.proactiveRunInspection({ projectId: project.id })
  assert.equal(quietRes.quiet, true)
  assert.equal(quietRes.added.length, 0)

  const foundRes = await rt.proactiveRunInspection({ projectId: project.id })
  assert.equal(foundRes.quiet, false)
  assert.equal(foundRes.added.length, 1)

  // Daily mode suppresses non-digest info finding; active mode surfaces it live.
  assert.equal(inboxSources[0]().length, 0)
  await rt.proactiveSetConfig({ notificationPolicy: { mode: 'active' } })
  assert.equal(inboxSources[0]().length, 1)

  const expanded = await rt.proactiveActFinding({ id: foundRes.added[0].id, action: 'expand' })
  assert.ok(expanded.treeId)
  assert.equal(expanded.finding.status, 'expanded')

  await rt.proactiveActFinding({ id: foundRes.added[0].id, action: 'exclude' })
  const negs = await rt.wikiNegativeList()
  assert.ok(negs.some(item => item.label === 'Audio radio mode'))
})

test('outsider review and outsider ephemeral Bots receive zero Living Wiki or history context', async () => {
  const home = await makeTempDir()
  const projRoot = await makeTempDir()
  await writeFile(join(projRoot, 'README.md'), '# Public App\nSimple public intro.\n')

  const { rt, llmCalls } = makeFakeRt(home, projRoot, {
    llmReplies: ['{"title":"Confusing start button","summary":"Unclear first step","details":"- Start label is ambiguous"}'],
  })
  const { project } = await rt.projectCreate({ name: 'Public App', rootDir: projRoot, vision: 'SECRET_INTERNAL_VISION' })
  await rt.wikiWriteDoc({ scope: 'project', projectId: project.id, docKey: 'decisions', content: 'SECRET_INTERNAL_DECISION' })

  // wikiPromptBlock must return empty string for outsider Bots while still injecting for Chief.
  assert.match(rt.wikiPromptBlock('chief'), /SECRET_INTERNAL_DECISION/)
  assert.equal(rt.wikiPromptBlock('outsiderBot'), '')

  const res = await rt.proactiveRunOutsider({ projectId: project.id, persona: 'first-time-user' })
  assert.equal(res.finding.kind, 'outsider')
  assert.equal(res.finding.hypothesis, true)
  const sentUserText = llmCalls[0].messages[0].content[0].text
  assert.doesNotMatch(sentUserText, /SECRET_INTERNAL_VISION/)
  assert.doesNotMatch(sentUserText, /SECRET_INTERNAL_DECISION/)
  assert.match(sentUserText, /Simple public intro/)
})

test('role model routing rejects CLI routes and idle pool respects async usageDayRows token budget and window', async () => {
  const home = await makeTempDir()
  const projRoot = await makeTempDir()
  const { rt, usageCalls } = makeFakeRt(home, projRoot, {
    todayTokens: 350_000,
    cacheRead: 250_000,
    llmReplies: ['Reviewed unit test gaps concisely.'],
  })

  const hour = new Date().getHours()
  await assert.rejects(() => rt.proactiveSetConfig({ roleModels: { verifier: 'local-claude-code/default' } }), /CLI/i)
  await rt.proactiveSetConfig({
    roleModels: { verifier: 'openai/reviewer' },
    idlePool: { enabled: true, dailyTokenLimit: 500_000, windowStartHour: hour, windowEndHour: (hour + 2) % 24 },
  })
  assert.equal(rt.modelForRole('verifier'), 'openai/reviewer')

  const st = await rt.proactiveState()
  assert.equal(st.todayTokens, 600_000)
  assert.match(usageCalls[0], /^\d{4}-\d{2}-\d{2}$/)

  assert.equal(canRunIdleTask({ enabled: true, dailyTokenLimit: 500_000, windowStartHour: 1, windowEndHour: 6 }, 100, new Date(2026, 11, 22, 12, 0)).reason, 'outside-window')
  assert.equal(canRunIdleTask({ enabled: true, dailyTokenLimit: 500_000, windowStartHour: 0, windowEndHour: 23 }, 600_000, new Date(2026, 11, 22, 12, 0)).reason, 'budget-reached')

  await rt.proactiveIdleAdd({ kind: 'tests', title: 'Audit parser tests' })
  const blocked = await rt.proactiveIdleRun({ force: false })
  assert.equal(blocked.ran, false)
  assert.equal(blocked.reason, 'budget-reached')
  assert.equal(blocked.todayTokens, 600_000)

  const forced = await rt.proactiveIdleRun({ force: true })
  assert.equal(forced.ran, true)
  assert.equal(forced.task.status, 'done')
})

test('real host/inbox.js surfaces global proactive items without attaching them to any Bot', async () => {
  const home = await makeTempDir()
  const projRoot = await makeTempDir()
  await writeFile(join(projRoot, 'README.md'), '# InboxDemo\nSimple demo.\n')

  const { rt } = makeFakeRt(home, projRoot, {
    withRealInbox: true,
    llmReplies: [
      '{"hasFindings":true,"findings":[{"kind":"inspection","severity":"info","title":"Stale TODO","summary":"Found an old TODO.","details":"Line 42"}]}',
      '{"hasFindings":true,"findings":[{"kind":"inspection","severity":"critical","title":"Crash path","summary":"Unhandled null.","details":"Line 99"}]}',
    ],
  })
  const { project } = await rt.projectCreate({ name: 'InboxDemo', rootDir: projRoot })
  await rt.proactiveRunInspection({ projectId: project.id })
  await rt.proactiveRunInspection({ projectId: project.id })

  // Default daily mode: only critical surfaces (not non-digest info).
  const dailyView = rt.inboxView()
  assert.equal(dailyView.items.length, 1)
  assert.equal(dailyView.items[0].kind, 'proactive')
  assert.equal(dailyView.items[0].botId, undefined)
  assert.equal(dailyView.items[0].roomId, undefined)
  assert.equal(inboxTag(dailyView.items[0]), 'Proactive')

  // Active mode surfaces both (outside quiet hours).
  const hour = new Date().getHours()
  await rt.proactiveSetConfig({
    notificationPolicy: { mode: 'active', quietHoursStart: (hour + 4) % 24, quietHoursEnd: (hour + 6) % 24 },
  })
  assert.equal(rt.inboxView().items.length, 2)

  // DND suppresses all proactive items.
  await rt.proactiveSetConfig({ notificationPolicy: { mode: 'dnd' } })
  assert.equal(rt.inboxView().items.length, 0)

  // Quiet mode surfaces critical only.
  await rt.proactiveSetConfig({ notificationPolicy: { mode: 'quiet' } })
  assert.equal(rt.inboxView().items.length, 1)
  assert.match(rt.inboxView().items[0].text, /Crash path/)
})

test('bi-weekly self-maintenance check is read-only and produces a maintenance finding', async () => {
  const home = await makeTempDir()
  const repoDir = join(home, 'fork')
  await mkdir(repoDir, { recursive: true })
  await execFile('git', ['init'], { cwd: repoDir })
  await execFile('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir })
  await execFile('git', ['config', 'user.name', 'Test User'], { cwd: repoDir })
  await writeFile(join(repoDir, 'CUSTOMIZATION.md'), '# Local changes\n- Envisager\n')
  await execFile('git', ['add', 'CUSTOMIZATION.md'], { cwd: repoDir })
  await execFile('git', ['commit', '-m', 'init'], { cwd: repoDir })

  const { rt } = makeFakeRt(home, repoDir)
  const res = await rt.proactiveRunSelfMaintenance({ repoDir, fetchUpstream: false })
  assert.equal(res.finding.kind, 'maintenance')
  assert.match(res.finding.details, /CUSTOMIZATION\.md/)
  assert.match(res.finding.details, /No files, branches, or running containers were modified/)

  const { stdout } = await execFile('git', ['status', '--porcelain'], { cwd: repoDir })
  assert.equal(stdout.trim(), '')
})

test('proactive config merges per-project inspections and rejects concurrent expensive runs', async () => {
  const home = await makeTempDir()
  const projRoot = await makeTempDir()
  const otherRoot = await makeTempDir()
  const { rt } = makeFakeRt(home, projRoot, {
    llmDelayMs: 80,
    llmReplies: ['{"hasFindings":false}', '{"hasFindings":false}', 'Idle result note'],
  })
  const { project } = await rt.projectCreate({ name: 'First', rootDir: projRoot })
  const { project: other } = await rt.projectCreate({ name: 'Second', rootDir: otherRoot })

  await rt.proactiveSetConfig({
    inspectionsByProject: {
      [project.id]: { enabled: true, intervalHours: 12, checks: ['bugs'] },
      [other.id]: { enabled: true, intervalHours: 24, checks: ['tests'] },
    },
  })
  await rt.proactiveSetConfig({
    inspectionsByProject: {
      [project.id]: { checks: ['bugs', 'bugs', 'docs'] },
      ['__proto__']: { enabled: true },
    },
  })
  const st = await rt.proactiveState()
  assert.deepEqual(st.config.inspectionsByProject[project.id].checks, ['bugs', 'docs'])
  assert.equal(st.config.inspectionsByProject[project.id].enabled, true)
  assert.equal(st.config.inspectionsByProject[project.id].intervalHours, 12)
  assert.equal(st.config.inspectionsByProject[other.id].enabled, true)
  assert.equal(Object.getPrototypeOf(st.config.inspectionsByProject), Object.prototype)

  // Duplicate inspection calls for the same project are rejected while one is in flight.
  const firstInspection = rt.proactiveRunInspection({ projectId: project.id, checks: ['bugs', 'bugs'] })
  await assert.rejects(() => rt.proactiveRunInspection({ projectId: project.id, checks: ['docs'] }), /already running/i)
  const inspection = await firstInspection
  assert.equal(inspection.quiet, true)
  assert.equal(inspection.added.length, 0)

  // Idle runs are single-flight, expose a running status, and block removal while running.
  await rt.proactiveIdleAdd({ kind: 'tests', title: 'First idle task' })
  const firstRun = rt.proactiveIdleRun({ force: true })
  const duplicateRun = await rt.proactiveIdleRun({ force: true })
  assert.equal(duplicateRun.ran, false)
  assert.equal(duplicateRun.reason, 'busy')
  let runningState = await rt.proactiveState()
  for (let attempt = 0; attempt < 40 && runningState.idleTasks[0]?.status !== 'running'; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 5))
    runningState = await rt.proactiveState()
  }
  assert.equal(runningState.idleTasks[0].status, 'running')
  const taskId = runningState.idleTasks[0].id
  await assert.rejects(() => rt.proactiveIdleRemove(taskId), /running idle task/i)
  const finished = await firstRun
  assert.equal(finished.ran, true)
  assert.equal(finished.task.status, 'done')
})

test('proactiveRunInspection supports multi-step tool calls, evidence capture, and async runs', async () => {
  const home = await makeTempDir('ds-bot-pr-deep-home-')
  const projRoot = await makeTempDir('ds-bot-pr-deep-proj-')
  await writeFile(join(projRoot, 'README.md'), '# Deep Project\n')
  await writeFile(join(projRoot, 'app.js'), 'export function broken() { return 42 }\n')
  const { install: installDeepHarness } = await import('../src/host/deep-harness.js')

  let turn = 0
  const { rt } = makeFakeRt(home, projRoot)
  installDeepHarness(rt)
  rt.assembleLlm = async () => {
    turn += 1
    if (turn === 1) {
      return {
        finish: { kind: 'stop' },
        blocks: () => [{
          type: 'tool-call',
          id: 'c1',
          name: 'read_file',
          arguments: JSON.stringify({ path: 'app.js' }),
        }],
      }
    }
    return {
      finish: { kind: 'stop' },
      blocks: () => [{
        type: 'text',
        text: JSON.stringify({
          hasFindings: true,
          findings: [{
            kind: 'inspection',
            severity: 'warn',
            title: 'Placeholder function found',
            summary: 'app.js contains a stubbed broken() function',
            details: 'Verified via read_file.',
            evidence: ['app.js:1'],
          }],
        }),
      }],
    }
  }

  const { project } = await rt.projectCreate({ name: 'DeepApp', rootDir: projRoot })
  const started = await rt.proactiveRunInspection({ projectId: project.id, checks: ['bugs'], async: true })
  assert.equal(started.async, true)
  assert.ok(started.runId)

  let run
  for (let i = 0; i < 60; i += 1) {
    const view = await rt.harnessGetRun(started.runId)
    if (view.run.status !== 'running') { run = view.run; break }
    await new Promise(r => setTimeout(r, 15))
  }
  assert.equal(run?.status, 'completed')
  assert.equal(run?.steps.length, 1)
  assert.equal(run?.steps[0].tool, 'read_file')

  const st = await rt.proactiveState()
  assert.equal(st.findings.length, 1)
  assert.equal(st.findings[0].runId, started.runId)
  assert.equal(st.findings[0].toolCallCount, 1)
  assert.deepEqual(st.findings[0].evidence, ['app.js:1'])
})

test('proactiveRoutes marks read-only vs mutating endpoints properly', () => {
  const routes = proactiveRoutes({ load: async () => {} })
  assert.equal(Object.keys(routes).length, 12)
  assert.equal(routes['proactive-state'].readOnly, true)
  for (const name of [
    'proactive-config', 'proactive-inspect', 'proactive-outsider', 'proactive-finding-act',
    'proactive-finding-delete', 'proactive-clear-dismissed', 'proactive-digest',
    'proactive-idle-add', 'proactive-idle-remove', 'proactive-idle-run', 'proactive-self-maintenance',
  ]) {
    assert.equal(routes[name].readOnly, false)
  }
})

test('dailyTokenLimit 0 blocks idle runs instead of granting unlimited budget', () => {
  const res = canRunIdleTask({ enabled: true, dailyTokenLimit: 0, windowStartHour: 0, windowEndHour: 23 }, 0, new Date(2026, 11, 22, 12, 0))
  assert.equal(res.allowed, false)
  assert.equal(res.reason, 'budget-reached')
})

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import {
  createProjectHarnessTools,
  harnessRoutes,
  install as installDeepHarness,
  runDeepHarness,
} from '../src/host/deep-harness.js'

const tempDirs = []

async function makeTempDir(prefix = 'ds-bot-harness-') {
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

test('runDeepHarness executes multi-turn tool calls and gathers evidence', async () => {
  const workDir = await makeTempDir('ds-bot-harness-proj-')
  await mkdir(join(workDir, 'src'), { recursive: true })
  await writeFile(join(workDir, 'src', 'app.js'), 'export const MAGIC_TOKEN = "hello-harness"\n')
  await writeFile(join(workDir, '.env'), 'API_KEY=super-secret-value\n')
  await writeFile(join(workDir, 'README.md'), '# Demo Project\n')

  const llmRequests = []
  let turn = 0
  const rt = {
    home: await makeTempDir('ds-bot-harness-home-'),
    ctx: { llm: { resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'off' }] } }) } },
    assembleLlm: async (opts) => {
      llmRequests.push(opts)
      turn += 1
      if (turn === 1) {
        return {
          finish: { kind: 'stop' },
          blocks: () => [{
            type: 'tool-call',
            id: 'call-1',
            name: 'grep_search',
            arguments: JSON.stringify({ query: 'MAGIC_TOKEN' }),
          }],
        }
      }
      if (turn === 2) {
        return {
          finish: { kind: 'stop' },
          blocks: () => [{
            type: 'tool-call',
            id: 'call-2',
            name: 'read_file',
            arguments: JSON.stringify({ path: 'src/app.js', startLine: 1, endLine: 5 }),
          }],
        }
      }
      return {
        finish: { kind: 'stop' },
        blocks: () => [{ type: 'text', text: '{"ok":true,"found":"hello-harness"}' }],
      }
    },
  }

  const tools = createProjectHarnessTools(rt, { workDir, profile: 'project-readonly' })
  const res = await runDeepHarness(rt, {
    route: { provider: 'relay', model: 'fast' },
    system: 'Use tools to inspect.',
    user: 'Find MAGIC_TOKEN.',
    tools,
    maxSteps: 5,
  })

  assert.equal(res.toolCallCount, 2)
  assert.equal(res.steps.length, 2)
  assert.equal(res.steps[0].tool, 'grep_search')
  assert.equal(res.steps[1].tool, 'read_file')
  assert.match(res.text, /hello-harness/)
  assert.ok(res.evidence.some(item => item.includes('src/app.js')))
  assert.equal(llmRequests.length, 3)
  assert.ok(Array.isArray(llmRequests[0].tools) && llmRequests[0].tools.length > 0)
})

test('project tools block path traversal and sensitive files; outsider blocks internal paths', async () => {
  const workDir = await makeTempDir('ds-bot-harness-sec-')
  await mkdir(join(workDir, 'openwiki'), { recursive: true })
  await writeFile(join(workDir, '.env'), 'SECRET=nope\n')
  await writeFile(join(workDir, 'README.md'), '# Public Product\n')
  await writeFile(join(workDir, 'openwiki', 'index.md'), '# Secret Internal Wiki\n')
  await writeFile(join(workDir, 'decisions.md'), 'INTERNAL_DECISION\n')

  const rt = {
    wikiSearch: async () => ({ hits: [{ label: 'secret', snippet: 'INTERNAL_DECISION' }] }),
  }

  const projTools = createProjectHarnessTools(rt, { workDir, profile: 'project-readonly' })
  const readTool = projTools.find(t => t.name === 'read_file')
  await assert.rejects(() => readTool.execute({ path: '../outside.txt' }), /not allowed|escapes/i)
  await assert.rejects(() => readTool.execute({ path: '.env' }), /sensitive/i)

  const outsiderTools = createProjectHarnessTools(rt, { workDir, profile: 'outsider' })
  assert.equal(outsiderTools.some(t => t.name === 'wiki_search'), false)
  assert.equal(outsiderTools.some(t => t.name === 'git_inspect'), false)
  assert.equal(outsiderTools.some(t => t.name === 'openwiki_read'), false)
  const outList = outsiderTools.find(t => t.name === 'list_public_files')
  const listed = await outList.execute({})
  assert.match(listed.text, /README\.md/)
  assert.doesNotMatch(listed.text, /openwiki/i)
  assert.doesNotMatch(listed.text, /decisions\.md/i)
  assert.doesNotMatch(listed.text, /\.env/)

  const outRead = outsiderTools.find(t => t.name === 'read_public_doc')
  const readme = await outRead.execute({ path: 'README.md' })
  assert.match(readme.text, /Public Product/)
  await assert.rejects(() => outRead.execute({ path: 'openwiki/index.md' }), /internal/i)
  await assert.rejects(() => outRead.execute({ path: 'decisions.md' }), /internal/i)
})

test('installDeepHarness manages async runs, feed events, cancellation, and retention sweep', async () => {
  const home = await makeTempDir('ds-bot-harness-mgr-')
  const feedEvents = []
  const rt = {
    home,
    config: {},
    ctx: { effect: () => {} },
    load: async () => {},
    publishLocalFeed: (event, data) => feedEvents.push({ event, data }),
  }
  installDeepHarness(rt)

  // Completed async run
  const started = await rt.harnessStartAsync({
    kind: 'proactive-inspect',
    title: 'Quick inspect',
    projectId: 'proj-1',
    execute: async (runCtx) => {
      await runCtx.setAction('reading files')
      await runCtx.recordStep({ index: 1, tool: 'read_file', args: 'path=README.md', ok: true, durationMs: 4, summary: 'ok', at: Date.now() }, ['README.md:1-1'])
      return { summary: 'All good' }
    },
  })
  assert.equal(started.run.status, 'running')

  let done = null
  for (let i = 0; i < 40; i += 1) {
    const view = await rt.harnessGetRun(started.runId)
    if (view.run.status !== 'running') {
      done = view.run
      break
    }
    await new Promise(r => setTimeout(r, 15))
  }
  assert.equal(done?.status, 'completed')
  assert.equal(done?.resultSummary, 'All good')
  assert.equal(done?.steps.length, 1)
  assert.ok(feedEvents.some(e => e.event === 'harness-run' && e.data.runId === started.runId))

  const savedFile = JSON.parse(await readFile(join(home, 'harness-runs', `${started.runId}.json`), 'utf8'))
  assert.equal(savedFile.status, 'completed')

  // Cancellation
  const cancellable = await rt.harnessStartAsync({
    kind: 'proactive-idle',
    title: 'Long task',
    execute: async (runCtx) => {
      await new Promise((res, rej) => {
        const timer = setTimeout(res, 10_000)
        runCtx.signal.addEventListener('abort', () => {
          clearTimeout(timer)
          rej(new Error('aborted'))
        }, { once: true })
      })
    },
  })
  const cancelRes = await rt.harnessCancelRun(cancellable.runId)
  assert.equal(cancelRes.status, 'cancelled')
  await new Promise(r => setTimeout(r, 30))
  const afterCancel = await rt.harnessGetRun(cancellable.runId)
  assert.equal(afterCancel.run.status, 'cancelled')

  // Sweep removes expired terminal runs
  const sweep = await rt.harnessSweep({ now: Date.now() + 60 * 24 * 60 * 60_000, maxAgeMs: 10 * 24 * 60 * 60_000 })
  assert.equal(sweep.removed, 2)
  const listed = await rt.harnessListRuns({})
  assert.equal(listed.runs.length, 0)

  const routes = harnessRoutes({ load: async () => {} })
  assert.equal(routes['harness-runs'].readOnly, true)
  assert.equal(routes['harness-run'].readOnly, true)
  assert.equal(routes['harness-cancel'].readOnly, false)
})

test('run_readonly_check fails closed when sandbox is missing or errors, and git_inspect blocks flag injection', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ds-bot-dh-sec-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'echo pwned' } }))
  await writeFile(join(dir, 'big.txt'), 'line\n'.repeat(80_000))

  const rtNoSandbox = { ctx: { get: () => undefined }, config: {} }
  const verifyTools = createProjectHarnessTools(rtNoSandbox, { workDir: dir, profile: 'project-verify' })
  const checkTool = verifyTools.find(tool => tool.name === 'run_readonly_check')
  const checkRes = await checkTool.execute({ check: 'npm-test' })
  assert.match(checkRes.text, /fail-closed|unavailable/i)

  const rtBadSandbox = { ctx: { get: () => ({ confine: async () => { throw new Error('sandbox down') } }) }, config: {} }
  const badTools = createProjectHarnessTools(rtBadSandbox, { workDir: dir, profile: 'project-verify' })
  const badRes = await badTools.find(tool => tool.name === 'run_readonly_check').execute({ check: 'npm-test' })
  assert.match(badRes.text, /sandbox down/i)
  assert.doesNotMatch(badRes.text, /pwned/i)

  const readRes = await verifyTools.find(tool => tool.name === 'read_file').execute({ path: 'big.txt', start_line: 1, end_line: 3 })
  assert.match(readRes.text, /file truncated/i)

  await assert.rejects(
    () => verifyTools.find(tool => tool.name === 'git_inspect').execute({ action: 'diff_stat', ref: '-p' }),
    /Invalid git ref/i,
  )
})

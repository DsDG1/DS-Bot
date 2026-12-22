import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { install as installChannel } from '../src/host/channel.js'
import { install as installProviderHub, PROVIDER_HUB_RELAY_KEY } from '../src/host/provider-hub.js'
import { createProviderHubRelay } from '../src/host/provider-hub-relay.js'
import { HUB_CATALOG } from '../src/host/provider-hub-catalog.js'
import { isTeamEndpoint } from '../src/shared/remote-endpoints.js'
import { BROWSER_ALLOWED } from '../src/shared/browser-endpoints.js'

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

function createFixture(t, { fetchImpl: givenFetch } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-provider-hub-test-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const effects = []
  const disposers = []
  const secrets = new Map()
  const secretScopes = new Map()
  const keys = {}
  const routes = {}
  const settingsMutations = []
  const discoverCalls = []
  const fetchCalls = []
  let revision = 0
  let discoverResponse = [{ id: 'listed-model', name: 'Listed Model', contextWindow: 64000, inputModalities: ['text', 'image'] }]
  let fetchHandler = givenFetch ?? (async () => jsonResponse({ ok: true }))

  const settings = {
    describe: () => [{
      ns: 'llm-pi-ai',
      revision,
      value: { providers: structuredClone(routes) },
      user: { providers: structuredClone(routes) },
    }],
    mutate: async (ns, ops, expected) => {
      assert.equal(ns, 'llm-pi-ai')
      assert.equal(expected, revision)
      for (const op of ops) {
        assert.equal(op.path[0], 'providers')
        if (op.path.length === 2) {
          if (op.op === 'unset') delete routes[op.path[1]]
          else {
            assert.ok(op.value.models.length > 0)
            routes[op.path[1]] = structuredClone(op.value)
          }
        } else {
          routes[op.path[1]][op.path[2]] = structuredClone(op.value)
        }
      }
      settingsMutations.push(structuredClone(ops))
      revision += 1
    },
  }
  const credentials = {
    set: async (ref, value) => { keys[ref] = value },
    unset: async ref => { delete keys[ref] },
    describe: async ref => ({ configured: !!keys[ref], writable: true }),
  }
  const fetchImpl = async (url, init) => {
    fetchCalls.push({ url: String(url), init: init ?? {} })
    return await fetchHandler(String(url), init)
  }
  const ctx = {
    get: name => ({ settings, credentials })[name],
    on: () => () => {},
    effect: execute => { effects.push(execute) },
    logger: { warn() {}, info() {} },
    connection: { fetch: { register: () => () => {} } },
    llm: {
      discoverModels: async (adapter, request, signal) => {
        discoverCalls.push({ adapter, request: structuredClone(request), aborted: Boolean(signal?.aborted) })
        if (typeof discoverResponse === 'function') return await discoverResponse(request)
        return structuredClone(discoverResponse)
      },
      listConfigurableProviders: () => [],
    },
  }
  let readOnlyReason
  let lockEpoch = 0
  let loseNextLease = false
  const rt = {
    ctx,
    home,
    config: {},
    state: { bots: {}, rooms: {}, prefs: {} },
    dropCatalog() {},
    cachedCatalog: () => [],
    cachedDefault: () => undefined,
    catalog: async () => [],
    refresh: async () => {},
    load: async () => {},
    loadSecrets: async () => {},
    secretValue: name => secrets.get(name),
    secretEndpoint: async (op, body) => {
      if (op === 'secret-set') {
        secrets.set(body.name, body.value)
        if (body.scope !== undefined) secretScopes.set(body.name, body.scope)
        return true
      }
      if (op === 'secret-delete') {
        secrets.delete(body.name)
        return true
      }
      throw new Error(`Unexpected secretEndpoint ${op}`)
    },
    readOnly: () => readOnlyReason,
    setReadOnly: reason => { readOnlyReason = reason },
    teamWriteLease: () => (readOnlyReason === undefined ? { epoch: lockEpoch } : undefined),
    assertTeamWriteLease: (lease, context) => {
      if (readOnlyReason !== undefined) throw Object.assign(new Error(readOnlyReason), { code: 'bot/read-only' })
      if (loseNextLease) {
        loseNextLease = false
        throw Object.assign(new Error(`Lost write lease for ${context}`), { code: 'ELOCKLOST' })
      }
      if (!lease || typeof lease !== 'object' || lease.epoch !== lockEpoch) {
        throw Object.assign(new Error(`Lost write lease for ${context}`), { code: 'ELOCKLOST' })
      }
    },
    bumpLockEpoch: () => { lockEpoch += 1 },
    loseLease: () => { loseNextLease = true },
    phoneServe() {},
    warn() {},
  }

  installProviderHub(rt, { fetchImpl })
  installChannel(rt)

  const start = async () => {
    for (const effect of effects.splice(0)) {
      const dispose = effect()
      if (dispose) disposers.push(dispose)
    }
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
  }
  t.after(async () => {
    for (const dispose of disposers) await dispose?.()
  })

  return {
    home,
    rt,
    secrets,
    secretScopes,
    keys,
    routes,
    settingsMutations,
    discoverCalls,
    fetchCalls,
    start,
    setDiscover: value => { discoverResponse = value },
    setFetch: handler => { fetchHandler = handler },
    post: (endpoint, payload) => rt.channelCall(endpoint, payload),
  }
}

async function expectError(promise, pattern) {
  const result = await promise
  assert.equal(result?.ok, false, `expected failure, got ${JSON.stringify(result)}`)
  assert.match(result.error?.message ?? '', pattern)
  return result
}

test('provider hub starts blank, classifies its endpoints, and never pre-configures DeepSeek', async (t) => {
  const f = createFixture(t)
  await f.start()
  const view = (await f.post('provider-hub')).value
  assert.equal(view.available, true)
  assert.equal(view.empty, true)
  assert.deepEqual(view.providers, [])
  assert.equal(view.catalog.some(entry => entry.id === 'deepseek'), true)
  assert.equal(view.catalog.filter(entry => entry.id === 'deepseek').length, 1)
  assert.deepEqual(view.oauthPlans.map(plan => plan.id), ['chatgpt-plan', 'xai-plan'])
  assert.equal(existsSync(join(f.home, 'provider-hub.json')), false)
  assert.deepEqual(f.routes, {})
  assert.deepEqual(f.keys, {})
  for (const endpoint of ['provider-hub', 'provider-hub-save', 'provider-hub-remove', 'provider-hub-discover', 'provider-hub-test']) {
    assert.equal(isTeamEndpoint(endpoint), true, endpoint)
  }
  assert.equal(BROWSER_ALLOWED.has('provider-hub'), true)
  assert.equal(BROWSER_ALLOWED.has('provider-hub-save'), false)
})

test('saving a catalog provider keeps the key in DS Bot secrets, applies endpoint compat, and syncs a relayed route', async (t) => {
  const f = createFixture(t)
  await f.start()
  const saved = await f.post('provider-hub-save', {
    presetId: 'openai',
    name: 'My OpenAI',
    protocol: 'openai-responses',
    baseURL: 'https://api.openai.com/v1',
    models: [{ id: 'gpt-5.4' }, { id: 'gpt-5.4-mini', contextWindow: 128000, maxTokens: 16000, input: ['text', 'image'] }],
    kind: 'api',
    billing: 'api',
    requireKey: true,
    apiKey: 'sk-test-secret',
  })
  assert.equal(saved.ok, true, JSON.stringify(saved))
  const view = saved.value
  assert.equal(view.empty, false)
  assert.equal(view.providers.length, 1)
  const provider = view.providers[0]
  assert.equal(provider.id, 'hub-openai')
  assert.equal(provider.keyConfigured, true)
  assert.equal(provider.active, true)

  // Key only in DS Bot secret store with empty scopes, never in metadata or DSH settings.
  assert.equal(f.secrets.get('PROVIDER_HUB_OPENAI_KEY'), 'sk-test-secret')
  assert.deepEqual(f.secretScopes.get('PROVIDER_HUB_OPENAI_KEY'), [])
  const metaRaw = readFileSync(join(f.home, 'provider-hub.json'), 'utf8')
  assert.equal(metaRaw.includes('sk-test-secret'), false)
  assert.equal(statSync(join(f.home, 'provider-hub.json')).mode & 0o777, 0o600)
  assert.equal(JSON.stringify(f.routes).includes('sk-test-secret'), false)
  assert.equal(JSON.stringify(f.keys).includes('sk-test-secret'), false)
  assert.equal(f.keys[PROVIDER_HUB_RELAY_KEY].includes('sk-test-secret'), false)

  const route = f.routes['hub-openai']
  assert.equal(route.displayName, 'My OpenAI')
  assert.equal(route.api, 'openai-responses')
  assert.equal(route.apiKeyEnv, PROVIDER_HUB_RELAY_KEY)
  assert.match(route.baseURL, /^http:\/\/127\.0\.0\.1:\d+\/p\/hub-openai$/)
  assert.deepEqual(route.models.map(model => model.id), ['gpt-5.4', 'gpt-5.4-mini'])
  assert.equal(route.models[1].maxTokens, 16000)
  assert.equal(route.compat, undefined)

  // Relay forwards with the real key while requiring the relay credential.
  const relayInfo = await f.rt.providerHubInternals.ensureRelay()
  let upstream
  f.setFetch(async (url, init) => {
    upstream = { url, init }
    return jsonResponse({ ok: true })
  })
  const relayed = await fetch(`${relayInfo.urlFor('hub-openai')}/responses`, {
    method: 'POST',
    headers: { authorization: `Bearer ${relayInfo.secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-5.4', input: 'Hi' }),
  })
  assert.equal(relayed.status, 200)
  assert.equal(upstream.url, 'https://api.openai.com/v1/responses')
  assert.equal(upstream.init.headers.get('authorization'), 'Bearer sk-test-secret')
  const denied = await fetch(`${relayInfo.urlFor('hub-openai')}/responses`, { method: 'POST', body: '{}' })
  assert.equal(denied.status, 401)
})

test('custom provider gets generic OpenAI-compat switches, no key by default, and subscription presets keep plan compat', async (t) => {
  const f = createFixture(t)
  await f.start()
  const custom = await f.post('provider-hub-save', {
    name: 'Local Gateway',
    protocol: 'openai-completions',
    baseURL: 'http://127.0.0.1:11434/v1',
    models: [{ id: 'local-model' }],
    kind: 'api',
    billing: 'api',
    requireKey: false,
  })
  assert.equal(custom.ok, true, JSON.stringify(custom))
  const provider = custom.value.providers[0]
  assert.equal(provider.id, 'hub-custom')
  assert.equal(provider.keyConfigured, false)
  assert.equal(provider.active, true)
  assert.equal(f.secrets.size, 0)
  const route = f.routes['hub-custom']
  assert.equal(route.api, 'openai-completions')
  assert.deepEqual(route.compat, {
    supportsDeveloperRole: false,
    supportsStore: false,
    maxTokensField: 'max_tokens',
    requiresReasoningContentOnAssistantMessages: true,
  })

  // A second custom provider gets a stable unique route id; official preset routes keep preset compat.
  const plan = await f.post('provider-hub-save', {
    presetId: 'kimi-coding-global',
    name: 'Kimi Code Plan',
    protocol: 'openai-completions',
    baseURL: 'https://api.kimi.ai/coding/v1',
    models: [{ id: 'k3.1-pro' }],
    kind: 'subscription',
    billing: 'token-plan',
    requireKey: true,
    apiKey: 'sk-kimi-plan',
  })
  assert.equal(plan.ok, true, JSON.stringify(plan))
  const planView = plan.value.providers.find(item => item.presetId === 'kimi-coding-global')
  assert.equal(planView.id, 'hub-kimi-coding-global')
  assert.equal(planView.kind, 'subscription')
  assert.equal(f.routes['hub-kimi-coding-global'].compat.supportsReasoningEffort, true)
  assert.equal(f.routes['hub-kimi-coding-global'].compat.supportsDeveloperRole, undefined)
  const second = await f.post('provider-hub-save', {
    name: 'Second Local',
    protocol: 'openai-completions',
    baseURL: 'http://127.0.0.1:8080/v1',
    models: [{ id: 'm' }],
    requireKey: false,
  })
  assert.equal(second.value.providers.find(item => item.name === 'Second Local').id, 'hub-custom-2')
})

test('discovery and connection tests use typed or stored keys safely and normalize results', async (t) => {
  const f = createFixture(t)
  await f.start()

  // Draft discovery uses the typed key and does not persist anything.
  const draft = await f.post('provider-hub-discover', {
    presetId: 'openai',
    protocol: 'openai-responses',
    baseURL: 'https://api.openai.com/v1',
    apiKey: 'sk-draft-only',
  })
  assert.equal(draft.ok, true, JSON.stringify(draft))
  assert.deepEqual(draft.value.models, [{ id: 'listed-model', name: 'Listed Model', contextWindow: 64000, input: ['text', 'image'] }])
  assert.deepEqual(f.discoverCalls.at(-1), {
    adapter: 'llm-pi-ai',
    request: { baseURL: 'https://api.openai.com/v1', api: 'openai-responses', apiKey: 'sk-draft-only' },
    aborted: false,
  })
  assert.equal(f.secrets.size, 0)
  assert.deepEqual(f.routes, {})

  // Probe test sends a bounded model request with the typed key.
  let probed
  f.setFetch(async (url, init) => {
    probed = { url, init }
    return jsonResponse({ id: 'resp_1' })
  })
  const tested = await f.post('provider-hub-test', {
    presetId: 'openai',
    protocol: 'openai-responses',
    baseURL: 'https://api.openai.com/v1',
    apiKey: 'sk-probe-key',
    model: 'gpt-5.4',
  })
  assert.equal(tested.ok, true, JSON.stringify(tested))
  assert.equal(tested.value.ok, true)
  assert.equal(probed.url, 'https://api.openai.com/v1/responses')
  assert.equal(probed.init.headers.get('authorization'), 'Bearer sk-probe-key')
  assert.equal(JSON.parse(probed.init.body).model, 'gpt-5.4')

  // Failed probes sanitize the secret out of provider error text.
  f.setFetch(async () => jsonResponse({ error: { message: 'Incorrect API key provided: sk-probe-key' } }, 401))
  const failed = await f.post('provider-hub-test', {
    presetId: 'openai',
    protocol: 'openai-responses',
    baseURL: 'https://api.openai.com/v1',
    apiKey: 'sk-probe-key',
    model: 'gpt-5.4',
  })
  assert.equal(failed.ok, true)
  assert.equal(failed.value.ok, false)
  assert.equal(String(failed.value.error).includes('sk-probe-key'), false)

  // Saved key works only against the saved endpoint; a draft endpoint requires a typed key.
  await f.post('provider-hub-save', {
    presetId: 'openai',
    name: 'OpenAI',
    protocol: 'openai-responses',
    baseURL: 'https://api.openai.com/v1',
    models: [{ id: 'gpt-5.4' }],
    apiKey: 'sk-saved-key',
  })
  const callsBefore = f.discoverCalls.length
  const changed = await expectError(f.post('provider-hub-discover', {
    id: 'hub-openai',
    baseURL: 'https://evil.example/v1',
  }), /Save the endpoint changes first/)
  assert.equal(changed.ok, false)
  assert.equal(f.discoverCalls.length, callsBefore)

  const same = await f.post('provider-hub-discover', { id: 'hub-openai' })
  assert.equal(same.ok, true)
  assert.equal(f.discoverCalls.at(-1).request.apiKey, 'sk-saved-key')
})

test('editing keeps saved keys, removal drops secrets/routes, and the last removal unloads the relay', async (t) => {
  const f = createFixture(t)
  await f.start()
  await f.post('provider-hub-save', {
    presetId: 'google',
    name: 'Gemini',
    protocol: 'google-generative-ai',
    baseURL: 'https://generativelanguage.googleapis.com/v1beta',
    models: [{ id: 'gemini-4-neon' }],
    apiKey: 'sk-google-1',
  })
  const relayBefore = await f.rt.providerHubInternals.ensureRelay()
  assert.match(relayBefore.urlFor('hub-google'), /\/p\/hub-google$/)

  // Editing without a key keeps the stored key and updates the route.
  const edited = await f.post('provider-hub-save', {
    id: 'hub-google',
    name: 'Gemini Workspace',
    models: [{ id: 'gemini-4-neon' }, { id: 'gemini-3.8-flash' }],
  })
  assert.equal(edited.ok, true, JSON.stringify(edited))
  assert.equal(f.secrets.get('PROVIDER_HUB_GOOGLE_KEY'), 'sk-google-1')
  assert.equal(f.routes['hub-google'].displayName, 'Gemini Workspace')
  assert.deepEqual(f.routes['hub-google'].models.map(model => model.id), ['gemini-4-neon', 'gemini-3.8-flash'])
  assert.equal(edited.value.providers.find(item => item.id === 'hub-google').keyConfigured, true)

  // Staged key removal deletes only the secret; the route stays.
  const removedKey = await f.post('provider-hub-save', { id: 'hub-google', removeKey: true })
  assert.equal(removedKey.ok, true, JSON.stringify(removedKey))
  assert.equal(f.secrets.has('PROVIDER_HUB_GOOGLE_KEY'), false)
  assert.equal(removedKey.value.providers.find(item => item.id === 'hub-google').keyConfigured, false)
  assert.ok(f.routes['hub-google'])
  const missingKey = await fetch(`${relayBefore.urlFor('hub-google')}/models`, {
    headers: { authorization: `Bearer ${relayBefore.secret}` },
  })
  assert.equal(missingKey.status, 401)
  assert.match(await missingKey.text(), /No API key is configured/)

  // Replacing the key stores the new one.
  await f.post('provider-hub-save', { id: 'hub-google', apiKey: 'sk-google-2' })
  assert.equal(f.secrets.get('PROVIDER_HUB_GOOGLE_KEY'), 'sk-google-2')

  // Removing the provider deletes its secret, route, and shared relay credential.
  const removed = await f.post('provider-hub-remove', { id: 'hub-google' })
  assert.equal(removed.ok, true, JSON.stringify(removed))
  assert.deepEqual(removed.value.providers, [])
  assert.equal(f.secrets.has('PROVIDER_HUB_GOOGLE_KEY'), false)
  assert.equal(f.routes['hub-google'], undefined)
  assert.equal(f.keys[PROVIDER_HUB_RELAY_KEY], undefined)
  await assert.rejects(() => fetch(`${relayBefore.urlFor('hub-google')}/models`, {
    headers: { authorization: `Bearer ${relayBefore.secret}` },
  }))
})

test('save validation, read-only, and lease loss reject without writing secrets or routes', async (t) => {
  const f = createFixture(t)
  await f.start()
  await expectError(f.post('provider-hub-save', {
    presetId: 'openai',
    name: 'OpenAI',
    protocol: 'openai-responses',
    baseURL: 'https://api.openai.com/v1',
    models: [{ id: 'gpt-5.4' }],
  }), /Enter the API key/)
  await expectError(f.post('provider-hub-save', {
    presetId: 'openai',
    name: 'Bad URL',
    protocol: 'openai-responses',
    baseURL: 'https://user:pass@api.openai.com/v1',
    models: [{ id: 'gpt-5.4' }],
    apiKey: 'sk-1',
  }), /username or password/)
  await expectError(f.post('provider-hub-save', {
    presetId: 'openai',
    name: 'Bad Key',
    protocol: 'openai-responses',
    baseURL: 'https://api.openai.com/v1',
    models: [{ id: 'gpt-5.4' }],
    apiKey: 'sk-1 with spaces',
  }), /no spaces or special characters/)
  await expectError(f.post('provider-hub-save', {
    presetId: 'openai',
    name: 'Dupes',
    protocol: 'openai-responses',
    baseURL: 'https://api.openai.com/v1',
    models: [{ id: 'gpt-5.4' }, { id: 'gpt-5.4' }],
    apiKey: 'sk-1',
  }), /same id/)
  await expectError(f.post('provider-hub-save', {
    presetId: 'openai',
    name: 'Bad Protocol',
    protocol: 'anthropic-messages',
    baseURL: 'https://api.openai.com/v1',
    models: [{ id: 'gpt-5.4' }],
    apiKey: 'sk-1',
  }), /does not support/)
  assert.equal(f.secrets.size, 0)
  assert.deepEqual(f.routes, {})
  assert.equal(existsSync(join(f.home, 'provider-hub.json')), false)

  f.rt.setReadOnly('Computer changes are locked')
  const view = (await f.post('provider-hub')).value
  assert.equal(view.readOnly, true)
  const readOnly = await f.post('provider-hub-save', {
    name: 'Local',
    protocol: 'openai-completions',
    baseURL: 'http://127.0.0.1:11434/v1',
    models: [{ id: 'm' }],
    requireKey: false,
  })
  assert.equal(readOnly.ok, false)
  assert.equal(readOnly.error.code, 'bot/read-only')
  assert.equal(existsSync(join(f.home, 'provider-hub.json')), false)
  assert.deepEqual(f.routes, {})
  f.rt.setReadOnly(undefined)

  // A stale lease fails before mutating metadata.
  f.rt.loseLease()
  const leaseLost = await f.post('provider-hub-save', {
    name: 'Local',
    protocol: 'openai-completions',
    baseURL: 'http://127.0.0.1:11434/v1',
    models: [{ id: 'm' }],
    requireKey: false,
  })
  assert.equal(leaseLost.ok, false)
  assert.equal(leaseLost.error.code, 'bot/internal')
  assert.match(leaseLost.error.message, /Lost write lease/)
  assert.equal(existsSync(join(f.home, 'provider-hub.json')), false)
})

test('loopback relay enforces auth, host, routes, methods, redirects, and protocol auth headers', async (t) => {
  const providers = new Map([
    ['p', {
      provider: { id: 'p', protocol: 'anthropic-messages', baseURL: 'https://api.anthropic.com', requiredKey: true },
      apiKey: 'sk-upstream',
    }],
  ])
  let upstreamCalls = []
  let mode = 'json'
  const relay = createProviderHubRelay({
    resolve: async id => providers.get(id),
    fetchFn: async (url, init) => {
      upstreamCalls.push({ url: String(url), method: init.method, headers: init.headers, body: init.body })
      if (mode === 'redirect') return new Response(null, { status: 302, headers: { location: 'https://evil.example/' } })
      if (mode === 'sse') {
        return new Response('data: {"type":"text-delta"}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream', 'x-upstream': 'yes' } })
      }
      return jsonResponse({ ok: true })
    },
  })
  t.after(async () => { await relay.close() })
  const info = await relay.listen()
  const base = info.urlFor('p')

  const unauthorized = await fetch(`${base}/v1/messages`, { method: 'POST', body: '{}' })
  assert.equal(unauthorized.status, 401)
  const wrongRoute = await fetch(`${info.baseURL}/p/missing/v1/messages`, {
    headers: { authorization: `Bearer ${info.secret}` },
  })
  assert.equal(wrongRoute.status, 404)
  const badMethod = await fetch(`${base}/v1/messages`, {
    method: 'DELETE',
    headers: { authorization: `Bearer ${info.secret}` },
  })
  assert.equal(badMethod.status, 405)
  const traversal = await fetch(`${info.baseURL}/p/p/%2e%2e/secret`, {
    headers: { authorization: `Bearer ${info.secret}` },
  })
  assert.ok([400, 404].includes(traversal.status), `unexpected traversal status ${traversal.status}`)
  assert.equal(upstreamCalls.length, 0)

  const anthropic = await fetch(`${base}/v1/messages?key=${info.secret}&beta=true`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${info.secret}`,
      'content-type': 'application/json',
      'x-api-key': 'stale-client-key',
      'x-remove-me': 'no',
    },
    body: JSON.stringify({ model: 'x' }),
  })
  assert.equal(anthropic.status, 200)
  assert.equal(upstreamCalls.at(-1).url, 'https://api.anthropic.com/v1/messages?beta=true')
  assert.equal(upstreamCalls.at(-1).headers.get('x-api-key'), 'sk-upstream')
  assert.equal(upstreamCalls.at(-1).headers.get('authorization'), null)
  assert.equal(upstreamCalls.at(-1).headers.get('anthropic-version'), '2023-06-01')

  // Google routes authenticate with x-goog-api-key.
  providers.set('g', {
    provider: { id: 'g', protocol: 'google-generative-ai', baseURL: 'https://generativelanguage.googleapis.com/v1beta', requiredKey: true },
    apiKey: 'g-key',
  })
  const google = await fetch(`${info.urlFor('g')}/models/gemini-4-neon:generateContent?key=leak-me&alt=sse`, {
    method: 'POST',
    headers: { authorization: `Bearer ${info.secret}`, 'content-type': 'application/json' },
    body: '{}',
  })
  assert.equal(google.status, 200)
  assert.equal(upstreamCalls.at(-1).url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:generateContent?alt=sse')
  assert.equal(upstreamCalls.at(-1).headers.get('x-goog-api-key'), 'g-key')
  assert.equal(upstreamCalls.at(-1).headers.get('authorization'), null)

  providers.set('r', {
    provider: { id: 'r', protocol: 'openai-completions', baseURL: 'https://api.example/v1', requiredKey: true },
    apiKey: undefined,
  })
  const callsBefore = upstreamCalls.length
  const missing = await fetch(`${info.urlFor('r')}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${info.secret}` },
    body: '{}',
  })
  assert.equal(missing.status, 401)
  assert.equal(upstreamCalls.length, callsBefore)

  providers.set('redir', {
    provider: { id: 'redir', protocol: 'openai-completions', baseURL: 'https://api.example/v1', requiredKey: false },
    apiKey: undefined,
  })
  mode = 'redirect'
  const redirect = await fetch(`${info.urlFor('redir')}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${info.secret}` },
    body: '{}',
  })
  assert.equal(redirect.status, 502)
  assert.equal(upstreamCalls.at(-1).url, 'https://api.example/v1/chat/completions')

  mode = 'sse'
  const sse = await fetch(`${info.urlFor('redir')}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${info.secret}`, 'content-type': 'application/json' },
    body: '{}',
  })
  assert.equal(sse.status, 200)
  assert.equal(sse.headers.get('content-type'), 'text/event-stream')
  assert.equal(sse.headers.get('x-upstream'), 'yes')
  assert.equal(await sse.text(), 'data: {"type":"text-delta"}\n\n')
})

test('provider hub catalog exposes unique ids and protocol endpoints', () => {
  const ids = HUB_CATALOG.map(entry => entry.id)
  assert.equal(new Set(ids).size, ids.length)
  for (const entry of HUB_CATALOG) {
    assert.ok(Object.keys(entry.protocols).length > 0, entry.id)
    assert.equal(typeof entry.protocols[entry.defaultProtocol], 'string', entry.id)
    assert.ok(['api', 'subscription'].includes(entry.kind), entry.id)
    assert.ok(entry.models.every(model => typeof model.id === 'string' && model.id !== ''), entry.id)
  }
})

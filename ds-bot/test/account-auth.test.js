import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import {
  LOGIN_PATH,
  LOGOUT_PATH,
  SESSION_COOKIE,
  install,
  internals,
  parseAuthAccounts,
} from '../src/host/account-auth.js'

function nodeRequest({ method = 'GET', url = '/login', headers = {}, body = '', socket = { remoteAddress: '127.0.0.1' } } = {}) {
  const req = Readable.from(body === '' ? [] : [Buffer.from(body)])
  Object.assign(req, { method, url, headers: { ...headers }, socket })
  return req
}

function fakeResponse() {
  return {
    status: undefined,
    headers: undefined,
    body: undefined,
    writeHead(status, headers) {
      this.status = status
      this.headers = headers
    },
    end(body) {
      this.body = body
    },
  }
}

function fetchRequest(headers = {}) {
  return { method: 'GET', headers: new Headers(headers) }
}

function fakeConnection() {
  const browserPeer = { id: 'owner-browser-peer' }
  return {
    browserPeer,
    admit(request) {
      const host = request.headers?.get?.('host') ?? request.headers?.host
      if (typeof host === 'string' && host.includes('evil.example')) return { rejection: 403 }
      const cookie = request.headers?.get?.('cookie') ?? request.headers?.cookie
      if (typeof cookie === 'string' && cookie.includes('dsh-auth-builtin=1')) return { peer: browserPeer }
      return { rejection: 401 }
    },
    authorizeIndex(request, response) {
      const cookie = request.headers?.get?.('cookie') ?? request.headers?.cookie
      if (typeof cookie === 'string' && cookie.includes('dsh-auth-builtin=1')) return true
      response.writeHead(401, {})
      response.end('built-in unauthorized')
      return false
    },
    authorizeConnect(request, response) {
      response.writeHead(302, { location: './api/remote.mux' })
      response.end()
    },
    authenticatedUrl(baseUrl) {
      return `${baseUrl}?token=built-in-secret`
    },
  }
}

function setup({ env = {}, now } = {}) {
  const routes = new Map()
  const effects = []
  const disposers = []
  const warnings = []
  const infos = []
  const connection = fakeConnection()
  const originals = {
    admit: connection.admit,
    authorizeIndex: connection.authorizeIndex,
    authorizeConnect: connection.authorizeConnect,
    authenticatedUrl: connection.authenticatedUrl,
  }
  const web = {
    register(route) {
      if (routes.has(route.path)) throw new Error(`duplicate route ${route.path}`)
      routes.set(route.path, route)
      return () => { routes.delete(route.path) }
    },
  }
  const ctx = {
    connection,
    logger: { info: (...args) => infos.push(args.map(String).join(' ')) },
    get(name) {
      if (name === 'webServer') return web
      if (name === 'connection') return connection
      return undefined
    },
    inject(deps, fn) {
      assert.deepEqual(deps, ['webServer'])
      fn({
        webServer: web,
        get: ctx.get,
        effect(execute, label) {
          effects.push({ label, dispose: execute() })
          return () => {}
        },
      })
    },
    effect(execute, label) {
      const dispose = execute()
      effects.push({ label, dispose })
      if (typeof dispose === 'function') disposers.push(dispose)
    },
  }
  const rt = { ctx, warn: message => warnings.push(message) }
  install(rt, { env, now })
  return {
    routes,
    effects,
    warnings,
    infos,
    connection,
    originals,
    dispose() {
      for (const dispose of disposers.reverse()) dispose()
    },
  }
}

const ENV = {
  DS_BOT_AUTH_USERNAME: 'alice',
  DS_BOT_AUTH_PASSWORD: 'correct horse',
  DS_BOT_AUTH_SECRET: 'fixed-test-secret',
  DS_BOT_AUTH_SESSION_DAYS: '30',
}

function loginHeaders(extra = {}) {
  return {
    host: 'dots.example',
    origin: 'https://dots.example',
    'x-forwarded-proto': 'https',
    'content-type': 'application/x-www-form-urlencoded',
    ...extra,
  }
}

async function postLogin(routes, body, headers = loginHeaders()) {
  const response = fakeResponse()
  await routes.get(LOGIN_PATH).handler(nodeRequest({ method: 'POST', url: LOGIN_PATH, headers, body }), response)
  return response
}

function cookieFrom(response) {
  const raw = response.headers?.['set-cookie'] ?? ''
  const pair = raw.split(';')[0]
  assert.ok(pair.startsWith(`${SESSION_COOKIE}=`), `expected session cookie, got ${raw}`)
  return { header: raw, pair }
}

test('parseAuthAccounts reads single and multiple env accounts', () => {
  const single = parseAuthAccounts(ENV)
  assert.equal(single.error, undefined)
  assert.deepEqual([...single.accounts], [['alice', 'correct horse']])

  const defaultUser = parseAuthAccounts({ DS_BOT_AUTH_PASSWORD: 'pw' })
  assert.deepEqual([...defaultUser.accounts], [['admin', 'pw']])

  const pairs = parseAuthAccounts({ DS_BOT_AUTH_ACCOUNTS: 'alice:one,bob:two\ncarol=three' })
  assert.equal(pairs.error, undefined)
  assert.deepEqual([...pairs.accounts], [['alice', 'one'], ['bob', 'two'], ['carol', 'three']])

  const json = parseAuthAccounts({ DS_BOT_AUTH_ACCOUNTS: JSON.stringify({ a: '1:2,3', '王小明': 'pw' }) })
  assert.equal(json.error, undefined)
  assert.deepEqual([...json.accounts], [['a', '1:2,3'], ['王小明', 'pw']])

  const invalid = parseAuthAccounts({ DS_BOT_AUTH_ACCOUNTS: '{"alice": 123}' })
  assert.equal(invalid.accounts.size, 0)
  assert.match(invalid.error, /invalid entry/)

  assert.equal(parseAuthAccounts({}).accounts.size, 0)
})

test('login, cookie session and logout replace the built-in token login', async () => {
  let now = 1_700_000_000_000
  const stamp = () => now
  const app = setup({ env: ENV, now: stamp })
  const { connection, routes } = app

  assert.equal(connection.authenticatedUrl('https://dots.example/'), 'https://dots.example/')
  const connectResponse = fakeResponse()
  connection.authorizeConnect(fetchRequest(), connectResponse)
  assert.equal(connectResponse.status, 401)

  const indexResponse = fakeResponse()
  assert.equal(connection.authorizeIndex(fetchRequest({ host: 'dots.example' }), indexResponse), false)
  assert.equal(indexResponse.status, 302)
  assert.equal(indexResponse.headers.location, './login')

  const pageRequest = nodeRequest({ headers: { 'accept-language': 'zh-CN' } })
  const pageResponse = fakeResponse()
  await routes.get(LOGIN_PATH).handler(pageRequest, pageResponse)
  assert.equal(pageResponse.status, 200)
  assert.match(String(pageResponse.body), /登录 DS Bot/)
  assert.match(String(pageResponse.headers['content-security-policy']), /form-action 'self'/)
  assert.equal(pageResponse.headers['cache-control'], 'no-store')

  const wrong = await postLogin(routes, 'username=alice&password=nope')
  assert.equal(wrong.status, 401)
  assert.equal(wrong.headers['set-cookie'], undefined)

  const success = await postLogin(routes, 'username=alice&password=correct+horse')
  assert.equal(success.status, 303)
  assert.equal(success.headers.location, './')
  const cookie = cookieFrom(success)
  assert.match(cookie.header, /Max-Age=2592000/)
  assert.match(cookie.header, /HttpOnly/)
  assert.match(cookie.header, /SameSite=Lax/)
  assert.match(cookie.header, /; Secure$/)

  const authedIndex = fakeResponse()
  assert.equal(connection.authorizeIndex(fetchRequest({ cookie: cookie.pair, host: 'dots.example' }), authedIndex), true)
  assert.equal(authedIndex.status, undefined)

  assert.deepEqual(connection.admit(fetchRequest({ cookie: cookie.pair, host: 'dots.example' })), { peer: connection.browserPeer })
  assert.deepEqual(connection.admit(fetchRequest({ cookie: cookie.pair, host: 'evil.example' })), { rejection: 403 })

  // Built-in DSH cookies and launch-token exchange are no longer accepted.
  assert.deepEqual(connection.admit(fetchRequest({ cookie: 'dsh-auth-builtin=1', host: 'dots.example' })), { rejection: 401 })
  const builtinIndex = fakeResponse()
  assert.equal(connection.authorizeIndex(fetchRequest({ cookie: 'dsh-auth-builtin=1' }), builtinIndex), false)
  assert.equal(builtinIndex.status, 302)

  const logout = fakeResponse()
  await routes.get(LOGOUT_PATH).handler(nodeRequest({ method: 'POST', url: LOGOUT_PATH, headers: { host: 'dots.example', 'x-forwarded-proto': 'https' } }), logout)
  assert.equal(logout.status, 303)
  assert.equal(logout.headers.location, './login')
  assert.match(logout.headers['set-cookie'], /Max-Age=0/)

  // Expired sessions stop authenticating.
  now += (31 * 24 * 60 * 60 * 1000)
  assert.equal(connection.admit(fetchRequest({ cookie: cookie.pair, host: 'dots.example' })).rejection, 401)

  app.dispose()
  assert.equal(connection.admit, app.originals.admit)
  assert.equal(connection.authorizeIndex, app.originals.authorizeIndex)
  assert.equal(connection.authorizeConnect, app.originals.authorizeConnect)
  assert.equal(connection.authenticatedUrl, app.originals.authenticatedUrl)
})

test('tampered sessions, cross-origin posts and brute force are rejected', async () => {
  const app = setup({ env: ENV })
  const { routes, connection } = app

  const success = await postLogin(routes, 'username=alice&password=correct+horse')
  const { pair } = cookieFrom(success)
  const tampered = `${pair.slice(0, -1)}${pair.endsWith('A') ? 'B' : 'A'}`
  assert.deepEqual(connection.admit(fetchRequest({ cookie: tampered, host: 'dots.example' })), { rejection: 401 })

  const crossOrigin = await postLogin(routes, 'username=alice&password=correct+horse', loginHeaders({ origin: 'https://attacker.example' }))
  assert.equal(crossOrigin.status, 403)

  const wrongType = await postLogin(routes, 'username=alice&password=correct+horse', loginHeaders({ 'content-type': 'application/json' }))
  assert.equal(wrongType.status, 415)

  let last
  for (let attempt = 0; attempt < 11; attempt += 1) {
    last = await postLogin(routes, 'username=alice&password=wrong')
  }
  assert.equal(last.status, 429)
  assert.ok(last.headers['retry-after'])
})

test('a changed password invalidates sessions and a custom secret can keep them across restarts', () => {
  const now = 1_700_000_000_000
  const secret = createHash('sha256').update('fixed-test-secret', 'utf8').digest()
  const sessionMs = 30 * 24 * 60 * 60 * 1000
  const oldAuth = internals.createAuthManager(new Map([['alice', 'old-password']]), { secret, sessionMs, now: () => now })
  const session = oldAuth.createSession('alice')
  assert.equal(oldAuth.verifySessionValue(session), 'alice')
  const newAuth = internals.createAuthManager(new Map([['alice', 'new-password']]), { secret, sessionMs, now: () => now })
  assert.equal(newAuth.verifySessionValue(session), undefined)
})

test('missing auth env keeps the built-in DSH login and changes nothing', () => {
  const app = setup({ env: {} })
  assert.equal(app.routes.size, 0)
  assert.equal(app.connection.admit, app.originals.admit)
  assert.equal(app.connection.authorizeIndex, app.originals.authorizeIndex)
  assert.equal(app.connection.authorizeConnect, app.originals.authorizeConnect)
  assert.equal(app.connection.authenticatedUrl, app.originals.authenticatedUrl)
  assert.match(app.connection.authenticatedUrl('https://dots.example/'), /token=/)
  assert.deepEqual(app.warnings, [])
  assert.match(app.infos.join('\n'), /account login is not configured/)
})

test('X-Forwarded-For is only trusted from configured proxy and logout requires same-origin POST', async () => {
  const { routes } = setup({ env: { DS_BOT_AUTH_PASSWORD: 'correct horse', DS_BOT_TRUST_PROXY: 'loopback' } })
  const spoofedDirect = {
    socket: { remoteAddress: '203.0.113.5' },
    headers: { 'x-forwarded-for': '198.51.100.99' },
  }
  assert.equal(internals.clientIpOf(spoofedDirect, internals.parseTrustProxy({ DS_BOT_TRUST_PROXY: 'loopback' })), '203.0.113.5')

  const viaLoopback = {
    socket: { remoteAddress: '127.0.0.1' },
    headers: { 'x-forwarded-for': '1.2.3.4, 203.0.113.77, 127.0.0.1' },
  }
  assert.equal(internals.clientIpOf(viaLoopback, internals.parseTrustProxy({ DS_BOT_TRUST_PROXY: 'loopback' })), '203.0.113.77')

  const getLogout = fakeResponse()
  await routes.get(LOGOUT_PATH).handler(nodeRequest({ method: 'GET', url: LOGOUT_PATH, headers: { host: 'dots.example' } }), getLogout)
  assert.equal(getLogout.status, 405)

  const crossLogout = fakeResponse()
  await routes.get(LOGOUT_PATH).handler(nodeRequest({ method: 'POST', url: LOGOUT_PATH, headers: { host: 'dots.example', origin: 'https://evil.example' } }), crossLogout)
  assert.equal(crossLogout.status, 403)
})

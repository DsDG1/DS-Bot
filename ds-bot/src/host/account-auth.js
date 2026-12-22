// Local account-based browser sign-in. It replaces DSH's per-process launch-token
// login by wrapping the Connection service's auth methods. Upstream changes to
// @deepseek-ai/dsh-client-connection can break this patch: see CUSTOMIZATION.md.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

export const SESSION_COOKIE = 'ds_bot_session'
export const LOGIN_PATH = '/login'
export const LOGOUT_PATH = '/logout'

const SESSION_DAYS_DEFAULT = 30
const SESSION_DAYS_MAX = 365
const LOGIN_BODY_LIMIT = 16 * 1024
const USERNAME_LIMIT = 64
const PASSWORD_LIMIT = 4096
const FAILURE_LIMIT = 10
const IP_FAILURE_LIMIT = 30
const FAILURE_WINDOW_MS = 10 * 60 * 1000
const MAX_FAILURE_KEYS = 1000
const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const LOGIN_CSP = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"

function validUsername(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= USERNAME_LIMIT
    && !/[\x00-\x20\x7f]/u.test(value)
}

function validPassword(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= PASSWORD_LIMIT
}

// Accounts come from DS_BOT_AUTH_ACCOUNTS (JSON object or user:pass pairs), or
// from DS_BOT_AUTH_PASSWORD with DS_BOT_AUTH_USERNAME (default admin).
export function parseAuthAccounts(env = process.env) {
  const accounts = new Map()
  const problems = []
  const raw = typeof env.DS_BOT_AUTH_ACCOUNTS === 'string' ? env.DS_BOT_AUTH_ACCOUNTS.trim() : ''
  if (raw !== '') {
    if (raw.startsWith('{')) {
      let parsed
      try {
        parsed = JSON.parse(raw)
      } catch {
        problems.push('DS_BOT_AUTH_ACCOUNTS is not valid JSON')
      }
      if (parsed !== undefined) {
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          problems.push('DS_BOT_AUTH_ACCOUNTS JSON must be an object mapping usernames to passwords')
        } else {
          for (const [name, password] of Object.entries(parsed)) {
            if (!validUsername(name) || !validPassword(password)) {
              problems.push(`DS_BOT_AUTH_ACCOUNTS has an invalid entry for ${JSON.stringify(name)}`)
              continue
            }
            accounts.set(name, password)
          }
        }
      }
    } else {
      for (const part of raw.split(/[\n,]+/u)) {
        const entry = part.trim()
        if (entry === '') continue
        const colon = entry.indexOf(':')
        const equals = entry.indexOf('=')
        const separator = colon === -1 ? equals : equals === -1 ? colon : Math.min(colon, equals)
        if (separator <= 0) {
          problems.push('DS_BOT_AUTH_ACCOUNTS entries must be user:password')
          continue
        }
        const name = entry.slice(0, separator).trim()
        const password = entry.slice(separator + 1).trim()
        if (!validUsername(name) || !validPassword(password)) {
          problems.push(`DS_BOT_AUTH_ACCOUNTS has an invalid entry for ${JSON.stringify(name)}`)
          continue
        }
        accounts.set(name, password)
      }
    }
  }

  if (accounts.size === 0) {
    const password = typeof env.DS_BOT_AUTH_PASSWORD === 'string' ? env.DS_BOT_AUTH_PASSWORD : ''
    if (password !== '') {
      const rawName = env.DS_BOT_AUTH_USERNAME ?? env.DS_BOT_AUTH_USER
      const name = typeof rawName === 'string' && rawName.trim() !== '' ? rawName.trim() : 'admin'
      if (validUsername(name) && validPassword(password)) accounts.set(name, password)
      else problems.push('DS_BOT_AUTH_USERNAME/DS_BOT_AUTH_PASSWORD is not a valid account')
    }
  }

  return {
    accounts,
    error: problems.length > 0 ? problems.join('; ') : undefined,
  }
}

function sessionDaysOf(value) {
  if (value === undefined || value === '') return SESSION_DAYS_DEFAULT
  const days = Number(value)
  if (!Number.isFinite(days) || days < 1) return SESSION_DAYS_DEFAULT
  return Math.min(Math.floor(days), SESSION_DAYS_MAX)
}

function headerValue(source, name) {
  const headers = source?.headers ?? source
  if (headers === undefined || headers === null) return undefined
  if (typeof headers.get === 'function') {
    const value = headers.get(name)
    return value == null ? undefined : String(value)
  }
  if (typeof headers !== 'object') return undefined
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== name) continue
    const value = headers[key]
    if (Array.isArray(value)) return value.join('; ')
    return value == null ? undefined : String(value)
  }
  return undefined
}

function decodeBase64Url(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]+$/u.test(text)) return undefined
  try {
    const bytes = Buffer.from(text, 'base64url')
    return bytes.toString('base64url') === text ? bytes : undefined
  } catch {
    return undefined
  }
}

function cookieValue(source) {
  const raw = headerValue(source, 'cookie')
  if (raw === undefined) return undefined
  for (const segment of raw.split(';')) {
    const at = segment.indexOf('=')
    if (at === -1 || segment.slice(0, at).trim() !== SESSION_COOKIE) continue
    return segment.slice(at + 1).trim()
  }
  return undefined
}

function isSecureRequest(request, fallback = false) {
  if (request?.socket?.encrypted === true || request?.connection?.encrypted === true) return true
  const forwarded = headerValue(request, 'x-forwarded-proto')
  if (forwarded !== undefined) {
    const first = forwarded.split(',')[0].trim().toLowerCase()
    if (first === 'https') return true
    if (first === 'http') return false
  }
  return fallback
}

function sessionCookieHeader(value, maxAgeSeconds, secure) {
  const attributes = `${SESSION_COOKIE}=${value}; Max-Age=${String(maxAgeSeconds)}; Path=/; HttpOnly; SameSite=Lax`
  return secure ? `${attributes}; Secure` : attributes
}

function clearedCookieHeader(secure) {
  return sessionCookieHeader('', 0, secure)
}

function createAuthManager(accounts, { secret, sessionMs, now }) {
  const dummyHash = createHash('sha256').update('\0missing\0').digest()
  const hashPassword = (username, password) => createHash('sha256')
    .update(username, 'utf8').update('\0', 'utf8').update(password, 'utf8').digest()
  const passwordPrint = (username, password) => createHmac('sha256', secret)
    .update(hashPassword(username, password)).digest('base64url').slice(0, 22)
  const sign = (body) => createHmac('sha256', secret).update(body).digest()

  const failures = new Map()

  const verifyCredentials = (username, password) => {
    const expected = accounts.get(username)
    const actualHash = hashPassword(username, password)
    const expectedHash = expected === undefined ? dummyHash : hashPassword(username, expected)
    const same = actualHash.length === expectedHash.length && timingSafeEqual(actualHash, expectedHash)
    return expected !== undefined && same
  }

  const createSession = (username) => {
    const password = accounts.get(username)
    if (password === undefined) return undefined
    const issuedAt = now()
    const payload = {
      v: 1,
      u: username,
      i: issuedAt,
      e: issuedAt + sessionMs,
      p: passwordPrint(username, password),
    }
    const body = `v1.${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}`
    return `${body}.${sign(body).toString('base64url')}`
  }

  const verifySessionValue = (value) => {
    if (typeof value !== 'string') return undefined
    const parts = value.split('.')
    if (parts.length !== 3 || parts[0] !== 'v1') return undefined
    const body = `${parts[0]}.${parts[1]}`
    const expectedSignature = sign(body)
    const actualSignature = decodeBase64Url(parts[2])
    if (actualSignature === undefined || actualSignature.length !== expectedSignature.length
      || !timingSafeEqual(actualSignature, expectedSignature)) return undefined
    const payloadBytes = decodeBase64Url(parts[1])
    if (payloadBytes === undefined) return undefined
    let payload
    try {
      payload = JSON.parse(payloadBytes.toString('utf8'))
    } catch {
      return undefined
    }
    if (payload === null || typeof payload !== 'object' || payload.v !== 1
      || typeof payload.u !== 'string' || typeof payload.p !== 'string'
      || !Number.isSafeInteger(payload.i) || !Number.isSafeInteger(payload.e)) return undefined
    const current = now()
    if (payload.i > current + 60_000 || payload.e <= current || payload.e <= payload.i
      || payload.e - payload.i > sessionMs) return undefined
    const password = accounts.get(payload.u)
    if (password === undefined) return undefined
    const expectedPrint = Buffer.from(passwordPrint(payload.u, password), 'utf8')
    const actualPrint = Buffer.from(payload.p, 'utf8')
    if (expectedPrint.length !== actualPrint.length || !timingSafeEqual(expectedPrint, actualPrint)) return undefined
    return payload.u
  }

  const sessionFromRequest = (request) => verifySessionValue(cookieValue(request))

  const canAttempt = (key, limit = FAILURE_LIMIT) => {
    const entry = failures.get(key)
    if (entry === undefined) return true
    if (entry.resetAt <= now()) {
      failures.delete(key)
      return true
    }
    return entry.count < limit
  }

  const recordFailure = (key) => {
    const current = now()
    if (failures.size >= MAX_FAILURE_KEYS) {
      for (const [mapKey, entry] of failures) {
        if (entry.resetAt <= current) failures.delete(mapKey)
      }
      if (failures.size >= MAX_FAILURE_KEYS) failures.delete(failures.keys().next().value)
    }
    const entry = failures.get(key)
    if (entry === undefined || entry.resetAt <= current) failures.set(key, { count: 1, resetAt: current + FAILURE_WINDOW_MS })
    else entry.count += 1
  }

  const clearFailures = (key) => { failures.delete(key) }

  return {
    sessionMs,
    verifyCredentials,
    createSession,
    verifySessionValue,
    sessionFromRequest,
    canAttempt,
    recordFailure,
    clearFailures,
  }
}

function localeOf(request) {
  return String(headerValue(request, 'accept-language') ?? '').toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

function loginPage(locale, message) {
  const zh = locale === 'zh'
  const title = zh ? '登录 DS Bot' : 'Sign in to DS Bot'
  const subtitle = zh ? '请输入你的 DS Bot 账号和密码。' : 'Enter your DS Bot account and password.'
  const usernameLabel = zh ? '用户名' : 'Username'
  const passwordLabel = zh ? '密码' : 'Password'
  const submit = zh ? '登录' : 'Sign in'
  const error = message === undefined ? '' : `<p class="error" role="alert">${message}</p>`
  return `<!doctype html>
<html lang="${zh ? 'zh-CN' : 'en'}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
:root { color-scheme: light dark; --bg:#0b0c0f; --card:#15171c; --text:#f4f5f7; --muted:#9aa0aa; --line:#2a2e37; --accent:#4d8dff; --error:#ff8e8e; }
* { box-sizing: border-box; }
body { margin:0; min-height:100vh; display:grid; place-items:center; background:var(--bg); color:var(--text); font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif; padding:24px; }
main { width:min(360px,100%); background:var(--card); border:1px solid var(--line); border-radius:16px; padding:28px; box-shadow:0 18px 60px rgba(0,0,0,.35); }
h1 { margin:0 0 6px; font-size:22px; }
p { margin:0 0 18px; color:var(--muted); }
label { display:block; margin:14px 0 6px; font-size:13px; color:var(--muted); }
input { width:100%; padding:10px 12px; border:1px solid var(--line); border-radius:10px; background:transparent; color:var(--text); font:inherit; }
input:focus { outline:2px solid var(--accent); outline-offset:1px; border-color:transparent; }
button { width:100%; margin-top:20px; padding:11px 14px; border:0; border-radius:10px; background:var(--accent); color:#fff; font:inherit; font-weight:600; cursor:pointer; }
button:hover { filter:brightness(1.08); }
.error { margin:0 0 16px; padding:10px 12px; border:1px solid color-mix(in srgb, var(--error) 45%, transparent); border-radius:10px; color:var(--error); background:color-mix(in srgb, var(--error) 10%, transparent); }
</style>
</head>
<body>
<main>
<h1>${title}</h1>
<p>${subtitle}</p>
${error}
<form method="post" action="./login" autocomplete="on">
<label for="username">${usernameLabel}</label>
<input id="username" name="username" type="text" autocomplete="username" required autofocus maxlength="${USERNAME_LIMIT}">
<label for="password">${passwordLabel}</label>
<input id="password" name="password" type="password" autocomplete="current-password" required>
<button type="submit">${submit}</button>
</form>
</main>
</body>
</html>`
}

function send(res, status, headers, body, head = false) {
  res.writeHead(status, headers)
  res.end(head ? undefined : body)
}

function sendHtml(res, request, status, html, extraHeaders = {}) {
  const method = String(request.method ?? 'GET').toUpperCase()
  const body = Buffer.from(html, 'utf8')
  send(res, status, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
    'content-security-policy': LOGIN_CSP,
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  }, body, method === 'HEAD')
}

function redirect(res, request, location, status = 303, extraHeaders = {}) {
  const method = String(request.method ?? 'GET').toUpperCase()
  send(res, status, {
    location,
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    ...extraHeaders,
  }, method === 'HEAD' ? undefined : '', method === 'HEAD')
}

function sameOrigin(request) {
  const site = headerValue(request, 'sec-fetch-site')
  if (site !== undefined && site !== 'same-origin' && site !== 'none') return false
  const origin = headerValue(request, 'origin')
  if (origin === undefined || origin === '') return true
  const host = headerValue(request, 'host')
  if (host === undefined || host === '') return false
  const secure = isSecureRequest(request)
  try {
    const expected = new URL(`${secure ? 'https' : 'http'}://${host}`).origin
    return new URL(origin).origin === expected
  } catch {
    return false
  }
}

function readBody(request, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let settled = false
    const fail = (error) => {
      if (settled) return
      settled = true
      reject(error)
    }
    request.on('data', (chunk) => {
      if (settled) return
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += bytes.length
      if (size > limit) {
        chunks.length = 0
        fail(Object.assign(new Error('Body too large'), { status: 413 }))
        return
      }
      chunks.push(bytes)
    })
    request.on('end', () => {
      if (settled) return
      settled = true
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    request.on('aborted', () => fail(Object.assign(new Error('Request aborted'), { status: 400 })))
    request.on('close', () => {
      if (!settled && !request.complete) {
        fail(Object.assign(new Error('Request closed'), { status: 400 }))
      }
    })
    request.on('error', fail)
  })
}

function normalizeRemoteAddr(raw) {
  const value = String(raw ?? '').trim().toLowerCase()
  if (!value) return 'unknown'
  return value.startsWith('::ffff:') ? value.slice(7) : value
}

function parseTrustProxy(env = process.env) {
  const raw = typeof env.DS_BOT_TRUST_PROXY === 'string' ? env.DS_BOT_TRUST_PROXY.trim().toLowerCase() : ''
  if (raw === 'off' || raw === 'false' || raw === '0' || raw === 'none') {
    return { mode: 'off', ips: new Set() }
  }
  if (raw === '' || raw === 'loopback' || raw === 'true' || raw === '1') {
    return { mode: 'loopback', ips: new Set(['127.0.0.1', '::1']) }
  }
  const ips = new Set(raw.split(',').map(item => normalizeRemoteAddr(item)).filter(item => item && item !== 'unknown'))
  return { mode: 'list', ips }
}

function isTrustedProxyAddr(addr, trustProxy) {
  if (!trustProxy || trustProxy.mode === 'off') return false
  const norm = normalizeRemoteAddr(addr)
  if (trustProxy.mode === 'loopback') {
    return LOOPBACK_ADDRS.has(String(addr ?? '').trim().toLowerCase()) || norm === '127.0.0.1' || norm === '::1'
  }
  return trustProxy.ips.has(norm)
}

function clientIpOf(request, trustProxy) {
  const remoteRaw = String(request?.socket?.remoteAddress ?? 'unknown')
  const remoteNorm = normalizeRemoteAddr(remoteRaw)
  if (!isTrustedProxyAddr(remoteRaw, trustProxy)) return remoteNorm
  const forwarded = headerValue(request, 'x-forwarded-for')
  if (forwarded === undefined || forwarded.trim() === '') return remoteNorm
  const hops = forwarded.split(',').map(part => part.trim()).filter(Boolean)
  for (let i = hops.length - 1; i >= 0; i -= 1) {
    if (!isTrustedProxyAddr(hops[i], trustProxy)) {
      return normalizeRemoteAddr(hops[i])
    }
  }
  return remoteNorm
}

function clientKey(request, username, trustProxy) {
  return `${clientIpOf(request, trustProxy)}\0${username}`
}

function createHandlers(auth, { trustProxy } = {}) {
  const loginMessages = {
    zh: {
      invalid: '用户名或密码不正确。',
      missing: '请输入用户名和密码。',
      tooMany: '尝试次数过多，请稍后再试。',
      badRequest: '登录请求无效。',
      tooLarge: '登录请求过大。',
    },
    en: {
      invalid: 'Incorrect username or password.',
      missing: 'Enter your username and password.',
      tooMany: 'Too many attempts. Try again later.',
      badRequest: 'Invalid sign-in request.',
      tooLarge: 'Sign-in request is too large.',
    },
  }

  const login = async (request, response) => {
    const method = String(request.method ?? 'GET').toUpperCase()
    const locale = localeOf(request)
    if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') {
      send(response, 405, { allow: 'GET, HEAD, POST', 'content-type': 'text/plain; charset=utf-8' }, 'Method not allowed')
      return
    }
    if (method === 'GET' || method === 'HEAD') {
      if (auth.sessionFromRequest(request) !== undefined) {
        redirect(response, request, './', 303)
        return
      }
      sendHtml(response, request, 200, loginPage(locale))
      return
    }
    if (!sameOrigin(request)) {
      sendHtml(response, request, 403, loginPage(locale, loginMessages[locale].badRequest))
      return
    }
    const contentType = String(headerValue(request, 'content-type') ?? '').toLowerCase()
    if (!contentType.startsWith('application/x-www-form-urlencoded')) {
      sendHtml(response, request, 415, loginPage(locale, loginMessages[locale].badRequest))
      return
    }
    let body
    try {
      body = await readBody(request, LOGIN_BODY_LIMIT)
    } catch (error) {
      const status = error?.status === 413 ? 413 : 400
      const message = status === 413 ? loginMessages[locale].tooLarge : loginMessages[locale].badRequest
      sendHtml(response, request, status, loginPage(locale, message), status === 413 ? { connection: 'close' } : {})
      return
    }
    const params = new URLSearchParams(body)
    const username = String(params.get('username') ?? '').trim()
    const password = String(params.get('password') ?? '')
    if (username === '' || password === '') {
      sendHtml(response, request, 401, loginPage(locale, loginMessages[locale].missing))
      return
    }
    const ipKey = `ip\0${clientIpOf(request, trustProxy)}`
    const key = clientKey(request, username, trustProxy)
    if (!auth.canAttempt(ipKey, IP_FAILURE_LIMIT) || !auth.canAttempt(key, FAILURE_LIMIT)) {
      sendHtml(response, request, 429, loginPage(locale, loginMessages[locale].tooMany), { 'retry-after': String(Math.ceil(FAILURE_WINDOW_MS / 1000)) })
      return
    }
    if (!auth.verifyCredentials(username, password)) {
      auth.recordFailure(ipKey)
      auth.recordFailure(key)
      sendHtml(response, request, 401, loginPage(locale, loginMessages[locale].invalid))
      return
    }
    auth.clearFailures(key)
    const session = auth.createSession(username)
    if (session === undefined) {
      sendHtml(response, request, 401, loginPage(locale, loginMessages[locale].invalid))
      return
    }
    const secure = isSecureRequest(request)
    const maxAgeSeconds = Math.floor(auth.sessionMs / 1000)
    redirect(response, request, './', 303, {
      'set-cookie': sessionCookieHeader(session, maxAgeSeconds, secure),
    })
  }

  const logout = (request, response) => {
    const method = String(request.method ?? 'GET').toUpperCase()
    if (method !== 'POST') {
      send(response, 405, { allow: 'POST', 'content-type': 'text/plain; charset=utf-8' }, 'Method not allowed')
      return
    }
    if (!sameOrigin(request)) {
      send(response, 403, { 'content-type': 'text/plain; charset=utf-8' }, 'Cross-origin request rejected')
      return
    }
    const secure = isSecureRequest(request)
    redirect(response, request, './login', 303, {
      'set-cookie': clearedCookieHeader(secure),
    })
  }

  return { login, logout }
}

function patchConnection(rt, connection, auth) {
  const original = {
    admit: connection.admit,
    authorizeIndex: connection.authorizeIndex,
    authorizeConnect: connection.authorizeConnect,
    authenticatedUrl: connection.authenticatedUrl,
  }
  const applied = []

  const apply = (name, next) => {
    if (typeof original[name] !== 'function') return
    connection[name] = next
    applied.push([name, next, original[name]])
  }

  apply('admit', function admit(request) {
    const baseline = original.admit.call(connection, request)
    if (baseline !== null && typeof baseline === 'object' && 'rejection' in baseline && baseline.rejection === 403) {
      return baseline
    }
    if (auth.sessionFromRequest(request) !== undefined) {
      const peer = connection.browserPeer
      if (peer !== undefined) return { peer }
      if (baseline !== null && typeof baseline === 'object' && !('rejection' in baseline)) return baseline
      return { rejection: 401 }
    }
    // Built-in browser and API cookies are not accepted once account login is on.
    return { rejection: 401 }
  })

  apply('authorizeIndex', function authorizeIndex(request, response) {
    if (auth.sessionFromRequest(request) !== undefined) return true
    const method = String(request?.method ?? 'GET').toUpperCase()
    response?.writeHead?.(302, {
      'cache-control': 'no-store',
      location: './login',
      'referrer-policy': 'no-referrer',
    })
    response?.end?.(method === 'HEAD' ? undefined : 'login required')
    return false
  })

  apply('authorizeConnect', function authorizeConnect(request, response) {
    response?.writeHead?.(401, {
      'cache-control': 'no-store',
      'content-type': 'text/plain; charset=utf-8',
    })
    response?.end?.('Built-in token sign-in is disabled. Sign in at /login.\n')
  })

  apply('authenticatedUrl', function authenticatedUrl(baseUrl) {
    return baseUrl
  })

  if (applied.length > 0) {
    rt.ctx.effect(() => () => {
      for (const [name, next, previous] of applied) {
        if (connection[name] === next) connection[name] = previous
      }
    }, 'ds-bot: account login connection patch')
  }
}

export function install(rt, options = {}) {
  const env = options.env ?? process.env
  const parsed = parseAuthAccounts(env)
  if (parsed.error !== undefined) {
    if (parsed.accounts.size > 0) {
      rt.warn?.(`ds-bot: some account login entries were invalid (${parsed.error}); valid accounts remain enabled`)
    } else {
      rt.warn?.(`ds-bot: account login environment is invalid (${parsed.error}); keeping the built-in DSH login`)
    }
  }
  if (parsed.accounts.size === 0) {
    // Built-in DSH token login is the documented fallback, so say this at info
    // level instead of recording a host warning on every unconfigured startup.
    rt.ctx?.logger?.info?.('ds-bot: account login is not configured; set DS_BOT_AUTH_PASSWORD or DS_BOT_AUTH_ACCOUNTS to replace the built-in DSH token login')
    return
  }

  const sessionMs = sessionDaysOf(env.DS_BOT_AUTH_SESSION_DAYS) * 24 * 60 * 60 * 1000
  const secretText = typeof env.DS_BOT_AUTH_SECRET === 'string' ? env.DS_BOT_AUTH_SECRET : ''
  const secret = secretText !== '' ? createHash('sha256').update(secretText, 'utf8').digest() : randomBytes(32)
  const trustProxy = parseTrustProxy(env)
  const auth = createAuthManager(parsed.accounts, { secret, sessionMs, now: options.now ?? (() => Date.now()) })
  const handlers = createHandlers(auth, { trustProxy })

  const connection = rt.ctx?.connection ?? rt.ctx?.get?.('connection')
  if (connection !== undefined && connection !== null) patchConnection(rt, connection, auth)

  const attach = (sub) => {
    const webServer = sub.webServer ?? sub.get?.('webServer')
    if (typeof webServer?.register !== 'function') return
    sub.effect(() => webServer.register({
      kind: 'exact',
      path: LOGIN_PATH,
      handler: handlers.login,
    }), 'ds-bot: account login route')
    sub.effect(() => webServer.register({
      kind: 'exact',
      path: LOGOUT_PATH,
      handler: handlers.logout,
    }), 'ds-bot: account logout route')
  }
  if (typeof rt.ctx?.inject === 'function') {
    rt.ctx.inject(['webServer'], attach)
  } else if (rt.ctx?.get?.('webServer') !== undefined) {
    attach({ webServer: rt.ctx.get('webServer'), effect: (execute, label) => rt.ctx.effect(execute, label) })
  }
}

export const internals = {
  createAuthManager,
  sessionDaysOf,
  loginPage,
  sameOrigin,
  parseTrustProxy,
  clientIpOf,
}

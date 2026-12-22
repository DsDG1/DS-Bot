// Loopback relay for DS Bot-owned API and subscription providers.
// DSH routes point here with a per-launch relay secret; the real upstream key is
// resolved from DS Bot's vault and injected here, so real credentials never enter
// DSH settings or its credential store.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { Readable } from 'node:stream'

const MAX_BODY_BYTES = 32 * 1024 * 1024
const HOST = '127.0.0.1'
const ROUTE_RE = /^\/p\/([a-z0-9][a-z0-9-]{0,47})(\/.*)?$/
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length',
  'accept-encoding', 'content-encoding',
])
const AUTH_HEADERS = ['authorization', 'x-api-key', 'x-goog-api-key']

function constantEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const left = Buffer.from(a, 'utf8')
  const right = Buffer.from(b, 'utf8')
  return left.length === right.length && timingSafeEqual(left, right)
}

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.headersSent) {
    res.destroy()
    return
  }
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    ...extraHeaders,
  })
  res.end(body)
}

function localError(res, status, type, message, extraHeaders = {}) {
  sendJson(res, status, { error: { message, type, code: type } }, extraHeaders)
}

function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let settled = false
    const fail = (error) => {
      if (settled) return
      settled = true
      reject(error)
    }
    req.on('data', (chunk) => {
      if (settled) return
      size += chunk.length
      if (size > limit) {
        chunks.length = 0
        fail(Object.assign(new Error('Provider request body is too large'), { code: 'ENTITY_TOO_LARGE' }))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      resolve(Buffer.concat(chunks))
    })
    req.on('error', fail)
    req.on('aborted', () => fail(Object.assign(new Error('Provider request was aborted'), { code: 'ABORTED' })))
  })
}

function presentedToken(req, url) {
  const authorization = typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : ''
  if (/^Bearer\s+/i.test(authorization)) return authorization.replace(/^Bearer\s+/i, '').trim()
  if (typeof req.headers['x-api-key'] === 'string') return req.headers['x-api-key'].trim()
  if (typeof req.headers['x-goog-api-key'] === 'string') return req.headers['x-goog-api-key'].trim()
  const queryKey = url.searchParams.get('key')
  if (typeof queryKey === 'string' && queryKey !== '') return queryKey
  return ''
}

function cleanRelativePath(raw) {
  if (raw === undefined || raw === '') return ''
  if (!raw.startsWith('/') || raw.includes('\\') || raw.includes('\0')) return undefined
  let decoded
  try { decoded = decodeURIComponent(raw) } catch { return undefined }
  if (decoded.includes('\\') || decoded.includes('\0')) return undefined
  if (decoded.split('/').some(segment => segment === '..' || segment === '.')) return undefined
  return raw
}

function upstreamUrl(provider, relative, incomingSearch) {
  const base = new URL(provider.baseURL)
  const path = relative === '' ? base.pathname : `${base.pathname.replace(/\/+$/, '')}${relative}`
  const target = new URL(base.origin)
  target.pathname = path.replace(/\/{2,}/g, '/')
  const search = new URLSearchParams(incomingSearch)
  // Never forward the relay credential if a protocol passed it in the query string.
  search.delete('key')
  search.delete('api_key')
  search.delete('access_token')
  const text = search.toString()
  target.search = text === '' ? '' : `?${text}`
  return target
}

function upstreamHeaders(req, provider, apiKey) {
  const headers = new Headers()
  for (const [name, value] of Object.entries(req.headers)) {
    const lower = name.toLowerCase()
    if (value === undefined || HOP_BY_HOP.has(lower) || AUTH_HEADERS.includes(lower)) continue
    headers.set(lower, Array.isArray(value) ? value.join(', ') : String(value))
  }
  if (typeof apiKey === 'string' && apiKey !== '') {
    if (provider.protocol === 'anthropic-messages') {
      headers.set('x-api-key', apiKey)
      if (!headers.has('anthropic-version')) headers.set('anthropic-version', '2023-06-01')
    } else if (provider.protocol === 'google-generative-ai') {
      headers.set('x-goog-api-key', apiKey)
    } else {
      headers.set('authorization', `Bearer ${apiKey}`)
    }
  }
  if (provider.headers && typeof provider.headers === 'object') {
    for (const [name, value] of Object.entries(provider.headers)) {
      if (typeof value === 'string') headers.set(name, value)
    }
  }
  return headers
}

function responseHeaders(upstream) {
  const headers = {}
  for (const [name, value] of upstream.headers) {
    const lower = name.toLowerCase()
    if (HOP_BY_HOP.has(lower) || lower === 'content-length' || lower === 'set-cookie') continue
    headers[lower] = value
  }
  return headers
}

export function createProviderHubRelay({ resolve, fetchFn = globalThis.fetch, logger } = {}) {
  if (typeof resolve !== 'function') throw new TypeError('createProviderHubRelay requires a resolve callback')
  const secret = randomBytes(32).toString('base64url')
  let server
  let info
  let closing
  let listening

  async function handle(req, res) {
    let url
    try {
      url = new URL(req.url ?? '/', `http://${HOST}`)
    } catch {
      localError(res, 400, 'provider_hub_invalid_path', 'Invalid request path')
      return
    }
    const host = String(req.headers.host ?? '').trim().toLowerCase()
    if (info !== undefined && host !== '' && host !== `${HOST}:${info.port}` && host !== `localhost:${info.port}`) {
      localError(res, 403, 'provider_hub_host_rejected', 'Request host is not trusted')
      return
    }
    const token = presentedToken(req, url)
    if (!constantEqual(token, secret)) {
      localError(res, 401, 'provider_hub_unauthorized', 'Provider hub authentication failed')
      return
    }
    const match = ROUTE_RE.exec(url.pathname)
    if (match === null) {
      localError(res, 404, 'provider_hub_not_found', 'Provider route not found')
      return
    }
    const routeId = match[1]
    const relative = cleanRelativePath(match[2])
    if (relative === undefined) {
      localError(res, 400, 'provider_hub_invalid_path', 'Invalid request path')
      return
    }
    const method = String(req.method ?? 'GET').toUpperCase()
    if (!['GET', 'POST', 'HEAD'].includes(method)) {
      localError(res, 405, 'provider_hub_method_not_allowed', 'Method not allowed')
      return
    }
    let resolved
    try {
      resolved = await resolve(routeId)
    } catch {
      localError(res, 503, 'provider_hub_unavailable', 'Provider credentials are unavailable')
      return
    }
    if (resolved === undefined) {
      localError(res, 404, 'provider_hub_not_found', 'Provider route not found')
      return
    }
    const { provider, apiKey } = resolved
    if (provider.requiredKey === true && (typeof apiKey !== 'string' || apiKey === '')) {
      localError(res, 401, 'provider_hub_missing_key', `No API key is configured for ${provider.id ?? routeId}`)
      return
    }
    let body
    if (method !== 'GET' && method !== 'HEAD') {
      try {
        const buffered = await readBody(req)
        body = buffered.length > 0 ? buffered : undefined
      } catch (error) {
        if (error?.code === 'ENTITY_TOO_LARGE') {
          localError(res, 413, 'provider_hub_request_too_large', 'Provider request body is too large', { connection: 'close' })
        } else if (!res.destroyed) {
          localError(res, 400, 'provider_hub_bad_request', 'Provider request could not be read')
        }
        return
      }
    }
    let target
    try {
      target = upstreamUrl(provider, relative, url.search)
    } catch {
      localError(res, 500, 'provider_hub_invalid_endpoint', 'Provider endpoint is invalid')
      return
    }
    const controller = new AbortController()
    let finished = false
    const abort = () => { if (!finished) controller.abort() }
    res.on('close', abort)
    req.on('aborted', abort)
    let upstream
    try {
      upstream = await fetchFn(target, {
        method,
        headers: upstreamHeaders(req, provider, apiKey),
        redirect: 'manual',
        signal: controller.signal,
        ...(body !== undefined ? { body } : {}),
      })
    } catch (error) {
      if (!res.destroyed) localError(res, 502, 'provider_hub_upstream_error', 'Could not reach the provider endpoint')
      logger?.warn?.('ds-bot: provider hub upstream request failed: %s', error?.name ?? 'error')
      return
    }
    if (upstream.status >= 300 && upstream.status < 400) {
      try { await upstream.body?.cancel?.() } catch {}
      localError(res, 502, 'provider_hub_redirect_refused', 'Provider redirects are not followed')
      return
    }
    res.writeHead(upstream.status, responseHeaders(upstream))
    if (method === 'HEAD' || upstream.body === null) {
      finished = true
      res.end()
      return
    }
    try {
      const stream = Readable.fromWeb(upstream.body)
      for await (const chunk of stream) {
        if (res.destroyed || controller.signal.aborted) {
          controller.abort()
          break
        }
        if (!res.write(chunk)) {
          await once(res, 'drain', { signal: controller.signal }).catch(() => {})
        }
      }
      finished = true
      if (!res.destroyed) res.end()
    } catch {
      controller.abort()
      if (!res.destroyed) res.destroy()
    } finally {
      res.off('close', abort)
      req.off('aborted', abort)
    }
  }

  async function listen() {
    if (info !== undefined) return info
    if (listening !== undefined) return listening
    if (closing !== undefined) await closing
    const task = (async () => {
      const created = createServer((req, res) => { void handle(req, res) })
      server = created
      await new Promise((resolve, reject) => {
        const onError = (error) => {
          created.off('listening', onListening)
          reject(error)
        }
        const onListening = () => {
          created.off('error', onError)
          resolve()
        }
        created.once('error', onError)
        created.once('listening', onListening)
        created.listen(0, HOST)
      })
      if (server !== created) {
        try { created.closeAllConnections?.() } catch {}
        try { created.close() } catch {}
        throw new Error('Provider hub relay closed while starting')
      }
      const port = created.address().port
      const baseURL = `http://${HOST}:${port}`
      info = {
        port,
        secret,
        baseURL,
        urlFor: routeId => `${baseURL}/p/${routeId}`,
      }
      return info
    })()
    listening = task
    try {
      return await task
    } finally {
      if (listening === task) listening = undefined
    }
  }

  async function close() {
    if (closing !== undefined) return closing
    const active = server
    if (active === undefined) {
      info = undefined
      return
    }
    server = undefined
    info = undefined
    closing = new Promise((resolve) => {
      try { active.closeAllConnections?.() } catch {}
      try { active.close(() => resolve()) } catch { resolve() }
    })
    await closing
    closing = undefined
  }

  return { listen, close, get info() { return info } }
}

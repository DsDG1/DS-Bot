// DS Bot-owned API and subscription provider management.
// Provider metadata lives in provider-hub.json; API keys live only in DS Bot's
// secret vault. DSH receives derived routes that point at the local relay, so
// real credentials never enter DSH settings or DSH's credential store.
import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { replaceFileSync, syncDirSync, writeFileFlushedSync } from './files.js'
import { clipText } from './local-store.js'
import { serviceOf } from './services.js'
import { createProviderHubRelay } from './provider-hub-relay.js'
import {
  HUB_CATALOG,
  HUB_OAUTH_PLANS,
  hubCatalogEntry,
  hubModelCompat,
  hubRouteCompat,
} from './provider-hub-catalog.js'
import {
  PROBE_TIMEOUT_MS,
  probeHttpModel,
  sanitizeProbeError,
  statusFromError,
} from './provider-probe.js'
import {
  THINKING_LEVELS,
  sanitizeMaxTokens,
} from './provider-schema.js'

const PI_AI = 'llm-pi-ai'
export const PROVIDER_HUB_META_FILE = 'provider-hub.json'
export const PROVIDER_HUB_PROVIDER_PREFIX = 'hub-'
export const PROVIDER_HUB_RELAY_KEY = 'PROVIDER_HUB_RELAY_KEY'
const META_VERSION = 1
const MAX_PROVIDERS = 64
const MAX_MODELS = 500
const PROTOCOLS = ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai']
const ROUTE_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/
const BILLING = new Set(['api', 'token-plan', 'subscription'])
const THINKING = new Set(THINKING_LEVELS)

function invalid(message) {
  return Object.assign(new Error(message), { code: 'bot/invalid' })
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function checkKey(value) {
  const key = typeof value === 'string' ? value.trim() : ''
  if (key === '') throw invalid('Enter the API key')
  if (/^[A-Za-z_][A-Za-z0-9_]*=[^=]/.test(key)) throw invalid('Paste only the key, not a NAME=value line')
  if (/^(["']).*\1$/.test(key)) throw invalid('Paste the key without quotes')
  if (!/^[\x21-\x7E]+$/.test(key)) throw invalid('An API key has no spaces or special characters')
  if (key.length > 4096) throw invalid('The API key is too long')
  return key
}

function checkEndpoint(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') throw invalid('Enter the endpoint as an http or https address')
  if (text.length > 2048) throw invalid('The endpoint address is too long')
  let url
  try {
    url = new URL(text)
  } catch {
    throw invalid('Enter the endpoint as an http or https address')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw invalid('Enter the endpoint as an http or https address')
  if (url.username !== '' || url.password !== '') throw invalid('Enter the endpoint without a username or password')
  if (url.search !== '' || url.hash !== '') throw invalid('Enter the endpoint without a query string or fragment')
  return text.replace(/\/+$/, '') || text
}

function cleanName(value, fallback) {
  const name = clipText(value ?? fallback ?? '', 80)
  if (name === '') throw invalid('Enter a name for the provider')
  return name
}

function normalizeReasoningEfforts(raw) {
  if (raw === false) return false
  if (!isRecord(raw)) return undefined
  const mapped = {}
  for (const [level, wire] of Object.entries(raw)) {
    if (!THINKING.has(level)) continue
    if (wire === null && level === 'off') mapped.off = null
    else if (typeof wire === 'string' && wire.trim() !== '') mapped[level] = wire.trim()
  }
  return Object.keys(mapped).some(level => level !== 'off') ? mapped : undefined
}

function sanitizeModel(raw) {
  const id = typeof raw === 'string' ? raw.trim() : typeof raw?.id === 'string' ? raw.id.trim() : ''
  if (id === '') throw invalid('Every model needs an id')
  if (id.length > 200) throw invalid('A model id is too long')
  for (const char of id) {
    const code = char.codePointAt(0)
    if (code < 0x20 || code === 0x7f) throw invalid('A model id contains invalid characters')
  }
  const contextWindow = Number.isInteger(raw?.contextWindow) && raw.contextWindow > 0 ? raw.contextWindow : undefined
  const maxTokens = sanitizeMaxTokens(contextWindow, Number.isInteger(raw?.maxTokens) && raw.maxTokens > 0 ? raw.maxTokens : undefined)
  const rawInput = Array.isArray(raw?.inputModalities) && raw.inputModalities.length > 0 ? raw.inputModalities : raw?.input
  const input = Array.isArray(rawInput)
    ? [...new Set(rawInput.filter(kind => typeof kind === 'string' && kind.trim() !== '').map(kind => kind.trim()).slice(0, 8))]
    : []
  const reasoningEfforts = normalizeReasoningEfforts(raw?.reasoningEfforts)
  const name = typeof raw?.name === 'string' && raw.name.trim() !== '' ? raw.name.trim().slice(0, 120) : undefined
  return {
    id,
    ...(name ? { name } : {}),
    ...(contextWindow ? { contextWindow } : {}),
    ...(maxTokens ? { maxTokens } : {}),
    ...(input.length > 0 ? { input } : {}),
    ...(reasoningEfforts !== undefined ? { reasoningEfforts } : {}),
  }
}

function sanitizeModels(rawModels) {
  if (rawModels === undefined || rawModels === null) return []
  if (!Array.isArray(rawModels)) throw invalid('Models must be a list')
  if (rawModels.length > MAX_MODELS) throw invalid(`At most ${MAX_MODELS} models can be kept`)
  const models = rawModels.map(sanitizeModel)
  if (new Set(models.map(model => model.id)).size !== models.length) throw invalid('Two models have the same id')
  return models
}

function secretNameForProvider(id) {
  const suffix = String(id ?? '')
    .replace(/^hub-/, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
  return `PROVIDER_HUB_${(suffix || 'PROVIDER').slice(0, 38)}_KEY`
}

function routeIdBase(presetId) {
  const raw = presetId ? `hub-${presetId}` : 'hub-custom'
  const sanitized = raw.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '')
  return (sanitized.startsWith('hub-') ? sanitized : `hub-${sanitized}`).slice(0, 40).replace(/-+$/g, '')
}

function isOfficialEndpoint(entry) {
  const catalog = hubCatalogEntry(entry.presetId)
  if (!catalog) return false
  const expected = catalog.protocols?.[entry.protocol] ?? catalog.protocols?.[catalog.defaultProtocol]
  if (typeof expected !== 'string' || expected === '') return false
  try {
    return new URL(expected).origin === new URL(entry.baseURL).origin
  } catch {
    return false
  }
}

function sanitizeStoredEntry(raw) {
  if (!isRecord(raw)) return undefined
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  if (!ROUTE_ID.test(id) || !id.startsWith(PROVIDER_HUB_PROVIDER_PREFIX)) return undefined
  const presetId = typeof raw.presetId === 'string' && hubCatalogEntry(raw.presetId) ? raw.presetId : undefined
  const protocol = typeof raw.protocol === 'string' && PROTOCOLS.includes(raw.protocol) ? raw.protocol : undefined
  if (!protocol) return undefined
  let baseURL
  try { baseURL = checkEndpoint(raw.baseURL) } catch { return undefined }
  let name
  try { name = cleanName(raw.name, presetId ? hubCatalogEntry(presetId).name : id) } catch { return undefined }
  let models
  try { models = sanitizeModels(raw.models) } catch { return undefined }
  const billing = BILLING.has(raw.billing) ? raw.billing : 'api'
  const kind = raw.kind === 'subscription' || billing !== 'api' ? 'subscription' : 'api'
  const requireKey = typeof raw.requireKey === 'boolean' ? raw.requireKey : Boolean(presetId)
  return {
    id,
    name,
    ...(presetId ? { presetId } : {}),
    kind,
    billing,
    protocol,
    baseURL,
    models,
    requireKey,
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : 0,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
  }
}

function sanitizeStored(raw) {
  const entries = Array.isArray(raw?.providers) ? raw.providers : []
  const seen = new Set()
  const providers = []
  for (const item of entries) {
    if (providers.length >= MAX_PROVIDERS) break
    const entry = sanitizeStoredEntry(item)
    if (!entry || seen.has(entry.id)) continue
    seen.add(entry.id)
    providers.push(entry)
  }
  return { version: META_VERSION, providers }
}

function normalizeDiscovered(raw) {
  const rows = Array.isArray(raw) ? raw : Array.isArray(raw?.models) ? raw.models : []
  const out = []
  const seen = new Set()
  for (const row of rows) {
    if (out.length >= MAX_MODELS) break
    const id = typeof row === 'string' ? row.trim() : typeof row?.id === 'string' ? row.id.trim() : ''
    if (id === '' || seen.has(id)) continue
    try {
      const model = sanitizeModel({
        ...(isRecord(row) ? row : { id }),
        id,
        input: Array.isArray(row?.inputModalities) && row.inputModalities.length > 0 ? row.inputModalities : row?.input,
      })
      seen.add(model.id)
      out.push(model)
    } catch {
      // Ignore malformed rows from an upstream listing instead of failing the whole refresh.
    }
  }
  return out
}

export function install(rt, { fetchImpl } = {}) {
  const cfg = rt.config?.providerHub ?? {}
  const metaPath = join(rt.home, PROVIDER_HUB_META_FILE)
  let meta
  let disposed = false
  let relay = null
  let relayInfo = null
  let syncError = null
  let mutationQueue = Promise.resolve()
  const fetchFn = fetchImpl ?? cfg.fetch

  const logger = rt.ctx?.logger
  const isReadOnly = () => rt.readOnly?.() !== undefined
  const readOnlyError = () => Object.assign(new Error(rt.readOnly()), { code: 'bot/read-only' })
  const assertWritable = () => {
    if (isReadOnly()) throw readOnlyError()
  }
  const leaseAware = () => typeof rt.teamWriteLease === 'function' && typeof rt.assertTeamWriteLease === 'function'
  const serialize = (task) => {
    const next = mutationQueue.then(task, task)
    mutationQueue = next.catch(() => {})
    return next
  }

  function readMetaFromDisk() {
    try {
      return sanitizeStored(JSON.parse(readFileSync(metaPath, 'utf8')))
    } catch {
      return sanitizeStored({})
    }
  }

  function readMeta() {
    if (isReadOnly()) return readMetaFromDisk()
    if (meta !== undefined) return meta
    meta = readMetaFromDisk()
    return meta
  }

  function writeMeta(nextMeta) {
    if (isReadOnly()) throw readOnlyError()
    const useLease = leaseAware()
    const lease = useLease ? rt.teamWriteLease() : undefined
    if (useLease) rt.assertTeamWriteLease(lease, PROVIDER_HUB_META_FILE)
    const clean = sanitizeStored(nextMeta)
    mkdirSync(rt.home, { recursive: true })
    const temp = `${metaPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    try {
      writeFileFlushedSync(temp, `${JSON.stringify(clean, null, 2)}\n`, { mode: 0o600 })
      chmodSync(temp, 0o600)
      if (useLease) rt.assertTeamWriteLease(lease, PROVIDER_HUB_META_FILE)
      replaceFileSync(temp, metaPath)
    } catch (error) {
      try { rmSync(temp, { force: true }) } catch {}
      throw error
    }
    try { syncDirSync(rt.home) } catch {}
    meta = clean
  }

  async function readSecret(name) {
    await rt.loadSecrets?.()
    return rt.secretValue?.(name)
  }

  async function writeSecret(name, value, purpose) {
    await rt.loadSecrets?.()
    await rt.secretEndpoint('secret-set', { name, value, purpose, scope: [] })
  }

  async function deleteSecret(name) {
    await rt.loadSecrets?.()
    if (rt.secretValue?.(name) !== undefined) {
      try {
        await rt.secretEndpoint('secret-delete', { name })
      } catch (error) {
        if (!/No such key/i.test(String(error?.message ?? ''))) throw error
      }
    }
  }

  const llmSection = settings => settings.describe({ redactSecrets: true }).find(item => item.ns === PI_AI)

  function buildProfile(entry, routeBaseURL) {
    const compat = hubRouteCompat(entry.presetId, entry.protocol, { official: isOfficialEndpoint(entry) })
    const models = entry.models.map((model) => {
      const modelCompat = hubModelCompat(entry.presetId, model.id, entry.protocol)
      return {
        id: model.id,
        ...(model.name ? { name: model.name } : {}),
        ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
        ...(model.maxTokens ? { maxTokens: model.maxTokens } : {}),
        ...(model.input?.length ? { input: [...model.input] } : {}),
        ...(model.reasoningEfforts !== undefined
          ? { reasoningEfforts: model.reasoningEfforts === false ? false : { ...model.reasoningEfforts } }
          : {}),
        ...(modelCompat ? { compat: modelCompat } : {}),
      }
    })
    return {
      displayName: entry.name,
      api: entry.protocol,
      baseURL: routeBaseURL,
      apiKeyEnv: PROVIDER_HUB_RELAY_KEY,
      models,
      ...(compat ? { compat } : {}),
    }
  }

  async function resolveRoute(routeId) {
    if (disposed) return undefined
    const entry = readMeta().providers.find(item => item.id === routeId)
    if (!entry || entry.models.length === 0) return undefined
    const apiKey = await readSecret(secretNameForProvider(entry.id))
    return {
      provider: {
        id: entry.id,
        protocol: entry.protocol,
        baseURL: entry.baseURL,
        requiredKey: entry.requireKey,
      },
      apiKey,
    }
  }

  async function ensureRelay() {
    if (disposed) throw new Error('Provider hub is closed.')
    if (relayInfo) return relayInfo
    const instance = relay ?? createProviderHubRelay({
      resolve: resolveRoute,
      fetchFn: fetchFn ?? globalThis.fetch,
      logger,
    })
    relay = instance
    try {
      const info = await instance.listen()
      if (disposed || relay !== instance) {
        await instance.close().catch(() => {})
        throw new Error('Provider hub is closed.')
      }
      relayInfo = info
      return info
    } catch (error) {
      if (relay === instance) relay = null
      throw error
    }
  }

  async function closeRelay() {
    const instance = relay
    relay = null
    relayInfo = null
    if (!instance) return
    await instance.close().catch(() => {})
  }

  async function syncLocked() {
    if (disposed || isReadOnly()) return
    const settings = serviceOf(rt.ctx, 'settings')
    const credentials = serviceOf(rt.ctx, 'credentials')
    if (!settings || !credentials) return
    const entries = readMeta().providers.filter(entry => entry.models.length > 0)
    try {
      const section = llmSection(settings)
      const userProviders = isRecord(section?.user?.providers) ? section.user.providers : {}
      const staleIds = Object.keys(userProviders)
        .filter(key => key.startsWith(PROVIDER_HUB_PROVIDER_PREFIX) && !entries.some(entry => entry.id === key))
      const ops = staleIds.map(id => ({ op: 'unset', path: ['providers', id] }))

      if (entries.length === 0) {
        if (ops.length > 0) {
          await settings.mutate(PI_AI, ops, llmSection(settings)?.revision)
          rt.dropCatalog?.()
        }
        try {
          const info = await credentials.describe(PROVIDER_HUB_RELAY_KEY)
          if (info?.configured === true && info.writable !== false) {
            await credentials.unset(PROVIDER_HUB_RELAY_KEY)
          }
        } catch {}
        await closeRelay()
        syncError = null
        return
      }

      let info
      try {
        info = await ensureRelay()
      } catch (error) {
        syncError = error?.message ?? 'Could not start the local provider relay.'
        logger?.warn?.('ds-bot: provider hub relay failed: %s', syncError)
        return
      }
      await credentials.set(PROVIDER_HUB_RELAY_KEY, info.secret)

      for (let attempt = 0; attempt < 3; attempt += 1) {
        const freshSection = llmSection(settings)
        const freshProviders = isRecord(freshSection?.user?.providers) ? freshSection.user.providers : {}
        const freshStale = Object.keys(freshProviders)
          .filter(key => key.startsWith(PROVIDER_HUB_PROVIDER_PREFIX) && !entries.some(entry => entry.id === key))
        const nextOps = freshStale.map(id => ({ op: 'unset', path: ['providers', id] }))
        for (const entry of entries) {
          const profile = buildProfile(entry, info.urlFor(entry.id))
          const stored = freshProviders[entry.id]
          if (JSON.stringify(stored) === JSON.stringify(profile)) continue
          nextOps.push({ op: 'set', path: ['providers', entry.id], value: profile })
        }
        if (nextOps.length === 0) break
        try {
          await settings.mutate(PI_AI, nextOps, freshSection?.revision)
          rt.dropCatalog?.()
          break
        } catch (err) {
          if (attempt === 2 || !/revision|conflict|stale/i.test(String(err?.message ?? err?.code ?? ''))) throw err
        }
      }
      syncError = null
    } catch (error) {
      syncError = error?.message ?? 'Could not sync provider routes.'
      logger?.warn?.('ds-bot: provider hub route sync failed: %s', syncError)
    }
  }

  function allocateRouteId(presetId, currentProviders) {
    let dshKeys = new Set()
    try {
      const settings = serviceOf(rt.ctx, 'settings')
      if (settings) {
        const section = llmSection(settings)
        const providers = isRecord(section?.value?.providers) ? section.value.providers : {}
        dshKeys = new Set(Object.keys(providers))
      }
    } catch {}
    const taken = new Set([...currentProviders.map(entry => entry.id), ...dshKeys])
    const base = routeIdBase(presetId)
    if (!taken.has(base) && ROUTE_ID.test(base)) return base
    for (let index = 2; index < 10_000; index += 1) {
      const candidate = `${base.slice(0, 35)}-${index}`
      if (!taken.has(candidate) && ROUTE_ID.test(candidate)) return candidate
    }
    throw invalid('Could not assign a provider route id')
  }

  async function view() {
    const info = readMeta()
    await rt.loadSecrets?.()
    const providers = info.providers.map((entry) => {
      const keyConfigured = rt.secretValue?.(secretNameForProvider(entry.id)) !== undefined
      return {
        ...entry,
        keyConfigured,
        active: entry.models.length > 0 && keyConfigured === true ? true : entry.models.length > 0 && !entry.requireKey,
      }
    })
    return {
      available: true,
      readOnly: isReadOnly(),
      empty: providers.length === 0,
      providers,
      catalog: HUB_CATALOG,
      oauthPlans: HUB_OAUTH_PLANS,
      protocols: PROTOCOLS,
      ...(syncError ? { syncError } : {}),
    }
  }

  async function save(body) {
    assertWritable()
    return serialize(async () => {
      const raw = isRecord(body) ? body : {}
      const current = readMeta()
      const existingId = typeof raw.id === 'string' ? raw.id.trim() : ''
      const existing = existingId !== '' ? current.providers.find(entry => entry.id === existingId) : undefined
      if (existingId !== '' && !existing) throw invalid('Provider not found')
      if (!existing && current.providers.length >= MAX_PROVIDERS) {
        throw invalid(`At most ${MAX_PROVIDERS} providers are allowed`)
      }

      const requestedPreset = raw.presetId === null || raw.presetId === '' ? undefined : raw.presetId
      const catalog = typeof requestedPreset === 'string'
        ? hubCatalogEntry(requestedPreset)
        : raw.presetId === undefined && existing?.presetId
          ? hubCatalogEntry(existing.presetId)
          : undefined
      if (typeof requestedPreset === 'string' && !catalog) throw invalid('Unknown provider preset')
      if (existing && requestedPreset !== undefined && requestedPreset !== existing.presetId) {
        throw invalid('A provider preset cannot be changed after creation')
      }

      const protocol = String(raw.protocol ?? existing?.protocol ?? catalog?.defaultProtocol ?? 'openai-completions').trim()
      if (!PROTOCOLS.includes(protocol)) throw invalid(`The protocol must be one of ${PROTOCOLS.join(', ')}`)
      const catalogProtocols = catalog ? Object.keys(catalog.protocols) : undefined
      if (catalogProtocols && !catalogProtocols.includes(protocol)) {
        throw invalid(`${catalog.name} does not support the ${protocol} protocol`)
      }
      const rawBaseURL = raw.baseURL !== undefined && String(raw.baseURL).trim() !== ''
        ? raw.baseURL
        : existing?.baseURL ?? catalog?.protocols?.[protocol] ?? catalog?.protocols?.[catalog?.defaultProtocol]
      const baseURL = checkEndpoint(rawBaseURL)
      const name = cleanName(raw.name ?? existing?.name ?? catalog?.name)
      const billing = BILLING.has(raw.billing)
        ? raw.billing
        : catalog?.billing ?? existing?.billing ?? 'api'
      const kind = raw.kind === 'subscription' || raw.kind === 'api'
        ? raw.kind
        : catalog?.kind ?? existing?.kind ?? (billing === 'api' ? 'api' : 'subscription')
      const rawModels = raw.models !== undefined ? raw.models : existing?.models ?? catalog?.models ?? []
      const models = sanitizeModels(rawModels)
      const presetId = existing?.presetId ?? catalog?.id
      const requireKey = typeof raw.requireKey === 'boolean'
        ? raw.requireKey
        : existing?.requireKey ?? Boolean(presetId)

      const typedKey = typeof raw.apiKey === 'string' && raw.apiKey.trim() !== '' ? checkKey(raw.apiKey) : undefined
      const removeKey = raw.removeKey === true
      const id = existing?.id ?? allocateRouteId(presetId, current.providers)
      const secretName = secretNameForProvider(id)
      const storedKey = (await readSecret(secretName)) !== undefined
      if (typedKey === undefined && !removeKey && requireKey && !storedKey) throw invalid('Enter the API key')

      const now = Date.now()
      const entry = {
        id,
        name,
        ...(presetId ? { presetId } : {}),
        kind,
        billing,
        protocol,
        baseURL,
        models,
        requireKey,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      }
      const nextMeta = {
        version: META_VERSION,
        providers: existing
          ? current.providers.map(item => (item.id === id ? entry : item))
          : [...current.providers, entry],
      }
      // Write secret before committing metadata so a vault error never leaves a dangling entry.
      if (typedKey !== undefined) {
        await writeSecret(secretName, typedKey, `Provider hub key for ${name}`)
      }
      try {
        writeMeta(nextMeta)
      } catch (err) {
        if (!existing && typedKey !== undefined) {
          await deleteSecret(secretName).catch(() => {})
        }
        throw err
      }
      if (typedKey === undefined && removeKey) {
        await deleteSecret(secretName)
      }
      await syncLocked()
      return view()
    })
  }

  async function remove(body) {
    assertWritable()
    return serialize(async () => {
      const raw = isRecord(body) ? body : {}
      const id = typeof raw.id === 'string' ? raw.id.trim() : ''
      const current = readMeta()
      const existing = current.providers.find(entry => entry.id === id)
      if (!existing) throw invalid('Provider not found')
      const nextMeta = {
        version: META_VERSION,
        providers: current.providers.filter(entry => entry.id !== id),
      }
      writeMeta(nextMeta)
      try {
        await deleteSecret(secretNameForProvider(id))
      } catch (error) {
        logger?.warn?.('ds-bot: provider hub key cleanup failed: %s', error?.message ?? 'error')
      }
      await syncLocked()
      return view()
    })
  }

  async function resolveDraft(body) {
    const raw = isRecord(body) ? body : {}
    const current = readMeta()
    const existingId = typeof raw.id === 'string' ? raw.id.trim() : ''
    const existing = existingId !== '' ? current.providers.find(entry => entry.id === existingId) : undefined
    if (existingId !== '' && !existing) throw invalid('Provider not found')
    const presetId = typeof raw.presetId === 'string' && raw.presetId.trim() !== ''
      ? raw.presetId.trim()
      : existing?.presetId
    const catalog = presetId ? hubCatalogEntry(presetId) : undefined
    if (presetId && !catalog) throw invalid('Unknown provider preset')
    const protocol = String(raw.protocol ?? existing?.protocol ?? catalog?.defaultProtocol ?? 'openai-completions').trim()
    if (!PROTOCOLS.includes(protocol)) throw invalid(`The protocol must be one of ${PROTOCOLS.join(', ')}`)
    const catalogProtocols = catalog ? Object.keys(catalog.protocols) : undefined
    if (catalogProtocols && !catalogProtocols.includes(protocol)) {
      throw invalid(`${catalog.name} does not support the ${protocol} protocol`)
    }
    const rawBaseURL = raw.baseURL !== undefined && String(raw.baseURL).trim() !== ''
      ? raw.baseURL
      : existing?.baseURL ?? catalog?.protocols?.[protocol] ?? catalog?.protocols?.[catalog?.defaultProtocol]
    const baseURL = checkEndpoint(rawBaseURL)
    const typedKey = typeof raw.apiKey === 'string' && raw.apiKey.trim() !== '' ? checkKey(raw.apiKey) : undefined
    let apiKey = typedKey
    if (apiKey === undefined && existing && raw.removeKey !== true) {
      const stored = await readSecret(secretNameForProvider(existing.id))
      if (stored !== undefined) {
        const changed = protocol !== existing.protocol || baseURL !== existing.baseURL
        if (changed) throw invalid('Save the endpoint changes first, or paste the API key to fetch models from this endpoint')
        apiKey = stored
      }
    }
    return { protocol, baseURL, apiKey, presetId, catalog, existing }
  }

  async function discoverModels(body) {
    const draft = await resolveDraft(body)
    const llm = rt.ctx?.llm
    if (typeof llm?.discoverModels !== 'function') throw invalid('Model discovery is not available')
    const timeoutSignal = AbortSignal.timeout(rt.config?.providerTestTimeoutMs ?? PROBE_TIMEOUT_MS)
    let discovered
    try {
      discovered = await llm.discoverModels(PI_AI, {
        baseURL: draft.baseURL,
        api: draft.protocol,
        ...(draft.apiKey !== undefined ? { apiKey: draft.apiKey } : {}),
      }, timeoutSignal)
    } catch (error) {
      const status = statusFromError(error)
      throw Object.assign(new Error(sanitizeProbeError(error?.message ?? String(error), draft.apiKey)), {
        ...(error?.code ? { code: error.code } : {}),
        ...(status !== undefined ? { status } : {}),
      })
    }
    return { models: normalizeDiscovered(discovered) }
  }

  async function testProvider(body) {
    const raw = isRecord(body) ? body : {}
    const draft = await resolveDraft(raw)
    const modelId = typeof raw.model === 'string' && raw.model.trim() !== ''
      ? raw.model.trim()
      : Array.isArray(raw.models) && typeof raw.models[0]?.id === 'string'
        ? raw.models[0].id.trim()
        : draft.existing?.models?.[0]?.id ?? draft.catalog?.models?.[0]?.id ?? ''
    if (modelId === '') throw invalid('Choose a model to test')
    const timeoutSignal = AbortSignal.timeout(rt.config?.providerTestTimeoutMs ?? PROBE_TIMEOUT_MS)
    const result = await probeHttpModel({
      baseURL: draft.baseURL,
      api: draft.protocol,
      apiKey: draft.apiKey,
      model: modelId,
      signal: timeoutSignal,
      fetchImpl: fetchFn ?? globalThis.fetch,
    })
    return {
      ...result,
      ...(result.error ? { error: sanitizeProbeError(result.error, draft.apiKey) } : {}),
    }
  }

  async function endpoint(name, body) {
    switch (name) {
      case 'provider-hub':
        return view()
      case 'provider-hub-save':
        return save(body)
      case 'provider-hub-remove':
        return remove(body)
      case 'provider-hub-discover':
        return discoverModels(body)
      case 'provider-hub-test':
        return testProvider(body)
      default:
        throw invalid(`Unknown endpoint ${name}`)
    }
  }

  rt.ctx.effect(() => {
    disposed = false
    const scheduleSync = () => {
      void (async () => {
        try {
          await rt.load?.()
          if (disposed || isReadOnly()) return
          await serialize(async () => { await syncLocked() })
        } catch { /* keep boot non-fatal */ }
      })()
    }
    scheduleSync()
    if (typeof rt.ctx.inject === 'function') {
      rt.ctx.inject(['settings', 'credentials'], () => {
        if (!disposed) scheduleSync()
      })
    }
    return () => {
      disposed = true
      return closeRelay()
    }
  }, 'ds-bot: provider-hub')

  Object.assign(rt, {
    providerHubEndpoint: endpoint,
    providerHubStatus: view,
    ...(cfg.exposeInternals === true || fetchImpl !== undefined
      ? { providerHubInternals: { synchronize: syncLocked, view, readMeta, ensureRelay, buildProfile, secretNameForProvider } }
      : {}),
  })
}

export function providerHubRoutes(rt) {
  const forward = (name) => ({
    readOnly: name === 'provider-hub',
    handler: async ({ body }) => await rt.providerHubEndpoint(name, body),
  })
  return {
    'provider-hub': forward('provider-hub'),
    'provider-hub-save': forward('provider-hub-save'),
    'provider-hub-remove': forward('provider-hub-remove'),
    'provider-hub-discover': forward('provider-hub-discover'),
    'provider-hub-test': forward('provider-hub-test'),
  }
}

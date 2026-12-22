// Envisager (Wish Tree): standalone, opt-in demand-discovery module.
// Stores all state under `<home>/envisager/` so state.json stays untouched and
// upstream sync stays clean. Uses an independent auxiliary model configuration
// (never modifies the Main Bot's model or pollutes ordinary chat history).
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { ROOM_MAX_MEMBERS, ROOM_NAME_MAX } from './constants.js'
import { stableCacheKey } from './cache-key.js'
import { collectProjectContext, matchingExclusions, persistentMainBotId, resolveScope } from './envisager-context.js'
import {
  ENVISAGER_MODES,
  buildGrowPrompt,
  buildSynthesizePrompt,
  formatGoalBrief,
  formatPrototypePrompt,
  parseBubblesJson,
  parseSynthesisJson,
} from './envisager-prompt.js'
import { replaceFile, writeFileFlushed } from './files.js'
import { isLocalAgentRoute } from './local-agents/engines.js'
import { assembleLlmStream } from './models.js'
import { splitRef, stripReasoning, unquote } from './text.js'

const MODEL_TIMEOUT_MS = 120_000
const DEFAULT_MAX_TOKENS = 4_096
const RETRY_MAX_TOKENS = 8_192
const MAX_PROMPT_CHARS = 2_000
const MAX_NOTE_CHARS = 600
const MAX_EXCLUSION_LABEL = 160
const MAX_EXCLUSION_REASON = 300
const MAX_TREES = 200
const MAX_EXCLUSIONS = 300

const badRequest = (message, code = 'bot/invalid') => Object.assign(new Error(message), { code })
const notFound = (message, code = 'bot/not-found') => Object.assign(new Error(message), { code })
const clip = (text, max) => String(text ?? '').trim().slice(0, max)
const parentKeyOf = ids => [...new Set(ids)].sort().join('+')
const isPrivateBot = bot => bot?.private === true || Boolean(bot?.keptPrivate)

const makeId = prefix => `${prefix}-${randomUUID().replace(/-/g, '').slice(0, 12)}`

async function readJson(filePath, fallback) {
  try {
    const raw = await readFile(filePath, 'utf8')
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' ? parsed : fallback
  } catch {
    return fallback
  }
}

async function writeJsonAtomic(filePath, dirPath, value) {
  await mkdir(dirPath, { recursive: true })
  const tempPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  try {
    await writeFileFlushed(tempPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
    await replaceFile(tempPath, filePath)
  } catch (error) {
    await unlink(tempPath).catch(() => {})
    throw error
  }
}

function summarizeTree(tree) {
  const nodes = Object.values(tree.nodes ?? {})
  const maxDepth = nodes.reduce((acc, node) => Math.max(acc, Number(node?.depth) || 0), 0)
  const savedNodes = nodes.filter(node => node?.saved === true && node.id !== tree.rootId).map(node => ({
    id: node.id,
    title: node.title,
    summary: node.summary,
    depth: node.depth,
  }))
  return {
    id: tree.id,
    title: tree.title,
    mode: tree.mode,
    scope: tree.scope,
    saved: tree.saved === true,
    status: tree.dispatch?.mode === 'goal' ? 'implemented' : (tree.dispatch?.mode === 'prototype' ? 'prototyped' : (tree.synthesis ? 'synthesized' : 'exploring')),
    dispatch: tree.dispatch ?? null,
    nodeCount: Math.max(0, nodes.length - 1),
    maxDepth,
    savedNodeCount: savedNodes.length,
    savedNodes,
    createdAt: tree.createdAt,
    updatedAt: tree.updatedAt,
  }
}

function cleanSynthesisInput(input, fallbackTitle = 'New Wish') {
  if (input === null || typeof input !== 'object') throw badRequest('Invalid synthesis payload')
  const cleanList = (arr, maxItems = 20) => {
    if (!Array.isArray(arr)) return []
    const out = []
    const seen = new Set()
    for (const item of arr) {
      const text = clip(String(item ?? '').replace(/\s+/g, ' '), 240)
      if (!text || seen.has(text)) continue
      seen.add(text)
      out.push(text)
      if (out.length >= maxItems) break
    }
    return out
  }
  const title = clip(input.title || fallbackTitle, 80) || 'New Wish'
  const wish = clip(input.wish ?? '', 600)
  const experience = clip(input.experience ?? '', 1_200)
  if (!wish && !experience) throw badRequest('Write a wish or experience description first')
  return {
    title,
    wish: wish || experience,
    experience: experience || wish,
    scope: cleanList(input.scope, 10),
    excluded: cleanList(input.excluded, 24),
    acceptance: cleanList(input.acceptance, 10),
  }
}

function uniqueRoomName(rt, desired) {
  const base = unquote(String(desired ?? '')).replace(/\s+/g, ' ').trim() || 'Wish Project'
  const isTaken = name => (typeof rt.findRooms === 'function' ? rt.findRooms(name).length > 0 : Object.values(rt.state?.rooms ?? {}).some(r => String(r?.name ?? '').toLowerCase() === name.toLowerCase()))
  const clean = base.slice(0, ROOM_NAME_MAX)
  if (!isTaken(clean)) return clean
  for (let i = 2; i <= 99; i += 1) {
    const suffix = ` (${i})`
    const candidate = `${base.slice(0, Math.max(1, ROOM_NAME_MAX - suffix.length)).trimEnd()}${suffix}`
    if (!isTaken(candidate)) return candidate
  }
  const suffix = ` (${Date.now().toString(36).slice(-4)})`
  return `${base.slice(0, Math.max(1, ROOM_NAME_MAX - suffix.length)).trimEnd()}${suffix}`
}

function uniqueTempBotName(rt, desired = 'Wish Builder') {
  const base = String(desired).replace(/\s+/g, ' ').trim().slice(0, 32) || 'Wish Builder'
  const existing = new Set(Object.values(rt.state?.bots ?? {}).map(bot => String(bot?.name ?? '').toLowerCase()))
  if (!existing.has(base.toLowerCase())) return base
  for (let i = 2; i <= 99; i += 1) {
    const candidate = `${base} ${i}`
    if (!existing.has(candidate.toLowerCase())) return candidate
  }
  return `${base} ${randomUUID().slice(0, 4)}`
}

function pathToNode(tree, nodeId) {
  if (!tree?.nodes || !nodeId || !tree.nodes[nodeId]) return []
  const visited = new Set()
  const ordered = []
  const walk = (id) => {
    if (!id || visited.has(id)) return
    const node = tree.nodes[id]
    if (!node) return
    visited.add(id)
    if (Array.isArray(node.parentIds) && node.parentIds.length > 0) {
      walk(node.parentIds[0])
    }
    if (id !== tree.rootId) ordered.push(node)
  }
  walk(nodeId)
  return ordered
}

export function envisagerRoutes(rt) {
  const requireReady = async () => { await rt.load() }
  return {
    'envisager-state': {
      readOnly: true,
      handler: async () => {
        await requireReady()
        return rt.envisagerState()
      },
    },
    'envisager-tree': {
      readOnly: true,
      handler: async ({ body }) => {
        await requireReady()
        return rt.envisagerGetTree(String(body.treeId ?? ''))
      },
    },
    'envisager-config': {
      readOnly: false,
      handler: async ({ body }) => {
        await requireReady()
        return rt.envisagerSetConfig({ modelRef: body.modelRef })
      },
    },
    'envisager-start': {
      readOnly: false,
      handler: async ({ body }) => {
        await requireReady()
        return rt.envisagerStart({
          mode: body.mode,
          scope: body.scope,
          prompt: body.prompt,
          language: body.language,
        })
      },
    },
    'envisager-grow': {
      readOnly: false,
      handler: async ({ body }) => {
        await requireReady()
        return rt.envisagerGrow({
          treeId: String(body.treeId ?? ''),
          parentIds: Array.isArray(body.parentIds) ? body.parentIds.map(String) : [],
          userNote: body.userNote,
          language: body.language,
        })
      },
    },
    'envisager-reroll': {
      readOnly: false,
      handler: async ({ body }) => {
        await requireReady()
        return rt.envisagerReroll({
          treeId: String(body.treeId ?? ''),
          parentIds: Array.isArray(body.parentIds) ? body.parentIds.map(String) : [],
          userNote: body.userNote,
          language: body.language,
        })
      },
    },
    'envisager-exclude': {
      readOnly: false,
      handler: async ({ body }) => {
        await requireReady()
        return rt.envisagerExclude({
          treeId: typeof body.treeId === 'string' && body.treeId ? body.treeId : undefined,
          nodeId: typeof body.nodeId === 'string' && body.nodeId ? body.nodeId : undefined,
          scopeKey: typeof body.scopeKey === 'string' && body.scopeKey ? body.scopeKey : undefined,
          label: body.label,
          reason: body.reason,
        })
      },
    },
    'envisager-unexclude': {
      readOnly: false,
      handler: async ({ body }) => {
        await requireReady()
        return rt.envisagerUnexclude(String(body.id ?? ''))
      },
    },
    'envisager-save': {
      readOnly: false,
      handler: async ({ body }) => {
        await requireReady()
        return rt.envisagerToggleSave({
          treeId: String(body.treeId ?? ''),
          nodeId: typeof body.nodeId === 'string' && body.nodeId ? body.nodeId : undefined,
        })
      },
    },
    'envisager-synthesize': {
      readOnly: false,
      handler: async ({ body }) => {
        await requireReady()
        return rt.envisagerSynthesize({
          treeId: String(body.treeId ?? ''),
          nodeId: typeof body.nodeId === 'string' && body.nodeId ? body.nodeId : undefined,
          userNote: body.userNote,
          language: body.language,
        })
      },
    },
    'envisager-update-synthesis': {
      readOnly: false,
      handler: async ({ body }) => {
        await requireReady()
        return rt.envisagerUpdateSynthesis({
          treeId: String(body.treeId ?? ''),
          synthesis: body.synthesis,
        })
      },
    },
    'envisager-dispatch': {
      readOnly: false,
      handler: async ({ body }) => {
        await requireReady()
        return rt.envisagerDispatch({
          treeId: String(body.treeId ?? ''),
          mode: body.mode === 'prototype' ? 'prototype' : 'goal',
          synthesis: body.synthesis,
          targetBotId: typeof body.targetBotId === 'string' && body.targetBotId ? body.targetBotId : undefined,
          memberIds: Array.isArray(body.memberIds) ? body.memberIds.map(String) : undefined,
        })
      },
    },
    'envisager-delete': {
      readOnly: false,
      handler: async ({ body }) => {
        await requireReady()
        return rt.envisagerDeleteTree(String(body.treeId ?? ''))
      },
    },
  }
}

export function install(rt) {
  const { ctx } = rt
  const rootDir = join(rt.home, 'envisager')
  const treesDir = join(rootDir, 'trees')
  const configPath = join(rootDir, 'config.json')
  const indexPath = join(rootDir, 'index.json')
  const exclusionsPath = join(rootDir, 'exclusions.json')

  // Serialize disk writes so concurrent UI actions cannot clobber index/exclusions.
  let writeChain = Promise.resolve()
  const serialized = (fn) => {
    const next = writeChain.then(fn, fn)
    writeChain = next.catch(() => {})
    return next
  }

  const readConfig = async () => {
    const data = await readJson(configPath, {})
    return typeof data.modelRef === 'string' && data.modelRef.trim() !== '' ? { modelRef: data.modelRef.trim() } : {}
  }
  const writeConfig = config => writeJsonAtomic(configPath, rootDir, config)

  const readIndex = async () => {
    const data = await readJson(indexPath, { trees: [], updatedAt: 0 })
    return {
      trees: Array.isArray(data.trees) ? data.trees : [],
      updatedAt: Number.isFinite(data.updatedAt) ? data.updatedAt : 0,
    }
  }
  const writeIndex = index => writeJsonAtomic(indexPath, rootDir, index)

  const readExclusions = async () => {
    if (typeof rt.wikiNegativeList === 'function') return rt.wikiNegativeList()
    const data = await readJson(exclusionsPath, { items: [] })
    return Array.isArray(data.items) ? data.items : []
  }
  const writeExclusions = items => writeJsonAtomic(exclusionsPath, rootDir, { items: items.slice(-MAX_EXCLUSIONS) })

  const treePathOf = (treeId) => {
    const safe = String(treeId ?? '').trim()
    if (!/^wish-[a-z0-9]{6,24}$/i.test(safe)) throw badRequest('Invalid wish tree ID')
    return join(treesDir, `${safe}.json`)
  }
  const readTree = async (treeId) => {
    const data = await readJson(treePathOf(treeId), null)
    if (!data || !data.id || !data.nodes) throw notFound('Wish tree not found')
    return data
  }
  const writeTreeAndIndex = async (tree) => {
    await writeJsonAtomic(treePathOf(tree.id), treesDir, tree)
    const index = await readIndex()
    const summary = summarizeTree(tree)
    const filtered = index.trees.filter(entry => entry?.id !== tree.id)
    filtered.unshift(summary)
    await writeIndex({ trees: filtered.slice(0, MAX_TREES), updatedAt: Date.now() })
    return summary
  }

  function isValidAuxRef(ref) {
    if (typeof ref !== 'string' || ref.trim() === '') return false
    const { provider, model } = splitRef(ref.trim())
    if (!provider || !model) return false
    if (isLocalAgentRoute(provider)) return false
    return true
  }

  async function resolveModelRef(explicitRef) {
    if (isValidAuxRef(explicitRef)) return explicitRef.trim()

    const config = await readConfig()
    if (isValidAuxRef(config.modelRef)) return config.modelRef

    const prefDefault = rt.state?.prefs?.defaultBotModel
    if (isValidAuxRef(prefDefault)) return prefDefault

    const mainId = persistentMainBotId(rt)
    const mainModel = mainId ? rt.state?.bots?.[mainId]?.model : undefined
    if (isValidAuxRef(mainModel)) return mainModel

    if (typeof rt.defaultRef === 'function') {
      const def = rt.defaultRef()
      if (isValidAuxRef(def)) return def
    }

    const catalog = typeof rt.catalog === 'function' ? await rt.catalog().catch(() => []) : []
    for (const entry of catalog) {
      const ref = entry?.ref ?? (entry?.provider && entry?.id ? `${entry.provider}/${entry.id}` : undefined)
      if (isValidAuxRef(ref)) return ref
    }

    throw badRequest('No available model for Envisager. Configure a provider model first.', 'bot/no-model')
  }

  async function oneShotText(route, system, user, cacheTag, signal) {
    const info = await ctx.llm?.resolveModelInfo?.(route.provider, route.model).catch(() => undefined)
    const efforts = info?.reasoning?.efforts ?? []
    const effort = efforts.some(entry => entry.id === 'off') ? 'off' : efforts.at(0)?.id
    const timeout = AbortSignal.timeout(MODEL_TIMEOUT_MS)
    const combinedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
    const cacheSessionId = stableCacheKey('envisager', cacheTag)
    const budgets = [DEFAULT_MAX_TOKENS, RETRY_MAX_TOKENS]
    let lastError
    for (let attempt = 0; attempt < budgets.length; attempt += 1) {
      const callOptions = {
        provider: route.provider,
        model: route.model,
        ...(cacheSessionId ? { sessionId: cacheSessionId } : {}),
        ...(effort ? { reasoningEffort: effort } : {}),
        system,
        messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
        maxTokens: budgets[attempt],
        signal: combinedSignal,
      }
      const assembler = await (rt.assembleLlm
        ? rt.assembleLlm(callOptions)
        : assembleLlmStream(ctx, callOptions, { backoff: rt.config?.llmRetryBackoff }))
      const finish = assembler?.finish
      if (finish?.kind === 'aborted') {
        throw new Error(`${route.provider}/${route.model} timed out after ${MODEL_TIMEOUT_MS / 1000}s`)
      }
      if (finish?.kind === 'error') {
        const failure = finish.failure
        const label = [failure?.code, failure?.status].filter(Boolean).join(' ')
        lastError = new Error(`Model error${label ? ` (${label})` : ''}: ${failure?.message ?? 'unknown error'}`)
        if (attempt === 0 && (failure?.code === 'EMPTY_RESPONSE' || failure?.status === 502)) continue
        throw lastError
      }
      const raw = (assembler.blocks?.() ?? [])
        .filter(block => block?.type === 'text' && typeof block.text === 'string')
        .map(block => block.text)
        .join('\n')
        .trim()
      if (finish?.kind === 'max-tokens' && attempt === 0) continue
      if (raw !== '') return raw
      lastError = new Error('Model returned an empty response')
    }
    throw lastError ?? new Error('Model call failed')
  }

  async function callAndParse({ system, user }, parseFn, cacheTag) {
    const modelRef = await resolveModelRef()
    const route = splitRef(modelRef)
    if (!route.provider || !route.model) throw badRequest('Invalid Envisager model route')

    const tryParse = (raw) => {
      const first = parseFn(raw)
      if (first.ok) return first
      const stripped = stripReasoning(raw).trim()
      if (stripped && stripped !== raw) {
        const second = parseFn(stripped)
        if (second.ok) return second
      }
      return first
    }

    const firstRaw = await oneShotText(route, system, user, cacheTag)
    const firstResult = tryParse(firstRaw)
    if (firstResult.ok) return { value: firstResult.value, modelRef }

    const retryUser = `${user}\n\nYour previous reply was invalid (${firstResult.error}). Respond with ONE valid JSON object matching the exact schema and nothing else.`
    const retryRaw = await oneShotText(route, system, retryUser, `${cacheTag}-retry`)
    const retryResult = tryParse(retryRaw)
    if (retryResult.ok) return { value: retryResult.value, modelRef }

    throw badRequest(`Envisager failed to parse model response: ${retryResult.error}`, 'bot/model-output')
  }

  function appendBatch(tree, parentIds, depth, bubbles, userNote) {
    const now = Date.now()
    const key = parentKeyOf(parentIds)
    const existingBatch = tree.batches?.[key]
    const seen = new Set(existingBatch?.seenTitles ?? [])
    for (const oldId of existingBatch?.nodeIds ?? []) {
      const oldNode = tree.nodes[oldId]
      if (oldNode?.title) seen.add(oldNode.title)
    }
    const newIds = []
    for (const bubble of bubbles) {
      const nodeId = makeId('n')
      tree.nodes[nodeId] = {
        id: nodeId,
        parentIds: [...parentIds],
        parentKey: key,
        depth,
        title: bubble.title,
        summary: bubble.summary,
        rationale: bubble.rationale,
        ready: bubble.ready === true,
        status: 'active',
        saved: false,
        createdAt: now,
      }
      newIds.push(nodeId)
      seen.add(bubble.title)
    }
    tree.batches = tree.batches ?? {}
    tree.batches[key] = {
      parentIds: [...parentIds],
      nodeIds: newIds,
      seenTitles: [...seen].slice(-80),
      rerollCount: existingBatch ? (existingBatch.rerollCount ?? 0) + 1 : 0,
      ...(userNote ? { userNote } : {}),
      updatedAt: now,
    }
    tree.updatedAt = now
    return newIds
  }

  function scopeOptions() {
    const bots = Object.values(rt.state?.bots ?? {})
      .filter(bot => bot && !isPrivateBot(bot))
      .map(bot => ({
        id: bot.id,
        name: bot.name,
        role: bot.role ?? '',
        workDir: bot.workDir ?? null,
        isMain: rt.isMain?.(bot.id) === true,
        isPersistent: rt.state?.persistentBotId === bot.id,
      }))
    const rooms = Object.values(rt.state?.rooms ?? {})
      .filter(Boolean)
      .map(room => ({
        id: room.id,
        name: room.name,
        workDir: room.workDir ?? null,
        memberCount: Array.isArray(room.members) ? room.members.length : 0,
      }))
    const projects = (rt.projectsList?.() ?? []).map(proj => ({
      id: proj.id,
      name: proj.name,
      rootDir: proj.rootDir,
      vision: proj.vision ?? '',
    }))
    return { projects, bots, rooms }
  }

  async function envisagerState() {
    const [config, index, exclusions] = await Promise.all([readConfig(), readIndex(), readExclusions()])
    let effectiveModelRef = null
    try { effectiveModelRef = await resolveModelRef() } catch { effectiveModelRef = null }
    const rawCatalog = typeof rt.cachedCatalog === 'function' ? rt.cachedCatalog() : []
    const catalog = Array.isArray(rawCatalog) && rawCatalog.length > 0
      ? rawCatalog
      : (typeof rt.catalog === 'function' ? await rt.catalog().catch(() => []) : [])
    const availableModels = (Array.isArray(catalog) ? catalog : [])
      .filter(entry => entry && !entry.needsKey && isValidAuxRef(entry.ref))
      .map(entry => ({
        ref: entry.ref,
        name: entry.name ?? entry.id ?? entry.ref,
        provider: entry.provider,
        providerName: entry.providerName ?? entry.provider,
      }))
    return {
      config,
      effectiveModelRef,
      availableModels,
      trees: index.trees,
      exclusions,
      scopes: scopeOptions(),
    }
  }

  async function envisagerSetConfig({ modelRef } = {}) {
    return serialized(async () => {
      if (modelRef === null || modelRef === undefined || String(modelRef).trim() === '') {
        await writeConfig({})
        let effectiveModelRef = null
        try { effectiveModelRef = await resolveModelRef() } catch { effectiveModelRef = null }
        return { config: {}, effectiveModelRef }
      }
      const next = String(modelRef).trim()
      if (!isValidAuxRef(next)) throw badRequest('Choose a valid model route (local CLI agents are not supported here)')
      await writeConfig({ modelRef: next })
      return { config: { modelRef: next }, effectiveModelRef: next }
    })
  }

  async function envisagerGetTree(treeId) {
    const tree = await readTree(treeId)
    return { tree, summary: summarizeTree(tree) }
  }

  async function envisagerStart({ mode = 'project', scope = { kind: 'blank' }, prompt = '', language } = {}) {
    const safeMode = ENVISAGER_MODES.includes(mode) ? mode : 'project'
    const resolvedScope = resolveScope(rt, scope)
    const initialPrompt = clip(prompt, MAX_PROMPT_CHARS)
    if ((safeMode === 'complaint' || safeMode === 'goal') && initialPrompt === '') {
      throw badRequest(safeMode === 'complaint' ? 'Write what is frustrating you first' : 'Write the goal you want to reach first')
    }
    const exclusions = await readExclusions()
    const matchedExclusions = matchingExclusions(exclusions, resolvedScope.scopeKey)
    const context = await collectProjectContext(rt, resolvedScope, exclusions)
    const treeId = makeId('wish')
    const now = Date.now()
    const rootTitle = initialPrompt
      ? clip(initialPrompt.split('\n')[0], 60)
      : (resolvedScope.kind === 'blank' ? 'Open Wish' : resolvedScope.label)

    const growPrompt = buildGrowPrompt({
      mode: safeMode,
      depth: 1,
      scope: resolvedScope,
      context,
      pathNodes: [],
      selectedNodes: [],
      userNote: '',
      exclusions: matchedExclusions,
      seenTitles: [],
      language,
      initialPrompt,
    })
    const { value: bubbles, modelRef } = await callAndParse(growPrompt, parseBubblesJson, `${treeId}:root`)

    const tree = {
      id: treeId,
      title: rootTitle,
      mode: safeMode,
      initialPrompt,
      scope: resolvedScope,
      modelRef,
      rootId: 'n0',
      activeNodeId: 'n0',
      saved: false,
      nodes: {
        n0: {
          id: 'n0',
          parentIds: [],
          parentKey: '',
          depth: 0,
          title: rootTitle,
          summary: initialPrompt,
          rationale: '',
          ready: false,
          status: 'active',
          saved: false,
          createdAt: now,
        },
      },
      batches: {},
      createdAt: now,
      updatedAt: now,
    }
    appendBatch(tree, ['n0'], 1, bubbles, '')

    const summary = await serialized(() => writeTreeAndIndex(tree))
    return { tree, summary }
  }

  async function growOrReroll({ treeId, parentIds, userNote = '', language }, { reroll = false } = {}) {
    const tree = await readTree(treeId)
    const uniqueParents = [...new Set((parentIds ?? []).filter(id => typeof id === 'string' && tree.nodes[id]))]
    if (uniqueParents.length === 0) throw badRequest('Select at least one node first')

    const selectedNodes = uniqueParents.map(id => tree.nodes[id])
    const maxParentDepth = selectedNodes.reduce((acc, node) => Math.max(acc, Number(node.depth) || 0), 0)
    const nextDepth = maxParentDepth + 1
    const key = parentKeyOf(uniqueParents)
    const existingBatch = tree.batches?.[key]

    const exclusions = await readExclusions()
    const matchedExclusions = matchingExclusions(exclusions, tree.scope?.scopeKey ?? 'global')
    const localExcluded = Object.values(tree.nodes)
      .filter(node => node?.status === 'excluded')
      .map(node => ({ label: node.title, reason: node.excludeReason }))
    const allExclusions = [...matchedExclusions, ...localExcluded]

    const seenTitles = new Set(existingBatch?.seenTitles ?? [])
    for (const node of Object.values(tree.nodes)) {
      if (node?.id !== tree.rootId && node?.parentKey === key) seenTitles.add(node.title)
    }
    if (reroll) {
      for (const oldId of existingBatch?.nodeIds ?? []) {
        if (tree.nodes[oldId]?.title) seenTitles.add(tree.nodes[oldId].title)
      }
    }

    const context = await collectProjectContext(rt, tree.scope, exclusions)
    const pathNodes = pathToNode(tree, uniqueParents[0])
    const note = clip(userNote, MAX_NOTE_CHARS)

    const growPrompt = buildGrowPrompt({
      mode: tree.mode,
      depth: nextDepth,
      scope: tree.scope,
      context,
      pathNodes,
      selectedNodes,
      userNote: note,
      exclusions: allExclusions,
      seenTitles: [...seenTitles],
      language,
      initialPrompt: tree.initialPrompt,
    })
    const { value: bubbles, modelRef } = await callAndParse(growPrompt, parseBubblesJson, `${tree.id}:${key}:${reroll ? 'reroll' : 'grow'}`)

    const updated = await serialized(async () => {
      const fresh = await readTree(tree.id)
      appendBatch(fresh, uniqueParents, nextDepth, bubbles, note)
      fresh.activeNodeId = uniqueParents[0]
      fresh.modelRef = modelRef
      // Update tree title lazily once user picks the first meaningful branch.
      if (fresh.title === fresh.scope?.label || fresh.title === 'Open Wish') {
        const picked = fresh.nodes[uniqueParents[0]]
        if (picked && picked.id !== fresh.rootId) fresh.title = picked.title
      }
      const summary = await writeTreeAndIndex(fresh)
      return { tree: fresh, summary }
    })
    return updated
  }

  const envisagerGrow = params => growOrReroll(params, { reroll: false })
  const envisagerReroll = params => growOrReroll(params, { reroll: true })

  async function envisagerExclude({ treeId, nodeId, scopeKey, label, reason } = {}) {
    return serialized(async () => {
      const exclusions = await readExclusions()
      let resolvedScopeKey = typeof scopeKey === 'string' && scopeKey.trim() ? scopeKey.trim() : 'global'
      let resolvedLabel = clip(label ?? '', MAX_EXCLUSION_LABEL)
      const cleanReason = clip(reason ?? '', MAX_EXCLUSION_REASON)
      let treeResult

      if (treeId && nodeId) {
        const tree = await readTree(treeId)
        const node = tree.nodes[nodeId]
        if (!node || node.id === tree.rootId) throw notFound('Wish node not found')
        resolvedScopeKey = tree.scope?.scopeKey ?? resolvedScopeKey
        if (!resolvedLabel) resolvedLabel = clip(node.title, MAX_EXCLUSION_LABEL)
        node.status = 'excluded'
        if (cleanReason) node.excludeReason = cleanReason
        tree.updatedAt = Date.now()
        const summary = await writeTreeAndIndex(tree)
        treeResult = { tree, summary }
      }

      if (!resolvedLabel) throw badRequest('Provide what to exclude')

      let entry
      let nextExclusions
      if (typeof rt.wikiNegativeAdd === 'function') {
        const res = await rt.wikiNegativeAdd({
          scopeKey: resolvedScopeKey,
          label: resolvedLabel,
          reason: cleanReason,
          source: 'envisager',
          treeId,
        })
        entry = res.item
        nextExclusions = res.items
      } else {
        const duplicate = exclusions.find(
          item => item.scopeKey === resolvedScopeKey && item.label.toLowerCase() === resolvedLabel.toLowerCase(),
        )
        entry = duplicate
        if (!entry) {
          entry = {
            id: makeId('excl'),
            scopeKey: resolvedScopeKey,
            label: resolvedLabel,
            ...(cleanReason ? { reason: cleanReason } : {}),
            ...(treeId ? { treeId } : {}),
            createdAt: Date.now(),
          }
          exclusions.push(entry)
          await writeExclusions(exclusions)
        } else if (cleanReason && entry.reason !== cleanReason) {
          entry.reason = cleanReason
          await writeExclusions(exclusions)
        }
        nextExclusions = exclusions
      }

      return { exclusion: entry, exclusions: nextExclusions, ...treeResult }
    })
  }

  async function envisagerUnexclude(id) {
    return serialized(async () => {
      const target = String(id ?? '').trim()
      if (!target) throw badRequest('Missing exclusion id')
      let removed
      let next
      if (typeof rt.wikiNegativeRemove === 'function') {
        const res = await rt.wikiNegativeRemove(target)
        removed = res.removed
        next = res.items
      } else {
        const exclusions = await readExclusions()
        removed = exclusions.find(item => item.id === target)
        next = exclusions.filter(item => item.id !== target)
        await writeExclusions(next)
      }
      if (removed?.treeId) {
        const tree = await readTree(removed.treeId).catch(() => null)
        if (tree) {
          let changed = false
          for (const node of Object.values(tree.nodes)) {
            if (node?.status === 'excluded' && node.title.toLowerCase() === removed.label.toLowerCase()) {
              node.status = node.saved ? 'saved' : 'active'
              delete node.excludeReason
              changed = true
            }
          }
          if (changed) {
            tree.updatedAt = Date.now()
            await writeTreeAndIndex(tree)
          }
        }
      }
      return { exclusions: next }
    })
  }

  async function envisagerToggleSave({ treeId, nodeId } = {}) {
    return serialized(async () => {
      const tree = await readTree(treeId)
      if (nodeId) {
        const node = tree.nodes[nodeId]
        if (!node || node.id === tree.rootId) throw notFound('Wish node not found')
        node.saved = !node.saved
        if (node.status !== 'excluded' && node.status !== 'implemented') {
          node.status = node.saved ? 'saved' : 'active'
        }
      } else {
        tree.saved = !tree.saved
      }
      tree.updatedAt = Date.now()
      const summary = await writeTreeAndIndex(tree)
      return { tree, summary }
    })
  }

  async function envisagerSynthesize({ treeId, nodeId, userNote = '', language } = {}) {
    const tree = await readTree(treeId)
    const targetId = nodeId && tree.nodes[nodeId] ? nodeId : tree.activeNodeId
    const pathNodes = pathToNode(tree, targetId)
    const exclusions = await readExclusions()
    const matchedExclusions = matchingExclusions(exclusions, tree.scope?.scopeKey ?? 'global')
    const localExcluded = Object.values(tree.nodes)
      .filter(node => node?.status === 'excluded')
      .map(node => ({ label: node.title, reason: node.excludeReason }))
    const combinedExclusions = [...matchedExclusions, ...localExcluded]
    const dedupedExclusions = []
    const seenLabels = new Set()
    for (const item of combinedExclusions) {
      const key = String(item?.label ?? '').toLowerCase()
      if (!key || seenLabels.has(key)) continue
      seenLabels.add(key)
      dedupedExclusions.push(item)
    }

    const prompt = buildSynthesizePrompt({
      tree,
      pathNodes,
      exclusions: dedupedExclusions,
      userNote: clip(userNote, MAX_NOTE_CHARS),
      language,
    })
    const { value: spec, modelRef } = await callAndParse(
      prompt,
      raw => parseSynthesisJson(raw, pathNodes.at(-1)?.title || tree.title),
      `${tree.id}:synth:${targetId}`,
    )

    // Ensure every explicit exclusion is preserved even if the model omitted one.
    const specExcluded = [...spec.excluded]
    const specExcludedLower = new Set(specExcluded.map(item => item.toLowerCase()))
    for (const item of dedupedExclusions) {
      const text = item.reason ? `${item.label} (${item.reason})` : item.label
      if (!specExcludedLower.has(item.label.toLowerCase()) && !specExcludedLower.has(text.toLowerCase())) {
        specExcluded.push(text)
        specExcludedLower.add(text.toLowerCase())
      }
    }
    const finalSpec = { ...spec, excluded: specExcluded }

    return serialized(async () => {
      const fresh = await readTree(tree.id)
      fresh.synthesis = finalSpec
      fresh.synthesisNodeId = targetId
      fresh.activeNodeId = targetId
      fresh.modelRef = modelRef
      fresh.title = finalSpec.title
      fresh.updatedAt = Date.now()
      const summary = await writeTreeAndIndex(fresh)
      return { tree: fresh, summary, synthesis: finalSpec }
    })
  }

  async function envisagerUpdateSynthesis({ treeId, synthesis } = {}) {
    return serialized(async () => {
      const tree = await readTree(treeId)
      const cleaned = cleanSynthesisInput(synthesis, tree.title)
      tree.synthesis = cleaned
      tree.title = cleaned.title
      tree.updatedAt = Date.now()
      const summary = await writeTreeAndIndex(tree)
      return { tree, summary, synthesis: cleaned }
    })
  }

  async function envisagerDispatch({ treeId, mode = 'goal', synthesis, targetBotId, memberIds } = {}) {
    const tree = await readTree(treeId)
    const spec = synthesis ? cleanSynthesisInput(synthesis, tree.title) : tree.synthesis
    if (!spec) throw badRequest('Synthesize the wish before dispatching it')

    const adminId = persistentMainBotId(rt)
    if (!adminId) throw badRequest('No non-private Main Bot found to lead this wish')

    if (mode === 'prototype') {
      const candidateId = targetBotId && rt.state?.bots?.[targetBotId] && !isPrivateBot(rt.state.bots[targetBotId])
        ? targetBotId
        : (tree.scope?.botId && rt.state?.bots?.[tree.scope.botId] && !isPrivateBot(rt.state.bots[tree.scope.botId])
            ? tree.scope.botId
            : adminId)
      const text = formatPrototypePrompt(spec, tree)
      if (typeof rt.sendUser !== 'function') throw badRequest('Sending messages is unavailable on this host')
      await rt.sendUser({
        sessionId: candidateId,
        requestId: randomUUID(),
        mode: 'queue',
        content: [{ type: 'text', text }],
      })

      const result = await serialized(async () => {
        const fresh = await readTree(tree.id)
        fresh.synthesis = spec
        fresh.title = spec.title
        fresh.dispatch = { mode: 'prototype', botId: candidateId, at: Date.now() }
        fresh.updatedAt = Date.now()
        const summary = await writeTreeAndIndex(fresh)
        return { tree: fresh, summary }
      })
      return { mode: 'prototype', botId: candidateId, ...result }
    }

    // mode === 'goal': DS Bot requires >= 2 non-private Bots per group chat.
    const bots = rt.state?.bots ?? {}
    const isUsableMember = id => typeof id === 'string' && bots[id] !== undefined && !isPrivateBot(bots[id]) && bots[id].ephemeral?.outsider !== true
    const members = [adminId]
    const addMember = (id) => {
      if (isUsableMember(id) && !members.includes(id) && members.length < ROOM_MAX_MEMBERS) {
        members.push(id)
      }
    }

    if (Array.isArray(memberIds) && memberIds.length > 0) {
      for (const id of memberIds) addMember(id)
    } else if (tree.scope?.kind === 'room' && tree.scope.roomId) {
      const sourceRoom = rt.state?.rooms?.[tree.scope.roomId]
      for (const id of sourceRoom?.members ?? []) addMember(id)
    } else if (tree.scope?.kind === 'bot' && tree.scope.botId) {
      addMember(tree.scope.botId)
    }

    if (members.length < 2) {
      for (const bot of Object.values(bots)) {
        if (isUsableMember(bot?.id) && !bot.ephemeral) addMember(bot.id)
        if (members.length >= 2) break
      }
    }

    let recruitedBotId
    if (members.length < 2) {
      if (typeof rt.createBot !== 'function') {
        throw badRequest('A group chat requires at least two non-private Bots')
      }
      const helperModel = await resolveModelRef().catch(() => undefined)
      const helperName = uniqueTempBotName(rt, 'Wish Builder')
      const created = await rt.createBot({
        name: helperName,
        role: 'Temporary executor recruited for this wish',
        ...(helperModel ? { model: helperModel } : {}),
        ...(tree.scope?.workDir ? { workDir: tree.scope.workDir } : {}),
        ephemeral: { role: 'executor', recycleOnComplete: true, createdFor: spec.title },
      })
      recruitedBotId = created?.id
      if (recruitedBotId) members.push(recruitedBotId)
    }

    if (members.length < 2) throw badRequest('Could not gather two Bots for the project group')

    const roomName = uniqueRoomName(rt, spec.title)
    const room = await rt.createRoom({
      members,
      admin: adminId,
      name: roomName,
      ephemeral: { source: 'envisager', treeId: tree.id, archiveOnComplete: true },
    })
    if (recruitedBotId && typeof rt.updateBot === 'function') {
      await rt.updateBot(recruitedBotId, {
        ephemeral: { roomId: room.id, role: 'executor', recycleOnComplete: true, createdFor: spec.title },
      }).catch(() => {})
    }
    if (tree.scope?.workDir) {
      await rt.updateRoom(room.id, { workDir: tree.scope.workDir })
    }
    const brief = formatGoalBrief(spec, tree)
    const draftRes = await rt.goalDraft(room.id, brief)
    if (draftRes?.error) {
      throw badRequest(draftRes.error, draftRes.code ?? 'bot/invalid')
    }

    const result = await serialized(async () => {
      const fresh = await readTree(tree.id)
      fresh.synthesis = spec
      fresh.title = spec.title
      fresh.dispatch = {
        mode: 'goal',
        roomId: room.id,
        roomName: room.name,
        ...(recruitedBotId ? { recruitedBotId } : {}),
        at: Date.now(),
      }
      if (fresh.synthesisNodeId && fresh.nodes[fresh.synthesisNodeId]) {
        fresh.nodes[fresh.synthesisNodeId].status = 'implemented'
      }
      fresh.updatedAt = Date.now()
      const summary = await writeTreeAndIndex(fresh)
      return { tree: fresh, summary }
    })

    return {
      mode: 'goal',
      roomId: room.id,
      room,
      ...(recruitedBotId ? { recruitedBotId } : {}),
      ...result,
    }
  }

  async function envisagerDeleteTree(treeId) {
    return serialized(async () => {
      const filePath = treePathOf(treeId)
      await unlink(filePath).catch(() => {})
      const index = await readIndex()
      const trees = index.trees.filter(entry => entry?.id !== treeId)
      await writeIndex({ trees, updatedAt: Date.now() })
      return { deleted: treeId, trees }
    })
  }

  Object.assign(rt, {
    envisagerState,
    envisagerSetConfig,
    envisagerGetTree,
    envisagerStart,
    envisagerGrow,
    envisagerReroll,
    envisagerExclude,
    envisagerUnexclude,
    envisagerToggleSave,
    envisagerSynthesize,
    envisagerUpdateSynthesis,
    envisagerDispatch,
    envisagerDeleteTree,
  })
}

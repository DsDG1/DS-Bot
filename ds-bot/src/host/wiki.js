// Centralized Living Wiki & Unified Negative Memory stored strictly under <home>/wiki/.
// Never writes files inside any project's source repository.
// Exposes a synchronous, session-frozen `wikiPromptBlock(sessionId)` so prompt.js
// keeps byte-stable LLM prefix caching while strictly skipping private Bots.
import { execFile as execFileCb } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createProjectHarnessTools, runDeepHarness } from './deep-harness.js'
import { localRetentionPolicy } from './local-retention.js'
import {
  clipText,
  createWriteQueue,
  isPrivateBot,
  parseJsonObject,
  readJson,
  readJsonSync,
  writeJsonAtomic,
  writeTextAtomic,
} from './local-store.js'
import {
  detectOpenWikiCli,
  detectRepoOpenWikiSignals,
  discoverGlobalOpenWiki,
  discoverOpenWiki,
  openWikiPromptBlock,
  readOpenWikiDigest,
  readOpenWikiPage,
  readOpenWikiPageFromDir,
  searchOpenWiki,
  writeOkfPages,
} from './openwiki.js'
import { splitRef, stripReasoning } from './text.js'

const execFile = promisify(execFileCb)
const TOOL_OUTPUT = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] }

export const WIKI_DOC_KEYS = Object.freeze(['vision', 'architecture', 'decisions', 'known-issues'])
const DOC_LABELS = {
  vision: 'Vision',
  architecture: 'Architecture',
  decisions: 'Decisions',
  'known-issues': 'Known issues',
}

const MAX_DOC_BYTES = 128_000
const MAX_NEGATIVE = 400
const MAX_PROPOSALS = 200
const MAX_JOURNAL_READ = 200
const MAX_BLOCK_CHARS = 3_500
const MAX_PERSONAL_PROMPT = 700
const MAX_PROJECT_PROMPT = 1_800
const MAX_NEGATIVE_PROMPT = 800
const MAX_EXCLUSION_LABEL = 160
const MAX_EXCLUSION_REASON = 300
const MAX_FROZEN_BLOCKS = 500

const badRequest = (message, code = 'bot/invalid') => Object.assign(new Error(message), { code })
const notFound = (message, code = 'bot/not-found') => Object.assign(new Error(message), { code })
const clip = (text, max) => {
  const s = String(text ?? '').trim()
  if (s.length <= max) return s
  return `${s.slice(0, Math.max(0, max - 1)).trimEnd()}…`
}
const makeId = prefix => `${prefix}-${randomUUID().replace(/-/g, '').slice(0, 12)}`

function assertValidProjectId(projectId) {
  const safe = String(projectId ?? '').trim()
  // Accept both DSH workspace UUIDs and legacy local `proj-*` ids; only safe path
  // segments are allowed because the id names a folder under <home>/wiki/projects.
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{3,63}$/.test(safe)) throw badRequest('Invalid project ID')
  return safe
}

function assertValidDocKey(docKey) {
  const safe = String(docKey ?? '').trim()
  if (!WIKI_DOC_KEYS.includes(safe)) throw badRequest(`Invalid wiki doc key: ${safe}`)
  return safe
}

function readTextSync(filePath) {
  try {
    return readFileSync(filePath, 'utf8')
  } catch {
    return ''
  }
}

export function wikiRoutes(rt) {
  const requireReady = async () => {
    await rt.load()
    await rt.projectsReady?.()
  }
  return {
    'wiki-state': {
      readOnly: true,
      handler: async ({ body }) => {
        await requireReady()
        return rt.wikiState({ projectId: typeof body.projectId === 'string' && body.projectId ? body.projectId : undefined })
      },
    },
    'wiki-read': {
      readOnly: true,
      handler: async ({ body }) => {
        await requireReady()
        const rawScope = String(body.scope ?? '')
        const scope = rawScope === 'project' || rawScope === 'openwiki' || rawScope === 'openwiki-personal'
          ? rawScope
          : 'personal'
        return rt.wikiReadDoc({
          scope,
          projectId: typeof body.projectId === 'string' && body.projectId ? body.projectId : undefined,
          docKey: typeof body.docKey === 'string' ? body.docKey : undefined,
        })
      },
    },
    'wiki-search': {
      readOnly: true,
      handler: async ({ body }) => {
        await requireReady()
        return rt.wikiSearch({
          query: String(body.query ?? ''),
          projectId: typeof body.projectId === 'string' && body.projectId ? body.projectId : undefined,
        })
      },
    },
    'wiki-journal': {
      readOnly: true,
      handler: async ({ body }) => {
        await requireReady()
        return rt.wikiJournal({
          projectId: typeof body.projectId === 'string' && body.projectId ? body.projectId : undefined,
          limit: Number.isInteger(body.limit) && body.limit > 0 ? Math.min(body.limit, MAX_JOURNAL_READ) : 50,
        })
      },
    },
    'wiki-write': {
      readOnly: false,
      handler: async ({ body }) => {
        await requireReady()
        return rt.wikiWriteDoc({
          scope: body.scope === 'project' ? 'project' : 'personal',
          projectId: typeof body.projectId === 'string' && body.projectId ? body.projectId : undefined,
          docKey: typeof body.docKey === 'string' ? body.docKey : undefined,
          content: String(body.content ?? ''),
          reason: typeof body.reason === 'string' ? body.reason : undefined,
          by: 'user',
        })
      },
    },
    'wiki-revert': {
      readOnly: false,
      handler: async ({ body }) => {
        await requireReady()
        return rt.wikiRevert(String(body.entryId ?? ''))
      },
    },
    'wiki-negative-add': {
      readOnly: false,
      handler: async ({ body }) => {
        await requireReady()
        return rt.wikiNegativeAdd({
          scopeKey: typeof body.scopeKey === 'string' && body.scopeKey ? body.scopeKey : 'global',
          label: body.label,
          reason: body.reason,
          source: 'manual',
        })
      },
    },
    'wiki-negative-remove': {
      readOnly: false,
      handler: async ({ body }) => {
        await requireReady()
        return rt.wikiNegativeRemove(String(body.id ?? ''))
      },
    },
    'wiki-proposal-answer': {
      readOnly: false,
      handler: async ({ body }) => {
        await requireReady()
        return rt.wikiAnswerProposal({
          id: String(body.id ?? ''),
          decision: body.decision === 'approve' ? 'approve' : 'reject',
        })
      },
    },
    'wiki-clear-cache': {
      readOnly: false,
      handler: async ({ body }) => {
        await requireReady()
        rt.wikiClearCache(typeof body.sessionId === 'string' && body.sessionId ? body.sessionId : undefined)
        return { ok: true }
      },
    },
    'wiki-openwiki-scan': {
      readOnly: true,
      handler: async ({ body }) => {
        await requireReady()
        return rt.wikiOpenWikiScan({
          refresh: body?.refresh !== false,
        })
      },
    },
    'wiki-openwiki-config': {
      readOnly: false,
      handler: async ({ body }) => {
        await requireReady()
        return rt.wikiOpenWikiSetConfig({
          projectId: String(body?.projectId ?? ''),
          syncToRepo: Boolean(body?.syncToRepo),
        })
      },
    },
    'wiki-openwiki-sync': {
      readOnly: false,
      handler: async ({ body }) => {
        await requireReady()
        return rt.wikiOpenWikiSync({
          projectId: String(body?.projectId ?? ''),
          writeToRepo: body?.writeToRepo === undefined ? undefined : Boolean(body.writeToRepo),
          forceInit: body?.forceInit === true,
          async: body?.async === true,
          language: typeof body?.language === 'string' ? body.language : undefined,
        })
      },
    },
    'wiki-openwiki-import-personal': {
      readOnly: false,
      handler: async ({ body }) => {
        await requireReady()
        return rt.wikiImportPersonalOpenWiki({
          paths: Array.isArray(body?.paths) ? body.paths.map(String) : undefined,
        })
      },
    },
  }
}

export function install(rt) {
  const rootDir = join(rt.home, 'wiki')
  const projectsDir = join(rootDir, 'projects')
  const managedOpenWikiRoot = join(rootDir, 'openwiki')
  const openwikiConfigPath = join(rootDir, 'openwiki-config.json')
  const personalPath = join(rootDir, 'personal.md')
  const negativePath = join(rootDir, 'negative.json')
  const proposalsPath = join(rootDir, 'proposals.json')
  const journalPath = join(rootDir, 'journal.jsonl')
  const legacyExclusionsPath = join(rt.home, 'envisager', 'exclusions.json')

  const frozenBlocks = new Map()
  let negativeMigrated = false
  let envScanCache = null
  const serialized = createWriteQueue()

  const wikiManagedOpenWikiDir = projectId => {
    const safe = String(projectId ?? '').trim()
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{3,63}$/.test(safe)) return undefined
    return join(managedOpenWikiRoot, safe)
  }

  const readOpenWikiConfig = async () => {
    const data = await readJson(openwikiConfigPath, { projects: {} })
    return data?.projects && typeof data.projects === 'object' && !Array.isArray(data.projects) ? data.projects : {}
  }
  const writeOpenWikiConfig = async (projectsMap) => {
    await writeJsonAtomic(openwikiConfigPath, rootDir, { projects: projectsMap, updatedAt: Date.now() })
  }

  const resolveAuxModelRoute = () => {
    const candidates = [
      typeof rt.modelForRole === 'function' ? rt.modelForRole('researcher') : undefined,
      rt.state?.prefs?.defaultBotModel,
      rt.state?.persistentBotId ? rt.state?.bots?.[rt.state.persistentBotId]?.model : undefined,
      typeof rt.defaultRef === 'function' ? rt.defaultRef() : undefined,
    ]
    for (const ref of candidates) {
      if (typeof ref !== 'string' || ref.trim() === '') continue
      const route = splitRef(ref.trim())
      if (!route.provider || !route.model) continue
      if (route.provider.startsWith('local-')) continue
      return route
    }
    return undefined
  }

  function docTarget(scope, projectId, docKey) {
    if (scope === 'personal') {
      return { scope: 'personal', docKey: 'personal', filePath: personalPath, dirPath: rootDir }
    }
    const safeProj = assertValidProjectId(projectId)
    const safeKey = assertValidDocKey(docKey)
    const dirPath = join(projectsDir, safeProj)
    return { scope: 'project', projectId: safeProj, docKey: safeKey, filePath: join(dirPath, `${safeKey}.md`), dirPath }
  }

  function mergeLegacyExclusions(items) {
    const list = Array.isArray(items) ? [...items] : []
    if (!existsSync(legacyExclusionsPath)) return { items: list, changed: false }
    const legacy = readJsonSync(legacyExclusionsPath, { items: [] })
    const legacyItems = Array.isArray(legacy?.items) ? legacy.items : []
    if (legacyItems.length === 0) return { items: list, changed: false }
    let changed = false
    const seen = new Set(list.map(it => `${it.scopeKey || 'global'}::${String(it.label ?? '').toLowerCase()}`))
    for (const old of legacyItems) {
      if (!old?.label) continue
      const scopeKey = old.scopeKey || 'global'
      const key = `${scopeKey}::${String(old.label).toLowerCase()}`
      if (seen.has(key)) continue
      seen.add(key)
      list.push({
        id: old.id || makeId('neg'),
        scopeKey,
        label: clip(old.label, MAX_EXCLUSION_LABEL),
        ...(old.reason ? { reason: clip(old.reason, MAX_EXCLUSION_REASON) } : {}),
        ...(old.treeId ? { treeId: old.treeId } : {}),
        source: old.source || 'envisager',
        createdAt: Number.isFinite(old.createdAt) ? old.createdAt : Date.now(),
      })
      changed = true
    }
    return { items: list.slice(-MAX_NEGATIVE), changed }
  }

  function readNegativeSync() {
    const data = readJsonSync(negativePath, { items: [] })
    const items = Array.isArray(data?.items) ? data.items : []
    if (!negativeMigrated) {
      const merged = mergeLegacyExclusions(items)
      return merged.items
    }
    return items
  }

  const openWikiSyncInFlight = new Set()
  const sanitizedCliEnv = () => {
    const out = {}
    for (const [k, v] of Object.entries(process.env)) {
      if (typeof v !== 'string') continue
      if (k.startsWith('DSH_SECRET_') || /(?:API_KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL|AUTH)/i.test(k)) continue
      out[k] = v
    }
    return out
  }

  async function ensureNegativeLoaded() {
    const data = await readJson(negativePath, { items: [] })
    const items = Array.isArray(data?.items) ? data.items : []
    if (!negativeMigrated) {
      const merged = mergeLegacyExclusions(items)
      if (rt.readOnly?.() !== undefined) {
        return merged.items
      }
      if (merged.changed) {
        await serialized(async () => {
          const freshData = await readJson(negativePath, { items: [] })
          const freshItems = Array.isArray(freshData?.items) ? freshData.items : []
          const freshMerged = mergeLegacyExclusions(freshItems)
          if (freshMerged.changed) {
            await writeJsonAtomic(negativePath, rootDir, { items: freshMerged.items })
          }
          negativeMigrated = true
        })
        const after = await readJson(negativePath, { items: [] })
        return Array.isArray(after?.items) ? after.items : merged.items
      }
      negativeMigrated = true
      return merged.items
    }
    return items
  }

  async function appendJournal(entry) {
    await mkdir(rootDir, { recursive: true })
    const record = { id: makeId('jrnl'), at: Date.now(), ...entry }
    await appendFile(journalPath, `${JSON.stringify(record)}\n`, 'utf8')
    return record
  }

  async function readJournalEntries({ projectId, limit = 50 } = {}) {
    let raw = ''
    try {
      raw = await readFile(journalPath, 'utf8')
    } catch {
      return []
    }
    const lines = raw.trim().split('\n').filter(Boolean)
    const entries = []
    for (let i = lines.length - 1; i >= 0 && entries.length < limit; i -= 1) {
      try {
        const parsed = JSON.parse(lines[i])
        if (projectId && parsed.projectId !== projectId) continue
        entries.push(parsed)
      } catch {
        // skip malformed line
      }
    }
    return entries
  }

  async function wikiReadDoc({ scope = 'personal', projectId, docKey, openwikiHome } = {}) {
    if (scope === 'openwiki-personal') {
      const globalInfo = discoverGlobalOpenWiki({ openwikiHome })
      if (!globalInfo.hasWiki || !globalInfo.wikiDir) throw notFound('Personal OpenWiki not found')
      const path = String(docKey ?? '').trim()
      if (!path) throw badRequest('Choose an OpenWiki page path')
      const page = readOpenWikiPageFromDir(globalInfo.wikiDir, path, { source: 'personal' })
      if (!page) throw notFound('Personal OpenWiki page not found')
      return {
        scope: 'openwiki-personal',
        docKey: page.path,
        content: page.content,
        openwiki: {
          source: 'personal',
          title: page.title,
          description: page.description,
          type: page.type,
          status: page.status,
          stale: page.stale,
          staleAfter: page.staleAfter,
          tags: page.tags,
          ...(page.sources ? { sources: page.sources } : {}),
        },
      }
    }
    if (scope === 'openwiki') {
      const safeProj = assertValidProjectId(projectId)
      const proj = rt.projectGet?.(safeProj)
      if (!proj) throw notFound('Unknown project')
      const path = String(docKey ?? '').trim()
      if (!path) throw badRequest('Choose an OpenWiki page path')
      const managedDir = wikiManagedOpenWikiDir(proj.id)
      const page = readOpenWikiPage(proj.rootDir, path, { managedDir })
      if (!page) throw notFound('OpenWiki page not found')
      return {
        scope: 'openwiki',
        projectId: proj.id,
        docKey: page.path,
        content: page.content,
        openwiki: {
          source: page.source ?? 'repo',
          title: page.title,
          description: page.description,
          type: page.type,
          status: page.status,
          stale: page.stale,
          staleAfter: page.staleAfter,
          tags: page.tags,
          ...(page.sources ? { sources: page.sources } : {}),
        },
      }
    }
    const target = docTarget(scope, projectId, docKey)
    const content = await readFile(target.filePath, 'utf8').catch(() => '')
    return { scope: target.scope, ...(target.projectId ? { projectId: target.projectId } : {}), docKey: target.docKey, content }
  }

  async function writeDocUnlocked(target, text, { reason = '', by = 'user' } = {}) {
    if (Buffer.byteLength(text, 'utf8') > MAX_DOC_BYTES) {
      throw badRequest(`Wiki document exceeds ${MAX_DOC_BYTES} bytes`)
    }
    const before = await readFile(target.filePath, 'utf8').catch(() => '')
    if (before === text) {
      return { scope: target.scope, ...(target.projectId ? { projectId: target.projectId } : {}), docKey: target.docKey, content: text, unchanged: true }
    }
    await writeTextAtomic(target.filePath, target.dirPath, text)
    const entry = await appendJournal({
      scope: target.scope,
      ...(target.projectId ? { projectId: target.projectId } : {}),
      docKey: target.docKey,
      by: clip(by, 60) || 'user',
      ...(reason ? { reason: clip(reason, 240) } : {}),
      before,
      after: text,
    })
    return {
      scope: target.scope,
      ...(target.projectId ? { projectId: target.projectId } : {}),
      docKey: target.docKey,
      content: text,
      journalEntry: entry,
    }
  }

  async function wikiWriteDoc({ scope = 'personal', projectId, docKey, content = '', reason = '', by = 'user' } = {}) {
    const target = docTarget(scope, projectId, docKey)
    const text = String(content ?? '')
    return serialized(() => writeDocUnlocked(target, text, { reason, by }))
  }

  async function wikiAppendDoc({ scope = 'project', projectId, docKey = 'architecture', text = '', reason = '', by = 'ephemeral' } = {}) {
    const target = docTarget(scope, projectId, docKey)
    const addition = String(text ?? '').trim()
    if (!addition) return { unchanged: true }
    return serialized(async () => {
      const existing = await readFile(target.filePath, 'utf8').catch(() => '')
      const nextContent = existing.trim() === ''
        ? `${addition}\n`
        : `${existing.trimEnd()}\n\n${addition}\n`
      return writeDocUnlocked(target, nextContent, { reason, by })
    })
  }

  async function wikiJournal(options = {}) {
    const entries = await readJournalEntries(options)
    return { entries }
  }

  async function wikiRevert(entryId) {
    const id = String(entryId ?? '').trim()
    if (!id) throw badRequest('Missing journal entry ID')
    return serialized(async () => {
      const all = await readJournalEntries({ limit: 500 })
      const found = all.find(entry => entry.id === id)
      if (!found) throw notFound('Journal entry not found')
      const target = docTarget(found.scope, found.projectId, found.docKey)
      return writeDocUnlocked(target, typeof found.before === 'string' ? found.before : '', {
        reason: `Reverted ${found.id}`,
        by: 'revert',
      })
    })
  }

  async function wikiNegativeList({ scopeKey } = {}) {
    const items = await ensureNegativeLoaded()
    if (!scopeKey) return items
    const keys = new Set(['global', scopeKey])
    return items.filter(item => keys.has(item.scopeKey || 'global'))
  }

  async function wikiNegativeAdd({ scopeKey = 'global', label, reason = '', source = 'manual', treeId } = {}) {
    return serialized(async () => {
      const cleanLabel = clip(label, MAX_EXCLUSION_LABEL)
      if (!cleanLabel) throw badRequest('Provide what to exclude')
      const cleanReason = clip(reason, MAX_EXCLUSION_REASON)
      const safeScope = clip(scopeKey, 300) || 'global'
      const items = await ensureNegativeLoaded()
      const duplicate = items.find(
        item => (item.scopeKey || 'global') === safeScope && String(item.label ?? '').toLowerCase() === cleanLabel.toLowerCase(),
      )
      let entry = duplicate
      let changed = false
      if (!entry) {
        entry = {
          id: makeId('neg'),
          scopeKey: safeScope,
          label: cleanLabel,
          ...(cleanReason ? { reason: cleanReason } : {}),
          ...(treeId ? { treeId } : {}),
          source: clip(source, 40) || 'manual',
          createdAt: Date.now(),
        }
        items.push(entry)
        changed = true
      } else if (cleanReason && entry.reason !== cleanReason) {
        entry.reason = cleanReason
        changed = true
      }
      const next = items.slice(-MAX_NEGATIVE)
      if (changed) await writeJsonAtomic(negativePath, rootDir, { items: next })
      return { item: entry, items: next }
    })
  }

  async function wikiNegativeRemove(id) {
    return serialized(async () => {
      const target = String(id ?? '').trim()
      if (!target) throw badRequest('Missing exclusion ID')
      const items = await ensureNegativeLoaded()
      const removed = items.find(item => item.id === target)
      const next = items.filter(item => item.id !== target)
      await writeJsonAtomic(negativePath, rootDir, { items: next })
      return { removed: removed ?? null, items: next }
    })
  }

  async function readProposals() {
    const data = await readJson(proposalsPath, { items: [] })
    return Array.isArray(data?.items) ? data.items : []
  }

  async function wikiPropose({ projectId, docKey = 'decisions', title, proposedAppend, reason = '' } = {}) {
    const safeProj = assertValidProjectId(projectId)
    const safeKey = assertValidDocKey(docKey)
    const cleanTitle = clip(title, 120)
    const cleanAppend = String(proposedAppend ?? '').trim()
    if (!cleanTitle || !cleanAppend) throw badRequest('Proposal requires a title and proposed content')
    return serialized(async () => {
      const items = await readProposals()
      const proposal = {
        id: makeId('prop'),
        projectId: safeProj,
        docKey: safeKey,
        title: cleanTitle,
        proposedAppend: clip(cleanAppend, 4_000),
        reason: clip(reason, 400),
        status: 'pending',
        createdAt: Date.now(),
      }
      items.unshift(proposal)
      const trimmed = items.slice(0, MAX_PROPOSALS)
      await writeJsonAtomic(proposalsPath, rootDir, { items: trimmed })
      return { proposal, proposals: trimmed }
    })
  }

  async function wikiAnswerProposal({ id, decision } = {}) {
    const target = String(id ?? '').trim()
    if (!target) throw badRequest('Missing proposal ID')
    const approve = decision === 'approve'
    return serialized(async () => {
      const items = await readProposals()
      const index = items.findIndex(item => item.id === target)
      if (index === -1) throw notFound('Proposal not found')
      const prop = items[index]
      if (prop.status !== 'pending') return { proposal: prop, proposals: items, alreadySettled: true }
      const nextProp = { ...prop, status: approve ? 'approved' : 'rejected', settledAt: Date.now() }
      const nextItems = items.map((item, idx) => (idx === index ? nextProp : item))
      if (!approve) {
        await writeJsonAtomic(proposalsPath, rootDir, { items: nextItems })
        return { proposal: nextProp, proposals: nextItems }
      }

      const targetDoc = docTarget('project', nextProp.projectId, nextProp.docKey)
      const addition = `## ${nextProp.title}\n\n${nextProp.proposedAppend}`
      const before = await readFile(targetDoc.filePath, 'utf8').catch(() => '')
      const alreadyApplied = before.includes(addition)
      const nextContent = alreadyApplied
        ? before
        : (before.trim() === '' ? `${addition}\n` : `${before.trimEnd()}\n\n${addition}\n`)
      if (Buffer.byteLength(nextContent, 'utf8') > MAX_DOC_BYTES) {
        throw badRequest(`Wiki document exceeds ${MAX_DOC_BYTES} bytes`)
      }
      await writeJsonAtomic(proposalsPath, rootDir, { items: nextItems })
      try {
        await writeDocUnlocked(targetDoc, nextContent, {
          reason: `Approved proposal ${nextProp.id}`,
          by: 'proposal',
        })
      } catch (error) {
        await writeJsonAtomic(proposalsPath, rootDir, { items }).catch(() => {})
        throw error
      }
      return { proposal: nextProp, proposals: nextItems }
    })
  }

  async function wikiSearch({ query = '', projectId } = {}) {
    const q = String(query ?? '').trim().toLowerCase()
    if (!q) return { hits: [] }
    const hits = []
    const checkDoc = async (scope, pid, docKey, label) => {
      const doc = await wikiReadDoc({ scope, projectId: pid, docKey })
      if (!doc.content) return
      const lines = doc.content.split('\n')
      for (let i = 0; i < lines.length; i += 1) {
        if (lines[i].toLowerCase().includes(q)) {
          hits.push({ kind: 'doc', scope, projectId: pid ?? null, docKey, label, line: i + 1, snippet: clip(lines[i], 200) })
          if (hits.length >= 40) return
        }
      }
    }
    if (!projectId) {
      await checkDoc('personal', undefined, 'personal', 'Personal memory')
    }
    const projects = projectId
      ? [rt.projectGet?.(projectId)].filter(Boolean)
      : (rt.projectsList?.() ?? [])
    for (const proj of projects) {
      for (const docKey of WIKI_DOC_KEYS) {
        await checkDoc('project', proj.id, docKey, `${proj.name} / ${DOC_LABELS[docKey]}`)
        if (hits.length >= 40) break
      }
      if (hits.length < 40) {
        const managedDir = wikiManagedOpenWikiDir(proj.id)
        const openwikiHits = searchOpenWiki(proj.rootDir, {
          query: q,
          projectId: proj.id,
          limit: 40 - hits.length,
          managedDir,
        })
        for (const hit of openwikiHits) {
          if (hits.length >= 40) break
          hits.push({
            ...hit,
            label: `${proj.name} / OpenWiki: ${hit.title ?? hit.path}`,
          })
        }
      }
      if (hits.length >= 40) break
    }
    const negs = await ensureNegativeLoaded()
    const allowedNegScopes = projectId
      ? new Set(['global', `project:${projectId}`, ...projects.flatMap(p => (p.rootDir ? [`dir:${resolve(p.rootDir)}`] : []))])
      : null
    for (const item of negs) {
      if (hits.length >= 50) break
      if (allowedNegScopes && !allowedNegScopes.has(item.scopeKey || 'global')) continue
      const hay = `${item.label ?? ''} ${item.reason ?? ''}`.toLowerCase()
      if (hay.includes(q)) {
        hits.push({ kind: 'negative', scopeKey: item.scopeKey, label: item.label, snippet: item.reason || item.label })
      }
    }
    return { hits }
  }

  async function wikiOpenWikiScan({ refresh = true, openwikiHome } = {}) {
    const now = Date.now()
    if (!refresh && !openwikiHome && envScanCache && now - envScanCache.at < 30_000) {
      return envScanCache.value
    }
    const [cli, globalPersonal] = await Promise.all([
      detectOpenWikiCli({ refresh }),
      Promise.resolve(discoverGlobalOpenWiki({ openwikiHome, now })),
    ])
    const projects = rt.projectsList?.() ?? []
    const registeredRoots = new Set(projects.map(p => (p.rootDir ? resolve(p.rootDir) : '')).filter(Boolean))
    const candidatesMap = new Map()
    const checkCandidate = (rawDir, sourceLabel) => {
      if (typeof rawDir !== 'string' || rawDir.trim() === '') return
      const dir = resolve(rawDir.trim())
      if (registeredRoots.has(dir) || candidatesMap.has(dir)) return
      const signals = detectRepoOpenWikiSignals(dir)
      if (!signals.detected) return
      candidatesMap.set(dir, {
        dir,
        name: dir.split(/[\\/]/).filter(Boolean).pop() || dir,
        source: sourceLabel,
        wikiDetected: signals.wikiDetected,
        signals: signals.signals,
      })
    }
    for (const bot of Object.values(rt.state?.bots ?? {})) {
      if (!bot || isPrivateBot(bot) || bot.ephemeral?.outsider === true) continue
      checkCandidate(bot.workDir, `bot:${bot.name || bot.id}`)
    }
    for (const room of Object.values(rt.state?.rooms ?? {})) {
      if (!room) continue
      checkCandidate(room.workDir, `room:${room.name || room.id}`)
    }
    const value = {
      cli,
      globalPersonal,
      unregisteredCandidates: [...candidatesMap.values()].slice(0, 20),
      scannedAt: now,
    }
    if (!openwikiHome) envScanCache = { at: now, value }
    return value
  }

  async function wikiOpenWikiSetConfig({ projectId, syncToRepo } = {}) {
    const safeProj = assertValidProjectId(projectId)
    const proj = rt.projectGet?.(safeProj)
    if (!proj) throw notFound('Unknown project')
    return serialized(async () => {
      const cfg = await readOpenWikiConfig()
      cfg[safeProj] = {
        ...(cfg[safeProj] ?? {}),
        syncToRepo: Boolean(syncToRepo),
        updatedAt: Date.now(),
      }
      await writeOpenWikiConfig(cfg)
      return { projectId: safeProj, config: cfg[safeProj] }
    })
  }

  async function readHeadCommitSha(rootDir) {
    try {
      const { stdout } = await execFile('git', ['rev-parse', '--short', 'HEAD'], {
        cwd: rootDir,
        timeout: 4_000,
        windowsHide: true,
      })
      return String(stdout ?? '').trim()
    } catch {
      return ''
    }
  }

  async function wikiOpenWikiSync({ projectId, writeToRepo, forceInit = false, async: runAsync = false, language } = {}) {
    const safeProj = assertValidProjectId(projectId)
    const proj = rt.projectGet?.(safeProj)
    if (!proj) throw notFound('Unknown project')

    const cfgMap = await readOpenWikiConfig()
    const projCfg = cfgMap[safeProj] ?? {}
    const shouldWriteRepo = writeToRepo !== undefined ? Boolean(writeToRepo) : Boolean(projCfg.syncToRepo)
    if (openWikiSyncInFlight.has(safeProj)) {
      throw badRequest(`OpenWiki sync is already running for project "${proj.name}"`, 'bot/busy')
    }
    openWikiSyncInFlight.add(safeProj)

    const executeSync = async (runCtx) => {
      try {
      const cli = await detectOpenWikiCli()
      const managedDir = wikiManagedOpenWikiDir(safeProj)
      const beforeDigest = readOpenWikiDigest(proj.rootDir, { now: Date.now(), managedDir })
      const commitSha = await readHeadCommitSha(proj.rootDir)

      if (shouldWriteRepo && cli.installed && cli.path) {
        const subCmd = (forceInit || !beforeDigest.repoDetected) ? '--init' : '--update'
        await runCtx?.setAction?.(`openwiki code ${subCmd}`)
        await execFile(cli.path, ['code', subCmd], {
          cwd: proj.rootDir,
          env: sanitizedCliEnv(),
          timeout: 180_000,
          maxBuffer: 2 * 1024 * 1024,
          signal: runCtx?.signal,
          windowsHide: true,
        })
        await runCtx?.recordStep?.({
          index: 1,
          tool: 'openwiki_cli',
          args: `code ${subCmd}`,
          ok: true,
          durationMs: 0,
          summary: `Completed openwiki code ${subCmd} in repository.`,
          at: Date.now(),
        }, [`repo:${proj.rootDir}`])
        const afterDigest = readOpenWikiDigest(proj.rootDir, { now: Date.now(), managedDir })
        await serialized(async () => {
          const latest = await readOpenWikiConfig()
          latest[safeProj] = {
            ...(latest[safeProj] ?? {}),
            syncToRepo: shouldWriteRepo,
            lastSyncedAt: Date.now(),
            lastCommit: commitSha || null,
            lastMode: 'cli-repo',
          }
          await writeOpenWikiConfig(latest)
        })
        wikiClearCache()
        return {
          ok: true,
          source: 'repo',
          mode: 'cli-repo',
          pageCount: afterDigest.pageCount,
          summary: `Synced ${afterDigest.pageCount} OpenWiki page(s) via CLI.`,
          openwiki: buildOpenWikiView(proj, { syncToRepo: shouldWriteRepo, lastSyncedAt: Date.now(), lastCommit: commitSha || null }),
        }
      }

      const route = resolveAuxModelRoute()
      if (!route) throw badRequest('No available non-CLI model configured for built-in OpenWiki sync.', 'bot/no-model')

      const tools = createProjectHarnessTools(rt, {
        projectId: proj.id,
        workDir: proj.rootDir,
        profile: 'project-readonly',
        allowPropose: false,
      })
      const system = [
        'You are the built-in OpenWiki (OKF v0.3) maintainer for DS Bot.',
        'Use the provided tools to inspect the repository layout, recent git changes, key source files, and existing Living Wiki / OpenWiki docs.',
        'Produce ONE raw JSON object only describing concise, grounded OKF v0.3 wiki pages:',
        '{"quickstart":"markdown entry guide","pages":[{"path":"architecture/overview.md","type":"concept","title":"...","description":"...","tags":["..."],"sources":["src/..."],"content":"markdown body"}]}',
        'Generate 2 to 8 focused, factual pages grounded in files you actually inspected. Do NOT invent modules or paths.',
        ...(language ? [`Write text in ${language}.`] : []),
      ].join('\n')
      const lastCommitNote = projCfg.lastCommit
        ? `Previous sync commit: ${projCfg.lastCommit}. Current HEAD: ${commitSha || 'unknown'}. Check git_inspect diff_stat if appropriate.`
        : `Initial OKF generation. Current HEAD: ${commitSha || 'unknown'}.`
      const user = `Project: ${proj.name}\nFolder: ${proj.rootDir}\nVision: ${proj.vision || '(none)'}\n${lastCommitNote}\n\nInspect the project with tools first, then output the OKF JSON bundle.`

      const harnessRes = await runDeepHarness(rt, {
        route,
        system,
        user,
        tools,
        maxSteps: 8,
        maxTokens: 6_144,
        cacheTag: `openwiki-sync:${proj.id}`,
        signal: runCtx?.signal,
        runCtx,
      })
      const parsed = parseJsonObject(harnessRes.text) ?? parseJsonObject(stripReasoning(harnessRes.text))
      if (!parsed || (!parsed.quickstart && !Array.isArray(parsed.pages))) {
        throw badRequest('Built-in OpenWiki sync did not return valid OKF JSON.', 'bot/model-output')
      }

      const discovered = shouldWriteRepo ? discoverOpenWiki(proj.rootDir) : null
      const targetRel = discovered?.dirRelative && !discovered.configError ? discovered.dirRelative : 'openwiki'
      const targetDir = shouldWriteRepo ? resolve(proj.rootDir, targetRel) : managedDir
      const writeRes = await writeOkfPages(targetDir, {
        title: proj.name,
        quickstart: parsed.quickstart ?? '',
        pages: Array.isArray(parsed.pages) ? parsed.pages : [],
        commitSha,
      })
      const syncedAt = Date.now()
      const lastMode = shouldWriteRepo ? 'builtin-repo' : 'builtin-managed'
      await serialized(async () => {
        const latest = await readOpenWikiConfig()
        latest[safeProj] = {
          ...(latest[safeProj] ?? {}),
          syncToRepo: shouldWriteRepo,
          lastSyncedAt: syncedAt,
          lastCommit: commitSha || null,
          lastMode,
        }
        await writeOpenWikiConfig(latest)
      })
      wikiClearCache()
      const view = buildOpenWikiView(proj, { syncToRepo: shouldWriteRepo, lastSyncedAt: syncedAt, lastCommit: commitSha || null, lastMode })
      return {
        ok: true,
        source: shouldWriteRepo ? 'repo' : 'managed',
        mode: lastMode,
        pageCount: writeRes.pageCount,
        toolCallCount: harnessRes.toolCallCount,
        summary: `Generated ${writeRes.pageCount} OKF v0.3 page(s) (${shouldWriteRepo ? `repo ${targetRel}/` : 'managed central store'}).`,
        openwiki: view,
      }
      } finally {
        openWikiSyncInFlight.delete(safeProj)
      }
    }

    if (runAsync && typeof rt.harnessStartAsync === 'function') {
      try {
        const started = await rt.harnessStartAsync({
          kind: 'openwiki-sync',
          title: `OpenWiki sync: ${proj.name}`,
          projectId: proj.id,
          scopeKey: `project:${proj.id}`,
          meta: { writeToRepo: shouldWriteRepo },
          execute: executeSync,
        })
        return { async: true, runId: started.runId, run: started.run }
      } catch (err) {
        openWikiSyncInFlight.delete(safeProj)
        throw err
      }
    }
    return executeSync(undefined)
  }

  async function wikiImportPersonalOpenWiki({ paths, openwikiHome } = {}) {
    const info = discoverGlobalOpenWiki({ openwikiHome })
    if (!info.hasWiki || !info.wikiDir) throw notFound('No personal OpenWiki found at ~/.openwiki/wiki')
    const wanted = Array.isArray(paths) && paths.length > 0
      ? paths.map(p => String(p ?? '').trim()).filter(Boolean)
      : info.pages.slice(0, 12).map(p => p.path)
    const chunks = []
    if (wanted.length === 0 && info.indexExcerpt) {
      chunks.push(`### OpenWiki Personal Index\n${info.indexExcerpt}`)
    } else {
      for (const relPath of wanted.slice(0, 20)) {
        const page = readOpenWikiPageFromDir(info.wikiDir, relPath, { source: 'personal' })
        if (!page?.content) continue
        chunks.push(`### ${page.title} (${page.path})\n${clipText(page.content, 1_500)}`)
      }
    }
    if (chunks.length === 0) return { imported: 0, unchanged: true }
    const section = `## Imported from ~/.openwiki/wiki (${new Date().toISOString().slice(0, 10)})\n\n${chunks.join('\n\n')}`
    const res = await wikiAppendDoc({
      scope: 'personal',
      text: section,
      reason: `Imported ${chunks.length} page(s) from personal OpenWiki`,
      by: 'openwiki-import',
    })
    wikiClearCache()
    return { imported: chunks.length, ...res }
  }

  function buildOpenWikiView(project, projCfg = {}) {
    if (!project?.rootDir) {
      return { detected: false, source: null, repoDetected: false, managedDetected: false, syncToRepo: Boolean(projCfg.syncToRepo) }
    }
    const managedDir = wikiManagedOpenWikiDir(project.id)
    const digest = readOpenWikiDigest(project.rootDir, { now: Date.now(), managedDir })
    if (!digest.detected) {
      return {
        detected: false,
        source: null,
        repoDetected: digest.repoDetected,
        managedDetected: digest.managedDetected,
        syncToRepo: Boolean(projCfg.syncToRepo),
        lastSyncedAt: projCfg.lastSyncedAt ?? null,
        lastCommit: projCfg.lastCommit ?? null,
        lastMode: projCfg.lastMode ?? null,
      }
    }
    return {
      detected: true,
      source: digest.source ?? 'repo',
      repoDetected: digest.repoDetected,
      managedDetected: digest.managedDetected,
      dir: digest.dirRelative,
      configured: digest.configured,
      syncToRepo: Boolean(projCfg.syncToRepo),
      lastSyncedAt: projCfg.lastSyncedAt ?? null,
      lastCommit: projCfg.lastCommit ?? null,
      lastMode: projCfg.lastMode ?? null,
      pageCount: digest.pageCount,
      staleCount: digest.staleCount,
      indexExcerpt: digest.indexExcerpt,
      quickstartExcerpt: digest.quickstartExcerpt,
      pages: digest.pages.map(page => ({
        path: page.path,
        title: page.title,
        description: page.description,
        type: page.type,
        status: page.status,
        stale: page.stale,
        staleAfter: page.staleAfter,
        tags: page.tags,
        ...(page.sources ? { sources: page.sources } : {}),
      })),
    }
  }

  async function wikiState({ projectId } = {}) {
    const projects = rt.projectsList?.() ?? []
    const activeProjectId = projectId && projects.some(p => p.id === projectId)
      ? projectId
      : (projects[0]?.id ?? null)
    const personal = await wikiReadDoc({ scope: 'personal' })
    const projectDocs = {}
    if (activeProjectId) {
      for (const key of WIKI_DOC_KEYS) {
        const doc = await wikiReadDoc({ scope: 'project', projectId: activeProjectId, docKey: key })
        projectDocs[key] = { content: doc.content, length: doc.content.length }
      }
    }
    const [negative, proposals, journal, owCfgMap, openwikiEnv] = await Promise.all([
      ensureNegativeLoaded(),
      readProposals(),
      readJournalEntries({ projectId: activeProjectId ?? undefined, limit: 30 }),
      readOpenWikiConfig(),
      wikiOpenWikiScan({ refresh: false }).catch(() => ({ cli: { installed: false }, globalPersonal: { detected: false, pages: [] }, unregisteredCandidates: [] })),
    ])
    const skillsView = typeof rt.capabilityLibraryView === 'function' ? rt.capabilityLibraryView() : undefined
    const skillCount = Array.isArray(skillsView?.skills) ? skillsView.skills.length : 0
    const activeProject = projects.find(project => project.id === activeProjectId)
    const openwiki = buildOpenWikiView(activeProject, activeProjectId ? (owCfgMap[activeProjectId] ?? {}) : {})
    const relatedWishes = activeProjectId && typeof rt.envisagerListForProject === 'function'
      ? await rt.envisagerListForProject(activeProjectId, activeProject?.rootDir).catch(() => [])
      : []
    return {
      projects,
      activeProjectId,
      personal,
      projectDocs,
      negative,
      proposals,
      pendingProposals: proposals.filter(item => item.status === 'pending').length,
      journal,
      skillCount,
      openwiki,
      openwikiEnv,
      relatedWishes,
    }
  }

  // Synchronous, session-frozen <living_wiki> block for prompt.js.
  function wikiPromptBlock(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return ''
    if (frozenBlocks.has(sessionId)) {
      const cached = frozenBlocks.get(sessionId)
      frozenBlocks.delete(sessionId)
      frozenBlocks.set(sessionId, cached)
      return cached
    }

    const selfId = rt.selfOf?.(sessionId) ?? sessionId
    const bot = rt.botOf?.(selfId) ?? rt.state?.bots?.[selfId]
    if (!bot || isPrivateBot(bot) || bot.ephemeral?.outsider === true) {
      if (frozenBlocks.size >= MAX_FROZEN_BLOCKS) frozenBlocks.delete(frozenBlocks.keys().next().value)
      frozenBlocks.set(sessionId, '')
      return ''
    }

    const sections = []
    const personal = readTextSync(personalPath).trim()
    if (personal) {
      sections.push(`## Personal preferences\n${clip(personal, MAX_PERSONAL_PROMPT)}`)
    }

    const project = rt.projectForSession?.(sessionId)
    const managedDir = project?.id ? wikiManagedOpenWikiDir(project.id) : undefined
    const openwikiBlock = project?.rootDir
      ? openWikiPromptBlock(project.rootDir, { maxChars: 650, now: Date.now(), managedDir })
      : ''
    if (project) {
      const projChunks = []
      let used = 0
      if (project.vision) {
        const line = `Project: ${project.name} — ${project.vision}`
        projChunks.push(line)
        used += line.length
      } else {
        const line = `Project: ${project.name}`
        projChunks.push(line)
        used += line.length
      }
      const docBudget = openwikiBlock ? Math.max(0, MAX_PROJECT_PROMPT - 650) : MAX_PROJECT_PROMPT
      for (const docKey of WIKI_DOC_KEYS) {
        if (used >= docBudget) break
        const raw = readTextSync(join(projectsDir, project.id, `${docKey}.md`)).trim()
        if (!raw) continue
        const remain = docBudget - used
        const excerpt = clip(raw, Math.min(remain, 650))
        projChunks.push(`### ${DOC_LABELS[docKey]}\n${excerpt}`)
        used += excerpt.length
      }
      if (projChunks.length > 0) sections.push(projChunks.join('\n'))
      if (openwikiBlock) sections.push(openwikiBlock)
    }

    const scopeKeys = new Set(['global'])
    if (project?.id) scopeKeys.add(`project:${project.id}`)
    if (project?.rootDir) scopeKeys.add(`dir:${project.rootDir}`)
    if (bot.workDir) scopeKeys.add(`dir:${bot.workDir}`)
    const matchedNegs = readNegativeSync().filter(item => scopeKeys.has(item.scopeKey || 'global'))
    if (matchedNegs.length > 0) {
      const negLines = matchedNegs.slice(-20).map(item => (item.reason ? `- DO NOT: ${item.label} (${item.reason})` : `- DO NOT: ${item.label}`))
      sections.push(`## Explicit exclusions (avoid these)\n${clip(negLines.join('\n'), MAX_NEGATIVE_PROMPT)}`)
    }

    const block = sections.length > 0
      ? `<living_wiki>\n${clip(sections.join('\n\n'), MAX_BLOCK_CHARS - 30)}\n</living_wiki>`
      : ''
    if (frozenBlocks.size >= MAX_FROZEN_BLOCKS) frozenBlocks.delete(frozenBlocks.keys().next().value)
    frozenBlocks.set(sessionId, block)
    return block
  }

  function wikiClearCache(sessionId) {
    if (sessionId) frozenBlocks.delete(sessionId)
    else frozenBlocks.clear()
  }

  async function wikiSweep({ now = Date.now(), maxAgeMs } = {}) {
    const ageMs = Number.isFinite(maxAgeMs) ? maxAgeMs : localRetentionPolicy(rt.config).wikiJournalMs
    if (!(ageMs > 0)) return { skipped: true, journalRemoved: 0, proposalsRemoved: 0 }
    return serialized(async () => {
      let journalRemoved = 0
      const raw = await readFile(journalPath, 'utf8').catch(() => '')
      if (raw.trim() !== '') {
        const kept = []
        for (const line of raw.split('\n')) {
          if (line.trim() === '') continue
          let expired = false
          try {
            const entry = JSON.parse(line)
            const at = Number.isFinite(entry?.at) ? entry.at : 0
            expired = at > 0 && now - at >= ageMs
          } catch {
            // Keep malformed lines instead of silently dropping user history.
          }
          if (expired) journalRemoved += 1
          else kept.push(line)
        }
        if (journalRemoved > 0) {
          await writeTextAtomic(journalPath, rootDir, kept.length > 0 ? `${kept.join('\n')}\n` : '')
        }
      }
      const proposals = await readProposals()
      const keptProposals = []
      let proposalsRemoved = 0
      for (const proposal of proposals) {
        const settled = proposal?.status === 'approved' || proposal?.status === 'rejected'
        const at = Number.isFinite(proposal?.settledAt) ? proposal.settledAt : (Number.isFinite(proposal?.createdAt) ? proposal.createdAt : 0)
        if (settled && at > 0 && now - at >= ageMs) {
          proposalsRemoved += 1
          continue
        }
        keptProposals.push(proposal)
      }
      if (proposalsRemoved > 0) {
        await writeJsonAtomic(proposalsPath, rootDir, { items: keptProposals })
      }
      return { journalRemoved, proposalsRemoved }
    })
  }

  // Register native DSH Bot tools so ordinary non-private, non-outsider Bots can
  // query Living Wiki / OpenWiki on demand and propose updates instead of relying
  // only on truncated prompt excerpts.
  if (Array.isArray(rt.teamTools)) {
    const callerAllowed = (exec) => {
      const sessionId = exec?.agent?.id
      const selfId = sessionId ? (rt.selfOf?.(sessionId) ?? sessionId) : ''
      const bot = selfId ? (rt.botOf?.(selfId) ?? rt.state?.bots?.[selfId]) : undefined
      if (!bot || isPrivateBot(bot) || bot.ephemeral?.outsider === true) return { ok: false, sessionId }
      const roomId = rt.groupOwners?.get?.(sessionId)?.roomId ?? rt.taskOwners?.get?.(sessionId)?.roomId
      return { ok: true, sessionId, bot, roomId, isMain: rt.isMain?.(bot.id) === true }
    }
    const canReadProject = (caller, projectId) => {
      if (caller.isMain) return true
      if (typeof rt.canAccessHarnessProject === 'function') {
        return rt.canAccessHarnessProject(caller.bot.id, projectId, { roomId: caller.roomId })
      }
      return false
    }
    const resolveCallerProject = (sessionId, explicitProjectId) => {
      if (typeof explicitProjectId === 'string' && explicitProjectId.trim() !== '') {
        return rt.projectGet?.(explicitProjectId.trim())
      }
      return sessionId ? rt.projectForSession?.(sessionId) : undefined
    }

    rt.teamTools.push(defineTool({
      name: 'wiki_search',
      description: 'Search the centralized Living Wiki, OpenWiki (repo or DS Bot managed OKF pages), and explicit exclusions.',
      parameters: {
        query: { type: 'string', required: true, description: 'Search text' },
        project_id: { type: 'string', description: 'Optional project ID; omit to search accessible projects and personal memory' },
      },
      output: TOOL_OUTPUT,
      async execute(args, exec) {
        const caller = callerAllowed(exec)
        if (!caller.ok) return 'Wiki tools are disabled for private or outsider Bots.'
        const requestedProjId = typeof args.project_id === 'string' && args.project_id.trim() ? args.project_id.trim() : undefined
        if (requestedProjId && !canReadProject(caller, requestedProjId)) {
          return 'You do not have access to this project Wiki.'
        }
        const res = await wikiSearch({
          query: String(args.query ?? ''),
          projectId: requestedProjId,
        })
        const hits = (Array.isArray(res?.hits) ? res.hits : [])
          .filter(hit => !hit?.projectId || canReadProject(caller, hit.projectId))
          .slice(0, 20)
        return hits.length > 0 ? JSON.stringify(hits, null, 2) : 'No matching Wiki or OpenWiki entries found.'
      },
    }))

    rt.teamTools.push(defineTool({
      name: 'wiki_read',
      description: 'Read a Living Wiki document (personal, project vision/architecture/decisions/known-issues), a project OpenWiki page, or a personal OpenWiki page.',
      parameters: {
        scope: { type: 'string', enum: ['personal', 'project', 'openwiki', 'openwiki-personal'], required: true },
        doc_key: { type: 'string', description: 'Doc key (vision|architecture|decisions|known-issues) or relative .md path for OpenWiki scopes' },
        project_id: { type: 'string', description: 'Optional project ID; defaults to the current session project' },
      },
      output: TOOL_OUTPUT,
      async execute(args, exec) {
        const caller = callerAllowed(exec)
        if (!caller.ok) return 'Wiki tools are disabled for private or outsider Bots.'
        const scope = args.scope
        if (scope === 'openwiki-personal' && !caller.isMain) {
          return 'Personal OpenWiki is restricted to the user and Main Bot.'
        }
        if (scope === 'personal' || scope === 'openwiki-personal') {
          const doc = await wikiReadDoc({ scope, docKey: args.doc_key })
          return doc?.content ? clip(doc.content, 8_000) : '(empty document)'
        }
        const project = resolveCallerProject(caller.sessionId, args.project_id)
        if (!project) return 'No project is linked to this session. Pass project_id explicitly.'
        if (!canReadProject(caller, project.id)) return 'You do not have access to this project Wiki.'
        const doc = await wikiReadDoc({ scope, projectId: project.id, docKey: String(args.doc_key ?? '') })
        return doc?.content ? clip(doc.content, 8_000) : '(empty document)'
      },
    }))

    rt.teamTools.push(defineTool({
      name: 'openwiki_status',
      description: 'Check OpenWiki status for the current project (or specified project), including CLI availability, repo vs managed source, page list, and stale pages.',
      parameters: {
        project_id: { type: 'string', description: 'Optional project ID; defaults to the current session project' },
      },
      output: TOOL_OUTPUT,
      async execute(args, exec) {
        const caller = callerAllowed(exec)
        if (!caller.ok) return 'OpenWiki tools are disabled for private or outsider Bots.'
        const project = resolveCallerProject(caller.sessionId, args.project_id)
        if (project && !canReadProject(caller, project.id)) {
          return 'You do not have access to this project OpenWiki status.'
        }
        const env = caller.isMain ? await wikiOpenWikiScan({ refresh: false }) : undefined
        if (!project) {
          return caller.isMain
            ? JSON.stringify({ env, project: null }, null, 2)
            : 'No accessible project is linked to this session.'
        }
        const cfgMap = await readOpenWikiConfig()
        return JSON.stringify({
          project: { id: project.id, name: project.name },
          openwiki: buildOpenWikiView(project, cfgMap[project.id] ?? {}),
          ...(env ? { env } : {}),
        }, null, 2)
      },
    }))

    rt.teamTools.push(defineTool({
      name: 'wiki_propose',
      description: 'Submit a reviewable update proposal to a project Living Wiki document (never edits the project repository directly).',
      parameters: {
        doc_key: { type: 'string', enum: ['vision', 'architecture', 'decisions', 'known-issues'], required: true },
        title: { type: 'string', required: true, description: 'Short heading for the proposed section' },
        content: { type: 'string', required: true, description: 'Markdown content to append if approved' },
        reason: { type: 'string', description: 'Brief rationale for this proposal' },
        project_id: { type: 'string', description: 'Optional project ID; defaults to the current session project' },
      },
      output: TOOL_OUTPUT,
      async execute(args, exec) {
        const caller = callerAllowed(exec)
        if (!caller.ok) return 'Wiki tools are disabled for private or outsider Bots.'
        const project = resolveCallerProject(caller.sessionId, args.project_id)
        if (!project) return 'No project is linked to this session. Pass project_id explicitly.'
        if (!canReadProject(caller, project.id)) return 'You do not have access to propose updates for this project.'
        const res = await wikiPropose({
          projectId: project.id,
          docKey: args.doc_key,
          title: args.title,
          proposedAppend: args.content,
          reason: args.reason ?? `Proposed by ${caller.bot?.name || caller.sessionId}`,
        })
        return `Submitted Living Wiki proposal ${res.proposal.id} for ${project.name} / ${args.doc_key}.`
      },
    }))
  }

  Object.assign(rt, {
    wikiState,
    wikiReadDoc,
    wikiWriteDoc,
    wikiAppendDoc,
    wikiSearch,
    wikiJournal,
    wikiRevert,
    wikiNegativeList,
    wikiNegativeAdd,
    wikiNegativeRemove,
    wikiPropose,
    wikiAnswerProposal,
    wikiPromptBlock,
    wikiClearCache,
    wikiSweep,
    wikiManagedOpenWikiDir,
    wikiOpenWikiScan,
    wikiOpenWikiSetConfig,
    wikiOpenWikiSync,
    wikiImportPersonalOpenWiki,
  })
}

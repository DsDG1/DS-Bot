// Centralized Living Wiki & Unified Negative Memory stored strictly under <home>/wiki/.
// Never writes files inside any project's source repository.
// Exposes a synchronous, session-frozen `wikiPromptBlock(sessionId)` so prompt.js
// keeps byte-stable LLM prefix caching while strictly skipping private Bots.
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  createWriteQueue,
  isPrivateBot,
  readJson,
  readJsonSync,
  writeJsonAtomic,
  writeTextAtomic,
} from './local-store.js'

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
        return rt.wikiReadDoc({
          scope: body.scope === 'project' ? 'project' : 'personal',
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
  }
}

export function install(rt) {
  const rootDir = join(rt.home, 'wiki')
  const projectsDir = join(rootDir, 'projects')
  const personalPath = join(rootDir, 'personal.md')
  const negativePath = join(rootDir, 'negative.json')
  const proposalsPath = join(rootDir, 'proposals.json')
  const journalPath = join(rootDir, 'journal.jsonl')
  const legacyExclusionsPath = join(rt.home, 'envisager', 'exclusions.json')

  const frozenBlocks = new Map()
  let negativeMigrated = false
  const serialized = createWriteQueue()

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

  async function ensureNegativeLoaded() {
    const data = await readJson(negativePath, { items: [] })
    const items = Array.isArray(data?.items) ? data.items : []
    if (!negativeMigrated) {
      negativeMigrated = true
      const merged = mergeLegacyExclusions(items)
      if (merged.changed) {
        await writeJsonAtomic(negativePath, rootDir, { items: merged.items })
      }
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

  async function wikiReadDoc({ scope = 'personal', projectId, docKey } = {}) {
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
      if (hits.length >= 40) break
    }
    const negs = await ensureNegativeLoaded()
    for (const item of negs) {
      if (hits.length >= 50) break
      const hay = `${item.label ?? ''} ${item.reason ?? ''}`.toLowerCase()
      if (hay.includes(q)) {
        hits.push({ kind: 'negative', scopeKey: item.scopeKey, label: item.label, snippet: item.reason || item.label })
      }
    }
    return { hits }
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
    const [negative, proposals, journal] = await Promise.all([
      ensureNegativeLoaded(),
      readProposals(),
      readJournalEntries({ projectId: activeProjectId ?? undefined, limit: 30 }),
    ])
    const skillsView = typeof rt.capabilityLibraryView === 'function' ? rt.capabilityLibraryView() : undefined
    const skillCount = Array.isArray(skillsView?.skills) ? skillsView.skills.length : 0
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
      for (const docKey of WIKI_DOC_KEYS) {
        if (used >= MAX_PROJECT_PROMPT) break
        const raw = readTextSync(join(projectsDir, project.id, `${docKey}.md`)).trim()
        if (!raw) continue
        const remain = MAX_PROJECT_PROMPT - used
        const excerpt = clip(raw, Math.min(remain, 650))
        projChunks.push(`### ${DOC_LABELS[docKey]}\n${excerpt}`)
        used += excerpt.length
      }
      if (projChunks.length > 0) sections.push(projChunks.join('\n'))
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
  })
}

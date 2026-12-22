// Pure prompt builders, JSON parsers, and dispatch formatters for Envisager (Wish Tree).

export const ENVISAGER_MODES = Object.freeze(['project', 'complaint', 'goal', 'blank', 'explore'])
export const MAX_BRIEF_CHARS = 1_950
export const MAX_TITLE_CHARS = 80
export const MAX_SUMMARY_CHARS = 240
export const MAX_RATIONALE_CHARS = 240
export const MAX_LIST_ITEM_CHARS = 240
export const MAX_EXCLUSIONS_IN_PROMPT = 40

const clip = (text, max) => {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (s.length <= max) return s
  return `${s.slice(0, Math.max(0, max - 1)).trimEnd()}…`
}

const clipMultiline = (text, max) => {
  const s = String(text ?? '').trim()
  if (s.length <= max) return s
  return `${s.slice(0, Math.max(0, max - 1)).trimEnd()}…`
}

const MODE_GUIDE = {
  project: 'Explore concrete ways to improve, delight users, or unlock new value in the bound project based on its real state and docs. Zero user text may be provided — infer promising directions directly from context.',
  complaint: 'The user voiced a frustration or pain point. Offer 5 genuinely DIFFERENT strategic ways to resolve it (e.g., eliminate the friction, automate/background it, redesign the workflow, anticipate it ahead of time, make waiting/failure painless) — not 5 paraphrases of the same fix.',
  goal: 'The user named a desired outcome. Map 5 distinct user-facing paths toward achieving that outcome.',
  blank: 'The user does not yet know what they want to build or improve. Use their memory and project landscape to spark 5 grounded, inspiring starting directions.',
  explore: 'Push beyond obvious incremental tweaks. Propose 5 surprising, lateral, high-upside product ideas that still fit the user or project.',
}

function depthGuidance(depth) {
  if (depth <= 1) return 'Depth 1 (Broad directions): keep bubbles wide, distinct, and easy to pick at a glance.'
  if (depth === 2) return 'Depth 2 (Concrete pain points or angles): narrow into specific user moments or opportunities.'
  if (depth === 3) return 'Depth 3 (Specific experiences): describe tangible flows or features the user can picture immediately.'
  return 'Depth 4+ (Actionable wishes): make each bubble crisp and concrete enough to build or prototype right away (set "ready": true when directly actionable).'
}

function extractJsonObject(raw) {
  const text = String(raw ?? '').trim()
  const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```$/i.exec(text)?.[1]
  for (const candidate of [text, fenced]) {
    if (candidate === undefined) continue
    const start = candidate.indexOf('{')
    const end = candidate.lastIndexOf('}')
    if (start === -1 || end < start) continue
    try {
      const parsed = JSON.parse(candidate.slice(start, end + 1))
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return { ok: true, value: parsed }
    } catch {
      // try next candidate
    }
  }
  return { ok: false, error: 'Response did not contain a valid JSON object' }
}

export function buildGrowPrompt({
  mode = 'project',
  depth = 1,
  scope,
  context = '',
  branchKnowledge = '',
  pathNodes = [],
  selectedNodes = [],
  userNote = '',
  exclusions = [],
  seenTitles = [],
  language,
  initialPrompt = '',
  deepToolsEnabled = false,
}) {
  const safeMode = ENVISAGER_MODES.includes(mode) ? mode : 'project'
  const system = [
    'You are Envisager, a collaborative wish-discovery guide inside a Personal Agent.',
    'Help a user discover what they actually want by presenting EXACTLY 5 orthogonal, clickable "wish bubbles" at each step.',
    '',
    'Rules:',
    '1. Always return EXACTLY 5 bubbles covering genuinely different angles — never 5 rewordings of one idea.',
    '2. Write in plain, human-facing product/experience language. Avoid low-level implementation jargon (no database migrations, cache invalidation, refactors, state management, etc.).',
    '3. Respect every hard exclusion listed by the user. Never propose an excluded direction or a close variant of it.',
    '4. Never repeat any title already shown in this branch (seen titles).',
    '5. Keep each title concise and memorable (3–10 words / 6–18 Chinese characters).',
    '6. Keep each summary to 1 short sentence describing what the user would actually feel or get.',
    '7. Keep rationale to 1 short sentence explaining why this branch is worth exploring.',
    ...(deepToolsEnabled
      ? ['8. Tools are available. Before answering, verify relevant project files, git history, Living Wiki, or OpenWiki pages so directions reflect reality. Include optional "evidence": ["file or wiki ref"] per bubble.']
      : []),
    `${deepToolsEnabled ? '9' : '8'}. Output ONE raw JSON object only, with NO markdown prose around it:`,
    `{"bubbles":[{"title":"...","summary":"...","rationale":"...","ready":false${deepToolsEnabled ? ',"evidence":["..."]' : ''}}]}`,
    ...(language ? [`${deepToolsEnabled ? '10' : '9'}. Write all bubble text in ${language}.`] : []),
  ].join('\n')

  const parts = [
    `Mode: ${safeMode} — ${MODE_GUIDE[safeMode]}`,
    `Step: ${depthGuidance(depth)}`,
    `Scope: ${scope?.label ?? 'General'} (${scope?.kind ?? 'blank'})`,
  ]
  if (initialPrompt && initialPrompt.trim() !== '') {
    parts.push(`Initial user input:\n${initialPrompt.trim()}`)
  }
  if (pathNodes.length > 0) {
    const trail = pathNodes.map((n, idx) => `${idx + 1}. ${n.title}${n.summary ? ` — ${n.summary}` : ''}`).join('\n')
    parts.push(`Chosen path so far:\n${trail}`)
  }
  if (selectedNodes.length > 1) {
    const merged = selectedNodes.map(n => `- ${n.title}${n.summary ? `: ${n.summary}` : ''}`).join('\n')
    parts.push(`Combine/synthesize these selected directions into the next 5 options:\n${merged}`)
  }
  if (userNote && userNote.trim() !== '') {
    parts.push(`User added note for this step:\n${userNote.trim()}`)
  }
  if (exclusions.length > 0) {
    const lines = exclusions.slice(-MAX_EXCLUSIONS_IN_PROMPT).map(item => (item.reason ? `- ${item.label} (reason: ${item.reason})` : `- ${item.label}`))
    parts.push(`Hard exclusions (STRICTLY AVOID):\n${lines.join('\n')}`)
  }
  if (seenTitles.length > 0) {
    const lines = seenTitles.slice(-40).map(title => `- ${title}`)
    parts.push(`Already shown titles (do NOT repeat):\n${lines.join('\n')}`)
  }
  if (branchKnowledge && branchKnowledge.trim() !== '') {
    parts.push(branchKnowledge.trim())
  }
  if (context && context.trim() !== '') {
    parts.push(`Project & memory context:\n${context.trim()}`)
  }
  parts.push('Generate the next 5 orthogonal wish bubbles now as JSON only.')
  return { system, user: parts.join('\n\n') }
}

export function buildSynthesizePrompt({ tree, pathNodes = [], exclusions = [], userNote = '', language, context = '', deepToolsEnabled = false }) {
  const system = [
    'You are Envisager. Synthesize the user\'s chosen Wish Tree path into a clear, actionable wish specification.',
    'Keep it grounded in user-facing outcomes, aligned with the project\'s existing architecture/decisions/OpenWiki, and include explicit exclusions as hard constraints.',
    ...(deepToolsEnabled
      ? ['Tools are available. Inspect relevant Living Wiki, OpenWiki, and source files if needed so scope and acceptance criteria do not conflict with existing architecture or decisions.']
      : []),
    'Output ONE raw JSON object only, with NO surrounding prose:',
    '{"title":"...","wish":"...","experience":"...","scope":["..."],"excluded":["..."],"acceptance":["..."]}',
    '- title: crisp 2–6 word name (no punctuation suffix).',
    '- wish: 1–2 sentences stating the user\'s core wish.',
    '- experience: 2–4 sentences describing the concrete user experience from start to finish.',
    '- scope: 2–6 concise bullet strings describing what is included.',
    '- excluded: every direction the user explicitly excluded or ruled out (merge any listed exclusions).',
    '- acceptance: 2–6 concrete, checkable acceptance criteria.',
    ...(language ? [`Write all fields in ${language}.`] : []),
  ].join('\n')

  const parts = [
    `Mode: ${tree?.mode ?? 'project'}`,
    `Scope: ${tree?.scope?.label ?? 'General'}${tree?.scope?.workDir ? ` (${tree.scope.workDir})` : ''}`,
  ]
  if (tree?.initialPrompt) parts.push(`Initial user input:\n${tree.initialPrompt}`)
  if (pathNodes.length > 0) {
    const trail = pathNodes.map((n, idx) => `${idx + 1}. ${n.title}${n.summary ? ` — ${n.summary}` : ''}`).join('\n')
    parts.push(`Selected Wish Tree path:\n${trail}`)
  }
  if (userNote && userNote.trim() !== '') parts.push(`Additional user note:\n${userNote.trim()}`)
  if (exclusions.length > 0) {
    const lines = exclusions.slice(-MAX_EXCLUSIONS_IN_PROMPT).map(item => (item.reason ? `- ${item.label} (${item.reason})` : `- ${item.label}`))
    parts.push(`Explicit exclusions (MUST appear in "excluded"):\n${lines.join('\n')}`)
  }
  if (context && context.trim() !== '') {
    parts.push(`Project, Living Wiki & OpenWiki context:\n${context.trim()}`)
  }
  parts.push('Synthesize the wish specification JSON now.')
  return { system, user: parts.join('\n\n') }
}

export function parseBubblesJson(raw) {
  const parsed = extractJsonObject(raw)
  if (!parsed.ok) return parsed
  const list = Array.isArray(parsed.value.bubbles) ? parsed.value.bubbles : null
  if (list === null || list.length === 0) {
    return { ok: false, error: 'JSON object missing non-empty "bubbles" array' }
  }
  const bubbles = []
  for (const item of list) {
    if (item === null || typeof item !== 'object') continue
    const title = clip(item.title, MAX_TITLE_CHARS)
    if (title === '') continue
    const evidence = Array.isArray(item.evidence)
      ? item.evidence.map(e => clip(e, 140)).filter(Boolean).slice(0, 4)
      : []
    bubbles.push({
      title,
      summary: clip(item.summary ?? item.description ?? '', MAX_SUMMARY_CHARS),
      rationale: clip(item.rationale ?? item.why ?? '', MAX_RATIONALE_CHARS),
      ready: item.ready === true,
      ...(evidence.length > 0 ? { evidence } : {}),
    })
  }
  if (bubbles.length !== 5) {
    return { ok: false, error: `Expected 5 wish bubbles, got ${bubbles.length}` }
  }
  return { ok: true, value: bubbles }
}

function cleanStringList(raw, maxItems = 12) {
  if (!Array.isArray(raw)) return []
  const seen = new Set()
  const out = []
  for (const item of raw) {
    const text = clip(item, MAX_LIST_ITEM_CHARS)
    if (text === '' || seen.has(text)) continue
    seen.add(text)
    out.push(text)
    if (out.length >= maxItems) break
  }
  return out
}

export function parseSynthesisJson(raw, fallbackTitle = 'New Wish') {
  const parsed = extractJsonObject(raw)
  if (!parsed.ok) return parsed
  const obj = parsed.value
  const title = clip(obj.title || fallbackTitle, MAX_TITLE_CHARS) || 'New Wish'
  const wish = clipMultiline(obj.wish ?? '', 600)
  const experience = clipMultiline(obj.experience ?? '', 1_200)
  if (wish === '' && experience === '') {
    return { ok: false, error: 'Synthesis JSON missing "wish" and "experience"' }
  }
  return {
    ok: true,
    value: {
      title,
      wish: wish || experience,
      experience: experience || wish,
      scope: cleanStringList(obj.scope, 10),
      excluded: cleanStringList(obj.excluded, 20),
      acceptance: cleanStringList(obj.acceptance, 10),
    },
  }
}

export function formatGoalBrief(spec, tree, { knowledgeAnchors = [] } = {}) {
  const lines = []
  const title = clip(spec?.title || tree?.title || 'Wish', MAX_TITLE_CHARS)
  const wish = clipMultiline(spec?.wish ?? '', 360)
  const excluded = Array.isArray(spec?.excluded) ? spec.excluded.map(s => clip(s, 140)).filter(Boolean) : []
  const scope = Array.isArray(spec?.scope) ? spec.scope.map(s => clip(s, 140)).filter(Boolean) : []
  const acceptance = Array.isArray(spec?.acceptance) ? spec.acceptance.map(s => clip(s, 140)).filter(Boolean) : []
  const experience = clipMultiline(spec?.experience ?? '', 420)

  const headerParts = [`Wish: ${title}`]
  if (tree?.scope?.workDir) headerParts.push(`Folder: ${tree.scope.workDir}`)
  if (wish) headerParts.push(wish)

  // Always reserve room for hard exclusions so they are never truncated away.
  const excludedBlock = excluded.length > 0
    ? `Constraints / Explicitly excluded:\n${excluded.slice(0, 12).map(x => `- DO NOT: ${x}`).join('\n')}`
    : ''

  lines.push(headerParts.join('\n'))
  if (excludedBlock) lines.push(excludedBlock)

  const optionalBlocks = []
  if (experience && experience !== wish) optionalBlocks.push(`Expected experience:\n${experience}`)
  if (scope.length > 0) optionalBlocks.push(`In scope:\n${scope.slice(0, 8).map(x => `- ${x}`).join('\n')}`)
  if (acceptance.length > 0) optionalBlocks.push(`Acceptance criteria:\n${acceptance.slice(0, 8).map(x => `- ${x}`).join('\n')}`)
  if (Array.isArray(knowledgeAnchors) && knowledgeAnchors.length > 0) {
    optionalBlocks.push(`Knowledge anchors:\n${knowledgeAnchors.slice(0, 5).map(x => `- ${clip(x, 100)}`).join('\n')}`)
  }

  let out = lines.join('\n\n')
  for (const block of optionalBlocks) {
    const candidate = `${out}\n\n${block}`
    if (candidate.length <= MAX_BRIEF_CHARS) {
      out = candidate
    } else {
      const remain = MAX_BRIEF_CHARS - out.length - 4
      if (remain > 60) out = `${out}\n\n${clipMultiline(block, remain)}`
      break
    }
  }
  return clipMultiline(out, MAX_BRIEF_CHARS)
}

export function formatPrototypePrompt(spec, tree, { knowledgeAnchors = [] } = {}) {
  const parts = [
    `Please build a standalone, interactive HTML prototype for this wish, and present it using \`open_canvas\` so I can preview it directly in the side panel.`,
    `# ${clip(spec?.title || tree?.title || 'Wish Prototype', MAX_TITLE_CHARS)}`,
  ]
  if (tree?.scope?.workDir) parts.push(`Context folder: ${tree.scope.workDir}`)
  if (spec?.wish) parts.push(`**Wish**\n${spec.wish}`)
  if (spec?.experience) parts.push(`**Expected experience**\n${spec.experience}`)
  if (Array.isArray(spec?.scope) && spec.scope.length > 0) {
    parts.push(`**In scope**\n${spec.scope.map(x => `- ${x}`).join('\n')}`)
  }
  if (Array.isArray(spec?.excluded) && spec.excluded.length > 0) {
    parts.push(`**Explicitly excluded (must NOT include)**\n${spec.excluded.map(x => `- ${x}`).join('\n')}`)
  }
  if (Array.isArray(spec?.acceptance) && spec.acceptance.length > 0) {
    parts.push(`**Things I want to try in the prototype**\n${spec.acceptance.map(x => `- ${x}`).join('\n')}`)
  }
  if (Array.isArray(knowledgeAnchors) && knowledgeAnchors.length > 0) {
    parts.push(`**Knowledge anchors (use wiki_read / wiki_search if needed)**\n${knowledgeAnchors.slice(0, 5).map(x => `- ${clip(x, 120)}`).join('\n')}`)
  }
  parts.push('Keep it self-contained in one HTML file (mock data is fine), make it feel real and clickable, and do not modify existing production code unless needed to save the prototype file.')
  return parts.join('\n\n')
}

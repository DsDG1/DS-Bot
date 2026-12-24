// Pure transcript helpers moved out of parts.js:
// question/handoff card replies, chat history entries, note heading normalization,
// orphan tool-use error detection, and the held-back startup delay parser.
import { INPUT_CONTENT_BLOCKED, normalizeFailureCode } from './overload.js'
import { REPLY_KIND, SOURCE_KIND } from './constants.js'
import { imChannelNameOfSource } from './context-messages.js'
import { RESUME_DELAY_MS } from './resume.js'
import { reminderPrompts, textOf } from './text.js'
import { readViewReply, viewCardText, viewReplyText } from '../deep-view/core.js'
// An ask_user card as the user saw it. The user's reply is often just an option label,
// which means nothing without the card. Arguments the tool would refuse (no question,
// options that are not { label } objects) showed no card, so they give no text.
export function cardText(args) {
  let card = args
  if (typeof card === 'string') {
    try { card = JSON.parse(card) } catch { return '' }
  }
  const question = typeof card?.question === 'string' ? card.question.trim() : ''
  const given = Array.isArray(card?.options) ? card.options : []
  if (given.some(option => typeof option?.label !== 'string')) return ''
  const options = given.map(option => option.label.trim()).filter(Boolean)
  if (question === '' || options.length === 0) return ''
  const detail = typeof card.detail === 'string' ? card.detail.trim() : ''
  return `[Question card] ${question}${detail ? ` (${detail})` : ''}\nOptions: ${options.join(' / ')}`
}

// What one event adds to a Bot's chat history: an answer of the Bot's (its text, or a
// question card), or a message from the user (`who: 'user'`) or another Bot
// (`who: 'bot'`) that the answers after it belong to. Context that other plugins append
// (time, attachments) adds nothing. Setup kickoffs, handoff packages, and, in an own
// chat, group turns from before group Sessions existed show no text, and drop the
// answers to them.
// The user's answer to an ask_user card. The message carries the question with the
// answer, so the answer still makes sense after a checkpoint drops the card.
export function questionReply(question, answer) {
  const labels = new Set((question?.options ?? []).map(option => option.label))
  const picked = (Array.isArray(answer?.selected) ? answer.selected : []).filter(label => typeof label === 'string' && labels.has(label))
  const selected = question?.multiSelect === true ? [...new Set(picked)] : picked.slice(0, 1)
  const custom = typeof answer?.custom === 'string' ? answer.custom.trim() : ''
  if (selected.length === 0 && custom === '') return undefined
  const callId = question.callId ?? question.id
  const asked = {
    id: question.id,
    question: question.question,
    ...(question.detail ? { detail: question.detail } : {}),
    options: question.options,
    multiSelect: question.multiSelect === true,
  }
  const given = { id: question.id, selected, ...(custom !== '' ? { custom } : {}) }
  return {
    text: JSON.stringify({ kind: 'answer_to_pending_question', tool: 'ask_user', callId, questions: [asked], answers: [given] }),
    source: { kind: REPLY_KIND, callId, ...(typeof question?.rootCallId === 'string' && question.rootCallId !== '' ? { rootCallId: question.rootCallId } : {}), outcome: 'answered' },
  }
}


// The user's answer to a browser_handoff card: they finished the step, skipped it,
// or only gave the browser back from its panel. The message carries the reason with
// the answer, so it still makes sense after a checkpoint drops the card.
export function handoffReply(hold, outcome) {
  const settled = outcome === 'done' ? 'done' : outcome === 'skip' ? 'skipped' : 'returned'
  const callId = hold.callId
  const message = settled === 'skipped'
    ? 'The user skipped this step and gave the browser back. Do not retry it. Do what you can without it, or tell the user you cannot.'
    : settled === 'done'
      ? 'The user finished this step and gave the browser back. Carry on from where you stopped. Take a browser_snapshot first to see the page.'
      : 'The user gave the browser back. Do not assume this step is finished. Take a browser_snapshot to see the page, then carry on or ask the user what remains.'
  return {
    text: JSON.stringify({
      kind: 'answer_to_pending_handoff',
      tool: 'browser_handoff',
      callId,
      reason: hold.reason,
      ...(hold.note ? { note: hold.note } : {}),
      outcome: settled,
      message,
    }),
    source: { kind: REPLY_KIND, callId, ...(typeof hold?.rootCallId === 'string' && hold.rootCallId !== '' ? { rootCallId: hold.rootCallId } : {}), outcome: 'answered' },
  }
}

export function readReply(text) {
  let value
  try { value = JSON.parse(text) } catch { return undefined }
  if (value?.kind === 'answer_to_pending_handoff') {
    if (typeof value.callId !== 'string' || typeof value.reason !== 'string') return undefined
    return { handoff: { callId: value.callId, reason: value.reason, note: typeof value.note === 'string' ? value.note : '', outcome: value.outcome === 'skipped' || value.outcome === 'returned' ? value.outcome : 'done' } }
  }
  const viewReplyData = readViewReply(text)
  if (viewReplyData !== undefined) {
    return typeof value.issueReportResult === 'string' ? { ...viewReplyData, issueReportResult: value.issueReportResult } : viewReplyData
  }
  const questions = Array.isArray(value?.questions) ? value.questions.filter(item => typeof item?.id === 'string' && typeof item.question === 'string') : []
  if (questions.length === 0) return undefined
  const answers = (Array.isArray(value.answers) ? value.answers : []).filter(item => typeof item?.id === 'string' && Array.isArray(item.selected))
  return { questions, answers }
}

export function replyText(text) {
  const reply = readReply(text)
  if (reply === undefined) return text
  if (reply.handoff !== undefined) {
    const { reason, note, outcome } = reply.handoff
    return `[Browser handoff] ${note === '' ? reason : `${reason} — ${note}`}\nAnswer: ${outcome}`
  }
  if (reply.views !== undefined) {
    const answer = viewReplyText(text)
    return reply.issueReportResult === undefined ? answer : `${answer}\n${reply.issueReportResult}`
  }
  return reply.questions.map((question) => {
    const answer = reply.answers.find(item => item.id === question.id)
    const values = [...(answer?.selected ?? []), ...(answer?.custom ? [answer.custom] : [])]
    return `[Answer to question card] ${question.question}\nAnswer: ${values.length > 0 ? values.join(', ') : '(skipped)'}`
  }).join('\n\n')
}

export function historyEntry(event, group) {
  if (event.type === 'assistant/message') {
    const text = textOf(event.data?.message?.content)
    return text === '' ? undefined : { answer: true, text }
  }
  // Cards only show in an own chat. A PTC program's sub-call asks too.
  const named = (event.type === 'tool/call' || event.type === 'tool/ptc-dispatch-start') ? event.data?.name : undefined
  if ((named === 'ask_user' || named === 'show_view') && !group) {
    const text = named === 'ask_user' ? cardText(event.data.arguments) : viewCardText(event.data.arguments)
    return text === '' ? undefined : { answer: true, text }
  }
  const source = event.data?.source
  if (event.type === 'user/message' && source?.kind === REPLY_KIND) {
    const via = imChannelNameOfSource(source)
    return { answer: false, who: 'user', text: replyText(textOf(event.data.content)), keepAnswers: true, ...(via === undefined ? {} : { via }) }
  }
  if (event.type === 'user/message' && source?.kind === 'schedule') {
    const prompts = reminderPrompts(textOf(event.data.content))
    const text = prompts.length > 0 ? `[Scheduled reminder] ${prompts.join(' · ')}` : textOf(event.data.content)
    return text === '' ? undefined : { answer: false, who: 'bot', text, keepAnswers: true }
  }
  if (event.type !== 'user/message' || (source?.kind !== 'user' && source?.kind !== SOURCE_KIND)) return undefined
  const text = textOf(event.data.content)
  const ours = source.kind === SOURCE_KIND
  const skipped = (ours && (source.handoff === true || source.role === 'kickoff' || source.role === 'goal' || source.role === 'task-handoff')) || (!group && text.startsWith('[Group chat'))
  // A turn that went on after a handoff did real work, so its answers stay.
  const via = ours ? undefined : imChannelNameOfSource(source)
  return { answer: false, who: ours ? 'bot' : 'user', text: skipped ? '' : text, keepAnswers: !skipped || (ours && source.resume === true), ...(via === undefined ? {} : { via }) }
}

// Iterates Markdown lines outside CommonMark fenced code blocks (` ``` ` / `~~~`).
// Backtick openers reject info strings containing backticks so inline code spans like
// ```foo``` are never misread as opening fences.
export function forEachOutsideFence(lines, fn) {
  let fenceChar = ''
  let fenceLen = 0
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (fenceChar === '') {
      const open = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/.exec(line)
      if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
        fenceChar = open[1][0]
        fenceLen = open[1].length
        continue
      }
      fn(line, i)
    } else {
      const close = new RegExp(`^ {0,3}${fenceChar === '`' ? '`' : '~'}{${fenceLen},}[ \\t]*$`)
      if (close.test(line)) {
        fenceChar = ''
        fenceLen = 0
      }
    }
  }
}

// A note with every heading in order but some translated (e.g. "## 目标" for "## Goals")
// gets the headings as written, so the note is not thrown away over its headings alone.
// A known heading in another place (repeated or out of order) keeps the note as it is.
export function canonicalHeadings(note, names) {
  const lines = note.split('\n')
  const at = []
  forEachOutsideFence(lines, (line, index) => {
    if (/^##\s+\S/.test(line)) at.push(index)
  })
  const heading = index => lines[index].replace(/^##\s+/, '').trim()
  if (at.length !== names.length || at.every((index, n) => heading(index) === names[n])) return note
  if (at.some((index, n) => names.includes(heading(index)) && heading(index) !== names[n])) return note
  at.forEach((index, n) => { lines[index] = `## ${names[n]}` })
  return lines.join('\n')
}

const NOTE_HEADING_ALIASES = new Map([
  ['goals', 'Goals'],
  ['goal', 'Goals'],
  ['目标', 'Goals'],
  ['用户目标', 'Goals'],
  ['当前目标', 'Goals'],
  ['核心目标', 'Goals'],
  ['constraints and preferences', 'Constraints and preferences'],
  ['constraints & preferences', 'Constraints and preferences'],
  ['约束与偏好', 'Constraints and preferences'],
  ['约束和偏好', 'Constraints and preferences'],
  ['约束及偏好', 'Constraints and preferences'],
  ['偏好与约束', 'Constraints and preferences'],
  ['约束与要求', 'Constraints and preferences'],
  ['规则与偏好', 'Constraints and preferences'],
  ['限制与偏好', 'Constraints and preferences'],
  ['progress', 'Progress'],
  ['进展', 'Progress'],
  ['进度', 'Progress'],
  ['当前进展', 'Progress'],
  ['工作进展', 'Progress'],
  ['完成进度', 'Progress'],
  ['decisions', 'Decisions'],
  ['decision', 'Decisions'],
  ['决策', 'Decisions'],
  ['决定', 'Decisions'],
  ['已做决策', 'Decisions'],
  ['关键决策', 'Decisions'],
  ['决策记录', 'Decisions'],
  ['facts to keep', 'Facts to keep'],
  ['key facts', 'Facts to keep'],
  ['需要保留的事实', 'Facts to keep'],
  ['保留的事实', 'Facts to keep'],
  ['关键事实', 'Facts to keep'],
  ['重要事实', 'Facts to keep'],
  ['保留事实', 'Facts to keep'],
  ['事实', 'Facts to keep'],
  ['事实记录', 'Facts to keep'],
  ['open threads', 'Open threads'],
  ['未完事项', 'Open threads'],
  ['待办事项', 'Open threads'],
  ['开放事项', 'Open threads'],
  ['未决事项', 'Open threads'],
  ['进行中事项', 'Open threads'],
  ['待跟进事项', 'Open threads'],
  ['未完成事项', 'Open threads'],
  ['next step', 'Next step'],
  ['next steps', 'Next step'],
  ['下一步', 'Next step'],
  ['下一步行动', 'Next step'],
  ['下步行动', 'Next step'],
  ['下步计划', 'Next step'],
  ['下一步计划', 'Next step'],
  ['接下来', 'Next step'],
  ['where to look', 'Where to look'],
  ['查找线索', 'Where to look'],
  ['检索线索', 'Where to look'],
  ['查阅位置', 'Where to look'],
  ['参考位置', 'Where to look'],
  ['去哪找', 'Where to look'],
  ['查找位置', 'Where to look'],
  ['定位线索', 'Where to look'],
])

// Unwrap only when the opening fence on line 1 stays open until the very last line,
// never when a note starts and ends with two separate code blocks.
function stripOuterFence(text) {
  const trimmed = text.trim()
  const lines = trimmed.split(/\r?\n/)
  if (lines.length < 3) return trimmed
  const open = /^(`{3,}|~{3,})(?:markdown|md|text)?[ \t]*$/i.exec(lines[0])
  if (!open) return trimmed
  const fenceChar = open[1][0]
  const fenceLen = open[1].length
  const closeRe = new RegExp(`^ {0,3}${fenceChar === '`' ? '`' : '~'}{${fenceLen},}[ \\t]*$`)
  if (!closeRe.test(lines[lines.length - 1])) return trimmed
  for (let i = 1; i < lines.length - 1; i += 1) {
    if (closeRe.test(lines[i])) return trimmed
  }
  return lines.slice(1, -1).join('\n').trim()
}

const PURE_CJK_GLOSS = /^[\u4e00-\u9fff\s、与和及的]+$/

function matchNoteHeading(rawHeading, allowed) {
  const cleanPiece = value => value.trim()
    .replace(/^\*{1,2}(.+?)\*{1,2}$/, '$1')
    .replace(/^_{1,2}(.+?)_{1,2}$/, '$1')
    .replace(/[:：]\s*$/, '')
    .trim()
  const cleaned = cleanPiece(
    cleanPiece(rawHeading)
      .replace(/^(?:(?:\(?\d{1,2}\)?|[一二三四五六七八])[.、)）]\s*|（\d{1,2}）\s*)/, ''),
  )
  if (cleaned === '') return undefined
  const direct = NOTE_HEADING_ALIASES.get(cleaned.toLowerCase())
  if (direct !== undefined && allowed.has(direct)) return direct
  // Parenthetical gloss, e.g. "Goals (目标)" or "**Goals**（目标）".
  const stripped = cleanPiece(cleaned.replace(/\s*[（(][^()（）]{1,40}[)）]\s*$/, ''))
  const fromGloss = NOTE_HEADING_ALIASES.get(stripped.toLowerCase())
  if (fromGloss !== undefined && allowed.has(fromGloss)) return fromGloss
  // Two-part bilingual heading only, e.g. "决策 / Decisions" or "Goals — 目标与范围".
  // Reject arbitrary subheadings like "PR #123 — Decisions".
  const parts = stripped.split(/\s*(?:\/|—|–|--|\|)\s*/).map(cleanPiece).filter(Boolean)
  if (parts.length === 2) {
    const first = NOTE_HEADING_ALIASES.get(parts[0].toLowerCase())
    const second = NOTE_HEADING_ALIASES.get(parts[1].toLowerCase())
    if (first !== undefined && first === second && allowed.has(first)) return first
    if (first !== undefined && allowed.has(first) && PURE_CJK_GLOSS.test(parts[1])) return first
    if (second !== undefined && allowed.has(second) && PURE_CJK_GLOSS.test(parts[0])) return second
  }
  return undefined
}

// Normalizes real-world model heading drift (outer code fence, numbered/bold/bilingual/Chinese
// headings) to the canonical English `## <Name>` form before falling back to positional mapping.
export function normalizeNoteHeadings(raw, names) {
  const unwrapped = stripOuterFence(String(raw ?? ''))
  if (unwrapped === '') return ''
  const allowed = new Set(names)
  const lowerToCanonical = new Map(names.map(name => [name.toLowerCase(), name]))
  const lines = unwrapped.split('\n')
  const seen = new Set()
  // Pre-seed with column-0 canonical headings outside code fences (matching missingSections)
  // so subheadings earlier in an already-valid note are never hijacked, while indented
  // headings (1-3 spaces) still normalize cleanly to column 0.
  forEachOutsideFence(lines, (line) => {
    const match = /^#{1,4}\s*([^#\n]+?)\s*:?\s*$/.exec(line)
    if (!match) return
    const canonical = lowerToCanonical.get(match[1].trim().toLowerCase())
    if (canonical !== undefined) seen.add(canonical)
  })
  if (seen.size === allowed.size) return unwrapped
  let changed = false
  forEachOutsideFence(lines, (line, i) => {
    const headingMatch = /^ {0,3}#{1,4}\s+(.+?)\s*#*$/.exec(line)
      ?? /^ {0,3}\*\*([^*\n]{2,80})\*\*\s*[:：]?\s*$/.exec(line)
    if (!headingMatch) return
    const canonical = matchNoteHeading(headingMatch[1], allowed)
    if (canonical === undefined || seen.has(canonical)) return
    seen.add(canonical)
    const next = `## ${canonical}`
    if (lines[i] !== next) {
      lines[i] = next
      changed = true
    }
  })
  const normalized = changed ? lines.join('\n') : unwrapped
  return canonicalHeadings(normalized, names)
}

const ORPHAN_TOOL_USE_ELIGIBLE_CODES = new Set(['INVALID_REQUEST', 'BAD_REQUEST', 'INVALID_REPLAY_STATE', 'PI_AI_ERROR', 'UNKNOWN', ''])
const ORPHAN_TOOL_USE_PATTERNS = [
  // Anthropic Messages API & Anthropic-compatible gateways (#2841)
  /`?tool_use`?\s+ids?\s+(?:were\s+found|found)\s+without\s+`?tool_result`?/i,
  /unexpected\s+`?tool_use_id`?\s+found\s+in\s+`?tool_result`?/i,
  /`?tool_result`?\s+blocks?\s+must\s+have\s+(?:a\s+)?corresponding\s+`?tool_use`?/i,
  /`?tool_use`?\s+blocks?\s+must\s+(?:be\s+immediately\s+followed\s+by|have\s+(?:a\s+)?(?:matching|corresponding))\s+`?tool_result`?/i,
  /duplicate\s+(?:`?tool_use`?|`?tool_call`?)\s*id/i,
  // OpenAI Chat Completions / Responses API & OpenAI-compatible gateways
  /assistant\s+message\s+with\s+['"`]?tool_calls['"`]?\s+must\s+be\s+followed\s+by\s+tool\s+messages/i,
  /messages?\s+with\s+role\s+['"`]?tool['"`]?\s+must\s+be\s+a\s+response\s+to\s+a\s+prece{1,2}ding\s+message\s+with\s+['"`]?tool_calls['"`]?/i,
  /insufficient\s+tool\s+messages\s+following\s+['"`]?tool_calls['"`]?/i,
  /tool_call_ids?\s+(?:did\s+not\s+have\s+response\s+messages|not\s+found|missing|mismatch)/i,
  /no\s+tool\s+(?:output|result)\s+found\s+for\s+(?:function|tool)\s+call/i,
  /no\s+(?:tool|function)\s+call\s+found\s+for\s+(?:function|tool)\s+call\s+output/i,
  // DeepSeek Messages adapter (dsh-llm-deepseek)
  /DeepSeek\s+Messages\s+(?:tool\s+calls\s+need\s+immediate\s+results|history\s+ends\s+with\s+unresolved\s+tools|tool\s+result\s+has\s+no\s+matching\s+call|duplicate\s+tool\s+call\s+id)/i,
  // AWS Bedrock Converse API
  /Expected\s+`?toolResult`?\s+blocks?\s+at\s+messages\.\d+/i,
  /number\s+of\s+`?toolResult`?\s+blocks?\s+at\s+messages\.\d+\s+exceeds/i,
  // Google Gemini / Vertex AI
  /number\s+of\s+function\s+response\s+parts\s+is\s+equal\s+to\s+the\s+number\s+of\s+function\s+call\s+parts/i,
  /function\s+(?:response|call)\s+turn\s+comes?\s+immediately\s+after\s+a\s+function\s+call\s+turn/i,
]

// Detects provider/adapter 400 errors caused by orphan tool_use blocks without
// immediately following tool_result blocks (or mismatched/duplicate tool call ids).
export function isOrphanToolUseError(error) {
  const seen = new Set()
  let current = error
  for (let depth = 0; current !== undefined && current !== null && depth < 8; depth += 1) {
    if (typeof current === 'object') {
      if (seen.has(current)) break
      seen.add(current)
    }
    const candidate = typeof current === 'object' && current.failure !== undefined ? current.failure : current
    if (candidate !== undefined && candidate !== null && typeof candidate === 'object') {
      if (normalizeFailureCode(candidate) === INPUT_CONTENT_BLOCKED) return false
    }
    const code = candidate?.code ?? current?.code
    const status = candidate?.status ?? candidate?.statusCode ?? current?.status ?? current?.statusCode
    const message = typeof candidate === 'string'
      ? candidate
      : String(candidate?.message ?? current?.message ?? '')
    const codeOk = code === undefined || (typeof code === 'string' && ORPHAN_TOOL_USE_ELIGIBLE_CODES.has(code))
    const statusOk = status === undefined || status === 400 || status === 422
    if (codeOk && statusOk && message !== '' && ORPHAN_TOOL_USE_PATTERNS.some(pattern => pattern.test(message))) {
      return true
    }
    current = typeof current === 'object' ? (current.cause ?? current.failure?.cause) : undefined
  }
  return false
}

const MAX_SET_TIMEOUT_MS = 2_147_483_647

// Normalizes `config.heldBackStartupDelayMs`:
// - `null` or `Infinity` disables the startup timer (`null`);
// - finite numbers >= 0 are clamped to Node's max signed 32-bit timer delay;
// - any other value (`undefined`, negative, `NaN`, non-number) falls back to `RESUME_DELAY_MS`.
export function resolveHeldBackStartupDelayMs(raw) {
  if (raw === null || raw === Infinity) return null
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return Math.min(raw, MAX_SET_TIMEOUT_MS) || 0
  }
  return RESUME_DELAY_MS
}


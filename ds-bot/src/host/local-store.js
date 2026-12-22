// Shared persistence, parsing, and bounded-read helpers for the locally maintained
// Personal Assistant modules. Keeping them here avoids touching upstream helper files.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, open, readFile, unlink } from 'node:fs/promises'
import { StringDecoder } from 'node:string_decoder'
import { replaceFile, writeFileFlushed } from './files.js'

export const isPrivateBot = bot => bot?.private === true || Boolean(bot?.keptPrivate)

export const clipText = (text, max) => String(text ?? '').trim().slice(0, max)

export function readJsonSync(filePath, fallback) {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : fallback
  } catch {
    return fallback
  }
}

export async function readJson(filePath, fallback) {
  try {
    const parsed = JSON.parse(await readFile(filePath, 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : fallback
  } catch {
    return fallback
  }
}

export async function writeTextAtomic(filePath, dirPath, data) {
  await mkdir(dirPath, { recursive: true })
  const tempPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  try {
    await writeFileFlushed(tempPath, data, 'utf8')
    await replaceFile(tempPath, filePath)
  } catch (error) {
    await unlink(tempPath).catch(() => {})
    throw error
  }
}

export async function writeJsonAtomic(filePath, dirPath, value) {
  await writeTextAtomic(filePath, dirPath, `${JSON.stringify(value, null, 2)}\n`)
}

export function createWriteQueue() {
  let chain = Promise.resolve()
  return fn => {
    const next = chain.then(fn, fn)
    chain = next.catch(() => {})
    return next
  }
}

export function parseJsonObject(raw) {
  const text = String(raw ?? '').trim()
  const fencedMatch = /```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```/i.exec(text)
  const fenced = fencedMatch?.[1]
  for (const candidate of [fenced, text]) {
    if (candidate === undefined) continue
    const start = candidate.indexOf('{')
    const end = candidate.lastIndexOf('}')
    if (start === -1 || end < start) continue
    try {
      const parsed = JSON.parse(candidate.slice(start, end + 1))
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch {
      // try next candidate
    }
  }
  return undefined
}

// Reads at most maxBytes from the start of a file. Context collectors must not
// load an arbitrarily large README or memory file only to truncate it in memory.
export async function readTextPrefix(filePath, maxBytes) {
  const limit = Number.isFinite(maxBytes) ? Math.floor(maxBytes) : 0
  if (limit <= 0) return ''
  let handle
  try {
    handle = await open(filePath, 'r')
    const info = await handle.stat()
    if (!info.isFile() || info.size <= 0) return ''
    const size = Math.min(info.size, limit)
    const buffer = Buffer.allocUnsafe(size)
    const { bytesRead } = await handle.read(buffer, 0, size, 0)
    const decoder = new StringDecoder('utf8')
    const text = decoder.write(buffer.subarray(0, bytesRead))
    return info.size <= limit ? `${text}${decoder.end()}` : text
  } catch {
    return ''
  } finally {
    await handle?.close().catch(() => {})
  }
}

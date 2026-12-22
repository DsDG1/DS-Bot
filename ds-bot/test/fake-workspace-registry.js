// Minimal in-memory stand-in for @deepseek-ai/dsh-workspace's ctx.workspaceRegistry
// so host-module tests can exercise the real project/workspace integration.
import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import { realpath, stat } from 'node:fs/promises'

function makeWorkspace(id, path, title) {
  const now = new Date().toISOString()
  const record = {
    id,
    path,
    title,
    createdAt: now,
    updatedAt: now,
    sessionIds: [],
  }
  return {
    get id() { return record.id },
    get path() { return record.path },
    get title() { return record.title },
    get createdAt() { return record.createdAt },
    get updatedAt() { return record.updatedAt },
    get sessionIds() { return record.sessionIds },
    async setTitle(next) {
      record.title = String(next)
      record.updatedAt = new Date().toISOString()
    },
    async attachSession(sessionId) {
      if (!record.sessionIds.includes(sessionId)) record.sessionIds = [sessionId, ...record.sessionIds]
      record.updatedAt = new Date().toISOString()
    },
    async status() {
      try {
        return (await stat(record.path)).isDirectory() ? 'ok' : 'missing-dir'
      } catch {
        return 'missing-dir'
      }
    },
  }
}

export function createFakeWorkspaceRegistry() {
  const items = []
  const canonical = path => realpath(path).catch(() => undefined)

  return {
    list() {
      return [...items]
    },
    get(id) {
      return items.find(workspace => workspace.id === id)
    },
    async resolveByPath(path) {
      const resolved = await canonical(path)
      if (resolved === undefined) return undefined
      return items.find(workspace => workspace.path === resolved)
    },
    async create(path, title) {
      const resolved = await canonical(path)
      if (resolved === undefined) throw new Error(`cannot create a workspace at '${path}': path does not resolve`)
      const existing = items.find(workspace => workspace.path === resolved)
      if (existing !== undefined) return existing
      const workspace = makeWorkspace(randomUUID(), resolved, title || basename(resolved) || resolved)
      items.unshift(workspace)
      return workspace
    },
    async delete(id) {
      const index = items.findIndex(workspace => workspace.id === id)
      if (index === -1) return false
      items.splice(index, 1)
      return true
    },
    async insertBefore(id, beforeId) {
      const index = items.findIndex(workspace => workspace.id === id)
      if (index === -1) return null
      const [workspace] = items.splice(index, 1)
      const anchor = beforeId === undefined ? -1 : items.findIndex(candidate => candidate.id === beforeId)
      items.splice(anchor === -1 ? items.length : anchor, 0, workspace)
      return items.map(candidate => candidate.id)
    },
  }
}

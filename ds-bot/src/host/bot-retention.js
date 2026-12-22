// Temporary Bot retention. Recycling is a soft removal: the Bot record, group
// memberships and Session coordinates stay in state.json while DSH Sessions are
// archived. Memory, pair ledgers, notes and secrets deliberately stay in place so a
// restore does not need to reconstruct them from a destructive delete.
import { openSessions, retiredTaskSessionIds, isActiveTask } from './threads.js'
import { recyclePolicy } from './recycle-policy.js'

const own = (table, key) => (table != null && Object.hasOwn(table, key) ? table[key] : undefined)
const clone = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)))
const validId = value => (typeof value === 'string' && value !== '' ? value : undefined)
const OPEN_GROUP_TASKS = new Set(['active', 'review', 'blocked'])
const LIVE_GOALS = new Set(['drafting', 'active', 'paused'])

const GUARD_MESSAGES = {
  persistent: 'Make another Bot persistent before recycling this one.',
  private: 'Private Bots are excluded from recycling.',
  busy: 'Wait for this Bot’s turns, tasks and approvals to finish before recycling it.',
  coordination: 'Wait for this Bot’s unfinished Bot-to-Bot work before recycling it.',
  goal: 'Finish or stop the group Goal before recycling one of its members.',
  schedule: 'Pause or delete this Bot’s active scheduled tasks before recycling it.',
  main: 'Keep at least one Main Bot before recycling this one.',
  idle: 'This Bot has not been idle for the configured retention period.',
  exempt: 'This Bot is exempt from automatic recycling.',
}

export function createBotRetention(rt, { state, deleting, followMemberNames, deleteBot }) {
  const { ctx } = rt
  const config = rt.config ?? {}
  const policy = recyclePolicy(config)
  const sweepMs = Number.isFinite(config.recycleSweepMs) && config.recycleSweepMs > 0
    ? config.recycleSweepMs
    : 60 * 60_000
  const startupDelayMs = Number.isFinite(config.recycleStartupDelayMs) && config.recycleStartupDelayMs >= 0
    ? config.recycleStartupDelayMs
    : 30_000
  const activitySaveMs = Number.isFinite(config.recycleActivitySaveMs) && config.recycleActivitySaveMs >= 0
    ? config.recycleActivitySaveMs
    : 1_000
  const purging = new Set()
  let activityTimer
  let activityDirty = false
  let activitySave = Promise.resolve()
  let sweeping
  let disposed = false

  const botOf = id => own(state.bots, id)
  const roomOf = id => own(state.rooms, id)
  const roomsOf = botId => Object.values(state.rooms ?? {}).filter(room => {
    if (room?.members?.includes(botId)) return true
    return Object.values(room ?? {}).some(value => (
      value !== null && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, botId)
    ))
  })

  function ownSessionIds(bot) {
    return new Set([
      bot?.id,
      bot?.sessionId,
      rt.chatOf?.(bot?.id),
      ...(bot?.segments ?? []).map(segment => segment?.sessionId),
      ...openSessions(bot),
      ...retiredTaskSessionIds(bot),
    ].map(validId).filter(Boolean))
  }

  function roomSessionIds(room, botId) {
    return new Set([
      room?.sessions?.[botId],
      ...(room?.segments?.[botId] ?? []).map(segment => segment?.sessionId),
    ].map(validId).filter(Boolean))
  }

  function sessionIdsOf(bot, rooms = roomsOf(bot.id)) {
    const ids = ownSessionIds(bot)
    for (const room of rooms) {
      for (const id of roomSessionIds(room, bot.id)) ids.add(id)
    }
    return ids
  }

  function currentActiveSessionIds(bot) {
    const ids = new Set([
      validId(bot?.sessionId) ?? validId(bot?.id),
      validId(rt.chatOf?.(bot?.id)),
      ...openSessions(bot).map(validId),
    ].filter(Boolean))
    for (const room of roomsOf(bot.id)) ids.add(validId(room.sessions?.[bot.id]))
    return new Set([...ids].filter(Boolean))
  }

  function entrySessionIds(entry) {
    const ids = ownSessionIds(entry.bot)
    for (const room of entry.rooms ?? []) {
      ids.add(validId(room.data?.sessions))
      for (const segment of room.data?.segments ?? []) ids.add(validId(segment?.sessionId))
    }
    return new Set([...ids].filter(Boolean))
  }

  function currentEntrySessionIds(entry) {
    const ids = new Set([
      validId(entry.bot?.sessionId) ?? validId(entry.bot?.id),
      validId(rt.chatOf?.(entry.id)),
      ...openSessions(entry.bot).map(validId),
    ].filter(Boolean))
    for (const room of entry.rooms ?? []) ids.add(validId(room.data?.sessions))
    return new Set([...ids].filter(Boolean))
  }

  function ensurePersistent() {
    if (typeof state.persistentBotId === 'string' && botOf(state.persistentBotId) !== undefined) return state.persistentBotId
    const mainBotIds = Array.isArray(state.mainBotIds) ? state.mainBotIds : []
    const fallback = mainBotIds.find(id => botOf(id) !== undefined)
      ?? Object.values(state.bots ?? {}).reduce((oldest, bot) => (
        oldest === undefined || (bot.createdAt ?? 0) < (oldest.createdAt ?? 0) ? bot : oldest
      ), undefined)?.id
      ?? null
    state.persistentBotId = fallback
    return fallback
  }

  function queueActivitySave() {
    activityDirty = true
    if (activityTimer !== undefined || disposed) return
    activityTimer = setTimeout(() => {
      activityTimer = undefined
      void flushActivitySave()
    }, activitySaveMs)
    activityTimer.unref?.()
  }

  async function flushActivitySave() {
    if (activityTimer !== undefined) {
      clearTimeout(activityTimer)
      activityTimer = undefined
    }
    while (activityDirty || activitySave) {
      if (activitySave) {
        await activitySave
        activitySave = undefined
        if (!activityDirty || disposed) return
      }
      if (!activityDirty || disposed) return
      activityDirty = false
      const pending = rt.save().catch(error => {
        activityDirty = true
        rt.warn?.('ds-bot: saving Bot activity failed: %s', error?.message ?? error)
        if (!disposed) queueActivitySave()
      })
      activitySave = pending
      await pending
      if (activitySave === pending) activitySave = undefined
      if (activityDirty) return
    }
  }

  function noteBotActivity(botId, at = Date.now()) {
    const bot = botOf(botId)
    if (bot === undefined || !Number.isFinite(at) || at <= 0) return
    if (Number.isFinite(bot.lastActivityAt) && bot.lastActivityAt >= at) return
    bot.lastActivityAt = at
    queueActivitySave()
  }

  function noteRoomActivity(roomId, at = Date.now()) {
    const room = roomOf(roomId)
    if (room === undefined) return
    for (const botId of room.members ?? []) noteBotActivity(botId, at)
  }

  function noteSessionActivity(sessionId, at = Date.now()) {
    const botId = rt.selfOf?.(sessionId) ?? rt.chatOwners?.get(sessionId)
    if (typeof botId === 'string') noteBotActivity(botId, at)
    const roomId = rt.roomOwners?.get(sessionId)
      ?? rt.groupOwners?.get(sessionId)?.roomId
      ?? rt.pastOwners?.get(sessionId)?.roomId
    if (typeof roomId === 'string') noteRoomActivity(roomId, at)
  }

  function mainFallback(botId) {
    const persistent = botOf(state.persistentBotId)
    if (persistent !== undefined && persistent.id !== botId && persistent.private !== true) return persistent.id
    return Object.values(state.bots)
      .filter(bot => bot.id !== botId && bot.private !== true)
      .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))[0]?.id
  }

  function synchronousGuard(bot, { automatic = false, now = Date.now() } = {}) {
    if (bot === undefined) return 'missing'
    if (state.persistentBotId === bot.id) return 'persistent'
    if (bot.private === true) return 'private'
    if (automatic && bot.autoRecycle === false) return 'exempt'
    if (automatic && now - (bot.lastActivityAt ?? bot.createdAt ?? now) < policy.idleMs) return 'idle'
    if ((bot.tasks ?? []).some(isActiveTask)) return 'busy'

    const rooms = roomsOf(bot.id)
    const sessionIds = sessionIdsOf(bot, rooms)
    for (const sessionId of sessionIds) {
      if (rt.live?.get(sessionId)?.turn !== undefined || rt.hasSubagents?.(sessionId) === true) return 'busy'
      if (rt.waitsForApproval?.(sessionId) === true || rt.hasPendingApproval?.(sessionId) === true) return 'busy'
      if (own(state.questions, sessionId) !== undefined || own(state.views, sessionId) !== undefined) return 'busy'
    }
    for (const room of rooms) {
      if (rt.roomActive?.(room.id) === true) return 'busy'
      if (LIVE_GOALS.has(room.goal?.status)) return 'goal'
      if (Object.values(room.tasks ?? {}).some(task => task?.botId === bot.id && OPEN_GROUP_TASKS.has(task.status))) return 'busy'
    }

    const db = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (db && !db.readonly && !db.isClosed?.()) {
      if ((db.listWorks({ botId: bot.id, activeOnly: true, limit: 1 }) ?? []).length > 0) return 'coordination'
      const openCall = (db.listCalls({ status: 'open', limit: 200 }) ?? []).some(call => (
        call.callerBotId === bot.id || call.calleeBotId === bot.id
      ))
      if (openCall) return 'coordination'
    }
    if (state.mainBotIds.includes(bot.id) && state.mainBotIds.length === 1 && mainFallback(bot.id) === undefined) return 'main'
    return undefined
  }

  async function scheduleGuard(bot, sessionIds) {
    if (typeof rt.scheduleEndpoint !== 'function') return undefined
    const view = await rt.scheduleEndpoint('schedules', {})
    const rooms = new Set(roomsOf(bot.id).map(room => room.id))
    const active = (view?.tasks ?? []).some(task => (
      task?.status === 'active' && (task.botId === bot.id || sessionIds.has(task.sessionId) || rooms.has(task.roomId))
    ))
    return active ? 'schedule' : undefined
  }

  async function guard(bot, options = {}) {
    const synchronous = synchronousGuard(bot, options)
    if (synchronous !== undefined) return synchronous
    return scheduleGuard(bot, sessionIdsOf(bot))
  }

  function guardResult(reason, automatic) {
    if (automatic) return { recycled: false, reason }
    throw Object.assign(new Error(GUARD_MESSAGES[reason] ?? 'This Bot cannot be recycled now.'), {
      code: 'bot/recycle-guard',
      reason,
    })
  }

  function snapshotRoom(room, botId) {
    const data = {}
    for (const [key, value] of Object.entries(room)) {
      if (value === null || typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value, botId)) continue
      data[key] = clone(value[botId])
    }
    const memberIdx = room.members.indexOf(botId)
    return {
      id: room.id,
      name: room.name,
      wasMember: memberIdx >= 0,
      memberIndex: Math.max(0, memberIdx),
      wasAdmin: room.admin === botId,
      data,
    }
  }

  function buildEntry(bot, { automatic, now }) {
    return {
      version: 1,
      id: bot.id,
      name: bot.name,
      reason: automatic ? 'idle' : 'manual',
      recycledAt: now,
      lastActivityAt: bot.lastActivityAt ?? now,
      mainIndex: state.mainBotIds.indexOf(bot.id),
      promoteMainId: state.mainBotIds.includes(bot.id) && state.mainBotIds.length === 1 ? mainFallback(bot.id) : undefined,
      bot: clone(bot),
      rooms: roomsOf(bot.id).map(room => snapshotRoom(room, bot.id)),
    }
  }

  function applyRemoval(entry) {
    const rollbacks = []
    const id = entry.id
    const previousBot = botOf(id)
    const previousMain = state.mainBotIds
    const previousBin = state.recycleBin
    delete state.bots[id]
    state.mainBotIds = state.mainBotIds.filter(botId => botId !== id)
    if (state.mainBotIds.length === 0 && entry.promoteMainId && botOf(entry.promoteMainId) !== undefined) {
      state.mainBotIds = [entry.promoteMainId]
    }
    state.recycleBin = [...state.recycleBin.filter(item => item?.id !== id), entry]
    rollbacks.push(() => {
      if (previousBot === undefined) delete state.bots[id]
      else state.bots[id] = previousBot
      state.mainBotIds = previousMain
      state.recycleBin = previousBin
    })

    for (const saved of entry.rooms) {
      const room = roomOf(saved.id)
      if (room === undefined) continue
      const previousMembers = room.members
      const previousAdmin = room.admin
      room.members = room.members.filter(botId => botId !== id)
      if (room.admin === id) room.admin = null
      const maps = []
      for (const key of Object.keys(saved.data)) {
        const map = room[key]
        if (map === null || typeof map !== 'object' || Array.isArray(map) || !Object.hasOwn(map, id)) continue
        maps.push([map, map[id]])
        delete map[id]
      }
      rollbacks.push(() => {
        room.members = previousMembers
        room.admin = previousAdmin
        for (const [map, value] of maps) map[id] = value
      })
    }
    return () => {
      for (const rollback of rollbacks.reverse()) rollback()
    }
  }

  function removalFingerprint(entry) {
    return JSON.stringify({
      bot: botOf(entry.id),
      bots: Object.values(state.bots).map(bot => [bot.id, bot.name, bot.private === true]),
      mainBotIds: state.mainBotIds,
      persistentBotId: state.persistentBotId,
      recycleBin: state.recycleBin,
      rooms: entry.rooms.map(saved => roomOf(saved.id)),
    })
  }

  async function archiveSessions(sessionIds, archived) {
    for (const sessionId of sessionIds) {
      if (archived.has(sessionId)) continue
      try {
        await ctx.workspaceRegistry.archiveSession(sessionId, { stopActivity: true })
      } catch (error) {
        if (error?.name !== 'WorkspaceUnknownSessionError') throw error
      }
      archived.add(sessionId)
    }
  }

  async function unarchiveSessions(sessionIds) {
    if (typeof ctx.workspaceRegistry.unarchiveSession !== 'function') return
    for (const sessionId of sessionIds) {
      try {
        await ctx.workspaceRegistry.unarchiveSession(sessionId)
      } catch (error) {
        if (error?.name !== 'WorkspaceUnknownSessionError') {
          rt.warn?.('ds-bot: Session %s could not be unarchived: %s', sessionId, error?.message ?? error)
        }
      }
    }
  }

  async function recycleBot(id, { automatic = false, now = Date.now() } = {}) {
    await rt.load()
    await flushActivitySave()
    const bot = botOf(id)
    if (bot === undefined) throw new Error('Unknown Bot')
    if (deleting.has(id)) throw new Error('This Bot is already being changed')
    const initialGuard = await guard(bot, { automatic, now })
    if (initialGuard !== undefined) return guardResult(initialGuard, automatic)
    if (deleting.has(id)) throw new Error('This Bot is already being changed')

    let writeLease
    if (rt.hasLoaded?.() === true && typeof rt.teamWriteLease === 'function' && typeof rt.assertTeamWriteLease === 'function') {
      writeLease = rt.teamWriteLease()
      rt.assertTeamWriteLease(writeLease)
    }
    const archived = new Set()
    let committed = false
    let committedEntry
    let released = false
    deleting.add(id)
    try {
      await rt.waitForRestore?.()
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const current = botOf(id)
        if (current === undefined) throw new Error('Unknown Bot')
        const reason = await guard(current, { automatic, now })
        if (reason !== undefined) {
          throw Object.assign(new Error(GUARD_MESSAGES[reason]), { code: 'bot/recycle-guard', reason })
        }
        const entry = buildEntry(current, { automatic, now })
        const sessionIds = sessionIdsOf(current)
        if (!released) {
          await rt.releaseBot?.(id, [...sessionIds])
          released = true
        }
        await archiveSessions(sessionIds, archived)
        const fingerprint = removalFingerprint(entry)
        const retry = Object.assign(new Error('Bot changed while recycling'), { retryStage: true })
        const assertFresh = () => {
          if (removalFingerprint(entry) !== fingerprint) throw retry
          if (synchronousGuard(botOf(id), { automatic, now }) !== undefined) throw retry
          for (const sessionId of sessionIdsOf(botOf(id))) {
            if (!archived.has(sessionId)) throw retry
          }
        }
        try {
          await rt.save({
            required: true,
            lease: writeLease,
            beforeCommit: assertFresh,
            stage: () => {
              assertFresh()
              return applyRemoval(entry)
            },
            commit: () => {
              applyRemoval(entry)
              committed = true
              committedEntry = entry
            },
          })
          break
        } catch (error) {
          if (error === retry) continue
          throw error
        }
      }
      if (!committed) throw new Error('The Bot kept changing while it was being recycled. Try again when it is idle.')

      await rt.waitForRestore?.()
      const allSessionIds = new Set([...archived, ...entrySessionIds(committedEntry)])
      // A save indexes the still-active Bot before its removal commits. Re-archive after
      // that index settles so an earlier restore cannot leave a recycled Session live.
      await archiveSessions(allSessionIds, new Set())
      for (const sessionId of allSessionIds) rt.releaseSession?.(sessionId, { reason: 'bot-recycled' })
      const touched = committedEntry.rooms.map(saved => roomOf(saved.id)).filter(Boolean)
      await followMemberNames(touched)
      const persistentBefore = state.persistentBotId
      ensurePersistent()
      if (touched.length > 0 || persistentBefore !== state.persistentBotId) await rt.save()
      rt.syncScopedTools?.()
      return { recycled: true, entry: recycleBinEntryView(committedEntry) }
    } catch (error) {
      if (error?.code === 'bot/recycle-guard') {
        if (!committed && botOf(id) !== undefined) await unarchiveSessions(currentActiveSessionIds(botOf(id)))
        return guardResult(error.reason, automatic)
      }
      if (!committed && botOf(id) !== undefined) await unarchiveSessions(currentActiveSessionIds(botOf(id)))
      if (committed && committedEntry !== undefined) {
        rt.warn?.('ds-bot: finishing recycle of Bot %s failed after commit: %s', id, error?.message ?? error)
        return { recycled: true, entry: recycleBinEntryView(committedEntry), warning: error?.message ?? String(error) }
      }
      throw error
    } finally {
      deleting.delete(id)
      if (botOf(id) !== undefined) rt.syncScopedTools?.()
    }
  }

  function applyRestore(entry, { restoredAt, keepEntry, temporaryName }) {
    const rollbacks = []
    const id = entry.id
    const previousBot = botOf(id)
    const previousMain = state.mainBotIds
    const previousBin = state.recycleBin
    const bot = clone(entry.bot)
    bot.id = id
    bot.lastActivityAt = keepEntry ? entry.lastActivityAt : restoredAt
    if (temporaryName) {
      const base = `${entry.name} (purging)`
      let name = base
      let index = 2
      while (Object.values(state.bots).some(other => other.name === name)) name = `${base} ${index++}`
      bot.name = name
    }
    state.bots[id] = bot
    state.mainBotIds = state.mainBotIds.filter(botId => botId !== id)
    if (entry.mainIndex >= 0 || state.mainBotIds.length === 0) {
      state.mainBotIds.splice(Math.min(Math.max(0, entry.mainIndex), state.mainBotIds.length), 0, id)
    }
    if (!keepEntry) state.recycleBin = state.recycleBin.filter(item => item?.id !== id)
    rollbacks.push(() => {
      if (previousBot === undefined) delete state.bots[id]
      else state.bots[id] = previousBot
      state.mainBotIds = previousMain
      state.recycleBin = previousBin
    })

    for (const saved of entry.rooms ?? []) {
      const room = roomOf(saved.id)
      if (room === undefined) continue
      const previousMembers = room.members
      const previousAdmin = room.admin
      if (saved.wasMember !== false && !room.members.includes(id)) {
        room.members = [...room.members]
        room.members.splice(Math.min(saved.memberIndex, room.members.length), 0, id)
      }
      if (saved.wasAdmin && (room.admin === null || room.admin === undefined)) room.admin = id
      const maps = []
      for (const [key, value] of Object.entries(saved.data ?? {})) {
        const existing = room[key]
        const hasMap = existing !== null && typeof existing === 'object' && !Array.isArray(existing)
        const map = hasMap ? existing : {}
        maps.push({
          map,
          key,
          hasMap,
          hadValue: hasMap ? Object.hasOwn(map, id) : Object.hasOwn(room, key),
          value: hasMap ? map[id] : existing,
        })
        if (!hasMap) room[key] = map
        map[id] = clone(value)
      }
      rollbacks.push(() => {
        room.members = previousMembers
        room.admin = previousAdmin
        for (const savedMap of maps.reverse()) {
          if (savedMap.hasMap) {
            if (savedMap.hadValue) savedMap.map[id] = savedMap.value
            else delete savedMap.map[id]
          } else if (savedMap.hadValue) {
            room[savedMap.key] = savedMap.value
          } else {
            delete room[savedMap.key]
          }
        }
      })
    }
    return () => {
      for (const rollback of rollbacks.reverse()) rollback()
    }
  }

  function nameConflict(entry) {
    const found = rt.findBot?.(entry.name)
    if (found !== undefined) return found.id !== entry.id
    const name = entry.name.trim().toLowerCase()
    return Object.values(state.bots).some(bot => bot.id !== entry.id && bot.name.trim().toLowerCase() === name)
  }

  function restoreConflict(entry, purge) {
    if (botOf(entry.id) !== undefined) return new Error('A Bot with this id is already active')
    if (!purge && nameConflict(entry)) return new Error(`The name ${entry.name} is already in use. Rename the other Bot before restoring this one.`)
    for (const saved of entry.rooms ?? []) {
      const room = roomOf(saved.id)
      if (room === undefined) continue
      for (const key of Object.keys(saved.data ?? {})) {
        const map = room[key]
        if (map !== null && typeof map === 'object' && !Array.isArray(map) && Object.hasOwn(map, entry.id)) {
          return new Error(`The group ${room.name} has new data for this Bot. Restore was refused rather than overwriting it.`)
        }
      }
    }
    return undefined
  }

  function restoreFingerprint(entry) {
    return JSON.stringify({
      entry,
      bots: Object.values(state.bots).map(bot => [bot.id, bot.name]),
      mainBotIds: state.mainBotIds,
      persistentBotId: state.persistentBotId,
      recycleBin: state.recycleBin,
      rooms: (entry.rooms ?? []).map(saved => roomOf(saved.id)),
    })
  }

  async function restoreEntry(entry, { purge = false } = {}) {
    const restoredAt = Date.now()
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const fingerprint = restoreFingerprint(entry)
      const retry = Object.assign(new Error('Recycle bin changed while restoring'), { retryStage: true })
      const assertFresh = () => {
        if (restoreFingerprint(entry) !== fingerprint) throw retry
        const conflict = restoreConflict(entry, purge)
        if (conflict !== undefined) throw conflict
      }
      let committed = false
      let commitRollback
      try {
        await rt.save({
          required: true,
          beforeCommit: assertFresh,
          stage: () => {
            assertFresh()
            return applyRestore(entry, { restoredAt, keepEntry: purge, temporaryName: purge })
          },
          commit: () => {
            const rollback = applyRestore(entry, { restoredAt, keepEntry: purge, temporaryName: purge })
            if (purge) commitRollback = rollback
            committed = true
          },
        })
      } catch (error) {
        if (error === retry) continue
        if (!error?.published || !committed) throw error
      }
      if (!committed) throw new Error('The Bot could not be restored')
      if (!purge) {
        await rt.waitForRestore?.()
        await unarchiveSessions(currentEntrySessionIds(entry))
      }
      return commitRollback
    }
    throw new Error('The team kept changing while the Bot was being restored. Try again.')
  }

  async function restoreBot(id) {
    await rt.load()
    if (purging.has(id) || deleting.has(id)) {
      throw new Error('This Bot is already being purged or modified.')
    }
    const entry = (state.recycleBin ?? []).find(item => item?.id === id)
    if (entry === undefined) throw new Error('Unknown recycled Bot')
    if (entry.purging === true) {
      throw new Error('This recycled Bot is already being permanently purged and cannot be restored.')
    }
    const conflict = restoreConflict(entry, false)
    if (conflict !== undefined) throw conflict
    deleting.add(id)
    try {
      await restoreEntry(entry)
      const touched = (entry.rooms ?? []).map(saved => roomOf(saved.id)).filter(Boolean)
      await followMemberNames(touched)
      ensurePersistent()
      await rt.save()
      rt.syncScopedTools?.()
      return {
        restored: true,
        skippedRoomIds: (entry.rooms ?? []).filter(saved => roomOf(saved.id) === undefined).map(saved => saved.id),
      }
    } finally {
      deleting.delete(id)
    }
  }

  function purgeRollbackFingerprint(entry) {
    return JSON.stringify({
      bot: botOf(entry.id),
      mainBotIds: state.mainBotIds,
      persistentBotId: state.persistentBotId,
      recycleBin: state.recycleBin,
      rooms: (entry.rooms ?? []).map(saved => {
        const room = roomOf(saved.id)
        if (room === undefined) return undefined
        const data = {}
        for (const key of Object.keys(saved.data ?? {})) data[key] = room[key]
        return { id: room.id, name: room.name, members: room.members, admin: room.admin, data }
      }),
    })
  }

  function targetedPurgeRollback(entry) {
    const id = entry.id
    const prevBot = botOf(id)
    const prevMainIdx = state.mainBotIds.indexOf(id)
    const prevEntry = (state.recycleBin ?? []).find(item => item?.id === id)
    const prevPurging = prevEntry?.purging
    const roomRestores = []
    for (const saved of entry.rooms ?? []) {
      const room = roomOf(saved.id)
      if (!room) continue
      const memberIdx = room.members.indexOf(id)
      const wasAdmin = room.admin === id
      const removedData = []
      for (const key of Object.keys(saved.data ?? {})) {
        const map = room[key]
        if (map !== null && typeof map === 'object' && !Array.isArray(map) && Object.hasOwn(map, id)) {
          removedData.push([map, map[id]])
          delete map[id]
        }
      }
      if (memberIdx >= 0) room.members = room.members.filter(mid => mid !== id)
      if (wasAdmin) room.admin = null
      roomRestores.push(() => {
        if (memberIdx >= 0 && !room.members.includes(id)) {
          room.members = [...room.members]
          room.members.splice(Math.min(memberIdx, room.members.length), 0, id)
        }
        if (wasAdmin && (room.admin === null || room.admin === undefined)) room.admin = id
        for (const [map, val] of removedData) map[id] = val
      })
    }
    delete state.bots[id]
    state.mainBotIds = state.mainBotIds.filter(bid => bid !== id)
    if (prevEntry) delete prevEntry.purging
    return () => {
      if (prevBot !== undefined) state.bots[id] = prevBot
      if (prevMainIdx >= 0 && !state.mainBotIds.includes(id)) {
        state.mainBotIds = [...state.mainBotIds]
        state.mainBotIds.splice(Math.min(prevMainIdx, state.mainBotIds.length), 0, id)
      }
      if (prevEntry) {
        if (prevPurging !== undefined) prevEntry.purging = prevPurging
        else delete prevEntry.purging
      }
      for (const restoreRoom of roomRestores.reverse()) restoreRoom()
    }
  }

  async function rollbackPurgeRestore(entry) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const fingerprint = purgeRollbackFingerprint(entry)
      const retry = Object.assign(new Error('Bot changed while rolling back its purge'), { retryStage: true })
      const assertFresh = () => {
        if (purgeRollbackFingerprint(entry) !== fingerprint) throw retry
      }
      try {
        await rt.save({
          required: true,
          beforeCommit: assertFresh,
          stage: () => {
            assertFresh()
            return targetedPurgeRollback(entry)
          },
          commit: () => { targetedPurgeRollback(entry) },
        })
        return
      } catch (error) {
        if (error === retry) continue
        throw error
      }
    }
    throw new Error('The Bot kept changing while its purge was being rolled back.')
  }

  async function removeBinEntry(id) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const fingerprint = JSON.stringify({ bot: botOf(id), recycleBin: state.recycleBin })
      const retry = Object.assign(new Error('Recycle bin changed while purging'), { retryStage: true })
      const assertFresh = () => {
        if (JSON.stringify({ bot: botOf(id), recycleBin: state.recycleBin }) !== fingerprint) throw retry
      }
      const apply = () => {
        const previous = state.recycleBin
        state.recycleBin = state.recycleBin.filter(entry => entry?.id !== id)
        return () => { state.recycleBin = previous }
      }
      try {
        await rt.save({
          required: true,
          beforeCommit: assertFresh,
          stage: () => {
            assertFresh()
            return apply()
          },
          commit: () => { apply() },
        })
        return
      } catch (error) {
        if (error === retry) continue
        throw error
      }
    }
    throw new Error('The recycle bin kept changing while the Bot was being purged. Try again.')
  }

  async function purgeRecycledBot(id) {
    await rt.load()
    const entry = (state.recycleBin ?? []).find(item => item?.id === id)
    if (entry === undefined) throw new Error('Unknown recycled Bot')
    if (purging.has(id) || deleting.has(id)) throw new Error('This recycled Bot is already being purged')
    purging.add(id)
    try {
      // Persist purging tombstone before destructive delete so concurrent restoreBot
      // or post-crash restarts never resurrect a partially wiped Bot.
      entry.purging = true
      await rt.save({ required: true }).catch(() => {
        delete entry.purging
        throw new Error('Could not mark recycled Bot as purging')
      })
      const rollback = await restoreEntry(entry, { purge: true })
      try {
        await deleteBot(id, { allowMain: true, allowPersistent: true })
      } catch (error) {
        if (botOf(id) !== undefined && rollback !== undefined) {
          deleting.add(id)
          try {
            await rollbackPurgeRestore(entry)
          } finally {
            deleting.delete(id)
          }
        }
        throw error
      }
      await removeBinEntry(id)
      ensurePersistent()
      await rt.save()
      rt.syncScopedTools?.()
      return { purged: true }
    } finally {
      purging.delete(id)
    }
  }

  function recycleBinEntryView(entry) {
    return {
      id: entry.id,
      name: entry.name,
      reason: entry.reason === 'manual' ? 'manual' : 'idle',
      recycledAt: entry.recycledAt,
      purgeAt: entry.recycledAt + policy.purgeMs,
      lastActivityAt: entry.lastActivityAt,
      rooms: (entry.rooms ?? []).map(room => ({ id: room.id, name: room.name })),
    }
  }

  function recycleBinView() {
    return [...(state.recycleBin ?? [])]
      .sort((a, b) => b.recycledAt - a.recycledAt)
      .map(recycleBinEntryView)
  }

  function retentionView() {
    return {
      persistentBotId: state.persistentBotId ?? null,
      idleDays: policy.idleDays,
      purgeDays: policy.purgeDays,
      recycleBin: recycleBinView(),
    }
  }

  async function sweepRecycleBin(now = Date.now()) {
    if (sweeping !== undefined) return sweeping
    sweeping = (async () => {
      await rt.load()
      if (rt.readOnly?.() !== undefined || disposed) return { recycled: 0, purged: 0 }
      await flushActivitySave()
      let recycled = 0
      let purged = 0
      // Purging mutates the bin, so the expiration pass iterates over a snapshot.
      for (const entry of Array.from(state.recycleBin ?? [])) {
        if (now - entry.recycledAt < policy.purgeMs) continue
        try {
          await purgeRecycledBot(entry.id)
          purged += 1
        } catch (error) {
          rt.warn?.('ds-bot: purging recycled Bot %s failed: %s', entry.id, error?.message ?? error)
        }
      }
      for (const bot of Object.values(state.bots)) {
        if (state.persistentBotId === bot.id || bot.autoRecycle === false || bot.private === true) continue
        if (now - (bot.lastActivityAt ?? bot.createdAt ?? now) < policy.idleMs) continue
        try {
          const result = await recycleBot(bot.id, { automatic: true, now: Date.now() })
          if (result.recycled === true) recycled += 1
        } catch (error) {
          rt.warn?.('ds-bot: recycling idle Bot %s failed: %s', bot.id, error?.message ?? error)
        }
      }
      return { recycled, purged }
    })().finally(() => { sweeping = undefined })
    return sweeping
  }

  ctx.effect?.(() => {
    disposed = false
    const startup = setTimeout(() => { void sweepRecycleBin() }, startupDelayMs)
    startup.unref?.()
    const timer = setInterval(() => { void sweepRecycleBin() }, sweepMs)
    timer.unref?.()
    return () => {
      disposed = true
      clearTimeout(startup)
      clearInterval(timer)
      if (activityTimer !== undefined) clearTimeout(activityTimer)
    }
  }, 'ds-bot: temporary Bot retention')

  return {
    ensurePersistent,
    flushActivitySave,
    noteBotActivity,
    noteRoomActivity,
    noteSessionActivity,
    recycleBot,
    restoreBot,
    purgeRecycledBot,
    recycleBinView,
    retentionView,
    sweepRecycleBin,
  }
}

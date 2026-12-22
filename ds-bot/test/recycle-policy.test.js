import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  DAY_MS,
  DEFAULT_RECYCLE_IDLE_DAYS,
  DEFAULT_RECYCLE_PURGE_DAYS,
  recyclePolicy,
} from '../src/host/recycle-policy.js'

test('recycle policy defaults to three idle days and thirty restorable days', () => {
  assert.deepEqual(recyclePolicy({}, {}), {
    idleDays: DEFAULT_RECYCLE_IDLE_DAYS,
    purgeDays: DEFAULT_RECYCLE_PURGE_DAYS,
    idleMs: 3 * DAY_MS,
    purgeMs: 30 * DAY_MS,
  })
})

test('environment variables override the defaults, including fractional days', () => {
  assert.deepEqual(recyclePolicy({}, {
    DS_BOT_RECYCLE_DAYS: '1.5',
    DS_BOT_RECYCLE_PURGE_DAYS: '45',
  }), {
    idleDays: 1.5,
    purgeDays: 45,
    idleMs: 1.5 * DAY_MS,
    purgeMs: 45 * DAY_MS,
  })
})

test('explicit config wins and millisecond overrides preserve zero', () => {
  assert.deepEqual(recyclePolicy({
    recycleIdleDays: 2,
    recyclePurgeDays: 4,
    recycleIdleMs: 0,
    recyclePurgeMs: 1234,
  }, {
    DS_BOT_RECYCLE_DAYS: '8',
    DS_BOT_RECYCLE_PURGE_DAYS: '9',
  }), {
    idleDays: 2,
    purgeDays: 4,
    idleMs: 0,
    purgeMs: 1234,
  })
})

test('invalid values use defaults, zero is valid, and day values are capped', () => {
  for (const value of ['', '-1', 'not-a-number', 'Infinity']) {
    assert.equal(recyclePolicy({}, { DS_BOT_RECYCLE_DAYS: value }).idleDays, DEFAULT_RECYCLE_IDLE_DAYS)
    assert.equal(recyclePolicy({}, { DS_BOT_RECYCLE_PURGE_DAYS: value }).purgeDays, DEFAULT_RECYCLE_PURGE_DAYS)
  }
  assert.equal(recyclePolicy({}, { DS_BOT_RECYCLE_DAYS: '0', DS_BOT_RECYCLE_PURGE_DAYS: '0' }).idleMs, 0)
  assert.equal(recyclePolicy({}, { DS_BOT_RECYCLE_DAYS: '0', DS_BOT_RECYCLE_PURGE_DAYS: '0' }).purgeMs, 0)
  assert.equal(recyclePolicy({}, { DS_BOT_RECYCLE_DAYS: '9999' }).idleDays, 3650)
  assert.equal(recyclePolicy({}, { DS_BOT_RECYCLE_PURGE_DAYS: '9999' }).purgeDays, 3650)
  assert.equal(recyclePolicy({ recycleIdleDays: false, recyclePurgeDays: false }, {}).idleDays, DEFAULT_RECYCLE_IDLE_DAYS)
  assert.equal(recyclePolicy({ recycleIdleDays: false, recyclePurgeDays: false }, {}).purgeDays, DEFAULT_RECYCLE_PURGE_DAYS)
})

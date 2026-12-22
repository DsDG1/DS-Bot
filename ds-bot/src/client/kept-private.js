import { createElement as h, useEffect, useRef, useState } from 'react'
import { t } from './i18n.js'
import { useStableBusyWidth } from './ui/controls.js'

// A deleted private Bot's folder, memory and chats stay closed to the other Bots. Each
// one stays closed until the user lets it go here; the files themselves are not touched.
export function KeptPrivateSection({ roster, actions, run, Section, Row }) {
  const readOnly = Boolean(roster?.readOnly)
  const kept = roster.privateArchives ?? []
  const [confirming, setConfirming] = useState(null)
  useEffect(() => {
    if (confirming === null) return undefined
    const timer = setTimeout(() => setConfirming(null), 4000)
    return () => clearTimeout(timer)
  }, [confirming])
  if (kept.length === 0) return null
  const release = (entry) => {
    if (readOnly) return
    if (confirming !== entry.id) { setConfirming(entry.id); return }
    setConfirming(null)
    void run(actions.releasePrivate(entry.id))
  }
  return h(Section, { title: t('Closed after deletion · {count}', { count: kept.length }) },
    kept.map(entry => h(Row, {
      key: entry.id,
      label: entry.name,
      hint: confirming === entry.id ? t('Click again to remove. Other Bots can then read its folder, memory and chats.') : entry.workDir,
    }, h('button', { type: 'button', className: `bt-soft bt-soft-sm${confirming === entry.id ? ' bt-danger' : ''}`, disabled: readOnly, onClick: () => release(entry) }, t('Remove protection')))))
}

function ActionButton({ active, busyLabel, children, className = '', ...props }) {
  const width = useStableBusyWidth(active)
  return h('button', {
    ...props,
    ref: width.ref,
    style: width.style,
    className,
    'aria-busy': active || undefined,
    onPointerEnter: width.capture,
    onFocus: width.capture,
  }, active ? busyLabel : children)
}

// Recycled Bots keep their Sessions, memory and group coordinates in the team state.
// Permanent deletion is deliberately a second, expiring click: it cannot be undone.
export function RecycleBinSection({ roster, actions, run, Section, Row }) {
  const readOnly = Boolean(roster?.readOnly)
  const entries = roster?.recycleBin ?? []
  const [confirming, setConfirming] = useState(null)
  const [busy, setBusy] = useState(null)
  const pending = useRef(null)
  useEffect(() => {
    if (confirming === null) return undefined
    const timer = setTimeout(() => setConfirming(null), 4000)
    return () => clearTimeout(timer)
  }, [confirming])

  const execute = (id, operation, action) => {
    if (readOnly || pending.current !== null) return
    const next = { id, operation }
    pending.current = next
    setBusy(next)
    void Promise.resolve()
      .then(() => run(action()))
      .catch(() => false)
      .finally(() => {
        if (pending.current === next) pending.current = null
        setBusy(null)
      })
  }
  const purge = (entry, event) => {
    if (readOnly || event?.detail > 1) return
    if (confirming !== entry.id) {
      setConfirming(entry.id)
      return
    }
    setConfirming(null)
    execute(entry.id, 'purge', () => actions.purgeRecycledBot(entry.id))
  }

  return h(Section, {
    title: entries.length > 0 ? t('Recycle Bin · {count}', { count: entries.length }) : t('Recycle Bin'),
    settingId: 'recycle-bin',
  },
  entries.length === 0
    ? h(Row, {
      label: t('No recycled Bots.'),
      hint: t('Idle Bots move here after {idleDays} days and stay restorable for {purgeDays} days.', {
        idleDays: roster?.idleDays ?? 3,
        purgeDays: roster?.purgeDays ?? 30,
      }),
    })
    : [
      ...entries.map(entry => {
        const restoring = busy?.id === entry.id && busy.operation === 'restore'
        const purging = busy?.id === entry.id && busy.operation === 'purge'
        const warning = t('Click again to delete permanently. This cannot be undone.')
        return h(Row, {
          key: entry.id,
          label: entry.name,
          hint: h('span', { role: 'status' }, confirming === entry.id
            ? warning
            : t('Restore by {date}. Chats, memory and group memberships are kept.', {
              date: new Date(entry.purgeAt).toLocaleDateString(),
            })),
        }, h('div', { className: 'bt-set-actions' },
          h(ActionButton, {
            type: 'button',
            className: 'bt-soft bt-soft-sm',
            active: restoring,
            busyLabel: t('Working…'),
            disabled: readOnly || busy !== null,
            onClick: event => {
              if (event?.detail > 1) return
              execute(entry.id, 'restore', () => actions.restoreRecycledBot(entry.id))
            },
          }, t('Restore')),
          h(ActionButton, {
            type: 'button',
            className: `bt-soft bt-soft-sm${confirming === entry.id || purging ? ' bt-danger' : ''}`,
            active: purging,
            busyLabel: t('Working…'),
            disabled: readOnly || busy !== null,
            'aria-description': confirming === entry.id ? warning : undefined,
            onClick: event => purge(entry, event),
          }, confirming === entry.id ? t('Delete forever?') : t('Delete forever'))))
      }),
      h('div', { key: 'retention-note', className: 'bt-set-row' },
        h('span', { className: 'bt-set-hint' }, t('After {days} days, recycled Bots are deleted permanently.', { days: roster?.purgeDays ?? 30 }))),
    ])
}

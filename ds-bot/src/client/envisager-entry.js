// Lightweight sidebar entry for Envisager (Wish Tree), split out so TeamSidebar
// never pulls EnvisagerPane (and its UI card modules) into cold start.
import { createElement as h } from 'react'
import { t } from './i18n.js'

// Original stroke-only 4-point star / branching spark on the 20 x 20 canvas (ui-standard §7).
export function EnvisagerIcon({ size = 16 }) {
  return h('svg', {
    width: size, height: size, viewBox: '0 0 20 20', fill: 'none',
    stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round',
    'aria-hidden': true,
  },
    h('path', { d: 'M10 3v14' }),
    h('path', { d: 'M10 8.5L5.2 5.2' }),
    h('path', { d: 'M10 8.5L14.8 5.2' }),
    h('circle', { cx: 10, cy: 3, r: 1.3 }),
    h('circle', { cx: 4.5, cy: 4.6, r: 1.3 }),
    h('circle', { cx: 15.5, cy: 4.6, r: 1.3 }),
    h('path', { d: 'M7 17h6' }))
}

export function EnvisagerEntry({ open, rail, showLabel = false, actions }) {
  const label = t('Envisager')
  const toggle = () => (open ? actions.closeEnvisager?.() : actions.openEnvisager?.())
  return h('button', {
    type: 'button',
    className: showLabel ? 'bt-pa-btn bt-ev-trigger' : 'bt-round bt-ev-trigger',
    'aria-label': label,
    title: label,
    'aria-current': open ? 'page' : undefined,
    'data-rail': rail || undefined,
    onClick: toggle,
  },
  h(EnvisagerIcon, { size: showLabel ? 14 : 16 }),
  showLabel ? h('span', { className: 'bt-pa-label' }, label) : null)
}

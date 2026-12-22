// Lightweight sidebar entry for Proactive Radar, split out so TeamSidebar
// never pulls ProactivePane into cold start.
import { createElement as h } from 'react'
import { t } from './i18n.js'

// Original stroke-only radar/pulse icon on the 20 x 20 canvas (ui-standard §7).
export function ProactiveIcon({ size = 16 }) {
  return h('svg', {
    width: size, height: size, viewBox: '0 0 20 20', fill: 'none',
    stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round',
    'aria-hidden': true,
  },
    h('circle', { cx: 10, cy: 10, r: 7 }),
    h('circle', { cx: 10, cy: 10, r: 3 }),
    h('path', { d: 'M10 10l4.6-4.6' }))
}

export function ProactiveEntry({ open, rail, showLabel = false, actions }) {
  const label = t('Proactive')
  const toggle = () => (open ? actions.closeProactive?.() : actions.openProactive?.())
  return h('button', {
    type: 'button',
    className: showLabel ? 'bt-pa-btn bt-pr-trigger' : 'bt-round bt-pr-trigger',
    'aria-label': label,
    title: label,
    'aria-current': open ? 'page' : undefined,
    'data-rail': rail || undefined,
    onClick: toggle,
  },
  h(ProactiveIcon, { size: showLabel ? 14 : 16 }),
  showLabel ? h('span', { className: 'bt-pa-label' }, label) : null)
}

// Lightweight sidebar entry for Living Wiki & Projects, split out so TeamSidebar
// never pulls WikiPane into cold start.
import { createElement as h } from 'react'
import { t } from './i18n.js'

// Original stroke-only open-book icon on the 20 x 20 canvas (ui-standard §7).
export function WikiIcon({ size = 16 }) {
  return h('svg', {
    width: size, height: size, viewBox: '0 0 20 20', fill: 'none',
    stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round',
    'aria-hidden': true,
  },
    h('path', { d: 'M10 5.2C8.6 4.1 6.7 3.7 4 3.7H3v11.6h1c2.7 0 4.6.4 6 1.5' }),
    h('path', { d: 'M10 5.2c1.4-1.1 3.3-1.5 6-1.5h1v11.6h-1c-2.7 0-4.6.4-6 1.5' }),
    h('path', { d: 'M10 5.2v11.6' }))
}

export function WikiEntry({ open, rail, showLabel = false, actions }) {
  const label = t('Living Wiki')
  const shortLabel = t('Wiki')
  const toggle = () => (open ? actions.closeWiki?.() : actions.openWiki?.())
  return h('button', {
    type: 'button',
    className: showLabel ? 'bt-pa-btn bt-wk-trigger' : 'bt-round bt-wk-trigger',
    'aria-label': label,
    title: label,
    'aria-current': open ? 'page' : undefined,
    'data-rail': rail || undefined,
    onClick: toggle,
  },
  h(WikiIcon, { size: showLabel ? 14 : 16 }),
  showLabel ? h('span', { className: 'bt-pa-label' }, shortLabel) : null)
}

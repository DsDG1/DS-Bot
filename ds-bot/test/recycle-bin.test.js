import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'
import { build } from 'esbuild'

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/client/kept-private.js', import.meta.url))],
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

let slots = []
let index = 0
const react = {
  createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity) } }),
  useState: (initial) => {
    const at = index++
    slots[at] ??= { value: typeof initial === 'function' ? initial() : initial }
    return [slots[at].value, (next) => {
      slots[at].value = typeof next === 'function' ? next(slots[at].value) : next
    }]
  },
  useRef: (initial) => {
    const at = index++
    slots[at] ??= { current: initial }
    return slots[at]
  },
  useEffect() {}, useLayoutEffect() {},
  useMemo: make => make(), useCallback: fn => fn, useId: () => 'id',
  Fragment: Symbol('Fragment'),
}
const module = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module, exports: module.exports, setTimeout, clearTimeout,
  require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: node => node } : {}),
})
const { RecycleBinSection } = module.exports

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.props?.children)
}

function walk(node, found = []) {
  if (Array.isArray(node)) { for (const child of node) walk(child, found); return found }
  if (node === null || node === undefined || typeof node !== 'object') return found
  if (typeof node.type === 'function') {
    const parentSlots = slots
    const parentIndex = index
    slots = []
    index = 0
    let rendered
    try { rendered = node.type(node.props) } finally {
      slots = parentSlots
      index = parentIndex
    }
    return walk(rendered, found)
  }
  found.push(node)
  walk(node.props?.children, found)
  return found
}

const entry = { id: 'x', name: 'Writer', purgeAt: Date.parse('2030-01-02T00:00:00Z'), recycledAt: Date.parse('2030-01-01T00:00:00Z') }
const settle = () => new Promise(resolve => setTimeout(resolve, 0))

function mount(entries, actions = {}, readOnly = false) {
  slots = []
  const restored = []
  const purged = []
  const props = {
    roster: { recycleBin: entries, purgeDays: 30, readOnly },
    actions: {
      restoreRecycledBot: id => { restored.push(id); return Promise.resolve() },
      purgeRecycledBot: id => { purged.push(id); return Promise.resolve() },
      ...actions,
    },
    run: fn => fn,
    Section: 'Section',
    Row: 'Row',
  }
  const render = () => {
    index = 0
    return RecycleBinSection(props)
  }
  return { render, restored, purged, nodes: () => walk(render()), buttons: () => walk(render()).filter(node => node.type === 'button') }
}

test('the recycle bin shows an empty state when empty and pads its retention note when populated', () => {
  const empty = mount([]).nodes()
  assert.equal(empty.find(node => node.type === 'Section').props.title, 'Recycle Bin')
  assert.equal(empty.find(node => node.type === 'Section').props.settingId, 'recycle-bin')
  const emptyRow = empty.find(node => node.type === 'Row')
  assert.equal(emptyRow.props.label, 'No recycled Bots.')
  assert.match(emptyRow.props.hint, /3 days.*30 days/)

  const view = mount([entry])
  const nodes = view.nodes()
  assert.equal(nodes.find(node => node.type === 'Section').props.title, 'Recycle Bin · 1')
  assert.ok(nodes.some(node => node.type === 'div' && node.props?.className === 'bt-set-row' && textOf(node).includes('After 30 days')))
})

test('a double click cannot arm and immediately purge a recycled Bot', async () => {
  const view = mount([entry])
  view.buttons()[1].props.onClick({ detail: 1 })
  assert.deepEqual(view.purged, [])
  let buttons = view.buttons()
  assert.equal(textOf(buttons[1]), 'Delete forever?')
  assert.match(buttons[1].props['aria-description'], /cannot be undone/)

  buttons[1].props.onClick({ detail: 2 })
  assert.deepEqual(view.purged, [])
  assert.equal(textOf(view.buttons()[1]), 'Delete forever?')

  view.buttons()[1].props.onClick({ detail: 1 })
  await settle()
  assert.deepEqual(view.purged, ['x'])
})

test('restore keeps its own busy label and rejects overlapping requests', async () => {
  let finish
  const view = mount([entry], {
    restoreRecycledBot: id => {
      view.restored.push(id)
      return new Promise(resolve => { finish = resolve })
    },
  })
  view.buttons()[0].props.onClick({ detail: 1 })
  view.buttons()[0].props.onClick({ detail: 1 })
  await Promise.resolve()
  assert.deepEqual(view.restored, ['x'])

  let buttons = view.buttons()
  assert.equal(textOf(buttons[0]), 'Working…')
  assert.equal(buttons[0].props['aria-busy'], true)
  assert.equal(textOf(buttons[1]), 'Delete forever')
  assert.equal(buttons[1].props['aria-busy'], undefined)
  assert.ok(buttons.every(button => button.props.disabled))
  buttons[0].props.onClick({ detail: 1 })
  await Promise.resolve()
  assert.deepEqual(view.restored, ['x'])

  finish()
  await settle()
  buttons = view.buttons()
  assert.equal(textOf(buttons[0]), 'Restore')
  assert.equal(buttons[0].props['aria-busy'], undefined)
})

test('purge shows busy state on delete rather than restore', async () => {
  let finish
  const view = mount([entry], {
    purgeRecycledBot: id => {
      view.purged.push(id)
      return new Promise(resolve => { finish = resolve })
    },
  })
  view.buttons()[1].props.onClick({ detail: 1 })
  view.buttons()[1].props.onClick({ detail: 1 })
  await Promise.resolve()
  assert.deepEqual(view.purged, ['x'])
  const buttons = view.buttons()
  assert.equal(textOf(buttons[0]), 'Restore')
  assert.equal(buttons[0].props['aria-busy'], undefined)
  assert.equal(textOf(buttons[1]), 'Working…')
  assert.equal(buttons[1].props['aria-busy'], true)
  finish()
  await settle()
})

test('read-only rows disable both actions and cannot be armed programmatically', async () => {
  const view = mount([entry], {}, true)
  const buttons = view.buttons()
  assert.ok(buttons.every(button => button.props.disabled))
  buttons[0].props.onClick({ detail: 1 })
  buttons[1].props.onClick({ detail: 1 })
  await settle()
  assert.deepEqual(view.restored, [])
  assert.deepEqual(view.purged, [])
  assert.equal(textOf(view.buttons()[1]), 'Delete forever')
})

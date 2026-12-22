import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

// Settings → Models → API & subscriptions, rendered with a small stateful React so
// the page can be opened, edited, and saved the way a user drives it.
const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { outputFiles } = await build({
  stdin: {
    contents: "export { ModelHubPage, MODEL_HUB_CSS } from './src/client/model-hub-page.js'",
    resolveDir: PLUGIN,
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

const OPEN = new Set(['ModelHubPage', 'ModelHubChooser', 'ModelHubEditor', 'Field', 'Section', 'DefaultSection', 'Switch', 'StatusAlert'])
const changed = (deps, prev) => deps === undefined || prev === undefined || deps.length !== prev.length || deps.some((dep, i) => !Object.is(dep, prev[i]))
let instances = new Map()
let current = null
let dirty = false
let effects = []
const slot = () => [current, current.hook++]
const react = {
  createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity) } }),
  createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ children }) => children; return ctx },
  useContext: ctx => ctx.value,
  useCallback: fn => fn,
  useId: () => 'id',
  useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  Fragment: Symbol('Fragment'),
  useState(initial) {
    const [inst, i] = slot()
    if (!(i in inst.cells)) inst.cells[i] = typeof initial === 'function' ? initial() : initial
    return [inst.cells[i], (next) => { inst.cells[i] = typeof next === 'function' ? next(inst.cells[i]) : next; dirty = true }]
  },
  useRef(initial) { const [inst, i] = slot(); if (!(i in inst.cells)) inst.cells[i] = { current: initial }; return inst.cells[i] },
  useMemo(make, deps) {
    const [inst, i] = slot()
    const prev = inst.cells[i]
    if (prev && !changed(deps, prev.deps)) return prev.value
    const value = make()
    inst.cells[i] = { deps, value }
    return value
  },
  useEffect(fn, deps) { const [inst, i] = slot(); effects.push({ inst, i, fn, deps }) },
  useLayoutEffect() { slot() },
}
const expand = (node, path) => {
  if (Array.isArray(node)) return node.map((child, index) => expand(child, `${path}.${child?.props?.key ?? index}`))
  if (node === null || typeof node !== 'object') return node
  if (typeof node.type === 'function' && OPEN.has(node.type.name)) {
    const id = `${path}/${node.type.name}:${node.props?.key ?? ''}`
    let inst = instances.get(id)
    if (!inst) { inst = { cells: [], deps: [] }; instances.set(id, inst) }
    const outer = current
    current = inst
    inst.hook = 0
    const out = node.type(node.props)
    current = outer
    return expand(out, id)
  }
  return { ...node, props: { ...node.props, children: expand(node.props?.children, path) } }
}
let root = null
let tree = null
const render = () => {
  let rounds = 0
  do {
    dirty = false
    effects = []
    tree = expand(root, 'root')
    for (const { inst, i, fn, deps } of effects) {
      if (!changed(deps, inst.deps[i])) continue
      inst.deps[i] = deps
      fn()
    }
    assert.ok(++rounds < 50, 'the page keeps re-rendering')
  } while (dirty)
  return tree
}
const settle = async () => { for (let i = 0; i < 5; i += 1) await new Promise(resolve => setImmediate(resolve)); return render() }

const module = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module, exports: module.exports,
  window: {
    matchMedia: () => ({ matches: false }),
    addEventListener() {}, removeEventListener() {},
  },
  requestAnimationFrame: fn => { fn(); return 1 },
  cancelAnimationFrame() {},
  setTimeout: (fn, ms) => (ms === 0 ? (queueMicrotask(fn), 0) : 0),
  clearTimeout() {},
  structuredClone,
  require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: node => node } : {}),
})
const { ModelHubPage, MODEL_HUB_CSS } = module.exports

const all = (node = tree, out = []) => {
  if (Array.isArray(node)) { for (const child of node) all(child, out); return out }
  if (node === null || typeof node !== 'object') return out
  out.push(node)
  all(node.props?.children, out)
  return out
}
const textOf = (node) => {
  if (node === null || node === undefined || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.props?.children)
}
const buttons = () => all().filter(node => node.type === 'button')
const buttonText = label => buttons().find(node => textOf(node).trim().includes(label))
const inputByLabel = label => all().find(node => node.type === 'input' && node.props?.['aria-label'] === label)
const click = async (target) => {
  const node = typeof target === 'string' ? buttonText(target) : target
  assert.ok(node, `no clickable ${typeof target === 'string' ? target : ''}`)
  assert.notEqual(node.props?.disabled, true, 'button is disabled')
  node.props.onClick({ preventDefault() {}, stopPropagation() {} })
  return await settle()
}
const type = async (node, value) => {
  assert.ok(node, 'no input')
  node.props.onChange({ target: { value } })
  return await settle()
}

const catalog = [
  {
    id: 'openai',
    name: 'OpenAI',
    kind: 'api',
    billing: 'api',
    protocols: { 'openai-responses': 'https://api.openai.com/v1', 'openai-completions': 'https://api.openai.com/v1' },
    defaultProtocol: 'openai-responses',
    keyUrl: 'https://platform.openai.com/api-keys',
    models: [{ id: 'gpt-5.5', name: 'GPT-5.5', contextWindow: 400000, maxTokens: 128000, input: ['text', 'image'] }],
  },
  {
    id: 'kimi-coding-global',
    name: 'Kimi Code',
    kind: 'subscription',
    billing: 'token-plan',
    planLabel: 'token-plan',
    protocols: { 'openai-completions': 'https://api.kimi.ai/coding/v1' },
    defaultProtocol: 'openai-completions',
    keyUrl: 'https://www.kimi.com/code/console',
    models: [{ id: 'k3.1-pro', name: 'Kimi K3.1 Pro' }],
  },
]
const oauthPlans = [
  { id: 'chatgpt-plan', name: 'ChatGPT Plan', kind: 'oauth', billing: 'subscription' },
  { id: 'xai-plan', name: 'SpaceXSI Plan', kind: 'oauth', billing: 'subscription' },
]
const blankState = () => ({
  available: true,
  readOnly: false,
  empty: true,
  providers: [],
  catalog,
  oauthPlans,
  protocols: ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'],
})

const mount = async (state, actions) => {
  instances = new Map()
  root = react.createElement(ModelHubPage, {
    actions: {
      providerHub: async () => structuredClone(state),
      refreshModels() {},
      ...actions,
    },
    roster: { readOnly: false },
    Section: ({ title, action, className, children }) => react.createElement('section', { className },
      action ? react.createElement('div', { className: 'bt-mh-sec-head' }, react.createElement('h3', null, title), action) : title ? react.createElement('h3', null, title) : null,
      react.createElement('div', { className: 'bt-set-card' }, children)),
  })
  render()
  await settle()
}

test('the blank hub state renders the empty setup and keeps OAuth subscriptions reachable', async () => {
  await mount(blankState(), {})
  assert.match(textOf(tree), /Start with a blank setup/)
  assert.match(textOf(tree), /No providers are configured\. Add an API key provider or connect a subscription plan; nothing is pre-filled with DeepSeek\./)
  assert.match(textOf(tree), /OAuth subscription accounts/)
  assert.ok(buttonText('ChatGPT Plan'))
  assert.ok(buttonText('SpaceXSI Plan'))
  assert.match(MODEL_HUB_CSS, /\.bt-mh-row/)

  // Both the standalone client and the desktop lazy Settings page install the page CSS.
  const client = readFileSync(new URL('../src/client/index.js', import.meta.url), 'utf8')
  const sheets = client.match(/const SHELL_SHEETS = \[([\s\S]*?)\n  \]/)?.[1] ?? ''
  assert.match(sheets, /\bMODEL_HUB_CSS\b/)
  const desktopLazy = readFileSync(new URL('../../app/ui/src/settings-pages-lazy.js', import.meta.url), 'utf8')
  assert.match(desktopLazy, /ModelHubPage/)
  assert.match(desktopLazy, /MODEL_HUB_CSS/)
})

test('adding a catalog provider edits connection and models, fetches models, tests, and saves through the hub', async () => {
  const state = blankState()
  let discoverBody
  let testBody
  let saveBody
  const actions = {
    providerHubDiscover: async (body) => {
      discoverBody = structuredClone(body)
      return { models: [{ id: 'fetched-model', name: 'Fetched', contextWindow: 64000 }] }
    },
    providerHubTest: async (body) => {
      testBody = structuredClone(body)
      return { ok: true }
    },
    providerHubSave: async (body) => {
      saveBody = structuredClone(body)
      return {}
    },
  }
  await mount(state, actions)
  await click(buttons().find(node => textOf(node).trim() === 'Add a provider'))
  assert.match(textOf(tree), /OpenAI/)
  await click(buttons().find(node => textOf(node).trim().includes('OpenAI')))

  assert.match(textOf(tree), /Keys are stored in DS Bot/)
  const protocolMenu = all().find(node => typeof node.type === 'function' && node.type.name === 'SelectMenu')
  assert.ok(protocolMenu)
  assert.equal(protocolMenu.props.value, 'openai-responses')
  assert.equal(inputByLabel('Name').props.value, 'OpenAI')
  assert.equal(inputByLabel('Endpoint').props.value, 'https://api.openai.com/v1')

  const keyField = all().find(node => typeof node.type === 'function' && node.type.name === 'MaskedInput')
  assert.ok(keyField)
  keyField.props.onChange('sk-ui-key')
  await settle()
  // Re-query after state change.
  const keyAgain = all().find(node => typeof node.type === 'function' && node.type.name === 'MaskedInput')
  await click(buttons().find(node => textOf(node).trim() === 'Test'))
  assert.deepEqual(testBody, {
    presetId: 'openai',
    protocol: 'openai-responses',
    baseURL: 'https://api.openai.com/v1',
    apiKey: 'sk-ui-key',
    model: 'gpt-5.5',
  })
  assert.match(textOf(tree), /Connected/)

  await click('Fetch models')
  assert.deepEqual(discoverBody, {
    presetId: 'openai',
    protocol: 'openai-responses',
    baseURL: 'https://api.openai.com/v1',
    apiKey: 'sk-ui-key',
  })
  assert.match(textOf(tree), /fetched-model/)
  assert.match(textOf(tree), /Fetched 1 models/)

  // Add a model id by hand, then save.
  await type(inputByLabel('Model ID'), 'second-model')
  await click('Add model')
  assert.match(textOf(tree), /second-model/)
  await click(buttons().find(node => textOf(node).trim() === 'Save'))
  assert.ok(saveBody)
  assert.equal(saveBody.presetId, 'openai')
  assert.equal(saveBody.name, 'OpenAI')
  assert.equal(saveBody.protocol, 'openai-responses')
  assert.equal(saveBody.baseURL, 'https://api.openai.com/v1')
  assert.equal(saveBody.apiKey, 'sk-ui-key')
  assert.equal(saveBody.kind, 'api')
  assert.equal(saveBody.billing, 'api')
  assert.equal(saveBody.requireKey, true)
  assert.deepEqual(saveBody.models.map(model => model.id), ['fetched-model', 'second-model'])
  assert.equal(keyAgain.props.value, 'sk-ui-key')
  // The page returns to the list after saving.
  assert.match(textOf(tree), /OAuth subscription accounts/)
})

test('custom endpoints and subscription plans are configurable, and OAuth plans open the existing sign-in UI', async () => {
  const state = blankState()
  let saveBody
  const actions = {
    chatgpt: async () => ({ state: 'signed-out' }),
    xaiPlan: async () => ({ state: 'signed-out' }),
    providerHubSave: async (body) => { saveBody = structuredClone(body); return {} },
  }
  await mount(state, actions)
  await click(buttons().find(node => textOf(node).trim() === 'Add a provider'))
  await click(buttons().find(node => textOf(node).trim().includes('Custom endpoint')))
  assert.match(textOf(tree), /Custom endpoint/)
  assert.equal(inputByLabel('Name').props.value, '')
  await type(inputByLabel('Name'), 'My Gateway')
  await type(inputByLabel('Endpoint'), 'https://gateway.example/v1')
  const kindChoice = all().find(node => typeof node.type === 'function' && node.type.name === 'Choice')
  assert.ok(kindChoice)
  kindChoice.props.pick('subscription')
  await settle()
  await type(inputByLabel('Model ID'), 'gateway-model')
  await click('Add model')
  await click(buttons().find(node => textOf(node).trim() === 'Save'))
  assert.equal(saveBody.name, 'My Gateway')
  assert.equal(saveBody.protocol, 'openai-completions')
  assert.equal(saveBody.baseURL, 'https://gateway.example/v1')
  assert.equal(saveBody.kind, 'subscription')
  assert.equal(saveBody.billing, 'subscription')
  assert.equal(saveBody.requireKey, false)
  assert.deepEqual(saveBody.models, [{ id: 'gateway-model' }])

  // Back on the list, the ChatGPT Plan row opens the existing account settings component.
  await click(buttons().find(node => textOf(node).trim().includes('ChatGPT Plan')))
  assert.match(textOf(tree), /ChatGPT Plan/)
  const oauth = all().find(node => typeof node.type === 'function' && node.type.name === 'ChatGPTSettings')
  assert.ok(oauth)
  assert.equal(typeof oauth.props.apply, 'function')
})

test('editing an existing provider and removing it keep key handling explicit', async () => {
  const state = {
    ...blankState(),
    empty: false,
    providers: [{
      id: 'hub-openai',
      name: 'OpenAI',
      presetId: 'openai',
      kind: 'api',
      billing: 'api',
      protocol: 'openai-responses',
      baseURL: 'https://api.openai.com/v1',
      models: [{ id: 'gpt-5.5' }],
      requireKey: true,
      keyConfigured: true,
      active: true,
    }],
  }
  let saveBody
  let removedId
  const actions = {
    providerHubSave: async (body) => { saveBody = structuredClone(body); return {} },
    providerHubRemove: async (id) => { removedId = id; return {} },
  }
  await mount(state, actions)
  await click(buttons().find(node => textOf(node).trim().includes('OpenAI')))
  assert.match(textOf(tree), /Edit OpenAI/)
  // The stored key is never shown; removing it is staged through a switch and saved with removeKey.
  const keyField = all().find(node => typeof node.type === 'function' && node.type.name === 'MaskedInput')
  assert.equal(keyField.props.value, '')
  const removeSwitch = buttons().find(node => node.props?.role === 'switch' && node.props?.['aria-label'] === 'Remove saved key')
  assert.ok(removeSwitch)
  await click(removeSwitch)
  await click(buttons().find(node => textOf(node).trim() === 'Save'))
  assert.equal(saveBody.id, 'hub-openai')
  assert.equal(saveBody.removeKey, true)
  assert.equal(saveBody.apiKey, undefined)
  assert.equal(saveBody.models.length, 1)
  assert.equal(saveBody.name, 'OpenAI')

  // Removing the provider uses the inline confirmation dialog.
  await click(buttons().find(node => textOf(node).trim().includes('OpenAI')))
  await click(buttons().find(node => textOf(node).trim() === 'Remove provider'))
  await click(buttons().find(node => node.type === 'button' && textOf(node).trim() === 'Remove'))
  assert.equal(removedId, 'hub-openai')
})

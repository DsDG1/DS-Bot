// Settings → Models → API & subscriptions: DS Bot-owned API-key providers and
// subscription plans. Keys are entered here and stored in DS Bot's secret vault;
// the page reads and writes only the provider hub's own state.
import { createElement as h, useEffect, useRef, useState } from 'react'
import { ArrowUpRightIcon, BoltIcon, ChevronRightIcon, CloseIcon, PlusIcon, SpinnerIcon, TrashIcon } from './icons.js'
import { KeyIcon, MaskedInput } from './secret-card.js'
import { SelectMenu } from './select-menu.js'
import { Dialog } from './ui/dialog.js'
import { Choice, EmptyState, SearchInput, StatusAlert, Switch } from './ui/controls.js'
import { ChatGPTSettings } from './chatgpt-settings.js'
import { XaiPlanSettings } from './xai-plan-settings.js'
import { hostText, t } from './i18n.js'

const PROTOCOL_NAMES = {
  'openai-completions': 'OpenAI Chat Completions',
  'openai-responses': 'OpenAI Responses',
  'anthropic-messages': 'Anthropic Messages',
  'google-generative-ai': 'Google Gemini',
}

const translated = promise => Promise.resolve(promise).catch((failure) => {
  throw new Error(hostText(failure?.message ?? String(failure)))
})

function cloneModels(models) {
  return Array.isArray(models)
    ? models.map(model => ({
      ...model,
      ...(Array.isArray(model?.input) ? { input: [...model.input] } : {}),
      ...(model?.reasoningEfforts && typeof model.reasoningEfforts === 'object'
        ? { reasoningEfforts: { ...model.reasoningEfforts } }
        : {}),
    }))
    : []
}

function draftForEntry(entry) {
  return {
    id: entry.id,
    presetId: entry.presetId,
    name: entry.name,
    protocol: entry.protocol,
    baseURL: entry.baseURL,
    models: cloneModels(entry.models),
    kind: entry.kind,
    billing: entry.billing,
    requireKey: entry.requireKey,
    apiKey: '',
    removeKey: false,
  }
}

function draftForCatalog(entry) {
  return {
    id: undefined,
    presetId: entry.id,
    name: entry.name,
    protocol: entry.defaultProtocol,
    baseURL: entry.protocols?.[entry.defaultProtocol] ?? '',
    models: cloneModels(entry.models),
    kind: entry.kind,
    billing: entry.billing,
    requireKey: true,
    apiKey: '',
    removeKey: false,
  }
}

function draftForCustom() {
  return {
    id: undefined,
    presetId: undefined,
    name: '',
    protocol: 'openai-completions',
    baseURL: '',
    models: [],
    kind: 'api',
    billing: 'api',
    requireKey: false,
    apiKey: '',
    removeKey: false,
  }
}

function markText(name) {
  const text = String(name ?? '').trim()
  return text === '' ? '?' : text.slice(0, 1).toUpperCase()
}

function hostOf(value) {
  try {
    return new URL(value).host
  } catch {
    return value
  }
}

function badgeText(entry) {
  if (entry.billing === 'token-plan') return t('Token Plan')
  if (entry.planLabel === 'coding-plan' || entry.billing === 'coding-plan') return t('Coding Plan')
  if (entry.kind === 'subscription' || entry.billing === 'subscription') return t('Subscription')
  return t('API')
}

function DefaultSection({ title = null, action = null, className = '', children }) {
  return h('section', { className: `bt-set-section${className ? ` ${className}` : ''}` },
    action ? h('div', { className: 'bt-mh-sec-head' }, h('h3', null, title), action) : title ? h('h3', null, title) : null,
    h('div', { className: 'bt-set-card' }, children))
}

export function ModelHubPage({ actions, Section, readOnly = false }) {
  const [state, setState] = useState(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [view, setView] = useState({ kind: 'list' })
  const mounted = useRef(true)
  const generation = useRef(0)
  const editorSeq = useRef(0)
  const Wrap = Section ?? DefaultSection
  const openEditor = draft => setView({ kind: 'editor', draft, session: `editor:${++editorSeq.current}` })

  const load = async () => {
    if (typeof actions?.providerHub !== 'function') return
    const version = ++generation.current
    try {
      const next = await translated(actions.providerHub())
      if (!mounted.current || version !== generation.current) return
      setState(next)
      setLoadError('')
      setLoading(false)
    } catch (failure) {
      if (!mounted.current || version !== generation.current) return
      setLoadError(hostText(failure?.message ?? String(failure)))
      setLoading(false)
    }
  }

  useEffect(() => {
    mounted.current = true
    if (typeof actions?.providerHub !== 'function') {
      setLoading(false)
      setLoadError(t('This DSH cannot set up model providers.'))
      return () => { mounted.current = false; generation.current++ }
    }
    void load()
    return () => { mounted.current = false; generation.current++ }
  }, [])

  const refresh = async () => {
    await load()
    void actions?.refreshModels?.()
  }

  const backToList = () => setView({ kind: 'list' })

  if (loading && state === null) {
    return h('div', { className: 'bt-mh-page', 'aria-busy': true, 'aria-label': t('Loading…') },
      Array.from({ length: 3 }, (_, index) => h('div', { key: index, className: 'bt-mh-skeleton' })))
  }
  if (loadError !== '') {
    return h('div', { className: 'bt-mh-page' },
      h(StatusAlert, { error: loadError }),
      h('div', { className: 'bt-mh-head' },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => { setLoadError(''); setLoading(true); void load() } }, t('Retry'))))
  }
  if (state === null) return null
  if (state.available === false) {
    return h('p', { className: 'bt-set-hint' }, t('This DSH cannot set up model providers.'))
  }
  const writable = !readOnly && state.readOnly !== true

  if (view.kind === 'oauth') {
    const plan = (state.oauthPlans ?? []).find(item => item.id === view.id)
    if (!plan) {
      return h('div', { className: 'bt-mh-page' },
        h(StatusAlert, { error: t('Not available on this host') }),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: backToList }, t('Back')))
    }
    const available = plan.id === 'chatgpt-plan' ? typeof actions.chatgpt === 'function' : typeof actions.xaiPlan === 'function'
    const apply = promise => translated(promise).then(
      async () => { await refresh(); return true },
      () => false,
    )
    return h('div', { className: 'bt-mh-page' },
      h('div', { className: 'bt-mh-head' },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: backToList }, t('Back')),
        h('h2', { className: 'bt-mh-title' }, plan.id === 'chatgpt-plan' ? t('ChatGPT Plan') : t('SpaceXSI Plan'))),
      !available
        ? h(StatusAlert, { error: t('Not available on this host') })
        : plan.id === 'chatgpt-plan'
          ? h(ChatGPTSettings, { actions, apply, provider: { models: [] } })
          : h(XaiPlanSettings, { actions, apply, provider: { models: [] } }))
  }

  if (view.kind === 'chooser') {
    return h('div', { className: 'bt-mh-page' },
      h('div', { className: 'bt-mh-head' },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: backToList }, t('Back')),
        h('h2', { className: 'bt-mh-title' }, t('Add a provider'))),
      h(ModelHubChooser, {
        state,
        Wrap,
        onPick: entry => openEditor(draftForCatalog(entry)),
        onCustom: () => openEditor(draftForCustom()),
      }))
  }

  if (view.kind === 'editor') {
    return h(ModelHubEditor, {
      key: view.session,
      state,
      initial: view.draft,
      actions,
      Wrap,
      readOnly: !writable,
      onBack: backToList,
      onDone: async () => { setView({ kind: 'list' }); await refresh() },
    })
  }

  const addButton = h('button', {
    type: 'button',
    className: 'bt-soft bt-soft-sm bt-mh-action',
    disabled: !writable,
    onClick: () => setView({ kind: 'chooser' }),
  }, h(PlusIcon), t('Add a provider'))
  const providers = state.providers ?? []
  const oauthPlans = state.oauthPlans ?? []

  return h('div', { className: 'bt-mh-page' },
    state.syncError
      ? h(StatusAlert, { error: t('Engine route sync failed: {message}', { message: state.syncError }) })
      : null,
    h(Wrap, { title: t('API & subscription providers'), action: addButton, className: 'bt-mh-list' },
      providers.length === 0
        ? h(EmptyState, { className: 'bt-mh-empty' },
          h('strong', { className: 'bt-mh-empty-title' }, t('Start with a blank setup')),
          h('p', { className: 'bt-mh-hint' }, t('No providers are configured. Add an API key provider or connect a subscription plan; nothing is pre-filled with DeepSeek.')),
          h('button', {
            type: 'button',
            className: 'bt-send bt-soft-sm bt-mh-action',
            disabled: !writable,
            onClick: () => setView({ kind: 'chooser' }),
          }, h(PlusIcon), t('Add a provider')))
        : providers.map(entry => h('button', {
          key: entry.id,
          type: 'button',
          className: 'bt-mh-row',
          onClick: () => openEditor(draftForEntry(entry)),
        },
        h('span', { className: 'bt-mh-mark', 'aria-hidden': true }, markText(entry.name)),
        h('span', { className: 'bt-mh-row-copy' },
          h('span', { className: 'bt-mh-row-title' },
            h('span', { className: 'bt-mh-row-name' }, entry.name),
            h('span', { className: 'bt-tag' }, badgeText(entry))),
          h('span', { className: 'bt-mh-hint' }, `${PROTOCOL_NAMES[entry.protocol] ?? entry.protocol} · ${hostOf(entry.baseURL)}`)),
        h('span', { className: 'bt-mh-row-control' },
          entry.models.length > 0 ? h('span', { className: 'bt-mh-hint' }, t('{count} models', { count: entry.models.length })) : null,
          entry.requireKey && !entry.keyConfigured
            ? h('span', { className: 'bt-mh-state', 'data-state': 'missing' }, t('Needs an API key'))
            : entry.models.length === 0
              ? h('span', { className: 'bt-mh-state', 'data-state': 'missing' }, t('No models'))
              : h('span', { className: 'bt-mh-state', 'data-state': 'set' }, t('Saved.')),
          h(ChevronRightIcon))))),
    h(Wrap, { title: t('OAuth subscription accounts'), className: 'bt-mh-list' },
      oauthPlans.map((plan) => {
        const available = plan.id === 'chatgpt-plan' ? typeof actions.chatgpt === 'function' : typeof actions.xaiPlan === 'function'
        return h('button', {
          key: plan.id,
          type: 'button',
          className: 'bt-mh-row',
          disabled: !available,
          onClick: () => { if (available) setView({ kind: 'oauth', id: plan.id }) },
        },
        h('span', { className: 'bt-mh-mark', 'aria-hidden': true }, markText(plan.name)),
        h('span', { className: 'bt-mh-row-copy' },
          h('span', { className: 'bt-mh-row-title' },
            h('span', { className: 'bt-mh-row-name' }, plan.id === 'chatgpt-plan' ? t('ChatGPT Plan') : t('SpaceXSI Plan')),
            h('span', { className: 'bt-tag' }, t('Subscription'))),
          h('span', { className: 'bt-mh-hint' },
            plan.id === 'chatgpt-plan'
              ? t('Sign in with your ChatGPT account.')
              : t('Sign in with your SpaceXSI account.'))),
        h('span', { className: 'bt-mh-row-control' },
          available ? h(ChevronRightIcon) : h('span', { className: 'bt-mh-hint' }, t('Not available on this host'))))
      })))
}

function ModelHubChooser({ state, Wrap, onPick, onCustom }) {
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('all')
  const entries = (state.catalog ?? []).filter(entry => {
    if (filter === 'api' && entry.kind !== 'api') return false
    if (filter === 'subscription' && entry.kind === 'api') return false
    const needle = query.trim().toLowerCase()
    if (needle === '') return true
    return [entry.id, entry.name, badgeText(entry), ...Object.keys(entry.protocols ?? {})]
      .filter(Boolean).join(' ').toLowerCase().includes(needle)
  })
  return h(Wrap ?? DefaultSection, { title: null, className: 'bt-mh-chooser' },
    h('div', { className: 'bt-mh-toolbar' },
      h(SearchInput, { value: query, onChange: setQuery, placeholder: t('Search'), label: t('Search'), className: 'bt-mh-search' }),
      h(Choice, {
        label: t('Kind of provider'),
        value: filter,
        options: [['all', 'All'], ['api', 'API keys'], ['subscription', 'Subscription plans']],
        pick: setFilter,
      })),
    h('div', { className: 'bt-mh-grid' },
      h('button', { type: 'button', className: 'bt-mh-tile bt-mh-tile-custom', onClick: onCustom },
        h('span', { className: 'bt-mh-mark bt-mh-mark-lg', 'aria-hidden': true }, h(PlusIcon)),
        h('span', { className: 'bt-mh-tile-copy' },
          h('span', { className: 'bt-mh-tile-name' }, t('Custom endpoint')),
          h('span', { className: 'bt-mh-hint' }, t('Custom API')))),
      entries.map(entry => h('button', {
        key: entry.id,
        type: 'button',
        className: 'bt-mh-tile',
        onClick: () => onPick(entry),
      },
      h('span', { className: 'bt-mh-mark bt-mh-mark-lg', 'aria-hidden': true }, markText(entry.name)),
      h('span', { className: 'bt-mh-tile-copy' },
        h('span', { className: 'bt-mh-tile-name' }, entry.name),
        h('span', { className: 'bt-mh-hint' },
          [badgeText(entry), entry.models.length > 0 ? t('{count} models', { count: entry.models.length }) : null].filter(Boolean).join(' · ')))))))
}

function Field({ label, hint = '', children }) {
  return h('div', { className: 'bt-mh-field' },
    h('span', { className: 'bt-mh-label' }, label),
    h('div', { className: 'bt-mh-control' }, children,
      hint ? h('span', { className: 'bt-mh-hint' }, hint) : null))
}

function ModelHubEditor({ state, initial, actions, Wrap, readOnly, onBack, onDone }) {
  const [draft, setDraft] = useState(() => ({ ...initial, models: cloneModels(initial.models) }))
  const [busy, setBusy] = useState(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [testResult, setTestResult] = useState(null)
  const [modelInput, setModelInput] = useState('')
  const [confirmRemove, setConfirmRemove] = useState(false)
  const live = useRef(true)
  useEffect(() => {
    live.current = true
    return () => { live.current = false }
  }, [])
  const writable = !readOnly
  const catalog = draft.presetId ? (state.catalog ?? []).find(entry => entry.id === draft.presetId) : undefined
  const savedEntry = draft.id ? (state.providers ?? []).find(entry => entry.id === draft.id) : undefined
  const keyConfigured = savedEntry?.keyConfigured === true
  const protocolOptions = catalog ? Object.keys(catalog.protocols ?? { [catalog.defaultProtocol]: '' }) : (state.protocols ?? [])
  const keyUrl = typeof catalog?.keyUrl === 'string' && /^https:\/\//i.test(catalog.keyUrl) ? catalog.keyUrl : ''
  const keyPlaceholder = draft.removeKey
    ? t('Removed when you save')
    : keyConfigured ? '••••••••••••' : t('Paste the API key')
  const needsKeyNow = draft.requireKey && !keyConfigured && draft.apiKey.trim() === '' && !draft.removeKey
  const keyHint = draft.removeKey ? t('Removed when you save') : needsKeyNow ? t('This protocol needs an API key') : ''

  const patch = (changes, { clearTest = true } = {}) => {
    setDraft(current => ({ ...current, ...changes }))
    if (clearTest) setTestResult(null)
    setError('')
    setNotice('')
  }

  const changeProtocol = (protocol) => {
    const changes = { protocol }
    if (catalog && typeof catalog.protocols?.[protocol] === 'string') changes.baseURL = catalog.protocols[protocol]
    patch(changes)
  }

  const addModels = () => {
    const ids = modelInput.split(/[\s,]+/).map(part => part.trim()).filter(Boolean)
    if (ids.length === 0) return
    setError('')
    setNotice('')
    setDraft((current) => {
      const seen = new Set(current.models.map(model => model.id))
      const added = []
      for (const id of ids) {
        if (seen.has(id)) continue
        seen.add(id)
        added.push({ id })
      }
      return added.length > 0 ? { ...current, models: [...current.models, ...added] } : current
    })
    setModelInput('')
  }

  const fetchModels = async () => {
    if (busy !== null || !writable) return
    if (draft.baseURL.trim() === '') { setError(t('Enter the endpoint first')); return }
    setBusy('discover')
    setError('')
    setNotice('')
    setTestResult(null)
    try {
      const result = await translated(actions.providerHubDiscover({
        ...(draft.id ? { id: draft.id } : {}),
        ...(draft.presetId ? { presetId: draft.presetId } : {}),
        protocol: draft.protocol,
        baseURL: draft.baseURL.trim(),
        ...(draft.apiKey.trim() !== '' ? { apiKey: draft.apiKey } : {}),
        ...(draft.removeKey ? { removeKey: true } : {}),
      }))
      if (!live.current) return
      const models = cloneModels(result?.models ?? [])
      if (models.length > 0) {
        setDraft(current => ({ ...current, models }))
      }
      setNotice(models.length > 0
        ? t('Fetched {count} models', { count: models.length })
        : t('No models were returned'))
    } catch (failure) {
      if (live.current) setError(hostText(failure?.message ?? String(failure)))
    } finally {
      if (live.current) setBusy(null)
    }
  }

  const testConnection = async () => {
    if (busy !== null || !writable) return
    const model = draft.models[0]?.id ?? ''
    if (model === '') { setError(t('Choose a model to test')); return }
    setBusy('test')
    setError('')
    setNotice('')
    setTestResult(null)
    try {
      const result = await translated(actions.providerHubTest({
        ...(draft.id ? { id: draft.id } : {}),
        ...(draft.presetId ? { presetId: draft.presetId } : {}),
        protocol: draft.protocol,
        baseURL: draft.baseURL.trim(),
        ...(draft.apiKey.trim() !== '' ? { apiKey: draft.apiKey } : {}),
        ...(draft.removeKey ? { removeKey: true } : {}),
        model,
      }))
      if (live.current) setTestResult(result && typeof result === 'object' ? result : { ok: false, error: t('Connection failed') })
    } catch (failure) {
      if (live.current) setError(hostText(failure?.message ?? String(failure)))
    } finally {
      if (live.current) setBusy(null)
    }
  }

  const save = async () => {
    if (busy !== null || !writable) return
    if (draft.name.trim() === '') { setError(t('Enter a name for the provider')); return }
    if (draft.baseURL.trim() === '') { setError(t('Enter the endpoint as an http or https address')); return }
    if (draft.requireKey && !keyConfigured && draft.apiKey.trim() === '' && !draft.removeKey) {
      setError(t('Enter the API key'))
      return
    }
    setBusy('save')
    setError('')
    setNotice('')
    try {
      await translated(actions.providerHubSave({
        ...(draft.id ? { id: draft.id } : {}),
        ...(draft.presetId ? { presetId: draft.presetId } : {}),
        name: draft.name.trim(),
        protocol: draft.protocol,
        baseURL: draft.baseURL.trim(),
        models: cloneModels(draft.models),
        kind: draft.kind,
        billing: draft.billing,
        requireKey: draft.requireKey,
        ...(draft.apiKey.trim() !== '' ? { apiKey: draft.apiKey } : {}),
        ...(draft.removeKey ? { removeKey: true } : {}),
      }))
      if (!live.current) return
      await onDone()
    } catch (failure) {
      if (live.current) {
        setError(hostText(failure?.message ?? String(failure)))
        setBusy(null)
      }
    }
  }

  const remove = async () => {
    if (busy !== null || !writable || !draft.id) return
    setBusy('remove')
    setError('')
    try {
      await translated(actions.providerHubRemove(draft.id))
      if (!live.current) return
      await onDone()
    } catch (failure) {
      if (live.current) {
        setError(hostText(failure?.message ?? String(failure)))
        setBusy(null)
      }
    }
  }

  const connectionActions = h('div', { className: 'bt-mh-sec-actions' },
    keyUrl !== ''
      ? h('a', { className: 'bt-mh-link', href: keyUrl, target: '_blank', rel: 'noopener noreferrer' }, t('Get API key'), h(ArrowUpRightIcon))
      : null,
    h('button', {
      type: 'button',
      className: 'bt-soft bt-soft-sm bt-mh-action',
      disabled: !writable || busy !== null || draft.baseURL.trim() === '',
      'aria-busy': busy === 'test' || undefined,
      onClick: () => { void testConnection() },
    },
    busy === 'test' ? h('span', { className: 'bt-mh-spin' }, h(SpinnerIcon)) : h(BoltIcon),
    busy === 'test' ? t('Testing…') : t('Test')))

  const fetchButton = h('button', {
    type: 'button',
    className: 'bt-soft bt-soft-sm bt-mh-action',
    disabled: !writable || busy !== null || draft.baseURL.trim() === '',
    'aria-busy': busy === 'discover' || undefined,
    onClick: () => { void fetchModels() },
  }, busy === 'discover' ? h('span', { className: 'bt-mh-spin' }, h(SpinnerIcon)) : null,
  busy === 'discover' ? t('Asking…') : t('Fetch models'))

  const title = draft.id
    ? t('Edit {name}', { name: draft.name || t('Custom API') })
    : draft.presetId ? draft.name : t('Custom endpoint')

  return h('div', { className: 'bt-mh-page' },
    h('div', { className: 'bt-mh-head' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy === 'save' || busy === 'remove', onClick: onBack }, t('Back')),
      h('h2', { className: 'bt-mh-title' }, title)),
    h('p', { className: 'bt-mh-hint bt-mh-note' }, t("Keys are stored in DS Bot's secret vault and stay out of engine settings.")),
    testResult && testResult.ok === false
      ? h(StatusAlert, { error: hostText(testResult.error || t('Connection failed')) })
      : null,
    testResult && testResult.ok === true
      ? h(StatusAlert, { notice: t('Connected') })
      : null,
    h(Wrap, { title: t('Connection'), action: connectionActions, className: 'bt-mh-form' },
      h('div', { className: 'bt-mh-fields' },
        h(Field, { label: t('Name') },
          h('input', {
            className: 'bt-input', value: draft.name, placeholder: catalog ? catalog.name : t('Custom API'),
            disabled: !writable || busy !== null, spellCheck: false, autoComplete: 'off',
            'aria-label': t('Name'),
            onChange: event => patch({ name: event.target.value }),
          })),
        h(Field, { label: t('Endpoint') },
          h('input', {
            className: 'bt-input bt-mh-mono', value: draft.baseURL, placeholder: catalog?.protocols?.[draft.protocol] ?? 'https://gateway.example/v1',
            disabled: !writable || busy !== null, spellCheck: false, autoComplete: 'off',
            'aria-label': t('Endpoint'),
            onChange: event => patch({ baseURL: event.target.value }),
          })),
        h(Field, { label: t('Protocol') },
          h(SelectMenu, {
            'aria-label': t('Protocol'), value: draft.protocol, disabled: !writable || busy !== null,
            options: protocolOptions.map(protocol => ({ value: protocol, label: PROTOCOL_NAMES[protocol] ?? protocol })),
            onChange: changeProtocol,
          })),
        draft.presetId === undefined
          ? h(Field, { label: t('Kind of provider') },
            h(Choice, {
              label: t('Kind of provider'),
              value: draft.kind,
              disabled: !writable || busy !== null,
              options: [['api', 'API'], ['subscription', 'Subscription']],
              pick: kind => patch({ kind, billing: kind === 'subscription' ? 'subscription' : 'api' }),
            }))
          : null,
        draft.presetId === undefined
          ? h(Field, { label: t('Needs an API key') },
            h(Switch, {
              label: t('Needs an API key'),
              on: draft.requireKey,
              disabled: !writable || busy !== null,
              onChange: value => patch({ requireKey: value }),
            }))
          : null,
        h(Field, { label: t('API key'), hint: keyHint },
          h('div', { className: 'bt-mh-key', 'data-saved': keyConfigured && draft.apiKey === '' && !draft.removeKey ? '' : undefined },
            h(KeyIcon),
            h(MaskedInput, {
              value: draft.apiKey,
              label: t('API key'),
              placeholder: keyPlaceholder,
              disabled: !writable || busy !== null,
              onChange: value => patch({ apiKey: value, ...(value !== '' ? { removeKey: false } : {}) }),
              onEnter: () => { if (writable && busy === null) void save() },
            }))),
        keyConfigured
          ? h(Field, { label: t('Remove saved key') },
            h(Switch, {
              label: t('Remove saved key'),
              on: draft.removeKey,
              disabled: !writable || busy !== null,
              onChange: value => patch({ removeKey: value, ...(value ? { apiKey: '' } : {}) }),
            }))
          : null)),
    h(Wrap, { title: t('Models'), action: fetchButton, className: 'bt-mh-form' },
      h('div', { className: 'bt-mh-models-wrap' },
        draft.models.length === 0
          ? h('div', { className: 'bt-mh-hint bt-mh-models-empty' }, t('No models yet. Fetch models or add at least one model id.'))
          : h('div', { className: 'bt-mh-models' },
            draft.models.map((model, index) => h('div', { key: model.id, className: 'bt-mh-model' },
              h('div', { className: 'bt-mh-model-copy' },
                h('code', { className: 'bt-mh-mono' }, model.id),
                model.name && model.name !== model.id ? h('span', { className: 'bt-mh-hint' }, model.name) : null,
                model.contextWindow || model.maxTokens
                  ? h('span', { className: 'bt-mh-hint' }, [
                    model.contextWindow ? `${Math.round(model.contextWindow / 1000)}K` : null,
                    model.maxTokens ? `→ ${Math.round(model.maxTokens / 1000)}K` : null,
                  ].filter(Boolean).join(' '))
                  : null),
              h('button', {
                type: 'button',
                className: 'bt-mh-remove',
                'aria-label': t('Remove {model}', { model: model.id }),
                title: t('Remove {model}', { model: model.id }),
                disabled: !writable || busy !== null,
                onClick: () => patch({ models: draft.models.filter((_, at) => at !== index) }, { clearTest: false }),
              }, h(CloseIcon))))),
        h('div', { className: 'bt-mh-add-row' },
          h('input', {
            className: 'bt-input bt-mh-mono', value: modelInput, placeholder: t('Model ID'),
            disabled: !writable || busy !== null, spellCheck: false, autoComplete: 'off',
            'aria-label': t('Model ID'),
            onChange: event => setModelInput(event.target.value),
            onKeyDown: (event) => {
              if (event.key === 'Enter' && !event.nativeEvent?.isComposing) { event.preventDefault(); addModels() }
            },
          }),
          h('button', {
            type: 'button',
            className: 'bt-soft bt-soft-sm bt-mh-action',
            disabled: !writable || busy !== null || modelInput.trim() === '',
            onClick: addModels,
          }, h(PlusIcon), t('Add model'))),
        draft.models.length === 0
          ? h('div', { className: 'bt-mh-hint bt-mh-models-empty' }, t('A provider needs at least one model before it can serve chats.'))
          : null)),
    notice !== '' ? h(StatusAlert, { notice }) : null,
    error !== '' ? h(StatusAlert, { error }) : null,
    draft.id && !confirmRemove
      ? h('div', { className: 'bt-mh-danger' },
        h('button', {
          type: 'button',
          className: 'bt-mh-danger-btn',
          disabled: !writable || busy !== null,
          onClick: () => setConfirmRemove(true),
        }, h(TrashIcon), t('Remove provider')))
      : null,
    confirmRemove
      ? h(Dialog, { variant: 'inline', role: 'alertdialog', label: t('Remove provider'), className: 'bt-mh-confirm' },
        h('span', null, t('Remove {name}? The key and engine route are deleted.', { name: draft.name || draft.id })),
        h('div', { className: 'bt-mh-confirm-actions' },
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy === 'remove', onClick: () => setConfirmRemove(false) }, t('Keep')),
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-secret-danger', disabled: busy === 'remove', onClick: () => { void remove() } }, t('Remove'))))
      : null,
    h('div', { className: 'bt-mh-savebar' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy === 'save' || busy === 'remove', onClick: onBack }, t('Cancel')),
      h('button', {
        type: 'button',
        className: 'bt-send bt-soft-sm bt-mh-action',
        disabled: !writable || busy !== null,
        'aria-busy': busy === 'save' || undefined,
        onClick: () => { void save() },
      }, busy === 'save' ? h('span', { className: 'bt-mh-spin' }, h(SpinnerIcon)) : null,
      busy === 'save' ? t('Saving…') : t('Save'))))
}

export const MODEL_HUB_CSS = `
.bt-mh-page{display:flex;flex-direction:column;gap:16px}
.bt-mh-head{display:flex;align-items:center;gap:12px;min-width:0}
.bt-mh-title{margin:0;font-size:18px;line-height:24px;font-weight:600;color:var(--bt-ink);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-mh-sec-head{display:flex;align-items:center;justify-content:space-between;gap:10px;min-width:0}
.bt-mh-sec-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.bt-mh-action{display:inline-flex;align-items:center;justify-content:center;gap:6px}
.bt-mh-action svg{width:14px;height:14px;flex:none}
.bt-mh-link{display:inline-flex;align-items:center;gap:4px;font-size:13px;color:var(--bt-accent);text-decoration:none}
.bt-mh-link:hover{text-decoration:underline}
.bt-mh-link svg{width:13px;height:13px}
.bt-mh-note{margin:0}
.bt-mh-hint{font-size:12px;line-height:16px;color:var(--bt-ink-3)}
.bt-mh-mono{font-family:var(--bt-mono)}
.bt-mh-list .bt-set-card{padding:0}
.bt-mh-chooser .bt-set-card{padding:0}
.bt-mh-form .bt-set-card{padding:0}
.bt-mh-row{display:flex;align-items:center;gap:12px;width:100%;min-height:56px;padding:10px 16px;border:0;border-top:1px solid var(--bt-line);background:none;color:var(--bt-ink);font:inherit;text-align:left;cursor:pointer;box-sizing:border-box}
.bt-mh-row:first-child{border-top:0}
.bt-mh-row:hover:not(:disabled){background:var(--bt-hover)}
.bt-mh-row:focus-visible{outline:2px solid var(--bt-accent);outline-offset:-2px}
.bt-mh-row:disabled{opacity:.55;cursor:default}
.bt-mh-row-copy{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}
.bt-mh-row-title{display:flex;align-items:center;gap:8px;min-width:0}
.bt-mh-row-name{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:14px;line-height:20px;color:var(--bt-ink)}
.bt-mh-row-control{display:flex;align-items:center;gap:10px;flex:none;color:var(--bt-ink-3)}
.bt-mh-row-control svg{width:16px;height:16px}
.bt-mh-state{font-size:12px;line-height:16px}
.bt-mh-state[data-state=set]{color:var(--bt-green)}
.bt-mh-state[data-state=missing]{color:var(--bt-danger)}
.bt-mh-mark{display:inline-flex;align-items:center;justify-content:center;flex:none;width:30px;height:30px;border-radius:8px;background:var(--bt-hover);color:var(--bt-ink-2);font-size:13px;font-weight:600;line-height:1}
.bt-mh-mark svg{width:16px;height:16px}
.bt-mh-mark-lg{width:36px;height:36px;font-size:15px}
.bt-mh-empty{display:flex;flex-direction:column;align-items:center;gap:8px;padding:28px 18px;text-align:center}
.bt-mh-empty-title{font-size:15px;line-height:22px;color:var(--bt-ink)}
.bt-mh-empty p{margin:0;max-width:460px}
.bt-mh-toolbar{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:12px 14px;border-bottom:1px solid var(--bt-line)}
.bt-mh-search{flex:1;min-width:180px}
.bt-mh-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:8px;padding:12px}
.bt-mh-tile{display:flex;align-items:center;gap:10px;min-width:0;padding:10px 12px;border:1px solid var(--bt-line);border-radius:10px;background:var(--bt-card);color:var(--bt-ink);font:inherit;text-align:left;cursor:pointer;transition:background .12s ease,border-color .12s ease}
.bt-mh-tile:hover{border-color:var(--bt-accent);background:var(--bt-hover)}
.bt-mh-tile:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px}
.bt-mh-tile-copy{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}
.bt-mh-tile-name{font-size:13px;line-height:18px;color:var(--bt-ink);min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bt-mh-tile-custom .bt-mh-mark{border:1px dashed var(--bt-line-2)}
.bt-mh-fields{display:flex;flex-direction:column}
.bt-mh-field{display:grid;grid-template-columns:132px minmax(0,1fr);align-items:center;gap:12px;padding:10px 14px;min-height:40px}
.bt-mh-field+.bt-mh-field{border-top:1px solid var(--bt-line)}
.bt-mh-label{font-size:13px;line-height:18px;color:var(--bt-ink)}
.bt-mh-control{display:flex;flex-direction:column;gap:6px;min-width:0}
.bt-mh-control>.bt-input{height:34px;width:100%;box-sizing:border-box}
.bt-mh-key{display:flex;align-items:center;gap:8px;height:34px;box-sizing:border-box;padding:0 11px;border:1px solid var(--bt-line-2);border-radius:8px;background:var(--bt-card);min-width:0}
.bt-mh-key:focus-within{border-color:var(--bt-accent)}
.bt-mh-key>svg{flex:none;color:var(--bt-ink-3)}
.bt-mh-key[data-saved] .bt-secret-input::placeholder{color:var(--bt-ink-2);font-family:var(--bt-mono);letter-spacing:.04em}
.bt-mh-models-wrap{display:flex;flex-direction:column;gap:8px;padding:12px 14px}
.bt-mh-models{display:flex;flex-direction:column;border:1px solid var(--bt-line);border-radius:8px;overflow:clip}
.bt-mh-model{display:flex;align-items:center;gap:10px;min-height:36px;padding:6px 10px;box-sizing:border-box}
.bt-mh-model+.bt-mh-model{border-top:1px solid var(--bt-line)}
.bt-mh-model-copy{display:flex;align-items:center;gap:8px;min-width:0;flex:1;flex-wrap:wrap}
.bt-mh-model-copy code{font-size:13px;line-height:18px;color:var(--bt-ink);overflow-wrap:anywhere}
.bt-mh-remove{display:inline-flex;align-items:center;justify-content:center;flex:none;width:24px;height:24px;padding:0;border:0;border-radius:6px;background:none;color:var(--bt-ink-3);cursor:pointer}
.bt-mh-remove:hover:not(:disabled){background:var(--bt-hover);color:var(--bt-danger)}
.bt-mh-remove svg{width:13px;height:13px}
.bt-mh-add-row{display:flex;align-items:center;gap:8px}
.bt-mh-add-row>.bt-input{flex:1;height:34px;min-width:0;box-sizing:border-box}
.bt-mh-models-empty{padding:2px 0}
.bt-mh-spin{display:inline-flex;animation:bt-mh-spin 1s linear infinite}
.bt-mh-spin svg{width:14px;height:14px}
@keyframes bt-mh-spin{to{transform:rotate(360deg)}}
.bt-mh-danger{display:flex;justify-content:flex-start}
.bt-mh-danger-btn{display:inline-flex;align-items:center;gap:6px;padding:0;border:0;background:none;color:var(--bt-danger);font:inherit;font-size:13px;cursor:pointer}
.bt-mh-danger-btn svg{width:14px;height:14px}
.bt-mh-danger-btn:disabled{opacity:.5;cursor:default}
.bt-mh-confirm{display:flex;flex-direction:column;gap:12px;padding:14px;border:1px solid var(--bt-line);border-radius:10px;background:var(--bt-card)}
.bt-mh-confirm-actions{display:flex;justify-content:flex-end;gap:8px}
.bt-mh-savebar{display:flex;justify-content:flex-end;align-items:center;gap:10px}
.bt-mh-skeleton{height:56px;border-radius:12px;background:var(--bt-hover);opacity:.7}
@media (max-width:640px){.bt-mh-field{grid-template-columns:minmax(0,1fr);gap:6px}.bt-mh-row-control .bt-mh-hint{display:none}}
`

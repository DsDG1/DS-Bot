// Proactive Center (Web-only): quiet-first project inspection, zero-history
// outsider review, Inbox notification throttling, role model routing, idle task
// pool, and read-only bi-weekly upstream self-maintenance reports.
import { createElement as h, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { call } from './api.js'
import { CloseIcon } from './icons.js'
import { language as currentLocale, t } from './i18n.js'
import { ProactiveIcon } from './proactive-entry.js'
import { DeepView, EmptyState, Segmented, SelectMenu, StatusAlert, Switch } from './ui/index.js'

const LANGUAGE_NAME = {
  en: 'English',
  zh: 'Simplified Chinese',
  'zh-tw': 'Traditional Chinese',
  ja: 'Japanese',
  ko: 'Korean',
  es: 'Spanish',
  fr: 'French',
  de: 'German',
}

const NOTIF_MODES = [
  { value: 'quiet', label: 'Quiet (critical only)' },
  { value: 'daily', label: 'Daily digest' },
  { value: 'active', label: 'Active (surface all)' },
  { value: 'autonomous', label: 'Autonomous (digest + critical)' },
  { value: 'dnd', label: 'Do not disturb' },
]

const PERSONAS = [
  { value: 'first-time-user', label: 'First-time user' },
  { value: 'picky-veteran', label: 'Picky veteran' },
  { value: 'migrating-learner', label: 'Migrating learner' },
  { value: 'custom', label: 'Custom persona…' },
]

const ROLE_SLOTS = [
  { id: 'executor', label: 'Executor' },
  { id: 'verifier', label: 'Verifier' },
  { id: 'inspector', label: 'Inspector' },
  { id: 'outsider', label: 'Outsider reviewer' },
  { id: 'researcher', label: 'Researcher / Idle pool' },
]

const CHECK_OPTIONS = [
  { id: 'bugs', label: 'Bugs' },
  { id: 'tests', label: 'Tests' },
  { id: 'docs', label: 'Docs drift' },
  { id: 'dependencies', label: 'Dependencies' },
  { id: 'stale', label: 'Stale items' },
  { id: 'goal-drift', label: 'Goal drift' },
  { id: 'opportunities', label: 'Opportunities' },
]

const IDLE_KINDS = [
  { value: 'tests', label: 'Add unit tests' },
  { value: 'bugs', label: 'Check historical bugs' },
  { value: 'docs', label: 'Refresh docs / Wiki' },
  { value: 'cleanup', label: 'Spot dead code' },
  { value: 'research', label: 'Explore alternatives' },
]

export function ProactivePane({ paneLeft, roster, actions }) {
  const [tab, setTab] = useState('feed')
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const [state, setState] = useState({
    config: {
      notificationPolicy: { mode: 'daily', quietHoursStart: 23, quietHoursEnd: 8 },
      roleModels: {},
      idlePool: { enabled: false, dailyTokenLimit: 500_000, windowStartHour: 1, windowEndHour: 6 },
      selfMaintenance: { enabled: false, intervalDays: 15, lastRunAt: null },
      inspectionsByProject: {},
    },
    findings: [],
    idleTasks: [],
    todayTokens: 0,
    projects: [],
    availableModels: [],
  })
  const [runs, setRuns] = useState([])
  const [expandedRun, setExpandedRun] = useState(null)
  const [expandedEvidence, setExpandedEvidence] = useState({})

  // Inspect & Outsider forms
  const [inspectProjId, setInspectProjId] = useState('')
  const [inspectChecks, setInspectChecks] = useState(CHECK_OPTIONS.map(c => c.id))
  const [outsiderProjId, setOutsiderProjId] = useState('')
  const [outsiderPersona, setOutsiderPersona] = useState('first-time-user')
  const [outsiderCustom, setOutsiderCustom] = useState('')
  const [outsiderHint, setOutsiderHint] = useState('')

  // Idle pool form
  const [idleProjId, setIdleProjId] = useState('')
  const [idleKind, setIdleKind] = useState('tests')
  const [idleTitle, setIdleTitle] = useState('')
  const [idlePrompt, setIdlePrompt] = useState('')

  // Draft numeric & path fields so typing doesn't fire proactive-config on every keystroke.
  const [draftQuietStart, setDraftQuietStart] = useState('23')
  const [draftQuietEnd, setDraftQuietEnd] = useState('8')
  const [draftTokenLimit, setDraftTokenLimit] = useState('500000')
  const [draftWinStart, setDraftWinStart] = useState('1')
  const [draftWinEnd, setDraftWinEnd] = useState('6')
  const [draftRepoDir, setDraftRepoDir] = useState('')

  const paneRef = useRef(null)
  const draftsInitRef = useRef(false)
  const readOnly = Boolean(roster?.readOnly)
  const activeLang = LANGUAGE_NAME[currentLocale?.()] ?? undefined

  const syncDrafts = useCallback((cfg) => {
    if (!cfg) return
    setDraftQuietStart(String(cfg.notificationPolicy?.quietHoursStart ?? 23))
    setDraftQuietEnd(String(cfg.notificationPolicy?.quietHoursEnd ?? 8))
    setDraftTokenLimit(String(cfg.idlePool?.dailyTokenLimit ?? 500_000))
    setDraftWinStart(String(cfg.idlePool?.windowStartHour ?? 1))
    setDraftWinEnd(String(cfg.idlePool?.windowEndHour ?? 6))
    setDraftRepoDir(String(cfg.selfMaintenance?.repoDir ?? ''))
  }, [])

  const refreshState = useCallback(async () => {
    try {
      const data = await call('proactive-state')
      if (data && typeof data === 'object') {
        const nextCfg = data.config ?? null
        const projects = Array.isArray(data.projects) ? data.projects : []
        setState(prev => ({
          config: nextCfg ?? prev.config,
          findings: Array.isArray(data.findings) ? data.findings : [],
          idleTasks: Array.isArray(data.idleTasks) ? data.idleTasks : [],
          todayTokens: Number(data.todayTokens) || 0,
          projects,
          availableModels: Array.isArray(data.availableModels) ? data.availableModels : [],
        }))
        if (nextCfg && !draftsInitRef.current) {
          draftsInitRef.current = true
          syncDrafts(nextCfg)
        }
        const fallbackId = projects[0]?.id ?? ''
        setInspectProjId(prev => (projects.some(proj => proj.id === prev) ? prev : fallbackId))
        setOutsiderProjId(prev => (projects.some(proj => proj.id === prev) ? prev : fallbackId))
      }
    } catch (err) {
      setError(err?.message || t('Could not load Proactive Center'))
    } finally {
      setLoading(false)
    }
  }, [syncDrafts])

  useEffect(() => {
    void refreshState()
    paneRef.current?.focus?.()
  }, [refreshState])

  useEffect(() => {
    const onKey = (event) => {
      if (event.defaultPrevented || event.key !== 'Escape') return
      event.preventDefault()
      actions.closeProactive?.()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [actions])

  const saveConfig = async (patch) => {
    setError('')
    setBusy('config')
    try {
      const res = await call('proactive-config', patch)
      if (res?.config) {
        setState(prev => ({ ...prev, config: res.config }))
        syncDrafts(res.config)
      }
      setNotice(t('Policy updated.'))
    } catch (err) {
      setError(err?.message || t('Could not update policy'))
    } finally {
      setBusy('')
    }
  }

  const refreshRuns = useCallback(async () => {
    try {
      const data = await call('harness-runs', { limit: 15 })
      if (Array.isArray(data?.runs)) {
        setRuns(data.runs.filter(r => r && String(r.kind ?? '').startsWith('proactive-')))
      }
    } catch {
      // ignore transient poll errors
    }
  }, [])

  const hasRunning = runs.some(r => r.status === 'running')
  const prevRunningRef = useRef(false)
  useEffect(() => {
    void refreshRuns()
  }, [refreshRuns])

  useEffect(() => {
    if (prevRunningRef.current && !hasRunning) {
      void refreshState()
      if (expandedRun?.id) {
        call('harness-run', { runId: expandedRun.id })
          .then(res => { if (res?.run) setExpandedRun(res.run) })
          .catch(() => {})
      }
    }
    prevRunningRef.current = hasRunning
    if (!hasRunning) return undefined
    let alive = true
    let inFlight = false
    const timer = setInterval(async () => {
      if (!alive || inFlight) return
      inFlight = true
      try {
        await refreshRuns()
        if (expandedRun?.id && expandedRun.status === 'running') {
          const res = await call('harness-run', { runId: expandedRun.id }).catch(() => null)
          if (alive && res?.run) setExpandedRun(res.run)
        }
      } finally {
        inFlight = false
      }
    }, 1_200)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [hasRunning, refreshRuns, refreshState, expandedRun?.id, expandedRun?.status])

  useEffect(() => {
    if (!inspectProjId) return
    const saved = state.config.inspectionsByProject?.[inspectProjId]?.checks
    if (Array.isArray(saved)) setInspectChecks(saved)
  }, [inspectProjId, state.config.inspectionsByProject])

  const handleToggleRunTrace = async (runId) => {
    if (expandedRun?.id === runId) {
      setExpandedRun(null)
      return
    }
    try {
      const res = await call('harness-run', { runId })
      if (res?.run) setExpandedRun(res.run)
    } catch {
      // ignore
    }
  }

  const handleCancelRun = async (runId) => {
    try {
      await call('harness-cancel', { runId })
      await refreshRuns()
      if (expandedRun?.id === runId) {
        const res = await call('harness-run', { runId }).catch(() => null)
        if (res?.run) setExpandedRun(res.run)
      }
    } catch {
      // ignore
    }
  }

  const handleInspect = async () => {
    if (!inspectProjId) { setError(t('Select a project first')); return }
    setError('')
    setNotice('')
    setBusy('inspect')
    try {
      const res = await call('proactive-inspect', {
        projectId: inspectProjId,
        checks: inspectChecks,
        async: true,
        ...(activeLang ? { language: activeLang } : {}),
      })
      if (res?.async) {
        await refreshRuns()
        setNotice(t('Deep inspection started in background…'))
        setTab('feed')
      } else {
        await refreshState()
        if (res?.quiet) setNotice(t('All quiet — nothing urgent found.'))
        else {
          setNotice(t('Found {n} item(s) to review.', { n: res?.added?.length ?? 0 }))
          setTab('feed')
        }
      }
    } catch (err) {
      setError(err?.message || t('Could not run inspection'))
    } finally {
      setBusy('')
    }
  }

  const handleOutsider = async () => {
    const persona = outsiderPersona === 'custom' ? outsiderCustom.trim() : outsiderPersona
    if (!persona) { setError(t('Describe the outsider persona first')); return }
    setError('')
    setNotice('')
    setBusy('outsider')
    try {
      const res = await call('proactive-outsider', {
        projectId: outsiderProjId || undefined,
        persona,
        targetHint: outsiderHint.trim(),
        async: true,
        ...(activeLang ? { language: activeLang } : {}),
      })
      if (res?.async) {
        await refreshRuns()
        setNotice(t('Outsider review started in background…'))
        setTab('feed')
      } else {
        await refreshState()
        setNotice(t('Outsider review added as hypotheses to review.'))
        setTab('feed')
      }
    } catch (err) {
      setError(err?.message || t('Could not run outsider review'))
    } finally {
      setBusy('')
    }
  }

  const handleActFinding = async (id, action) => {
    setError('')
    setNotice('')
    setBusy(`act:${id}`)
    try {
      const res = await call('proactive-finding-act', { id, action, ...(activeLang ? { language: activeLang } : {}) })
      if (Array.isArray(res?.findings)) setState(prev => ({ ...prev, findings: res.findings }))
      if (action === 'expand' && res?.treeId) {
        actions.openEnvisager?.(res.treeId)
      } else if (action === 'exclude') {
        setNotice(t('Added to unified negative memory.'))
      }
    } catch (err) {
      setError(err?.message || t('Could not handle finding'))
    } finally {
      setBusy('')
    }
  }

  const handleDigest = async () => {
    setError('')
    setNotice('')
    setBusy('digest')
    try {
      await call('proactive-digest')
      await refreshState()
      setNotice(t('Daily digest built.'))
    } catch (err) {
      setError(err?.message || t('Could not build digest'))
    } finally {
      setBusy('')
    }
  }

  const handleClearDismissed = async () => {
    setError('')
    setBusy('clear')
    try {
      const res = await call('proactive-clear-dismissed')
      if (Array.isArray(res?.findings)) setState(prev => ({ ...prev, findings: res.findings }))
    } catch (err) {
      setError(err?.message || t('Could not clear findings'))
    } finally {
      setBusy('')
    }
  }

  const handleIdleAdd = async () => {
    if (!idleTitle.trim()) return
    setError('')
    setBusy('idle-add')
    try {
      const res = await call('proactive-idle-add', {
        projectId: idleProjId || undefined,
        kind: idleKind,
        title: idleTitle.trim(),
        prompt: idlePrompt.trim(),
      })
      if (Array.isArray(res?.idleTasks)) setState(prev => ({ ...prev, idleTasks: res.idleTasks }))
      setIdleTitle('')
      setIdlePrompt('')
    } catch (err) {
      setError(err?.message || t('Could not add idle task'))
    } finally {
      setBusy('')
    }
  }

  const handleIdleRun = async (taskId) => {
    setError('')
    setNotice('')
    setBusy(`idle-run:${taskId ?? 'next'}`)
    try {
      const res = await call('proactive-idle-run', { force: true, taskId, async: true, ...(activeLang ? { language: activeLang } : {}) })
      await refreshRuns()
      await refreshState()
      if (res?.async) setNotice(t('Idle task started in background…'))
      else if (res?.ran) setNotice(t('Idle task finished — result added to Feed.'))
      else setNotice(t('Idle task skipped: {reason}', { reason: res?.reason ?? 'unknown' }))
    } catch (err) {
      setError(err?.message || t('Could not run idle task'))
    } finally {
      setBusy('')
    }
  }

  const handleIdleRemove = async (id) => {
    setError('')
    setBusy(`idle-rm:${id}`)
    try {
      const res = await call('proactive-idle-remove', { id })
      if (Array.isArray(res?.idleTasks)) setState(prev => ({ ...prev, idleTasks: res.idleTasks }))
    } catch (err) {
      setError(err?.message || t('Could not remove idle task'))
    } finally {
      setBusy('')
    }
  }

  const handleMaintenance = async () => {
    setError('')
    setNotice('')
    setBusy('maint')
    try {
      const res = await call('proactive-self-maintenance', { fetchUpstream: false })
      await refreshState()
      setNotice(t('Read-only maintenance report ready ({n} commit(s)).', { n: res?.commitCount ?? 0 }))
      setTab('feed')
    } catch (err) {
      setError(err?.message || t('Could not run maintenance check'))
    } finally {
      setBusy('')
    }
  }

  const projectOptions = useMemo(() => [
    { value: '', label: t('No specific project') },
    ...state.projects.map(proj => ({ value: proj.id, label: proj.name })),
  ], [state.projects])

  const projectOnlyOptions = useMemo(
    () => state.projects.map(proj => ({ value: proj.id, label: proj.name })),
    [state.projects],
  )

  const modelOptions = useMemo(() => {
    const items = state.availableModels.length > 0
      ? state.availableModels
      : (roster?.models ?? []).filter(m => m && !m.needsKey && m.ref)
    const out = [{ value: '', label: t('Auto (follow default)') }]
    const seen = new Set()
    for (const model of items) {
      if (!model?.ref || seen.has(model.ref)) continue
      seen.add(model.ref)
      out.push({ value: model.ref, label: model.providerName ? `${model.name ?? model.id} · ${model.providerName}` : (model.name ?? model.ref) })
    }
    return out
  }, [state.availableModels, roster?.models])

  const openFindings = state.findings.filter(item => item.status === 'open')
  const isWorking = busy !== '' || readOnly
  const toggleCheck = (id) => {
    setInspectChecks(prev => (prev.includes(id) ? prev.filter(item => item !== id) : [...prev, id]))
  }

  const renderRunsPanel = () => {
    if (runs.length === 0) return null
    const visibleRuns = runs.filter(r => r.status === 'running').length > 0
      ? runs.slice(0, 6)
      : runs.slice(0, 3)
    return h('div', { className: 'bt-pr-card' },
      h('div', { className: 'bt-pr-toolbar' },
        h('div', { className: 'bt-pr-label' }, t('Background harness runs')),
        h('button', { type: 'button', className: 'bt-pr-ghost', onClick: refreshRuns }, t('Refresh'))),
      visibleRuns.map(run => h('div', { key: run.id, className: 'bt-pr-run-row' },
        h('div', { className: 'bt-pr-item' },
          h('div', { className: 'bt-pr-item-main' },
            h('div', { className: 'bt-pr-item-top' },
              h('strong', null, run.title),
              h('span', { className: 'bt-pr-pill' }, run.status),
              h('span', { className: 'bt-pr-meta' }, t('{n} tool step(s)', { n: run.stepCount ?? 0 }))),
            run.currentAction ? h('div', { className: 'bt-pr-meta' }, run.currentAction) : null,
            run.error ? h('div', { className: 'bt-pr-meta bt-pr-danger' }, run.error) : null,
            run.resultSummary ? h('div', { className: 'bt-pr-meta' }, run.resultSummary) : null),
          h('div', { className: 'bt-pr-actions' },
            h('button', { type: 'button', className: 'bt-pr-ghost', onClick: () => handleToggleRunTrace(run.id) },
              expandedRun?.id === run.id ? t('Hide trace') : t('Trace')),
            run.status === 'running' ? h('button', {
              type: 'button', className: 'bt-pr-ghost bt-pr-danger', onClick: () => handleCancelRun(run.id),
            }, t('Cancel')) : null)),
        expandedRun?.id === run.id && expandedRun.steps?.length > 0 ? h('div', { className: 'bt-pr-trace' },
          expandedRun.steps.map(step => h('div', { key: step.index, className: 'bt-pr-trace-step' },
            h('code', null, `#${step.index} ${step.tool}${step.args ? `(${step.args})` : ''} · ${step.durationMs}ms`),
            h('div', { className: 'bt-pr-meta' }, step.summary)))) : null)))
  }

  const renderFeedTab = () => h('div', { className: 'bt-pr-stack' },
    renderRunsPanel(),
    h('div', { className: 'bt-pr-toolbar' },
      h('span', { className: 'bt-pr-pill' }, t('Mode: {mode}', { mode: state.config.notificationPolicy?.mode ?? 'daily' })),
      h('div', { className: 'bt-pr-actions' },
        h('button', { type: 'button', className: 'bt-pr-secondary', disabled: isWorking, onClick: handleDigest }, t('Build daily digest')),
        state.findings.length > openFindings.length ? h('button', { type: 'button', className: 'bt-pr-ghost', disabled: isWorking, onClick: handleClearDismissed }, t('Clear dismissed')) : null)),
    openFindings.length === 0
      ? h(EmptyState, { className: 'bt-pr-empty' }, t('All quiet. Run a project inspection or outsider review when ready.'))
      : openFindings.map(item => h(DeepView, {
          key: item.id,
          wide: true,
          icon: h(ProactiveIcon, { size: 16 }),
          title: item.title,
          detail: `${item.kind}${item.projectName ? ` · ${item.projectName}` : ''}${item.hypothesis ? ` · ${t('Hypothesis')}` : ''}${item.toolCallCount ? ` · ${t('{n} tool step(s)', { n: item.toolCallCount })}` : ''}`,
          actions: [
            item.kind !== 'digest' && item.kind !== 'maintenance' ? {
              label: t('Explore in Envisager'),
              variant: 'primary',
              disabled: isWorking,
              onClick: () => handleActFinding(item.id, 'expand'),
            } : null,
            item.projectId ? {
              label: t('Open Wiki'),
              variant: 'secondary',
              onClick: () => actions.openWiki?.(item.projectId),
            } : null,
            item.kind !== 'digest' && item.kind !== 'maintenance' ? {
              label: t('Exclude'),
              variant: 'secondary',
              disabled: isWorking,
              onClick: () => handleActFinding(item.id, 'exclude'),
            } : null,
            {
              label: t('Dismiss'),
              variant: 'quiet',
              disabled: isWorking,
              onClick: () => handleActFinding(item.id, 'dismiss'),
            },
          ].filter(Boolean),
        },
        h('div', { className: 'bt-pr-finding-body' },
          item.summary ? h('strong', null, item.summary) : null,
          item.details ? h('pre', { className: 'bt-pr-pre' }, item.details) : null,
          item.evidence?.length > 0 ? h('div', { className: 'bt-pr-ev-block' },
            h('button', {
              type: 'button', className: 'bt-pr-ghost',
              onClick: () => setExpandedEvidence(prev => ({ ...prev, [item.id]: !prev[item.id] })),
            }, expandedEvidence[item.id] ? t('Hide evidence ({n})', { n: item.evidence.length }) : t('Evidence ({n})', { n: item.evidence.length })),
            expandedEvidence[item.id] ? h('div', { className: 'bt-pr-checks' },
              item.evidence.map((ev, eIdx) => h('span', { key: eIdx, className: 'bt-pr-pill' }, ev))) : null) : null))))

  const renderInspectTab = () => h('div', { className: 'bt-pr-stack' },
    h('div', { className: 'bt-pr-card' },
      h('div', { className: 'bt-pr-label' }, t('Quiet-first project inspection')),
      h('p', { className: 'bt-pr-meta' }, t('Stays silent when everything looks healthy; only adds a finding for real issues or opportunities.')),
      state.projects.length === 0
        ? h('div', { className: 'bt-pr-meta' }, t('Register a project in Living Wiki first.'))
        : h('div', { className: 'bt-pr-stack' },
            h(SelectMenu, { value: inspectProjId, onChange: setInspectProjId, options: projectOnlyOptions, label: t('Project') }),
            h('div', { className: 'bt-pr-switch-row' },
              h('span', null, t('Auto-inspect this project periodically')),
              h(Switch, {
                label: t('Auto-inspect this project periodically'),
                disabled: isWorking,
                on: state.config.inspectionsByProject?.[inspectProjId]?.enabled === true,
                onChange: next => saveConfig({
                  inspectionsByProject: {
                    [inspectProjId]: {
                      ...(state.config.inspectionsByProject?.[inspectProjId] ?? { intervalHours: 24 }),
                      enabled: next,
                      checks: inspectChecks,
                    },
                  },
                }),
              })),
            h('div', { className: 'bt-pr-checks' },
              CHECK_OPTIONS.map(opt => h('button', {
                key: opt.id, type: 'button', className: 'bt-pr-check-btn',
                'aria-pressed': inspectChecks.includes(opt.id),
                onClick: () => toggleCheck(opt.id),
              }, t(opt.label)))),
            h('div', { className: 'bt-pr-row-end' },
              h('button', { type: 'button', className: 'bt-pr-primary', disabled: isWorking || inspectChecks.length === 0, onClick: handleInspect },
                busy === 'inspect' ? t('Inspecting…') : t('Run inspection'))))),
    h('div', { className: 'bt-pr-card' },
      h('div', { className: 'bt-pr-label' }, t('Zero-history outsider review')),
      h('p', { className: 'bt-pr-meta' }, t('Deliberately skips Living Wiki, decisions, and git history. Results are hypotheses until verified with real users.')),
      h('div', { className: 'bt-pr-grid' },
        h(SelectMenu, { value: outsiderProjId, onChange: setOutsiderProjId, options: projectOptions, label: t('Project') }),
        h(SelectMenu, { value: outsiderPersona, onChange: setOutsiderPersona, options: PERSONAS.map(p => ({ value: p.value, label: t(p.label) })), label: t('Persona') })),
      outsiderPersona === 'custom' ? h('input', {
        type: 'text', className: 'bt-pr-input', value: outsiderCustom,
        placeholder: t('Describe the outsider user persona…'),
        onChange: event => setOutsiderCustom(event.target.value),
      }) : null,
      h('input', {
        type: 'text', className: 'bt-pr-input', value: outsiderHint,
        placeholder: t('Optional task they try (e.g. create a first lesson in 2 minutes)'),
        onChange: event => setOutsiderHint(event.target.value),
      }),
      h('div', { className: 'bt-pr-row-end' },
        h('button', { type: 'button', className: 'bt-pr-primary', disabled: isWorking, onClick: handleOutsider },
          busy === 'outsider' ? t('Reviewing…') : t('Run outsider review')))),
    h('div', { className: 'bt-pr-card' },
      h('div', { className: 'bt-pr-label' }, t('Bi-weekly DS Bot self-maintenance (read-only)')),
      h('p', { className: 'bt-pr-meta' }, t('Checks upstream commits and CUSTOMIZATION.md without modifying files or restarting Docker.')),
      h('div', { className: 'bt-pr-toolbar' },
        h('span', { className: 'bt-pr-meta' },
          state.config.selfMaintenance?.lastRunAt
            ? t('Last run: {date}', { date: new Date(state.config.selfMaintenance.lastRunAt).toLocaleString() })
            : t('Never run yet')),
        h('button', { type: 'button', className: 'bt-pr-secondary', disabled: isWorking, onClick: handleMaintenance },
          busy === 'maint' ? t('Checking…') : t('Run maintenance check')))))

  const renderIdleTab = () => h('div', { className: 'bt-pr-stack' },
    h('div', { className: 'bt-pr-card' },
      h('div', { className: 'bt-pr-toolbar' },
        h('div', { className: 'bt-pr-label' }, t('Idle task pool ("do when spare budget allows")')),
        h('span', { className: 'bt-pr-pill' }, t('Today: {n} tokens', { n: state.todayTokens.toLocaleString() }))),
      h('div', { className: 'bt-pr-switch-row' },
        h('span', null, t('Auto-run in quiet window')),
        h(Switch, {
          label: t('Auto-run in quiet window'),
          disabled: isWorking,
          on: state.config.idlePool?.enabled === true,
          onChange: next => saveConfig({ idlePool: { enabled: next } }),
        })),
      h('div', { className: 'bt-pr-grid-3' },
        h('div', { className: 'bt-pr-field' },
          h('label', { className: 'bt-pr-label' }, t('Daily token cap')),
          h('input', {
            type: 'number', className: 'bt-pr-input', min: 0, disabled: readOnly,
            value: draftTokenLimit,
            onChange: event => setDraftTokenLimit(event.target.value),
            onBlur: () => {
              const saved = state.config.idlePool?.dailyTokenLimit ?? 500_000
              const raw = draftTokenLimit.trim()
              const parsed = raw === '' ? Number.NaN : Number(raw)
              const next = Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : saved
              setDraftTokenLimit(String(next))
              if (next !== saved) {
                void saveConfig({ idlePool: { dailyTokenLimit: next } })
              }
            },
          })),
        h('div', { className: 'bt-pr-field' },
          h('label', { className: 'bt-pr-label' }, t('Window start (hour)')),
          h('input', {
            type: 'number', className: 'bt-pr-input', min: 0, max: 23, disabled: readOnly,
            value: draftWinStart,
            onChange: event => setDraftWinStart(event.target.value),
            onBlur: () => {
              const saved = state.config.idlePool?.windowStartHour ?? 1
              const next = Math.max(0, Math.min(23, Number(draftWinStart) || 0))
              setDraftWinStart(String(next))
              if (next !== saved) {
                void saveConfig({ idlePool: { windowStartHour: next } })
              }
            },
          })),
        h('div', { className: 'bt-pr-field' },
          h('label', { className: 'bt-pr-label' }, t('Window end (hour)')),
          h('input', {
            type: 'number', className: 'bt-pr-input', min: 0, max: 23, disabled: readOnly,
            value: draftWinEnd,
            onChange: event => setDraftWinEnd(event.target.value),
            onBlur: () => {
              const saved = state.config.idlePool?.windowEndHour ?? 6
              const next = Math.max(0, Math.min(23, Number(draftWinEnd) || 0))
              setDraftWinEnd(String(next))
              if (next !== saved) {
                void saveConfig({ idlePool: { windowEndHour: next } })
              }
            },
          })))),
    h('div', { className: 'bt-pr-card' },
      h('div', { className: 'bt-pr-label' }, t('Queue a low-priority task')),
      h('div', { className: 'bt-pr-grid' },
        h(SelectMenu, { value: idleProjId, onChange: setIdleProjId, options: projectOptions, label: t('Project') }),
        h(SelectMenu, { value: idleKind, onChange: setIdleKind, options: IDLE_KINDS.map(k => ({ value: k.value, label: t(k.label) })), label: t('Task type') })),
      h('input', {
        type: 'text', className: 'bt-pr-input', value: idleTitle,
        placeholder: t('Short task title…'),
        onChange: event => setIdleTitle(event.target.value),
      }),
      h('textarea', {
        className: 'bt-pr-textarea', rows: 2, value: idlePrompt,
        placeholder: t('Optional details…'),
        onChange: event => setIdlePrompt(event.target.value),
      }),
      h('div', { className: 'bt-pr-row-end' },
        h('button', { type: 'button', className: 'bt-pr-primary', disabled: isWorking || !idleTitle.trim(), onClick: handleIdleAdd }, t('Add to pool')))),
    state.idleTasks.length === 0
      ? h(EmptyState, { className: 'bt-pr-empty' }, t('Idle pool is empty.'))
      : state.idleTasks.map(task => h('div', { key: task.id, className: 'bt-pr-item' },
          h('div', { className: 'bt-pr-item-main' },
            h('div', { className: 'bt-pr-item-top' },
              h('strong', null, task.title),
              h('span', { className: 'bt-pr-pill' }, task.status)),
            task.resultSummary ? h('div', { className: 'bt-pr-meta' }, task.resultSummary) : null),
          h('div', { className: 'bt-pr-actions' },
            task.status === 'queued' ? h('button', { type: 'button', className: 'bt-pr-secondary', disabled: isWorking, onClick: () => handleIdleRun(task.id) }, t('Run now')) : null,
            h('button', {
              type: 'button', className: 'bt-pr-ghost bt-pr-danger',
              disabled: isWorking || task.status === 'running',
              onClick: () => handleIdleRemove(task.id),
            }, t('Remove'))))))

  const renderPolicyTab = () => h('div', { className: 'bt-pr-stack' },
    h('div', { className: 'bt-pr-card' },
      h('div', { className: 'bt-pr-label' }, t('Inbox notification throttling (Web only)')),
      h('div', { className: 'bt-pr-grid-3' },
        h('div', { className: 'bt-pr-field' },
          h('label', { className: 'bt-pr-label' }, t('Mode')),
          h(SelectMenu, {
            value: state.config.notificationPolicy?.mode ?? 'daily',
            disabled: isWorking,
            onChange: mode => saveConfig({ notificationPolicy: { mode } }),
            options: NOTIF_MODES.map(m => ({ value: m.value, label: t(m.label) })),
            label: t('Mode'),
          })),
        h('div', { className: 'bt-pr-field' },
          h('label', { className: 'bt-pr-label' }, t('Quiet start (hour)')),
          h('input', {
            type: 'number', className: 'bt-pr-input', min: 0, max: 23, disabled: readOnly,
            value: draftQuietStart,
            onChange: event => setDraftQuietStart(event.target.value),
            onBlur: () => {
              const saved = state.config.notificationPolicy?.quietHoursStart ?? 23
              const next = Math.max(0, Math.min(23, Number(draftQuietStart) || 0))
              setDraftQuietStart(String(next))
              if (next !== saved) {
                void saveConfig({ notificationPolicy: { quietHoursStart: next } })
              }
            },
          })),
        h('div', { className: 'bt-pr-field' },
          h('label', { className: 'bt-pr-label' }, t('Quiet end (hour)')),
          h('input', {
            type: 'number', className: 'bt-pr-input', min: 0, max: 23, disabled: readOnly,
            value: draftQuietEnd,
            onChange: event => setDraftQuietEnd(event.target.value),
            onBlur: () => {
              const saved = state.config.notificationPolicy?.quietHoursEnd ?? 8
              const next = Math.max(0, Math.min(23, Number(draftQuietEnd) || 0))
              setDraftQuietEnd(String(next))
              if (next !== saved) {
                void saveConfig({ notificationPolicy: { quietHoursEnd: next } })
              }
            },
          })))),
    h('div', { className: 'bt-pr-card' },
      h('div', { className: 'bt-pr-label' }, t('Role model routing (temporary workers & background checks)')),
      h('div', { className: 'bt-pr-stack' },
        ROLE_SLOTS.map(slot => h('div', { key: slot.id, className: 'bt-pr-role-row' },
          h('span', null, t(slot.label)),
          h(SelectMenu, {
            value: state.config.roleModels?.[slot.id] ?? '',
            disabled: isWorking,
            onChange: val => saveConfig({ roleModels: { [slot.id]: val || null } }),
            options: modelOptions,
            label: t(slot.label),
            className: 'bt-pr-role-sel',
          }))))),
    h('div', { className: 'bt-pr-card' },
      h('div', { className: 'bt-pr-switch-row' },
        h('span', null, t('Auto-schedule 15-day self-maintenance report')),
        h(Switch, {
          label: t('Auto-schedule 15-day self-maintenance report'),
          disabled: isWorking,
          on: state.config.selfMaintenance?.enabled === true,
          onChange: next => saveConfig({ selfMaintenance: { enabled: next } }),
        })),
      h('div', { className: 'bt-pr-field' },
        h('label', { className: 'bt-pr-label' }, t('Repository path (optional)')),
        h('div', { className: 'bt-pr-actions' },
          h('input', {
            type: 'text', className: 'bt-pr-input', disabled: readOnly,
            value: draftRepoDir,
            placeholder: t('Leave blank to use current runtime folder'),
            onChange: event => setDraftRepoDir(event.target.value),
          }),
          h('button', {
            type: 'button', className: 'bt-pr-secondary', disabled: isWorking,
            onClick: () => saveConfig({ selfMaintenance: { repoDir: draftRepoDir.trim() || null } }),
          }, t('Save path'))))))

  return h('div', { className: 'bt-pane bt-pr-pane', style: { left: paneLeft } },
    h('div', { className: 'bt-pr-page', ref: paneRef, tabIndex: -1, role: 'region', 'aria-label': t('Proactive') },
      h('header', { className: 'bt-pr-top' },
        h('div', { className: 'bt-pr-top-in' },
          h('div', { className: 'bt-pr-head-left' },
            h('h1', { className: 'bt-pr-title' }, h(ProactiveIcon, { size: 18 }), h('span', null, t('Proactive'))),
            h(Segmented, { label: t('Proactive views'), value: tab, className: 'bt-pr-seg' },
              h('button', { type: 'button', 'aria-pressed': tab === 'feed', onClick: () => setTab('feed') },
                t('Feed'),
                openFindings.length > 0 ? h('span', { className: 'bt-pr-tab-n' }, String(openFindings.length)) : null),
              h('button', { type: 'button', 'aria-pressed': tab === 'inspect', onClick: () => setTab('inspect') }, t('Inspect')),
              h('button', { type: 'button', 'aria-pressed': tab === 'idle', onClick: () => setTab('idle') }, t('Idle pool')),
              h('button', { type: 'button', 'aria-pressed': tab === 'policy', onClick: () => setTab('policy') }, t('Policies')))),
          h('button', {
            type: 'button', className: 'bt-round bt-pr-close',
            'aria-label': t('Close Proactive'), title: t('Close'),
            onClick: () => actions.closeProactive?.(),
          }, h(CloseIcon)))),
      h('main', { className: 'bt-pr-body' },
        h('div', { className: 'bt-pr-inner' },
          h(StatusAlert, { error, notice, className: 'bt-pr-alert' }),
          loading
            ? h(EmptyState, { className: 'bt-pr-empty' }, t('Loading Proactive Center…'))
            : tab === 'inspect'
              ? renderInspectTab()
              : tab === 'idle'
                ? renderIdleTab()
                : tab === 'policy'
                  ? renderPolicyTab()
                  : renderFeedTab()))))
}

export const PROACTIVE_CSS = `
.bt-side-top .bt-pr-trigger[aria-current=page],.bt-leftcol-foot-rail .bt-pr-trigger[aria-current=page]{background:var(--bt-active);color:var(--bt-ink)}
.bt-pr-pane{z-index:var(--bt-z-pane)}
.bt-pr-page{flex:1;min-width:0;display:flex;flex-direction:column;background:var(--bt-main);color:var(--bt-ink);font-family:var(--bt-font)}
.bt-pr-page:focus{outline:none}
.bt-pr-top{flex:none;padding:12px 24px;border-bottom:1px solid var(--bt-line);box-sizing:border-box}
.bt-pr-top-in{max-width:860px;margin:0 auto;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.bt-pr-head-left{display:flex;align-items:center;gap:12px;min-width:0;flex-wrap:wrap}
.bt-pr-title{margin:0;display:inline-flex;align-items:center;gap:8px;font-size:18px;line-height:24px;font-weight:600;letter-spacing:-.015em;white-space:nowrap}
.bt-pr-seg button{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 12px;font-size:13px;white-space:nowrap}
.bt-pr-tab-n{font-size:11px;line-height:16px;font-weight:600;color:var(--bt-ink-3);font-variant-numeric:tabular-nums}
.bt-pr-close{flex:none;color:var(--bt-ink-2)}
.bt-pr-body{flex:1;min-height:0;overflow:auto;padding:22px 24px 36px;box-sizing:border-box}
.bt-pr-inner{max-width:860px;margin:0 auto;display:flex;flex-direction:column;gap:16px}
.bt-pr-alert{margin:0}
.bt-pr-stack{display:flex;flex-direction:column;gap:12px}
.bt-pr-card{display:flex;flex-direction:column;gap:12px;padding:16px;border:1px solid var(--bt-line);border-radius:16px;background:var(--bt-card)}
.bt-pr-toolbar{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.bt-pr-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.bt-pr-grid-3{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}
.bt-pr-field{display:flex;flex-direction:column;gap:6px}
.bt-pr-label{font-size:12px;font-weight:600;color:var(--bt-ink-2)}
.bt-pr-meta{margin:0;font-size:12px;color:var(--bt-ink-2)}
.bt-pr-input,.bt-pr-textarea{width:100%;box-sizing:border-box;border:1px solid var(--bt-line);border-radius:10px;background:var(--bt-main);color:var(--bt-ink);font-family:inherit;font-size:13px;line-height:19px;padding:8px 11px}
.bt-pr-textarea{resize:vertical}
.bt-pr-input:focus,.bt-pr-textarea:focus{outline:none;border-color:var(--bt-accent)}
.bt-pr-checks{display:flex;gap:6px;flex-wrap:wrap}
.bt-pr-check-btn{border:1px solid var(--bt-line);border-radius:999px;background:var(--bt-main);color:var(--bt-ink-2);font-family:inherit;font-size:12px;padding:4px 11px;cursor:pointer}
.bt-pr-check-btn[aria-pressed=true]{border-color:var(--bt-accent);background:color-mix(in srgb,var(--bt-accent) 12%,var(--bt-card));color:var(--bt-ink);font-weight:600}
.bt-pr-row-end{display:flex;justify-content:flex-end;gap:8px}
.bt-pr-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.bt-pr-actions .bt-pr-input{flex:1 1 200px;min-width:0}
.bt-pr-primary,.bt-pr-secondary,.bt-pr-ghost{border-radius:10px;font-family:inherit;font-size:13px;font-weight:500;line-height:18px;padding:7px 14px;cursor:pointer;white-space:nowrap;border:1px solid transparent}
.bt-pr-primary{background:var(--bt-accent);color:var(--bt-accent-ink)}
.bt-pr-primary:disabled,.bt-pr-secondary:disabled,.bt-pr-ghost:disabled{opacity:.55;cursor:default}
.bt-pr-secondary{background:var(--bt-card);border-color:var(--bt-line);color:var(--bt-ink)}
.bt-pr-secondary:hover:not(:disabled){background:var(--bt-hover)}
.bt-pr-ghost{background:transparent;border-color:transparent;color:var(--bt-ink-2)}
.bt-pr-ghost:hover:not(:disabled){background:var(--bt-hover);color:var(--bt-ink)}
.bt-pr-danger{color:var(--bt-danger)}
.bt-pr-pill{display:inline-flex;align-items:center;height:20px;padding:0 8px;border-radius:999px;font-size:11px;font-weight:600;background:color-mix(in srgb,var(--bt-ink) 8%,transparent);color:var(--bt-ink-2)}
.bt-pr-finding-body{display:flex;flex-direction:column;gap:8px;font-size:13px;line-height:20px}
.bt-pr-pre{margin:0;white-space:pre-wrap;font-family:var(--bt-mono);font-size:12px;line-height:18px;color:var(--bt-ink-2);padding:10px 12px;border-radius:10px;background:var(--bt-main);border:1px solid var(--bt-line)}
.bt-pr-switch-row,.bt-pr-role-row{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;font-size:13px}
.bt-pr-role-sel{min-width:200px;max-width:280px}
.bt-pr-item{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:12px 14px;border:1px solid var(--bt-line);border-radius:12px;background:var(--bt-card)}
.bt-pr-item-main{display:flex;flex-direction:column;gap:4px;min-width:0;flex:1}
.bt-pr-item-top{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.bt-pr-empty{padding:28px 16px}
.bt-pr-run-row{display:flex;flex-direction:column;gap:6px}
.bt-pr-trace{display:flex;flex-direction:column;gap:6px;padding:8px 12px;border-radius:10px;background:var(--bt-main);border:1px solid var(--bt-line);max-height:220px;overflow:auto}
.bt-pr-trace-step{display:flex;flex-direction:column;gap:2px;font-size:12px}
.bt-pr-trace-step code{font-family:var(--bt-mono);font-size:11px;color:var(--bt-ink)}
.bt-pr-ev-block{display:flex;flex-direction:column;align-items:flex-start;gap:6px}
@media (max-width:720px){
  .bt-pr-grid,.bt-pr-grid-3{grid-template-columns:1fr}
  .bt-pr-top{padding:10px 14px}
  .bt-pr-body{padding:14px 14px 28px}
}
`

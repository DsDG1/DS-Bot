// Living Wiki & Projects pane: centralized Markdown knowledge, unified negative
// memory (shared live with Envisager), journal revert, and pending proposals.
import { createElement as h, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { call } from './api.js'
import { CloseIcon } from './icons.js'
import { t } from './i18n.js'
import { WikiIcon } from './wiki-entry.js'
import { DeepView, Dialog, EmptyState, SearchInput, Segmented, SelectMenu, StatusAlert } from './ui/index.js'

const DOC_TABS = [
  { id: 'vision', label: 'Vision' },
  { id: 'architecture', label: 'Architecture' },
  { id: 'decisions', label: 'Decisions' },
  { id: 'known-issues', label: 'Known issues' },
]

const RISK_OPTIONS = [
  { value: 'low-auto', label: 'Auto low-risk' },
  { value: 'balanced', label: 'Balanced' },
  { value: 'strict', label: 'Strict approval' },
]

export function WikiPane({ paneLeft, roster, actions }) {
  const [tab, setTab] = useState('wiki')
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const [state, setState] = useState({
    projects: [],
    activeProjectId: null,
    personal: { content: '' },
    projectDocs: {},
    negative: [],
    proposals: [],
    pendingProposals: 0,
    journal: [],
    skillCount: 0,
  })

  // Project editor
  const [editingProj, setEditingProj] = useState(null)
  const [projName, setProjName] = useState('')
  const [projRootDir, setProjRootDir] = useState('')
  const [projVision, setProjVision] = useState('')
  const [projRisk, setProjRisk] = useState('balanced')
  const [deleteTarget, setDeleteTarget] = useState(null)

  // Wiki doc editor
  const [wikiScope, setWikiScope] = useState('personal') // 'personal' | projectId
  const [docKey, setDocKey] = useState('vision')
  const [docText, setDocText] = useState('')
  const [docReason, setDocReason] = useState('')
  const [searchQuery, setSearchQuery] = useState('')
  const [searchHits, setSearchHits] = useState(null)
  const [showJournal, setShowJournal] = useState(false)

  // Unified negative memory form
  const [negScope, setNegScope] = useState('global')
  const [negLabel, setNegLabel] = useState('')
  const [negReason, setNegReason] = useState('')

  const paneRef = useRef(null)
  const stateSeq = useRef(0)
  const searchTimer = useRef(null)
  const searchSeq = useRef(0)
  const readOnly = Boolean(roster?.readOnly)

  const refreshState = useCallback(async (projectId) => {
    const seq = ++stateSeq.current
    try {
      const data = await call('wiki-state', projectId ? { projectId } : {})
      if (seq !== stateSeq.current) return
      if (data && typeof data === 'object') {
        setState({
          projects: Array.isArray(data.projects) ? data.projects : [],
          activeProjectId: data.activeProjectId ?? null,
          personal: data.personal ?? { content: '' },
          projectDocs: data.projectDocs ?? {},
          negative: Array.isArray(data.negative) ? data.negative : [],
          proposals: Array.isArray(data.proposals) ? data.proposals : [],
          pendingProposals: Number(data.pendingProposals) || 0,
          journal: Array.isArray(data.journal) ? data.journal : [],
          skillCount: Number(data.skillCount) || 0,
        })
      }
    } catch (err) {
      if (seq !== stateSeq.current) return
      setError(err?.message || t('Could not load Living Wiki'))
    } finally {
      if (seq === stateSeq.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refreshState()
    paneRef.current?.focus?.()
  }, [refreshState])

  useEffect(() => () => {
    clearTimeout(searchTimer.current)
    searchSeq.current += 1
  }, [])

  useEffect(() => {
    const onKey = (event) => {
      if (event.defaultPrevented || event.key !== 'Escape' || deleteTarget) return
      event.preventDefault()
      actions.closeWiki?.()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [actions, deleteTarget])

  // Sync doc editor text whenever scope/docKey/state changes.
  useEffect(() => {
    if (wikiScope === 'personal') {
      setDocText(state.personal?.content ?? '')
    } else {
      const entry = state.projectDocs?.[docKey]
      setDocText(entry?.content ?? '')
    }
  }, [wikiScope, docKey, state.personal, state.projectDocs])

  const handleSelectWikiScope = async (nextScope) => {
    setWikiScope(nextScope)
    setSearchHits(null)
    if (nextScope !== 'personal') {
      await refreshState(nextScope)
    }
  }

  const handleSaveDoc = async () => {
    setError('')
    setNotice('')
    setBusy('save-doc')
    try {
      const isPersonal = wikiScope === 'personal'
      await call('wiki-write', {
        scope: isPersonal ? 'personal' : 'project',
        ...(isPersonal ? {} : { projectId: wikiScope, docKey }),
        content: docText,
        reason: docReason.trim() || undefined,
      })
      setDocReason('')
      await refreshState(isPersonal ? state.activeProjectId : wikiScope)
      setNotice(t('Wiki document saved.'))
    } catch (err) {
      setError(err?.message || t('Could not save Wiki document'))
    } finally {
      setBusy('')
    }
  }

  const handleRevert = async (entryId) => {
    setError('')
    setNotice('')
    setBusy(`revert:${entryId}`)
    try {
      await call('wiki-revert', { entryId })
      await refreshState(wikiScope === 'personal' ? state.activeProjectId : wikiScope)
      setNotice(t('Reverted document change.'))
    } catch (err) {
      setError(err?.message || t('Could not revert change'))
    } finally {
      setBusy('')
    }
  }

  const handleSearch = (query) => {
    setSearchQuery(query)
    clearTimeout(searchTimer.current)
    const seq = ++searchSeq.current
    const q = query.trim()
    if (!q) {
      setSearchHits(null)
      return
    }
    searchTimer.current = setTimeout(async () => {
      try {
        const res = await call('wiki-search', { query: q })
        if (seq !== searchSeq.current) return
        setSearchHits(Array.isArray(res?.hits) ? res.hits : [])
      } catch {
        if (seq !== searchSeq.current) return
        setSearchHits([])
      }
    }, 250)
  }

  const resetProjectForm = () => {
    setEditingProj(null)
    setProjName('')
    setProjRootDir('')
    setProjVision('')
    setProjRisk('balanced')
  }

  const handleSaveProject = async () => {
    setError('')
    setNotice('')
    if (!editingProj && !projRootDir.trim()) {
      setError(t('Enter a project folder path first'))
      return
    }
    setBusy('save-proj')
    try {
      if (editingProj) {
        // The folder path belongs to the DSH workspace and cannot be edited here.
        await call('projects-update', {
          id: editingProj.id,
          name: projName.trim(),
          vision: projVision.trim(),
          riskPolicy: projRisk,
        })
        await refreshState(editingProj.id)
        setNotice(t('Project updated.'))
      } else {
        const res = await call('projects-create', {
          name: projName.trim(),
          rootDir: projRootDir.trim(),
          vision: projVision.trim(),
          riskPolicy: projRisk,
        })
        const nextId = res?.project?.id ?? state.activeProjectId
        await refreshState(nextId)
        setNotice(t('Project created.'))
      }
      resetProjectForm()
    } catch (err) {
      setError(err?.message || t('Could not save project'))
    } finally {
      setBusy('')
    }
  }

  const handleDeleteProject = async () => {
    if (!deleteTarget) return
    setError('')
    setBusy('del-proj')
    try {
      await call('projects-delete', { id: deleteTarget.id })
      if (wikiScope === deleteTarget.id) setWikiScope('personal')
      setDeleteTarget(null)
      await refreshState()
    } catch (err) {
      setError(err?.message || t('Could not delete project'))
    } finally {
      setBusy('')
    }
  }

  const handleAddNegative = async () => {
    if (!negLabel.trim()) return
    setError('')
    setBusy('neg-add')
    try {
      const res = await call('wiki-negative-add', {
        scopeKey: negScope || 'global',
        label: negLabel.trim(),
        reason: negReason.trim(),
      })
      if (Array.isArray(res?.items)) {
        setState(prev => ({ ...prev, negative: res.items }))
      }
      setNegLabel('')
      setNegReason('')
    } catch (err) {
      setError(err?.message || t('Could not add exclusion'))
    } finally {
      setBusy('')
    }
  }

  const handleRemoveNegative = async (id) => {
    setError('')
    setBusy(`neg-rm:${id}`)
    try {
      const res = await call('wiki-negative-remove', { id })
      if (Array.isArray(res?.items)) {
        setState(prev => ({ ...prev, negative: res.items }))
      }
    } catch (err) {
      setError(err?.message || t('Could not remove exclusion'))
    } finally {
      setBusy('')
    }
  }

  const handleAnswerProposal = async (id, decision) => {
    setError('')
    setNotice('')
    setBusy(`prop:${id}`)
    try {
      await call('wiki-proposal-answer', { id, decision })
      await refreshState(state.activeProjectId)
      setNotice(decision === 'approve' ? t('Proposal approved and appended to Wiki.') : t('Proposal rejected.'))
    } catch (err) {
      setError(err?.message || t('Could not update proposal'))
    } finally {
      setBusy('')
    }
  }

  const scopeOptions = useMemo(() => {
    const out = [{ value: 'personal', label: t('Personal memory') }]
    for (const proj of state.projects) {
      out.push({ value: proj.id, label: proj.name })
    }
    return out
  }, [state.projects])

  const negScopeOptions = useMemo(() => {
    const out = [{ value: 'global', label: t('Global (all wishes)') }]
    for (const proj of state.projects) {
      out.push({ value: `project:${proj.id}`, label: proj.name })
    }
    return out
  }, [state.projects])

  const riskOptionsTranslated = useMemo(
    () => RISK_OPTIONS.map(opt => ({ value: opt.value, label: t(opt.label) })),
    [],
  )

  const projectNameById = useMemo(() => {
    const map = new Map()
    for (const proj of state.projects) map.set(proj.id, proj.name)
    return map
  }, [state.projects])

  const isWorking = busy !== ''
  const locked = isWorking || readOnly
  const pendingList = state.proposals.filter(item => item.status === 'pending')

  const renderProjectsTab = () => h('div', { className: 'bt-wk-stack' },
    h('div', { className: 'bt-wk-card' },
      h('div', { className: 'bt-wk-label' }, editingProj ? t('Edit project') : t('Add a DSH workspace project')),
      h('div', { className: 'bt-wk-meta' }, t('Projects follow DeepSeek Harness workspaces. Adding or deleting here stays in sync both ways.')),
      h('div', { className: 'bt-wk-grid' },
        h('div', { className: 'bt-wk-field' },
          h('label', { className: 'bt-wk-label' }, t('Project name')),
          h('input', {
            type: 'text', className: 'bt-wk-input', value: projName,
            placeholder: t('e.g. Turna'),
            readOnly: readOnly,
            onChange: event => setProjName(event.target.value),
          })),
        h('div', { className: 'bt-wk-field' },
          h('label', { className: 'bt-wk-label' }, t('Approval policy')),
          h(SelectMenu, {
            value: projRisk, onChange: setProjRisk, options: riskOptionsTranslated,
            disabled: readOnly,
            label: t('Approval policy'),
          }))),
      h('div', { className: 'bt-wk-field' },
        h('label', { className: 'bt-wk-label' }, t('Folder path')),
        h('input', {
          type: 'text', className: 'bt-wk-input', value: projRootDir,
          placeholder: t('/path/to/project'),
          readOnly: readOnly || Boolean(editingProj),
          onChange: event => setProjRootDir(event.target.value),
        }),
        editingProj ? h('div', { className: 'bt-wk-meta' }, t('Folder is managed by the DSH workspace.')) : null),
      h('div', { className: 'bt-wk-field' },
        h('label', { className: 'bt-wk-label' }, t('One-line vision')),
        h('input', {
          type: 'text', className: 'bt-wk-input', value: projVision,
          placeholder: t('What makes this project worth building?'),
          readOnly: readOnly,
          onChange: event => setProjVision(event.target.value),
        })),
      h('div', { className: 'bt-wk-row-end' },
        editingProj ? h('button', { type: 'button', className: 'bt-wk-ghost', onClick: resetProjectForm }, t('Cancel')) : null,
        h('button', {
          type: 'button', className: 'bt-wk-primary', disabled: locked, onClick: handleSaveProject,
        }, editingProj ? t('Save project') : t('Add project')))),
    state.projects.length === 0
      ? h(EmptyState, { className: 'bt-wk-empty' }, t('No projects registered yet. All Wiki files live safely inside DS Bot data.'))
      : h('div', { className: 'bt-wk-stack' },
          state.projects.map(proj => h('div', { key: proj.id, className: 'bt-wk-item' },
            h('div', { className: 'bt-wk-item-main' },
              h('div', { className: 'bt-wk-item-top' },
                h('strong', null, proj.name),
                h('span', { className: 'bt-wk-pill' }, t(RISK_OPTIONS.find(r => r.value === proj.riskPolicy)?.label ?? 'Balanced'))),
              h('div', { className: 'bt-wk-meta' }, proj.rootDir),
              proj.vision ? h('div', { className: 'bt-wk-meta' }, proj.vision) : null),
            h('div', { className: 'bt-wk-actions' },
              h('button', {
                type: 'button', className: 'bt-wk-secondary',
                onClick: () => { void handleSelectWikiScope(proj.id); setTab('wiki') },
              }, t('Open Wiki')),
              h('button', {
                type: 'button', className: 'bt-wk-ghost', disabled: readOnly,
                onClick: () => {
                  setEditingProj(proj)
                  setProjName(proj.name)
                  setProjRootDir(proj.rootDir)
                  setProjVision(proj.vision ?? '')
                  setProjRisk(proj.riskPolicy ?? 'balanced')
                },
              }, t('Edit')),
              h('button', {
                type: 'button', className: 'bt-wk-ghost bt-wk-danger', disabled: readOnly,
                onClick: () => setDeleteTarget(proj),
              }, t('Delete')))))))

  const renderWikiTab = () => h('div', { className: 'bt-wk-stack' },
    h('div', { className: 'bt-wk-toolbar' },
      h(SelectMenu, {
        value: wikiScope,
        onChange: handleSelectWikiScope,
        options: scopeOptions,
        label: t('Wiki scope'),
        className: 'bt-wk-scope-sel',
      }),
      h(SearchInput, {
        value: searchQuery,
        onChange: handleSearch,
        placeholder: t('Search Wiki & exclusions…'),
        className: 'bt-wk-search',
      }),
      h('span', { className: 'bt-wk-pill' }, t('{n} shared skills', { n: state.skillCount }))),
    searchHits !== null ? h('div', { className: 'bt-wk-card' },
      h('div', { className: 'bt-wk-label' }, t('Search results ({n})', { n: searchHits.length })),
      searchHits.length === 0
        ? h('div', { className: 'bt-wk-meta' }, t('No matches found.'))
        : h('div', { className: 'bt-wk-hits' },
            searchHits.slice(0, 20).map((hit, idx) => h('button', {
              key: idx, type: 'button', className: 'bt-wk-hit',
              onClick: () => {
                if (hit.kind === 'negative') { setTab('excluded'); return }
                setSearchHits(null)
                if (hit.scope === 'personal') setWikiScope('personal')
                else if (hit.projectId) {
                  void handleSelectWikiScope(hit.projectId)
                  setDocKey(hit.docKey)
                }
              },
            },
            h('strong', null, hit.kind === 'negative' ? t('Exclusion') : hit.label),
            h('span', { className: 'bt-wk-meta' }, hit.snippet))))) : null,
    wikiScope !== 'personal' ? h('div', { className: 'bt-wk-doc-tabs' },
      DOC_TABS.map(item => h('button', {
        key: item.id,
        type: 'button',
        className: 'bt-wk-doc-btn',
        'aria-pressed': docKey === item.id,
        onClick: () => setDocKey(item.id),
      }, t(item.label)))) : null,
    h('div', { className: 'bt-wk-card' },
      h('textarea', {
        className: 'bt-wk-textarea',
        rows: 14,
        value: docText,
        readOnly: readOnly,
        placeholder: wikiScope === 'personal'
          ? t('Write your lasting preferences, style choices, and standing rules in Markdown…')
          : t('Write project knowledge in Markdown (stored centrally, never inside the repo)…'),
        onChange: event => setDocText(event.target.value),
      }),
      h('div', { className: 'bt-wk-save-row' },
        h('input', {
          type: 'text', className: 'bt-wk-input bt-wk-reason', value: docReason,
          placeholder: t('Optional change note for the journal…'),
          readOnly: readOnly,
          onChange: event => setDocReason(event.target.value),
        }),
        h('button', {
          type: 'button', className: 'bt-wk-ghost',
          onClick: () => setShowJournal(prev => !prev),
        }, showJournal ? t('Hide history') : t('History ({n})', { n: state.journal.length })),
        h('button', {
          type: 'button', className: 'bt-wk-primary', disabled: locked, onClick: handleSaveDoc,
        }, busy === 'save-doc' ? t('Saving…') : t('Save')))),
    showJournal ? h('div', { className: 'bt-wk-card' },
      h('div', { className: 'bt-wk-label' }, t('Recent changes')),
      state.journal.length === 0
        ? h('div', { className: 'bt-wk-meta' }, t('No history yet.'))
        : h('div', { className: 'bt-wk-stack' },
            state.journal.slice(0, 15).map(entry => h('div', { key: entry.id, className: 'bt-wk-item' },
              h('div', { className: 'bt-wk-item-main' },
                h('strong', null, `${entry.docKey} · ${entry.by}`),
                h('div', { className: 'bt-wk-meta' }, entry.reason || new Date(entry.at).toLocaleString())),
              h('button', {
                type: 'button', className: 'bt-wk-ghost', disabled: locked,
                onClick: () => handleRevert(entry.id),
              }, t('Revert')))))) : null)

  const renderExcludedTab = () => h('div', { className: 'bt-wk-stack' },
    h('div', { className: 'bt-wk-card' },
      h('div', { className: 'bt-wk-label' }, t('Unified negative memory (shared with Envisager and agents)')),
      h('div', { className: 'bt-wk-neg-add' },
        h(SelectMenu, {
          value: negScope, onChange: setNegScope, options: negScopeOptions, label: t('Scope'),
        }),
        h('input', {
          type: 'text', className: 'bt-wk-input', value: negLabel,
          placeholder: t('Direction or approach to avoid…'),
          readOnly: readOnly,
          onChange: event => setNegLabel(event.target.value),
        }),
        h('input', {
          type: 'text', className: 'bt-wk-input', value: negReason,
          placeholder: t('Optional reason'),
          readOnly: readOnly,
          onChange: event => setNegReason(event.target.value),
        }),
        h('button', {
          type: 'button', className: 'bt-wk-primary', disabled: locked || !negLabel.trim(), onClick: handleAddNegative,
        }, t('Add')))),
    state.negative.length === 0
      ? h(EmptyState, { className: 'bt-wk-empty' }, t('No excluded directions yet.'))
      : h('div', { className: 'bt-wk-stack' },
          state.negative.map(item => h('div', { key: item.id, className: 'bt-wk-item' },
            h('div', { className: 'bt-wk-item-main' },
              h('div', { className: 'bt-wk-item-top' },
                h('strong', null, item.label),
                h('span', { className: 'bt-wk-pill' }, item.scopeKey === 'global' ? t('Global') : item.scopeKey)),
              item.reason ? h('div', { className: 'bt-wk-meta' }, item.reason) : null),
            h('button', {
              type: 'button', className: 'bt-wk-ghost', disabled: locked,
              onClick: () => handleRemoveNegative(item.id),
            }, t('Undo'))))))

  const renderProposalsTab = () => {
    if (pendingList.length === 0) {
      return h(EmptyState, { className: 'bt-wk-empty' }, t('No pending Wiki proposals.'))
    }
    return h('div', { className: 'bt-wk-stack' },
      pendingList.map(prop => h(DeepView, {
        key: prop.id,
        wide: true,
        icon: h(WikiIcon, { size: 16 }),
        title: prop.title,
        detail: `${projectNameById.get(prop.projectId) ?? prop.projectId} · ${prop.docKey}`,
        actions: [
          {
            label: t('Approve & append'),
            variant: 'primary',
            disabled: locked,
            onClick: () => handleAnswerProposal(prop.id, 'approve'),
          },
          {
            label: t('Reject'),
            variant: 'quiet',
            disabled: locked,
            onClick: () => handleAnswerProposal(prop.id, 'reject'),
          },
        ],
      },
      h('div', { className: 'bt-wk-prop-body' },
        h('p', null, prop.proposedAppend),
        prop.reason ? h('div', { className: 'bt-wk-meta' }, prop.reason) : null))))
  }

  return h('div', { className: 'bt-pane bt-wk-pane', style: { left: paneLeft } },
    h('div', { className: 'bt-wk-page', ref: paneRef, tabIndex: -1, role: 'region', 'aria-label': t('Living Wiki') },
      h('header', { className: 'bt-wk-top' },
        h('div', { className: 'bt-wk-top-in' },
          h('div', { className: 'bt-wk-head-left' },
            h('h1', { className: 'bt-wk-title' }, h(WikiIcon, { size: 18 }), h('span', null, t('Living Wiki'))),
            h(Segmented, { label: t('Living Wiki views'), value: tab, className: 'bt-wk-seg' },
              h('button', { type: 'button', 'aria-pressed': tab === 'projects', onClick: () => setTab('projects') },
                t('Projects'),
                state.projects.length > 0 ? h('span', { className: 'bt-wk-tab-n' }, String(state.projects.length)) : null),
              h('button', { type: 'button', 'aria-pressed': tab === 'wiki', onClick: () => setTab('wiki') }, t('Wiki')),
              h('button', { type: 'button', 'aria-pressed': tab === 'excluded', onClick: () => setTab('excluded') },
                t('Excluded'),
                state.negative.length > 0 ? h('span', { className: 'bt-wk-tab-n' }, String(state.negative.length)) : null),
              h('button', { type: 'button', 'aria-pressed': tab === 'proposals', onClick: () => setTab('proposals') },
                t('Proposals'),
                pendingList.length > 0 ? h('span', { className: 'bt-wk-tab-n' }, String(pendingList.length)) : null))),
          h('button', {
            type: 'button', className: 'bt-round bt-wk-close',
            'aria-label': t('Close Living Wiki'), title: t('Close'),
            onClick: () => actions.closeWiki?.(),
          }, h(CloseIcon)))),
      h('main', { className: 'bt-wk-body' },
        h('div', { className: 'bt-wk-inner' },
          h(StatusAlert, { error, notice, className: 'bt-wk-alert' }),
          loading
            ? h(EmptyState, { className: 'bt-wk-empty' }, t('Loading Living Wiki…'))
            : tab === 'projects'
              ? renderProjectsTab()
              : tab === 'excluded'
                ? renderExcludedTab()
                : tab === 'proposals'
                  ? renderProposalsTab()
                  : renderWikiTab()))),
    deleteTarget ? h(Dialog, {
      open: true,
      title: t('Delete project?'),
      size: 'sm',
      onClose: () => setDeleteTarget(null),
    },
    h('p', { className: 'bt-wk-dialog-copy' }, t('This removes "{name}" and its DeepSeek Harness workspace registration. Files, Sessions, and Wiki notes remain.', { name: deleteTarget.name })),
    h('div', { className: 'bt-wk-row-end' },
      h('button', { type: 'button', className: 'bt-wk-ghost', onClick: () => setDeleteTarget(null) }, t('Cancel')),
      h('button', { type: 'button', className: 'bt-wk-danger-btn', disabled: locked, onClick: handleDeleteProject }, t('Delete')))) : null)
}

export const WIKI_CSS = `
.bt-side-top .bt-wk-trigger[aria-current=page],.bt-leftcol-foot-rail .bt-wk-trigger[aria-current=page]{background:var(--bt-active);color:var(--bt-ink)}
.bt-wk-pane{z-index:var(--bt-z-pane)}
.bt-wk-page{flex:1;min-width:0;display:flex;flex-direction:column;background:var(--bt-main);color:var(--bt-ink);font-family:var(--bt-font)}
.bt-wk-page:focus{outline:none}
.bt-wk-top{flex:none;padding:12px 24px;border-bottom:1px solid var(--bt-line);box-sizing:border-box}
.bt-wk-top-in{max-width:860px;margin:0 auto;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.bt-wk-head-left{display:flex;align-items:center;gap:12px;min-width:0;flex-wrap:wrap}
.bt-wk-title{margin:0;display:inline-flex;align-items:center;gap:8px;font-size:18px;line-height:24px;font-weight:600;letter-spacing:-.015em;white-space:nowrap}
.bt-wk-seg button{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 12px;font-size:13px;white-space:nowrap}
.bt-wk-tab-n{font-size:11px;line-height:16px;font-weight:600;color:var(--bt-ink-3);font-variant-numeric:tabular-nums}
.bt-wk-close{flex:none;color:var(--bt-ink-2)}
.bt-wk-body{flex:1;min-height:0;overflow:auto;padding:22px 24px 36px;box-sizing:border-box}
.bt-wk-inner{max-width:860px;margin:0 auto;display:flex;flex-direction:column;gap:16px}
.bt-wk-alert{margin:0}
.bt-wk-stack{display:flex;flex-direction:column;gap:12px}
.bt-wk-card{display:flex;flex-direction:column;gap:12px;padding:16px;border:1px solid var(--bt-line);border-radius:16px;background:var(--bt-card)}
.bt-wk-grid{display:grid;grid-template-columns:1fr minmax(160px,220px);gap:10px}
.bt-wk-field{display:flex;flex-direction:column;gap:6px}
.bt-wk-label{font-size:12px;font-weight:600;color:var(--bt-ink-2)}
.bt-wk-input,.bt-wk-textarea{width:100%;box-sizing:border-box;border:1px solid var(--bt-line);border-radius:10px;background:var(--bt-main);color:var(--bt-ink);font-family:inherit;font-size:13px;line-height:19px;padding:8px 11px}
.bt-wk-textarea{resize:vertical;font-family:var(--bt-mono)}
.bt-wk-input:focus,.bt-wk-textarea:focus{outline:none;border-color:var(--bt-accent)}
.bt-wk-toolbar{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.bt-wk-scope-sel{min-width:170px;max-width:240px}
.bt-wk-search{flex:1;min-width:180px}
.bt-wk-doc-tabs{display:flex;gap:6px;flex-wrap:wrap}
.bt-wk-doc-btn{border:1px solid var(--bt-line);border-radius:999px;background:var(--bt-card);color:var(--bt-ink-2);font-family:inherit;font-size:12px;padding:5px 12px;cursor:pointer}
.bt-wk-doc-btn[aria-pressed=true]{border-color:var(--bt-accent);background:color-mix(in srgb,var(--bt-accent) 12%,var(--bt-card));color:var(--bt-ink);font-weight:600}
.bt-wk-save-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.bt-wk-reason{flex:1;min-width:180px}
.bt-wk-row-end{display:flex;justify-content:flex-end;gap:8px}
.bt-wk-primary,.bt-wk-secondary,.bt-wk-ghost,.bt-wk-danger-btn{border-radius:10px;font-family:inherit;font-size:13px;font-weight:500;line-height:18px;padding:7px 14px;cursor:pointer;white-space:nowrap;border:1px solid transparent}
.bt-wk-primary{background:var(--bt-accent);color:var(--bt-accent-ink)}
.bt-wk-primary:disabled,.bt-wk-secondary:disabled,.bt-wk-ghost:disabled,.bt-wk-danger-btn:disabled{opacity:.55;cursor:default}
.bt-wk-secondary{background:var(--bt-card);border-color:var(--bt-line);color:var(--bt-ink)}
.bt-wk-secondary:hover:not(:disabled){background:var(--bt-hover)}
.bt-wk-ghost{background:transparent;border-color:transparent;color:var(--bt-ink-2)}
.bt-wk-ghost:hover:not(:disabled){background:var(--bt-hover);color:var(--bt-ink)}
.bt-wk-danger{color:var(--bt-danger)}
.bt-wk-danger-btn{background:color-mix(in srgb,var(--bt-danger) 14%,transparent);border-color:color-mix(in srgb,var(--bt-danger) 40%,transparent);color:var(--bt-danger)}
.bt-wk-item{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:12px 14px;border:1px solid var(--bt-line);border-radius:12px;background:var(--bt-card)}
.bt-wk-item-main{display:flex;flex-direction:column;gap:4px;min-width:0;flex:1}
.bt-wk-item-top{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.bt-wk-meta{font-size:12px;color:var(--bt-ink-2)}
.bt-wk-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.bt-wk-pill{display:inline-flex;align-items:center;height:20px;padding:0 8px;border-radius:999px;font-size:11px;font-weight:600;background:color-mix(in srgb,var(--bt-ink) 8%,transparent);color:var(--bt-ink-2)}
.bt-wk-hits{display:flex;flex-direction:column;gap:6px}
.bt-wk-hit{display:flex;flex-direction:column;align-items:flex-start;gap:2px;padding:8px 10px;border:1px solid var(--bt-line);border-radius:10px;background:var(--bt-main);color:var(--bt-ink);text-align:left;cursor:pointer;font-family:inherit}
.bt-wk-hit:hover{background:var(--bt-hover)}
.bt-wk-neg-add{display:grid;grid-template-columns:minmax(130px,170px) 1fr 1fr auto;gap:8px;align-items:center}
.bt-wk-prop-body{display:flex;flex-direction:column;gap:8px;font-size:13px;line-height:20px}
.bt-wk-prop-body p{margin:0;white-space:pre-wrap}
.bt-wk-empty{padding:28px 16px}
.bt-wk-dialog-copy{margin:0 0 16px;font-size:13px;line-height:20px;color:var(--bt-ink-2)}
@media (max-width:720px){
  .bt-wk-grid,.bt-wk-neg-add{grid-template-columns:1fr}
  .bt-wk-top{padding:10px 14px}
  .bt-wk-body{padding:14px 14px 28px}
}
`

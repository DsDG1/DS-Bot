// Envisager (Wish Tree): standalone, opt-in demand-discovery view.
// Mirrors InboxPane's overlay positioning while keeping ordinary chats untouched.
import { createElement as h, Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { call } from './api.js'
import { EnvisagerIcon } from './envisager-entry.js'
import { CloseIcon } from './icons.js'
import { language as currentLocale, t } from './i18n.js'
import { SPRING_SHAPE, spring } from './motion.js'
import { DeepView, Dialog, EmptyState, Segmented, SelectMenu, StatusAlert } from './ui/index.js'

const LETTERS = ['A', 'B', 'C', 'D', 'E']
const MODES = [
  { id: 'project', label: 'Project wish', hint: 'Scan the selected project and suggest 5 directions with no typing needed.' },
  { id: 'complaint', label: 'Complaint', hint: 'Turn a frustration into 5 genuinely different ways to solve it.' },
  { id: 'goal', label: 'Goal', hint: 'Describe the outcome you want and map 5 distinct paths to it.' },
  { id: 'blank', label: 'Blank wish', hint: 'Not sure what to build? Spark 5 ideas from your context and memory.' },
  { id: 'explore', label: 'Free explore', hint: 'Go wide for unexpected, creative product directions.' },
]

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

const parentKeyOf = ids => [...new Set(ids)].sort().join('+')

const linesToList = text => String(text ?? '')
  .split('\n')
  .map(line => line.trim())
  .filter(Boolean)

const listToLines = list => (Array.isArray(list) ? list.join('\n') : '')

function pathToNode(tree, nodeId) {
  if (!tree?.nodes || !nodeId || !tree.nodes[nodeId]) return []
  const visited = new Set()
  const ordered = []
  const walk = (id) => {
    if (!id || visited.has(id)) return
    const node = tree.nodes[id]
    if (!node) return
    visited.add(id)
    if (Array.isArray(node.parentIds) && node.parentIds.length > 0) walk(node.parentIds[0])
    ordered.push(node)
  }
  walk(nodeId)
  return ordered
}

function childBatchesFor(tree, nodeId) {
  if (!tree?.batches || !nodeId) return []
  return Object.entries(tree.batches)
    .filter(([, batch]) => Array.isArray(batch?.parentIds) && batch.parentIds.includes(nodeId))
    .map(([key, batch]) => ({
      key,
      parentIds: batch.parentIds,
      nodeIds: Array.isArray(batch.nodeIds) ? batch.nodeIds.filter(id => Boolean(tree.nodes?.[id])) : [],
      merged: batch.parentIds.length > 1,
      updatedAt: batch.updatedAt ?? 0,
    }))
    .filter(batch => batch.nodeIds.length > 0)
    .sort((a, b) => b.updatedAt - a.updatedAt)
}

function exploredChildrenOf(tree, batchNodeIds) {
  if (!tree?.batches || !Array.isArray(batchNodeIds)) return []
  const out = []
  for (const id of batchNodeIds) {
    const batches = childBatchesFor(tree, id)
    if (batches.length > 0 && tree.nodes?.[id]) {
      out.push({ node: tree.nodes[id], batches })
    }
  }
  return out
}

function modeLabel(mode) {
  const found = MODES.find(entry => entry.id === mode)
  return found ? t(found.label) : mode
}

function statusLabel(status) {
  if (status === 'implemented') return t('Implemented')
  if (status === 'prototyped') return t('Prototyped')
  if (status === 'synthesized') return t('Ready to run')
  return t('Exploring')
}

export function EnvisagerPane({ paneLeft, roster, actions, initialTreeId = null, initialPrefill = null }) {
  const [tab, setTab] = useState('explore')
  const [loadingState, setLoadingState] = useState(true)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [activeRun, setActiveRun] = useState(null)
  const [showRunTrace, setShowRunTrace] = useState(false)
  const [deepGrow, setDeepGrow] = useState(false)

  const [evState, setEvState] = useState({
    config: {},
    effectiveModelRef: null,
    availableModels: [],
    trees: [],
    exclusions: [],
    scopes: { bots: [], rooms: [] },
  })

  // Start form
  const [mode, setMode] = useState('project')
  const [scopeChoice, setScopeChoice] = useState('blank')
  const [customFolder, setCustomFolder] = useState('')
  const [prompt, setPrompt] = useState('')

  // Active tree
  const [tree, setTree] = useState(null)
  const [activeParentIds, setActiveParentIds] = useState(['n0'])
  const [selectedIds, setSelectedIds] = useState([])
  const [userNote, setUserNote] = useState('')
  const [viewMode, setViewMode] = useState('tree') // 'tree' | 'synthesis'
  const [excludingId, setExcludingId] = useState(null)
  const [excludeReason, setExcludeReason] = useState('')
  const [expandedRationale, setExpandedRationale] = useState({})

  // Synthesis draft editor
  const [synthDraft, setSynthDraft] = useState({
    title: '',
    wish: '',
    experience: '',
    scopeText: '',
    excludedText: '',
    acceptanceText: '',
  })

  // Delete confirmation dialog
  const [deleteTarget, setDeleteTarget] = useState(null)

  // Manual exclusion form
  const [manualExclLabel, setManualExclLabel] = useState('')
  const [manualExclReason, setManualExclReason] = useState('')
  const [manualExclScope, setManualExclScope] = useState('global')

  const paneRef = useRef(null)
  const mountedRef = useRef(true)
  const stateSeqRef = useRef(0)
  const openSeqRef = useRef(0)
  const activeLang = LANGUAGE_NAME[currentLocale?.()] ?? undefined

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      stateSeqRef.current += 1
      openSeqRef.current += 1
    }
  }, [])

  const syncSynthDraft = (spec) => {
    if (!spec) return
    setSynthDraft({
      title: spec.title ?? '',
      wish: spec.wish ?? '',
      experience: spec.experience ?? '',
      scopeText: listToLines(spec.scope),
      excludedText: listToLines(spec.excluded),
      acceptanceText: listToLines(spec.acceptance),
    })
  }

  const refreshState = useCallback(async () => {
    const seq = ++stateSeqRef.current
    try {
      const data = await call('envisager-state')
      if (!mountedRef.current || seq !== stateSeqRef.current) return
      if (data && typeof data === 'object') {
        setEvState({
          config: data.config ?? {},
          effectiveModelRef: data.effectiveModelRef ?? null,
          availableModels: Array.isArray(data.availableModels) ? data.availableModels : [],
          trees: Array.isArray(data.trees) ? data.trees : [],
          exclusions: Array.isArray(data.exclusions) ? data.exclusions : [],
          scopes: data.scopes ?? { bots: [], rooms: [] },
        })
      }
    } catch (err) {
      if (!mountedRef.current || seq !== stateSeqRef.current) return
      setError(err?.message || t('Could not load Envisager state'))
    } finally {
      if (mountedRef.current && seq === stateSeqRef.current) setLoadingState(false)
    }
  }, [])

  const applyOpenedTree = useCallback((nextTree, preferSynthesis = false) => {
    setTree(nextTree)
    setSelectedIds([])
    setExcludingId(null)
    setExcludeReason('')
    setUserNote('')
    const activeNodeId = nextTree.activeNodeId && nextTree.nodes?.[nextTree.activeNodeId]
      ? nextTree.activeNodeId
      : nextTree.rootId
    const directBatches = childBatchesFor(nextTree, activeNodeId)
    if (directBatches.length > 0) {
      setActiveParentIds(directBatches[0].parentIds)
    } else if (nextTree.batches && Object.keys(nextTree.batches).length > 0) {
      const rootBatch = nextTree.batches[parentKeyOf([nextTree.rootId])]
      setActiveParentIds(rootBatch?.parentIds ?? [nextTree.rootId])
    } else {
      setActiveParentIds([nextTree.rootId])
    }
    if (nextTree.synthesis) {
      syncSynthDraft(nextTree.synthesis)
      setViewMode(preferSynthesis ? 'synthesis' : 'tree')
    } else {
      setViewMode('tree')
    }
    setTab('explore')
  }, [])

  const handleOpenTree = useCallback(async (treeId, preferSynthesis = false) => {
    const seq = ++openSeqRef.current
    setError('')
    setNotice('')
    setBusy('open')
    try {
      const res = await call('envisager-tree', { treeId })
      if (!mountedRef.current || seq !== openSeqRef.current) return
      if (res?.tree) applyOpenedTree(res.tree, preferSynthesis)
    } catch (err) {
      if (!mountedRef.current || seq !== openSeqRef.current) return
      setError(err?.message || t('Could not open this wish tree'))
    } finally {
      if (mountedRef.current && seq === openSeqRef.current) setBusy('')
    }
  }, [applyOpenedTree])

  useEffect(() => {
    void refreshState()
    paneRef.current?.focus?.()
  }, [refreshState])

  useEffect(() => {
    if (initialTreeId) void handleOpenTree(initialTreeId)
  }, [initialTreeId, handleOpenTree])

  useEffect(() => {
    if (!initialPrefill || typeof initialPrefill !== 'object') return
    if (initialPrefill.mode) setMode(initialPrefill.mode)
    if (initialPrefill.scope?.kind === 'project' && initialPrefill.scope.projectId) {
      setScopeChoice(`project:${initialPrefill.scope.projectId}`)
    } else if (initialPrefill.scope?.kind === 'folder' && initialPrefill.scope.folder) {
      setScopeChoice('folder')
      setCustomFolder(initialPrefill.scope.folder)
    }
    if (typeof initialPrefill.prompt === 'string') setPrompt(initialPrefill.prompt)
    setTree(null)
    setViewMode('tree')
    setTab('explore')
  }, [initialPrefill])

  // Poll active async Deep-Dive Harness run when running.
  useEffect(() => {
    if (!activeRun?.id) return undefined
    if (activeRun.status !== 'running') {
      setBusy('')
      return undefined
    }
    let alive = true
    let inFlight = false
    const timer = setInterval(async () => {
      if (!alive || inFlight) return
      inFlight = true
      try {
        const res = await call('harness-run', { runId: activeRun.id })
        if (!alive) return
        const run = res?.run
        if (!run) return
        setActiveRun(run)
        if (run.status === 'running') return
        clearInterval(timer)
        setBusy('')
        if (run.status === 'completed' && run.result?.tree) {
          mergeTreeSummary(run.result.summary)
          if (run.kind === 'envisager-synthesize') {
            setTree(run.result.tree)
            syncSynthDraft(run.result.synthesis ?? run.result.tree.synthesis)
            setViewMode('synthesis')
          } else {
            applyOpenedTree(run.result.tree, false)
          }
          setActiveRun(null)
        } else if (run.status === 'failed') {
          setError(run.error || t('Background exploration failed'))
        } else if (run.status === 'cancelled') {
          setNotice(t('Exploration cancelled.'))
          setActiveRun(null)
        }
      } catch {
        // transient poll error
      } finally {
        inFlight = false
      }
    }, 1_200)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [activeRun?.id, activeRun?.status, applyOpenedTree])

  const handleCancelActiveRun = async () => {
    if (!activeRun?.id) return
    try {
      const res = await call('harness-cancel', { runId: activeRun.id })
      setBusy('')
      if (!res?.run || res.run.status !== 'running') {
        setNotice(t('Exploration cancelled.'))
        setActiveRun(null)
      } else {
        setActiveRun(res.run)
      }
    } catch {
      setBusy('')
    }
  }

  // Escape closes the overlay unless a nested dialog or input is handling it.
  useEffect(() => {
    const onKey = (event) => {
      if (event.defaultPrevented || event.key !== 'Escape') return
      if (deleteTarget) return
      if (excludingId) {
        event.preventDefault()
        setExcludingId(null)
        setExcludeReason('')
        return
      }
      event.preventDefault()
      actions.closeEnvisager?.()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [actions, deleteTarget, excludingId])

  const mergeTreeSummary = (summary) => {
    if (!summary?.id) return
    setEvState(prev => ({
      ...prev,
      trees: [summary, ...prev.trees.filter(entry => entry.id !== summary.id)],
    }))
  }

  const handleModelChange = async (nextRef) => {
    setError('')
    setNotice('')
    setBusy('config')
    try {
      const res = await call('envisager-config', { modelRef: nextRef || null })
      setEvState(prev => ({
        ...prev,
        config: res?.config ?? {},
        effectiveModelRef: res?.effectiveModelRef ?? prev.effectiveModelRef,
      }))
    } catch (err) {
      setError(err?.message || t('Could not save Envisager model'))
    } finally {
      setBusy('')
    }
  }

  const resolveScopePayload = () => {
    if (scopeChoice === 'blank') return { kind: 'blank' }
    if (scopeChoice === 'folder') return { kind: 'folder', folder: customFolder.trim() }
    if (scopeChoice.startsWith('project:')) return { kind: 'project', projectId: scopeChoice.slice(8) }
    if (scopeChoice.startsWith('bot:')) return { kind: 'bot', botId: scopeChoice.slice(4) }
    if (scopeChoice.startsWith('room:')) return { kind: 'room', roomId: scopeChoice.slice(5) }
    return { kind: 'blank' }
  }

  const handleStart = async () => {
    setError('')
    setNotice('')
    if (scopeChoice === 'folder' && customFolder.trim() === '') {
      setError(t('Enter a folder path first'))
      return
    }
    if ((mode === 'complaint' || mode === 'goal') && prompt.trim() === '') {
      setError(mode === 'complaint' ? t('Write what is frustrating you first') : t('Write the goal you want to reach first'))
      return
    }
    setBusy('start')
    let waitAsync = false
    try {
      const scopePayload = resolveScopePayload()
      const useAsync = scopePayload.kind === 'project' || scopePayload.kind === 'folder'
      const res = await call('envisager-start', {
        mode,
        scope: scopePayload,
        prompt: prompt.trim(),
        language: activeLang,
        ...(useAsync ? { deep: true, async: true } : {}),
      })
      if (res?.async && res?.run) {
        waitAsync = true
        setActiveRun(res.run)
        setShowRunTrace(false)
        setPrompt('')
        return
      }
      if (res?.tree) {
        mergeTreeSummary(res.summary)
        setTree(res.tree)
        setActiveParentIds([res.tree.rootId])
        setSelectedIds([])
        setUserNote('')
        setViewMode('tree')
        setPrompt('')
      }
    } catch (err) {
      setError(err?.message || t('Could not generate wish bubbles'))
    } finally {
      if (!waitAsync) setBusy('')
    }
  }

  const handleGrow = useCallback(async (parentIds) => {
    if (!tree || !parentIds || parentIds.length === 0) return
    setError('')
    setNotice('')
    const key = parentKeyOf(parentIds)
    // If this exact single node already has an explored batch and no note was added, jump straight into it.
    if (!deepGrow && parentIds.length === 1 && userNote.trim() === '' && tree.batches?.[key]?.nodeIds?.length > 0) {
      setActiveParentIds(parentIds)
      setSelectedIds([])
      setViewMode('tree')
      return
    }
    setBusy('grow')
    let waitAsync = false
    try {
      const res = await call('envisager-grow', {
        treeId: tree.id,
        parentIds,
        userNote: userNote.trim(),
        language: activeLang,
        ...(deepGrow ? { deep: true, async: true } : {}),
      })
      if (res?.async && res?.run) {
        waitAsync = true
        setActiveRun(res.run)
        setShowRunTrace(false)
        return
      }
      if (res?.tree) {
        setTree(res.tree)
        mergeTreeSummary(res.summary)
        setActiveParentIds(parentIds)
        setSelectedIds([])
        setUserNote('')
        setViewMode('tree')
      }
    } catch (err) {
      setError(err?.message || t('Could not grow the next branch'))
    } finally {
      if (!waitAsync) setBusy('')
    }
  }, [tree, userNote, activeLang, deepGrow])

  const handleReroll = async () => {
    if (!tree) return
    setError('')
    setNotice('')
    setBusy('reroll')
    try {
      const res = await call('envisager-reroll', {
        treeId: tree.id,
        parentIds: activeParentIds,
        userNote: userNote.trim(),
        language: activeLang,
      })
      if (res?.tree) {
        setTree(res.tree)
        mergeTreeSummary(res.summary)
        setSelectedIds([])
      }
    } catch (err) {
      setError(err?.message || t('Could not reroll these wish bubbles'))
    } finally {
      setBusy('')
    }
  }

  const handleToggleSave = async (nodeId) => {
    if (!tree) return
    setError('')
    setBusy(nodeId ? `save:${nodeId}` : 'save-tree')
    try {
      const res = await call('envisager-save', { treeId: tree.id, ...(nodeId ? { nodeId } : {}) })
      if (res?.tree) {
        setTree(res.tree)
        mergeTreeSummary(res.summary)
      }
    } catch (err) {
      setError(err?.message || t('Could not update saved state'))
    } finally {
      setBusy('')
    }
  }

  const handleConfirmExclude = async (node) => {
    if (!tree || !node) return
    setError('')
    setBusy(`excl:${node.id}`)
    try {
      const res = await call('envisager-exclude', {
        treeId: tree.id,
        nodeId: node.id,
        reason: excludeReason.trim(),
      })
      if (res?.tree) {
        setTree(res.tree)
        mergeTreeSummary(res.summary)
      }
      if (Array.isArray(res?.exclusions)) {
        setEvState(prev => ({ ...prev, exclusions: res.exclusions }))
      }
      setSelectedIds(prev => prev.filter(id => id !== node.id))
      setExcludingId(null)
      setExcludeReason('')
      setNotice(t('Added to exclusions so future wishes avoid this direction.'))
    } catch (err) {
      setError(err?.message || t('Could not exclude this direction'))
    } finally {
      setBusy('')
    }
  }

  const handleManualExclude = async () => {
    const label = manualExclLabel.trim()
    if (!label) return
    setError('')
    setBusy('manual-excl')
    try {
      const res = await call('envisager-exclude', {
        scopeKey: manualExclScope || 'global',
        label,
        reason: manualExclReason.trim(),
      })
      if (Array.isArray(res?.exclusions)) {
        setEvState(prev => ({ ...prev, exclusions: res.exclusions }))
      }
      setManualExclLabel('')
      setManualExclReason('')
    } catch (err) {
      setError(err?.message || t('Could not add exclusion'))
    } finally {
      setBusy('')
    }
  }

  const handleUnexclude = async (id) => {
    setError('')
    setBusy(`unexcl:${id}`)
    try {
      const res = await call('envisager-unexclude', { id })
      if (Array.isArray(res?.exclusions)) {
        setEvState(prev => ({ ...prev, exclusions: res.exclusions }))
      }
      if (tree) {
        const refreshed = await call('envisager-tree', { treeId: tree.id }).catch(() => null)
        if (refreshed?.tree) {
          setTree(refreshed.tree)
          mergeTreeSummary(refreshed.summary)
        }
      }
    } catch (err) {
      setError(err?.message || t('Could not remove exclusion'))
    } finally {
      setBusy('')
    }
  }

  const handleSynthesize = async (nodeId) => {
    if (!tree) return
    const targetId = nodeId ?? (selectedIds.length > 0 ? selectedIds[0] : (activeParentIds[0] ?? tree.rootId))
    setError('')
    setNotice('')
    setBusy('synth')
    let waitAsync = false
    try {
      const useAsync = Boolean(tree.scope?.projectId || tree.scope?.workDir)
      const res = await call('envisager-synthesize', {
        treeId: tree.id,
        nodeId: targetId,
        userNote: userNote.trim(),
        language: activeLang,
        ...(useAsync ? { deep: true, async: true } : {}),
      })
      if (res?.async && res?.run) {
        waitAsync = true
        setActiveRun(res.run)
        setShowRunTrace(false)
        return
      }
      if (res?.tree) {
        setTree(res.tree)
        mergeTreeSummary(res.summary)
        syncSynthDraft(res.synthesis ?? res.tree.synthesis)
        setViewMode('synthesis')
      }
    } catch (err) {
      setError(err?.message || t('Could not synthesize this wish'))
    } finally {
      if (!waitAsync) setBusy('')
    }
  }

  const handlePromoteToWiki = async (nodeId) => {
    if (!tree) return
    setError('')
    setNotice('')
    setBusy(nodeId ? `wiki:${nodeId}` : 'wiki-synth')
    try {
      const res = await call('envisager-promote-wiki', {
        treeId: tree.id,
        ...(nodeId ? { nodeId } : {}),
        docKey: 'decisions',
      })
      if (res?.tree) {
        setTree(res.tree)
        mergeTreeSummary(res.summary)
      }
      setNotice(t('Sent to Living Wiki proposals.'))
    } catch (err) {
      setError(err?.message || t('Could not send to Wiki'))
    } finally {
      setBusy('')
    }
  }

  const buildSynthesisPayload = () => ({
    title: synthDraft.title.trim(),
    wish: synthDraft.wish.trim(),
    experience: synthDraft.experience.trim(),
    scope: linesToList(synthDraft.scopeText),
    excluded: linesToList(synthDraft.excludedText),
    acceptance: linesToList(synthDraft.acceptanceText),
  })

  const handleSaveSynthesis = async () => {
    if (!tree) return
    setError('')
    setBusy('save-synth')
    try {
      const res = await call('envisager-update-synthesis', {
        treeId: tree.id,
        synthesis: buildSynthesisPayload(),
      })
      if (res?.tree) {
        setTree(res.tree)
        mergeTreeSummary(res.summary)
        if (!res.tree.saved) {
          const savedRes = await call('envisager-save', { treeId: tree.id })
          if (savedRes?.tree) {
            setTree(savedRes.tree)
            mergeTreeSummary(savedRes.summary)
          }
        }
        setNotice(t('Wish saved to your Wishes library.'))
      }
    } catch (err) {
      setError(err?.message || t('Could not save wish details'))
    } finally {
      setBusy('')
    }
  }

  const handleDispatch = async (dispatchMode) => {
    if (!tree) return
    setError('')
    setNotice('')
    setBusy(`dispatch:${dispatchMode}`)
    try {
      const payload = {
        treeId: tree.id,
        mode: dispatchMode,
        synthesis: buildSynthesisPayload(),
      }
      const res = actions.envisagerDispatch
        ? await actions.envisagerDispatch(payload)
        : await call('envisager-dispatch', payload)
      if (res?.tree) {
        setTree(res.tree)
        mergeTreeSummary(res.summary)
      }
      const destId = dispatchMode === 'goal' ? res?.roomId : res?.botId
      actions.closeEnvisager?.()
      if (destId) actions.openSession?.(destId)
    } catch (err) {
      setError(err?.message || t('Could not start this wish'))
    } finally {
      setBusy('')
    }
  }

  const handleDeleteTree = async () => {
    if (!deleteTarget) return
    setError('')
    setBusy('delete')
    try {
      const res = await call('envisager-delete', { treeId: deleteTarget.id })
      setEvState(prev => ({
        ...prev,
        trees: Array.isArray(res?.trees) ? res.trees : prev.trees.filter(entry => entry.id !== deleteTarget.id),
      }))
      if (tree?.id === deleteTarget.id) {
        setTree(null)
        setViewMode('tree')
      }
      setDeleteTarget(null)
    } catch (err) {
      setError(err?.message || t('Could not delete wish tree'))
    } finally {
      setBusy('')
    }
  }

  // Active batch computation
  const activeKey = parentKeyOf(activeParentIds)
  const activeBatch = tree?.batches?.[activeKey] ?? null
  const activeNodes = useMemo(() => {
    if (!tree || !activeBatch?.nodeIds) return []
    return activeBatch.nodeIds.map(id => tree.nodes?.[id]).filter(Boolean)
  }, [tree, activeBatch])

  const breadcrumbs = useMemo(() => {
    if (!tree) return []
    return pathToNode(tree, activeParentIds[0] ?? tree.rootId)
  }, [tree, activeParentIds])

  const forkEntries = useMemo(() => {
    if (!tree) return []
    return exploredChildrenOf(tree, activeBatch?.nodeIds ?? [])
  }, [tree, activeBatch])

  // Keyboard shortcuts A–E pick a wish bubble when no input is focused.
  useEffect(() => {
    if (tab !== 'explore' || !tree || viewMode !== 'tree' || busy !== '' || deleteTarget || excludingId) return undefined
    const onKey = (event) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return
      const target = event.target
      if (target instanceof Element && target.closest('input,textarea,[contenteditable]')) return
      const idx = LETTERS.indexOf(String(event.key ?? '').toUpperCase())
      if (idx === -1 || !activeNodes[idx]) return
      const node = activeNodes[idx]
      if (node.status === 'excluded') return
      event.preventDefault()
      void handleGrow([node.id])
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [tab, tree, viewMode, busy, deleteTarget, excludingId, activeNodes, handleGrow])

  // Model selector options
  const modelOptions = useMemo(() => {
    const fallback = evState.effectiveModelRef
    const items = evState.availableModels.length > 0
      ? evState.availableModels
      : (roster?.models ?? []).filter(m => m && !m.needsKey && m.ref)
    const options = [{
      value: '',
      label: fallback ? t('Auto ({model})', { model: fallback }) : t('Auto (follow default)'),
    }]
    const seen = new Set()
    for (const model of items) {
      if (!model?.ref || seen.has(model.ref)) continue
      seen.add(model.ref)
      options.push({
        value: model.ref,
        label: model.providerName ? `${model.name ?? model.id} · ${model.providerName}` : (model.name ?? model.ref),
      })
    }
    return options
  }, [evState.availableModels, evState.effectiveModelRef, roster?.models])

  const scopeOptions = useMemo(() => {
    const options = [{ value: 'blank', label: t('Blank (no specific project)') }]
    for (const proj of evState.scopes.projects ?? []) {
      options.push({
        value: `project:${proj.id}`,
        label: t('Project: {name}', { name: proj.name }),
      })
    }
    for (const bot of evState.scopes.bots ?? []) {
      options.push({
        value: `bot:${bot.id}`,
        label: t('Bot: {name}', { name: bot.name }),
      })
    }
    for (const room of evState.scopes.rooms ?? []) {
      options.push({
        value: `room:${room.id}`,
        label: t('Group: {name}', { name: room.name }),
      })
    }
    options.push({ value: 'folder', label: t('Custom folder path…') })
    return options
  }, [evState.scopes])

  const exclusionScopeOptions = useMemo(() => {
    const seen = new Set(['global'])
    const options = [{ value: 'global', label: t('Global (all wishes)') }]
    for (const entry of evState.trees) {
      const key = entry?.scope?.scopeKey
      if (!key || seen.has(key)) continue
      seen.add(key)
      options.push({ value: key, label: entry.scope.label || key })
    }
    if (tree?.scope?.scopeKey && !seen.has(tree.scope.scopeKey)) {
      options.push({ value: tree.scope.scopeKey, label: tree.scope.label || tree.scope.scopeKey })
    }
    return options
  }, [evState.trees, tree])

  const isWorking = busy !== ''
  const recentTrees = evState.trees.slice(0, 4)

  const toggleSelect = (id) => {
    setSelectedIds(prev => (prev.includes(id) ? prev.filter(item => item !== id) : [...prev, id]))
  }

  const selectedProjectMeta = useMemo(() => {
    if (!scopeChoice.startsWith('project:')) return null
    const pid = scopeChoice.slice(8)
    return (evState.scopes.projects ?? []).find(p => p.id === pid) ?? null
  }, [scopeChoice, evState.scopes.projects])

  const renderRunCard = () => {
    if (!activeRun) return null
    const steps = Array.isArray(activeRun.steps) ? activeRun.steps : []
    return h('div', { className: 'bt-ev-card bt-ev-run-card' },
      h('div', { className: 'bt-ev-nav' },
        h('div', { className: 'bt-ev-bubble-title-row' },
          h('strong', null, activeRun.title),
          h('span', { className: 'bt-ev-pill', 'data-status': activeRun.status === 'completed' ? 'implemented' : 'synthesized' }, activeRun.status),
          h('span', { className: 'bt-ev-recent-meta' }, t('{n} tool step(s)', { n: steps.length }))),
        h('div', { className: 'bt-ev-nav-right' },
          steps.length > 0 ? h('button', {
            type: 'button', className: 'bt-ev-ghost', onClick: () => setShowRunTrace(prev => !prev),
          }, showRunTrace ? t('Hide trace') : t('Show trace')) : null,
          activeRun.status === 'running' ? h('button', {
            type: 'button', className: 'bt-ev-danger-btn', onClick: handleCancelActiveRun,
          }, t('Cancel')) : h('button', {
            type: 'button', className: 'bt-ev-ghost', onClick: () => setActiveRun(null),
          }, t('Dismiss')))),
      activeRun.currentAction ? h('div', { className: 'bt-ev-recent-meta' }, activeRun.currentAction) : null,
      showRunTrace && steps.length > 0 ? h('div', { className: 'bt-ev-trace' },
        steps.map(step => h('div', { key: step.index, className: 'bt-ev-trace-row' },
          h('code', null, `#${step.index} ${step.tool}${step.args ? `(${step.args})` : ''}`),
          h('span', { className: 'bt-ev-recent-meta' }, step.summary)))) : null)
  }

  const renderStartView = () => h('div', { className: 'bt-ev-start' },
    renderRunCard(),
    h('div', { className: 'bt-ev-hero' },
      h('h2', null, t('What should we explore today?')),
      h('p', null, t('Pick a direction and click through five plain-language bubbles — no prompt required.'))),
    h('div', { className: 'bt-ev-card' },
      h('div', { className: 'bt-ev-field' },
        h('label', { className: 'bt-ev-label' }, t('Context')),
        h(SelectMenu, {
          value: scopeChoice,
          onChange: setScopeChoice,
          options: scopeOptions,
          label: t('Context'),
          className: 'bt-ev-select',
        }),
        selectedProjectMeta ? h('div', { className: 'bt-ev-kb-bar' },
          h('span', { className: 'bt-ev-pill' }, selectedProjectMeta.wikiSummary?.hasOpenWiki
            ? t('OpenWiki · {n} page(s)', { n: selectedProjectMeta.wikiSummary.openwikiPageCount ?? 0 })
            : t('Living Wiki linked')),
          selectedProjectMeta.wikiSummary?.staleCount > 0
            ? h('span', { className: 'bt-ev-pill', 'data-status': 'excluded' }, t('{n} stale', { n: selectedProjectMeta.wikiSummary.staleCount }))
            : null,
          h('button', {
            type: 'button', className: 'bt-ev-link-btn',
            onClick: () => actions.openWiki?.(selectedProjectMeta.id),
          }, t('Open Wiki'))) : null,
        scopeChoice === 'folder' ? h('input', {
          type: 'text',
          className: 'bt-ev-input',
          value: customFolder,
          placeholder: t('/path/to/project'),
          onChange: event => setCustomFolder(event.target.value),
        }) : null),
      h('div', { className: 'bt-ev-field' },
        h('label', { className: 'bt-ev-label' }, t('Starting mode')),
        h('div', { className: 'bt-ev-modes' },
          MODES.map(entry => h('button', {
            key: entry.id,
            type: 'button',
            className: 'bt-ev-mode-btn',
            'aria-pressed': mode === entry.id,
            onClick: () => setMode(entry.id),
          },
          h('strong', null, t(entry.label)),
          h('span', null, t(entry.hint)))))),
      h('div', { className: 'bt-ev-field' },
        h('label', { className: 'bt-ev-label' },
          mode === 'complaint'
            ? t('What is bothering you?')
            : mode === 'goal'
              ? t('What outcome do you want?')
              : t('Optional starting note')),
        h('textarea', {
          className: 'bt-ev-textarea',
          rows: 3,
          value: prompt,
          placeholder: mode === 'complaint'
            ? t('e.g. Generating cards takes way too long and blocks me…')
            : mode === 'goal'
              ? t('e.g. Make me look forward to practicing every evening…')
              : t('Leave blank to let Envisager scan and propose 5 directions…'),
          onChange: event => setPrompt(event.target.value),
        })),
      h('div', { className: 'bt-ev-start-actions' },
        h('button', {
          type: 'button',
          className: 'bt-ev-primary',
          disabled: isWorking,
          onClick: handleStart,
        }, busy === 'start' ? t('Growing bubbles…') : t('Start wishing')))),
    recentTrees.length > 0 ? h('div', { className: 'bt-ev-recent' },
      h('div', { className: 'bt-ev-label' }, t('Recent wish trees')),
      h('div', { className: 'bt-ev-recent-grid' },
        recentTrees.map(entry => h('button', {
          key: entry.id,
          type: 'button',
          className: 'bt-ev-recent-item',
          disabled: isWorking,
          onClick: () => handleOpenTree(entry.id, entry.status === 'synthesized'),
        },
        h('div', { className: 'bt-ev-recent-top' },
          h('strong', null, entry.title),
          h('span', { className: 'bt-ev-pill', 'data-status': entry.status }, statusLabel(entry.status))),
        h('span', { className: 'bt-ev-recent-meta' }, `${modeLabel(entry.mode)} · ${entry.scope?.label ?? t('General')}`))))) : null)

  const renderTreeView = () => {
    const parentDepth = breadcrumbs.at(-1)?.depth ?? 0
    const mergedParents = activeParentIds.length > 1
      ? activeParentIds.map(id => tree.nodes?.[id]?.title).filter(Boolean).join(' + ')
      : ''
    return h('div', { className: 'bt-ev-stage' },
      renderRunCard(),
      h('div', { className: 'bt-ev-nav' },
        h('div', { className: 'bt-ev-crumbs' },
          h('button', {
            type: 'button',
            className: 'bt-ev-link-btn',
            disabled: isWorking,
            onClick: () => { setTree(null); setViewMode('tree'); setError(''); setNotice('') },
          }, t('New wish')),
          breadcrumbs.map((node, index) => h(Fragment, { key: node.id },
            h('span', { className: 'bt-ev-sep', 'aria-hidden': true }, '›'),
            h('button', {
              type: 'button',
              className: 'bt-ev-crumb',
              'aria-current': index === breadcrumbs.length - 1 ? 'location' : undefined,
              disabled: isWorking,
              onClick: () => {
                const batches = childBatchesFor(tree, node.id)
                if (batches.length > 0) {
                  setActiveParentIds(batches[0].parentIds)
                  setSelectedIds([])
                  setViewMode('tree')
                }
              },
            }, node.title))),
          mergedParents ? h('span', { className: 'bt-ev-merged-tag' }, t('Merged: {titles}', { titles: mergedParents })) : null),
        h('div', { className: 'bt-ev-nav-right' },
          tree.scope?.projectId ? h('button', {
            type: 'button',
            className: 'bt-ev-ghost',
            onClick: () => actions.openWiki?.(tree.scope.projectId),
          }, t('Open Wiki')) : null,
          h('span', { className: 'bt-ev-depth' }, t('Layer {n}', { n: parentDepth + 1 })),
          h('button', {
            type: 'button',
            className: 'bt-ev-ghost',
            'aria-pressed': tree.saved === true,
            disabled: isWorking,
            onClick: () => handleToggleSave(undefined),
          }, tree.saved ? t('★ Saved') : t('☆ Save tree')))),
      forkEntries.length > 0 ? h('div', { className: 'bt-ev-forks' },
        h('span', { className: 'bt-ev-label' }, t('Explored forks:')),
        forkEntries.map(({ node, batches }) => h('button', {
          key: node.id,
          type: 'button',
          className: 'bt-ev-fork-pill',
          disabled: isWorking,
          onClick: () => { setActiveParentIds(batches[0].parentIds); setSelectedIds([]) },
        }, `${node.title} (${batches.length})`))) : null,
      h('div', { className: 'bt-ev-bubbles' },
        activeNodes.map((node, idx) => {
          const isExcluded = node.status === 'excluded'
          const isSelected = selectedIds.includes(node.id)
          const hasChildren = childBatchesFor(tree, node.id).length > 0
          const showRationale = expandedRationale[node.id] === true
          return h('article', {
            key: node.id,
            className: 'bt-ev-bubble',
            'data-excluded': isExcluded || undefined,
            'data-selected': isSelected || undefined,
            'data-ready': node.ready || undefined,
          },
          h('div', { className: 'bt-ev-bubble-head' },
            h('button', {
              type: 'button',
              className: 'bt-ev-bubble-main',
              disabled: isWorking || isExcluded,
              onClick: () => handleGrow([node.id]),
            },
            h('span', { className: 'bt-ev-letter', 'aria-hidden': true }, LETTERS[idx] ?? '•'),
            h('div', { className: 'bt-ev-bubble-copy' },
              h('div', { className: 'bt-ev-bubble-title-row' },
                h('strong', null, node.title),
                node.ready ? h('span', { className: 'bt-ev-pill', 'data-status': 'synthesized' }, t('Ready')) : null,
                hasChildren ? h('span', { className: 'bt-ev-pill' }, t('Has branch')) : null,
                isExcluded ? h('span', { className: 'bt-ev-pill', 'data-status': 'excluded' }, t('Excluded')) : null),
              node.summary ? h('p', null, node.summary) : null,
              node.evidence?.length > 0 ? h('div', { className: 'bt-ev-saved-chips' },
                node.evidence.slice(0, 3).map((ev, eIdx) => h('span', { key: eIdx, className: 'bt-ev-chip' }, ev))) : null)),
            h('div', { className: 'bt-ev-bubble-tools' },
              !isExcluded ? h('label', { className: 'bt-ev-check', title: t('Select to merge') },
                h('input', {
                  type: 'checkbox',
                  checked: isSelected,
                  disabled: isWorking,
                  onChange: () => toggleSelect(node.id),
                })) : null,
              h('button', {
                type: 'button',
                className: 'bt-ev-icon-btn',
                title: node.saved ? t('Remove from saved') : t('Save this direction'),
                'aria-pressed': node.saved === true,
                disabled: isWorking,
                onClick: () => handleToggleSave(node.id),
              }, node.saved ? '★' : '☆'),
              node.saved && tree.scope?.projectId ? h('button', {
                type: 'button',
                className: 'bt-ev-icon-btn',
                title: t('Send to Living Wiki proposal'),
                disabled: isWorking,
                onClick: () => handlePromoteToWiki(node.id),
              }, '↗') : null,
              !isExcluded ? h('button', {
                type: 'button',
                className: 'bt-ev-icon-btn',
                title: t('Exclude this direction'),
                disabled: isWorking,
                onClick: () => { setExcludingId(excludingId === node.id ? null : node.id); setExcludeReason('') },
              }, '⊘') : null)),
          node.rationale ? h('div', { className: 'bt-ev-bubble-foot' },
            h('button', {
              type: 'button',
              className: 'bt-ev-link-btn',
              onClick: () => setExpandedRationale(prev => ({ ...prev, [node.id]: !prev[node.id] })),
            }, showRationale ? t('Hide why') : t('Why this?')),
            showRationale ? h('span', { className: 'bt-ev-rationale' }, node.rationale) : null) : null,
          excludingId === node.id ? h('div', { className: 'bt-ev-excl-inline' },
            h('input', {
              type: 'text',
              className: 'bt-ev-input',
              value: excludeReason,
              placeholder: t('Optional reason (e.g. I dislike gamification)'),
              autoFocus: true,
              onChange: event => setExcludeReason(event.target.value),
              onKeyDown: (event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  void handleConfirmExclude(node)
                }
              },
            }),
            h('button', {
              type: 'button',
              className: 'bt-ev-danger-btn',
              disabled: isWorking,
              onClick: () => handleConfirmExclude(node),
            }, t('Confirm exclude')),
            h('button', {
              type: 'button',
              className: 'bt-ev-ghost',
              onClick: () => { setExcludingId(null); setExcludeReason('') },
            }, t('Cancel'))) : null)
        })),
      h('div', { className: 'bt-ev-bar' },
        h('input', {
          type: 'text',
          className: 'bt-ev-input bt-ev-note-input',
          value: userNote,
          placeholder: t('Optional note to steer the next layer…'),
          disabled: isWorking,
          onChange: event => setUserNote(event.target.value),
        }),
        h('div', { className: 'bt-ev-bar-actions' },
          (tree.scope?.projectId || tree.scope?.workDir) ? h('label', { className: 'bt-ev-deep-toggle' },
            h('input', {
              type: 'checkbox',
              checked: deepGrow,
              disabled: isWorking,
              onChange: event => setDeepGrow(event.target.checked),
            }),
            h('span', null, t('Deep tools'))) : null,
          h('button', {
            type: 'button',
            className: 'bt-ev-ghost',
            disabled: isWorking,
            onClick: handleReroll,
          }, busy === 'reroll' ? t('Rerolling…') : t('Reroll')),
          selectedIds.length >= 2 ? h('button', {
            type: 'button',
            className: 'bt-ev-secondary',
            disabled: isWorking,
            onClick: () => handleGrow(selectedIds),
          }, busy === 'grow' ? t('Merging…') : t('Merge & grow ({count})', { count: selectedIds.length })) : null,
          h('button', {
            type: 'button',
            className: 'bt-ev-primary',
            disabled: isWorking,
            onClick: () => handleSynthesize(),
          }, busy === 'synth' ? t('Synthesizing…') : t('Synthesize wish →')))))
  }

  const renderSynthesisView = () => h('div', { className: 'bt-ev-synth' },
    h(DeepView, {
      wide: true,
      icon: h(EnvisagerIcon, { size: 16 }),
      title: t('Your wish specification'),
      detail: tree?.scope?.label ?? t('General'),
      actions: [
        {
          label: busy === 'dispatch:goal' ? t('Creating group…') : t('Implement (Group + Goal)'),
          variant: 'primary',
          disabled: isWorking,
          onClick: () => handleDispatch('goal'),
        },
        {
          label: busy === 'dispatch:prototype' ? t('Sending…') : t('Build prototype (Canvas)'),
          variant: 'secondary',
          disabled: isWorking,
          onClick: () => handleDispatch('prototype'),
        },
        {
          label: t('Save wish'),
          variant: 'secondary',
          disabled: isWorking,
          onClick: handleSaveSynthesis,
        },
        tree?.scope?.projectId ? {
          label: busy === 'wiki-synth' ? t('Sending…') : t('Send to Wiki'),
          variant: 'secondary',
          disabled: isWorking,
          onClick: () => handlePromoteToWiki(undefined),
        } : null,
        {
          label: t('Back to tree'),
          variant: 'quiet',
          disabled: isWorking,
          onClick: () => setViewMode('tree'),
        },
      ].filter(Boolean),
    },
    h('div', { className: 'bt-ev-synth-form' },
      h('div', { className: 'bt-ev-field' },
        h('label', { className: 'bt-ev-label' }, t('Title')),
        h('input', {
          type: 'text',
          className: 'bt-ev-input',
          value: synthDraft.title,
          onChange: event => setSynthDraft(prev => ({ ...prev, title: event.target.value })),
        })),
      h('div', { className: 'bt-ev-field' },
        h('label', { className: 'bt-ev-label' }, t('Core wish')),
        h('textarea', {
          className: 'bt-ev-textarea',
          rows: 2,
          value: synthDraft.wish,
          onChange: event => setSynthDraft(prev => ({ ...prev, wish: event.target.value })),
        })),
      h('div', { className: 'bt-ev-field' },
        h('label', { className: 'bt-ev-label' }, t('Expected experience')),
        h('textarea', {
          className: 'bt-ev-textarea',
          rows: 3,
          value: synthDraft.experience,
          onChange: event => setSynthDraft(prev => ({ ...prev, experience: event.target.value })),
        })),
      h('div', { className: 'bt-ev-synth-grid' },
        h('div', { className: 'bt-ev-field' },
          h('label', { className: 'bt-ev-label' }, t('In scope (one per line)')),
          h('textarea', {
            className: 'bt-ev-textarea',
            rows: 4,
            value: synthDraft.scopeText,
            onChange: event => setSynthDraft(prev => ({ ...prev, scopeText: event.target.value })),
          })),
        h('div', { className: 'bt-ev-field' },
          h('label', { className: 'bt-ev-label' }, t('Acceptance criteria (one per line)')),
          h('textarea', {
            className: 'bt-ev-textarea',
            rows: 4,
            value: synthDraft.acceptanceText,
            onChange: event => setSynthDraft(prev => ({ ...prev, acceptanceText: event.target.value })),
          }))),
      h('div', { className: 'bt-ev-field' },
        h('label', { className: 'bt-ev-label' }, t('Explicitly excluded constraints (passed directly to Goal)')),
        h('textarea', {
          className: 'bt-ev-textarea',
          rows: 3,
          value: synthDraft.excludedText,
          onChange: event => setSynthDraft(prev => ({ ...prev, excludedText: event.target.value })),
        })))))

  const renderWishesTab = () => {
    if (evState.trees.length === 0) {
      return h(EmptyState, { className: 'bt-ev-empty' }, t('No wishes yet. Start exploring to build your library.'))
    }
    return h('div', { className: 'bt-ev-list' },
      evState.trees.map(entry => h('div', { key: entry.id, className: 'bt-ev-list-item' },
        h('div', { className: 'bt-ev-list-main' },
          h('div', { className: 'bt-ev-recent-top' },
            h('strong', null, entry.saved ? `★ ${entry.title}` : entry.title),
            h('span', { className: 'bt-ev-pill', 'data-status': entry.status }, statusLabel(entry.status))),
          h('div', { className: 'bt-ev-recent-meta' },
            `${modeLabel(entry.mode)} · ${entry.scope?.label ?? t('General')} · ${t('{n} bubbles', { n: entry.nodeCount ?? 0 })}`),
          entry.savedNodes?.length > 0 ? h('div', { className: 'bt-ev-saved-chips' },
            entry.savedNodes.slice(0, 4).map(node => h('span', { key: node.id, className: 'bt-ev-chip' }, `★ ${node.title}`))) : null),
        h('div', { className: 'bt-ev-list-actions' },
          entry.dispatch?.roomId ? h('button', {
            type: 'button',
            className: 'bt-ev-secondary',
            onClick: () => { actions.closeEnvisager?.(); actions.openSession?.(entry.dispatch.roomId) },
          }, t('Open group')) : null,
          h('button', {
            type: 'button',
            className: 'bt-ev-ghost',
            disabled: isWorking,
            onClick: () => handleOpenTree(entry.id, entry.status === 'synthesized'),
          }, t('Open')),
          h('button', {
            type: 'button',
            className: 'bt-ev-ghost bt-ev-danger-text',
            disabled: isWorking,
            onClick: () => setDeleteTarget(entry),
          }, t('Delete'))))))
  }

  const renderExcludedTab = () => h('div', { className: 'bt-ev-excl-page' },
    h('div', { className: 'bt-ev-card' },
      h('div', { className: 'bt-ev-label' }, t('Add a standing exclusion')),
      h('div', { className: 'bt-ev-excl-add' },
        h(SelectMenu, {
          value: manualExclScope,
          onChange: setManualExclScope,
          options: exclusionScopeOptions,
          label: t('Scope'),
          className: 'bt-ev-scope-mini',
        }),
        h('input', {
          type: 'text',
          className: 'bt-ev-input',
          value: manualExclLabel,
          placeholder: t('Direction to avoid (e.g. Leaderboards)'),
          onChange: event => setManualExclLabel(event.target.value),
        }),
        h('input', {
          type: 'text',
          className: 'bt-ev-input',
          value: manualExclReason,
          placeholder: t('Optional reason'),
          onChange: event => setManualExclReason(event.target.value),
        }),
        h('button', {
          type: 'button',
          className: 'bt-ev-primary',
          disabled: isWorking || manualExclLabel.trim() === '',
          onClick: handleManualExclude,
        }, t('Add')))),
    evState.exclusions.length === 0
      ? h(EmptyState, { className: 'bt-ev-empty' }, t('No excluded directions yet.'))
      : h('div', { className: 'bt-ev-list' },
          evState.exclusions.map(item => h('div', { key: item.id, className: 'bt-ev-list-item' },
            h('div', { className: 'bt-ev-list-main' },
              h('div', { className: 'bt-ev-recent-top' },
                h('strong', null, item.label),
                h('span', { className: 'bt-ev-pill' }, item.scopeKey === 'global' ? t('Global') : item.scopeKey)),
              item.reason ? h('span', { className: 'bt-ev-recent-meta' }, item.reason) : null),
            h('div', { className: 'bt-ev-list-actions' },
              h('button', {
                type: 'button',
                className: 'bt-ev-ghost',
                disabled: isWorking,
                onClick: () => handleUnexclude(item.id),
              }, t('Undo')))))))

  return h('div', { className: 'bt-pane bt-ev-pane', style: { left: paneLeft } },
    h('div', { className: 'bt-ev-page', ref: paneRef, tabIndex: -1, role: 'region', 'aria-label': t('Envisager') },
      h('header', { className: 'bt-ev-top' },
        h('div', { className: 'bt-ev-top-in' },
          h('div', { className: 'bt-ev-head-left' },
            h('h1', { className: 'bt-ev-title' }, h(EnvisagerIcon, { size: 18 }), h('span', null, t('Envisager'))),
            h(Segmented, { label: t('Envisager views'), value: tab, className: 'bt-ev-seg' },
              h('button', { type: 'button', 'aria-pressed': tab === 'explore', onClick: () => setTab('explore') }, t('Explore')),
              h('button', { type: 'button', 'aria-pressed': tab === 'wishes', onClick: () => setTab('wishes') },
                t('Wishes'),
                evState.trees.length > 0 ? h('span', { className: 'bt-ev-tab-n' }, String(evState.trees.length)) : null),
              h('button', { type: 'button', 'aria-pressed': tab === 'excluded', onClick: () => setTab('excluded') },
                t('Excluded'),
                evState.exclusions.length > 0 ? h('span', { className: 'bt-ev-tab-n' }, String(evState.exclusions.length)) : null))),
          h('div', { className: 'bt-ev-head-right' },
            h(SelectMenu, {
              value: evState.config?.modelRef ?? '',
              onChange: handleModelChange,
              options: modelOptions,
              disabled: isWorking,
              label: t('Envisager model'),
              className: 'bt-ev-model-select',
            }),
            h('button', {
              type: 'button',
              className: 'bt-round bt-ev-close',
              'aria-label': t('Close Envisager'),
              title: t('Close'),
              onClick: () => actions.closeEnvisager?.(),
            }, h(CloseIcon))))),
      h('main', { className: 'bt-ev-body' },
        h('div', { className: 'bt-ev-inner' },
          h(StatusAlert, { error, notice, className: 'bt-ev-alert' }),
          loadingState
            ? h(EmptyState, { className: 'bt-ev-empty' }, t('Loading Envisager…'))
            : tab === 'wishes'
              ? renderWishesTab()
              : tab === 'excluded'
                ? renderExcludedTab()
                : !tree
                  ? renderStartView()
                  : viewMode === 'synthesis'
                    ? renderSynthesisView()
                    : renderTreeView()))),
    deleteTarget ? h(Dialog, {
      open: true,
      title: t('Delete wish tree?'),
      size: 'sm',
      onClose: () => setDeleteTarget(null),
    },
    h('p', { className: 'bt-ev-dialog-copy' }, t('This permanently removes "{title}". Saved exclusions remain active.', { title: deleteTarget.title })),
    h('div', { className: 'bt-ev-dialog-actions' },
      h('button', { type: 'button', className: 'bt-ev-ghost', onClick: () => setDeleteTarget(null) }, t('Cancel')),
      h('button', { type: 'button', className: 'bt-ev-danger-btn', disabled: isWorking, onClick: handleDeleteTree }, t('Delete')))) : null)
}

export const ENVISAGER_CSS = `
.bt-side-top .bt-ev-trigger[aria-current=page],.bt-leftcol-foot-rail .bt-ev-trigger[aria-current=page]{background:var(--bt-active);color:var(--bt-ink)}
.bt-ev-pane{z-index:var(--bt-z-pane)}
.bt-ev-page{flex:1;min-width:0;display:flex;flex-direction:column;background:var(--bt-main);color:var(--bt-ink);font-family:var(--bt-font)}
.bt-ev-page:focus{outline:none}
.bt-ev-top{flex:none;padding:12px 24px;border-bottom:1px solid var(--bt-line);box-sizing:border-box}
.bt-ev-top-in{max-width:860px;margin:0 auto;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.bt-ev-head-left,.bt-ev-head-right{display:flex;align-items:center;gap:12px;min-width:0;flex-wrap:wrap}
.bt-ev-title{margin:0;display:inline-flex;align-items:center;gap:8px;font-size:18px;line-height:24px;font-weight:600;letter-spacing:-.015em;white-space:nowrap}
.bt-ev-seg button{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 12px;font-size:13px;white-space:nowrap}
.bt-ev-tab-n{font-size:11px;line-height:16px;font-weight:600;color:var(--bt-ink-3);font-variant-numeric:tabular-nums}
.bt-ev-model-select{min-width:170px;max-width:260px}
.bt-ev-close{flex:none;color:var(--bt-ink-2)}
.bt-ev-body{flex:1;min-height:0;overflow:auto;padding:22px 24px 36px;box-sizing:border-box}
.bt-ev-inner{max-width:860px;margin:0 auto;display:flex;flex-direction:column;gap:16px}
.bt-ev-alert{margin:0}
.bt-ev-hero h2{margin:0 0 6px;font-size:22px;line-height:28px;font-weight:650;letter-spacing:-.02em}
.bt-ev-hero p{margin:0;color:var(--bt-ink-2);font-size:14px;line-height:20px}
.bt-ev-start,.bt-ev-stage,.bt-ev-list,.bt-ev-excl-page{display:flex;flex-direction:column;gap:16px}
.bt-ev-card{display:flex;flex-direction:column;gap:14px;padding:18px;border:1px solid var(--bt-line);border-radius:16px;background:var(--bt-card)}
.bt-ev-field{display:flex;flex-direction:column;gap:6px}
.bt-ev-label{font-size:12px;font-weight:600;color:var(--bt-ink-2)}
.bt-ev-select{max-width:340px}
.bt-ev-modes{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px}
.bt-ev-mode-btn{display:flex;flex-direction:column;align-items:flex-start;gap:4px;padding:10px 12px;border:1px solid var(--bt-line);border-radius:12px;background:var(--bt-main);color:var(--bt-ink);text-align:left;cursor:pointer;font-family:inherit;transition:${spring(SPRING_SHAPE, 'border-color', 'background-color')}}
.bt-ev-mode-btn:hover{background:var(--bt-hover)}
.bt-ev-mode-btn[aria-pressed=true]{border-color:var(--bt-accent);background:color-mix(in srgb,var(--bt-accent) 10%,var(--bt-card))}
.bt-ev-mode-btn strong{font-size:13px;line-height:18px}
.bt-ev-mode-btn span{font-size:12px;line-height:16px;color:var(--bt-ink-2)}
.bt-ev-input,.bt-ev-textarea{width:100%;box-sizing:border-box;border:1px solid var(--bt-line);border-radius:10px;background:var(--bt-main);color:var(--bt-ink);font-family:inherit;font-size:13px;line-height:19px;padding:8px 11px}
.bt-ev-textarea{resize:vertical}
.bt-ev-input:focus,.bt-ev-textarea:focus{outline:none;border-color:var(--bt-accent)}
.bt-ev-start-actions{display:flex;justify-content:flex-end}
.bt-ev-primary,.bt-ev-secondary,.bt-ev-ghost,.bt-ev-danger-btn{border-radius:10px;font-family:inherit;font-size:13px;font-weight:500;line-height:18px;padding:7px 14px;cursor:pointer;white-space:nowrap;border:1px solid transparent}
.bt-ev-primary{background:var(--bt-accent);color:var(--bt-accent-ink)}
.bt-ev-primary:disabled,.bt-ev-secondary:disabled,.bt-ev-ghost:disabled,.bt-ev-danger-btn:disabled{opacity:.55;cursor:default}
.bt-ev-secondary{background:var(--bt-card);border-color:var(--bt-line);color:var(--bt-ink)}
.bt-ev-secondary:hover:not(:disabled){background:var(--bt-hover)}
.bt-ev-ghost{background:transparent;border-color:transparent;color:var(--bt-ink-2)}
.bt-ev-ghost:hover:not(:disabled){background:var(--bt-hover);color:var(--bt-ink)}
.bt-ev-ghost[aria-pressed=true]{color:var(--bt-accent)}
.bt-ev-danger-btn{background:color-mix(in srgb,var(--bt-danger) 14%,transparent);border-color:color-mix(in srgb,var(--bt-danger) 40%,transparent);color:var(--bt-danger)}
.bt-ev-danger-text{color:var(--bt-danger)}
.bt-ev-recent{display:flex;flex-direction:column;gap:8px}
.bt-ev-recent-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px}
.bt-ev-recent-item{display:flex;flex-direction:column;align-items:flex-start;gap:4px;padding:12px 14px;border:1px solid var(--bt-line);border-radius:12px;background:var(--bt-card);color:var(--bt-ink);text-align:left;cursor:pointer;font-family:inherit}
.bt-ev-recent-item:hover:not(:disabled){background:var(--bt-hover)}
.bt-ev-recent-top{display:flex;align-items:center;gap:8px;width:100%;flex-wrap:wrap}
.bt-ev-recent-top strong{font-size:13px;line-height:18px}
.bt-ev-recent-meta{font-size:12px;color:var(--bt-ink-2)}
.bt-ev-pill{display:inline-flex;align-items:center;height:20px;padding:0 8px;border-radius:999px;font-size:11px;font-weight:600;background:color-mix(in srgb,var(--bt-ink) 8%,transparent);color:var(--bt-ink-2)}
.bt-ev-pill[data-status=synthesized]{background:color-mix(in srgb,var(--bt-accent) 14%,transparent);color:var(--bt-accent)}
.bt-ev-pill[data-status=implemented]{background:color-mix(in srgb,var(--bt-green) 14%,transparent);color:var(--bt-green)}
.bt-ev-pill[data-status=excluded]{background:color-mix(in srgb,var(--bt-danger) 14%,transparent);color:var(--bt-danger)}
.bt-ev-nav{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.bt-ev-crumbs{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}
.bt-ev-crumb,.bt-ev-link-btn{background:transparent;border:0;padding:2px 6px;border-radius:6px;color:var(--bt-ink-2);font-family:inherit;font-size:12px;cursor:pointer}
.bt-ev-crumb:hover,.bt-ev-link-btn:hover{background:var(--bt-hover);color:var(--bt-ink)}
.bt-ev-crumb[aria-current=location]{color:var(--bt-ink);font-weight:600}
.bt-ev-sep{color:var(--bt-ink-3);font-size:12px}
.bt-ev-merged-tag{font-size:11px;color:var(--bt-accent);padding:2px 8px;border-radius:999px;background:color-mix(in srgb,var(--bt-accent) 10%,transparent)}
.bt-ev-nav-right{display:flex;align-items:center;gap:8px}
.bt-ev-depth{font-size:12px;font-weight:600;color:var(--bt-ink-2)}
.bt-ev-forks{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.bt-ev-fork-pill{border:1px solid var(--bt-line);border-radius:999px;background:var(--bt-card);color:var(--bt-ink-2);font-family:inherit;font-size:12px;padding:3px 10px;cursor:pointer}
.bt-ev-fork-pill:hover{background:var(--bt-hover);color:var(--bt-ink)}
.bt-ev-bubbles{display:flex;flex-direction:column;gap:10px}
.bt-ev-bubble{border:1px solid var(--bt-line);border-radius:16px;background:var(--bt-card);padding:12px 14px;display:flex;flex-direction:column;gap:8px;transition:${spring(SPRING_SHAPE, 'border-color', 'background-color')}}
.bt-ev-bubble[data-selected]{border-color:var(--bt-accent);background:color-mix(in srgb,var(--bt-accent) 6%,var(--bt-card))}
.bt-ev-bubble[data-excluded]{opacity:.55}
.bt-ev-bubble-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}
.bt-ev-bubble-main{flex:1;min-width:0;display:flex;align-items:flex-start;gap:12px;background:transparent;border:0;padding:0;text-align:left;color:var(--bt-ink);font-family:inherit;cursor:pointer}
.bt-ev-bubble-main:disabled{cursor:default}
.bt-ev-letter{flex:none;width:26px;height:26px;border-radius:8px;display:inline-flex;align-items:center;justify-content:center;font-size:12px;font-weight:700;background:color-mix(in srgb,var(--bt-ink) 8%,transparent);color:var(--bt-ink-2)}
.bt-ev-bubble-copy{flex:1;min-width:0;display:flex;flex-direction:column;gap:4px}
.bt-ev-bubble-title-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.bt-ev-bubble-title-row strong{font-size:15px;line-height:20px}
.bt-ev-bubble-copy p{margin:0;font-size:13px;line-height:19px;color:var(--bt-ink-2)}
.bt-ev-bubble-tools{flex:none;display:flex;align-items:center;gap:4px}
.bt-ev-check{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;cursor:pointer}
.bt-ev-icon-btn{width:28px;height:28px;border:0;border-radius:8px;background:transparent;color:var(--bt-ink-2);cursor:pointer;font-size:14px;display:inline-flex;align-items:center;justify-content:center}
.bt-ev-icon-btn:hover:not(:disabled){background:var(--bt-hover);color:var(--bt-ink)}
.bt-ev-icon-btn[aria-pressed=true]{color:var(--bt-accent)}
.bt-ev-bubble-foot{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding-left:38px}
.bt-ev-rationale{font-size:12px;color:var(--bt-ink-2)}
.bt-ev-excl-inline{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding-left:38px}
.bt-ev-excl-inline .bt-ev-input{flex:1;min-width:180px}
.bt-ev-bar{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:12px 14px;border:1px solid var(--bt-line);border-radius:16px;background:var(--bt-card)}
.bt-ev-note-input{flex:1;min-width:200px}
.bt-ev-bar-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.bt-ev-synth-form{display:flex;flex-direction:column;gap:12px;padding-top:8px}
.bt-ev-synth-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px}
.bt-ev-list-item{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:14px 16px;border:1px solid var(--bt-line);border-radius:12px;background:var(--bt-card)}
.bt-ev-list-main{display:flex;flex-direction:column;gap:4px;min-width:0;flex:1}
.bt-ev-list-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.bt-ev-saved-chips{display:flex;gap:6px;flex-wrap:wrap;margin-top:4px}
.bt-ev-chip{font-size:11px;padding:2px 8px;border-radius:999px;background:color-mix(in srgb,var(--bt-accent) 10%,transparent);color:var(--bt-accent)}
.bt-ev-excl-add{display:grid;grid-template-columns:minmax(140px,180px) 1fr 1fr auto;gap:8px;align-items:center}
.bt-ev-scope-mini{min-width:0}
.bt-ev-empty{padding:28px 16px}
.bt-ev-dialog-copy{margin:0 0 16px;font-size:13px;line-height:20px;color:var(--bt-ink-2)}
.bt-ev-dialog-actions{display:flex;justify-content:flex-end;gap:8px}
.bt-ev-kb-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding-top:4px}
.bt-ev-deep-toggle{display:inline-flex;align-items:center;gap:5px;font-size:12px;color:var(--bt-ink-2);cursor:pointer;white-space:nowrap}
.bt-ev-run-card{border-color:color-mix(in srgb,var(--bt-accent) 45%,var(--bt-line))}
.bt-ev-trace{display:flex;flex-direction:column;gap:4px;max-height:200px;overflow:auto;padding-top:6px;border-top:1px solid var(--bt-line)}
.bt-ev-trace-row{display:flex;flex-direction:column;gap:2px;font-size:12px}
.bt-ev-trace-row code{font-family:var(--bt-mono);font-size:11px;color:var(--bt-ink)}
@media (max-width:720px){
  .bt-ev-excl-add{grid-template-columns:1fr}
  .bt-ev-top{padding:10px 14px}
  .bt-ev-body{padding:14px 14px 28px}
}
`

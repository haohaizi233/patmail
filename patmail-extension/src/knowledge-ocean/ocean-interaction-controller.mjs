// Browser-safe single interaction state machine for Knowledge Ocean Phase 14.2.
// Priority: held > locked > hovered > idle. Zero Node built-ins, DOM, Vue, or Three.js.

import { deriveHighlight } from './ocean-domain-view.mjs'

export function createOceanInteractionController(initialBundle, options = {}) {
  const dragThresholdPx = Number(options.dragThresholdPx ?? 6)
  const holdThresholdMs = Number(options.holdThresholdMs ?? 240)
  let bundle = initialBundle
  let heldWorkflowId = null
  let lockedNodeId = null
  let hoveredId = null
  let activePointerId = null
  let searchQuery = ''
  let categoryFilter = ''
  let includeUnverified = false
  let reducedMotion = Boolean(options.reducedMotion)
  let expandedProof = null
  let expandedOobKeys = new Set()
  let expandedOutOfBudget = []
  let generationId = 1
  const layoutSolveCount = 0
  let maxHighlightLinks = options.maxHighlightLinks
  let notice = ''
  let camera = { yaw: 0, pitch: 0, zoom: 1, panX: 0, panY: 0 }
  const listeners = new Set()

  const emit = () => {
    const snap = getState()
    for (const fn of listeners) fn(snap)
  }

  const hasNode = id => {
    if (!id) return false
    return (bundle?.projection?.visibleNodes ?? []).some(n => n.id === id)
  }

  const getState = () => {
    const highlight = deriveHighlight(
      bundle.projection,
      { heldWorkflowId, lockedNodeId, hoveredId, includeUnverified },
      { maxHighlightLinks, includeUnverified },
    )
    return {
      bundle,
      generationId,
      heldWorkflowId,
      lockedNodeId,
      lockedAssetId: lockedNodeId, // Backward-compatible alias for Phase 14.1 preview callers
      hoveredId,
      activePointerId,
      searchQuery,
      categoryFilter,
      includeUnverified,
      showUnverified: includeUnverified,
      reducedMotion,
      expandedProof,
      expandedProofLinkId: expandedProof?.linkId ?? null,
      expandedOobKeys: [...expandedOobKeys],
      expandedOutOfBudget: [...expandedOutOfBudget],
      layoutSolveCount,
      notice,
      dragThresholdPx,
      holdThresholdMs,
      camera: { ...camera },
      highlight,
    }
  }

  const subscribe = fn => {
    listeners.add(fn)
    return () => listeners.delete(fn)
  }

  const nextGeneration = () => {
    generationId += 1
    return generationId
  }

  const isCurrentGeneration = gen => gen === generationId

  const setActivePointer = pointerId => {
    activePointerId = pointerId ?? null
  }

  const hover = nodeId => {
    const next = nodeId && hasNode(nodeId) ? nodeId : null
    if (hoveredId === next) return
    hoveredId = next
    emit()
  }

  const holdWorkflow = (workflowId, pointerId = null) => {
    if (!workflowId || !hasNode(workflowId)) return
    const node = bundle.projection.visibleNodes.find(n => n.id === workflowId)
    if (!node || node.kind !== 'workflow') return
    heldWorkflowId = workflowId
    if (pointerId !== null) activePointerId = pointerId
    notice = ''
    emit()
  }

  const releaseHold = (pointerId = null) => {
    if (pointerId !== null && activePointerId !== null && pointerId !== activePointerId) {
      return
    }
    if (!heldWorkflowId && activePointerId === null) return
    heldWorkflowId = null
    activePointerId = null
    emit()
  }

  const pinNode = nodeId => {
    if (!nodeId || !hasNode(nodeId)) return
    lockedNodeId = nodeId
    expandedProof = null
    notice = ''
    emit()
  }

  const unpin = () => {
    if (!lockedNodeId && !expandedProof) return
    lockedNodeId = null
    expandedProof = null
    notice = ''
    emit()
  }

  const clickNode = (nodeId, meta = {}) => {
    const dragDist = Number(meta.dragDistancePx ?? 0)
    if (dragDist > dragThresholdPx) return
    if (!nodeId || !hasNode(nodeId)) return
    heldWorkflowId = null
    activePointerId = null
    if (lockedNodeId === nodeId && !meta.forcePin) {
      lockedNodeId = null
      expandedProof = null
    } else {
      lockedNodeId = nodeId
      expandedProof = null
    }
    notice = ''
    emit()
  }

  const openProof = (linkId, workflowId) => {
    if (!linkId) {
      expandedProof = null
    } else {
      expandedProof = { linkId: String(linkId), workflowId: workflowId ? String(workflowId) : null }
    }
    emit()
  }

  const toggleProofLink = linkId => {
    if (!linkId) {
      expandedProof = null
    } else if (expandedProof?.linkId === linkId) {
      expandedProof = null
    } else {
      expandedProof = { linkId: String(linkId), workflowId: heldWorkflowId ?? lockedNodeId ?? null }
    }
    emit()
  }

  const toggleOobKey = key => {
    if (!key) return
    if (expandedOobKeys.has(key)) expandedOobKeys.delete(key)
    else expandedOobKeys.add(key)
    emit()
  }

  const recordExpandedPath = (gen, workflowId, targetAssetId, path) => {
    if (gen !== generationId || !path) return false
    const key = `${workflowId}|${targetAssetId}`
    expandedOobKeys.add(key)
    expandedOutOfBudget = expandedOutOfBudget.filter(
      item => !(item.workflowId === workflowId && item.targetAssetId === targetAssetId),
    )
    expandedOutOfBudget.push({ workflowId, targetAssetId, ...path })
    emit()
    return true
  }

  const escape = () => {
    if (heldWorkflowId) {
      heldWorkflowId = null
      activePointerId = null
      emit()
      return 'cleared-hold'
    }
    if (expandedProof) {
      expandedProof = null
      emit()
      return 'cleared-proof'
    }
    if (lockedNodeId) {
      lockedNodeId = null
      emit()
      return 'cleared-lock'
    }
    return 'noop'
  }

  const cancelTransient = reason => {
    if (!heldWorkflowId && activePointerId === null && !hoveredId) return
    heldWorkflowId = null
    activePointerId = null
    hoveredId = null
    if (reason) notice = ''
    emit()
  }

  const setSearchQuery = q => {
    searchQuery = String(q ?? '')
    emit()
  }

  const setCategoryFilter = catId => {
    categoryFilter = String(catId ?? '')
    emit()
  }

  const setIncludeUnverified = flag => {
    includeUnverified = Boolean(flag)
    emit()
  }

  const setShowUnverified = flag => {
    setIncludeUnverified(flag)
  }

  const setReducedMotion = flag => {
    reducedMotion = Boolean(flag)
    emit()
  }

  const setCamera = patch => {
    camera = {
      yaw: patch.yaw ?? camera.yaw,
      pitch: Math.max(-0.65, Math.min(1.05, patch.pitch ?? camera.pitch)),
      zoom: Math.max(0.35, Math.min(3.0, patch.zoom ?? camera.zoom)),
      panX: Math.max(-30, Math.min(30, patch.panX ?? camera.panX)),
      panY: Math.max(-20, Math.min(20, patch.panY ?? camera.panY)),
    }
    emit()
  }

  const resetCamera = () => {
    camera = { yaw: 0, pitch: 0, zoom: 1, panX: 0, panY: 0 }
    emit()
  }

  const loadBundle = (nextBundle, loadOpts = {}) => {
    const keepLock = loadOpts.keepLockIfPresent !== false
    generationId += 1
    bundle = nextBundle
    heldWorkflowId = null
    hoveredId = null
    activePointerId = null
    expandedProof = null
    expandedOobKeys = new Set()
    expandedOutOfBudget = []

    if (lockedNodeId) {
      if (keepLock && hasNode(lockedNodeId)) {
        notice = ''
      } else {
        lockedNodeId = null
        notice = '切换快照后原锁定目标已移除'
      }
    } else {
      notice = ''
    }
    if (loadOpts.maxHighlightLinks !== undefined) {
      maxHighlightLinks = loadOpts.maxHighlightLinks
    }
    emit()
    return generationId
  }

  const setNotice = message => {
    notice = String(message ?? '')
    emit()
  }

  return {
    getState,
    subscribe,
    nextGeneration,
    isCurrentGeneration,
    setActivePointer,
    hover,
    holdWorkflow,
    releaseHold,
    pinNode,
    unpin,
    clickNode,
    openProof,
    toggleProofLink,
    toggleOobKey,
    recordExpandedPath,
    escape,
    cancelTransient,
    setSearchQuery,
    setCategoryFilter,
    setIncludeUnverified,
    setShowUnverified,
    setReducedMotion,
    setCamera,
    resetCamera,
    loadBundle,
    setNotice,
  }
}

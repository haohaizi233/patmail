// Pure, browser-safe interaction state machine for Knowledge Ocean Phase 14.1 offline preview.
// Zero Node built-ins, DOM globals, timers, or layout mutation.

import { deriveHighlight } from '../ocean-projection.mjs'

const DRAG_CLICK_THRESHOLD_PX = 6

export function createPreviewController(initialBundle, options = {}) {
  let bundle = initialBundle
  let heldWorkflowId = null
  let lockedAssetId = null
  let hoveredId = null
  let expandedOutOfBudget = new Map() // `${wfId}|${assetId}` -> expansion result
  let expandedProofLinkId = null
  let showUnverified = false
  let reducedMotion = options.reducedMotion === true
  let searchQuery = ''
  let notice = null
  let generationId = 1
  const layoutSolveCount = 0
  const listeners = new Set()

  // Camera orbit offsets relative to OceanCameraRig pilot
  let cameraYaw = 0
  let cameraPitch = 0
  let cameraZoom = 1

  const computeHighlight = () =>
    deriveHighlight(
      bundle.projection,
      {
        heldWorkflowId,
        lockedAssetId,
        hoveredId,
      },
      { maxHighlightLinks: options.maxHighlightLinks },
    )

  const snapshotState = () => ({
    bundle,
    heldWorkflowId,
    lockedAssetId,
    hoveredId,
    expandedProofLinkId,
    expandedOutOfBudget: [...expandedOutOfBudget.values()],
    showUnverified,
    reducedMotion,
    searchQuery,
    notice,
    generationId,
    layoutSolveCount,
    camera: { yaw: cameraYaw, pitch: cameraPitch, zoom: cameraZoom },
    highlight: computeHighlight(),
  })

  const notify = () => {
    const s = snapshotState()
    for (const fn of listeners) {
      fn(s)
    }
  }

  return {
    getState: snapshotState,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    hover(nodeId) {
      const next = nodeId || null
      if (next === hoveredId) return
      hoveredId = next
      notify()
    },
    holdWorkflow(workflowId) {
      if (!workflowId) return
      const exists = bundle.projection.visibleNodes.some(n => n.id === workflowId)
      if (!exists) {
        notice = `未找到目标工作流：${workflowId}`
        notify()
        return
      }
      heldWorkflowId = workflowId
      notice = null
      notify()
    },
    releaseHold() {
      if (!heldWorkflowId) return
      heldWorkflowId = null
      notify()
    },
    clickNode(nodeId, meta = {}) {
      if ((meta.dragDistancePx ?? 0) > DRAG_CLICK_THRESHOLD_PX) {
        return false
      }
      if (!nodeId) {
        lockedAssetId = null
        expandedProofLinkId = null
        notify()
        return true
      }
      const exists = bundle.projection.visibleNodes.some(n => n.id === nodeId)
      if (!exists) {
        notice = `锁定目标不存在：${nodeId}`
        notify()
        return false
      }
      if (lockedAssetId === nodeId) {
        lockedAssetId = null
        expandedProofLinkId = null
      } else {
        lockedAssetId = nodeId
        expandedProofLinkId = null
      }
      notice = null
      notify()
      return true
    },
    toggleProofLink(linkId) {
      expandedProofLinkId = expandedProofLinkId === linkId ? null : linkId
      notify()
    },
    setShowUnverified(flag) {
      showUnverified = Boolean(flag)
      notify()
    },
    setSearchQuery(q) {
      searchQuery = String(q ?? '')
      notify()
    },
    setReducedMotion(flag) {
      reducedMotion = Boolean(flag)
      notify()
    },
    adjustCamera({ dYaw = 0, dPitch = 0, zoomFactor = 1 } = {}) {
      cameraYaw = Math.max(-1.2, Math.min(1.2, cameraYaw + dYaw))
      cameraPitch = Math.max(-0.55, Math.min(0.65, cameraPitch + dPitch))
      cameraZoom = Math.max(0.55, Math.min(2.2, cameraZoom * zoomFactor))
      notify()
    },
    resetCamera() {
      cameraYaw = 0
      cameraPitch = 0
      cameraZoom = 1
      notify()
    },
    escape() {
      if (heldWorkflowId) {
        heldWorkflowId = null
        notify()
        return 'cleared-hold'
      }
      if (expandedProofLinkId) {
        expandedProofLinkId = null
        notify()
        return 'cleared-proof'
      }
      if (lockedAssetId) {
        lockedAssetId = null
        notify()
        return 'cleared-lock'
      }
      return 'idle'
    },
    cancelTransient(reason = 'cancel') {
      const changed = Boolean(heldWorkflowId || hoveredId)
      heldWorkflowId = null
      hoveredId = null
      if (changed) {
        notice = `已取消临时操作（${reason}）`
        notify()
      }
    },
    nextGeneration() {
      generationId += 1
      return generationId
    },
    isCurrentGeneration(gen) {
      return gen === generationId
    },
    recordExpandedPath(gen, workflowId, targetAssetId, expansion) {
      if (gen !== generationId) return false
      if (!expansion || !expansion.found) return false
      expandedOutOfBudget.set(`${workflowId}|${targetAssetId}`, expansion)
      notice = `已按需展开范围外路径：${workflowId} → ${targetAssetId}`
      notify()
      return true
    },
    loadBundle(nextBundle, loadOpts = {}) {
      generationId += 1
      bundle = nextBundle
      heldWorkflowId = null
      hoveredId = null
      expandedProofLinkId = null
      expandedOutOfBudget = new Map()
      const keepLock = loadOpts.keepLockIfPresent !== false
      if (lockedAssetId && (!keepLock || !nextBundle.projection.visibleNodes.some(n => n.id === lockedAssetId))) {
        const missing = lockedAssetId
        lockedAssetId = null
        notice = keepLock ? `切换快照后原锁定目标已移除：${missing}` : null
      } else {
        notice = null
      }
      notify()
    },
  }
}

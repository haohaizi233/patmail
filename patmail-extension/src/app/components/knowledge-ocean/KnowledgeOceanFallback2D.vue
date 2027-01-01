<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { CompositionVisualOverlay } from '../../../knowledge-ocean/composition/types'
import { projectWorldToScreen } from '../../../knowledge-ocean/ocean-camera-math.mjs'
import type { OceanDomainView, OceanHighlightState } from '../../../knowledge-ocean/ocean-domain-view.mjs'
import type { OceanCameraState } from '../../../knowledge-ocean/ocean-interaction-controller.mjs'
import {
  placeCompositionStepMarkers,
  placeScreenLabels,
  type CompositionMarkerCandidate,
  type LabelCandidate,
  type LabelPlacementResult,
} from './rendering/label-placer'
import type {
  CompositionScreenBrokenLink,
  CompositionScreenLink,
  CompositionScreenProjection,
} from './rendering/explorer-engine'

const props = defineProps<{
  domainView: OceanDomainView
  highlight: OceanHighlightState
  camera: OceanCameraState
  searchMatchIds: readonly string[]
  includeUnverified: boolean
  runtimeOverlay?: {
    active: boolean
    currentNodeId: string | null
    observedNodeIds: readonly string[]
    observedLinkIds: readonly string[]
    failedNodeIds: readonly string[]
    recoveredNodeIds: readonly string[]
    unknownNodeIds: readonly string[]
  } | null
  compositionOverlay?: CompositionVisualOverlay | null
  reason?: string | null
  webglAvailable: boolean
}>()

const emit = defineEmits<{
  retry3d: []
  nodeClick: [nodeId: string, dragDist: number]
  nodeHover: [nodeId: string | null]
  cameraDelta: [patch: Partial<OceanCameraState>]
  labelsUpdated: [result: LabelPlacementResult]
  compositionProjectionUpdated: [proj: CompositionScreenProjection]
}>()

const stageRef = ref<HTMLElement | null>(null)
const canvasRef = ref<HTMLCanvasElement | null>(null)
let resizeObserver: ResizeObserver | null = null
let screenPoints: Array<{ nodeId: string; x: number; y: number; r: number }> = []
let width = 800
let height = 560
let dragStart: { x: number; y: number; yaw: number; pitch: number; panX: number; panY: number; isPan: boolean } | null = null
let dragDist = 0

const KIND_COLOR: Record<string, string> = {
  workflow: '#818cf8',
  parser: '#2dd4bf',
  rule: '#f59e0b',
  externalPackage: '#f472b6',
  httpOperation: '#38bdf8',
  capability: '#34d399',
  metric: '#fbbf24',
  system: '#94a3b8',
  module: '#64748b',
}

function orbitCamera() {
  const base = props.domainView.layout.cameraPilot
  const look = [base.lookAt[0] + props.camera.panX, base.lookAt[1] + props.camera.panY, base.lookAt[2]] as [number, number, number]
  const dx = base.position[0] - base.lookAt[0]
  const dy = base.position[1] - base.lookAt[1]
  const dz = base.position[2] - base.lookAt[2]
  const baseDist = Math.hypot(dx, dy, dz)
  const dist = baseDist / Math.max(0.35, Math.min(3.0, props.camera.zoom))
  const yaw = Math.atan2(dx, dz) + props.camera.yaw
  const pitch = Math.max(-0.55, Math.min(0.95, Math.asin(dy / Math.max(0.001, baseDist)) + props.camera.pitch))
  return {
    ...base,
    lookAt: look,
    position: [
      look[0] + Math.sin(yaw) * Math.cos(pitch) * dist,
      Math.max(base.oceanSurfaceY + 0.6, look[1] + Math.sin(pitch) * dist),
      look[2] + Math.cos(yaw) * Math.cos(pitch) * dist,
    ] as [number, number, number],
  }
}

function draw(): void {
  const canvas = canvasRef.value
  if (!canvas) return
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const dpr = Math.min(2, window.devicePixelRatio || 1)
  const w = Math.max(240, Math.floor(width))
  const h = Math.max(200, Math.floor(height))
  if (canvas.width !== Math.floor(w * dpr) || canvas.height !== Math.floor(h * dpr)) {
    canvas.width = Math.floor(w * dpr)
    canvas.height = Math.floor(h * dpr)
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, w, h)

  const cam = orbitCamera()
  const activeNodes = new Set(props.highlight.activeNodeIds)
  const searchSet = new Set(props.searchMatchIds)
  const isFocused = props.highlight.mode !== 'idle'
  const posById = new Map<string, { x: number; y: number; depth: number; r: number }>()

  // Horizon ocean grid
  ctx.strokeStyle = 'rgba(71, 108, 179, 0.18)'
  ctx.lineWidth = 1
  for (let z = -18; z <= -2; z += 4) {
    const a = projectWorldToScreen([-16, cam.oceanSurfaceY, z], w, h, cam)
    const b = projectWorldToScreen([16, cam.oceanSurfaceY, z], w, h, cam)
    ctx.beginPath()
    ctx.moveTo(a.x, a.y)
    ctx.lineTo(b.x, b.y)
    ctx.stroke()
  }

  for (const p of props.domainView.layout.placements) {
    const sp = projectWorldToScreen(p.position, w, h, cam)
    if (!sp.inFrustum) continue
    posById.set(p.nodeId, { x: sp.x, y: sp.y, depth: sp.depth, r: Math.max(4, Math.min(18, p.radius * 22)) })
  }

  // Directed beams
  const replay = props.runtimeOverlay?.active ? props.runtimeOverlay : null
  const obsLinks = replay ? new Set(replay.observedLinkIds) : null
  const failNodes = replay ? new Set(replay.failedNodeIds) : null
  const recNodes = replay ? new Set(replay.recoveredNodeIds) : null
  const unkNodes = replay ? new Set(replay.unknownNodeIds) : null
  const obsNodes = replay ? new Set(replay.observedNodeIds) : null

  const links = isFocused
    ? props.highlight.highlightedLinks
    : props.domainView.projection.displayLinks.slice(0, 40)
  for (const link of links) {
    const a = posById.get(link.source)
    const b = posById.get(link.target)
    if (!a || !b) continue
    const isCond = 'isConditional' in link ? link.isConditional : link.resolution === 'conditional'
    const isMeas = 'isMeasurement' in link ? link.isMeasurement : link.relation === 'measurement'
    const isObs = Boolean(obsLinks?.has(link.id))
    const isFail = Boolean(isObs && (failNodes?.has(link.source) || failNodes?.has(link.target)))
    const isUnk = Boolean(isObs && (unkNodes?.has(link.source) || unkNodes?.has(link.target)))
    ctx.save()
    ctx.strokeStyle = isFail
      ? 'rgba(248, 113, 113, 0.95)'
      : isUnk
        ? 'rgba(251, 191, 36, 0.9)'
        : isObs
          ? 'rgba(52, 211, 153, 0.92)'
          : replay
            ? 'rgba(96, 165, 250, 0.14)'
            : isMeas
              ? 'rgba(251, 191, 36, 0.72)'
              : isCond
                ? 'rgba(245, 158, 11, 0.9)'
                : isFocused
                  ? 'rgba(56, 189, 248, 0.85)'
                  : 'rgba(96, 165, 250, 0.18)'
    ctx.lineWidth = isObs ? 2.4 : isFocused ? (isCond ? 2.2 : 1.8) : 1
    if (isUnk) ctx.setLineDash([4, 4])
    else if (!isObs && isCond) ctx.setLineDash([6, 4])
    else if (!isObs && isMeas) ctx.setLineDash([2, 4])
    ctx.beginPath()
    ctx.moveTo(a.x, a.y)
    ctx.quadraticCurveTo((a.x + b.x) / 2, (a.y + b.y) / 2 - 18, b.x, b.y)
    ctx.stroke()
    ctx.restore()
  }

  // Subdued engineering membership layer
  if (props.domainView.manifest?.view === 'engineering') {
    const allMem = props.domainView.projection.membershipLinks ?? []
    const memToDraw = isFocused
      ? allMem.filter(m => activeNodes.has(m.source) || activeNodes.has(m.target)).slice(0, 120)
      : allMem.slice(0, 80)
    if (memToDraw.length > 0) {
      ctx.save()
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.18)'
      ctx.lineWidth = 0.8
      for (const m of memToDraw) {
        const a = posById.get(m.source)
        const b = posById.get(m.target)
        if (!a || !b) continue
        ctx.beginPath()
        ctx.moveTo(a.x, a.y)
        ctx.lineTo(b.x, b.y)
        ctx.stroke()
      }
      ctx.restore()
    }
  }

  // Optional unverified dashed links
  if (props.includeUnverified) {
    ctx.save()
    ctx.strokeStyle = 'rgba(232, 121, 249, 0.5)'
    ctx.setLineDash([4, 4])
    ctx.lineWidth = 1
    for (const u of (props.domainView.projection.unverifiedLinks ?? []).slice(0, 60)) {
      const a = posById.get(u.source)
      const b = posById.get(u.target)
      if (!a || !b) continue
      ctx.beginPath()
      ctx.moveTo(a.x, a.y)
      ctx.lineTo(b.x, b.y)
      ctx.stroke()
    }
    ctx.restore()
  }

  // Nodes sorted back-to-front
  const nextPoints: Array<{ nodeId: string; x: number; y: number; r: number }> = []
  const labelCandidates: LabelCandidate[] = []
  const entries = [...posById.entries()].sort((a, b) => b[1].depth - a[1].depth)
  const compActive = Boolean(props.compositionOverlay?.active)
  const compHighlightNodes = compActive
    ? new Set(props.compositionOverlay!.steps.filter(s => s.isHighlighted).map(s => s.graphNodeId))
    : null

  for (const [nodeId, sp] of entries) {
    const node = props.domainView.nodeById.get(nodeId)
    if (!node) continue
    const isFocus = nodeId === props.highlight.focusId || replay?.currentNodeId === nodeId
    const isFail = Boolean(failNodes?.has(nodeId))
    const isUnk = Boolean(unkNodes?.has(nodeId))
    const isRec = Boolean(!isFail && !isUnk && recNodes?.has(nodeId))
    const isObs = Boolean(obsNodes?.has(nodeId))
    const isActive = compActive
      ? Boolean(compHighlightNodes?.has(nodeId))
      : !isFocused || activeNodes.has(nodeId) || searchSet.has(nodeId) || isObs
    const r = node.kind === 'workflow' ? (isFocus ? 13 : 9) : isFocus || isFail ? 9 : 5
    ctx.save()
    ctx.globalAlpha = isActive ? 1 : compActive ? 0.18 : 0.24
    ctx.fillStyle = isFail ? '#f87171' : isUnk ? '#fbbf24' : isFocus ? '#ffffff' : isObs ? '#34d399' : KIND_COLOR[node.kind] ?? '#7dd3fc'
    ctx.beginPath()
    ctx.arc(sp.x, sp.y, r, 0, Math.PI * 2)
    ctx.fill()
    if (node.kind === 'workflow' || isFocus || isFail || isUnk) {
      if (isUnk) ctx.setLineDash([3, 3])
      ctx.strokeStyle = isFail ? '#fee2e2' : isUnk ? '#fef08a' : isFocus ? '#38bdf8' : 'rgba(255,255,255,0.65)'
      ctx.lineWidth = isFocus || isFail ? 2.5 : 1.2
      ctx.stroke()
    }
    ctx.restore()
    nextPoints.push({ nodeId, x: sp.x, y: sp.y, r: Math.max(10, r + 4) })

    if (node.kind === 'workflow' || isFocus || activeNodes.has(nodeId) || searchSet.has(nodeId) || isObs) {
      const suffix = isFail ? ' ✕失败' : isUnk ? ' ?待核验' : isRec ? ' ✓重试恢复' : ''
      labelCandidates.push({
        nodeId: node.id,
        text: `${node.label}${suffix}`,
        disambiguatedText: `${props.domainView.getNodeDisplayLabel(node)}${suffix}`,
        x: sp.x,
        y: sp.y - r - 4,
        depth: sp.depth,
        priority: isFail ? 1000 : props.domainView.placementById.get(nodeId)?.priority ?? 50,
        kind: node.kind,
        isFocus,
        isLocked: props.highlight.mode === 'locked' && isFocus,
        isPathEndpoint: activeNodes.has(nodeId) || isObs,
        isSearchMatch: searchSet.has(nodeId),
        categoryId: node.categoryId,
      })
    }
  }
  // Composition preview overlay (shared DOM marker layer avoids canvas/label overlap)
  const comp = props.compositionOverlay?.active ? props.compositionOverlay : null
  const canvasTopOffset = 42
  let reservedBoxes: Array<{ x1: number; y1: number; x2: number; y2: number }> = []
  if (comp) {
    const markerCandidates: CompositionMarkerCandidate[] = []
    const screenByStepId = new Map<string, { x: number; y: number }>()
    for (const s of comp.steps) {
      if (!s.worldPosition) continue
      const sp = projectWorldToScreen(s.worldPosition, w, h, cam)
      if (!sp.inFrustum) continue
      screenByStepId.set(s.stepId, { x: sp.x, y: sp.y })
      // Draw subtle anchor ring on canvas; interactive numbered badge lives in shared DOM layer
      ctx.save()
      ctx.globalAlpha = s.isHighlighted ? 0.92 : 0.26
      ctx.strokeStyle = s.status === 'error' || s.status === 'blocked' ? '#f87171' : s.status === 'review' ? '#fbbf24' : '#34d399'
      ctx.lineWidth = s.isHeld || s.isSelected ? 3 : 2
      ctx.beginPath()
      ctx.arc(sp.x, sp.y, 10, 0, Math.PI * 2)
      ctx.stroke()
      ctx.restore()
      markerCandidates.push({
        stepId: s.stepId,
        order: s.order,
        title: s.title,
        status: s.status,
        anchorX: sp.x,
        anchorY: sp.y + canvasTopOffset,
        depth: sp.depth,
        isSelected: s.isSelected,
        isHeld: s.isHeld,
        isHighlighted: s.isHighlighted,
      })
    }
    const placedMarkers = placeCompositionStepMarkers(markerCandidates, {
      width: w,
      height: h + canvasTopOffset,
      padding: 14,
      safeTop: canvasTopOffset + 12,
      safeBottom: 118,
    })
    reservedBoxes = placedMarkers.map(m => m.box)

    const screenLinks: CompositionScreenLink[] = []
    for (const l of comp.links) {
      const a = screenByStepId.get(l.fromStepId)
      const b = screenByStepId.get(l.toStepId)
      if (!a || !b) continue
      const col = l.compatibility === 'mismatch' ? '#f87171' : l.review === 'needs_review' ? '#fbbf24' : '#34d399'
      screenLinks.push({
        id: l.id,
        fromStepId: l.fromStepId,
        toStepId: l.toStepId,
        x1: Math.round(a.x),
        y1: Math.round(a.y + canvasTopOffset),
        cx: Math.round((a.x + b.x) / 2),
        cy: Math.round((a.y + b.y) / 2 - 26 + canvasTopOffset),
        x2: Math.round(b.x),
        y2: Math.round(b.y + canvasTopOffset),
        color: col,
        dashed: l.compatibility !== 'match' || l.review === 'needs_review',
        isPreview: false,
        isHighlighted: l.isHighlighted,
        label: l.label,
      })
    }
    if (comp.previewLink && comp.previewLink.fromPosition && comp.previewLink.toPosition) {
      const pl = comp.previewLink
      const a = projectWorldToScreen(pl.fromPosition!, w, h, cam)
      const b = projectWorldToScreen(pl.toPosition!, w, h, cam)
      if (a.inFrustum || b.inFrustum) {
        screenLinks.push({
          id: pl.id,
          fromStepId: pl.fromStepId,
          toStepId: pl.toStepId,
          x1: Math.round(a.x),
          y1: Math.round(a.y + canvasTopOffset),
          cx: Math.round((a.x + b.x) / 2),
          cy: Math.round((a.y + b.y) / 2 - 26 + canvasTopOffset),
          x2: Math.round(b.x),
          y2: Math.round(b.y + canvasTopOffset),
          color: pl.compatibility === 'mismatch' ? '#f87171' : '#7dd3fc',
          dashed: true,
          isPreview: true,
          isHighlighted: true,
          label: pl.label,
        })
      }
    }
    const screenBroken: CompositionScreenBrokenLink[] = []
    for (const bl of comp.brokenLinks ?? []) {
      const pt = screenByStepId.get(bl.toStepId)
      if (!pt) continue
      screenBroken.push({
        id: bl.id,
        toStepId: bl.toStepId,
        x: Math.round(pt.x),
        y: Math.round(pt.y + canvasTopOffset),
        label: bl.label,
      })
    }
    emit('compositionProjectionUpdated', {
      markers: placedMarkers,
      links: screenLinks,
      brokenLinks: screenBroken,
    })
  } else {
    emit('compositionProjectionUpdated', { markers: [], links: [], brokenLinks: [] })
  }

  screenPoints = nextPoints
  emit(
    'labelsUpdated',
    placeScreenLabels(labelCandidates, {
      width: w,
      height: h,
      padding: 12,
      safeTop: canvasTopOffset + 6,
      safeBottom: comp ? 118 : 12,
      maxLabels: w >= 1600 ? 44 : 28,
      reservedBoxes: reservedBoxes.map(b => ({
        x1: b.x1,
        y1: b.y1 - canvasTopOffset,
        x2: b.x2,
        y2: b.y2 - canvasTopOffset,
      })),
    }),
  )
}

function hitTest(clientX: number, clientY: number): string | null {
  const canvas = canvasRef.value
  if (!canvas) return null
  const rect = canvas.getBoundingClientRect()
  const x = clientX - rect.left
  const y = clientY - rect.top
  for (let i = screenPoints.length - 1; i >= 0; i -= 1) {
    const p = screenPoints[i]
    if (Math.hypot(x - p.x, y - p.y) <= p.r) return p.nodeId
  }
  return null
}

function onPointerDown(ev: PointerEvent): void {
  dragStart = {
    x: ev.clientX,
    y: ev.clientY,
    yaw: props.camera.yaw,
    pitch: props.camera.pitch,
    panX: props.camera.panX,
    panY: props.camera.panY,
    isPan: ev.shiftKey || ev.button === 2,
  }
  dragDist = 0
}

function onPointerMove(ev: PointerEvent): void {
  if (dragStart) {
    const dx = ev.clientX - dragStart.x
    const dy = ev.clientY - dragStart.y
    dragDist = Math.hypot(dx, dy)
    if (dragDist > 4) {
      if (dragStart.isPan) {
        emit('cameraDelta', { panX: dragStart.panX - dx * 0.025, panY: dragStart.panY + dy * 0.025 })
      } else {
        emit('cameraDelta', { yaw: dragStart.yaw - dx * 0.006, pitch: dragStart.pitch + dy * 0.005 })
      }
    }
    return
  }
  emit('nodeHover', hitTest(ev.clientX, ev.clientY))
}

function onPointerUp(ev: PointerEvent): void {
  const dist = dragDist
  dragStart = null
  dragDist = 0
  const hit = hitTest(ev.clientX, ev.clientY)
  if (hit && dist <= 6) {
    emit('nodeClick', hit, dist)
  }
}

function onWheel(ev: WheelEvent): void {
  ev.preventDefault()
  const factor = ev.deltaY < 0 ? 1.1 : 0.91
  emit('cameraDelta', { zoom: props.camera.zoom * factor })
}

onMounted(() => {
  if (stageRef.value) {
    width = stageRef.value.clientWidth || 800
    height = stageRef.value.clientHeight || 560
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        if (!stageRef.value) return
        width = stageRef.value.clientWidth || 800
        height = stageRef.value.clientHeight || 560
        draw()
      })
      resizeObserver.observe(stageRef.value)
    }
  }
  draw()
})

onBeforeUnmount(() => {
  resizeObserver?.disconnect()
  resizeObserver = null
})

watch(() => [props.domainView, props.highlight, props.camera, props.searchMatchIds, props.includeUnverified, props.runtimeOverlay, props.compositionOverlay], draw, { deep: true })
</script>

<template>
  <div ref="stageRef" class="ko-fallback2d-stage" data-testid="ko-fallback-2d">
    <div class="ko-fallback-banner" role="status">
      <span>
        已切换到 Canvas 2D 兼容视图（{{ reason || 'WebGL 不可用或已手动选择' }}），检索、锁定与证据链完全可用。
      </span>
      <button
        v-if="webglAvailable"
        type="button"
        class="ko-btn ko-btn-sm"
        data-testid="ko-retry-3d"
        @click="emit('retry3d')"
      >重试 3D 渲染</button>
    </div>
    <canvas
      ref="canvasRef"
      class="ko-fallback2d-canvas"
      aria-label="知识海洋二维兼容视图"
      @pointerdown="onPointerDown"
      @pointermove="onPointerMove"
      @pointerup="onPointerUp"
      @pointercancel="dragStart = null"
      @contextmenu.prevent
      @wheel="onWheel"
    />
  </div>
</template>

import { onBeforeUnmount, ref, type Ref } from 'vue'
import { buildAnchorMove } from '../../workflow/drag/anchor'
import {
  buildLayoutSlots,
  computeProjectedOrder,
  computeVisualTransforms,
  resolveInsertionSlot,
} from '../../workflow/drag/collision'
import type {
  AnchorMoveOp,
  ContainerBounds,
  DragPhase,
  Point2D,
  RectBox,
  SlotGeometry,
  VisualTransformMap,
} from '../../workflow/drag/types'

export interface UseRealtimeGridDragOptions {
  groupId: string
  container: Ref<HTMLElement | null>
  getOrder: () => string[]
  isEnabled: () => boolean
  onCommit: (movedId: string, projectedOrder: string[], anchor: AnchorMoveOp | null) => void
  onCancel?: () => void
  scrollSelector?: string
}

const ACTIVATION_DISTANCE_SQ = 25 // 5px threshold
const EDGE_SCROLL_ZONE = 64
const MAX_SCROLL_SPEED = 18
const SETTLE_DURATION_MS = 240

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true
}

export function useRealtimeGridDrag(options: UseRealtimeGridDragOptions) {
  const phase = ref<DragPhase>('idle')
  const activeId = ref('')
  const initialOrder = ref<string[]>([])
  const projectedOrder = ref<string[]>([])
  const targetSlotIndex = ref(0)
  const visualTransforms = ref<VisualTransformMap>({})
  const overlayStyle = ref<Record<string, string>>({})
  const liveAnnouncement = ref('')

  let armedPointerId: number | null = null
  let armedHandle: HTMLElement | null = null
  let startPoint: Point2D = { x: 0, y: 0 }
  let lastPoint: Point2D = { x: 0, y: 0 }
  let latestPoint: Point2D = { x: 0, y: 0 }
  let pointerOffset: Point2D = { x: 0, y: 0 }
  let initialIndex = 0
  let layoutSlots: SlotGeometry[] = []
  let containerBounds: ContainerBounds | null = null
  let overlaySize: { width: number; height: number } = { width: 0, height: 0 }
  let slotsDirty = false
  let rafId = 0
  let scrollRafId = 0
  let settleTimer: ReturnType<typeof setTimeout> | null = null
  let resizeObserver: ResizeObserver | null = null
  let scrollContainer: HTMLElement | null = null
  let keyboardActiveId = ''

  /**
   * Measure natural (untransformed) slot geometry from .wfc-drag-slot nodes.
   * Subtracting any active visualTransform guarantees mid-animation rects never
   * corrupt collision geometry.
   */
  function measureSlots(): void {
    const root = options.container.value
    if (!root) return
    const order = initialOrder.value
    const rects: RectBox[] = []
    for (const id of order) {
      const el = root.querySelector<HTMLElement>(`[data-drag-id="${CSS.escape(id)}"]`)
      if (!el) {
        rects.push({ left: 0, top: 0, width: 0, height: 0 })
        continue
      }
      const r = el.getBoundingClientRect()
      const t = visualTransforms.value[id]
      rects.push({
        left: r.left - (t?.dx ?? 0),
        top: r.top - (t?.dy ?? 0),
        width: r.width,
        height: r.height,
      })
    }
    layoutSlots = buildLayoutSlots(rects)
    const gridEl = root.querySelector<HTMLElement>('.ocean-grid') ?? root
    const cr = gridEl.getBoundingClientRect()
    containerBounds = { left: cr.left, top: cr.top, width: cr.width, height: cr.height }
    slotsDirty = false
  }

  function invalidateSlots(): void {
    slotsDirty = true
  }

  function setOverlayPosition(x: number, y: number, animate: boolean): void {
    const duration = animate && !prefersReducedMotion() ? `${SETTLE_DURATION_MS}ms` : '0ms'
    overlayStyle.value = {
      width: `${Math.round(overlaySize.width)}px`,
      height: `${Math.round(overlaySize.height)}px`,
      transform: `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`,
      transition: animate ? `transform ${duration} cubic-bezier(.2, .75, .2, 1)` : 'none',
    }
  }

  function applyCollisionProjection(): void {
    if (slotsDirty) measureSlots()
    const overlayBox: RectBox = {
      left: latestPoint.x - pointerOffset.x,
      top: latestPoint.y - pointerOffset.y,
      width: overlaySize.width,
      height: overlaySize.height,
    }
    const resolution = resolveInsertionSlot(
      layoutSlots,
      targetSlotIndex.value,
      latestPoint,
      overlayBox,
      lastPoint,
      containerBounds
    )
    lastPoint = { ...latestPoint }
    if (resolution.changed) {
      targetSlotIndex.value = resolution.targetSlotIndex
      const nextProjected = computeProjectedOrder(initialOrder.value, activeId.value, resolution.targetSlotIndex)
      projectedOrder.value = nextProjected
      visualTransforms.value = computeVisualTransforms(
        initialOrder.value,
        nextProjected,
        activeId.value,
        layoutSlots
      )
      liveAnnouncement.value = `已移动至第 ${resolution.targetSlotIndex + 1} 位`
    }
  }

  function stepAutoScroll(): void {
    scrollRafId = 0
    if (phase.value !== 'dragging' || !scrollContainer) return
    const bounds = scrollContainer.getBoundingClientRect()
    let delta = 0
    if (latestPoint.y < bounds.top + EDGE_SCROLL_ZONE) {
      const progress = Math.min(1, (bounds.top + EDGE_SCROLL_ZONE - latestPoint.y) / EDGE_SCROLL_ZONE)
      delta = -Math.ceil(MAX_SCROLL_SPEED * progress * progress)
    } else if (latestPoint.y > bounds.bottom - EDGE_SCROLL_ZONE) {
      const progress = Math.min(1, (latestPoint.y - (bounds.bottom - EDGE_SCROLL_ZONE)) / EDGE_SCROLL_ZONE)
      delta = Math.ceil(MAX_SCROLL_SPEED * progress * progress)
    }
    if (delta !== 0) {
      scrollContainer.scrollTop += delta
      slotsDirty = true
      scheduleFrame()
      scrollRafId = requestAnimationFrame(stepAutoScroll)
    }
  }

  function processFrame(): void {
    rafId = 0
    if (phase.value !== 'dragging') return
    if (slotsDirty) measureSlots()
    setOverlayPosition(latestPoint.x - pointerOffset.x, latestPoint.y - pointerOffset.y, false)
    applyCollisionProjection()
    if (!scrollRafId && scrollContainer) {
      const bounds = scrollContainer.getBoundingClientRect()
      if (latestPoint.y < bounds.top + EDGE_SCROLL_ZONE || latestPoint.y > bounds.bottom - EDGE_SCROLL_ZONE) {
        scrollRafId = requestAnimationFrame(stepAutoScroll)
      }
    }
  }

  function scheduleFrame(): void {
    if (!rafId) rafId = requestAnimationFrame(processFrame)
  }

  function cleanupListeners(): void {
    if (rafId) {
      cancelAnimationFrame(rafId)
      rafId = 0
    }
    if (scrollRafId) {
      cancelAnimationFrame(scrollRafId)
      scrollRafId = 0
    }
    if (armedHandle && armedPointerId !== null) {
      try {
        if (armedHandle.hasPointerCapture(armedPointerId)) armedHandle.releasePointerCapture(armedPointerId)
      } catch {
        /* ignore */
      }
    }
    window.removeEventListener('pointermove', onWindowPointerMove)
    window.removeEventListener('pointerup', onWindowPointerUp)
    window.removeEventListener('pointercancel', onWindowCancel)
    window.removeEventListener('lostpointercapture', onWindowCancel)
    window.removeEventListener('blur', onWindowCancel)
    window.removeEventListener('keydown', onWindowKeyDown)
    window.removeEventListener('resize', invalidateSlots)
    scrollContainer?.removeEventListener('scroll', invalidateSlots)
    resizeObserver?.disconnect()
    resizeObserver = null
    armedHandle = null
    armedPointerId = null
  }

  function clearSettleTimer(): void {
    if (settleTimer !== null) {
      clearTimeout(settleTimer)
      settleTimer = null
    }
  }

  function forceReset(): void {
    clearSettleTimer()
    cleanupListeners()
    phase.value = 'idle'
    activeId.value = ''
    initialOrder.value = []
    projectedOrder.value = []
    visualTransforms.value = {}
    overlayStyle.value = {}
    layoutSlots = []
    containerBounds = null
    keyboardActiveId = ''
  }

  function cancelDrag(): void {
    if (phase.value === 'idle' || phase.value === 'cancelled') return
    if (phase.value === 'armed') {
      forceReset()
      return
    }
    cleanupListeners()
    clearSettleTimer()
    phase.value = 'cancelled'
    targetSlotIndex.value = initialIndex
    projectedOrder.value = [...initialOrder.value]
    visualTransforms.value = {}
    const originSlot = layoutSlots[initialIndex]
    if (originSlot) {
      setOverlayPosition(originSlot.left, originSlot.top, true)
    }
    liveAnnouncement.value = '已取消拖动排序'
    const delay = prefersReducedMotion() ? 0 : SETTLE_DURATION_MS
    settleTimer = setTimeout(() => {
      forceReset()
      options.onCancel?.()
    }, delay)
  }

  function finishDrag(): void {
    if (phase.value === 'armed') {
      forceReset()
      return
    }
    if (phase.value !== 'dragging') return
    cleanupListeners()
    clearSettleTimer()

    // Finalize collision with latest pointer coordinates before entering settling.
    applyCollisionProjection()
    phase.value = 'settling'

    const moved = activeId.value
    const finalOrder = [...projectedOrder.value]
    const anchor = buildAnchorMove(options.groupId, finalOrder, moved)
    const changed = finalOrder.join(',') !== initialOrder.value.join(',')
    const destinationSlot = layoutSlots[targetSlotIndex.value] ?? layoutSlots[initialIndex]
    if (destinationSlot) {
      setOverlayPosition(destinationSlot.left, destinationSlot.top, true)
    }

    const delay = prefersReducedMotion() ? 0 : SETTLE_DURATION_MS
    settleTimer = setTimeout(() => {
      forceReset()
      if (changed) {
        options.onCommit(moved, finalOrder, anchor)
        liveAnnouncement.value = '已更新排序'
      }
    }, delay)
  }

  function startDragging(pointer: Point2D): void {
    const root = options.container.value
    const itemEl = root?.querySelector<HTMLElement>(`[data-drag-id="${CSS.escape(activeId.value)}"]`)
    const order = options.getOrder()
    if (!root || !itemEl || !order.includes(activeId.value)) {
      forceReset()
      return
    }
    const r = itemEl.getBoundingClientRect()
    overlaySize = { width: r.width, height: r.height }
    pointerOffset = { x: startPoint.x - r.left, y: startPoint.y - r.top }
    initialOrder.value = [...order]
    projectedOrder.value = [...order]
    initialIndex = order.indexOf(activeId.value)
    targetSlotIndex.value = initialIndex
    visualTransforms.value = {}
    measureSlots()

    scrollContainer = document.querySelector<HTMLElement>(options.scrollSelector ?? '.workspace')
    scrollContainer?.addEventListener('scroll', invalidateSlots, { passive: true })
    window.addEventListener('resize', invalidateSlots, { passive: true })
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(invalidateSlots)
      resizeObserver.observe(root)
    }

    phase.value = 'dragging'
    lastPoint = { ...pointer }
    latestPoint = { ...pointer }
    setOverlayPosition(pointer.x - pointerOffset.x, pointer.y - pointerOffset.y, false)
    liveAnnouncement.value = '开始拖动排序'
  }

  function onWindowPointerMove(event: PointerEvent): void {
    if (armedPointerId !== null && event.pointerId !== armedPointerId) return
    latestPoint = { x: event.clientX, y: event.clientY }
    if (phase.value === 'armed') {
      const dx = latestPoint.x - startPoint.x
      const dy = latestPoint.y - startPoint.y
      if (dx * dx + dy * dy >= ACTIVATION_DISTANCE_SQ) {
        startDragging(latestPoint)
      }
      return
    }
    if (phase.value === 'dragging') {
      scheduleFrame()
    }
  }

  function onWindowPointerUp(event: PointerEvent): void {
    if (armedPointerId !== null && event.pointerId !== armedPointerId) return
    latestPoint = { x: event.clientX, y: event.clientY }
    finishDrag()
  }

  function onWindowCancel(): void {
    cancelDrag()
  }

  function onWindowKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      event.preventDefault()
      cancelDrag()
    }
  }

  function onHandlePointerDown(event: PointerEvent, id: string): void {
    if (!options.isEnabled() || event.button !== 0 || phase.value !== 'idle') return
    event.preventDefault()
    event.stopPropagation()
    const handle = event.currentTarget as HTMLElement | null
    armedHandle = handle
    armedPointerId = event.pointerId
    activeId.value = id
    phase.value = 'armed'
    startPoint = { x: event.clientX, y: event.clientY }
    latestPoint = { ...startPoint }
    lastPoint = { ...startPoint }
    try {
      handle?.setPointerCapture(event.pointerId)
    } catch {
      /* synthetic test events may not support pointer capture */
    }
    window.addEventListener('pointermove', onWindowPointerMove)
    window.addEventListener('pointerup', onWindowPointerUp)
    window.addEventListener('pointercancel', onWindowCancel)
    window.addEventListener('lostpointercapture', onWindowCancel)
    window.addEventListener('blur', onWindowCancel)
    window.addEventListener('keydown', onWindowKeyDown)
  }

  function onHandleKeyDown(event: KeyboardEvent, id: string): void {
    if (!options.isEnabled()) return
    if (event.key === ' ' || event.key === 'Enter') {
      event.preventDefault()
      if (!keyboardActiveId) {
        keyboardActiveId = id
        initialOrder.value = [...options.getOrder()]
        projectedOrder.value = [...initialOrder.value]
        activeId.value = id
        liveAnnouncement.value = '已选中排序项，使用方向键移动，回车或空格确认'
      } else {
        const finalOrder = [...projectedOrder.value]
        const anchor = buildAnchorMove(options.groupId, finalOrder, keyboardActiveId)
        if (finalOrder.join(',') !== initialOrder.value.join(',')) {
          options.onCommit(keyboardActiveId, finalOrder, anchor)
        }
        keyboardActiveId = ''
        activeId.value = ''
        liveAnnouncement.value = '已确认排序'
      }
      return
    }
    if (!keyboardActiveId) return
    if (event.key === 'Escape') {
      event.preventDefault()
      projectedOrder.value = [...initialOrder.value]
      keyboardActiveId = ''
      activeId.value = ''
      liveAnnouncement.value = '已取消键盘排序'
      return
    }
    const delta = event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : 0
    if (!delta) return
    event.preventDefault()
    const cur = projectedOrder.value
    const idx = cur.indexOf(keyboardActiveId)
    const targetIdx = Math.max(0, Math.min(cur.length - 1, idx + delta))
    if (idx >= 0 && targetIdx !== idx) {
      const next = cur.filter(item => item !== keyboardActiveId)
      next.splice(targetIdx, 0, keyboardActiveId)
      projectedOrder.value = next
      liveAnnouncement.value = `已移动至第 ${targetIdx + 1} 位`
    }
  }

  function slotStyle(id: string): Record<string, string> | undefined {
    if (phase.value !== 'dragging' && phase.value !== 'settling' && phase.value !== 'cancelled') {
      return undefined
    }
    const t = visualTransforms.value[id]
    if (!t) return { transform: 'translate3d(0px, 0px, 0)' }
    return { transform: `translate3d(${t.dx}px, ${t.dy}px, 0)` }
  }

  function displayOrder(sourceOrder: readonly string[]): string[] {
    if (keyboardActiveId && projectedOrder.value.length) {
      return projectedOrder.value
    }
    if (phase.value === 'dragging' || phase.value === 'settling' || phase.value === 'cancelled') {
      return projectedOrder.value.length ? projectedOrder.value : [...sourceOrder]
    }
    return [...sourceOrder]
  }

  onBeforeUnmount(forceReset)

  return {
    phase,
    activeId,
    projectedOrder,
    targetSlotIndex,
    visualTransforms,
    overlayStyle,
    liveAnnouncement,
    slotStyle,
    onHandlePointerDown,
    onHandleKeyDown,
    displayOrder,
    cancelDrag: forceReset,
  }
}

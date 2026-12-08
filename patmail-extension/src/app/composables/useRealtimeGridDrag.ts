import { nextTick, onBeforeUnmount, ref, type Ref } from 'vue'
import { acquireHintSuppression } from '../../shell/components/hint'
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
  onCommit: (movedId: string, projectedOrder: string[], anchor: AnchorMoveOp | null) => void | Promise<void>
  onCancel?: () => void
  onBeforeDragStart?: () => void
  scrollSelector?: string
}

const ACTIVATION_DISTANCE_SQ = 25 // 5px threshold
const EDGE_SCROLL_ZONE = 64
const MAX_SCROLL_SPEED = 18
const SETTLE_DURATION_MS = 240

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true
}

function liveTranslateOf(el: HTMLElement): { x: number; y: number } {
  if (typeof getComputedStyle !== 'function' || typeof DOMMatrixReadOnly === 'undefined') {
    return { x: 0, y: 0 }
  }
  const transform = getComputedStyle(el).transform
  if (!transform || transform === 'none') return { x: 0, y: 0 }
  try {
    const matrix = new DOMMatrixReadOnly(transform)
    return { x: matrix.m41, y: matrix.m42 }
  } catch {
    return { x: 0, y: 0 }
  }
}

function waitForTransitionOrTimeout(
  el: HTMLElement | null,
  fallbackMs: number,
  isCurrentToken: () => boolean
): Promise<void> {
  if (fallbackMs <= 0 || prefersReducedMotion()) return Promise.resolve()
  return new Promise(resolve => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      el?.removeEventListener('transitionend', onEnd)
      el?.removeEventListener('transitioncancel', onEnd)
      resolve()
    }
    const onEnd = (event: TransitionEvent) => {
      if (!isCurrentToken()) {
        finish()
        return
      }
      if (event.target === el && event.propertyName === 'transform') {
        finish()
      }
    }
    const timer = setTimeout(finish, fallbackMs + 60)
    el?.addEventListener('transitionend', onEnd)
    el?.addEventListener('transitioncancel', onEnd)
  })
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

  let sessionToken = 0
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
  let overlayTranslate: Point2D = { x: 0, y: 0 }
  let slotsDirty = false
  let rafId = 0
  let scrollRafId = 0
  let resizeObserver: ResizeObserver | null = null
  let scrollContainer: HTMLElement | null = null
  let keyboardActiveId = ''
  let releaseHintSuppression: (() => void) | null = null

  function clearHintSuppression(): void {
    releaseHintSuppression?.()
    releaseHintSuppression = null
  }

  /**
   * Measure natural (untransformed) slot geometry from .wfc-drag-slot nodes by subtracting
   * each element's live computed DOMMatrix translation (m41, m42), ensuring mid-transition
   * scroll or resize re-measurements never introduce interpolation lag error.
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
      const live = liveTranslateOf(el)
      rects.push({
        left: r.left - live.x,
        top: r.top - live.y,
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
    overlayTranslate = { x, y }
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

  function forceReset(): void {
    sessionToken += 1
    cleanupListeners()
    clearHintSuppression()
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

  function maxSiblingDuration(): number {
    let maxMs = 0
    for (const entry of Object.values(visualTransforms.value)) {
      if (entry.durationMs > maxMs) maxMs = entry.durationMs
    }
    return maxMs
  }

  async function cancelDrag(): Promise<void> {
    if (phase.value === 'idle' || phase.value === 'cancelled') return
    if (phase.value === 'armed') {
      forceReset()
      return
    }
    const token = ++sessionToken
    cleanupListeners()
    phase.value = 'cancelled'
    targetSlotIndex.value = initialIndex
    projectedOrder.value = [...initialOrder.value]
    visualTransforms.value = {}
    const originSlot = layoutSlots[initialIndex]
    const needsOverlayMove =
      originSlot &&
      (Math.abs(overlayTranslate.x - originSlot.left) > 1 || Math.abs(overlayTranslate.y - originSlot.top) > 1)
    if (originSlot && needsOverlayMove) {
      setOverlayPosition(originSlot.left, originSlot.top, true)
    }
    liveAnnouncement.value = '已取消拖动排序'
    const overlayEl = document.querySelector<HTMLElement>('.wfc-drag-overlay')
    await waitForTransitionOrTimeout(
      overlayEl,
      needsOverlayMove ? SETTLE_DURATION_MS : 0,
      () => token === sessionToken
    )
    if (token !== sessionToken) return
    forceReset()
    options.onCancel?.()
  }

  async function finishDrag(): Promise<void> {
    if (phase.value === 'armed') {
      forceReset()
      return
    }
    if (phase.value !== 'dragging') return
    const token = ++sessionToken
    cleanupListeners()

    // Finalize collision with latest pointer coordinates before entering settling.
    applyCollisionProjection()
    phase.value = 'settling'

    const moved = activeId.value
    const finalOrder = [...projectedOrder.value]
    const anchor = buildAnchorMove(options.groupId, finalOrder, moved)
    const changed = finalOrder.join(',') !== initialOrder.value.join(',')
    const destinationSlot = layoutSlots[targetSlotIndex.value] ?? layoutSlots[initialIndex]
    const needsOverlayMove =
      destinationSlot &&
      (Math.abs(overlayTranslate.x - destinationSlot.left) > 1 ||
        Math.abs(overlayTranslate.y - destinationSlot.top) > 1)
    if (destinationSlot && needsOverlayMove) {
      setOverlayPosition(destinationSlot.left, destinationSlot.top, true)
    }

    const waitMs = Math.max(needsOverlayMove ? SETTLE_DURATION_MS : 0, changed ? maxSiblingDuration() : 0)
    const overlayEl = document.querySelector<HTMLElement>('.wfc-drag-overlay')
    await waitForTransitionOrTimeout(overlayEl, waitMs, () => token === sessionToken)
    if (token !== sessionToken) return

    if (changed) {
      await options.onCommit(moved, finalOrder, anchor)
      await nextTick()
      if (token !== sessionToken) return
      liveAnnouncement.value = '已更新排序'
    }
    forceReset()
  }

  function startDragging(pointer: Point2D): void {
    options.onBeforeDragStart?.()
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
    void finishDrag()
  }

  function onWindowCancel(): void {
    void cancelDrag()
  }

  function onWindowKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      event.preventDefault()
      void cancelDrag()
    }
  }

  function onHandlePointerDown(event: PointerEvent, id: string): void {
    if (!options.isEnabled() || event.button !== 0 || phase.value !== 'idle') return
    event.preventDefault()
    event.stopPropagation()

    // Synchronously suppress and dismiss any active/pending tooltip immediately on pointerdown,
    // before the 5px drag threshold is even reached.
    clearHintSuppression()
    const targetNode = (event.currentTarget as Element | null) ?? options.container.value ?? undefined
    releaseHintSuppression = acquireHintSuppression(targetNode)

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
          void options.onCommit(keyboardActiveId, finalOrder, anchor)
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
    const ms = prefersReducedMotion() ? 0 : (t?.durationMs ?? 260)
    const transition = `transform ${ms}ms cubic-bezier(.2, .75, .2, 1)`
    if (!t) return { transform: 'translate3d(0px, 0px, 0)', transition }
    return { transform: `translate3d(${t.dx}px, ${t.dy}px, 0)`, transition }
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

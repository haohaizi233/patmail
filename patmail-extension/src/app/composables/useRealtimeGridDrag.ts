import { computed, nextTick, onBeforeUnmount, ref, type Ref } from 'vue'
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
  SortInteractionMode,
  SortTransaction,
  SortTransactionSource,
  VisualTransformMap,
} from '../../workflow/drag/types'
import { waitForTransitionBarrier, type TransitionBarrierTarget } from './dragAnimationBarrier'

export interface KeyboardAnimateRequest {
  activeId: string
  previousOrder: string[]
  nextOrder: string[]
  reason: 'keyboard'
}

export interface UseRealtimeGridDragOptions {
  groupId: string
  container: Ref<HTMLElement | null>
  getOrder: () => string[]
  isEnabled: () => boolean
  onCommit: (movedId: string, projectedOrder: string[], anchor: AnchorMoveOp | null) => void | Promise<void>
  onTransaction?: (tx: SortTransaction) => void
  onKeyboardAnimate?: (req: KeyboardAnimateRequest, apply: () => void | Promise<void>) => Promise<void>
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

export function useRealtimeGridDrag(options: UseRealtimeGridDragOptions) {
  const phase = ref<DragPhase>('idle')
  const activeId = ref('')
  const keyboardActiveId = ref('')
  const initialOrder = ref<string[]>([])
  const projectedOrder = ref<string[]>([])
  const visualSnapshotOrder = ref<string[]>([])
  const targetSlotIndex = ref(0)
  const visualTransforms = ref<VisualTransformMap>({})
  const overlayStyle = ref<Record<string, string>>({})
  const liveAnnouncement = ref('')

  const isPointerActive = computed(
    () => phase.value === 'dragging' || phase.value === 'settling' || phase.value === 'cancelled'
  )

  const interactionMode = computed<SortInteractionMode>(() => {
    if (phase.value === 'armed') return 'pointer-armed'
    if (phase.value === 'dragging') return 'pointer-dragging'
    if (phase.value === 'settling') return 'pointer-settling'
    if (phase.value === 'cancelled') return 'pointer-reverting'
    if (keyboardActiveId.value) return 'keyboard-sorting'
    return 'idle'
  })

  let sessionToken = 0
  let operationSeq = 0
  let txCommittedForSession = false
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
  let geometryDirty = false
  let isOutsideContainer = false
  let rafId = 0
  let scrollRafId = 0
  let resizeObserver: ResizeObserver | null = null
  let scrollContainer: HTMLElement | null = null
  let releaseHintSuppression: (() => void) | null = null
  let activeBarrierController: AbortController | null = null
  let pendingSettlePromise: Promise<void> | null = null
  let isCleaningListeners = false
  let isReleasingCapture = false

  function clearHintSuppression(): void {
    releaseHintSuppression?.()
    releaseHintSuppression = null
  }

  function findOverlayElement(): HTMLElement | null {
    if (typeof document === 'undefined') return null
    return (
      document.querySelector<HTMLElement>(`.wfc-drag-overlay[data-drag-group="${CSS.escape(options.groupId)}"]`) ??
      document.querySelector<HTMLElement>('.wfc-drag-overlay')
    )
  }

  function commitSortTransaction(movedId: string, finalOrder: string[], source: SortTransactionSource): void {
    if (txCommittedForSession) return
    txCommittedForSession = true
    const anchor = buildAnchorMove(options.groupId, finalOrder, movedId)
    const tx: SortTransaction = {
      operationId: `${options.groupId}:${sessionToken}:${++operationSeq}`,
      sessionId: sessionToken,
      groupId: options.groupId,
      activeId: movedId,
      initialOrder: [...initialOrder.value],
      targetOrder: [...finalOrder],
      anchor,
      source,
    }
    options.onTransaction?.(tx)
    void options.onCommit(movedId, finalOrder, anchor)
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
    geometryDirty = true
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

  function applyCollisionProjection(forceRecompute = false): void {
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
    isOutsideContainer = resolution.outsideContainer
    lastPoint = { ...latestPoint }
    if (resolution.changed || geometryDirty || forceRecompute) {
      targetSlotIndex.value = resolution.targetSlotIndex
      const nextProjected = computeProjectedOrder(initialOrder.value, activeId.value, resolution.targetSlotIndex)
      projectedOrder.value = nextProjected
      visualTransforms.value = computeVisualTransforms(
        initialOrder.value,
        nextProjected,
        activeId.value,
        layoutSlots
      )
      geometryDirty = false
      if (resolution.changed) {
        liveAnnouncement.value = `已移动至第 ${resolution.targetSlotIndex + 1} 位`
      }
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
      const prevScrollTop = scrollContainer.scrollTop
      scrollContainer.scrollTop += delta
      if (scrollContainer.scrollTop === prevScrollTop) {
        return
      }
      slotsDirty = true
      scheduleFrame()
      scrollRafId = requestAnimationFrame(stepAutoScroll)
    }
  }

  function processFrame(): void {
    rafId = 0
    if (phase.value !== 'dragging') return
    const wasSlotsDirty = slotsDirty
    if (slotsDirty) measureSlots()
    setOverlayPosition(latestPoint.x - pointerOffset.x, latestPoint.y - pointerOffset.y, false)
    applyCollisionProjection(wasSlotsDirty)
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
    if (isCleaningListeners) return
    isCleaningListeners = true
    try {
      if (rafId) {
        cancelAnimationFrame(rafId)
        rafId = 0
      }
      if (scrollRafId) {
        cancelAnimationFrame(scrollRafId)
        scrollRafId = 0
      }
      window.removeEventListener('pointermove', onWindowPointerMove)
      window.removeEventListener('pointerup', onWindowPointerUp)
      window.removeEventListener('pointercancel', onWindowPointerCancel)
      window.removeEventListener('lostpointercapture', onWindowLostPointerCapture)
      window.removeEventListener('blur', onWindowBlurCancel)
      window.removeEventListener('keydown', onWindowKeyDown)
      window.removeEventListener('resize', invalidateSlots)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      scrollContainer?.removeEventListener('scroll', invalidateSlots)
      resizeObserver?.disconnect()
      resizeObserver = null
      scrollContainer = null

      if (armedHandle && armedPointerId !== null) {
        try {
          isReleasingCapture = true
          if (armedHandle.hasPointerCapture(armedPointerId)) {
            armedHandle.releasePointerCapture(armedPointerId)
          }
        } catch {
          /* ignore */
        } finally {
          isReleasingCapture = false
        }
      }
      armedHandle = null
      armedPointerId = null
    } finally {
      isCleaningListeners = false
    }
  }

  function forceReset(): void {
    sessionToken += 1
    activeBarrierController?.abort()
    activeBarrierController = null
    pendingSettlePromise = null
    cleanupListeners()
    clearHintSuppression()
    phase.value = 'idle'
    activeId.value = ''
    keyboardActiveId.value = ''
    initialOrder.value = []
    projectedOrder.value = []
    visualSnapshotOrder.value = []
    visualTransforms.value = {}
    overlayStyle.value = {}
    layoutSlots = []
    containerBounds = null
    txCommittedForSession = false
    isOutsideContainer = false
    geometryDirty = false
    slotsDirty = false
  }

  async function cancelDrag(): Promise<void> {
    if (phase.value === 'idle' || phase.value === 'cancelled') {
      if (keyboardActiveId.value) {
        forceReset()
      }
      return
    }
    if (phase.value === 'armed') {
      forceReset()
      return
    }
    const token = ++sessionToken
    activeBarrierController?.abort()
    activeBarrierController = null
    cleanupListeners()
    phase.value = 'cancelled'
    targetSlotIndex.value = initialIndex
    projectedOrder.value = [...initialOrder.value]
    visualTransforms.value = {}
    const originSlot = layoutSlots[initialIndex]
    const needsOverlayMove = Boolean(
      originSlot &&
        (Math.abs(overlayTranslate.x - originSlot.left) > 1 || Math.abs(overlayTranslate.y - originSlot.top) > 1)
    )
    if (originSlot && needsOverlayMove) {
      setOverlayPosition(originSlot.left, originSlot.top, true)
    }
    liveAnnouncement.value = '已取消拖动排序'
    await nextTick()
    if (token !== sessionToken) return

    const overlayEl = findOverlayElement()
    const controller = new AbortController()
    activeBarrierController = controller
    await waitForTransitionBarrier(
      [{ element: overlayEl, durationMs: needsOverlayMove ? SETTLE_DURATION_MS : 0 }],
      { signal: controller.signal, reducedMotion: prefersReducedMotion() }
    )
    if (token !== sessionToken) return
    await nextTick()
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

    // Finalize collision with latest pointer coordinates before committing or settling.
    applyCollisionProjection(true)
    if (isOutsideContainer) {
      await cancelDrag()
      return
    }

    const token = ++sessionToken
    cleanupListeners()
    phase.value = 'settling'

    const moved = activeId.value
    const finalOrder = [...projectedOrder.value]
    const changed = finalOrder.join(',') !== initialOrder.value.join(',')

    // Commit sort transaction synchronously on valid pointerup before settle animation runs,
    // while keeping visualSnapshotOrder frozen until atomic handoff at barrier completion.
    if (changed) {
      commitSortTransaction(moved, finalOrder, 'pointer')
      liveAnnouncement.value = '已更新排序'
    }

    const destinationSlot = layoutSlots[targetSlotIndex.value] ?? layoutSlots[initialIndex]
    const needsOverlayMove = Boolean(
      destinationSlot &&
        (Math.abs(overlayTranslate.x - destinationSlot.left) > 1 ||
          Math.abs(overlayTranslate.y - destinationSlot.top) > 1)
    )
    if (destinationSlot && needsOverlayMove) {
      setOverlayPosition(destinationSlot.left, destinationSlot.top, true)
    }

    await nextTick()
    if (token !== sessionToken) return

    const targets: TransitionBarrierTarget[] = []
    if (needsOverlayMove) {
      targets.push({ element: findOverlayElement(), durationMs: SETTLE_DURATION_MS })
    }
    if (changed && options.container.value) {
      for (const [id, entry] of Object.entries(visualTransforms.value)) {
        const siblingEl = options.container.value.querySelector<HTMLElement>(`[data-drag-id="${CSS.escape(id)}"]`)
        targets.push({ element: siblingEl, durationMs: entry.durationMs })
      }
    }

    const controller = new AbortController()
    activeBarrierController = controller
    const settlePromise = waitForTransitionBarrier(targets, {
      signal: controller.signal,
      reducedMotion: prefersReducedMotion(),
    })
    pendingSettlePromise = settlePromise
    await settlePromise
    if (token !== sessionToken) return

    await nextTick()
    if (token !== sessionToken) return
    forceReset()
  }

  function flushPendingSort(): void {
    if (phase.value === 'idle') return
    if (phase.value === 'dragging') {
      applyCollisionProjection(true)
      if (!isOutsideContainer) {
        const finalOrder = [...projectedOrder.value]
        if (finalOrder.join(',') !== initialOrder.value.join(',')) {
          commitSortTransaction(activeId.value, finalOrder, 'pointer')
          liveAnnouncement.value = '已更新排序'
        }
      }
    }
    // If phase === 'settling', the valid transaction was already committed on pointerup;
    // forceReset aborts the remaining visual barrier cleanly so atomic handoff happens now.
    forceReset()
  }

  function whenSettled(): Promise<void> {
    return pendingSettlePromise ?? Promise.resolve()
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
    visualSnapshotOrder.value = [...order]
    initialIndex = order.indexOf(activeId.value)
    targetSlotIndex.value = initialIndex
    visualTransforms.value = {}
    isOutsideContainer = false
    txCommittedForSession = false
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

  function onWindowPointerCancel(event: PointerEvent): void {
    if (isReleasingCapture) return
    if (armedPointerId !== null && event.pointerId !== armedPointerId) return
    void cancelDrag()
  }

  function onWindowLostPointerCapture(event: Event): void {
    if (isReleasingCapture) return
    if (typeof PointerEvent !== 'undefined' && event instanceof PointerEvent && armedPointerId !== null) {
      if (event.pointerId !== armedPointerId) return
    }
    void cancelDrag()
  }

  function onWindowBlurCancel(): void {
    void cancelDrag()
  }

  function onVisibilityChange(): void {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      void cancelDrag()
    }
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

    // Cancel any active keyboard preview session cleanly before starting pointer drag.
    if (keyboardActiveId.value) {
      forceReset()
    }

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
    window.addEventListener('pointercancel', onWindowPointerCancel)
    window.addEventListener('lostpointercapture', onWindowLostPointerCapture)
    window.addEventListener('blur', onWindowBlurCancel)
    window.addEventListener('keydown', onWindowKeyDown)
    document.addEventListener('visibilitychange', onVisibilityChange)
  }

  function restoreGripFocus(id: string): void {
    void nextTick().then(() => {
      const grip = options.container.value?.querySelector<HTMLElement>(`[data-drag-id="${CSS.escape(id)}"] .workflow-grip`)
      grip?.focus({ preventScroll: true })
    })
  }

  function onHandleKeyDown(event: KeyboardEvent, id: string): void {
    if (!options.isEnabled() || phase.value !== 'idle') return
    if (event.key === ' ' || event.key === 'Enter') {
      event.preventDefault()
      if (!keyboardActiveId.value) {
        keyboardActiveId.value = id
        activeId.value = id
        initialOrder.value = [...options.getOrder()]
        projectedOrder.value = [...initialOrder.value]
        txCommittedForSession = false
        clearHintSuppression()
        const targetNode = (event.currentTarget as Element | null) ?? options.container.value ?? undefined
        releaseHintSuppression = acquireHintSuppression(targetNode)
        liveAnnouncement.value = '已选中排序项，使用方向键移动，回车或空格确认'
      } else {
        const active = keyboardActiveId.value
        const finalOrder = [...projectedOrder.value]
        if (finalOrder.join(',') !== initialOrder.value.join(',')) {
          commitSortTransaction(active, finalOrder, 'keyboard')
        }
        keyboardActiveId.value = ''
        activeId.value = ''
        initialOrder.value = []
        projectedOrder.value = []
        clearHintSuppression()
        liveAnnouncement.value = '已确认排序'
        restoreGripFocus(active)
      }
      return
    }
    if (!keyboardActiveId.value) return
    if (event.key === 'Escape') {
      event.preventDefault()
      const active = keyboardActiveId.value
      const previousOrder = [...projectedOrder.value]
      const targetOrder = [...initialOrder.value]
      const changed = previousOrder.join(',') !== targetOrder.join(',')
      const finalizeCancel = () => {
        keyboardActiveId.value = ''
        activeId.value = ''
        initialOrder.value = []
        projectedOrder.value = []
        clearHintSuppression()
        liveAnnouncement.value = '已取消键盘排序'
        restoreGripFocus(active)
      }
      if (changed && options.onKeyboardAnimate) {
        void options
          .onKeyboardAnimate({ activeId: active, previousOrder, nextOrder: targetOrder, reason: 'keyboard' }, () => {
            projectedOrder.value = targetOrder
          })
          .then(finalizeCancel)
      } else {
        projectedOrder.value = targetOrder
        finalizeCancel()
      }
      return
    }
    const delta =
      event.key === 'ArrowLeft' || event.key === 'ArrowUp'
        ? -1
        : event.key === 'ArrowRight' || event.key === 'ArrowDown'
          ? 1
          : 0
    if (!delta) return
    event.preventDefault()
    const active = keyboardActiveId.value
    const cur = [...projectedOrder.value]
    const idx = cur.indexOf(active)
    const targetIdx = Math.max(0, Math.min(cur.length - 1, idx + delta))
    if (idx >= 0 && targetIdx !== idx) {
      const next = cur.filter(item => item !== active)
      next.splice(targetIdx, 0, active)
      if (options.onKeyboardAnimate) {
        void options.onKeyboardAnimate({ activeId: active, previousOrder: cur, nextOrder: next, reason: 'keyboard' }, () => {
          projectedOrder.value = next
        })
      } else {
        projectedOrder.value = next
      }
      liveAnnouncement.value = `已移动至第 ${targetIdx + 1} 位`
      restoreGripFocus(active)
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
    if (keyboardActiveId.value && projectedOrder.value.length) {
      return projectedOrder.value
    }
    if (isPointerActive.value && visualSnapshotOrder.value.length) {
      return visualSnapshotOrder.value
    }
    return [...sourceOrder]
  }

  onBeforeUnmount(forceReset)

  return {
    phase,
    activeId,
    keyboardActiveId,
    interactionMode,
    isPointerActive,
    projectedOrder,
    visualSnapshotOrder,
    targetSlotIndex,
    visualTransforms,
    overlayStyle,
    liveAnnouncement,
    slotStyle,
    onHandlePointerDown,
    onHandleKeyDown,
    displayOrder,
    flushPendingSort,
    whenSettled,
    cancelDrag: forceReset,
  }
}

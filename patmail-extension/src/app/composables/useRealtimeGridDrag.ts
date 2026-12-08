import { onBeforeUnmount, ref, type Ref } from 'vue'
import { buildAnchorMove } from '../../workflow/drag/anchor'
import { projectGridOrder } from '../../workflow/drag/collision'
import type { AnchorMoveOp, DragPhase, Point2D, RectBox } from '../../workflow/drag/types'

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

export function useRealtimeGridDrag(options: UseRealtimeGridDragOptions) {
  const phase = ref<DragPhase>('idle')
  const activeId = ref('')
  const initialOrder = ref<string[]>([])
  const projectedOrder = ref<string[]>([])
  const overlayStyle = ref<Record<string, string>>({})
  const overlaySize = ref<{ width: number; height: number }>({ width: 0, height: 0 })
  const liveAnnouncement = ref('')

  let armedPointerId: number | null = null
  let armedHandle: HTMLElement | null = null
  let startPoint: Point2D = { x: 0, y: 0 }
  let lastPoint: Point2D = { x: 0, y: 0 }
  let latestPoint: Point2D = { x: 0, y: 0 }
  let pointerOffset: Point2D = { x: 0, y: 0 }
  let activeRect: RectBox = { left: 0, top: 0, width: 0, height: 0 }
  let previousTargetId: string | null = null
  let rectCache = new Map<string, RectBox>()
  let rectsDirty = true
  let rafId = 0
  let scrollRafId = 0
  let resizeObserver: ResizeObserver | null = null
  let scrollContainer: HTMLElement | null = null
  let keyboardActiveId = ''

  function measureRects(): void {
    const root = options.container.value
    if (!root) return
    const next = new Map<string, RectBox>()
    const nodes = root.querySelectorAll<HTMLElement>('[data-drag-id]')
    for (const node of nodes) {
      const id = node.dataset.dragId
      if (!id) continue
      const r = node.getBoundingClientRect()
      next.set(id, { left: r.left, top: r.top, width: r.width, height: r.height })
    }
    rectCache = next
    rectsDirty = false
  }

  function invalidateRects(): void {
    rectsDirty = true
  }

  function updateOverlayTransform(pointer: Point2D): void {
    const x = Math.round(pointer.x - pointerOffset.x)
    const y = Math.round(pointer.y - pointerOffset.y)
    overlayStyle.value = {
      width: `${overlaySize.value.width}px`,
      height: `${overlaySize.value.height}px`,
      transform: `translate3d(${x}px, ${y}px, 0)`,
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
      rectsDirty = true
      scheduleFrame()
      scrollRafId = requestAnimationFrame(stepAutoScroll)
    }
  }

  function processFrame(): void {
    rafId = 0
    if (phase.value !== 'dragging') return
    if (rectsDirty) measureRects()
    updateOverlayTransform(latestPoint)
    const overlayBox: RectBox = {
      left: latestPoint.x - pointerOffset.x,
      top: latestPoint.y - pointerOffset.y,
      width: activeRect.width,
      height: activeRect.height,
    }
    const result = projectGridOrder(
      projectedOrder.value,
      activeId.value,
      latestPoint,
      overlayBox,
      rectCache,
      lastPoint,
      previousTargetId
    )
    lastPoint = { ...latestPoint }
    if (result.targetId) previousTargetId = result.targetId
    if (result.changed) {
      projectedOrder.value = result.projectedOrder
      rectsDirty = true
      liveAnnouncement.value = `已移动至第 ${result.targetIndex + 1} 位`
    }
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
    window.removeEventListener('blur', onWindowCancel)
    window.removeEventListener('keydown', onWindowKeyDown)
    scrollContainer?.removeEventListener('scroll', invalidateRects)
    resizeObserver?.disconnect()
    resizeObserver = null
    armedHandle = null
    armedPointerId = null
  }

  function cancelDrag(): void {
    if (phase.value === 'idle') return
    cleanupListeners()
    phase.value = 'cancelled'
    projectedOrder.value = [...initialOrder.value]
    activeId.value = ''
    overlayStyle.value = {}
    previousTargetId = null
    liveAnnouncement.value = '已取消拖动排序'
    options.onCancel?.()
    phase.value = 'idle'
  }

  function finishDrag(): void {
    if (phase.value !== 'dragging') {
      cleanupListeners()
      phase.value = 'idle'
      activeId.value = ''
      return
    }
    cleanupListeners()
    const moved = activeId.value
    const finalOrder = [...projectedOrder.value]
    const anchor = buildAnchorMove(options.groupId, finalOrder, moved)
    const changed = finalOrder.join(',') !== initialOrder.value.join(',')
    phase.value = 'settling'
    activeId.value = ''
    overlayStyle.value = {}
    previousTargetId = null
    if (changed) {
      options.onCommit(moved, finalOrder, anchor)
      liveAnnouncement.value = '已更新排序'
    }
    phase.value = 'idle'
  }

  function startDragging(pointer: Point2D): void {
    const root = options.container.value
    const itemEl = root?.querySelector<HTMLElement>(`[data-drag-id="${CSS.escape(activeId.value)}"]`)
    if (!root || !itemEl) {
      cancelDrag()
      return
    }
    const r = itemEl.getBoundingClientRect()
    activeRect = { left: r.left, top: r.top, width: r.width, height: r.height }
    overlaySize.value = { width: r.width, height: r.height }
    pointerOffset = { x: startPoint.x - r.left, y: startPoint.y - r.top }
    initialOrder.value = [...options.getOrder()]
    projectedOrder.value = [...initialOrder.value]
    previousTargetId = null
    measureRects()

    scrollContainer = document.querySelector<HTMLElement>(options.scrollSelector ?? '.workspace')
    scrollContainer?.addEventListener('scroll', invalidateRects, { passive: true })
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(invalidateRects)
      resizeObserver.observe(root)
    }
    phase.value = 'dragging'
    lastPoint = { ...pointer }
    latestPoint = { ...pointer }
    updateOverlayTransform(pointer)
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
    if (!options.isEnabled() || event.button !== 0) return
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
        liveAnnouncement.value = `已选中排序项，使用方向键移动，回车或空格确认`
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

  function displayOrder(sourceOrder: readonly string[]): string[] {
    if (phase.value === 'dragging' || keyboardActiveId) {
      return projectedOrder.value.length ? projectedOrder.value : [...sourceOrder]
    }
    return [...sourceOrder]
  }

  onBeforeUnmount(cleanupListeners)

  return {
    phase,
    activeId,
    projectedOrder,
    overlayStyle,
    liveAnnouncement,
    onHandlePointerDown,
    onHandleKeyDown,
    displayOrder,
    cancelDrag,
  }
}

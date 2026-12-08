import type {
  CollisionCandidate,
  CollisionProjectionResult,
  ContainerBounds,
  DisplacementKind,
  DragDirection,
  Point2D,
  RectBox,
  SlotGeometry,
  SlotResolutionResult,
  VisualTransformEntry,
  VisualTransformMap,
} from './types'

export const DEFAULT_HYSTERESIS_RATIO = 0.22
export const CONTAINER_OUTSIDE_TOLERANCE = 48

export function centerOf(rect: RectBox): Point2D {
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
}

export function pointInRect(point: Point2D, rect: RectBox, inset = 0): boolean {
  const safeInsetX = Math.min(inset, rect.width * 0.45)
  const safeInsetY = Math.min(inset, rect.height * 0.45)
  return (
    point.x >= rect.left + safeInsetX &&
    point.x <= rect.left + rect.width - safeInsetX &&
    point.y >= rect.top + safeInsetY &&
    point.y <= rect.top + rect.height - safeInsetY
  )
}

export function intersectionArea(a: RectBox, b: RectBox): number {
  const xOverlap = Math.max(0, Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left))
  const yOverlap = Math.max(0, Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top))
  return xOverlap * yOverlap
}

export function closestCornersDistSq(a: RectBox, b: RectBox): number {
  const cornersA = [
    { x: a.left, y: a.top },
    { x: a.left + a.width, y: a.top },
    { x: a.left, y: a.top + a.height },
    { x: a.left + a.width, y: a.top + a.height },
  ]
  const cornersB = [
    { x: b.left, y: b.top },
    { x: b.left + b.width, y: b.top },
    { x: b.left, y: b.top + b.height },
    { x: b.left + b.width, y: b.top + b.height },
  ]
  let total = 0
  for (let i = 0; i < 4; i += 1) {
    const dx = cornersA[i].x - cornersB[i].x
    const dy = cornersA[i].y - cornersB[i].y
    total += dx * dx + dy * dy
  }
  return total / 4
}

export function detectDragDirection(prev: Point2D, next: Point2D, threshold = 1.5): DragDirection {
  const dx = next.x - prev.x
  const dy = next.y - prev.y
  if (Math.abs(dx) < threshold && Math.abs(dy) < threshold) return 'none'
  if (Math.abs(dx) >= Math.abs(dy)) return dx > 0 ? 'right' : 'left'
  return dy > 0 ? 'down' : 'up'
}

/**
 * Build stable 2D slot geometry from natural (untransformed) DOM rects without assuming
 * a fixed column count.
 */
export function buildLayoutSlots(rects: readonly RectBox[]): SlotGeometry[] {
  let row = 0
  let col = 0
  let currentRowTop: number | null = null
  let currentRowHeight = 0

  return rects.map((rect, slotIndex) => {
    if (currentRowTop === null) {
      currentRowTop = rect.top
      currentRowHeight = rect.height
    } else if (Math.abs(rect.top - currentRowTop) > Math.max(24, currentRowHeight * 0.45)) {
      row += 1
      col = 0
      currentRowTop = rect.top
      currentRowHeight = rect.height
    } else {
      col += 1
    }
    return {
      slotIndex,
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
      centerX: rect.left + rect.width / 2,
      centerY: rect.top + rect.height / 2,
      row,
      col,
    }
  })
}

export function computeProjectedOrder(
  initialOrder: readonly string[],
  activeId: string,
  targetSlotIndex: number
): string[] {
  if (!initialOrder.includes(activeId)) return [...initialOrder]
  const clamped = Math.max(0, Math.min(initialOrder.length - 1, targetSlotIndex))
  const withoutActive = initialOrder.filter(id => id !== activeId)
  withoutActive.splice(clamped, 0, activeId)
  return withoutActive
}

/**
 * Compute continuous visual translate3d offsets for displaced sibling cards from their
 * stable initial slots to their projected slots.
 */
export function computeVisualTransforms(
  initialOrder: readonly string[],
  projectedOrder: readonly string[],
  activeId: string,
  slots: readonly SlotGeometry[]
): VisualTransformMap {
  if (initialOrder.length !== slots.length || projectedOrder.length !== slots.length) {
    return {}
  }
  const initialIndexMap = new Map(initialOrder.map((id, idx) => [id, idx]))
  const transforms: Record<string, VisualTransformEntry> = {}
  projectedOrder.forEach((id, projectedIdx) => {
    if (id === activeId) return
    const initialIdx = initialIndexMap.get(id)
    if (initialIdx === undefined || initialIdx === projectedIdx) return
    const fromSlot = slots[initialIdx]
    const toSlot = slots[projectedIdx]
    if (!fromSlot || !toSlot) return
    const dx = Math.round(toSlot.left - fromSlot.left)
    const dy = Math.round(toSlot.top - fromSlot.top)
    if (dx !== 0 || dy !== 0) {
      const kind: DisplacementKind =
        fromSlot.row === toSlot.row
          ? 'same-row'
          : fromSlot.col === toSlot.col
            ? 'same-col'
            : 'cross-row'
      const durationMs = kind === 'cross-row' ? 320 : 260
      transforms[id] = { dx, dy, kind, durationMs }
    }
  })
  return transforms
}

function isWithinContainer(pointer: Point2D, bounds: ContainerBounds, tolerance = CONTAINER_OUTSIDE_TOLERANCE): boolean {
  return (
    pointer.x >= bounds.left - tolerance &&
    pointer.x <= bounds.left + bounds.width + tolerance &&
    pointer.y >= bounds.top - tolerance &&
    pointer.y <= bounds.top + bounds.height + tolerance
  )
}

/**
 * Slot-based 2D insertion resolver with enter/exit hysteresis deadzone, gap stability,
 * direction bias, and container-bounds clamping.
 */
export function resolveInsertionSlot(
  slots: readonly SlotGeometry[],
  currentSlotIndex: number,
  pointer: Point2D,
  overlayRect: RectBox,
  previousPointer: Point2D,
  containerBounds?: ContainerBounds | null,
  hysteresisRatio = DEFAULT_HYSTERESIS_RATIO
): SlotResolutionResult {
  const safeCurrent = Math.max(0, Math.min(slots.length - 1, currentSlotIndex))
  const direction = detectDragDirection(previousPointer, pointer)
  const fallbackSlot = slots[safeCurrent] ?? { slotIndex: safeCurrent, row: 0, col: 0, left: 0, top: 0, width: 0, height: 0, centerX: 0, centerY: 0 }

  if (slots.length < 2) {
    return {
      targetSlotIndex: safeCurrent,
      target: { slotIndex: safeCurrent, row: fallbackSlot.row, col: fallbackSlot.col },
      direction,
      changed: false,
      outsideContainer: false,
    }
  }

  // Clamp out-of-container drags so dragging outside never snaps to distant cards.
  if (containerBounds && !isWithinContainer(pointer, containerBounds)) {
    return {
      targetSlotIndex: safeCurrent,
      target: { slotIndex: safeCurrent, row: fallbackSlot.row, col: fallbackSlot.col },
      direction,
      changed: false,
      outsideContainer: true,
    }
  }

  // If pointer is stationary or still firmly inside the current slot's inner zone, keep target stable.
  const currentSlot = slots[safeCurrent]
  if (currentSlot && pointInRect(pointer, currentSlot, Math.min(currentSlot.width, currentSlot.height) * 0.14)) {
    return {
      targetSlotIndex: safeCurrent,
      target: { slotIndex: safeCurrent, row: currentSlot.row, col: currentSlot.col },
      direction,
      changed: false,
      outsideContainer: false,
    }
  }

  // 1. Check direct pointer hit inside a slot's hysteresis-inset box (prevents edge-grazing swaps).
  let bestSlot: SlotGeometry | null = null
  for (const slot of slots) {
    if (slot.slotIndex === safeCurrent) continue
    const insetX = Math.min(28, slot.width * hysteresisRatio)
    const insetY = Math.min(24, slot.height * hysteresisRatio)
    if (
      pointer.x >= slot.left + insetX &&
      pointer.x <= slot.left + slot.width - insetX &&
      pointer.y >= slot.top + insetY &&
      pointer.y <= slot.top + slot.height - insetY
    ) {
      bestSlot = slot
      break
    }
  }

  // 2. Fallback: majority overlay overlap (> 58% of slot) when sweeping fast or diagonally.
  if (!bestSlot) {
    let bestRatio = 0.58
    for (const slot of slots) {
      if (slot.slotIndex === safeCurrent) continue
      const area = intersectionArea(overlayRect, slot)
      const slotArea = Math.max(1, slot.width * slot.height)
      const ratio = area / slotArea
      if (ratio > bestRatio) {
        bestRatio = ratio
        bestSlot = slot
      }
    }
  }

  // If pointer is hovering in a gap between slots without clearly entering a candidate, keep stable.
  if (!bestSlot) {
    return {
      targetSlotIndex: safeCurrent,
      target: { slotIndex: safeCurrent, row: currentSlot.row, col: currentSlot.col },
      direction,
      changed: false,
      outsideContainer: false,
    }
  }

  // Direction bias guard: avoid swapping against an opposite micro-jitter.
  if (direction === 'none') {
    return {
      targetSlotIndex: safeCurrent,
      target: { slotIndex: safeCurrent, row: currentSlot.row, col: currentSlot.col },
      direction,
      changed: false,
      outsideContainer: false,
    }
  }

  return {
    targetSlotIndex: bestSlot.slotIndex,
    target: { slotIndex: bestSlot.slotIndex, row: bestSlot.row, col: bestSlot.col },
    direction,
    changed: bestSlot.slotIndex !== safeCurrent,
    outsideContainer: false,
  }
}

export function evaluateCandidates(
  order: readonly string[],
  activeId: string,
  pointer: Point2D,
  overlayRect: RectBox,
  rects: ReadonlyMap<string, RectBox>
): CollisionCandidate[] {
  const candidates: CollisionCandidate[] = []
  order.forEach((id, index) => {
    if (id === activeId) return
    const rect = rects.get(id)
    if (!rect || rect.width <= 0 || rect.height <= 0) return
    const c = centerOf(rect)
    const dx = pointer.x - c.x
    const dy = pointer.y - c.y
    const area = intersectionArea(overlayRect, rect)
    const minArea = Math.max(1, Math.min(overlayRect.width * overlayRect.height, rect.width * rect.height))
    candidates.push({
      id,
      index,
      rect,
      pointerInside: pointInRect(pointer, rect),
      centerDistSq: dx * dx + dy * dy,
      cornerDistSq: closestCornersDistSq(overlayRect, rect),
      intersectionArea: area,
      intersectionRatio: area / minArea,
    })
  })
  return candidates
}

/**
 * Backward-compatible wrapper around slot-based 2D projection.
 */
export function projectGridOrder(
  currentOrder: readonly string[],
  activeId: string,
  pointer: Point2D,
  overlayRect: RectBox,
  rects: ReadonlyMap<string, RectBox>,
  previousPointer: Point2D,
  previousTargetId: string | null,
  hysteresisRatio = DEFAULT_HYSTERESIS_RATIO
): CollisionProjectionResult {
  const currentIndex = currentOrder.indexOf(activeId)
  if (currentIndex < 0 || currentOrder.length < 2) {
    return {
      targetId: null,
      targetIndex: currentIndex,
      projectedOrder: [...currentOrder],
      direction: detectDragDirection(previousPointer, pointer),
      changed: false,
    }
  }
  const orderedRects = currentOrder.map(id => rects.get(id) ?? { left: 0, top: 0, width: 0, height: 0 })
  const slots = buildLayoutSlots(orderedRects)
  const resolution = resolveInsertionSlot(
    slots,
    currentIndex,
    pointer,
    overlayRect,
    previousPointer,
    null,
    hysteresisRatio
  )
  const projectedOrder = computeProjectedOrder(currentOrder, activeId, resolution.targetSlotIndex)
  const targetId = resolution.changed ? (currentOrder[resolution.targetSlotIndex] ?? null) : previousTargetId
  return {
    targetId,
    targetIndex: resolution.targetSlotIndex,
    projectedOrder,
    direction: resolution.direction,
    changed: resolution.changed,
  }
}

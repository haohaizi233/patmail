import type {
  CollisionCandidate,
  CollisionProjectionResult,
  DragDirection,
  Point2D,
  RectBox,
} from './types'

export const DEFAULT_HYSTERESIS_RATIO = 0.18

export function centerOf(rect: RectBox): Point2D {
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
}

export function pointInRect(point: Point2D, rect: RectBox, inset = 0): boolean {
  return (
    point.x >= rect.left + inset &&
    point.x <= rect.left + rect.width - inset &&
    point.y >= rect.top + inset &&
    point.y <= rect.top + rect.height - inset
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
 * Resolve 2D grid target with direction bias and hysteresis margin to eliminate
 * boundary oscillation when the pointer hovers near card borders.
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
  const direction = detectDragDirection(previousPointer, pointer)
  if (currentIndex < 0 || currentOrder.length < 2) {
    return { targetId: null, targetIndex: currentIndex, projectedOrder: [...currentOrder], direction, changed: false }
  }

  const candidates = evaluateCandidates(currentOrder, activeId, pointer, overlayRect, rects)
  if (!candidates.length) {
    return { targetId: null, targetIndex: currentIndex, projectedOrder: [...currentOrder], direction, changed: false }
  }

  // 1. Direct pointer hit takes priority, provided pointer entered past hysteresis inset when switching away from active slot.
  const directHits = candidates.filter(c => c.pointerInside)
  let best: CollisionCandidate | null = null
  if (directHits.length) {
    directHits.sort((a, b) => a.centerDistSq - b.centerDistSq || b.intersectionRatio - a.intersectionRatio)
    const top = directHits[0]
    const insetX = Math.min(18, top.rect.width * hysteresisRatio)
    const insetY = Math.min(16, top.rect.height * hysteresisRatio)
    if (pointInRect(pointer, top.rect, insetX * 0.5) || pointInRect(pointer, top.rect, insetY * 0.5) || top.intersectionRatio > 0.35) {
      best = top
    }
  }

  // 2. Fallback to rectangle intersection + closest center / corners within reasonable proximity.
  if (!best) {
    const overlapping = candidates.filter(c => c.intersectionRatio >= 0.22)
    if (overlapping.length) {
      overlapping.sort((a, b) => b.intersectionRatio - a.intersectionRatio || a.centerDistSq - b.centerDistSq)
      best = overlapping[0]
    }
  }

  if (!best) {
    const sorted = [...candidates].sort((a, b) => a.centerDistSq - b.centerDistSq || a.cornerDistSq - b.cornerDistSq)
    const nearest = sorted[0]
    const maxReach = Math.max(nearest.rect.width, nearest.rect.height) * 1.15
    if (nearest.centerDistSq <= maxReach * maxReach) {
      best = nearest
    }
  }

  if (!best) {
    return { targetId: previousTargetId, targetIndex: currentIndex, projectedOrder: [...currentOrder], direction, changed: false }
  }

  // 3. Hysteresis guard: if pointer barely moved and we already have a stable target, avoid rapid ping-pong.
  if (direction === 'none' && previousTargetId && best.id !== previousTargetId) {
    return { targetId: previousTargetId, targetIndex: currentIndex, projectedOrder: [...currentOrder], direction, changed: false }
  }

  // 4. Direction-biased index check: moving toward an earlier/later item requires crossing center with hysteresis.
  const targetCenter = centerOf(best.rect)
  const targetIndex = best.index
  const movingForward = targetIndex > currentIndex
  const movingBackward = targetIndex < currentIndex
  const marginX = best.rect.width * hysteresisRatio * 0.45
  const marginY = best.rect.height * hysteresisRatio * 0.45

  const sameRow = Math.abs(targetCenter.y - (overlayRect.top + overlayRect.height / 2)) < best.rect.height * 0.55
  if (sameRow) {
    if (movingForward && pointer.x < targetCenter.x - marginX && !best.pointerInside) {
      return { targetId: previousTargetId, targetIndex: currentIndex, projectedOrder: [...currentOrder], direction, changed: false }
    }
    if (movingBackward && pointer.x > targetCenter.x + marginX && !best.pointerInside) {
      return { targetId: previousTargetId, targetIndex: currentIndex, projectedOrder: [...currentOrder], direction, changed: false }
    }
  } else {
    if (movingForward && pointer.y < targetCenter.y - marginY && !best.pointerInside) {
      return { targetId: previousTargetId, targetIndex: currentIndex, projectedOrder: [...currentOrder], direction, changed: false }
    }
    if (movingBackward && pointer.y > targetCenter.y + marginY && !best.pointerInside) {
      return { targetId: previousTargetId, targetIndex: currentIndex, projectedOrder: [...currentOrder], direction, changed: false }
    }
  }

  if (targetIndex === currentIndex) {
    return { targetId: best.id, targetIndex, projectedOrder: [...currentOrder], direction, changed: false }
  }

  const next = currentOrder.filter(id => id !== activeId)
  next.splice(targetIndex, 0, activeId)
  return {
    targetId: best.id,
    targetIndex,
    projectedOrder: next,
    direction,
    changed: true,
  }
}

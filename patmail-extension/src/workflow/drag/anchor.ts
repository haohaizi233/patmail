import type { AnchorMoveOp } from './types'

export function buildAnchorMove(groupId: string, order: readonly string[], movedId: string): AnchorMoveOp | null {
  const index = order.indexOf(movedId)
  if (index < 0) return null
  return {
    groupId,
    movedId,
    previousNeighborId: index > 0 ? order[index - 1] : null,
    nextNeighborId: index < order.length - 1 ? order[index + 1] : null,
  }
}

/**
 * Re-apply a moved item relative to its anchor neighbors onto the latest persisted order
 * inside a Web Lock so concurrent edits in another tab are preserved rather than overwritten.
 */
export function applyAnchorMove(latestOrder: readonly string[], op: AnchorMoveOp): string[] {
  const base = latestOrder.filter(id => id !== op.movedId)
  if (!latestOrder.includes(op.movedId)) {
    base.push(op.movedId)
  }
  const withoutMoved = latestOrder.filter(id => id !== op.movedId)
  if (op.previousNeighborId) {
    const prevIdx = withoutMoved.indexOf(op.previousNeighborId)
    if (prevIdx >= 0) {
      const next = [...withoutMoved]
      next.splice(prevIdx + 1, 0, op.movedId)
      return next
    }
  }
  if (op.nextNeighborId) {
    const nextIdx = withoutMoved.indexOf(op.nextNeighborId)
    if (nextIdx >= 0) {
      const next = [...withoutMoved]
      next.splice(nextIdx, 0, op.movedId)
      return next
    }
  }
  return base
}

export function moveToEdge(order: readonly string[], id: string, edge: 'start' | 'end'): string[] {
  if (!order.includes(id)) return [...order]
  const rest = order.filter(item => item !== id)
  return edge === 'start' ? [id, ...rest] : [...rest, id]
}

export function moveGlobalByIndex(order: readonly string[], id: string, targetGlobalIndex: number): string[] {
  const current = order.indexOf(id)
  if (current < 0) return [...order]
  const clamped = Math.max(0, Math.min(order.length - 1, targetGlobalIndex))
  if (current === clamped) return [...order]
  const next = order.filter(item => item !== id)
  next.splice(clamped, 0, id)
  return next
}

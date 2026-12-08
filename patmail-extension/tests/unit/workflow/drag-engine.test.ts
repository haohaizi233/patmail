import { describe, expect, it } from 'vitest'
import { applyAnchorMove, buildAnchorMove, moveGlobalByIndex, moveToEdge } from '../../../src/workflow/drag/anchor'
import {
  buildLayoutSlots,
  centerOf,
  computeProjectedOrder,
  computeVisualTransforms,
  detectDragDirection,
  evaluateCandidates,
  projectGridOrder,
  resolveInsertionSlot,
} from '../../../src/workflow/drag/collision'
import type { ContainerBounds, RectBox } from '../../../src/workflow/drag/types'

function gridRects(cols = 3, width = 200, height = 140, gap = 20): Map<string, RectBox> {
  const map = new Map<string, RectBox>()
  const ids = ['a', 'b', 'c', 'd', 'e', 'f']
  ids.forEach((id, i) => {
    const col = i % cols
    const row = Math.floor(i / cols)
    map.set(id, { left: col * (width + gap), top: row * (height + gap), width, height })
  })
  return map
}

describe('real-time 2D slot-based drag engine', () => {
  it('builds 2D row/col slots without fixed column assumptions and computes sibling transforms', () => {
    const rects = gridRects(3, 200, 140, 20)
    const order = ['a', 'b', 'c', 'd', 'e', 'f']
    const slots = buildLayoutSlots(order.map(id => rects.get(id)!))
    expect(slots.map(s => [s.row, s.col])).toEqual([
      [0, 0],
      [0, 1],
      [0, 2],
      [1, 0],
      [1, 1],
      [1, 2],
    ])

    const projected = computeProjectedOrder(order, 'a', 2)
    expect(projected).toEqual(['b', 'c', 'a', 'd', 'e', 'f'])
    const transforms = computeVisualTransforms(order, projected, 'a', slots)
    expect(transforms).toEqual({
      b: { dx: -220, dy: 0, kind: 'same-row', durationMs: 260 },
      c: { dx: -220, dy: 0, kind: 'same-row', durationMs: 260 },
    })

    const crossRowProjected = computeProjectedOrder(order, 'a', 3)
    expect(crossRowProjected).toEqual(['b', 'c', 'd', 'a', 'e', 'f'])
    const crossTransforms = computeVisualTransforms(order, crossRowProjected, 'a', slots)
    expect(crossTransforms).toEqual({
      b: { dx: -220, dy: 0, kind: 'same-row', durationMs: 260 },
      c: { dx: -220, dy: 0, kind: 'same-row', durationMs: 260 },
      d: { dx: 440, dy: -160, kind: 'cross-row', durationMs: 320 },
    })
  })

  it('prevents premature edge-grazing swaps and stays stable when hovering in gaps', () => {
    const rects = gridRects(3, 200, 140, 20)
    const order = ['a', 'b', 'c', 'd', 'e', 'f']
    const slots = buildLayoutSlots(order.map(id => rects.get(id)!))
    const bounds: ContainerBounds = { left: 0, top: 0, width: 640, height: 300 }

    // Pointer barely enters b's left edge (x = 225, inside b's 22% hysteresis inset [220..248])
    const edgeGraze = resolveInsertionSlot(
      slots,
      0,
      { x: 225, y: 70 },
      { left: 125, top: 0, width: 200, height: 140 },
      { x: 205, y: 70 },
      bounds
    )
    expect(edgeGraze.changed).toBe(false)
    expect(edgeGraze.targetSlotIndex).toBe(0)

    // Pointer hovering in the 20px gap between a and b (x = 210)
    const gapHover = resolveInsertionSlot(
      slots,
      0,
      { x: 210, y: 70 },
      { left: 110, top: 0, width: 200, height: 140 },
      { x: 200, y: 70 },
      bounds
    )
    expect(gapHover.changed).toBe(false)
  })

  it('moves smoothly on deliberate crossing, cross-row diagonal sweep, and mid-drag reversal', () => {
    const rects = gridRects(3, 200, 140, 20)
    const order = ['a', 'b', 'c', 'd', 'e', 'f']
    const slots = buildLayoutSlots(order.map(id => rects.get(id)!))
    const bounds: ContainerBounds = { left: 0, top: 0, width: 640, height: 300 }

    // Deliberate sweep into slot 4 (row 1, col 1)
    const slot4 = slots[4]
    const crossRow = resolveInsertionSlot(
      slots,
      0,
      { x: slot4.centerX, y: slot4.centerY },
      { left: slot4.left, top: slot4.top, width: 200, height: 140 },
      { x: 100, y: 70 },
      bounds
    )
    expect(crossRow.changed).toBe(true)
    expect(crossRow.targetSlotIndex).toBe(4)

    // Reversal back to slot 1
    const slot1 = slots[1]
    const reverse = resolveInsertionSlot(
      slots,
      4,
      { x: slot1.centerX, y: slot1.centerY },
      { left: slot1.left, top: slot1.top, width: 200, height: 140 },
      { x: slot4.centerX, y: slot4.centerY },
      bounds
    )
    expect(reverse.changed).toBe(true)
    expect(reverse.targetSlotIndex).toBe(1)
  })

  it('clamps out-of-container drags without snapping to distant cards and resists stationary jitter', () => {
    const rects = gridRects(3, 200, 140, 20)
    const order = ['a', 'b', 'c', 'd', 'e', 'f']
    const slots = buildLayoutSlots(order.map(id => rects.get(id)!))
    const bounds: ContainerBounds = { left: 0, top: 0, width: 640, height: 300 }

    const outside = resolveInsertionSlot(
      slots,
      1,
      { x: 1200, y: 900 },
      { left: 1100, top: 830, width: 200, height: 140 },
      { x: 330, y: 70 },
      bounds
    )
    expect(outside.outsideContainer).toBe(true)
    expect(outside.changed).toBe(false)
    expect(outside.targetSlotIndex).toBe(1)

    const stationary = resolveInsertionSlot(
      slots,
      1,
      { x: 330, y: 70 },
      { left: 230, top: 0, width: 200, height: 140 },
      { x: 330, y: 70 },
      bounds
    )
    expect(detectDragDirection({ x: 330, y: 70 }, { x: 330, y: 70 })).toBe('none')
    expect(stationary.changed).toBe(false)
  })

  it('preserves backward-compatible projectGridOrder, edge helpers, unequal sizes, and anchor merge', () => {
    const rects = gridRects()
    const order = ['a', 'b', 'c', 'd', 'e', 'f']
    const bCenter = centerOf(rects.get('b')!)
    const forward = projectGridOrder(
      order,
      'a',
      { x: bCenter.x + 10, y: bCenter.y },
      { left: bCenter.x - 90, top: 0, width: 200, height: 140 },
      rects,
      { x: 100, y: 70 },
      null
    )
    expect(forward.changed).toBe(true)
    expect(forward.projectedOrder).toEqual(['b', 'a', 'c', 'd', 'e', 'f'])

    expect(moveToEdge(order, 'd', 'start')).toEqual(['d', 'a', 'b', 'c', 'e', 'f'])
    expect(moveToEdge(order, 'a', 'end')).toEqual(['b', 'c', 'd', 'e', 'f', 'a'])
    expect(moveGlobalByIndex(order, 'f', 1)).toEqual(['a', 'f', 'b', 'c', 'd', 'e'])

    const unequalRects = new Map<string, RectBox>([
      ['a', { left: 0, top: 0, width: 180, height: 120 }],
      ['b', { left: 200, top: 0, width: 320, height: 220 }],
    ])
    const candidates = evaluateCandidates(['a', 'b'], 'a', { x: 350, y: 100 }, { left: 250, top: 10, width: 180, height: 120 }, unequalRects)
    expect(candidates[0].pointerInside).toBe(true)

    const op = buildAnchorMove('pinned', ['b', 'c', 'a', 'd'], 'a')
    expect(op).toEqual({ groupId: 'pinned', movedId: 'a', previousNeighborId: 'c', nextNeighborId: 'd' })
    expect(applyAnchorMove(['x', 'b', 'a', 'c', 'd'], op!)).toEqual(['x', 'b', 'c', 'a', 'd'])
  })
})

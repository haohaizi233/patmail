import { describe, expect, it } from 'vitest'
import { applyAnchorMove, buildAnchorMove, moveGlobalByIndex, moveToEdge } from '../../../src/workflow/drag/anchor'
import { centerOf, detectDragDirection, evaluateCandidates, projectGridOrder } from '../../../src/workflow/drag/collision'
import type { RectBox } from '../../../src/workflow/drag/types'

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

describe('real-time 2D drag engine', () => {
  it('detects direction and moves forward/backward in the same row', () => {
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

    // After forward projection, 'b' now occupies slot 0 (left: 0) and 'a' occupies slot 1 (left: 220)
    const updatedRects = new Map(rects)
    updatedRects.set('b', rects.get('a')!)
    updatedRects.set('a', rects.get('b')!)
    const slot0Center = centerOf(updatedRects.get('b')!)
    const backward = projectGridOrder(
      forward.projectedOrder,
      'a',
      { x: slot0Center.x - 10, y: slot0Center.y },
      { left: 0, top: 0, width: 200, height: 140 },
      updatedRects,
      { x: bCenter.x, y: bCenter.y },
      'b'
    )
    expect(backward.changed).toBe(true)
    expect(backward.projectedOrder).toEqual(order)
  })

  it('supports cross-row 2D grid moves and to-start/to-end', () => {
    const rects = gridRects()
    const order = ['a', 'b', 'c', 'd', 'e', 'f']
    const eCenter = centerOf(rects.get('e')!)
    const crossRow = projectGridOrder(
      order,
      'a',
      eCenter,
      { left: eCenter.x - 100, top: eCenter.y - 70, width: 200, height: 140 },
      rects,
      { x: 100, y: 70 },
      null
    )
    expect(crossRow.changed).toBe(true)
    expect(crossRow.projectedOrder[4]).toBe('a')

    expect(moveToEdge(order, 'd', 'start')).toEqual(['d', 'a', 'b', 'c', 'e', 'f'])
    expect(moveToEdge(order, 'a', 'end')).toEqual(['b', 'c', 'd', 'e', 'f', 'a'])
    expect(moveGlobalByIndex(order, 'f', 1)).toEqual(['a', 'f', 'b', 'c', 'd', 'e'])
  })

  it('prevents boundary oscillation when pointer is stationary or barely crosses edge', () => {
    const rects = gridRects()
    const order = ['a', 'b', 'c', 'd', 'e', 'f']
    const stationary = projectGridOrder(
      order,
      'a',
      { x: 225, y: 70 },
      { left: 125, top: 0, width: 200, height: 140 },
      rects,
      { x: 225, y: 70 },
      'a'
    )
    expect(detectDragDirection({ x: 225, y: 70 }, { x: 225, y: 70 })).toBe('none')
    expect(stationary.changed).toBe(false)
  })

  it('handles blank space outside max reach and unequal card sizes', () => {
    const rects = new Map<string, RectBox>([
      ['a', { left: 0, top: 0, width: 180, height: 120 }],
      ['b', { left: 200, top: 0, width: 320, height: 220 }],
    ])
    const farAway = projectGridOrder(
      ['a', 'b'],
      'a',
      { x: 2500, y: 2500 },
      { left: 2400, top: 2400, width: 180, height: 120 },
      rects,
      { x: 100, y: 60 },
      null
    )
    expect(farAway.changed).toBe(false)
    const candidates = evaluateCandidates(['a', 'b'], 'a', { x: 350, y: 100 }, { left: 250, top: 10, width: 180, height: 120 }, rects)
    expect(candidates[0].pointerInside).toBe(true)
  })

  it('builds and applies conflict-safe anchor moves across concurrent tab edits', () => {
    const draft = ['b', 'c', 'a', 'd']
    const op = buildAnchorMove('pinned', draft, 'a')
    expect(op).toEqual({ groupId: 'pinned', movedId: 'a', previousNeighborId: 'c', nextNeighborId: 'd' })

    // Another tab added 'x' at the front while keeping 'c' and 'd'
    const concurrentLatest = ['x', 'b', 'a', 'c', 'd']
    expect(applyAnchorMove(concurrentLatest, op!)).toEqual(['x', 'b', 'c', 'a', 'd'])
  })
})

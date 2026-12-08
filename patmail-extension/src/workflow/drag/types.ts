export type DragPhase = 'idle' | 'armed' | 'dragging' | 'settling' | 'cancelled'

export type SortInteractionMode =
  | 'idle'
  | 'pointer-armed'
  | 'pointer-dragging'
  | 'pointer-settling'
  | 'pointer-reverting'
  | 'keyboard-sorting'

export type SortTransactionSource = 'pointer' | 'keyboard' | 'button' | 'edge'

export interface Point2D {
  x: number
  y: number
}

export interface RectBox {
  left: number
  top: number
  width: number
  height: number
}

export type ContainerBounds = RectBox

export interface SlotGeometry extends RectBox {
  slotIndex: number
  centerX: number
  centerY: number
  row: number
  col: number
}

export interface InsertionTarget {
  slotIndex: number
  row: number
  col: number
}

export type DisplacementKind = 'same-row' | 'same-col' | 'cross-row'

export interface VisualTransformEntry {
  dx: number
  dy: number
  kind: DisplacementKind
  durationMs: number
}

export type VisualTransformMap = Readonly<Record<string, VisualTransformEntry>>

export type DragDirection = 'up' | 'down' | 'left' | 'right' | 'none'

export interface DragSessionState {
  sessionId: string
  activeId: string
  sourceGroupId: string
  initialOrder: string[]
  projectedOrder: string[]
  initialIndex: number
  projectedIndex: number
  pointerPosition: Point2D
  pointerOffset: Point2D
  activeRect: RectBox
  layoutRects: ReadonlyMap<string, RectBox>
  previousCollisionTarget: string | null
  dragDirection: DragDirection
  scrollOffset: Point2D
  preferenceRevision: number
}

export interface CollisionCandidate {
  id: string
  index: number
  rect: RectBox
  pointerInside: boolean
  centerDistSq: number
  cornerDistSq: number
  intersectionArea: number
  intersectionRatio: number
}

export interface CollisionProjectionResult {
  targetId: string | null
  targetIndex: number
  projectedOrder: string[]
  direction: DragDirection
  changed: boolean
}

export interface SlotResolutionResult {
  targetSlotIndex: number
  target: InsertionTarget
  direction: DragDirection
  changed: boolean
  outsideContainer: boolean
}

export interface AnchorMoveOp {
  groupId: string
  movedId: string
  previousNeighborId: string | null
  nextNeighborId: string | null
}

export interface SortTransaction {
  operationId: string
  sessionId: number
  groupId: string
  activeId: string
  initialOrder: string[]
  targetOrder: string[]
  anchor: AnchorMoveOp | null
  source: SortTransactionSource
}

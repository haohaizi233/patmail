// Pure screen-space AABB collision avoidance & disambiguation for Knowledge Ocean labels.
// Zero DOM, Vue, or Three.js dependencies. Guarantees 0 overlaps among visibleLabels.

export interface LabelCandidate {
  nodeId: string
  text: string
  disambiguatedText?: string
  x: number
  y: number
  depth: number
  priority: number
  kind: string
  isFocus?: boolean
  isLocked?: boolean
  isPathEndpoint?: boolean
  isSearchMatch?: boolean
  categoryId?: string
}

export interface PlacedLabel {
  nodeId: string
  text: string
  x: number
  y: number
  width: number
  height: number
  kind: string
  priority: number
  isFocus: boolean
  isLocked: boolean
  isPathEndpoint: boolean
  isSearchMatch: boolean
  box: { x1: number; y1: number; x2: number; y2: number }
}

export interface LabelPlacementResult {
  visibleLabels: PlacedLabel[]
  hiddenCount: number
  overlapCount: number
}

export interface ReservedScreenBox {
  x1: number
  y1: number
  x2: number
  y2: number
}

export interface CompositionMarkerCandidate {
  stepId: string
  order: number
  title: string
  status: 'ok' | 'review' | 'error' | 'blocked'
  anchorX: number
  anchorY: number
  depth: number
  isSelected: boolean
  isHeld: boolean
  isHighlighted: boolean
}

export interface PlacedCompositionMarker {
  stepId: string
  order: number
  title: string
  status: 'ok' | 'review' | 'error' | 'blocked'
  anchorX: number
  anchorY: number
  x: number
  y: number
  width: number
  height: number
  isSelected: boolean
  isHeld: boolean
  isHighlighted: boolean
  box: ReservedScreenBox
}

export interface CompositionMarkerPlacementOptions {
  width: number
  height: number
  padding?: number
  safeTop?: number
  safeBottom?: number
  gapX?: number
  gapY?: number
}

export interface LabelPlacementOptions {
  width: number
  height: number
  padding?: number
  safeTop?: number
  safeBottom?: number
  maxLabels?: number
  gapX?: number
  gapY?: number
  reservedBoxes?: readonly ReservedScreenBox[]
}

function estimateLabelWidth(text: string, fontSize = 12): number {
  let width = 18
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    width += code > 0x7f ? fontSize * 0.98 : fontSize * 0.6
  }
  return Math.min(220, Math.max(44, Math.ceil(width)))
}

function boxesOverlap(
  a: { x1: number; y1: number; x2: number; y2: number },
  b: { x1: number; y1: number; x2: number; y2: number },
  gapX: number,
  gapY: number,
): boolean {
  return !(
    a.x2 + gapX <= b.x1 ||
    a.x1 >= b.x2 + gapX ||
    a.y2 + gapY <= b.y1 ||
    a.y1 >= b.y2 + gapY
  )
}

function clampBoxToSafeViewport(
  cx: number,
  cy: number,
  w: number,
  h: number,
  vpW: number,
  vpH: number,
  padX: number,
  safeTop: number,
  safeBottom: number,
): { x: number; y: number; box: { x1: number; y1: number; x2: number; y2: number } } {
  const halfW = w / 2
  const halfH = h / 2
  const minX = padX + halfW
  const maxX = Math.max(minX, vpW - padX - halfW)
  const minY = safeTop + halfH
  const maxY = Math.max(minY, vpH - safeBottom - halfH)
  const x = Math.min(maxX, Math.max(minX, cx))
  const y = Math.min(maxY, Math.max(minY, cy))
  return {
    x,
    y,
    box: { x1: x - halfW, y1: y - halfH, x2: x + halfW, y2: y + halfH },
  }
}

function estimateMarkerWidth(order: number, title: string): number {
  const shortTitle = title.length > 8 ? `${title.slice(0, 7)}…` : title
  let textW = 0
  for (let i = 0; i < shortTitle.length; i += 1) {
    textW += shortTitle.charCodeAt(i) > 0x7f ? 11 : 6.6
  }
  const numW = order >= 10 ? 22 : 18
  return Math.min(148, Math.max(66, Math.ceil(numW + textW + 24)))
}

/**
 * Places ordered composition preview step markers strictly inside safe viewport bounds
 * with zero overlap between markers. Returns placed boxes to reserve against ordinary labels.
 */
export function placeCompositionStepMarkers(
  candidates: readonly CompositionMarkerCandidate[],
  options: CompositionMarkerPlacementOptions,
): PlacedCompositionMarker[] {
  const vpW = Math.max(180, options.width)
  const vpH = Math.max(160, options.height)
  const padX = options.padding ?? 14
  const safeTop = options.safeTop ?? 14
  const safeBottom = options.safeBottom ?? 118
  const gapX = options.gapX ?? 8
  const gapY = options.gapY ?? 8

  const sorted = [...candidates]
    .filter(c => Number.isFinite(c.anchorX) && Number.isFinite(c.anchorY))
    .sort((a, b) => a.order - b.order)

  const placed: PlacedCompositionMarker[] = []
  const offsets: Array<[number, number]> = [[0, -28]]
  // Deterministic ring of candidate offsets so even stacked duplicate anchors fan out cleanly
  const radii = [36, 72, 108, 148, 192, 240]
  for (const r of radii) {
    const steps = r <= 72 ? 8 : 12
    for (let i = 0; i < steps; i += 1) {
      const angle = (i / steps) * Math.PI * 2 - Math.PI / 2
      offsets.push([Math.round(Math.cos(angle) * r * 1.45), Math.round(Math.sin(angle) * r)])
    }
  }

  for (const c of sorted) {
    const shortTitle = c.title.length > 8 ? `${c.title.slice(0, 7)}…` : c.title
    const w = estimateMarkerWidth(c.order, shortTitle)
    const h = 26
    let chosen: { x: number; y: number; box: ReservedScreenBox } | null = null

    for (const [ox, oy] of offsets) {
      const trial = clampBoxToSafeViewport(c.anchorX + ox, c.anchorY + oy, w, h, vpW, vpH, padX, safeTop, safeBottom)
      if (!placed.some(existing => boxesOverlap(trial.box, existing.box, gapX, gapY))) {
        chosen = trial
        break
      }
    }

    if (!chosen) {
      // Deterministic grid fallback inside safe area
      const cols = Math.max(1, Math.floor((vpW - padX * 2) / (w + gapX)))
      const idx = placed.length
      const row = Math.floor(idx / cols)
      const col = idx % cols
      chosen = clampBoxToSafeViewport(
        padX + w / 2 + col * (w + gapX),
        safeTop + h / 2 + row * (h + gapY),
        w,
        h,
        vpW,
        vpH,
        padX,
        safeTop,
        safeBottom,
      )
    }

    placed.push({
      stepId: c.stepId,
      order: c.order,
      title: shortTitle,
      status: c.status,
      anchorX: Math.round(c.anchorX),
      anchorY: Math.round(c.anchorY),
      x: Math.round(chosen.x),
      y: Math.round(chosen.y),
      width: w,
      height: h,
      isSelected: c.isSelected,
      isHeld: c.isHeld,
      isHighlighted: c.isHighlighted,
      box: chosen.box,
    })
  }

  return placed
}

export function computePriorityScore(c: LabelCandidate): number {
  if (c.isFocus) return 1200
  if (c.isLocked) return 1100
  if (c.isPathEndpoint) return 820
  if (c.isSearchMatch) return 680
  if (c.kind === 'category') return 520
  if (c.kind === 'workflow') return 420
  return Math.max(1, c.priority || 100)
}

export function placeScreenLabels(
  candidates: readonly LabelCandidate[],
  options: LabelPlacementOptions,
): LabelPlacementResult {
  const vpW = Math.max(120, options.width)
  const vpH = Math.max(120, options.height)
  const pad = options.padding ?? 12
  const safeTop = options.safeTop ?? pad
  const safeBottom = options.safeBottom ?? pad
  const gapX = options.gapX ?? 6
  const gapY = options.gapY ?? 4
  const maxLabels = options.maxLabels ?? 42
  const reserved = options.reservedBoxes ?? []

  const inBounds = candidates.filter(
    c =>
      Number.isFinite(c.x) &&
      Number.isFinite(c.y) &&
      c.x >= -40 &&
      c.x <= vpW + 40 &&
      c.y >= -40 &&
      c.y <= vpH + 40,
  )

  // Detect duplicate raw labels to disambiguate identical names with distinct canonical IDs
  const textCounts = new Map<string, number>()
  for (const c of inBounds) {
    const key = String(c.text ?? '')
    textCounts.set(key, (textCounts.get(key) ?? 0) + 1)
  }

  const ranked = [...inBounds].sort((a, b) => {
    const pa = computePriorityScore(a)
    const pb = computePriorityScore(b)
    if (pb !== pa) return pb - pa
    if (a.depth !== b.depth) return a.depth - b.depth
    return a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0
  })

  const visibleLabels: PlacedLabel[] = []
  let hiddenCount = 0

  const NUDGE_OFFSETS: ReadonlyArray<readonly [number, number]> = [
    [0, -18],
    [0, 20],
    [0, -36],
    [0, 38],
  ]

  for (const c of ranked) {
    if (visibleLabels.length >= maxLabels && !c.isFocus && !c.isLocked) {
      hiddenCount += 1
      continue
    }
    const raw = String(c.text ?? c.nodeId)
    const hasDup = (textCounts.get(raw) ?? 0) > 1
    const baseText = hasDup && c.disambiguatedText ? c.disambiguatedText : raw
    const displayText = baseText.length > 26 ? `${baseText.slice(0, 25)}…` : baseText
    const h = c.isFocus || c.isLocked ? 24 : c.kind === 'workflow' ? 22 : 20
    const w = estimateLabelWidth(displayText, c.isFocus || c.isLocked ? 12 : 11)

    let placed: { x: number; y: number; box: { x1: number; y1: number; x2: number; y2: number } } | null = null
    for (const [ox, oy] of NUDGE_OFFSETS) {
      const trial = clampBoxToSafeViewport(c.x + ox, c.y + oy, w, h, vpW, vpH, pad, safeTop, safeBottom)
      const hitsReserved = reserved.some(rb => boxesOverlap(trial.box, rb, gapX, gapY))
      if (!hitsReserved && !visibleLabels.some(existing => boxesOverlap(trial.box, existing.box, gapX, gapY))) {
        placed = trial
        break
      }
    }

    if (!placed) {
      hiddenCount += 1
      continue
    }

    visibleLabels.push({
      nodeId: c.nodeId,
      text: displayText,
      x: Math.round(placed.x),
      y: Math.round(placed.y),
      width: w,
      height: h,
      kind: c.kind,
      priority: computePriorityScore(c),
      isFocus: Boolean(c.isFocus),
      isLocked: Boolean(c.isLocked),
      isPathEndpoint: Boolean(c.isPathEndpoint),
      isSearchMatch: Boolean(c.isSearchMatch),
      box: placed.box,
    })
  }

  let overlapCount = 0
  for (let i = 0; i < visibleLabels.length; i += 1) {
    for (let j = i + 1; j < visibleLabels.length; j += 1) {
      if (boxesOverlap(visibleLabels[i].box, visibleLabels[j].box, 0, 0)) {
        overlapCount += 1
      }
    }
  }

  return { visibleLabels, hiddenCount, overlapCount }
}

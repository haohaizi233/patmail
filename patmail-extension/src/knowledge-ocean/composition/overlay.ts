// Pure view-model builder deriving the shared 3D/2D ocean composition overlay strictly
// from draft.bindings + assessment + current layout coordinates.
// Never mutates v2 projection, layout, or proofStore.

import type { OceanDomainView } from '../ocean-domain-view.mjs'
import { normalizeCapabilityGraphId } from './catalog-adapter'
import type {
  Compatibility,
  CompositionOverlayLink,
  CompositionOverlayStep,
  CompositionVisualOverlay,
  DraftSnapshot,
  PreviewAssessment,
  ReviewState,
} from './types'

export interface CompositionOverlayInteraction {
  selectedStepId?: string | null
  heldStepId?: string | null
  previewCandidate?: {
    fromStepId: string
    fromOutput: string
    toStepId: string | null
    toCapabilityId: string
    toParameter: string
    compatibility: Compatibility
    review: ReviewState
    reason?: string
  } | null
}

function offsetDuplicatePosition(
  base: [number, number, number],
  dupIndex: number,
  stepOrder: number,
): [number, number, number] {
  if (dupIndex === 0) return [base[0], base[1] + 0.35, base[2]]
  const angle = (dupIndex * Math.PI) / 3 + stepOrder * 0.25
  const r = 1.15 + dupIndex * 0.35
  return [base[0] + Math.cos(angle) * r, base[1] + 0.55 + dupIndex * 0.18, base[2] + Math.sin(angle) * r]
}

export function deriveCompositionOverlay(
  draft: DraftSnapshot,
  assessment: PreviewAssessment,
  domainView: OceanDomainView | null,
  interaction: CompositionOverlayInteraction = {},
): CompositionVisualOverlay {
  const active = draft.steps.length > 0 || Boolean(interaction.previewCandidate)
  if (!active) {
    return {
      active: false,
      steps: [],
      links: [],
      brokenLinks: [],
      previewLink: null,
      heldStepId: null,
      selectedStepId: null,
      offGraphSteps: [],
    }
  }

  const posByNodeId = new Map<string, [number, number, number]>()
  for (const p of domainView?.layout?.placements ?? []) {
    posByNodeId.set(p.nodeId, p.position)
  }

  const heldStepId = interaction.heldStepId ?? null
  const selectedStepId = interaction.selectedStepId ?? null

  // Collect held step's directly connected upstream & downstream links/steps
  const highlightedSteps = new Set<string>()
  const highlightedLinkIds = new Set<string>()
  if (heldStepId) {
    highlightedSteps.add(heldStepId)
    for (const s of draft.steps) {
      for (const [paramKey, b] of Object.entries(s.bindings)) {
        if (b.source !== 'step') continue
        const lid = `draft:${b.stepId}:${b.path}->${s.stepId}:${paramKey}`
        if (s.stepId === heldStepId || b.stepId === heldStepId) {
          highlightedSteps.add(s.stepId)
          highlightedSteps.add(b.stepId)
          highlightedLinkIds.add(lid)
        }
      }
    }
  }

  const dupCounter = new Map<string, number>()
  const stepStatusById = new Map<string, CompositionOverlayStep['status']>()
  for (const s of draft.steps) {
    const diags = assessment.diagnostics.filter(d => d.stepId === s.stepId)
    if (diags.some(d => d.code === 'BLOCKED_OPERATION_TYPE' || d.code === 'RESTRICTED_CAPABILITY')) {
      stepStatusById.set(s.stepId, 'blocked')
    } else if (diags.some(d => d.level === 'error')) {
      stepStatusById.set(s.stepId, 'error')
    } else if (diags.some(d => d.level === 'warning')) {
      stepStatusById.set(s.stepId, 'review')
    } else {
      stepStatusById.set(s.stepId, 'ok')
    }
  }

  const stepById = new Map<string, CompositionOverlayStep>()
  const steps: CompositionOverlayStep[] = draft.steps.map((s, idx) => {
    const graphNodeId = normalizeCapabilityGraphId(s.capabilityId)
    const dupIdx = dupCounter.get(graphNodeId) ?? 0
    dupCounter.set(graphNodeId, dupIdx + 1)
    const basePos = posByNodeId.get(graphNodeId) ?? null
    const worldPosition = basePos ? offsetDuplicatePosition(basePos, dupIdx, idx) : null
    const ov: CompositionOverlayStep = {
      stepId: s.stepId,
      order: idx + 1,
      capabilityId: s.capabilityId,
      graphNodeId,
      title: s.title,
      duplicateIndex: dupIdx,
      hasGraphAnchor: basePos !== null,
      worldPosition,
      status: stepStatusById.get(s.stepId) ?? 'ok',
      isSelected: selectedStepId === s.stepId,
      isHeld: heldStepId === s.stepId,
      isHighlighted: !heldStepId || highlightedSteps.has(s.stepId),
    }
    stepById.set(s.stepId, ov)
    return ov
  })

  // Derive confirmed preview links strictly from draft.bindings; separate broken/dangling refs
  const links: CompositionOverlayLink[] = []
  const brokenLinks: CompositionOverlayLink[] = []
  for (const s of draft.steps) {
    for (const [paramKey, b] of Object.entries(s.bindings)) {
      if (b.source !== 'step') continue
      const fromOv = stepById.get(b.stepId)
      const toOv = stepById.get(s.stepId)
      const id = `draft:${b.stepId}:${b.path}->${s.stepId}:${paramKey}`
      const linkDiags = assessment.diagnostics.filter(
        d => d.link?.from.stepId === b.stepId && d.link?.to.stepId === s.stepId && d.link?.to.parameter === paramKey,
      )
      if (!fromOv) {
        const brokenInfo = s.brokenBindings?.[paramKey]
        brokenLinks.push({
          id,
          fromStepId: b.stepId,
          toStepId: s.stepId,
          fromGraphNodeId: '',
          toGraphNodeId: toOv?.graphNodeId ?? '',
          fromOutput: b.path,
          toParameter: paramKey,
          fromPosition: null,
          toPosition: toOv?.worldPosition ?? null,
          origin: 'draft',
          compatibility: 'mismatch',
          review: 'blocked',
          label: `失效 · ${brokenInfo?.previousStepTitle ?? b.stepId}.${b.path} → ${paramKey}`,
          reason: linkDiags[0]?.message ?? `上游步骤 ${b.stepId} 已移除，失去来源`,
          isHighlighted: !heldStepId || highlightedLinkIds.has(id) || s.stepId === heldStepId,
          isBroken: true,
        })
        continue
      }
      const hasErr = linkDiags.some(d => d.level === 'error')
      const hasUnknownType = linkDiags.some(
        d => d.code === 'TYPE_COMPATIBILITY_UNKNOWN' || d.code === 'UNDECLARED_NESTED_PATH',
      )
      const hasWarn = linkDiags.some(d => d.level === 'warning')
      links.push({
        id,
        fromStepId: b.stepId,
        toStepId: s.stepId,
        fromGraphNodeId: fromOv.graphNodeId,
        toGraphNodeId: toOv?.graphNodeId ?? '',
        fromOutput: b.path,
        toParameter: paramKey,
        fromPosition: fromOv.worldPosition,
        toPosition: toOv?.worldPosition ?? null,
        origin: 'draft',
        compatibility: hasErr ? 'mismatch' : hasUnknownType ? 'unknown' : 'match',
        review: hasErr ? 'blocked' : hasWarn ? 'needs_review' : 'clear',
        label: `预演 · ${b.path} → ${paramKey}`,
        reason: linkDiags[0]?.message,
        isHighlighted: !heldStepId || highlightedLinkIds.has(id),
      })
    }
  }

  let previewLink: CompositionOverlayLink | null = null
  if (interaction.previewCandidate) {
    const pc = interaction.previewCandidate
    const fromOv = stepById.get(pc.fromStepId)
    const toGraphNodeId = normalizeCapabilityGraphId(pc.toCapabilityId)
    const toOv = pc.toStepId ? stepById.get(pc.toStepId) : null
    const toPos = toOv?.worldPosition ?? (posByNodeId.get(toGraphNodeId) ? offsetDuplicatePosition(posByNodeId.get(toGraphNodeId)!, 0, steps.length) : null)
    previewLink = {
      id: `preview:${pc.fromStepId}:${pc.fromOutput}->${pc.toStepId ?? pc.toCapabilityId}:${pc.toParameter}`,
      fromStepId: pc.fromStepId,
      toStepId: pc.toStepId ?? pc.toCapabilityId,
      fromGraphNodeId: fromOv?.graphNodeId ?? '',
      toGraphNodeId,
      fromOutput: pc.fromOutput,
      toParameter: pc.toParameter,
      fromPosition: fromOv?.worldPosition ?? null,
      toPosition: toPos,
      origin: 'suggested',
      compatibility: pc.compatibility,
      review: pc.review,
      label: `候选 · ${pc.fromOutput} → ${pc.toParameter}`,
      reason: pc.reason,
      isHighlighted: true,
    }
  }

  return {
    active: true,
    steps,
    links,
    brokenLinks,
    previewLink,
    heldStepId,
    selectedStepId,
    offGraphSteps: steps.filter(s => !s.hasGraphAnchor),
  }
}

export function computeCompositionFocusCameraPatch(
  overlay: CompositionVisualOverlay | null,
  domainView: OceanDomainView | null,
): { panX: number; panY: number; zoom: number; yaw: number; pitch: number } | null {
  if (!domainView) return null
  const positions: Array<[number, number, number]> = []
  if (overlay) {
    for (const s of overlay.steps) {
      if (s.worldPosition) positions.push(s.worldPosition)
    }
  }
  if (positions.length === 0) {
    for (const p of domainView.layout?.placements ?? []) {
      if (p.nodeId.startsWith('capability:')) positions.push(p.position)
    }
  }
  if (positions.length === 0) return null

  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  for (const [x, y] of positions) {
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (y < minY) minY = y
    if (y > maxY) maxY = y
  }
  const cx = (minX + maxX) / 2
  const cy = (minY + maxY) / 2
  const span = Math.max(maxX - minX, maxY - minY, 2)
  const look = domainView.layout.cameraPilot.lookAt
  const zoom = Math.max(0.85, Math.min(2.15, 11.5 / Math.max(5.5, span + 3.2)))
  return {
    panX: Math.max(-30, Math.min(30, cx - look[0])),
    panY: Math.max(-20, Math.min(20, cy - look[1])),
    zoom: Number(zoom.toFixed(3)),
    yaw: 0,
    pitch: 0,
  }
}

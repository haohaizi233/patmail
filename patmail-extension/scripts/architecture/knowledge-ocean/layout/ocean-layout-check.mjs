// Pure, browser-safe layout & projection validator for Phase 14.1.

import {
  LAYOUT_ALGORITHM_VERSION,
  LAYOUT_SCHEMA_VERSION,
  RESOLUTION_RANK,
  canonicalJson,
  compareStable,
  isTraversableDependencyEdge,
  sha256HexPure,
  worstResolution,
} from '../ocean-rules.mjs'
import { createOceanSelectors } from '../ocean-selectors.mjs'
import { computeProjectionDigest } from './ocean-projection.mjs'

function isFiniteNonNegZero(v) {
  return typeof v === 'number' && Number.isFinite(v) && !Object.is(v, -0)
}

export function validateLayoutBundle(bundle, snapshot = undefined) {
  const errors = []
  const push = (code, reason, safeLocation = 'layout') => {
    errors.push({ code, reason, safeLocation })
  }

  if (!bundle || typeof bundle !== 'object') {
    push('INVALID_BUNDLE', 'Layout bundle must be an object')
    return { ok: false, errors }
  }
  const { manifest, projection, layout } = bundle
  if (!manifest || typeof manifest !== 'object') {
    push('MISSING_MANIFEST', 'Layout bundle is missing manifest', 'manifest')
    return { ok: false, errors }
  }
  if (manifest.schemaVersion !== LAYOUT_SCHEMA_VERSION) {
    push('SCHEMA_VERSION_UNSUPPORTED', `Unsupported layout schemaVersion ${String(manifest.schemaVersion)}`, 'manifest.schemaVersion')
  }
  if (manifest.algorithmVersion !== LAYOUT_ALGORITHM_VERSION) {
    push(
      'ALGORITHM_VERSION_UNSUPPORTED',
      `Unsupported algorithmVersion ${String(manifest.algorithmVersion)}`,
      'manifest.algorithmVersion',
    )
  }
  if (!projection || !Array.isArray(projection.visibleNodes) || !Array.isArray(projection.displayLinks)) {
    push('INVALID_PROJECTION', 'projection must contain visibleNodes and displayLinks arrays', 'projection')
    return { ok: false, errors }
  }
  if (!layout || !Array.isArray(layout.placements) || !Array.isArray(layout.anchors)) {
    push('INVALID_LAYOUT', 'layout must contain placements and anchors arrays', 'layout')
    return { ok: false, errors }
  }

  // Validate projection config bounds (required) & projectionDigest linkage
  if (!projection.config || typeof projection.config !== 'object') {
    push('MISSING_PROJECTION_CONFIG', 'projection.config is required', 'projection.config')
  } else {
    const c = projection.config
    if (!Number.isInteger(c.depth) || c.depth < 1 || c.depth > 64) {
      push('INVALID_CONFIG_DEPTH', `projection.config.depth out of bounds: ${String(c.depth)}`, 'projection.config.depth')
    }
    if (!Number.isInteger(c.visitLimit) || c.visitLimit < 1 || c.visitLimit > 100_000) {
      push('INVALID_CONFIG_LIMIT', `projection.config.visitLimit out of bounds: ${String(c.visitLimit)}`, 'projection.config.visitLimit')
    }
    if (!Number.isInteger(c.maxAlternatives) || c.maxAlternatives < 1 || c.maxAlternatives > 50) {
      push('INVALID_CONFIG_ALTERNATIVES', `projection.config.maxAlternatives out of bounds: ${String(c.maxAlternatives)}`, 'projection.config.maxAlternatives')
    }
    if (!Number.isInteger(c.maxHighlightLinks) || c.maxHighlightLinks < 1 || c.maxHighlightLinks > 1_000) {
      push('INVALID_CONFIG_HIGHLIGHT', `projection.config.maxHighlightLinks out of bounds: ${String(c.maxHighlightLinks)}`, 'projection.config.maxHighlightLinks')
    }
  }
  if (typeof projection.projectionDigest === 'string' && manifest.projectionDigest !== projection.projectionDigest) {
    push('PROJECTION_DIGEST_MISMATCH', 'manifest.projectionDigest does not match projection.projectionDigest', 'manifest.projectionDigest')
  }
  if (projection.stats && Array.isArray(projection.workflowSummaries)) {
    const expectedProjDigest = computeProjectionDigest(projection)
    if (projection.projectionDigest !== expectedProjDigest) {
      push('PROJECTION_PAYLOAD_DIGEST_MISMATCH', 'projection.projectionDigest does not match projection payload', 'projection.projectionDigest')
    }
  }

  const visibleNodeIds = new Set()
  for (const n of projection.visibleNodes) {
    if (!n || typeof n.id !== 'string' || !n.id) {
      push('INVALID_NODE', 'Visible node missing valid id', 'projection.visibleNodes')
      continue
    }
    if (visibleNodeIds.has(n.id)) {
      push('DUPLICATE_VISIBLE_NODE', `Duplicate visible node id: ${n.id}`, n.id)
    }
    visibleNodeIds.add(n.id)
  }

  const placementIds = new Set()
  for (const p of layout.placements) {
    if (!p || typeof p.nodeId !== 'string' || !p.nodeId) {
      push('INVALID_PLACEMENT', 'Placement missing valid nodeId', 'layout.placements')
      continue
    }
    if (placementIds.has(p.nodeId)) {
      push('DUPLICATE_PLACEMENT', `Duplicate placement nodeId: ${p.nodeId}`, p.nodeId)
    }
    placementIds.add(p.nodeId)
    if (!Array.isArray(p.position) || p.position.length !== 3 || !p.position.every(isFiniteNonNegZero)) {
      push('INVALID_COORDINATE', `Placement position must be 3 finite non-(-0) numbers`, p.nodeId)
    }
    if (typeof p.radius !== 'number' || !Number.isFinite(p.radius) || p.radius <= 0) {
      push('INVALID_RADIUS', 'Placement radius must be a positive finite number', p.nodeId)
    }
    if (!visibleNodeIds.has(p.nodeId)) {
      push('ORPHAN_PLACEMENT', `Placement references unknown visible node: ${p.nodeId}`, p.nodeId)
    }
  }

  for (const id of visibleNodeIds) {
    if (!placementIds.has(id)) {
      push('MISSING_PLACEMENT', `Visible node missing placement: ${id}`, id)
    }
  }

  // Validate layout.anchors uniqueness, coordinates, and reference to visible workflow nodes
  const visibleWorkflowIds = new Set(projection.visibleNodes.filter(n => n.kind === 'workflow').map(n => n.id))
  const anchorIds = new Set()
  for (const a of layout.anchors) {
    if (!a || typeof a.workflowId !== 'string' || !a.workflowId) {
      push('INVALID_ANCHOR', 'Anchor missing valid workflowId', 'layout.anchors')
      continue
    }
    if (anchorIds.has(a.workflowId)) {
      push('DUPLICATE_ANCHOR', `Duplicate anchor workflowId: ${a.workflowId}`, a.workflowId)
    }
    anchorIds.add(a.workflowId)
    if (!visibleWorkflowIds.has(a.workflowId)) {
      push('UNKNOWN_ANCHOR_WORKFLOW', `Anchor references unknown visible workflow: ${a.workflowId}`, a.workflowId)
    }
    if (!Array.isArray(a.position) || a.position.length !== 3 || !a.position.every(isFiniteNonNegZero)) {
      push('INVALID_ANCHOR_COORDINATE', 'Anchor position must be 3 finite non-(-0) numbers', a.workflowId)
    }
  }

  // Validate manifest.counts consistency when present
  if (manifest.counts && typeof manifest.counts === 'object') {
    const expectedCounts = {
      placements: layout.placements.length,
      anchors: layout.anchors.length,
      clusters: Array.isArray(layout.clusters) ? layout.clusters.length : 0,
      displayLinks: projection.displayLinks.length,
      unverifiedLinks: Array.isArray(projection.unverifiedLinks) ? projection.unverifiedLinks.length : 0,
    }
    for (const [key, expected] of Object.entries(expectedCounts)) {
      if (manifest.counts[key] !== undefined && manifest.counts[key] !== expected) {
        push('MANIFEST_COUNT_MISMATCH', `manifest.counts.${key} (${String(manifest.counts[key])}) !== ${String(expected)}`, `manifest.counts.${key}`)
      }
    }
  }

  const evRefs = projection.evidenceRefs ?? {}
  const linkIds = new Set()
  for (const link of projection.displayLinks) {
    if (!link || typeof link.id !== 'string' || !link.id) {
      push('INVALID_DISPLAY_LINK', 'Display link missing id', 'projection.displayLinks')
      continue
    }
    if (linkIds.has(link.id)) {
      push('DUPLICATE_DISPLAY_LINK', `Duplicate display link id: ${link.id}`, link.id)
    }
    linkIds.add(link.id)
    if (!visibleNodeIds.has(link.source) || !visibleNodeIds.has(link.target)) {
      push('DANGLING_DISPLAY_LINK', `Display link ${link.id} references missing visible node`, link.id)
    }
    if (!Array.isArray(link.proofs) || link.proofs.length === 0) {
      push('MISSING_LINK_PROOF', `Display link ${link.id} must have at least one proof`, link.id)
      continue
    }
    for (const proof of link.proofs) {
      if (!Object.hasOwn(RESOLUTION_RANK, proof.resolution)) {
        push('INVALID_PROOF_GRADE', `Invalid proof resolution: ${String(proof.resolution)}`, link.id)
      }
      if (link.source.startsWith('workflow:') && proof.workflowId && proof.workflowId !== link.source) {
        push('PROOF_OWNER_MISMATCH', `Proof workflowId ${proof.workflowId} does not match source workflow ${link.source}`, link.id)
      }
      if (Array.isArray(link.workflowIds) && proof.workflowId && !link.workflowIds.includes(proof.workflowId)) {
        push('PROOF_OWNER_NOT_IN_LINK', `Proof workflowId ${proof.workflowId} missing from link.workflowIds`, link.id)
      }
      if (!Array.isArray(proof.evidenceIds) || proof.evidenceIds.length === 0) {
        push('MISSING_PROOF_EVIDENCE', `Proof for ${link.id} missing evidenceIds`, link.id)
      } else {
        for (const evId of proof.evidenceIds) {
          if (!Object.hasOwn(evRefs, evId)) {
            push('DANGLING_PROOF_EVIDENCE', `Proof for ${link.id} references missing evidenceRef ${evId}`, link.id)
          }
        }
      }
    }
    const proofsWorst = worstResolution(link.proofs.map(p => p.resolution))
    if (!link.alternativesTruncated && link.resolution !== proofsWorst) {
      push('LINK_GRADE_MISMATCH', `Link ${link.id} resolution (${String(link.resolution)}) does not match proofs worst (${proofsWorst})`, link.id)
    } else if (link.alternativesTruncated && (RESOLUTION_RANK[link.resolution] ?? 3) < (RESOLUTION_RANK[proofsWorst] ?? 3)) {
      push('LINK_GRADE_INFLATED', `Link ${link.id} resolution (${String(link.resolution)}) inflates proofs worst (${proofsWorst})`, link.id)
    }
  }

  // Verify geometryDigest & layoutDigest
  const expectedGeomDigest = sha256HexPure(
    canonicalJson({
      schemaVersion: manifest.schemaVersion,
      algorithmVersion: manifest.algorithmVersion,
      view: manifest.view,
      seed: manifest.seed,
      placements: layout.placements,
      anchors: layout.anchors,
    }),
  )
  if (manifest.geometryDigest !== expectedGeomDigest) {
    push('GEOMETRY_DIGEST_MISMATCH', 'manifest.geometryDigest does not match layout geometry', 'manifest.geometryDigest')
  }

  const { layoutDigest, ...manifestCore } = manifest
  const expectedLayoutDigest = sha256HexPure(
    canonicalJson({ manifestCore, placements: layout.placements, anchors: layout.anchors }),
  )
  if (layoutDigest !== expectedLayoutDigest) {
    push('LAYOUT_DIGEST_MISMATCH', 'manifest.layoutDigest does not match bundle payload', 'manifest.layoutDigest')
  }

  // Cross-verify against source snapshot if provided
  if (snapshot && snapshot.graph) {
    if (snapshot.manifest?.contentDigest && manifest.sourceDigest !== snapshot.manifest.contentDigest) {
      push('SOURCE_DIGEST_MISMATCH', 'manifest.sourceDigest does not match source snapshot contentDigest', 'manifest.sourceDigest')
    }
    const nodeById = new Map((snapshot.graph.nodes ?? []).map(n => [n.id, n]))
    const edgeById = new Map(snapshot.graph.edges.map(e => [e.id, e]))
    let selectors = null
    const impactCache = new Map()
    const getReachableWorkflows = srcId => {
      let cached = impactCache.get(srcId)
      if (!cached) {
        if (!selectors) selectors = createOceanSelectors(snapshot.graph, snapshot.evidence ?? [])
        const maxLim = Math.max((snapshot.graph.nodes ?? []).length + 1, 100)
        cached = new Set(
          selectors.getImpact(srcId, {
            includeTypeOnly: projection.config?.includeTypeOnly === true,
            credibleOnly: true,
            limit: maxLim,
            maxDepth: maxLim,
          }).workflows,
        )
        impactCache.set(srcId, cached)
      }
      return cached
    }
    for (const link of projection.displayLinks) {
      for (const proof of link.proofs) {
        if (proof.workflowId) {
          const wfNode = nodeById.get(proof.workflowId)
          if (!wfNode || wfNode.kind !== 'workflow') {
            push('PROOF_UNKNOWN_WORKFLOW', `Proof workflowId ${proof.workflowId} is not a valid workflow node in snapshot`, link.id)
          } else if (!link.source.startsWith('workflow:')) {
            const owners = getReachableWorkflows(link.source)
            if (!owners.has(proof.workflowId)) {
              push('PROOF_OWNER_UNREACHABLE', `Proof workflowId ${proof.workflowId} cannot reach source ${link.source}`, link.id)
            }
          }
        }
        if (!Array.isArray(proof.sourceEdgeIds) || proof.sourceEdgeIds.length === 0) {
          push('EMPTY_SOURCE_PROOF', `Proof for ${link.id} has no sourceEdgeIds`, link.id)
          continue
        }
        let cursor = link.source
        const stepEdges = []
        let chainOk = true
        for (const eid of proof.sourceEdgeIds) {
          const edge = edgeById.get(eid)
          if (!edge || edge.from !== cursor) {
            push('BROKEN_SOURCE_PROOF', `Source proof chain broken at ${eid} for ${link.id}`, link.id)
            chainOk = false
            break
          }
          if (link.relation === 'dependency' && !isTraversableDependencyEdge(edge, projection.config?.includeTypeOnly)) {
            push('NON_DEPENDENCY_EDGE_IN_PROOF', `Edge ${eid} (${edge.kind}) is not allowed in dependency proof`, link.id)
          }
          stepEdges.push(edge)
          cursor = edge.to
        }
        if (cursor !== link.target) {
          push('SOURCE_PROOF_TARGET_MISMATCH', `Source proof for ${link.id} ends at ${cursor}, expected ${link.target}`, link.id)
        } else if (chainOk && stepEdges.length > 0) {
          const expectedGrade = worstResolution(stepEdges.map(e => e.resolution))
          if (proof.resolution !== expectedGrade) {
            push('PROOF_GRADE_MISMATCH', `Proof resolution (${proof.resolution}) does not match source edges worst (${expectedGrade})`, link.id)
          }
          const expectedEv = [...new Set(stepEdges.flatMap(e => e.evidenceIds ?? []))].sort(compareStable)
          const actualEv = [...new Set(proof.evidenceIds ?? [])].sort(compareStable)
          if (expectedEv.length !== actualEv.length || expectedEv.some((id, idx) => id !== actualEv[idx])) {
            push('PROOF_EVIDENCE_MISMATCH', `Proof evidenceIds do not match source edges evidenceIds`, link.id)
          }
        }
      }
    }
  }

  return { ok: errors.length === 0, errors }
}

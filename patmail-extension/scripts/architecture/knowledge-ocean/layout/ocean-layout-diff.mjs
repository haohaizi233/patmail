// Pure, browser-safe layout comparison & incremental stability metrics for Phase 14.1.

import { compareStable } from '../ocean-rules.mjs'
import { quantizeCoord } from './ocean-layout-core.mjs'

function percentile(sorted, p) {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * p)))
  return sorted[idx]
}

function summarizeDisplacements(items, diagonal) {
  const eucl = items.map(x => x.dist).sort((a, b) => a - b)
  const norm = diagonal > 1e-9 ? eucl.map(d => d / diagonal) : eucl.map(() => 0)
  return {
    count: items.length,
    p50Euclidean: quantizeCoord(percentile(eucl, 0.5)),
    p95Euclidean: quantizeCoord(percentile(eucl, 0.95)),
    maxEuclidean: quantizeCoord(eucl.length > 0 ? eucl[eucl.length - 1] : 0),
    p50Normalized: quantizeCoord(percentile(norm, 0.5)),
    p95Normalized: quantizeCoord(percentile(norm, 0.95)),
    maxNormalized: quantizeCoord(norm.length > 0 ? norm[norm.length - 1] : 0),
  }
}

export function compareLayouts(baseBundle, headBundle) {
  const basePlacements = new Map((baseBundle.layout?.placements ?? []).map(p => [p.nodeId, p]))
  const headPlacements = new Map((headBundle.layout?.placements ?? []).map(p => [p.nodeId, p]))
  const baseNodes = new Map((baseBundle.projection?.visibleNodes ?? []).map(n => [n.id, n]))
  const headNodes = new Map((headBundle.projection?.visibleNodes ?? []).map(n => [n.id, n]))

  const addedNodes = [...headPlacements.keys()].filter(id => !basePlacements.has(id)).sort(compareStable)
  const removedNodes = [...basePlacements.keys()].filter(id => !headPlacements.has(id)).sort(compareStable)
  const commonIds = [...headPlacements.keys()].filter(id => basePlacements.has(id)).sort(compareStable)

  const diagonal = Number(baseBundle.layout?.qualityMetrics?.bounds?.diagonal ?? 0)
  const allDisplacements = []
  const anchorDisplacements = []
  const unaffectedDisplacements = []
  const clusterChanges = []

  // Determine affected nodes (new/removed endpoints of changed links or category migrations)
  const baseLinks = new Map((baseBundle.projection?.displayLinks ?? []).map(l => [l.id, l]))
  const headLinks = new Map((headBundle.projection?.displayLinks ?? []).map(l => [l.id, l]))
  const addedLinks = [...headLinks.keys()].filter(id => !baseLinks.has(id)).sort(compareStable)
  const removedLinks = [...baseLinks.keys()].filter(id => !headLinks.has(id)).sort(compareStable)
  const affectedIds = new Set()
  for (const id of addedLinks) {
    const l = headLinks.get(id)
    if (l) {
      affectedIds.add(l.source)
      affectedIds.add(l.target)
    }
  }
  for (const id of removedLinks) {
    const l = baseLinks.get(id)
    if (l) {
      affectedIds.add(l.source)
      affectedIds.add(l.target)
    }
  }

  let baseCentroid = [0, 0, 0]
  let headCentroid = [0, 0, 0]
  let anchorCount = 0

  for (const id of commonIds) {
    const b = basePlacements.get(id)
    const h = headPlacements.get(id)
    const dist = Math.hypot(h.position[0] - b.position[0], h.position[1] - b.position[1], h.position[2] - b.position[2])
    const item = { nodeId: id, dist }
    allDisplacements.push(item)
    if (b.clusterId !== h.clusterId) {
      clusterChanges.push({ nodeId: id, fromCluster: b.clusterId, toCluster: h.clusterId })
      affectedIds.add(id)
    }
    const kind = headNodes.get(id)?.kind ?? baseNodes.get(id)?.kind
    if (kind === 'workflow') {
      anchorDisplacements.push(item)
      baseCentroid = [baseCentroid[0] + b.position[0], baseCentroid[1] + b.position[1], baseCentroid[2] + b.position[2]]
      headCentroid = [headCentroid[0] + h.position[0], headCentroid[1] + h.position[1], headCentroid[2] + h.position[2]]
      anchorCount += 1
    }
    if (!affectedIds.has(id)) {
      unaffectedDisplacements.push(item)
    }
  }

  const anchorCentroidDrift =
    anchorCount > 0
      ? quantizeCoord(
          Math.hypot(
            headCentroid[0] / anchorCount - baseCentroid[0] / anchorCount,
            headCentroid[1] / anchorCount - baseCentroid[1] / anchorCount,
            headCentroid[2] / anchorCount - baseCentroid[2] / anchorCount,
          ),
        )
      : 0

  return {
    baseGeometryDigest: baseBundle.manifest?.geometryDigest ?? '',
    headGeometryDigest: headBundle.manifest?.geometryDigest ?? '',
    baseLayoutDigest: baseBundle.manifest?.layoutDigest ?? '',
    headLayoutDigest: headBundle.manifest?.layoutDigest ?? '',
    sourceChanged: baseBundle.manifest?.sourceCommit !== headBundle.manifest?.sourceCommit,
    geometryChanged: baseBundle.manifest?.geometryDigest !== headBundle.manifest?.geometryDigest,
    fallbackApplied: Boolean(headBundle.manifest?.fallbackApplied),
    fallbackReason: headBundle.manifest?.fallbackReason ?? null,
    baseDiagonal: quantizeCoord(diagonal),
    addedNodes,
    removedNodes,
    commonNodeCount: commonIds.length,
    clusterChanges,
    linkChanges: { addedLinks, removedLinks },
    anchorCentroidDrift,
    workflowAnchorStats: summarizeDisplacements(anchorDisplacements, diagonal),
    allCommonStats: summarizeDisplacements(allDisplacements, diagonal),
    unaffectedNodeStats: summarizeDisplacements(unaffectedDisplacements, diagonal),
  }
}

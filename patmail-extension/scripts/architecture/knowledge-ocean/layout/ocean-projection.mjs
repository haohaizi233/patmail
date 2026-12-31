// Pure, browser-safe projection layer for Knowledge Ocean Phase 14.1.
// Restores collapsed dependency paths between visible business/engineering entities
// without mutating inputs or relying on any Node.js built-ins.

import {
  BUSINESS_VISIBLE_KINDS,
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

export const DEFAULT_PROJECTION_CONFIG = Object.freeze({
  view: 'business',
  depth: 5,
  visitLimit: 300,
  maxAlternatives: 4,
  includeTypeOnly: false,
  maxHighlightLinks: 60,
  hubWorkflowThreshold: 8,
  hubFanInThreshold: 25,
})

function normalizeConfig(options = {}) {
  const view = options.view === 'engineering' ? 'engineering' : 'business'
  const depth = Number.isInteger(options.depth) ? options.depth : Number(options.depth ?? DEFAULT_PROJECTION_CONFIG.depth)
  const visitLimit = Number.isInteger(options.visitLimit)
    ? options.visitLimit
    : Number(options.visitLimit ?? DEFAULT_PROJECTION_CONFIG.visitLimit)
  const maxAlternatives = Number.isInteger(options.maxAlternatives)
    ? options.maxAlternatives
    : Number(options.maxAlternatives ?? DEFAULT_PROJECTION_CONFIG.maxAlternatives)
  const maxHighlightLinks = Number.isInteger(options.maxHighlightLinks)
    ? options.maxHighlightLinks
    : Number(options.maxHighlightLinks ?? DEFAULT_PROJECTION_CONFIG.maxHighlightLinks)

  if (!Number.isInteger(depth) || depth < 1 || depth > 64) {
    throw new Error(`Invalid projection depth: ${String(options.depth)}`)
  }
  if (!Number.isInteger(visitLimit) || visitLimit < 1 || visitLimit > 100_000) {
    throw new Error(`Invalid projection visitLimit: ${String(options.visitLimit)}`)
  }
  if (!Number.isInteger(maxAlternatives) || maxAlternatives < 1 || maxAlternatives > 50) {
    throw new Error(`Invalid projection maxAlternatives: ${String(options.maxAlternatives)}`)
  }
  if (!Number.isInteger(maxHighlightLinks) || maxHighlightLinks < 1 || maxHighlightLinks > 1_000) {
    throw new Error(`Invalid projection maxHighlightLinks: ${String(options.maxHighlightLinks)}`)
  }
  return {
    view,
    depth,
    visitLimit,
    maxAlternatives,
    includeTypeOnly: options.includeTypeOnly === true,
    maxHighlightLinks,
    hubWorkflowThreshold: Math.max(2, Number(options.hubWorkflowThreshold ?? DEFAULT_PROJECTION_CONFIG.hubWorkflowThreshold)),
    hubFanInThreshold: Math.max(2, Number(options.hubFanInThreshold ?? DEFAULT_PROJECTION_CONFIG.hubFanInThreshold)),
  }
}

function validateAndNormalizeSnapshot(input) {
  if (!input || typeof input !== 'object') {
    throw new Error('Projection input snapshot must be an object')
  }
  const graph = input.graph
  if (!graph || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) {
    throw new Error('Projection input must contain graph.nodes and graph.edges arrays')
  }
  const rawEvidence = Array.isArray(input.evidence) ? input.evidence : []

  const nodeIds = new Set()
  const nodes = []
  for (const node of graph.nodes) {
    if (!node || typeof node !== 'object' || typeof node.id !== 'string' || !node.id) {
      throw new Error('Projection node is missing a valid string id')
    }
    if (nodeIds.has(node.id)) {
      throw new Error(`Duplicate node id in projection input: ${node.id}`)
    }
    nodeIds.add(node.id)
    nodes.push(node)
  }
  nodes.sort((a, b) => compareStable(a.id, b.id))

  const edgeIds = new Set()
  const edges = []
  for (const edge of graph.edges) {
    if (!edge || typeof edge !== 'object' || typeof edge.id !== 'string' || !edge.id) {
      throw new Error('Projection edge is missing a valid string id')
    }
    if (edgeIds.has(edge.id)) {
      throw new Error(`Duplicate edge id in projection input: ${edge.id}`)
    }
    edgeIds.add(edge.id)
    edges.push(edge)
  }
  edges.sort((a, b) => compareStable(a.id, b.id))

  const evIds = new Set()
  const evidence = []
  for (const ev of rawEvidence) {
    if (!ev || typeof ev !== 'object' || typeof ev.id !== 'string' || !ev.id) continue
    if (evIds.has(ev.id)) continue
    evIds.add(ev.id)
    evidence.push(ev)
  }
  evidence.sort((a, b) => compareStable(a.id, b.id))

  const nodesById = new Map(nodes.map(n => [n.id, n]))
  const edgesById = new Map(edges.map(e => [e.id, e]))
  const evidenceById = new Map(evidence.map(e => [e.id, e]))

  return {
    sourceCommit: typeof input.manifest?.sourceCommit === 'string' ? input.manifest.sourceCommit : 'unknown',
    sourceDigest: typeof input.manifest?.contentDigest === 'string' ? input.manifest.contentDigest : '',
    nodes,
    edges,
    evidence,
    nodesById,
    edgesById,
    evidenceById,
    diagnostics: Array.isArray(input.diagnostics) ? input.diagnostics : [],
  }
}

function compareProofs(a, b) {
  const rankA = RESOLUTION_RANK[a.resolution] ?? 3
  const rankB = RESOLUTION_RANK[b.resolution] ?? 3
  if (rankA !== rankB) return rankA - rankB
  if (a.sourceEdgeIds.length !== b.sourceEdgeIds.length) return a.sourceEdgeIds.length - b.sourceEdgeIds.length
  const wfCmp = compareStable(a.workflowId, b.workflowId)
  if (wfCmp !== 0) return wfCmp
  const keyA = a.sourceEdgeIds.join('|')
  const keyB = b.sourceEdgeIds.join('|')
  return compareStable(keyA, keyB)
}

function makeDisplayLinkId(source, relation, target) {
  return `dlink:${relation}:${source}->${target}`
}

function collectEvidenceIdsFromEdges(edges) {
  const set = new Set()
  for (const e of edges) {
    for (const evId of e.evidenceIds ?? []) set.add(evId)
  }
  return [...set].sort(compareStable)
}

function buildCompactVisibleNode(node, categoryId) {
  const out = {
    id: node.id,
    kind: node.kind,
    label: String(node.label ?? node.id),
    categoryId: node.kind === 'workflow' ? categoryId : String(node.categoryId ?? ''),
  }
  if (node.workflowId) out.workflowId = String(node.workflowId)
  if (node.metricId) out.metricId = String(node.metricId)
  if (node.unit) out.unit = String(node.unit)
  if (node.measurementVersion !== undefined) out.measurementVersion = Number(node.measurementVersion)
  if (node.capabilityId) out.capabilityId = String(node.capabilityId)
  if (node.systemId) out.systemId = String(node.systemId)
  if (node.httpMethod) out.httpMethod = String(node.httpMethod)
  if (node.pathTemplate) out.pathTemplate = String(node.pathTemplate)
  if (node.repoRelativePath) out.repoRelativePath = String(node.repoRelativePath)
  if (node.symbol) out.symbol = String(node.symbol)
  if (Array.isArray(node.aliases) && node.aliases.length > 0) {
    out.aliases = [...node.aliases].map(String).sort(compareStable)
  }
  return out
}

export function computeDirectEdgeBaseline(input, options = {}) {
  const norm = validateAndNormalizeSnapshot(input)
  const cfg = normalizeConfig({ ...options, view: 'business' })
  const selectors = createOceanSelectors({ nodes: norm.nodes, edges: norm.edges }, norm.evidence)
  const workflows = norm.nodes.filter(n => n.kind === 'workflow')
  let focusPairs = 0
  let rawEdgesAcrossViews = 0
  let withoutDirectGraphPath = 0
  let parserRuleMissingCount = 0

  for (const wf of workflows) {
    const focus = selectors.getWorkflowFocus(wf.id, {
      view: 'business',
      depth: cfg.depth,
      limit: cfg.visitLimit,
      includeTypeOnly: cfg.includeTypeOnly,
    })
    rawEdgesAcrossViews += focus.edgeIds.length
    const directAdj = new Map()
    for (const eid of focus.edgeIds) {
      const e = norm.edgesById.get(eid)
      if (!e) continue
      if (!directAdj.has(e.from)) directAdj.set(e.from, [])
      directAdj.get(e.from).push(e.to)
    }
    const reachable = new Set([wf.id])
    const queue = [wf.id]
    let head = 0
    while (head < queue.length) {
      const cur = queue[head++]
      for (const next of directAdj.get(cur) ?? []) {
        if (!reachable.has(next)) {
          reachable.add(next)
          queue.push(next)
        }
      }
    }
    for (const nid of focus.nodeIds) {
      if (nid === wf.id) continue
      focusPairs += 1
      if (!reachable.has(nid)) {
        withoutDirectGraphPath += 1
        const kind = norm.nodesById.get(nid)?.kind
        if (kind === 'parser' || kind === 'rule') parserRuleMissingCount += 1
      }
    }
  }

  return {
    focusPairs,
    rawEdgesAcrossViews,
    withoutDirectGraphPath,
    parserRuleMissingCount,
  }
}

export function expandOutOfBudgetPath(input, workflowId, targetAssetId, options = {}) {
  const norm = validateAndNormalizeSnapshot(input)
  const includeTypeOnly = options.includeTypeOnly === true
  const maxDepth = Math.max(1, Math.min(64, Number(options.maxDepth ?? 16)))
  const selectors = createOceanSelectors({ nodes: norm.nodes, edges: norm.edges }, norm.evidence)
  const startNode = selectors.getNode(workflowId)
  const targetNode = selectors.getNode(targetAssetId)
  if (!startNode || !targetNode) {
    return { found: false, workflowId, targetAssetId, nodeIds: [], sourceEdgeIds: [], evidenceIds: [], resolution: 'unresolved' }
  }
  const explained = selectors.explainPath(startNode.id, targetNode.id, {
    maxDepth,
    maxPaths: 1,
    includeTypeOnly,
  })
  const first = explained.paths[0]
  if (!first) {
    return {
      found: false,
      workflowId: startNode.id,
      targetAssetId: targetNode.id,
      nodeIds: [],
      sourceEdgeIds: [],
      evidenceIds: [],
      resolution: 'unresolved',
    }
  }
  const evIds = collectEvidenceIdsFromEdges(first.edges)
  return {
    found: true,
    workflowId: startNode.id,
    targetAssetId: targetNode.id,
    nodeIds: first.nodes,
    sourceEdgeIds: first.edges.map(e => e.id),
    evidenceIds: evIds,
    resolution: worstResolution(first.edges.map(e => e.resolution)),
  }
}

export function computeProjectionDigest(projection) {
  const corePayload = {
    schemaVersion: projection.schemaVersion,
    algorithmVersion: projection.algorithmVersion,
    config: projection.config,
    categories: projection.categories,
    visibleNodes: (projection.visibleNodes ?? []).map(n => ({ id: n.id, kind: n.kind, categoryId: n.categoryId })),
    displayLinks: projection.displayLinks ?? [],
    unverifiedLinks: projection.unverifiedLinks ?? [],
    membershipLinks: projection.membershipLinks ?? [],
    unboundCapabilities: projection.unboundCapabilities ?? [],
    legacyMigrations: projection.legacyMigrations ?? [],
    workflowSummaries: (projection.workflowSummaries ?? []).map(w => ({
      workflowId: w.workflowId,
      categoryId: w.categoryId,
      visibleTargetCount: w.visibleTargetCount,
      validPathTargets: w.validPathTargets,
      metricCount: w.metricCount,
      conditionalPathCount: w.conditionalPathCount,
      depthReached: w.depthReached,
      visitLimitTruncated: w.visitLimitTruncated,
      fullGraphExplored: w.fullGraphExplored,
    })),
    stats: projection.stats,
  }
  return sha256HexPure(canonicalJson(corePayload))
}

export function buildProjection(input, options = {}) {
  const norm = validateAndNormalizeSnapshot(input)
  const cfg = normalizeConfig(options)
  const selectors = createOceanSelectors({ nodes: norm.nodes, edges: norm.edges }, norm.evidence)

  const workflows = norm.nodes.filter(n => n.kind === 'workflow')
  const categoriesSet = new Set()
  const workflowCategoryMap = new Map()
  const legacyMigrations = []

  for (const wf of workflows) {
    const catId = typeof wf.categoryId === 'string' && wf.categoryId.trim() ? wf.categoryId.trim() : 'uncategorized'
    categoriesSet.add(catId)
    workflowCategoryMap.set(wf.id, catId)
    const canonicalWfId = wf.workflowId ?? wf.id.replace(/^workflow:/, '')
    for (const mig of Array.isArray(wf.legacyMigrations) ? wf.legacyMigrations : []) {
      if (!mig || typeof mig !== 'object') continue
      legacyMigrations.push({
        legacyWorkflowId: String(mig.legacyWorkflowId ?? ''),
        canonicalWorkflowId: canonicalWfId,
        canonicalNodeId: wf.id,
        canonicalMetricId: String(mig.canonicalMetricId ?? ''),
        unit: String(mig.unit ?? ''),
      })
    }
  }
  legacyMigrations.sort(
    (a, b) => compareStable(a.legacyWorkflowId, b.legacyWorkflowId) || compareStable(a.canonicalWorkflowId, b.canonicalWorkflowId),
  )

  const visibleNodeMap = new Map()
  const displayLinkBuckets = new Map() // linkId -> { id, source, target, relation, proofMap }
  const unverifiedLinkBuckets = new Map()
  const membershipLinkBuckets = new Map()
  const workflowSummaries = []
  const diagnostics = []
  const forwardWorkflowsByAsset = new Map()
  const inDegreeByNode = new Map()

  const forwardAdj = new Map()
  for (const edge of norm.edges) {
    if (edge.resolution === 'candidate' || edge.resolution === 'unresolved') continue
    if (isTraversableDependencyEdge(edge, cfg.includeTypeOnly)) {
      inDegreeByNode.set(edge.to, (inDegreeByNode.get(edge.to) ?? 0) + 1)
      let list = forwardAdj.get(edge.from)
      if (!list) {
        list = []
        forwardAdj.set(edge.from, list)
      }
      list.push(edge.to)
    }
  }

  const checkDepthReached = wfId => {
    const visited = new Set([wfId])
    const queue = [{ id: wfId, dist: 0 }]
    let head = 0
    while (head < queue.length && visited.size <= cfg.visitLimit) {
      const cur = queue[head++]
      const neighbors = forwardAdj.get(cur.id) ?? []
      if (cur.dist >= cfg.depth) {
        if (neighbors.some(n => !visited.has(n))) return true
        continue
      }
      for (const next of neighbors) {
        if (visited.has(next)) continue
        visited.add(next)
        if (visited.size >= cfg.visitLimit) break
        queue.push({ id: next, dist: cur.dist + 1 })
      }
    }
    return false
  }

  const addProof = (buckets, source, relation, target, proof) => {
    const id = makeDisplayLinkId(source, relation, target)
    let bucket = buckets.get(id)
    if (!bucket) {
      bucket = { id, source, target, relation, proofMap: new Map() }
      buckets.set(id, bucket)
    }
    const proofKey = `${proof.workflowId}|${proof.sourceEdgeIds.join('|')}`
    if (!bucket.proofMap.has(proofKey)) {
      bucket.proofMap.set(proofKey, proof)
    }
  }

  const addVisibleNode = node => {
    if (!node || visibleNodeMap.has(node.id)) return
    const catId = node.kind === 'workflow' ? workflowCategoryMap.get(node.id) ?? 'uncategorized' : ''
    visibleNodeMap.set(node.id, buildCompactVisibleNode(node, catId))
  }

  let unexplainedGaps = 0
  let brokenPathCount = 0
  let totalFocusPairs = 0

  for (const wf of workflows) {
    addVisibleNode(wf)
    const focus = selectors.getWorkflowFocus(wf.id, {
      view: cfg.view,
      depth: cfg.depth,
      limit: cfg.visitLimit,
      includeTypeOnly: cfg.includeTypeOnly,
      credibleOnly: true,
    })
    const visibleSet = new Set(focus.nodeIds)
    const wfCat = workflowCategoryMap.get(wf.id) ?? 'uncategorized'
    let wfConditionalCount = 0
    let wfDepthReached = checkDepthReached(wf.id)
    let wfValidPathTargets = 0
    const wfVisibleTargets = []

    for (const nid of focus.nodeIds) {
      const node = norm.nodesById.get(nid)
      if (!node) continue
      addVisibleNode(node)
      if (nid === wf.id) continue
      totalFocusPairs += 1
      wfVisibleTargets.push(nid)

      let wfSet = forwardWorkflowsByAsset.get(nid)
      if (!wfSet) {
        wfSet = new Set()
        forwardWorkflowsByAsset.set(nid, wfSet)
      }
      wfSet.add(wf.id)

      const dist = focus.distances[nid] ?? 0
      if (dist >= cfg.depth && node.kind !== 'metric') wfDepthReached = true

      // Direct path validation & segmentation by visible intermediate nodes.
      let rawEdgeIds = []
      if (cfg.view === 'business') {
        rawEdgeIds = focus.collapsedEdgePaths[nid] ?? []
      } else {
        const exp = selectors.explainPath(wf.id, nid, {
          maxDepth: cfg.depth,
          maxPaths: 1,
          includeTypeOnly: cfg.includeTypeOnly,
          credibleOnly: true,
        })
        if (exp.paths[0]) {
          rawEdgeIds = exp.paths[0].edges.map(e => e.id)
        } else if (node.kind === 'metric') {
          const mEdge = norm.edges.find(e => e.from === wf.id && e.to === nid && e.kind === 'measuredBy')
          if (mEdge) rawEdgeIds = [mEdge.id]
        }
      }

      if (!Array.isArray(rawEdgeIds) || rawEdgeIds.length === 0) {
        unexplainedGaps += 1
        brokenPathCount += 1
        diagnostics.push({
          code: 'PROJECTION_MISSING_PATH',
          severity: 'warning',
          workflowId: wf.id,
          targetId: nid,
          reason: `Visible target ${nid} has no traceable path from ${wf.id}`,
        })
        continue
      }

      // Validate continuity, no repeated nodes, evidence existence, and edge legality.
      let cursor = wf.id
      let valid = true
      const seenStepNodes = new Set([wf.id])
      const stepEdges = []
      for (const eid of rawEdgeIds) {
        const edge = norm.edgesById.get(eid)
        if (!edge || edge.from !== cursor) {
          valid = false
          break
        }
        if (seenStepNodes.has(edge.to)) {
          valid = false
          break
        }
        const evIds = edge.evidenceIds ?? []
        if (evIds.length === 0 || !evIds.every(id => norm.evidenceById.has(id))) {
          valid = false
          break
        }
        const isDirectMetric = edge.kind === 'measuredBy' && cursor === wf.id && rawEdgeIds.length === 1
        if (!isDirectMetric && !isTraversableDependencyEdge(edge, cfg.includeTypeOnly)) {
          valid = false
          break
        }
        seenStepNodes.add(edge.to)
        stepEdges.push(edge)
        cursor = edge.to
      }
      if (!valid || cursor !== nid) {
        unexplainedGaps += 1
        brokenPathCount += 1
        diagnostics.push({
          code: 'PROJECTION_BROKEN_PATH',
          severity: 'warning',
          workflowId: wf.id,
          targetId: nid,
          reason: `Path continuity or evidence check failed for ${wf.id} -> ${nid}`,
        })
        continue
      }

      wfValidPathTargets += 1

      // Measurement edge (direct leaf from root workflow)
      if (node.kind === 'metric' && stepEdges.length === 1 && stepEdges[0].kind === 'measuredBy') {
        const evIds = collectEvidenceIdsFromEdges(stepEdges)
        const grade = worstResolution(stepEdges.map(e => e.resolution))
        addProof(displayLinkBuckets, wf.id, 'measurement', nid, {
          workflowId: wf.id,
          sourceEdgeIds: [stepEdges[0].id],
          evidenceIds: evIds,
          resolution: grade,
          hiddenNodeCount: 0,
        })
        continue
      }

      // Segment the validated chain at every intermediate visible node:
      // W -> entry -> mod -> P -> sym -> R  =>  (W -> P) and (P -> R)
      let segStart = wf.id
      let segEdges = []
      let hasConditionalInPath = false
      for (const edge of stepEdges) {
        segEdges.push(edge)
        if (edge.resolution === 'conditional') hasConditionalInPath = true
        if (visibleSet.has(edge.to)) {
          const grade = worstResolution(segEdges.map(e => e.resolution))
          const hiddenNodeCount = Math.max(0, segEdges.length - 1)
          const proof = {
            workflowId: wf.id,
            sourceEdgeIds: segEdges.map(e => e.id),
            evidenceIds: collectEvidenceIdsFromEdges(segEdges),
            resolution: grade,
            hiddenNodeCount,
          }
          if (grade === 'candidate' || grade === 'unresolved') {
            addProof(unverifiedLinkBuckets, segStart, 'dependency', edge.to, proof)
          } else {
            addProof(displayLinkBuckets, segStart, 'dependency', edge.to, proof)
          }
          segStart = edge.to
          segEdges = []
        }
      }
      if (hasConditionalInPath) wfConditionalCount += 1
    }

    // Merge legitimate direct visible edges between already-admitted visible nodes
    for (const eid of focus.edgeIds) {
      const edge = norm.edgesById.get(eid)
      if (!edge || !visibleSet.has(edge.from) || !visibleSet.has(edge.to)) continue
      if (edge.kind === 'measuredBy') continue
      if (edge.kind === 'contains') {
        if (cfg.view === 'engineering') {
          addProof(membershipLinkBuckets, edge.from, 'membership', edge.to, {
            workflowId: wf.id,
            sourceEdgeIds: [edge.id],
            evidenceIds: collectEvidenceIdsFromEdges([edge]),
            resolution: edge.resolution,
            hiddenNodeCount: 0,
          })
        }
        continue
      }
      if (!isTraversableDependencyEdge(edge, cfg.includeTypeOnly)) continue
      const grade = worstResolution([edge.resolution])
      const proof = {
        workflowId: wf.id,
        sourceEdgeIds: [edge.id],
        evidenceIds: collectEvidenceIdsFromEdges([edge]),
        resolution: grade,
        hiddenNodeCount: 0,
      }
      if (grade === 'candidate' || grade === 'unresolved') {
        addProof(unverifiedLinkBuckets, edge.from, 'dependency', edge.to, proof)
      } else {
        addProof(displayLinkBuckets, edge.from, 'dependency', edge.to, proof)
      }
    }

    const wfMetrics = norm.edges
      .filter(e => e.from === wf.id && e.kind === 'measuredBy' && norm.nodesById.has(e.to))
      .map(e => e.to)
      .sort(compareStable)

    workflowSummaries.push({
      workflowId: wf.id,
      title: String(wf.label ?? wf.id),
      categoryId: wfCat,
      visibleTargetCount: wfVisibleTargets.length,
      validPathTargets: wfValidPathTargets,
      metricCount: wfMetrics.length,
      conditionalPathCount: wfConditionalCount,
      depthReached: wfDepthReached,
      visitLimitTruncated: focus.truncated,
      fullGraphExplored: !focus.truncated && !wfDepthReached,
    })
  }

  // Record candidate/unresolved edges strictly into unverifiedLinks (never into displayLinks or credible reuse)
  for (const edge of norm.edges) {
    if (edge.resolution !== 'candidate' && edge.resolution !== 'unresolved') continue
    if (!isTraversableDependencyEdge(edge, cfg.includeTypeOnly)) continue
    if (norm.nodesById.has(edge.from) && norm.nodesById.has(edge.to)) {
      addProof(unverifiedLinkBuckets, edge.from, 'dependency', edge.to, {
        workflowId: norm.nodesById.get(edge.from)?.kind === 'workflow' ? edge.from : '',
        sourceEdgeIds: [edge.id],
        evidenceIds: collectEvidenceIdsFromEdges([edge]),
        resolution: edge.resolution,
        hiddenNodeCount: 0,
      })
    }
  }

  // Separate membership edges for engineering view without polluting dependency links
  if (cfg.view === 'engineering') {
    for (const edge of norm.edges) {
      if (edge.kind !== 'contains') continue
      if (!visibleNodeMap.has(edge.from) || !visibleNodeMap.has(edge.to)) continue
      addProof(membershipLinkBuckets, edge.from, 'membership', edge.to, {
        workflowId: '',
        sourceEdgeIds: [edge.id],
        evidenceIds: collectEvidenceIdsFromEdges([edge]),
        resolution: edge.resolution,
        hiddenNodeCount: 0,
      })
    }
  }

  // Surface unbound capabilities (0 fabricated links) & isolated visible nodes
  const unboundCapabilities = []
  for (const node of norm.nodes) {
    if (node.kind === 'capability') {
      const hasBoundWorkflow = norm.edges.some(
        e =>
          e.to === node.id &&
          e.resolution !== 'candidate' &&
          e.resolution !== 'unresolved' &&
          isTraversableDependencyEdge(e, cfg.includeTypeOnly),
      )
      if (!hasBoundWorkflow) {
        unboundCapabilities.push(node.id)
        addVisibleNode(node)
      }
    }
  }
  unboundCapabilities.sort(compareStable)

  // Handle pure-island / non-workflow graphs cleanly (e.g. empty graph, 1-node island, pure module graph)
  if (workflows.length === 0 && norm.nodes.length > 0 && cfg.view === 'business') {
    for (const node of norm.nodes) {
      if (BUSINESS_VISIBLE_KINDS.has(node.kind) || norm.nodes.length <= 50) {
        addVisibleNode(node)
      }
    }
    for (const edge of norm.edges) {
      if (!visibleNodeMap.has(edge.from) || !visibleNodeMap.has(edge.to)) continue
      if (edge.kind === 'contains' || edge.kind === 'importsType' || edge.kind === 'reExports' || edge.kind === 'observed') continue
      const grade = worstResolution([edge.resolution])
      const proof = {
        workflowId: '',
        sourceEdgeIds: [edge.id],
        evidenceIds: collectEvidenceIdsFromEdges([edge]),
        resolution: grade,
        hiddenNodeCount: 0,
      }
      if (grade === 'candidate' || grade === 'unresolved') {
        addProof(unverifiedLinkBuckets, edge.from, 'dependency', edge.to, proof)
      } else {
        addProof(displayLinkBuckets, edge.from, 'dependency', edge.to, proof)
      }
    }
  }

  const finalizeLinks = buckets => {
    const out = []
    let alternativesTruncatedCount = 0
    for (const bucket of buckets.values()) {
      const sortedProofs = [...bucket.proofMap.values()].sort(compareProofs)
      const truncated = sortedProofs.length > cfg.maxAlternatives
      if (truncated) alternativesTruncatedCount += 1
      const kept = sortedProofs.slice(0, cfg.maxAlternatives)
      // Preserve complete workflow reachability & worst resolution across ALL proofs before slicing UI alternatives
      const worstGrade = worstResolution(sortedProofs.map(p => p.resolution))
      const workflowIds = [...new Set(sortedProofs.map(p => p.workflowId).filter(Boolean))].sort(compareStable)
      out.push({
        id: bucket.id,
        source: bucket.source,
        target: bucket.target,
        relation: bucket.relation,
        resolution: worstGrade,
        workflowIds,
        proofs: kept,
        representativeOnly: true,
        alternativesTruncated: truncated,
        omittedProofCount: Math.max(0, sortedProofs.length - kept.length),
      })
    }
    out.sort((a, b) => compareStable(a.id, b.id))
    return { links: out, alternativesTruncatedCount }
  }

  const { links: displayLinks, alternativesTruncatedCount } = finalizeLinks(displayLinkBuckets)
  const { links: unverifiedLinks } = finalizeLinks(unverifiedLinkBuckets)
  const { links: membershipLinks } = finalizeLinks(membershipLinkBuckets)

  // Verify zero dangling display links and zero contains edges inside confirmed dependencies
  let danglingDisplayLinks = 0
  let containsInConfirmedDeps = 0
  for (const link of displayLinks) {
    if (!visibleNodeMap.has(link.source) || !visibleNodeMap.has(link.target)) {
      danglingDisplayLinks += 1
    }
    if (link.relation === 'dependency') {
      for (const proof of link.proofs) {
        if (proof.resolution !== 'confirmed') continue
        if (proof.sourceEdgeIds.some(eid => norm.edgesById.get(eid)?.kind === 'contains')) {
          containsInConfirmedDeps += 1
        }
      }
    }
  }

  const truncatedWorkflowCount = workflowSummaries.filter(w => w.visitLimitTruncated).length
  const depthReachedWorkflowCount = workflowSummaries.filter(w => w.depthReached).length
  const viewHiddenNodeCount = Math.max(0, norm.nodes.length - visibleNodeMap.size)

  // Compute reverse-impact index for every visible non-workflow node (untruncated up to node count + 1)
  const assetIndex = {}
  const outOfBudgetPaths = {}
  const maxImpactLimit = Math.max(norm.nodes.length + 1, 100)
  const maxOobExpandEntries = 200
  let oobExpandedCount = 0
  const extraEvIds = []

  for (const node of visibleNodeMap.values()) {
    const fwdWfs = [...(forwardWorkflowsByAsset.get(node.id) ?? [])].sort(compareStable)
    const impact =
      node.kind === 'metric' || node.kind === 'workflow'
        ? { workflows: [], directCount: 0, transitiveWorkflowCount: 0, truncated: false }
        : selectors.getImpact(node.id, {
            includeTypeOnly: cfg.includeTypeOnly,
            credibleOnly: true,
            limit: maxImpactLimit,
            maxDepth: maxImpactLimit,
          })
    const fwdSet = new Set(fwdWfs)
    const outOfBudgetWorkflowIds = impact.workflows.filter(wfId => !fwdSet.has(wfId))
    const fanIn = inDegreeByNode.get(node.id) ?? 0
    const isInfrastructureHub =
      node.kind === 'externalPackage' &&
      (impact.workflows.length >= cfg.hubWorkflowThreshold || fanIn >= cfg.hubFanInThreshold)

    // Reuse existing selectors instance directly (never rebuild/re-sort the full graph per OOB pair)
    for (const wfId of outOfBudgetWorkflowIds) {
      if (oobExpandedCount >= maxOobExpandEntries) break
      const key = `${wfId}|${node.id}`
      if (!Object.hasOwn(outOfBudgetPaths, key)) {
        const explained = selectors.explainPath(wfId, node.id, {
          maxDepth: Math.max(12, cfg.depth * 2),
          maxPaths: 1,
          includeTypeOnly: cfg.includeTypeOnly,
          credibleOnly: true,
        })
        const first = explained.paths[0]
        if (first && first.edges.length > 0) {
          const evIds = collectEvidenceIdsFromEdges(first.edges)
          outOfBudgetPaths[key] = {
            workflowId: wfId,
            targetAssetId: node.id,
            sourceEdgeIds: first.edges.map(e => e.id),
            evidenceIds: evIds,
            resolution: worstResolution(first.edges.map(e => e.resolution)),
            hiddenNodeCount: Math.max(0, first.edges.length - 1),
          }
          for (const eid of evIds) extraEvIds.push(eid)
          oobExpandedCount += 1
        }
      }
    }

    assetIndex[node.id] = {
      id: node.id,
      kind: node.kind,
      forwardWorkflowIds: fwdWfs,
      reverseWorkflowIds: impact.workflows,
      outOfBudgetWorkflowIds,
      directReferenceCount: impact.directCount,
      reverseTruncated: impact.truncated,
      scopeCertainty: impact.truncated || truncatedWorkflowCount > 0 ? 'known-scope-only' : 'complete',
      isSharedWithinKnownScope: impact.workflows.length >= 2,
      isInfrastructureHub,
      unbound: unboundCapabilities.includes(node.id),
    }
  }

  // Compact evidence index covering only evidence IDs referenced by visible links, visible nodes, or expanded OOB paths
  const referencedEvIds = new Set(extraEvIds)
  for (const node of visibleNodeMap.values()) {
    const orig = norm.nodesById.get(node.id)
    for (const eid of orig?.evidenceIds ?? []) referencedEvIds.add(eid)
  }
  for (const link of [...displayLinks, ...unverifiedLinks, ...membershipLinks]) {
    for (const proof of link.proofs) {
      for (const eid of proof.evidenceIds) referencedEvIds.add(eid)
    }
  }
  const evidenceRefs = {}
  for (const eid of [...referencedEvIds].sort(compareStable)) {
    const ev = norm.evidenceById.get(eid)
    if (!ev) continue
    evidenceRefs[eid] = {
      id: ev.id,
      sourceKind: ev.sourceKind,
      repoRelativePath: ev.repoRelativePath,
      symbol: ev.symbol,
      lineStart: ev.lineStart,
      lineEnd: ev.lineEnd,
      ...(ev.jsonPointer ? { jsonPointer: ev.jsonPointer } : {}),
    }
  }

  const visibleNodes = [...visibleNodeMap.values()].sort((a, b) => compareStable(a.id, b.id))
  const categories = [...categoriesSet].sort(compareStable)
  const directEdgeGapStats = computeDirectEdgeBaseline(
    { graph: { nodes: norm.nodes, edges: norm.edges }, evidence: norm.evidence },
    cfg,
  )

  const stats = {
    totalSourceNodes: norm.nodes.length,
    totalSourceEdges: norm.edges.length,
    totalSourceEvidence: norm.evidence.length,
    workflowCount: workflows.length,
    categoryCount: categories.length,
    uniqueVisibleNodes: visibleNodes.length,
    focusPairs: totalFocusPairs,
    displayLinkCount: displayLinks.length,
    dependencyLinkCount: displayLinks.filter(l => l.relation === 'dependency').length,
    conditionalLinkCount: displayLinks.filter(l => l.relation === 'dependency' && l.resolution === 'conditional').length,
    measurementLinkCount: displayLinks.filter(l => l.relation === 'measurement').length,
    membershipLinkCount: membershipLinks.length,
    unverifiedLinkCount: unverifiedLinks.length,
    unboundCapabilityCount: unboundCapabilities.length,
    alternativesTruncatedCount,
    truncatedWorkflowCount,
    depthReachedWorkflowCount,
    unexplainedGaps,
    brokenPathCount,
    danglingDisplayLinks,
    containsInConfirmedDeps,
    sourceUnresolvedCount: norm.diagnostics.filter(d => String(d?.code ?? '').startsWith('UNRESOLVED_')).length,
  }

  const budgetStatus = {
    view: cfg.view,
    depth: cfg.depth,
    visitLimit: cfg.visitLimit,
    maxAlternatives: cfg.maxAlternatives,
    maxHighlightLinks: cfg.maxHighlightLinks,
    depthReachedWorkflowCount,
    visitLimitTruncatedWorkflowCount: truncatedWorkflowCount,
    alternativesTruncatedLinkCount: alternativesTruncatedCount,
    viewHiddenNodeCount,
  }

  const sortedOutOfBudgetPaths = {}
  for (const key of Object.keys(outOfBudgetPaths).sort(compareStable)) {
    sortedOutOfBudgetPaths[key] = outOfBudgetPaths[key]
  }

  const projectionDigest = computeProjectionDigest({
    schemaVersion: LAYOUT_SCHEMA_VERSION,
    algorithmVersion: LAYOUT_ALGORITHM_VERSION,
    config: cfg,
    categories,
    visibleNodes,
    displayLinks,
    unverifiedLinks,
    membershipLinks,
    unboundCapabilities,
    legacyMigrations,
    workflowSummaries,
    stats,
  })

  return {
    schemaVersion: LAYOUT_SCHEMA_VERSION,
    algorithmVersion: LAYOUT_ALGORITHM_VERSION,
    sourceCommit: norm.sourceCommit,
    sourceDigest: norm.sourceDigest,
    projectionDigest,
    config: cfg,
    categories,
    visibleNodes,
    displayLinks,
    unverifiedLinks,
    membershipLinks,
    unboundCapabilities,
    legacyMigrations,
    workflowSummaries,
    assetIndex,
    outOfBudgetPaths: sortedOutOfBudgetPaths,
    budgetStatus,
    evidenceRefs,
    directEdgeGapStats,
    diagnostics,
    stats,
  }
}

export function deriveHighlight(projection, interaction = {}, options = {}) {
  const maxLinks = Math.max(1, Number(options.maxHighlightLinks ?? projection.config?.maxHighlightLinks ?? 60))
  const held = interaction.heldWorkflowId ? String(interaction.heldWorkflowId) : null
  const locked = interaction.lockedAssetId ? String(interaction.lockedAssetId) : null
  const hovered = interaction.hoveredId ? String(interaction.hoveredId) : null

  const mode = held ? 'held' : locked ? 'locked' : hovered ? 'hovered' : 'idle'
  const focusId = held ?? locked ?? hovered ?? null

  if (!focusId) {
    return {
      mode: 'idle',
      focusId: null,
      direction: 'none',
      activeNodeIds: [],
      activeLinkIds: [],
      conditionalLinkIds: [],
      reverseWorkflowIds: [],
      outOfBudgetWorkflowIds: [],
      displayedLinkCount: 0,
      knownLinkCount: 0,
      capped: false,
      truncatedReason: null,
      evidenceIds: [],
    }
  }

  const nodeMap = new Map(projection.visibleNodes.map(n => [n.id, n]))
  const focusNode = nodeMap.get(focusId)
  if (!focusNode) {
    return {
      mode,
      focusId,
      direction: 'none',
      activeNodeIds: [],
      activeLinkIds: [],
      conditionalLinkIds: [],
      reverseWorkflowIds: [],
      outOfBudgetWorkflowIds: [],
      displayedLinkCount: 0,
      knownLinkCount: 0,
      capped: false,
      truncatedReason: 'missing_target',
      evidenceIds: [],
    }
  }

  const activeNodes = new Set([focusId])
  const matchedLinkMap = new Map()
  let reverseWorkflowIds = []
  let outOfBudgetWorkflowIds = []
  let direction = 'forward'

  if (focusNode.kind === 'workflow') {
    direction = 'forward'
    for (const link of projection.displayLinks) {
      if (link.workflowIds.includes(focusId) || (link.relation === 'measurement' && link.source === focusId)) {
        matchedLinkMap.set(link.id, link)
      }
    }
  } else {
    direction = 'reverse'
    const entry = projection.assetIndex[focusId]
    reverseWorkflowIds = entry ? [...entry.reverseWorkflowIds] : []
    outOfBudgetWorkflowIds = entry ? [...entry.outOfBudgetWorkflowIds] : []
    const revSet = new Set(reverseWorkflowIds)

    // Exact backward BFS along dependency displayLinks from focusId (never pulls in unrelated sibling links)
    const incomingDepLinks = new Map()
    for (const link of projection.displayLinks) {
      if (link.relation !== 'dependency') continue
      let list = incomingDepLinks.get(link.target)
      if (!list) {
        list = []
        incomingDepLinks.set(link.target, list)
      }
      list.push(link)
    }

    const visitedBack = new Set([focusId])
    const queue = [focusId]
    let head = 0
    while (head < queue.length) {
      const cur = queue[head++]
      for (const link of incomingDepLinks.get(cur) ?? []) {
        if (link.workflowIds.length === 0 || link.workflowIds.some(wf => revSet.has(wf))) {
          matchedLinkMap.set(link.id, link)
          if (!visitedBack.has(link.source)) {
            visitedBack.add(link.source)
            queue.push(link.source)
          }
        }
      }
    }

    for (const wfId of reverseWorkflowIds) {
      if (nodeMap.has(wfId)) activeNodes.add(wfId)
    }
  }

  const matchedLinks = [...matchedLinkMap.values()].sort((a, b) => compareStable(a.id, b.id))
  const knownLinkCount = matchedLinks.length
  const capped = knownLinkCount > maxLinks
  const keptLinks = matchedLinks.slice(0, maxLinks)
  const conditionalLinkIds = []
  const evSet = new Set()

  for (const link of keptLinks) {
    activeNodes.add(link.source)
    activeNodes.add(link.target)
    if (direction === 'forward') {
      const wfProofs = link.proofs.filter(p => p.workflowId === focusId)
      const wfGrade = wfProofs.length > 0 ? worstResolution(wfProofs.map(p => p.resolution)) : link.resolution
      if (wfGrade === 'conditional') conditionalLinkIds.push(link.id)
      const evSource = wfProofs.length > 0 ? wfProofs : link.proofs.slice(0, 1)
      for (const proof of evSource) {
        for (const eid of proof.evidenceIds) evSet.add(eid)
      }
    } else {
      if (link.resolution === 'conditional') conditionalLinkIds.push(link.id)
      for (const proof of link.proofs) {
        for (const eid of proof.evidenceIds) evSet.add(eid)
      }
    }
  }

  return {
    mode,
    focusId,
    direction,
    activeNodeIds: [...activeNodes].sort(compareStable),
    activeLinkIds: keptLinks.map(l => l.id),
    conditionalLinkIds: conditionalLinkIds.sort(compareStable),
    reverseWorkflowIds,
    outOfBudgetWorkflowIds,
    displayedLinkCount: keptLinks.length,
    knownLinkCount,
    capped,
    truncatedReason: capped
      ? 'highlight_link_cap'
      : outOfBudgetWorkflowIds.length > 0
        ? 'forward_budget_excluded'
        : null,
    evidenceIds: [...evSet].sort(compareStable),
  }
}

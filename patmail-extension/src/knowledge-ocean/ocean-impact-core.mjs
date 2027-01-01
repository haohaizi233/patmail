// Pure, browser-safe reverse-impact analysis & independent witness verification core
// for Knowledge Ocean Phase 14.4-A3/A4.
// Zero Node built-ins, DOM, Vue, Three.js, or Chrome API dependencies.
//
// Core guarantees:
// - Single pre-built index per snapshot (nodesById, edgesById, inEdges, outEdges, evidenceById, fileToNodeIds).
// - Strict edge allowlist: excludes reExports, contains, measuredBy, observed, unknown kinds, and (by default) importsType.
// - Two-pass strongest-proof traversal: Pass 1 (confirmed-only) before Pass 2 (confirmed+conditional),
//   so a short conditional path never locks out a longer confirmed path.
// - Honest exact N-1/N/N+1 budgets: reports partial coverage ONLY when an unexplored credible upstream branch remains.
// - Every ImpactWitness is ordered forward (workflow -> ... -> target) and independently verifiable.

import { RESOLUTION_RANK, compareStable, weakestResolution } from './ocean-canonical.mjs'

export const IMPACT_SCHEMA_VERSION = 1
export const IMPACT_ANALYSIS_VERSION = '14.4.1-impact-r1'

export const DEFAULT_IMPACT_BUDGETS = Object.freeze({
  maxDepth: 40,
  maxVisitedNodes: 4_000,
  maxInspectedEdges: 20_000,
  maxWitnessesPerWorkflow: 4,
  maxDrawLinks: 60,
})

/** Strictly allowed runtime dependency edge kinds (explicitly excludes reExports, contains, measuredBy, observed). */
export const TRAVERSABLE_EDGE_KINDS = new Set([
  'opensEntry',
  'requires',
  'loads',
  'imports',
  'calls',
  'dispatches',
  'handledBy',
  'requests',
  'crossesBoundary',
])

const ABSOLUTE_PATH_RE = /(?:^[A-Za-z]:[\\/]|^\/Users\/|^\/home\/|^\/var\/|^\\\\)/

export function isImpactTraversableEdge(edge, includeTypeOnly = false) {
  if (!edge || typeof edge.kind !== 'string') return false
  if (edge.kind === 'importsType') return includeTypeOnly === true
  return TRAVERSABLE_EDGE_KINDS.has(edge.kind)
}

function normalizePosixPath(p) {
  return String(p ?? '')
    .replaceAll('\\', '/')
    .replace(/^\.\//, '')
}

function resolveNodeId(index, rawId) {
  if (index.nodesById.has(rawId)) return rawId
  for (const prefix of ['external:', 'workflow:', 'capability:', 'module:', 'entry:']) {
    const candidate = `${prefix}${rawId}`
    if (index.nodesById.has(candidate)) return candidate
  }
  const bare = String(rawId ?? '').replace(/^workflow:/, '')
  for (const wfId of index.workflowIds) {
    const node = index.nodesById.get(wfId)
    if (!node || !Array.isArray(node.legacyMigrations)) continue
    if (node.legacyMigrations.some(m => m && m.legacyWorkflowId === bare)) {
      return wfId
    }
  }
  return rawId
}

export function createGraphImpactIndex(graph, evidence = []) {
  const nodesById = new Map()
  const edgesById = new Map()
  const inEdges = new Map()
  const outEdges = new Map()
  const evidenceById = new Map()
  const fileToNodeIds = new Map()
  const workflowIds = []

  for (const ev of evidence ?? []) {
    if (ev && typeof ev.id === 'string') evidenceById.set(ev.id, ev)
  }

  const sortedNodes = [...(graph?.nodes ?? [])].sort((a, b) => compareStable(a.id, b.id))
  for (const node of sortedNodes) {
    if (!node || typeof node.id !== 'string') continue
    nodesById.set(node.id, node)
    inEdges.set(node.id, [])
    outEdges.set(node.id, [])
    if (node.kind === 'workflow') workflowIds.push(node.id)
    const rel = node.repoRelativePath
      ? normalizePosixPath(node.repoRelativePath)
      : node.id.startsWith('module:src/')
        ? normalizePosixPath(`patmail-extension/${node.id.slice('module:'.length)}`)
        : ''
    if (rel) {
      let list = fileToNodeIds.get(rel)
      if (!list) {
        list = []
        fileToNodeIds.set(rel, list)
      }
      list.push(node.id)
    }
  }

  const sortedEdges = [...(graph?.edges ?? [])].sort((a, b) => compareStable(a.id, b.id))
  for (const edge of sortedEdges) {
    if (!edge || typeof edge.id !== 'string' || typeof edge.from !== 'string' || typeof edge.to !== 'string') continue
    edgesById.set(edge.id, edge)
    if (!outEdges.has(edge.from)) outEdges.set(edge.from, [])
    if (!inEdges.has(edge.to)) inEdges.set(edge.to, [])
    outEdges.get(edge.from).push(edge)
    inEdges.get(edge.to).push(edge)
  }

  return { nodesById, edgesById, inEdges, outEdges, evidenceById, fileToNodeIds, workflowIds }
}

function isCredibleGrade(resolution) {
  return resolution === 'confirmed' || resolution === 'conditional'
}

function edgeMatchesFilter(edge, { allowConditional, includeTypeOnly }) {
  if (!isImpactTraversableEdge(edge, includeTypeOnly)) return false
  if (edge.resolution === 'confirmed') return true
  if (allowConditional && edge.resolution === 'conditional') return true
  return false
}

function compareWitnessOrder(a, b) {
  const ra = RESOLUTION_RANK[a.grade] ?? 3
  const rb = RESOLUTION_RANK[b.grade] ?? 3
  if (ra !== rb) return ra - rb
  if (a.edgeIds.length !== b.edgeIds.length) return a.edgeIds.length - b.edgeIds.length
  const wfCmp = compareStable(a.workflowId, b.workflowId)
  if (wfCmp !== 0) return wfCmp
  return compareStable(a.edgeIds.join('|'), b.edgeIds.join('|'))
}

function buildWitnessFromForwardChain({ index, side, workflowId, targetId, forwardEdges }) {
  const nodeIds = []
  const edgeIds = []
  const evidenceByEdge = {}
  const conditions = []

  if (forwardEdges.length === 0) {
    nodeIds.push(workflowId)
  } else {
    nodeIds.push(forwardEdges[0].from)
    for (const e of forwardEdges) {
      nodeIds.push(e.to)
      edgeIds.push(e.id)
      const evList = [...new Set((e.evidenceIds ?? []).filter(id => index.evidenceById.has(id)))].sort(compareStable)
      evidenceByEdge[e.id] = evList
      if (e.resolution === 'conditional') {
        conditions.push({
          edgeId: e.id,
          ...(e.branch ? { branch: String(e.branch) } : {}),
          ...(e.qualifier ? { qualifier: String(e.qualifier) } : {}),
        })
      }
    }
  }
  const grade = forwardEdges.length === 0 ? 'confirmed' : weakestResolution(forwardEdges.map(e => e.resolution))
  return {
    side,
    workflowId,
    targetId,
    grade: grade === 'confirmed' ? 'confirmed' : 'conditional',
    nodeIds,
    edgeIds,
    evidenceByEdge,
    conditions,
  }
}

function reconstructReverseChain(nodeId, startNodeId, parentEdgeByNode, seedPrefixEdges) {
  const revEdges = []
  let cursor = nodeId
  const guard = new Set([cursor])
  while (cursor !== startNodeId) {
    const pe = parentEdgeByNode.get(cursor)
    if (!pe || guard.has(pe.to)) break
    revEdges.push(pe)
    guard.add(pe.to)
    cursor = pe.to
  }
  revEdges.push(...seedPrefixEdges)
  return revEdges
}

function appendWorkflowChain(foundWorkflows, workflowId, revEdges, maxChainsPerWorkflow) {
  let entry = foundWorkflows.get(workflowId)
  if (!entry) {
    entry = { chains: [], seenKeys: new Set() }
    foundWorkflows.set(workflowId, entry)
  }
  if (entry.chains.length >= maxChainsPerWorkflow) return
  const key = revEdges.map(e => e.id).join('|')
  if (entry.seenKeys.has(key)) return
  entry.seenKeys.add(key)
  entry.chains.push(revEdges)
}

function runReversePass({
  index,
  startNodeId,
  seedPrefixEdges = [],
  allowConditional,
  includeTypeOnly,
  maxDepth,
  maxVisitedNodes,
  maxInspectedEdges,
  maxWitnessesPerWorkflow = DEFAULT_IMPACT_BUDGETS.maxWitnessesPerWorkflow,
}) {
  // Each queue entry tracks the reverse edge chain from target back toward upstream workflow.
  const visitedDist = new Map([[startNodeId, seedPrefixEdges.length]])
  const parentEdgeByNode = new Map()
  const queue = [{ id: startNodeId, dist: seedPrefixEdges.length }]
  let head = 0
  let inspectedEdges = 0
  const hitReasons = new Set()
  const foundWorkflows = new Map() // workflowId -> { chains: Edge[][], seenKeys: Set<string> }
  const maxChainsPerWorkflow = Math.max(1, maxWitnessesPerWorkflow) + 1

  // If the start node itself is a workflow
  if (index.nodesById.get(startNodeId)?.kind === 'workflow') {
    appendWorkflowChain(foundWorkflows, startNodeId, [...seedPrefixEdges], maxChainsPerWorkflow)
  }

  while (head < queue.length) {
    const current = queue[head++]
    const incoming = index.inEdges.get(current.id) ?? []

    for (const edge of incoming) {
      if (edge.from === edge.to) continue // ignore self-loop
      if (!edgeMatchesFilter(edge, { allowConditional, includeTypeOnly })) continue

      const alreadyVisited = visitedDist.has(edge.from)
      const nextNode = index.nodesById.get(edge.from)

      if (alreadyVisited) {
        // Do not re-enqueue already-visited workflow nodes, but capture bounded alternate witnesses
        if (
          nextNode?.kind === 'workflow' &&
          current.dist < maxDepth &&
          (foundWorkflows.get(edge.from)?.chains.length ?? 0) < maxChainsPerWorkflow
        ) {
          const revEdges = [
            edge,
            ...reconstructReverseChain(current.id, startNodeId, parentEdgeByNode, seedPrefixEdges),
          ]
          appendWorkflowChain(foundWorkflows, edge.from, revEdges, maxChainsPerWorkflow)
        }
        continue
      }

      // Check depth limit ONLY when an actual unexplored credible upstream edge exists!
      if (current.dist >= maxDepth) {
        hitReasons.add('depth_limit')
        continue
      }
      if (inspectedEdges >= maxInspectedEdges) {
        hitReasons.add('edge_budget')
        break
      }
      inspectedEdges += 1

      if (visitedDist.size >= maxVisitedNodes) {
        hitReasons.add('node_budget')
        break
      }

      const nextDist = current.dist + 1
      visitedDist.set(edge.from, nextDist)
      parentEdgeByNode.set(edge.from, edge)
      if (nextNode?.kind === 'workflow') {
        const revEdges = reconstructReverseChain(edge.from, startNodeId, parentEdgeByNode, seedPrefixEdges)
        appendWorkflowChain(foundWorkflows, edge.from, revEdges, maxChainsPerWorkflow)
      }
      queue.push({ id: edge.from, dist: nextDist })
    }
    if (hitReasons.has('edge_budget') || hitReasons.has('node_budget')) {
      break
    }
  }

  return {
    visitedCount: visitedDist.size,
    inspectedEdges,
    hitReasons: [...hitReasons],
    foundWorkflows,
  }
}

function collectSecondaryWorkflows(
  index,
  startNodeId,
  {
    seedPrefixEdges = [],
    includeTypeOnly = false,
    mode,
    maxDepth = 40,
    maxVisitedNodes = 4000,
    maxInspectedEdges = 20000,
  },
) {
  // mode: 'unverified' (candidate/unresolved included) or 'type_only' (importsType with credible grade only)
  const visited = new Set([startNodeId])
  const queue = [{ id: startNodeId, dist: seedPrefixEdges.length }]
  let head = 0
  let inspectedEdges = 0
  const workflows = new Set()

  if (index.nodesById.get(startNodeId)?.kind === 'workflow') {
    if (mode !== 'type_only' || seedPrefixEdges.every(e => isCredibleGrade(e.resolution))) {
      workflows.add(startNodeId)
    }
  }

  while (head < queue.length) {
    const cur = queue[head++]
    if (cur.dist >= maxDepth) continue
    for (const edge of index.inEdges.get(cur.id) ?? []) {
      if (edge.from === edge.to) continue
      const ok =
        mode === 'type_only'
          ? isImpactTraversableEdge(edge, true) && isCredibleGrade(edge.resolution)
          : isImpactTraversableEdge(edge, includeTypeOnly)
      if (!ok) continue
      if (visited.has(edge.from)) continue
      if (inspectedEdges >= maxInspectedEdges || visited.size >= maxVisitedNodes) {
        return [...workflows].sort(compareStable)
      }
      inspectedEdges += 1
      visited.add(edge.from)
      const n = index.nodesById.get(edge.from)
      if (n?.kind === 'workflow') workflows.add(edge.from)
      queue.push({ id: edge.from, dist: cur.dist + 1 })
    }
  }
  return [...workflows].sort(compareStable)
}

function buildScopeReport({
  index,
  targetId,
  startNodeId,
  seedPrefixEdges = [],
  side = 'head',
  includeTypeOnly = false,
  maxDepth = DEFAULT_IMPACT_BUDGETS.maxDepth,
  maxVisitedNodes = DEFAULT_IMPACT_BUDGETS.maxVisitedNodes,
  maxInspectedEdges = DEFAULT_IMPACT_BUDGETS.maxInspectedEdges,
  maxWitnessesPerWorkflow = DEFAULT_IMPACT_BUDGETS.maxWitnessesPerWorkflow,
}) {
  const safeDepth = Math.max(1, Number(maxDepth) || DEFAULT_IMPACT_BUDGETS.maxDepth)
  const safeMaxNodes = Math.max(1, Number(maxVisitedNodes) || DEFAULT_IMPACT_BUDGETS.maxVisitedNodes)
  const safeMaxEdges = Math.max(1, Number(maxInspectedEdges) || DEFAULT_IMPACT_BUDGETS.maxInspectedEdges)
  const safeMaxWitnesses = Math.max(
    1,
    Number(maxWitnessesPerWorkflow) || DEFAULT_IMPACT_BUDGETS.maxWitnessesPerWorkflow,
  )

  if (!index.nodesById.has(startNodeId)) {
    return {
      side,
      targetId,
      disposition: 'target_missing',
      exclusionReason: null,
      targetStatus: 'unknown_target',
      coverage: 'unavailable',
      reasons: ['target_not_found'],
      directReferrerCount: 0,
      directWorkflowIds: [],
      confirmedWorkflowIds: [],
      conditionalOnlyWorkflowIds: [],
      allCredibleWorkflowIds: [],
      indirectOnlyWorkflowIds: [],
      unverifiedWorkflowIds: [],
      typeOnlyWorkflowIds: [],
      visitedNodeCount: 0,
      inspectedEdgeCount: 0,
      evidenceCount: 0,
      witnesses: [],
      witnessesTruncated: false,
      omittedWitnessCount: 0,
    }
  }

  const seedHasConditional = seedPrefixEdges.some(e => e.resolution === 'conditional')

  // Pass 1: confirmed-only (guarantees a long confirmed path always beats a shorter conditional path!)
  // If a callsite seed itself is conditional, no path through it can be confirmed.
  const pass1 = seedHasConditional
    ? { visitedCount: 0, inspectedEdges: 0, hitReasons: [], foundWorkflows: new Map() }
    : runReversePass({
        index,
        startNodeId,
        seedPrefixEdges,
        allowConditional: false,
        includeTypeOnly,
        maxDepth: safeDepth,
        maxVisitedNodes: safeMaxNodes,
        maxInspectedEdges: safeMaxEdges,
        maxWitnessesPerWorkflow: safeMaxWitnesses,
      })

  // Pass 2: confirmed + conditional
  const pass2 = runReversePass({
    index,
    startNodeId,
    seedPrefixEdges,
    allowConditional: true,
    includeTypeOnly,
    maxDepth: safeDepth,
    maxVisitedNodes: safeMaxNodes,
    maxInspectedEdges: safeMaxEdges,
    maxWitnessesPerWorkflow: safeMaxWitnesses,
  })

  const confirmedSet = new Set(pass1.foundWorkflows.keys())
  const conditionalOnlySet = new Set()
  for (const wfId of pass2.foundWorkflows.keys()) {
    if (!confirmedSet.has(wfId)) conditionalOnlySet.add(wfId)
  }
  const allCredibleSet = new Set([...confirmedSet, ...conditionalOnlySet])

  // Direct referrers & direct workflows
  const directIncoming = (index.inEdges.get(startNodeId) ?? []).filter(
    e => e.from !== e.to && isImpactTraversableEdge(e, includeTypeOnly) && isCredibleGrade(e.resolution),
  )
  const directReferrers = new Set(seedPrefixEdges.length > 0 ? [startNodeId] : directIncoming.map(e => e.from))
  const directWorkflows = new Set()
  if (seedPrefixEdges.length > 0) {
    if (index.nodesById.get(startNodeId)?.kind === 'workflow') directWorkflows.add(startNodeId)
  } else {
    for (const e of directIncoming) {
      if (index.nodesById.get(e.from)?.kind === 'workflow') directWorkflows.add(e.from)
    }
  }

  const indirectOnlyWorkflowIds = [...allCredibleSet].filter(id => !directWorkflows.has(id)).sort(compareStable)

  // Secondary non-credible and type-only lists (strictly excluded from credible counts and using identical budgets!)
  const unverifiedAll = collectSecondaryWorkflows(index, startNodeId, {
    seedPrefixEdges,
    includeTypeOnly,
    mode: 'unverified',
    maxDepth: safeDepth,
    maxVisitedNodes: safeMaxNodes,
    maxInspectedEdges: safeMaxEdges,
  })
  const unverifiedWorkflowIds = unverifiedAll.filter(id => !allCredibleSet.has(id))
  const typeOnlyWorkflowIds = includeTypeOnly
    ? []
    : collectSecondaryWorkflows(index, startNodeId, {
        seedPrefixEdges,
        includeTypeOnly: true,
        mode: 'type_only',
        maxDepth: safeDepth,
        maxVisitedNodes: safeMaxNodes,
        maxInspectedEdges: safeMaxEdges,
      }).filter(id => !allCredibleSet.has(id))

  // Build ordered witnesses (confirmed first, then conditional-only)
  const allWitnesses = []
  for (const [wfId, entry] of pass1.foundWorkflows.entries()) {
    for (const fwdEdges of entry.chains) {
      allWitnesses.push(
        buildWitnessFromForwardChain({ index, side, workflowId: wfId, targetId, forwardEdges: fwdEdges }),
      )
    }
  }
  for (const [wfId, entry] of pass2.foundWorkflows.entries()) {
    if (confirmedSet.has(wfId)) continue
    for (const fwdEdges of entry.chains) {
      allWitnesses.push(
        buildWitnessFromForwardChain({ index, side, workflowId: wfId, targetId, forwardEdges: fwdEdges }),
      )
    }
  }
  allWitnesses.sort(compareWitnessOrder)

  const witnessCountByWf = new Map()
  const keptWitnesses = []
  let omittedWitnessCount = 0
  for (const w of allWitnesses) {
    const c = witnessCountByWf.get(w.workflowId) ?? 0
    if (c >= safeMaxWitnesses) {
      omittedWitnessCount += 1
      continue
    }
    witnessCountByWf.set(w.workflowId, c + 1)
    keptWitnesses.push(w)
  }

  const allEvIds = new Set()
  for (const w of keptWitnesses) {
    for (const evList of Object.values(w.evidenceByEdge)) {
      for (const eid of evList) allEvIds.add(eid)
    }
  }

  const reasons = [...new Set([...pass1.hitReasons, ...pass2.hitReasons])].sort(compareStable)
  const isTruncated = reasons.length > 0
  const coverage = isTruncated ? 'partial' : 'complete'

  let targetStatus = 'credible_impact'
  if (isTruncated) {
    targetStatus = 'budget_limited'
  } else if (allCredibleSet.size === 0) {
    const hasAnyCandidate =
      unverifiedWorkflowIds.length > 0 ||
      (index.inEdges.get(startNodeId) ?? []).some(
        e =>
          isImpactTraversableEdge(e, includeTypeOnly) &&
          (e.resolution === 'candidate' || e.resolution === 'unresolved'),
      )
    targetStatus = hasAnyCandidate ? 'candidate_only' : 'isolated_no_references'
  }

  const confirmedWorkflowIds = [...confirmedSet].sort(compareStable)
  const conditionalOnlyWorkflowIds = [...conditionalOnlySet].sort(compareStable)
  const allCredibleWorkflowIds = [...allCredibleSet].sort(compareStable)

  return {
    side,
    targetId,
    disposition: 'analyzed',
    exclusionReason: null,
    targetStatus,
    coverage,
    reasons,
    directReferrerCount: directReferrers.size,
    directWorkflowIds: [...directWorkflows].sort(compareStable),
    confirmedWorkflowIds,
    conditionalOnlyWorkflowIds,
    allCredibleWorkflowIds,
    indirectOnlyWorkflowIds,
    unverifiedWorkflowIds,
    typeOnlyWorkflowIds,
    visitedNodeCount: Math.max(pass1.visitedCount, pass2.visitedCount),
    inspectedEdgeCount: Math.max(pass1.inspectedEdges, pass2.inspectedEdges),
    evidenceCount: allEvIds.size,
    witnesses: keptWitnesses,
    witnessesTruncated: omittedWitnessCount > 0,
    omittedWitnessCount,
  }
}

export function analyzeAssetImpact(index, assetId, options = {}) {
  const resolvedId = resolveNodeId(index, String(assetId ?? '').trim())
  return buildScopeReport({
    index,
    targetId: resolvedId,
    startNodeId: resolvedId,
    side: options.side ?? 'head',
    includeTypeOnly: options.includeTypeOnly === true,
    maxDepth: options.maxDepth,
    maxVisitedNodes: options.maxVisitedNodes,
    maxInspectedEdges: options.maxInspectedEdges,
    maxWitnessesPerWorkflow: options.maxWitnessesPerWorkflow,
  })
}

/**
 * Callsite-scoped edge impact: traces strictly upstream of `edge.from` so sibling callers
 * referencing the same `edge.to` target are never falsely implicated.
 * Cleanly separates rule exclusions (`excluded_non_traversable`, `excluded_type_only`),
 * unverified candidates (`unverified_candidate`), and missing/invalid edges (`target_missing`)
 * from coverage/truncation `reasons`.
 */
export function analyzeEdgeCallsiteImpact(index, edge, options = {}) {
  const includeTypeOnly = options.includeTypeOnly === true
  const side = options.side ?? 'head'
  const emptyBase = {
    side,
    targetId: String(edge?.to ?? edge?.id ?? ''),
    directReferrerCount: 0,
    directWorkflowIds: [],
    confirmedWorkflowIds: [],
    conditionalOnlyWorkflowIds: [],
    allCredibleWorkflowIds: [],
    indirectOnlyWorkflowIds: [],
    unverifiedWorkflowIds: [],
    typeOnlyWorkflowIds: [],
    visitedNodeCount: 0,
    inspectedEdgeCount: 0,
    evidenceCount: 0,
    witnesses: [],
    witnessesTruncated: false,
    omittedWitnessCount: 0,
  }
  if (
    !edge ||
    typeof edge.from !== 'string' ||
    typeof edge.to !== 'string' ||
    !index.nodesById.has(edge.from) ||
    !index.nodesById.has(edge.to)
  ) {
    return {
      ...emptyBase,
      disposition: 'target_missing',
      exclusionReason: null,
      targetStatus: 'unknown_target',
      coverage: 'unavailable',
      reasons: ['edge_missing_or_invalid'],
    }
  }
  if (edge.kind === 'importsType' && !includeTypeOnly) {
    return {
      ...emptyBase,
      disposition: 'excluded_type_only',
      exclusionReason: 'type_only_import',
      targetStatus: 'excluded_type_only',
      coverage: 'complete',
      reasons: [],
    }
  }
  if (!isImpactTraversableEdge(edge, includeTypeOnly)) {
    return {
      ...emptyBase,
      disposition: 'excluded_non_traversable',
      exclusionReason: `non_traversable_edge_kind:${String(edge.kind ?? 'unknown')}`,
      targetStatus: 'excluded_by_rule',
      coverage: 'complete',
      reasons: [],
    }
  }
  if (!isCredibleGrade(edge.resolution)) {
    return {
      ...emptyBase,
      disposition: 'unverified_candidate',
      exclusionReason: `edge_resolution_${String(edge.resolution ?? 'unresolved')}`,
      targetStatus: 'candidate_only',
      coverage: 'complete',
      reasons: [],
    }
  }
  const report = buildScopeReport({
    index,
    targetId: edge.to,
    startNodeId: edge.from,
    seedPrefixEdges: [edge],
    side,
    includeTypeOnly,
    maxDepth: options.maxDepth,
    maxVisitedNodes: options.maxVisitedNodes,
    maxInspectedEdges: options.maxInspectedEdges,
    maxWitnessesPerWorkflow: options.maxWitnessesPerWorkflow,
  })
  if (edge.kind === 'importsType' && includeTypeOnly) {
    return { ...report, typeDependencyAnalyzed: true }
  }
  return report
}

/**
 * Independent witness verifier: re-validates every step from scratch against the source snapshot.
 */
export function verifyImpactWitness(index, witness, options = {}) {
  const errors = []
  const push = (code, reason, safeLocation = 'witness') => errors.push({ code, reason, safeLocation })
  const includeTypeOnly = options.includeTypeOnly === true

  if (!witness || typeof witness !== 'object') {
    push('INVALID_WITNESS', 'Witness must be an object')
    return { ok: false, errors }
  }
  if (witness.side !== 'base' && witness.side !== 'head') {
    push(
      'WITNESS_INVALID_SIDE',
      `Witness side must be base or head, got ${String(witness.side)}`,
      String(witness.workflowId),
    )
  }
  if (options.expectedSide && witness.side !== options.expectedSide) {
    push(
      'WITNESS_SIDE_MISMATCH',
      `Expected side ${options.expectedSide}, got ${String(witness.side)}`,
      witness.workflowId,
    )
  }
  if (!index.nodesById.has(witness.workflowId) || index.nodesById.get(witness.workflowId)?.kind !== 'workflow') {
    push('WITNESS_INVALID_OWNER', `Owner workflow not found: ${String(witness.workflowId)}`, String(witness.workflowId))
  }
  if (!index.nodesById.has(witness.targetId)) {
    push('WITNESS_MISSING_TARGET', `Target node not found: ${String(witness.targetId)}`, String(witness.targetId))
  }
  const nodeIds = Array.isArray(witness.nodeIds) ? witness.nodeIds : []
  const edgeIds = Array.isArray(witness.edgeIds) ? witness.edgeIds : []
  if (nodeIds.length === 0 || nodeIds[0] !== witness.workflowId || nodeIds[nodeIds.length - 1] !== witness.targetId) {
    push(
      'WITNESS_ENDPOINT_MISMATCH',
      'Witness nodeIds must start at workflowId and end at targetId',
      String(witness.workflowId),
    )
  }
  if (nodeIds.length !== edgeIds.length + 1) {
    push('WITNESS_CHAIN_LENGTH_MISMATCH', 'nodeIds.length must equal edgeIds.length + 1', String(witness.workflowId))
  }
  const edgeGrades = []
  for (let i = 0; i < edgeIds.length; i += 1) {
    const eid = edgeIds[i]
    const edge = index.edgesById.get(eid)
    if (!edge) {
      push('WITNESS_MISSING_EDGE', `Edge not found in ${String(witness.side)} snapshot: ${eid}`, eid)
      continue
    }
    if (edge.from !== nodeIds[i] || edge.to !== nodeIds[i + 1]) {
      push(
        'WITNESS_BROKEN_CHAIN',
        `Edge ${eid} (${edge.from}->${edge.to}) does not match chain (${nodeIds[i]}->${nodeIds[i + 1]})`,
        eid,
      )
    }
    if (!isImpactTraversableEdge(edge, includeTypeOnly)) {
      push('WITNESS_FORBIDDEN_EDGE_KIND', `Edge ${eid} has non-traversable kind: ${edge.kind}`, eid)
    }
    edgeGrades.push(edge.resolution ?? 'unresolved')
    const claimedEv = witness.evidenceByEdge?.[eid] ?? []
    const edgeEvSet = new Set(Array.isArray(edge.evidenceIds) ? edge.evidenceIds : [])
    for (const evId of claimedEv) {
      if (!index.evidenceById.has(evId)) {
        push('WITNESS_MISSING_EVIDENCE', `Evidence ${evId} referenced by ${eid} does not exist`, eid)
      } else if (!edgeEvSet.has(evId)) {
        push('WITNESS_UNBOUND_EVIDENCE', `Evidence ${evId} is not attached to edge ${eid}`, eid)
      }
    }
  }
  const edgeIdSet = new Set(edgeIds)
  for (const cond of Array.isArray(witness.conditions) ? witness.conditions : []) {
    if (!cond || !edgeIdSet.has(cond.edgeId)) {
      push(
        'WITNESS_INVALID_CONDITION',
        `Condition references edge not in witness: ${String(cond?.edgeId ?? '')}`,
        String(witness.workflowId),
      )
      continue
    }
    const condEdge = index.edgesById.get(cond.edgeId)
    if (condEdge && condEdge.resolution !== 'conditional') {
      push(
        'WITNESS_NON_CONDITIONAL_CONDITION',
        `Condition references non-conditional edge: ${cond.edgeId}`,
        cond.edgeId,
      )
    }
  }
  if (edgeGrades.length > 0) {
    const actualGrade = weakestResolution(edgeGrades)
    if (!isCredibleGrade(actualGrade)) {
      push(
        'WITNESS_NON_CREDIBLE_GRADE',
        `Witness resolves to non-credible grade: ${actualGrade}`,
        String(witness.workflowId),
      )
    } else if (actualGrade !== witness.grade) {
      push(
        'WITNESS_GRADE_MISMATCH',
        `Claimed grade ${String(witness.grade)} != actual ${actualGrade}`,
        String(witness.workflowId),
      )
    }
  }
  return { ok: errors.length === 0, errors }
}

function scanForAbsolutePaths(obj, errors, pathLabel = 'report') {
  if (typeof obj === 'string') {
    if (ABSOLUTE_PATH_RE.test(obj)) {
      errors.push({
        code: 'ABSOLUTE_PATH_LEAK',
        reason: `Absolute path detected at ${pathLabel}`,
        safeLocation: pathLabel,
      })
    }
    return
  }
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i += 1) scanForAbsolutePaths(obj[i], errors, `${pathLabel}[${i}]`)
    return
  }
  if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) scanForAbsolutePaths(v, errors, `${pathLabel}.${k}`)
  }
}

function verifyScopeReportEntry(scope, index, expectedSide, errors, label) {
  if (!scope || typeof scope !== 'object') {
    errors.push({ code: 'INVALID_SCOPE_REPORT', reason: `${label} is missing`, safeLocation: label })
    return
  }
  if (scope.coverage === 'complete' && Array.isArray(scope.reasons) && scope.reasons.length > 0) {
    errors.push({
      code: 'DISHONEST_COMPLETE_COVERAGE',
      reason: `${label} claims complete coverage despite reasons: ${scope.reasons.join(',')}`,
      safeLocation: label,
    })
  }
  if (
    (scope.coverage === 'partial' || scope.coverage === 'unavailable') &&
    (!Array.isArray(scope.reasons) || scope.reasons.length === 0)
  ) {
    errors.push({
      code: 'MISSING_COVERAGE_REASON',
      reason: `${label} claims ${scope.coverage} coverage without reasons`,
      safeLocation: label,
    })
  }
  const excludedDispositions = new Set(['excluded_non_traversable', 'excluded_type_only', 'unverified_candidate'])
  if (excludedDispositions.has(scope.disposition)) {
    if (typeof scope.exclusionReason !== 'string' || !scope.exclusionReason) {
      errors.push({
        code: 'MISSING_EXCLUSION_REASON',
        reason: `${label} has disposition ${scope.disposition} without exclusionReason`,
        safeLocation: label,
      })
    }
    if (Array.isArray(scope.allCredibleWorkflowIds) && scope.allCredibleWorkflowIds.length > 0) {
      errors.push({
        code: 'EXCLUDED_SCOPE_HAS_CREDIBLE_WORKFLOWS',
        reason: `${label} is excluded (${scope.disposition}) yet lists credible workflows`,
        safeLocation: label,
      })
    }
  }
  const confirmed = new Set(scope.confirmedWorkflowIds ?? [])
  const conditionalOnly = new Set(scope.conditionalOnlyWorkflowIds ?? [])
  for (const wf of confirmed) {
    if (conditionalOnly.has(wf)) {
      errors.push({
        code: 'OVERLAPPING_WORKFLOW_BUCKETS',
        reason: `${wf} appears in both confirmed and conditionalOnly`,
        safeLocation: label,
      })
    }
  }
  const expectedAll = [...new Set([...confirmed, ...conditionalOnly])].sort(compareStable)
  const actualAll = [...(scope.allCredibleWorkflowIds ?? [])].sort(compareStable)
  if (expectedAll.length !== actualAll.length || expectedAll.some((w, i) => w !== actualAll[i])) {
    errors.push({
      code: 'WORKFLOW_COUNT_MISMATCH',
      reason: `${label} allCredibleWorkflowIds does not match union`,
      safeLocation: label,
    })
  }
  if (index) {
    const witnessedWfs = new Set()
    for (const w of scope.witnesses ?? []) {
      const check = verifyImpactWitness(index, w, { expectedSide })
      if (!check.ok) errors.push(...check.errors)
      if (w?.workflowId) witnessedWfs.add(w.workflowId)
    }
    for (const wfId of expectedAll) {
      if (!witnessedWfs.has(wfId)) {
        errors.push({
          code: 'MISSING_WORKFLOW_WITNESS',
          reason: `${label} lacks witness for credible workflow ${wfId}`,
          safeLocation: label,
        })
      }
    }
  }
}

/**
 * Independent verifier for generated impact reports (both single-asset and compare reports).
 */
export function verifyImpactReport(report, options = {}) {
  const errors = []
  if (!report || typeof report !== 'object') {
    return {
      ok: false,
      errors: [{ code: 'INVALID_REPORT', reason: 'Report must be an object', safeLocation: 'report' }],
    }
  }
  if (report.schemaVersion !== IMPACT_SCHEMA_VERSION) {
    errors.push({
      code: 'UNSUPPORTED_SCHEMA',
      reason: `Expected schemaVersion ${IMPACT_SCHEMA_VERSION}`,
      safeLocation: 'schemaVersion',
    })
  }
  scanForAbsolutePaths(report, errors, 'report')

  const baseIdx = options.baseSnapshot
    ? createGraphImpactIndex(options.baseSnapshot.graph, options.baseSnapshot.evidence)
    : null
  const headIdx = options.headSnapshot
    ? createGraphImpactIndex(options.headSnapshot.graph, options.headSnapshot.evidence)
    : null

  if (options.baseSnapshot?.manifest?.contentDigest && report.base?.contentDigest) {
    if (report.base.contentDigest !== options.baseSnapshot.manifest.contentDigest) {
      errors.push({
        code: 'BASE_DIGEST_MISMATCH',
        reason: 'Report base contentDigest mismatch',
        safeLocation: 'base.contentDigest',
      })
    }
  }
  if (options.headSnapshot?.manifest?.contentDigest && report.head?.contentDigest) {
    if (report.head.contentDigest !== options.headSnapshot.manifest.contentDigest) {
      errors.push({
        code: 'HEAD_DIGEST_MISMATCH',
        reason: 'Report head contentDigest mismatch',
        safeLocation: 'head.contentDigest',
      })
    }
  }

  if (report.mode === 'asset' && report.scope) {
    verifyScopeReportEntry(report.scope, headIdx ?? baseIdx, report.scope.side ?? 'head', errors, 'scope')
    return { ok: errors.length === 0, errors }
  }

  if (report.fileSummary && Array.isArray(report.fileSummary.classifiedFiles)) {
    const bucketSum = Object.values(report.fileSummary.bucketCounts ?? {}).reduce((a, b) => a + Number(b || 0), 0)
    if (bucketSum !== report.fileSummary.classifiedFiles.length) {
      errors.push({
        code: 'FILE_BUCKET_CONSERVATION_ERROR',
        reason: `Bucket sum (${bucketSum}) != classifiedFiles (${report.fileSummary.classifiedFiles.length})`,
        safeLocation: 'fileSummary.bucketCounts',
      })
    }
  }

  const expectedByWorkflow = new Set()
  for (const entry of report.seedImpacts ?? []) {
    if (entry.baseScope) {
      verifyScopeReportEntry(entry.baseScope, baseIdx, 'base', errors, `seedImpacts[${entry.seedId}].baseScope`)
      for (const wfId of entry.baseScope.allCredibleWorkflowIds ?? []) expectedByWorkflow.add(wfId)
    }
    if (entry.headScope) {
      verifyScopeReportEntry(entry.headScope, headIdx, 'head', errors, `seedImpacts[${entry.seedId}].headScope`)
      for (const wfId of entry.headScope.allCredibleWorkflowIds ?? []) expectedByWorkflow.add(wfId)
    }
  }

  if (Array.isArray(report.byWorkflow)) {
    const seenWf = new Set()
    for (const row of report.byWorkflow) {
      const wfId = row?.workflowId
      if (!wfId) continue
      if (seenWf.has(wfId)) {
        errors.push({
          code: 'DUPLICATE_WORKFLOW_ROW',
          reason: `Duplicate workflow row in byWorkflow: ${wfId}`,
          safeLocation: 'byWorkflow',
        })
      }
      seenWf.add(wfId)
    }
    if (seenWf.size !== expectedByWorkflow.size || [...expectedByWorkflow].some(id => !seenWf.has(id))) {
      errors.push({
        code: 'BY_WORKFLOW_MISMATCH',
        reason: `byWorkflow (${seenWf.size}) does not match union of seedImpacts credible workflows (${expectedByWorkflow.size})`,
        safeLocation: 'byWorkflow',
      })
    }
  }

  return { ok: errors.length === 0, errors }
}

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
  if (options.expectedTargetId && witness.targetId !== options.expectedTargetId) {
    push(
      'WITNESS_TARGET_MISMATCH',
      `Witness targetId (${String(witness.targetId)}) != expected targetId (${options.expectedTargetId})`,
      String(witness.workflowId),
    )
  }
  const nodeIds = Array.isArray(witness.nodeIds) ? witness.nodeIds : []
  const edgeIds = Array.isArray(witness.edgeIds) ? witness.edgeIds : []
  if (edgeIds.length === 0 && witness.workflowId !== witness.targetId) {
    push(
      'WITNESS_EMPTY_PATH',
      `Witness for ${String(witness.workflowId)} -> ${String(witness.targetId)} must not have an empty edge path`,
      String(witness.workflowId),
    )
  }
  if (nodeIds.length === 0 || nodeIds[0] !== witness.workflowId || nodeIds[nodeIds.length - 1] !== witness.targetId) {
    push(
      'WITNESS_ENDPOINT_MISMATCH',
      'Witness nodeIds must start at workflowId and end at targetId',
      String(witness.workflowId),
    )
  } else if (options.expectedTargetId && nodeIds[nodeIds.length - 1] !== options.expectedTargetId) {
    push(
      'WITNESS_ENDPOINT_MISMATCH',
      `Witness path end (${nodeIds[nodeIds.length - 1]}) != expected targetId (${options.expectedTargetId})`,
      String(witness.workflowId),
    )
  }
  if (options.expectedCallsiteEdge) {
    const expEdge = options.expectedCallsiteEdge
    const lastEdgeId = edgeIds[edgeIds.length - 1]
    const lastFrom = nodeIds[nodeIds.length - 2]
    const lastTo = nodeIds[nodeIds.length - 1]
    if (lastEdgeId !== expEdge.id || lastFrom !== expEdge.from || lastTo !== expEdge.to) {
      push(
        'WITNESS_CALLSITE_ENDPOINT_MISMATCH',
        `Witness tail (${String(lastFrom)} -[${String(lastEdgeId)}]-> ${String(lastTo)}) != callsite edge (${expEdge.from} -[${expEdge.id}]-> ${expEdge.to})`,
        String(witness.workflowId),
      )
    }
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

function deriveExpectedTargetForSeedSide(srcSeed, side, index) {
  if (!srcSeed || typeof srcSeed !== 'object') return { targetId: null, expectedNodeIds: [] }
  if (srcSeed.granularity === 'file_level') {
    const sidePath =
      side === 'base'
        ? (srcSeed.oldFilePath ?? (srcSeed.kind === 'file_module_added' ? null : srcSeed.filePath ?? null))
        : (srcSeed.kind === 'file_module_removed' ? null : srcSeed.filePath ?? null)
    const declaredIds = side === 'base' ? (srcSeed.baseNodeIds ?? []) : (srcSeed.headNodeIds ?? [])
    if (index && sidePath) {
      const matches = []
      for (const n of index.nodesById.values()) {
        if (n.repoRelativePath === sidePath) matches.push(n.id)
      }
      matches.sort(compareStable)
      return {
        targetId: matches[0] ?? (declaredIds[0] ?? null),
        expectedNodeIds: matches,
        sidePath,
        declaredIds,
      }
    }
    return {
      targetId: declaredIds[0] ?? null,
      expectedNodeIds: declaredIds,
      sidePath,
      declaredIds,
    }
  }
  if (srcSeed.granularity === 'semantic_node') {
    return { targetId: srcSeed.nodeId ?? null, expectedNodeIds: srcSeed.nodeId ? [srcSeed.nodeId] : [] }
  }
  if (srcSeed.granularity === 'semantic_edge') {
    if (index && srcSeed.edgeId) {
      const edge = index.edgesById.get(srcSeed.edgeId)
      if (!edge) {
        return { targetId: srcSeed.toId ?? null, edgeMissingInGraph: true, callsiteEdge: null }
      }
      return { targetId: edge.to, edgeMissingInGraph: false, callsiteEdge: { id: edge.id, from: edge.from, to: edge.to } }
    }
    return { targetId: srcSeed.toId ?? null, edgeMissingInGraph: false, callsiteEdge: null }
  }
  return { targetId: null, expectedNodeIds: [] }
}

function verifyScopeReportEntry(scope, index, expectedSide, errors, label, extra = {}) {
  if (!scope || typeof scope !== 'object') {
    errors.push({ code: 'INVALID_SCOPE_REPORT', reason: `${label} is missing`, safeLocation: label })
    return
  }
  if (extra.expectedTargetId && scope.targetId !== extra.expectedTargetId) {
    errors.push({
      code: 'SCOPE_TARGET_MISMATCH',
      reason: `${label}.targetId (${String(scope.targetId ?? '')}) != expected targetId (${extra.expectedTargetId})`,
      safeLocation: `${label}.targetId`,
    })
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
  const expectedWitnessTarget = extra.expectedTargetId ?? scope.targetId ?? null
  for (const w of scope.witnesses ?? []) {
    if (expectedWitnessTarget && w?.targetId !== expectedWitnessTarget) {
      errors.push({
        code: 'WITNESS_TARGET_MISMATCH',
        reason: `${label} witness for ${String(w?.workflowId ?? '')} has targetId (${String(w?.targetId ?? '')}) != expected (${expectedWitnessTarget})`,
        safeLocation: label,
      })
    }
    const wNodes = Array.isArray(w?.nodeIds) ? w.nodeIds : []
    if (wNodes.length > 0 && w?.targetId && wNodes[wNodes.length - 1] !== w.targetId) {
      errors.push({
        code: 'WITNESS_ENDPOINT_MISMATCH',
        reason: `${label} witness path end (${String(wNodes[wNodes.length - 1])}) != witness targetId (${String(w.targetId)})`,
        safeLocation: label,
      })
    }
  }
  if (index) {
    const witnessedWfs = new Set()
    for (const w of scope.witnesses ?? []) {
      const check = verifyImpactWitness(index, w, {
        expectedSide,
        expectedTargetId: expectedWitnessTarget,
        expectedCallsiteEdge: extra.callsiteEdge ?? null,
        includeTypeOnly: extra.includeTypeOnly === true,
      })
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

function verifySnapshotHeaderBinding(label, reportMeta, snapshot, errors) {
  if (!snapshot) return
  if (!reportMeta || typeof reportMeta !== 'object') {
    errors.push({
      code: `${label.toUpperCase()}_META_MISSING`,
      reason: `Report missing ${label} metadata required to verify against snapshot`,
      safeLocation: label,
    })
    return
  }
  const m = snapshot.manifest ?? {}
  if (m.contentDigest && reportMeta.contentDigest !== m.contentDigest) {
    errors.push({
      code: `${label.toUpperCase()}_DIGEST_MISMATCH`,
      reason: `Report ${label}.contentDigest mismatch`,
      safeLocation: `${label}.contentDigest`,
    })
  }
  if (m.sourceCommit && reportMeta.sourceCommit !== m.sourceCommit) {
    errors.push({
      code: `${label.toUpperCase()}_COMMIT_MISMATCH`,
      reason: `Report ${label}.sourceCommit (${String(reportMeta.sourceCommit ?? '')}) != snapshot (${m.sourceCommit})`,
      safeLocation: `${label}.sourceCommit`,
    })
  }
  if (reportMeta.sha && m.sourceCommit && String(reportMeta.sha).toLowerCase() !== String(m.sourceCommit).toLowerCase()) {
    errors.push({
      code: `${label.toUpperCase()}_SHA_MISMATCH`,
      reason: `Report ${label}.sha (${reportMeta.sha}) != snapshot (${m.sourceCommit})`,
      safeLocation: `${label}.sha`,
    })
  }
  if (m.catalogDigest && reportMeta.catalogDigest && reportMeta.catalogDigest !== m.catalogDigest) {
    errors.push({
      code: `${label.toUpperCase()}_CATALOG_DIGEST_MISMATCH`,
      reason: `Report ${label}.catalogDigest mismatch`,
      safeLocation: `${label}.catalogDigest`,
    })
  }
  if (m.generatorVersion && reportMeta.generatorVersion && reportMeta.generatorVersion !== m.generatorVersion) {
    errors.push({
      code: `${label.toUpperCase()}_GENERATOR_MISMATCH`,
      reason: `Report ${label}.generatorVersion mismatch`,
      safeLocation: `${label}.generatorVersion`,
    })
  }
  if (m.counts && reportMeta.counts) {
    if (reportMeta.counts.nodes !== undefined && reportMeta.counts.nodes !== m.counts.nodes) {
      errors.push({
        code: `${label.toUpperCase()}_COUNT_MISMATCH`,
        reason: `Report ${label}.counts.nodes (${reportMeta.counts.nodes}) != snapshot (${m.counts.nodes})`,
        safeLocation: `${label}.counts.nodes`,
      })
    }
    if (reportMeta.counts.edges !== undefined && reportMeta.counts.edges !== m.counts.edges) {
      errors.push({
        code: `${label.toUpperCase()}_COUNT_MISMATCH`,
        reason: `Report ${label}.counts.edges (${reportMeta.counts.edges}) != snapshot (${m.counts.edges})`,
        safeLocation: `${label}.counts.edges`,
      })
    }
  }
}

function expectedPriorityForReasons(reasons) {
  if (reasons.some(r => r.kind === 'edge_removed' || r.kind === 'edge_updated' || r.kind === 'edge_added')) {
    return 'P1_callsite_change'
  }
  if (reasons.some(r => r.kind === 'node_removed' || r.kind === 'node_updated' || r.kind === 'node_added')) {
    return 'P2_semantic_node'
  }
  if (reasons.some(r => typeof r.kind === 'string' && r.kind.startsWith('file_module_'))) {
    return 'P3_file_level'
  }
  return 'P4_manual_review'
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
  if (typeof report.analysisVersion !== 'string' || !report.analysisVersion) {
    errors.push({ code: 'MISSING_ANALYSIS_VERSION', reason: 'analysisVersion is required', safeLocation: 'analysisVersion' })
  }
  if (report.mode !== 'asset' && report.mode !== 'compare') {
    errors.push({ code: 'INVALID_REPORT_MODE', reason: `Invalid mode: ${String(report.mode)}`, safeLocation: 'mode' })
  }
  if (!report.parameters || typeof report.parameters !== 'object') {
    errors.push({ code: 'MISSING_PARAMETERS', reason: 'parameters object is required', safeLocation: 'parameters' })
  }
  scanForAbsolutePaths(report, errors, 'report')

  const baseIdx = options.baseSnapshot
    ? createGraphImpactIndex(options.baseSnapshot.graph, options.baseSnapshot.evidence)
    : null
  const headIdx = options.headSnapshot
    ? createGraphImpactIndex(options.headSnapshot.graph, options.headSnapshot.evidence)
    : null

  if (report.mode === 'asset' && report.scope) {
    const side = report.scope.side === 'base' ? 'base' : 'head'
    const snap = side === 'base' ? options.baseSnapshot ?? options.headSnapshot : options.headSnapshot ?? options.baseSnapshot
    verifySnapshotHeaderBinding(side, report[side], snap, errors)
    verifyScopeReportEntry(report.scope, side === 'base' ? (baseIdx ?? headIdx) : (headIdx ?? baseIdx), side, errors, 'scope', {
      expectedTargetId: typeof report.assetId === 'string' && report.assetId ? report.assetId : null,
      includeTypeOnly: report.parameters?.includeTypeOnly === true,
    })
    return { ok: errors.length === 0, errors }
  }

  // Compare report header checks
  if (!report.head || typeof report.head !== 'object') {
    errors.push({ code: 'HEAD_META_MISSING', reason: 'compare report requires head metadata', safeLocation: 'head' })
  } else {
    for (const f of ['sourceCommit', 'contentDigest', 'catalogDigest', 'generatorVersion']) {
      if (typeof report.head[f] !== 'string' || !report.head[f]) {
        errors.push({ code: 'HEAD_META_FIELD_MISSING', reason: `head.${f} is required`, safeLocation: `head.${f}` })
      }
    }
  }
  verifySnapshotHeaderBinding('base', report.base, options.baseSnapshot, errors)
  verifySnapshotHeaderBinding('head', report.head, options.headSnapshot, errors)

  // File summary conservation checks
  if (!report.fileSummary || typeof report.fileSummary !== 'object') {
    errors.push({ code: 'MISSING_FILE_SUMMARY', reason: 'compare report requires fileSummary', safeLocation: 'fileSummary' })
  } else if (!Array.isArray(report.fileSummary.classifiedFiles)) {
    errors.push({
      code: 'INVALID_CLASSIFIED_FILES',
      reason: 'fileSummary.classifiedFiles must be an array',
      safeLocation: 'fileSummary.classifiedFiles',
    })
  } else {
    const files = report.fileSummary.classifiedFiles
    if (report.fileSummary.totalChangedFiles !== files.length) {
      errors.push({
        code: 'FILE_TOTAL_MISMATCH',
        reason: `fileSummary.totalChangedFiles (${String(report.fileSummary.totalChangedFiles)}) != classifiedFiles.length (${files.length})`,
        safeLocation: 'fileSummary.totalChangedFiles',
      })
    }
    const bucketCounts = report.fileSummary.bucketCounts ?? {}
    const bucketSum = Object.values(bucketCounts).reduce((a, b) => a + Number(b || 0), 0)
    if (bucketSum !== files.length) {
      errors.push({
        code: 'FILE_BUCKET_CONSERVATION_ERROR',
        reason: `Bucket sum (${bucketSum}) != classifiedFiles (${files.length})`,
        safeLocation: 'fileSummary.bucketCounts',
      })
    }
    const recomputed = {}
    for (const f of files) {
      if (!f || typeof f.path !== 'string' || !f.path || typeof f.status !== 'string' || !f.status) {
        errors.push({ code: 'INVALID_FILE_ENTRY', reason: 'classifiedFiles entry missing path or status', safeLocation: 'fileSummary.classifiedFiles' })
        continue
      }
      if (f.status === 'renamed' && (typeof f.oldPath !== 'string' || !f.oldPath)) {
        errors.push({ code: 'RENAMED_FILE_MISSING_OLD_PATH', reason: `Renamed file ${f.path} missing oldPath`, safeLocation: 'fileSummary.classifiedFiles' })
      }
      const b = String(f.bucket ?? '')
      recomputed[b] = (recomputed[b] ?? 0) + 1
    }
    for (const [b, count] of Object.entries(recomputed)) {
      if (Number(bucketCounts[b] ?? 0) !== count) {
        errors.push({
          code: 'FILE_BUCKET_COUNT_MISMATCH',
          reason: `Bucket ${b} claimed ${String(bucketCounts[b] ?? 0)} != actual ${count}`,
          safeLocation: `fileSummary.bucketCounts.${b}`,
        })
      }
    }
    if (report.fileSummary.fileAnalysisMode === 'graph_only') {
      if (files.length !== 0) {
        errors.push({ code: 'GRAPH_ONLY_HAS_FILES', reason: 'graph_only mode must have 0 classifiedFiles', safeLocation: 'fileSummary.classifiedFiles' })
      }
      if (typeof report.fileSummary.fileAnalysisNotice !== 'string' || !report.fileSummary.fileAnalysisNotice) {
        errors.push({ code: 'GRAPH_ONLY_MISSING_NOTICE', reason: 'graph_only mode requires fileAnalysisNotice', safeLocation: 'fileSummary.fileAnalysisNotice' })
      }
    }
  }

  // Seeds & seedImpacts 1:1 mapping
  const seeds = Array.isArray(report.seeds) ? report.seeds : null
  const seedImpacts = Array.isArray(report.seedImpacts) ? report.seedImpacts : null
  if (!seeds) errors.push({ code: 'MISSING_SEEDS', reason: 'compare report requires seeds array', safeLocation: 'seeds' })
  if (!seedImpacts) {
    errors.push({ code: 'MISSING_SEED_IMPACTS', reason: 'compare report requires seedImpacts array', safeLocation: 'seedImpacts' })
  }
  const seedById = new Map()
  for (const s of seeds ?? []) {
    if (!s?.seedId) {
      errors.push({ code: 'INVALID_SEED', reason: 'Seed missing seedId', safeLocation: 'seeds' })
      continue
    }
    if (seedById.has(s.seedId)) {
      errors.push({ code: 'DUPLICATE_SEED_ID', reason: `Duplicate seedId: ${s.seedId}`, safeLocation: 'seeds' })
    }
    seedById.set(s.seedId, s)
  }

  const impactBySeedId = new Map()
  const expectedWfReasons = new Map() // wfId -> Map<seedId, { kind, side, baseGrade, headGrade }>
  const seedOwners = new Map() // seedId -> Set<wfId>

  const includeTypeOnly = report.parameters?.includeTypeOnly === true
  for (const entry of seedImpacts ?? []) {
    if (!entry?.seedId) {
      errors.push({ code: 'INVALID_SEED_IMPACT', reason: 'seedImpact missing seedId', safeLocation: 'seedImpacts' })
      continue
    }
    if (impactBySeedId.has(entry.seedId)) {
      errors.push({ code: 'DUPLICATE_SEED_ID', reason: `Duplicate seedImpact seedId: ${entry.seedId}`, safeLocation: 'seedImpacts' })
    }
    impactBySeedId.set(entry.seedId, entry)

    const srcSeed = seedById.get(entry.seedId)
    if (srcSeed) {
      for (const field of ['granularity', 'kind', 'nodeId', 'edgeId', 'filePath']) {
        if ((entry[field] ?? null) !== (srcSeed[field] ?? null)) {
          errors.push({
            code: 'SEED_IMPACT_METADATA_MISMATCH',
            reason: `seedImpacts[${entry.seedId}].${field} (${String(entry[field] ?? '')}) != seeds.${field} (${String(srcSeed[field] ?? '')})`,
            safeLocation: `seedImpacts[${entry.seedId}].${field}`,
          })
        }
      }
      if (srcSeed.sideScope === 'head' && entry.baseScope) {
        errors.push({
          code: 'SCOPE_SIDE_CONFLICT',
          reason: `seedImpacts[${entry.seedId}] declares sideScope=head yet includes baseScope`,
          safeLocation: `seedImpacts[${entry.seedId}].baseScope`,
        })
      }
      if (srcSeed.sideScope === 'base' && entry.headScope) {
        errors.push({
          code: 'SCOPE_SIDE_CONFLICT',
          reason: `seedImpacts[${entry.seedId}] declares sideScope=base yet includes headScope`,
          safeLocation: `seedImpacts[${entry.seedId}].headScope`,
        })
      }
      if (srcSeed.granularity === 'semantic_node' && srcSeed.nodeId) {
        const expectedSeedId = `seed:${srcSeed.kind}:${srcSeed.nodeId}`
        if (srcSeed.seedId !== expectedSeedId) {
          errors.push({
            code: 'SEED_ID_MISMATCH',
            reason: `semantic_node seedId (${srcSeed.seedId}) != expected (${expectedSeedId})`,
            safeLocation: `seeds[${srcSeed.seedId}]`,
          })
        }
      }
      if (srcSeed.granularity === 'semantic_edge' && srcSeed.edgeId) {
        const expectedSeedId = `seed:${srcSeed.kind}:${srcSeed.edgeId}`
        if (srcSeed.seedId !== expectedSeedId) {
          errors.push({
            code: 'SEED_ID_MISMATCH',
            reason: `semantic_edge seedId (${srcSeed.seedId}) != expected (${expectedSeedId})`,
            safeLocation: `seeds[${srcSeed.seedId}]`,
          })
        }
      }
    }

    if (entry.baseScope) {
      const expBase = deriveExpectedTargetForSeedSide(srcSeed ?? entry, 'base', baseIdx)
      if (srcSeed?.granularity === 'semantic_edge' && entry.baseScope.disposition === 'analyzed' && expBase.edgeMissingInGraph) {
        errors.push({
          code: 'SEED_EDGE_MISSING_IN_GRAPH',
          reason: `seedImpacts[${entry.seedId}].baseScope references edge ${String(entry.edgeId ?? '')} missing in base graph`,
          safeLocation: `seedImpacts[${entry.seedId}].baseScope`,
        })
      }
      verifyScopeReportEntry(entry.baseScope, baseIdx, 'base', errors, `seedImpacts[${entry.seedId}].baseScope`, {
        expectedTargetId: expBase.targetId,
        callsiteEdge: entry.baseScope.disposition === 'analyzed' ? expBase.callsiteEdge ?? null : null,
        includeTypeOnly,
      })
      if (entry.granularity === 'semantic_edge' && entry.edgeId) {
        for (const w of entry.baseScope.witnesses ?? []) {
          if (!Array.isArray(w.edgeIds) || !w.edgeIds.includes(entry.edgeId)) {
            errors.push({
              code: 'WITNESS_MISSING_CALLSITE_EDGE',
              reason: `Witness for ${entry.seedId} (base) does not contain edge ${entry.edgeId}`,
              safeLocation: `seedImpacts[${entry.seedId}].baseScope`,
            })
          }
        }
      }
    }
    if (entry.headScope) {
      const expHead = deriveExpectedTargetForSeedSide(srcSeed ?? entry, 'head', headIdx)
      if (srcSeed?.granularity === 'semantic_edge' && entry.headScope.disposition === 'analyzed' && expHead.edgeMissingInGraph) {
        errors.push({
          code: 'SEED_EDGE_MISSING_IN_GRAPH',
          reason: `seedImpacts[${entry.seedId}].headScope references edge ${String(entry.edgeId ?? '')} missing in head graph`,
          safeLocation: `seedImpacts[${entry.seedId}].headScope`,
        })
      }
      verifyScopeReportEntry(entry.headScope, headIdx, 'head', errors, `seedImpacts[${entry.seedId}].headScope`, {
        expectedTargetId: expHead.targetId,
        callsiteEdge: entry.headScope.disposition === 'analyzed' ? expHead.callsiteEdge ?? null : null,
        includeTypeOnly,
      })
      if (entry.granularity === 'semantic_edge' && entry.edgeId) {
        for (const w of entry.headScope.witnesses ?? []) {
          if (!Array.isArray(w.edgeIds) || !w.edgeIds.includes(entry.edgeId)) {
            errors.push({
              code: 'WITNESS_MISSING_CALLSITE_EDGE',
              reason: `Witness for ${entry.seedId} (head) does not contain edge ${entry.edgeId}`,
              safeLocation: `seedImpacts[${entry.seedId}].headScope`,
            })
          }
        }
      }
    }

    const sideScope = srcSeed?.sideScope ?? (entry.baseScope && entry.headScope ? 'both' : entry.baseScope ? 'base' : 'head')
    const baseWfs = new Set(entry.baseScope?.allCredibleWorkflowIds ?? [])
    const headWfs = new Set(entry.headScope?.allCredibleWorkflowIds ?? [])
    const allWfs = new Set([...baseWfs, ...headWfs])
    seedOwners.set(entry.seedId, allWfs)

    for (const wfId of allWfs) {
      let expectedSide = 'both'
      if (baseWfs.has(wfId) && headWfs.has(wfId)) {
        expectedSide = 'both'
      } else if (baseWfs.has(wfId) && !headWfs.has(wfId)) {
        expectedSide =
          sideScope === 'base' || (entry.headScope && entry.headScope.coverage === 'complete')
            ? 'base_only'
            : 'insufficient_evidence'
      } else {
        expectedSide =
          sideScope === 'head' || (entry.baseScope && entry.baseScope.coverage === 'complete')
            ? 'head_only'
            : 'insufficient_evidence'
      }
      const baseGrade = entry.baseScope?.confirmedWorkflowIds?.includes(wfId)
        ? 'confirmed'
        : entry.baseScope?.conditionalOnlyWorkflowIds?.includes(wfId)
          ? 'conditional'
          : null
      const headGrade = entry.headScope?.confirmedWorkflowIds?.includes(wfId)
        ? 'confirmed'
        : entry.headScope?.conditionalOnlyWorkflowIds?.includes(wfId)
          ? 'conditional'
          : null
      let wfMap = expectedWfReasons.get(wfId)
      if (!wfMap) {
        wfMap = new Map()
        expectedWfReasons.set(wfId, wfMap)
      }
      wfMap.set(entry.seedId, { kind: entry.kind, side: expectedSide, baseGrade, headGrade })
    }
  }

  if (seeds && seedImpacts) {
    if (
      seedById.size !== impactBySeedId.size ||
      [...seedById.keys()].some(id => !impactBySeedId.has(id))
    ) {
      errors.push({
        code: 'SEED_IMPACT_MAPPING_MISMATCH',
        reason: `seeds (${seedById.size}) and seedImpacts (${impactBySeedId.size}) ID sets do not match`,
        safeLocation: 'seedImpacts',
      })
    }
  }

  // excludedChanges consistency
  if (Array.isArray(report.excludedChanges)) {
    for (const ex of report.excludedChanges) {
      const imp = impactBySeedId.get(ex?.seedId)
      const scope = ex?.side === 'base' ? imp?.baseScope : imp?.headScope
      if (!imp || !scope) {
        errors.push({
          code: 'EXCLUDED_CHANGE_CONFLICT',
          reason: `excludedChanges entry references missing seed/side: ${String(ex?.seedId ?? '')}/${String(ex?.side ?? '')}`,
          safeLocation: 'excludedChanges',
        })
        continue
      }
      if (scope.disposition !== 'excluded_non_traversable' && scope.disposition !== 'excluded_type_only') {
        errors.push({
          code: 'EXCLUDED_CHANGE_CONFLICT',
          reason: `excludedChanges entry ${ex.seedId} (${ex.side}) has non-excluded disposition ${scope.disposition}`,
          safeLocation: 'excludedChanges',
        })
      }
      if ((scope.allCredibleWorkflowIds?.length ?? 0) > 0) {
        errors.push({
          code: 'EXCLUDED_CHANGE_CONFLICT',
          reason: `excludedChanges entry ${ex.seedId} (${ex.side}) cannot have credible workflows`,
          safeLocation: 'excludedChanges',
        })
      }
    }
  }

  // seedAccounting conservation
  if (report.seedAccounting && typeof report.seedAccounting === 'object') {
    const a = report.seedAccounting
    const sum =
      Number(a.analyzedCredible ?? 0) +
      Number(a.analyzedZeroCredible ?? 0) +
      Number(a.excludedByRule ?? 0) +
      Number(a.excludedTypeOnly ?? 0) +
      Number(a.unverifiedCandidate ?? 0) +
      Number(a.partialOrUnavailable ?? 0)
    if (sum !== Number(a.totalSeeds ?? -1) || Number(a.totalSeeds ?? -1) !== impactBySeedId.size) {
      errors.push({
        code: 'SEED_ACCOUNTING_MISMATCH',
        reason: `seedAccounting sum (${sum}) != totalSeeds (${String(a.totalSeeds)}) != seedImpacts (${impactBySeedId.size})`,
        safeLocation: 'seedAccounting',
      })
    }
  }

  // Independent byWorkflow cross-check (REQUIRED for compare reports)
  if (!Array.isArray(report.byWorkflow)) {
    errors.push({
      code: 'MISSING_BY_WORKFLOW',
      reason: 'compare report requires byWorkflow array',
      safeLocation: 'byWorkflow',
    })
  } else {
    const seenWf = new Set()
    for (const row of report.byWorkflow) {
      const wfId = row?.workflowId
      if (!wfId || typeof wfId !== 'string') {
        errors.push({ code: 'INVALID_WORKFLOW_ROW', reason: 'byWorkflow row missing workflowId', safeLocation: 'byWorkflow' })
        continue
      }
      if (seenWf.has(wfId)) {
        errors.push({
          code: 'DUPLICATE_WORKFLOW_ROW',
          reason: `Duplicate workflow row in byWorkflow: ${wfId}`,
          safeLocation: 'byWorkflow',
        })
      }
      seenWf.add(wfId)

      const reasons = Array.isArray(row.reasons) ? row.reasons : null
      if (!reasons || reasons.length === 0) {
        errors.push({
          code: 'EMPTY_WORKFLOW_REASONS',
          reason: `Workflow row ${wfId} has empty reasons`,
          safeLocation: `byWorkflow[${wfId}].reasons`,
        })
        continue
      }

      const expectedMap = expectedWfReasons.get(wfId) ?? new Map()
      const seenReasonSeeds = new Set()
      for (const r of reasons) {
        const sid = r?.seedId
        if (!sid || !impactBySeedId.has(sid)) {
          errors.push({
            code: 'INVALID_WORKFLOW_REASON_SEED',
            reason: `Workflow ${wfId} references nonexistent seedId: ${String(sid ?? '')}`,
            safeLocation: `byWorkflow[${wfId}].reasons`,
          })
          continue
        }
        if (seenReasonSeeds.has(sid)) {
          errors.push({
            code: 'DUPLICATE_WORKFLOW_REASON_SEED',
            reason: `Workflow ${wfId} duplicates reason for seedId ${sid}`,
            safeLocation: `byWorkflow[${wfId}].reasons`,
          })
          continue
        }
        seenReasonSeeds.add(sid)

        const owners = seedOwners.get(sid)
        if (!owners?.has(wfId)) {
          errors.push({
            code: 'CROSS_OWNER_REASON_BORROWED',
            reason: `Workflow ${wfId} borrows reason ${sid} not attributed to it`,
            safeLocation: `byWorkflow[${wfId}].reasons`,
          })
          continue
        }

        const exp = expectedMap.get(sid)
        if (exp) {
          if (r.side !== exp.side) {
            errors.push({
              code: 'WORKFLOW_REASON_SIDE_MISMATCH',
              reason: `Workflow ${wfId} reason ${sid} side (${String(r.side)}) != expected (${exp.side})`,
              safeLocation: `byWorkflow[${wfId}].reasons`,
            })
          }
          if ((r.baseGrade ?? null) !== exp.baseGrade || (r.headGrade ?? null) !== exp.headGrade) {
            errors.push({
              code: 'WORKFLOW_REASON_GRADE_MISMATCH',
              reason: `Workflow ${wfId} reason ${sid} grades mismatch`,
              safeLocation: `byWorkflow[${wfId}].reasons`,
            })
          }
        }
      }

      if (
        expectedMap.size > 0 &&
        (seenReasonSeeds.size !== expectedMap.size || [...expectedMap.keys()].some(id => !seenReasonSeeds.has(id)))
      ) {
        errors.push({
          code: 'WORKFLOW_REASON_SET_MISMATCH',
          reason: `Workflow ${wfId} reasons (${seenReasonSeeds.size}) != expected (${expectedMap.size})`,
          safeLocation: `byWorkflow[${wfId}].reasons`,
        })
      }

      const expPrio = expectedPriorityForReasons(reasons)
      if (row.priority !== expPrio) {
        errors.push({
          code: 'WORKFLOW_PRIORITY_MISMATCH',
          reason: `Workflow ${wfId} priority (${String(row.priority)}) != expected (${expPrio})`,
          safeLocation: `byWorkflow[${wfId}].priority`,
        })
      }
    }

    if (seenWf.size !== expectedWfReasons.size || [...expectedWfReasons.keys()].some(id => !seenWf.has(id))) {
      errors.push({
        code: 'BY_WORKFLOW_MISMATCH',
        reason: `byWorkflow (${seenWf.size}) does not match union of seedImpacts credible workflows (${expectedWfReasons.size})`,
        safeLocation: 'byWorkflow',
      })
    }
  }

  return { ok: errors.length === 0, errors }
}

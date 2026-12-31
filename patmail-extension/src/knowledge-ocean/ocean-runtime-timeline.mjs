// Pure, browser-safe runtime timeline projection & run comparator for Knowledge Ocean Phase 14.3.
// Zero Node built-ins, DOM, Vue, Three.js, or IndexedDB dependencies.
//
// Core guarantees:
// - Deduplicates strictly within (organizationId, installationId, eventId); preserves distinct attemptId retries.
// - Respects sequence monotonicity scope (per installationId only — NEVER compares sequence across devices!).
// - Separates workflow.opened visits from actual execution steps.
// - Distinguishes dispatched / receipt_received / verified / skipped / pending / failed.
// - Marks missing terminal event as 'incomplete' ("记录不完整"); never infers success or failure.
// - Maps events to static graph nodes ONLY by exact, unambiguous stable IDs within the current workflow's
//   credible owned subgraph. Zero fuzzy name matching, zero temporal proximity inference, zero candidate/skipped
//   lighting, and workflow.started NEVER lights the whole static path.

import { compareStable } from './ocean-canonical.mjs'

const PHASE_LABELS = Object.freeze({
  visit: '页面访问',
  workflow_start: '流程开始',
  step_start: '步骤开始',
  dispatched: '请求发出',
  receipt_received: '收到回执',
  verified: '核验成功',
  step_completed: '步骤完成',
  retried: '重试',
  skipped: '已跳过',
  pending: '待核验',
  failed: '失败',
  workflow_end: '流程结束',
})

const PHASE_SORT_RANK = Object.freeze({
  visit: 0,
  workflow_start: 10,
  step_start: 20,
  dispatched: 30,
  receipt_received: 40,
  retried: 45,
  step_completed: 50,
  verified: 60,
  pending: 65,
  skipped: 68,
  failed: 70,
  workflow_end: 90,
})

const RUN_STATUS_LABELS = Object.freeze({
  success: '成功',
  partial_success: '部分成功',
  failed: '失败',
  cancelled: '已取消',
  blocked: '已阻塞',
  interrupted: '已中断',
  unknown: '未知',
  incomplete: '记录不完整',
  no_op: '无变更',
})

function normalizePathTemplate(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') return ''
  let path = rawPath.split('?')[0].split('#')[0].trim()
  if (!path.startsWith('/')) path = `/${path}`
  path = path.replace(/\/{2,}/g, '/')
  return path.replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\/|$)/gi, '/:id')
    .replace(/\/\d{4,}(?=\/|$)/g, '/:num')
}

function classifySystemFromHost(host) {
  if (!host || typeof host !== 'string') return null
  const h = host.trim().toLowerCase()
  if (!h) return null
  if (h.includes('cnipa') || h.includes('cpquery') || h.includes('zlswfw')) return 'cnipa'
  if (h.includes('wipo') || h.includes('hague')) return 'ehague'
  if (h.includes('exmail.qq.com')) return 'exmail'
  if (h.includes('ipms')) return 'ipms'
  if (h.includes('jihua')) return 'jihua'
  if (h.includes('easy') || h.includes('zhuyitong') || h.includes('zhiyitong')) return 'easy'
  return null
}

function classifyPhaseKind(ev) {
  const t = String(ev?.eventType ?? '')
  const outcomeStatus = String(ev?.outcome?.status ?? '')
  if (t === 'workflow.opened') return 'visit'
  if (t === 'workflow.started' || t === 'workflow.resumed') return 'workflow_start'
  if (t === 'workflow.completed' || t === 'workflow.partially_completed') return 'workflow_end'
  if (
    t === 'workflow.failed' ||
    t === 'workflow.cancelled' ||
    t === 'workflow.interrupted' ||
    t === 'workflow.blocked' ||
    t === 'step.failed' ||
    t === 'step.blocked' ||
    t === 'api.request.failed' ||
    t === 'api.request.timeout' ||
    t === 'agent.request.failed' ||
    t === 'agent.validation.failed' ||
    t === 'download.failed' ||
    t === 'download.interrupted' ||
    t === 'file.parse.failed' ||
    t === 'recovery.blocked' ||
    outcomeStatus === 'failed' ||
    outcomeStatus === 'cancelled' ||
    outcomeStatus === 'blocked' ||
    outcomeStatus === 'interrupted'
  ) {
    return 'failed'
  }
  if (t === 'step.retried' || t === 'agent.model.failover' || t === 'recovery.resumed') return 'retried'
  if (t === 'step.skipped' || t === 'wal.not_sent' || t === 'business.item.skipped' || outcomeStatus === 'skipped') {
    return 'skipped'
  }
  if (
    t === 'wal.pending_verification' ||
    t === 'business.item.pending' ||
    t === 'business.item.unknown' ||
    outcomeStatus === 'waiting_for_confirmation' ||
    outcomeStatus === 'unknown'
  ) {
    return 'pending'
  }
  if (t === 'wal.receipt.verified' || t === 'business.item.verified' || t === 'recovery.completed') return 'verified'
  if (
    t === 'api.request.completed' ||
    t === 'agent.request.completed' ||
    t === 'wal.receipt.received' ||
    t === 'download.completed' ||
    t === 'file.parse.completed'
  ) {
    return 'receipt_received'
  }
  if (
    t === 'api.request.started' ||
    t === 'agent.request.started' ||
    t === 'wal.intent.persisted' ||
    t === 'wal.request.dispatched'
  ) {
    return 'dispatched'
  }
  if (t === 'step.started' || t === 'file.parse.started' || t === 'download.started' || t === 'recovery.started') {
    return 'step_start'
  }
  return 'step_completed'
}

function parseOccurredMs(iso) {
  const ms = Date.parse(String(iso ?? ''))
  return Number.isFinite(ms) ? ms : null
}

function isVisitOnlyEvent(ev) {
  if (!ev || typeof ev !== 'object') return false
  const t = String(ev.eventType ?? '')
  if (t === 'workflow.opened') return true
  if (!ev.workflow?.runId && ev.attributes?.visitId && !t.startsWith('api.request.') && !t.startsWith('agent.request.')) {
    return true
  }
  return false
}

function buildOwnedGraphIndex(bundle, workflowNodeId) {
  const projection = bundle?.projection
  const visibleNodes = Array.isArray(projection?.visibleNodes) ? projection.visibleNodes : []
  const displayLinks = Array.isArray(projection?.displayLinks) ? projection.displayLinks : []
  const nodeById = new Map()
  for (const n of visibleNodes) {
    nodeById.set(n.id, n)
  }

  const ownedNodeIds = new Set()
  const ownedLinks = []
  if (nodeById.has(workflowNodeId)) {
    ownedNodeIds.add(workflowNodeId)
  }
  for (const link of displayLinks) {
    const owned =
      (Array.isArray(link.workflowIds) && link.workflowIds.includes(workflowNodeId)) ||
      (link.relation === 'measurement' && link.source === workflowNodeId)
    if (!owned) continue
    ownedLinks.push(link)
    if (link.source && nodeById.has(link.source)) ownedNodeIds.add(link.source)
    if (link.target && nodeById.has(link.target)) ownedNodeIds.add(link.target)
  }

  const ownedHttpNodes = [...ownedNodeIds]
    .map(id => nodeById.get(id))
    .filter(n => n && n.kind === 'httpOperation')

  const ownedMetricNodes = [...ownedNodeIds]
    .map(id => nodeById.get(id))
    .filter(n => n && n.kind === 'metric')

  return { nodeById, ownedNodeIds, ownedLinks, ownedHttpNodes, ownedMetricNodes }
}

function mapEventToGraphNode(ev, phaseKind, workflowId, workflowNodeId, graphIndex) {
  // Skipped steps are never drawn as executed on the graph.
  if (phaseKind === 'skipped') {
    return {
      mappedNodeId: null,
      mappingStatus: 'unmapped',
      mappingBasis: 'none',
      unmappedReason: 'skipped_step',
      candidateNodeIds: [],
    }
  }

  const { ownedNodeIds, ownedHttpNodes, ownedMetricNodes, nodeById } = graphIndex
  const t = String(ev.eventType ?? '')
  const trace = ev.trace ?? {}
  const attrs = ev.attributes ?? {}

  // 1. Workflow lifecycle events map strictly to the workflow node itself (never light whole path!).
  if (t.startsWith('workflow.') && t !== 'workflow.opened') {
    if (ownedNodeIds.has(workflowNodeId)) {
      return {
        mappedNodeId: workflowNodeId,
        mappingStatus: 'mapped',
        mappingBasis: 'workflow_id',
        unmappedReason: null,
        candidateNodeIds: [workflowNodeId],
      }
    }
    return {
      mappedNodeId: null,
      mappingStatus: 'unmapped',
      mappingBasis: 'none',
      unmappedReason: 'workflow_not_in_view',
      candidateNodeIds: [],
    }
  }

  // 2. Explicit exact canonical node ID (`attributes.assetNodeId` or exact `trace.stepId`).
  for (const rawId of [attrs.assetNodeId, trace.stepId]) {
    if (typeof rawId === 'string' && rawId.includes(':')) {
      if (ownedNodeIds.has(rawId)) {
        return {
          mappedNodeId: rawId,
          mappingStatus: 'mapped',
          mappingBasis: 'canonical_node_id',
          unmappedReason: null,
          candidateNodeIds: [rawId],
        }
      }
      if (nodeById.has(rawId)) {
        return {
          mappedNodeId: null,
          mappingStatus: 'unmapped',
          mappingBasis: 'none',
          unmappedReason: 'not_in_workflow_subgraph',
          candidateNodeIds: [],
        }
      }
    }
  }

  // 3. Exact capabilityId mapping.
  if (typeof trace.capabilityId === 'string' && trace.capabilityId.trim()) {
    const capNodeId = trace.capabilityId.startsWith('capability:')
      ? trace.capabilityId
      : `capability:${trace.capabilityId.trim()}`
    if (ownedNodeIds.has(capNodeId)) {
      return {
        mappedNodeId: capNodeId,
        mappingStatus: 'mapped',
        mappingBasis: 'capability_id',
        unmappedReason: null,
        candidateNodeIds: [capNodeId],
      }
    }
    return {
      mappedNodeId: null,
      mappingStatus: 'unmapped',
      mappingBasis: 'none',
      unmappedReason: nodeById.has(capNodeId) ? 'not_in_workflow_subgraph' : 'capability_not_in_view',
      candidateNodeIds: [],
    }
  }

  // 4. Exact business metric mapping (`metric:<workflowId>:<metricId>@v<ver>`).
  if (t.startsWith('business.item.') && typeof attrs.metricId === 'string' && attrs.metricId.trim()) {
    const metricId = attrs.metricId.trim()
    const ver = attrs.measurementVersion !== undefined ? Number(attrs.measurementVersion) : null
    const exactId = ver !== null && Number.isInteger(ver) ? `metric:${workflowId}:${metricId}@v${ver}` : null
    if (exactId && ownedNodeIds.has(exactId)) {
      return {
        mappedNodeId: exactId,
        mappingStatus: 'mapped',
        mappingBasis: 'metric_id',
        unmappedReason: null,
        candidateNodeIds: [exactId],
      }
    }
    const matches = ownedMetricNodes.filter(n => n.metricId === metricId)
    if (matches.length === 1) {
      return {
        mappedNodeId: matches[0].id,
        mappingStatus: 'mapped',
        mappingBasis: 'metric_id',
        unmappedReason: null,
        candidateNodeIds: [matches[0].id],
      }
    }
    if (matches.length > 1) {
      return {
        mappedNodeId: null,
        mappingStatus: 'ambiguous',
        mappingBasis: 'none',
        unmappedReason: 'ambiguous_candidates',
        candidateNodeIds: matches.map(m => m.id).sort(compareStable),
      }
    }
  }

  // 5. Exact HTTP operation signature mapping (method + normalized path + unambiguous systemId).
  if (t.startsWith('api.request.') || t.startsWith('agent.request.')) {
    const method = attrs.httpMethod ? String(attrs.httpMethod).trim().toUpperCase() : ''
    const rawPath = attrs.apiPath ? String(attrs.apiPath).trim() : ''
    const pathTemplate = normalizePathTemplate(rawPath)
    const action = attrs.apiAction ? String(attrs.apiAction).trim() : ''
    const explicitSys = attrs.systemId ? String(attrs.systemId).trim() : null
    const hostSys = attrs.apiHost ? classifySystemFromHost(String(attrs.apiHost)) : null
    const systemConflict = Boolean(explicitSys && hostSys && explicitSys !== hostSys)
    const resolvedSys = explicitSys ?? hostSys

    if (!systemConflict && method && pathTemplate && resolvedSys) {
      const candidates = ownedHttpNodes.filter(n => {
        if (n.systemId && n.systemId !== resolvedSys) return false
        if (n.httpMethod !== method) return false
        if (n.pathTemplate !== pathTemplate && n.pathTemplate !== rawPath) return false
        if (action && (n.action ?? '') !== action) return false
        if (!action && n.action) return false
        return true
      })
      if (candidates.length === 1) {
        return {
          mappedNodeId: candidates[0].id,
          mappingStatus: 'mapped',
          mappingBasis: 'http_operation_signature',
          unmappedReason: null,
          candidateNodeIds: [candidates[0].id],
        }
      }
      if (candidates.length > 1) {
        return {
          mappedNodeId: null,
          mappingStatus: 'ambiguous',
          mappingBasis: 'none',
          unmappedReason: 'ambiguous_candidates',
          candidateNodeIds: candidates.map(c => c.id).sort(compareStable),
        }
      }
    }
    return {
      mappedNodeId: null,
      mappingStatus: 'unmapped',
      mappingBasis: 'none',
      unmappedReason: systemConflict
        ? 'system_conflict'
        : !method || !pathTemplate || !resolvedSys
          ? 'missing_http_signature'
          : 'http_op_not_in_workflow_subgraph',
      candidateNodeIds: [],
    }
  }

  return {
    mappedNodeId: null,
    mappingStatus: 'unmapped',
    mappingBasis: 'none',
    unmappedReason: 'no_exact_node_id',
    candidateNodeIds: [],
  }
}

export function projectRuntimeTimeline(input) {
  const events = Array.isArray(input?.events) ? input.events : []
  const workflowId = String(input?.workflowId ?? '')
  const runId = String(input?.runId ?? '')
  const workflowNodeId = workflowId.startsWith('workflow:') ? workflowId : `workflow:${workflowId}`
  const bareWorkflowId = workflowId.startsWith('workflow:') ? workflowId.slice('workflow:'.length) : workflowId
  const graphIndex = buildOwnedGraphIndex(input?.bundle, workflowNodeId)

  // 1. Deduplicate strictly within (organizationId, installationId, eventId).
  //    Distinct retry attempts keep separate eventIds and are ALWAYS preserved.
  const seenKeys = new Set()
  let duplicateEventsDropped = 0
  const visitEvents = []
  const runEvents = []
  const terminalSet = new Set()
  const attemptSet = new Set()

  for (const ev of events) {
    if (!ev || typeof ev !== 'object' || !ev.eventId) continue
    const org = String(ev.organizationId ?? 'default-org')
    const inst = String(ev.installationId ?? 'unknown-terminal')
    const dedupKey = `${org}\u0000${inst}\u0000${ev.eventId}`
    if (seenKeys.has(dedupKey)) {
      duplicateEventsDropped += 1
      continue
    }
    seenKeys.add(dedupKey)
    if (isVisitOnlyEvent(ev)) {
      visitEvents.push({
        eventId: ev.eventId,
        occurredAt: String(ev.occurredAt ?? ''),
        installationId: inst,
      })
      continue
    }
    if (input?.installationId && inst !== input.installationId) continue
    runEvents.push(ev)
    terminalSet.add(inst)
    if (ev.workflow?.attemptId) attemptSet.add(String(ev.workflow.attemptId))
  }

  // 2. Deterministic sorting respecting per-installationId sequence scope.
  runEvents.sort((a, b) => {
    const ma = parseOccurredMs(a.occurredAt)
    const mb = parseOccurredMs(b.occurredAt)
    if (ma !== null && mb !== null && ma !== mb) return ma - mb
    if (ma !== null && mb === null) return -1
    if (ma === null && mb !== null) return 1
    const instA = String(a.installationId ?? '')
    const instB = String(b.installationId ?? '')
    if (instA === instB) {
      const sa = Number.isFinite(a.sequence) ? a.sequence : Number.MAX_SAFE_INTEGER
      const sb = Number.isFinite(b.sequence) ? b.sequence : Number.MAX_SAFE_INTEGER
      if (sa !== sb) return sa - sb
    }
    const ra = PHASE_SORT_RANK[classifyPhaseKind(a)] ?? 50
    const rb = PHASE_SORT_RANK[classifyPhaseKind(b)] ?? 50
    if (ra !== rb) return ra - rb
    const cmpInst = compareStable(instA, instB)
    if (cmpInst !== 0) return cmpInst
    const cmpAtt = compareStable(String(a.workflow?.attemptId ?? ''), String(b.workflow?.attemptId ?? ''))
    if (cmpAtt !== 0) return cmpAtt
    return compareStable(String(a.eventId), String(b.eventId))
  })

  // 3. Build steps, map strictly against current workflow's owned credible subgraph, track intervals.
  const steps = []
  let hasStartEvent = false
  let hasTerminalEvent = false
  let terminalStatus = null
  let firstFailureStepIndex = -1
  let retryCount = 0
  let mappedCount = 0
  let ambiguousCount = 0
  let unmappedCount = 0
  let skippedCount = 0
  let extensionVersion = null
  let catalogVersion = null
  let minStartMs = null
  let maxEndMs = null

  const spanIntervals = new Map()
  for (let i = 0; i < runEvents.length; i += 1) {
    const ev = runEvents[i]
    const phaseKind = classifyPhaseKind(ev)
    const occMs = parseOccurredMs(ev.occurredAt)
    const durationMs =
      typeof ev.outcome?.durationMs === 'number' && Number.isFinite(ev.outcome.durationMs) && ev.outcome.durationMs >= 0
        ? ev.outcome.durationMs
        : null
    const endMs = occMs
    const startMs = occMs !== null && durationMs !== null && (phaseKind === 'receipt_received' || phaseKind === 'step_completed' || phaseKind === 'failed')
      ? occMs - durationMs
      : occMs

    if (startMs !== null && (minStartMs === null || startMs < minStartMs)) minStartMs = startMs
    if (endMs !== null && (maxEndMs === null || endMs > maxEndMs)) maxEndMs = endMs
    if (!extensionVersion && ev.release?.extensionVersion) extensionVersion = String(ev.release.extensionVersion)
    if (!catalogVersion && ev.attributes?.catalogVersion) catalogVersion = String(ev.attributes.catalogVersion)

    if (ev.eventType === 'workflow.started') hasStartEvent = true
    if (
      ev.eventType === 'workflow.completed' ||
      ev.eventType === 'workflow.failed' ||
      ev.eventType === 'workflow.cancelled' ||
      ev.eventType === 'workflow.interrupted' ||
      ev.eventType === 'workflow.blocked' ||
      ev.eventType === 'workflow.partially_completed'
    ) {
      hasTerminalEvent = true
      terminalStatus = String(ev.outcome?.status ?? (ev.eventType === 'workflow.failed' ? 'failed' : 'success'))
    }
    if (phaseKind === 'retried') retryCount += 1
    if (phaseKind === 'skipped') skippedCount += 1
    if (phaseKind === 'failed' && firstFailureStepIndex === -1) firstFailureStepIndex = i

    const mapping = mapEventToGraphNode(ev, phaseKind, bareWorkflowId, workflowNodeId, graphIndex)
    if (mapping.mappingStatus === 'mapped') mappedCount += 1
    else if (mapping.mappingStatus === 'ambiguous') ambiguousCount += 1
    else unmappedCount += 1

    const spanId = ev.trace?.spanId ? String(ev.trace.spanId) : null
    if (spanId && startMs !== null && endMs !== null) {
      const existing = spanIntervals.get(spanId)
      if (!existing) {
        spanIntervals.set(spanId, { spanId, startMs, endMs, stepIndices: [i] })
      } else {
        existing.startMs = Math.min(existing.startMs, startMs)
        existing.endMs = Math.max(existing.endMs, endMs)
        existing.stepIndices.push(i)
      }
    }

    steps.push({
      index: i,
      eventId: String(ev.eventId),
      sequence: Number.isFinite(ev.sequence) ? ev.sequence : -1,
      installationId: String(ev.installationId ?? 'unknown-terminal'),
      occurredAt: String(ev.occurredAt ?? ''),
      occurredMs: occMs,
      startMs,
      endMs,
      durationMs,
      eventType: String(ev.eventType ?? ''),
      phaseKind,
      phaseLabel: PHASE_LABELS[phaseKind] ?? phaseKind,
      severity: String(ev.severity ?? 'info'),
      outcomeStatus: String(ev.outcome?.status ?? 'unknown'),
      errorCategory: ev.outcome?.errorCategory ? String(ev.outcome.errorCategory) : null,
      errorCode: ev.outcome?.errorCode ? String(ev.outcome.errorCode) : null,
      sideEffectState: ev.outcome?.sideEffectState ? String(ev.outcome.sideEffectState) : null,
      certainty: ev.outcome?.certainty ? String(ev.outcome.certainty) : null,
      attemptId: ev.workflow?.attemptId ? String(ev.workflow.attemptId) : 'attempt-1',
      stepId: ev.trace?.stepId ? String(ev.trace.stepId) : null,
      spanId,
      parentSpanId: ev.trace?.parentSpanId ? String(ev.trace.parentSpanId) : null,
      capabilityId: ev.trace?.capabilityId ? String(ev.trace.capabilityId) : null,
      branchId: spanId ?? `main:${String(ev.workflow?.attemptId ?? 'attempt-1')}`,
      parallelWithStepIds: [],
      mappedNodeId: mapping.mappedNodeId,
      mappingStatus: mapping.mappingStatus,
      mappingBasis: mapping.mappingBasis,
      unmappedReason: mapping.unmappedReason,
      candidateNodeIds: mapping.candidateNodeIds,
    })
  }

  // Count distinct extra attempts as retries when explicit step.retried isn't emitted
  if (attemptSet.size > 1 && retryCount < attemptSet.size - 1) {
    retryCount = attemptSet.size - 1
  }

  // 4. Detect parallel overlapping spans
  const intervalList = [...spanIntervals.values()]
  for (let i = 0; i < intervalList.length; i += 1) {
    for (let j = i + 1; j < intervalList.length; j += 1) {
      const a = intervalList[i]
      const b = intervalList[j]
      if (a.startMs < b.endMs && b.startMs < a.endMs) {
        for (const idxA of a.stepIndices) {
          if (!steps[idxA].parallelWithStepIds.includes(b.spanId)) {
            steps[idxA].parallelWithStepIds.push(b.spanId)
          }
        }
        for (const idxB of b.stepIndices) {
          if (!steps[idxB].parallelWithStepIds.includes(a.spanId)) {
            steps[idxB].parallelWithStepIds.push(a.spanId)
          }
        }
      }
    }
  }

  const missingStart = !hasStartEvent
  const missingTerminal = !hasTerminalEvent
  const runStatus = missingTerminal ? 'incomplete' : terminalStatus || 'unknown'
  const totalDurationMs =
    !missingTerminal && minStartMs !== null && maxEndMs !== null && maxEndMs >= minStartMs
      ? maxEndMs - minStartMs
      : null

  return {
    workflowId: bareWorkflowId,
    workflowNodeId,
    runId,
    terminalIds: [...terminalSet].sort(compareStable),
    isCrossDevice: terminalSet.size > 1,
    extensionVersion,
    catalogVersion,
    runStatus,
    runStatusLabel: RUN_STATUS_LABELS[runStatus] ?? runStatus,
    missingStart,
    missingTerminal,
    truncated: Boolean(input?.truncated),
    playable: steps.length > 0,
    totalDurationMs,
    eventCount: steps.length,
    duplicateEventsDropped,
    visitEventCount: visitEvents.length,
    visitEvents,
    mappedCount,
    ambiguousCount,
    unmappedCount,
    skippedCount,
    retryCount,
    failedCount: steps.filter(s => s.phaseKind === 'failed').length,
    firstFailureStepIndex,
    ownedLinks: graphIndex.ownedLinks.map(l => ({ id: l.id, source: l.source, target: l.target, relation: l.relation })),
    steps,
  }
}

export function getReplayFrameState(timeline, stepIndex) {
  if (!timeline || !Array.isArray(timeline.steps) || timeline.steps.length === 0) {
    return {
      stepIndex: -1,
      currentStep: null,
      currentNodeId: null,
      observedNodeIds: [],
      observedLinkIds: [],
      failedNodeIds: [],
      recoveredNodeIds: [],
      unknownNodeIds: [],
      unmappedCountSoFar: 0,
      evidenceByNodeId: {},
    }
  }
  const clamped = Math.max(0, Math.min(Math.floor(stepIndex), timeline.steps.length - 1))
  const observed = new Set()
  const failed = new Set()
  const recovered = new Set()
  const unknown = new Set()
  const evidenceByNodeId = {}
  let unmappedCountSoFar = 0

  for (let i = 0; i <= clamped; i += 1) {
    const s = timeline.steps[i]
    if (s.mappingStatus !== 'mapped' || !s.mappedNodeId) {
      unmappedCountSoFar += 1
      continue
    }
    const nid = s.mappedNodeId
    if (!evidenceByNodeId[nid]) evidenceByNodeId[nid] = []
    evidenceByNodeId[nid].push(s)

    if (s.phaseKind === 'skipped') continue
    observed.add(nid)
    if (s.phaseKind === 'failed') {
      failed.add(nid)
      recovered.delete(nid)
    } else if (s.phaseKind === 'pending') {
      unknown.add(nid)
    } else if (
      s.phaseKind === 'verified' ||
      s.phaseKind === 'receipt_received' ||
      s.phaseKind === 'step_completed' ||
      s.phaseKind === 'workflow_end'
    ) {
      unknown.delete(nid)
      if (failed.has(nid)) {
        failed.delete(nid)
        recovered.add(nid)
      }
    }
  }

  // Only illuminate credible owned links whose BOTH endpoints were actually observed.
  const observedLinkIds = []
  for (const link of timeline.ownedLinks ?? []) {
    if (observed.has(link.source) && observed.has(link.target)) {
      observedLinkIds.push(link.id)
    }
  }

  const currentStep = timeline.steps[clamped]
  return {
    stepIndex: clamped,
    currentStep,
    currentNodeId: currentStep.mappedNodeId ?? null,
    observedNodeIds: [...observed].sort(compareStable),
    observedLinkIds: observedLinkIds.sort(compareStable),
    failedNodeIds: [...failed].sort(compareStable),
    recoveredNodeIds: [...recovered].sort(compareStable),
    unknownNodeIds: [...unknown].sort(compareStable),
    unmappedCountSoFar,
    evidenceByNodeId,
  }
}

export function compareRuntimeTimelines(baseTimeline, otherTimeline) {
  const versionComparable = Boolean(baseTimeline?.extensionVersion && otherTimeline?.extensionVersion)
  const durationComparable =
    typeof baseTimeline?.totalDurationMs === 'number' && typeof otherTimeline?.totalDurationMs === 'number'
  const failedStepsBase = (baseTimeline?.steps ?? [])
    .filter(s => s.phaseKind === 'failed')
    .map(s => s.stepId || s.mappedNodeId || s.eventType)
  const failedStepsOther = (otherTimeline?.steps ?? [])
    .filter(s => s.phaseKind === 'failed')
    .map(s => s.stepId || s.mappedNodeId || s.eventType)

  return {
    baseRunId: baseTimeline?.runId ?? '',
    otherRunId: otherTimeline?.runId ?? '',
    extensionVersion: {
      base: baseTimeline?.extensionVersion ?? null,
      other: otherTimeline?.extensionVersion ?? null,
      comparable: versionComparable,
      differs: versionComparable ? baseTimeline.extensionVersion !== otherTimeline.extensionVersion : null,
    },
    catalogVersion: {
      base: baseTimeline?.catalogVersion ?? null,
      other: otherTimeline?.catalogVersion ?? null,
      comparable: Boolean(baseTimeline?.catalogVersion && otherTimeline?.catalogVersion),
    },
    durationMs: {
      base: baseTimeline?.totalDurationMs ?? null,
      other: otherTimeline?.totalDurationMs ?? null,
      comparable: durationComparable,
      deltaMs: durationComparable ? baseTimeline.totalDurationMs - otherTimeline.totalDurationMs : null,
    },
    runStatus: {
      base: baseTimeline?.runStatus ?? 'unknown',
      other: otherTimeline?.runStatus ?? 'unknown',
    },
    failedCount: {
      base: failedStepsBase.length,
      other: failedStepsOther.length,
      baseSteps: [...new Set(failedStepsBase)],
      otherSteps: [...new Set(failedStepsOther)],
    },
    retryCount: {
      base: baseTimeline?.retryCount ?? 0,
      other: otherTimeline?.retryCount ?? 0,
    },
    unmappedCount: {
      base: baseTimeline?.unmappedCount ?? 0,
      other: otherTimeline?.unmappedCount ?? 0,
    },
    eventCount: {
      base: baseTimeline?.eventCount ?? 0,
      other: otherTimeline?.eventCount ?? 0,
    },
    causationDisclaimer: '仅对比本次已观测字段，不推断版本差异导致故障。',
  }
}

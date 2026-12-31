// Pure, browser-safe 4-stage runtime timeline pipeline & step-aligned run comparator
// for Knowledge Ocean Phase 14.3.
// Zero Node built-ins, DOM, Vue, Three.js, or IndexedDB dependencies.
//
// Pipeline stages: normalizeRuntimeEvents -> projectRuntimeSteps -> mapRuntimeStepsToGraph -> getReplayFrameState
//
// Core guarantees:
// - Deduplicates strictly within (organizationId, installationId, eventId); flags same-ID content conflicts.
// - Respects sequence monotonicity scope (per installationId only — NEVER compares sequence across devices!).
// - Detects clock regressions within the same installationId; never produces negative durations.
// - Separates workflow.opened visits from actual execution steps.
// - Distinguishes intent_persisted / dispatched / receipt_received (unconfirmed) / verified / skipped / pending / failed.
// - Marks missing terminal event as 'incomplete' ("记录不完整") and flags conflicting terminals.
// - Tracks orphan spans (parentSpanId missing) and long idle gaps (> 5s) with real elapsed duration.
// - Maps events to static graph nodes using 4-value mapping ('direct' | 'ambiguous' | 'unmapped' | 'version_unknown').
// - Bounded checkpoints every CHECKPOINT_INTERVAL steps ensure O(1) deterministic random seek.
// - Compares runs by stable step alignment key + attempt ordinal (NEVER array index).

import { compareStable } from './ocean-canonical.mjs'

export const CHECKPOINT_INTERVAL = 64
export const LONG_GAP_THRESHOLD_MS = 5_000

const PHASE_LABELS = Object.freeze({
  visit: '页面访问',
  workflow_start: '流程开始',
  step_start: '步骤开始',
  intent_persisted: '意图已落盘',
  dispatched: '请求已发出',
  receipt_received: '收到回执（待核验）',
  verified: '核验成功',
  step_completed: '步骤完成',
  retried: '重试',
  recovery: '恢复中',
  skipped: '未发送/已跳过',
  pending: '待核验',
  failed: '失败',
  workflow_end: '流程结束',
})

const PHASE_SORT_RANK = Object.freeze({
  visit: 0,
  workflow_start: 10,
  step_start: 20,
  intent_persisted: 25,
  dispatched: 30,
  receipt_received: 40,
  retried: 45,
  recovery: 47,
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

const TERMINAL_EVENT_TYPES = new Set([
  'workflow.completed',
  'workflow.failed',
  'workflow.cancelled',
  'workflow.interrupted',
  'workflow.blocked',
  'workflow.partially_completed',
])

const TERMINAL_DEFAULT_STATUS = Object.freeze({
  'workflow.completed': 'success',
  'workflow.failed': 'failed',
  'workflow.cancelled': 'cancelled',
  'workflow.interrupted': 'interrupted',
  'workflow.blocked': 'blocked',
  'workflow.partially_completed': 'partial_success',
})

const SYSTEM_ALIASES = Object.freeze({
  ehague: 'wipo-ehague',
  'wipo-ehague': 'wipo-ehague',
  wipo: 'wipo-ehague',
  cnipa: 'cnipa',
  exmail: 'exmail',
  ipms: 'ipms',
  jihua: 'jihua',
  easy: 'easy',
})

function normalizePathTemplate(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') return ''
  let path = rawPath.split('?')[0].split('#')[0].trim()
  if (!path.startsWith('/')) path = `/${path}`
  path = path.replace(/\/{2,}/g, '/')
  return path
    .replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\/|$)/gi, '/:id')
    .replace(/\/\d{4,}(?=\/|$)/g, '/:num')
}

function normalizeSystemId(raw) {
  if (!raw || typeof raw !== 'string') return null
  const key = raw.trim().toLowerCase()
  return SYSTEM_ALIASES[key] ?? (key || null)
}

function classifySystemFromHost(host) {
  if (!host || typeof host !== 'string') return null
  const h = host.trim().toLowerCase()
  if (!h) return null
  if (h.includes('cnipa') || h.includes('cpquery') || h.includes('zlswfw')) return 'cnipa'
  if (h.includes('wipo') || h.includes('hague')) return 'wipo-ehague'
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
    t === 'business.item.failed' ||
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
  if (t === 'step.retried' || t === 'agent.model.failover') return 'retried'
  if (t === 'recovery.started' || t === 'recovery.resumed') return 'recovery'
  if (t === 'step.skipped' || t === 'wal.not_sent' || t === 'business.item.skipped' || outcomeStatus === 'skipped') {
    return 'skipped'
  }
  if (t === 'wal.intent.persisted') return 'intent_persisted'
  if (t === 'wal.request.dispatched' || t === 'api.request.started' || t === 'agent.request.started') {
    return 'dispatched'
  }
  if (t === 'wal.receipt.verified' || t === 'business.item.verified' || t === 'recovery.completed') {
    return 'verified'
  }
  if (
    t === 'wal.receipt.received' ||
    t === 'api.request.completed' ||
    t === 'agent.request.completed' ||
    t === 'download.completed' ||
    t === 'file.parse.completed'
  ) {
    return 'receipt_received'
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
  if (t === 'step.started' || t === 'file.parse.started' || t === 'download.started') {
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

function eventConflictFingerprint(ev) {
  return [
    String(ev.eventType ?? ''),
    String(ev.occurredAt ?? ''),
    String(ev.outcome?.status ?? ''),
    String(ev.trace?.stepId ?? ''),
    String(ev.workflow?.attemptId ?? ''),
  ].join('|')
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

  const bundleBuildId =
    typeof bundle?.manifest?.buildId === 'string' && bundle.manifest.buildId.trim()
      ? bundle.manifest.buildId.trim()
      : null

  return { nodeById, ownedNodeIds, ownedLinks, ownedHttpNodes, ownedMetricNodes, bundleBuildId }
}

/**
 * Stage 1: Normalize, deduplicate (with same-ID conflict detection), separate visits,
 * stably sort respecting per-installationId sequence scope, and detect clock anomalies.
 */
export function normalizeRuntimeEvents(input) {
  const events = Array.isArray(input?.events) ? input.events : []
  const workflowId = String(input?.workflowId ?? '')
  const runId = String(input?.runId ?? '')
  const workflowNodeId = workflowId.startsWith('workflow:') ? workflowId : `workflow:${workflowId}`
  const bareWorkflowId = workflowId.startsWith('workflow:') ? workflowId.slice('workflow:'.length) : workflowId
  const provenanceMap = input?.eventProvenance && typeof input.eventProvenance === 'object' ? input.eventProvenance : {}

  const seenByKey = new Map()
  let duplicateEventsDropped = 0
  const eventIdConflicts = []
  const visitEvents = []
  const runEvents = []
  const terminalSet = new Set()

  for (const ev of events) {
    if (!ev || typeof ev !== 'object' || !ev.eventId) continue
    const org = String(ev.organizationId ?? 'default-org')
    const inst = String(ev.installationId ?? 'unknown-terminal')
    const dedupKey = `${org}\u0000${inst}\u0000${ev.eventId}`
    const fp = eventConflictFingerprint(ev)
    if (seenByKey.has(dedupKey)) {
      const prevFp = seenByKey.get(dedupKey)
      if (prevFp !== fp) {
        eventIdConflicts.push({
          eventId: String(ev.eventId),
          installationId: inst,
          reason: 'same_event_id_different_payload',
        })
      } else {
        duplicateEventsDropped += 1
      }
      continue
    }
    seenByKey.set(dedupKey, fp)
    if (isVisitOnlyEvent(ev)) {
      visitEvents.push({
        eventId: String(ev.eventId),
        occurredAt: String(ev.occurredAt ?? ''),
        installationId: inst,
      })
      continue
    }
    if (input?.installationId && inst !== input.installationId) continue
    runEvents.push(ev)
    terminalSet.add(inst)
  }

  // Detect clock regression within the same installationId by sequence order BEFORE sorting.
  const clockAnomalies = []
  const byInstSeq = new Map()
  for (const ev of runEvents) {
    const inst = String(ev.installationId ?? 'unknown-terminal')
    const seq = Number.isFinite(ev.sequence) ? ev.sequence : null
    const ms = parseOccurredMs(ev.occurredAt)
    if (seq === null || ms === null) continue
    let list = byInstSeq.get(inst)
    if (!list) {
      list = []
      byInstSeq.set(inst, list)
    }
    list.push({ eventId: String(ev.eventId), seq, ms })
  }
  for (const [inst, list] of byInstSeq.entries()) {
    list.sort((a, b) => a.seq - b.seq)
    let prev = null
    for (const item of list) {
      if (prev && item.ms < prev.ms) {
        clockAnomalies.push({
          eventId: item.eventId,
          installationId: inst,
          sequence: item.seq,
          deltaMs: item.ms - prev.ms,
        })
      } else {
        prev = item
      }
    }
  }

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

  return {
    workflowId: bareWorkflowId,
    workflowNodeId,
    runId,
    runEvents,
    visitEvents,
    terminalIds: [...terminalSet].sort(compareStable),
    duplicateEventsDropped,
    eventIdConflicts,
    clockAnomalies,
    eventProvenance: provenanceMap,
    truncated: Boolean(input?.truncated),
    partiallyExpired: Boolean(input?.partiallyExpired),
  }
}

/**
 * Stage 2: Project normalized events into typed steps with span correlation,
 * orphan-span detection, conflicting terminal detection, parallel overlap, and gap metadata.
 */
export function projectRuntimeSteps(normalized) {
  const { runEvents, eventProvenance } = normalized
  const attemptSet = new Set()
  const allSpanIds = new Set()
  const capBySpanKey = new Map()

  for (const ev of runEvents) {
    const inst = String(ev.installationId ?? 'unknown-terminal')
    const rid = String(ev.workflow?.runId ?? normalized.runId ?? '')
    const spanId = ev.trace?.spanId ? String(ev.trace.spanId) : null
    if (spanId) {
      allSpanIds.add(spanId)
      if (ev.trace?.capabilityId && String(ev.trace.capabilityId).trim()) {
        capBySpanKey.set(`${inst}\u0000${rid}\u0000${spanId}`, String(ev.trace.capabilityId).trim())
      }
    }
    if (ev.workflow?.attemptId) attemptSet.add(String(ev.workflow.attemptId))
  }

  const steps = []
  let hasStartEvent = false
  let hasTerminalEvent = false
  const terminalStatuses = []
  let firstFailureStepIndex = -1
  let retryCount = 0
  let skippedCount = 0
  let orphanSpanCount = 0
  let extensionVersion = null
  let buildId = null
  let catalogVersion = null
  let minStartMs = null
  let maxEndMs = null
  let terminalDurationMs = null
  const gaps = []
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
    const startMs =
      occMs !== null &&
      durationMs !== null &&
      (phaseKind === 'receipt_received' || phaseKind === 'step_completed' || phaseKind === 'failed')
        ? occMs - durationMs
        : occMs

    if (startMs !== null && (minStartMs === null || startMs < minStartMs)) minStartMs = startMs
    if (endMs !== null && (maxEndMs === null || endMs > maxEndMs)) maxEndMs = endMs

    const prov = eventProvenance[ev.eventId]
    const evExtVer = ev.release?.extensionVersion ? String(ev.release.extensionVersion) : null
    const evBuildId = ev.release?.buildId ? String(ev.release.buildId) : prov?.buildId ? String(prov.buildId) : null
    const evCatVer = ev.attributes?.catalogVersion
      ? String(ev.attributes.catalogVersion)
      : prov?.catalogVersion
        ? String(prov.catalogVersion)
        : null
    if (!extensionVersion && evExtVer) extensionVersion = evExtVer
    if (!buildId && evBuildId) buildId = evBuildId
    if (!catalogVersion && evCatVer) catalogVersion = evCatVer

    if (ev.eventType === 'workflow.started') hasStartEvent = true
    if (TERMINAL_EVENT_TYPES.has(ev.eventType)) {
      hasTerminalEvent = true
      const rawStatus =
        typeof ev.outcome?.status === 'string' && ev.outcome.status.trim()
          ? ev.outcome.status.trim()
          : null
      const st = rawStatus ?? TERMINAL_DEFAULT_STATUS[ev.eventType] ?? 'unknown'
      terminalStatuses.push(st)
      if (durationMs !== null) {
        terminalDurationMs = durationMs
      }
    }
    if (phaseKind === 'retried') retryCount += 1
    if (phaseKind === 'skipped') skippedCount += 1
    if (phaseKind === 'failed' && firstFailureStepIndex === -1) firstFailureStepIndex = i

    const inst = String(ev.installationId ?? 'unknown-terminal')
    const rid = String(ev.workflow?.runId ?? normalized.runId ?? '')
    const spanId = ev.trace?.spanId ? String(ev.trace.spanId) : null
    const parentSpanId = ev.trace?.parentSpanId ? String(ev.trace.parentSpanId) : null
    const isOrphanSpan = Boolean(parentSpanId && !allSpanIds.has(parentSpanId))
    if (isOrphanSpan) orphanSpanCount += 1

    const inheritedCap = spanId ? capBySpanKey.get(`${inst}\u0000${rid}\u0000${spanId}`) ?? null : null
    const capabilityId = ev.trace?.capabilityId ? String(ev.trace.capabilityId) : inheritedCap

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

    if (i > 0) {
      const prevEnd = steps[i - 1].endMs ?? steps[i - 1].occurredMs
      if (prevEnd !== null && occMs !== null && occMs - prevEnd > LONG_GAP_THRESHOLD_MS) {
        gaps.push({
          afterStepIndex: i - 1,
          realGapMs: occMs - prevEnd,
          compressed: true,
        })
      }
    }

    const writeConfirmed =
      ev.eventType === 'wal.receipt.verified'
        ? true
        : ev.eventType === 'wal.receipt.received' || ev.eventType === 'wal.pending_verification' || ev.eventType === 'wal.intent.persisted'
          ? false
          : null

    steps.push({
      index: i,
      eventId: String(ev.eventId),
      sequence: Number.isFinite(ev.sequence) ? ev.sequence : -1,
      installationId: inst,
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
      writeConfirmed,
      attemptId: ev.workflow?.attemptId ? String(ev.workflow.attemptId) : 'attempt-1',
      stepId: ev.trace?.stepId ? String(ev.trace.stepId) : null,
      spanId,
      parentSpanId,
      isOrphanSpan,
      capabilityId,
      extensionVersion: evExtVer,
      buildId: evBuildId,
      catalogVersion: evCatVer,
      branchId: spanId ?? `main:${String(ev.workflow?.attemptId ?? 'attempt-1')}`,
      parallelWithStepIds: [],
      mappedNodeId: null,
      mapping: 'unmapped',
      mappingStatus: 'unmapped',
      mappingBasis: 'none',
      unmappedReason: 'no_exact_node_id',
      candidateNodeIds: [],
      _rawAttrs: ev.attributes ?? null,
    })
  }

  if (attemptSet.size > 1 && retryCount < attemptSet.size - 1) {
    retryCount = attemptSet.size - 1
  }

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

  const distinctTerminals = [...new Set(terminalStatuses)]
  const conflictingTerminals = distinctTerminals.length > 1
  const missingStart = !hasStartEvent
  const missingTerminal = !hasTerminalEvent
  const runStatus = conflictingTerminals
    ? 'unknown'
    : missingTerminal
      ? 'incomplete'
      : distinctTerminals[0] || 'unknown'
  const totalDurationMs =
    !missingTerminal && !conflictingTerminals
      ? !missingStart && minStartMs !== null && maxEndMs !== null && maxEndMs >= minStartMs
        ? maxEndMs - minStartMs
        : terminalDurationMs
      : null

  return {
    ...normalized,
    steps,
    hasStartEvent,
    hasTerminalEvent,
    missingStart,
    missingTerminal,
    conflictingTerminals,
    terminalStatuses: distinctTerminals,
    runStatus,
    runStatusLabel: conflictingTerminals
      ? '终态冲突'
      : (RUN_STATUS_LABELS[runStatus] ?? runStatus),
    totalDurationMs,
    extensionVersion,
    buildId,
    catalogVersion,
    retryCount,
    skippedCount,
    orphanSpanCount,
    failedCount: steps.filter(s => s.phaseKind === 'failed').length,
    firstFailureStepIndex,
    gaps,
  }
}

function getMetricNodeVersion(node) {
  if (typeof node?.measurementVersion === 'number' && Number.isInteger(node.measurementVersion)) {
    return node.measurementVersion
  }
  const m = typeof node?.id === 'string' ? /@v(\d+)$/.exec(node.id) : null
  return m ? Number(m[1]) : null
}

function mapSingleStep(step, workflowId, workflowNodeId, graphIndex) {
  const attrs = step._rawAttrs ?? {}
  const t = step.eventType
  const hasEventVersion = Boolean(step.extensionVersion || step.buildId || step.catalogVersion)

  if (step.phaseKind === 'skipped') {
    return {
      mappedNodeId: null,
      mapping: 'unmapped',
      mappingStatus: 'unmapped',
      mappingBasis: 'none',
      unmappedReason: 'skipped_step',
      candidateNodeIds: [],
    }
  }

  const { ownedNodeIds, ownedHttpNodes, ownedMetricNodes, nodeById, bundleBuildId } = graphIndex
  const stepBuildId = typeof step.buildId === 'string' && step.buildId.trim() ? step.buildId.trim() : null
  if (stepBuildId && bundleBuildId && stepBuildId !== bundleBuildId) {
    return {
      mappedNodeId: null,
      mapping: 'version_unknown',
      mappingStatus: 'unmapped',
      mappingBasis: 'none',
      unmappedReason: 'build_version_mismatch',
      candidateNodeIds: [],
    }
  }

  // 1. Workflow lifecycle events always anchor strictly to the workflow node itself.
  if (t.startsWith('workflow.') && t !== 'workflow.opened') {
    if (ownedNodeIds.has(workflowNodeId)) {
      return {
        mappedNodeId: workflowNodeId,
        mapping: 'direct',
        mappingStatus: 'mapped',
        mappingBasis: hasEventVersion ? 'workflow_id' : 'workflow_id_no_version',
        unmappedReason: null,
        candidateNodeIds: [workflowNodeId],
      }
    }
    return {
      mappedNodeId: null,
      mapping: 'unmapped',
      mappingStatus: 'unmapped',
      mappingBasis: 'none',
      unmappedReason: 'workflow_not_in_view',
      candidateNodeIds: [],
    }
  }

  // Non-workflow asset mapping requires known event version to prevent false cross-version attribution.
  const degradeIfNoVersion = mapped => {
    if (hasEventVersion) return mapped
    return {
      mappedNodeId: null,
      mapping: 'version_unknown',
      mappingStatus: 'unmapped',
      mappingBasis: 'none',
      unmappedReason: 'version_unknown',
      candidateNodeIds: mapped.candidateNodeIds,
    }
  }

  // 2. Explicit exact canonical node ID (`attributes.assetNodeId` or exact `trace.stepId`).
  for (const rawId of [attrs.assetNodeId, step.stepId]) {
    if (typeof rawId === 'string' && rawId.includes(':')) {
      if (ownedNodeIds.has(rawId)) {
        return degradeIfNoVersion({
          mappedNodeId: rawId,
          mapping: 'direct',
          mappingStatus: 'mapped',
          mappingBasis: 'canonical_node_id',
          unmappedReason: null,
          candidateNodeIds: [rawId],
        })
      }
      if (nodeById.has(rawId)) {
        return {
          mappedNodeId: null,
          mapping: 'unmapped',
          mappingStatus: 'unmapped',
          mappingBasis: 'none',
          unmappedReason: 'not_in_workflow_subgraph',
          candidateNodeIds: [],
        }
      }
    }
  }

  // 3. Exact capabilityId mapping.
  if (typeof step.capabilityId === 'string' && step.capabilityId.trim()) {
    const capNodeId = step.capabilityId.startsWith('capability:')
      ? step.capabilityId
      : `capability:${step.capabilityId.trim()}`
    if (ownedNodeIds.has(capNodeId)) {
      return degradeIfNoVersion({
        mappedNodeId: capNodeId,
        mapping: 'direct',
        mappingStatus: 'mapped',
        mappingBasis: 'capability_id',
        unmappedReason: null,
        candidateNodeIds: [capNodeId],
      })
    }
    return {
      mappedNodeId: null,
      mapping: 'unmapped',
      mappingStatus: 'unmapped',
      mappingBasis: 'none',
      unmappedReason: nodeById.has(capNodeId) ? 'not_in_workflow_subgraph' : 'capability_not_in_view',
      candidateNodeIds: [],
    }
  }

  // 4. Exact business metric mapping.
  if (t.startsWith('business.item.') && typeof attrs.metricId === 'string' && attrs.metricId.trim()) {
    const metricId = attrs.metricId.trim()
    const hasExplicitVersion =
      attrs.measurementVersion !== undefined && attrs.measurementVersion !== null && attrs.measurementVersion !== ''
    if (hasExplicitVersion) {
      const ver = Number(attrs.measurementVersion)
      if (!Number.isInteger(ver) || ver < 1) {
        return {
          mappedNodeId: null,
          mapping: 'version_unknown',
          mappingStatus: 'unmapped',
          mappingBasis: 'none',
          unmappedReason: 'measurement_version_mismatch',
          candidateNodeIds: [],
        }
      }
      const exactId = `metric:${workflowId}:${metricId}@v${ver}`
      if (ownedNodeIds.has(exactId)) {
        return degradeIfNoVersion({
          mappedNodeId: exactId,
          mapping: 'direct',
          mappingStatus: 'mapped',
          mappingBasis: 'metric_id',
          unmappedReason: null,
          candidateNodeIds: [exactId],
        })
      }
      const versionMatches = ownedMetricNodes.filter(n => n.metricId === metricId && getMetricNodeVersion(n) === ver)
      if (versionMatches.length === 1) {
        return degradeIfNoVersion({
          mappedNodeId: versionMatches[0].id,
          mapping: 'direct',
          mappingStatus: 'mapped',
          mappingBasis: 'metric_id',
          unmappedReason: null,
          candidateNodeIds: [versionMatches[0].id],
        })
      }
      if (versionMatches.length > 1) {
        return {
          mappedNodeId: null,
          mapping: 'ambiguous',
          mappingStatus: 'ambiguous',
          mappingBasis: 'none',
          unmappedReason: 'ambiguous_candidates',
          candidateNodeIds: versionMatches.map(m => m.id).sort(compareStable),
        }
      }
      const sameMetricOtherVersion = ownedMetricNodes.some(n => n.metricId === metricId)
      return {
        mappedNodeId: null,
        mapping: sameMetricOtherVersion ? 'version_unknown' : 'unmapped',
        mappingStatus: 'unmapped',
        mappingBasis: 'none',
        unmappedReason: sameMetricOtherVersion ? 'measurement_version_mismatch' : 'metric_not_in_view',
        candidateNodeIds: [],
      }
    }
    const matches = ownedMetricNodes.filter(n => n.metricId === metricId)
    if (matches.length === 1) {
      return degradeIfNoVersion({
        mappedNodeId: matches[0].id,
        mapping: 'direct',
        mappingStatus: 'mapped',
        mappingBasis: 'metric_id',
        unmappedReason: null,
        candidateNodeIds: [matches[0].id],
      })
    }
    if (matches.length > 1) {
      return {
        mappedNodeId: null,
        mapping: 'ambiguous',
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
    const explicitSys = normalizeSystemId(attrs.targetSystem ?? attrs.systemId)
    const hostSys = attrs.apiHost ? classifySystemFromHost(String(attrs.apiHost)) : null
    const systemConflict = Boolean(explicitSys && hostSys && explicitSys !== hostSys)
    const resolvedSys = explicitSys ?? hostSys ?? normalizeSystemId(attrs.sourceSystemId)

    if (!systemConflict && method && pathTemplate && resolvedSys) {
      const candidates = ownedHttpNodes.filter(n => {
        const nodeSys = normalizeSystemId(n.systemId)
        if (nodeSys && nodeSys !== resolvedSys) return false
        if (n.httpMethod !== method) return false
        if (n.pathTemplate !== pathTemplate && n.pathTemplate !== rawPath) return false
        if (action && (n.action ?? '') !== action) return false
        if (!action && n.action) return false
        return true
      })
      if (candidates.length === 1) {
        return degradeIfNoVersion({
          mappedNodeId: candidates[0].id,
          mapping: 'direct',
          mappingStatus: 'mapped',
          mappingBasis: 'http_operation_signature',
          unmappedReason: null,
          candidateNodeIds: [candidates[0].id],
        })
      }
      if (candidates.length > 1) {
        return {
          mappedNodeId: null,
          mapping: 'ambiguous',
          mappingStatus: 'ambiguous',
          mappingBasis: 'none',
          unmappedReason: 'ambiguous_candidates',
          candidateNodeIds: candidates.map(c => c.id).sort(compareStable),
        }
      }
    }
    return {
      mappedNodeId: null,
      mapping: 'unmapped',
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
    mapping: 'unmapped',
    mappingStatus: 'unmapped',
    mappingBasis: 'none',
    unmappedReason: 'no_exact_node_id',
    candidateNodeIds: [],
  }
}

/**
 * Stage 3: Map projected steps strictly against the current workflow's owned credible subgraph.
 * Strips internal `_rawAttrs` so no unallowlisted data leaks into UI/diagnostics.
 */
export function mapRuntimeStepsToGraph(projected, bundle) {
  const graphIndex = buildOwnedGraphIndex(bundle, projected.workflowNodeId)
  let mappedCount = 0
  let ambiguousCount = 0
  let unmappedCount = 0
  let versionUnknownCount = 0

  const mappedSteps = projected.steps.map(step => {
    const m = mapSingleStep(step, projected.workflowId, projected.workflowNodeId, graphIndex)
    if (m.mapping === 'direct') mappedCount += 1
    else if (m.mapping === 'ambiguous') ambiguousCount += 1
    else {
      unmappedCount += 1
      if (m.mapping === 'version_unknown') versionUnknownCount += 1
    }
    const { _rawAttrs: _drop, ...cleanStep } = step
    void _drop
    return {
      ...cleanStep,
      ...m,
    }
  })

  return {
    ...projected,
    steps: mappedSteps,
    mappedCount,
    ambiguousCount,
    unmappedCount,
    versionUnknownCount,
    ownedLinks: graphIndex.ownedLinks.map(l => ({ id: l.id, source: l.source, target: l.target, relation: l.relation })),
  }
}

function advanceFrameAccumulator(acc, step) {
  if (step.mapping !== 'direct' || !step.mappedNodeId) {
    acc.unmappedCountSoFar += 1
    return
  }
  const nid = step.mappedNodeId
  if (!acc.evidenceByNodeId[nid]) acc.evidenceByNodeId[nid] = []
  acc.evidenceByNodeId[nid].push(step)

  if (step.phaseKind === 'skipped') return
  if (!acc.firstObservedAtIndex.has(nid)) {
    acc.firstObservedAtIndex.set(nid, step.index)
  }
  acc.observed.add(nid)
  if (step.phaseKind === 'failed') {
    acc.failed.add(nid)
    acc.recovered.delete(nid)
    acc.unknown.delete(nid)
  } else if (
    step.phaseKind === 'pending' ||
    step.phaseKind === 'intent_persisted' ||
    step.eventType === 'wal.receipt.received'
  ) {
    // Receipt received alone is NOT confirmed business success!
    if (!acc.failed.has(nid)) {
      acc.unknown.add(nid)
    }
  } else if (
    step.phaseKind === 'verified' ||
    step.phaseKind === 'step_completed' ||
    step.phaseKind === 'workflow_end' ||
    (step.phaseKind === 'receipt_received' && step.eventType !== 'wal.receipt.received')
  ) {
    acc.unknown.delete(nid)
    if (acc.failed.has(nid)) {
      acc.failed.delete(nid)
      acc.recovered.add(nid)
    }
  }
}

function cloneAccumulator(acc) {
  const evCopy = {}
  for (const [k, v] of Object.entries(acc.evidenceByNodeId)) {
    evCopy[k] = v.slice()
  }
  return {
    observed: new Set(acc.observed),
    failed: new Set(acc.failed),
    recovered: new Set(acc.recovered),
    unknown: new Set(acc.unknown),
    firstObservedAtIndex: new Map(acc.firstObservedAtIndex),
    evidenceByNodeId: evCopy,
    unmappedCountSoFar: acc.unmappedCountSoFar,
  }
}

function buildReplayCheckpoints(steps) {
  const checkpoints = []
  if (!steps.length) return checkpoints
  const acc = {
    observed: new Set(),
    failed: new Set(),
    recovered: new Set(),
    unknown: new Set(),
    firstObservedAtIndex: new Map(),
    evidenceByNodeId: {},
    unmappedCountSoFar: 0,
  }
  for (let i = 0; i < steps.length; i += 1) {
    advanceFrameAccumulator(acc, steps[i])
    if (i % CHECKPOINT_INTERVAL === CHECKPOINT_INTERVAL - 1) {
      checkpoints.push({ stepIndex: i, state: cloneAccumulator(acc) })
    }
  }
  return checkpoints
}

/**
 * Full 4-stage pipeline entry: normalize -> project -> map -> checkpoint index.
 */
export function projectRuntimeTimeline(input) {
  const normalized = normalizeRuntimeEvents(input)
  const projected = projectRuntimeSteps(normalized)
  const mapped = mapRuntimeStepsToGraph(projected, input?.bundle ?? null)
  const checkpoints = buildReplayCheckpoints(mapped.steps)
  return {
    workflowId: mapped.workflowId,
    workflowNodeId: mapped.workflowNodeId,
    runId: mapped.runId,
    terminalIds: mapped.terminalIds,
    isCrossDevice: mapped.terminalIds.length > 1,
    extensionVersion: mapped.extensionVersion,
    buildId: mapped.buildId,
    catalogVersion: mapped.catalogVersion,
    runStatus: mapped.runStatus,
    runStatusLabel: mapped.runStatusLabel,
    missingStart: mapped.missingStart,
    missingTerminal: mapped.missingTerminal,
    conflictingTerminals: mapped.conflictingTerminals,
    terminalStatuses: mapped.terminalStatuses,
    truncated: mapped.truncated,
    partiallyExpired: mapped.partiallyExpired,
    playable: mapped.steps.length > 0,
    totalDurationMs: mapped.totalDurationMs,
    eventCount: mapped.steps.length,
    duplicateEventsDropped: mapped.duplicateEventsDropped,
    eventIdConflicts: mapped.eventIdConflicts,
    clockAnomalies: mapped.clockAnomalies,
    orphanSpanCount: mapped.orphanSpanCount,
    gaps: mapped.gaps,
    visitEventCount: mapped.visitEvents.length,
    visitEvents: mapped.visitEvents,
    mappedCount: mapped.mappedCount,
    ambiguousCount: mapped.ambiguousCount,
    unmappedCount: mapped.unmappedCount,
    versionUnknownCount: mapped.versionUnknownCount,
    skippedCount: mapped.skippedCount,
    retryCount: mapped.retryCount,
    failedCount: mapped.failedCount,
    firstFailureStepIndex: mapped.firstFailureStepIndex,
    ownedLinks: mapped.ownedLinks,
    steps: mapped.steps,
    _checkpoints: checkpoints,
  }
}

/**
 * Stage 4: Compute deterministic frame state at `stepIndex` using bounded checkpoints.
 * Guarantees exact equivalence with replaying from step 0.
 * Strict edge rule: an owned static link lights ONLY when its source was directly observed
 * at or before its target (never synthesizing edges from unrelated consecutive events).
 */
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
      gapBeforeCurrentMs: 0,
    }
  }
  const clamped = Math.max(0, Math.min(Math.floor(stepIndex), timeline.steps.length - 1))
  const checkpoints = Array.isArray(timeline._checkpoints) ? timeline._checkpoints : []
  let startIdx = 0
  let acc = {
    observed: new Set(),
    failed: new Set(),
    recovered: new Set(),
    unknown: new Set(),
    firstObservedAtIndex: new Map(),
    evidenceByNodeId: {},
    unmappedCountSoFar: 0,
  }

  for (let c = checkpoints.length - 1; c >= 0; c -= 1) {
    if (checkpoints[c].stepIndex <= clamped) {
      acc = cloneAccumulator(checkpoints[c].state)
      startIdx = checkpoints[c].stepIndex + 1
      break
    }
  }

  for (let i = startIdx; i <= clamped; i += 1) {
    advanceFrameAccumulator(acc, timeline.steps[i])
  }

  const observedLinkIds = []
  for (const link of timeline.ownedLinks ?? []) {
    const srcIdx = acc.firstObservedAtIndex.get(link.source)
    const dstIdx = acc.firstObservedAtIndex.get(link.target)
    if (srcIdx !== undefined && dstIdx !== undefined && srcIdx <= dstIdx) {
      observedLinkIds.push(link.id)
    }
  }

  const currentStep = timeline.steps[clamped]
  const gap = (timeline.gaps ?? []).find(g => g.afterStepIndex === clamped - 1)

  return {
    stepIndex: clamped,
    currentStep,
    currentNodeId: currentStep.mappedNodeId ?? null,
    observedNodeIds: [...acc.observed].sort(compareStable),
    observedLinkIds: observedLinkIds.sort(compareStable),
    failedNodeIds: [...acc.failed].sort(compareStable),
    recoveredNodeIds: [...acc.recovered].sort(compareStable),
    unknownNodeIds: [...acc.unknown].sort(compareStable),
    unmappedCountSoFar: acc.unmappedCountSoFar,
    evidenceByNodeId: acc.evidenceByNodeId,
    gapBeforeCurrentMs: gap ? gap.realGapMs : 0,
  }
}

function buildAlignedStepMap(timeline) {
  const byKeyAttempt = new Map()
  const attemptOrdinalById = new Map()
  let nextAttemptOrd = 1
  for (const s of timeline?.steps ?? []) {
    if (!attemptOrdinalById.has(s.attemptId)) {
      attemptOrdinalById.set(s.attemptId, nextAttemptOrd)
      nextAttemptOrd += 1
    }
    const stepKey = s.mappedNodeId || (s.capabilityId ? `capability:${s.capabilityId}` : null) || s.stepId || s.eventType
    const attOrd = attemptOrdinalById.get(s.attemptId)
    const groupKey = `${stepKey}#a${attOrd}`
    let list = byKeyAttempt.get(groupKey)
    if (!list) {
      list = []
      byKeyAttempt.set(groupKey, list)
    }
    list.push({ step: s, stepKey, attemptOrdinal: attOrd })
  }

  const aligned = new Map()
  for (const [groupKey, list] of byKeyAttempt.entries()) {
    for (let occ = 0; occ < list.length; occ += 1) {
      const item = list[occ]
      const alignKey = `${groupKey}:${occ + 1}`
      aligned.set(alignKey, {
        alignKey,
        stepKey: item.stepKey,
        attemptOrdinal: item.attemptOrdinal,
        occurrenceOrdinal: occ + 1,
        orderIndex: item.step.index,
        eventId: item.step.eventId,
        eventType: item.step.eventType,
        phaseKind: item.step.phaseKind,
        outcomeStatus: item.step.outcomeStatus,
        durationMs: item.step.durationMs,
        mapping: item.step.mapping ?? (item.step.mappingStatus === 'mapped' ? 'direct' : item.step.mappingStatus),
        occurredAt: item.step.occurredAt,
      })
    }
  }
  return aligned
}

/**
 * Phase 14.3-B: Step-aligned run comparator.
 * Aligns strictly by `(stepKey, attemptOrdinal, occurrenceOrdinal)` — NEVER by array index.
 * Rejects cross-workflow comparisons and never infers causal regression from two samples.
 */
export function compareRuntimeTimelines(baseTimeline, otherTimeline) {
  const sameWorkflow = Boolean(
    baseTimeline?.workflowId && otherTimeline?.workflowId && baseTimeline.workflowId === otherTimeline.workflowId,
  )
  const versionComparable = Boolean(baseTimeline?.extensionVersion && otherTimeline?.extensionVersion)
  const durationComparable =
    typeof baseTimeline?.totalDurationMs === 'number' && typeof otherTimeline?.totalDurationMs === 'number'
  const failedStepsBase = (baseTimeline?.steps ?? [])
    .filter(s => s.phaseKind === 'failed')
    .map(s => s.mappedNodeId || s.stepId || s.eventType)
  const failedStepsOther = (otherTimeline?.steps ?? [])
    .filter(s => s.phaseKind === 'failed')
    .map(s => s.mappedNodeId || s.stepId || s.eventType)

  const baseMap = sameWorkflow ? buildAlignedStepMap(baseTimeline) : new Map()
  const otherMap = sameWorkflow ? buildAlignedStepMap(otherTimeline) : new Map()
  const allKeys = [...new Set([...baseMap.keys(), ...otherMap.keys()])].sort((ka, kb) => {
    const oa = baseMap.get(ka)?.orderIndex ?? otherMap.get(ka)?.orderIndex ?? Infinity
    const ob = baseMap.get(kb)?.orderIndex ?? otherMap.get(kb)?.orderIndex ?? Infinity
    if (oa !== ob) return oa - ob
    return compareStable(ka, kb)
  })

  const onlyInBase = []
  const onlyInOther = []
  const commonSteps = []
  let firstDifference = null

  for (const key of allKeys) {
    const a = baseMap.get(key)
    const b = otherMap.get(key)
    if (a && !b) {
      onlyInBase.push(a)
      if (!firstDifference) {
        firstDifference = { kind: 'only_in_base', alignKey: key, stepKey: a.stepKey, base: a, other: null }
      }
    } else if (!a && b) {
      onlyInOther.push(b)
      if (!firstDifference) {
        firstDifference = { kind: 'only_in_other', alignKey: key, stepKey: b.stepKey, base: null, other: b }
      }
    } else if (a && b) {
      const statusDiffers = a.outcomeStatus !== b.outcomeStatus || a.phaseKind !== b.phaseKind
      const mappingDiffers = a.mapping !== b.mapping
      const durComparable = typeof a.durationMs === 'number' && typeof b.durationMs === 'number'
      const entry = {
        alignKey: key,
        stepKey: a.stepKey,
        baseStatus: a.outcomeStatus,
        otherStatus: b.outcomeStatus,
        basePhaseKind: a.phaseKind,
        otherPhaseKind: b.phaseKind,
        baseDurationMs: a.durationMs,
        otherDurationMs: b.durationMs,
        durationDeltaMs: durComparable ? a.durationMs - b.durationMs : null,
        baseMapping: a.mapping,
        otherMapping: b.mapping,
        differs: statusDiffers || mappingDiffers,
      }
      commonSteps.push(entry)
      if (!firstDifference && entry.differs) {
        firstDifference = {
          kind: statusDiffers ? 'status_mismatch' : 'mapping_mismatch',
          alignKey: key,
          stepKey: a.stepKey,
          base: a,
          other: b,
        }
      }
    }
  }

  const baseEventCount = baseTimeline?.eventCount ?? 0
  const otherEventCount = otherTimeline?.eventCount ?? 0
  const baseMapped = baseTimeline?.mappedCount ?? 0
  const otherMapped = otherTimeline?.mappedCount ?? 0

  return {
    comparable: sameWorkflow,
    ...(sameWorkflow ? {} : { incompatibleReason: 'different_workflow' }),
    workflowId: baseTimeline?.workflowId ?? '',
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
    completeness: {
      base: {
        missingStart: Boolean(baseTimeline?.missingStart),
        missingTerminal: Boolean(baseTimeline?.missingTerminal),
        truncated: Boolean(baseTimeline?.truncated),
        partiallyExpired: Boolean(baseTimeline?.partiallyExpired),
      },
      other: {
        missingStart: Boolean(otherTimeline?.missingStart),
        missingTerminal: Boolean(otherTimeline?.missingTerminal),
        truncated: Boolean(otherTimeline?.truncated),
        partiallyExpired: Boolean(otherTimeline?.partiallyExpired),
      },
    },
    mappableRatio: {
      base: baseEventCount > 0 ? Number((baseMapped / baseEventCount).toFixed(4)) : 0,
      other: otherEventCount > 0 ? Number((otherMapped / otherEventCount).toFixed(4)) : 0,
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
      base: baseEventCount,
      other: otherEventCount,
    },
    onlyInBase,
    onlyInOther,
    commonSteps,
    firstDifference,
    causationDisclaimer: '仅对比本次已观测字段（未观测不等于未执行），不据两次样本推断版本回归。',
  }
}

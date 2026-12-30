import { OVERLAY_SCHEMA_VERSION } from './ocean-schema.mjs'
import { sha256Hex } from './ocean-privacy.mjs'

function hashScopeKey(...parts) {
  return `scope_${sha256Hex(parts.join('|')).slice(0, 16)}`
}

export function buildRuntimeOverlay(staticSnapshot, events = [], options = {}) {
  const httpNodes = staticSnapshot.graph.nodes.filter(n => n.kind === 'httpOperation')

  // Deduplicate strictly by eventId while preserving real retries (different eventId).
  const seenEventIds = new Set()
  let duplicateEventsDropped = 0
  const deduped = []
  for (const ev of events) {
    if (!ev?.eventId) continue
    if (seenEventIds.has(ev.eventId)) {
      duplicateEventsDropped += 1
      continue
    }
    seenEventIds.add(ev.eventId)
    deduped.push(ev)
  }

  // Group runs strictly by (organizationId, installationId, runId) -> hashed opaque key (zero PII!).
  const runsMap = new Map()
  const spanIdsByRun = new Map()

  for (const ev of deduped) {
    const org = String(ev.organizationId ?? 'unknown-org')
    const inst = String(ev.installationId ?? 'unknown-inst')
    const runId = String(ev.workflow?.runId ?? ev.trace?.traceId ?? ev.eventId)
    const scopeRunKey = hashScopeKey(org, inst, runId)
    const occurredMs = Date.parse(String(ev.occurredAt ?? ''))
    const safeOccurredMs = Number.isFinite(occurredMs) ? occurredMs : 0

    let run = runsMap.get(scopeRunKey)
    if (!run) {
      run = {
        scopeRunKey,
        workflowId: String(ev.workflow?.workflowId ?? 'unknown'),
        minMs: safeOccurredMs,
        maxMs: safeOccurredMs,
        eventCount: 0,
      }
      runsMap.set(scopeRunKey, run)
      spanIdsByRun.set(scopeRunKey, new Set())
    }
    run.eventCount += 1
    if (safeOccurredMs > 0 && (run.minMs === 0 || safeOccurredMs < run.minMs)) run.minMs = safeOccurredMs
    if (safeOccurredMs > run.maxMs) run.maxMs = safeOccurredMs
    if (ev.trace?.spanId) spanIdsByRun.get(scopeRunKey).add(String(ev.trace.spanId))
  }

  const bindings = []
  let orphanSpanCount = 0

  for (const ev of deduped) {
    const org = String(ev.organizationId ?? 'unknown-org')
    const inst = String(ev.installationId ?? 'unknown-inst')
    const runId = String(ev.workflow?.runId ?? ev.trace?.traceId ?? ev.eventId)
    const scopeRunKey = hashScopeKey(org, inst, runId)
    const run = runsMap.get(scopeRunKey)
    const spanSet = spanIdsByRun.get(scopeRunKey)

    const parentSpanId = ev.trace?.parentSpanId ? String(ev.trace.parentSpanId) : null
    const isOrphan = Boolean(parentSpanId && !spanSet.has(parentSpanId))
    if (isOrphan) orphanSpanCount += 1

    const isApi =
      String(ev.eventType ?? '').startsWith('api.request.') ||
      String(ev.eventType ?? '').startsWith('agent.request.')
    if (!isApi) continue

    const attrs = ev.attributes ?? {}
    const method = attrs.httpMethod ? String(attrs.httpMethod).toUpperCase() : null
    const pathTemplate = attrs.apiPath ? String(attrs.apiPath) : null
    const action = attrs.apiAction ? String(attrs.apiAction) : null
    const systemId = attrs.systemId ? String(attrs.systemId) : null

    const candidates = httpNodes.filter(n => {
      if (systemId && n.systemId !== systemId) return false
      if (method && n.httpMethod !== method) return false
      if (pathTemplate && n.pathTemplate !== pathTemplate) return false
      if (action && (n.action ?? null) !== action) return false
      return true
    })

    const bindingStatus =
      candidates.length === 1 ? 'mapped' : candidates.length > 1 ? 'ambiguous' : 'unmapped'

    // Exact waterfall time-base: if requestStartedAtMs is present, use [startMs, startMs + durationMs].
    // Never double-add durationMs to terminal occurredAt!
    const occurredMs = Date.parse(String(ev.occurredAt ?? ''))
    const durationMs =
      typeof ev.outcome?.durationMs === 'number' && Number.isFinite(ev.outcome.durationMs) && ev.outcome.durationMs >= 0
        ? ev.outcome.durationMs
        : null
    const startedMs =
      typeof attrs.requestStartedAtMs === 'number' && Number.isFinite(attrs.requestStartedAtMs)
        ? attrs.requestStartedAtMs
        : Number.isFinite(occurredMs) && durationMs !== null
          ? occurredMs - durationMs
          : Number.isFinite(occurredMs)
            ? occurredMs
            : run.minMs

    const offsetStartMs = Math.max(0, startedMs - run.minMs)
    const offsetEndMs = durationMs !== null ? offsetStartMs + durationMs : offsetStartMs

    bindings.push({
      scopeRunKey,
      eventIdHash: hashScopeKey(ev.eventId),
      spanId: ev.trace?.spanId ? String(ev.trace.spanId) : null,
      parentSpanId,
      isOrphan,
      bindingStatus,
      targetNodeId: bindingStatus === 'mapped' ? candidates[0].id : null,
      candidateNodeIds: candidates.map(c => c.id).sort(),
      outcomeStatus: String(ev.outcome?.status ?? 'unknown'),
      transport: attrs.transport ? String(attrs.transport) : null,
      offsetStartMs,
      offsetEndMs,
      durationMs,
    })
  }

  return {
    schemaVersion: OVERLAY_SCHEMA_VERSION,
    staticGraphDigest: staticSnapshot.manifest.contentDigest,
    timeRange: options.timeRange ?? { from: null, to: null },
    sampled: Boolean(options.sampled),
    truncated: Boolean(options.truncated),
    accessState: options.accessState ?? 'authorized',
    coverage: {
      inputEvents: events.length,
      dedupedEvents: deduped.length,
      duplicateEventsDropped,
      orphanSpanCount,
      mappedCount: bindings.filter(b => b.bindingStatus === 'mapped').length,
      ambiguousCount: bindings.filter(b => b.bindingStatus === 'ambiguous').length,
      unmappedCount: bindings.filter(b => b.bindingStatus === 'unmapped').length,
    },
    runs: [...runsMap.values()].map(r => ({
      scopeRunKey: r.scopeRunKey,
      workflowId: r.workflowId,
      eventCount: r.eventCount,
      durationSpanMs: r.maxMs >= r.minMs ? r.maxMs - r.minMs : 0,
    })),
    bindings,
  }
}

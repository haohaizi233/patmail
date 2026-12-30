import { OVERLAY_SCHEMA_VERSION, classifySystemFromHost, normalizePathTemplate } from './ocean-schema.mjs'
import { sha256Hex } from './ocean-privacy.mjs'

function hashScopeKey(...parts) {
  return `scope_${sha256Hex(parts.join('|')).slice(0, 16)}`
}

function isVisitOnlyEvent(ev) {
  const eventType = String(ev?.eventType ?? '')
  if (eventType === 'workflow.opened') return true
  if (!ev?.workflow?.runId && ev?.attributes?.visitId && !eventType.startsWith('api.request.') && !eventType.startsWith('agent.request.')) {
    return true
  }
  return false
}

function isApiEvent(ev) {
  const eventType = String(ev?.eventType ?? '')
  return eventType.startsWith('api.request.') || eventType.startsWith('agent.request.')
}

function computeEventInterval(ev) {
  const attrs = ev.attributes ?? {}
  const occurredMs = Date.parse(String(ev.occurredAt ?? ''))
  const hasOccurred = Number.isFinite(occurredMs) && occurredMs > 0
  const durationMs =
    typeof ev.outcome?.durationMs === 'number' && Number.isFinite(ev.outcome.durationMs) && ev.outcome.durationMs >= 0
      ? ev.outcome.durationMs
      : null
  const rawStart = attrs.requestStartedAtMs
  const hasExplicitStart = typeof rawStart === 'number' && Number.isFinite(rawStart) && rawStart > 0

  if (isApiEvent(ev)) {
    const startMs = hasExplicitStart
      ? rawStart
      : hasOccurred && durationMs !== null
        ? occurredMs - durationMs
        : hasOccurred
          ? occurredMs
          : 0
    const endMs = durationMs !== null ? startMs + durationMs : hasOccurred ? Math.max(startMs, occurredMs) : startMs
    return { startMs, endMs, durationMs }
  }

  const endMs = hasOccurred ? occurredMs : 0
  const eventType = String(ev.eventType ?? '')
  const startMs =
    (eventType.endsWith('.completed') || eventType.endsWith('.failed')) && hasOccurred && durationMs !== null
      ? occurredMs - durationMs
      : endMs
  return { startMs, endMs, durationMs }
}

export function buildRuntimeOverlay(staticSnapshot, events = [], options = {}) {
  const httpNodes = staticSnapshot.graph.nodes.filter(n => n.kind === 'httpOperation')

  // Deduplicate strictly within (organizationId, installationId, eventId) while tracking cross-scope eventId conflicts.
  const seenScopedEvents = new Set()
  const eventIdScopes = new Map()
  let duplicateEventsDropped = 0
  let crossScopeEventIdConflicts = 0
  const deduped = []

  for (const ev of events) {
    if (!ev?.eventId) continue
    const org = String(ev.organizationId ?? 'unknown-org')
    const inst = String(ev.installationId ?? 'unknown-inst')
    const scopeKey = `${org}|${inst}`
    const scopedEventKey = `${scopeKey}|${ev.eventId}`
    if (seenScopedEvents.has(scopedEventKey)) {
      duplicateEventsDropped += 1
      continue
    }
    seenScopedEvents.add(scopedEventKey)

    const seenScopes = eventIdScopes.get(ev.eventId)
    if (seenScopes) {
      if (!seenScopes.has(scopeKey)) {
        crossScopeEventIdConflicts += 1
        seenScopes.add(scopeKey)
      }
    } else {
      eventIdScopes.set(ev.eventId, new Set([scopeKey]))
    }
    deduped.push(ev)
  }

  // Separate page visits from workflow runs; group spans by (scopeRunKey, traceId).
  const visits = []
  const runsMap = new Map()
  const spanIdsByRunTrace = new Map()
  const eventMeta = new Map()

  for (const ev of deduped) {
    if (isVisitOnlyEvent(ev)) {
      const org = String(ev.organizationId ?? 'unknown-org')
      const inst = String(ev.installationId ?? 'unknown-inst')
      visits.push({
        scopeVisitKey: hashScopeKey(org, inst, String(ev.attributes?.visitId ?? ev.eventId)),
        workflowId: String(ev.workflow?.workflowId ?? 'unknown'),
        occurredAt: String(ev.occurredAt ?? ''),
      })
      continue
    }

    const rawRunId = ev.workflow?.runId ?? ev.trace?.traceId
    if (!rawRunId && !isApiEvent(ev)) {
      continue
    }

    const org = String(ev.organizationId ?? 'unknown-org')
    const inst = String(ev.installationId ?? 'unknown-inst')
    const runId = String(rawRunId ?? ev.eventId)
    const scopeRunKey = hashScopeKey(org, inst, runId)
    const interval = computeEventInterval(ev)
    eventMeta.set(ev, { scopeRunKey, ...interval })

    let run = runsMap.get(scopeRunKey)
    if (!run) {
      run = {
        scopeRunKey,
        workflowId: String(ev.workflow?.workflowId ?? 'unknown'),
        minMs: interval.startMs,
        maxMs: interval.endMs,
        eventCount: 0,
        hasStartEvent: false,
      }
      runsMap.set(scopeRunKey, run)
    }
    run.eventCount += 1
    if (String(ev.eventType ?? '') === 'workflow.started') {
      run.hasStartEvent = true
    }
    if (interval.startMs > 0 && (run.minMs === 0 || interval.startMs < run.minMs)) {
      run.minMs = interval.startMs
    }
    if (interval.endMs > run.maxMs) {
      run.maxMs = interval.endMs
    }

    const traceId = ev.trace?.traceId ? String(ev.trace.traceId) : ''
    if (traceId && ev.trace?.spanId) {
      const traceKey = `${scopeRunKey}|${traceId}`
      let set = spanIdsByRunTrace.get(traceKey)
      if (!set) {
        set = new Set()
        spanIdsByRunTrace.set(traceKey, set)
      }
      set.add(String(ev.trace.spanId))
    }
  }

  const bindings = []
  let orphanSpanCount = 0

  for (const ev of deduped) {
    if (isVisitOnlyEvent(ev) || !isApiEvent(ev)) continue
    const meta = eventMeta.get(ev)
    if (!meta) continue
    const { scopeRunKey, startMs, endMs, durationMs } = meta
    const run = runsMap.get(scopeRunKey)

    const traceId = ev.trace?.traceId ? String(ev.trace.traceId) : ''
    const parentSpanId = ev.trace?.parentSpanId ? String(ev.trace.parentSpanId) : null
    const spanSet = traceId ? spanIdsByRunTrace.get(`${scopeRunKey}|${traceId}`) : null
    const isOrphan = Boolean(parentSpanId && (!spanSet || !spanSet.has(parentSpanId)))
    if (isOrphan) orphanSpanCount += 1

    const attrs = ev.attributes ?? {}
    const method = attrs.httpMethod ? String(attrs.httpMethod).trim().toUpperCase() : null
    const rawPath = attrs.apiPath ? String(attrs.apiPath).trim() : null
    const pathTemplate = rawPath ? normalizePathTemplate(rawPath) : null
    const action = attrs.apiAction ? String(attrs.apiAction).trim() : null
    const explicitSystemId = attrs.systemId ? String(attrs.systemId).trim() : null
    const hostSystemId = attrs.apiHost ? classifySystemFromHost(String(attrs.apiHost)) : null

    const systemConflict = Boolean(explicitSystemId && hostSystemId && explicitSystemId !== hostSystemId)
    const resolvedSystemId = explicitSystemId ?? hostSystemId

    let candidates = []
    if (!systemConflict && method && pathTemplate) {
      candidates = httpNodes.filter(n => {
        if (resolvedSystemId && n.systemId !== resolvedSystemId) return false
        if (n.httpMethod !== method) return false
        if (n.pathTemplate !== pathTemplate && n.pathTemplate !== rawPath) return false
        if (action && (n.action ?? null) !== action) return false
        if (!action && n.action) return false
        return true
      })
    }

    let bindingStatus = 'unmapped'
    if (candidates.length > 1) {
      bindingStatus = 'ambiguous'
    } else if (candidates.length === 1 && resolvedSystemId) {
      bindingStatus = 'mapped'
    } else {
      bindingStatus = 'unmapped'
    }

    const baseMinMs = run.minMs
    const offsetStartMs = startMs > 0 && baseMinMs > 0 ? Math.max(0, startMs - baseMinMs) : 0
    const offsetEndMs =
      durationMs !== null
        ? offsetStartMs + durationMs
        : endMs > startMs && startMs > 0 && baseMinMs > 0
          ? Math.max(offsetStartMs, endMs - baseMinMs)
          : offsetStartMs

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
      crossScopeEventIdConflicts,
      visitEventCount: visits.length,
      orphanSpanCount,
      mappedCount: bindings.filter(b => b.bindingStatus === 'mapped').length,
      ambiguousCount: bindings.filter(b => b.bindingStatus === 'ambiguous').length,
      unmappedCount: bindings.filter(b => b.bindingStatus === 'unmapped').length,
    },
    visits,
    runs: [...runsMap.values()].map(r => ({
      scopeRunKey: r.scopeRunKey,
      workflowId: r.workflowId,
      eventCount: r.eventCount,
      durationSpanMs: r.maxMs >= r.minMs ? r.maxMs - r.minMs : 0,
      incomplete: !r.hasStartEvent,
    })),
    bindings,
  }
}

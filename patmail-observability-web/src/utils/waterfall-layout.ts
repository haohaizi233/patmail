import type { SpanRecord, WaterfallLayoutResult, WaterfallNode } from '../models/diagnostics'

/**
 * Pure waterfall layout engine (Phase 12.1).
 * Handles:
 * - Parent-child span trees
 * - Concurrent / overlapping spans (never serialized artificially)
 * - Out-of-order events
 * - Missing parent spans (orphan promoted to root with flag)
 * - Missing end / in-progress spans (explicit flag, never fabricated duration)
 * - Zero-duration point events (rendered as markers, never faked as wide bars)
 * - Duplicate event_id deduplication
 * - Retries & WAL recovery events
 * - Clock skew detection (relative offsets < 0 clamped safely with warning flag)
 */

interface InternalEntry {
  raw: SpanRecord
  startMs: number
  durationMs: number | null
  hasExplicitDuration: boolean
  isPointEvent: boolean
  isMissingEnd: boolean
  isRetry: boolean
  isWalEvent: boolean
  isError: boolean
  duplicateCount: number
}

function parseMs(iso: string): number {
  const ts = Date.parse(iso)
  return Number.isFinite(ts) ? ts : 0
}

function isErrorRecord(s: SpanRecord): boolean {
  return (
    s.outcome_status === 'failed' ||
    s.severity === 'error' ||
    s.severity === 'critical' ||
    s.event_type.endsWith('.failed') ||
    s.event_type.endsWith('.timeout') ||
    Boolean(s.error_code)
  )
}

function isWalRecord(s: SpanRecord): boolean {
  return s.event_type.startsWith('wal.') || s.event_type.startsWith('recovery.')
}

function isRetryRecord(s: SpanRecord): boolean {
  return s.event_type === 'step.retried' || s.event_type.includes('retry')
}

function isNetworkRecord(s: SpanRecord): boolean {
  return (
    s.event_type.startsWith('api.request.') ||
    s.event_type.startsWith('agent.request.') ||
    s.event_type.startsWith('download.')
  )
}

function parseAttributesJson(raw?: string | null): Record<string, unknown> | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function asCleanStr(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function asCleanInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value)
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim())
  return null
}

function extractNetworkMeta(s: SpanRecord, attrs: Record<string, unknown> | null) {
  const apiHost = asCleanStr(s.api_host) ?? asCleanStr(attrs?.apiHost) ?? asCleanStr(attrs?.provider)
  const apiPath = asCleanStr(s.api_path) ?? asCleanStr(attrs?.apiPath)
  const apiAction =
    asCleanStr(s.api_action) ??
    asCleanStr(attrs?.apiAction) ??
    asCleanStr(attrs?.messageType) ??
    asCleanStr(attrs?.action) ??
    asCleanStr(attrs?.model)
  const httpMethod = asCleanStr(s.http_method) ?? asCleanStr(attrs?.httpMethod)
  const httpStatus = asCleanInt(s.http_status) ?? asCleanInt(attrs?.httpStatus)
  const transport =
    asCleanStr(s.transport) ??
    asCleanStr(attrs?.transport) ??
    (attrs?.module === 'full-page-bridge' ? 'extension-bridge' : null)
  return { apiHost, apiPath, apiAction, httpMethod, httpStatus, transport }
}

function formatNodeLabel(s: SpanRecord, net: ReturnType<typeof extractNetworkMeta>): string {
  if (s.step_id) return s.step_id
  if (isNetworkRecord(s)) {
    const pathPart = net.apiPath || (net.apiAction ? `/${net.apiAction}` : '')
    if (pathPart) {
      const m = net.httpMethod ? `${net.httpMethod} ` : ''
      const act = net.apiAction && net.apiAction !== pathPart.replace(/^\/bridge\//, '') ? ` · ${net.apiAction}` : ''
      const st = net.httpStatus !== null ? ` [${net.httpStatus}]` : ''
      return `${m}${pathPart}${act}${st}`
    }
    if (net.apiHost) return `${net.apiHost}${net.apiAction ? ` · ${net.apiAction}` : ''}`
  }
  return s.capability_id || s.event_type
}

export function buildWaterfallLayout(records: readonly SpanRecord[]): WaterfallLayoutResult {
  if (!records.length) {
    return {
      nodes: [],
      totalDurationMs: 0,
      originMs: 0,
      hasClockSkew: false,
      duplicateEventsDropped: 0,
      missingParentCount: 0,
      missingEndCount: 0,
      pointEventCount: 0,
      firstFailureKey: null,
      slowestKey: null,
      mode: 'empty',
    }
  }

  // 1. Deduplicate by event_id while keeping duplicate counts transparent.
  const startedSpanIds = new Set<string>()
  for (const raw of records) {
    if (raw.span_id && raw.event_type.endsWith('.started')) {
      startedSpanIds.add(raw.span_id)
    }
  }

  const seen = new Map<string, InternalEntry>()
  let duplicateEventsDropped = 0

  for (const raw of records) {
    const existing = seen.get(raw.event_id)
    if (existing) {
      existing.duplicateCount += 1
      duplicateEventsDropped += 1
      continue
    }
    const occurredMs = parseMs(raw.occurred_at)
    const attrs = parseAttributesJson(raw.attributes_json)
    const hasExplicitDuration =
      raw.duration_ms !== null &&
      raw.duration_ms !== undefined &&
      Number.isFinite(raw.duration_ms) &&
      raw.duration_ms >= 0
    const durationNum = hasExplicitDuration ? Number(raw.duration_ms) : null

    // CR-09: Reconstruct true request start timestamp without mutating occurred_at.
    // Never subtract duration if an explicit started event exists for the same spanId.
    let startMs = occurredMs
    const explicitStart =
      typeof attrs?.requestStartedAtMs === 'number' &&
      Number.isFinite(attrs.requestStartedAtMs) &&
      attrs.requestStartedAtMs > 0
        ? attrs.requestStartedAtMs
        : null
    if (explicitStart !== null) {
      startMs = explicitStart
    } else if (
      isNetworkRecord(raw) &&
      !raw.event_type.endsWith('.started') &&
      durationNum !== null &&
      occurredMs > 0 &&
      attrs?.timestampBasis !== 'started' &&
      !(raw.span_id && startedSpanIds.has(raw.span_id))
    ) {
      startMs = Math.max(0, occurredMs - durationNum)
    }

    const isStartedOnly = raw.event_type.endsWith('.started') && !hasExplicitDuration
    const isPointEvent = !hasExplicitDuration && !isStartedOnly
    seen.set(raw.event_id, {
      raw,
      startMs,
      durationMs: durationNum,
      hasExplicitDuration,
      isPointEvent,
      isMissingEnd: isStartedOnly,
      isRetry: isRetryRecord(raw),
      isWalEvent: isWalRecord(raw),
      isError: isErrorRecord(raw),
      duplicateCount: 0,
    })
  }

  const entries = Array.from(seen.values()).sort((a, b) => {
    if (a.startMs !== b.startMs) return a.startMs - b.startMs
    return a.raw.event_id.localeCompare(b.raw.event_id)
  })

  // Detect whether any genuine spans exist
  const hasAnySpanId = entries.some(e => Boolean(e.raw.span_id))
  const mode: 'spans' | 'events_only' = hasAnySpanId ? 'spans' : 'events_only'

  // Determine run origin timestamp (prefer workflow.started if present, else earliest valid timestamp)
  const validStarts = entries.map(e => e.startMs).filter(t => t > 0)
  const minValidMs = validStarts.length ? Math.min(...validStarts) : 0
  const workflowStartEntry = entries.find(e => e.raw.event_type === 'workflow.started' && e.startMs > 0)
  const originMs = workflowStartEntry ? workflowStartEntry.startMs : minValidMs

  // Build span_id -> entry lookup (first occurrence wins if multiple events share a span_id)
  const bySpanId = new Map<string, InternalEntry>()
  for (const entry of entries) {
    if (entry.raw.span_id && !bySpanId.has(entry.raw.span_id)) {
      bySpanId.set(entry.raw.span_id, entry)
    }
  }

  // Build parent -> children map
  const childrenMap = new Map<string, InternalEntry[]>()
  const roots: InternalEntry[] = []
  const missingParentSet = new Set<string>()

  for (const entry of entries) {
    const parentId = entry.raw.parent_span_id
    if (parentId && parentId !== entry.raw.span_id) {
      const parentEntry = bySpanId.get(parentId)
      if (parentEntry) {
        const list = childrenMap.get(parentEntry.raw.event_id) ?? []
        list.push(entry)
        childrenMap.set(parentEntry.raw.event_id, list)
        continue
      }
      missingParentSet.add(entry.raw.event_id)
    }
    roots.push(entry)
  }

  // Compute global time span (strictly from real timestamps & real durations)
  let hasClockSkew = false
  let maxEndOffsetMs = 0
  for (const entry of entries) {
    const rawOffset = entry.startMs > 0 ? entry.startMs - originMs : 0
    if (rawOffset < 0) {
      hasClockSkew = true
    }
    const clampedStart = Math.max(0, rawOffset)
    const endOffset = clampedStart + (entry.durationMs ?? 0)
    if (endOffset > maxEndOffsetMs) maxEndOffsetMs = endOffset
  }
  const totalDurationMs = Math.max(maxEndOffsetMs, 1)

  // Depth-first traversal preserving start-time order among siblings
  const orderedNodes: Array<{ entry: InternalEntry; depth: number; childrenCount: number }> = []
  const visited = new Set<string>()

  const visit = (entry: InternalEntry, depth: number): void => {
    if (visited.has(entry.raw.event_id)) return
    visited.add(entry.raw.event_id)
    const children = (childrenMap.get(entry.raw.event_id) ?? []).sort((a, b) => a.startMs - b.startMs)
    orderedNodes.push({ entry, depth, childrenCount: children.length })
    for (const child of children) {
      visit(child, depth + 1)
    }
  }

  for (const root of roots) {
    visit(root, 0)
  }
  // Cycle safety: append any unvisited nodes at root depth
  for (const entry of entries) {
    if (!visited.has(entry.raw.event_id)) {
      visit(entry, 0)
    }
  }

  let firstFailureKey: string | null = null
  let slowestKey: string | null = null
  let slowestDuration = -1
  let missingEndCount = 0
  let pointEventCount = 0

  const nodes: WaterfallNode[] = orderedNodes.map(({ entry, depth, childrenCount }) => {
    const rawOffset = entry.startMs > 0 ? entry.startMs - originMs : 0
    const isClockSkewed = rawOffset < 0
    const startOffset = Math.max(0, rawOffset)
    const dur = entry.durationMs
    const endOffset = startOffset + (dur ?? 0)

    const startPct = Math.min(99, (startOffset / totalDurationMs) * 100)
    const widthPct =
      dur !== null && dur > 0 ? Math.min(100 - startPct, Math.max(0.8, (dur / totalDurationMs) * 100)) : 0

    if (entry.isMissingEnd) missingEndCount += 1
    if (entry.isPointEvent) pointEventCount += 1
    if (entry.isError && firstFailureKey === null) firstFailureKey = entry.raw.event_id
    if (dur !== null && dur > slowestDuration) {
      slowestDuration = dur
      slowestKey = entry.raw.event_id
    }

    const parsedAttrs = parseAttributesJson(entry.raw.attributes_json)
    const net = extractNetworkMeta(entry.raw, parsedAttrs)
    const label = formatNodeLabel(entry.raw, net)

    return {
      key: entry.raw.event_id,
      eventId: entry.raw.event_id,
      spanId: entry.raw.span_id,
      parentSpanId: entry.raw.parent_span_id,
      label,
      eventType: entry.raw.event_type,
      capabilityId: entry.raw.capability_id,
      outcomeStatus: entry.raw.outcome_status,
      severity: entry.raw.severity,
      errorCode: entry.raw.error_code,
      errorCategory: entry.raw.error_category ?? null,
      sideEffectState: entry.raw.side_effect_state,
      depth,
      startMs: startOffset,
      durationMs: dur,
      endMs: endOffset,
      startPct,
      widthPct,
      isPointEvent: entry.isPointEvent,
      isMissingEnd: entry.isMissingEnd,
      isMissingParent: missingParentSet.has(entry.raw.event_id),
      isRetry: entry.isRetry,
      isWalEvent: entry.isWalEvent,
      isError: entry.isError,
      isNetworkEvent: isNetworkRecord(entry.raw),
      isClockSkewed,
      duplicateCount: entry.duplicateCount,
      occurredAt: entry.raw.occurred_at,
      childrenCount,
      hasChildren: childrenCount > 0,
      httpMethod: net.httpMethod,
      httpStatus: net.httpStatus,
      apiHost: net.apiHost,
      apiPath: net.apiPath,
      apiAction: net.apiAction,
      transport: net.transport,
      parsedAttributes: parsedAttrs,
      raw: entry.raw,
    }
  })

  return {
    nodes,
    totalDurationMs: maxEndOffsetMs,
    originMs,
    hasClockSkew,
    duplicateEventsDropped,
    missingParentCount: missingParentSet.size,
    missingEndCount,
    pointEventCount,
    firstFailureKey,
    slowestKey,
    mode,
  }
}

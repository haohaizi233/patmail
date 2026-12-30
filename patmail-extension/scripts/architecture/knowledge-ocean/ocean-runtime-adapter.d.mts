import type { KnowledgeOceanSnapshot } from './ocean-graph-builder.mjs'

export interface Phase13TelemetryEventInput {
  eventId: string
  organizationId?: string
  installationId?: string
  accountAlias?: string
  eventType: string
  occurredAt: string
  workflow?: { workflowId?: string; runId?: string }
  trace?: { traceId?: string; spanId?: string; parentSpanId?: string }
  outcome?: { status?: string; durationMs?: number }
  attributes?: Record<string, unknown>
}

export interface RuntimeOverlayBinding {
  scopeRunKey: string
  eventIdHash: string
  spanId: string | null
  parentSpanId: string | null
  isOrphan: boolean
  bindingStatus: 'mapped' | 'ambiguous' | 'unmapped'
  targetNodeId: string | null
  candidateNodeIds: string[]
  outcomeStatus: string
  transport: string | null
  offsetStartMs: number
  offsetEndMs: number
  durationMs: number | null
}

export interface RuntimeOverlayResult {
  schemaVersion: number
  staticGraphDigest: string
  timeRange: { from: string | null; to: string | null }
  sampled: boolean
  truncated: boolean
  accessState: string
  coverage: {
    inputEvents: number
    dedupedEvents: number
    duplicateEventsDropped: number
    crossScopeEventIdConflicts: number
    visitEventCount: number
    orphanSpanCount: number
    mappedCount: number
    ambiguousCount: number
    unmappedCount: number
  }
  visits: Array<{
    scopeVisitKey: string
    workflowId: string
    occurredAt: string
  }>
  runs: Array<{
    scopeRunKey: string
    workflowId: string
    eventCount: number
    durationSpanMs: number
    incomplete: boolean
  }>
  bindings: RuntimeOverlayBinding[]
}

export function buildRuntimeOverlay(
  staticSnapshot: KnowledgeOceanSnapshot,
  events: readonly Phase13TelemetryEventInput[],
  options?: {
    timeRange?: { from: string | null; to: string | null }
    sampled?: boolean
    truncated?: boolean
    accessState?: string
  },
): RuntimeOverlayResult

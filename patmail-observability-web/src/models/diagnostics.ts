export interface SpanRecord {
  event_id: string
  event_type: string
  severity: string
  occurred_at: string
  span_id: string | null
  parent_span_id: string | null
  step_id: string | null
  capability_id: string | null
  outcome_status: string | null
  duration_ms: number | null
  error_code: string | null
  error_category?: string | null
  side_effect_state: string | null
  attributes_json?: string | null
}

export interface WaterfallNode {
  key: string
  eventId: string
  spanId: string | null
  parentSpanId: string | null
  label: string
  eventType: string
  capabilityId: string | null
  outcomeStatus: string | null
  severity: string
  errorCode: string | null
  errorCategory: string | null
  sideEffectState: string | null
  depth: number
  startMs: number
  durationMs: number | null
  endMs: number
  startPct: number
  widthPct: number
  isPointEvent: boolean
  isMissingEnd: boolean
  isMissingParent: boolean
  isRetry: boolean
  isWalEvent: boolean
  isError: boolean
  isClockSkewed: boolean
  duplicateCount: number
  occurredAt: string
  childrenCount: number
  hasChildren: boolean
  raw: SpanRecord
}

export interface WaterfallLayoutResult {
  nodes: WaterfallNode[]
  totalDurationMs: number
  originMs: number
  hasClockSkew: boolean
  duplicateEventsDropped: number
  missingParentCount: number
  missingEndCount: number
  pointEventCount: number
  firstFailureKey: string | null
  slowestKey: string | null
  mode: 'spans' | 'events_only' | 'empty'
}

export interface DiagnosticSummary {
  failedStep: string | null
  errorCategory: string
  errorCode: string
  componentId: string | null
  recoverable: boolean
  retryCount: number
  durationMs: number | null
  extensionVersion: string | null
  guidanceTitle: string
  guidanceSteps: string[]
  isUnknown: boolean
}

export interface InstallationDetailResponse {
  installation: {
    installation_id: string
    department_id: string | null
    extension_version: string
    desktop_version: string | null
    browser_major_version: number | null
    compatibility_target: string | null
    last_received_at: string | null
    last_sync_at: string | null
    last_sync_error: string | null
    credential_revoked: number
    estimated_queue_size: number | null
    healthStatus: string
    created_at: string | null
  }
  queueEvidenceNote: string
  policyState: {
    appliedRevision: number | null
    targetRevision: number | null
    state: string
    lastCheckedAt: string | null
    lastAppliedAt: string | null
    lastError: string | null
  }
  recentBatches: Array<{
    batch_id: string
    event_count: number
    accepted_count: number
    duplicate_count: number
    rejected_count: number
    received_at: string
    sync_trigger?: string | null
    queue_remaining?: number | null
  }>
  executionTrend: Array<{ bucket: string; label: string; runCount: number; failedCount: number }>
  recentRuns: Array<{
    run_id: string
    workflow_id: string
    status: string
    started_at: string
    duration_ms: number | null
    error_count: number
  }>
}

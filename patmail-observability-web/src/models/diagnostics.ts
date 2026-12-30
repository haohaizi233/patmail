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
  api_host?: string | null
  api_path?: string | null
  api_action?: string | null
  http_method?: string | null
  http_status?: number | null
  transport?: string | null
}

export interface NetworkApiWorkflowRef {
  workflowId: string
  count: number
  errorCount: number
}

export interface NetworkApiSampleRun {
  installationId: string
  runId: string
  workflowId: string | null
  occurredAt: string
}

export interface NetworkApiEndpointItem {
  endpointKey: string
  apiHost: string
  httpMethod: string
  apiPath: string
  apiAction: string | null
  transport: string
  requestKind: string | null
  workflows: NetworkApiWorkflowRef[]
  primaryWorkflowId: string
  totalCount: number
  successCount: number
  failedCount: number
  cancelledCount?: number
  timeoutCount: number
  successRate: number | null
  errorRate: number | null
  avgDurationMs: number | null
  p50DurationMs: number | null
  p95DurationMs: number | null
  maxDurationMs: number | null
  statusCodes: Record<string, number>
  lastSeenAt: string | null
  lastErrorCode: string | null
  lastErrorCategory: string | null
  sampleRun: NetworkApiSampleRun | null
}

export interface NetworkApisSummary {
  totalRequests: number
  sampledCount?: number
  completedCount?: number
  successCount: number
  failedCount: number
  cancelledCount?: number
  timeoutCount: number
  successRate: number | null
  errorRate: number | null
  isSampled?: boolean
  effectiveSampleRate?: number
  rateBasis?: 'sampled_events_only' | 'full_capture'
  uniqueHosts: number
  uniqueEndpoints: number
  uniqueWorkflows: number
  p50DurationMs: number | null
  p95DurationMs: number | null
  slowCount: number
  slowThresholdMs?: number
}

export interface NetworkApisFacets {
  hosts: Array<{ host: string; count: number; errorCount: number }>
  transports: Array<{ transport: string; count: number }>
  workflows: Array<{ workflowId: string; count: number; errorCount: number }>
}

export interface NetworkApisResponse {
  organizationId: string
  reportTimezone: string
  generatedAt: string
  dataAsOf: string | null
  effectiveFilter: Record<string, unknown>
  summary: NetworkApisSummary
  facets: NetworkApisFacets
  total: number
  limit: number
  offset: number
  truncated?: boolean
  backfillIncomplete?: boolean
  sampledRowCount?: number
  maxScanRows?: number
  items: NetworkApiEndpointItem[]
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
  isNetworkEvent: boolean
  isClockSkewed: boolean
  duplicateCount: number
  occurredAt: string
  childrenCount: number
  hasChildren: boolean
  httpMethod: string | null
  httpStatus: number | null
  apiHost: string | null
  apiPath: string | null
  apiAction: string | null
  transport: string | null
  parsedAttributes: Record<string, unknown> | null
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
    department_name?: string | null
    businessDepartmentId?: string | null
    businessDepartmentName?: string | null
    latestAccount?: {
      accountId: string
      displayAlias: string
      sourceSystemId: string | null
      businessDepartmentId: string | null
      businessDepartmentName: string | null
      lastObservedAt: string | null
    } | null
    associatedAccounts?: Array<{
      accountId: string
      displayAlias: string
      sourceSystemId: string | null
      businessDepartmentId: string | null
      businessDepartmentName: string | null
      lastObservedAt: string | null
    }>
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
    root_trigger?: string | null
    policy_revision?: number | null
    queue_remaining?: number | null
    sync_session_id?: string | null
    cohort_high_water_seq?: number | null
  }>
  recentSyncSessions?: Array<{
    sync_session_id: string
    policy_revision: number | null
    trigger: string
    root_trigger: string | null
    window_start: string | null
    window_end: string | null
    window_timezone: string | null
    cohort_high_water_seq: number | null
    cohort_pending_count: number | null
    pending_count: number | null
    queue_snapshot_stage: string
    queue_snapshot_at: string | null
    queue_state: string
    result: string
    received_at: string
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

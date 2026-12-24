export interface OverviewMetrics {
  organizationId: string
  totalRuns: number
  activeUsers: number
  verifiedItems: number
  failedItems: number
  unknownItems: number
  confirmedSuccessRate: number | null
  estimatedSavedHours: number | null
  totalInstallations: number
  unsyncedInstallations: number
  lastDataSyncedAt: string | null
}

export interface WorkflowMetric {
  workflowId: string
  categoryId: string
  runCount: number
  activeUsers: number
  verifiedItems: number
  failedItems: number
  unknownItems: number
  confirmedSuccessRate: number | null
  avgDurationMs: number
  p50DurationMs: number
  p95DurationMs: number
  errorCount: number
}

export interface WorkflowRunItem {
  run_id: string
  workflow_id: string
  extension_version: string | null
  status: string
  started_at: string
  duration_ms: number | null
  item_verified: number
  item_failed: number
  item_unknown: number
  error_count: number
  has_wal_pending: number
  data_complete: number
}

export interface SpanItem {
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
  side_effect_state: string | null
}

export interface ErrorItem {
  fingerprint: string
  workflow_id: string
  error_category: string
  error_code: string
  component_id: string
  status: string
  occurrence_count: number
  first_seen_at: string
  last_seen_at: string
  primary_version: string | null
  sample_run_id: string | null
  recoverable: number
}

export interface InstallationItem {
  installation_id: string
  extension_version: string
  desktop_version: string | null
  browser_major_version: number | null
  compatibility_target: string | null
  last_received_at: string | null
  last_sync_at: string | null
  last_sync_error: string | null
  healthStatus: string
}

export interface RegressionItem {
  extensionVersion: string
  sampleSize: number
  sufficientSample: boolean
  failedRunRate: number
  p50DurationMs: number
  p95DurationMs: number
  walPendingCount: number
}

export interface BaselineItem {
  baseline_id: string
  workflow_id: string
  business_unit: string
  baseline_seconds_per_unit: number
  hourly_cost_cny: number | null
  sample_size: number
  confidence_level: string
  review_status: string
  effective_from: string
}

export interface AuthConfig {
  orgId: string
  role: string
  adminKey: string
}

export function buildHeaders(auth: AuthConfig): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-org-id': auth.orgId,
    'x-role': auth.role,
  }
  if (auth.adminKey) headers['x-admin-key'] = auth.adminKey
  return headers
}

export async function apiGet<T>(path: string, auth: AuthConfig, signal?: AbortSignal): Promise<T> {
  const resp = await fetch(path, { headers: buildHeaders(auth), signal })
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status}`)
  }
  return (await resp.json()) as T
}

export async function apiPatch<T>(path: string, body: unknown, auth: AuthConfig): Promise<T> {
  const resp = await fetch(path, {
    method: 'PATCH',
    headers: buildHeaders(auth),
    body: JSON.stringify(body),
  })
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status}`)
  }
  return (await resp.json()) as T
}

export interface VolumeByUnitItem {
  businessUnit: string
  measurementVersion: number
  workflowId: string
  metricId: string
  verified: number
  failed: number
  pending: number
  skipped: number
  detected: number
  processed: number
  unknown: number
  failureAttempts: number
}

export interface ReconciliationReport {
  organizationId: string
  reportTimezone?: string
  effectiveFilter?: Record<string, unknown>
  batchScopeSupported?: boolean
  batchConservationConsistent?: boolean
  receivedEvents: number
  receivedBatchEvents?: number
  acceptedBatchEvents?: number
  occurredUniqueEvents?: number
  crossDayBackfillEvents?: number
  uniqueEvents: number
  duplicateEvents: number
  rejectedEvents: number
  rejectionBreakdown?: Array<{
    reasonCode: string
    permanent: boolean
    extensionVersion?: string | null
    workflowId?: string | null
    count: number
  }>
  unattributedHistoricalRejections?: number
  runCount: number
  integrityCheckRunCount?: number
  operationCount: number
  verifiedCount: number
  pendingCount: number
  failedCount: number
  skippedCount: number
  unknownCount: number
  missingTerminalRuns: number
  missingBusinessUnitEvents: number
  incompatibleMeasurementVersions: number
  projectionDriftCount: number
  volumeByUnit: VolumeByUnitItem[]
  consistent: boolean
  status?: string
  diagnostics?: Array<{ code: string; severity: string; message: string; context?: Record<string, unknown> }>
  windowSyncEvidence?: {
    scheduledBusinessUploadVerified?: boolean
    scheduledEmptyVerified?: boolean
    receiptVerificationLabelZh?: string | null
    receiptVerificationReason?: string | null
    closureKind?: string | null
    matchedSessionId?: string | null
    provableBatchEventBound?: number | null
  }
}

export interface OverviewMetrics {
  organizationId: string
  reportTimezone?: string
  pageVisitCount?: number
  workflowStartCount?: number
  finishedRunCount?: number
  workflowCompletedCount?: number
  workflowFailedCount?: number
  workflowCancelledCount?: number
  workflowBlockedCount?: number
  workflowInterruptedCount?: number
  workflowPartialCount?: number
  noOpRunCount?: number
  unknownOutcomeRunCount?: number
  identityMode?: 'pseudonymous_user' | 'terminal_only'
  totalRuns: number
  activeUsers: number
  activeTerminals?: number
  confirmedOperationCount?: number
  measurementFactCount?: number
  unclassifiedEventCount?: number
  incompleteContractEventCount?: number
  unavailableContractEventCount?: number
  /** @deprecated Mixed-unit legacy scalar; do not render as a combined business volume total. */
  verifiedItems: number
  /** @deprecated Mixed-unit legacy scalar. */
  failedItems: number
  /** @deprecated Mixed-unit legacy scalar. */
  unknownItems: number
  pendingItems?: number
  skippedItems?: number
  detectedItems?: number
  confirmedSuccessRate: number | null
  verificationCoverageRate?: number | null
  volumeByWorkflow?: Record<string, { verified: number; failed: number; unknown: number }>
  volumeByUnit?: VolumeByUnitItem[]
  automationWallClockHours?: number
  baselineWorkloadHours: number | null
  humanInterventionHours?: number | null
  estimatedNetLaborSavedHours?: number | null
  estimatedSavedHours: number | null
  totalInstallations: number
  syncedInstallations?: number
  unsyncedInstallations: number
  lastDataSyncedAt: string | null
  catalogSnapshotConsistent?: boolean
  catalogRecoveryPending?: boolean
  catalogHealth?: {
    activeCatalogVersion?: string | null
    activeCatalogDigest?: string | null
    databaseRevision?: number
    runtimeRevision?: number
    snapshotConsistent?: boolean
    recoveryPending?: boolean
    lastReloadErrorCode?: string | null
  }
}

export interface WorkflowMetric {
  workflowId: string
  categoryId: string
  runCount: number
  activeUsers: number
  /** @deprecated Mixed-unit legacy scalar; prefer volumeByUnit. */
  verifiedItems: number
  /** @deprecated Mixed-unit legacy scalar; prefer volumeByUnit. */
  failedItems: number
  /** @deprecated Mixed-unit legacy scalar; prefer volumeByUnit. */
  unknownItems: number
  volumeByUnit?: VolumeByUnitItem[]
  confirmedSuccessRate: number | null
  avgDurationMs: number
  p50DurationMs: number
  p95DurationMs: number
  errorCount: number
}

export interface DepartmentMetric {
  departmentId: string
  runCount: number
  activeUsers: number
  workflowCount: number
  /** @deprecated Mixed-unit legacy scalar; prefer volumeByUnit. */
  verifiedItems: number
  /** @deprecated Mixed-unit legacy scalar; prefer volumeByUnit. */
  failedItems: number
  volumeByUnit?: VolumeByUnitItem[]
  confirmedSuccessRate: number | null
}

export interface WorkflowRunItem {
  installation_id?: string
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
  completeness_status?: string
  run_group?: string
  account_id?: string | null
  account_state?: string | null
  account_display_alias?: string | null
  business_department_id?: string | null
  business_department_name?: string | null
  department_state?: string | null
  installation_account_id?: string | null
  installation_account_alias?: string | null
  installation_department_id?: string | null
  installation_department_name?: string | null
  identity_attribution_source?: 'run' | 'installation_fallback' | 'none'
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
  eventCount?: number
  affectedRunCount?: number
  attributionEvidence?: string
  sampleRuns?: Array<{
    installationId: string
    runId: string
    workflowId: string
    occurredAt: string
  }>
}

export interface InstallationAssociatedAccount {
  accountId: string
  displayAlias: string
  sourceSystemId: string | null
  businessDepartmentId: string | null
  businessDepartmentName: string | null
  lastObservedAt: string | null
}

export interface InstallationItem {
  installation_id: string
  device_alias?: string | null
  department_id?: string | null
  department_name?: string | null
  latestAccount?: InstallationAssociatedAccount | null
  associatedAccounts?: InstallationAssociatedAccount[]
  businessDepartmentId?: string | null
  businessDepartmentName?: string | null
  extension_version: string
  desktop_version: string | null
  browser_major_version: number | null
  compatibility_target: string | null
  last_received_at: string | null
  last_sync_at: string | null
  last_sync_error: string | null
  last_activity_state?: string | null
  last_activity_reported_at?: string | null
  last_sync_state?: string | null
  last_poll_at?: string | null
  last_pending_count?: number | null
  last_pending_sampled_at?: string | null
  remote_sync_protocol_version?: number | null
  activeRemoteCommand?: {
    commandId: string
    status: string
    statusLabelZh: string
    waitReason: string | null
    updatedAt: string
  } | null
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
  effective_until: string | null
}

export interface SessionAuth {
  token: string
  userId: string
  organizationId: string
  roles: string[]
  departmentIds: string[]
  permissions?: string[]
  oceanPermissions?: string[]
}

export function buildHeaders(token: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  }
  if (token) headers.Authorization = `Bearer ${token}`
  return headers
}

export async function apiLogin(username: string, password: string): Promise<SessionAuth> {
  const resp = await fetch('/api/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  if (!resp.ok) throw new Error(`登录失败（HTTP ${resp.status}）`)
  return (await resp.json()) as SessionAuth
}

export async function apiLogout(token: string): Promise<void> {
  if (!token) return
  try {
    await fetch('/api/v1/auth/logout', {
      method: 'POST',
      headers: buildHeaders(token),
    })
  } catch {
    /* ignore logout network errors */
  }
}

function emitReqEvent(name: 'patmail:req-start' | 'patmail:req-end'): void {
  if (typeof globalThis.window !== 'undefined') {
    globalThis.window.dispatchEvent(new CustomEvent(name))
  }
}

export async function apiGet<T>(path: string, token: string, signal?: AbortSignal): Promise<T> {
  emitReqEvent('patmail:req-start')
  try {
    const resp = await fetch(path, { headers: buildHeaders(token), signal })
    if (!resp.ok) {
      if (resp.status === 401 && token && typeof globalThis.window !== 'undefined') {
        globalThis.window.dispatchEvent(new CustomEvent('patmail:unauthorized'))
      }
      throw new Error(`HTTP ${resp.status}`)
    }
    return (await resp.json()) as T
  } finally {
    emitReqEvent('patmail:req-end')
  }
}

export async function apiPost<T>(path: string, body: unknown, token: string): Promise<T> {
  emitReqEvent('patmail:req-start')
  try {
    const resp = await fetch(path, {
      method: 'POST',
      headers: buildHeaders(token),
      body: JSON.stringify(body),
    })
    if (!resp.ok) {
      if (resp.status === 401 && token && typeof globalThis.window !== 'undefined') {
        globalThis.window.dispatchEvent(new CustomEvent('patmail:unauthorized'))
      }
      throw new Error(`HTTP ${resp.status}`)
    }
    return (await resp.json()) as T
  } finally {
    emitReqEvent('patmail:req-end')
  }
}

export async function apiPatch<T>(path: string, body: unknown, token: string): Promise<T> {
  emitReqEvent('patmail:req-start')
  try {
    const resp = await fetch(path, {
      method: 'PATCH',
      headers: buildHeaders(token),
      body: JSON.stringify(body),
    })
    if (!resp.ok) {
      if (resp.status === 401 && token && typeof globalThis.window !== 'undefined') {
        globalThis.window.dispatchEvent(new CustomEvent('patmail:unauthorized'))
      }
      throw new Error(`HTTP ${resp.status}`)
    }
    return (await resp.json()) as T
  } finally {
    emitReqEvent('patmail:req-end')
  }
}

export interface WorkflowCatalogEntry {
  workflow_id: string
  measurement_version: number
  display_name: string
  category_id: string
  measurement_profile: string
  business_unit: string
  business_unit_label: string
  operation_type: string
  source: string
  status: string
  catalog_revision: string
  last_seen_at: string
}

export interface PolicyVersionItem {
  policy_id: string
  revision: number
  status: string
  etag: string
  created_by: string
  created_at: string
  published_at: string | null
  notes: string | null
  policy: Record<string, unknown>
}

export interface PolicyRolloutItem {
  installation_id: string
  department_id?: string | null
  extension_version: string
  last_received_at: string | null
  applied_revision: number
  target_revision: number
  state: string
  policyApplicationState?: string
  connectivityState?: string
  last_checked_at: string | null
  last_applied_at: string | null
  last_error: string | null
}

export interface DiagnosticSessionItem {
  session_id: string
  installation_id: string
  workflow_id: string
  status: string
  started_at: string
  expires_at: string
  created_by: string
  config: Record<string, boolean>
}

const dynamicWorkflowNames = new Map<string, string>()
const dynamicUnitLabels = new Map<string, string>()

export function setDynamicWorkflowCatalog(entries: readonly WorkflowCatalogEntry[]): void {
  dynamicWorkflowNames.clear()
  dynamicUnitLabels.clear()
  for (const entry of entries) {
    if (entry.workflow_id && entry.display_name) {
      dynamicWorkflowNames.set(entry.workflow_id, entry.display_name)
    }
    if (entry.business_unit && entry.business_unit_label) {
      dynamicUnitLabels.set(entry.business_unit, entry.business_unit_label)
    }
  }
}

export function workflowLabel(id: string): string {
  return dynamicWorkflowNames.get(id) ?? id
}

export function unitLabel(unit: string): string {
  return dynamicUnitLabels.get(unit) ?? unit
}

export function formatSavedHoursDisplay(hours: number | null | undefined): string {
  if (hours === null || hours === undefined) return '暂未配置人工处理基线'
  return `${hours} h`
}

export type CatalogLoadStatus = 'idle' | 'loading' | 'loaded' | 'empty' | 'forbidden' | 'error'

let cachedCatalogItems: WorkflowCatalogEntry[] = []
let catalogSeq = 0
let inflightCatalog: Promise<WorkflowCatalogEntry[]> | null = null
let inflightCatalogToken = ''

export function clearCatalogCache(): void {
  cachedCatalogItems = []
  inflightCatalog = null
  inflightCatalogToken = ''
  catalogSeq += 1
  dynamicWorkflowNames.clear()
  dynamicUnitLabels.clear()
}

export function getCachedWorkflowCatalog(): WorkflowCatalogEntry[] {
  return [...cachedCatalogItems]
}

export function dedupeWorkflowCatalog(items: readonly WorkflowCatalogEntry[]): WorkflowCatalogEntry[] {
  const byId = new Map<string, WorkflowCatalogEntry>()
  for (const item of items) {
    const id = String(item.workflow_id || (item as { workflowId?: string }).workflowId || '').trim()
    if (!id) {
      continue
    }
    const prev = byId.get(id)
    if (!prev) {
      byId.set(id, item)
      continue
    }
    const prevVer = Number(prev.measurement_version ?? 0)
    const nextVer = Number(item.measurement_version ?? 0)
    if (
      nextVer > prevVer ||
      (nextVer === prevVer && String(item.last_seen_at ?? '') > String(prev.last_seen_at ?? ''))
    ) {
      byId.set(id, item)
    }
  }
  return [...byId.values()]
}

export async function fetchWorkflowCatalog(
  token: string,
  options: { force?: boolean; signal?: AbortSignal } = {},
): Promise<{ status: Exclude<CatalogLoadStatus, 'idle' | 'loading'>; items: WorkflowCatalogEntry[]; error?: string }> {
  if (!options.force && cachedCatalogItems.length > 0 && inflightCatalogToken === token) {
    return { status: 'loaded', items: [...cachedCatalogItems] }
  }
  if (!options.force && inflightCatalog && inflightCatalogToken === token) {
    try {
      const items = await inflightCatalog
      return { status: items.length > 0 ? 'loaded' : 'empty', items: [...items] }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'CATALOG_FETCH_FAILED'
      return { status: msg.includes('403') ? 'forbidden' : 'error', items: [...cachedCatalogItems], error: msg }
    }
  }
  // Increment sequence ONLY when starting a new physical network request so concurrent callers share the in-flight promise cleanly.
  const mySeq = ++catalogSeq
  inflightCatalogToken = token
  const req = apiGet<{ items: WorkflowCatalogEntry[] }>('/api/v1/catalog/workflows', token, options.signal).then(res => {
    if (!Array.isArray(res?.items)) {
      throw new Error('INVALID_CATALOG_RESPONSE')
    }
    return dedupeWorkflowCatalog(res.items)
  })
  inflightCatalog = req
  try {
    const items = await req
    if (mySeq !== catalogSeq) {
      return { status: cachedCatalogItems.length > 0 ? 'loaded' : 'empty', items: [...cachedCatalogItems] }
    }
    cachedCatalogItems = [...items]
    setDynamicWorkflowCatalog(cachedCatalogItems)
    return { status: items.length > 0 ? 'loaded' : 'empty', items: [...items] }
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'CATALOG_FETCH_FAILED'
    return { status: msg.includes('403') ? 'forbidden' : 'error', items: [...cachedCatalogItems], error: msg }
  } finally {
    if (inflightCatalog === req) inflightCatalog = null
  }
}

import type { NetworkApiEndpointItem } from './diagnostics'
import type { ComparisonDelta, DataQualityMeta, IdentityMode, VolumeByUnitItem } from './metrics'

export type Granularity = 'auto' | 'hour' | 'day' | 'week' | 'month'
export type ComparisonMode = 'none' | 'previous_period' | 'previous_month' | 'same_days_last_month'

export interface AttentionItem {
  ruleId: string
  severity: 'info' | 'warning' | 'critical'
  title: string
  detail: string
  evidence: string
  sampleSize: number
  comparisonRange?: string | null
  drilldown?: {
    path: string
    query?: Record<string, string>
  }
}

export interface AnalyticsOverviewResponse {
  organizationId: string
  reportTimezone: string
  metricDefinitionsVersion: string
  generatedAt: string
  dataAsOf: string | null
  effectiveFilter: Record<string, unknown>
  comparisonRange: { from: string; to: string; mode: ComparisonMode; partial?: boolean } | null
  identityMode: IdentityMode
  dataQuality: DataQualityMeta
  coverage: {
    catalogWorkflowCount: number
    activeWorkflowCount: number
    newWorkflowCount: number
    coverageRate: number | null
    measuredWorkflowCount: number
    baselinedWorkflowCount: number
  }
  current: {
    totalRuns: number
    pageVisitCount: number
    workflowCompletedCount: number
    workflowPartialCount: number
    workflowFailedCount: number
    workflowCancelledCount: number
    workflowBlockedCount: number
    workflowInterruptedCount: number
    noOpRunCount: number
    unknownOutcomeRunCount: number
    incompleteRunCount: number
    subWorkflowRunCount: number
    activeTerminals: number
    activeAccounts?: number
    activeUsers: number
    confirmedOperationCount: number
    measurementFactCount: number
    verifiedItems: number
    failedItems: number
    pendingItems: number
    skippedItems: number
    unknownItems: number
    automationWallClockHours: number
    baselineWorkloadHours: number | null
    humanInterventionHours: number | null
    estimatedNetLaborSavedHours: number | null
    estimatedSavedHours: number | null
    completedRate: number | null
    partialRate: number | null
    failedRate: number | null
    volumeByUnit: VolumeByUnitItem[]
  }
  deltas: {
    totalRuns: ComparisonDelta
    completedRate: ComparisonDelta
    failedRate: ComparisonDelta
    activeTerminals: ComparisonDelta
    activeAccounts?: ComparisonDelta
    activeUsers: ComparisonDelta
    activeWorkflows: ComparisonDelta
    baselineWorkloadHours: ComparisonDelta
  } | null
  attentionItems: AttentionItem[]
  sparkline?: Array<{ bucket: string; totalRuns: number | null }>
}

export interface TrendPoint {
  bucket: string
  label: string
  bucketStart?: string
  bucketEnd?: string
  drilldownFrom?: string
  drilldownTo?: string
  totalRuns: number | null
  completedRuns: number | null
  partialRuns: number | null
  failedRuns: number | null
  otherRuns: number | null
  activeTerminals: number | null
  activeAccounts?: number | null
  activeUsers: number | null
  automationDurationMs: number | null
  estimatedSavedHours: number | null
  isComplete: boolean
  isFuture: boolean
}

export interface AnalyticsTrendsResponse {
  organizationId: string
  reportTimezone: string
  granularity: Exclude<Granularity, 'auto'>
  timeAxis: 'occurred_at'
  uploadTimeAxis: 'received_at'
  generatedAt: string
  dataAsOf: string | null
  effectiveFilter: Record<string, unknown>
  comparisonRange: { from: string; to: string; mode: ComparisonMode } | null
  series: TrendPoint[]
  comparisonSeries: TrendPoint[]
  uploadSeries: Array<{ bucket: string; label: string; receivedEvents: number; batchCount: number }>
}

export interface ActivityHeatmapCell {
  weekday: number // 0=Monday .. 6=Sunday
  hour: number // 0..23
  count: number
}

export interface ActivityHeatmapResponse {
  organizationId: string
  reportTimezone: string
  timeAxis: 'occurred_at'
  generatedAt: string
  totalRuns: number
  maxCount: number
  cells: ActivityHeatmapCell[]
}

export type WorkflowUsageStatus =
  | 'active_used'
  | 'registered_unused'
  | 'telemetry_disabled'
  | 'no_business_measurement'
  | 'zero_output'
  | 'archived'
  | 'catalog_unknown'

export interface WorkflowRankingItem {
  workflowId: string
  displayName: string
  categoryId: string
  status: WorkflowUsageStatus
  runCount: number
  activeTerminals: number
  activeAccounts?: number
  activeUsers: number
  groupIdentityMode: IdentityMode | 'none'
  completedCount: number
  partialCount: number
  failedCount: number
  otherCount: number
  completedRate: number | null
  partialRate: number | null
  failedRate: number | null
  avgDurationMs: number | null
  p50DurationMs: number | null
  p95DurationMs: number | null
  errorAffectedRuns: number
  errorCount: number
  operationCount: number
  volumeByUnit: VolumeByUnitItem[]
  hasMeasurementConfig: boolean
  hasApprovedBaseline: boolean
  baselineWorkloadHours: number | null
  estimatedSavedHours: number | null
  comparisonDelta: ComparisonDelta | null
  sufficientSample: boolean
}

export interface WorkflowRankingResponse {
  organizationId: string
  reportTimezone: string
  generatedAt: string
  dataAsOf: string | null
  summary: {
    catalogCount: number
    activeCount: number
    measuredCount: number
    baselinedCount: number
    anomalousCount: number
    pendingConfigCount: number
  }
  items: WorkflowRankingItem[]
}

export interface WorkflowDetailResponse {
  organizationId: string
  reportTimezone: string
  generatedAt: string
  workflow: WorkflowRankingItem
  metricDefinitions: Array<{
    metricId: string
    businessUnit: string
    businessUnitLabel: string
    measurementVersion: number
    operationType: string
  }>
  statusDistribution: Array<{ status: string; count: number }>
  trend: TrendPoint[]
  versionDistribution: Array<{ extensionVersion: string; runCount: number; failedCount: number; p95DurationMs: number | null }>
  baselines: Array<{
    baseline_id: string
    business_unit: string
    baseline_seconds_per_unit: number
    sample_size: number
    review_status: string
    effective_from: string
    effective_until: string | null
    notes?: string | null
    source_description?: string | null
  }>
  topErrors: Array<{
    fingerprint: string
    error_code: string
    error_category: string
    component_id: string
    occurrence_count: number
    affected_run_count: number
    last_seen_at: string
    status: string
  }>
  networkApis?: NetworkApiEndpointItem[]
  recentRuns: Array<{
    installation_id: string
    run_id: string
    status: string
    started_at: string
    duration_ms: number | null
    extension_version: string | null
    error_count: number
    completeness_status?: string
  }>
}

export interface DepartmentAnalyticsItem {
  departmentId: string
  displayName: string
  enrolledTerminals: number
  activeTerminals: number
  activeAccounts?: number
  activeUsers: number
  groupIdentityMode: IdentityMode | 'none'
  workflowCount: number
  runCount: number
  completedCount: number
  partialCount: number
  failedCount: number
  completedRate: number | null
  volumeByUnit: VolumeByUnitItem[]
  baselineWorkloadHours: number | null
  estimatedSavedHours: number | null
  dataCompleteness: 'complete' | 'partial' | 'none'
}

export interface DepartmentAnalyticsResponse {
  organizationId: string
  reportTimezone: string
  generatedAt: string
  summary: {
    identifiedDepartments: number
    activeDepartments: number
    activeAccounts?: number
    totalTerminals: number
    assignedTerminals: number
    unassignedTerminals: number
    assignedTerminalRatio: number | null
    userIdentityCoverage: IdentityMode | 'none'
  }
  items: DepartmentAnalyticsItem[]
  workflowMatrix: Array<{
    departmentId: string
    workflowId: string
    displayName: string
    runCount: number
    completedRate: number | null
  }>
  terminalTrend: Array<{
    bucket: string
    label: string
    departments: Record<string, number>
  }>
}

export interface EfficiencyAnalyticsResponse {
  organizationId: string
  reportTimezone: string
  generatedAt: string
  summary: {
    baselineWorkloadHours: number | null
    automationWallClockHours: number
    humanInterventionHours: number | null
    estimatedNetLaborSavedHours: number | null
    netSavingsComputable: boolean
    netSavingsReason: string
    baselineCoverageRate: number | null
    verifiedOperationCount: number
    baselinedOperationCount: number
  }
  byWorkflow: Array<{
    workflowId: string
    displayName: string
    businessUnit: string
    verifiedCount: number
    baselineSecondsPerUnit: number | null
    baselineWorkloadHours: number | null
    automationWallClockHours: number
    netSavedHours: number | null
    hasApprovedBaseline: boolean
  }>
  dailyTrend: Array<{
    bucket: string
    label: string
    baselineWorkloadHours: number | null
    automationWallClockHours: number
  }>
  missingBaselineWorkflows: Array<{
    workflowId: string
    displayName: string
    categoryId: string
    runCount: number
  }>
}

export interface ErrorAnalyticsResponse {
  organizationId: string
  reportTimezone: string
  generatedAt: string
  summary: {
    openFingerprints: number
    newFingerprints: number
    totalErrorEvents: number
    affectedRuns: number
    affectedTerminals: number
    resolvedFingerprints: number
  }
  trend: Array<{ bucket: string; label: string; errorEvents: number; affectedRuns: number }>
  byCategory: Array<{ category: string; count: number; fingerprints: number }>
  byWorkflow: Array<{ workflowId: string; displayName: string; count: number; fingerprints: number }>
  byVersion: Array<{ extensionVersion: string; count: number; fingerprints: number }>
}

export interface VersionMetricSnapshot {
  extensionVersion: string
  compatibilityTargets: string[]
  sampleSize: number
  sufficientSample: boolean
  completedRate: number | null
  partialRate: number | null
  failedRunRate: number | null
  p50DurationMs: number | null
  p95DurationMs: number | null
  errorFingerprintCount: number
  newErrorCount: number
  affectedTerminals: number
  walPendingCount: number
  syncErrorRate: number | null
  totalVolumeByUnit: VolumeByUnitItem[]
}

export interface VersionComparisonResponse {
  organizationId: string
  reportTimezone: string
  generatedAt: string
  availableVersions: string[]
  availableTargets: string[]
  singleVersionOnly: boolean
  baseVersion: string | null
  targetVersion: string | null
  caveats: string[]
  versions: VersionMetricSnapshot[]
  workflowMatrix: Array<{
    workflowId: string
    displayName: string
    baseSampleSize: number
    targetSampleSize: number
    baseFailedRate: number | null
    targetFailedRate: number | null
    baseP95Ms: number | null
    targetP95Ms: number | null
    status: 'improved' | 'regressed' | 'stable' | 'insufficient_sample' | 'single_version'
  }>
}

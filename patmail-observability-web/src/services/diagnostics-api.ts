import type { ErrorAnalyticsResponse, VersionComparisonResponse } from '../models/analytics'
import type { NetworkApisResponse, SpanRecord } from '../models/diagnostics'
import type { ErrorItem, WorkflowRunItem } from './api'
import { buildQueryString, requestJson } from './api-client'

export interface RunsQueryParams {
  from?: string
  to?: string
  timezone?: string
  workflowId?: string
  departmentId?: string
  category?: string
  installationId?: string
  extensionVersion?: string
  status?: string
  weekday?: number
  hour?: number
  runGroup?: string
  limit?: number
  offset?: number
}

export interface RunsListResponse {
  total: number
  allTotal: number
  runGroup: string
  groupCounts: Record<'counted' | 'subflow' | 'orphan' | 'uncounted', number>
  limit: number
  offset: number
  items: WorkflowRunItem[]
}

export function fetchWorkflowRuns(
  token: string,
  params: RunsQueryParams,
  signal?: AbortSignal,
): Promise<RunsListResponse> {
  const qs = buildQueryString({
    from: params.from,
    to: params.to,
    timezone: params.timezone,
    workflowId: params.workflowId,
    departmentId: params.departmentId,
    category: params.category,
    installationId: params.installationId,
    extensionVersion: params.extensionVersion,
    status: params.status,
    weekday: params.weekday,
    hour: params.hour,
    runGroup: params.runGroup ?? 'counted',
    limit: params.limit ?? 25,
    offset: params.offset ?? 0,
  })
  return requestJson<RunsListResponse>('GET', `/api/v1/workflow-runs${qs}`, token, { signal })
}

export function fetchRunDetail(
  token: string,
  installationId: string,
  runId: string,
  signal?: AbortSignal,
): Promise<WorkflowRunItem> {
  return requestJson<WorkflowRunItem>(
    'GET',
    `/api/v1/installations/${encodeURIComponent(installationId)}/workflow-runs/${encodeURIComponent(runId)}`,
    token,
    { signal },
  )
}

export function fetchRunSpans(
  token: string,
  runId: string,
  installationId?: string,
  signal?: AbortSignal,
): Promise<{ installationId?: string; runId: string; items: SpanRecord[] }> {
  const url = installationId
    ? `/api/v1/installations/${encodeURIComponent(installationId)}/workflow-runs/${encodeURIComponent(runId)}/spans`
    : `/api/v1/workflow-runs/${encodeURIComponent(runId)}/spans`
  return requestJson('GET', url, token, { signal })
}

export interface NetworkApisQueryParams {
  from?: string
  to?: string
  timezone?: string
  departmentId?: string
  workflowId?: string
  extensionVersion?: string
  apiHost?: string
  transport?: string
  statusClass?: string
  search?: string
  onlyErrors?: boolean
  includeUnscoped?: boolean
  includeBridgeRpc?: boolean
  sortBy?: 'errors' | 'count' | 'errorRate' | 'successRate' | 'p95' | 'apiHost' | 'apiPath' | 'lastSeen'
  sortDir?: 'asc' | 'desc'
  limit?: number
  offset?: number
}

export function fetchNetworkApis(
  token: string,
  params: NetworkApisQueryParams,
  signal?: AbortSignal,
): Promise<NetworkApisResponse> {
  const qs = buildQueryString({
    from: params.from,
    to: params.to,
    timezone: params.timezone,
    departmentId: params.departmentId,
    workflowId: params.workflowId,
    extensionVersion: params.extensionVersion,
    apiHost: params.apiHost,
    transport: params.transport,
    statusClass: params.statusClass,
    search: params.search,
    onlyErrors: params.onlyErrors ? 'true' : undefined,
    includeUnscoped: params.includeUnscoped === false ? 'false' : 'true',
    includeBridgeRpc: params.includeBridgeRpc ? 'true' : undefined,
    sortBy: params.sortBy ?? 'errors',
    sortDir: params.sortDir ?? 'desc',
    limit: params.limit ?? 100,
    offset: params.offset ?? 0,
  })
  return requestJson<NetworkApisResponse>('GET', `/api/v1/analytics/network-apis${qs}`, token, { signal })
}

export function fetchErrorAnalytics(
  token: string,
  params: { from?: string; to?: string; workflowId?: string; departmentId?: string; extensionVersion?: string },
  signal?: AbortSignal,
): Promise<ErrorAnalyticsResponse> {
  const qs = buildQueryString(params)
  return requestJson<ErrorAnalyticsResponse>('GET', `/api/v1/analytics/errors${qs}`, token, { signal })
}

export function fetchErrors(
  token: string,
  status?: string,
  signal?: AbortSignal,
): Promise<{ items: ErrorItem[] }> {
  const qs = buildQueryString({ status })
  return requestJson<{ items: ErrorItem[] }>('GET', `/api/v1/errors${qs}`, token, { signal })
}

export function updateErrorStatus(
  token: string,
  fingerprint: string,
  status: 'open' | 'investigating' | 'resolved' | 'ignored',
): Promise<{ ok: boolean }> {
  return requestJson('PATCH', `/api/v1/errors/${encodeURIComponent(fingerprint)}`, token, { body: { status } })
}

export function fetchVersionComparison(
  token: string,
  params: {
    from?: string
    to?: string
    baseVersion?: string
    targetVersion?: string
    workflowId?: string
    departmentId?: string
    compatibilityTarget?: string
  },
  signal?: AbortSignal,
): Promise<VersionComparisonResponse> {
  const qs = buildQueryString(params)
  return requestJson<VersionComparisonResponse>('GET', `/api/v1/analytics/versions${qs}`, token, { signal })
}

import type {
  ActivityHeatmapResponse,
  AnalyticsOverviewResponse,
  AnalyticsTrendsResponse,
  ComparisonMode,
  Granularity,
} from '../models/analytics'
import { buildQueryString, requestJson } from './api-client'

export interface OverviewQueryParams {
  from?: string
  to?: string
  timezone?: string
  departmentId?: string
  workflowId?: string
  installationId?: string
  extensionVersion?: string
  category?: string
  comparison?: ComparisonMode
}

export function fetchAnalyticsOverview(
  token: string,
  params: OverviewQueryParams,
  signal?: AbortSignal,
): Promise<AnalyticsOverviewResponse> {
  const qs = buildQueryString({
    from: params.from,
    to: params.to,
    timezone: params.timezone,
    departmentId: params.departmentId,
    workflowId: params.workflowId,
    installationId: params.installationId,
    extensionVersion: params.extensionVersion,
    category: params.category,
    comparison: params.comparison,
  })
  return requestJson<AnalyticsOverviewResponse>('GET', `/api/v1/analytics/overview${qs}`, token, { signal })
}

export function fetchAnalyticsTrends(
  token: string,
  params: OverviewQueryParams & { granularity?: Granularity },
  signal?: AbortSignal,
): Promise<AnalyticsTrendsResponse> {
  const qs = buildQueryString({
    from: params.from,
    to: params.to,
    timezone: params.timezone,
    granularity: params.granularity ?? 'auto',
    departmentId: params.departmentId,
    workflowId: params.workflowId,
    installationId: params.installationId,
    extensionVersion: params.extensionVersion,
    category: params.category,
    comparison: params.comparison,
  })
  return requestJson<AnalyticsTrendsResponse>('GET', `/api/v1/analytics/trends${qs}`, token, { signal })
}

export function fetchActivityHeatmap(
  token: string,
  params: OverviewQueryParams,
  signal?: AbortSignal,
): Promise<ActivityHeatmapResponse> {
  const qs = buildQueryString({
    from: params.from,
    to: params.to,
    timezone: params.timezone,
    departmentId: params.departmentId,
    workflowId: params.workflowId,
    installationId: params.installationId,
    extensionVersion: params.extensionVersion,
    category: params.category,
  })
  return requestJson<ActivityHeatmapResponse>('GET', `/api/v1/analytics/activity-heatmap${qs}`, token, { signal })
}

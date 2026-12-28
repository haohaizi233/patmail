import type {
  DepartmentAnalyticsResponse,
  EfficiencyAnalyticsResponse,
  WorkflowDetailResponse,
  WorkflowRankingResponse,
} from '../models/analytics'
import type { BaselineItem } from './api'
import { buildQueryString, requestJson } from './api-client'
import type { OverviewQueryParams } from './overview-api'

export function fetchWorkflowRanking(
  token: string,
  params: OverviewQueryParams & { includeUnused?: boolean },
  signal?: AbortSignal,
): Promise<WorkflowRankingResponse> {
  const qs = buildQueryString({
    from: params.from,
    to: params.to,
    timezone: params.timezone,
    departmentId: params.departmentId,
    installationId: params.installationId,
    extensionVersion: params.extensionVersion,
    category: params.category,
    comparison: params.comparison,
    includeUnused: params.includeUnused ?? true,
  })
  return requestJson<WorkflowRankingResponse>('GET', `/api/v1/analytics/workflow-ranking${qs}`, token, { signal })
}

export function fetchWorkflowDetail(
  token: string,
  workflowId: string,
  params: OverviewQueryParams,
  signal?: AbortSignal,
): Promise<WorkflowDetailResponse> {
  const qs = buildQueryString({
    from: params.from,
    to: params.to,
    timezone: params.timezone,
    departmentId: params.departmentId,
    extensionVersion: params.extensionVersion,
  })
  return requestJson<WorkflowDetailResponse>(
    'GET',
    `/api/v1/analytics/workflows/${encodeURIComponent(workflowId)}${qs}`,
    token,
    { signal },
  )
}

export function fetchDepartmentAnalytics(
  token: string,
  params: OverviewQueryParams,
  signal?: AbortSignal,
): Promise<DepartmentAnalyticsResponse> {
  const qs = buildQueryString({
    from: params.from,
    to: params.to,
    timezone: params.timezone,
    workflowId: params.workflowId,
    extensionVersion: params.extensionVersion,
  })
  return requestJson<DepartmentAnalyticsResponse>('GET', `/api/v1/analytics/departments${qs}`, token, { signal })
}

export function fetchEfficiencyAnalytics(
  token: string,
  params: OverviewQueryParams,
  signal?: AbortSignal,
): Promise<EfficiencyAnalyticsResponse> {
  const qs = buildQueryString({
    from: params.from,
    to: params.to,
    timezone: params.timezone,
    departmentId: params.departmentId,
    workflowId: params.workflowId,
  })
  return requestJson<EfficiencyAnalyticsResponse>('GET', `/api/v1/analytics/efficiency${qs}`, token, { signal })
}

export function fetchBaselines(token: string, signal?: AbortSignal): Promise<{ items: BaselineItem[] }> {
  return requestJson<{ items: BaselineItem[] }>('GET', '/api/v1/baselines', token, { signal })
}

export interface CreateBaselinePayload {
  workflowId: string
  businessUnit: string
  baselineSecondsPerUnit: number
  sampleSize: number
  effectiveFrom: string
  effectiveUntil?: string | null
  measurementMethod?: string
  confidenceLevel?: string
  reviewStatus: 'draft' | 'pending_review' | 'approved'
  notes?: string
  sourceDescription?: string
  scopeType?: string
  previousBaselineId?: string | null
}

export function createBaseline(token: string, payload: CreateBaselinePayload): Promise<BaselineItem> {
  return requestJson<BaselineItem>('POST', '/api/v1/baselines', token, { body: payload })
}

export function updateBaselineLifecycle(
  token: string,
  baselineId: string,
  payload: {
    reviewStatus?: string
    notes?: string
    effectiveUntil?: string | null
    baselineSecondsPerUnit?: number
    sampleSize?: number
    sourceDescription?: string
  },
): Promise<BaselineItem> {
  return requestJson<BaselineItem>('PATCH', `/api/v1/baselines/${encodeURIComponent(baselineId)}`, token, {
    body: payload,
  })
}

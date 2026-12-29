import { buildQueryString, requestJson } from './api-client'
import type {
  AccountCoverageResponse,
  AccountDetailResponse,
  AccountListResponse,
  DepartmentTreeResponse,
  IdentityIssuesResponse,
} from '../models/identity'

export function fetchAccountCoverage(
  token: string,
  params: {
    from?: string
    to?: string
    timezone?: string
    sourceSystemId?: string
    businessDepartmentId?: string
    includeDescendants?: boolean
    workflowId?: string
  } = {},
  signal?: AbortSignal,
): Promise<AccountCoverageResponse> {
  return requestJson<AccountCoverageResponse>(
    'GET',
    `/api/v1/analytics/account-coverage${buildQueryString(params)}`,
    token,
    { signal },
  )
}

export function fetchAccounts(
  token: string,
  params: {
    from?: string
    to?: string
    timezone?: string
    sourceSystemId?: string
    businessDepartmentId?: string
    includeDescendants?: boolean
    workflowId?: string
    q?: string
    page?: number
    pageSize?: number
  } = {},
  signal?: AbortSignal,
): Promise<AccountListResponse> {
  return requestJson<AccountListResponse>('GET', `/api/v1/analytics/accounts${buildQueryString(params)}`, token, {
    signal,
  })
}

export function fetchAccountDetail(
  token: string,
  accountId: string,
  params: { from?: string; to?: string; timezone?: string } = {},
  signal?: AbortSignal,
): Promise<AccountDetailResponse> {
  return requestJson<AccountDetailResponse>(
    'GET',
    `/api/v1/analytics/accounts/${encodeURIComponent(accountId)}${buildQueryString(params)}`,
    token,
    { signal },
  )
}

export function fetchDepartmentTree(
  token: string,
  params: { from?: string; to?: string; timezone?: string; sourceSystemId?: string; includeDescendants?: boolean } = {},
  signal?: AbortSignal,
): Promise<DepartmentTreeResponse> {
  return requestJson<DepartmentTreeResponse>(
    'GET',
    `/api/v1/analytics/department-tree${buildQueryString(params)}`,
    token,
    { signal },
  )
}

export function fetchIdentityIssues(token: string, limit = 100, signal?: AbortSignal): Promise<IdentityIssuesResponse> {
  return requestJson<IdentityIssuesResponse>(
    'GET',
    `/api/v1/admin/identity/issues${buildQueryString({ limit })}`,
    token,
    { signal },
  )
}

export function applyIdentityResolution(
  token: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  return requestJson<Record<string, unknown>>('POST', '/api/v1/admin/identity/resolutions', token, { body, signal })
}

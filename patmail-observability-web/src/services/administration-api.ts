import type { InstallationDetailResponse } from '../models/diagnostics'
import type { InstallationItem, ReconciliationReport } from './api'
import { buildQueryString, requestJson } from './api-client'

export function fetchInstallations(token: string, signal?: AbortSignal): Promise<{ items: InstallationItem[] }> {
  return requestJson<{ items: InstallationItem[] }>('GET', '/api/v1/installations', token, { signal })
}

export function fetchInstallationDetail(
  token: string,
  installationId: string,
  signal?: AbortSignal,
): Promise<InstallationDetailResponse> {
  return requestJson<InstallationDetailResponse>(
    'GET',
    `/api/v1/installations/${encodeURIComponent(installationId)}`,
    token,
    { signal },
  )
}

export function issueEnrollmentToken(
  token: string,
  payload: { departmentId: string | null; purpose?: string; expiresInHours?: number },
): Promise<{ enrollmentToken: string; expiresAt: string; organizationId?: string; departmentId?: string | null }> {
  return requestJson('POST', '/api/v1/enrollment-tokens', token, {
    body: {
      departmentId: payload.departmentId,
      purpose: payload.purpose ?? 'terminal_enroll',
      expiresInHours: payload.expiresInHours ?? 72,
    },
  })
}

export function revokeInstallation(token: string, installationId: string): Promise<{ ok: boolean }> {
  return requestJson('POST', `/api/v1/installations/${encodeURIComponent(installationId)}/revoke`, token)
}

export function fetchReconciliation(
  token: string,
  params: { from?: string; to?: string; workflowId?: string; installationId?: string },
  signal?: AbortSignal,
): Promise<ReconciliationReport> {
  const qs = buildQueryString(params)
  return requestJson<ReconciliationReport>('GET', `/api/v1/reconciliation${qs}`, token, { signal })
}

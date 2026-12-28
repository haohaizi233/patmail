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

export interface OpsAlertItem {
  alert_id: string
  rule_id: string
  severity: string
  scope: string
  status: string
  title: string
  detail: string
  observed_value: number | null
  threshold_value: number | null
  sample_size: number
  remediation: string | null
  first_triggered_at: string
  last_evaluated_at: string
  silenced_until: string | null
}

export interface OpsAlertsResponse {
  items: OpsAlertItem[]
  firingCount: number
  total: number
}

export interface LayeredDataQualityResponse {
  organizationId: string
  generatedAt: string
  overallStatus: string
  note: string
  totalIssueCount: number
  layers: Record<
    string,
    {
      label: string
      issueCount: number
      issues: Array<{
        layer: string
        code: string
        title: string
        severity: string
        count: number
        evidence: string
        remediation: string
        autoFixable: boolean
        requiresHumanReview: boolean
      }>
    }
  >
}

export interface RetentionDryRunResponse {
  organizationId: string
  mode: string
  destructiveDeletedRows: number
  evaluatedAt: string
  estimatedReclaimableMb: number
  activeArchiveManifests: number
  tables: Array<{
    table: string
    totalRows: number
    eligibleForArchiveOrPrune: number
    retentionDays: number | null
    estimatedBytes: number
    protected: boolean
    protectionReason?: string
  }>
  safetyNotes: string[]
}

export function fetchOpsAlerts(token: string, status?: string, signal?: AbortSignal): Promise<OpsAlertsResponse> {
  const qs = status ? buildQueryString({ status }) : ''
  return requestJson<OpsAlertsResponse>('GET', `/api/v1/ops/alerts${qs}`, token, { signal })
}

export function evaluateOpsAlerts(token: string): Promise<{ triggered: string[]; resolved: string[]; suppressed: string[] }> {
  return requestJson('POST', '/api/v1/ops/alerts/evaluate', token)
}

export function actOnOpsAlert(
  token: string,
  alertId: string,
  action: 'acknowledge' | 'silence' | 'resolve' | 'reopen',
  note = '',
): Promise<OpsAlertItem> {
  return requestJson<OpsAlertItem>('PATCH', `/api/v1/ops/alerts/${encodeURIComponent(alertId)}`, token, {
    body: { action, note },
  })
}

export function fetchLayeredDataQuality(token: string, signal?: AbortSignal): Promise<LayeredDataQualityResponse> {
  return requestJson<LayeredDataQualityResponse>('GET', '/api/v1/analytics/data-quality', token, { signal })
}

export function fetchRetentionDryRun(token: string, signal?: AbortSignal): Promise<RetentionDryRunResponse> {
  return requestJson<RetentionDryRunResponse>('GET', '/api/v1/admin/retention/dry-run', token, { signal })
}

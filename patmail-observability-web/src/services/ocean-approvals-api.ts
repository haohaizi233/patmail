/**
 * Phase 15.0 Enterprise Workflow Release Approval & Synthetic Authorization API client.
 * Strictly isolated from telemetry metrics and version regression (`releases:read`).
 */

import { buildQueryString, requestJson } from './api-client'

export interface OceanCapabilities {
  schemaVersion: 1
  controlEnabled: boolean
  submissionEnabled: boolean
  syntheticAuthEnabled: boolean
  productionExecutionEnabled: false
  organizationId: string
  gateEpoch: number
  policyRevision: number
  policyDigest: string
  requiredApprovals: number
  authTtlSeconds: number
  allowedCapabilities: Array<{ id: string; version: number }>
  permissions: string[]
}

export interface OceanDecisionItem {
  approvalId: string
  submissionId: string
  submissionRevision: number
  reviewerActorId: string
  decision: 'APPROVED' | 'REJECTED'
  reasonCode: string
  note: string
  decisionDigest: string
  executionAllowed: false
  decidedAt: string
}

export interface OceanSubmissionItem {
  schemaVersion: 1
  kind: 'ocean-enterprise-submission'
  submissionId: string
  organizationId: string
  departmentId: string
  submitterActorId: string
  revision: number
  status: 'SUBMITTED' | 'IN_REVIEW' | 'APPROVED' | 'REJECTED' | 'WITHDRAWN'
  validityStatus: 'CURRENT' | 'STALE' | 'REVOKED'
  evidenceTier: 'client_reported_synthetic' | 'server_verified_artifact'
  executionAllowed: false
  sourceReleaseId: string
  sourceCandidateVersion: number
  sourceCandidateRevision: number
  sourceDesignId: string
  sourceDesignVersion: number
  sourceDesignRevision: number
  artifactId: string
  artifactDigest: string
  policyRevision: number
  riskLevel: 'low' | 'medium' | 'high' | 'denied'
  requiredApprovals: number
  blockingCodes: string[]
  createdAt: string
  updatedAt: string
  decisions?: OceanDecisionItem[]
}

export interface OceanSubmissionHistoryVersion {
  revision: number
  submissionDigest: string
  artifactDigest: string
  evidenceDigest: string
  policyRevision: number
  createdBy: string
  createdAt: string
}

export interface OceanAuthorizationItem {
  grantId: string
  organizationId: string
  subjectActorId: string
  installationId: string
  submissionId: string
  submissionRevision: number
  sourceReleaseId: string
  artifactDigest: string
  policyRevision: number
  gateEpoch: number
  keyId: string
  purpose: string
  state: 'ISSUED' | 'REDEEMED' | 'REVOKED' | 'EXPIRED'
  executionAllowed: false
  issuedAt: string
  expiresAt: string
}

export interface OceanAuditItem {
  eventId: string
  eventType: string
  organizationId: string
  actorId: string
  targetId: string
  revision: number
  status: string
  reasonCode: string
  digest: string
  createdAt: string
}

export function assertSafeSubmissionPayload(item: OceanSubmissionItem): void {
  if (item.executionAllowed !== false || item.kind !== 'ocean-enterprise-submission') {
    throw new Error('Rejected unsafe submission payload: executionAllowed must be false')
  }
}

export function diffSubmissionRevisions(
  prev: OceanSubmissionHistoryVersion | null,
  curr: OceanSubmissionHistoryVersion,
): { changedFields: string[] } {
  if (!prev) return { changedFields: ['initial_revision'] }
  const changed: string[] = []
  if (prev.artifactDigest !== curr.artifactDigest) changed.push('artifactDigest')
  if (prev.evidenceDigest !== curr.evidenceDigest) changed.push('evidenceDigest')
  if (prev.policyRevision !== curr.policyRevision) changed.push('policyRevision')
  return { changedFields: changed }
}

export function fetchOceanCapabilities(token: string, signal?: AbortSignal): Promise<OceanCapabilities> {
  return requestJson<OceanCapabilities>('GET', '/api/v1/ocean-control/capabilities', token, { signal })
}

export function fetchOceanSubmissions(
  token: string,
  params: { status?: string; departmentId?: string; page?: number; pageSize?: number } = {},
  signal?: AbortSignal,
): Promise<{ items: OceanSubmissionItem[]; total: number; page: number; pageSize: number }> {
  const qs = buildQueryString(params)
  return requestJson('GET', `/api/v1/ocean-control/submissions${qs}`, token, { signal })
}

export function fetchOceanSubmissionDetail(
  token: string,
  submissionId: string,
  signal?: AbortSignal,
): Promise<OceanSubmissionItem> {
  return requestJson('GET', `/api/v1/ocean-control/submissions/${encodeURIComponent(submissionId)}`, token, { signal })
}

export function fetchOceanSubmissionHistory(
  token: string,
  submissionId: string,
  signal?: AbortSignal,
): Promise<{ submissionId: string; versions: OceanSubmissionHistoryVersion[] }> {
  return requestJson('GET', `/api/v1/ocean-control/submissions/${encodeURIComponent(submissionId)}/history`, token, {
    signal,
  })
}

export function postOceanSubmissionAction(
  token: string,
  submissionId: string,
  action: 'review' | 'approve' | 'reject' | 'withdraw' | 'revoke',
  body: { idempotencyKey: string; expectedRevision: number; reasonCode: string; note?: string },
): Promise<unknown> {
  return requestJson('POST', `/api/v1/ocean-control/submissions/${encodeURIComponent(submissionId)}/${action}`, token, {
    body,
  })
}

export function fetchOceanAuthorizations(
  token: string,
  signal?: AbortSignal,
): Promise<{ items: OceanAuthorizationItem[] }> {
  return requestJson('GET', '/api/v1/ocean-control/authorizations', token, { signal })
}

export function issueOceanSyntheticAuthorization(
  token: string,
  submissionId: string,
  body: {
    idempotencyKey: string
    expectedRevision: number
    subjectActorId: string
    installationId: string
    ttlSeconds: number
  },
): Promise<{ authorization: OceanAuthorizationItem; token?: string; tokenAvailable: boolean }> {
  return requestJson(
    'POST',
    `/api/v1/ocean-control/submissions/${encodeURIComponent(submissionId)}/authorizations`,
    token,
    { body: { ...body, purpose: 'ocean.authorization.synthetic-redemption.v1' } },
  )
}

export function revokeOceanAuthorization(token: string, grantId: string): Promise<OceanAuthorizationItem> {
  return requestJson('POST', `/api/v1/ocean-control/authorizations/${encodeURIComponent(grantId)}/revoke`, token)
}

export function disableOceanGateEmergency(
  token: string,
  reason = 'emergency_rollback',
): Promise<{ gateEpoch: number }> {
  return requestJson('POST', '/api/v1/ocean-control/gate/disable', token, {
    body: { idempotencyKey: `kill_${Date.now()}`, reason },
  })
}

export function fetchOceanAudit(
  token: string,
  params: { targetId?: string; eventType?: string; page?: number; pageSize?: number } = {},
  signal?: AbortSignal,
): Promise<{ items: OceanAuditItem[]; total: number; page: number; pageSize: number }> {
  const qs = buildQueryString(params)
  return requestJson('GET', `/api/v1/ocean-control/audit${qs}`, token, { signal })
}

// Strict whitelist decoders for Phase 15.0 enterprise control API responses.
// Zero unknown-field passthrough; fail-closed on unknown schemaVersion or executionAllowed !== false.

import {
  ENTERPRISE_AUTH_KIND,
  ENTERPRISE_DECISION_KIND,
  ENTERPRISE_RECEIPT_KIND,
  ENTERPRISE_SUBMISSION_KIND,
  ID_APPROVAL_RE,
  ID_ARTIFACT_RE,
  ID_AUTH_RE,
  ID_RECEIPT_RE,
  ID_SUBMISSION_RE,
  SYNTHETIC_AUTH_PURPOSE,
  type EnterpriseAuditEvent,
  type EnterpriseAuthorizationReceipt,
  type EnterpriseAuthorizationSummary,
  type EnterpriseCapabilitiesResponse,
  type EnterpriseDecisionSummary,
  type EnterpriseSubmissionSummary,
} from './contracts'

export type DecodeResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly reason: string }

function isObj(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value) as object | null
  return proto === Object.prototype || proto === null
}

function isStr(value: unknown, maxLen = 256): value is string {
  return typeof value === 'string' && value.length <= maxLen
}

function isPosInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1
}

const VALID_SUB_STATUS = new Set(['SUBMITTED', 'IN_REVIEW', 'APPROVED', 'REJECTED', 'WITHDRAWN'])
const VALID_VALIDITY = new Set(['CURRENT', 'STALE', 'REVOKED'])
const VALID_TIER = new Set(['client_reported_synthetic', 'server_verified_artifact'])
const VALID_RISK = new Set(['low', 'medium', 'high', 'denied'])
const VALID_AUTH_STATE = new Set(['ISSUED', 'REDEEMED', 'REVOKED', 'EXPIRED'])

export function decodeCapabilitiesResponse(raw: unknown): DecodeResult<EnterpriseCapabilitiesResponse> {
  if (!isObj(raw)) return { ok: false, reason: 'invalid_object' }
  if (raw.schemaVersion !== 1 || raw.productionExecutionEnabled !== false) {
    return { ok: false, reason: 'invalid_schema_or_execution_flag' }
  }
  if (
    typeof raw.controlEnabled !== 'boolean' ||
    typeof raw.syntheticAuthEnabled !== 'boolean' ||
    !isStr(raw.organizationId, 80) ||
    typeof raw.gateEpoch !== 'number' ||
    !isPosInt(raw.policyRevision) ||
    !isStr(raw.policyDigest, 128) ||
    !isPosInt(raw.requiredApprovals) ||
    !isPosInt(raw.authTtlSeconds) ||
    !Array.isArray(raw.allowedCapabilities) ||
    !Array.isArray(raw.permissions)
  ) {
    return { ok: false, reason: 'capabilities_fields_invalid' }
  }
  const caps: { id: string; version: number }[] = []
  for (const c of raw.allowedCapabilities) {
    if (!isObj(c) || !isStr(c.id, 64) || !isPosInt(c.version)) return { ok: false, reason: 'capability_entry_invalid' }
    caps.push({ id: c.id, version: c.version })
  }
  const perms: string[] = []
  for (const p of raw.permissions) {
    if (!isStr(p, 80)) return { ok: false, reason: 'permission_entry_invalid' }
    perms.push(p)
  }
  return {
    ok: true,
    data: {
      schemaVersion: 1,
      controlEnabled: raw.controlEnabled,
      syntheticAuthEnabled: raw.syntheticAuthEnabled,
      productionExecutionEnabled: false,
      organizationId: raw.organizationId,
      gateEpoch: raw.gateEpoch,
      policyRevision: raw.policyRevision,
      policyDigest: raw.policyDigest,
      requiredApprovals: raw.requiredApprovals,
      authTtlSeconds: raw.authTtlSeconds,
      allowedCapabilities: caps,
      permissions: perms,
    },
  }
}

export function decodeSubmissionSummary(raw: unknown): DecodeResult<EnterpriseSubmissionSummary> {
  if (!isObj(raw)) return { ok: false, reason: 'invalid_object' }
  if (raw.schemaVersion !== 1 || raw.kind !== ENTERPRISE_SUBMISSION_KIND || raw.executionAllowed !== false) {
    return { ok: false, reason: 'submission_kind_or_execution_flag_invalid' }
  }
  if (
    !isStr(raw.submissionId, 80) ||
    !ID_SUBMISSION_RE.test(raw.submissionId) ||
    !isStr(raw.organizationId, 80) ||
    !isStr(raw.departmentId, 80) ||
    !isStr(raw.submitterActorId, 80) ||
    !isPosInt(raw.revision) ||
    !isStr(raw.status, 32) ||
    !VALID_SUB_STATUS.has(raw.status) ||
    !isStr(raw.validityStatus, 32) ||
    !VALID_VALIDITY.has(raw.validityStatus) ||
    !isStr(raw.evidenceTier, 40) ||
    !VALID_TIER.has(raw.evidenceTier) ||
    !isStr(raw.sourceReleaseId, 80) ||
    !isPosInt(raw.sourceCandidateVersion) ||
    !isPosInt(raw.sourceCandidateRevision) ||
    !isStr(raw.sourceDesignId, 80) ||
    !isPosInt(raw.sourceDesignVersion) ||
    !isPosInt(raw.sourceDesignRevision) ||
    !isStr(raw.artifactId, 80) ||
    !ID_ARTIFACT_RE.test(raw.artifactId) ||
    !isStr(raw.artifactDigest, 128) ||
    !isPosInt(raw.policyRevision) ||
    !isStr(raw.riskLevel, 16) ||
    !VALID_RISK.has(raw.riskLevel) ||
    !isPosInt(raw.requiredApprovals) ||
    !isStr(raw.createdAt, 40) ||
    !isStr(raw.updatedAt, 40)
  ) {
    return { ok: false, reason: 'submission_fields_invalid' }
  }
  const blockingCodes = Array.isArray(raw.blockingCodes)
    ? raw.blockingCodes.filter((c): c is string => isStr(c, 80))
    : []
  return {
    ok: true,
    data: {
      schemaVersion: 1,
      kind: ENTERPRISE_SUBMISSION_KIND,
      submissionId: raw.submissionId,
      organizationId: raw.organizationId,
      departmentId: raw.departmentId,
      submitterActorId: raw.submitterActorId,
      revision: raw.revision,
      status: raw.status as EnterpriseSubmissionSummary['status'],
      validityStatus: raw.validityStatus as EnterpriseSubmissionSummary['validityStatus'],
      evidenceTier: raw.evidenceTier as EnterpriseSubmissionSummary['evidenceTier'],
      executionAllowed: false,
      sourceReleaseId: raw.sourceReleaseId,
      sourceCandidateVersion: raw.sourceCandidateVersion,
      sourceCandidateRevision: raw.sourceCandidateRevision,
      sourceDesignId: raw.sourceDesignId,
      sourceDesignVersion: raw.sourceDesignVersion,
      sourceDesignRevision: raw.sourceDesignRevision,
      artifactId: raw.artifactId,
      artifactDigest: raw.artifactDigest,
      policyRevision: raw.policyRevision,
      riskLevel: raw.riskLevel as EnterpriseSubmissionSummary['riskLevel'],
      requiredApprovals: raw.requiredApprovals,
      blockingCodes,
      createdAt: raw.createdAt,
      updatedAt: raw.updatedAt,
    },
  }
}

export function decodeDecisionSummary(raw: unknown): DecodeResult<EnterpriseDecisionSummary> {
  if (!isObj(raw)) return { ok: false, reason: 'invalid_object' }
  if (raw.schemaVersion !== 1 || raw.kind !== ENTERPRISE_DECISION_KIND || raw.executionAllowed !== false) {
    return { ok: false, reason: 'decision_kind_or_execution_flag_invalid' }
  }
  if (
    !isStr(raw.approvalId, 80) ||
    !ID_APPROVAL_RE.test(raw.approvalId) ||
    !isStr(raw.organizationId, 80) ||
    !isStr(raw.submissionId, 80) ||
    !ID_SUBMISSION_RE.test(raw.submissionId) ||
    !isPosInt(raw.submissionRevision) ||
    !isStr(raw.artifactDigest, 128) ||
    !isPosInt(raw.policyRevision) ||
    !isStr(raw.reviewerActorId, 80) ||
    (raw.decision !== 'APPROVED' && raw.decision !== 'REJECTED') ||
    !isStr(raw.reasonCode, 64) ||
    !isStr(raw.decisionDigest, 128) ||
    !isStr(raw.decidedAt, 40)
  ) {
    return { ok: false, reason: 'decision_fields_invalid' }
  }
  return {
    ok: true,
    data: {
      schemaVersion: 1,
      kind: ENTERPRISE_DECISION_KIND,
      approvalId: raw.approvalId,
      organizationId: raw.organizationId,
      submissionId: raw.submissionId,
      submissionRevision: raw.submissionRevision,
      artifactDigest: raw.artifactDigest,
      policyRevision: raw.policyRevision,
      reviewerActorId: raw.reviewerActorId,
      decision: raw.decision,
      reasonCode: raw.reasonCode,
      note: isStr(raw.note, 256) ? raw.note : '',
      decisionDigest: raw.decisionDigest,
      executionAllowed: false,
      decidedAt: raw.decidedAt,
    },
  }
}

export function decodeAuthorizationSummary(raw: unknown): DecodeResult<EnterpriseAuthorizationSummary> {
  if (!isObj(raw)) return { ok: false, reason: 'invalid_object' }
  if (
    raw.schemaVersion !== 1 ||
    raw.kind !== ENTERPRISE_AUTH_KIND ||
    raw.executionAllowed !== false ||
    raw.purpose !== SYNTHETIC_AUTH_PURPOSE ||
    raw.maxRedemptions !== 1
  ) {
    return { ok: false, reason: 'authorization_envelope_invalid' }
  }
  if (
    !isStr(raw.grantId, 80) ||
    !ID_AUTH_RE.test(raw.grantId) ||
    !isStr(raw.organizationId, 80) ||
    !isStr(raw.subjectActorId, 80) ||
    !isStr(raw.installationId, 128) ||
    !isStr(raw.submissionId, 80) ||
    !isPosInt(raw.submissionRevision) ||
    !isStr(raw.sourceReleaseId, 80) ||
    !isStr(raw.artifactDigest, 128) ||
    !isPosInt(raw.policyRevision) ||
    !isPosInt(raw.gateEpoch) ||
    !isStr(raw.keyId, 64) ||
    !isStr(raw.state, 16) ||
    !VALID_AUTH_STATE.has(raw.state) ||
    !isStr(raw.issuedAt, 40) ||
    !isStr(raw.expiresAt, 40)
  ) {
    return { ok: false, reason: 'authorization_fields_invalid' }
  }
  return {
    ok: true,
    data: {
      schemaVersion: 1,
      kind: ENTERPRISE_AUTH_KIND,
      grantId: raw.grantId,
      organizationId: raw.organizationId,
      subjectActorId: raw.subjectActorId,
      installationId: raw.installationId,
      submissionId: raw.submissionId,
      submissionRevision: raw.submissionRevision,
      sourceReleaseId: raw.sourceReleaseId,
      artifactDigest: raw.artifactDigest,
      policyRevision: raw.policyRevision,
      gateEpoch: raw.gateEpoch,
      keyId: raw.keyId,
      purpose: SYNTHETIC_AUTH_PURPOSE,
      maxRedemptions: 1,
      state: raw.state as EnterpriseAuthorizationSummary['state'],
      executionAllowed: false,
      issuedAt: raw.issuedAt,
      expiresAt: raw.expiresAt,
    },
  }
}

export function decodeAuthorizationReceipt(raw: unknown): DecodeResult<EnterpriseAuthorizationReceipt> {
  if (!isObj(raw)) return { ok: false, reason: 'invalid_object' }
  if (
    raw.schemaVersion !== 1 ||
    raw.kind !== ENTERPRISE_RECEIPT_KIND ||
    raw.purpose !== SYNTHETIC_AUTH_PURPOSE ||
    raw.receiptKind !== 'synthetic_authorization_validation' ||
    raw.executionOccurred !== false ||
    raw.executorInvocations !== 0
  ) {
    return { ok: false, reason: 'receipt_envelope_invalid' }
  }
  if (
    !isStr(raw.receiptId, 80) ||
    !ID_RECEIPT_RE.test(raw.receiptId) ||
    !isStr(raw.grantId, 80) ||
    !ID_AUTH_RE.test(raw.grantId) ||
    !isStr(raw.organizationId, 80) ||
    !isStr(raw.subjectActorId, 80) ||
    !isStr(raw.installationId, 128) ||
    !isStr(raw.submissionId, 80) ||
    !isPosInt(raw.submissionRevision) ||
    !isStr(raw.artifactDigest, 128) ||
    !isStr(raw.operationId, 80) ||
    !isStr(raw.receiptDigest, 128) ||
    !isStr(raw.redeemedAt, 40)
  ) {
    return { ok: false, reason: 'receipt_fields_invalid' }
  }
  return {
    ok: true,
    data: {
      schemaVersion: 1,
      kind: ENTERPRISE_RECEIPT_KIND,
      receiptId: raw.receiptId,
      grantId: raw.grantId,
      organizationId: raw.organizationId,
      subjectActorId: raw.subjectActorId,
      installationId: raw.installationId,
      submissionId: raw.submissionId,
      submissionRevision: raw.submissionRevision,
      artifactDigest: raw.artifactDigest,
      purpose: SYNTHETIC_AUTH_PURPOSE,
      receiptKind: 'synthetic_authorization_validation',
      executionOccurred: false,
      executorInvocations: 0,
      operationId: raw.operationId,
      receiptDigest: raw.receiptDigest,
      redeemedAt: raw.redeemedAt,
    },
  }
}

export function decodeAuditEvent(raw: unknown): DecodeResult<EnterpriseAuditEvent> {
  if (!isObj(raw)) return { ok: false, reason: 'invalid_object' }
  if (
    !isStr(raw.eventId, 80) ||
    !isStr(raw.eventType, 64) ||
    !isStr(raw.organizationId, 80) ||
    !isStr(raw.actorId, 80) ||
    !isStr(raw.targetId, 80) ||
    typeof raw.revision !== 'number' ||
    !isStr(raw.status, 32) ||
    !isStr(raw.reasonCode, 64) ||
    !isStr(raw.digest, 128) ||
    !isStr(raw.createdAt, 40)
  ) {
    return { ok: false, reason: 'audit_event_fields_invalid' }
  }
  return {
    ok: true,
    data: {
      eventId: raw.eventId,
      eventType: raw.eventType,
      organizationId: raw.organizationId,
      actorId: raw.actorId,
      targetId: raw.targetId,
      revision: raw.revision,
      status: raw.status,
      reasonCode: raw.reasonCode,
      digest: raw.digest,
      createdAt: raw.createdAt,
    },
  }
}

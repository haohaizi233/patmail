// Pure Phase 15.0 enterprise release approval & synthetic authorization contracts.
// Zero Vue, DOM, Three.js, IndexedDB, chrome.storage, fetch, compiler, runtime, or telemetry imports.

export const ENTERPRISE_ARTIFACT_KIND = 'ocean-approval-artifact' as const
export const ENTERPRISE_SUBMISSION_KIND = 'ocean-enterprise-submission' as const
export const ENTERPRISE_DECISION_KIND = 'ocean-enterprise-approval' as const
export const ENTERPRISE_AUTH_KIND = 'ocean-execution-authorization' as const
export const ENTERPRISE_RECEIPT_KIND = 'ocean-authorization-receipt' as const

export const SYNTHETIC_AUTH_PURPOSE = 'ocean.authorization.synthetic-redemption.v1' as const
export const PRODUCTION_EXEC_PURPOSE = 'ocean.authorization.production-execution.v1' as const

export const ENTERPRISE_CONTROL_KINDS: ReadonlySet<string> = new Set([
  ENTERPRISE_ARTIFACT_KIND,
  ENTERPRISE_SUBMISSION_KIND,
  ENTERPRISE_DECISION_KIND,
  ENTERPRISE_AUTH_KIND,
  ENTERPRISE_RECEIPT_KIND,
])

export const OCEAN_ERROR_CODES = Object.freeze({
  OCEAN_CONTROL_DISABLED: 'OCEAN_CONTROL_DISABLED',
  OCEAN_IDENTITY_UNVERIFIED: 'OCEAN_IDENTITY_UNVERIFIED',
  OCEAN_SCOPE_DENIED: 'OCEAN_SCOPE_DENIED',
  OCEAN_ARTIFACT_UNVERIFIED: 'OCEAN_ARTIFACT_UNVERIFIED',
  OCEAN_INVALID_PAYLOAD: 'OCEAN_INVALID_PAYLOAD',
  OCEAN_POLICY_STALE: 'OCEAN_POLICY_STALE',
  OCEAN_APPROVAL_CONFLICT: 'OCEAN_APPROVAL_CONFLICT',
  OCEAN_SELF_REVIEW_FORBIDDEN: 'OCEAN_SELF_REVIEW_FORBIDDEN',
  OCEAN_QUORUM_NOT_MET: 'OCEAN_QUORUM_NOT_MET',
  OCEAN_AUTH_EXPIRED: 'OCEAN_AUTH_EXPIRED',
  OCEAN_AUTH_REVOKED: 'OCEAN_AUTH_REVOKED',
  OCEAN_AUTH_REPLAY: 'OCEAN_AUTH_REPLAY',
  OCEAN_AUTH_BINDING_MISMATCH: 'OCEAN_AUTH_BINDING_MISMATCH',
  OCEAN_AUTH_UNAVAILABLE: 'OCEAN_AUTH_UNAVAILABLE',
  OCEAN_RATE_LIMITED: 'OCEAN_RATE_LIMITED',
  OCEAN_PRODUCTION_EXECUTION_FORBIDDEN: 'OCEAN_PRODUCTION_EXECUTION_FORBIDDEN',
  OCEAN_NOT_FOUND: 'OCEAN_NOT_FOUND',
} as const)

export type OceanErrorCode = (typeof OCEAN_ERROR_CODES)[keyof typeof OCEAN_ERROR_CODES]

export type EnterpriseEvidenceTier = 'client_reported_synthetic' | 'server_verified_artifact'
export type EnterpriseSubmissionStatus = 'SUBMITTED' | 'IN_REVIEW' | 'APPROVED' | 'REJECTED' | 'WITHDRAWN'
export type EnterpriseValidityStatus = 'CURRENT' | 'STALE' | 'REVOKED'
export type EnterpriseAuthState = 'ISSUED' | 'REDEEMED' | 'REVOKED' | 'EXPIRED'
export type EnterpriseRiskLevel = 'low' | 'medium' | 'high' | 'denied'

export type ArtifactBindingV1 =
  | { readonly source: 'input'; readonly inputId: string; readonly name: string }
  | { readonly source: 'step'; readonly stepId: string; readonly path: string }
  | { readonly source: 'const'; readonly valueKind: 'field_identifier' | 'enum_token'; readonly token: string }

export interface ArtifactInputSpecV1 {
  readonly inputId: string
  readonly name: string
  readonly type: 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object' | 'enum'
  readonly required: boolean
}

export interface ArtifactStepSpecV1 {
  readonly stepId: string
  readonly capabilityId: string
  readonly capabilityVersion: number
  readonly bindings: Readonly<Record<string, ArtifactBindingV1>>
}

export interface ApprovalArtifactV1 {
  readonly schemaVersion: 1
  readonly kind: typeof ENTERPRISE_ARTIFACT_KIND
  readonly artifactId: string
  readonly graphContentId: string
  readonly catalogSignature: string
  readonly rulesVersion: string
  readonly inputs: readonly ArtifactInputSpecV1[]
  readonly steps: readonly ArtifactStepSpecV1[]
}

export interface EnterpriseCapabilitiesResponse {
  readonly schemaVersion: 1
  readonly controlEnabled: boolean
  readonly syntheticAuthEnabled: boolean
  readonly productionExecutionEnabled: false
  readonly organizationId: string
  readonly gateEpoch: number
  readonly policyRevision: number
  readonly policyDigest: string
  readonly requiredApprovals: number
  readonly authTtlSeconds: number
  readonly allowedCapabilities: readonly { readonly id: string; readonly version: number }[]
  readonly permissions: readonly string[]
}

export interface EnterpriseSubmissionSummary {
  readonly schemaVersion: 1
  readonly kind: typeof ENTERPRISE_SUBMISSION_KIND
  readonly submissionId: string
  readonly organizationId: string
  readonly departmentId: string
  readonly submitterActorId: string
  readonly revision: number
  readonly status: EnterpriseSubmissionStatus
  readonly validityStatus: EnterpriseValidityStatus
  readonly evidenceTier: EnterpriseEvidenceTier
  readonly executionAllowed: false
  readonly sourceReleaseId: string
  readonly sourceCandidateVersion: number
  readonly sourceCandidateRevision: number
  readonly sourceDesignId: string
  readonly sourceDesignVersion: number
  readonly sourceDesignRevision: number
  readonly artifactId: string
  readonly artifactDigest: string
  readonly policyRevision: number
  readonly riskLevel: EnterpriseRiskLevel
  readonly requiredApprovals: number
  readonly blockingCodes: readonly string[]
  readonly createdAt: string
  readonly updatedAt: string
}

export interface EnterpriseDecisionSummary {
  readonly schemaVersion: 1
  readonly kind: typeof ENTERPRISE_DECISION_KIND
  readonly approvalId: string
  readonly organizationId: string
  readonly submissionId: string
  readonly submissionRevision: number
  readonly artifactDigest: string
  readonly policyRevision: number
  readonly reviewerActorId: string
  readonly decision: 'APPROVED' | 'REJECTED'
  readonly reasonCode: string
  readonly note: string
  readonly decisionDigest: string
  readonly executionAllowed: false
  readonly decidedAt: string
}

export interface EnterpriseAuthorizationSummary {
  readonly schemaVersion: 1
  readonly kind: typeof ENTERPRISE_AUTH_KIND
  readonly grantId: string
  readonly organizationId: string
  readonly subjectActorId: string
  readonly installationId: string
  readonly submissionId: string
  readonly submissionRevision: number
  readonly sourceReleaseId: string
  readonly artifactDigest: string
  readonly policyRevision: number
  readonly gateEpoch: number
  readonly keyId: string
  readonly purpose: typeof SYNTHETIC_AUTH_PURPOSE
  readonly maxRedemptions: 1
  readonly state: EnterpriseAuthState
  readonly executionAllowed: false
  readonly issuedAt: string
  readonly expiresAt: string
}

export interface EnterpriseAuthorizationReceipt {
  readonly schemaVersion: 1
  readonly kind: typeof ENTERPRISE_RECEIPT_KIND
  readonly receiptId: string
  readonly grantId: string
  readonly organizationId: string
  readonly subjectActorId: string
  readonly installationId: string
  readonly submissionId: string
  readonly submissionRevision: number
  readonly artifactDigest: string
  readonly purpose: typeof SYNTHETIC_AUTH_PURPOSE
  readonly receiptKind: 'synthetic_authorization_validation'
  readonly executionOccurred: false
  readonly executorInvocations: 0
  readonly operationId: string
  readonly receiptDigest: string
  readonly redeemedAt: string
}

export interface EnterpriseAuditEvent {
  readonly eventId: string
  readonly eventType: string
  readonly organizationId: string
  readonly actorId: string
  readonly targetId: string
  readonly revision: number
  readonly status: string
  readonly reasonCode: string
  readonly digest: string
  readonly createdAt: string
}

export const ID_SUBMISSION_RE = /^ers_[a-zA-Z0-9_-]{4,64}$/
export const ID_APPROVAL_RE = /^eap_[a-zA-Z0-9_-]{4,64}$/
export const ID_AUTH_RE = /^eau_[a-zA-Z0-9_-]{4,64}$/
export const ID_RECEIPT_RE = /^ear_[a-zA-Z0-9_-]{4,64}$/
export const ID_ARTIFACT_RE = /^art_[a-zA-Z0-9_-]{4,64}$/
export const ID_BINDING_RE = /^bnd_[a-zA-Z0-9_-]{4,64}$/

const ENTERPRISE_ID_PREFIXES = ['ers_', 'eap_', 'eau_', 'ear_', 'art_'] as const

export function isEnterpriseControlId(value: unknown): boolean {
  if (typeof value !== 'string') return false
  return ENTERPRISE_ID_PREFIXES.some(prefix => value.startsWith(prefix))
}

export function isEnterpriseControlPayload(candidate: unknown): boolean {
  if (typeof candidate === 'string') return isEnterpriseControlId(candidate)
  if (!candidate || typeof candidate !== 'object') return false
  const rec = candidate as Record<string, unknown>
  if (typeof rec.kind === 'string' && ENTERPRISE_CONTROL_KINDS.has(rec.kind)) return true
  if (typeof rec.purpose === 'string' && (rec.purpose === SYNTHETIC_AUTH_PURPOSE || rec.purpose === PRODUCTION_EXEC_PURPOSE)) {
    return true
  }
  for (const key of ['id', 'workflowId', 'submissionId', 'approvalId', 'grantId', 'receiptId', 'artifactId']) {
    if (isEnterpriseControlId(rec[key])) return true
  }
  return false
}

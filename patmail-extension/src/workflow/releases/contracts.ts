// Pure Phase 14.9 Release Candidate (RC) contracts & non-executable state machine.
// Zero Vue, Three.js, DOM, IDB, chrome, network, runtime, telemetry, or recovery imports.

import type { DesignBindingV1, DesignCompatibilityStatus, DesignLifecycle, DesignRecordHealth } from '../designs/contracts'

export const RELEASE_SCHEMA_VERSION = 1 as const
export const RELEASE_ID_PREFIX = 'kr_' as const
export const RELEASE_OP_ID_PREFIX = 'krop_' as const
export const RELEASE_KIND = 'ocean-release-candidate' as const
export const QUALIFICATION_PLAN_KIND = 'ocean-release-qualification-plan' as const
export const RELEASE_POLICY_VERSION = 'release-eligibility-policy-v1' as const
export const RELEASE_MATRIX_VERSION = 'release-matrix-v1' as const
export const RELEASE_HONEST_DISCLAIMER =
  '受控合成试运行通过，未执行真实业务接口，不能替代生产集成测试' as const

export const RELEASE_LIMITS = {
  maxSteps: 32,
  maxInputs: 32,
  maxBindings: 128,
  maxContentBytes: 262_144,
  maxMetadataBytes: 16_384,
  maxCandidatesPerScope: 500,
  maxVersionsPerCandidate: 200,
  defaultPageSize: 20,
  maxPageSize: 100,
  ticketTtlMs: 60_000,
  maxJsonDepth: 12,
} as const

export type ReleaseEffectKind =
  | 'pure-computation'
  | 'manual-confirmation'
  | 'fixture-read'
  | 'business-read'
  | 'business-write'
  | 'artifact-preview'
  | 'artifact-bytes'
  | 'filesystem'
  | 'download'
  | 'external-notify'
  | 'telemetry'
  | 'recovery'
  | 'credential-access'
  | 'network'
  | 'unknown'

export type EffectVerificationLevel =
  | 'verified_by_code_and_test'
  | 'declared_only'
  | 'unverified'

export type ReleaseSandboxMode =
  | 'pure-local'
  | 'manual-pause'
  | 'fixture'
  | 'artifact-preview'
  | 'disabled'

export type ReleaseReviewPhase =
  | 'draft_review'
  | 'blocked'
  | 'eligible_for_confirmation'
  | 'pending_commit'
  | 'qualified'
  | 'conflict'
  | 'rejected'
  | 'cancelled'
  | 'stale'
  | 'revoked'

export type ReleasePersistedState = 'qualified' | 'revoked'
export type ReleaseEffectiveState = 'qualified' | 'stale' | 'revoked' | 'blocked'

export type ReleaseRevocationReason =
  | 'manual_revoke'
  | 'design_changed'
  | 'policy_changed'
  | 'security_concern'
  | 'superseded'

export type ReleaseStaleReason =
  | 'design_missing'
  | 'design_archived'
  | 'design_unhealthy'
  | 'design_incompatible'
  | 'design_version_changed'
  | 'design_revision_changed'
  | 'design_digest_changed'
  | 'graph_changed'
  | 'graph_unavailable'
  | 'catalog_changed'
  | 'rules_changed'
  | 'policy_version_changed'
  | 'policy_digest_changed'

export type ReleaseDiagnosticCategory =
  | 'gate'
  | 'scope'
  | 'design'
  | 'structure'
  | 'policy'
  | 'effect'
  | 'manual'
  | 'evidence'
  | 'stale'

export interface ReleaseDiagnostic {
  readonly code: string
  readonly severity: 'error' | 'warning' | 'info'
  readonly category: ReleaseDiagnosticCategory
  readonly stepId?: string
  readonly path?: string
  readonly message: string
  readonly nextAction?: string
}

export interface ReleaseStepCapabilityEvidence {
  readonly stepId: string
  readonly capabilityId: string
  readonly capabilityVersion: number
  readonly mode: ReleaseSandboxMode
  readonly status: 'succeeded'
}

export interface PersistedTrialEvidenceSummary {
  readonly schemaVersion: 1
  readonly evidenceLevel: 'synthetic_sandbox_only'
  readonly runId: string
  readonly completedAt: string
  readonly trialPolicyVersion: string
  readonly fixtureVersion: string
  readonly matrixVersion: string
  readonly designId: string
  readonly designVersion: number
  readonly designRevision: number
  readonly designContentDigest: string
  readonly planDigest: string
  readonly trialPlanDigest?: string
  readonly graphContentId: string
  readonly catalogSignature: string
  readonly rulesVersion: string
  readonly stepCount: number
  readonly succeededStepCount: number
  readonly manualConfirmedStepIds: readonly string[]
  readonly stepCapabilities: readonly ReleaseStepCapabilityEvidence[]
  readonly evidenceDigest: string
  readonly honestDisclaimer: typeof RELEASE_HONEST_DISCLAIMER
}

export interface QualificationPlanInput {
  readonly inputId: string
  readonly name: string
  readonly type: string
  readonly required: boolean
  readonly defaultValue?: unknown
}

export interface QualificationPlanStep {
  readonly stepId: string
  readonly title: string
  readonly capabilityId: string
  readonly capabilityVersion: number
  readonly mode: ReleaseSandboxMode
  readonly dependsOn: readonly string[]
  readonly bindings: Readonly<Record<string, DesignBindingV1>>
  readonly resolvedDefaults: Readonly<Record<string, unknown>>
  readonly declaredOutputItemFields?: Readonly<Record<string, readonly string[]>>
  readonly effectSet: readonly ReleaseEffectKind[]
  readonly verificationLevel: EffectVerificationLevel
  readonly requiredPermissionCategories: readonly string[]
  readonly evidenceRef: string
}

export interface QualificationPlan {
  readonly schemaVersion: 1
  readonly kind: typeof QUALIFICATION_PLAN_KIND
  readonly executionAllowed: false
  readonly designTitle: string
  readonly inputs: readonly QualificationPlanInput[]
  readonly inputNames: readonly string[]
  readonly steps: readonly QualificationPlanStep[]
  readonly effectSet: readonly ReleaseEffectKind[]
  readonly requiredPermissionCategories: readonly string[]
  readonly graphContentId: string
  readonly catalogSignature: string
  readonly rulesVersion: string
  readonly policyVersion: string
  readonly policyDigest: string
  readonly planDigest: string
}

export interface EligibilityBaseline {
  readonly designId: string
  readonly designVersion: number
  readonly designRevision: number
  readonly designContentDigest: string
  readonly planDigest: string
  readonly trialPlanDigest?: string
  readonly graphContentId: string
  readonly catalogSignature: string
  readonly rulesVersion: string
  readonly policyVersion: string
  readonly policyDigest: string
}

export interface ReleaseStepAssessment {
  readonly stepId: string
  readonly title: string
  readonly capabilityId: string
  readonly capabilityVersion: number
  readonly mode: ReleaseSandboxMode
  readonly eligible: boolean
  readonly requiresExtraAudit: boolean
  readonly effectSet: readonly ReleaseEffectKind[]
  readonly verificationLevel: EffectVerificationLevel
  readonly evidenceStatus: 'verified' | 'missing' | 'mismatch' | 'not_applicable'
  readonly conclusionLabel: string
  readonly reason: string
}

export interface EligibilityAssessment {
  readonly schemaVersion: 1
  readonly status: 'eligible_for_confirmation' | 'blocked'
  readonly canConfirm: boolean
  readonly executionAllowed: false
  readonly evidenceLevel: 'none' | 'synthetic_sandbox_only'
  readonly blockingItems: readonly ReleaseDiagnostic[]
  readonly reviewItems: readonly ReleaseDiagnostic[]
  readonly verifiedItems: readonly ReleaseDiagnostic[]
  readonly stepAssessments: readonly ReleaseStepAssessment[]
  readonly effectSummary: readonly ReleaseEffectKind[]
  readonly uncoveredCapabilities: readonly string[]
  readonly baseline: EligibilityBaseline
  readonly assessmentDigest: string
}

export interface ReleaseCandidateV1 {
  readonly schemaVersion: 1
  readonly kind: typeof RELEASE_KIND
  readonly releaseId: string
  readonly candidateVersion: number
  readonly title: string
  readonly designId: string
  readonly designVersion: number
  readonly designRevision: number
  readonly designContentDigest: string
  readonly frozenPlanDigest: string
  readonly policyVersion: string
  readonly policyDigest: string
  readonly catalogSignature: string
  readonly rulesVersion: string
  readonly graphContentId: string
  readonly candidateDigest: string
  readonly state: ReleasePersistedState
  readonly executionAllowed: false
  readonly createdAt: string
  readonly evidenceSummary: PersistedTrialEvidenceSummary
}

export interface ReleaseHead {
  readonly schemaVersion: 1
  readonly kind: typeof RELEASE_KIND
  readonly scopeKey: string
  readonly releaseId: string
  readonly title: string
  readonly designId: string
  readonly headCandidateVersion: number
  readonly revision: number
  readonly state: ReleasePersistedState
  readonly executionAllowed: false
  readonly designVersion: number
  readonly designRevision: number
  readonly designContentDigest: string
  readonly frozenPlanDigest: string
  readonly policyVersion: string
  readonly policyDigest: string
  readonly catalogSignature: string
  readonly rulesVersion: string
  readonly graphContentId: string
  readonly latestCandidateDigest: string
  readonly evidenceLevel: 'synthetic_sandbox_only'
  readonly createdAt: string
  readonly updatedAt: string
  readonly revokedAt?: string
  readonly revocationReason?: ReleaseRevocationReason
  readonly revokedNote?: string
}

export interface ReleaseVersionRecord {
  readonly schemaVersion: 1
  readonly kind: typeof RELEASE_KIND
  readonly scopeKey: string
  readonly releaseId: string
  readonly candidateVersion: number
  readonly revision: number
  readonly parentCandidateVersion: number | null
  readonly title: string
  readonly designId: string
  readonly designVersion: number
  readonly designRevision: number
  readonly designContentDigest: string
  readonly frozenPlanDigest: string
  readonly policyVersion: string
  readonly policyDigest: string
  readonly catalogSignature: string
  readonly rulesVersion: string
  readonly graphContentId: string
  readonly candidateDigest: string
  readonly state: ReleasePersistedState
  readonly executionAllowed: false
  readonly createdAt: string
  readonly evidenceSummary: PersistedTrialEvidenceSummary
}

export interface ReleaseReceipt {
  readonly schemaVersion: 1
  readonly scopeKey: string
  readonly operationId: string
  readonly intent: 'create_rc' | 'append_rc' | 'revoke_rc'
  readonly releaseId: string
  readonly candidateVersion: number
  readonly revision: number
  readonly requestDigest: string
  readonly resultState: ReleasePersistedState
  readonly createdAt: string
}

export interface ReleaseTransitionEvent {
  readonly schemaVersion: 1
  readonly scopeKey: string
  readonly releaseId: string
  readonly transitionSeq: number
  readonly candidateVersion: number
  readonly fromState: ReleasePersistedState | 'none'
  readonly toState: ReleasePersistedState
  readonly reason?: ReleaseRevocationReason
  readonly note?: string
  readonly operationId: string
  readonly createdAt: string
}

export type ReleaseRecordHealth =
  | { readonly status: 'ok' }
  | { readonly status: 'missing_head'; readonly reason: string }
  | { readonly status: 'missing_version'; readonly candidateVersion: number; readonly reason: string }
  | { readonly status: 'unsupported_schema'; readonly schemaVersion: unknown; readonly reason: string }
  | { readonly status: 'corrupted'; readonly reason: string }

export type ReleaseErrorCode =
  | 'RELEASE_GATE_DISABLED'
  | 'RELEASE_SCOPE_INVALID'
  | 'RELEASE_NOT_FOUND'
  | 'RELEASE_VALIDATION_FAILED'
  | 'RELEASE_SIZE_LIMIT_EXCEEDED'
  | 'RELEASE_LIMIT_EXCEEDED'
  | 'RELEASE_CONFLICT'
  | 'RELEASE_IDEMPOTENCY_CONFLICT'
  | 'RELEASE_ALREADY_REVOKED'
  | 'RELEASE_TICKET_INVALID'
  | 'RELEASE_EVIDENCE_INVALID'
  | 'RELEASE_STORAGE_QUOTA'
  | 'RELEASE_STORAGE_ABORTED'
  | 'RELEASE_STORAGE_UNAVAILABLE'
  | 'RELEASE_EXECUTION_NOT_AUTHORIZED'

export type ReleaseOperationResult<T> =
  | { readonly ok: true; readonly data: T }
  | {
      readonly ok: false
      readonly code: ReleaseErrorCode
      readonly message: string
      readonly currentHead?: ReleaseHead
      readonly operationId?: string
    }

export interface ReleaseGraphLocateTarget {
  readonly mode: 'release-review'
  readonly designId: string
  readonly designVersion: number
  readonly releaseId?: string
  readonly graphContentId: string
  readonly catalogSignature: string
  readonly rulesVersion: string
  readonly capabilityIds: readonly string[]
  readonly stepStatuses: Readonly<Record<string, 'eligible' | 'blocked'>>
  readonly steps: readonly {
    readonly stepId: string
    readonly title: string
    readonly capabilityId: string
    readonly capabilityVersion: number
    readonly status: 'eligible' | 'blocked'
  }[]
  readonly focusStepId?: string
  readonly label: string
}

export interface ReleaseLiveContext {
  readonly designHead: {
    readonly designId: string
    readonly headVersion: number
    readonly revision: number
    readonly contentDigest: string
    readonly lifecycle: DesignLifecycle
    readonly compatibilityStatus: DesignCompatibilityStatus
  } | null
  readonly designHealth: DesignRecordHealth
  readonly graphContentId: string
  readonly catalogSignature: string
  readonly rulesVersion: string
  readonly policyVersion: string
  readonly policyDigest: string
}

const RELEASE_ID_RE = /^kr_[a-zA-Z0-9_-]{4,80}$/
const RELEASE_OP_ID_RE = /^krop_[a-zA-Z0-9_-]{4,96}$/

export function isValidReleaseId(value: unknown): value is string {
  return typeof value === 'string' && RELEASE_ID_RE.test(value)
}

export function isValidReleaseOperationId(value: unknown): value is string {
  return typeof value === 'string' && RELEASE_OP_ID_RE.test(value)
}

const PLACEHOLDER_GRAPH_CONTENT_IDS = new Set([
  'graph-current',
  'unknown',
  'default',
  'pending',
  'none',
  'null',
  'undefined',
  'loading',
  'unavailable',
])

/** Fail-closed check for authoritative graphContentId (rejects placeholders and control/whitespace chars). */
export function isValidAuthoritativeGraphContentId(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!trimmed || trimmed !== value || trimmed.length > 128) return false
  if (PLACEHOLDER_GRAPH_CONTENT_IDS.has(trimmed.toLowerCase())) return false
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i)
    if (code <= 0x20 || code === 0x7f) return false
  }
  return true
}

const ALLOWED_TRANSITIONS: Readonly<Record<ReleaseReviewPhase, ReadonlySet<ReleaseReviewPhase>>> = {
  draft_review: new Set(['blocked', 'eligible_for_confirmation', 'cancelled']),
  blocked: new Set(['draft_review', 'cancelled']),
  eligible_for_confirmation: new Set(['pending_commit', 'blocked', 'draft_review', 'cancelled']),
  pending_commit: new Set(['qualified', 'conflict', 'rejected', 'cancelled']),
  qualified: new Set(['stale', 'revoked']),
  stale: new Set(['draft_review', 'revoked']),
  revoked: new Set([]),
  conflict: new Set(['draft_review', 'cancelled']),
  rejected: new Set(['draft_review', 'cancelled']),
  cancelled: new Set(['draft_review']),
}

/** Strict state-machine guard forbidding arbitrary state jumps and revoked -> qualified. */
export function canTransitionReleaseState(from: ReleaseReviewPhase, to: ReleaseReviewPhase): boolean {
  return ALLOWED_TRANSITIONS[from]?.has(to) ?? false
}

/**
 * Detect any Phase 14.9 Release Candidate or Qualification Plan reference
 * (plus design/trial markers) for defense-in-depth at legacy compile/run/catalog/template/recovery boundaries.
 */
const ENTERPRISE_CONTROL_BLOCKED_PREFIXES = ['ers_', 'eap_', 'eau_', 'ear_', 'art_'] as const
const ENTERPRISE_CONTROL_BLOCKED_KINDS: ReadonlySet<string> = new Set([
  'ocean-approval-artifact',
  'ocean-enterprise-submission',
  'ocean-enterprise-approval',
  'ocean-execution-authorization',
  'ocean-authorization-receipt',
])

function isEnterpriseControlMarker(value: unknown): boolean {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  return (
    ENTERPRISE_CONTROL_BLOCKED_PREFIXES.some(prefix => trimmed.startsWith(prefix)) ||
    ENTERPRISE_CONTROL_BLOCKED_KINDS.has(trimmed) ||
    trimmed === 'ocean.authorization.synthetic-redemption.v1' ||
    trimmed === 'ocean.authorization.production-execution.v1'
  )
}

export function isReleaseCandidateRef(candidate: unknown): boolean {
  if (typeof candidate === 'string') {
    const trimmed = candidate.trim()
    return (
      trimmed.startsWith(RELEASE_ID_PREFIX) ||
      trimmed.startsWith(RELEASE_OP_ID_PREFIX) ||
      trimmed === RELEASE_KIND ||
      trimmed === QUALIFICATION_PLAN_KIND ||
      isEnterpriseControlMarker(trimmed)
    )
  }
  if (!candidate || typeof candidate !== 'object') return false
  const rec = candidate as Record<string, unknown>
  if (
    rec.kind === RELEASE_KIND ||
    rec.kind === QUALIFICATION_PLAN_KIND ||
    (typeof rec.kind === 'string' && ENTERPRISE_CONTROL_BLOCKED_KINDS.has(rec.kind))
  ) {
    return true
  }
  if (rec.executionAllowed === false) return true
  if (isEnterpriseControlMarker(rec.purpose)) return true
  if (typeof rec.id === 'string' && isReleaseCandidateRef(rec.id)) return true
  if (typeof rec.releaseId === 'string' && rec.releaseId.trim().length > 0) return true
  if (typeof rec.workflowId === 'string' && isReleaseCandidateRef(rec.workflowId)) return true
  if (typeof rec.operationId === 'string' && rec.operationId.startsWith(RELEASE_OP_ID_PREFIX)) return true
  if (typeof rec.frozenPlanDigest === 'string' && rec.frozenPlanDigest.length > 0) return true
  if (rec.qualificationPlan !== undefined) return true
  for (const key of ['submissionId', 'approvalId', 'grantId', 'receiptId', 'artifactId']) {
    if (isEnterpriseControlMarker(rec[key])) return true
  }
  return false
}

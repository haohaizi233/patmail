// Pure Phase 14.9 Release Candidate repository port & fault-injection contract.

import type { ReleaseCommitPermit } from './commit-permit'
import type {
  EligibilityAssessment,
  PersistedTrialEvidenceSummary,
  ReleaseHead,
  ReleaseOperationResult,
  ReleasePersistedState,
  ReleaseReceipt,
  ReleaseRecordHealth,
  ReleaseRevocationReason,
  ReleaseTransitionEvent,
  ReleaseVersionRecord,
} from './contracts'
import type { TrustedDesignScope } from './scope'

export interface ReleaseListOptions {
  readonly designId?: string
  readonly state?: ReleasePersistedState | 'all'
  readonly page?: number
  readonly pageSize?: number
}

export interface ReleaseHeadListItem {
  readonly releaseId: string
  readonly head: ReleaseHead | null
  readonly health: ReleaseRecordHealth
}

export interface ReleaseListPage {
  readonly items: readonly ReleaseHeadListItem[]
  readonly total: number
  readonly page: number
  readonly pageSize: number
  readonly hasMore: boolean
}

export interface ReleaseVersionListOptions {
  readonly page?: number
  readonly pageSize?: number
}

export interface ReleaseVersionSummary {
  readonly candidateVersion: number
  readonly revision: number
  readonly parentCandidateVersion: number | null
  readonly state: ReleasePersistedState
  readonly designVersion: number
  readonly designRevision: number
  readonly policyVersion: string
  readonly candidateDigest: string
  readonly createdAt: string
  readonly health: ReleaseRecordHealth
}

export interface ReleaseVersionListPage {
  readonly items: readonly ReleaseVersionSummary[]
  readonly total: number
  readonly page: number
  readonly pageSize: number
  readonly hasMore: boolean
}

export interface ReleaseLoadedRecord {
  readonly head: ReleaseHead | null
  readonly version: ReleaseVersionRecord | null
  readonly transitions: readonly ReleaseTransitionEvent[]
  readonly health: ReleaseRecordHealth
}

export interface ReleaseMutationCommit {
  readonly status: 'committed'
  readonly head: ReleaseHead
  readonly version?: ReleaseVersionRecord
  readonly receipt: ReleaseReceipt
  readonly idempotentReplay: boolean
}

export interface CreateReleaseCandidateInput {
  readonly scope: TrustedDesignScope
  readonly releaseId: string
  readonly operationId: string
  readonly intent?: 'create_rc' | 'append_rc'
  readonly expectedRevision?: number
  readonly expectedCandidateVersion?: number
  readonly commitPermit?: ReleaseCommitPermit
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
  readonly evidenceSummary: PersistedTrialEvidenceSummary
  readonly assessment: EligibilityAssessment
}

export interface RevokeReleaseCandidateInput {
  readonly scope: TrustedDesignScope
  readonly releaseId: string
  readonly operationId: string
  readonly expectedRevision: number
  readonly reason: ReleaseRevocationReason
  readonly note?: string
  readonly commitPermit?: ReleaseCommitPermit
}

export interface ReleaseRepositoryLimits {
  readonly maxCandidatesPerScope: number
  readonly maxVersionsPerCandidate: number
}

export interface ReleaseIdbFaultHooks {
  readonly afterVersionAdd?: (ctx: { op: string; releaseId: string; version: number; abort: () => void }) => void
  readonly afterHeadPut?: (ctx: { op: string; releaseId: string; version: number; abort: () => void }) => void
  readonly afterReceiptPut?: (ctx: { op: string; releaseId: string; operationId: string; abort: () => void }) => void
  readonly mapError?: (error: unknown, op: string) => unknown
}

export interface ReleaseRepository {
  list(scope: TrustedDesignScope, options?: ReleaseListOptions): Promise<ReleaseOperationResult<ReleaseListPage>>
  listLatestByDesignIds?(
    scope: TrustedDesignScope,
    designIds: readonly string[],
  ): Promise<ReleaseOperationResult<Readonly<Record<string, ReleaseHeadListItem | null>>>>
  load(
    scope: TrustedDesignScope,
    releaseId: string,
    candidateVersion?: number,
  ): Promise<ReleaseOperationResult<ReleaseLoadedRecord>>
  listVersions(
    scope: TrustedDesignScope,
    releaseId: string,
    options?: ReleaseVersionListOptions,
  ): Promise<ReleaseOperationResult<ReleaseVersionListPage>>
  create(input: CreateReleaseCandidateInput): Promise<ReleaseOperationResult<ReleaseMutationCommit>>
  revoke(input: RevokeReleaseCandidateInput): Promise<ReleaseOperationResult<ReleaseMutationCommit>>
  resolveReceipt(
    scope: TrustedDesignScope,
    operationId: string,
  ): Promise<ReleaseOperationResult<ReleaseReceipt | null>>
  close(): void
}

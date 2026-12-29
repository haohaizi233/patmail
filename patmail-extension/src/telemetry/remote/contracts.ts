/**
 * Contracts for Phase 12.4 remote telemetry sync commands (W2-W5).
 * Strictly limited to FLUSH_PENDING and RECONCILE_RETAINED.
 */

export type RemoteCommandType = 'FLUSH_PENDING' | 'RECONCILE_RETAINED'

export interface RemoteCommandIdentityScopeClause {
  subjectRef: string
  bindingVersion: number
  departmentObservationRefs?: string[]
  fromInclusive?: string
  toExclusive?: string
}

export interface RemoteCommandIdentityScope {
  scopeVersion: number
  match: 'any_clause'
  clauses: RemoteCommandIdentityScopeClause[]
}

export interface RemoteCommandEventFilter {
  occurredFrom?: string | null
  occurredTo?: string | null
  timezone?: string
  workflowIds: string[]
  identityScope?: RemoteCommandIdentityScope | null
}

export interface ClaimedRemoteCommand {
  commandId: string
  type: RemoteCommandType
  protocolVersion: number
  filter: RemoteCommandEventFilter
  issuedAt: string
  expiresAt: string
  leaseGeneration: number
  leaseUntil: string
  attempt: number
  policyRevision: number
}

export interface RemoteCommandCohortRecord {
  commandId: string
  filter: RemoteCommandEventFilter
  highWaterSeq: number
  targetEventIds: string[]
  targetCount: number
  blockingInFlightCount: number
  quarantinedMatchingCount: number
  settledAcceptedIds: string[]
  settledDuplicateIds: string[]
  settledQuarantinedIds: string[]
  physicalAttempts: number
  createdAtMs: number
  updatedAtMs: number
}

export interface RemoteCommandPendingFinish {
  commandId: string
  leaseGeneration: number
  attempt: number
  resultStatus: 'succeeded' | 'empty' | 'partial' | 'failed' | 'paused_busy' | 'cancelled' | 'unsupported'
  highWaterSeq: number
  targetCount: number
  acceptedCount: number
  duplicateCount: number
  pendingCount: number
  inFlightCount: number
  quarantinedCount: number
  deadLetterCount: number
  missingCount: number
  syncSessionId?: string
  errorCode?: string
  waitReason?: string
  reconcileSummary?: Record<string, unknown>
}

export interface RemoteCommandStateRecord {
  id: 'singleton'
  nextPollAtMs: number
  lastSuccessfulPollAtMs?: number
  deferredUntilMs?: number
  activeCommand?: ClaimedRemoteCommand | null
  pendingClaimRequestId?: string | null
  pendingFinish?: RemoteCommandPendingFinish | null
  progressSeq: number
  consecutivePollFailures: number
  lastErrorCode?: string
  unsupportedBackoffUntilMs?: number
  lastCompletedSummary?: {
    commandId: string
    type: RemoteCommandType
    status: string
    acceptedCount: number
    duplicateCount: number
    remainingCount: number
    completedAtMs: number
    errorCode?: string
    localExpectedStatus?: string
    reconcileSummary?: {
      scannedCount: number
      existingCount: number
      initialMissingCount: number
      recoveredCount: number
      remainingMissingCount: number
      unrecoverableCount: number
    }
  } | null
}

export interface RetainedEventRef {
  eventId: string
  occurredAt: string
  workflowId?: string
  sequence: number
  payloadDigest?: string
  subjectRef?: string
  bindingVersion?: number
  departmentObservationRef?: string
}

export interface RemoteFlushExecutionContext {
  command: ClaimedRemoteCommand
  syncSessionId: string
  maxBatchEvents: number
  maxBatchBytes: number
  shouldContinue: () => boolean | Promise<boolean>
  onBatchSettled?: (progress: {
    highWaterSeq: number
    targetCount: number
    acceptedCount: number
    duplicateCount: number
    pendingCount: number
    inFlightCount: number
    quarantinedCount: number
    deadLetterCount: number
    missingCount: number
    batchIndex: number
  }) => Promise<{ cancelRequested?: boolean; policyDisabled?: boolean; expired?: boolean; leaseUntil?: string } | void>
}

export interface RemoteFlushResult {
  status: 'succeeded' | 'empty' | 'partial' | 'paused_busy' | 'cancelled' | 'failed' | 'paused_auth' | 'offline' | 'skipped_busy'
  syncSessionId: string
  highWaterSeq: number
  targetCount: number
  acceptedCount: number
  duplicateCount: number
  pendingCount: number
  inFlightCount: number
  quarantinedCount: number
  deadLetterCount: number
  missingCount: number
  uploadedBatches: number
  errorCode?: string
  retryAfterMs?: number
  waitReason?: string
}

export const REMOTE_SYNC_POLL_ALARM = 'patmail.telemetry.remote_poll'
export const REMOTE_SYNC_RECHECK_ALARM = 'patmail.telemetry.remote_recheck'
export const REMOTE_SYNC_PROTOCOL_VERSION = 1 as const

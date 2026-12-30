/**
 * Versioned Telemetry Event Protocol (TelemetryEventV1) and supporting contracts.
 * Offline-first, strictly allow-listed, compatible with Chrome 108+.
 */

export const TELEMETRY_SCHEMA_VERSION = 1 as const
export const TELEMETRY_PROTOCOL_VERSION = 1 as const
export const TELEMETRY_DB_NAME = 'patmail-telemetry'
export const TELEMETRY_DB_VERSION = 3

export const TELEMETRY_MAX_STRING_LEN = 256
export const TELEMETRY_MAX_ATTRIBUTES = 32
export const TELEMETRY_MAX_METRICS = 24
export const TELEMETRY_MAX_EVENT_BYTES = 8 * 1024
export const TELEMETRY_DEFAULT_MAX_BATCH_EVENTS = 250
export const TELEMETRY_DEFAULT_MAX_BATCH_BYTES = 256 * 1024
export const TELEMETRY_DEFAULT_ACK_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
export const TELEMETRY_DEFAULT_MAX_EVENTS_SOFT = 10_000
export const TELEMETRY_DEFAULT_LEASE_MS = 5 * 60 * 1000

export type TelemetrySeverity = 'debug' | 'info' | 'warning' | 'error' | 'critical'
export type TelemetrySource = 'extension' | 'background' | 'desktop'
export type TelemetryEventClass = 'audit' | 'performance' | 'diagnostic' | 'health'

export type TelemetryOutcome =
  | 'started'
  | 'running'
  | 'success'
  | 'no_op'
  | 'partial_success'
  | 'failed'
  | 'cancelled'
  | 'interrupted'
  | 'blocked'
  | 'unknown'
  | 'waiting_for_confirmation'
  | 'recovered'
  | 'skipped'

export type TelemetryCertainty = 'confirmed' | 'unconfirmed' | 'not_applicable'
export type TelemetrySideEffectState = 'not_sent' | 'sent' | 'verified' | 'unknown'

export type TelemetryErrorCategory =
  | 'AUTHENTICATION'
  | 'SESSION_CHANGED'
  | 'SESSION_EXPIRED'
  | 'NETWORK'
  | 'HTTP_ERROR'
  | 'TIMEOUT'
  | 'RATE_LIMITED'
  | 'UPSTREAM_PLATFORM'
  | 'INPUT_VALIDATION'
  | 'BUSINESS_VALIDATION'
  | 'PARSER_ERROR'
  | 'DATA_MAPPING'
  | 'FILE_IO'
  | 'DOWNLOAD_INTERRUPTED'
  | 'WAL_PENDING'
  | 'RECEIPT_UNKNOWN'
  | 'SAFETY_GATE'
  | 'USER_CANCELLED'
  | 'MODEL_ERROR'
  | 'INTERNAL_ERROR'
  | 'UNKNOWN'

export type TelemetryEventType =
  // Workflow lifecycle
  | 'workflow.opened'
  | 'workflow.started'
  | 'workflow.completed'
  | 'workflow.failed'
  | 'workflow.cancelled'
  | 'workflow.interrupted'
  | 'workflow.blocked'
  | 'workflow.resumed'
  | 'workflow.partially_completed'
  // Step / Span lifecycle
  | 'step.started'
  | 'step.completed'
  | 'step.failed'
  | 'step.skipped'
  | 'step.blocked'
  | 'step.retried'
  // Business unit outcomes
  | 'business.item.detected'
  | 'business.item.processed'
  | 'business.item.verified'
  | 'business.item.failed'
  | 'business.item.skipped'
  | 'business.item.pending'
  | 'business.item.unknown'
  // API request lifecycle
  | 'api.request.started'
  | 'api.request.completed'
  | 'api.request.failed'
  | 'api.request.timeout'
  // WAL & recovery
  | 'wal.intent.persisted'
  | 'wal.request.dispatched'
  | 'wal.receipt.received'
  | 'wal.receipt.verified'
  | 'wal.pending_verification'
  | 'wal.not_sent'
  | 'recovery.started'
  | 'recovery.resumed'
  | 'recovery.completed'
  | 'recovery.blocked'
  // AI agent
  | 'agent.request.started'
  | 'agent.request.completed'
  | 'agent.request.failed'
  | 'agent.model.failover'
  | 'agent.validation.failed'
  // Download & file parsing
  | 'download.started'
  | 'download.completed'
  | 'download.failed'
  | 'download.interrupted'
  | 'file.parse.started'
  | 'file.parse.completed'
  | 'file.parse.failed'
  // Sync health (never triggers remote recursion)
  | 'sync.started'
  | 'sync.completed'
  | 'sync.failed'
  | 'sync.backlog_detected'
  | 'sync.authentication_expired'

export type OutboxStatus = 'pending' | 'in_flight' | 'acknowledged' | 'quarantined'

export interface TelemetryReleaseInfo {
  extensionVersion?: string
  desktopVersion?: string
  buildId?: string
  browserMajorVersion?: number
  compatibilityTarget?: string
}

export type TelemetryAttributionState =
  | 'confirmed_local'
  | 'pending_mapping'
  | 'resolved'
  | 'unknown'
  | 'conflict'
  | 'legacy'
  | 'system'

export interface TelemetryActorInfo {
  pseudonymousUserId?: string
  departmentId?: string
  roleId?: string
  sourceSystemId?: string
  subjectRef?: string
  bindingVersion?: number
  departmentObservationRef?: string
  attributionState?: TelemetryAttributionState
}

export interface TelemetryWorkflowInfo {
  workflowId: string
  workflowVersion?: string
  categoryId?: string
  runId?: string
  parentRunId?: string
  attemptId?: string
}

export interface TelemetryTraceInfo {
  traceId: string
  spanId?: string
  parentSpanId?: string
  requestId?: string
  executionId?: string
  stepId?: string
  capabilityId?: string
}

export interface TelemetryOutcomeInfo {
  status: TelemetryOutcome
  durationMs?: number
  errorCode?: string
  errorCategory?: TelemetryErrorCategory
  certainty?: TelemetryCertainty
  sideEffectState?: TelemetrySideEffectState
}

export interface TelemetryEventV1 {
  schemaVersion: typeof TELEMETRY_SCHEMA_VERSION
  eventId: string
  installationId: string
  sequence: number
  occurredAt: string
  monotonicOffsetMs?: number
  eventType: TelemetryEventType
  eventClass?: TelemetryEventClass
  severity: TelemetrySeverity
  source: TelemetrySource
  release: TelemetryReleaseInfo
  actor?: TelemetryActorInfo
  workflow?: TelemetryWorkflowInfo
  trace?: TelemetryTraceInfo
  outcome?: TelemetryOutcomeInfo
  metrics?: Record<string, number>
  attributes?: Record<string, string | number | boolean>
}

export interface EnrollmentScopeSnapshot {
  organizationId?: string
  enrollmentGeneration?: number
  scopeRef?: string
  switching?: boolean
}

export type TelemetryEventInput = Omit<
  TelemetryEventV1,
  'schemaVersion' | 'eventId' | 'installationId' | 'sequence' | 'occurredAt' | 'release'
> & {
  eventId?: string
  occurredAt?: string
  release?: Partial<TelemetryReleaseInfo>
  /** Internal immutable catalog binding captured at event creation (stripped before wire serialization). */
  catalogBinding?: EventCatalogBinding
  /** Internal immutable enrollment scope captured at run/event creation (stripped before wire serialization). */
  enrollmentScope?: EnrollmentScopeSnapshot
  /** Internal marker preventing SDK from backfilling the current default actor onto an unresolved pre-existing event. */
  suppressDefaultActor?: boolean
  /** Internal non-wire map of per-client initiation snapshots captured when a request began. */
  initiationSnapshots?: ReadonlyMap<
    object,
    {
      actor?: TelemetryActorInfo
      actorUnresolved?: boolean
      enrollmentScope?: EnrollmentScopeSnapshot
      orgSwitchEpoch: number
    }
  >
}

export type CatalogIdentityState =
  | 'known'
  | 'legacy_unknown'
  | 'capture_unavailable'
  | 'invalid_reference'

export interface EventCatalogRef {
  schemaVersion: number
  catalogVersion: string
  catalogDigest: string
  extensionVersion: string
}

export interface EventCatalogBinding {
  readonly state: CatalogIdentityState
  readonly ref?: EventCatalogRef
  readonly capturedAtMs?: number
  readonly reason?: string
}

export function isValidEventCatalogRef(ref: unknown): ref is EventCatalogRef {
  if (!ref || typeof ref !== 'object' || Array.isArray(ref)) return false
  const r = ref as Record<string, unknown>
  if (typeof r.schemaVersion !== 'number' || !Number.isInteger(r.schemaVersion) || r.schemaVersion < 1) return false
  if (typeof r.catalogVersion !== 'string' || !r.catalogVersion.trim()) return false
  if (typeof r.catalogDigest !== 'string' || !r.catalogDigest.trim()) return false
  if (r.extensionVersion !== undefined && typeof r.extensionVersion !== 'string') return false
  return true
}

export function resolveEventCatalogBinding(
  binding?: EventCatalogBinding | null,
  legacyRef?: EventCatalogRef | null,
): EventCatalogBinding {
  if (binding && typeof binding === 'object') {
    if (binding.state === 'known') {
      if (isValidEventCatalogRef(binding.ref)) {
        return {
          state: 'known',
          ref: {
            schemaVersion: binding.ref.schemaVersion,
            catalogVersion: binding.ref.catalogVersion.trim(),
            catalogDigest: binding.ref.catalogDigest.trim(),
            extensionVersion: (binding.ref.extensionVersion || 'unknown').trim() || 'unknown',
          },
          ...(binding.capturedAtMs !== undefined ? { capturedAtMs: binding.capturedAtMs } : {}),
        }
      }
      return {
        state: 'invalid_reference',
        reason: 'malformed_known_catalog_ref',
        ...(binding.capturedAtMs !== undefined ? { capturedAtMs: binding.capturedAtMs } : {}),
      }
    }
    if (
      binding.state === 'legacy_unknown' ||
      binding.state === 'capture_unavailable' ||
      binding.state === 'invalid_reference'
    ) {
      return {
        state: binding.state,
        ...(binding.reason ? { reason: binding.reason } : {}),
        ...(binding.capturedAtMs !== undefined ? { capturedAtMs: binding.capturedAtMs } : {}),
      }
    }
    return {
      state: 'invalid_reference',
      reason: 'unknown_catalog_binding_state',
    }
  }
  if (legacyRef !== undefined && legacyRef !== null) {
    if (isValidEventCatalogRef(legacyRef)) {
      return {
        state: 'known',
        ref: {
          schemaVersion: legacyRef.schemaVersion,
          catalogVersion: legacyRef.catalogVersion.trim(),
          catalogDigest: legacyRef.catalogDigest.trim(),
          extensionVersion: (legacyRef.extensionVersion || 'unknown').trim() || 'unknown',
        },
      }
    }
    return {
      state: 'invalid_reference',
      reason: 'malformed_legacy_catalog_ref',
    }
  }
  return {
    state: 'legacy_unknown',
    reason: 'missing_catalog_binding',
  }
}

export function catalogBindingKey(binding: EventCatalogBinding): string {
  if (binding.state === 'known' && isValidEventCatalogRef(binding.ref)) {
    const r = binding.ref
    return `known|${r.schemaVersion}|${r.catalogVersion}|${r.catalogDigest}|${r.extensionVersion || ''}`
  }
  return binding.state
}

export interface RecoveryAuditEntry {
  atMs: number
  action: string
  reason: string
}

export interface OutboxRecord {
  eventId: string
  sequence: number
  installationId: string
  organizationId?: string
  enrollmentGeneration?: number
  status: OutboxStatus
  event: TelemetryEventV1
  byteSize: number
  createdAtMs: number
  updatedAtMs: number
  batchId?: string
  leaseExpiresAtMs?: number
  acknowledgedAtMs?: number
  retryCount: number
  lastErrorCode?: string
  desktopMirrored?: boolean
  catalogRef?: EventCatalogRef
  catalogBinding?: EventCatalogBinding
  recoverableCompatibility?: boolean
  recoveryAudit?: RecoveryAuditEntry[]
}

export interface SyncBatchRecord {
  batchId: string
  installationId: string
  organizationId?: string
  enrollmentGeneration?: number
  firstSequence: number
  lastSequence: number
  eventIds: string[]
  status: 'in_flight' | 'completed' | 'partial' | 'failed'
  createdAtMs: number
  updatedAtMs: number
  attemptCount: number
  lastError?: string
  catalogRef?: EventCatalogRef
  catalogBinding?: EventCatalogBinding
}

export interface WorkflowRunStateRecord {
  runId: string
  workflowId: string
  attemptId: string
  traceId: string
  organizationId?: string
  enrollmentGeneration?: number
  status: TelemetryOutcome
  startedAtMs: number
  updatedAtMs: number
  completedAtMs?: number
  itemDetected: number
  itemProcessed: number
  itemVerified: number
  itemFailed: number
  itemSkipped: number
  itemUnknown: number
}

export interface DeadLetterEventRecord {
  eventId: string
  reason: string
  errorCode: string
  quarantinedAtMs: number
  event: TelemetryEventV1
  catalogRef?: EventCatalogRef
  catalogBinding?: EventCatalogBinding
  recoverableCompatibility?: boolean
  recoveryAudit?: RecoveryAuditEntry[]
}

export interface StorageHealthRecord {
  id: 'singleton'
  dbVersion: number
  dataGapDetected: boolean
  dataGapReason?: string
  droppedDebugCount: number
  droppedCriticalCount: number
  lastError?: string
  updatedAtMs: number
}

export interface PendingSyncSessionReceipt {
  receipt: TelemetrySyncSessionReceipt
  attempts: number
  nextRetryAtMs: number
  lastError?: string
  emptyCheckKey?: string
}

export interface SyncStateRecord {
  id: 'singleton'
  lastSyncAttemptAtMs?: number
  lastSuccessfulSyncAtMs?: number
  nextScheduledSyncAtMs?: number
  nextRetryAtMs?: number
  lastSyncError?: string
  consecutiveFailures: number
  authPaused: boolean
  lastSyncedWindowKey?: string
  missedWindowDetected: boolean
  activeBatchId?: string
  lastSyncErrorCode?: string
  catalogIdentityUnavailable?: boolean
  lastServerCatalogVersion?: string
  lastServerCatalogDigest?: string
  lastCatalogStatus?: string
  serverIdentityProtocol?: 'supported' | 'unsupported' | 'unknown'
  serverIdentityCheckedAtMs?: number
  identityProtocolIncompatible?: boolean
  lastReceiptRecoveryAtMs?: number
  scanResumeAfterSequence?: number
  pendingRetryRootTrigger?: 'scheduled' | 'manual' | 'catchup'
  pendingRetryParentSessionId?: string
  lastSyncSessionId?: string
  lastAppliedPolicyRevision?: number
  lastEmptyCheckKey?: string
  lastEmptyCheckSessionId?: string
  pendingSyncReceipts?: PendingSyncSessionReceipt[]
}

export interface InstallationRecord {
  id: 'singleton'
  installationId: string
  organizationId?: string
  enrollmentGeneration?: number
  scopeRef?: string
  lastOrgSwitchAtMs?: number
  actorEpoch?: number
  createdAtMs: number
  nextSequence: number
  extensionVersion: string
  compatibilityTarget: string
  enrolled: boolean
  credentialId?: string
}

export interface RetryPolicy {
  baseDelayMs: number
  maxDelayMs: number
  maxAttempts: number
  jitterRatio: number
}

export interface TelemetrySyncPolicy {
  enabled: boolean
  endpointUrl: string
  timezone: string
  windowStart: string
  windowEnd: string
  maxBatchEvents: number
  maxBatchBytes: number
  maxConcurrentUploads: number
  jitterMinutes: number
  retryPolicy: RetryPolicy
  syncOnManualRequest: boolean
  catchUpMissedWindow: boolean
  enableCompression: boolean
  /** Rollback switch: set false to suppress scheduled empty-check receipts without touching local outbox. */
  enableEmptyCheckReceipt?: boolean
  ackRetentionMs: number
  maxEventsSoftLimit: number
}

export const DEFAULT_TELEMETRY_SYNC_POLICY: TelemetrySyncPolicy = {
  enabled: true,
  endpointUrl: '',
  timezone: 'Asia/Shanghai',
  windowStart: '12:00',
  windowEnd: '14:00',
  maxBatchEvents: TELEMETRY_DEFAULT_MAX_BATCH_EVENTS,
  maxBatchBytes: TELEMETRY_DEFAULT_MAX_BATCH_BYTES,
  maxConcurrentUploads: 1,
  jitterMinutes: 90,
  retryPolicy: {
    baseDelayMs: 30_000,
    maxDelayMs: 60 * 60 * 1000,
    maxAttempts: 6,
    jitterRatio: 0.2,
  },
  syncOnManualRequest: true,
  catchUpMissedWindow: true,
  enableCompression: true,
  ackRetentionMs: TELEMETRY_DEFAULT_ACK_RETENTION_MS,
  maxEventsSoftLimit: TELEMETRY_DEFAULT_MAX_EVENTS_SOFT,
}

export interface TelemetryBatchRequest {
  protocolVersion: typeof TELEMETRY_PROTOCOL_VERSION
  batchId: string
  installationId: string
  firstSequence: number
  lastSequence: number
  catalogSchemaVersion?: number
  catalogVersion?: string
  catalogDigest?: string
  extensionVersion?: string
  catalogIdentityState?: CatalogIdentityState
  syncTrigger?: 'scheduled' | 'alarm' | 'auto' | 'retry' | 'catchup' | 'manual' | 'remote_command' | 'unknown'
  queueRemaining?: number
  syncSessionId?: string
  rootTrigger?: 'scheduled' | 'manual' | 'catchup' | 'remote_command' | 'unknown'
  parentSyncSessionId?: string
  retryOfSessionId?: string
  commandId?: string
  leaseGeneration?: number
  policyRevision?: number
  effectiveWindow?: {
    timezone: string
    windowStart: string
    windowEnd: string
  }
  cohortHighWaterSeq?: number
  events: TelemetryEventV1[]
}

export interface TelemetrySyncSessionReceipt {
  syncSessionId: string
  installationId: string
  policyId?: string
  policyRevision?: number
  trigger: 'scheduled' | 'manual' | 'retry' | 'catchup' | 'remote_command' | 'unknown'
  rootTrigger: 'scheduled' | 'manual' | 'catchup' | 'remote_command' | 'unknown'
  parentSyncSessionId?: string
  retryOfSessionId?: string
  commandId?: string
  leaseGeneration?: number
  windowDate?: string
  windowStart?: string
  windowEnd?: string
  windowTimezone?: string
  startedAt: string
  completedAt: string
  cohortHighWaterSeq: number
  cohortTargetCount: number
  cohortAckedCount: number
  cohortPendingCount: number
  cohortQuarantinedCount: number
  claimedCount: number
  acceptedCount: number
  duplicateCount: number
  permanentlyRejectedCount: number
  retryableRejectedCount: number
  pendingCount: number
  inFlightCount: number
  quarantinedCount: number
  deadLetterCount: number
  locallyAcknowledgedCount: number
  queueSnapshotStage: 'after_ack_commit'
  queueSnapshotAt: string
  queueState: 'drained' | 'cohort_drained' | 'backlog_remaining' | 'unknown'
  result: string
  errorCode?: string
}

export interface TelemetryRejectedEvent {
  eventId: string
  reason: string
  errorCode: string
  permanent: boolean
}

export interface TelemetryBatchResponse {
  protocolVersion: number
  batchId: string
  acceptedEventIds: string[]
  duplicateEventIds: string[]
  rejectedEvents: TelemetryRejectedEvent[]
  quarantinedEventIds?: string[]
  serverCatalogVersion?: string | null
  serverCatalogDigest?: string | null
  catalogStatus?: string | null
  serverTime: string
}

export interface TelemetryHealthSnapshot {
  installationId: string
  dbVersion: number
  storageStatus: 'healthy' | 'degraded' | 'unavailable'
  syncStatus: 'idle' | 'syncing' | 'paused_auth' | 'offline' | 'error' | 'window_pending'
  pendingCount: number
  inFlightCount: number
  acknowledgedCount: number
  quarantinedCount: number
  knownCatalogCount?: number
  legacyUnknownCount?: number
  captureUnavailableCount?: number
  invalidCatalogReferenceCount?: number
  estimatedBytes: number
  oldestPendingAtMs?: number
  lastSuccessfulSyncAtMs?: number
  lastSyncAttemptAtMs?: number
  lastSyncError?: string
  consecutiveFailures: number
  dataGapDetected: boolean
  dataGapReason?: string
  droppedDebugCount: number
  droppedCriticalCount?: number
  desktopMirrorAvailable: boolean
  desktopMirroredCount: number
  syncPolicy: Pick<
    TelemetrySyncPolicy,
    'enabled' | 'timezone' | 'windowStart' | 'windowEnd' | 'maxBatchEvents' | 'catchUpMissedWindow'
  >
}

export interface WorkflowTelemetrySpec {
  workflowId: string
  categoryId: string
  businessUnit: string
  businessUnitLabel: string
  runtimeType: 'capability' | 'bridge' | 'standalone'
  operationType: 'readonly' | 'write' | 'hybrid' | 'unknown'
}

export interface TelemetryDiagnosticBundle {
  schemaVersion: typeof TELEMETRY_SCHEMA_VERSION
  exportedAt: string
  health: TelemetryHealthSnapshot
  events: TelemetryEventV1[]
  quarantinedSummary: Array<{ eventId: string; errorCode: string; reason: string; quarantinedAtMs: number }>
}

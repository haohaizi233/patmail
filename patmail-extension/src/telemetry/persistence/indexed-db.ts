import {
  TELEMETRY_DB_NAME,
  TELEMETRY_DB_VERSION,
  TELEMETRY_DEFAULT_LEASE_MS,
  catalogBindingKey,
  isValidEventCatalogRef,
  resolveEventCatalogBinding,
  type DeadLetterEventRecord,
  type EnrollmentScopeSnapshot,
  type EventCatalogBinding,
  type EventCatalogRef,
  type InstallationRecord,
  type OutboxRecord,
  type RecoveryAuditEntry,
  type StorageHealthRecord,
  type SyncBatchRecord,
  type SyncStateRecord,
  type TelemetryEventInput,
  type TelemetryEventV1,
  type TelemetryOutcome,
  type TelemetryReleaseInfo,
  type WorkflowRunStateRecord,
} from '../contracts/events'
import type {
  RemoteCommandCohortRecord,
  RemoteCommandEventFilter,
  RemoteCommandStateRecord,
  RetainedEventRef,
} from '../remote/contracts'
import { sanitizeTelemetryEvent, validateEventSize } from '../redaction/sanitizer'
import { bumpOrgSwitchEpoch } from '../core/initiation-snapshot'
import type { TelemetryScopeEpochSnapshot } from '../contracts/storage-keys'

const RECOVERABLE_COMPAT_ERROR_CODES = new Set([
  'WORKFLOW_UNKNOWN',
  'METRIC_UNKNOWN',
  'UNSUPPORTED_MEASUREMENT_VERSION',
  'IDENTITY_PROTOCOL_INCOMPATIBLE',
])

const BLOCKED_RECOVERY_ERROR_CODES = new Set([
  'SENSITIVE_DATA_REJECTED',
  'INVALID_ITEM_COUNT',
  'INVALID_CONTRACT',
  'EVENT_TOO_LARGE',
  'UNIT_MISMATCH',
])

const PROVIDER_MISSING_BINDING: EventCatalogBinding = Object.freeze({
  state: 'capture_unavailable',
  reason: 'catalog_provider_missing',
})

function captureFallbackBinding(
  getCatalogRef: (() => EventCatalogRef | null) | undefined,
  releaseExtVer: string | undefined,
  nowMs: number,
): EventCatalogBinding {
  if (!getCatalogRef) {
    return PROVIDER_MISSING_BINDING
  }
  let raw: EventCatalogRef | null = null
  try {
    raw = getCatalogRef()
  } catch {
    return { state: 'capture_unavailable', reason: 'catalog_provider_error', capturedAtMs: nowMs }
  }
  if (raw === null || raw === undefined) {
    return { state: 'capture_unavailable', reason: 'catalog_identity_null', capturedAtMs: nowMs }
  }
  if (!isValidEventCatalogRef(raw)) {
    return { state: 'invalid_reference', reason: 'malformed_catalog_ref_at_capture', capturedAtMs: nowMs }
  }
  return {
    state: 'known',
    ref: {
      schemaVersion: raw.schemaVersion,
      catalogVersion: raw.catalogVersion.trim(),
      catalogDigest: raw.catalogDigest.trim(),
      extensionVersion: (raw.extensionVersion || releaseExtVer || 'unknown').trim() || 'unknown',
    },
    capturedAtMs: nowMs,
  }
}

/** Raised when a write reuses an existing eventId with conflicting logical payload (E03). */
export class EventIdConflictError extends Error {
  readonly code = 'EVENT_ID_CONFLICT'
  constructor(eventId: string) {
    super(`EVENT_ID_CONFLICT: existing event ${eventId} has incompatible payload`)
    this.name = 'EventIdConflictError'
  }
}

function isSameLogicalEvent(
  existingRecord: OutboxRecord,
  incoming: TelemetryEventV1,
  incomingBinding: EventCatalogBinding,
): boolean {
  const existing = existingRecord.event
  const existingBinding = resolveEventCatalogBinding(existingRecord.catalogBinding, existingRecord.catalogRef)
  return (
    existing.eventType === incoming.eventType &&
    existing.occurredAt === incoming.occurredAt &&
    (existing.workflow?.workflowId ?? '') === (incoming.workflow?.workflowId ?? '') &&
    (existing.workflow?.runId ?? '') === (incoming.workflow?.runId ?? '') &&
    (existing.workflow?.attemptId ?? '') === (incoming.workflow?.attemptId ?? '') &&
    (existing.outcome?.status ?? '') === (incoming.outcome?.status ?? '') &&
    (existing.outcome?.certainty ?? '') === (incoming.outcome?.certainty ?? '') &&
    (existing.metrics?.itemCount ?? 1) === (incoming.metrics?.itemCount ?? 1) &&
    (existing.attributes?.operationId ?? '') === (incoming.attributes?.operationId ?? '') &&
    (existing.attributes?.metricId ?? '') === (incoming.attributes?.metricId ?? '') &&
    (existing.attributes?.businessUnit ?? '') === (incoming.attributes?.businessUnit ?? '') &&
    String(existing.attributes?.measurementVersion ?? '') === String(incoming.attributes?.measurementVersion ?? '') &&
    catalogBindingKey(existingBinding) === catalogBindingKey(incomingBinding)
  )
}

const STORE_EVENTS = 'events'
const STORE_BATCHES = 'sync_batches'
const STORE_SYNC_STATE = 'sync_state'
const STORE_INSTALLATIONS = 'installations'
const STORE_RUN_STATE = 'workflow_run_state'
const STORE_DEAD_LETTER = 'dead_letter_events'
const STORE_STORAGE_HEALTH = 'storage_health'
const STORE_REMOTE_COHORTS = 'remote_command_cohorts'
const STORE_REMOTE_STATE = 'remote_command_state'
const STORE_IDENTITY_BINDINGS = 'identity_bindings'
const STORE_DEPT_OBSERVATIONS = 'department_observations'
const STORE_IDENTITY_OUTBOX = 'identity_outbox'

function matchesIdentityScope(
  rec: OutboxRecord,
  scope?: {
    scopeVersion?: number
    match?: string
    clauses?: Array<{
      subjectRef?: string
      bindingVersion?: number
      departmentObservationRefs?: string[]
      fromInclusive?: string
      toExclusive?: string
    }>
  } | null,
): boolean {
  if (!scope) return true
  const clauses = Array.isArray(scope.clauses) ? scope.clauses : []
  // Empty authorized clauses means NO event is allowed (never widen to all events!)
  if (clauses.length === 0) return false
  const actor = rec.event.actor
  if (!actor || !actor.subjectRef) return false
  if (actor.attributionState === 'unknown' || actor.attributionState === 'conflict' || actor.attributionState === 'legacy') {
    return false
  }
  const actorBver = actor.bindingVersion
  const actorDeptRef = actor.departmentObservationRef
  const occMs = Date.parse(rec.event.occurredAt)
  return clauses.some(clause => {
    if (!clause.subjectRef || actor.subjectRef !== clause.subjectRef) return false
    if (clause.bindingVersion !== undefined && actorBver !== clause.bindingVersion) return false
    if (Array.isArray(clause.departmentObservationRefs) && clause.departmentObservationRefs.length > 0) {
      if (!actorDeptRef || !clause.departmentObservationRefs.includes(actorDeptRef)) return false
    }
    if (clause.fromInclusive) {
      const fromMs = Date.parse(clause.fromInclusive)
      if (!Number.isFinite(occMs) || !Number.isFinite(fromMs) || occMs < fromMs) return false
    }
    if (clause.toExclusive) {
      const toMs = Date.parse(clause.toExclusive)
      if (!Number.isFinite(occMs) || !Number.isFinite(toMs) || occMs >= toMs) return false
    }
    return true
  })
}

function matchesRemoteEventFilter(rec: OutboxRecord, filter?: RemoteCommandEventFilter | null): boolean {
  if (!filter) return true
  if (Array.isArray(filter.workflowIds) && filter.workflowIds.length > 0) {
    const wfId = rec.event.workflow?.workflowId
    if (!wfId || !filter.workflowIds.includes(wfId)) return false
  }
  const occMs = Date.parse(rec.event.occurredAt)
  if (filter.occurredFrom) {
    const fromMs = Date.parse(filter.occurredFrom)
    if (!Number.isFinite(occMs) || !Number.isFinite(fromMs) || occMs < fromMs) return false
  }
  if (filter.occurredTo) {
    const toMs = Date.parse(filter.occurredTo)
    if (!Number.isFinite(occMs) || !Number.isFinite(toMs) || occMs >= toMs) return false
  }
  const extFilter = filter as RemoteCommandEventFilter & {
    identityScope?: Parameters<typeof matchesIdentityScope>[1]
  }
  if (extFilter.identityScope !== undefined) {
    if (!matchesIdentityScope(rec, extFilter.identityScope)) return false
  }
  return true
}

function randomUuid(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID()
  }
  const bytes = new Uint8Array(16)
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256)
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function reqPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'))
  })
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'))
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'))
  })
}

export interface TelemetryStorageCounts {
  pendingCount: number
  inFlightCount: number
  acknowledgedCount: number
  quarantinedCount: number
  knownCatalogCount: number
  legacyUnknownCount: number
  captureUnavailableCount: number
  invalidCatalogReferenceCount: number
  estimatedBytes: number
  oldestPendingAtMs?: number
  desktopMirroredCount: number
}

export interface ClaimBatchResult {
  batch: SyncBatchRecord
  events: TelemetryEventV1[]
  records: OutboxRecord[]
}

export interface ClaimPendingBatchStepResult {
  claimed: ClaimBatchResult | null
  hitScanCap: boolean
  nextAfterSequence: number
  scannedCount: number
}

function randomScopeRef(): string {
  return `sr_${randomUuid()}`
}

export interface AuthoritativeEnrollmentScope {
  organizationId?: string
  enrollmentGeneration: number
  scopeRef: string
  lastOrgSwitchAtMs: number
  switching: boolean
  actorEpoch: number
}

export interface OutboxStoreOptions {
  indexedDB?: IDBFactory
  dbName?: string
  now?: () => number
  release?: TelemetryReleaseInfo
  getCatalogRef?: () => EventCatalogRef | null
  getOrganizationId?: () => string | null
  onScopeEpochChanged?: (epoch: TelemetryScopeEpochSnapshot) => void
}

/**
 * Versioned IndexedDB Outbox store (`patmail-telemetry`).
 * Guarantees atomic sequence allocation + event persistence in a single readwrite transaction.
 */
export class TelemetryOutboxStore {
  private readonly factory: IDBFactory | undefined
  private readonly dbName: string
  private readonly now: () => number
  private readonly release: TelemetryReleaseInfo
  private readonly getCatalogRef?: () => EventCatalogRef | null
  private readonly getOrganizationId?: () => string | null
  private readonly onScopeEpochChanged?: (epoch: TelemetryScopeEpochSnapshot) => void
  private dbPromise: Promise<IDBDatabase> | null = null
  private lastExcludedScanSeq = 0
  private readonly replayRunsSeenAboveCache = new Map<string, Set<string>>()
  private cachedEnrollmentScope: { organizationId?: string; enrollmentGeneration?: number; scopeRef?: string } | null = null
  private orgSwitchInProgress = false
  private lastOrgSwitchAtMs = 0
  private actorEpoch = 1
  private authoritativeScopeHydrated = false

  constructor(options: OutboxStoreOptions = {}) {
    this.factory = options.indexedDB ?? (typeof globalThis.indexedDB !== 'undefined' ? globalThis.indexedDB : undefined)
    this.dbName = options.dbName ?? TELEMETRY_DB_NAME
    this.now = options.now ?? (() => Date.now())
    this.release = options.release ?? {}
    this.getCatalogRef = options.getCatalogRef
    this.getOrganizationId = options.getOrganizationId
    this.onScopeEpochChanged = options.onScopeEpochChanged
  }

  get isAvailable(): boolean {
    return Boolean(this.factory)
  }

  private open(): Promise<IDBDatabase> {
    if (!this.factory) {
      return Promise.reject(new Error('IndexedDB is unavailable'))
    }
    if (!this.dbPromise) {
      this.dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
        const request = this.factory!.open(this.dbName, TELEMETRY_DB_VERSION)
        request.onupgradeneeded = () => {
          const db = request.result
          if (!db.objectStoreNames.contains(STORE_EVENTS)) {
            const events = db.createObjectStore(STORE_EVENTS, { keyPath: 'eventId' })
            events.createIndex('by_status', 'status', { unique: false })
            events.createIndex('by_sequence', 'sequence', { unique: true })
            events.createIndex('by_status_sequence', ['status', 'sequence'], { unique: false })
            events.createIndex('by_acknowledged_at', 'acknowledgedAtMs', { unique: false })
            events.createIndex('by_subject_status_seq', ['event.actor.subjectRef', 'status', 'sequence'], { unique: false })
          } else if (request.transaction) {
            const events = request.transaction.objectStore(STORE_EVENTS)
            if (!events.indexNames.contains('by_subject_status_seq')) {
              events.createIndex('by_subject_status_seq', ['event.actor.subjectRef', 'status', 'sequence'], { unique: false })
            }
          }
          if (!db.objectStoreNames.contains(STORE_BATCHES)) {
            db.createObjectStore(STORE_BATCHES, { keyPath: 'batchId' })
          }
          if (!db.objectStoreNames.contains(STORE_SYNC_STATE)) {
            db.createObjectStore(STORE_SYNC_STATE, { keyPath: 'id' })
          }
          if (!db.objectStoreNames.contains(STORE_INSTALLATIONS)) {
            db.createObjectStore(STORE_INSTALLATIONS, { keyPath: 'id' })
          }
          if (!db.objectStoreNames.contains(STORE_RUN_STATE)) {
            const runs = db.createObjectStore(STORE_RUN_STATE, { keyPath: 'runId' })
            runs.createIndex('by_workflow', 'workflowId', { unique: false })
            runs.createIndex('by_status', 'status', { unique: false })
          }
          if (!db.objectStoreNames.contains(STORE_DEAD_LETTER)) {
            db.createObjectStore(STORE_DEAD_LETTER, { keyPath: 'eventId' })
          }
          if (!db.objectStoreNames.contains(STORE_STORAGE_HEALTH)) {
            db.createObjectStore(STORE_STORAGE_HEALTH, { keyPath: 'id' })
          }
          if (!db.objectStoreNames.contains(STORE_REMOTE_COHORTS)) {
            db.createObjectStore(STORE_REMOTE_COHORTS, { keyPath: 'commandId' })
          }
          if (!db.objectStoreNames.contains(STORE_REMOTE_STATE)) {
            db.createObjectStore(STORE_REMOTE_STATE, { keyPath: 'id' })
          }
          if (!db.objectStoreNames.contains(STORE_IDENTITY_BINDINGS)) {
            db.createObjectStore(STORE_IDENTITY_BINDINGS, { keyPath: 'key' })
          }
          if (!db.objectStoreNames.contains(STORE_DEPT_OBSERVATIONS)) {
            db.createObjectStore(STORE_DEPT_OBSERVATIONS, { keyPath: 'ref' })
          }
          if (!db.objectStoreNames.contains(STORE_IDENTITY_OUTBOX)) {
            db.createObjectStore(STORE_IDENTITY_OUTBOX, { keyPath: 'observationId' })
          }
        }
        request.onsuccess = () => {
          const db = request.result
          db.onversionchange = () => {
            db.close()
            this.dbPromise = null
          }
          resolve(db)
        }
        request.onerror = () => {
          this.dbPromise = null
          reject(request.error ?? new Error('Failed to open patmail-telemetry DB'))
        }
      })
    }
    return this.dbPromise
  }

  async close(): Promise<void> {
    if (!this.dbPromise) return
    try {
      const db = await this.dbPromise
      db.close()
    } finally {
      this.dbPromise = null
      this.replayRunsSeenAboveCache.clear()
    }
  }

  private emitScopeEpochChanged(): void {
    const scopeRef = this.cachedEnrollmentScope?.scopeRef
    if (!scopeRef || !this.onScopeEpochChanged) return
    try {
      this.onScopeEpochChanged({
        scopeRef,
        enrollmentGeneration: this.cachedEnrollmentScope?.enrollmentGeneration ?? 1,
        switching: this.orgSwitchInProgress,
        actorEpoch: this.actorEpoch,
      })
    } catch {
      // Never break store operations when scope observer fails.
    }
  }

  beginOrgSwitch(): void {
    this.orgSwitchInProgress = true
    this.lastOrgSwitchAtMs = Math.max(this.lastOrgSwitchAtMs, this.now())
    bumpOrgSwitchEpoch()
    this.emitScopeEpochChanged()
  }

  getLastOrgSwitchAtMs(): number {
    return this.lastOrgSwitchAtMs
  }

  isAuthoritativeScopeHydrated(): boolean {
    return this.authoritativeScopeHydrated
  }

  getAuthoritativeScopeSnapshot(): AuthoritativeEnrollmentScope | null {
    if (!this.authoritativeScopeHydrated || !this.cachedEnrollmentScope?.scopeRef) return null
    const organizationId = this.cachedEnrollmentScope.organizationId ?? this.getOrganizationId?.() ?? undefined
    return {
      ...(organizationId ? { organizationId } : {}),
      enrollmentGeneration: this.cachedEnrollmentScope.enrollmentGeneration ?? 1,
      scopeRef: this.cachedEnrollmentScope.scopeRef,
      lastOrgSwitchAtMs: this.lastOrgSwitchAtMs,
      switching: this.orgSwitchInProgress,
      actorEpoch: this.actorEpoch,
    }
  }

  async hydrateAuthoritativeScope(): Promise<AuthoritativeEnrollmentScope> {
    const inst = await this.getOrCreateInstallation()
    const snap = this.getAuthoritativeScopeSnapshot()
    if (snap) return snap
    const fallbackScopeRef = inst.scopeRef || randomScopeRef()
    const organizationId = inst.organizationId ?? this.getOrganizationId?.() ?? undefined
    return {
      ...(organizationId ? { organizationId } : {}),
      enrollmentGeneration: inst.enrollmentGeneration ?? 1,
      scopeRef: fallbackScopeRef,
      lastOrgSwitchAtMs: this.lastOrgSwitchAtMs,
      switching: this.orgSwitchInProgress,
      actorEpoch: this.actorEpoch,
    }
  }

  async bumpActorEpoch(): Promise<number> {
    this.actorEpoch += 1
    this.emitScopeEpochChanged()
    const db = await this.open()
    const tx = db.transaction([STORE_INSTALLATIONS], 'readwrite')
    const store = tx.objectStore(STORE_INSTALLATIONS)
    const nowMs = this.now()
    const existing = await reqPromise(store.get('singleton') as IDBRequest<InstallationRecord | undefined>)
    const next: InstallationRecord = existing
      ? {
          ...existing,
          scopeRef: existing.scopeRef || randomScopeRef(),
          enrollmentGeneration: existing.enrollmentGeneration ?? 1,
          lastOrgSwitchAtMs: Math.max(this.lastOrgSwitchAtMs, existing.lastOrgSwitchAtMs ?? 0),
          actorEpoch: Math.max(this.actorEpoch, (existing.actorEpoch ?? 1) + 1),
        }
      : {
          id: 'singleton',
          installationId: randomUuid(),
          createdAtMs: nowMs,
          nextSequence: 1,
          extensionVersion: this.release.extensionVersion ?? 'unknown',
          compatibilityTarget: this.release.compatibilityTarget ?? 'chrome114+',
          enrolled: false,
          enrollmentGeneration: 1,
          scopeRef: randomScopeRef(),
          lastOrgSwitchAtMs: this.lastOrgSwitchAtMs,
          actorEpoch: this.actorEpoch,
        }
    store.put(next)
    await txDone(tx)
    this.rememberInstallationScope(next)
    this.emitScopeEpochChanged()
    return this.actorEpoch
  }

  getActiveEnrollmentScope(): EnrollmentScopeSnapshot | null {
    const liveOrg = this.getOrganizationId?.() ?? null
    if (this.orgSwitchInProgress) {
      return {
        switching: true,
        ...(this.cachedEnrollmentScope?.organizationId ? { organizationId: this.cachedEnrollmentScope.organizationId } : {}),
        ...(this.cachedEnrollmentScope?.enrollmentGeneration !== undefined
          ? { enrollmentGeneration: this.cachedEnrollmentScope.enrollmentGeneration }
          : {}),
        ...(this.cachedEnrollmentScope?.scopeRef ? { scopeRef: this.cachedEnrollmentScope.scopeRef } : {}),
      }
    }
    if (this.cachedEnrollmentScope) {
      if (liveOrg && this.cachedEnrollmentScope.organizationId && liveOrg !== this.cachedEnrollmentScope.organizationId) {
        return { organizationId: liveOrg }
      }
      return {
        ...(this.cachedEnrollmentScope.organizationId
          ? { organizationId: this.cachedEnrollmentScope.organizationId }
          : liveOrg
            ? { organizationId: liveOrg }
            : {}),
        ...(this.cachedEnrollmentScope.enrollmentGeneration !== undefined
          ? { enrollmentGeneration: this.cachedEnrollmentScope.enrollmentGeneration }
          : {}),
        ...(this.cachedEnrollmentScope.scopeRef ? { scopeRef: this.cachedEnrollmentScope.scopeRef } : {}),
      }
    }
    if (liveOrg) {
      return { organizationId: liveOrg }
    }
    return null
  }

  private rememberInstallationScope(inst: InstallationRecord): void {
    this.cachedEnrollmentScope = {
      ...(inst.organizationId ? { organizationId: inst.organizationId } : {}),
      enrollmentGeneration: inst.enrollmentGeneration ?? 1,
      ...(inst.scopeRef ? { scopeRef: inst.scopeRef } : {}),
    }
    this.lastOrgSwitchAtMs = Math.max(this.lastOrgSwitchAtMs, inst.lastOrgSwitchAtMs ?? 0)
    this.actorEpoch = Math.max(this.actorEpoch, inst.actorEpoch ?? 1)
    this.authoritativeScopeHydrated = Boolean(inst.scopeRef)
  }

  private checkEnrollmentScopeMismatch(
    inst: InstallationRecord,
    incomingScope: EnrollmentScopeSnapshot | undefined,
    existingRun: WorkflowRunStateRecord | undefined,
  ): { mismatch: boolean; frozenOrg?: string; frozenGen?: number; reason?: string } {
    const activeOrg = inst.organizationId
    const activeGen = inst.enrollmentGeneration ?? 1
    const frozenOrg = incomingScope?.organizationId ?? existingRun?.organizationId
    const frozenGen = incomingScope?.enrollmentGeneration ?? existingRun?.enrollmentGeneration
    const reason = activeOrg ? `org_changed:${activeOrg}` : 'enrollment_generation_superseded'

    if (this.orgSwitchInProgress || incomingScope?.switching === true) {
      return { mismatch: true, frozenOrg, frozenGen, reason }
    }
    if (incomingScope?.scopeRef && inst.scopeRef && incomingScope.scopeRef !== inst.scopeRef) {
      return { mismatch: true, frozenOrg, frozenGen, reason }
    }
    if (
      existingRun &&
      ((activeOrg && existingRun.organizationId && existingRun.organizationId !== activeOrg) ||
        (existingRun.enrollmentGeneration !== undefined && existingRun.enrollmentGeneration !== activeGen))
    ) {
      return {
        mismatch: true,
        frozenOrg: frozenOrg ?? existingRun.organizationId,
        frozenGen: frozenGen ?? existingRun.enrollmentGeneration,
        reason,
      }
    }
    if (incomingScope?.organizationId && activeOrg && incomingScope.organizationId !== activeOrg) {
      return { mismatch: true, frozenOrg, frozenGen, reason }
    }
    if (incomingScope?.enrollmentGeneration !== undefined && incomingScope.enrollmentGeneration !== activeGen) {
      return { mismatch: true, frozenOrg, frozenGen, reason }
    }
    return { mismatch: false }
  }

  async getOrCreateInstallation(): Promise<InstallationRecord> {
    const db = await this.open()
    const tx = db.transaction([STORE_INSTALLATIONS], 'readwrite')
    const store = tx.objectStore(STORE_INSTALLATIONS)
    const existing = await reqPromise(store.get('singleton') as IDBRequest<InstallationRecord | undefined>)
    if (existing) {
      let mutated = false
      if (!existing.scopeRef) {
        existing.scopeRef = randomScopeRef()
        mutated = true
      }
      if (existing.enrollmentGeneration === undefined) {
        existing.enrollmentGeneration = 1
        mutated = true
      }
      if (existing.actorEpoch === undefined) {
        existing.actorEpoch = this.actorEpoch
        mutated = true
      }
      if (existing.lastOrgSwitchAtMs === undefined) {
        existing.lastOrgSwitchAtMs = 0
        mutated = true
      }
      if (mutated) {
        store.put(existing)
      }
      this.rememberInstallationScope(existing)
      await txDone(tx)
      this.emitScopeEpochChanged()
      return existing
    }
    const created: InstallationRecord = {
      id: 'singleton',
      installationId: randomUuid(),
      createdAtMs: this.now(),
      nextSequence: 1,
      extensionVersion: this.release.extensionVersion ?? 'unknown',
      compatibilityTarget: this.release.compatibilityTarget ?? 'chrome114+',
      enrolled: false,
      enrollmentGeneration: 1,
      scopeRef: randomScopeRef(),
      lastOrgSwitchAtMs: 0,
      actorEpoch: 1,
    }
    store.put(created)
    this.rememberInstallationScope(created)
    await txDone(tx)
    this.emitScopeEpochChanged()
    return created
  }

  /**
   * Atomically allocate the next monotonic sequence number and persist the sanitized event.
   * Uses ONE single transaction (including dead-letter & storage health on oversized events)
   * and enforces idempotent stable eventId checks with explicit conflict errors (E03).
   */
  async appendEvent(input: TelemetryEventInput): Promise<OutboxRecord | null> {
    const db = await this.open()
    const nowMs = this.now()
    const explicitBinding = input.catalogBinding
    const incomingScope = input.enrollmentScope
    let wireInput: Omit<TelemetryEventInput, 'catalogBinding' | 'enrollmentScope'> = input
    if (explicitBinding !== undefined || incomingScope !== undefined) {
      const { catalogBinding: _strippedBinding, enrollmentScope: _strippedScope, ...rest } = input
      void _strippedBinding
      void _strippedScope
      wireInput = rest
    }
    const stableEventId = wireInput.eventId || randomUuid()
    const occurredAt = wireInput.occurredAt || new Date(nowMs).toISOString()

    // Pre-sanitize to decide whether dead-letter stores must join the SINGLE atomic transaction.
    const probeSanitized = sanitizeTelemetryEvent({
      ...wireInput,
      schemaVersion: 1,
      eventId: stableEventId,
      installationId: 'probe',
      sequence: 0,
      occurredAt,
      release: { ...this.release, ...(wireInput.release ?? {}) },
    })
    const probeOversized = !validateEventSize(probeSanitized).ok

    const storeNames = [
      STORE_INSTALLATIONS,
      STORE_EVENTS,
      ...(input.workflow?.runId ? [STORE_RUN_STATE] : []),
      ...(probeOversized ? [STORE_DEAD_LETTER, STORE_STORAGE_HEALTH] : []),
    ]
    const tx = db.transaction(storeNames, 'readwrite')
    const instStore = tx.objectStore(STORE_INSTALLATIONS)
    const eventStore = tx.objectStore(STORE_EVENTS)
    const runStore = input.workflow?.runId ? tx.objectStore(STORE_RUN_STATE) : null

    const resolvedIncomingBinding: EventCatalogBinding =
      explicitBinding !== undefined
        ? resolveEventCatalogBinding(explicitBinding)
        : captureFallbackBinding(this.getCatalogRef, this.release.extensionVersion, nowMs)

    // Idempotency / conflict guard by stable eventId BEFORE mutating sequence or run state.
    const existingRecord = await reqPromise(eventStore.get(stableEventId) as IDBRequest<OutboxRecord | undefined>)
    if (existingRecord) {
      if (!isSameLogicalEvent(existingRecord, probeSanitized, resolvedIncomingBinding)) {
        tx.abort()
        throw new EventIdConflictError(stableEventId)
      }
      await txDone(tx)
      return existingRecord
    }

    let inst = await reqPromise(instStore.get('singleton') as IDBRequest<InstallationRecord | undefined>)
    if (!inst) {
      inst = {
        id: 'singleton',
        installationId: randomUuid(),
        createdAtMs: nowMs,
        nextSequence: 1,
        extensionVersion: this.release.extensionVersion ?? 'unknown',
        compatibilityTarget: this.release.compatibilityTarget ?? 'chrome114+',
        enrolled: false,
        enrollmentGeneration: 1,
        scopeRef: randomScopeRef(),
        lastOrgSwitchAtMs: 0,
        actorEpoch: this.actorEpoch,
      }
    } else {
      if (!inst.scopeRef) inst.scopeRef = randomScopeRef()
      if (inst.enrollmentGeneration === undefined) inst.enrollmentGeneration = 1
      if (inst.actorEpoch === undefined) inst.actorEpoch = this.actorEpoch
    }
    const sequence = inst.nextSequence
    inst.nextSequence = sequence + 1
    if (this.release.extensionVersion) inst.extensionVersion = this.release.extensionVersion
    if (this.release.compatibilityTarget) inst.compatibilityTarget = this.release.compatibilityTarget
    instStore.put(inst)

    const rawEvent: TelemetryEventV1 = {
      ...wireInput,
      schemaVersion: 1,
      eventId: stableEventId,
      installationId: inst.installationId,
      sequence,
      occurredAt,
      release: {
        ...this.release,
        ...(wireInput.release ?? {}),
      },
    }

    const sanitized = sanitizeTelemetryEvent(rawEvent)
    const sizeCheck = validateEventSize(sanitized)
    if (!sizeCheck.ok) {
      if (!tx.objectStoreNames.contains(STORE_DEAD_LETTER)) {
        tx.abort()
        const deadTx = db.transaction([STORE_DEAD_LETTER, STORE_STORAGE_HEALTH], 'readwrite')
        const deadStore = deadTx.objectStore(STORE_DEAD_LETTER)
        const healthStore = deadTx.objectStore(STORE_STORAGE_HEALTH)
        deadStore.put({
          eventId: sanitized.eventId,
          reason: sizeCheck.reason,
          errorCode: 'EVENT_TOO_LARGE',
          quarantinedAtMs: nowMs,
          event: { ...sanitized, attributes: undefined, metrics: undefined },
        } satisfies DeadLetterEventRecord)
        const health = (await reqPromise(healthStore.get('singleton') as IDBRequest<StorageHealthRecord | undefined>)) ?? {
          id: 'singleton',
          dbVersion: TELEMETRY_DB_VERSION,
          dataGapDetected: false,
          droppedDebugCount: 0,
          droppedCriticalCount: 0,
          updatedAtMs: nowMs,
        }
        health.dataGapDetected = true
        health.dataGapReason = sizeCheck.reason
        health.updatedAtMs = nowMs
        healthStore.put(health)
        await txDone(deadTx)
        return null
      }
      const deadStore = tx.objectStore(STORE_DEAD_LETTER)
      const healthStore = tx.objectStore(STORE_STORAGE_HEALTH)
      const dead: DeadLetterEventRecord = {
        eventId: sanitized.eventId,
        reason: sizeCheck.reason,
        errorCode: 'EVENT_TOO_LARGE',
        quarantinedAtMs: nowMs,
        event: {
          ...sanitized,
          attributes: undefined,
          metrics: undefined,
        },
      }
      deadStore.put(dead)
      const health = (await reqPromise(healthStore.get('singleton') as IDBRequest<StorageHealthRecord | undefined>)) ?? {
        id: 'singleton',
        dbVersion: TELEMETRY_DB_VERSION,
        dataGapDetected: false,
        droppedDebugCount: 0,
        droppedCriticalCount: 0,
        updatedAtMs: nowMs,
      }
      health.dataGapDetected = true
      health.dataGapReason = sizeCheck.reason
      health.updatedAtMs = nowMs
      healthStore.put(health)
      await txDone(tx)
      return null
    }

    const catalogBinding: EventCatalogBinding =
      explicitBinding !== undefined
        ? resolveEventCatalogBinding(explicitBinding)
        : captureFallbackBinding(this.getCatalogRef, this.release.extensionVersion, nowMs)
    const catalogRef: EventCatalogRef | undefined =
      catalogBinding.state === 'known' && catalogBinding.ref ? catalogBinding.ref : undefined
    const activeGen = inst.enrollmentGeneration ?? 1
    this.rememberInstallationScope(inst)
    const existingRunForScope =
      runStore && sanitized.workflow?.runId
        ? await reqPromise(runStore.get(sanitized.workflow.runId) as IDBRequest<WorkflowRunStateRecord | undefined>)
        : undefined
    const scopeCheck = this.checkEnrollmentScopeMismatch(inst, incomingScope, existingRunForScope)
    const orgIdForRecord = scopeCheck.mismatch
      ? scopeCheck.frozenOrg
      : (this.getOrganizationId?.() ?? inst.organizationId)
    const genForRecord = scopeCheck.mismatch
      ? (scopeCheck.frozenGen ?? Math.max(1, activeGen - 1))
      : activeGen
    const record: OutboxRecord = {
      eventId: sanitized.eventId,
      sequence,
      installationId: inst.installationId,
      ...(orgIdForRecord ? { organizationId: orgIdForRecord } : {}),
      enrollmentGeneration: genForRecord,
      status: scopeCheck.mismatch ? 'quarantined' : 'pending',
      ...(scopeCheck.mismatch && scopeCheck.reason ? { lastErrorCode: scopeCheck.reason } : {}),
      event: sanitized,
      byteSize: sizeCheck.byteSize,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      retryCount: 0,
      catalogBinding,
      ...(catalogRef ? { catalogRef } : {}),
    }
    eventStore.put(record)

    if (!scopeCheck.mismatch && runStore && sanitized.workflow?.runId) {
      const existingRun = existingRunForScope
      const nextRun: WorkflowRunStateRecord = existingRun ?? {
        runId: sanitized.workflow.runId,
        workflowId: sanitized.workflow.workflowId,
        attemptId: sanitized.workflow.attemptId ?? 'attempt-1',
        traceId: sanitized.trace?.traceId ?? sanitized.workflow.runId,
        ...(orgIdForRecord ? { organizationId: orgIdForRecord } : {}),
        enrollmentGeneration: activeGen,
        status: 'started',
        startedAtMs: nowMs,
        updatedAtMs: nowMs,
        itemDetected: 0,
        itemProcessed: 0,
        itemVerified: 0,
        itemFailed: 0,
        itemSkipped: 0,
        itemUnknown: 0,
      }
      if (!nextRun.organizationId && orgIdForRecord) nextRun.organizationId = orgIdForRecord
      if (nextRun.enrollmentGeneration === undefined) nextRun.enrollmentGeneration = activeGen
      nextRun.updatedAtMs = nowMs
      if (sanitized.workflow.attemptId) nextRun.attemptId = sanitized.workflow.attemptId
      if (
        sanitized.eventType.startsWith('workflow.') &&
        sanitized.outcome?.status
      ) {
        const status: TelemetryOutcome = sanitized.outcome.status
        nextRun.status = status
        if (['success', 'no_op', 'unknown', 'partial_success', 'failed', 'cancelled', 'interrupted', 'blocked'].includes(status)) {
          nextRun.completedAtMs = nowMs
        }
      }
      const delta = sanitized.metrics?.itemCount ?? 1
      if (sanitized.eventType === 'business.item.detected') nextRun.itemDetected += delta
      if (sanitized.eventType === 'business.item.processed') nextRun.itemProcessed += delta
      if (sanitized.eventType === 'business.item.verified') nextRun.itemVerified += delta
      if (sanitized.eventType === 'business.item.failed') nextRun.itemFailed += delta
      if (sanitized.eventType === 'business.item.skipped') nextRun.itemSkipped += delta
      if (sanitized.eventType === 'business.item.unknown') nextRun.itemUnknown += delta
      runStore.put(nextRun)
    }

    await txDone(tx)
    return record
  }

  /**
   * High-throughput atomic batch append: allocates contiguous monotonic sequence numbers,
   * sanitizes/validates every event, coalesces run-state updates, isolates oversized events
   * to STORE_DEAD_LETTER, and commits EVERYTHING in ONE single readwrite transaction (E03).
   */
  async appendEventsBatch(inputs: readonly TelemetryEventInput[]): Promise<OutboxRecord[]> {
    if (inputs.length === 0) return []
    const db = await this.open()
    const nowMs = this.now()
    const prepared = inputs.map(input => {
      const explicitBinding = input.catalogBinding
      const incomingScope = input.enrollmentScope
      let wireInput: Omit<TelemetryEventInput, 'catalogBinding' | 'enrollmentScope'> = input
      if (explicitBinding !== undefined || incomingScope !== undefined) {
        const { catalogBinding: _strippedBinding, enrollmentScope: _strippedScope, ...rest } = input
        void _strippedBinding
        void _strippedScope
        wireInput = rest
      }
      const eventId = wireInput.eventId || randomUuid()
      const occurredAt = wireInput.occurredAt || new Date(nowMs).toISOString()
      const probe = sanitizeTelemetryEvent({
        ...wireInput,
        schemaVersion: 1,
        eventId,
        installationId: 'probe',
        sequence: 0,
        occurredAt,
        release: { ...this.release, ...(wireInput.release ?? {}) },
      })
      const sizeCheck = validateEventSize(probe)
      return { wireInput, explicitBinding, incomingScope, eventId, occurredAt, probe, isOversized: !sizeCheck.ok }
    })

    const hasRunId = prepared.some(p => Boolean(p.wireInput.workflow?.runId) && !p.isOversized)
    const hasOversized = prepared.some(p => p.isOversized)
    const storeNames = [
      STORE_INSTALLATIONS,
      STORE_EVENTS,
      ...(hasRunId ? [STORE_RUN_STATE] : []),
      ...(hasOversized ? [STORE_DEAD_LETTER, STORE_STORAGE_HEALTH] : []),
    ]
    const tx = db.transaction(storeNames, 'readwrite')
    const instStore = tx.objectStore(STORE_INSTALLATIONS)
    const eventStore = tx.objectStore(STORE_EVENTS)
    const runStore = hasRunId ? tx.objectStore(STORE_RUN_STATE) : null

    let inst = await reqPromise(instStore.get('singleton') as IDBRequest<InstallationRecord | undefined>)
    if (!inst) {
      inst = {
        id: 'singleton',
        installationId: randomUuid(),
        createdAtMs: nowMs,
        nextSequence: 1,
        extensionVersion: this.release.extensionVersion ?? 'unknown',
        compatibilityTarget: this.release.compatibilityTarget ?? 'chrome114+',
        enrolled: false,
        enrollmentGeneration: 1,
        scopeRef: randomScopeRef(),
        lastOrgSwitchAtMs: 0,
        actorEpoch: this.actorEpoch,
      }
    } else {
      if (!inst.scopeRef) inst.scopeRef = randomScopeRef()
      if (inst.enrollmentGeneration === undefined) inst.enrollmentGeneration = 1
      if (inst.actorEpoch === undefined) inst.actorEpoch = this.actorEpoch
    }

    const fallbackBinding = captureFallbackBinding(this.getCatalogRef, this.release.extensionVersion, nowMs)
    const activeGen = inst.enrollmentGeneration ?? 1
    this.rememberInstallationScope(inst)
    const written: OutboxRecord[] = []
    const oversized: Array<{ event: TelemetryEventV1; reason: string }> = []
    const runUpdates = new Map<string, TelemetryEventV1[]>()
    const prefetchedRuns = new Map<string, WorkflowRunStateRecord | undefined>()
    if (runStore) {
      const uniqueRunIds = Array.from(
        new Set(prepared.map(p => p.wireInput.workflow?.runId).filter((rid): rid is string => Boolean(rid))),
      )
      for (const rid of uniqueRunIds) {
        const existingRun = await reqPromise(runStore.get(rid) as IDBRequest<WorkflowRunStateRecord | undefined>)
        prefetchedRuns.set(rid, existingRun)
      }
    }

    for (const item of prepared) {
      const { wireInput, explicitBinding, incomingScope, eventId, occurredAt, probe } = item
      const resolvedIncomingBinding: EventCatalogBinding =
        explicitBinding !== undefined ? resolveEventCatalogBinding(explicitBinding) : fallbackBinding
      const existingRecord = await reqPromise(eventStore.get(eventId) as IDBRequest<OutboxRecord | undefined>)
      if (existingRecord) {
        if (!isSameLogicalEvent(existingRecord, probe, resolvedIncomingBinding)) {
          tx.abort()
          throw new EventIdConflictError(eventId)
        }
        written.push(existingRecord)
        continue
      }

      const sequence = inst.nextSequence
      const rawEvent: TelemetryEventV1 = {
        ...wireInput,
        schemaVersion: 1,
        eventId,
        installationId: inst.installationId,
        sequence,
        occurredAt,
        release: {
          ...this.release,
          ...(wireInput.release ?? {}),
        },
      }
      const sanitized = sanitizeTelemetryEvent(rawEvent)
      const sizeCheck = validateEventSize(sanitized)
      if (!sizeCheck.ok) {
        oversized.push({ event: sanitized, reason: sizeCheck.reason })
        continue
      }
      inst.nextSequence = sequence + 1
      const catalogBinding: EventCatalogBinding =
        explicitBinding !== undefined ? resolveEventCatalogBinding(explicitBinding) : fallbackBinding
      const catalogRef: EventCatalogRef | undefined =
        catalogBinding.state === 'known' && catalogBinding.ref ? catalogBinding.ref : undefined
      const runId = sanitized.workflow?.runId
      const existingRunForScope = runId ? prefetchedRuns.get(runId) : undefined
      const scopeCheck = this.checkEnrollmentScopeMismatch(inst, incomingScope, existingRunForScope)
      const orgIdForRecord = scopeCheck.mismatch
        ? scopeCheck.frozenOrg
        : (this.getOrganizationId?.() ?? inst.organizationId)
      const genForRecord = scopeCheck.mismatch
        ? (scopeCheck.frozenGen ?? Math.max(1, activeGen - 1))
        : activeGen
      const record: OutboxRecord = {
        eventId: sanitized.eventId,
        sequence,
        installationId: inst.installationId,
        ...(orgIdForRecord ? { organizationId: orgIdForRecord } : {}),
        enrollmentGeneration: genForRecord,
        status: scopeCheck.mismatch ? 'quarantined' : 'pending',
        ...(scopeCheck.mismatch && scopeCheck.reason ? { lastErrorCode: scopeCheck.reason } : {}),
        event: sanitized,
        byteSize: sizeCheck.byteSize,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
        retryCount: 0,
        catalogBinding,
        ...(catalogRef ? { catalogRef } : {}),
      }
      eventStore.put(record)
      written.push(record)

      if (!scopeCheck.mismatch && runStore && runId) {
        let list = runUpdates.get(runId)
        if (!list) {
          list = []
          runUpdates.set(runId, list)
        }
        list.push(sanitized)
      }
    }

    if (this.release.extensionVersion) inst.extensionVersion = this.release.extensionVersion
    if (this.release.compatibilityTarget) inst.compatibilityTarget = this.release.compatibilityTarget
    instStore.put(inst)

    if (runStore) {
      for (const [runId, events] of runUpdates) {
        const existingRun = prefetchedRuns.get(runId)
        const first = events[0]
        const activeOrgForRun = this.getOrganizationId?.() ?? inst.organizationId
        const nextRun: WorkflowRunStateRecord = existingRun ?? {
          runId,
          workflowId: first.workflow!.workflowId,
          attemptId: first.workflow?.attemptId ?? 'attempt-1',
          traceId: first.trace?.traceId ?? runId,
          ...(activeOrgForRun ? { organizationId: activeOrgForRun } : {}),
          enrollmentGeneration: activeGen,
          status: 'started',
          startedAtMs: nowMs,
          updatedAtMs: nowMs,
          itemDetected: 0,
          itemProcessed: 0,
          itemVerified: 0,
          itemFailed: 0,
          itemSkipped: 0,
          itemUnknown: 0,
        }
        if (!nextRun.organizationId && activeOrgForRun) nextRun.organizationId = activeOrgForRun
        if (nextRun.enrollmentGeneration === undefined) nextRun.enrollmentGeneration = activeGen
        nextRun.updatedAtMs = nowMs
        for (const sanitized of events) {
          if (sanitized.workflow?.attemptId) nextRun.attemptId = sanitized.workflow.attemptId
          if (sanitized.eventType.startsWith('workflow.') && sanitized.outcome?.status) {
            const status: TelemetryOutcome = sanitized.outcome.status
            nextRun.status = status
            if (['success', 'no_op', 'unknown', 'partial_success', 'failed', 'cancelled', 'interrupted', 'blocked'].includes(status)) {
              nextRun.completedAtMs = nowMs
            }
          }
          const delta = sanitized.metrics?.itemCount ?? 1
          if (sanitized.eventType === 'business.item.detected') nextRun.itemDetected += delta
          if (sanitized.eventType === 'business.item.processed') nextRun.itemProcessed += delta
          if (sanitized.eventType === 'business.item.verified') nextRun.itemVerified += delta
          if (sanitized.eventType === 'business.item.failed') nextRun.itemFailed += delta
          if (sanitized.eventType === 'business.item.skipped') nextRun.itemSkipped += delta
          if (sanitized.eventType === 'business.item.unknown') nextRun.itemUnknown += delta
        }
        runStore.put(nextRun)
      }
    }

    if (oversized.length > 0) {
      const deadStore = tx.objectStore(STORE_DEAD_LETTER)
      const healthStore = tx.objectStore(STORE_STORAGE_HEALTH)
      for (const item of oversized) {
        deadStore.put({
          eventId: item.event.eventId,
          reason: item.reason,
          errorCode: 'EVENT_TOO_LARGE',
          quarantinedAtMs: nowMs,
          event: { ...item.event, attributes: undefined, metrics: undefined },
        } satisfies DeadLetterEventRecord)
      }
      const health = (await reqPromise(healthStore.get('singleton') as IDBRequest<StorageHealthRecord | undefined>)) ?? {
        id: 'singleton',
        dbVersion: TELEMETRY_DB_VERSION,
        dataGapDetected: false,
        droppedDebugCount: 0,
        droppedCriticalCount: 0,
        updatedAtMs: nowMs,
      }
      health.dataGapDetected = true
      health.dataGapReason = oversized[oversized.length - 1].reason
      health.updatedAtMs = nowMs
      healthStore.put(health)
    }

    await txDone(tx)
    return written
  }

  private isRecordInActiveOrg(
    inst: InstallationRecord | undefined,
    rec: { organizationId?: string; enrollmentGeneration?: number },
  ): boolean {
    if (!inst) return true
    const activeOrgId = inst.organizationId
    const activeGen = inst.enrollmentGeneration ?? 1
    if (activeOrgId && rec.organizationId && rec.organizationId !== activeOrgId) {
      return false
    }
    if (activeGen > 1) {
      if (activeOrgId && !rec.organizationId) return false
      if (rec.enrollmentGeneration === undefined || rec.enrollmentGeneration < activeGen) return false
    } else if (rec.enrollmentGeneration !== undefined && rec.enrollmentGeneration < activeGen) {
      return false
    }
    return true
  }

  async setInstallationOrganization(organizationId: string): Promise<void> {
    const db = await this.open()
    const tx = db.transaction([STORE_INSTALLATIONS], 'readwrite')
    const instStore = tx.objectStore(STORE_INSTALLATIONS)
    const nowMs = this.now()
    const existing = await reqPromise(instStore.get('singleton') as IDBRequest<InstallationRecord | undefined>)
    let next: InstallationRecord
    if (existing) {
      const orgChanged = Boolean(existing.organizationId && existing.organizationId !== organizationId)
      next = {
        ...existing,
        organizationId,
        enrollmentGeneration: orgChanged ? (existing.enrollmentGeneration ?? 1) + 1 : (existing.enrollmentGeneration ?? 1),
        scopeRef: orgChanged ? randomScopeRef() : (existing.scopeRef || randomScopeRef()),
        lastOrgSwitchAtMs: orgChanged
          ? Math.max(nowMs, this.lastOrgSwitchAtMs, existing.lastOrgSwitchAtMs ?? 0)
          : (existing.lastOrgSwitchAtMs ?? 0),
        actorEpoch: orgChanged
          ? Math.max(this.actorEpoch, existing.actorEpoch ?? 1) + 1
          : Math.max(this.actorEpoch, existing.actorEpoch ?? 1),
      }
    } else {
      next = {
        id: 'singleton',
        installationId: randomUuid(),
        createdAtMs: nowMs,
        nextSequence: 1,
        extensionVersion: this.release.extensionVersion ?? 'unknown',
        compatibilityTarget: this.release.compatibilityTarget ?? 'chrome114+',
        enrolled: true,
        organizationId,
        enrollmentGeneration: 1,
        scopeRef: randomScopeRef(),
        lastOrgSwitchAtMs: 0,
        actorEpoch: this.actorEpoch,
      }
    }
    instStore.put(next)
    await txDone(tx)
    this.rememberInstallationScope(next)
    this.orgSwitchInProgress = false
    this.emitScopeEpochChanged()
  }

  /**
   * Recover any in_flight records whose upload lease expired (e.g., after crash/restart).
   */
  async recoverExpiredLeases(nowMs = this.now()): Promise<number> {
    const db = await this.open()
    const tx = db.transaction([STORE_EVENTS, STORE_BATCHES, STORE_INSTALLATIONS], 'readwrite')
    const store = tx.objectStore(STORE_EVENTS)
    const inst = await reqPromise(tx.objectStore(STORE_INSTALLATIONS).get('singleton') as IDBRequest<InstallationRecord | undefined>)
    const activeOrgId = inst?.organizationId
    const index = store.index('by_status_sequence')
    const range =
      typeof IDBKeyRange !== 'undefined'
        ? IDBKeyRange.bound(['in_flight', -Infinity], ['in_flight', Infinity])
        : undefined
    let recovered = 0
    await new Promise<void>((resolve, reject) => {
      const cursorReq = index.openCursor(range)
      cursorReq.onerror = () => reject(cursorReq.error ?? new Error('Lease recovery cursor failed'))
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result
        if (!cursor) {
          resolve()
          return
        }
        const rec = cursor.value as OutboxRecord
        if (rec.status === 'in_flight') {
          if (!this.isRecordInActiveOrg(inst, rec)) {
            const crossOrg = Boolean(activeOrgId && rec.organizationId && rec.organizationId !== activeOrgId)
            // NEVER return a previous-org or previous-generation in_flight record back to pending (R8).
            rec.status = 'quarantined'
            rec.batchId = undefined
            rec.leaseExpiresAtMs = undefined
            rec.lastErrorCode = crossOrg ? `org_changed:${activeOrgId}` : 'enrollment_generation_superseded'
            rec.updatedAtMs = nowMs
            cursor.update(rec)
          } else if (!rec.leaseExpiresAtMs || rec.leaseExpiresAtMs <= nowMs) {
            rec.status = 'pending'
            rec.batchId = undefined
            rec.leaseExpiresAtMs = undefined
            rec.updatedAtMs = nowMs
            cursor.update(rec)
            recovered += 1
          }
        }
        cursor.continue()
      }
    })
    await txDone(tx)
    return recovered
  }

  /**
   * Claim a bounded batch of pending events using a cursor on `by_status_sequence`.
   * Stops immediately once maxEvents or maxBytes is reached (never loads the entire table into memory).
   */
  async claimPendingBatch(options: {
    maxEvents: number
    maxBytes: number
    leaseMs?: number
    nowMs?: number
    excludeBindingKeys?: ReadonlySet<string>
    maxScanRecords?: number
  }): Promise<ClaimBatchResult | null> {
    const step = await this.claimPendingBatchStep(options)
    return step.claimed
  }

  /**
   * Claim a bounded homogeneous batch while reporting explicit scan-segment continuation metadata
   * so callers (and restarted Service Workers) never get stuck at the head-of-line scan cap.
   */
  async claimPendingBatchStep(options: {
    maxEvents: number
    maxBytes: number
    leaseMs?: number
    nowMs?: number
    excludeBindingKeys?: ReadonlySet<string>
    maxScanRecords?: number
    startAfterSequence?: number
    allowedEventIds?: ReadonlySet<string>
    maxSequence?: number
    eventFilter?: RemoteCommandEventFilter | null
  }): Promise<ClaimPendingBatchStepResult> {
    const nowMs = options.nowMs ?? this.now()
    const leaseMs = options.leaseMs ?? TELEMETRY_DEFAULT_LEASE_MS
    const excludeKeys = options.excludeBindingKeys
    const maxScan = options.maxScanRecords ?? 20_000
    await this.recoverExpiredLeases(nowMs)

    const db = await this.open()
    const tx = db.transaction([STORE_EVENTS, STORE_BATCHES, STORE_INSTALLATIONS], 'readwrite')
    const eventStore = tx.objectStore(STORE_EVENTS)
    const batchStore = tx.objectStore(STORE_BATCHES)
    const instStore = tx.objectStore(STORE_INSTALLATIONS)
    const inst = await reqPromise(instStore.get('singleton') as IDBRequest<InstallationRecord | undefined>)
    if (!inst) {
      await txDone(tx)
      return { claimed: null, hitScanCap: false, nextAfterSequence: 0, scannedCount: 0 }
    }

    const index = eventStore.index('by_status_sequence')
    const hasExclusions = Boolean(excludeKeys && excludeKeys.size > 0)
    const hasExplicitCursor = options.startAfterSequence !== undefined
    const startSeq = hasExplicitCursor
      ? Math.max(0, options.startAfterSequence ?? 0)
      : hasExclusions && this.lastExcludedScanSeq > 0
        ? this.lastExcludedScanSeq
        : 0
    const range =
      typeof IDBKeyRange !== 'undefined'
        ? startSeq > 0
          ? IDBKeyRange.bound(['pending', startSeq], ['pending', Infinity], true, false)
          : IDBKeyRange.bound(['pending', -Infinity], ['pending', Infinity])
        : undefined
    const chosen: OutboxRecord[] = []
    let chosenBinding: EventCatalogBinding | null = null
    let chosenCatalogKey: string | null = null
    let totalBytes = 0
    let scanned = 0
    let lastScannedSeq = startSeq
    let hitScanCapWithoutMatch = false

    await new Promise<void>((resolve, reject) => {
      const cursorReq = index.openCursor(range)
      cursorReq.onerror = () => reject(cursorReq.error ?? new Error('Cursor scan failed'))
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result
        if (!cursor) {
          resolve()
          return
        }
        scanned += 1
        if (chosen.length === 0 && scanned > maxScan) {
          hitScanCapWithoutMatch = true
          resolve()
          return
        }
        const rec = cursor.value as OutboxRecord
        lastScannedSeq = rec.sequence
        if (options.maxSequence !== undefined && rec.sequence > options.maxSequence) {
          resolve()
          return
        }
        if (rec.status !== 'pending') {
          cursor.continue()
          return
        }
        // R8: Never claim events from a previous organization or enrollment generation.
        if (!this.isRecordInActiveOrg(inst, rec)) {
          cursor.continue()
          return
        }
        if (options.allowedEventIds && !options.allowedEventIds.has(rec.eventId)) {
          cursor.continue()
          return
        }
        if (options.eventFilter && !matchesRemoteEventFilter(rec, options.eventFilter)) {
          cursor.continue()
          return
        }
        const recBinding = resolveEventCatalogBinding(rec.catalogBinding, rec.catalogRef)
        const recKey = catalogBindingKey(recBinding)
        if (excludeKeys && excludeKeys.has(recKey)) {
          cursor.continue()
          return
        }
        if (chosenCatalogKey === null) {
          chosenCatalogKey = recKey
          chosenBinding = recBinding
        } else if (recKey !== chosenCatalogKey) {
          // Keep each uploaded batch strictly homogeneous by catalog binding state + ref (R901.6).
          if (scanned > maxScan) {
            resolve()
            return
          }
          cursor.continue()
          return
        }
        if (chosen.length >= options.maxEvents) {
          resolve()
          return
        }
        if (chosen.length > 0 && totalBytes + rec.byteSize > options.maxBytes) {
          resolve()
          return
        }
        chosen.push(rec)
        totalBytes += rec.byteSize
        cursor.continue()
      }
    })

    if (!hasExplicitCursor) {
      if (hitScanCapWithoutMatch && hasExclusions) {
        this.lastExcludedScanSeq = lastScannedSeq
      } else if (!hasExclusions || chosen.length === 0) {
        this.lastExcludedScanSeq = 0
      }
    }

    if (chosen.length === 0) {
      await txDone(tx)
      return {
        claimed: null,
        hitScanCap: hitScanCapWithoutMatch,
        nextAfterSequence: hitScanCapWithoutMatch ? lastScannedSeq : 0,
        scannedCount: scanned,
      }
    }

    const batchId = randomUuid()
    const resolvedBatchBinding: EventCatalogBinding = chosenBinding ?? resolveEventCatalogBinding(chosen[0].catalogBinding, chosen[0].catalogRef)
    const batchCatalogRef =
      resolvedBatchBinding.state === 'known' && resolvedBatchBinding.ref
        ? { ...resolvedBatchBinding.ref }
        : undefined
    for (const rec of chosen) {
      rec.status = 'in_flight'
      rec.batchId = batchId
      rec.leaseExpiresAtMs = nowMs + leaseMs
      rec.retryCount += 1
      rec.updatedAtMs = nowMs
      eventStore.put(rec)
    }

    const batch: SyncBatchRecord = {
      batchId,
      installationId: inst.installationId,
      firstSequence: chosen[0].sequence,
      lastSequence: chosen[chosen.length - 1].sequence,
      eventIds: chosen.map(r => r.eventId),
      status: 'in_flight',
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      attemptCount: 1,
      catalogBinding: resolvedBatchBinding,
      ...(batchCatalogRef ? { catalogRef: batchCatalogRef } : {}),
    }
    batchStore.put(batch)
    await txDone(tx)

    return {
      claimed: {
        batch,
        events: chosen.map(r => r.event),
        records: chosen,
      },
      hitScanCap: false,
      nextAfterSequence: chosen[chosen.length - 1].sequence,
      scannedCount: scanned,
    }
  }

  /**
   * Apply server receipt: acknowledged + duplicate -> acknowledged, permanent rejections -> quarantined,
   * anything else (missing/temporary rejection) -> back to pending.
   */
  async settleBatch(
    batchId: string,
    result: {
      acceptedEventIds: readonly string[]
      duplicateEventIds: readonly string[]
      rejectedEvents: ReadonlyArray<{
        eventId: string
        reason: string
        errorCode: string
        permanent: boolean
        recoverableCompatibility?: boolean
      }>
    },
    nowMs = this.now()
  ): Promise<void> {
    const db = await this.open()
    const tx = db.transaction([STORE_EVENTS, STORE_BATCHES, STORE_DEAD_LETTER], 'readwrite')
    const eventStore = tx.objectStore(STORE_EVENTS)
    const batchStore = tx.objectStore(STORE_BATCHES)
    const deadStore = tx.objectStore(STORE_DEAD_LETTER)

    const batch = await reqPromise(batchStore.get(batchId) as IDBRequest<SyncBatchRecord | undefined>)
    if (!batch) {
      await txDone(tx)
      return
    }

    const ackSet = new Set<string>([...result.acceptedEventIds, ...result.duplicateEventIds])
    const rejectedMap = new Map(result.rejectedEvents.map(item => [item.eventId, item]))

    let ackedCount = 0
    let pendingBackCount = 0

    for (const eventId of batch.eventIds) {
      const rec = await reqPromise(eventStore.get(eventId) as IDBRequest<OutboxRecord | undefined>)
      if (!rec) continue
      // Stale receipt guard (REG-028): never overwrite an event already reclaimed by a newer batch.
      if (rec.status !== 'in_flight' || rec.batchId !== batchId) continue
      if (ackSet.has(eventId)) {
        rec.status = 'acknowledged'
        rec.acknowledgedAtMs = nowMs
        rec.leaseExpiresAtMs = undefined
        rec.batchId = undefined
        rec.updatedAtMs = nowMs
        eventStore.put(rec)
        ackedCount += 1
      } else if (rejectedMap.get(eventId)?.permanent) {
        const rej = rejectedMap.get(eventId)!
        const recoverable =
          rej.recoverableCompatibility === true ||
          (RECOVERABLE_COMPAT_ERROR_CODES.has(rej.errorCode) && !BLOCKED_RECOVERY_ERROR_CODES.has(rej.errorCode))
        rec.status = 'quarantined'
        rec.leaseExpiresAtMs = undefined
        rec.batchId = undefined
        rec.lastErrorCode = rej.errorCode
        rec.recoverableCompatibility = recoverable
        rec.updatedAtMs = nowMs
        eventStore.put(rec)
        const dead: DeadLetterEventRecord = {
          eventId: rec.eventId,
          reason: rej.reason,
          errorCode: rej.errorCode,
          quarantinedAtMs: nowMs,
          event: rec.event,
          ...(rec.catalogRef ? { catalogRef: rec.catalogRef } : {}),
          recoverableCompatibility: recoverable,
          ...(rec.recoveryAudit ? { recoveryAudit: rec.recoveryAudit } : {}),
        }
        deadStore.put(dead)
      } else {
        rec.status = 'pending'
        rec.leaseExpiresAtMs = undefined
        rec.batchId = undefined
        rec.lastErrorCode = rejectedMap.get(eventId)?.errorCode
        rec.updatedAtMs = nowMs
        eventStore.put(rec)
        pendingBackCount += 1
      }
    }

    batch.status = pendingBackCount > 0 ? (ackedCount > 0 ? 'partial' : 'failed') : 'completed'
    batch.updatedAtMs = nowMs
    batchStore.put(batch)
    await txDone(tx)
  }

  /**
   * Release a batch back to pending after network/server error or lost receipt.
   */
  async releaseBatchToPending(batchId: string, errorMessage: string, nowMs = this.now()): Promise<void> {
    const db = await this.open()
    const tx = db.transaction([STORE_EVENTS, STORE_BATCHES], 'readwrite')
    const eventStore = tx.objectStore(STORE_EVENTS)
    const batchStore = tx.objectStore(STORE_BATCHES)
    const batch = await reqPromise(batchStore.get(batchId) as IDBRequest<SyncBatchRecord | undefined>)
    if (batch) {
      for (const eventId of batch.eventIds) {
        const rec = await reqPromise(eventStore.get(eventId) as IDBRequest<OutboxRecord | undefined>)
        if (rec && rec.status === 'in_flight' && rec.batchId === batchId) {
          rec.status = 'pending'
          rec.batchId = undefined
          rec.leaseExpiresAtMs = undefined
          rec.updatedAtMs = nowMs
          eventStore.put(rec)
        }
      }
      batch.status = 'failed'
      batch.lastError = errorMessage.slice(0, 200)
      batch.updatedAtMs = nowMs
      batchStore.put(batch)
    }
    await txDone(tx)
  }

  async markDesktopMirrored(eventIds: readonly string[]): Promise<void> {
    if (!eventIds.length) return
    const db = await this.open()
    const tx = db.transaction([STORE_EVENTS], 'readwrite')
    const store = tx.objectStore(STORE_EVENTS)
    for (const id of eventIds) {
      const rec = await reqPromise(store.get(id) as IDBRequest<OutboxRecord | undefined>)
      if (rec) {
        rec.desktopMirrored = true
        store.put(rec)
      }
    }
    await txDone(tx)
  }

  async getSyncState(): Promise<SyncStateRecord> {
    const db = await this.open()
    const tx = db.transaction([STORE_SYNC_STATE], 'readonly')
    const existing = await reqPromise(
      tx.objectStore(STORE_SYNC_STATE).get('singleton') as IDBRequest<SyncStateRecord | undefined>
    )
    await txDone(tx)
    return existing ?? {
      id: 'singleton',
      consecutiveFailures: 0,
      authPaused: false,
      missedWindowDetected: false,
    }
  }

  async updateSyncState(patch: Partial<Omit<SyncStateRecord, 'id'>>): Promise<SyncStateRecord> {
    const db = await this.open()
    const tx = db.transaction([STORE_SYNC_STATE], 'readwrite')
    const store = tx.objectStore(STORE_SYNC_STATE)
    const current = (await reqPromise(store.get('singleton') as IDBRequest<SyncStateRecord | undefined>)) ?? {
      id: 'singleton',
      consecutiveFailures: 0,
      authPaused: false,
      missedWindowDetected: false,
    }
    const next: SyncStateRecord = { ...current, ...patch, id: 'singleton' }
    store.put(next)
    await txDone(tx)
    return next
  }

  async getStorageHealth(): Promise<StorageHealthRecord> {
    const db = await this.open()
    const tx = db.transaction([STORE_STORAGE_HEALTH], 'readonly')
    const existing = await reqPromise(
      tx.objectStore(STORE_STORAGE_HEALTH).get('singleton') as IDBRequest<StorageHealthRecord | undefined>
    )
    await txDone(tx)
    return existing ?? {
      id: 'singleton',
      dbVersion: TELEMETRY_DB_VERSION,
      dataGapDetected: false,
      droppedDebugCount: 0,
      droppedCriticalCount: 0,
      updatedAtMs: this.now(),
    }
  }

  async updateStorageHealth(patch: Partial<Omit<StorageHealthRecord, 'id' | 'dbVersion'>>): Promise<void> {
    const db = await this.open()
    const tx = db.transaction([STORE_STORAGE_HEALTH], 'readwrite')
    const store = tx.objectStore(STORE_STORAGE_HEALTH)
    const current = (await reqPromise(store.get('singleton') as IDBRequest<StorageHealthRecord | undefined>)) ?? {
      id: 'singleton',
      dbVersion: TELEMETRY_DB_VERSION,
      dataGapDetected: false,
      droppedDebugCount: 0,
      droppedCriticalCount: 0,
      updatedAtMs: this.now(),
    }
    store.put({ ...current, ...patch, id: 'singleton', dbVersion: TELEMETRY_DB_VERSION, updatedAtMs: this.now() })
    await txDone(tx)
  }

  async getCounts(): Promise<TelemetryStorageCounts> {
    const db = await this.open()
    const tx = db.transaction([STORE_EVENTS], 'readonly')
    const all = await reqPromise(tx.objectStore(STORE_EVENTS).getAll() as IDBRequest<OutboxRecord[]>)
    await txDone(tx)
    let pendingCount = 0
    let inFlightCount = 0
    let acknowledgedCount = 0
    let quarantinedCount = 0
    let knownCatalogCount = 0
    let legacyUnknownCount = 0
    let captureUnavailableCount = 0
    let invalidCatalogReferenceCount = 0
    let estimatedBytes = 0
    let oldestPendingAtMs: number | undefined
    let desktopMirroredCount = 0
    for (const rec of all) {
      estimatedBytes += rec.byteSize
      if (rec.desktopMirrored) desktopMirroredCount += 1
      if (rec.status === 'pending') {
        pendingCount += 1
        if (oldestPendingAtMs === undefined || rec.createdAtMs < oldestPendingAtMs) {
          oldestPendingAtMs = rec.createdAtMs
        }
      } else if (rec.status === 'in_flight') {
        inFlightCount += 1
        if (oldestPendingAtMs === undefined || rec.createdAtMs < oldestPendingAtMs) {
          oldestPendingAtMs = rec.createdAtMs
        }
      } else if (rec.status === 'acknowledged') {
        acknowledgedCount += 1
      } else if (rec.status === 'quarantined') {
        quarantinedCount += 1
      }
      const binding = resolveEventCatalogBinding(rec.catalogBinding, rec.catalogRef)
      if (binding.state === 'known') knownCatalogCount += 1
      else if (binding.state === 'legacy_unknown') legacyUnknownCount += 1
      else if (binding.state === 'capture_unavailable') captureUnavailableCount += 1
      else if (binding.state === 'invalid_reference') invalidCatalogReferenceCount += 1
    }
    return {
      pendingCount,
      inFlightCount,
      acknowledgedCount,
      quarantinedCount,
      knownCatalogCount,
      legacyUnknownCount,
      captureUnavailableCount,
      invalidCatalogReferenceCount,
      estimatedBytes,
      oldestPendingAtMs,
      desktopMirroredCount,
    }
  }

  /**
   * Capture an immutable fixed-cohort snapshot of pending/in-flight event IDs at sync start (Phase 12.2).
   * Uses the `by_status` index so historical acknowledged/quarantined/dead-letter rows are NOT scanned
   * and can never alter the cohort denominator (`targetCount`) later.
   */
  async captureCohortWatermark(): Promise<{ highWaterSeq: number; targetCount: number; targetEventIds: string[] }> {
    const db = await this.open()
    const tx = db.transaction([STORE_EVENTS], 'readonly')
    const store = tx.objectStore(STORE_EVENTS)
    const statusIdx = store.index('by_status')
    const pending = await reqPromise(statusIdx.getAll('pending') as IDBRequest<OutboxRecord[]>)
    const inFlight = await reqPromise(statusIdx.getAll('in_flight') as IDBRequest<OutboxRecord[]>)
    await txDone(tx)
    let highWaterSeq = 0
    const seen = new Set<string>()
    const targetEventIds: string[] = []
    for (const rec of [...pending, ...inFlight]) {
      if (rec.sequence > highWaterSeq) highWaterSeq = rec.sequence
      if (!seen.has(rec.eventId)) {
        seen.add(rec.eventId)
        targetEventIds.push(rec.eventId)
      }
    }
    return { highWaterSeq, targetCount: targetEventIds.length, targetEventIds }
  }

  /**
   * Compute mutually exclusive post-ACK status counts strictly for the immutable captured cohort.
   * Accepts a snapshot `{ highWaterSeq, targetCount, targetEventIds }` (preferred) or a legacy numeric watermark.
   */
  async getCohortSummary(cohort: number | { highWaterSeq: number; targetCount?: number; targetEventIds?: readonly string[] }): Promise<{
    highWaterSeq: number
    targetCount: number
    ackedCount: number
    pendingCount: number
    inFlightCount: number
    quarantinedCount: number
    deadLetterCount: number
    missingCount: number
    cohortDrained: boolean
  }> {
    const db = await this.open()
    const tx = db.transaction([STORE_EVENTS, STORE_DEAD_LETTER], 'readonly')
    const evStore = tx.objectStore(STORE_EVENTS)
    const dlStore = tx.objectStore(STORE_DEAD_LETTER)
    let ackedCount = 0
    let pendingCount = 0
    let inFlightCount = 0
    let quarantinedCount = 0
    let deadLetterCount = 0
    let missingCount = 0
    const highWaterSeq = typeof cohort === 'number' ? cohort : cohort.highWaterSeq
    if (typeof cohort === 'object' && Array.isArray(cohort.targetEventIds)) {
      const ids: readonly string[] = Array.from(new Set(cohort.targetEventIds))
      const evRecords = await Promise.all(
        ids.map(id => reqPromise(evStore.get(id) as IDBRequest<OutboxRecord | undefined>))
      )
      const missingIds: string[] = []
      for (let i = 0; i < ids.length; i += 1) {
        const rec = evRecords[i]
        if (!rec) {
          missingIds.push(ids[i])
          continue
        }
        if (rec.status === 'acknowledged') ackedCount += 1
        else if (rec.status === 'pending') pendingCount += 1
        else if (rec.status === 'in_flight') inFlightCount += 1
        else if (rec.status === 'quarantined') quarantinedCount += 1
        else missingCount += 1
      }
      if (missingIds.length > 0) {
        const dlRecords = await Promise.all(
          missingIds.map(id => reqPromise(dlStore.get(id) as IDBRequest<DeadLetterEventRecord | undefined>))
        )
        for (const dl of dlRecords) {
          if (dl) deadLetterCount += 1
          else missingCount += 1
        }
      }
      await txDone(tx)
      const cohortDrained =
        ids.length === 0
          ? pendingCount === 0 && inFlightCount === 0
          : ackedCount === ids.length &&
            pendingCount === 0 &&
            inFlightCount === 0 &&
            quarantinedCount === 0 &&
            deadLetterCount === 0 &&
            missingCount === 0
      return {
        highWaterSeq,
        targetCount: ids.length,
        ackedCount,
        pendingCount,
        inFlightCount,
        quarantinedCount,
        deadLetterCount,
        missingCount,
        cohortDrained,
      }
    }
    // Legacy numeric watermark fallback (kept for backwards compatibility)
    const all = await reqPromise(evStore.getAll() as IDBRequest<OutboxRecord[]>)
    const deadAll = await reqPromise(dlStore.getAll() as IDBRequest<DeadLetterEventRecord[]>)
    await txDone(tx)
    let targetCount = 0
    for (const rec of all) {
      if (rec.sequence > highWaterSeq) continue
      targetCount += 1
      if (rec.status === 'acknowledged') ackedCount += 1
      else if (rec.status === 'pending') pendingCount += 1
      else if (rec.status === 'in_flight') inFlightCount += 1
      else if (rec.status === 'quarantined') quarantinedCount += 1
    }
    return {
      highWaterSeq,
      targetCount,
      ackedCount,
      pendingCount,
      inFlightCount,
      quarantinedCount,
      deadLetterCount: deadAll.length,
      missingCount: 0,
      cohortDrained: pendingCount === 0 && inFlightCount === 0 && quarantinedCount === 0 && deadAll.length === 0,
    }
  }

  /**
   * Prune ONLY acknowledged events older than retentionMs. Unacknowledged events are NEVER deleted silently.
   */
  async pruneAcknowledged(retentionMs: number, nowMs = this.now()): Promise<number> {
    const cutoff = nowMs - Math.max(0, retentionMs)
    const db = await this.open()
    const tx = db.transaction([STORE_EVENTS], 'readwrite')
    const store = tx.objectStore(STORE_EVENTS)
    const acked = await reqPromise(store.index('by_status').getAll('acknowledged') as IDBRequest<OutboxRecord[]>)
    let removed = 0
    for (const rec of acked) {
      if ((rec.acknowledgedAtMs ?? rec.updatedAtMs) <= cutoff) {
        store.delete(rec.eventId)
        removed += 1
      }
    }
    await txDone(tx)
    if (removed > 0) this.replayRunsSeenAboveCache.clear()
    return removed
  }

  /**
   * Bounded reverse-cursor scan over `by_sequence` (never loads the entire table into memory).
   */
  async listRecentEvents(limit = 200): Promise<OutboxRecord[]> {
    const db = await this.open()
    const tx = db.transaction([STORE_EVENTS], 'readonly')
    const index = tx.objectStore(STORE_EVENTS).index('by_sequence')
    const cap = Math.max(1, Math.min(limit, 1000))
    const collected: OutboxRecord[] = []
    await new Promise<void>((resolve, reject) => {
      const cursorReq = index.openCursor(undefined, 'prev')
      cursorReq.onerror = () => reject(cursorReq.error ?? new Error('cursor_failed'))
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result
        if (!cursor || collected.length >= cap) {
          resolve()
          return
        }
        collected.push(cursor.value as OutboxRecord)
        cursor.continue()
      }
    })
    await txDone(tx)
    return collected
  }

  /**
   * Bounded cursor scan over `by_status_sequence` for pending events (never loads all events into memory).
   */
  async listPendingEvents(limit = 200): Promise<OutboxRecord[]> {
    const db = await this.open()
    const tx = db.transaction([STORE_EVENTS], 'readonly')
    const index = tx.objectStore(STORE_EVENTS).index('by_status_sequence')
    const range =
      typeof IDBKeyRange !== 'undefined'
        ? IDBKeyRange.bound(['pending', -Infinity], ['pending', Infinity])
        : undefined
    const cap = Math.max(1, Math.min(limit, 1000))
    const collected: OutboxRecord[] = []
    await new Promise<void>((resolve, reject) => {
      const cursorReq = index.openCursor(range)
      cursorReq.onerror = () => reject(cursorReq.error ?? new Error('cursor_failed'))
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result
        if (!cursor || collected.length >= cap) {
          resolve()
          return
        }
        const rec = cursor.value as OutboxRecord
        if (rec.status === 'pending') {
          collected.push(rec)
        }
        cursor.continue()
      }
    })
    await txDone(tx)
    return collected
  }

  /**
   * Soft-limit capacity governance:
   * 1. Prunes acknowledged records older than retentionMs first.
   * 2. If still over maxEventsSoftLimit, drops low-priority pending `debug` records only.
   * 3. NEVER silently deletes unacknowledged audit/business/WAL records.
   */
  async enforceCapacityBudget(
    maxEventsSoftLimit: number,
    ackRetentionMs: number,
    nowMs = this.now(),
  ): Promise<{ prunedAcknowledged: number; droppedDebug: number; degraded: boolean }> {
    const prunedAcknowledged = await this.pruneAcknowledged(ackRetentionMs, nowMs)
    const counts = await this.getCounts()
    const total = counts.pendingCount + counts.inFlightCount + counts.acknowledgedCount + counts.quarantinedCount
    if (total <= maxEventsSoftLimit) {
      return { prunedAcknowledged, droppedDebug: 0, degraded: false }
    }
    let toDrop = total - maxEventsSoftLimit
    let droppedDebug = 0
    const db = await this.open()
    const tx = db.transaction([STORE_EVENTS, STORE_STORAGE_HEALTH], 'readwrite')
    const store = tx.objectStore(STORE_EVENTS)
    const index = store.index('by_status_sequence')
    const range =
      typeof IDBKeyRange !== 'undefined'
        ? IDBKeyRange.bound(['pending', -Infinity], ['pending', Infinity])
        : undefined
    await new Promise<void>((resolve, reject) => {
      const cursorReq = index.openCursor(range)
      cursorReq.onerror = () => reject(cursorReq.error ?? new Error('cursor_failed'))
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result
        if (!cursor || toDrop <= 0) {
          resolve()
          return
        }
        const rec = cursor.value as OutboxRecord
        if (rec.status === 'pending' && rec.event.severity === 'debug') {
          cursor.delete()
          droppedDebug += 1
          toDrop -= 1
        }
        cursor.continue()
      }
    })
    const degraded = toDrop > 0
    if (droppedDebug > 0 || degraded) {
      const healthStore = tx.objectStore(STORE_STORAGE_HEALTH)
      const curHealth = (await reqPromise(healthStore.get('singleton') as IDBRequest<StorageHealthRecord | undefined>)) ?? {
        id: 'singleton',
        dbVersion: TELEMETRY_DB_VERSION,
        dataGapDetected: false,
        droppedDebugCount: 0,
        droppedCriticalCount: 0,
        updatedAtMs: nowMs,
      }
      curHealth.droppedDebugCount += droppedDebug
      if (degraded) {
        curHealth.dataGapDetected = true
        curHealth.dataGapReason = 'soft_limit_pressure'
      }
      curHealth.updatedAtMs = nowMs
      healthStore.put(curHealth)
    }
    await txDone(tx)
    if (prunedAcknowledged > 0 || droppedDebug > 0) this.replayRunsSeenAboveCache.clear()
    return { prunedAcknowledged, droppedDebug, degraded }
  }

  /**
   * Cursor-based lookup of unmirrored pending events to prevent head-of-line starvation
   * when the first N pending events are already mirrored to Desktop SQLite (Phase 9.1-R R04).
   */
  async listUnmirroredEvents(limit = 50): Promise<OutboxRecord[]> {
    const db = await this.open()
    const tx = db.transaction([STORE_EVENTS], 'readonly')
    const index = tx.objectStore(STORE_EVENTS).index('by_status')
    const cap = Math.max(1, Math.min(limit, 500))
    const collected: OutboxRecord[] = []
    await new Promise<void>((resolve, reject) => {
      const cursorReq = index.openCursor('pending')
      cursorReq.onerror = () => reject(cursorReq.error ?? new Error('cursor_failed'))
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result
        if (!cursor || collected.length >= cap) {
          resolve()
          return
        }
        const rec = cursor.value as OutboxRecord
        if (!rec.desktopMirrored) {
          collected.push(rec)
        }
        cursor.continue()
      }
    })
    await txDone(tx)
    collected.sort((a, b) => a.sequence - b.sequence)
    return collected
  }

  /**
   * Controlled re-evaluation of historically quarantined events caused ONLY by
   * catalog/version mismatch (`WORKFLOW_UNKNOWN`, `METRIC_UNKNOWN`,
   * `UNSUPPORTED_MEASUREMENT_VERSION`). Never recovers sensitive or invalid events.
   */
  async reevaluateQuarantinedEvents(
    options: {
      dryRun?: boolean
      workflowIds?: readonly string[]
      errorCodes?: readonly string[]
      sinceMs?: number
      untilMs?: number
      reason?: string
      nowMs?: number
    } = {},
  ): Promise<{ scanned: number; eligible: number; recovered: number; skippedBlocked: number; eventIds: string[] }> {
    const nowMs = options.nowMs ?? this.now()
    const wfFilter = options.workflowIds ? new Set(options.workflowIds) : null
    const codeFilter = options.errorCodes ? new Set(options.errorCodes) : null
    const db = await this.open()
    const mode: IDBTransactionMode = options.dryRun ? 'readonly' : 'readwrite'
    const tx = db.transaction([STORE_EVENTS, STORE_DEAD_LETTER], mode)
    const eventStore = tx.objectStore(STORE_EVENTS)
    const deadStore = tx.objectStore(STORE_DEAD_LETTER)
    const quarantined = await reqPromise(eventStore.index('by_status').getAll('quarantined') as IDBRequest<OutboxRecord[]>)

    let scanned = 0
    let eligible = 0
    let recovered = 0
    let skippedBlocked = 0
    const eventIds: string[] = []

    for (const rec of quarantined) {
      scanned += 1
      const errCode = rec.lastErrorCode || ''
      if (BLOCKED_RECOVERY_ERROR_CODES.has(errCode) || !RECOVERABLE_COMPAT_ERROR_CODES.has(errCode)) {
        skippedBlocked += 1
        continue
      }
      if (codeFilter && !codeFilter.has(errCode)) continue
      const wfId = rec.event.workflow?.workflowId || ''
      if (wfFilter && !wfFilter.has(wfId)) continue
      if (options.sinceMs !== undefined && rec.createdAtMs < options.sinceMs) continue
      if (options.untilMs !== undefined && rec.createdAtMs > options.untilMs) continue

      const resanitized = sanitizeTelemetryEvent(rec.event)
      if (!validateEventSize(resanitized).ok) {
        skippedBlocked += 1
        continue
      }
      eligible += 1
      eventIds.push(rec.eventId)
      if (!options.dryRun) {
        const auditEntry: RecoveryAuditEntry = {
          atMs: nowMs,
          action: 'reevaluate_to_pending',
          reason: options.reason || `recovered_from:${errCode}`,
        }
        rec.event = resanitized
        rec.status = 'pending'
        rec.batchId = undefined
        rec.leaseExpiresAtMs = undefined
        rec.recoverableCompatibility = true
        rec.recoveryAudit = [...(rec.recoveryAudit ?? []), auditEntry]
        rec.updatedAtMs = nowMs
        eventStore.put(rec)
        deadStore.delete(rec.eventId)
        recovered += 1
      }
    }

    await txDone(tx)
    if (recovered > 0) this.replayRunsSeenAboveCache.clear()
    return { scanned, eligible, recovered, skippedBlocked, eventIds }
  }

  async countRecoverableQuarantined(): Promise<number> {
    const db = await this.open()
    const tx = db.transaction([STORE_EVENTS], 'readonly')
    const quarantined = await reqPromise(tx.objectStore(STORE_EVENTS).index('by_status').getAll('quarantined') as IDBRequest<OutboxRecord[]>)
    await txDone(tx)
    return quarantined.filter(rec => {
      const code = rec.lastErrorCode || ''
      return RECOVERABLE_COMPAT_ERROR_CODES.has(code) && !BLOCKED_RECOVERY_ERROR_CODES.has(code)
    }).length
  }

  async listDeadLetters(limit = 100): Promise<DeadLetterEventRecord[]> {
    const db = await this.open()
    const tx = db.transaction([STORE_DEAD_LETTER], 'readonly')
    const all = await reqPromise(tx.objectStore(STORE_DEAD_LETTER).getAll() as IDBRequest<DeadLetterEventRecord[]>)
    await txDone(tx)
    all.sort((a, b) => b.quarantinedAtMs - a.quarantinedAtMs)
    return all.slice(0, Math.max(1, Math.min(limit, 500)))
  }

  async listWorkflowRuns(limit = 100): Promise<WorkflowRunStateRecord[]> {
    const db = await this.open()
    const tx = db.transaction([STORE_RUN_STATE], 'readonly')
    const all = await reqPromise(tx.objectStore(STORE_RUN_STATE).getAll() as IDBRequest<WorkflowRunStateRecord[]>)
    await txDone(tx)
    all.sort((a, b) => b.updatedAtMs - a.updatedAtMs)
    return all.slice(0, Math.max(1, Math.min(limit, 500)))
  }

  // --- Phase 12.4 Remote Sync Command Cohorts & Retained Reconciliation ---

  async getRemoteCommandState(): Promise<RemoteCommandStateRecord> {
    const db = await this.open()
    const tx = db.transaction([STORE_REMOTE_STATE], 'readonly')
    const existing = await reqPromise(
      tx.objectStore(STORE_REMOTE_STATE).get('singleton') as IDBRequest<RemoteCommandStateRecord | undefined>,
    )
    await txDone(tx)
    return existing ?? {
      id: 'singleton',
      nextPollAtMs: 0,
      progressSeq: 0,
      consecutivePollFailures: 0,
      activeCommand: null,
      pendingClaimRequestId: null,
      pendingFinish: null,
      lastCompletedSummary: null,
    }
  }

  async updateRemoteCommandState(patch: Partial<Omit<RemoteCommandStateRecord, 'id'>>): Promise<RemoteCommandStateRecord> {
    const db = await this.open()
    const tx = db.transaction([STORE_REMOTE_STATE], 'readwrite')
    const store = tx.objectStore(STORE_REMOTE_STATE)
    const current = (await reqPromise(store.get('singleton') as IDBRequest<RemoteCommandStateRecord | undefined>)) ?? {
      id: 'singleton',
      nextPollAtMs: 0,
      progressSeq: 0,
      consecutivePollFailures: 0,
      activeCommand: null,
      pendingClaimRequestId: null,
      pendingFinish: null,
      lastCompletedSummary: null,
    }
    const next: RemoteCommandStateRecord = { ...current, ...patch, id: 'singleton' }
    store.put(next)
    await txDone(tx)
    return next
  }

  async getRemoteCommandCohort(commandId: string): Promise<RemoteCommandCohortRecord | null> {
    const db = await this.open()
    const tx = db.transaction([STORE_REMOTE_COHORTS], 'readonly')
    const rec = await reqPromise(
      tx.objectStore(STORE_REMOTE_COHORTS).get(commandId) as IDBRequest<RemoteCommandCohortRecord | undefined>,
    )
    await txDone(tx)
    return rec ?? null
  }

  /**
   * Freeze an immutable filtered cohort for FLUSH_PENDING without scanning acknowledged rows.
   * Persists durable evidence in `remote_command_cohorts` so ackRetentionMs=0 cannot erase settlement proof (T19).
   */
  async captureFilteredCohort(
    commandId: string,
    filter: RemoteCommandEventFilter,
    nowMs = this.now(),
  ): Promise<RemoteCommandCohortRecord> {
    const existing = await this.getRemoteCommandCohort(commandId)
    if (existing) return existing

    await this.recoverExpiredLeases(nowMs)
    const db = await this.open()
    const tx = db.transaction([STORE_EVENTS, STORE_REMOTE_COHORTS], 'readwrite')
    const evStore = tx.objectStore(STORE_EVENTS)
    const cohortStore = tx.objectStore(STORE_REMOTE_COHORTS)
    const index = evStore.index('by_status_sequence')

    const targetEventIds: string[] = []
    let highWaterSeq = 0
    let blockingInFlightCount = 0
    let quarantinedMatchingCount = 0

    const scanStatus = (status: 'pending' | 'in_flight' | 'quarantined') =>
      new Promise<void>((resolve, reject) => {
        const range =
          typeof IDBKeyRange !== 'undefined'
            ? IDBKeyRange.bound([status, -Infinity], [status, Infinity])
            : undefined
        const req = index.openCursor(range)
        req.onerror = () => reject(req.error ?? new Error('cohort_scan_failed'))
        req.onsuccess = () => {
          const cursor = req.result
          if (!cursor) {
            resolve()
            return
          }
          const rec = cursor.value as OutboxRecord
          if (rec.status === status && matchesRemoteEventFilter(rec, filter)) {
            if (status === 'pending') {
              targetEventIds.push(rec.eventId)
              if (rec.sequence > highWaterSeq) highWaterSeq = rec.sequence
            } else if (status === 'in_flight') {
              blockingInFlightCount += 1
            } else if (status === 'quarantined') {
              quarantinedMatchingCount += 1
            }
          }
          cursor.continue()
        }
      })

    await scanStatus('pending')
    await scanStatus('in_flight')
    await scanStatus('quarantined')

    const cohort: RemoteCommandCohortRecord = {
      commandId,
      filter,
      highWaterSeq,
      targetEventIds,
      targetCount: targetEventIds.length,
      blockingInFlightCount,
      quarantinedMatchingCount,
      settledAcceptedIds: [],
      settledDuplicateIds: [],
      settledQuarantinedIds: [],
      physicalAttempts: 0,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    }
    cohortStore.put(cohort)
    await txDone(tx)
    return cohort
  }

  /**
   * Persist settlement evidence into `remote_command_cohorts` BEFORE pruneAcknowledged() runs.
   */
  async recordCohortSettlement(
    commandId: string,
    result: {
      acceptedEventIds: readonly string[]
      duplicateEventIds: readonly string[]
      quarantinedEventIds?: readonly string[]
    },
    nowMs = this.now(),
  ): Promise<RemoteCommandCohortRecord | null> {
    const db = await this.open()
    const tx = db.transaction([STORE_REMOTE_COHORTS], 'readwrite')
    const store = tx.objectStore(STORE_REMOTE_COHORTS)
    const cur = await reqPromise(store.get(commandId) as IDBRequest<RemoteCommandCohortRecord | undefined>)
    if (!cur) {
      await txDone(tx)
      return null
    }
    const accSet = new Set(cur.settledAcceptedIds)
    const dupSet = new Set(cur.settledDuplicateIds)
    const quarSet = new Set(cur.settledQuarantinedIds)
    for (const id of result.acceptedEventIds) {
      if (!dupSet.has(id)) accSet.add(id)
    }
    for (const id of result.duplicateEventIds) {
      if (!accSet.has(id)) dupSet.add(id)
    }
    for (const id of result.quarantinedEventIds ?? []) {
      quarSet.add(id)
    }
    const next: RemoteCommandCohortRecord = {
      ...cur,
      settledAcceptedIds: [...accSet],
      settledDuplicateIds: [...dupSet],
      settledQuarantinedIds: [...quarSet],
      physicalAttempts: cur.physicalAttempts + 1,
      updatedAtMs: nowMs,
    }
    store.put(next)
    await txDone(tx)
    return next
  }

  /**
   * Bounded cursor scan of locally retained events (`pending` + `acknowledged`) matching filter.
   * Never mutates `acknowledged` back to `pending` and never includes `quarantined` records.
   */
  async scanRetainedEventRefsPage(options: {
    filter: RemoteCommandEventFilter
    afterSequence?: number
    pageSize?: number
  }): Promise<{ refs: RetainedEventRef[]; nextAfterSequence: number; done: boolean; oldestRetainedAtMs?: number }> {
    const db = await this.open()
    const tx = db.transaction([STORE_EVENTS, STORE_INSTALLATIONS], 'readonly')
    const inst = await reqPromise(tx.objectStore(STORE_INSTALLATIONS).get('singleton') as IDBRequest<InstallationRecord | undefined>)
    const index = tx.objectStore(STORE_EVENTS).index('by_sequence')
    const startSeq = Math.max(0, options.afterSequence ?? 0)
    const pageSize = Math.max(1, Math.min(options.pageSize ?? 200, 500))
    const range =
      typeof IDBKeyRange !== 'undefined' && startSeq > 0
        ? IDBKeyRange.lowerBound(startSeq, true)
        : undefined
    const refs: RetainedEventRef[] = []
    let lastSeq = startSeq
    let done = true
    let oldestRetainedAtMs: number | undefined

    await new Promise<void>((resolve, reject) => {
      const req = index.openCursor(range)
      req.onerror = () => reject(req.error ?? new Error('retained_scan_failed'))
      req.onsuccess = () => {
        const cursor = req.result
        if (!cursor) {
          done = true
          resolve()
          return
        }
        const rec = cursor.value as OutboxRecord
        lastSeq = rec.sequence
        if (!this.isRecordInActiveOrg(inst, rec)) {
          cursor.continue()
          return
        }
        const occMs = Date.parse(rec.event.occurredAt)
        if (Number.isFinite(occMs) && (oldestRetainedAtMs === undefined || occMs < oldestRetainedAtMs)) {
          oldestRetainedAtMs = occMs
        }
        if ((rec.status === 'pending' || rec.status === 'acknowledged') && matchesRemoteEventFilter(rec, options.filter)) {
          const actor = rec.event.actor
          refs.push({
            eventId: rec.eventId,
            occurredAt: rec.event.occurredAt,
            ...(rec.event.workflow?.workflowId ? { workflowId: rec.event.workflow.workflowId } : {}),
            sequence: rec.sequence,
            ...(actor?.subjectRef ? { subjectRef: actor.subjectRef } : {}),
            ...(actor?.bindingVersion !== undefined ? { bindingVersion: actor.bindingVersion } : {}),
            ...(actor?.departmentObservationRef ? { departmentObservationRef: actor.departmentObservationRef } : {}),
          })
          if (refs.length >= pageSize) {
            done = false
            resolve()
            return
          }
        }
        cursor.continue()
      }
    })
    await txDone(tx)
    return { refs, nextAfterSequence: lastSeq, done, oldestRetainedAtMs }
  }

  /**
   * Build an isolated repair batch strictly for server-proven recoverable missing event IDs.
   * Keeps original eventId and catalogBinding intact without bulk-resetting acknowledged records to pending.
   */
  async claimExplicitEventIdsForRepair(
    eventIds: readonly string[],
    nowMs = this.now(),
  ): Promise<ClaimBatchResult | null> {
    if (eventIds.length === 0) return null
    const db = await this.open()
    const tx = db.transaction([STORE_EVENTS, STORE_BATCHES, STORE_INSTALLATIONS], 'readwrite')
    const eventStore = tx.objectStore(STORE_EVENTS)
    const batchStore = tx.objectStore(STORE_BATCHES)
    const instStore = tx.objectStore(STORE_INSTALLATIONS)
    const inst = await reqPromise(instStore.get('singleton') as IDBRequest<InstallationRecord | undefined>)
    if (!inst) {
      await txDone(tx)
      return null
    }
    const chosen: OutboxRecord[] = []
    for (const eid of Array.from(new Set(eventIds))) {
      const rec = await reqPromise(eventStore.get(eid) as IDBRequest<OutboxRecord | undefined>)
      if (rec && this.isRecordInActiveOrg(inst, rec) && (rec.status === 'acknowledged' || rec.status === 'pending')) {
        chosen.push(rec)
      }
    }
    if (chosen.length === 0) {
      await txDone(tx)
      return null
    }
    chosen.sort((a, b) => a.sequence - b.sequence)
    const batchId = randomUuid()
    const batchBinding = resolveEventCatalogBinding(chosen[0].catalogBinding, chosen[0].catalogRef)
    const batch: SyncBatchRecord = {
      batchId,
      installationId: inst.installationId,
      firstSequence: chosen[0].sequence,
      lastSequence: chosen[chosen.length - 1].sequence,
      eventIds: chosen.map(r => r.eventId),
      status: 'in_flight',
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      attemptCount: 1,
      catalogBinding: batchBinding,
      ...(batchBinding.state === 'known' && batchBinding.ref ? { catalogRef: { ...batchBinding.ref } } : {}),
    }
    batchStore.put(batch)
    await txDone(tx)
    return {
      batch,
      events: chosen.map(r => r.event),
      records: chosen,
    }
  }

  // Phase 12.5: Identity binding, observation outbox, and cross-org quarantine helpers.
  async getIdentityBinding<T = Record<string, unknown>>(key: string): Promise<T | null> {
    const db = await this.open()
    const tx = db.transaction([STORE_IDENTITY_BINDINGS], 'readonly')
    const store = tx.objectStore(STORE_IDENTITY_BINDINGS)
    const row = await reqPromise(store.get(key) as IDBRequest<T | undefined>)
    await txDone(tx)
    return row ?? null
  }

  async saveIdentityBinding<T extends { key: string }>(record: T): Promise<void> {
    const db = await this.open()
    const tx = db.transaction([STORE_IDENTITY_BINDINGS], 'readwrite')
    tx.objectStore(STORE_IDENTITY_BINDINGS).put(record)
    await txDone(tx)
  }

  async enqueueIdentityObservation<T extends { observationId: string }>(
    payload: T & { enrollmentScope?: EnrollmentScopeSnapshot },
  ): Promise<void> {
    const db = await this.open()
    const tx = db.transaction([STORE_IDENTITY_OUTBOX, STORE_INSTALLATIONS], 'readwrite')
    const inst = await reqPromise(tx.objectStore(STORE_INSTALLATIONS).get('singleton') as IDBRequest<InstallationRecord | undefined>)
    const { enrollmentScope, ...cleanPayload } = payload
    if (inst) {
      const check = this.checkEnrollmentScopeMismatch(inst, enrollmentScope, undefined)
      if (check.mismatch) {
        await txDone(tx)
        return
      }
    }
    const orgId = this.getOrganizationId?.() ?? inst?.organizationId
    tx.objectStore(STORE_IDENTITY_OUTBOX).put({
      ...cleanPayload,
      ...(orgId ? { organizationId: orgId } : {}),
      enrollmentGeneration: inst?.enrollmentGeneration ?? 1,
    })
    await txDone(tx)
  }

  async claimPendingIdentityObservations<T = Record<string, unknown>>(limit = 50): Promise<T[]> {
    const db = await this.open()
    const tx = db.transaction([STORE_IDENTITY_OUTBOX, STORE_INSTALLATIONS], 'readonly')
    const inst = await reqPromise(tx.objectStore(STORE_INSTALLATIONS).get('singleton') as IDBRequest<InstallationRecord | undefined>)
    const all = await reqPromise(
      tx.objectStore(STORE_IDENTITY_OUTBOX).getAll() as IDBRequest<Array<T & { organizationId?: string; enrollmentGeneration?: number }>>,
    )
    await txDone(tx)
    const filtered = (all ?? []).filter(item => this.isRecordInActiveOrg(inst, item))
    return filtered.slice(0, Math.max(1, limit)).map(item => {
      const copy = { ...(item as Record<string, unknown>) }
      delete copy.organizationId
      delete copy.enrollmentGeneration
      return copy as T
    })
  }

  async ackIdentityObservations(observationIds: string[]): Promise<void> {
    if (!observationIds.length) return
    const db = await this.open()
    const tx = db.transaction([STORE_IDENTITY_OUTBOX], 'readwrite')
    const store = tx.objectStore(STORE_IDENTITY_OUTBOX)
    for (const id of observationIds) {
      store.delete(id)
    }
    await txDone(tx)
  }

  async markIdentityBindingsSynced(subjectRefs: string[]): Promise<void> {
    if (!subjectRefs.length) return
    const targetSet = new Set(subjectRefs)
    const db = await this.open()
    const tx = db.transaction([STORE_IDENTITY_BINDINGS], 'readwrite')
    const store = tx.objectStore(STORE_IDENTITY_BINDINGS)
    const all = await reqPromise(store.getAll() as IDBRequest<Array<{ key: string; subjectRef?: string; synced?: boolean }>>)
    for (const rec of all ?? []) {
      if (rec?.subjectRef && targetSet.has(rec.subjectRef) && !rec.synced) {
        store.put({ ...rec, synced: true })
      }
    }
    await txDone(tx)
  }

  async quarantineForOrgChange(newOrganizationId: string): Promise<{ quarantinedEvents: number; clearedBindings: number }> {
    this.orgSwitchInProgress = true
    this.lastOrgSwitchAtMs = this.now()
    bumpOrgSwitchEpoch()
    const db = await this.open()
    const tx = db.transaction(
      [
        STORE_EVENTS,
        STORE_BATCHES,
        STORE_SYNC_STATE,
        STORE_INSTALLATIONS,
        STORE_REMOTE_COHORTS,
        STORE_REMOTE_STATE,
        STORE_IDENTITY_BINDINGS,
        STORE_IDENTITY_OUTBOX,
        STORE_DEPT_OBSERVATIONS,
      ],
      'readwrite',
    )
    const evStore = tx.objectStore(STORE_EVENTS)
    const batchStore = tx.objectStore(STORE_BATCHES)
    const syncStore = tx.objectStore(STORE_SYNC_STATE)
    const instStore = tx.objectStore(STORE_INSTALLATIONS)
    const remoteStateStore = tx.objectStore(STORE_REMOTE_STATE)
    const nowMs = this.now()
    let quarantinedEvents = 0

    // R8 + O1->O2->O1: Quarantine ALL pre-existing non-quarantined records because the new
    // enrollmentGeneration is strictly higher than every previous generation (even if returning to O1).
    const allEvents = await reqPromise(evStore.getAll() as IDBRequest<OutboxRecord[]>)
    for (const rec of allEvents ?? []) {
      if (rec.status === 'quarantined') continue
      const updated: OutboxRecord = {
        ...rec,
        status: 'quarantined',
        batchId: undefined,
        leaseExpiresAtMs: undefined,
        lastErrorCode: `org_changed:${newOrganizationId}`,
        updatedAtMs: nowMs,
      }
      evStore.put(updated)
      quarantinedEvents += 1
    }

    const allBatches = await reqPromise(batchStore.getAll() as IDBRequest<SyncBatchRecord[]>)
    for (const batch of allBatches ?? []) {
      if (batch.status === 'in_flight') {
        batchStore.put({
          ...batch,
          status: 'failed',
          lastError: `org_changed:${newOrganizationId}`,
          updatedAtMs: nowMs,
        })
      }
    }

    const bStore = tx.objectStore(STORE_IDENTITY_BINDINGS)
    const bindings = await reqPromise(bStore.getAllKeys())
    bStore.clear()
    tx.objectStore(STORE_IDENTITY_OUTBOX).clear()
    tx.objectStore(STORE_DEPT_OBSERVATIONS).clear()
    tx.objectStore(STORE_REMOTE_COHORTS).clear()

    const curRemote = await reqPromise(remoteStateStore.get('singleton') as IDBRequest<RemoteCommandStateRecord | undefined>)
    if (curRemote) {
      remoteStateStore.put({
        ...curRemote,
        activeCommand: null,
        pendingFinish: null,
        pendingClaimRequestId: null,
        lastErrorCode: `org_changed:${newOrganizationId}`,
      })
    }

    const curSync = await reqPromise(syncStore.get('singleton') as IDBRequest<SyncStateRecord | undefined>)
    if (curSync) {
      syncStore.put({
        ...curSync,
        activeBatchId: undefined,
        pendingSyncReceipts: [],
        scanResumeAfterSequence: 0,
        lastEmptyCheckKey: undefined,
        lastEmptyCheckSessionId: undefined,
      })
    }

    const inst = await reqPromise(instStore.get('singleton') as IDBRequest<InstallationRecord | undefined>)
    const nextGen = inst ? (inst.enrollmentGeneration ?? 1) + 1 : 2
    const nextScopeRef = randomScopeRef()
    const nextSwitchAtMs = Math.max(nowMs, this.lastOrgSwitchAtMs, inst?.lastOrgSwitchAtMs ?? 0)
    const nextActorEpoch = Math.max(this.actorEpoch, inst?.actorEpoch ?? 1) + 1
    const nextInst: InstallationRecord = inst
      ? {
          ...inst,
          organizationId: newOrganizationId,
          enrollmentGeneration: nextGen,
          scopeRef: nextScopeRef,
          lastOrgSwitchAtMs: nextSwitchAtMs,
          actorEpoch: nextActorEpoch,
        }
      : {
          id: 'singleton',
          installationId: randomUuid(),
          createdAtMs: nowMs,
          nextSequence: 1,
          extensionVersion: this.release.extensionVersion ?? 'unknown',
          compatibilityTarget: this.release.compatibilityTarget ?? 'chrome114+',
          enrolled: true,
          organizationId: newOrganizationId,
          enrollmentGeneration: nextGen,
          scopeRef: nextScopeRef,
          lastOrgSwitchAtMs: nextSwitchAtMs,
          actorEpoch: nextActorEpoch,
        }
    instStore.put(nextInst)

    await txDone(tx)
    this.lastOrgSwitchAtMs = nextSwitchAtMs
    this.actorEpoch = nextActorEpoch
    this.rememberInstallationScope(nextInst)
    this.orgSwitchInProgress = false
    this.lastExcludedScanSeq = 0
    this.replayRunsSeenAboveCache.clear()
    this.emitScopeEpochChanged()
    return { quarantinedEvents, clearedBindings: bindings.length }
  }

  // --- Phase 14.3 Read-Only Paginated Local Runtime Replay Queries ---

  private static readonly TERMINAL_DEFAULT_STATUS_MAP: Record<string, TelemetryOutcome> = {
    'workflow.completed': 'success',
    'workflow.failed': 'failed',
    'workflow.cancelled': 'cancelled',
    'workflow.interrupted': 'interrupted',
    'workflow.blocked': 'blocked',
    'workflow.partially_completed': 'partial_success',
  }

  private static replayAuthScopeCacheKey(scope: ReplayAuthScope): string {
    return `${scope.organizationId ?? ''}\u0000${scope.subjectRef}\u0000${scope.sourceSystemId ?? ''}\u0000${scope.bindingVersion ?? ''}`
  }

  private setReplayRunsSeenAboveCache(key: string, keys: Set<string>): void {
    this.replayRunsSeenAboveCache.delete(key)
    this.replayRunsSeenAboveCache.set(key, keys)
    while (this.replayRunsSeenAboveCache.size > 64) {
      const oldest = this.replayRunsSeenAboveCache.keys().next().value
      if (oldest === undefined) break
      this.replayRunsSeenAboveCache.delete(oldest)
    }
  }

  private isRecordAuthorizedForReplay(
    inst: InstallationRecord | undefined,
    rec: OutboxRecord,
    authScope: ReplayAuthScope,
  ): boolean {
    if (!authScope.subjectRef || !authScope.subjectRef.trim()) return false
    if (!this.isRecordInActiveOrg(inst, rec)) return false
    if (rec.status === 'quarantined') return false
    // Fail closed when organization ownership cannot be proven.
    if (authScope.organizationId && (!rec.organizationId || rec.organizationId !== authScope.organizationId)) {
      return false
    }
    const actor = rec.event.actor
    if (!actor || !actor.subjectRef || actor.subjectRef !== authScope.subjectRef) return false
    if (
      actor.attributionState === 'unknown' ||
      actor.attributionState === 'conflict' ||
      actor.attributionState === 'legacy'
    ) {
      return false
    }
    // Fail closed when bindingVersion or sourceSystemId is requested but missing/mismatched.
    if (
      authScope.bindingVersion !== undefined &&
      (actor.bindingVersion === undefined || actor.bindingVersion !== authScope.bindingVersion)
    ) {
      return false
    }
    if (
      authScope.sourceSystemId &&
      (!actor.sourceSystemId || actor.sourceSystemId !== authScope.sourceSystemId)
    ) {
      return false
    }
    return true
  }

  /**
   * Read-only paginated reverse-cursor scan over `by_sequence` returning authorized run summaries
   * for a single workflowId. Never calls getAll() on `events`, never mutates IDB, never triggers sync.
   * Establishes a snapshot upper bound (`snapshotMaxSeq`) on the first page so concurrent writes
   * do not shift pagination until explicit refresh.
   * Preserves per-terminal `installationId` provenance using composite key `(runId, installationId)`.
   */
  async listAuthorizedWorkflowRunsPage(options: {
    workflowId: string
    authScope: ReplayAuthScope
    installationId?: string
    cursorSeq?: number
    snapshotMaxSeq?: number
    pageSize?: number
    maxScanRecords?: number
  }): Promise<ReplayRunsPageResult> {
    const db = await this.open()
    const tx = db.transaction([STORE_EVENTS, STORE_INSTALLATIONS, STORE_STORAGE_HEALTH], 'readonly')
    const inst = await reqPromise(
      tx.objectStore(STORE_INSTALLATIONS).get('singleton') as IDBRequest<InstallationRecord | undefined>,
    )
    const health = await reqPromise(
      tx.objectStore(STORE_STORAGE_HEALTH).get('singleton') as IDBRequest<StorageHealthRecord | undefined>,
    )
    const index = tx.objectStore(STORE_EVENTS).index('by_sequence')
    const pageSize = Math.max(1, Math.min(options.pageSize ?? 20, 50))
    const maxScan = Math.max(100, Math.min(options.maxScanRecords ?? 5_000, 20_000))
    const snapshotMaxSeq =
      options.snapshotMaxSeq !== undefined && options.snapshotMaxSeq > 0
        ? options.snapshotMaxSeq
        : Math.max(0, (inst?.nextSequence ?? 1) - 1)

    if (options.cursorSeq !== undefined && options.cursorSeq <= 0) {
      await txDone(tx)
      return {
        runs: [],
        nextCursorSeq: 0,
        snapshotMaxSeq,
        done: true,
        truncated: false,
        scannedCount: 0,
        dataGapDetected: Boolean(health?.dataGapDetected),
        ...(health?.dataGapReason ? { dataGapReason: health.dataGapReason } : {}),
        partiallyExpired: Boolean(health?.dataGapDetected),
      }
    }

    const effectiveUpperCursor =
      options.cursorSeq !== undefined && options.cursorSeq > 0
        ? snapshotMaxSeq > 0 && options.cursorSeq > snapshotMaxSeq
          ? snapshotMaxSeq + 1
          : options.cursorSeq
        : undefined
    const cachePrefix = `${options.workflowId}\u0000${TelemetryOutboxStore.replayAuthScopeCacheKey(options.authScope)}\u0000${options.installationId ?? ''}\u0000${snapshotMaxSeq}`
    const seenAboveCursor = new Set<string>()
    if (effectiveUpperCursor !== undefined) {
      const cached = this.replayRunsSeenAboveCache.get(`${cachePrefix}\u0000${effectiveUpperCursor}`)
      if (cached) {
        for (const k of cached) seenAboveCursor.add(k)
      } else if (snapshotMaxSeq >= effectiveUpperCursor && typeof IDBKeyRange !== 'undefined') {
        const preRange = IDBKeyRange.bound(effectiveUpperCursor, snapshotMaxSeq, false, false)
        let preScanned = 0
        await new Promise<void>((resolve, reject) => {
          const preReq = index.openCursor(preRange, 'prev')
          preReq.onerror = () => reject(preReq.error ?? new Error('replay_runs_pre_cursor_failed'))
          preReq.onsuccess = () => {
            const cursor = preReq.result
            if (!cursor || preScanned >= maxScan) {
              resolve()
              return
            }
            preScanned += 1
            const rec = cursor.value as OutboxRecord
            const ev = rec.event
            if (ev.workflow?.workflowId === options.workflowId && ev.eventType !== 'workflow.opened' && ev.workflow.runId) {
              const termId = ev.installationId || rec.installationId || 'unknown-terminal'
              if (
                (!options.installationId || termId === options.installationId) &&
                this.isRecordAuthorizedForReplay(inst, rec, options.authScope)
              ) {
                seenAboveCursor.add(`${ev.workflow.runId}\u0000${termId}`)
              }
            }
            cursor.continue()
          }
        })
      }
    }

    let range: IDBKeyRange | undefined
    if (typeof IDBKeyRange !== 'undefined') {
      if (effectiveUpperCursor !== undefined) {
        range = IDBKeyRange.upperBound(effectiveUpperCursor, true)
      } else if (snapshotMaxSeq > 0) {
        range = IDBKeyRange.upperBound(snapshotMaxSeq, false)
      }
    }

    const byRunKey = new Map<string, ReplayRunSummary>()
    const pendingStartKeys = new Set<string>()
    const terminalStatusesByKey = new Map<string, Set<TelemetryOutcome>>()
    let scannedCount = 0
    let lastScannedSeq = options.cursorSeq ?? snapshotMaxSeq
    let firstDeferredSeq: number | null = null
    let minSeenSeq = Number.MAX_SAFE_INTEGER
    let hitScanCap = false
    let done = true

    await new Promise<void>((resolve, reject) => {
      const req = index.openCursor(range, 'prev')
      req.onerror = () => reject(req.error ?? new Error('replay_runs_cursor_failed'))
      req.onsuccess = () => {
        const cursor = req.result
        if (!cursor) {
          done = firstDeferredSeq === null
          resolve()
          return
        }
        if (scannedCount >= maxScan) {
          for (const k of pendingStartKeys) {
            const s = byRunKey.get(k)
            if (s) s.truncated = true
          }
          hitScanCap = firstDeferredSeq === null || pendingStartKeys.size > 0
          done = false
          resolve()
          return
        }
        scannedCount += 1
        const rec = cursor.value as OutboxRecord
        lastScannedSeq = rec.sequence
        if (rec.sequence < minSeenSeq) minSeenSeq = rec.sequence
        const ev = rec.event
        if (ev.workflow?.workflowId === options.workflowId && ev.eventType !== 'workflow.opened' && ev.workflow.runId) {
          const termId = ev.installationId || rec.installationId || 'unknown-terminal'
          if (
            (!options.installationId || termId === options.installationId) &&
            this.isRecordAuthorizedForReplay(inst, rec, options.authScope)
          ) {
            const key = `${ev.workflow.runId}\u0000${termId}`
            if (seenAboveCursor.has(key)) {
              cursor.continue()
              return
            }
            let summary = byRunKey.get(key)
            if (!summary) {
              if (byRunKey.size >= pageSize) {
                if (firstDeferredSeq === null) {
                  firstDeferredSeq = rec.sequence
                  done = false
                }
                if (pendingStartKeys.size === 0) {
                  resolve()
                  return
                }
                cursor.continue()
                return
              }
              summary = {
                runId: ev.workflow.runId,
                workflowId: options.workflowId,
                installationId: termId,
                startedAt: ev.occurredAt,
                latestAt: ev.occurredAt,
                eventCount: 0,
                status: 'incomplete',
                hasFailure: false,
                hasRetry: false,
                hasStartEvent: false,
                hasTerminalEvent: false,
                ...(ev.release?.extensionVersion ? { extensionVersion: ev.release.extensionVersion } : {}),
                ...(ev.release?.buildId ? { buildId: ev.release.buildId } : {}),
                ...(rec.catalogRef?.catalogVersion ? { catalogVersion: rec.catalogRef.catalogVersion } : {}),
                ...(rec.catalogRef?.catalogDigest ? { catalogDigest: rec.catalogRef.catalogDigest } : {}),
                truncated: false,
              }
              byRunKey.set(key, summary)
              pendingStartKeys.add(key)
            }
            summary.eventCount += 1
            if (ev.occurredAt < summary.startedAt) summary.startedAt = ev.occurredAt
            if (ev.occurredAt > summary.latestAt) summary.latestAt = ev.occurredAt
            if (!summary.extensionVersion && ev.release?.extensionVersion) {
              summary.extensionVersion = ev.release.extensionVersion
            }
            if (!summary.buildId && ev.release?.buildId) {
              summary.buildId = ev.release.buildId
            }
            if (!summary.catalogVersion && rec.catalogRef?.catalogVersion) {
              summary.catalogVersion = rec.catalogRef.catalogVersion
            }
            if (!summary.catalogDigest && rec.catalogRef?.catalogDigest) {
              summary.catalogDigest = rec.catalogRef.catalogDigest
            }
            if (
              ev.eventType === 'step.retried' ||
              ev.eventType === 'agent.model.failover' ||
              ev.eventType === 'recovery.resumed'
            ) {
              summary.hasRetry = true
            }
            if (
              ev.outcome?.status === 'failed' ||
              ev.eventType.endsWith('.failed') ||
              ev.eventType.endsWith('.timeout')
            ) {
              summary.hasFailure = true
            }
            const defaultTerminalStatus = TelemetryOutboxStore.TERMINAL_DEFAULT_STATUS_MAP[ev.eventType]
            if (defaultTerminalStatus) {
              const rawOutcomeStatus =
                typeof ev.outcome?.status === 'string' && ev.outcome.status.trim()
                  ? (ev.outcome.status.trim() as TelemetryOutcome)
                  : undefined
              const terminalStatus = rawOutcomeStatus ?? defaultTerminalStatus
              let tSet = terminalStatusesByKey.get(key)
              if (!tSet) {
                tSet = new Set<TelemetryOutcome>()
                terminalStatusesByKey.set(key, tSet)
              }
              tSet.add(terminalStatus)
              summary.hasTerminalEvent = true
              summary.status = tSet.size > 1 ? 'unknown' : terminalStatus
            }
            if (ev.eventType === 'workflow.started') {
              summary.hasStartEvent = true
              pendingStartKeys.delete(key)
              if (firstDeferredSeq !== null && pendingStartKeys.size === 0) {
                resolve()
                return
              }
            }
          }
        }
        cursor.continue()
      }
    })
    await txDone(tx)

    const nextCursorSeq = firstDeferredSeq !== null ? Number(firstDeferredSeq) + 1 : lastScannedSeq
    if (!done && nextCursorSeq > 0) {
      this.setReplayRunsSeenAboveCache(
        `${cachePrefix}\u0000${nextCursorSeq}`,
        new Set([...seenAboveCursor, ...byRunKey.keys()]),
      )
    }

    const dataGapDetected = Boolean(health?.dataGapDetected)
    const partiallyExpired =
      dataGapDetected || (done && minSeenSeq !== Number.MAX_SAFE_INTEGER && minSeenSeq > 1)
    const runs = [...byRunKey.values()].sort((a, b) => (a.latestAt > b.latestAt ? -1 : a.latestAt < b.latestAt ? 1 : 0))
    return {
      runs,
      nextCursorSeq,
      snapshotMaxSeq,
      done,
      truncated: hitScanCap,
      scannedCount,
      dataGapDetected,
      ...(health?.dataGapReason ? { dataGapReason: health.dataGapReason } : {}),
      partiallyExpired,
    }
  }

  /**
   * Read-only paginated forward-cursor scan over `by_sequence` returning authorized events
   * for a specific `(workflowId, runId, optional installationId)`.
   * Respects `snapshotMaxSeq` upper bound established on page 1.
   * Never calls getAll() on `events`, never mutates IDB, never triggers sync/upload/WAL.
   */
  async listAuthorizedRunEventsPage(options: {
    workflowId: string
    runId: string
    authScope: ReplayAuthScope
    installationId?: string
    afterSequence?: number
    snapshotMaxSeq?: number
    pageSize?: number
    maxScanRecords?: number
  }): Promise<ReplayEventsPageResult> {
    const db = await this.open()
    const tx = db.transaction([STORE_EVENTS, STORE_INSTALLATIONS, STORE_STORAGE_HEALTH], 'readonly')
    const inst = await reqPromise(
      tx.objectStore(STORE_INSTALLATIONS).get('singleton') as IDBRequest<InstallationRecord | undefined>,
    )
    const health = await reqPromise(
      tx.objectStore(STORE_STORAGE_HEALTH).get('singleton') as IDBRequest<StorageHealthRecord | undefined>,
    )
    const index = tx.objectStore(STORE_EVENTS).index('by_sequence')
    const pageSize = Math.max(1, Math.min(options.pageSize ?? 250, 500))
    const maxScan = Math.max(100, Math.min(options.maxScanRecords ?? 10_000, 50_000))
    const startSeq = Math.max(0, options.afterSequence ?? 0)
    const snapshotMaxSeq =
      options.snapshotMaxSeq !== undefined && options.snapshotMaxSeq > 0
        ? options.snapshotMaxSeq
        : Math.max(0, (inst?.nextSequence ?? 1) - 1)

    let range: IDBKeyRange | undefined
    if (typeof IDBKeyRange !== 'undefined') {
      if (snapshotMaxSeq > 0 && startSeq >= snapshotMaxSeq) {
        await txDone(tx)
        return {
          events: [],
          eventProvenance: {},
          nextAfterSequence: startSeq,
          snapshotMaxSeq,
          done: true,
          truncated: false,
          scannedCount: 0,
          dataGapDetected: Boolean(health?.dataGapDetected),
          ...(health?.dataGapReason ? { dataGapReason: health.dataGapReason } : {}),
          partiallyExpired: Boolean(health?.dataGapDetected),
        }
      }
      if (startSeq > 0 && snapshotMaxSeq > 0) {
        range = IDBKeyRange.bound(startSeq, snapshotMaxSeq, true, false)
      } else if (startSeq > 0) {
        range = IDBKeyRange.lowerBound(startSeq, true)
      } else if (snapshotMaxSeq > 0) {
        range = IDBKeyRange.upperBound(snapshotMaxSeq, false)
      }
    }

    const events: TelemetryEventV1[] = []
    const eventProvenance: Record<string, ReplayEventProvenance> = {}
    let scannedCount = 0
    let lastSeq = startSeq
    let firstSeenSeq = Number.MAX_SAFE_INTEGER
    let hitScanCap = false
    let done = true

    await new Promise<void>((resolve, reject) => {
      const req = index.openCursor(range)
      req.onerror = () => reject(req.error ?? new Error('replay_events_cursor_failed'))
      req.onsuccess = () => {
        const cursor = req.result
        if (!cursor) {
          done = true
          resolve()
          return
        }
        if (scannedCount >= maxScan) {
          hitScanCap = true
          done = false
          resolve()
          return
        }
        scannedCount += 1
        const rec = cursor.value as OutboxRecord
        lastSeq = rec.sequence
        if (rec.sequence < firstSeenSeq) firstSeenSeq = rec.sequence
        const ev = rec.event
        if (
          ev.workflow?.workflowId === options.workflowId &&
          ev.workflow?.runId === options.runId &&
          (!options.installationId || ev.installationId === options.installationId) &&
          this.isRecordAuthorizedForReplay(inst, rec, options.authScope)
        ) {
          events.push(ev)
          const prov: ReplayEventProvenance = {}
          if (rec.catalogRef?.catalogVersion) prov.catalogVersion = rec.catalogRef.catalogVersion
          if (rec.catalogRef?.catalogDigest) prov.catalogDigest = rec.catalogRef.catalogDigest
          if (ev.release?.buildId) prov.buildId = ev.release.buildId
          if (prov.catalogVersion || prov.catalogDigest || prov.buildId) {
            eventProvenance[ev.eventId] = prov
          }
          if (events.length >= pageSize) {
            done = snapshotMaxSeq > 0 && rec.sequence >= snapshotMaxSeq
            resolve()
            return
          }
        }
        cursor.continue()
      }
    })
    await txDone(tx)

    const dataGapDetected = Boolean(health?.dataGapDetected)
    const partiallyExpired =
      dataGapDetected || (startSeq === 0 && firstSeenSeq !== Number.MAX_SAFE_INTEGER && firstSeenSeq > 1)
    return {
      events,
      eventProvenance,
      nextAfterSequence: lastSeq,
      snapshotMaxSeq,
      done,
      truncated: hitScanCap,
      scannedCount,
      dataGapDetected,
      ...(health?.dataGapReason ? { dataGapReason: health.dataGapReason } : {}),
      partiallyExpired,
    }
  }
}

export interface ReplayAuthScope {
  organizationId?: string
  subjectRef: string
  bindingVersion?: number
  sourceSystemId?: string
}

export interface ReplayEventProvenance {
  catalogVersion?: string
  catalogDigest?: string
  buildId?: string
}

export interface ReplayRunSummary {
  runId: string
  workflowId: string
  installationId: string
  startedAt: string
  latestAt: string
  eventCount: number
  status: TelemetryOutcome | 'incomplete'
  hasFailure: boolean
  hasRetry: boolean
  hasStartEvent: boolean
  hasTerminalEvent: boolean
  extensionVersion?: string
  buildId?: string
  catalogVersion?: string
  catalogDigest?: string
  truncated: boolean
}

export interface ReplayRunsPageResult {
  runs: ReplayRunSummary[]
  nextCursorSeq: number
  snapshotMaxSeq?: number
  done: boolean
  truncated: boolean
  scannedCount: number
  dataGapDetected?: boolean
  dataGapReason?: string
  partiallyExpired?: boolean
}

export interface ReplayEventsPageResult {
  events: TelemetryEventV1[]
  eventProvenance?: Record<string, ReplayEventProvenance>
  nextAfterSequence: number
  snapshotMaxSeq?: number
  done: boolean
  truncated: boolean
  scannedCount: number
  dataGapDetected?: boolean
  dataGapReason?: string
  partiallyExpired?: boolean
}

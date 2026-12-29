import {
  DEFAULT_TELEMETRY_SYNC_POLICY,
  TELEMETRY_PROTOCOL_VERSION,
  catalogBindingKey,
  resolveEventCatalogBinding,
  type PendingSyncSessionReceipt,
  type TelemetryBatchRequest,
  type TelemetryBatchResponse,
  type TelemetryEventV1,
  type TelemetrySyncPolicy,
  type TelemetrySyncSessionReceipt,
} from '../contracts/events'
import { TelemetryOutboxStore } from '../persistence/indexed-db'
import type { RemoteFlushExecutionContext, RemoteFlushResult } from '../remote/contracts'
import { sanitizeTelemetryEvent } from '../redaction/sanitizer'
import { isWithinWindowHalfOpen } from './window'

export interface SyncRunResult {
  status: 'synced' | 'empty' | 'skipped_window' | 'skipped_busy' | 'skipped_local_disabled' | 'paused_auth' | 'offline' | 'failed'
  uploadedBatches: number
  acceptedCount: number
  duplicateCount: number
  rejectedCount: number
  error?: string
  retryAfterMs?: number
  syncSessionId?: string
  rootTrigger?: 'scheduled' | 'manual' | 'catchup' | 'unknown'
  cohortDrained?: boolean
  queueSnapshot?: {
    pendingCount: number
    inFlightCount: number
    quarantinedCount: number
    acknowledgedCount: number
  }
}

export interface SyncSchedulerOptions {
  store: TelemetryOutboxStore
  policy?: Partial<TelemetrySyncPolicy>
  policyId?: string
  policyRevision?: number
  syncSessionEndpointUrl?: string
  enableSessionReceipt?: boolean
  fetchImpl?: typeof fetch
  getAuthToken?: () => Promise<string | null>
  getCatalogIdentity?: () => { schemaVersion?: number; catalogVersion?: string; catalogDigest?: string; extensionVersion?: string } | null
  requireCatalogIdentity?: boolean
  maxScanRecordsPerStep?: number
  maxScanStepsPerRun?: number
  canUpload?: () => boolean | Promise<boolean>
  now?: () => number
  random?: () => number
  onProgress?: (progress: { accepted: number; remaining: number; batchIndex: number }) => void
}

export function getZonedClock(nowMs: number, timezone: string): { dateKey: string; minutesOfDay: number } {
  try {
    const dtf = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
    const parts = dtf.formatToParts(new Date(nowMs))
    const map = Object.fromEntries(parts.map(p => [p.type, p.value]))
    const hour = Number(map.hour ?? '0') % 24
    const minute = Number(map.minute ?? '0')
    return {
      dateKey: `${map.year ?? '1970'}-${map.month ?? '01'}-${map.day ?? '01'}`,
      minutesOfDay: hour * 60 + minute,
    }
  } catch {
    const dt = new Date(nowMs)
    const shanghai = new Date(dt.getTime() + 8 * 60 * 60 * 1000)
    const dateKey = shanghai.toISOString().slice(0, 10)
    return { dateKey, minutesOfDay: shanghai.getUTCHours() * 60 + shanghai.getUTCMinutes() }
  }
}

export function parseRetryAfterMs(headerValue: string | null, nowMs: number, maxDelayMs: number): number | null {
  if (!headerValue) return null
  const trimmed = headerValue.trim()
  if (!trimmed) return null
  const seconds = Number(trimmed)
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(maxDelayMs, Math.round(seconds * 1000))
  }
  const dateMs = Date.parse(trimmed)
  if (Number.isFinite(dateMs) && dateMs > nowMs) {
    return Math.min(maxDelayMs, dateMs - nowMs)
  }
  return null
}

export function isWithinSyncWindow(nowMs: number, policy: TelemetrySyncPolicy): { inWindow: boolean; dateKey: string; minutesOfDay: number; startMin: number; endMin: number; afterWindow: boolean } {
  const res = isWithinWindowHalfOpen(nowMs, policy.windowStart, policy.windowEnd, policy.timezone)
  return {
    inWindow: res.inWindow,
    dateKey: res.dateKey,
    minutesOfDay: res.minutesOfDay,
    startMin: res.startMin,
    endMin: res.endMin,
    afterWindow: res.afterWindow,
  }
}

function deriveIdentityObservationsEndpointUrl(batchEndpointUrl: string): string {
  const trimmed = batchEndpointUrl.trim()
  if (!trimmed) return ''
  if (trimmed.includes('/api/v1/telemetry/events/batch')) {
    return trimmed.replace('/api/v1/telemetry/events/batch', '/api/v1/telemetry/identity/observations')
  }
  return ''
}

function deriveConfigEndpointUrl(batchEndpointUrl: string): string {
  const trimmed = batchEndpointUrl.trim()
  if (!trimmed) return ''
  if (trimmed.includes('/api/v1/telemetry/events/batch')) {
    return trimmed.replace('/api/v1/telemetry/events/batch', '/api/v1/telemetry/config')
  }
  return ''
}

export function hasPhase125ActorFields(ev: TelemetryEventV1): boolean {
  const a = ev.actor
  if (!a) return false
  return Boolean(
    a.sourceSystemId !== undefined ||
      a.subjectRef !== undefined ||
      a.bindingVersion !== undefined ||
      a.departmentObservationRef !== undefined ||
      a.attributionState !== undefined,
  )
}

const IDENTITY_PROTO_RECHECK_MS = 10 * 60 * 1000

function deriveSyncSessionEndpointUrl(batchEndpointUrl: string, explicit?: string): string {
  if (explicit && explicit.trim()) return explicit.trim()
  const trimmed = batchEndpointUrl.trim()
  if (!trimmed) return ''
  if (trimmed.includes('/api/v1/telemetry/events/batch')) {
    return trimmed.replace('/api/v1/telemetry/events/batch', '/api/v1/telemetry/sync-sessions')
  }
  return ''
}

function makeSyncSessionId(nowMs: number): string {
  const rnd = Math.random().toString(36).slice(2, 10)
  return `sync_${nowMs}_${rnd}`
}

export function computeStableJitterMinutes(installationId: string, dateKey: string, jitterMinutes: number): number {
  if (jitterMinutes <= 0) return 0
  const seed = `${installationId}|${dateKey}`
  let hash = 0x811c9dc5
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0) % jitterMinutes
}

export function validateBatchResponse(
  expectedBatchId: string,
  expectedEventIds: readonly string[],
  raw: unknown
): { ok: true; body: TelemetryBatchResponse } | { ok: false; reason: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, reason: 'response_not_object' }
  const obj = raw as Partial<TelemetryBatchResponse>
  if (obj.protocolVersion !== TELEMETRY_PROTOCOL_VERSION) return { ok: false, reason: 'protocol_version_mismatch' }
  if (obj.batchId !== expectedBatchId) return { ok: false, reason: 'batch_id_mismatch' }
  if (!Array.isArray(obj.acceptedEventIds) || !Array.isArray(obj.duplicateEventIds) || !Array.isArray(obj.rejectedEvents)) {
    return { ok: false, reason: 'missing_receipt_arrays' }
  }
  const allowed = new Set(expectedEventIds)
  const seen = new Set<string>()
  for (const id of obj.acceptedEventIds) {
    if (!allowed.has(id) || seen.has(id)) return { ok: false, reason: 'invalid_accepted_id' }
    seen.add(id)
  }
  for (const id of obj.duplicateEventIds) {
    if (!allowed.has(id) || seen.has(id)) return { ok: false, reason: 'invalid_duplicate_id' }
    seen.add(id)
  }
  for (const item of obj.rejectedEvents) {
    if (!item || !allowed.has(item.eventId) || seen.has(item.eventId)) return { ok: false, reason: 'invalid_rejected_id' }
    seen.add(item.eventId)
  }
  return { ok: true, body: obj as TelemetryBatchResponse }
}

export function computeBackoffDelayMs(attempt: number, policy: TelemetrySyncPolicy['retryPolicy'], rand: number): number {
  const safeBase = Number.isFinite(policy.baseDelayMs) && policy.baseDelayMs > 0 ? policy.baseDelayMs : 30_000
  const safeMax = Number.isFinite(policy.maxDelayMs) && policy.maxDelayMs >= safeBase ? policy.maxDelayMs : Math.max(safeBase, 3_600_000)
  const safeAttempt = Number.isFinite(attempt) ? Math.max(0, attempt - 1) : 0
  const safeJitter = Number.isFinite(policy.jitterRatio) ? Math.min(0.5, Math.max(0, policy.jitterRatio)) : 0
  const safeRand = Number.isFinite(rand) ? Math.min(1, Math.max(0, rand)) : 0.5
  const exp = Math.min(safeMax, safeBase * Math.pow(2, safeAttempt))
  const jitter = exp * safeJitter * (safeRand * 2 - 1)
  return Math.max(1000, Math.round(exp + jitter))
}

async function tryCompressGzip(jsonText: string): Promise<{ body: BodyInit; encoding?: string }> {
  // Chrome 108 compatible: CompressionStream may be absent or fail in older builds.
  const ctor = (globalThis as unknown as { CompressionStream?: new (format: string) => TransformStream }).CompressionStream
  if (typeof ctor !== 'function' || typeof Response === 'undefined') {
    return { body: jsonText }
  }
  try {
    const stream = new Blob([jsonText]).stream().pipeThrough(new ctor('gzip'))
    const buffer = await new Response(stream).arrayBuffer()
    return { body: buffer, encoding: 'gzip' }
  } catch {
    return { body: jsonText }
  }
}

/**
 * Lunch-window incremental sync engine (default Asia/Shanghai 12:00-14:00).
 * Guarantees offline-first isolation, idempotent batching, lease recovery, and Chrome 108 fallback.
 */
export class TelemetrySyncScheduler {
  private readonly store: TelemetryOutboxStore
  private readonly policy: TelemetrySyncPolicy
  private policyId: string
  private policyRevision: number
  private readonly syncSessionEndpointUrl?: string
  private readonly enableSessionReceipt: boolean
  private readonly fetchImpl: typeof fetch
  private readonly getAuthToken?: () => Promise<string | null>
  private readonly getCatalogIdentity?: SyncSchedulerOptions['getCatalogIdentity']
  private readonly requireCatalogIdentity: boolean
  private readonly maxScanRecordsPerStep?: number
  private readonly maxScanStepsPerRun: number
  private readonly canUpload?: () => boolean | Promise<boolean>
  private readonly now: () => number
  private readonly random: () => number
  private readonly onProgress?: SyncSchedulerOptions['onProgress']
  private inProgress = false
  private runtimeBatchCap: number | null = null
  private activeAbortController: AbortController | null = null
  private abortReason: string | null = null

  constructor(options: SyncSchedulerOptions) {
    this.store = options.store
    this.policy = { ...DEFAULT_TELEMETRY_SYNC_POLICY, ...(options.policy ?? {}) }
    this.policyId = options.policyId ?? 'enterprise-default'
    this.policyRevision = options.policyRevision ?? 0
    this.syncSessionEndpointUrl = options.syncSessionEndpointUrl
    this.enableSessionReceipt = Boolean(options.enableSessionReceipt)
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis)
    this.getAuthToken = options.getAuthToken
    this.getCatalogIdentity = options.getCatalogIdentity
    this.requireCatalogIdentity = Boolean(options.requireCatalogIdentity)
    this.maxScanRecordsPerStep = options.maxScanRecordsPerStep
    this.maxScanStepsPerRun = Math.max(1, options.maxScanStepsPerRun ?? 10)
    this.canUpload = options.canUpload
    this.now = options.now ?? (() => Date.now())
    this.random = options.random ?? (() => Math.random())
    this.onProgress = options.onProgress
  }

  getPolicy(): TelemetrySyncPolicy {
    const effectiveMax = this.runtimeBatchCap !== null
      ? Math.min(this.policy.maxBatchEvents, this.runtimeBatchCap)
      : this.policy.maxBatchEvents
    return { ...this.policy, maxBatchEvents: effectiveMax, retryPolicy: { ...this.policy.retryPolicy } }
  }

  updatePolicy(patch: Partial<TelemetrySyncPolicy>, meta?: { policyId?: string; policyRevision?: number }): void {
    Object.assign(this.policy, patch)
    if (meta?.policyId) this.policyId = meta.policyId
    if (meta?.policyRevision !== undefined) this.policyRevision = meta.policyRevision
    if (patch.enabled === false) {
      this.abortActiveSync('permission_revoked')
    }
    // Preserve HTTP 413 adaptive batch cap unless new policy is already smaller or equal.
    if (this.runtimeBatchCap !== null && patch.maxBatchEvents !== undefined && patch.maxBatchEvents <= this.runtimeBatchCap) {
      this.runtimeBatchCap = null
    }
  }

  private async sendSyncSessionReceiptOnce(
    receipt: TelemetrySyncSessionReceipt
  ): Promise<{ ok: boolean; retryable: boolean; conflict?: boolean; error?: string }> {
    const url = deriveSyncSessionEndpointUrl(this.policy.endpointUrl, this.syncSessionEndpointUrl)
    if (!url) return { ok: true, retryable: false }
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-PatMail-Installation-Id': receipt.installationId,
    }
    const token = await this.getAuthToken?.().catch(() => null)
    if (token) headers.Authorization = `Bearer ${token}`
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 5000)
    try {
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(receipt),
        signal: controller.signal,
      })
      if (response && response.ok) {
        return { ok: true, retryable: false }
      }
      const status = response?.status ?? 0
      if (status === 409) {
        return { ok: false, retryable: false, conflict: true, error: 'RECEIPT_CONTENT_CONFLICT' }
      }
      const retryable = status === 0 || status === 408 || status === 429 || status >= 500
      return { ok: false, retryable, error: `HTTP_${status}` }
    } catch (err) {
      return { ok: false, retryable: true, error: err instanceof Error ? err.message : 'network_error' }
    } finally {
      clearTimeout(timer)
    }
  }

  private async enqueuePendingSyncReceipt(
    receipt: TelemetrySyncSessionReceipt,
    error: string | undefined,
    nowMs: number,
    emptyCheckKey?: string
  ): Promise<void> {
    const state = await this.store.getSyncState()
    const existing = Array.isArray(state.pendingSyncReceipts) ? state.pendingSyncReceipts : []
    const prev = existing.find(p => p.receipt.syncSessionId === receipt.syncSessionId)
    const attempts = (prev?.attempts ?? 0) + 1
    const rest = existing.filter(p => p.receipt.syncSessionId !== receipt.syncSessionId)
    if (attempts >= 5) {
      await this.store.updateSyncState({ pendingSyncReceipts: rest })
      return
    }
    const delayMs = computeBackoffDelayMs(attempts, this.policy.retryPolicy, this.random())
    const entry: PendingSyncSessionReceipt = {
      receipt,
      attempts,
      nextRetryAtMs: nowMs + delayMs,
      lastError: error ? error.slice(0, 120) : undefined,
      ...(emptyCheckKey ? { emptyCheckKey } : {}),
    }
    const nextList = [...rest, entry].slice(-10)
    await this.store.updateSyncState({ pendingSyncReceipts: nextList })
    scheduleTelemetryRetryAlarm(entry.nextRetryAtMs)
  }

  private async flushPendingSyncReceipts(nowMs: number): Promise<void> {
    const state = await this.store.getSyncState()
    const existing = Array.isArray(state.pendingSyncReceipts) ? state.pendingSyncReceipts : []
    if (existing.length === 0) return
    const kept: PendingSyncSessionReceipt[] = []
    let confirmedEmptyKey: string | undefined
    let confirmedEmptySid: string | undefined
    let conflictErrorCode: string | undefined
    for (const item of existing) {
      if (item.nextRetryAtMs > nowMs) {
        kept.push(item)
        continue
      }
      const res = await this.sendSyncSessionReceiptOnce(item.receipt)
      if (res.ok) {
        if (item.emptyCheckKey) {
          confirmedEmptyKey = item.emptyCheckKey
          confirmedEmptySid = item.receipt.syncSessionId
        }
        continue
      }
      if (res.conflict) {
        conflictErrorCode = 'RECEIPT_CONTENT_CONFLICT'
        continue
      }
      if (!res.retryable || item.attempts + 1 >= 5) {
        continue
      }
      const nextAttempts = item.attempts + 1
      const delayMs = computeBackoffDelayMs(nextAttempts, this.policy.retryPolicy, this.random())
      kept.push({
        receipt: item.receipt,
        attempts: nextAttempts,
        nextRetryAtMs: nowMs + delayMs,
        lastError: res.error ? res.error.slice(0, 120) : item.lastError,
        ...(item.emptyCheckKey ? { emptyCheckKey: item.emptyCheckKey } : {}),
      })
    }
    await this.store.updateSyncState({
      pendingSyncReceipts: kept.slice(-10),
      ...(confirmedEmptyKey ? { lastEmptyCheckKey: confirmedEmptyKey, lastEmptyCheckSessionId: confirmedEmptySid } : {}),
      ...(conflictErrorCode ? { lastSyncErrorCode: conflictErrorCode, lastSyncError: conflictErrorCode } : {}),
    })
  }

  private async postSyncSessionReceipt(
    receipt: TelemetrySyncSessionReceipt,
    emptyCheckKey?: string
  ): Promise<{ ok: boolean; conflict?: boolean; error?: string }> {
    // Non-fatal: receipt delivery failure MUST NEVER un-ACK committed business events or enter the event outbox.
    const res = await this.sendSyncSessionReceiptOnce(receipt)
    if (res.ok) {
      if (emptyCheckKey) {
        await this.store.updateSyncState({
          lastEmptyCheckKey: emptyCheckKey,
          lastEmptyCheckSessionId: receipt.syncSessionId,
        }).catch(() => undefined)
      }
      return { ok: true }
    }
    if (res.conflict) {
      await this.store.updateSyncState({
        lastSyncErrorCode: 'RECEIPT_CONTENT_CONFLICT',
        lastSyncError: 'RECEIPT_CONTENT_CONFLICT',
      }).catch(() => undefined)
      return { ok: false, conflict: true, error: res.error }
    }
    if (res.retryable) {
      await this.enqueuePendingSyncReceipt(receipt, res.error, this.now(), emptyCheckKey).catch(() => undefined)
    }
    return { ok: false, error: res.error }
  }

  abortActiveSync(reason = 'permission_revoked'): void {
    if (this.activeAbortController) {
      this.abortReason = reason
      this.activeAbortController.abort()
    }
  }

  async runCoordinatedSync(trigger: 'scheduled' | 'retry' | 'manual' | 'catchup' = 'scheduled'): Promise<SyncRunResult> {
    return this.runSync(trigger)
  }

  /**
   * Typed entry point for server-issued FLUSH_PENDING remote commands (W4).
   * - Shares the single concurrency lock (`this.inProgress`) with manual/scheduled/retry/catchup.
   * - Never mutates `lastSyncedWindowKey`, `missedWindowDetected`, `pendingRetryRootTrigger`, or `lastEmptyCheckKey`.
   * - Never emits synthetic business events or recursive telemetry.
   * - Persists durable cohort settlement proof BEFORE pruneAcknowledged() (T19).
   */
  async runRemoteFlushCommand(ctx: RemoteFlushExecutionContext): Promise<RemoteFlushResult> {
    if (this.inProgress) {
      return {
        status: 'skipped_busy',
        syncSessionId: ctx.syncSessionId,
        highWaterSeq: 0,
        targetCount: 0,
        acceptedCount: 0,
        duplicateCount: 0,
        pendingCount: 0,
        inFlightCount: 0,
        quarantinedCount: 0,
        deadLetterCount: 0,
        missingCount: 0,
        uploadedBatches: 0,
      }
    }
    this.inProgress = true
    let uploadedBatches = 0
    try {
      if (this.canUpload) {
        const allowed = await Promise.resolve(this.canUpload()).catch(() => false)
        if (!allowed) {
          return {
            status: 'cancelled',
            syncSessionId: ctx.syncSessionId,
            highWaterSeq: 0,
            targetCount: 0,
            acceptedCount: 0,
            duplicateCount: 0,
            pendingCount: 0,
            inFlightCount: 0,
            quarantinedCount: 0,
            deadLetterCount: 0,
            missingCount: 0,
            uploadedBatches: 0,
            errorCode: 'policy_disabled',
          }
        }
      }
      if (!this.policy.endpointUrl) {
        return {
          status: 'offline',
          syncSessionId: ctx.syncSessionId,
          highWaterSeq: 0,
          targetCount: 0,
          acceptedCount: 0,
          duplicateCount: 0,
          pendingCount: 0,
          inFlightCount: 0,
          quarantinedCount: 0,
          deadLetterCount: 0,
          missingCount: 0,
          uploadedBatches: 0,
          errorCode: 'telemetry_endpoint_unconfigured',
        }
      }

      const startMs = this.now()
      const cohort = await this.store.captureFilteredCohort(ctx.command.commandId, ctx.command.filter, startMs)
      if (cohort.blockingInFlightCount > 0 && cohort.targetCount === 0) {
        return {
          status: 'paused_busy',
          syncSessionId: ctx.syncSessionId,
          highWaterSeq: cohort.highWaterSeq,
          targetCount: 0,
          acceptedCount: 0,
          duplicateCount: 0,
          pendingCount: 0,
          inFlightCount: cohort.blockingInFlightCount,
          quarantinedCount: cohort.quarantinedMatchingCount,
          deadLetterCount: 0,
          missingCount: 0,
          uploadedBatches: 0,
          waitReason: 'in_flight_settlement_pending',
        }
      }

      if (cohort.targetCount === 0) {
        return {
          status: 'empty',
          syncSessionId: ctx.syncSessionId,
          highWaterSeq: cohort.highWaterSeq,
          targetCount: 0,
          acceptedCount: 0,
          duplicateCount: 0,
          pendingCount: 0,
          inFlightCount: 0,
          quarantinedCount: cohort.quarantinedMatchingCount,
          deadLetterCount: 0,
          missingCount: 0,
          uploadedBatches: 0,
        }
      }

      const targetSet = new Set(cohort.targetEventIds)
      let currentCohort = cohort
      const alreadyDone = () =>
        new Set([...currentCohort.settledAcceptedIds, ...currentCohort.settledDuplicateIds, ...currentCohort.settledQuarantinedIds])
      const skippedBindingKeys = new Set<string>()
      let scanAfterSequence = 0
      const maxBatches = 200
      let stopReason: RemoteFlushResult['status'] | null = null
      let lastErrCode: string | undefined
      let lastRetryAfterMs: number | undefined
      let waitReason: string | undefined

      while (uploadedBatches < maxBatches) {
        const shouldGo = await Promise.resolve(ctx.shouldContinue()).catch(() => false)
        if (!shouldGo) {
          stopReason = 'paused_busy'
          waitReason = 'business_activity_or_preempt'
          break
        }
        if (this.canUpload) {
          const allowed = await Promise.resolve(this.canUpload()).catch(() => false)
          if (!allowed) {
            stopReason = 'cancelled'
            lastErrCode = 'policy_disabled'
            break
          }
        }
        const effectiveMaxEvents = Math.max(
          1,
          Math.min(
            ctx.maxBatchEvents,
            this.runtimeBatchCap !== null ? Math.min(this.policy.maxBatchEvents, this.runtimeBatchCap) : this.policy.maxBatchEvents,
          ),
        )
        const effectiveMaxBytes = Math.max(4096, Math.min(ctx.maxBatchBytes, this.policy.maxBatchBytes))
        const step = await this.store.claimPendingBatchStep({
          maxEvents: effectiveMaxEvents,
          maxBytes: effectiveMaxBytes,
          nowMs: this.now(),
          allowedEventIds: targetSet,
          maxSequence: cohort.highWaterSeq > 0 ? cohort.highWaterSeq : undefined,
          eventFilter: ctx.command.filter,
          startAfterSequence: scanAfterSequence,
          ...(skippedBindingKeys.size > 0 ? { excludeBindingKeys: skippedBindingKeys } : {}),
        })
        if (!step.claimed) {
          if (step.hitScanCap) {
            scanAfterSequence = step.nextAfterSequence
            continue
          }
          break
        }

        const claimed = step.claimed
        const sanitizedEvents = claimed.events.map(ev => sanitizeTelemetryEvent(ev))
        const remoteProtoState = await this.store.getSyncState().catch(() => null)
        if (sanitizedEvents.some(hasPhase125ActorFields) && remoteProtoState?.serverIdentityProtocol === 'unsupported') {
          await this.store.releaseBatchToPending(claimed.batch.batchId, 'IDENTITY_SERVER_UPGRADE_REQUIRED', this.now())
          await this.store
            .updateSyncState({
              identityProtocolIncompatible: true,
              lastSyncError: 'IDENTITY_SERVER_UPGRADE_REQUIRED',
              lastSyncErrorCode: 'IDENTITY_SERVER_UPGRADE_REQUIRED',
            })
            .catch(() => undefined)
          stopReason = 'failed'
          lastErrCode = 'IDENTITY_SERVER_UPGRADE_REQUIRED'
          break
        }
        const binding = resolveEventCatalogBinding(claimed.batch.catalogBinding, claimed.batch.catalogRef)
        const catalogMeta = binding.state === 'known' ? binding.ref : undefined
        const payload: TelemetryBatchRequest = {
          protocolVersion: TELEMETRY_PROTOCOL_VERSION,
          batchId: claimed.batch.batchId,
          installationId: claimed.batch.installationId,
          firstSequence: claimed.batch.firstSequence,
          lastSequence: claimed.batch.lastSequence,
          catalogIdentityState: binding.state,
          syncTrigger: 'remote_command',
          syncSessionId: ctx.syncSessionId,
          rootTrigger: 'remote_command',
          commandId: ctx.command.commandId,
          leaseGeneration: ctx.command.leaseGeneration,
          policyRevision: ctx.command.policyRevision,
          cohortHighWaterSeq: cohort.highWaterSeq,
          ...(catalogMeta?.schemaVersion !== undefined ? { catalogSchemaVersion: catalogMeta.schemaVersion } : {}),
          ...(catalogMeta?.catalogVersion ? { catalogVersion: catalogMeta.catalogVersion } : {}),
          ...(catalogMeta?.catalogDigest ? { catalogDigest: catalogMeta.catalogDigest } : {}),
          ...(catalogMeta?.extensionVersion ? { extensionVersion: catalogMeta.extensionVersion } : {}),
          events: sanitizedEvents,
        }
        const jsonText = JSON.stringify(payload)
        const prepared =
          this.policy.enableCompression && jsonText.length > 2048 ? await tryCompressGzip(jsonText) : { body: jsonText }
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          'X-PatMail-Installation-Id': payload.installationId,
          'X-PatMail-Batch-Id': payload.batchId,
        }
        if (prepared.encoding) headers['Content-Encoding'] = prepared.encoding
        const token = await this.getAuthToken?.().catch(() => null)
        if (token) headers.Authorization = `Bearer ${token}`

        const controller = new AbortController()
        this.activeAbortController = controller
        const timer = setTimeout(() => controller.abort(), 30_000)
        let response: Response
        try {
          response = await this.fetchImpl(this.policy.endpointUrl, {
            method: 'POST',
            headers,
            body: prepared.body,
            signal: controller.signal,
          })
        } catch (err) {
          clearTimeout(timer)
          this.activeAbortController = null
          await this.store.releaseBatchToPending(claimed.batch.batchId, 'remote_network_error', this.now())
          stopReason = 'offline'
          lastErrCode = err instanceof Error ? err.message.slice(0, 80) : 'network_error'
          break
        } finally {
          clearTimeout(timer)
          if (this.activeAbortController === controller) this.activeAbortController = null
        }

        if (response.status === 401 || response.status === 403) {
          await this.store.releaseBatchToPending(claimed.batch.batchId, `HTTP_${response.status}`, this.now())
          stopReason = 'paused_auth'
          lastErrCode = `HTTP_${response.status}`
          break
        }
        if (response.status === 413) {
          await this.store.releaseBatchToPending(claimed.batch.batchId, 'HTTP_413', this.now())
          if (claimed.events.length === 1) {
            await this.store.settleBatch(
              claimed.batch.batchId,
              {
                acceptedEventIds: [],
                duplicateEventIds: [],
                rejectedEvents: [{ eventId: claimed.events[0].eventId, errorCode: 'HTTP_413', reason: 'single_event_too_large', permanent: true }],
              },
              this.now(),
            )
            currentCohort =
              (await this.store.recordCohortSettlement(ctx.command.commandId, {
                acceptedEventIds: [],
                duplicateEventIds: [],
                quarantinedEventIds: [claimed.events[0].eventId],
              })) ?? currentCohort
            continue
          }
          const reduced = Math.max(1, Math.floor(effectiveMaxEvents / 2))
          this.runtimeBatchCap = reduced
          continue
        }
        if (response.status === 429 || response.status === 503 || response.status >= 500) {
          const retryMs = parseRetryAfterMs(response.headers.get('Retry-After'), this.now(), this.policy.retryPolicy.maxDelayMs)
          await this.store.releaseBatchToPending(claimed.batch.batchId, `HTTP_${response.status}`, this.now())
          stopReason = 'failed'
          lastErrCode = `HTTP_${response.status}`
          lastRetryAfterMs = retryMs ?? undefined
          break
        }
        if (!response.ok) {
          let errCode = `HTTP_${response.status}`
          if (response.status === 409) {
            try {
              const errBody = (await response.json()) as { detail?: { errorCode?: string } | string }
              if (errBody && typeof errBody.detail === 'object' && errBody.detail?.errorCode) {
                errCode = String(errBody.detail.errorCode)
              } else if (typeof errBody?.detail === 'string') {
                errCode = errBody.detail.slice(0, 80)
              }
            } catch {
              // keep HTTP_409
            }
          }
          await this.store.releaseBatchToPending(claimed.batch.batchId, errCode, this.now())
          stopReason =
            response.status === 409 &&
            (errCode === 'COMMAND_CANCELLED' || errCode === 'COMMAND_EXPIRED' || errCode === 'REMOTE_SYNC_POLICY_DISABLED')
              ? 'cancelled'
              : 'failed'
          lastErrCode = errCode
          break
        }

        let rawJson: unknown
        try {
          rawJson = await response.json()
        } catch {
          await this.store.releaseBatchToPending(claimed.batch.batchId, 'invalid_json_response', this.now())
          stopReason = 'failed'
          lastErrCode = 'invalid_json_response'
          break
        }
        const validated = validateBatchResponse(claimed.batch.batchId, claimed.batch.eventIds, rawJson)
        if (!validated.ok) {
          await this.store.releaseBatchToPending(claimed.batch.batchId, validated.reason, this.now())
          stopReason = 'failed'
          lastErrCode = validated.reason
          break
        }

        const body = validated.body as TelemetryBatchResponse & {
          serverProtocolCapabilities?: string[]
        }
        const serverSupportsIdentityProtocol =
          Array.isArray(body.serverProtocolCapabilities) && body.serverProtocolCapabilities.includes('identity_scope_v1')
        const identityEventIds = new Set(sanitizedEvents.filter(hasPhase125ActorFields).map(e => e.eventId))
        const identityCompatRejections: string[] = []
        const settleRejections = body.rejectedEvents.filter(r => {
          if (
            !serverSupportsIdentityProtocol &&
            r.permanent &&
            r.errorCode === 'SCHEMA_INVALID' &&
            identityEventIds.has(r.eventId)
          ) {
            identityCompatRejections.push(r.eventId)
            return false
          }
          return true
        })
        const permRejIds = settleRejections.filter(r => r.permanent).map(r => r.eventId)
        await this.store.settleBatch(
          claimed.batch.batchId,
          {
            acceptedEventIds: body.acceptedEventIds,
            duplicateEventIds: body.duplicateEventIds,
            rejectedEvents: settleRejections,
          },
          this.now(),
        )
        // Persist durable cohort settlement BEFORE pruneAcknowledged (T19).
        currentCohort =
          (await this.store.recordCohortSettlement(ctx.command.commandId, {
            acceptedEventIds: body.acceptedEventIds,
            duplicateEventIds: body.duplicateEventIds,
            quarantinedEventIds: permRejIds,
          })) ?? currentCohort
        if (identityCompatRejections.length > 0) {
          await this.store.releaseBatchToPending(claimed.batch.batchId, 'IDENTITY_SERVER_UPGRADE_REQUIRED', this.now())
          await this.store
            .updateSyncState({
              serverIdentityProtocol: 'unsupported',
              serverIdentityCheckedAtMs: this.now(),
              identityProtocolIncompatible: true,
              lastSyncError: 'IDENTITY_SERVER_UPGRADE_REQUIRED',
              lastSyncErrorCode: 'IDENTITY_SERVER_UPGRADE_REQUIRED',
            })
            .catch(() => undefined)
          stopReason = 'failed'
          lastErrCode = 'IDENTITY_SERVER_UPGRADE_REQUIRED'
          break
        }
        uploadedBatches += 1

        const doneCount = alreadyDone().size
        const remainingCount = Math.max(0, cohort.targetCount - doneCount)
        if (ctx.onBatchSettled) {
          const ctrl = await ctx.onBatchSettled({
            highWaterSeq: cohort.highWaterSeq,
            targetCount: cohort.targetCount,
            acceptedCount: currentCohort.settledAcceptedIds.length,
            duplicateCount: currentCohort.settledDuplicateIds.length,
            pendingCount: remainingCount,
            inFlightCount: 0,
            quarantinedCount: currentCohort.settledQuarantinedIds.length,
            deadLetterCount: 0,
            missingCount: 0,
            batchIndex: uploadedBatches,
          })
          if (ctrl?.cancelRequested || ctrl?.policyDisabled || ctrl?.expired) {
            stopReason = 'cancelled'
            lastErrCode = ctrl.expired ? 'command_expired' : ctrl.policyDisabled ? 'policy_disabled' : 'admin_cancelled'
            break
          }
        }
      }

      const accCount = currentCohort.settledAcceptedIds.length
      const dupCount = currentCohort.settledDuplicateIds.length
      const quarCount = currentCohort.settledQuarantinedIds.length
      const remaining = Math.max(0, cohort.targetCount - (accCount + dupCount + quarCount))

      let finalStatus: RemoteFlushResult['status']
      if (stopReason) {
        finalStatus = stopReason
      } else if (remaining === 0 && quarCount === 0) {
        finalStatus = accCount + dupCount > 0 ? 'succeeded' : 'empty'
      } else if (remaining === 0 && quarCount > 0) {
        finalStatus = 'partial'
        lastErrCode = lastErrCode ?? 'quarantined_items_present'
      } else {
        finalStatus = 'partial'
      }

      return {
        status: finalStatus,
        syncSessionId: ctx.syncSessionId,
        highWaterSeq: cohort.highWaterSeq,
        targetCount: cohort.targetCount,
        acceptedCount: accCount,
        duplicateCount: dupCount,
        pendingCount: remaining,
        inFlightCount: 0,
        quarantinedCount: quarCount,
        deadLetterCount: 0,
        missingCount: 0,
        uploadedBatches,
        ...(lastErrCode ? { errorCode: lastErrCode } : {}),
        ...(lastRetryAfterMs !== undefined ? { retryAfterMs: lastRetryAfterMs } : {}),
        ...(waitReason ? { waitReason } : {}),
      }
    } finally {
      this.inProgress = false
    }
  }

  /** Send a single explicit repair batch for RECONCILE_RETAINED recoverable missing events (W5). */
  async sendExplicitRepairBatch(options: {
    commandId: string
    leaseGeneration: number
    syncSessionId: string
    eventIds: readonly string[]
  }): Promise<{ accepted: number; duplicate: number; rejected: number; ok: boolean; errorCode?: string }> {
    if (!this.policy.endpointUrl || options.eventIds.length === 0) {
      return { accepted: 0, duplicate: 0, rejected: 0, ok: true }
    }
    const claimed = await this.store.claimExplicitEventIdsForRepair(options.eventIds, this.now())
    if (!claimed) return { accepted: 0, duplicate: 0, rejected: 0, ok: true }
    const sanitizedEvents = claimed.events.map(ev => sanitizeTelemetryEvent(ev))
    const repairState = await this.store.getSyncState().catch(() => null)
    const repairHasIdentity = sanitizedEvents.some(hasPhase125ActorFields)
    if (repairHasIdentity && repairState?.serverIdentityProtocol === 'unsupported') {
      return { accepted: 0, duplicate: 0, rejected: 0, ok: false, errorCode: 'IDENTITY_SERVER_UPGRADE_REQUIRED' }
    }
    const binding = resolveEventCatalogBinding(claimed.batch.catalogBinding, claimed.batch.catalogRef)
    const catalogMeta = binding.state === 'known' ? binding.ref : undefined
    const payload: TelemetryBatchRequest = {
      protocolVersion: TELEMETRY_PROTOCOL_VERSION,
      batchId: claimed.batch.batchId,
      installationId: claimed.batch.installationId,
      firstSequence: claimed.batch.firstSequence,
      lastSequence: claimed.batch.lastSequence,
      catalogIdentityState: binding.state,
      syncTrigger: 'remote_command',
      syncSessionId: options.syncSessionId,
      rootTrigger: 'remote_command',
      commandId: options.commandId,
      leaseGeneration: options.leaseGeneration,
      events: sanitizedEvents,
    }
    void catalogMeta
    if (catalogMeta?.schemaVersion !== undefined) payload.catalogSchemaVersion = catalogMeta.schemaVersion
    if (catalogMeta?.catalogVersion) payload.catalogVersion = catalogMeta.catalogVersion
    if (catalogMeta?.catalogDigest) payload.catalogDigest = catalogMeta.catalogDigest
    if (catalogMeta?.extensionVersion) payload.extensionVersion = catalogMeta.extensionVersion
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-PatMail-Installation-Id': payload.installationId,
      'X-PatMail-Batch-Id': payload.batchId,
    }
    const token = await this.getAuthToken?.().catch(() => null)
    if (token) headers.Authorization = `Bearer ${token}`
    const resp = await this.fetchImpl(this.policy.endpointUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    })
    if (!resp.ok) {
      let errorCode = `HTTP_${resp.status}`
      if (resp.status === 409) {
        try {
          const errBody = (await resp.json()) as { detail?: { errorCode?: string } | string }
          if (errBody && typeof errBody.detail === 'object' && errBody.detail?.errorCode) {
            errorCode = String(errBody.detail.errorCode)
          } else if (typeof errBody?.detail === 'string') {
            errorCode = errBody.detail.slice(0, 80)
          }
        } catch {
          // keep HTTP_409
        }
      }
      return { accepted: 0, duplicate: 0, rejected: 0, ok: false, errorCode }
    }
    const raw: unknown = await resp.json()
    const validated = validateBatchResponse(claimed.batch.batchId, claimed.batch.eventIds, raw)
    if (!validated.ok) {
      return { accepted: 0, duplicate: 0, rejected: 0, ok: false, errorCode: validated.reason }
    }
    const body = validated.body as TelemetryBatchResponse & {
      serverProtocolCapabilities?: string[]
    }
    const serverSupportsIdentityProtocol =
      Array.isArray(body.serverProtocolCapabilities) && body.serverProtocolCapabilities.includes('identity_scope_v1')
    const identityEventIds = new Set(sanitizedEvents.filter(hasPhase125ActorFields).map(e => e.eventId))
    const identityCompatRejections = body.rejectedEvents.filter(
      r => !serverSupportsIdentityProtocol && r.permanent && r.errorCode === 'SCHEMA_INVALID' && identityEventIds.has(r.eventId),
    )
    if (identityCompatRejections.length > 0) {
      const nonCompatRejected = body.rejectedEvents.filter(r => !identityCompatRejections.includes(r))
      await this.store
        .updateSyncState({
          serverIdentityProtocol: 'unsupported',
          serverIdentityCheckedAtMs: this.now(),
          identityProtocolIncompatible: true,
          lastSyncError: 'IDENTITY_SERVER_UPGRADE_REQUIRED',
          lastSyncErrorCode: 'IDENTITY_SERVER_UPGRADE_REQUIRED',
        })
        .catch(() => undefined)
      return {
        accepted: body.acceptedEventIds.length,
        duplicate: body.duplicateEventIds.length,
        rejected: nonCompatRejected.length,
        ok: false,
        errorCode: 'IDENTITY_SERVER_UPGRADE_REQUIRED',
      }
    }
    return {
      accepted: body.acceptedEventIds.length,
      duplicate: body.duplicateEventIds.length,
      rejected: body.rejectedEvents.length,
      ok: true,
    }
  }

  /**
   * Re-probe /api/v1/telemetry/config ONLY when the server was previously detected as
   * lacking identity_scope_v1, so legacy/normal runs emit zero extra HTTP requests.
   */
  private async recheckIdentityProtocolIfUnsupported(
    nowMs: number,
    trigger: 'scheduled' | 'retry' | 'manual' | 'catchup',
  ): Promise<void> {
    const configUrl = deriveConfigEndpointUrl(this.policy.endpointUrl)
    if (!configUrl) return
    const syncState = await this.store.getSyncState().catch(() => null)
    if (!syncState || syncState.serverIdentityProtocol !== 'unsupported') return
    if (
      trigger !== 'manual' &&
      syncState.serverIdentityCheckedAtMs &&
      nowMs - syncState.serverIdentityCheckedAtMs <= IDENTITY_PROTO_RECHECK_MS
    ) {
      return
    }
    try {
      const cfgHeaders: Record<string, string> = {}
      const cfgTok = await this.getAuthToken?.().catch(() => null)
      if (cfgTok) cfgHeaders.Authorization = `Bearer ${cfgTok}`
      const cfgResp = await this.fetchImpl(configUrl, { method: 'GET', headers: cfgHeaders })
      if (cfgResp && cfgResp.ok) {
        const cfgBody = (await cfgResp.json().catch(() => null)) as {
          supportsIdentityProtocol?: boolean
          protocolCapabilities?: string[]
        } | null
        if (cfgBody && typeof cfgBody === 'object') {
          const supports =
            cfgBody.supportsIdentityProtocol === true ||
            (Array.isArray(cfgBody.protocolCapabilities) && cfgBody.protocolCapabilities.includes('identity_scope_v1'))
          await this.store
            .updateSyncState({
              serverIdentityProtocol: supports ? 'supported' : 'unsupported',
              serverIdentityCheckedAtMs: nowMs,
              identityProtocolIncompatible: !supports,
            })
            .catch(() => undefined)
        }
      }
    } catch {
      // Offline or proxy blocked: retain previous state.
    }
  }

  /**
   * Flush pending identity observations over the dedicated identity channel before uploading event batches.
   * Gracefully skips on 404/405 (old server without Phase 12.5 endpoint — T50).
   */
  async flushIdentityOutbox(limit = 50): Promise<{ sent: number; unsupported: boolean }> {
    const url = deriveIdentityObservationsEndpointUrl(this.policy.endpointUrl)
    if (!url) return { sent: 0, unsupported: false }
    let pending: Array<{ observationId: string; subjectRef?: string }>
    try {
      pending = await this.store.claimPendingIdentityObservations(limit)
    } catch {
      return { sent: 0, unsupported: false }
    }
    if (!pending.length) return { sent: 0, unsupported: false }
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    const token = await this.getAuthToken?.().catch(() => null)
    if (token) headers.Authorization = `Bearer ${token}`
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 5000)
    try {
      const resp = await this.fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ observations: pending }),
        signal: controller.signal,
      })
      if (resp && (resp.status === 404 || resp.status === 405)) {
        await this.store
          .updateSyncState({
            serverIdentityProtocol: 'unsupported',
            serverIdentityCheckedAtMs: this.now(),
            identityProtocolIncompatible: true,
            lastSyncErrorCode: 'IDENTITY_SERVER_UPGRADE_REQUIRED',
          })
          .catch(() => undefined)
        return { sent: 0, unsupported: true }
      }
      if (!resp || !resp.ok) {
        return { sent: 0, unsupported: false }
      }
      const ids = pending.map(p => p.observationId).filter(Boolean)
      const refs = [...new Set(pending.map(p => p.subjectRef).filter((x): x is string => Boolean(x)))]
      await this.store.ackIdentityObservations(ids)
      await this.store.markIdentityBindingsSynced(refs)
      await this.store
        .updateSyncState({
          serverIdentityProtocol: 'supported',
          serverIdentityCheckedAtMs: this.now(),
          identityProtocolIncompatible: false,
        })
        .catch(() => undefined)
      return { sent: ids.length, unsupported: false }
    } catch {
      return { sent: 0, unsupported: false }
    } finally {
      clearTimeout(timer)
    }
  }

  async runSync(trigger: 'scheduled' | 'retry' | 'manual' | 'catchup' = 'scheduled'): Promise<SyncRunResult> {
    if (this.inProgress) {
      return { status: 'skipped_busy', uploadedBatches: 0, acceptedCount: 0, duplicateCount: 0, rejectedCount: 0 }
    }
    // R203: Acquire concurrency lock BEFORE any async permission/storage awaits.
    this.inProgress = true
    let uploadedBatches = 0
    let acceptedCount = 0
    let duplicateCount = 0
    let rejectedCount = 0

    try {
      // R102: Hard permission check BEFORE manual/scheduled/retry/catchup syncs.
      if (this.canUpload) {
        const allowed = await Promise.resolve(this.canUpload()).catch(() => false)
        if (!allowed) {
          return { status: 'skipped_local_disabled', uploadedBatches: 0, acceptedCount: 0, duplicateCount: 0, rejectedCount: 0 }
        }
      }
      if (!this.policy.enabled) {
        return { status: 'skipped_local_disabled', uploadedBatches: 0, acceptedCount: 0, duplicateCount: 0, rejectedCount: 0 }
      }
      if (!this.policy.endpointUrl) {
        return { status: 'offline', uploadedBatches: 0, acceptedCount: 0, duplicateCount: 0, rejectedCount: 0, error: 'telemetry_endpoint_unconfigured' }
      }

      const nowMs = this.now()
      const syncState = await this.store.getSyncState()
      const syncSessionId = makeSyncSessionId(nowMs)
      const sessionPolicySnapshot = {
        policyId: this.policyId,
        policyRevision: this.policyRevision,
        timezone: this.policy.timezone,
        windowStart: this.policy.windowStart,
        windowEnd: this.policy.windowEnd,
      }
      if (syncState.authPaused && trigger !== 'manual') {
        return { status: 'paused_auth', uploadedBatches: 0, acceptedCount: 0, duplicateCount: 0, rejectedCount: 0 }
      }

      // Respect persisted exponential backoff deadline on non-manual runs (Phase 9D).
      if (trigger !== 'manual' && syncState.nextRetryAtMs && nowMs < syncState.nextRetryAtMs) {
        return {
          status: 'skipped_window',
          uploadedBatches: 0,
          acceptedCount: 0,
          duplicateCount: 0,
          rejectedCount: 0,
          retryAfterMs: syncState.nextRetryAtMs - nowMs,
        }
      }

      const win = isWithinSyncWindow(nowMs, this.policy)
      if (trigger === 'scheduled') {
        if (!win.inWindow) {
          const missedWindow = win.afterWindow && syncState.lastSyncedWindowKey !== win.dateKey
          if (!missedWindow || !this.policy.catchUpMissedWindow) {
            return { status: 'skipped_window', uploadedBatches: 0, acceptedCount: 0, duplicateCount: 0, rejectedCount: 0 }
          }
          await this.store.updateSyncState({ missedWindowDetected: true })
        } else {
          const inst = await this.store.getOrCreateInstallation()
          const windowDuration = Math.max(1, win.endMin - win.startMin)
          const effectiveJitterCap = Math.max(1, Math.min(this.policy.jitterMinutes, Math.max(1, windowDuration - 5)))
          const jitterOffset = computeStableJitterMinutes(inst.installationId, win.dateKey, effectiveJitterCap)
          const targetMinute = win.startMin + jitterOffset
          if (syncState.lastSyncedWindowKey !== win.dateKey && win.minutesOfDay < targetMinute) {
            const waitMs = (targetMinute - win.minutesOfDay) * 60_000
            await this.store.updateSyncState({ nextScheduledSyncAtMs: nowMs + waitMs })
            return { status: 'skipped_window', uploadedBatches: 0, acceptedCount: 0, duplicateCount: 0, rejectedCount: 0, retryAfterMs: waitMs }
          }
        }
      }

      // Phase 12.5-R: only re-probe /config after a server downgrade was detected (zero extra calls on healthy/legacy paths).
      await this.recheckIdentityProtocolIfUnsupported(nowMs, trigger).catch(() => undefined)
      // Phase 12.5: flush identity observations before batch upload (never blocks on 404/405 or offline; zero calls when empty).
      await this.flushIdentityOutbox().catch(() => undefined)

      await this.store.updateSyncState({ lastSyncAttemptAtMs: nowMs, authPaused: false, lastSyncSessionId: syncSessionId })
      let sessionInstallationId: string | undefined
      const resolvedRootTrigger: 'scheduled' | 'manual' | 'catchup' | 'unknown' =
        trigger === 'retry'
          ? (syncState.pendingRetryRootTrigger ?? 'unknown')
          : trigger === 'manual'
            ? 'manual'
            : trigger === 'catchup' || (trigger === 'scheduled' && !win.inWindow)
              ? 'catchup'
              : 'scheduled'
      const parentSyncSessionId = trigger === 'retry' ? syncState.pendingRetryParentSessionId : undefined
      const retryOfSessionId = trigger === 'retry' ? syncState.pendingRetryParentSessionId : undefined
      const hasPendingReceipts = Array.isArray(syncState.pendingSyncReceipts) && syncState.pendingSyncReceipts.length > 0
      if (this.enableSessionReceipt && hasPendingReceipts) {
        await this.flushPendingSyncReceipts(nowMs).catch(() => undefined)
      }
      const retryOriginPatch =
        resolvedRootTrigger !== 'unknown'
          ? { pendingRetryRootTrigger: resolvedRootTrigger, pendingRetryParentSessionId: syncSessionId }
          : {}
      const hasCohortApi = typeof (this.store as { captureCohortWatermark?: unknown }).captureCohortWatermark === 'function'
      let captureCohortOk = true
      let cohortWatermark: { highWaterSeq: number; targetCount: number; targetEventIds: string[] } = {
        highWaterSeq: 0,
        targetCount: 0,
        targetEventIds: [],
      }
      if (hasCohortApi) {
        try {
          const captured = await this.store.captureCohortWatermark()
          cohortWatermark = {
            highWaterSeq: captured.highWaterSeq,
            targetCount: captured.targetCount,
            targetEventIds: Array.isArray(captured.targetEventIds) ? [...captured.targetEventIds] : [],
          }
        } catch {
          // Do not block manual/recovery uploads or permission checks; fail closed on empty-check receipts below.
          captureCohortOk = false
        }
      }
      const startedAtIso = new Date(nowMs).toISOString()
      let claimedTotal = 0
      const maxBatchesPerRun = trigger === 'manual' ? 20 : 10
      const maxDeferredGroups = 20
      const skippedBindingKeys = new Set<string>()
      let scanAfterSequence = syncState.scanResumeAfterSequence ?? 0
      const initialScanCursor = scanAfterSequence
      let scanSteps = 0
      let deferredGroups = 0
      let wrappedOnce = false
      let uploadedSinceStart = 0
      let lastDeferredError: string | undefined
      let lastDeferredRetryMs: number | undefined

      while (uploadedSinceStart < maxBatchesPerRun && deferredGroups < maxDeferredGroups) {
        // Re-check permission before claiming each subsequent batch (T102-B010).
        if (this.canUpload) {
          const allowed = await Promise.resolve(this.canUpload()).catch(() => false)
          if (!allowed) {
            break
          }
        }
        if (!this.policy.enabled) {
          break
        }
        const effectiveMaxEvents = this.runtimeBatchCap !== null
          ? Math.min(this.policy.maxBatchEvents, this.runtimeBatchCap)
          : this.policy.maxBatchEvents
        const hasOwnClaimOverride = Object.prototype.hasOwnProperty.call(this.store, 'claimPendingBatch')
        const canUseStepClaim =
          typeof (this.store as { claimPendingBatchStep?: unknown }).claimPendingBatchStep === 'function' &&
          !hasOwnClaimOverride
        const claimOptions = {
          maxEvents: effectiveMaxEvents,
          maxBytes: this.policy.maxBatchBytes,
          nowMs: this.now(),
          ...(skippedBindingKeys.size > 0 ? { excludeBindingKeys: skippedBindingKeys } : {}),
        }
        const step = canUseStepClaim
          ? await this.store.claimPendingBatchStep({
              ...claimOptions,
              startAfterSequence: scanAfterSequence,
              ...(this.maxScanRecordsPerStep !== undefined ? { maxScanRecords: this.maxScanRecordsPerStep } : {}),
            })
          : {
              claimed: await this.store.claimPendingBatch(claimOptions),
              hitScanCap: false,
              nextAfterSequence: scanAfterSequence,
            }
        if (!step.claimed) {
          if (step.hitScanCap) {
            if (wrappedOnce) {
              await this.store.updateSyncState({ scanResumeAfterSequence: 0 })
              break
            }
            scanAfterSequence = step.nextAfterSequence
            scanSteps += 1
            await this.store.updateSyncState({ scanResumeAfterSequence: scanAfterSequence })
            if (scanSteps >= this.maxScanStepsPerRun) {
              break
            }
            continue
          }
          if (initialScanCursor > 0 && !wrappedOnce) {
            wrappedOnce = true
            scanAfterSequence = 0
            await this.store.updateSyncState({ scanResumeAfterSequence: 0 })
            continue
          }
          if (initialScanCursor > 0 || syncState.scanResumeAfterSequence) {
            await this.store.updateSyncState({ scanResumeAfterSequence: 0 })
          }
          break
        }
        const claimed = step.claimed
        uploadedSinceStart += 1

        await this.store.updateSyncState({ activeBatchId: claimed.batch.batchId })
        const sanitizedEvents = claimed.events.map(ev => sanitizeTelemetryEvent(ev))
        // R4: Never send Phase 12.5 actor-shaped events to a known-legacy server that would permanently reject them.
        const latestProtoState = await this.store.getSyncState().catch(() => syncState)
        const batchHasIdentityEvents = sanitizedEvents.some(hasPhase125ActorFields)
        if (batchHasIdentityEvents && latestProtoState.serverIdentityProtocol === 'unsupported') {
          const errNow = this.now()
          const failures = syncState.consecutiveFailures + 1
          const retryAfterMs = computeBackoffDelayMs(failures, this.policy.retryPolicy, this.random())
          const nextRetryAtMs = errNow + retryAfterMs
          await this.store.releaseBatchToPending(claimed.batch.batchId, 'IDENTITY_SERVER_UPGRADE_REQUIRED', errNow)
          await this.store.updateSyncState({
            activeBatchId: undefined,
            consecutiveFailures: failures,
            nextRetryAtMs,
            identityProtocolIncompatible: true,
            lastSyncError: 'IDENTITY_SERVER_UPGRADE_REQUIRED',
            lastSyncErrorCode: 'IDENTITY_SERVER_UPGRADE_REQUIRED',
            ...retryOriginPatch,
          })
          scheduleTelemetryRetryAlarm(nextRetryAtMs)
          return {
            status: 'failed',
            uploadedBatches,
            acceptedCount,
            duplicateCount,
            rejectedCount,
            error: 'IDENTITY_SERVER_UPGRADE_REQUIRED',
            retryAfterMs,
          }
        }
        // R901.4: NEVER infer or backfill catalog identity from extensionVersion or current runtime catalog.
        const binding = resolveEventCatalogBinding(claimed.batch.catalogBinding, claimed.batch.catalogRef)
        const bindingKey = catalogBindingKey(binding)
        if (this.requireCatalogIdentity && (binding.state === 'capture_unavailable' || binding.state === 'invalid_reference')) {
          const errCode = binding.state === 'invalid_reference' ? 'INVALID_CATALOG_REFERENCE' : 'CATALOG_IDENTITY_UNAVAILABLE'
          const errNow = this.now()
          const failures = syncState.consecutiveFailures + 1
          const retryAfterMs = computeBackoffDelayMs(failures, this.policy.retryPolicy, this.random())
          await this.store.releaseBatchToPending(claimed.batch.batchId, errCode, errNow)
          await this.store.updateSyncState({
            activeBatchId: undefined,
            lastSyncError: errCode,
            lastSyncErrorCode: errCode,
            catalogIdentityUnavailable: binding.state === 'capture_unavailable',
          })
          // Defer this broken group so healthy `known` batches are never starved (R901.7 / D02).
          skippedBindingKeys.add(bindingKey)
          deferredGroups += 1
          uploadedSinceStart = Math.max(0, uploadedSinceStart - 1)
          lastDeferredError = errCode
          lastDeferredRetryMs = retryAfterMs
          continue
        }
        const catalogMeta = binding.state === 'known' ? binding.ref : undefined
        const effectiveBatchTrigger: NonNullable<TelemetryBatchRequest['syncTrigger']> =
          trigger === 'manual'
            ? 'manual'
            : trigger === 'catchup' || (trigger === 'scheduled' && !win.inWindow)
              ? 'catchup'
              : trigger === 'retry'
                ? 'retry'
                : 'scheduled'
        claimedTotal += claimed.events.length
        if (!sessionInstallationId && claimed.batch.installationId) {
          sessionInstallationId = claimed.batch.installationId
        }
        const preCounts = await this.store.getCounts().catch(() => null)
        const queueRemaining =
          preCounts !== null
            ? preCounts.pendingCount +
              Math.max(0, preCounts.inFlightCount - claimed.events.length) +
              preCounts.quarantinedCount
            : undefined
        const payload: TelemetryBatchRequest = {
          protocolVersion: TELEMETRY_PROTOCOL_VERSION,
          batchId: claimed.batch.batchId,
          installationId: claimed.batch.installationId,
          firstSequence: claimed.batch.firstSequence,
          lastSequence: claimed.batch.lastSequence,
          catalogIdentityState: binding.state,
          syncTrigger: effectiveBatchTrigger,
          syncSessionId,
          rootTrigger: resolvedRootTrigger,
          ...(parentSyncSessionId ? { parentSyncSessionId } : {}),
          ...(retryOfSessionId ? { retryOfSessionId } : {}),
          policyRevision: sessionPolicySnapshot.policyRevision,
          effectiveWindow: {
            timezone: sessionPolicySnapshot.timezone,
            windowStart: sessionPolicySnapshot.windowStart,
            windowEnd: sessionPolicySnapshot.windowEnd,
          },
          cohortHighWaterSeq: cohortWatermark.highWaterSeq,
          ...(queueRemaining !== undefined ? { queueRemaining } : {}),
          ...(catalogMeta?.schemaVersion !== undefined ? { catalogSchemaVersion: catalogMeta.schemaVersion } : {}),
          ...(catalogMeta?.catalogVersion ? { catalogVersion: catalogMeta.catalogVersion } : {}),
          ...(catalogMeta?.catalogDigest ? { catalogDigest: catalogMeta.catalogDigest } : {}),
          ...(catalogMeta?.extensionVersion ? { extensionVersion: catalogMeta.extensionVersion } : {}),
          events: sanitizedEvents,
        }

        const jsonText = JSON.stringify(payload)
        const prepared =
          this.policy.enableCompression && jsonText.length > 2048
            ? await tryCompressGzip(jsonText)
            : { body: jsonText }

        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          'X-PatMail-Installation-Id': payload.installationId,
          'X-PatMail-Batch-Id': payload.batchId,
        }
        if (prepared.encoding) {
          headers['Content-Encoding'] = prepared.encoding
        }
        const token = await this.getAuthToken?.().catch(() => null)
        if (token) {
          headers.Authorization = `Bearer ${token}`
        }

        // R203: Final permission check immediately before fetch() after claim, compression & token load.
        if (this.canUpload) {
          const stillAllowed = await Promise.resolve(this.canUpload()).catch(() => false)
          if (!stillAllowed) {
            await this.store.releaseBatchToPending(claimed.batch.batchId, 'permission_revoked_before_send', this.now())
            return { status: 'skipped_local_disabled', uploadedBatches, acceptedCount, duplicateCount, rejectedCount }
          }
        }
        if (!this.policy.enabled) {
          await this.store.releaseBatchToPending(claimed.batch.batchId, 'permission_revoked_before_send', this.now())
          return { status: 'skipped_local_disabled', uploadedBatches, acceptedCount, duplicateCount, rejectedCount }
        }

        const controller = new AbortController()
        this.activeAbortController = controller
        this.abortReason = null
        const timer = setTimeout(() => controller.abort(), 30_000)
        let response: Response
        try {
          response = await this.fetchImpl(this.policy.endpointUrl, {
            method: 'POST',
            headers,
            body: prepared.body,
            signal: controller.signal,
          })
        } catch (err) {
          clearTimeout(timer)
          this.activeAbortController = null
          const abortReason = this.abortReason
          this.abortReason = null
          if (abortReason === 'permission_revoked' || abortReason === 'org_changed') {
            const releaseReason =
              abortReason === 'org_changed' ? 'org_changed_in_flight' : 'permission_revoked_in_flight'
            await this.store.releaseBatchToPending(claimed.batch.batchId, releaseReason, this.now())
            await this.store.updateSyncState({ activeBatchId: undefined })
            return {
              status: 'skipped_local_disabled',
              uploadedBatches,
              acceptedCount,
              duplicateCount,
              rejectedCount,
            }
          }
          const msg = err instanceof Error ? err.message : 'network_error'
          await this.store.releaseBatchToPending(claimed.batch.batchId, msg, this.now())
          const failures = syncState.consecutiveFailures + 1
          const retryAfterMs = computeBackoffDelayMs(failures, this.policy.retryPolicy, this.random())
          const errNow = this.now()
          const nextRetryAtMs = errNow + retryAfterMs
          await this.store.updateSyncState({
            activeBatchId: undefined,
            consecutiveFailures: failures,
            nextRetryAtMs,
            lastSyncError: msg.slice(0, 160),
            ...retryOriginPatch,
          })
          scheduleTelemetryRetryAlarm(nextRetryAtMs)
          return {
            status: 'offline',
            uploadedBatches,
            acceptedCount,
            duplicateCount,
            rejectedCount,
            error: msg,
            retryAfterMs,
          }
        } finally {
          clearTimeout(timer)
          if (this.activeAbortController === controller) {
            this.activeAbortController = null
          }
        }

        if (response.status === 401 || response.status === 403) {
          await this.store.releaseBatchToPending(claimed.batch.batchId, `HTTP_${response.status}`, this.now())
          await this.store.updateSyncState({
            activeBatchId: undefined,
            authPaused: true,
            lastSyncError: `认证已失效 (HTTP ${response.status})`,
          })
          return {
            status: 'paused_auth',
            uploadedBatches,
            acceptedCount,
            duplicateCount,
            rejectedCount,
            error: `HTTP_${response.status}`,
          }
        }

        if (response.status === 429 || response.status === 503 || response.status >= 500) {
          const errNow = this.now()
          const parsedHeader = parseRetryAfterMs(response.headers.get('Retry-After'), errNow, this.policy.retryPolicy.maxDelayMs)
          const failures = syncState.consecutiveFailures + 1
          const retryAfterMs = parsedHeader ?? computeBackoffDelayMs(failures, this.policy.retryPolicy, this.random())
          await this.store.releaseBatchToPending(claimed.batch.batchId, `HTTP_${response.status}`, errNow)
          const nextRetryAtMs = errNow + retryAfterMs
          await this.store.updateSyncState({
            activeBatchId: undefined,
            consecutiveFailures: failures,
            nextRetryAtMs,
            lastSyncError: `HTTP ${response.status}`,
            ...retryOriginPatch,
          })
          scheduleTelemetryRetryAlarm(nextRetryAtMs)
          return {
            status: 'failed',
            uploadedBatches,
            acceptedCount,
            duplicateCount,
            rejectedCount,
            error: `HTTP_${response.status}`,
            retryAfterMs,
          }
        }

        if (response.status === 409) {
          const errNow = this.now()
          const failures = syncState.consecutiveFailures + 1
          const retryAfterMs = computeBackoffDelayMs(failures, this.policy.retryPolicy, this.random())
          await this.store.releaseBatchToPending(claimed.batch.batchId, 'HTTP_409_CONFLICT', errNow)
          await this.store.updateSyncState({
            activeBatchId: undefined,
            consecutiveFailures: failures,
            nextRetryAtMs: errNow + retryAfterMs,
            lastSyncError: 'HTTP 409',
            ...retryOriginPatch,
          })
          return {
            status: 'failed',
            uploadedBatches,
            acceptedCount,
            duplicateCount,
            rejectedCount,
            error: 'HTTP_409',
            retryAfterMs,
          }
        }

        if (response.status === 413) {
          const errNow = this.now()
          if (claimed.events.length === 1) {
            await this.store.settleBatch(
              claimed.batch.batchId,
              { acceptedEventIds: [], duplicateEventIds: [], rejectedEvents: [{ eventId: claimed.events[0].eventId, errorCode: 'HTTP_413', reason: 'single_event_too_large', permanent: true }] },
              errNow
            )
            rejectedCount += 1
            continue
          }
          await this.store.releaseBatchToPending(claimed.batch.batchId, 'HTTP_413', errNow)
          const currentMax = this.runtimeBatchCap !== null
            ? Math.min(this.policy.maxBatchEvents, this.runtimeBatchCap)
            : this.policy.maxBatchEvents
          const reducedMax = Math.max(1, Math.floor(currentMax / 2))
          this.runtimeBatchCap = reducedMax
          await this.store.updateSyncState({
            activeBatchId: undefined,
            lastSyncError: `HTTP 413: batch reduced to ${reducedMax}`,
          })
          return {
            status: 'failed',
            uploadedBatches,
            acceptedCount,
            duplicateCount,
            rejectedCount,
            error: 'HTTP_413',
          }
        }

        if (!response.ok) {
          const errNow = this.now()
          const failures = syncState.consecutiveFailures + 1
          const retryAfterMs = computeBackoffDelayMs(failures, this.policy.retryPolicy, this.random())
          let quarantinedSpecific = false
          if (response.status === 400) {
            // Only quarantine explicitly schema-rejected events; never drop an entire batch on proxy/gateway 400 (R06).
            try {
              const maybeErr = (await response.json()) as { rejectedEvents?: Array<{ eventId?: string; reason?: string; errorCode?: string; permanent?: boolean }> }
              if (Array.isArray(maybeErr?.rejectedEvents) && maybeErr.rejectedEvents.length > 0) {
                const allowedIds = new Set(claimed.batch.eventIds)
                const validRejected = maybeErr.rejectedEvents
                  .filter(r => r && typeof r.eventId === 'string' && allowedIds.has(r.eventId) && r.permanent === true)
                  .map(r => ({
                    eventId: String(r.eventId),
                    reason: String(r.reason || 'schema_rejected'),
                    errorCode: String(r.errorCode || 'HTTP_400'),
                    permanent: true,
                  }))
                if (validRejected.length > 0) {
                  await this.store.settleBatch(
                    claimed.batch.batchId,
                    { acceptedEventIds: [], duplicateEventIds: [], rejectedEvents: validRejected },
                    errNow
                  )
                  rejectedCount += validRejected.length
                  quarantinedSpecific = true
                }
              }
            } catch {
              // Non-JSON 400 from proxy/WAF: release back to pending below
            }
          }
          if (!quarantinedSpecific) {
            await this.store.releaseBatchToPending(claimed.batch.batchId, `HTTP_${response.status}`, errNow)
          }
          const nextRetryAtMs = errNow + retryAfterMs
          await this.store.updateSyncState({
            activeBatchId: undefined,
            consecutiveFailures: failures,
            nextRetryAtMs,
            lastSyncError: `HTTP ${response.status}`,
            ...retryOriginPatch,
          })
          scheduleTelemetryRetryAlarm(nextRetryAtMs)
          return {
            status: 'failed',
            uploadedBatches,
            acceptedCount,
            duplicateCount,
            rejectedCount,
            error: `HTTP_${response.status}`,
            retryAfterMs,
          }
        }

        let rawJson: unknown
        try {
          rawJson = await response.json()
        } catch {
          const errNow = this.now()
          const failures = syncState.consecutiveFailures + 1
          const retryAfterMs = computeBackoffDelayMs(failures, this.policy.retryPolicy, this.random())
          const nextRetryAtMs = errNow + retryAfterMs
          await this.store.releaseBatchToPending(claimed.batch.batchId, 'invalid_json_response', errNow)
          await this.store.updateSyncState({
            activeBatchId: undefined,
            consecutiveFailures: failures,
            nextRetryAtMs,
            lastSyncError: 'invalid_json_response',
            ...retryOriginPatch,
          })
          scheduleTelemetryRetryAlarm(nextRetryAtMs)
          return {
            status: 'failed',
            uploadedBatches,
            acceptedCount,
            duplicateCount,
            rejectedCount,
            error: 'invalid_json_response',
            retryAfterMs,
          }
        }
        const validated = validateBatchResponse(claimed.batch.batchId, claimed.batch.eventIds, rawJson)
        if (!validated.ok) {
          const errNow = this.now()
          const failures = syncState.consecutiveFailures + 1
          const retryAfterMs = computeBackoffDelayMs(failures, this.policy.retryPolicy, this.random())
          const nextRetryAtMs = errNow + retryAfterMs
          await this.store.releaseBatchToPending(claimed.batch.batchId, validated.reason, errNow)
          await this.store.updateSyncState({
            activeBatchId: undefined,
            consecutiveFailures: failures,
            nextRetryAtMs,
            lastSyncError: validated.reason,
            ...retryOriginPatch,
          })
          scheduleTelemetryRetryAlarm(nextRetryAtMs)
          return {
            status: 'failed',
            uploadedBatches,
            acceptedCount,
            duplicateCount,
            rejectedCount,
            error: validated.reason,
            retryAfterMs,
          }
        }
        const body = validated.body as TelemetryBatchResponse & {
          serverCatalogVersion?: string
          serverCatalogDigest?: string
          catalogStatus?: string
          serverProtocolCapabilities?: string[]
        }
        const serverSupportsCatalogProtocol = Boolean(body.serverCatalogVersion || body.serverCatalogDigest)
        const serverSupportsIdentityProtocol =
          Array.isArray(body.serverProtocolCapabilities) && body.serverProtocolCapabilities.includes('identity_scope_v1')
        const identityEventIds = new Set(sanitizedEvents.filter(hasPhase125ActorFields).map(e => e.eventId))
        const identityCompatRejections: string[] = []
        const settleRejections = body.rejectedEvents.filter(r => {
          if (
            !serverSupportsIdentityProtocol &&
            r.permanent &&
            r.errorCode === 'SCHEMA_INVALID' &&
            identityEventIds.has(r.eventId)
          ) {
            identityCompatRejections.push(r.eventId)
            return false
          }
          return true
        })
        const hasLegacyPermanentWorkflowUnknown =
          !serverSupportsCatalogProtocol &&
          settleRejections.some(r => r.permanent && r.errorCode === 'WORKFLOW_UNKNOWN')
        await this.store.settleBatch(
          claimed.batch.batchId,
          {
            acceptedEventIds: body.acceptedEventIds,
            duplicateEventIds: body.duplicateEventIds,
            rejectedEvents: settleRejections.map(r =>
              !serverSupportsCatalogProtocol && r.permanent && r.errorCode === 'WORKFLOW_UNKNOWN'
                ? { ...r, recoverableCompatibility: true }
                : r,
            ),
          },
          this.now()
        )
        if (identityCompatRejections.length > 0) {
          // Keep identity-protocol-incompatible events pending (never dead-letter/quarantine them as corrupt).
          await this.store.releaseBatchToPending(claimed.batch.batchId, 'IDENTITY_SERVER_UPGRADE_REQUIRED', this.now())
          await this.store.updateSyncState({
            serverIdentityProtocol: 'unsupported',
            serverIdentityCheckedAtMs: this.now(),
            identityProtocolIncompatible: true,
            lastSyncError: 'IDENTITY_SERVER_UPGRADE_REQUIRED',
            lastSyncErrorCode: 'IDENTITY_SERVER_UPGRADE_REQUIRED',
          })
          return {
            status: 'failed',
            uploadedBatches: uploadedBatches + (body.acceptedEventIds.length + body.duplicateEventIds.length > 0 ? 1 : 0),
            acceptedCount: acceptedCount + (body.acceptedEventIds?.length ?? 0),
            duplicateCount: duplicateCount + (body.duplicateEventIds?.length ?? 0),
            rejectedCount: rejectedCount + settleRejections.length,
            error: 'IDENTITY_SERVER_UPGRADE_REQUIRED',
          }
        }
        if (serverSupportsIdentityProtocol) {
          await this.store.updateSyncState({
            serverIdentityProtocol: 'supported',
            serverIdentityCheckedAtMs: this.now(),
            identityProtocolIncompatible: false,
          })
        }
        if (serverSupportsCatalogProtocol || hasLegacyPermanentWorkflowUnknown) {
          await this.store.updateSyncState({
            catalogIdentityUnavailable: false,
            ...(body.serverCatalogVersion ? { lastServerCatalogVersion: body.serverCatalogVersion } : {}),
            ...(body.serverCatalogDigest ? { lastServerCatalogDigest: body.serverCatalogDigest } : {}),
            ...(body.catalogStatus ? { lastCatalogStatus: body.catalogStatus } : {}),
            ...(hasLegacyPermanentWorkflowUnknown
              ? { lastSyncErrorCode: 'CATALOG_SERVER_UPGRADE_REQUIRED' }
              : {}),
          })
        }
        uploadedBatches += 1
        acceptedCount += body.acceptedEventIds?.length ?? 0
        duplicateCount += body.duplicateEventIds?.length ?? 0
        rejectedCount += settleRejections.length

        const counts = await this.store.getCounts()
        this.onProgress?.({
          accepted: acceptedCount + duplicateCount,
          remaining: counts.pendingCount,
          batchIndex: uploadedBatches,
        })
      }

      const endMs = this.now()
      let finalCounts: Awaited<ReturnType<TelemetryOutboxStore['getCounts']>>
      let countsReadOk = true
      try {
        finalCounts = await this.store.getCounts()
      } catch {
        countsReadOk = false
        return {
          status: 'failed',
          uploadedBatches,
          acceptedCount,
          duplicateCount,
          rejectedCount,
          error: 'storage_read_failed',
        }
      }
      if (uploadedBatches === 0 && lastDeferredError) {
        await this.store.pruneAcknowledged(this.policy.ackRetentionMs, endMs)
        const failures = syncState.consecutiveFailures + 1
        const nextRetryAtMs = lastDeferredRetryMs !== undefined ? endMs + lastDeferredRetryMs : undefined
        await this.store.updateSyncState({
          activeBatchId: undefined,
          consecutiveFailures: failures,
          nextRetryAtMs,
          lastSyncError: lastDeferredError,
          lastSyncErrorCode: lastDeferredError,
          ...retryOriginPatch,
        })
        if (nextRetryAtMs !== undefined) {
          scheduleTelemetryRetryAlarm(nextRetryAtMs)
        }
        return {
          status: 'failed',
          uploadedBatches,
          acceptedCount,
          duplicateCount,
          rejectedCount,
          error: lastDeferredError,
          retryAfterMs: lastDeferredRetryMs,
        }
      }
      if (uploadedBatches === 0 && !captureCohortOk && trigger === 'scheduled' && win.inWindow) {
        return {
          status: 'failed',
          uploadedBatches: 0,
          acceptedCount: 0,
          duplicateCount: 0,
          rejectedCount: 0,
          error: 'storage_read_failed',
        }
      }
      // Compute fixed-cohort summary BEFORE pruneAcknowledged() so ackRetentionMs=0 cannot drop freshly ACKed cohort rows.
      const baseFullyDrained = finalCounts.pendingCount === 0 && finalCounts.inFlightCount === 0 && !lastDeferredError
      const cohortSummary =
        typeof (this.store as { getCohortSummary?: unknown }).getCohortSummary === 'function'
          ? await this.store.getCohortSummary(cohortWatermark)
          : {
              highWaterSeq: cohortWatermark.highWaterSeq,
              targetCount: cohortWatermark.targetCount,
              ackedCount: acceptedCount + duplicateCount,
              pendingCount: finalCounts.pendingCount,
              inFlightCount: finalCounts.inFlightCount,
              quarantinedCount: finalCounts.quarantinedCount,
              deadLetterCount: 0,
              missingCount: 0,
              cohortDrained: baseFullyDrained,
            }
      const fullyDrained = baseFullyDrained && cohortSummary.cohortDrained
      await this.store.pruneAcknowledged(this.policy.ackRetentionMs, endMs)
      const needMoreInWindow =
        trigger !== 'manual' && win.inWindow && !cohortSummary.cohortDrained && uploadedBatches > 0 && finalCounts.pendingCount > 0 && !lastDeferredError
      await this.store.updateSyncState({
        activeBatchId: undefined,
        consecutiveFailures: 0,
        nextRetryAtMs: undefined,
        lastSuccessfulSyncAtMs: uploadedBatches > 0 ? endMs : syncState.lastSuccessfulSyncAtMs,
        lastSyncError: lastDeferredError,
        lastAppliedPolicyRevision: sessionPolicySnapshot.policyRevision,
        ...(lastDeferredError ? { lastSyncErrorCode: lastDeferredError } : {}),
        ...(fullyDrained ? { lastSyncedWindowKey: win.dateKey, missedWindowDetected: false } : { missedWindowDetected: true }),
        ...(needMoreInWindow && resolvedRootTrigger !== 'unknown'
          ? { pendingRetryRootTrigger: resolvedRootTrigger, pendingRetryParentSessionId: syncSessionId }
          : { pendingRetryRootTrigger: undefined, pendingRetryParentSessionId: undefined }),
      })

      // Emit lightweight idempotent post-ACK sync session receipt AFTER settleBatch() commits to IndexedDB.
      // For scheduled empty checks, strictly require in-window, clean storage reads, zero pending/inFlight/quarantined,
      // rollback switch enabled, and idempotent per-(installation, windowDate, bounds, timezone, policyRevision).
      const queueState: TelemetrySyncSessionReceipt['queueState'] = fullyDrained
        ? 'drained'
        : cohortSummary.cohortDrained
          ? 'cohort_drained'
          : 'backlog_remaining'
      const latestStateAfterFlush = await this.store.getSyncState().catch(() => syncState)
      const pendingReceiptsNow = Array.isArray(latestStateAfterFlush.pendingSyncReceipts)
        ? latestStateAfterFlush.pendingSyncReceipts
        : []
      const shouldEmitBusinessReceipt = uploadedBatches > 0 || cohortSummary.targetCount > 0
      const resolvedInstallationId =
        sessionInstallationId ??
        (await this.store.getOrCreateInstallation().catch(() => null))?.installationId ??
        ''
      const emptyCheckKey = resolvedInstallationId
        ? `${resolvedInstallationId}|${win.dateKey}|${sessionPolicySnapshot.windowStart}-${sessionPolicySnapshot.windowEnd}|${sessionPolicySnapshot.timezone}|rev:${sessionPolicySnapshot.policyRevision}`
        : ''
      const alreadyRecordedEmptyCheck = Boolean(
        emptyCheckKey &&
          (latestStateAfterFlush.lastEmptyCheckKey === emptyCheckKey ||
            pendingReceiptsNow.some(p => p.emptyCheckKey === emptyCheckKey))
      )
      const shouldEmitScheduledEmptyCheck =
        this.enableSessionReceipt &&
        this.policy.enableEmptyCheckReceipt !== false &&
        trigger === 'scheduled' &&
        win.inWindow &&
        resolvedRootTrigger === 'scheduled' &&
        uploadedBatches === 0 &&
        cohortSummary.targetCount === 0 &&
        finalCounts.pendingCount === 0 &&
        finalCounts.inFlightCount === 0 &&
        finalCounts.quarantinedCount === 0 &&
        !lastDeferredError &&
        captureCohortOk &&
        countsReadOk &&
        Boolean(emptyCheckKey) &&
        !alreadyRecordedEmptyCheck
      if (this.enableSessionReceipt && resolvedInstallationId && (shouldEmitBusinessReceipt || shouldEmitScheduledEmptyCheck)) {
        await this.postSyncSessionReceipt(
          {
            syncSessionId,
            installationId: resolvedInstallationId,
            policyId: sessionPolicySnapshot.policyId,
            policyRevision: sessionPolicySnapshot.policyRevision,
            trigger: trigger === 'retry' ? 'retry' : trigger === 'manual' ? 'manual' : trigger === 'catchup' ? 'catchup' : 'scheduled',
            rootTrigger: resolvedRootTrigger,
            ...(parentSyncSessionId ? { parentSyncSessionId } : {}),
            ...(retryOfSessionId ? { retryOfSessionId } : {}),
            windowDate: win.dateKey,
            windowStart: sessionPolicySnapshot.windowStart,
            windowEnd: sessionPolicySnapshot.windowEnd,
            windowTimezone: sessionPolicySnapshot.timezone,
            startedAt: startedAtIso,
            completedAt: new Date(endMs).toISOString(),
            cohortHighWaterSeq: cohortSummary.highWaterSeq,
            cohortTargetCount: cohortSummary.targetCount,
            cohortAckedCount: cohortSummary.ackedCount,
            cohortPendingCount: cohortSummary.pendingCount,
            cohortQuarantinedCount: cohortSummary.quarantinedCount,
            claimedCount: claimedTotal,
            acceptedCount,
            duplicateCount,
            permanentlyRejectedCount: rejectedCount,
            retryableRejectedCount: 0,
            pendingCount: finalCounts.pendingCount,
            inFlightCount: finalCounts.inFlightCount,
            quarantinedCount: finalCounts.quarantinedCount,
            deadLetterCount: cohortSummary.deadLetterCount,
            locallyAcknowledgedCount: finalCounts.acknowledgedCount,
            queueSnapshotStage: 'after_ack_commit',
            queueSnapshotAt: new Date(endMs).toISOString(),
            queueState,
            result: uploadedBatches > 0 ? 'synced' : 'empty',
            ...(lastDeferredError ? { errorCode: lastDeferredError } : {}),
          },
          shouldEmitScheduledEmptyCheck ? emptyCheckKey : undefined
        )
      }

      // Bounded in-window continuation: if batches succeeded and pending backlog remains inside the lunch window,
      // schedule a single conservative retry alarm (>= 60s later) without tight looping or leaving the window.
      if (needMoreInWindow) {
        const contMs = endMs + 60_000
        if (isWithinSyncWindow(contMs, this.policy).inWindow) {
          scheduleTelemetryRetryAlarm(contMs)
        }
      }

      return {
        status: uploadedBatches > 0 ? 'synced' : 'empty',
        uploadedBatches,
        acceptedCount,
        duplicateCount,
        rejectedCount,
        syncSessionId,
        rootTrigger: resolvedRootTrigger,
        cohortDrained: cohortSummary.cohortDrained,
        queueSnapshot: {
          pendingCount: finalCounts.pendingCount,
          inFlightCount: finalCounts.inFlightCount,
          quarantinedCount: finalCounts.quarantinedCount,
          acknowledgedCount: finalCounts.acknowledgedCount,
        },
        ...(lastDeferredError ? { error: lastDeferredError } : {}),
      }
    } finally {
      this.inProgress = false
      await this.store.updateSyncState({ activeBatchId: undefined }).catch(() => undefined)
    }
  }
}

export const TELEMETRY_SYNC_ALARM = 'patmail.telemetry.sync'
export const TELEMETRY_RETRY_ALARM = 'patmail.telemetry.retry'

export function scheduleTelemetryRetryAlarm(whenMs: number, alarmsApi?: typeof chrome.alarms): void {
  const api = alarmsApi ?? (typeof chrome !== 'undefined' ? chrome.alarms : undefined)
  if (!api || !Number.isFinite(whenMs) || whenMs <= 0) return
  const createSafe = () => {
    try {
      const maybe = api.create(TELEMETRY_RETRY_ALARM, { when: whenMs })
      void Promise.resolve(maybe).catch(() => undefined)
    } catch {
      // Ignore on restricted environments
    }
  }
  if (typeof api.get === 'function') {
    try {
      const maybeExisting = api.get(TELEMETRY_RETRY_ALARM)
      void Promise.resolve(maybeExisting)
        .then(existing => {
          const scheduled = existing?.scheduledTime
          if (typeof scheduled === 'number' && scheduled > Date.now() && scheduled <= whenMs) {
            return
          }
          createSafe()
        })
        .catch(() => createSafe())
      return
    } catch {
      // Fall through to direct create
    }
  }
  createSafe()
}

export function ensureTelemetrySyncAlarm(alarmsApi?: typeof chrome.alarms): void {
  if (!alarmsApi) return
  try {
    const maybe = alarmsApi.create(TELEMETRY_SYNC_ALARM, { periodInMinutes: 15 })
    void Promise.resolve(maybe).catch(() => undefined)
  } catch {
    // Ignore on restricted environments
  }
}

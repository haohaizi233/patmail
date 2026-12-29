import {
  resolveEventCatalogBinding,
  type EventCatalogBinding,
  type EventCatalogRef,
  type TelemetryActorInfo,
  type TelemetryEventInput,
} from '../contracts/events'

export type DownloadReceiptState =
  | 'created'
  | 'generated'
  | 'download_started'
  | 'download_completed'
  | 'download_interrupted'
  | 'cancelled'
  | 'failed'
  | 'confirmation_timeout'

export interface PendingDownloadReceipt {
  readonly operationId: string
  readonly runId: string
  readonly traceId: string
  readonly workflowId: string
  readonly metricId: string
  readonly businessUnit: string
  readonly measurementVersion: number
  readonly catalogRef?: EventCatalogRef
  readonly catalogBinding?: EventCatalogBinding
  readonly actor?: TelemetryActorInfo
  readonly downloadId: number
  readonly state: DownloadReceiptState
  readonly createdAtMs: number
  readonly updatedAtMs: number
}

export const PENDING_RECEIPTS_STORAGE_KEY = 'patmail_telemetry_pending_receipts_v1'
export const TELEMETRY_RECEIPT_CHECK_ALARM = 'patmail-telemetry-receipt-check'

const PRE_CONFIRMATION_STATES: ReadonlySet<DownloadReceiptState> = new Set(['created', 'generated', 'download_started'])

const VALID_TRANSITIONS: Readonly<Record<DownloadReceiptState, ReadonlySet<DownloadReceiptState>>> = {
  created: new Set(['generated', 'download_started', 'download_completed', 'download_interrupted', 'cancelled', 'failed', 'confirmation_timeout']),
  generated: new Set(['download_started', 'download_completed', 'download_interrupted', 'cancelled', 'failed', 'confirmation_timeout']),
  download_started: new Set(['download_completed', 'download_interrupted', 'cancelled', 'failed', 'confirmation_timeout']),
  confirmation_timeout: new Set(['download_completed', 'download_interrupted', 'failed']),
  download_completed: new Set(),
  download_interrupted: new Set(),
  cancelled: new Set(),
  failed: new Set(),
}

export function canTransitionReceipt(from: DownloadReceiptState, to: DownloadReceiptState): boolean {
  return VALID_TRANSITIONS[from]?.has(to) ?? false
}

export interface DownloadReceiptCoordinatorOptions {
  emit: (event: TelemetryEventInput) => void
  now?: () => number
  storageGet?: (key: string) => Promise<Record<string, unknown>>
  storageSet?: (items: Record<string, unknown>) => Promise<void>
  searchDownloads?: (query: { id?: number }) => Promise<Array<{ id: number; state?: string; error?: string }>>
  onScheduleCheck?: (nextCheckAtMs: number | null) => void
  timeoutMs?: number
  lateReceiptWindowMs?: number
  seenTtlMs?: number
  maxPending?: number
  maxSeen?: number
}

/**
 * Tracks pending download receipts with:
 * - Explicit state machine transitions across created / generated / download_started / confirmation_timeout
 * - TTL-bounded deduplication map (prevents unbounded memory growth while protecting against duplicate callbacks)
 * - Late receipt reconciliation (emits compensating business.item.* events referencing original operationId/runId)
 * - Alarm-driven timeout scheduling (`TELEMETRY_RECEIPT_CHECK_ALARM`) without forcing SW keepalive intervals
 * - Service Worker restart recovery via existing chrome.downloads.search (NO extra permissions)
 */
export class DownloadReceiptCoordinator {
  private readonly emit: (event: TelemetryEventInput) => void
  private readonly now: () => number
  private readonly storageGet?: DownloadReceiptCoordinatorOptions['storageGet']
  private readonly storageSet?: DownloadReceiptCoordinatorOptions['storageSet']
  private readonly searchDownloads?: DownloadReceiptCoordinatorOptions['searchDownloads']
  private readonly onScheduleCheck?: DownloadReceiptCoordinatorOptions['onScheduleCheck']
  private readonly timeoutMs: number
  private readonly lateReceiptWindowMs: number
  private readonly seenTtlMs: number
  private readonly maxPending: number
  private readonly maxSeen: number

  private readonly pending = new Map<string, PendingDownloadReceipt>()
  private readonly seenReceipts = new Map<string, number>()

  constructor(options: DownloadReceiptCoordinatorOptions) {
    this.emit = options.emit
    this.now = options.now ?? (() => Date.now())
    this.storageGet = options.storageGet
    this.storageSet = options.storageSet
    this.searchDownloads = options.searchDownloads
    this.onScheduleCheck = options.onScheduleCheck
    this.timeoutMs = options.timeoutMs ?? 5 * 60 * 1000
    this.lateReceiptWindowMs = options.lateReceiptWindowMs ?? 24 * 60 * 60 * 1000
    this.seenTtlMs = options.seenTtlMs ?? 24 * 60 * 60 * 1000
    this.maxPending = options.maxPending ?? 500
    this.maxSeen = options.maxSeen ?? 2000
  }

  private receiptKey(operationId: string, state: DownloadReceiptState): string {
    return `${operationId}::${state}`
  }

  private pruneBounded(nowMs: number): void {
    for (const [k, ts] of this.seenReceipts) {
      if (nowMs - ts >= this.seenTtlMs) {
        this.seenReceipts.delete(k)
      }
    }
    while (this.seenReceipts.size > this.maxSeen) {
      const oldest = this.seenReceipts.keys().next().value
      if (oldest === undefined) break
      this.seenReceipts.delete(oldest)
    }
    for (const [opId, item] of this.pending) {
      if (item.state === 'confirmation_timeout' && nowMs - item.updatedAtMs >= this.lateReceiptWindowMs) {
        this.pending.delete(opId)
      }
    }
    while (this.pending.size > this.maxPending) {
      const oldest = this.pending.keys().next().value
      if (oldest === undefined) break
      this.pending.delete(oldest)
    }
  }

  getNextCheckAtMs(): number | null {
    let earliest: number | null = null
    for (const item of this.pending.values()) {
      if (PRE_CONFIRMATION_STATES.has(item.state)) {
        const due = item.createdAtMs + this.timeoutMs
        if (earliest === null || due < earliest) {
          earliest = due
        }
      }
    }
    return earliest
  }

  private syncSchedule(): void {
    if (!this.onScheduleCheck) return
    try {
      this.onScheduleCheck(this.getNextCheckAtMs())
    } catch {
      // Never break business execution if alarm scheduling fails.
    }
  }

  private async persist(): Promise<void> {
    if (!this.storageSet) return
    try {
      await this.storageSet({ [PENDING_RECEIPTS_STORAGE_KEY]: [...this.pending.values()] })
    } catch {
      // Never break business execution if receipt cache cannot persist.
    }
  }

  async hydrate(): Promise<number> {
    if (!this.storageGet) return 0
    try {
      const nowMs = this.now()
      const data = await this.storageGet(PENDING_RECEIPTS_STORAGE_KEY)
      const list = data?.[PENDING_RECEIPTS_STORAGE_KEY]
      if (!Array.isArray(list)) return 0
      let loaded = 0
      for (const raw of list) {
        if (raw && typeof raw === 'object' && typeof (raw as PendingDownloadReceipt).operationId === 'string') {
          const item = raw as PendingDownloadReceipt
          this.pending.set(item.operationId, item)
          this.seenReceipts.set(this.receiptKey(item.operationId, item.state), item.updatedAtMs || nowMs)
          loaded += 1
        }
      }
      this.pruneBounded(nowMs)
      this.syncSchedule()
      return loaded
    } catch {
      return 0
    }
  }

  async registerPending(
    receipt: Omit<PendingDownloadReceipt, 'createdAtMs' | 'updatedAtMs' | 'state'> & { state?: DownloadReceiptState },
  ): Promise<PendingDownloadReceipt> {
    const nowMs = this.now()
    const record: PendingDownloadReceipt = {
      ...receipt,
      state: receipt.state ?? 'download_started',
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    }
    this.pending.set(record.operationId, record)
    this.seenReceipts.set(this.receiptKey(record.operationId, record.state), nowMs)
    this.pruneBounded(nowMs)
    await this.persist()
    this.syncSchedule()
    return record
  }

  async applyReceipt(
    operationId: string,
    nextState: DownloadReceiptState,
    errorCode?: string,
  ): Promise<'applied' | 'duplicate' | 'ignored' | 'missing'> {
    const nowMs = this.now()
    this.pruneBounded(nowMs)
    const key = this.receiptKey(operationId, nextState)
    if (this.seenReceipts.has(key)) return 'duplicate'

    const existing = this.pending.get(operationId)
    if (!existing) return 'missing'
    if (!canTransitionReceipt(existing.state, nextState)) return 'ignored'

    const updated: PendingDownloadReceipt = {
      ...existing,
      state: nextState,
      updatedAtMs: nowMs,
    }

    // R902: Always inherit original catalogBinding captured at receipt registration time.
    const inheritedBinding = resolveEventCatalogBinding(existing.catalogBinding, existing.catalogRef)
    // Emit BEFORE deleting pending state so a synchronous emit failure preserves recoverability (R605.5).
    if (nextState === 'download_completed') {
      this.emit({
        eventType: 'business.item.verified',
        eventClass: 'audit',
        severity: 'info',
        source: 'background',
        catalogBinding: inheritedBinding,
        ...(existing.actor ? { actor: { ...existing.actor } } : {}),
        workflow: {
          workflowId: existing.workflowId,
          runId: existing.runId,
        },
        trace: { traceId: existing.traceId },
        outcome: { status: 'success', certainty: 'confirmed' },
        metrics: { itemCount: 1 },
        attributes: {
          businessUnit: existing.businessUnit,
          metricId: existing.metricId,
          measurementVersion: existing.measurementVersion,
          operationId: existing.operationId,
          confirmationId: `dl_${existing.downloadId}`,
          reason: existing.state === 'confirmation_timeout' ? 'late_download_receipt' : 'download_completed',
        },
      })
      this.seenReceipts.set(key, nowMs)
      this.pending.delete(operationId)
    } else if (nextState === 'download_interrupted' || nextState === 'failed') {
      this.emit({
        eventType: 'business.item.failed',
        eventClass: 'audit',
        severity: 'warning',
        source: 'background',
        catalogBinding: inheritedBinding,
        ...(existing.actor ? { actor: { ...existing.actor } } : {}),
        workflow: {
          workflowId: existing.workflowId,
          runId: existing.runId,
        },
        trace: { traceId: existing.traceId },
        outcome: {
          status: 'failed',
          certainty: 'confirmed',
          ...(errorCode ? { errorCode } : {}),
        },
        metrics: { itemCount: 1 },
        attributes: {
          businessUnit: existing.businessUnit,
          metricId: existing.metricId,
          measurementVersion: existing.measurementVersion,
          operationId: existing.operationId,
          confirmationId: `dl_${existing.downloadId}`,
          reason: nextState,
        },
      })
      this.seenReceipts.set(key, nowMs)
      this.pending.delete(operationId)
    } else if (nextState === 'confirmation_timeout') {
      this.emit({
        eventType: 'business.item.unknown',
        eventClass: 'audit',
        severity: 'warning',
        source: 'background',
        catalogBinding: inheritedBinding,
        ...(existing.actor ? { actor: { ...existing.actor } } : {}),
        workflow: {
          workflowId: existing.workflowId,
          runId: existing.runId,
        },
        trace: { traceId: existing.traceId },
        outcome: { status: 'unknown', certainty: 'unconfirmed' },
        metrics: { itemCount: 1 },
        attributes: {
          businessUnit: existing.businessUnit,
          metricId: existing.metricId,
          measurementVersion: existing.measurementVersion,
          operationId: existing.operationId,
          confirmationId: `dl_${existing.downloadId}`,
          reason: 'confirmation_timeout',
        },
      })
      this.seenReceipts.set(key, nowMs)
      this.pending.set(operationId, updated)
    } else if (nextState === 'cancelled') {
      this.seenReceipts.set(key, nowMs)
      this.pending.delete(operationId)
    } else {
      this.seenReceipts.set(key, nowMs)
      this.pending.set(operationId, updated)
    }

    await this.persist()
    this.syncSchedule()
    return 'applied'
  }

  async reconcilePending(): Promise<{ completed: number; failed: number; timedOut: number }> {
    let completed = 0
    let failed = 0
    let timedOut = 0
    const nowMs = this.now()
    this.pruneBounded(nowMs)
    for (const item of [...this.pending.values()]) {
      if (this.searchDownloads) {
        try {
          const hits = await this.searchDownloads({ id: item.downloadId })
          const hit = hits[0]
          if (hit?.state === 'complete') {
            const res = await this.applyReceipt(item.operationId, 'download_completed')
            if (res === 'applied') completed += 1
            continue
          }
          if (hit?.state === 'interrupted') {
            const res = await this.applyReceipt(item.operationId, 'download_interrupted', hit.error || 'DOWNLOAD_INTERRUPTED')
            if (res === 'applied') failed += 1
            continue
          }
        } catch {
          // Ignore transient query errors; check timeout below.
        }
      }
      if (PRE_CONFIRMATION_STATES.has(item.state) && nowMs - item.createdAtMs >= this.timeoutMs) {
        const res = await this.applyReceipt(item.operationId, 'confirmation_timeout')
        if (res === 'applied') timedOut += 1
      }
    }
    this.syncSchedule()
    return { completed, failed, timedOut }
  }

  getPendingCount(): number {
    return this.pending.size
  }

  getSeenCount(): number {
    return this.seenReceipts.size
  }

  getPending(operationId: string): PendingDownloadReceipt | undefined {
    return this.pending.get(operationId)
  }

  async applyByDownloadId(
    downloadId: number,
    nextState: DownloadReceiptState,
    errorCode?: string,
  ): Promise<'applied' | 'duplicate' | 'ignored' | 'missing'> {
    for (const item of this.pending.values()) {
      if (item.downloadId === downloadId) {
        return this.applyReceipt(item.operationId, nextState, errorCode)
      }
    }
    return 'missing'
  }
}

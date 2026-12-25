import type { TelemetryEventInput } from '../contracts/events'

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
  readonly downloadId: number
  readonly state: DownloadReceiptState
  readonly createdAtMs: number
  readonly updatedAtMs: number
}

export const PENDING_RECEIPTS_STORAGE_KEY = 'patmail_telemetry_pending_receipts_v1'

const VALID_TRANSITIONS: Readonly<Record<DownloadReceiptState, ReadonlySet<DownloadReceiptState>>> = {
  created: new Set(['generated', 'download_started', 'download_completed', 'download_interrupted', 'cancelled', 'failed']),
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
  timeoutMs?: number
}

/**
 * Tracks pending download receipts with:
 * - Explicit state machine transitions
 * - Deduplication of duplicate receipts per (operationId, state)
 * - Late receipt reconciliation (emits compensating business.item.* events referencing original operationId/runId)
 * - Service Worker restart recovery via existing chrome.downloads.search (NO extra permissions)
 */
export class DownloadReceiptCoordinator {
  private readonly emit: (event: TelemetryEventInput) => void
  private readonly now: () => number
  private readonly storageGet?: DownloadReceiptCoordinatorOptions['storageGet']
  private readonly storageSet?: DownloadReceiptCoordinatorOptions['storageSet']
  private readonly searchDownloads?: DownloadReceiptCoordinatorOptions['searchDownloads']
  private readonly timeoutMs: number

  private readonly pending = new Map<string, PendingDownloadReceipt>()
  private readonly seenReceipts = new Set<string>()

  constructor(options: DownloadReceiptCoordinatorOptions) {
    this.emit = options.emit
    this.now = options.now ?? (() => Date.now())
    this.storageGet = options.storageGet
    this.storageSet = options.storageSet
    this.searchDownloads = options.searchDownloads
    this.timeoutMs = options.timeoutMs ?? 5 * 60 * 1000
  }

  private receiptKey(operationId: string, state: DownloadReceiptState): string {
    return `${operationId}::${state}`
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
      const data = await this.storageGet(PENDING_RECEIPTS_STORAGE_KEY)
      const list = data?.[PENDING_RECEIPTS_STORAGE_KEY]
      if (!Array.isArray(list)) return 0
      let loaded = 0
      for (const raw of list) {
        if (raw && typeof raw === 'object' && typeof (raw as PendingDownloadReceipt).operationId === 'string') {
          const item = raw as PendingDownloadReceipt
          this.pending.set(item.operationId, item)
          this.seenReceipts.add(this.receiptKey(item.operationId, item.state))
          loaded += 1
        }
      }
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
    this.seenReceipts.add(this.receiptKey(record.operationId, record.state))
    await this.persist()
    return record
  }

  async applyReceipt(
    operationId: string,
    nextState: DownloadReceiptState,
    errorCode?: string,
  ): Promise<'applied' | 'duplicate' | 'ignored' | 'missing'> {
    const key = this.receiptKey(operationId, nextState)
    if (this.seenReceipts.has(key)) return 'duplicate'

    const existing = this.pending.get(operationId)
    if (!existing) return 'missing'
    if (!canTransitionReceipt(existing.state, nextState)) return 'ignored'

    const updated: PendingDownloadReceipt = {
      ...existing,
      state: nextState,
      updatedAtMs: this.now(),
    }
    this.seenReceipts.add(key)

    if (nextState === 'download_completed') {
      this.pending.delete(operationId)
      this.emit({
        eventType: 'business.item.verified',
        eventClass: 'audit',
        severity: 'info',
        source: 'background',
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
    } else if (nextState === 'download_interrupted' || nextState === 'failed') {
      this.pending.delete(operationId)
      this.emit({
        eventType: 'business.item.failed',
        eventClass: 'audit',
        severity: 'warning',
        source: 'background',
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
    } else if (nextState === 'confirmation_timeout') {
      this.pending.set(operationId, updated)
      this.emit({
        eventType: 'business.item.unknown',
        eventClass: 'audit',
        severity: 'warning',
        source: 'background',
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
    } else if (nextState === 'cancelled') {
      this.pending.delete(operationId)
    } else {
      this.pending.set(operationId, updated)
    }

    await this.persist()
    return 'applied'
  }

  async reconcilePending(): Promise<{ completed: number; failed: number; timedOut: number }> {
    let completed = 0
    let failed = 0
    let timedOut = 0
    const nowMs = this.now()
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
      if (item.state === 'download_started' && nowMs - item.createdAtMs >= this.timeoutMs) {
        const res = await this.applyReceipt(item.operationId, 'confirmation_timeout')
        if (res === 'applied') timedOut += 1
      }
    }
    return { completed, failed, timedOut }
  }

  getPendingCount(): number {
    return this.pending.size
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

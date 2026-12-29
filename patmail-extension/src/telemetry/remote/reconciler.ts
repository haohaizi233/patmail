/**
 * W5 Retained-period reconciler & targeted backfill runner.
 * Scans locally retained events page-by-page without bulk-resetting acknowledged records,
 * probes server classification, and backfills ONLY server-proven recoverable missing eventIds.
 */

import type { TelemetryOutboxStore } from '../persistence/indexed-db'
import type { TelemetrySyncScheduler } from '../sync/scheduler'
import type { ClaimedRemoteCommand } from './contracts'

export interface RetainedReconcileSummary {
  requestedRange: { occurredFrom?: string | null; occurredTo?: string | null; workflowIds: string[] }
  verifiableRange: { oldestRetainedAt: string | null; ackRetentionMs: number }
  scannedCount: number
  existingCount: number
  missingRecoverableCount: number
  backfilledAcceptedCount: number
  backfilledDuplicateCount: number
  contentConflictCount: number
  archivedCount: number
  prunedByPolicyCount: number
  evidenceInsufficientCount: number
  limitedRetentionNotice: boolean
  status: 'succeeded' | 'empty' | 'partial' | 'cancelled' | 'paused_busy' | 'failed'
  errorCode?: string
}

export interface ReconcileRetainedOptions {
  command: ClaimedRemoteCommand
  store: TelemetryOutboxStore
  scheduler: TelemetrySyncScheduler
  serverBaseUrl: string
  getAuthToken: () => Promise<string | null>
  ackRetentionMs: number
  fetchImpl?: typeof fetch
  shouldContinue: () => boolean | Promise<boolean>
  pageSize?: number
}

export async function runRetainedReconciliation(options: ReconcileRetainedOptions): Promise<RetainedReconcileSummary> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis)
  const pageSize = Math.max(1, Math.min(options.pageSize ?? 200, 500))
  const baseUrl = options.serverBaseUrl.replace(/\/+$/, '')
  const syncSessionId = `rec_${options.command.commandId}_${Date.now()}`

  let afterSequence = 0
  let pageIndex = 0
  let oldestRetainedAtMs: number | undefined
  let scannedCount = 0
  let existingCount = 0
  let missingRecoverableCount = 0
  let backfilledAcceptedCount = 0
  let backfilledDuplicateCount = 0
  let contentConflictCount = 0
  let archivedCount = 0
  let prunedByPolicyCount = 0
  let evidenceInsufficientCount = 0
  let stopStatus: RetainedReconcileSummary['status'] | null = null
  let errorCode: string | undefined

  while (true) {
    const canGo = await Promise.resolve(options.shouldContinue()).catch(() => false)
    if (!canGo) {
      stopStatus = 'paused_busy'
      break
    }
    const page = await options.store.scanRetainedEventRefsPage({
      filter: options.command.filter,
      afterSequence,
      pageSize,
    })
    if (page.oldestRetainedAtMs !== undefined && (oldestRetainedAtMs === undefined || page.oldestRetainedAtMs < oldestRetainedAtMs)) {
      oldestRetainedAtMs = page.oldestRetainedAtMs
    }
    if (page.refs.length === 0) {
      break
    }
    scannedCount += page.refs.length
    afterSequence = page.nextAfterSequence

    const token = await options.getAuthToken().catch(() => null)
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (token) headers.Authorization = `Bearer ${token}`
    const resp = await fetchImpl(`${baseUrl}/api/v1/telemetry/sync-commands/${encodeURIComponent(options.command.commandId)}/reconcile`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        leaseGeneration: options.command.leaseGeneration,
        pageIndex,
        eventRefs: page.refs,
        ackRetentionMs: options.ackRetentionMs,
      }),
    })
    if (!resp.ok) {
      stopStatus = 'failed'
      errorCode = `HTTP_${resp.status}`
      break
    }
    const body = (await resp.json()) as {
      counts?: Record<string, number>
      recoverableMissingEventIds?: string[]
      cancelRequested?: boolean
      expired?: boolean
    }
    const c = body.counts ?? {}
    existingCount += Number(c.existing ?? 0)
    missingRecoverableCount += Number(c.missingRecoverable ?? 0)
    contentConflictCount += Number(c.contentConflict ?? 0)
    archivedCount += Number(c.archived ?? 0)
    prunedByPolicyCount += Number(c.prunedByPolicy ?? 0)
    evidenceInsufficientCount += Number(c.evidenceInsufficient ?? 0)

    const recoverableIds = Array.isArray(body.recoverableMissingEventIds) ? body.recoverableMissingEventIds : []
    if (recoverableIds.length > 0) {
      const repairRes = await options.scheduler.sendExplicitRepairBatch({
        commandId: options.command.commandId,
        leaseGeneration: options.command.leaseGeneration,
        syncSessionId,
        eventIds: recoverableIds,
      })
      backfilledAcceptedCount += repairRes.accepted
      backfilledDuplicateCount += repairRes.duplicate
      if (!repairRes.ok) {
        stopStatus = 'partial'
        errorCode = repairRes.errorCode
        break
      }
    }

    if (body.cancelRequested || body.expired) {
      stopStatus = 'cancelled'
      errorCode = body.expired ? 'command_expired' : 'admin_cancelled'
      break
    }
    pageIndex += 1
    if (page.done) break
  }

  const limitedRetentionNotice = options.ackRetentionMs <= 0
  let status: RetainedReconcileSummary['status']
  if (stopStatus) {
    status = stopStatus
  } else if (scannedCount === 0) {
    status = limitedRetentionNotice ? 'partial' : 'empty'
    if (limitedRetentionNotice) errorCode = 'ack_retention_zero_limited_scope'
  } else if (contentConflictCount > 0 || evidenceInsufficientCount > 0) {
    status = 'partial'
  } else {
    status = 'succeeded'
  }

  return {
    requestedRange: {
      occurredFrom: options.command.filter.occurredFrom ?? null,
      occurredTo: options.command.filter.occurredTo ?? null,
      workflowIds: options.command.filter.workflowIds ?? [],
    },
    verifiableRange: {
      oldestRetainedAt: oldestRetainedAtMs !== undefined ? new Date(oldestRetainedAtMs).toISOString() : null,
      ackRetentionMs: options.ackRetentionMs,
    },
    scannedCount,
    existingCount,
    missingRecoverableCount,
    backfilledAcceptedCount,
    backfilledDuplicateCount,
    contentConflictCount,
    archivedCount,
    prunedByPolicyCount,
    evidenceInsufficientCount,
    limitedRetentionNotice,
    status,
    ...(errorCode ? { errorCode } : {}),
  }
}

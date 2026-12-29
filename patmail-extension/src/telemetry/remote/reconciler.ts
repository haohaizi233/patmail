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
  /** Initial missing recoverable count found by server classification (kept for backwards compatibility). */
  missingRecoverableCount: number
  initialMissingCount: number
  recoveredCount: number
  remainingMissingCount: number
  unrecoverableCount: number
  backfilledAcceptedCount: number
  backfilledDuplicateCount: number
  contentConflictCount: number
  archivedCount: number
  prunedByPolicyCount: number
  previouslyRejectedCount: number
  incompatibleVersionCount: number
  evidenceInsufficientCount: number
  outOfFilterCount: number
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

const CANCEL_STOP_CODES = new Set(['COMMAND_CANCELLED', 'COMMAND_EXPIRED', 'REMOTE_SYNC_POLICY_DISABLED'])

async function parseErrorCode(resp: Response): Promise<string> {
  try {
    const body = (await resp.json()) as { detail?: { errorCode?: string } | string; errorCode?: string }
    if (body && typeof body.detail === 'object' && body.detail?.errorCode) {
      return String(body.detail.errorCode)
    }
    if (typeof body?.errorCode === 'string' && body.errorCode) {
      return body.errorCode
    }
  } catch {
    // fallback to HTTP status
  }
  return `HTTP_${resp.status}`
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
  let initialMissingCount = 0
  let backfilledAcceptedCount = 0
  let backfilledDuplicateCount = 0
  let contentConflictCount = 0
  let archivedCount = 0
  let prunedByPolicyCount = 0
  let previouslyRejectedCount = 0
  let incompatibleVersionCount = 0
  let evidenceInsufficientCount = 0
  let outOfFilterCount = 0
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
    const syncStateRec = await options.store.getSyncState().catch(() => null)
    const isLegacyCmd = !options.command.filter.identityScope
    const stripIdentityFields = isLegacyCmd && syncStateRec?.serverIdentityProtocol === 'unsupported'
    const serializeRefs = (strip: boolean) =>
      strip
        ? page.refs.map(({ subjectRef: _s, bindingVersion: _b, departmentObservationRef: _d, ...rest }) => rest)
        : page.refs
    let resp = await fetchImpl(`${baseUrl}/api/v1/telemetry/sync-commands/${encodeURIComponent(options.command.commandId)}/reconcile`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        leaseGeneration: options.command.leaseGeneration,
        pageIndex,
        eventRefs: serializeRefs(stripIdentityFields),
        ackRetentionMs: options.ackRetentionMs,
      }),
    })
    if (resp.status === 422 && isLegacyCmd && !stripIdentityFields) {
      await options.store
        .updateSyncState({
          serverIdentityProtocol: 'unsupported',
          serverIdentityCheckedAtMs: Date.now(),
          identityProtocolIncompatible: true,
        })
        .catch(() => undefined)
      resp = await fetchImpl(`${baseUrl}/api/v1/telemetry/sync-commands/${encodeURIComponent(options.command.commandId)}/reconcile`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          leaseGeneration: options.command.leaseGeneration,
          pageIndex,
          eventRefs: serializeRefs(true),
          ackRetentionMs: options.ackRetentionMs,
        }),
      })
    }
    if (!resp.ok) {
      const code = await parseErrorCode(resp)
      stopStatus = resp.status === 409 && CANCEL_STOP_CODES.has(code) ? 'cancelled' : 'failed'
      errorCode = code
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
    initialMissingCount += Number(c.missingRecoverable ?? 0)
    contentConflictCount += Number(c.contentConflict ?? 0)
    archivedCount += Number(c.archived ?? 0)
    prunedByPolicyCount += Number(c.prunedByPolicy ?? 0)
    previouslyRejectedCount += Number(c.previouslyRejected ?? 0)
    incompatibleVersionCount += Number(c.incompatibleVersion ?? 0)
    evidenceInsufficientCount += Number(c.evidenceInsufficient ?? 0)
    outOfFilterCount += Number(c.outOfFilter ?? 0)

    // Check cancel/expiration BEFORE dispatching any repair batch!
    if (body.cancelRequested || body.expired) {
      stopStatus = 'cancelled'
      errorCode = body.expired ? 'command_expired' : 'admin_cancelled'
      break
    }

    const recoverableIds = Array.isArray(body.recoverableMissingEventIds) ? body.recoverableMissingEventIds : []
    if (recoverableIds.length > 0) {
      const stillAllowed = await Promise.resolve(options.shouldContinue()).catch(() => false)
      if (!stillAllowed) {
        stopStatus = 'paused_busy'
        break
      }
      const repairRes = await options.scheduler.sendExplicitRepairBatch({
        commandId: options.command.commandId,
        leaseGeneration: options.command.leaseGeneration,
        syncSessionId,
        eventIds: recoverableIds,
      })
      backfilledAcceptedCount += repairRes.accepted
      backfilledDuplicateCount += repairRes.duplicate
      if (!repairRes.ok) {
        stopStatus = repairRes.errorCode && CANCEL_STOP_CODES.has(repairRes.errorCode) ? 'cancelled' : 'partial'
        errorCode = repairRes.errorCode
        break
      }
    }

    pageIndex += 1
    if (page.done) break
  }

  const recoveredCount = backfilledAcceptedCount + backfilledDuplicateCount
  const remainingMissingCount = Math.max(0, initialMissingCount - recoveredCount)
  const unrecoverableCount = contentConflictCount + evidenceInsufficientCount + incompatibleVersionCount
  const limitedRetentionNotice = options.ackRetentionMs <= 0
  let status: RetainedReconcileSummary['status']
  if (stopStatus) {
    status = stopStatus
  } else if (scannedCount === 0) {
    status = limitedRetentionNotice ? 'partial' : 'empty'
    if (limitedRetentionNotice) errorCode = 'ack_retention_zero_limited_scope'
  } else if (remainingMissingCount > 0 || unrecoverableCount > 0) {
    status = 'partial'
    errorCode = errorCode ?? (remainingMissingCount > 0 ? 'RECONCILE_MISSING_REMAINING' : 'RECONCILE_UNRECOVERABLE_ITEMS')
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
    missingRecoverableCount: initialMissingCount,
    initialMissingCount,
    recoveredCount,
    remainingMissingCount,
    unrecoverableCount,
    backfilledAcceptedCount,
    backfilledDuplicateCount,
    contentConflictCount,
    archivedCount,
    prunedByPolicyCount,
    previouslyRejectedCount,
    incompatibleVersionCount,
    evidenceInsufficientCount,
    outOfFilterCount,
    limitedRetentionNotice,
    status,
    ...(errorCode ? { errorCode } : {}),
  }
}

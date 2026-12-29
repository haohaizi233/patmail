/**
 * W3 Idle-only remote sync command poller.
 * - Default poll interval: 30 minutes (counted from last successful poll, separate from 15m policy refresh).
 * - Never sends claim requests while plugin is busy or within idle grace window (default 120s).
 * - Busy recheck is local-only (default 5 minutes).
 * - Coalesces missed sleep cycles into a single check; never resets nextPollAtMs on SW restart.
 * - Gracefully backs off on legacy servers returning 404/405/501.
 */

import type { PluginActivityCoordinator } from '../../activity/coordinator'
import type { TelemetryOutboxStore } from '../persistence/indexed-db'
import type { TelemetryPolicyRemoteSync } from '../policy/contracts'
import type { TelemetrySyncScheduler } from '../sync/scheduler'
import {
  REMOTE_SYNC_POLL_ALARM,
  REMOTE_SYNC_PROTOCOL_VERSION,
  REMOTE_SYNC_RECHECK_ALARM,
  type ClaimedRemoteCommand,
  type RemoteCommandPendingFinish,
} from './contracts'
import { runRetainedReconciliation } from './reconciler'

function computeStaggerMs(seed: string, maxMinutes = 5): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return ((hash >>> 0) % (maxMinutes * 60)) * 1000
}

export interface RemoteSyncPollerOptions {
  store: TelemetryOutboxStore
  scheduler: TelemetrySyncScheduler
  activityCoordinator: PluginActivityCoordinator
  getRemotePolicy: () => TelemetryPolicyRemoteSync
  getServerBaseUrl: () => Promise<string>
  getAuthToken: () => Promise<string | null>
  getAckRetentionMs?: () => number
  canPollNetwork?: () => boolean | Promise<boolean>
  isNaturalWindowActive?: () => boolean
  fetchImpl?: typeof fetch
  now?: () => number
  scheduleAlarm?: (name: string, whenMs: number) => void
}

export interface PollTickResult {
  action: 'skipped_disabled' | 'skipped_not_due' | 'skipped_busy' | 'skipped_offline' | 'skipped_unsupported' | 'no_command' | 'executed' | 'error'
  httpClaimRequests: number
  commandId?: string
  status?: string
  nextPollAtMs?: number
  errorCode?: string
}

export class RemoteSyncCommandPoller {
  private readonly store: TelemetryOutboxStore
  private readonly scheduler: TelemetrySyncScheduler
  private readonly activity: PluginActivityCoordinator
  private readonly getRemotePolicy: () => TelemetryPolicyRemoteSync
  private readonly getServerBaseUrl: () => Promise<string>
  private readonly getAuthToken: () => Promise<string | null>
  private readonly getAckRetentionMs: () => number
  private readonly canPollNetwork: () => boolean | Promise<boolean>
  private readonly isNaturalWindowActive: () => boolean
  private readonly fetchImpl: typeof fetch
  private readonly now: () => number
  private readonly scheduleAlarm: (name: string, whenMs: number) => void
  private ticking = false

  constructor(options: RemoteSyncPollerOptions) {
    this.store = options.store
    this.scheduler = options.scheduler
    this.activity = options.activityCoordinator
    this.getRemotePolicy = options.getRemotePolicy
    this.getServerBaseUrl = options.getServerBaseUrl
    this.getAuthToken = options.getAuthToken
    this.getAckRetentionMs = options.getAckRetentionMs ?? (() => 7 * 24 * 3600_000)
    this.canPollNetwork = options.canPollNetwork ?? (() => true)
    this.isNaturalWindowActive = options.isNaturalWindowActive ?? (() => false)
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis)
    this.now = options.now ?? (() => Date.now())
    this.scheduleAlarm = options.scheduleAlarm ?? defaultScheduleAlarm
  }

  private async ensureNextPollInitialized(nowMs: number): Promise<number> {
    const state = await this.store.getRemoteCommandState()
    if (state.nextPollAtMs && state.nextPollAtMs > 0) {
      return state.nextPollAtMs
    }
    const inst = await this.store.getOrCreateInstallation().catch(() => null)
    const staggerMs = computeStaggerMs(inst?.installationId ?? 'default', 5)
    const nextPollAtMs = nowMs + staggerMs
    await this.store.updateRemoteCommandState({ nextPollAtMs })
    return nextPollAtMs
  }

  async ensureAlarms(): Promise<void> {
    const nowMs = this.now()
    const nextPollAtMs = await this.ensureNextPollInitialized(nowMs)
    this.scheduleAlarm(REMOTE_SYNC_POLL_ALARM, Math.max(nowMs + 1000, nextPollAtMs))
  }

  private scheduleLocalRecheck(nowMs: number, delayMs: number): void {
    this.scheduleAlarm(REMOTE_SYNC_RECHECK_ALARM, nowMs + Math.max(5_000, delayMs))
  }

  private async sendFinish(baseUrl: string, pending: RemoteCommandPendingFinish): Promise<boolean> {
    const token = await this.getAuthToken().catch(() => null)
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (token) headers.Authorization = `Bearer ${token}`
    const resp = await this.fetchImpl(
      `${baseUrl}/api/v1/telemetry/sync-commands/${encodeURIComponent(pending.commandId)}/finish`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          leaseGeneration: pending.leaseGeneration,
          attempt: pending.attempt,
          resultStatus: pending.resultStatus,
          highWaterSeq: pending.highWaterSeq,
          targetCount: pending.targetCount,
          acceptedCount: pending.acceptedCount,
          duplicateCount: pending.duplicateCount,
          pendingCount: pending.pendingCount,
          inFlightCount: pending.inFlightCount,
          quarantinedCount: pending.quarantinedCount,
          deadLetterCount: pending.deadLetterCount,
          missingCount: pending.missingCount,
          ...(pending.syncSessionId ? { syncSessionId: pending.syncSessionId } : {}),
          ...(pending.errorCode ? { errorCode: pending.errorCode } : {}),
          ...(pending.waitReason ? { waitReason: pending.waitReason } : {}),
          ...(pending.reconcileSummary ? { reconcileSummary: pending.reconcileSummary } : {}),
        }),
      },
    )
    return resp.ok
  }

  private async sendProgress(
    baseUrl: string,
    cmd: ClaimedRemoteCommand,
    progressSeq: number,
    data: {
      status: 'running' | 'paused_busy' | 'retry_wait'
      renewLease?: boolean
      highWaterSeq?: number
      targetCount?: number
      acceptedCount: number
      duplicateCount: number
      pendingCount?: number
      inFlightCount?: number
      quarantinedCount: number
      deadLetterCount: number
      missingCount: number
      syncSessionId?: string
      waitReason?: string
    },
  ): Promise<{ cancelRequested?: boolean; policyDisabled?: boolean; expired?: boolean; leaseUntil?: string }> {
    const token = await this.getAuthToken().catch(() => null)
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (token) headers.Authorization = `Bearer ${token}`
    const resp = await this.fetchImpl(
      `${baseUrl}/api/v1/telemetry/sync-commands/${encodeURIComponent(cmd.commandId)}/progress`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          leaseGeneration: cmd.leaseGeneration,
          attempt: cmd.attempt,
          progressSeq,
          ...data,
        }),
      },
    )
    if (!resp.ok) return {}
    return (await resp.json()) as { cancelRequested?: boolean; policyDisabled?: boolean; expired?: boolean; leaseUntil?: string }
  }

  /**
   * Main tick called by REMOTE_SYNC_POLL_ALARM, REMOTE_SYNC_RECHECK_ALARM, or idle transition.
   */
  async tick(): Promise<PollTickResult> {
    if (this.ticking) {
      return { action: 'skipped_busy', httpClaimRequests: 0 }
    }
    this.ticking = true
    try {
      const nowMs = this.now()
      const policy = this.getRemotePolicy()
      if (!policy.enabled) {
        this.activity.setSyncState('DISABLED')
        return { action: 'skipped_disabled', httpClaimRequests: 0 }
      }
      this.activity.updateParams({ idleGraceSeconds: policy.idleGraceSeconds })

      const state = await this.store.getRemoteCommandState()
      if (state.unsupportedBackoffUntilMs && nowMs < state.unsupportedBackoffUntilMs) {
        return { action: 'skipped_unsupported', httpClaimRequests: 0 }
      }

      const netAllowed = await Promise.resolve(this.canPollNetwork()).catch(() => false)
      if (!netAllowed) {
        this.scheduleLocalRecheck(nowMs, policy.busyRecheckMinutes * 60_000)
        return { action: 'skipped_offline', httpClaimRequests: 0 }
      }

      // Check idle + grace BEFORE any network request to claim endpoint
      const snap = this.activity.getSnapshot({ params: this.activity.getParams() })
      if (!snap.canPoll || this.isNaturalWindowActive()) {
        const recheckMs = policy.busyRecheckMinutes * 60_000
        this.scheduleLocalRecheck(nowMs, recheckMs)
        return { action: 'skipped_busy', httpClaimRequests: 0 }
      }

      const baseUrl = (await this.getServerBaseUrl().catch(() => '')).trim().replace(/\/+$/, '')
      const token = await this.getAuthToken().catch(() => null)
      if (!baseUrl || !token) {
        return { action: 'skipped_offline', httpClaimRequests: 0 }
      }

      // Replay pendingFinish idempotently first (lost finish response recovery, T20)
      if (state.pendingFinish) {
        try {
          const ok = await this.sendFinish(baseUrl, state.pendingFinish)
          if (ok) {
            await this.store.updateRemoteCommandState({
              pendingFinish: null,
              activeCommand: null,
              lastCompletedSummary: {
                commandId: state.pendingFinish.commandId,
                type: state.activeCommand?.type ?? 'FLUSH_PENDING',
                status: state.pendingFinish.resultStatus,
                acceptedCount: state.pendingFinish.acceptedCount,
                duplicateCount: state.pendingFinish.duplicateCount,
                remainingCount: state.pendingFinish.pendingCount,
                completedAtMs: nowMs,
              },
            })
          }
        } catch {
          return { action: 'skipped_offline', httpClaimRequests: 0 }
        }
      }

      const nextPollAtMs = state.nextPollAtMs > 0 ? state.nextPollAtMs : nowMs
      if (nowMs < nextPollAtMs && !state.activeCommand) {
        this.scheduleAlarm(REMOTE_SYNC_POLL_ALARM, nextPollAtMs)
        return { action: 'skipped_not_due', httpClaimRequests: 0, nextPollAtMs }
      }

      let activeCmd: ClaimedRemoteCommand | null = state.activeCommand ?? null
      let httpClaimRequests = 0

      if (!activeCmd) {
        // Re-check activity immediately before fetch('/claim')
        if (!this.activity.getSnapshot().canPoll) {
          this.scheduleLocalRecheck(nowMs, policy.busyRecheckMinutes * 60_000)
          return { action: 'skipped_busy', httpClaimRequests: 0 }
        }
        const claimRequestId = state.pendingClaimRequestId || `cr_${nowMs}_${Math.random().toString(36).slice(2, 10)}`
        await this.store.updateRemoteCommandState({ pendingClaimRequestId: claimRequestId })
        const counts = await this.store.getCounts().catch(() => null)
        httpClaimRequests = 1
        let resp: Response
        try {
          resp = await this.fetchImpl(`${baseUrl}/api/v1/telemetry/sync-commands/claim`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({
              claimRequestId,
              protocolVersion: REMOTE_SYNC_PROTOCOL_VERSION,
              supportedCommandTypes: policy.allowedCommandTypes,
              activity: {
                businessState: snap.businessState,
                syncState: snap.syncState,
                activeRunCount: snap.activeRunCount,
                activeOperationCount: snap.activeOperationCount,
                recoveryInProgress: snap.recoveryInProgress,
                pendingCount: counts?.pendingCount ?? null,
                pendingSampledAt: counts ? new Date(nowMs).toISOString() : null,
                ackRetentionMs: this.getAckRetentionMs(),
                observedAt: new Date(nowMs).toISOString(),
              },
            }),
          })
        } catch {
          return { action: 'skipped_offline', httpClaimRequests }
        }

        const nextCycleMs = nowMs + policy.pollIntervalMinutes * 60_000
        if (resp.status === 404 || resp.status === 405 || resp.status === 501) {
          await this.store.updateRemoteCommandState({
            pendingClaimRequestId: null,
            unsupportedBackoffUntilMs: nowMs + 6 * 3600_000,
          })
          return { action: 'skipped_unsupported', httpClaimRequests, errorCode: `HTTP_${resp.status}` }
        }
        if (resp.status === 401 || resp.status === 403) {
          this.activity.setSyncState('PAUSED_AUTH')
          await this.store.updateRemoteCommandState({ pendingClaimRequestId: null, lastErrorCode: `HTTP_${resp.status}` })
          return { action: 'error', httpClaimRequests, errorCode: `HTTP_${resp.status}` }
        }
        if (resp.status === 429 || resp.status === 503) {
          const retryAfterSec = Number(resp.headers.get('Retry-After') || '60')
          const delayMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec * 1000 : 60_000
          await this.store.updateRemoteCommandState({
            pendingClaimRequestId: null,
            nextPollAtMs: nowMs + delayMs,
            consecutivePollFailures: state.consecutivePollFailures + 1,
            lastErrorCode: `HTTP_${resp.status}`,
          })
          this.scheduleAlarm(REMOTE_SYNC_POLL_ALARM, nowMs + delayMs)
          return { action: 'error', httpClaimRequests, errorCode: `HTTP_${resp.status}` }
        }
        if (resp.status === 204) {
          this.activity.recordServerContact(nowMs)
          await this.store.updateRemoteCommandState({
            pendingClaimRequestId: null,
            lastSuccessfulPollAtMs: nowMs,
            nextPollAtMs: nextCycleMs,
            consecutivePollFailures: 0,
          })
          this.scheduleAlarm(REMOTE_SYNC_POLL_ALARM, nextCycleMs)
          return { action: 'no_command', httpClaimRequests, nextPollAtMs: nextCycleMs }
        }
        if (!resp.ok) {
          await this.store.updateRemoteCommandState({
            pendingClaimRequestId: null,
            consecutivePollFailures: state.consecutivePollFailures + 1,
            lastErrorCode: `HTTP_${resp.status}`,
          })
          return { action: 'error', httpClaimRequests, errorCode: `HTTP_${resp.status}` }
        }
        activeCmd = (await resp.json()) as ClaimedRemoteCommand
        this.activity.recordServerContact(nowMs)
        await this.store.updateRemoteCommandState({
          pendingClaimRequestId: null,
          lastSuccessfulPollAtMs: nowMs,
          nextPollAtMs: nextCycleMs,
          activeCommand: activeCmd,
          progressSeq: 0,
          consecutivePollFailures: 0,
        })
      }

      // Post-claim re-check: if business started while claim was in flight, do NOT start batch 1 (T12)
      const holderId = `remote:${activeCmd.commandId}`
      if (!this.activity.getSnapshot({ holderId }).canStartBatch || this.isNaturalWindowActive()) {
        this.activity.setSyncState('PAUSED_BUSY')
        this.scheduleLocalRecheck(nowMs, policy.busyRecheckMinutes * 60_000)
        return { action: 'skipped_busy', httpClaimRequests, commandId: activeCmd.commandId, status: 'paused_busy' }
      }

      this.activity.setSyncState('SYNCING', holderId)
      const syncSessionId = `rs_${activeCmd.commandId}_${nowMs}`
      let progressSeq = state.progressSeq ?? 0
      try {
        let pendingFinish: RemoteCommandPendingFinish
        if (activeCmd.type === 'RECONCILE_RETAINED') {
          const recSummary = await runRetainedReconciliation({
            command: activeCmd,
            store: this.store,
            scheduler: this.scheduler,
            serverBaseUrl: baseUrl,
            getAuthToken: this.getAuthToken,
            ackRetentionMs: this.getAckRetentionMs(),
            fetchImpl: this.fetchImpl,
            shouldContinue: () =>
              this.getRemotePolicy().enabled &&
              !this.isNaturalWindowActive() &&
              this.activity.getSnapshot({ holderId }).canStartBatch,
          })
          pendingFinish = {
            commandId: activeCmd.commandId,
            leaseGeneration: activeCmd.leaseGeneration,
            attempt: activeCmd.attempt,
            resultStatus: recSummary.status,
            highWaterSeq: 0,
            targetCount: recSummary.scannedCount,
            acceptedCount: recSummary.backfilledAcceptedCount,
            duplicateCount: recSummary.backfilledDuplicateCount,
            pendingCount: 0,
            inFlightCount: 0,
            quarantinedCount: 0,
            deadLetterCount: 0,
            missingCount: recSummary.missingRecoverableCount,
            syncSessionId,
            ...(recSummary.errorCode ? { errorCode: recSummary.errorCode } : {}),
            reconcileSummary: recSummary as unknown as Record<string, unknown>,
          }
        } else {
          const flushRes = await this.scheduler.runRemoteFlushCommand({
            command: activeCmd,
            syncSessionId,
            maxBatchEvents: policy.maxBatchEvents,
            maxBatchBytes: policy.maxBatchBytes,
            shouldContinue: () =>
              this.getRemotePolicy().enabled &&
              !this.isNaturalWindowActive() &&
              this.activity.getSnapshot({ holderId }).canStartBatch,
            onBatchSettled: async prog => {
              progressSeq += 1
              const leaseRemainingMs = Date.parse(activeCmd!.leaseUntil) - this.now()
              const ctrl = await this.sendProgress(baseUrl, activeCmd!, progressSeq, {
                status: 'running',
                renewLease: leaseRemainingMs < 120_000,
                highWaterSeq: prog.highWaterSeq,
                targetCount: prog.targetCount,
                acceptedCount: prog.acceptedCount,
                duplicateCount: prog.duplicateCount,
                pendingCount: prog.pendingCount,
                inFlightCount: prog.inFlightCount,
                quarantinedCount: prog.quarantinedCount,
                deadLetterCount: prog.deadLetterCount,
                missingCount: prog.missingCount,
                syncSessionId,
              })
              if (ctrl.leaseUntil) activeCmd = { ...activeCmd!, leaseUntil: ctrl.leaseUntil }
              await this.store.updateRemoteCommandState({ progressSeq, activeCommand: activeCmd })
              return ctrl
            },
          })
          if (flushRes.status === 'paused_busy') {
            progressSeq += 1
            await this.sendProgress(baseUrl, activeCmd, progressSeq, {
              status: 'paused_busy',
              highWaterSeq: flushRes.highWaterSeq,
              targetCount: flushRes.targetCount,
              acceptedCount: flushRes.acceptedCount,
              duplicateCount: flushRes.duplicateCount,
              pendingCount: flushRes.pendingCount,
              inFlightCount: flushRes.inFlightCount,
              quarantinedCount: flushRes.quarantinedCount,
              deadLetterCount: flushRes.deadLetterCount,
              missingCount: flushRes.missingCount,
              syncSessionId,
              waitReason: flushRes.waitReason ?? 'business_activity',
            }).catch(() => undefined)
            await this.store.updateRemoteCommandState({ progressSeq, activeCommand: activeCmd })
            this.activity.setSyncState('PAUSED_BUSY')
            this.scheduleLocalRecheck(this.now(), policy.busyRecheckMinutes * 60_000)
            return { action: 'executed', httpClaimRequests, commandId: activeCmd.commandId, status: 'paused_busy' }
          }
          const mappedStatus: RemoteCommandPendingFinish['resultStatus'] =
            flushRes.status === 'paused_auth' || flushRes.status === 'offline' || flushRes.status === 'skipped_busy'
              ? 'failed'
              : flushRes.status
          pendingFinish = {
            commandId: activeCmd.commandId,
            leaseGeneration: activeCmd.leaseGeneration,
            attempt: activeCmd.attempt,
            resultStatus: mappedStatus,
            highWaterSeq: flushRes.highWaterSeq,
            targetCount: flushRes.targetCount,
            acceptedCount: flushRes.acceptedCount,
            duplicateCount: flushRes.duplicateCount,
            pendingCount: flushRes.pendingCount,
            inFlightCount: flushRes.inFlightCount,
            quarantinedCount: flushRes.quarantinedCount,
            deadLetterCount: flushRes.deadLetterCount,
            missingCount: flushRes.missingCount,
            syncSessionId,
            ...(flushRes.errorCode ? { errorCode: flushRes.errorCode } : {}),
            ...(flushRes.waitReason ? { waitReason: flushRes.waitReason } : {}),
          }
        }

        // Persist pendingFinish BEFORE network send so lost finish responses always replay (T20)
        await this.store.updateRemoteCommandState({ pendingFinish })
        const finishOk = await this.sendFinish(baseUrl, pendingFinish).catch(() => false)
        if (finishOk) {
          await this.store.updateRemoteCommandState({
            pendingFinish: null,
            activeCommand: null,
            lastCompletedSummary: {
              commandId: activeCmd.commandId,
              type: activeCmd.type,
              status: pendingFinish.resultStatus,
              acceptedCount: pendingFinish.acceptedCount,
              duplicateCount: pendingFinish.duplicateCount,
              remainingCount: pendingFinish.pendingCount,
              completedAtMs: this.now(),
            },
          })
        }
        return { action: 'executed', httpClaimRequests, commandId: activeCmd.commandId, status: pendingFinish.resultStatus }
      } finally {
        if (this.activity.getSnapshot().syncState === 'SYNCING') {
          this.activity.setSyncState('IDLE')
        }
      }
    } finally {
      this.ticking = false
    }
  }
}

function defaultScheduleAlarm(name: string, whenMs: number): void {
  if (typeof chrome === 'undefined' || !chrome.alarms?.create) return
  try {
    void Promise.resolve(chrome.alarms.create(name, { when: Math.max(Date.now() + 1000, whenMs) })).catch(() => undefined)
  } catch {
    // Ignore on restricted environments
  }
}

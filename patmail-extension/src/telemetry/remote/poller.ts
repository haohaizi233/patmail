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
import type { TelemetryPolicyManager } from '../policy/manager'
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

export interface PollTickOptions {
  /** Skip nextPollAtMs wait and check backend /claim immediately. */
  forceCheck?: boolean
  /** Allow checking and starting when businessState === 'IDLE' even before idleGraceSeconds has elapsed (never interrupts active business). */
  bypassGrace?: boolean
}

export interface PollTickResult {
  action: 'skipped_disabled' | 'skipped_not_due' | 'skipped_busy' | 'skipped_offline' | 'skipped_unsupported' | 'no_command' | 'executed' | 'error'
  httpClaimRequests: number
  commandId?: string
  status?: string
  nextPollAtMs?: number
  errorCode?: string
}

const VALID_FINISH_STATUSES = new Set([
  'succeeded',
  'empty',
  'partial',
  'failed',
  'paused_busy',
  'cancelled',
  'expired',
  'unsupported',
  'revoked',
])

const TERMINAL_FINISH_ERROR_CODES = new Set([
  'FINISH_CONTENT_CONFLICT',
  'STALE_LEASE_GENERATION',
  'TARGET_ALREADY_TERMINAL',
  'COMMAND_CANCELLED',
  'COMMAND_EXPIRED',
  'LEASE_EXPIRED',
])

type SendFinishOutcome =
  | { kind: 'confirmed'; commandId: string; status: string; errorCode?: string; duplicate: boolean }
  | { kind: 'terminal_error'; errorCode: string }
  | { kind: 'retry'; errorCode?: string }

function buildCompletedSummary(
  pending: RemoteCommandPendingFinish,
  commandType: ClaimedRemoteCommand['type'],
  authoritativeStatus: string,
  authoritativeErrorCode: string | undefined,
  completedAtMs: number,
) {
  const recRaw = pending.reconcileSummary
  const reconcileSummary =
    commandType === 'RECONCILE_RETAINED' && recRaw
      ? {
          scannedCount: Number(recRaw.scannedCount ?? pending.targetCount ?? 0),
          existingCount: Number(recRaw.existingCount ?? 0),
          initialMissingCount: Number(recRaw.initialMissingCount ?? recRaw.missingRecoverableCount ?? 0),
          recoveredCount: Number(
            recRaw.recoveredCount ?? Number(recRaw.backfilledAcceptedCount ?? 0) + Number(recRaw.backfilledDuplicateCount ?? 0),
          ),
          remainingMissingCount: Number(recRaw.remainingMissingCount ?? pending.missingCount ?? 0),
          unrecoverableCount: Number(recRaw.unrecoverableCount ?? 0),
        }
      : undefined
  return {
    commandId: pending.commandId,
    type: commandType,
    status: authoritativeStatus,
    acceptedCount: pending.acceptedCount,
    duplicateCount: pending.duplicateCount,
    remainingCount: commandType === 'RECONCILE_RETAINED' ? pending.missingCount : pending.pendingCount,
    completedAtMs,
    ...(authoritativeErrorCode ? { errorCode: authoritativeErrorCode } : {}),
    ...(authoritativeStatus !== pending.resultStatus ? { localExpectedStatus: pending.resultStatus } : {}),
    ...(reconcileSummary ? { reconcileSummary } : {}),
  }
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

  private async sendFinish(baseUrl: string, pending: RemoteCommandPendingFinish): Promise<SendFinishOutcome> {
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
    if (resp.ok) {
      let body: Record<string, unknown>
      try {
        const parsed: unknown = await resp.json()
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return { kind: 'retry', errorCode: 'invalid_finish_response' }
        }
        body = parsed as Record<string, unknown>
      } catch {
        return { kind: 'retry', errorCode: 'invalid_finish_response' }
      }
      const status = typeof body.status === 'string' ? body.status : ''
      const cmdId = typeof body.commandId === 'string' ? body.commandId : ''
      const errCode = body.errorCode === null || body.errorCode === undefined ? undefined : typeof body.errorCode === 'string' ? body.errorCode : null
      if (body.ok !== true || cmdId !== pending.commandId || !VALID_FINISH_STATUSES.has(status) || errCode === null) {
        return { kind: 'retry', errorCode: 'invalid_finish_response' }
      }
      return {
        kind: 'confirmed',
        commandId: cmdId,
        status,
        ...(errCode ? { errorCode: errCode } : {}),
        duplicate: body.duplicate === true,
      }
    }
    if (resp.status === 409) {
      try {
        const body = (await resp.json()) as { detail?: { errorCode?: string } }
        const code = String(body?.detail?.errorCode ?? '')
        if (TERMINAL_FINISH_ERROR_CODES.has(code)) {
          return { kind: 'terminal_error', errorCode: code }
        }
      } catch {
        // fall through to retry
      }
    }
    return { kind: 'retry', errorCode: `HTTP_${resp.status}` }
  }

  private async reconcilePollScheduleForPolicy(rs: TelemetryPolicyRemoteSync, wasDisabled: boolean): Promise<void> {
    try {
      const state = await this.store.getRemoteCommandState()
      const nowMs = this.now()
      const maxNextPollAtMs = nowMs + rs.pollIntervalMinutes * 60_000
      if (wasDisabled || !state.nextPollAtMs || state.nextPollAtMs > maxNextPollAtMs) {
        const targetMs = wasDisabled ? nowMs + 1000 : maxNextPollAtMs
        await this.store.updateRemoteCommandState({ nextPollAtMs: targetMs })
        this.scheduleAlarm(REMOTE_SYNC_POLL_ALARM, targetMs)
      }
    } catch {
      // Best-effort schedule adjustment
    }
  }

  /**
   * Subscribe to activity idle transitions (to wake overdue polls/commands immediately after grace)
   * and policy updates (to abort in-flight remote sync immediately when disabled).
   */
  attachToActivityAndPolicy(policyManager?: TelemetryPolicyManager): () => void {
    const cleanups: Array<() => void> = []
    cleanups.push(
      this.activity.subscribe(snap => {
        if (snap.businessState !== 'IDLE' || snap.idleSince === null) return
        const policy = this.getRemotePolicy()
        if (!policy.enabled) return
        const nowMs = this.now()
        void this.store
          .getRemoteCommandState()
          .then(state => {
            const overdue = Boolean(state.activeCommand) || Boolean(state.pendingFinish) || (state.nextPollAtMs > 0 && state.nextPollAtMs <= nowMs)
            if (!overdue) return
            const wakeAt = Math.max(nowMs + 1000, snap.idleSince! + policy.idleGraceSeconds * 1000)
            this.scheduleAlarm(REMOTE_SYNC_RECHECK_ALARM, wakeAt)
          })
          .catch(() => undefined)
      }),
    )
    if (policyManager) {
      cleanups.push(
        policyManager.subscribe(nextPolicy => {
          const rs = nextPolicy.remoteSync
          if (rs) {
            this.activity.updateParams({ idleGraceSeconds: rs.idleGraceSeconds })
          }
          if (rs && rs.enabled === false) {
            this.activity.setSyncState('DISABLED')
            this.scheduler.abortActiveSync('remote_sync_policy_disabled')
            if (typeof chrome !== 'undefined' && chrome.alarms?.clear) {
              void Promise.resolve(chrome.alarms.clear(REMOTE_SYNC_POLL_ALARM)).catch(() => undefined)
              void Promise.resolve(chrome.alarms.clear(REMOTE_SYNC_RECHECK_ALARM)).catch(() => undefined)
            }
          } else if (rs && rs.enabled === true) {
            const wasDisabled = this.activity.getSnapshot().syncState === 'DISABLED'
            if (wasDisabled) {
              this.activity.setSyncState('IDLE')
            }
            void this.reconcilePollScheduleForPolicy(rs, wasDisabled)
          }
        }),
      )
    }
    return () => {
      for (const fn of cleanups) fn()
    }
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
    if (!resp.ok) {
      if (resp.status === 409) {
        try {
          const errBody = (await resp.json()) as { detail?: { errorCode?: string } }
          const code = String(errBody?.detail?.errorCode ?? '')
          if (TERMINAL_FINISH_ERROR_CODES.has(code)) {
            return { cancelRequested: true, expired: code === 'COMMAND_EXPIRED' || code === 'LEASE_EXPIRED' }
          }
        } catch {
          // ignore parse error
        }
      }
      return {}
    }
    return (await resp.json()) as { cancelRequested?: boolean; policyDisabled?: boolean; expired?: boolean; leaseUntil?: string }
  }

  /**
   * Main tick called by REMOTE_SYNC_POLL_ALARM, REMOTE_SYNC_RECHECK_ALARM, idle transition,
   * or active detection trigger.
   */
  async tick(options?: PollTickOptions): Promise<PollTickResult> {
    if (this.ticking) {
      return { action: 'skipped_busy', httpClaimRequests: 0 }
    }
    const forceCheck = options?.forceCheck === true
    const bypassGrace = options?.bypassGrace === true
    const isIdleForPoll = (s: ReturnType<PluginActivityCoordinator['getSnapshot']>): boolean =>
      bypassGrace
        ? s.businessState === 'IDLE' &&
          !s.recoveryInProgress &&
          s.activeRunCount === 0 &&
          s.activeOperationCount === 0 &&
          s.connectivity !== 'OFFLINE' &&
          s.policyEligibility &&
          (s.syncState === 'IDLE' || s.syncState === 'PAUSED_BUSY')
        : s.canPoll
    const isIdleForBatch = (s: ReturnType<PluginActivityCoordinator['getSnapshot']>): boolean =>
      bypassGrace
        ? s.businessState === 'IDLE' &&
          !s.recoveryInProgress &&
          s.activeRunCount === 0 &&
          s.activeOperationCount === 0 &&
          s.connectivity !== 'OFFLINE' &&
          s.policyEligibility &&
          !s.blockingReasons.some(reason => reason.startsWith('sync_state_'))
        : s.canStartBatch
    this.ticking = true
    try {
      const nowMs = this.now()
      const policy = this.getRemotePolicy()
      if (!policy.enabled) {
        this.activity.setSyncState('DISABLED')
        return { action: 'skipped_disabled', httpClaimRequests: 0 }
      }
      if (this.activity.getSnapshot().syncState === 'DISABLED') {
        this.activity.setSyncState('IDLE')
      }
      this.activity.updateParams({ idleGraceSeconds: policy.idleGraceSeconds })
      await this.activity.refreshPersistedUnresolvedCount()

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
      if (!isIdleForPoll(snap) || this.isNaturalWindowActive()) {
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
          const finishRes = await this.sendFinish(baseUrl, state.pendingFinish)
          if (finishRes.kind === 'confirmed') {
            const cmdType = state.activeCommand?.type ?? (state.pendingFinish.reconcileSummary ? 'RECONCILE_RETAINED' : 'FLUSH_PENDING')
            await this.store.updateRemoteCommandState({
              pendingFinish: null,
              activeCommand: null,
              lastErrorCode: finishRes.errorCode,
              lastCompletedSummary: buildCompletedSummary(
                state.pendingFinish,
                cmdType,
                finishRes.status,
                finishRes.errorCode,
                nowMs,
              ),
            })
          } else if (finishRes.kind === 'terminal_error') {
            const isConflictCode =
              finishRes.errorCode === 'FINISH_CONTENT_CONFLICT' ||
              finishRes.errorCode === 'STALE_LEASE_GENERATION' ||
              finishRes.errorCode === 'TARGET_ALREADY_TERMINAL'
            await this.store.updateRemoteCommandState({
              pendingFinish: null,
              activeCommand: null,
              lastErrorCode: isConflictCode ? 'finish_conflict_or_stale_lease' : finishRes.errorCode,
            })
          } else {
            await this.store.updateRemoteCommandState({
              lastErrorCode: finishRes.errorCode ?? 'finish_pending_confirmation',
            })
          }
        } catch {
          return { action: 'skipped_offline', httpClaimRequests: 0 }
        }
      }

      const nextPollAtMs = state.nextPollAtMs > 0 ? state.nextPollAtMs : nowMs
      if (!forceCheck && nowMs < nextPollAtMs && !state.activeCommand) {
        this.scheduleAlarm(REMOTE_SYNC_POLL_ALARM, nextPollAtMs)
        return { action: 'skipped_not_due', httpClaimRequests: 0, nextPollAtMs }
      }

      let activeCmd: ClaimedRemoteCommand | null = state.activeCommand ?? null
      let httpClaimRequests = 0

      if (!activeCmd) {
        // Re-check activity immediately before fetch('/claim')
        if (!isIdleForPoll(this.activity.getSnapshot())) {
          this.scheduleLocalRecheck(nowMs, policy.busyRecheckMinutes * 60_000)
          return { action: 'skipped_busy', httpClaimRequests: 0 }
        }
        const claimRequestId = state.pendingClaimRequestId || `cr_${nowMs}_${Math.random().toString(36).slice(2, 10)}`
        await this.store.updateRemoteCommandState({ pendingClaimRequestId: claimRequestId })
        const counts = await this.store.getCounts().catch(() => null)
        const syncStateForClaim = await this.store.getSyncState().catch(() => null)
        const includeCaps = syncStateForClaim?.serverIdentityProtocol !== 'unsupported'
        const claimBody: Record<string, unknown> = {
          claimRequestId,
          protocolVersion: REMOTE_SYNC_PROTOCOL_VERSION,
          supportedCommandTypes: policy.allowedCommandTypes,
          ...(includeCaps ? { supportedCapabilities: ['identity_scope_v1'] } : {}),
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
        }
        httpClaimRequests = 1
        let resp: Response
        try {
          resp = await this.fetchImpl(`${baseUrl}/api/v1/telemetry/sync-commands/claim`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify(claimBody),
          })
          // R4: Gracefully fall back once if an older server rejects `supportedCapabilities` with HTTP 422.
          if (resp.status === 422 && includeCaps) {
            await this.store
              .updateSyncState({
                serverIdentityProtocol: 'unsupported',
                serverIdentityCheckedAtMs: nowMs,
                identityProtocolIncompatible: true,
              })
              .catch(() => undefined)
            const legacyBody = { ...claimBody }
            delete legacyBody.supportedCapabilities
            resp = await this.fetchImpl(`${baseUrl}/api/v1/telemetry/sync-commands/claim`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`,
              },
              body: JSON.stringify(legacyBody),
            })
          }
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
      if (!isIdleForBatch(this.activity.getSnapshot({ holderId })) || this.isNaturalWindowActive()) {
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
              isIdleForBatch(this.activity.getSnapshot({ holderId })),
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
            missingCount: recSummary.remainingMissingCount,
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
              isIdleForBatch(this.activity.getSnapshot({ holderId })),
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
        const finishRes = await this.sendFinish(baseUrl, pendingFinish).catch(
          (): SendFinishOutcome => ({ kind: 'retry', errorCode: 'finish_network_error' }),
        )
        if (finishRes.kind === 'confirmed') {
          await this.store.updateRemoteCommandState({
            pendingFinish: null,
            activeCommand: null,
            lastErrorCode: finishRes.errorCode,
            lastCompletedSummary: buildCompletedSummary(
              pendingFinish,
              activeCmd.type,
              finishRes.status,
              finishRes.errorCode,
              this.now(),
            ),
          })
          return {
            action: 'executed',
            httpClaimRequests,
            commandId: activeCmd.commandId,
            status: finishRes.status,
            ...(finishRes.errorCode ? { errorCode: finishRes.errorCode } : {}),
          }
        }
        if (finishRes.kind === 'terminal_error') {
          const isConflictCode =
            finishRes.errorCode === 'FINISH_CONTENT_CONFLICT' ||
            finishRes.errorCode === 'STALE_LEASE_GENERATION' ||
            finishRes.errorCode === 'TARGET_ALREADY_TERMINAL'
          await this.store.updateRemoteCommandState({
            pendingFinish: null,
            activeCommand: null,
            lastErrorCode: isConflictCode ? 'finish_conflict_or_stale_lease' : finishRes.errorCode,
          })
          return {
            action: 'error',
            httpClaimRequests,
            commandId: activeCmd.commandId,
            status: 'failed',
            errorCode: finishRes.errorCode,
          }
        }
        // Retryable or invalid/corrupted finish response: keep pendingFinish for re-confirmation!
        await this.store.updateRemoteCommandState({
          lastErrorCode: finishRes.errorCode ?? 'finish_pending_confirmation',
        })
        return {
          action: 'executed',
          httpClaimRequests,
          commandId: activeCmd.commandId,
          status: 'pending_confirmation',
          errorCode: finishRes.errorCode ?? 'finish_pending_confirmation',
        }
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

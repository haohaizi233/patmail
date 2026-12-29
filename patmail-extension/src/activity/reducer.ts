/**
 * Pure state reducer for PluginActivityCoordinator.
 * Handles concurrent/nested runs, duplicate/out-of-order terminals, lease probing,
 * and zombie-lock recovery with zero side effects or telemetry coupling.
 */

import {
  DEFAULT_ACTIVITY_POLICY_PARAMS,
  type ActivityCategory,
  type ActivityContextSummary,
  type ActivityPolicyParams,
  type ActivityRecord,
  type BusinessActivityState,
  type ConnectivityState,
  type PluginActivitySnapshot,
  type PluginActivityState,
  type SyncActivityState,
} from './contracts'

const MAX_TOMBSTONES = 500

export function makeActivityKey(contextInstanceId: string, kind: 'run' | 'operation', id: string): string {
  return `${contextInstanceId}:${kind}:${id}`
}

export function createInitialActivityState(nowMs = Date.now()): PluginActivityState {
  return {
    initialized: false,
    recoveryInProgress: false,
    records: {},
    contexts: {},
    idleSinceMs: null,
    syncState: 'IDLE',
    activeSyncHolderId: null,
    lastServerContactAtMs: null,
    snapshotVersion: 0,
    releasedTombstones: {},
    persistedUnresolvedCount: 0,
    lastUpdatedAtMs: nowMs,
  }
}

function countActiveKinds(records: Readonly<Record<string, ActivityRecord>>): {
  activeRunCount: number
  activeOperationCount: number
  waitingUserCount: number
  unknownProbingCount: number
  hasWalRecovery: boolean
} {
  let activeRunCount = 0
  let activeOperationCount = 0
  let waitingUserCount = 0
  let unknownProbingCount = 0
  let hasWalRecovery = false
  for (const rec of Object.values(records)) {
    if (rec.kind === 'run') activeRunCount += 1
    else activeOperationCount += 1
    if (rec.state === 'waiting_user') waitingUserCount += 1
    if (rec.state === 'unknown_probing') unknownProbingCount += 1
    if (rec.category === 'wal_recovery') hasWalRecovery = true
  }
  return { activeRunCount, activeOperationCount, waitingUserCount, unknownProbingCount, hasWalRecovery }
}

function hasAnyActivity(state: Pick<PluginActivityState, 'records' | 'persistedUnresolvedCount'>): boolean {
  return Object.keys(state.records).length > 0 || state.persistedUnresolvedCount > 0
}

function pruneTombstones(tombstones: Readonly<Record<string, number>>): Record<string, number> {
  const entries = Object.entries(tombstones)
  if (entries.length <= MAX_TOMBSTONES) return { ...tombstones }
  entries.sort((a, b) => b[1] - a[1])
  return Object.fromEntries(entries.slice(0, MAX_TOMBSTONES))
}

function bump(state: PluginActivityState, next: Partial<PluginActivityState>, nowMs: number): PluginActivityState {
  const mergedRecords = next.records ?? state.records
  const mergedUnresolved = next.persistedUnresolvedCount ?? state.persistedUnresolvedCount
  const mergedInit = next.initialized ?? state.initialized
  const mergedRecovering = next.recoveryInProgress ?? state.recoveryInProgress
  const busyNow = !mergedInit || mergedRecovering || Object.keys(mergedRecords).length > 0 || mergedUnresolved > 0
  let idleSinceMs = next.idleSinceMs !== undefined ? next.idleSinceMs : state.idleSinceMs
  if (busyNow) {
    idleSinceMs = null
  } else if (idleSinceMs === null) {
    idleSinceMs = nowMs
  }
  return {
    ...state,
    ...next,
    idleSinceMs,
    snapshotVersion: state.snapshotVersion + 1,
    lastUpdatedAtMs: nowMs,
  }
}

export type ActivityAction =
  | { type: 'mark_initialized'; nowMs: number; persistedUnresolvedCount?: number }
  | { type: 'set_recovery_in_progress'; inProgress: boolean; nowMs: number }
  | { type: 'set_persisted_unresolved'; count: number; nowMs: number }
  | {
      type: 'register'
      kind: 'run' | 'operation'
      contextInstanceId: string
      id: string
      category: ActivityCategory
      workflowId?: string
      tabId?: number
      generation?: number
      nowMs: number
      params?: ActivityPolicyParams
    }
  | {
      type: 'release'
      kind: 'run' | 'operation'
      contextInstanceId: string
      id: string
      generation?: number
      nowMs: number
    }
  | {
      type: 'heartbeat'
      contextInstanceId: string
      tabId?: number
      activeRunIds: readonly string[]
      activeOperationIds: readonly string[]
      nowMs: number
      params?: ActivityPolicyParams
    }
  | { type: 'context_connected'; contextInstanceId: string; tabId?: number; nowMs: number }
  | { type: 'context_disconnected'; contextInstanceId: string; confirmDead?: boolean; nowMs: number }
  | { type: 'sweep_leases'; nowMs: number; params?: ActivityPolicyParams }
  | { type: 'force_clear_record'; key: string; nowMs: number }
  | { type: 'set_sync_state'; syncState: SyncActivityState; holderId?: string | null; nowMs: number }
  | { type: 'record_server_contact'; atMs: number }
  | { type: 'hydrate_records'; records: readonly ActivityRecord[]; idleSinceMs: number | null; nowMs: number; params?: ActivityPolicyParams }

export function reduceActivityState(state: PluginActivityState, action: ActivityAction): PluginActivityState {
  const params = 'params' in action && action.params ? action.params : DEFAULT_ACTIVITY_POLICY_PARAMS

  switch (action.type) {
    case 'mark_initialized': {
      const nextUnresolved =
        action.persistedUnresolvedCount !== undefined
          ? Math.max(0, action.persistedUnresolvedCount)
          : state.persistedUnresolvedCount
      return bump(
        state,
        { initialized: true, recoveryInProgress: false, persistedUnresolvedCount: nextUnresolved },
        action.nowMs,
      )
    }

    case 'set_recovery_in_progress': {
      return bump(state, { recoveryInProgress: action.inProgress }, action.nowMs)
    }

    case 'set_persisted_unresolved': {
      const count = Math.max(0, Math.floor(action.count))
      if (count === state.persistedUnresolvedCount) return state
      return bump(state, { persistedUnresolvedCount: count }, action.nowMs)
    }

    case 'register': {
      const key = makeActivityKey(action.contextInstanceId, action.kind, action.id)
      const incomingGen = action.generation ?? 1
      const tombstoneGen = state.releasedTombstones[key]
      // Out-of-order late start arriving after a terminal event of the same or newer generation.
      if (tombstoneGen !== undefined && incomingGen <= tombstoneGen) {
        return state
      }
      const existing = state.records[key]
      const nextGen = existing ? Math.max(existing.generation, incomingGen) : incomingGen
      const record: ActivityRecord = {
        key,
        kind: action.kind,
        contextInstanceId: action.contextInstanceId,
        id: action.id,
        category: action.category,
        ...(action.workflowId ? { workflowId: action.workflowId } : {}),
        ...(action.tabId !== undefined ? { tabId: action.tabId } : {}),
        generation: nextGen,
        startedAtMs: existing?.startedAtMs ?? action.nowMs,
        lastSeenAtMs: action.nowMs,
        leaseExpiresAtMs: action.nowMs + params.leaseTtlMs,
        state: action.category === 'waiting_user' ? 'waiting_user' : 'active',
      }
      const nextContexts: Record<string, ActivityContextSummary> = {
        ...state.contexts,
        [action.contextInstanceId]: {
          contextInstanceId: action.contextInstanceId,
          tabId: action.tabId ?? state.contexts[action.contextInstanceId]?.tabId,
          lastSeenAtMs: action.nowMs,
          connected: true,
        },
      }
      return bump(
        state,
        {
          records: { ...state.records, [key]: record },
          contexts: nextContexts,
          idleSinceMs: null,
        },
        action.nowMs,
      )
    }

    case 'release': {
      const key = makeActivityKey(action.contextInstanceId, action.kind, action.id)
      const existing = state.records[key]
      const incomingGen = action.generation ?? existing?.generation ?? 1
      if (!existing) {
        // Record tombstone so out-of-order delayed start cannot re-open a finished run.
        const prevTomb = state.releasedTombstones[key] ?? 0
        if (incomingGen <= prevTomb) return state
        return {
          ...state,
          releasedTombstones: pruneTombstones({ ...state.releasedTombstones, [key]: incomingGen }),
          lastUpdatedAtMs: action.nowMs,
        }
      }
      // Never let a stale generation clear a newer run reusing the same key.
      if (action.generation !== undefined && action.generation < existing.generation) {
        return state
      }
      const nextRecords = { ...state.records }
      delete nextRecords[key]
      const nextTombstones = pruneTombstones({
        ...state.releasedTombstones,
        [key]: Math.max(existing.generation, incomingGen),
      })
      return bump(
        state,
        {
          records: nextRecords,
          releasedTombstones: nextTombstones,
        },
        action.nowMs,
      )
    }

    case 'heartbeat': {
      const activeRunSet = new Set(action.activeRunIds)
      const activeOpSet = new Set(action.activeOperationIds)
      const nextRecords = { ...state.records }
      let changed = false
      for (const [key, rec] of Object.entries(nextRecords)) {
        if (rec.contextInstanceId !== action.contextInstanceId) continue
        const stillLive = rec.kind === 'run' ? activeRunSet.has(rec.id) : activeOpSet.has(rec.id)
        if (stillLive) {
          nextRecords[key] = {
            ...rec,
            lastSeenAtMs: action.nowMs,
            leaseExpiresAtMs: action.nowMs + params.leaseTtlMs,
            state: rec.category === 'waiting_user' ? 'waiting_user' : 'active',
            probeStartedAtMs: undefined,
          }
          changed = true
        }
      }
      const nextContexts: Record<string, ActivityContextSummary> = {
        ...state.contexts,
        [action.contextInstanceId]: {
          contextInstanceId: action.contextInstanceId,
          tabId: action.tabId ?? state.contexts[action.contextInstanceId]?.tabId,
          lastSeenAtMs: action.nowMs,
          connected: true,
        },
      }
      return changed
        ? bump(state, { records: nextRecords, contexts: nextContexts }, action.nowMs)
        : { ...state, contexts: nextContexts, lastUpdatedAtMs: action.nowMs }
    }

    case 'context_connected': {
      return {
        ...state,
        contexts: {
          ...state.contexts,
          [action.contextInstanceId]: {
            contextInstanceId: action.contextInstanceId,
            tabId: action.tabId ?? state.contexts[action.contextInstanceId]?.tabId,
            lastSeenAtMs: action.nowMs,
            connected: true,
          },
        },
        lastUpdatedAtMs: action.nowMs,
      }
    }

    case 'context_disconnected': {
      const prevCtx = state.contexts[action.contextInstanceId]
      const nextContexts: Record<string, ActivityContextSummary> = {
        ...state.contexts,
        ...(prevCtx ? { [action.contextInstanceId]: { ...prevCtx, connected: false } } : {}),
      }
      const nextRecords = { ...state.records }
      let changed = false
      for (const [key, rec] of Object.entries(nextRecords)) {
        if (rec.contextInstanceId !== action.contextInstanceId) continue
        if (action.confirmDead) {
          delete nextRecords[key]
          changed = true
        } else if (rec.state !== 'unknown_probing') {
          nextRecords[key] = {
            ...rec,
            state: 'unknown_probing',
            probeStartedAtMs: action.nowMs,
          }
          changed = true
        }
      }
      return changed
        ? bump(state, { records: nextRecords, contexts: nextContexts }, action.nowMs)
        : { ...state, contexts: nextContexts, lastUpdatedAtMs: action.nowMs }
    }

    case 'sweep_leases': {
      const nextRecords = { ...state.records }
      let changed = false
      for (const [key, rec] of Object.entries(nextRecords)) {
        if (action.nowMs < rec.leaseExpiresAtMs) continue
        // First transition to UNKNOWN / probing (never immediately IDLE on a throttled heartbeat).
        if (rec.state !== 'unknown_probing') {
          nextRecords[key] = {
            ...rec,
            state: 'unknown_probing',
            probeStartedAtMs: action.nowMs,
          }
          changed = true
          continue
        }
        const staleMs = action.nowMs - rec.lastSeenAtMs
        const ctxConnected = state.contexts[rec.contextInstanceId]?.connected ?? false
        const probeElapsed = action.nowMs - (rec.probeStartedAtMs ?? rec.leaseExpiresAtMs)
        // Clear orphaned record once disconnected past probe timeout, or past hard recovery cap (anti zombie-lock).
        if ((!ctxConnected && probeElapsed >= params.probeTimeoutMs) || staleMs >= params.maxStaleRecoveryMs) {
          delete nextRecords[key]
          changed = true
        }
      }
      return changed ? bump(state, { records: nextRecords }, action.nowMs) : state
    }

    case 'force_clear_record': {
      if (!(action.key in state.records)) return state
      const nextRecords = { ...state.records }
      const existing = nextRecords[action.key]
      delete nextRecords[action.key]
      return bump(
        state,
        {
          records: nextRecords,
          releasedTombstones: pruneTombstones({
            ...state.releasedTombstones,
            [action.key]: existing.generation,
          }),
        },
        action.nowMs,
      )
    }

    case 'set_sync_state': {
      const nextHolder =
        action.syncState === 'IDLE' || action.syncState === 'DISABLED' || action.syncState === 'OFFLINE' || action.syncState === 'PAUSED_AUTH' || action.syncState === 'PAUSED_BUSY'
          ? null
          : action.holderId !== undefined
            ? action.holderId
            : state.activeSyncHolderId
      if (state.syncState === action.syncState && state.activeSyncHolderId === nextHolder) return state
      return {
        ...state,
        syncState: action.syncState,
        activeSyncHolderId: nextHolder,
        snapshotVersion: state.snapshotVersion + 1,
        lastUpdatedAtMs: action.nowMs,
      }
    }

    case 'record_server_contact': {
      return {
        ...state,
        lastServerContactAtMs: action.atMs,
        lastUpdatedAtMs: Math.max(state.lastUpdatedAtMs, action.atMs),
      }
    }

    case 'hydrate_records': {
      const nextRecords: Record<string, ActivityRecord> = { ...state.records }
      for (const rec of action.records) {
        if (rec.key in nextRecords) continue
        // Persisted active records from before SW restart start in UNKNOWN probing until confirmed.
        nextRecords[rec.key] = {
          ...rec,
          state: 'unknown_probing',
          probeStartedAtMs: action.nowMs,
          leaseExpiresAtMs: Math.min(rec.leaseExpiresAtMs, action.nowMs + params.probeTimeoutMs),
        }
      }
      const hasBusy = Object.keys(nextRecords).length > 0 || state.persistedUnresolvedCount > 0
      return bump(
        state,
        {
          records: nextRecords,
          idleSinceMs: hasBusy ? null : action.idleSinceMs ?? action.nowMs,
        },
        action.nowMs,
      )
    }
  }
}

export interface SnapshotGateOptions {
  readonly online?: boolean
  readonly policyEligible?: boolean
  readonly authPaused?: boolean
  readonly holderId?: string | null
  readonly params?: ActivityPolicyParams
}

export function evaluateActivitySnapshot(
  state: PluginActivityState,
  nowMs: number,
  gates: SnapshotGateOptions = {},
): PluginActivitySnapshot {
  const params = gates.params ?? DEFAULT_ACTIVITY_POLICY_PARAMS
  const counts = countActiveKinds(state.records)
  const blockingReasons: string[] = []

  let businessState: BusinessActivityState
  if (!state.initialized) {
    businessState = 'INITIALIZING'
    blockingReasons.push('initializing')
  } else if (state.recoveryInProgress || counts.hasWalRecovery) {
    businessState = 'RECOVERING'
    blockingReasons.push('recovery_in_progress')
  } else if (counts.unknownProbingCount > 0) {
    businessState = 'UNKNOWN'
    blockingReasons.push('unknown_context_probing')
  } else if (counts.activeRunCount > 0) {
    businessState = 'RUNNING'
    blockingReasons.push('active_workflow_run')
  } else if (counts.waitingUserCount > 0) {
    businessState = 'WAITING_USER'
    blockingReasons.push('waiting_user')
  } else if (counts.activeOperationCount > 0 || state.persistedUnresolvedCount > 0) {
    businessState = 'BUSY'
    blockingReasons.push(state.persistedUnresolvedCount > 0 ? 'unresolved_wal_operation' : 'active_operation')
  } else {
    businessState = 'IDLE'
  }

  let connectivity: ConnectivityState = 'UNKNOWN'
  if (gates.online === false) {
    connectivity = 'OFFLINE'
  } else if (gates.online === true) {
    connectivity = 'ONLINE'
  } else if (state.lastServerContactAtMs !== null) {
    connectivity = nowMs - state.lastServerContactAtMs <= params.connectivityStaleMs ? 'ONLINE' : 'UNKNOWN'
  }

  const policyEligibility = Boolean(gates.policyEligible ?? true) && !gates.authPaused
  if (gates.online === false) blockingReasons.push('network_offline')
  if (gates.authPaused) blockingReasons.push('auth_paused')
  if (gates.policyEligible === false) blockingReasons.push('policy_ineligible')

  const graceMs = Math.max(0, params.idleGraceSeconds * 1000)
  const idleElapsedMs = businessState === 'IDLE' && state.idleSinceMs !== null ? Math.max(0, nowMs - state.idleSinceMs) : 0
  const idleGraceSatisfied = businessState === 'IDLE' && state.idleSinceMs !== null && idleElapsedMs >= graceMs
  if (businessState === 'IDLE' && !idleGraceSatisfied) {
    blockingReasons.push('idle_grace_pending')
  }

  const baseEligible = idleGraceSatisfied && gates.online !== false && policyEligibility
  const isIdleSync = state.syncState === 'IDLE' || state.syncState === 'PAUSED_BUSY'
  const isOwnHolder =
    Boolean(gates.holderId) && state.activeSyncHolderId === gates.holderId && state.syncState === 'SYNCING'

  const canPoll = baseEligible && isIdleSync
  if (!isIdleSync && !isOwnHolder) {
    blockingReasons.push(`sync_state_${state.syncState.toLowerCase()}`)
  }
  const canStartBatch = baseEligible && (isIdleSync || isOwnHolder)

  // Keep boolean state consistent with unused helper check
  void hasAnyActivity

  return {
    businessState,
    activeRunCount: counts.activeRunCount,
    activeOperationCount: counts.activeOperationCount + state.persistedUnresolvedCount,
    recoveryInProgress: state.recoveryInProgress || counts.hasWalRecovery,
    idleSince: state.idleSinceMs,
    syncState: state.syncState,
    connectivity,
    policyEligibility,
    canPoll,
    canStartBatch,
    blockingReasons,
    observedAt: nowMs,
    snapshotVersion: state.snapshotVersion,
    lastServerContactAtMs: state.lastServerContactAtMs,
  }
}

/**
 * Business-neutral plugin activity & busy/idle coordination contracts.
 * MUST NOT import from src/telemetry/ or UI/Vue modules.
 */

export const ACTIVITY_BRIDGE_CHANNEL = 'patmail-activity-v1' as const
export const ACTIVITY_PORT_NAME = 'patmail-activity' as const
export const ACTIVITY_PROTOCOL_VERSION = 1 as const
export const ACTIVITY_SUMMARY_STORAGE_KEY = 'patmail.activity.summary.v1' as const

export type BusinessActivityState =
  | 'INITIALIZING'
  | 'UNKNOWN'
  | 'RECOVERING'
  | 'RUNNING'
  | 'BUSY'
  | 'WAITING_USER'
  | 'IDLE'

export type SyncActivityState =
  | 'IDLE'
  | 'POLLING'
  | 'SYNCING'
  | 'PAUSED_BUSY'
  | 'PAUSED_AUTH'
  | 'OFFLINE'
  | 'DISABLED'

export type ConnectivityState = 'ONLINE' | 'OFFLINE' | 'UNKNOWN'

export type ActivityCategory =
  | 'workflow_run'
  | 'batch_import'
  | 'batch_export'
  | 'file_write'
  | 'wal_recovery'
  | 'download'
  | 'waiting_user'
  | 'background_task'

export interface ActivityPolicyParams {
  /** Minimum continuous IDLE seconds before polling or starting next batch. */
  idleGraceSeconds: number
  /** Lease TTL for an active record without heartbeat before transitioning to UNKNOWN/probing. */
  leaseTtlMs: number
  /** Probe window after entering UNKNOWN before confirming context dead. */
  probeTimeoutMs: number
  /** Hard upper bound after which an unrecoverable orphaned record is cleared to prevent zombie locks. */
  maxStaleRecoveryMs: number
  /** Maximum age of last successful contact before connectivity becomes UNKNOWN. */
  connectivityStaleMs: number
}

export const DEFAULT_ACTIVITY_POLICY_PARAMS: Readonly<ActivityPolicyParams> = Object.freeze({
  idleGraceSeconds: 120,
  leaseTtlMs: 90_000,
  probeTimeoutMs: 15_000,
  maxStaleRecoveryMs: 300_000,
  connectivityStaleMs: 45 * 60_000,
})

export interface ActivityRecord {
  readonly key: string
  readonly kind: 'run' | 'operation'
  readonly contextInstanceId: string
  readonly id: string
  readonly category: ActivityCategory
  readonly workflowId?: string
  readonly tabId?: number
  readonly generation: number
  readonly startedAtMs: number
  readonly lastSeenAtMs: number
  readonly leaseExpiresAtMs: number
  readonly state: 'active' | 'waiting_user' | 'unknown_probing'
  readonly probeStartedAtMs?: number
}

export interface ActivityContextSummary {
  readonly contextInstanceId: string
  readonly tabId?: number
  readonly lastSeenAtMs: number
  readonly connected: boolean
}

export interface PluginActivityState {
  readonly initialized: boolean
  readonly recoveryInProgress: boolean
  readonly records: Readonly<Record<string, ActivityRecord>>
  readonly contexts: Readonly<Record<string, ActivityContextSummary>>
  readonly idleSinceMs: number | null
  readonly syncState: SyncActivityState
  readonly activeSyncHolderId: string | null
  readonly lastServerContactAtMs: number | null
  readonly snapshotVersion: number
  readonly releasedTombstones: Readonly<Record<string, number>>
  readonly persistedUnresolvedCount: number
  readonly lastUpdatedAtMs: number
}

export interface PluginActivitySnapshot {
  readonly businessState: BusinessActivityState
  readonly activeRunCount: number
  readonly activeOperationCount: number
  readonly recoveryInProgress: boolean
  readonly idleSince: number | null
  readonly syncState: SyncActivityState
  readonly connectivity: ConnectivityState
  readonly policyEligibility: boolean
  readonly canPoll: boolean
  readonly canStartBatch: boolean
  readonly blockingReasons: readonly string[]
  readonly observedAt: number
  readonly snapshotVersion: number
  readonly lastServerContactAtMs: number | null
}

export interface ActivityDiagnosticReport {
  readonly snapshot: PluginActivitySnapshot
  readonly activeRecords: readonly ActivityRecord[]
  readonly contextCount: number
  readonly persistedUnresolvedCount: number
  readonly unknownProbingCount: number
  readonly staleRecoveryEligibleKeys: readonly string[]
}

export interface PersistedActivitySummary {
  readonly schemaVersion: 1
  readonly activeRecords: readonly ActivityRecord[]
  readonly idleSinceMs: number | null
  readonly savedAtMs: number
}

/**
 * Strictly typed, privacy-safe bridge envelope from extension pages to background.
 * Never carries user input, page titles, or raw exception messages.
 */
export type ActivityBridgeMessage =
  | {
      readonly channel: typeof ACTIVITY_BRIDGE_CHANNEL
      readonly protocolVersion: typeof ACTIVITY_PROTOCOL_VERSION
      readonly type: 'run_started'
      readonly contextInstanceId: string
      readonly runId: string
      readonly workflowId: string
      readonly generation?: number
      readonly atMs: number
    }
  | {
      readonly channel: typeof ACTIVITY_BRIDGE_CHANNEL
      readonly protocolVersion: typeof ACTIVITY_PROTOCOL_VERSION
      readonly type: 'run_finished'
      readonly contextInstanceId: string
      readonly runId: string
      readonly workflowId?: string
      readonly generation?: number
      readonly atMs: number
    }
  | {
      readonly channel: typeof ACTIVITY_BRIDGE_CHANNEL
      readonly protocolVersion: typeof ACTIVITY_PROTOCOL_VERSION
      readonly type: 'operation_started'
      readonly contextInstanceId: string
      readonly operationId: string
      readonly category: ActivityCategory
      readonly generation?: number
      readonly atMs: number
    }
  | {
      readonly channel: typeof ACTIVITY_BRIDGE_CHANNEL
      readonly protocolVersion: typeof ACTIVITY_PROTOCOL_VERSION
      readonly type: 'operation_finished'
      readonly contextInstanceId: string
      readonly operationId: string
      readonly generation?: number
      readonly atMs: number
    }
  | {
      readonly channel: typeof ACTIVITY_BRIDGE_CHANNEL
      readonly protocolVersion: typeof ACTIVITY_PROTOCOL_VERSION
      readonly type: 'heartbeat'
      readonly contextInstanceId: string
      readonly activeRunIds: readonly string[]
      readonly activeOperationIds: readonly string[]
      readonly atMs: number
    }
  | {
      readonly channel: typeof ACTIVITY_BRIDGE_CHANNEL
      readonly protocolVersion: typeof ACTIVITY_PROTOCOL_VERSION
      readonly type: 'context_closing'
      readonly contextInstanceId: string
      readonly atMs: number
    }

export function isValidActivityBridgeMessage(raw: unknown): raw is ActivityBridgeMessage {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const msg = raw as Record<string, unknown>
  if (msg.channel !== ACTIVITY_BRIDGE_CHANNEL) return false
  if (msg.protocolVersion !== ACTIVITY_PROTOCOL_VERSION) return false
  if (typeof msg.contextInstanceId !== 'string' || !msg.contextInstanceId || msg.contextInstanceId.length > 128) return false
  if (typeof msg.atMs !== 'number' || !Number.isFinite(msg.atMs)) return false
  const type = msg.type
  if (type === 'run_started' || type === 'run_finished') {
    return typeof msg.runId === 'string' && msg.runId.length > 0 && msg.runId.length <= 128
  }
  if (type === 'operation_started' || type === 'operation_finished') {
    return typeof msg.operationId === 'string' && msg.operationId.length > 0 && msg.operationId.length <= 128
  }
  if (type === 'heartbeat') {
    return Array.isArray(msg.activeRunIds) && Array.isArray(msg.activeOperationIds)
  }
  if (type === 'context_closing') return true
  return false
}

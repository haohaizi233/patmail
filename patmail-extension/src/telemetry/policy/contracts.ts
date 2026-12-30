/**
 * Versioned dynamic telemetry policy contracts (Phase 10.7).
 * Strictly data-only: no executable code, no arbitrary server URL override,
 * no sensitive field expansion.
 */

export interface ActiveDiagnosticPolicy {
  sessionId: string
  workflowId: string
  expiresAt: string
  stepTiming: boolean
  failureCategory: boolean
  httpStatus: boolean
  walState: boolean
  retries: boolean
}

export interface TelemetryPolicyNetworkRequests {
  enabled: boolean
  sampleRate: number
  recordUnscoped: boolean
  slowThresholdMs: number
  excludeHosts: string[]
}

export const DEFAULT_NETWORK_REQUESTS_POLICY: Readonly<TelemetryPolicyNetworkRequests> = Object.freeze({
  enabled: true,
  sampleRate: 1.0,
  recordUnscoped: true,
  slowThresholdMs: 3000,
  excludeHosts: [] as string[],
})

export interface TelemetryPolicyCollection {
  enabled: boolean
  workflowLifecycle: boolean
  stepLifecycle: boolean
  businessOutcomes: boolean
  errors: boolean
  wal: boolean
  performance: {
    enabled: boolean
    sampleRate: number
    slowThresholdMs: number
  }
  networkRequests?: TelemetryPolicyNetworkRequests
}

export interface TelemetryPolicySync {
  enabled: boolean
  timezone: string
  windowStart: string
  windowEnd: string
  jitterMinutes: number
  maxBatchEvents: number
  maxBatchBytes: number
  compression: 'gzip' | 'none'
  catchUpMissedWindow: boolean
}

export interface TelemetryPolicyRetry {
  initialDelayMs: number
  maxDelayMs: number
  multiplier: number
  jitterRatio: number
}

export interface TelemetryPolicyRetention {
  acknowledgedDays: number
  diagnosticDays: number
}

export interface TelemetryWorkflowPolicyOverride {
  enabled?: boolean
  sampleRate?: number
  diagnostic?: boolean
}

export type RemoteSyncCommandType = 'FLUSH_PENDING' | 'RECONCILE_RETAINED'

export interface TelemetryPolicyRemoteSync {
  enabled: boolean
  pollIntervalMinutes: number
  idleGraceSeconds: number
  busyRecheckMinutes: number
  defaultTtlMinutes: number
  maxRetries: number
  allowedCommandTypes: RemoteSyncCommandType[]
  maxBatchEvents: number
  maxBatchBytes: number
}

export const DEFAULT_REMOTE_SYNC_POLICY: Readonly<TelemetryPolicyRemoteSync> = Object.freeze({
  enabled: false,
  pollIntervalMinutes: 30,
  idleGraceSeconds: 120,
  busyRecheckMinutes: 5,
  defaultTtlMinutes: 240,
  maxRetries: 3,
  allowedCommandTypes: ['FLUSH_PENDING'] as RemoteSyncCommandType[],
  maxBatchEvents: 250,
  maxBatchBytes: 256 * 1024,
})

export interface TelemetryPolicyV1 {
  schemaVersion: 1
  policyId: string
  revision: number
  etag?: string
  status: 'draft' | 'validated' | 'published' | 'superseded' | 'rolled_back'
  collection: TelemetryPolicyCollection
  sync: TelemetryPolicySync
  retry: TelemetryPolicyRetry
  retention: TelemetryPolicyRetention
  remoteSync?: TelemetryPolicyRemoteSync
  workflowOverrides?: Record<string, TelemetryWorkflowPolicyOverride>
  activeDiagnostic?: ActiveDiagnosticPolicy | null
}

export const DEFAULT_RUNTIME_POLICY: Readonly<TelemetryPolicyV1> = Object.freeze({
  schemaVersion: 1,
  policyId: 'enterprise-default',
  revision: 0,
  etag: '"policy-revision-0"',
  status: 'published',
  collection: Object.freeze({
    enabled: true,
    workflowLifecycle: true,
    stepLifecycle: true,
    businessOutcomes: true,
    errors: true,
    wal: true,
    performance: Object.freeze({
      enabled: true,
      sampleRate: 0.25,
      slowThresholdMs: 3000,
    }),
    networkRequests: DEFAULT_NETWORK_REQUESTS_POLICY,
  }),
  sync: Object.freeze({
    enabled: true,
    timezone: 'Asia/Shanghai',
    windowStart: '12:00',
    windowEnd: '14:00',
    jitterMinutes: 90,
    maxBatchEvents: 250,
    maxBatchBytes: 256 * 1024,
    compression: 'gzip',
    catchUpMissedWindow: true,
  }),
  retry: Object.freeze({
    initialDelayMs: 30_000,
    maxDelayMs: 60 * 60 * 1000,
    multiplier: 2,
    jitterRatio: 0.2,
  }),
  retention: Object.freeze({
    acknowledgedDays: 7,
    diagnosticDays: 7,
  }),
  remoteSync: DEFAULT_REMOTE_SYNC_POLICY,
  workflowOverrides: Object.freeze({}),
  activeDiagnostic: null,
})

export { TELEMETRY_POLICY_STORAGE_KEY } from '../contracts/storage-keys'


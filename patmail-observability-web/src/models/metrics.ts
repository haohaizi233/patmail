export type IdentityMode = 'account_identity' | 'pseudonymous_user' | 'terminal_only' | 'mixed'

export type RunStatus =
  | 'success'
  | 'completed'
  | 'partial_success'
  | 'failed'
  | 'cancelled'
  | 'blocked'
  | 'interrupted'
  | 'no_op'
  | 'started'
  | 'running'
  | 'waiting_for_confirmation'
  | 'recovered'
  | 'skipped'
  | 'unknown'
  | 'missing_start'

export type RunGroup = 'counted' | 'all' | 'subflow' | 'orphan' | 'uncounted'

export type CompletenessStatus = 'complete' | 'missing_start' | 'missing_terminal' | 'in_progress'

export type DataState<T> =
  | { status: 'idle'; data: null; error: null; stale: false }
  | { status: 'loading'; data: T | null; error: null; stale: boolean }
  | { status: 'success'; data: T; error: null; stale: false }
  | { status: 'empty'; data: T | null; error: null; stale: false }
  | { status: 'partial'; data: T; error: string; stale: false }
  | { status: 'error'; data: T | null; error: string; stale: boolean }
  | { status: 'forbidden'; data: null; error: string; stale: false }

export interface VolumeByUnitItem {
  businessUnit: string
  measurementVersion: number
  workflowId: string
  metricId: string
  verified: number
  failed: number
  pending: number
  skipped: number
  detected: number
  processed: number
  unknown: number
  failureAttempts: number
}

export interface ComparisonDelta {
  previous: number | null
  current: number | null
  absoluteDelta: number | null
  relativePct: number | null
  percentagePoints: number | null
  status: 'up' | 'down' | 'flat' | 'new' | 'unavailable'
  label: string
}

export interface DataQualityMeta {
  status: 'good' | 'warning' | 'degraded' | 'unknown'
  unclassifiedEventCount: number
  incompleteContractEventCount: number
  unavailableContractEventCount: number
  catalogPendingApprovalEventCount: number
  catalogSnapshotConsistent: boolean
  catalogRecoveryPending: boolean
  missingTerminalRuns: number
  projectionDriftCount: number | null
  syncedInstallations: number
  totalInstallations: number
  unsyncedInstallations: number
  offlineInstallations: number
  syncFailedInstallations: number
  notes: string[]
}

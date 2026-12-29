export const DEFAULT_SYNC_WINDOW_TIMEZONES: readonly string[]

export interface SyncWindowSpec {
  timezone: string
  windowStart: string
  windowEnd: string
}

export interface ActiveSyncWindowOptions {
  beforeMinutes?: number
  afterMinutes?: number
  nowMs?: number
  preferredTimezones?: readonly string[]
}

export interface MissedSyncWindowOptions {
  startOffsetMinutes?: number
  endOffsetMinutes?: number
  minRemainingDayMinutes?: number
  nowMs?: number
  preferredTimezones?: readonly string[]
}

export function buildActiveSyncWindow(options?: ActiveSyncWindowOptions): SyncWindowSpec
export function buildMissedSyncWindow(options?: MissedSyncWindowOptions): SyncWindowSpec

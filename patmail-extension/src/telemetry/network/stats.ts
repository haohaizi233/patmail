/**
 * Lightweight, allocation-free monotonic counters for network telemetry observer health.
 */

export interface NetworkObserverStats {
  observedRequests: number
  skippedDisabled: number
  pageWorldExecutions: number
  pageWorldRecordsDrained: number
  pageWorldDrainTimeouts: number
  contentBatchesReceived: number
  contentRecordsReceived: number
}

const stats: NetworkObserverStats = {
  observedRequests: 0,
  skippedDisabled: 0,
  pageWorldExecutions: 0,
  pageWorldRecordsDrained: 0,
  pageWorldDrainTimeouts: 0,
  contentBatchesReceived: 0,
  contentRecordsReceived: 0,
}

export function recordNetworkObserverStat(key: keyof NetworkObserverStats, delta = 1): void {
  if (delta > 0) {
    stats[key] += delta
  }
}

export function getNetworkObserverStats(): NetworkObserverStats {
  return { ...stats }
}

export function resetNetworkObserverStatsForTests(): void {
  stats.observedRequests = 0
  stats.skippedDisabled = 0
  stats.pageWorldExecutions = 0
  stats.pageWorldRecordsDrained = 0
  stats.pageWorldDrainTimeouts = 0
  stats.contentBatchesReceived = 0
  stats.contentRecordsReceived = 0
}

import type { AnalyticsOverviewResponse, WorkflowRankingResponse } from '../models/analytics'
import type { OverviewMetrics } from './api'

/**
 * Backward-compatible adapters for Phase 12.0 server/mock payloads.
 */
export function adaptLegacyOverview(legacy: OverviewMetrics): AnalyticsOverviewResponse {
  const total = Math.max(0, Number(legacy.totalRuns) || 0)
  const completed = Math.max(0, Number(legacy.workflowCompletedCount) || 0)
  const partial = Math.max(0, Number(legacy.workflowPartialCount) || 0)
  const failed = Math.max(0, Number(legacy.workflowFailedCount) || 0)
  return {
    organizationId: legacy.organizationId || '',
    reportTimezone: legacy.reportTimezone || 'Asia/Shanghai',
    metricDefinitionsVersion: 'legacy-fallback',
    generatedAt: new Date().toISOString(),
    dataAsOf: legacy.lastDataSyncedAt ?? null,
    effectiveFilter: {},
    comparisonRange: null,
    identityMode: legacy.identityMode ?? ((legacy.activeUsers ?? 0) > 0 ? 'pseudonymous_user' : 'terminal_only'),
    dataQuality: {
      status: legacy.catalogSnapshotConsistent === false ? 'degraded' : 'good',
      unclassifiedEventCount: legacy.unclassifiedEventCount ?? 0,
      incompleteContractEventCount: legacy.incompleteContractEventCount ?? 0,
      unavailableContractEventCount: legacy.unavailableContractEventCount ?? 0,
      catalogPendingApprovalEventCount: 0,
      catalogSnapshotConsistent: legacy.catalogSnapshotConsistent ?? true,
      catalogRecoveryPending: legacy.catalogRecoveryPending ?? false,
      missingTerminalRuns: 0,
      projectionDriftCount: 0,
      syncedInstallations: legacy.syncedInstallations ?? 0,
      totalInstallations: legacy.totalInstallations ?? 0,
      unsyncedInstallations: legacy.unsyncedInstallations ?? 0,
      offlineInstallations: legacy.unsyncedInstallations ?? 0,
      syncFailedInstallations: 0,
      notes: [],
    },
    coverage: {
      catalogWorkflowCount: 0,
      activeWorkflowCount: 0,
      newWorkflowCount: 0,
      coverageRate: null,
      measuredWorkflowCount: 0,
      baselinedWorkflowCount: 0,
    },
    current: {
      totalRuns: total,
      pageVisitCount: legacy.pageVisitCount ?? 0,
      workflowCompletedCount: completed,
      workflowPartialCount: partial,
      workflowFailedCount: failed,
      workflowCancelledCount: legacy.workflowCancelledCount ?? 0,
      workflowBlockedCount: legacy.workflowBlockedCount ?? 0,
      workflowInterruptedCount: legacy.workflowInterruptedCount ?? 0,
      noOpRunCount: legacy.noOpRunCount ?? 0,
      unknownOutcomeRunCount: legacy.unknownOutcomeRunCount ?? 0,
      incompleteRunCount: 0,
      subWorkflowRunCount: 0,
      activeTerminals: legacy.activeTerminals ?? 0,
      activeUsers: legacy.activeUsers ?? 0,
      confirmedOperationCount: legacy.confirmedOperationCount ?? 0,
      measurementFactCount: legacy.measurementFactCount ?? 0,
      verifiedItems: legacy.verifiedItems ?? 0,
      failedItems: legacy.failedItems ?? 0,
      pendingItems: legacy.pendingItems ?? 0,
      skippedItems: legacy.skippedItems ?? 0,
      unknownItems: legacy.unknownItems ?? 0,
      automationWallClockHours: legacy.automationWallClockHours ?? 0,
      baselineWorkloadHours: legacy.baselineWorkloadHours ?? null,
      humanInterventionHours: legacy.humanInterventionHours ?? null,
      estimatedNetLaborSavedHours: legacy.estimatedNetLaborSavedHours ?? null,
      estimatedSavedHours: legacy.estimatedSavedHours ?? null,
      completedRate: total > 0 ? completed / total : null,
      partialRate: total > 0 ? partial / total : null,
      failedRate: total > 0 ? failed / total : null,
      volumeByUnit: legacy.volumeByUnit ?? [],
    },
    deltas: null,
    attentionItems: [],
    sparkline: [],
  }
}

export interface LegacyWorkflowMetricsItem {
  workflowId: string
  categoryId: string
  runCount: number
  activeUsers: number
  confirmedSuccessRate: number | null
  avgDurationMs: number
  p50DurationMs: number
  p95DurationMs: number
  errorCount: number
}

export function adaptLegacyWorkflowRanking(items: readonly LegacyWorkflowMetricsItem[]): WorkflowRankingResponse {
  return {
    organizationId: '',
    reportTimezone: 'Asia/Shanghai',
    generatedAt: new Date().toISOString(),
    dataAsOf: null,
    summary: {
      catalogCount: items.length,
      activeCount: items.filter(w => w.runCount > 0).length,
      measuredCount: 0,
      baselinedCount: 0,
      anomalousCount: 0,
      pendingConfigCount: 0,
    },
    items: items.map(w => ({
      workflowId: w.workflowId,
      displayName: w.workflowId,
      categoryId: w.categoryId,
      status: w.runCount > 0 ? 'active_used' : 'registered_unused',
      runCount: w.runCount,
      activeTerminals: 0,
      activeUsers: w.activeUsers,
      groupIdentityMode: w.activeUsers > 0 ? 'pseudonymous_user' : 'terminal_only',
      completedCount: 0,
      partialCount: 0,
      failedCount: 0,
      otherCount: w.runCount,
      completedRate: w.confirmedSuccessRate,
      partialRate: null,
      failedRate: null,
      avgDurationMs: w.avgDurationMs,
      p50DurationMs: w.p50DurationMs,
      p95DurationMs: w.p95DurationMs,
      errorAffectedRuns: w.errorCount,
      errorCount: w.errorCount,
      operationCount: 0,
      volumeByUnit: [],
      hasMeasurementConfig: false,
      hasApprovedBaseline: false,
      baselineWorkloadHours: null,
      estimatedSavedHours: null,
      comparisonDelta: null,
      sufficientSample: w.runCount >= 10,
    })),
  }
}

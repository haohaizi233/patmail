import { getDiscoverySnapshot } from '../discovery/plan-builder'
import { emitTelemetryEvent } from '../core/runtime-singleton'
import type { WorkflowDomainEvent, WorkflowObserver } from './bus'

/**
 * Decoupled telemetry observer subscribing to WorkflowLifecycleBus.
 * Converts domain lifecycle events into TelemetryEventV1 using the cached discovery plan.
 */
export function createTelemetryWorkflowObserver(options?: {
  getPolicyRevision?: () => number
  isWorkflowEnabled?: (workflowId: string) => boolean
}): WorkflowObserver {
  return {
    onWorkflowEvent(event: Readonly<WorkflowDomainEvent>): void {
      if (event.type === 'workflow.opened') {
        if (options?.isWorkflowEnabled && !options.isWorkflowEnabled(event.workflowId)) return
        const plan = getDiscoverySnapshot().plans.get(event.workflowId)
        emitTelemetryEvent({
          eventType: 'workflow.opened',
          eventClass: 'audit',
          severity: 'info',
          source: 'extension',
          workflow: {
            workflowId: event.workflowId,
            categoryId: event.categoryId ?? plan?.categoryId,
          },
          attributes: {
            visitId: event.visitId,
            ...(plan
              ? {
                  businessUnit: plan.businessUnit,
                  runtimeType: plan.runtimeType,
                  operationType: plan.operationType,
                  profileId: plan.profileId,
                  profileVersion: plan.profileVersion,
                  measurementVersion: plan.measurementVersion,
                  resolutionSource: plan.resolutionSource,
                }
              : {}),
          },
        })
        return
      }

      if (options?.isWorkflowEnabled && !options.isWorkflowEnabled(event.context.workflowId)) return
      const plan = getDiscoverySnapshot().plans.get(event.context.workflowId)
      const policyRevision = event.context.policyRevision ?? options?.getPolicyRevision?.()

      if (event.type === 'business.item.result') {
        emitTelemetryEvent({
          eventType: `business.item.${event.fact.outcome}`,
          eventClass: 'audit',
          severity: event.fact.outcome === 'failed' ? 'warning' : 'info',
          source: 'extension',
          workflow: {
            workflowId: event.context.workflowId,
            categoryId: event.context.categoryId ?? plan?.categoryId,
            runId: event.context.runId,
            attemptId: event.context.attemptId,
            ...(event.context.parentRunId ? { parentRunId: event.context.parentRunId } : {}),
          },
          trace: { traceId: event.context.traceId },
          outcome: {
            status: event.fact.outcome === 'failed' ? 'failed' : event.fact.outcome === 'skipped' ? 'skipped' : event.fact.outcome === 'unknown' ? 'unknown' : 'success',
            certainty: event.fact.certainty,
          },
          metrics: { itemCount: event.fact.count },
          attributes: {
            businessUnit: event.fact.unit,
            ...(event.fact.operationId ? { operationId: event.fact.operationId } : {}),
            ...(event.fact.businessItemId ? { businessItemId: event.fact.businessItemId } : {}),
            ...(policyRevision !== undefined ? { policyRevision } : {}),
            ...(plan ? { profileId: plan.profileId, profileVersion: plan.profileVersion, measurementVersion: plan.measurementVersion } : {}),
            ...(event.attributes ?? {}),
          },
        })
        return
      }
    },
  }
}

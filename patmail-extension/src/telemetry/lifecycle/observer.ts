import { getDiscoverySnapshot } from '../discovery/plan-builder'
import { classifyTelemetryError } from '../core/sdk'
import type { TelemetryEventInput } from '../contracts/events'
import { getMeasurementProfile } from '../profiles/registry'
import type { WorkflowDomainEvent, WorkflowObserver } from '../../workflow/runtime/lifecycle-events'
import { buildErrorFingerprint } from '../redaction/sanitizer'

/**
 * Decoupled telemetry observer subscribing to the single WorkflowLifecycleBus.
 * Converts ALL domain lifecycle events into TelemetryEventV1 using:
 * - the cached dynamic discovery snapshot (zero hardcoded workflow list)
 * - real MeasurementProfile.normalize() for business outcomes (R06)
 * - TelemetryClient's CollectionGate for policy enforcement (R01)
 */
export function createTelemetryWorkflowObserver(options: {
  emit: (event: TelemetryEventInput) => void
  getPolicyRevision?: () => number
  isWorkflowEnabled?: (workflowId: string) => boolean
}): WorkflowObserver {
  const emitTelemetryEvent = options.emit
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

      const ctx = event.context
      if (options?.isWorkflowEnabled && !options.isWorkflowEnabled(ctx.workflowId)) return
      const plan = getDiscoverySnapshot().plans.get(ctx.workflowId)
      const policyRevision = ctx.policyRevision ?? options?.getPolicyRevision?.()

      if (event.type === 'workflow.started') {
        emitTelemetryEvent({
          eventType: 'workflow.started',
          eventClass: 'audit',
          severity: 'info',
          source: 'extension',
          workflow: {
            workflowId: ctx.workflowId,
            categoryId: ctx.categoryId ?? plan?.categoryId,
            runId: ctx.runId,
            attemptId: ctx.attemptId,
            ...(ctx.parentRunId ? { parentRunId: ctx.parentRunId } : {}),
          },
          trace: { traceId: ctx.traceId },
          outcome: { status: 'started', certainty: 'not_applicable' },
          attributes: {
            rootRunId: ctx.rootRunId,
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
            ...(policyRevision !== undefined ? { policyRevision } : {}),
          },
        })
        return
      }

      if (
        event.type === 'workflow.completed' ||
        event.type === 'workflow.failed' ||
        event.type === 'workflow.cancelled' ||
        event.type === 'workflow.blocked' ||
        event.type === 'workflow.interrupted' ||
        event.type === 'workflow.partially_completed'
      ) {
        const classified = event.error !== undefined ? classifyTelemetryError(event.error) : undefined
        const status = event.status
        const severity =
          status === 'failed'
            ? 'error'
            : status === 'partial_success' || status === 'blocked'
              ? 'warning'
              : 'info'
        emitTelemetryEvent({
          eventType: event.type,
          eventClass: 'audit',
          severity,
          source: 'extension',
          workflow: {
            workflowId: ctx.workflowId,
            categoryId: ctx.categoryId ?? plan?.categoryId,
            runId: ctx.runId,
            attemptId: ctx.attemptId,
            ...(ctx.parentRunId ? { parentRunId: ctx.parentRunId } : {}),
          },
          trace: { traceId: ctx.traceId },
          outcome: {
            status,
            ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
            ...(classified ? { errorCode: classified.errorCode, errorCategory: classified.errorCategory } : {}),
            certainty: status === 'unknown' ? 'unconfirmed' : 'confirmed',
          },
          metrics: event.metrics,
          attributes: {
            rootRunId: ctx.rootRunId,
            ...(plan
              ? {
                  businessUnit: plan.businessUnit,
                  profileId: plan.profileId,
                  profileVersion: plan.profileVersion,
                  measurementVersion: plan.measurementVersion,
                }
              : {}),
            ...(classified ? { stackSignature: classified.stackSignature, recoverable: classified.recoverable } : {}),
            ...(policyRevision !== undefined ? { policyRevision } : {}),
            ...(event.attributes ?? {}),
          },
        })
        return
      }

      if (event.type === 'step.started') {
        emitTelemetryEvent({
          eventType: 'step.started',
          eventClass: 'performance',
          severity: 'info',
          source: 'extension',
          workflow: {
            workflowId: ctx.workflowId,
            categoryId: ctx.categoryId ?? plan?.categoryId,
            runId: ctx.runId,
            attemptId: ctx.attemptId,
          },
          trace: {
            traceId: ctx.traceId,
            spanId: event.spanId,
            stepId: event.stepId,
            capabilityId: event.capabilityId,
          },
          outcome: { status: 'started' },
          attributes: policyRevision !== undefined ? { policyRevision } : undefined,
        })
        return
      }

      if (event.type === 'step.completed') {
        emitTelemetryEvent({
          eventType: 'step.completed',
          eventClass: 'performance',
          severity: 'info',
          source: 'extension',
          workflow: {
            workflowId: ctx.workflowId,
            categoryId: ctx.categoryId ?? plan?.categoryId,
            runId: ctx.runId,
            attemptId: ctx.attemptId,
          },
          trace: {
            traceId: ctx.traceId,
            spanId: event.spanId,
            stepId: event.stepId,
          },
          outcome: {
            status: 'success',
            ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
          },
          attributes: {
            ...(policyRevision !== undefined ? { policyRevision } : {}),
            ...(event.attributes ?? {}),
          },
        })
        return
      }

      if (event.type === 'step.failed') {
        const classified = classifyTelemetryError(event.error)
        const fingerprint = buildErrorFingerprint({
          workflowId: ctx.workflowId,
          errorCategory: classified.errorCategory,
          errorCode: classified.errorCode,
          componentId: event.stepId,
          stackSignature: classified.stackSignature,
        })
        emitTelemetryEvent({
          eventType: 'step.failed',
          eventClass: 'diagnostic',
          severity: classified.errorCategory === 'USER_CANCELLED' ? 'info' : 'error',
          source: 'extension',
          workflow: {
            workflowId: ctx.workflowId,
            categoryId: ctx.categoryId ?? plan?.categoryId,
            runId: ctx.runId,
            attemptId: ctx.attemptId,
          },
          trace: {
            traceId: ctx.traceId,
            spanId: event.spanId,
            stepId: event.stepId,
          },
          outcome: {
            status: classified.errorCategory === 'USER_CANCELLED' ? 'cancelled' : 'failed',
            ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
            errorCode: classified.errorCode,
            errorCategory: classified.errorCategory,
          },
          attributes: {
            componentId: event.stepId,
            stackSignature: classified.stackSignature,
            recoverable: classified.recoverable,
            stage: fingerprint,
            ...(policyRevision !== undefined ? { policyRevision } : {}),
          },
        })
        return
      }

      if (event.type === 'business.item.result') {
        const profile = getMeasurementProfile(plan?.profileId)
        const facts = profile.normalize(
          {
            resultStatus: event.result.resultStatus,
            outcome: event.result.outcome,
            count: event.result.count,
            operationId: event.result.operationId ?? ctx.operationId,
            businessItemId: event.result.businessItemId,
          },
          event.result.unit ?? plan?.businessUnit
        )
        for (const fact of facts) {
          emitTelemetryEvent({
            eventType: `business.item.${fact.outcome}`,
            eventClass: 'audit',
            severity: fact.outcome === 'failed' ? 'warning' : 'info',
            source: 'extension',
            workflow: {
              workflowId: ctx.workflowId,
              categoryId: ctx.categoryId ?? plan?.categoryId,
              runId: ctx.runId,
              attemptId: ctx.attemptId,
              ...(ctx.parentRunId ? { parentRunId: ctx.parentRunId } : {}),
            },
            trace: { traceId: ctx.traceId },
            outcome: {
              status:
                fact.outcome === 'failed'
                  ? 'failed'
                  : fact.outcome === 'skipped'
                    ? 'skipped'
                    : fact.outcome === 'unknown'
                      ? 'unknown'
                      : 'success',
              certainty: fact.certainty,
            },
            metrics: { itemCount: fact.count },
            attributes: {
              businessUnit: fact.unit,
              ...(fact.operationId ? { operationId: fact.operationId } : {}),
              ...(fact.businessItemId ? { businessItemId: fact.businessItemId } : {}),
              ...(event.result.reasonCode ? { reason: event.result.reasonCode } : {}),
              ...(policyRevision !== undefined ? { policyRevision } : {}),
              profileId: profile.id,
              profileVersion: profile.version,
              measurementVersion: plan?.measurementVersion ?? profile.version,
              ...(event.attributes ?? {}),
            },
          })
        }
      }
    },
  }
}

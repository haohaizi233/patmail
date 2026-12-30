import { getDiscoverySnapshot } from '../discovery/plan-builder'
import { classifyTelemetryError } from '../core/sdk'
import { popActiveRunContext, pushActiveRunContext } from '../core/run-context'
import type { TelemetryActorInfo, TelemetryErrorCategory, TelemetryEventInput } from '../contracts/events'
import { MeasurementSnapshotStore, resolveMeasurementForResult } from '../measurement/contract-resolver'
import { getMeasurementProfile } from '../profiles/registry'
import type { WorkflowDomainEvent, WorkflowExecutionContext, WorkflowObserver } from '../../workflow/runtime/lifecycle-events'

function actorFromContext(ctx: WorkflowExecutionContext): TelemetryActorInfo | undefined {
  const snap = ctx.identitySnapshot
  if (!snap) return undefined
  return {
    ...(snap.sourceSystemId ? { sourceSystemId: snap.sourceSystemId } : {}),
    ...(snap.subjectRef ? { subjectRef: snap.subjectRef } : {}),
    ...(snap.bindingVersion !== undefined ? { bindingVersion: snap.bindingVersion } : {}),
    ...(snap.departmentObservationRef ? { departmentObservationRef: snap.departmentObservationRef } : {}),
    attributionState: snap.state,
  }
}
import { buildErrorFingerprint } from '../redaction/sanitizer'
import {
  BUSINESS_PERIOD_RE,
  OPERATION_SEMANTIC_RE,
  OUTCOME_KEY_RE,
  deriveOpaqueBusinessItemId,
  deriveStableOutcomeKey,
} from '../redaction/outcome-key'

/**
 * Decoupled telemetry observer subscribing to the single WorkflowLifecycleBus.
 * Converts ALL domain lifecycle events into TelemetryEventV1 using:
 * - the cached dynamic discovery snapshot (zero hardcoded workflow list)
 * - real MeasurementProfile.normalize() for business outcomes (R06)
 * - TelemetryClient's CollectionGate for policy enforcement (R01)
 */
export interface TrackDownloadReceiptRequest {
  readonly operationId: string
  readonly runId: string
  readonly traceId: string
  readonly workflowId: string
  readonly metricId: string
  readonly businessUnit: string
  readonly measurementVersion: number
  readonly downloadId: number
  readonly state: 'generated' | 'download_started'
  readonly actor?: TelemetryActorInfo
}

export function createTelemetryWorkflowObserver(options: {
  emit: (event: TelemetryEventInput) => void
  getPolicyRevision?: () => number
  isWorkflowEnabled?: (workflowId: string) => boolean
  snapshotStore?: MeasurementSnapshotStore
  onTrackDownloadReceipt?: (receipt: TrackDownloadReceiptRequest) => void
}): WorkflowObserver {
  const emitTelemetryEvent = options.emit
  const snapshots = options.snapshotStore ?? new MeasurementSnapshotStore()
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
      const isTerminalWorkflowEvent =
        event.type === 'workflow.completed' ||
        event.type === 'workflow.failed' ||
        event.type === 'workflow.cancelled' ||
        event.type === 'workflow.blocked' ||
        event.type === 'workflow.interrupted' ||
        event.type === 'workflow.partially_completed'
      const workflowEnabled = !options?.isWorkflowEnabled || options.isWorkflowEnabled(ctx.workflowId)
      if (!workflowEnabled) {
        // CR-02: Always clean up run context & measurement snapshot on terminal events even if collection was disabled mid-run.
        if (isTerminalWorkflowEvent) {
          snapshots.release(ctx.runId)
          popActiveRunContext(ctx.workflowId, ctx.runId)
        }
        return
      }
      const snapshot = snapshots.get(ctx.runId)
      const discoverySnap = snapshot ? undefined : getDiscoverySnapshot()
      const plan = snapshot?.plan ?? discoverySnap?.plans.get(ctx.workflowId)
      const policyRevision = ctx.policyRevision ?? snapshot?.policyRevision ?? options?.getPolicyRevision?.()

      if (event.type === 'workflow.started') {
        pushActiveRunContext({
          schemaVersion: 1,
          runId: ctx.runId,
          traceId: ctx.traceId,
          workflowId: ctx.workflowId,
          categoryId: ctx.categoryId ?? plan?.categoryId,
          attemptId: ctx.attemptId,
          ...(ctx.parentRunId ? { parentRunId: ctx.parentRunId } : {}),
          rootRunId: ctx.rootRunId,
          ...(policyRevision !== undefined ? { policyRevision } : {}),
          startedAt: ctx.startedAt,
        })
        if (plan) {
          snapshots.bind(ctx.runId, {
            workflowId: ctx.workflowId,
            measurementVersion: plan.measurementVersion,
            profileId: plan.profileId,
            profileVersion: plan.profileVersion,
            policyRevision,
            registryRevision: ctx.registryRevision ?? discoverySnap?.revision,
            plan,
          })
        }
        const actor = actorFromContext(ctx)
        emitTelemetryEvent({
          eventType: 'workflow.started',
          eventClass: 'audit',
          severity: 'info',
          source: 'extension',
          ...(actor ? { actor } : {}),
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
        const evAttrs = (event.attributes ?? {}) as Record<string, unknown>
        const attrErrorCode = typeof evAttrs.errorCode === 'string' && evAttrs.errorCode.trim() ? evAttrs.errorCode.trim() : undefined
        const attrErrorCategory = typeof evAttrs.errorCategory === 'string' && evAttrs.errorCategory.trim() ? (evAttrs.errorCategory.trim() as TelemetryErrorCategory) : undefined
        const attrStepId = typeof evAttrs.stepId === 'string' && evAttrs.stepId.trim() ? evAttrs.stepId.trim() : undefined
        const resolvedErrorCode = attrErrorCode ?? classified?.errorCode
        const resolvedErrorCategory = attrErrorCategory ?? classified?.errorCategory
        const status = event.status
        const severity =
          status === 'failed'
            ? 'error'
            : status === 'partial_success' || status === 'blocked'
              ? 'warning'
              : 'info'
        const actor = actorFromContext(ctx)
        emitTelemetryEvent({
          eventType: event.type,
          eventClass: 'audit',
          severity,
          source: 'extension',
          ...(actor ? { actor } : {}),
          workflow: {
            workflowId: ctx.workflowId,
            categoryId: ctx.categoryId ?? plan?.categoryId,
            runId: ctx.runId,
            attemptId: ctx.attemptId,
            ...(ctx.parentRunId ? { parentRunId: ctx.parentRunId } : {}),
          },
          trace: {
            traceId: ctx.traceId,
            ...(attrStepId ? { stepId: attrStepId } : {}),
          },
          outcome: {
            status,
            ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
            ...(resolvedErrorCode ? { errorCode: resolvedErrorCode } : {}),
            ...(resolvedErrorCategory ? { errorCategory: resolvedErrorCategory } : {}),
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
            ...(status === 'failed' && !resolvedErrorCode && !resolvedErrorCategory ? { evidenceGap: 'missing_error_details' } : {}),
            ...(event.attributes ?? {}),
          },
        })
        snapshots.release(ctx.runId)
        popActiveRunContext(ctx.workflowId, ctx.runId)
        return
      }

      if (event.type === 'step.started') {
        const actor = actorFromContext(ctx)
        emitTelemetryEvent({
          eventType: 'step.started',
          eventClass: 'performance',
          severity: 'info',
          source: 'extension',
          ...(actor ? { actor } : {}),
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
        const actor = actorFromContext(ctx)
        emitTelemetryEvent({
          eventType: 'step.completed',
          eventClass: 'performance',
          severity: 'info',
          source: 'extension',
          ...(actor ? { actor } : {}),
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
        const actor = actorFromContext(ctx)
        emitTelemetryEvent({
          eventType: 'step.failed',
          eventClass: 'diagnostic',
          severity: classified.errorCategory === 'USER_CANCELLED' ? 'info' : 'error',
          source: 'extension',
          ...(actor ? { actor } : {}),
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
        const legacyUnitAttr = event.attributes?.unit
        const resolved = resolveMeasurementForResult(plan, event.result, legacyUnitAttr)
        if (!resolved.ok) {
          snapshots.recordRejection(resolved.errorCode)
          return
        }
        const safeExtraAttrs = event.attributes
          ? Object.fromEntries(Object.entries(event.attributes).filter(([k]) => k !== 'unit'))
          : undefined
        const def = resolved.definition
        const profile = getMeasurementProfile(plan?.profileId)
        const facts = profile.normalize(
          {
            resultStatus: resolved.effectiveResultStatus,
            outcome: resolved.effectiveOutcome,
            count: resolved.count,
            operationId: event.result.operationId ?? ctx.operationId,
            businessItemId: event.result.businessItemId,
          },
          def.unit
        )
        for (const fact of facts) {
          const isPending = resolved.isPending
          const actor = actorFromContext(ctx)
          const rawSemantic = typeof safeExtraAttrs?.operationSemantic === 'string'
            ? safeExtraAttrs.operationSemantic.trim().toLowerCase()
            : ''
          const fallbackSemantic = `verified_${def.metricId}`.toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 64)
          const operationSemantic = OPERATION_SEMANTIC_RE.test(rawSemantic)
            ? rawSemantic
            : OPERATION_SEMANTIC_RE.test(fallbackSemantic)
              ? fallbackSemantic
              : 'verified'
          const rawPeriod = typeof safeExtraAttrs?.businessPeriod === 'string' ? safeExtraAttrs.businessPeriod.trim() : ''
          // CR-07: Default to period-invariant 'all' when no explicit business period is provided
          // so cross-month repeat verification of the same business item stays deduplicated.
          const businessPeriod = BUSINESS_PERIOD_RE.test(rawPeriod) ? rawPeriod : 'all'
          const rawOutcomeKey = typeof safeExtraAttrs?.outcomeKey === 'string' ? safeExtraAttrs.outcomeKey.trim() : ''
          // CR-07: Never attach a single outcomeKey to an aggregate summary record (count > 1).
          const outcomeKey =
            fact.count === 1 && OUTCOME_KEY_RE.test(rawOutcomeKey)
              ? rawOutcomeKey
              : fact.count === 1 && fact.businessItemId && !isPending && fact.outcome === 'verified'
                ? deriveStableOutcomeKey({
                    sourceSystemId: actor?.sourceSystemId,
                    workflowId: ctx.workflowId,
                    metricId: def.metricId,
                    businessUnit: def.unit,
                    measurementVersion: def.measurementVersion,
                    operationSemantic,
                    businessPeriod,
                    stableBusinessId: fact.businessItemId,
                  })
                : null
          const opaqueBusinessItemId = fact.businessItemId
            ? deriveOpaqueBusinessItemId(ctx.workflowId, fact.businessItemId)
            : undefined
          emitTelemetryEvent({
            eventType: isPending ? 'business.item.pending' : `business.item.${fact.outcome}`,
            eventClass: 'audit',
            severity: fact.outcome === 'failed' ? 'warning' : 'info',
            source: 'extension',
            ...(actor ? { actor } : {}),
            workflow: {
              workflowId: ctx.workflowId,
              categoryId: ctx.categoryId ?? plan?.categoryId,
              runId: ctx.runId,
              attemptId: ctx.attemptId,
              ...(ctx.parentRunId ? { parentRunId: ctx.parentRunId } : {}),
            },
            trace: { traceId: ctx.traceId },
            outcome: {
              status: isPending
                ? 'waiting_for_confirmation'
                : fact.outcome === 'failed'
                  ? 'failed'
                  : fact.outcome === 'skipped'
                    ? 'skipped'
                    : fact.outcome === 'unknown'
                      ? 'unknown'
                      : 'success',
              certainty: isPending ? 'unconfirmed' : fact.certainty,
            },
            metrics: { itemCount: fact.count },
            attributes: {
              ...(safeExtraAttrs ?? {}),
              businessUnit: def.unit,
              unitLabel: def.unitLabel,
              metricId: def.metricId,
              measurementAggregation: def.aggregation,
              measurementConfirmation: def.confirmation,
              ...(fact.operationId ? { operationId: fact.operationId } : {}),
              ...(opaqueBusinessItemId ? { businessItemId: opaqueBusinessItemId } : {}),
              ...(actor?.sourceSystemId ? { sourceSystemId: actor.sourceSystemId } : {}),
              operationSemantic,
              businessPeriod,
              ...(outcomeKey ? { outcomeKey } : {}),
              ...(event.result.confirmationId ? { confirmationId: event.result.confirmationId } : {}),
              ...(event.result.reasonCode ? { reason: event.result.reasonCode } : {}),
              ...(policyRevision !== undefined ? { policyRevision } : {}),
              profileId: profile.id,
              profileVersion: profile.version,
              measurementVersion: def.measurementVersion,
            },
          })
        }
        const extReceipt = event.result.externalReceipt
        if (
          extReceipt &&
          extReceipt.kind === 'chrome_download' &&
          options.onTrackDownloadReceipt &&
          (event.result.operationId ?? ctx.operationId) &&
          (!options.isWorkflowEnabled || options.isWorkflowEnabled(ctx.workflowId))
        ) {
          try {
            const actor = actorFromContext(ctx)
            options.onTrackDownloadReceipt({
              operationId: String(event.result.operationId ?? ctx.operationId),
              runId: ctx.runId,
              traceId: ctx.traceId,
              workflowId: ctx.workflowId,
              metricId: def.metricId,
              businessUnit: def.unit,
              measurementVersion: def.measurementVersion,
              downloadId: extReceipt.downloadId,
              state: extReceipt.state,
              ...(actor ? { actor } : {}),
            })
          } catch {
            // Observer isolation: receipt tracking errors never affect business execution.
          }
        }
      }
    },
  }
}

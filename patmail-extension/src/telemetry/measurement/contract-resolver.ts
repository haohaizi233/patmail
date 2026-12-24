import type { MeasurementDefinition } from '../../workflow/registry/types'
import type { WorkflowBusinessResult } from '../../workflow/runtime/lifecycle-events'
import type { ResolvedTelemetryPlan } from '../discovery/plan-builder'

export interface MeasurementPlanSnapshot {
  readonly workflowId: string
  readonly measurementVersion: number
  readonly profileId: string
  readonly profileVersion: number
  readonly policyRevision?: number
  readonly registryRevision?: number
  readonly plan: ResolvedTelemetryPlan
}

export type MeasurementResolutionErrorCode =
  | 'invalid_count'
  | 'non_integer_count'
  | 'unregistered_metric'
  | 'unregistered_unit'
  | 'metric_unit_conflict'
  | 'unsupported_measurement_version'

export type MeasurementResolutionResult =
  | {
      readonly ok: true
      readonly definition: MeasurementDefinition
      readonly count: number
      readonly effectiveResultStatus?: string
      readonly effectiveOutcome?: WorkflowBusinessResult['outcome']
      readonly isPending: boolean
    }
  | {
      readonly ok: false
      readonly errorCode: MeasurementResolutionErrorCode
      readonly detail: string
    }

const DEFAULT_MAX_MEASUREMENT_VERSION = 100

/**
 * Resolve and validate a workflow business result against a frozen ResolvedTelemetryPlan.
 *
 * Safety invariants:
 * - Rejects negative, NaN, Infinity, or non-integer counts.
 * - Rejects unregistered metricIds or unregistered free-form unit strings.
 * - Rejects conflicting metricId + unit combinations.
 * - Maps status='pending' to unconfirmed unknown (never verified).
 */
export function resolveMeasurementForResult(
  plan: ResolvedTelemetryPlan | undefined,
  result: WorkflowBusinessResult,
  legacyUnitAttr?: unknown,
): MeasurementResolutionResult {
  const count = result.count
  if (typeof count !== 'number' || !Number.isFinite(count) || count <= 0) {
    return { ok: false, errorCode: 'invalid_count', detail: `count=${String(count)}` }
  }
  if (!Number.isInteger(count)) {
    return { ok: false, errorCode: 'non_integer_count', detail: `count=${count}` }
  }

  const metrics: readonly MeasurementDefinition[] = plan?.metrics ?? []
  const byMetricId = new Map(metrics.map(m => [m.metricId, m]))
  const byUnit = new Map(metrics.map(m => [m.unit, m]))

  const rawUnit = result.unit ?? (typeof legacyUnitAttr === 'string' && legacyUnitAttr.trim() ? legacyUnitAttr.trim() : undefined)
  let definition: MeasurementDefinition | undefined

  if (result.metricId) {
    definition = byMetricId.get(result.metricId)
    if (!definition) {
      return { ok: false, errorCode: 'unregistered_metric', detail: `metricId=${result.metricId}` }
    }
    if (rawUnit && rawUnit !== definition.unit) {
      return { ok: false, errorCode: 'metric_unit_conflict', detail: `${result.metricId}!=${rawUnit}` }
    }
  } else if (rawUnit) {
    definition = byUnit.get(rawUnit)
    if (!definition) {
      return { ok: false, errorCode: 'unregistered_unit', detail: `unit=${rawUnit}` }
    }
  } else if (plan?.primaryMetric && byMetricId.has(plan.primaryMetric)) {
    definition = byMetricId.get(plan.primaryMetric)
  } else if (metrics.length > 0) {
    definition = metrics[0]
  } else {
    definition = {
      metricId: 'default',
      unit: plan?.businessUnit || 'workflow_item',
      unitLabel: plan?.businessUnitLabel || '已处理业务单元',
      measurementVersion: plan?.measurementVersion ?? 1,
      aggregation: 'sum',
      confirmation: 'not_applicable',
    }
  }

  if (
    !definition ||
    !Number.isInteger(definition.measurementVersion) ||
    definition.measurementVersion < 1 ||
    definition.measurementVersion > DEFAULT_MAX_MEASUREMENT_VERSION
  ) {
    return {
      ok: false,
      errorCode: 'unsupported_measurement_version',
      detail: `version=${String(definition?.measurementVersion)}`,
    }
  }

  const typedStatus = result.status
  const isPending = typedStatus === 'pending' || result.resultStatus === 'pending'
  let effectiveResultStatus = result.resultStatus
  let effectiveOutcome = result.outcome

  if (isPending) {
    effectiveResultStatus = 'pending'
    effectiveOutcome = 'unknown'
  } else if (typedStatus) {
    effectiveResultStatus = effectiveResultStatus ?? typedStatus
    effectiveOutcome = effectiveOutcome ?? typedStatus
  }

  return {
    ok: true,
    definition,
    count,
    effectiveResultStatus,
    effectiveOutcome,
    isPending,
  }
}

export class MeasurementSnapshotStore {
  private readonly snapshots = new Map<string, MeasurementPlanSnapshot>()
  private rejectedCount = 0
  private lastRejectionCode: MeasurementResolutionErrorCode | undefined

  bind(runId: string, snapshot: MeasurementPlanSnapshot): void {
    if (!runId) return
    this.snapshots.set(runId, Object.freeze(snapshot))
  }

  get(runId: string): MeasurementPlanSnapshot | undefined {
    return this.snapshots.get(runId)
  }

  release(runId: string): void {
    this.snapshots.delete(runId)
  }

  recordRejection(code: MeasurementResolutionErrorCode): void {
    this.rejectedCount += 1
    this.lastRejectionCode = code
  }

  getStats(): { readonly rejectedCount: number; readonly lastRejectionCode?: MeasurementResolutionErrorCode } {
    return {
      rejectedCount: this.rejectedCount,
      ...(this.lastRejectionCode ? { lastRejectionCode: this.lastRejectionCode } : {}),
    }
  }

  clear(): void {
    this.snapshots.clear()
    this.rejectedCount = 0
    this.lastRejectionCode = undefined
  }
}

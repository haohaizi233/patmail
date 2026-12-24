/**
 * Reusable declarative measurement profile contracts for Phase 10 telemetry.
 * Strictly forbids arbitrary object-path reads, remote code execution, or
 * promoting unconfirmed results to verified outcomes.
 */

export type MeasurementOutcome = 'detected' | 'processed' | 'verified' | 'failed' | 'skipped' | 'unknown'
export type MeasurementCertainty = 'confirmed' | 'unconfirmed' | 'not_applicable'

export interface MeasurementFact {
  unit: string
  outcome: MeasurementOutcome
  count: number
  operationId?: string
  businessItemId?: string
  certainty: MeasurementCertainty
}

export interface WorkflowDomainResult {
  resultStatus?: string
  outcome?: MeasurementOutcome
  count?: number
  operationId?: string
  businessItemId?: string
}

export interface DeclarativeMappingRule {
  resultStatus: string
  outcome: MeasurementOutcome
  certainty: MeasurementCertainty
}

export interface MeasurementProfile {
  readonly id: string
  readonly version: number
  readonly defaultUnit: string
  readonly defaultUnitLabel: string
  readonly businessMeasurementEnabled: boolean
  readonly resultContract?: string
  readonly mappings: readonly DeclarativeMappingRule[]
  normalize(result: WorkflowDomainResult, unitOverride?: string): MeasurementFact[]
}

const UNCONFIRMED_STATUSES = new Set(['needs-review', 'needs_review', 'conflict', 'pending', 'unknown', 'unconfirmed'])

export function createDeclarativeProfile(spec: {
  id: string
  version: number
  defaultUnit: string
  defaultUnitLabel: string
  businessMeasurementEnabled: boolean
  resultContract?: string
  mappings: readonly DeclarativeMappingRule[]
}): MeasurementProfile {
  const ruleMap = new Map(spec.mappings.map(rule => [rule.resultStatus.toLowerCase(), rule]))

  return {
    id: spec.id,
    version: spec.version,
    defaultUnit: spec.defaultUnit,
    defaultUnitLabel: spec.defaultUnitLabel,
    businessMeasurementEnabled: spec.businessMeasurementEnabled,
    resultContract: spec.resultContract,
    mappings: spec.mappings,
    normalize(result, unitOverride) {
      const count = typeof result.count === 'number' && Number.isFinite(result.count) && result.count > 0
        ? Math.round(result.count)
        : 0
      if (count <= 0) return []
      const unit = unitOverride || spec.defaultUnit
      const rawStatus = typeof result.resultStatus === 'string' ? result.resultStatus.trim().toLowerCase() : ''

      // Safety invariant: generic profile never fabricates verified business counts.
      if (!spec.businessMeasurementEnabled && (result.outcome === 'verified' || rawStatus === 'confirmed')) {
        return [{
          unit,
          outcome: 'unknown',
          count,
          certainty: 'unconfirmed',
          ...(result.operationId ? { operationId: result.operationId } : {}),
          ...(result.businessItemId ? { businessItemId: result.businessItemId } : {}),
        }]
      }

      // Safety invariant: never promote unconfirmed / review / conflict results to verified.
      if (rawStatus && UNCONFIRMED_STATUSES.has(rawStatus)) {
        return [{
          unit,
          outcome: 'unknown',
          count,
          certainty: 'unconfirmed',
          ...(result.operationId ? { operationId: result.operationId } : {}),
          ...(result.businessItemId ? { businessItemId: result.businessItemId } : {}),
        }]
      }

      const matched = rawStatus ? ruleMap.get(rawStatus) : undefined
      if (matched) {
        return [{
          unit,
          outcome: matched.outcome,
          count,
          certainty: matched.certainty,
          ...(result.operationId ? { operationId: result.operationId } : {}),
          ...(result.businessItemId ? { businessItemId: result.businessItemId } : {}),
        }]
      }

      const outcome: MeasurementOutcome = result.outcome ?? 'processed'
      const certainty: MeasurementCertainty =
        outcome === 'verified' ? 'confirmed' : outcome === 'unknown' ? 'unconfirmed' : 'not_applicable'

      return [{
        unit,
        outcome,
        count,
        certainty,
        ...(result.operationId ? { operationId: result.operationId } : {}),
        ...(result.businessItemId ? { businessItemId: result.businessItemId } : {}),
      }]
    },
  }
}

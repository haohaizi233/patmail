/**
 * Pure business-layer mapper from Patent Annuity verification task snapshots to
 * neutral structured measurement items.
 *
 * ZERO imports from `src/telemetry/` or Chrome APIs.
 *
 * Privacy & correctness invariants (Phase 10.3-R3 R701.2 / R701.3):
 * - NEVER places raw patent application numbers, client names, case volumes, or file paths
 *   into `operationId`, `businessItemId`, or `reasonCode`. All identities use deterministic
 *   opaque FNV-1a hashes scoped to `(taskId, verificationScope, recordKey)`.
 * - Checkpoint resume safety: skips applications that were already completed BEFORE this run,
 *   so resuming 80 -> 100 emits exactly 20 newly completed items (total = 100, never 180).
 * - Separates execution outcome from business fee risk:
 *     - `executionStatus === 'SUCCEEDED'` (even if UNPAID / overdue / conflict!) -> `annuity_verified`
 *     - `riskStatus !== 'NORMAL' && riskStatus !== 'UNKNOWN'` on a SUCCEEDED case -> `annuity_risk_detected`
 *     - `executionStatus === 'UNKNOWN'` -> `annuity_pending` (outcome: `unknown` / pending)
 *     - `executionStatus === 'FAILED'` -> `annuity_failed` (outcome: `failed`)
 *     - `AUTH_REQUIRED`, `PAUSED`, `CANCELLED` never mislabel completed items as `failed`.
 * - Never emits 0-count items.
 */
import type { AnnuityCaseResult, AnnuityVerificationTask } from './store'
import { deriveCoverage } from './verdict'

export interface AnnuityMappedMeasurementItem {
  readonly metricId: 'annuity_verified' | 'annuity_risk_detected'
  readonly unit: 'checked_record' | 'risk_detected'
  readonly status: 'verified' | 'pending' | 'failed'
  readonly count: 1
  readonly operationId: string
  readonly businessItemId: string
  readonly measurementVersion: 2 | 1
  readonly reasonCode?: string
}

export interface AnnuityDiagnosticSummary {
  readonly primaryErrorCode: string | null
  readonly primaryErrorCategory: string | null
  readonly stepId: string | null
  readonly recoverable: boolean
  readonly failureReasonCounts: Readonly<Record<string, number>>
  readonly evidenceGap?: 'missing_error_details'
}

export interface AnnuityMappedRunSummary {
  readonly terminalStatus: 'success' | 'partial_success' | 'blocked' | 'interrupted' | 'cancelled' | 'no_op' | 'failed'
  readonly items: readonly AnnuityMappedMeasurementItem[]
  readonly counts: {
    readonly newlyVerified: number
    readonly pending: number
    readonly failed: number
    readonly riskDetected: number
    readonly skippedPreexisting: number
  }
  readonly metrics: Record<string, number>
  readonly diagnostics: AnnuityDiagnosticSummary
}

export function opaqueAnnuityId(prefix: string, seed: string): string {
  // Two independent 32-bit FNV-1a hashes for a compact 16-hex opaque token (zero PII leakage).
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  for (let i = 0; i < seed.length; i += 1) {
    const ch = seed.charCodeAt(i)
    h1 ^= ch
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= ch + (i & 0xff)
    h2 = Math.imul(h2, 0x85ebca6b)
  }
  return `${prefix}_${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`
}

export interface MapAnnuityRunOptions {
  /** Snapshot of `task.completedAppNos` captured BEFORE this execution started. */
  readonly previousCompletedAppNos: ReadonlySet<string>
  /** Optional snapshot of results already recorded before resume (prevents re-emitting identical pending/failed on unchanged items). */
  readonly previousResultStatuses?: ReadonlyMap<string, AnnuityCaseResult['executionStatus']>
  /** Optional verification scope qualifier (e.g. query year / period). Defaults to task mode + annualFeeOnly. */
  readonly verificationScope?: string
}

export function mapAnnuityRunResults(
  task: Pick<AnnuityVerificationTask, 'taskId' | 'status' | 'policy' | 'resultsByAppNo' | 'completedAppNos' | 'pendingAppNos' | 'telemetry'>,
  options: MapAnnuityRunOptions,
): AnnuityMappedRunSummary {
  const scope =
    options.verificationScope ||
    `${task.policy.mode}:${task.policy.annualFeeOnly ? 'annual' : 'all'}:${task.policy.watchWindowDays}`
  const items: AnnuityMappedMeasurementItem[] = []
  let newlyVerified = 0
  let pending = 0
  let failed = 0
  let riskDetected = 0
  let skippedPreexisting = 0

  const entries = Object.entries(task.resultsByAppNo).sort(([a], [b]) => a.localeCompare(b))
  for (const [appNo, result] of entries) {
    if (options.previousCompletedAppNos.has(appNo)) {
      skippedPreexisting += 1
      continue
    }

    const opSeed = `${task.taskId}|${scope}|${result.identity?.recordKey || appNo}`
    const itemSeed = `${scope}|${appNo}`
    const baseOpId = opaqueAnnuityId('anop', opSeed)
    const businessItemId = opaqueAnnuityId('anit', itemSeed)

    if (result.executionStatus === 'SUCCEEDED') {
      const cov = deriveCoverage(result, task.policy.mode)
      const isIdentityConflict =
        task.policy.mode === 'dual_easy' &&
        (result.businessVerdict === 'IDENTITY_CONFLICT' || result.findings.some(f => f.ruleId === 'R009'))
      if ((task.policy.mode === 'dual_easy' && !cov.complete) || isIdentityConflict) {
        pending += 1
        items.push({
          metricId: 'annuity_verified',
          unit: 'checked_record',
          status: 'pending',
          count: 1,
          operationId: baseOpId,
          businessItemId,
          measurementVersion: 2,
          reasonCode: isIdentityConflict ? 'identity_conflict' : 'coverage_incomplete',
        })
        continue
      }
      newlyVerified += 1
      items.push({
        metricId: 'annuity_verified',
        unit: 'checked_record',
        status: 'verified',
        count: 1,
        operationId: baseOpId,
        businessItemId,
        measurementVersion: 2,
      })
      if (result.riskStatus && result.riskStatus !== 'NORMAL' && result.riskStatus !== 'UNKNOWN') {
        riskDetected += 1
        items.push({
          metricId: 'annuity_risk_detected',
          unit: 'risk_detected',
          status: 'verified',
          count: 1,
          operationId: opaqueAnnuityId('anrk', `${opSeed}|${result.riskStatus}`),
          businessItemId,
          measurementVersion: 1,
          reasonCode: result.riskStatus,
        })
      }
      continue
    }

    if (result.executionStatus === 'AUTH_REQUIRED') {
      // Login expiry is an interruption/block, NEVER a business failure.
      continue
    }

    const prevStatus = options.previousResultStatuses?.get(appNo)
    if (result.executionStatus === 'UNKNOWN') {
      if (prevStatus === 'UNKNOWN') continue
      pending += 1
      items.push({
        metricId: 'annuity_verified',
        unit: 'checked_record',
        status: 'pending',
        count: 1,
        operationId: baseOpId,
        businessItemId,
        measurementVersion: 2,
        reasonCode: result.errorCode || 'parse_error',
      })
      continue
    }

    if (result.executionStatus === 'FAILED') {
      if (prevStatus === 'FAILED') continue
      failed += 1
      items.push({
        metricId: 'annuity_verified',
        unit: 'checked_record',
        status: 'failed',
        count: 1,
        operationId: baseOpId,
        businessItemId,
        measurementVersion: 2,
        reasonCode: result.errorCode || 'query_failed',
      })
    }
  }

  let terminalStatus: AnnuityMappedRunSummary['terminalStatus']
  if (task.status === 'CANCELLED') {
    terminalStatus = 'cancelled'
  } else if (task.status === 'AUTH_REQUIRED') {
    terminalStatus = 'blocked'
  } else if (task.status === 'PAUSED') {
    terminalStatus = 'interrupted'
  } else if (task.status === 'PARTIAL') {
    terminalStatus = 'partial_success'
  } else if (task.status === 'SUCCEEDED') {
    terminalStatus = newlyVerified === 0 && skippedPreexisting === 0 && failed === 0 && pending === 0 ? 'no_op' : 'success'
  } else {
    terminalStatus = 'failed'
  }

  const failureReasonCounts: Record<string, number> = {}
  for (const item of items) {
    if (item.status === 'failed' || item.status === 'pending') {
      const code = item.reasonCode || 'UNKNOWN'
      failureReasonCounts[code] = (failureReasonCounts[code] ?? 0) + 1
    }
  }
  const topReasonEntry = Object.entries(failureReasonCounts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]
  let diagnostics: AnnuityDiagnosticSummary
  if (terminalStatus === 'cancelled') {
    diagnostics = {
      primaryErrorCode: 'USER_CANCELLED',
      primaryErrorCategory: 'USER_CANCELLED',
      stepId: 'annuity.verify',
      recoverable: true,
      failureReasonCounts,
    }
  } else if (terminalStatus === 'blocked') {
    diagnostics = {
      primaryErrorCode: 'AUTH_REQUIRED',
      primaryErrorCategory: 'AUTH_EXPIRED',
      stepId: 'annuity.auth',
      recoverable: true,
      failureReasonCounts,
    }
  } else if (terminalStatus === 'interrupted') {
    const hasRateLimit = Boolean(failureReasonCounts.rate_limited || failureReasonCounts.RATE_LIMITED)
    diagnostics = {
      primaryErrorCode: hasRateLimit ? 'RATE_LIMITED' : 'PAUSED',
      primaryErrorCategory: hasRateLimit ? 'RATE_LIMITED' : 'INTERRUPTED',
      stepId: 'annuity.verify',
      recoverable: true,
      failureReasonCounts,
    }
  } else if (terminalStatus === 'failed' || terminalStatus === 'partial_success') {
    const rawCode = topReasonEntry?.[0] ?? null
    const lower = (rawCode || '').toLowerCase()
    const mappedCategory = !rawCode
      ? 'UNKNOWN'
      : lower.includes('timeout')
        ? 'NETWORK_TIMEOUT'
        : lower.includes('rate')
          ? 'RATE_LIMITED'
          : lower.includes('auth') || lower.includes('login')
            ? 'AUTH_EXPIRED'
            : lower.includes('parse')
              ? 'PARSE_ERROR'
              : lower.includes('network')
                ? 'NETWORK_ERROR'
                : 'BUSINESS_FAILED'
    diagnostics = {
      primaryErrorCode: rawCode ? rawCode.toUpperCase() : 'UNKNOWN',
      primaryErrorCategory: mappedCategory,
      stepId: 'annuity.verify',
      recoverable: mappedCategory === 'NETWORK_TIMEOUT' || mappedCategory === 'RATE_LIMITED' || mappedCategory === 'AUTH_EXPIRED',
      failureReasonCounts,
      ...(!rawCode ? { evidenceGap: 'missing_error_details' as const } : {}),
    }
  } else {
    diagnostics = {
      primaryErrorCode: null,
      primaryErrorCategory: null,
      stepId: null,
      recoverable: true,
      failureReasonCounts,
    }
  }

  return {
    terminalStatus,
    items,
    counts: {
      newlyVerified,
      pending,
      failed,
      riskDetected,
      skippedPreexisting,
    },
    metrics: {
      newlyVerified,
      completed: task.completedAppNos.length,
      pending: task.pendingAppNos.length,
      verificationPending: pending,
      verificationFailed: failed,
      riskDetected,
      requests: task.telemetry.requestCount,
    },
    diagnostics,
  }
}

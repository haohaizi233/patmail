import type {
  WorkflowBusinessResult,
  WorkflowExecutionResult,
  WorkflowTerminalStatus,
} from './lifecycle-events'
import {
  executeWorkflowAction,
  type ExecuteWorkflowActionOptions,
  type WorkflowActionHandle,
} from './execution-runtime'

/**
 * Pure, business-neutral result adapters for common workflow patterns.
 * MUST NOT import from src/telemetry/ or UI/Chrome APIs.
 */

export function applyBatchResults(
  handle: WorkflowActionHandle,
  metricId: string,
  items: ReadonlyArray<{
    status: 'verified' | 'failed' | 'skipped' | 'pending' | 'unknown' | 'detected' | 'processed'
    operationId?: string
    businessItemId?: string
    confirmationId?: string
    reasonCode?: string
    externalReceipt?: WorkflowBusinessResult['externalReceipt']
  }>,
  options?: { cancelled?: boolean; blockedReason?: string; error?: unknown },
): WorkflowTerminalStatus {
  if (options?.blockedReason) {
    handle.block(options.blockedReason, options.error)
    return 'blocked'
  }
  let verified = 0
  let failed = 0
  let skipped = 0
  let pending = 0
  let unknown = 0

  for (const item of items) {
    handle.recordResult({
      metricId,
      status: item.status,
      count: 1,
      ...(item.operationId ? { operationId: item.operationId } : {}),
      ...(item.businessItemId ? { businessItemId: item.businessItemId } : {}),
      ...(item.confirmationId ? { confirmationId: item.confirmationId } : {}),
      ...(item.reasonCode ? { reasonCode: item.reasonCode } : {}),
      ...(item.externalReceipt ? { externalReceipt: item.externalReceipt } : {}),
    })
    if (item.status === 'verified') verified += 1
    else if (item.status === 'failed') failed += 1
    else if (item.status === 'skipped') skipped += 1
    else if (item.status === 'pending') pending += 1
    else if (item.status === 'unknown') unknown += 1
  }

  if (options?.cancelled) {
    handle.cancel('user_cancelled')
    return 'cancelled'
  }
  if (items.length === 0 || (verified === 0 && failed === 0 && pending === 0 && unknown === 0 && skipped > 0)) {
    handle.complete({ status: 'no_op' })
    return 'no_op'
  }
  if (failed > 0 && verified > 0) {
    handle.complete({ status: 'partial_success' })
    return 'partial_success'
  }
  if (failed > 0 && verified === 0) {
    handle.fail(options?.error ?? new Error(`${metricId}_failed`))
    return 'failed'
  }
  if (verified > 0 && (pending > 0 || unknown > 0)) {
    handle.complete({ status: 'partial_success' })
    return 'partial_success'
  }
  if (verified > 0) {
    handle.complete({ status: 'success' })
    return 'success'
  }
  handle.complete({ status: 'unknown', attributes: { reason: 'awaiting_confirmation' } })
  return 'unknown'
}

export function applyExportResults(
  handle: WorkflowActionHandle,
  metricId: string,
  items: ReadonlyArray<{
    status: 'download_completed' | 'download_started' | 'generated' | 'download_interrupted' | 'failed' | 'unknown'
    operationId?: string
    downloadId?: number
  }>,
  options?: { cancelled?: boolean; blockedReason?: string; error?: unknown },
): WorkflowTerminalStatus {
  const mapped = items.map(item => {
    const confirmationId = item.downloadId !== undefined ? `dl_${item.downloadId}` : undefined
    if (item.status === 'download_completed') {
      return { status: 'verified' as const, operationId: item.operationId, confirmationId }
    }
    if (item.status === 'download_started' || item.status === 'generated') {
      return {
        status: 'pending' as const,
        operationId: item.operationId,
        confirmationId,
        ...(item.downloadId !== undefined && item.operationId
          ? {
              externalReceipt: {
                kind: 'chrome_download' as const,
                downloadId: item.downloadId,
                state: item.status === 'download_started' ? ('download_started' as const) : ('generated' as const),
              },
            }
          : {}),
      }
    }
    if (item.status === 'download_interrupted' || item.status === 'failed') {
      return { status: 'failed' as const, operationId: item.operationId, confirmationId, reasonCode: item.status }
    }
    return {
      status: 'unknown' as const,
      operationId: item.operationId,
      confirmationId,
      ...(item.downloadId !== undefined && item.operationId
        ? {
            externalReceipt: {
              kind: 'chrome_download' as const,
              downloadId: item.downloadId,
              state: 'generated' as const,
            },
          }
        : {}),
    }
  })
  return applyBatchResults(handle, metricId, mapped, options)
}

export function applyQueryResults(
  handle: WorkflowActionHandle,
  metricId: string,
  rowCount: number,
  options?: { operationId?: string; failed?: boolean; error?: unknown },
): WorkflowTerminalStatus {
  if (options?.failed) {
    handle.fail(options.error ?? new Error(`${metricId}_query_failed`))
    return 'failed'
  }
  if (rowCount > 0) {
    handle.recordResult({
      metricId,
      status: 'detected',
      count: Math.trunc(rowCount),
      ...(options?.operationId ? { operationId: options.operationId } : {}),
    })
    handle.complete({ status: 'success' })
    return 'success'
  }
  handle.complete({ status: 'no_op' })
  return 'no_op'
}

export function applyDraftResults(
  handle: WorkflowActionHandle,
  metricId: string,
  items: ReadonlyArray<{
    status: 'saved' | 'preexisting_saved' | 'failed' | 'uncertain'
    operationId: string
  }>,
  options?: { cancelled?: boolean },
): WorkflowTerminalStatus {
  const mapped = items.map(item => {
    if (item.status === 'saved') return { status: 'verified' as const, operationId: item.operationId }
    if (item.status === 'preexisting_saved') return { status: 'skipped' as const, operationId: item.operationId }
    if (item.status === 'failed') return { status: 'failed' as const, operationId: item.operationId }
    return { status: 'unknown' as const, operationId: item.operationId }
  })
  return applyBatchResults(handle, metricId, mapped, options)
}

export function applyMeasurements(
  handle: WorkflowActionHandle,
  measurements: readonly WorkflowBusinessResult[],
): void {
  for (const m of measurements) {
    handle.recordResult(m)
  }
}

export async function executeTypedWorkflowAction<T>(
  options: Omit<ExecuteWorkflowActionOptions<T>, 'action' | 'completionMode'> & {
    action: (handle: WorkflowActionHandle) => Promise<WorkflowExecutionResult<T>> | WorkflowExecutionResult<T>
  },
): Promise<T> {
  return executeWorkflowAction<T>({
    ...options,
    completionMode: 'explicit',
    action: async handle => {
      const execResult = await options.action(handle)
      if (!handle.finished) {
        applyMeasurements(handle, execResult.measurements)
        const outcome = execResult.outcome
        if (outcome === 'cancelled') {
          handle.cancel(execResult.reasonCode)
        } else if (outcome === 'blocked') {
          handle.block(execResult.reasonCode)
        } else if (outcome === 'failed') {
          handle.fail(new Error(execResult.reasonCode || `${options.workflowId}_failed`))
        } else {
          handle.complete({
            status: outcome,
            ...(execResult.reasonCode ? { attributes: { reason: execResult.reasonCode } } : {}),
          })
        }
      }
      return execResult.value
    },
  })
}

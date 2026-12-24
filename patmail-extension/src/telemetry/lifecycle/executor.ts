import { createWorkflowTelemetrySession, type WorkflowExecutionHandle } from '../adapters/workflow-session'
import type { TelemetryOutcome } from '../contracts/events'
import type { RunContext } from '../core/run-context'

export interface ExecuteWorkflowActionOptions<T> {
  workflowId: string
  parentContext?: RunContext
  runId?: string
  traceId?: string
  attemptId?: string
  action: (handle: WorkflowExecutionHandle) => Promise<T> | T
  classifyResult?: (result: T) => {
    status?: TelemetryOutcome
    metrics?: Record<string, number>
    attributes?: Record<string, string | number | boolean>
  }
}

/**
 * Standard execution wrapper for both generic runtime and standalone workflow actions.
 * Creates an isolated execution handle (never sharing mutable state across concurrent runs),
 * guarantees terminal state emission, and never alters or swallows business errors.
 */
export async function executeWorkflowAction<T>(options: ExecuteWorkflowActionOptions<T>): Promise<T> {
  const session = createWorkflowTelemetrySession(options.workflowId)
  const handle = session.beginExecution({
    parentRunId: options.parentContext?.runId,
    traceId: options.traceId ?? options.parentContext?.traceId,
    runId: options.runId,
    attemptId: options.attemptId,
  })
  try {
    const result = await options.action(handle)
    if (!handle.finished) {
      const summary = options.classifyResult ? options.classifyResult(result) : { status: 'success' as TelemetryOutcome }
      handle.complete(summary)
    }
    return result
  } catch (error) {
    if (!handle.finished) {
      const isAbort =
        (error instanceof DOMException && error.name === 'AbortError') ||
        (error instanceof Error && /已取消|aborted|cancelled/i.test(error.message))
      if (isAbort) {
        handle.cancel('aborted')
      } else {
        handle.fail(error)
      }
    }
    throw error
  }
}

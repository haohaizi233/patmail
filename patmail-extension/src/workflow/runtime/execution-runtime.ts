import { workflowLifecycleBus } from './lifecycle-bus'
import type {
  WorkflowBusinessResult,
  WorkflowExecutionContext,
  WorkflowIdentitySnapshot,
  WorkflowSpanHandle,
  WorkflowTerminalStatus,
  WorkflowTrigger,
} from './lifecycle-events'

export type IdentitySnapshotProvider = () => WorkflowIdentitySnapshot | undefined

let identitySnapshotProvider: IdentitySnapshotProvider | null = null

/**
 * Registers a business-neutral identity snapshot provider (e.g. from telemetry identity manager).
 * Business workflows never import telemetry or call this directly.
 */
export function registerIdentitySnapshotProvider(provider: IdentitySnapshotProvider | null): void {
  identitySnapshotProvider = provider
}

function captureIdentitySnapshot(
  explicit?: WorkflowIdentitySnapshot,
  parent?: Pick<WorkflowExecutionContext, 'identitySnapshot'>,
): WorkflowIdentitySnapshot | undefined {
  if (explicit) return Object.freeze({ ...explicit })
  if (parent?.identitySnapshot) return Object.freeze({ ...parent.identitySnapshot })
  if (!identitySnapshotProvider) return undefined
  try {
    const snap = identitySnapshotProvider()
    return snap ? Object.freeze({ ...snap }) : undefined
  } catch {
    return undefined
  }
}

function generateRuntimeId(prefix: string): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `${prefix}_${globalThis.crypto.randomUUID()}`
  }
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 10)}`
}

export interface WorkflowActionSummary {
  status?: WorkflowTerminalStatus
  metrics?: Record<string, number>
  attributes?: Record<string, string | number | boolean>
  error?: unknown
}

export interface WorkflowActionHandle {
  readonly workflowId: string
  readonly context: WorkflowExecutionContext
  readonly finished: boolean
  span(stepId: string, capabilityId?: string): WorkflowSpanHandle
  completeSpan(span: WorkflowSpanHandle | null, attributes?: Record<string, string | number | boolean>): void
  failSpan(span: WorkflowSpanHandle | null, error: unknown): void
  recordResult(result: WorkflowBusinessResult, attributes?: Record<string, string | number | boolean>): void
  complete(summary?: WorkflowActionSummary): void
  cancel(reason?: string): void
  block(reason?: string, error?: unknown): void
  fail(error: unknown, attributes?: Record<string, string | number | boolean>): void
}

export type CompletionMode = 'explicit' | 'classified-result' | 'resolved-action'

export interface ExecuteWorkflowActionOptions<T> {
  workflowId: string
  categoryId?: string
  trigger?: WorkflowTrigger
  completionMode?: CompletionMode
  parentContext?: Pick<WorkflowExecutionContext, 'runId' | 'traceId' | 'rootRunId' | 'identitySnapshot'>
  identitySnapshot?: WorkflowIdentitySnapshot
  runId?: string
  traceId?: string
  attemptId?: string
  operationId?: string
  visitId?: string
  registryRevision?: number
  now?: () => number
  action: (handle: WorkflowActionHandle) => Promise<T> | T
  classifyResult?: (result: T) => WorkflowActionSummary | undefined
}

function terminalEventType(status: WorkflowTerminalStatus) {
  switch (status) {
    case 'cancelled':
      return 'workflow.cancelled' as const
    case 'blocked':
      return 'workflow.blocked' as const
    case 'partial_success':
      return 'workflow.partially_completed' as const
    case 'failed':
      return 'workflow.failed' as const
    case 'interrupted':
      return 'workflow.interrupted' as const
    default:
      return 'workflow.completed' as const
  }
}

const recentVisits = new Map<string, number>()

/**
 * Records a workflow page visit (strictly separated from execution runs).
 * Deduplicates rapid duplicate calls for the same workflow/visitKey within dedupeWindowMs.
 */
export function recordWorkflowVisit(
  workflowId: string,
  options?: { categoryId?: string; visitId?: string; dedupeKey?: string; dedupeWindowMs?: number; nowMs?: number }
): string {
  const nowMs = options?.nowMs ?? Date.now()
  const key = options?.dedupeKey ?? workflowId
  const windowMs = options?.dedupeWindowMs ?? 1500
  const lastAt = recentVisits.get(key)
  if (lastAt !== undefined && nowMs - lastAt < windowMs) {
    return options?.visitId ?? ''
  }
  recentVisits.set(key, nowMs)
  const visitId = options?.visitId ?? generateRuntimeId('visit')
  workflowLifecycleBus.emit({
    type: 'workflow.opened',
    workflowId,
    ...(options?.categoryId ? { categoryId: options.categoryId } : {}),
    visitId,
  })
  return visitId
}

export function clearRecentVisitsForTests(): void {
  recentVisits.clear()
}

/**
 * Unified, business-neutral workflow execution wrapper.
 * - Creates an isolated WorkflowExecutionContext per invocation (no shared mutable currentRun).
 * - Guarantees at most one terminal lifecycle event per run.
 * - Never alters business return values or swallows business errors.
 * - Zero dependency on telemetry storage, policy, or upload modules.
 */
export async function executeWorkflowAction<T>(options: ExecuteWorkflowActionOptions<T>): Promise<T> {
  const now = options.now ?? (() => Date.now())
  const startedAtMs = now()
  const runId = options.runId || generateRuntimeId('run')
  const traceId = options.traceId || options.parentContext?.traceId || generateRuntimeId('trc')
  const rootRunId = options.parentContext?.rootRunId || options.parentContext?.runId || runId
  const identitySnapshot = captureIdentitySnapshot(options.identitySnapshot, options.parentContext)
  const context: WorkflowExecutionContext = Object.freeze({
    workflowId: options.workflowId,
    ...(options.categoryId ? { categoryId: options.categoryId } : {}),
    runId,
    traceId,
    rootRunId,
    ...(options.parentContext?.runId ? { parentRunId: options.parentContext.runId } : {}),
    attemptId: options.attemptId || generateRuntimeId('att'),
    ...(options.operationId ? { operationId: options.operationId } : {}),
    ...(options.visitId ? { visitId: options.visitId } : {}),
    startedAtMs,
    startedAt: new Date(startedAtMs).toISOString(),
    ...(options.registryRevision !== undefined ? { registryRevision: options.registryRevision } : {}),
    trigger: options.trigger ?? 'manual',
    ...(identitySnapshot ? { identitySnapshot } : {}),
  })

  let finished = false
  const finishWith = (summary: WorkflowActionSummary = {}): void => {
    if (finished) return
    finished = true
    const status: WorkflowTerminalStatus = summary.status ?? 'success'
    workflowLifecycleBus.emit({
      type: terminalEventType(status),
      context,
      status,
      durationMs: Math.max(0, now() - startedAtMs),
      ...(summary.error !== undefined ? { error: summary.error } : {}),
      ...(summary.metrics ? { metrics: summary.metrics } : {}),
      ...(summary.attributes ? { attributes: summary.attributes } : {}),
    })
  }

  const handle: WorkflowActionHandle = {
    workflowId: context.workflowId,
    context,
    get finished() {
      return finished
    },
    span(stepId, capabilityId) {
      const span: WorkflowSpanHandle = {
        spanId: generateRuntimeId('spn'),
        stepId,
        ...(capabilityId ? { capabilityId } : {}),
        startedAtMs: now(),
      }
      workflowLifecycleBus.emit({
        type: 'step.started',
        context,
        spanId: span.spanId,
        stepId,
        ...(capabilityId ? { capabilityId } : {}),
      })
      return span
    },
    completeSpan(span, attributes) {
      if (!span) return
      workflowLifecycleBus.emit({
        type: 'step.completed',
        context,
        spanId: span.spanId,
        stepId: span.stepId,
        durationMs: Math.max(0, now() - span.startedAtMs),
        ...(attributes ? { attributes } : {}),
      })
    },
    failSpan(span, error) {
      if (!span) return
      workflowLifecycleBus.emit({
        type: 'step.failed',
        context,
        spanId: span.spanId,
        stepId: span.stepId,
        durationMs: Math.max(0, now() - span.startedAtMs),
        error,
      })
    },
    recordResult(result, attributes) {
      if (!Number.isFinite(result.count) || result.count <= 0) return
      workflowLifecycleBus.emit({
        type: 'business.item.result',
        context,
        result,
        ...(attributes ? { attributes } : {}),
      })
    },
    complete(summary = {}) {
      finishWith(summary)
    },
    cancel(reason) {
      finishWith({
        status: 'cancelled',
        ...(reason ? { attributes: { cancelReason: reason } } : {}),
      })
    },
    block(reason, error) {
      finishWith({
        status: 'blocked',
        ...(error !== undefined ? { error } : {}),
        ...(reason ? { attributes: { gateReason: reason } } : {}),
      })
    },
    fail(error, attributes) {
      finishWith({
        status: 'failed',
        error,
        ...(attributes ? { attributes } : {}),
      })
    },
  }

  workflowLifecycleBus.emit({
    type: 'workflow.started',
    context,
    ...(context.parentRunId ? { parentRunId: context.parentRunId } : {}),
    rootRunId: context.rootRunId,
  })

  try {
    const result = await options.action(handle)
    if (!finished) {
      const mode: CompletionMode = options.completionMode ?? (options.classifyResult ? 'classified-result' : 'explicit')
      if (mode === 'explicit') {
        finishWith({ status: 'unknown', attributes: { reason: 'unconfirmed_completion' } })
      } else if (options.classifyResult) {
        try {
          const summary = options.classifyResult(result)
          finishWith(summary ?? { status: 'unknown', attributes: { reason: 'unclassified_result' } })
        } catch {
          // Classifier error must never break or retry already-completed business execution (R108).
          finishWith({ status: 'unknown', attributes: { reason: 'classifier_error' } })
        }
      } else {
        finishWith({ status: 'success' })
      }
    }
    return result
  } catch (error) {
    if (!finished) {
      const isAbort = error instanceof DOMException && error.name === 'AbortError'
      if (isAbort) {
        handle.cancel('aborted')
      } else {
        handle.fail(error)
      }
    }
    throw error
  }
}

import type { TelemetryOutcome } from '../contracts/events'
import { createRunContext, generateTelemetryId, popActiveRunContext, pushActiveRunContext, type RunContext } from '../core/run-context'
import { emitTelemetryEvent, getTelemetryClient } from '../core/runtime-singleton'
import type { ActiveSpan, ActiveWorkflowRun } from '../core/sdk'
import { getWorkflowTelemetrySpec } from './workflow-coverage'

export interface WorkflowExecutionHandle {
  readonly workflowId: string
  readonly run: ActiveWorkflowRun
  readonly context: RunContext
  readonly finished: boolean
  span(stepId: string, capabilityId?: string): ActiveSpan
  completeSpan(span: ActiveSpan | null, attributes?: Record<string, string | number | boolean>): void
  failSpan(span: ActiveSpan | null, error: unknown): void
  recordItems(
    kind: 'detected' | 'processed' | 'verified' | 'failed' | 'skipped' | 'unknown',
    count: number,
    attributes?: Record<string, string | number | boolean>
  ): void
  complete(summary?: {
    status?: TelemetryOutcome
    metrics?: Record<string, number>
    error?: unknown
    attributes?: Record<string, string | number | boolean>
  }): void
  cancel(reason?: string): void
  fail(error: unknown, attributes?: Record<string, string | number | boolean>): void
}

export interface WorkflowTelemetrySession {
  readonly workflowId: string
  readonly businessUnit: string
  readonly businessUnitLabel: string
  readonly run: ActiveWorkflowRun | null
  readonly context: RunContext | null
  opened(): void
  beginExecution(options?: { parentRunId?: string; attemptId?: string; runId?: string; traceId?: string }): WorkflowExecutionHandle
  start(options?: { parentRunId?: string; attemptId?: string; runId?: string; traceId?: string }): ActiveWorkflowRun
  span(stepId: string, capabilityId?: string): ActiveSpan | null
  completeSpan(span: ActiveSpan | null, attributes?: Record<string, string | number | boolean>): void
  failSpan(span: ActiveSpan | null, error: unknown): void
  recordItems(
    kind: 'detected' | 'processed' | 'verified' | 'failed' | 'skipped' | 'unknown',
    count: number,
    attributes?: Record<string, string | number | boolean>
  ): void
  complete(summary?: {
    status?: TelemetryOutcome
    metrics?: Record<string, number>
    error?: unknown
    attributes?: Record<string, string | number | boolean>
  }): void
  cancel(reason?: string): void
}

/**
 * Standard workflow telemetry adapter shared by both unified Runtime pages and standalone workflow pages.
 */
export function createWorkflowTelemetrySession(workflowId: string): WorkflowTelemetrySession {
  const spec = getWorkflowTelemetrySpec(workflowId)
  let currentHandle: WorkflowExecutionHandle | null = null

  function createHandle(options: { parentRunId?: string; attemptId?: string; runId?: string; traceId?: string } = {}): WorkflowExecutionHandle {
    const ctx = createRunContext({
      workflowId: spec.workflowId,
      categoryId: spec.categoryId,
      runId: options.runId,
      traceId: options.traceId,
      attemptId: options.attemptId,
      parentRunId: options.parentRunId,
    })
    const activeRun = getTelemetryClient('extension').startWorkflow({
      workflowId: spec.workflowId,
      categoryId: spec.categoryId,
      runId: ctx.runId,
      traceId: ctx.traceId,
      parentRunId: options.parentRunId,
      attemptId: ctx.attemptId,
      businessUnit: spec.businessUnit,
      runtimeType: spec.runtimeType,
      operationType: spec.operationType,
    })
    let finished = false

    const finishWith = (summary: {
      status?: TelemetryOutcome
      eventType?: 'workflow.completed' | 'workflow.cancelled' | 'workflow.failed' | 'workflow.blocked' | 'workflow.interrupted' | 'workflow.partially_completed'
      metrics?: Record<string, number>
      error?: unknown
      attributes?: Record<string, string | number | boolean>
    }): void => {
      if (finished) return
      finished = true
      popActiveRunContext(spec.workflowId, activeRun.runId)
      getTelemetryClient('extension').completeWorkflow(activeRun.runId, summary)
      if (currentHandle === handle) {
        currentHandle = null
      }
    }

    const handle: WorkflowExecutionHandle = {
      workflowId: spec.workflowId,
      run: activeRun,
      context: ctx,
      get finished() {
        return finished
      },
      span(stepId, capabilityId) {
        return getTelemetryClient('extension').startSpan({
          traceId: activeRun.traceId,
          workflowId: spec.workflowId,
          runId: activeRun.runId,
          stepId,
          capabilityId,
        })
      },
      completeSpan(span, attributes) {
        if (!span) return
        getTelemetryClient('extension').completeSpan(span.spanId, { status: 'success', attributes })
      },
      failSpan(span, error) {
        if (!span) return
        getTelemetryClient('extension').failSpan(span.spanId, error)
      },
      recordItems(kind, count, attributes) {
        if (!Number.isFinite(count) || count <= 0) return
        emitTelemetryEvent({
          eventType: `business.item.${kind}`,
          eventClass: 'audit',
          severity: kind === 'failed' ? 'warning' : 'info',
          source: 'extension',
          workflow: {
            workflowId: spec.workflowId,
            categoryId: spec.categoryId,
            runId: activeRun.runId,
            attemptId: activeRun.attemptId,
          },
          trace: { traceId: activeRun.traceId },
          metrics: { itemCount: Math.round(count) },
          attributes: {
            businessUnit: spec.businessUnit,
            ...(attributes ?? {}),
          },
        })
      },
      complete(summary = {}) {
        finishWith(summary)
      },
      cancel(reason) {
        finishWith({
          status: 'cancelled',
          eventType: 'workflow.cancelled',
          ...(reason ? { attributes: { cancelReason: reason } } : {}),
        })
      },
      fail(error, attributes) {
        finishWith({
          status: 'failed',
          eventType: 'workflow.failed',
          error,
          ...(attributes ? { attributes } : {}),
        })
      },
    }

    return handle
  }

  return {
    workflowId: spec.workflowId,
    businessUnit: spec.businessUnit,
    businessUnitLabel: spec.businessUnitLabel,
    get run() {
      return currentHandle?.run ?? null
    },
    get context() {
      return currentHandle?.context ?? null
    },
    opened() {
      // Page visits are strictly separated from workflow executions: never assign a fake runId (R01).
      const visitId = generateTelemetryId('visit')
      emitTelemetryEvent({
        eventType: 'workflow.opened',
        eventClass: 'audit',
        severity: 'info',
        source: 'extension',
        workflow: {
          workflowId: spec.workflowId,
          categoryId: spec.categoryId,
        },
        attributes: {
          visitId,
          businessUnit: spec.businessUnit,
          runtimeType: spec.runtimeType,
          operationType: spec.operationType,
        },
      })
    },
    beginExecution(options = {}) {
      // Independent execution handle: never overwrites or cross-links concurrent runs of the same workflow (R02).
      return createHandle(options)
    },
    start(options = {}) {
      if (currentHandle) {
        popActiveRunContext(spec.workflowId, currentHandle.run.runId)
      }
      const handle = createHandle(options)
      currentHandle = handle
      pushActiveRunContext(handle.context)
      return handle.run
    },
    span(stepId, capabilityId) {
      return currentHandle ? currentHandle.span(stepId, capabilityId) : null
    },
    completeSpan(span, attributes) {
      if (!span) return
      getTelemetryClient('extension').completeSpan(span.spanId, { status: 'success', attributes })
    },
    failSpan(span, error) {
      if (!span) return
      getTelemetryClient('extension').failSpan(span.spanId, error)
    },
    recordItems(kind, count, attributes) {
      if (currentHandle) {
        currentHandle.recordItems(kind, count, attributes)
        return
      }
      if (!Number.isFinite(count) || count <= 0) return
      emitTelemetryEvent({
        eventType: `business.item.${kind}`,
        eventClass: 'audit',
        severity: kind === 'failed' ? 'warning' : 'info',
        source: 'extension',
        workflow: { workflowId: spec.workflowId, categoryId: spec.categoryId },
        metrics: { itemCount: Math.round(count) },
        attributes: {
          businessUnit: spec.businessUnit,
          contextSource: 'orphan',
          ...(attributes ?? {}),
        },
      })
    },
    complete(summary = {}) {
      currentHandle?.complete(summary)
    },
    cancel(reason) {
      currentHandle?.cancel(reason)
    },
  }
}

import type { TelemetryOutcome } from '../contracts/events'
import { emitTelemetryEvent, getTelemetryClient } from '../core/runtime-singleton'
import type { ActiveSpan, ActiveWorkflowRun } from '../core/sdk'
import { getWorkflowTelemetrySpec } from './workflow-coverage'

function makeUuid(prefix: string): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `${prefix}_${globalThis.crypto.randomUUID()}`
  }
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 10)}`
}

export interface WorkflowTelemetrySession {
  readonly workflowId: string
  readonly businessUnit: string
  readonly businessUnitLabel: string
  readonly run: ActiveWorkflowRun | null
  opened(): void
  start(options?: { parentRunId?: string; attemptId?: string }): ActiveWorkflowRun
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
  let currentRun: ActiveWorkflowRun | null = null

  return {
    workflowId: spec.workflowId,
    businessUnit: spec.businessUnit,
    businessUnitLabel: spec.businessUnitLabel,
    get run() {
      return currentRun
    },
    opened() {
      const openRunId = makeUuid('open')
      emitTelemetryEvent({
        eventType: 'workflow.opened',
        eventClass: 'audit',
        severity: 'info',
        source: 'extension',
        workflow: {
          workflowId: spec.workflowId,
          categoryId: spec.categoryId,
          runId: openRunId,
        },
        trace: { traceId: openRunId },
        attributes: {
          businessUnit: spec.businessUnit,
          runtimeType: spec.runtimeType,
          operationType: spec.operationType,
        },
      })
    },
    start(options = {}) {
      currentRun = getTelemetryClient('extension').startWorkflow({
        workflowId: spec.workflowId,
        categoryId: spec.categoryId,
        parentRunId: options.parentRunId,
        attemptId: options.attemptId,
        businessUnit: spec.businessUnit,
        runtimeType: spec.runtimeType,
        operationType: spec.operationType,
      })
      return currentRun
    },
    span(stepId, capabilityId) {
      if (!currentRun) return null
      return getTelemetryClient('extension').startSpan({
        traceId: currentRun.traceId,
        workflowId: spec.workflowId,
        runId: currentRun.runId,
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
      const run = currentRun
      const fallbackId = run ? run.runId : makeUuid('run')
      emitTelemetryEvent({
        eventType: `business.item.${kind}`,
        eventClass: 'audit',
        severity: kind === 'failed' ? 'warning' : 'info',
        source: 'extension',
        workflow: run
          ? { workflowId: spec.workflowId, categoryId: spec.categoryId, runId: run.runId, attemptId: run.attemptId }
          : { workflowId: spec.workflowId, categoryId: spec.categoryId, runId: fallbackId },
        trace: { traceId: run ? run.traceId : fallbackId },
        metrics: { itemCount: Math.round(count) },
        attributes: {
          businessUnit: spec.businessUnit,
          ...(attributes ?? {}),
        },
      })
    },
    complete(summary = {}) {
      if (!currentRun) return
      getTelemetryClient('extension').completeWorkflow(currentRun.runId, summary)
      currentRun = null
    },
    cancel(reason) {
      if (!currentRun) return
      getTelemetryClient('extension').completeWorkflow(currentRun.runId, {
        status: 'cancelled',
        eventType: 'workflow.cancelled',
        ...(reason ? { attributes: { cancelReason: reason } } : {}),
      })
      currentRun = null
    },
  }
}

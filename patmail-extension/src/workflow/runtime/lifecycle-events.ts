/**
 * Business-neutral workflow lifecycle contracts.
 * MUST NOT import from src/telemetry/ or UI/Chrome APIs.
 */

export type WorkflowTrigger = 'manual' | 'automatic' | 'scheduled' | 'resume' | 'retry'

export type WorkflowTerminalStatus =
  | 'success'
  | 'partial_success'
  | 'failed'
  | 'cancelled'
  | 'blocked'
  | 'interrupted'
  | 'no_op'
  | 'unknown'

export type WorkflowBusinessOutcome = 'detected' | 'processed' | 'verified' | 'failed' | 'skipped' | 'unknown'
export type WorkflowBusinessResultStatus =
  | 'detected'
  | 'processed'
  | 'verified'
  | 'failed'
  | 'skipped'
  | 'pending'
  | 'unknown'

export interface WorkflowBusinessResult {
  /** Registered metric ID from the workflow's measurement contract. */
  readonly metricId?: string
  /** Typed business result status ('pending' maps to unconfirmed unknown, never verified). */
  readonly status?: WorkflowBusinessResultStatus
  readonly resultStatus?: string
  readonly outcome?: WorkflowBusinessOutcome
  readonly count: number
  /** Legacy unit field; validated against the workflow's registered metrics. */
  readonly unit?: string
  readonly operationId?: string
  readonly businessItemId?: string
  readonly confirmationId?: string
  readonly reasonCode?: string
  /** Optional business-neutral external receipt descriptor handled by runtime observers (never telemetry protocol). */
  readonly externalReceipt?: {
    readonly kind: 'chrome_download'
    readonly downloadId: number
    readonly state: 'generated' | 'download_started'
  }
}

export interface WorkflowExecutionResult<T> {
  readonly value: T
  readonly outcome: WorkflowTerminalStatus
  readonly measurements: readonly WorkflowBusinessResult[]
  readonly reasonCode?: string
}

export type WorkflowAttributionState =
  | 'confirmed_local'
  | 'pending_mapping'
  | 'resolved'
  | 'unknown'
  | 'conflict'
  | 'legacy'
  | 'system'

export interface WorkflowIdentitySnapshot {
  readonly version: 1
  readonly sourceSystemId?: string
  readonly subjectRef?: string
  readonly bindingVersion?: number
  readonly departmentObservationRef?: string
  readonly state: WorkflowAttributionState
  readonly capturedAt: string
  readonly evidenceSource: 'easy_session' | 'approved_mapping' | 'none'
}

export interface WorkflowExecutionContext {
  readonly workflowId: string
  readonly categoryId?: string
  readonly runId: string
  readonly traceId: string
  readonly rootRunId: string
  readonly parentRunId?: string
  readonly attemptId: string
  readonly operationId?: string
  readonly visitId?: string
  readonly startedAtMs: number
  readonly startedAt: string
  readonly registryRevision?: number
  readonly policyRevision?: number
  readonly measurementVersion?: number
  readonly trigger: WorkflowTrigger
  readonly identitySnapshot?: WorkflowIdentitySnapshot
}

export interface WorkflowSpanHandle {
  readonly spanId: string
  readonly stepId: string
  readonly capabilityId?: string
  readonly startedAtMs: number
}

export type WorkflowDomainEvent =
  | {
      type: 'workflow.opened'
      workflowId: string
      categoryId?: string
      visitId: string
    }
  | {
      type: 'workflow.started'
      context: WorkflowExecutionContext
      parentRunId?: string
      rootRunId?: string
      policyRevision?: number
    }
  | {
      type:
        | 'workflow.completed'
        | 'workflow.failed'
        | 'workflow.cancelled'
        | 'workflow.blocked'
        | 'workflow.interrupted'
        | 'workflow.partially_completed'
      context: WorkflowExecutionContext
      status: WorkflowTerminalStatus
      durationMs?: number
      error?: unknown
      metrics?: Record<string, number>
      attributes?: Record<string, string | number | boolean>
    }
  | {
      type: 'step.started'
      context: WorkflowExecutionContext
      spanId: string
      stepId: string
      capabilityId?: string
    }
  | {
      type: 'step.completed'
      context: WorkflowExecutionContext
      spanId: string
      stepId: string
      durationMs?: number
      attributes?: Record<string, string | number | boolean>
    }
  | {
      type: 'step.failed'
      context: WorkflowExecutionContext
      spanId: string
      stepId: string
      durationMs?: number
      error: unknown
    }
  | {
      type: 'business.item.result'
      context: WorkflowExecutionContext
      result: WorkflowBusinessResult
      attributes?: Record<string, string | number | boolean>
    }

export interface WorkflowObserver {
  onWorkflowEvent(event: Readonly<WorkflowDomainEvent>): void | Promise<void>
}

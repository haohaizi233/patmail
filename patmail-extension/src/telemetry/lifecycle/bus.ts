import type { TelemetryOutcome } from '../contracts/events'
import type { RunContext } from '../core/run-context'
import type { MeasurementFact } from '../profiles/contracts'

export type WorkflowDomainEvent =
  | { type: 'workflow.opened'; workflowId: string; categoryId?: string; visitId: string }
  | { type: 'workflow.started'; context: RunContext; parentRunId?: string; rootRunId?: string; policyRevision?: number }
  | {
      type: 'workflow.completed' | 'workflow.failed' | 'workflow.cancelled' | 'workflow.blocked' | 'workflow.interrupted' | 'workflow.partially_completed'
      context: RunContext
      status: TelemetryOutcome
      durationMs?: number
      error?: unknown
      metrics?: Record<string, number>
      attributes?: Record<string, string | number | boolean>
    }
  | { type: 'step.started'; context: RunContext; spanId: string; stepId: string; capabilityId?: string }
  | { type: 'step.completed'; context: RunContext; spanId: string; stepId: string; durationMs?: number; attributes?: Record<string, string | number | boolean> }
  | { type: 'step.failed'; context: RunContext; spanId: string; stepId: string; error: unknown }
  | { type: 'business.item.result'; context: RunContext; fact: MeasurementFact; attributes?: Record<string, string | number | boolean> }

export interface WorkflowObserver {
  onWorkflowEvent(event: Readonly<WorkflowDomainEvent>): void | Promise<void>
}

export class WorkflowLifecycleBus {
  private readonly observers = new Set<WorkflowObserver>()
  private emitting = false
  private errorCount = 0

  get observerCount(): number {
    return this.observers.size
  }

  get isolatedErrorCount(): number {
    return this.errorCount
  }

  subscribe(observer: WorkflowObserver): () => void {
    // Set semantics guarantee idempotent registration (no duplicate observer callbacks).
    this.observers.add(observer)
    return () => {
      this.observers.delete(observer)
    }
  }

  emit(event: WorkflowDomainEvent): void {
    // Guard against recursive emission from observer errors.
    if (this.emitting) return
    this.emitting = true
    try {
      for (const observer of this.observers) {
        try {
          const maybePromise = observer.onWorkflowEvent(Object.freeze(event))
          if (maybePromise && typeof (maybePromise as Promise<void>).catch === 'function') {
            void (maybePromise as Promise<void>).catch(() => {
              this.errorCount += 1
            })
          }
        } catch {
          this.errorCount += 1
        }
      }
    } finally {
      this.emitting = false
    }
  }

  clearForTests(): void {
    this.observers.clear()
    this.errorCount = 0
  }
}

export const workflowLifecycleBus = new WorkflowLifecycleBus()

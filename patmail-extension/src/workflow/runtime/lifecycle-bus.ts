import type { WorkflowDomainEvent, WorkflowObserver } from './lifecycle-events'

/**
 * Single authoritative business-neutral WorkflowLifecycleBus.
 * Isolates observer exceptions (sync & async) and prevents recursive emission.
 */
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
    // Set semantics guarantee idempotent registration.
    this.observers.add(observer)
    return () => {
      this.observers.delete(observer)
    }
  }

  emit(event: WorkflowDomainEvent): void {
    if (this.emitting) return
    this.emitting = true
    try {
      const frozen = Object.freeze(event)
      for (const observer of this.observers) {
        try {
          const maybePromise = observer.onWorkflowEvent(frozen)
          if (maybePromise && typeof maybePromise.catch === 'function') {
            void maybePromise.catch(() => {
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

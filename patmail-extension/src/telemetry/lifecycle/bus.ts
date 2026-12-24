/**
 * Backward-compatible re-export pointing to the single authoritative
 * business-neutral WorkflowLifecycleBus in src/workflow/runtime/.
 */
export {
  WorkflowLifecycleBus,
  workflowLifecycleBus,
} from '../../workflow/runtime/lifecycle-bus'
export type {
  WorkflowBusinessOutcome,
  WorkflowBusinessResult,
  WorkflowDomainEvent,
  WorkflowExecutionContext,
  WorkflowObserver,
  WorkflowSpanHandle,
  WorkflowTerminalStatus,
  WorkflowTrigger,
} from '../../workflow/runtime/lifecycle-events'

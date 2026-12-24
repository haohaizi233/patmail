import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { executeWorkflowAction } from '../../../src/workflow/runtime/execution-runtime'
import { workflowLifecycleBus } from '../../../src/workflow/runtime/lifecycle-bus'
import type { WorkflowDomainEvent } from '../../../src/workflow/runtime/lifecycle-events'

describe('Phase 10.2 verified completion semantics (R108)', () => {
  const events: WorkflowDomainEvent[] = []

  beforeEach(() => {
    events.length = 0
    workflowLifecycleBus.clearForTests()
    workflowLifecycleBus.subscribe({
      onWorkflowEvent(ev) {
        events.push(ev)
      },
    })
  })

  afterEach(() => {
    workflowLifecycleBus.clearForTests()
  })

  it('explicit mode never fabricates success when action returns without terminal call', async () => {
    const ret = await executeWorkflowAction({
      workflowId: 'billing',
      completionMode: 'explicit',
      action: async () => 'early-return',
    })
    expect(ret).toBe('early-return')
    const term = events.find(e => e.type === 'workflow.completed')
    expect(term && 'status' in term ? term.status : '').toBe('unknown')
    expect(term && 'attributes' in term ? term.attributes?.reason : '').toBe('unconfirmed_completion')
  })

  it('classifier error isolates telemetry without altering business return value', async () => {
    const ret = await executeWorkflowAction({
      workflowId: 'billing',
      action: async () => ({ rows: 3 }),
      classifyResult: () => {
        throw new Error('classifier_boom')
      },
    })
    expect(ret).toEqual({ rows: 3 })
    const term = events.find(e => e.type === 'workflow.completed')
    expect(term && 'status' in term ? term.status : '').toBe('unknown')
    expect(term && 'attributes' in term ? term.attributes?.reason : '').toBe('classifier_error')
  })

  it('emits at most one terminal event even on duplicate complete/fail calls', async () => {
    await executeWorkflowAction({
      workflowId: 'hague',
      action: async h => {
        h.cancel('user_stopped')
        h.complete({ status: 'success' })
        h.fail(new Error('late_error'))
      },
    })
    const terminals = events.filter(e =>
      ['workflow.completed', 'workflow.failed', 'workflow.cancelled', 'workflow.blocked', 'workflow.interrupted', 'workflow.partially_completed'].includes(e.type)
    )
    expect(terminals).toHaveLength(1)
    expect(terminals[0].type).toBe('workflow.cancelled')
  })
})

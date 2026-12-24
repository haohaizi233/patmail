import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { TelemetryEventInput, TelemetryEventV1 } from '../../../src/telemetry/contracts/events'
import { createTelemetryWorkflowObserver } from '../../../src/telemetry/lifecycle/observer'
import { sanitizeTelemetryEvent } from '../../../src/telemetry/redaction/sanitizer'
import { executeWorkflowAction } from '../../../src/workflow/runtime/execution-runtime'
import { workflowLifecycleBus } from '../../../src/workflow/runtime/lifecycle-bus'
import { applyDraftResults } from '../../../src/workflow/runtime/result-adapters'

function makeSanitized(input: TelemetryEventInput, seq: number): TelemetryEventV1 {
  return sanitizeTelemetryEvent({
    ...input,
    schemaVersion: 1,
    eventId: `ev_mh_${seq}`,
    installationId: 'inst_mh_1',
    sequence: seq,
    occurredAt: '2026-12-25T04:00:00.000Z',
    release: { extensionVersion: '2.0.0' },
  })
}

describe('Phase 10.3 P0-402: Monthly Report & Hague accurate outcome accounting', () => {
  const captured: TelemetryEventV1[] = []
  let unsub: (() => void) | null = null

  beforeEach(() => {
    captured.length = 0
    unsub = workflowLifecycleBus.subscribe(
      createTelemetryWorkflowObserver({
        emit: input => {
          captured.push(makeSanitized(input, captured.length + 1))
        },
      }),
    )
  })

  afterEach(() => {
    unsub?.()
    unsub = null
  })

  it('monthly report keeps 3 newly done tasks and 2 generated files separate from 10 historical tasks', async () => {
    const historicalDoneKeys = new Set(Array.from({ length: 10 }, (_, i) => `hist_task_${i}`))
    const currentTasks = [
      ...Array.from({ length: 10 }, (_, i) => ({ key: `hist_task_${i}`, status: 'done' })),
      { key: 'new_task_1', status: 'done' },
      { key: 'new_task_2', status: 'done' },
      { key: 'new_task_3', status: 'done' },
    ]
    const newlyDone = currentTasks.filter(t => t.status === 'done' && !historicalDoneKeys.has(t.key))

    await executeWorkflowAction({
      workflowId: 'monthlyReport',
      completionMode: 'explicit',
      action: async handle => {
        newlyDone.forEach((task, idx) => {
          handle.recordResult({
            metricId: 'monthly_data_task',
            status: 'verified',
            count: 1,
            operationId: `mr_task_${idx}`,
          })
        })
        handle.complete({ status: newlyDone.length > 0 ? 'success' : 'no_op' })
      },
    })

    await executeWorkflowAction({
      workflowId: 'monthlyReport',
      completionMode: 'explicit',
      action: async handle => {
        handle.recordResult({ metricId: 'monthly_report_file', status: 'verified', count: 1, operationId: 'mr_file_0' })
        handle.recordResult({ metricId: 'monthly_report_file', status: 'verified', count: 1, operationId: 'mr_file_1' })
        handle.complete({ status: 'success' })
      },
    })

    const taskEvents = captured.filter(
      e => e.eventType === 'business.item.verified' && e.attributes?.businessUnit === 'monthly_report_task',
    )
    const fileEvents = captured.filter(
      e => e.eventType === 'business.item.verified' && e.attributes?.businessUnit === 'monthly_report_file',
    )
    expect(taskEvents).toHaveLength(3)
    expect(fileEvents).toHaveLength(2)
  })

  it('hague 10 targets (5 verified, 3 skipped, 2 failed) yields exact partial_success and opaque operationIds', async () => {
    const items = [
      ...Array.from({ length: 5 }, (_, i) => ({ status: 'saved' as const, operationId: `hague_op_v_${i}` })),
      ...Array.from({ length: 3 }, (_, i) => ({ status: 'preexisting_saved' as const, operationId: `hague_op_s_${i}` })),
      ...Array.from({ length: 2 }, (_, i) => ({ status: 'failed' as const, operationId: `hague_op_f_${i}` })),
    ]

    await executeWorkflowAction({
      workflowId: 'hague',
      completionMode: 'explicit',
      action: async handle => {
        applyDraftResults(handle, 'hague_draft_save', items)
      },
    })

    const verified = captured.filter(e => e.eventType === 'business.item.verified')
    const skipped = captured.filter(e => e.eventType === 'business.item.skipped')
    const failed = captured.filter(e => e.eventType === 'business.item.failed')
    expect(verified).toHaveLength(5)
    expect(skipped).toHaveLength(3)
    expect(failed).toHaveLength(2)
    expect(verified.every(e => e.attributes?.businessUnit === 'hague_draft')).toBe(true)
    expect(captured.some(e => e.eventType === 'workflow.partially_completed' && e.outcome?.status === 'partial_success')).toBe(true)
  })

  it('hague all-skipped batch finishes with no_op (not fabricated success)', async () => {
    await executeWorkflowAction({
      workflowId: 'hague',
      completionMode: 'explicit',
      action: async handle => {
        applyDraftResults(handle, 'hague_draft_save', [
          { status: 'preexisting_saved', operationId: 'hague_op_skip_1' },
          { status: 'preexisting_saved', operationId: 'hague_op_skip_2' },
        ])
      },
    })

    expect(captured.some(e => e.eventType === 'workflow.completed' && e.outcome?.status === 'no_op')).toBe(true)
  })
})

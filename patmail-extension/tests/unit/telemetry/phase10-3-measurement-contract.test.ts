import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { TelemetryEventInput, TelemetryEventV1 } from '../../../src/telemetry/contracts/events'
import { createTelemetryWorkflowObserver } from '../../../src/telemetry/lifecycle/observer'
import { sanitizeTelemetryEvent } from '../../../src/telemetry/redaction/sanitizer'
import { executeWorkflowAction } from '../../../src/workflow/runtime/execution-runtime'
import { workflowLifecycleBus } from '../../../src/workflow/runtime/lifecycle-bus'

function toSanitizedEvent(input: TelemetryEventInput, seq: number): TelemetryEventV1 {
  return sanitizeTelemetryEvent({
    ...input,
    schemaVersion: 1,
    eventId: `ev_${seq}`,
    installationId: 'inst_test_1',
    sequence: seq,
    occurredAt: '2026-12-25T04:00:00.000Z',
    release: { extensionVersion: '2.0.0' },
  })
}

describe('Phase 10.3 P0-401: typed measurement contract preservation', () => {
  const captured: TelemetryEventV1[] = []
  let unsub: (() => void) | null = null

  beforeEach(() => {
    captured.length = 0
    const observer = createTelemetryWorkflowObserver({
      emit: input => {
        captured.push(toSanitizedEvent(input, captured.length + 1))
      },
      getPolicyRevision: () => 1,
    })
    unsub = workflowLifecycleBus.subscribe(observer)
  })

  afterEach(() => {
    if (unsub) {
      unsub()
      unsub = null
    }
  })

  it('preserves billing_workbook through observer and sanitizer instead of falling back to billing_record', async () => {
    await executeWorkflowAction({
      workflowId: 'billing',
      completionMode: 'explicit',
      action: async handle => {
        handle.recordResult(
          { metricId: 'workbook_export', status: 'verified', count: 3, operationId: 'op_bill_1' },
          { action: 'export' },
        )
        handle.complete({ status: 'success' })
      },
    })

    const itemEvents = captured.filter(e => e.eventType === 'business.item.verified')
    expect(itemEvents).toHaveLength(1)
    expect(itemEvents[0].attributes?.businessUnit).toBe('billing_workbook')
    expect(itemEvents[0].attributes?.businessUnit).not.toBe('billing_record')
    expect(itemEvents[0].metrics?.itemCount).toBe(3)
    expect(itemEvents[0].attributes?.metricId).toBe('workbook_export')
    expect(itemEvents[0].attributes?.operationId).toBe('op_bill_1')
  })

  it('keeps monthly_report_task (5) and monthly_report_file (2) strictly separated', async () => {
    await executeWorkflowAction({
      workflowId: 'monthlyReport',
      completionMode: 'explicit',
      action: async handle => {
        handle.recordResult({ metricId: 'monthly_data_task', status: 'verified', count: 5, operationId: 'op_mr_task_1' })
        handle.recordResult({ metricId: 'monthly_report_file', status: 'verified', count: 2, operationId: 'op_mr_file_1' })
        handle.complete({ status: 'success' })
      },
    })

    const taskEv = captured.find(e => e.eventType === 'business.item.verified' && e.attributes?.businessUnit === 'monthly_report_task')
    const fileEv = captured.find(e => e.eventType === 'business.item.verified' && e.attributes?.businessUnit === 'monthly_report_file')
    expect(taskEv, 'monthly_report_task event must exist').toBeDefined()
    expect(fileEv, 'monthly_report_file event must exist').toBeDefined()
    expect(taskEv?.metrics?.itemCount).toBe(5)
    expect(fileEv?.metrics?.itemCount).toBe(2)
  })

  it('supports legacy 2nd-arg unit override when it matches a registered metric on billing', async () => {
    await executeWorkflowAction({
      workflowId: 'billing',
      completionMode: 'explicit',
      action: async handle => {
        handle.recordResult({ resultStatus: 'verified', count: 3 }, { unit: 'billing_workbook' })
        handle.complete({ status: 'success' })
      },
    })

    const itemEvents = captured.filter(e => e.eventType === 'business.item.verified')
    expect(itemEvents).toHaveLength(1)
    expect(itemEvents[0].attributes?.businessUnit).toBe('billing_workbook')
    expect(itemEvents[0].metrics?.itemCount).toBe(3)
  })

  it('rejects negative, NaN, Infinity, non-integer counts, and unregistered units', async () => {
    await executeWorkflowAction({
      workflowId: 'billing',
      completionMode: 'explicit',
      action: async handle => {
        handle.recordResult({ metricId: 'workbook_export', status: 'verified', count: -2 })
        handle.recordResult({ metricId: 'workbook_export', status: 'verified', count: Number.NaN })
        handle.recordResult({ metricId: 'workbook_export', status: 'verified', count: Number.POSITIVE_INFINITY })
        handle.recordResult({ metricId: 'workbook_export', status: 'verified', count: 1.5 })
        handle.recordResult({ metricId: 'unregistered_metric', status: 'verified', count: 4 })
        handle.recordResult({ unit: 'hacked_free_unit', resultStatus: 'verified', count: 4 })
        handle.complete({ status: 'no_op' })
      },
    })

    const itemEvents = captured.filter(e => e.eventType.startsWith('business.item.'))
    expect(itemEvents).toHaveLength(0)
  })
})

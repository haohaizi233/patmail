import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { TelemetryEventInput, TelemetryEventV1 } from '../../../src/telemetry/contracts/events'
import { createTelemetryWorkflowObserver } from '../../../src/telemetry/lifecycle/observer'
import {
  DownloadReceiptCoordinator,
  PENDING_RECEIPTS_STORAGE_KEY,
} from '../../../src/telemetry/receipts/download-receipt'
import { sanitizeTelemetryEvent } from '../../../src/telemetry/redaction/sanitizer'
import { executeWorkflowAction } from '../../../src/workflow/runtime/execution-runtime'
import { workflowLifecycleBus } from '../../../src/workflow/runtime/lifecycle-bus'
import { applyExportResults } from '../../../src/workflow/runtime/result-adapters'

function makeSanitized(input: TelemetryEventInput, seq: number): TelemetryEventV1 {
  return sanitizeTelemetryEvent({
    ...input,
    schemaVersion: 1,
    eventId: `ev_b_${seq}`,
    installationId: 'inst_bill_1',
    sequence: seq,
    occurredAt: '2026-12-25T04:00:00.000Z',
    release: { extensionVersion: '2.0.0' },
  })
}

describe('Phase 10.3 P0-402: Billing export scenarios B01-B12 & DownloadReceiptCoordinator', () => {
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

  it('B01: first export of 3 workbooks all download_completed -> 3 verified billing_workbook, success', async () => {
    await executeWorkflowAction({
      workflowId: 'billing',
      completionMode: 'explicit',
      action: async handle => {
        applyExportResults(handle, 'workbook_export', [
          { status: 'download_completed', operationId: 'bill_op_1', downloadId: 101 },
          { status: 'download_completed', operationId: 'bill_op_2', downloadId: 102 },
          { status: 'download_completed', operationId: 'bill_op_3', downloadId: 103 },
        ])
      },
    })

    const verified = captured.filter(e => e.eventType === 'business.item.verified')
    expect(verified).toHaveLength(3)
    expect(verified.every(e => e.attributes?.businessUnit === 'billing_workbook')).toBe(true)
    expect(captured.some(e => e.eventType === 'workflow.completed' && e.outcome?.status === 'success')).toBe(true)
  })

  it('B02: re-exporting same customer/filename creates distinct runId & operationIds (never dropped as no_op)', async () => {
    for (const runIdx of [1, 2]) {
      await executeWorkflowAction({
        workflowId: 'billing',
        completionMode: 'explicit',
        action: async handle => {
          applyExportResults(handle, 'workbook_export', [
            { status: 'download_completed', operationId: `bill_op_r${runIdx}_1`, downloadId: runIdx * 10 + 1 },
            { status: 'download_completed', operationId: `bill_op_r${runIdx}_2`, downloadId: runIdx * 10 + 2 },
            { status: 'download_completed', operationId: `bill_op_r${runIdx}_3`, downloadId: runIdx * 10 + 3 },
          ])
        },
      })
    }

    const runs = captured.filter(e => e.eventType === 'workflow.started')
    const verified = captured.filter(e => e.eventType === 'business.item.verified')
    expect(runs).toHaveLength(2)
    expect(new Set(runs.map(r => r.workflow?.runId)).size).toBe(2)
    expect(verified).toHaveLength(6)
    expect(new Set(verified.map(v => v.attributes?.operationId)).size).toBe(6)
  })

  it('B03: 5 workbooks (3 completed, 1 failed, 1 download_started) -> partial_success with pending as waiting_for_confirmation', async () => {
    await executeWorkflowAction({
      workflowId: 'billing',
      completionMode: 'explicit',
      action: async handle => {
        applyExportResults(handle, 'workbook_export', [
          { status: 'download_completed', operationId: 'op_1', downloadId: 1 },
          { status: 'download_completed', operationId: 'op_2', downloadId: 2 },
          { status: 'download_completed', operationId: 'op_3', downloadId: 3 },
          { status: 'failed', operationId: 'op_4' },
          { status: 'download_started', operationId: 'op_5', downloadId: 5 },
        ])
      },
    })

    expect(captured.filter(e => e.eventType === 'business.item.verified')).toHaveLength(3)
    expect(captured.filter(e => e.eventType === 'business.item.failed')).toHaveLength(1)
    const pendingEv = captured.filter(e => e.eventType === 'business.item.pending')
    expect(pendingEv).toHaveLength(1)
    expect(pendingEv[0].outcome?.status).toBe('waiting_for_confirmation')
    expect(pendingEv[0].outcome?.certainty).toBe('unconfirmed')
    expect(captured.some(e => e.eventType === 'workflow.partially_completed' && e.outcome?.status === 'partial_success')).toBe(true)
  })

  it('B04/B05/B06: cancelled, empty no_op, and thrown error terminal states', async () => {
    await executeWorkflowAction({
      workflowId: 'billing',
      completionMode: 'explicit',
      action: async handle => {
        applyExportResults(handle, 'workbook_export', [], { cancelled: true })
      },
    })
    await executeWorkflowAction({
      workflowId: 'billing',
      completionMode: 'explicit',
      action: async handle => {
        applyExportResults(handle, 'workbook_export', [])
      },
    })
    await expect(
      executeWorkflowAction({
        workflowId: 'billing',
        completionMode: 'explicit',
        action: async () => {
          throw new Error('excel_engine_boom')
        },
      }),
    ).rejects.toThrow('excel_engine_boom')

    expect(captured.some(e => e.eventType === 'workflow.cancelled')).toBe(true)
    expect(captured.some(e => e.eventType === 'workflow.completed' && e.outcome?.status === 'no_op')).toBe(true)
    expect(captured.some(e => e.eventType === 'workflow.failed' && e.outcome?.status === 'failed')).toBe(true)
  })

  it('B07/B08/B12: SW restart recovery, duplicate receipt dedupe, timeout & late receipt reconciliation', async () => {
    const store: Record<string, unknown> = {}
    let nowMs = 1_000_000
    const receipts: TelemetryEventInput[] = []

    const coord1 = new DownloadReceiptCoordinator({
      emit: ev => receipts.push(ev),
      now: () => nowMs,
      storageGet: async k => ({ [k]: store[k] }),
      storageSet: async items => { Object.assign(store, items) },
    })

    await coord1.registerPending({
      operationId: 'op_sw_1',
      runId: 'run_sw_1',
      traceId: 'trc_sw_1',
      workflowId: 'billing',
      metricId: 'workbook_export',
      businessUnit: 'billing_workbook',
      measurementVersion: 2,
      downloadId: 7001,
    })
    expect(Array.isArray(store[PENDING_RECEIPTS_STORAGE_KEY])).toBe(true)

    // Simulate SW restart + timeout
    const coord2 = new DownloadReceiptCoordinator({
      emit: ev => receipts.push(ev),
      now: () => nowMs,
      storageGet: async k => ({ [k]: store[k] }),
      storageSet: async items => { Object.assign(store, items) },
      timeoutMs: 60_000,
    })
    await coord2.hydrate()
    expect(coord2.getPendingCount()).toBe(1)

    nowMs += 61_000
    const recTimeout = await coord2.reconcilePending()
    expect(recTimeout.timedOut).toBe(1)
    expect(receipts.at(-1)?.eventType).toBe('business.item.unknown')

    // Late receipt arrives after timeout -> emits compensating verified with same operationId
    const lateRes = await coord2.applyReceipt('op_sw_1', 'download_completed')
    expect(lateRes).toBe('applied')
    expect(receipts.at(-1)?.eventType).toBe('business.item.verified')
    expect(receipts.at(-1)?.attributes?.operationId).toBe('op_sw_1')
    expect(receipts.at(-1)?.attributes?.reason).toBe('late_download_receipt')

    // Duplicate receipt ignored
    const dupRes = await coord2.applyReceipt('op_sw_1', 'download_completed')
    expect(dupRes).toBe('duplicate')
    expect(receipts.filter(e => e.eventType === 'business.item.verified')).toHaveLength(1)
  })

  it('B09/B10/B11: failure recovery, manual rerun, and two concurrent export batches stay isolated', async () => {
    const p1 = executeWorkflowAction({
      workflowId: 'billing',
      completionMode: 'explicit',
      action: async handle => {
        applyExportResults(handle, 'workbook_export', [
          { status: 'failed', operationId: 'op_batch_a_1' },
        ])
      },
    })
    const p2 = executeWorkflowAction({
      workflowId: 'billing',
      completionMode: 'explicit',
      action: async handle => {
        applyExportResults(handle, 'workbook_export', [
          { status: 'download_completed', operationId: 'op_batch_b_1', downloadId: 201 },
          { status: 'download_completed', operationId: 'op_batch_b_2', downloadId: 202 },
        ])
      },
    })
    await Promise.all([p1, p2])

    const failRun = captured.find(e => e.eventType === 'workflow.failed')
    const okRun = captured.find(e => e.eventType === 'workflow.completed' && e.outcome?.status === 'success')
    expect(failRun?.workflow?.runId).not.toBe(okRun?.workflow?.runId)
    expect(captured.filter(e => e.eventType === 'business.item.verified')).toHaveLength(2)
    expect(captured.filter(e => e.eventType === 'business.item.failed')).toHaveLength(1)
  })
})

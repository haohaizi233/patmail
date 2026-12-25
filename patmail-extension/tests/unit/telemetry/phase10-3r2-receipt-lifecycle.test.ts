import { describe, expect, it } from 'vitest'
import {
  DownloadReceiptCoordinator,
  TELEMETRY_RECEIPT_CHECK_ALARM,
  createTelemetryAlarmCoordinator,
  createTelemetryWorkflowObserver,
  type TelemetryEventInput,
  type TrackDownloadReceiptRequest,
} from '../../../src/telemetry'
import { executeWorkflowAction } from '../../../src/workflow/runtime/execution-runtime'
import { workflowLifecycleBus } from '../../../src/workflow/runtime/lifecycle-bus'
import { applyExportResults } from '../../../src/workflow/runtime/result-adapters'

describe('Phase 10.3-R2 Stage 2: DownloadReceiptCoordinator lifecycle, alarms & decoupling (R605)', () => {
  it('times out stuck generated and created receipts after timeoutMs (R605.3)', async () => {
    let nowMs = 1_000_000
    const emitted: TelemetryEventInput[] = []
    const scheduled: Array<number | null> = []
    const coord = new DownloadReceiptCoordinator({
      emit: ev => emitted.push(ev),
      now: () => nowMs,
      onScheduleCheck: ts => scheduled.push(ts),
      timeoutMs: 60_000,
    })

    await coord.registerPending({
      operationId: 'op_gen_stuck',
      runId: 'run_gen_1',
      traceId: 'trc_gen_1',
      workflowId: 'billing',
      metricId: 'workbook_export',
      businessUnit: 'billing_workbook',
      measurementVersion: 2,
      downloadId: 777,
      state: 'generated',
    })
    await coord.registerPending({
      operationId: 'op_created_stuck',
      runId: 'run_gen_1',
      traceId: 'trc_gen_1',
      workflowId: 'billing',
      metricId: 'workbook_export',
      businessUnit: 'billing_workbook',
      measurementVersion: 2,
      downloadId: 778,
      state: 'created',
    })

    expect(coord.getNextCheckAtMs()).toBe(1_060_000)

    nowMs += 3_600_000 // 1 hour later
    const res = await coord.reconcilePending()
    expect(res.timedOut).toBe(2)
    expect(emitted.filter(e => e.eventType === 'business.item.unknown' && e.attributes?.reason === 'confirmation_timeout')).toHaveLength(2)
    // Once all pre-confirmation states transitioned to confirmation_timeout, next check alarm clears.
    expect(coord.getNextCheckAtMs()).toBeNull()
    expect(scheduled[scheduled.length - 1]).toBeNull()
  })

  it('prunes seenReceipts TTL and aged confirmation_timeout records to bound memory (R605.6)', async () => {
    let nowMs = 1_000_000
    const coord = new DownloadReceiptCoordinator({
      emit: () => undefined,
      now: () => nowMs,
      timeoutMs: 1000,
      seenTtlMs: 10_000,
      lateReceiptWindowMs: 20_000,
      maxSeen: 5,
      maxPending: 3,
    })

    for (let i = 1; i <= 5; i += 1) {
      await coord.registerPending({
        operationId: `op_mem_${i}`,
        runId: 'run_m',
        traceId: 'trc_m',
        workflowId: 'billing',
        metricId: 'workbook_export',
        businessUnit: 'billing_workbook',
        measurementVersion: 2,
        downloadId: 900 + i,
      })
    }
    expect(coord.getPendingCount()).toBeLessThanOrEqual(3)
    expect(coord.getSeenCount()).toBeLessThanOrEqual(5)

    nowMs += 30_000
    await coord.reconcilePending()
    expect(coord.getSeenCount()).toBeLessThanOrEqual(5)
  })

  it('preserves pending receipt if emit throws synchronously (R605.5)', async () => {
    let shouldThrow = true
    const coord = new DownloadReceiptCoordinator({
      emit: () => {
        if (shouldThrow) throw new Error('idb_temporarily_unavailable')
      },
    })
    await coord.registerPending({
      operationId: 'op_safe_emit',
      runId: 'run_s',
      traceId: 'trc_s',
      workflowId: 'billing',
      metricId: 'workbook_export',
      businessUnit: 'billing_workbook',
      measurementVersion: 2,
      downloadId: 888,
    })
    await expect(coord.applyByDownloadId(888, 'download_completed')).rejects.toThrow('idb_temporarily_unavailable')
    expect(coord.getPendingCount()).toBe(1)

    shouldThrow = false
    expect(await coord.applyByDownloadId(888, 'download_completed')).toBe('applied')
    expect(coord.getPendingCount()).toBe(0)
  })

  it('auto-registers download receipts through shared applyExportResults -> observer with zero page telemetry code (R605.1/R605.2)', async () => {
    const tracked: TrackDownloadReceiptRequest[] = []
    const emitted: TelemetryEventInput[] = []
    const observer = createTelemetryWorkflowObserver({
      emit: ev => emitted.push(ev),
      onTrackDownloadReceipt: r => tracked.push(r),
    })
    const unsub = workflowLifecycleBus.subscribe(observer)
    try {
      await executeWorkflowAction({
        workflowId: 'billing',
        completionMode: 'explicit',
        action: async handle => {
          applyExportResults(handle, 'workbook_export', [
            { status: 'download_started', operationId: 'op_decoupled_1', downloadId: 321 },
            { status: 'download_completed', operationId: 'op_decoupled_2', downloadId: 322 },
          ])
        },
      })
    } finally {
      unsub()
    }

    expect(tracked).toHaveLength(1)
    expect(tracked[0]).toMatchObject({
      operationId: 'op_decoupled_1',
      workflowId: 'billing',
      metricId: 'workbook_export',
      businessUnit: 'billing_workbook',
      measurementVersion: 2,
      downloadId: 321,
      state: 'download_started',
    })
  })

  it('dispatches TELEMETRY_RECEIPT_CHECK_ALARM through the production alarm coordinator', async () => {
    let checked = 0
    const handler = createTelemetryAlarmCoordinator({
      onPolicyRefreshAlarm: () => undefined,
      onSyncAlarm: () => undefined,
      onReceiptCheckAlarm: () => {
        checked += 1
      },
    })
    expect(await handler(TELEMETRY_RECEIPT_CHECK_ALARM)).toBe(true)
    expect(await handler('unrelated-alarm')).toBe(false)
    expect(checked).toBe(1)
  })
})

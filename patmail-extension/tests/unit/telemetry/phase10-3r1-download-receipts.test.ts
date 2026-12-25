import { describe, expect, it } from 'vitest'
import {
  DownloadReceiptCoordinator,
  PENDING_RECEIPTS_STORAGE_KEY,
  type TelemetryEventInput,
} from '../../../src/telemetry'
import { createTelemetryWorkflowObserver } from '../../../src/telemetry/lifecycle/observer'
import { DefaultCollectionGate } from '../../../src/telemetry/core/collection-gate'
import { DEFAULT_RUNTIME_POLICY, type TelemetryPolicyV1 } from '../../../src/telemetry/policy/contracts'
import type { WorkflowDomainEvent } from '../../../src/workflow/runtime/lifecycle-events'

function createMemStorage() {
  const map = new Map<string, unknown>()
  return {
    get: async (key: string) => ({ [key]: map.get(key) }),
    set: async (items: Record<string, unknown>) => {
      for (const [k, v] of Object.entries(items)) map.set(k, v)
    },
    raw: map,
  }
}

describe('Phase 10.3-R1: DownloadReceiptCoordinator & business.item.pending', () => {
  it('handles immediate completion, duplicate suppression, and removes pending state', async () => {
    const nowMs = 1_000_000
    const emitted: TelemetryEventInput[] = []
    const storage = createMemStorage()
    const coord = new DownloadReceiptCoordinator({
      emit: e => emitted.push(e),
      now: () => nowMs,
      storageGet: storage.get,
      storageSet: storage.set,
      searchDownloads: async ({ id }) => (id === 101 ? [{ id: 101, state: 'complete' }] : []),
    })

    await coord.registerPending({
      operationId: 'op_dl_1',
      runId: 'run_1',
      traceId: 'trc_1',
      workflowId: 'billing',
      metricId: 'workbook_export',
      businessUnit: 'billing_workbook',
      measurementVersion: 2,
      downloadId: 101,
      state: 'download_started',
    })
    const rec = await coord.reconcilePending()
    expect(rec.completed).toBe(1)
    expect(coord.getPendingCount()).toBe(0)
    expect(emitted).toHaveLength(1)
    expect(emitted[0].eventType).toBe('business.item.verified')
    expect(emitted[0].attributes?.confirmationId).toBe('dl_101')

    // Duplicate callback must not emit again
    const dup = await coord.applyByDownloadId(101, 'download_completed')
    expect(dup).toBe('missing')
    const dupOp = await coord.applyReceipt('op_dl_1', 'download_completed')
    expect(dupOp).toBe('duplicate')
    expect(emitted).toHaveLength(1)
  })

  it('handles delayed completion, interruption, and cancellation cleanly', async () => {
    const emitted: TelemetryEventInput[] = []
    const coord = new DownloadReceiptCoordinator({
      emit: e => emitted.push(e),
    })

    await coord.registerPending({
      operationId: 'op_delay',
      runId: 'run_2',
      traceId: 'trc_2',
      workflowId: 'billing',
      metricId: 'workbook_export',
      businessUnit: 'billing_workbook',
      measurementVersion: 2,
      downloadId: 201,
    })
    await coord.registerPending({
      operationId: 'op_int',
      runId: 'run_2',
      traceId: 'trc_2',
      workflowId: 'billing',
      metricId: 'workbook_export',
      businessUnit: 'billing_workbook',
      measurementVersion: 2,
      downloadId: 202,
    })
    await coord.registerPending({
      operationId: 'op_cancel',
      runId: 'run_2',
      traceId: 'trc_2',
      workflowId: 'billing',
      metricId: 'workbook_export',
      businessUnit: 'billing_workbook',
      measurementVersion: 2,
      downloadId: 203,
    })

    expect(await coord.applyByDownloadId(201, 'download_completed')).toBe('applied')
    expect(await coord.applyByDownloadId(202, 'download_interrupted', 'NETWORK_FAILED')).toBe('applied')
    expect(await coord.applyByDownloadId(203, 'cancelled')).toBe('applied')
    expect(coord.getPendingCount()).toBe(0)

    expect(emitted.map(e => e.eventType)).toEqual(['business.item.verified', 'business.item.failed'])
    expect(emitted[1].outcome?.errorCode).toBe('NETWORK_FAILED')
  })

  it('emits unknown on confirmation timeout and recovers on late download_completed receipt', async () => {
    let nowMs = 1_000_000
    const emitted: TelemetryEventInput[] = []
    const coord = new DownloadReceiptCoordinator({
      emit: e => emitted.push(e),
      now: () => nowMs,
      timeoutMs: 60_000,
    })

    await coord.registerPending({
      operationId: 'op_late',
      runId: 'run_3',
      traceId: 'trc_3',
      workflowId: 'billing',
      metricId: 'workbook_export',
      businessUnit: 'billing_workbook',
      measurementVersion: 2,
      downloadId: 301,
    })
    nowMs += 65_000
    const t1 = await coord.reconcilePending()
    expect(t1.timedOut).toBe(1)
    expect(emitted[0].eventType).toBe('business.item.unknown')
    expect(emitted[0].attributes?.reason).toBe('confirmation_timeout')
    expect(coord.getPendingCount()).toBe(1)

    // Late success arrives after timeout
    expect(await coord.applyByDownloadId(301, 'download_completed')).toBe('applied')
    expect(emitted[1].eventType).toBe('business.item.verified')
    expect(emitted[1].attributes?.reason).toBe('late_download_receipt')
    expect(coord.getPendingCount()).toBe(0)
  })

  it('recovers pending download receipt across Service Worker restart', async () => {
    const storage = createMemStorage()
    const coord1 = new DownloadReceiptCoordinator({
      emit: () => undefined,
      storageGet: storage.get,
      storageSet: storage.set,
    })
    await coord1.registerPending({
      operationId: 'op_sw_restart',
      runId: 'run_4',
      traceId: 'trc_4',
      workflowId: 'billing',
      metricId: 'workbook_export',
      businessUnit: 'billing_workbook',
      measurementVersion: 2,
      downloadId: 401,
    })
    expect(Array.isArray(storage.raw.get(PENDING_RECEIPTS_STORAGE_KEY))).toBe(true)

    const emittedAfterRestart: TelemetryEventInput[] = []
    const coord2 = new DownloadReceiptCoordinator({
      emit: e => emittedAfterRestart.push(e),
      storageGet: storage.get,
      storageSet: storage.set,
      searchDownloads: async ({ id }) => (id === 401 ? [{ id: 401, state: 'complete' }] : []),
    })
    const loaded = await coord2.hydrate()
    expect(loaded).toBe(1)
    const rec = await coord2.reconcilePending()
    expect(rec.completed).toBe(1)
    expect(emittedAfterRestart).toHaveLength(1)
    expect(emittedAfterRestart[0].eventType).toBe('business.item.verified')
    expect(emittedAfterRestart[0].attributes?.operationId).toBe('op_sw_restart')
  })

  it('respects disabled collection policy via CollectionGate for receipt events', async () => {
    const policy: TelemetryPolicyV1 = {
      ...DEFAULT_RUNTIME_POLICY,
      collection: { ...DEFAULT_RUNTIME_POLICY.collection, enabled: false },
    }
    const gate = new DefaultCollectionGate({
      isLocalEnabled: () => true,
      isInitialized: () => true,
      getPolicy: () => policy,
    })
    const stored: TelemetryEventInput[] = []
    const coord = new DownloadReceiptCoordinator({
      emit: ev => {
        if (gate.evaluate(ev).allowed) stored.push(ev)
      },
    })
    await coord.registerPending({
      operationId: 'op_blocked',
      runId: 'run_5',
      traceId: 'trc_5',
      workflowId: 'billing',
      metricId: 'workbook_export',
      businessUnit: 'billing_workbook',
      measurementVersion: 2,
      downloadId: 501,
    })
    await coord.applyByDownloadId(501, 'download_completed')
    expect(stored).toHaveLength(0)
  })

  it('emits business.item.pending (waiting_for_confirmation) instead of unknown for pending results', () => {
    const emitted: TelemetryEventInput[] = []
    const observer = createTelemetryWorkflowObserver({
      emit: ev => emitted.push(ev),
    })
    const ev: WorkflowDomainEvent = {
      type: 'business.item.result',
      context: {
        workflowId: 'billing',
        runId: 'run_p',
        traceId: 'trc_p',
        attemptId: 'att_p',
        rootRunId: 'run_p',
        operationId: 'op_pend_1',
        startedAt: new Date().toISOString(),
        startedAtMs: Date.now(),
        trigger: 'manual',
      },
      result: {
        metricId: 'workbook_export',
        status: 'pending',
        count: 1,
        operationId: 'op_pend_1',
      },
    }
    void observer.onWorkflowEvent(ev)
    expect(emitted).toHaveLength(1)
    expect(emitted[0].eventType).toBe('business.item.pending')
    expect(emitted[0].outcome?.status).toBe('waiting_for_confirmation')
    expect(emitted[0].outcome?.certainty).toBe('unconfirmed')
    expect(emitted[0].attributes?.businessUnit).toBe('billing_workbook')
  })
})

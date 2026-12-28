import 'fake-indexeddb/auto'
import { describe, expect, it } from 'vitest'
import { TelemetryOutboxStore } from '../../../src/telemetry/persistence/indexed-db'
import { TelemetrySyncScheduler } from '../../../src/telemetry/sync/scheduler'
import type { TelemetryBatchRequest } from '../../../src/telemetry/contracts/events'

function makeEvent(id: string) {
  return {
    eventType: 'workflow.started' as const,
    eventClass: 'audit' as const,
    severity: 'info' as const,
    source: 'extension' as const,
    occurredAt: '2026-12-27T04:00:00Z',
    workflow: { workflowId: 'patent-annuity-verification', runId: `run-${id}` },
    outcome: { status: 'started' as const },
    catalogBinding: {
      state: 'known' as const,
      ref: {
        schemaVersion: 2,
        catalogVersion: '10.3r3-1',
        catalogDigest: 'b08edec0891b096a635698adc5ca31d30fffdebd774f26c4c73007b581fa7364',
        extensionVersion: '2.0.0',
      },
    },
  }
}

function makeFakeFetch(sent: TelemetryBatchRequest[]): typeof fetch {
  return (_input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof init?.body === 'string' ? init.body : '{}'
    const body = JSON.parse(raw) as TelemetryBatchRequest
    sent.push(body)
    return Promise.resolve(
      new Response(
        JSON.stringify({
          protocolVersion: 1,
          batchId: body.batchId,
          acceptedEventIds: body.events.map(e => e.eventId),
          duplicateEventIds: [],
          rejectedEvents: [],
          serverTime: '2026-12-27T04:12:00Z',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    )
  }
}

describe('TelemetrySyncScheduler batch trigger & queueRemaining evidence (Phase 12.0-R2)', () => {
  it('emits scheduled syncTrigger and exact draining queueRemaining across batches', async () => {
    const store = new TelemetryOutboxStore({ dbName: `p12-r2-sched-${Date.now()}-${Math.random()}` })
    await store.appendEvent(makeEvent('1'))
    await store.appendEvent(makeEvent('2'))
    const sent: TelemetryBatchRequest[] = []
    const scheduler = new TelemetrySyncScheduler({
      store,
      policy: {
        enabled: true,
        endpointUrl: 'https://telemetry.test/api/v1/telemetry/events/batch',
        maxBatchEvents: 1,
        enableCompression: false,
        jitterMinutes: 1,
      },
      fetchImpl: makeFakeFetch(sent),
      now: () => Date.parse('2026-12-27T04:12:00Z'),
    })

    const res = await scheduler.runSync('scheduled')
    expect(res.status).toBe('synced')
    expect(sent.length).toBe(2)
    expect(sent[0].syncTrigger).toBe('scheduled')
    expect(sent[0].queueRemaining).toBe(1)
    expect(sent[1].syncTrigger).toBe('scheduled')
    expect(sent[1].queueRemaining).toBe(0)
    expect(res.queueSnapshot).toEqual({
      pendingCount: 0,
      inFlightCount: 0,
      quarantinedCount: 0,
      acknowledgedCount: 2,
    })
  })

  it('emits manual for manual runs and catchup for out-of-window scheduled runs', async () => {
    const store = new TelemetryOutboxStore({ dbName: `p12-r2-trig-${Date.now()}-${Math.random()}` })
    await store.appendEvent(makeEvent('m1'))
    const sent: TelemetryBatchRequest[] = []
    const scheduler = new TelemetrySyncScheduler({
      store,
      policy: {
        enabled: true,
        endpointUrl: 'https://telemetry.test/api/v1/telemetry/events/batch',
        maxBatchEvents: 10,
        enableCompression: false,
      },
      fetchImpl: makeFakeFetch(sent),
      now: () => Date.parse('2026-12-27T07:00:00Z'), // 15:00 Shanghai (after window)
    })

    await scheduler.runSync('manual')
    expect(sent[0].syncTrigger).toBe('manual')
    expect(sent[0].queueRemaining).toBe(0)

    const catchupStore = new TelemetryOutboxStore({ dbName: `p12-r2-catchup-${Date.now()}-${Math.random()}` })
    await catchupStore.appendEvent(makeEvent('c1'))
    const catchupScheduler = new TelemetrySyncScheduler({
      store: catchupStore,
      policy: {
        enabled: true,
        endpointUrl: 'https://telemetry.test/api/v1/telemetry/events/batch',
        maxBatchEvents: 10,
        enableCompression: false,
      },
      fetchImpl: makeFakeFetch(sent),
      now: () => Date.parse('2026-12-27T07:00:00Z'), // 15:00 Shanghai (missed window catch-up)
    })
    const cRes = await catchupScheduler.runSync('scheduled')
    expect(cRes.status).toBe('synced')
    expect(sent[1].syncTrigger).toBe('catchup')
    expect(sent[1].queueRemaining).toBe(0)
  })
})

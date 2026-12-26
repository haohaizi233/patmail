import 'fake-indexeddb/auto'
import { describe, expect, it } from 'vitest'
import type { EventCatalogBinding, TelemetryEventInput } from '../../../src/telemetry/contracts/events'
import { TelemetryOutboxStore } from '../../../src/telemetry/persistence/indexed-db'
import { TelemetrySyncScheduler } from '../../../src/telemetry/sync/scheduler'

const KNOWN_BINDING: EventCatalogBinding = {
  state: 'known',
  ref: {
    schemaVersion: 2,
    catalogVersion: '10.3r3-1',
    catalogDigest: 'b'.repeat(64),
    extensionVersion: '2.0.0',
  },
}

const INVALID_BINDING: EventCatalogBinding = {
  state: 'invalid_reference',
  reason: 'corrupt_head',
}

function makeEv(idx: number, binding: EventCatalogBinding): TelemetryEventInput {
  return {
    eventType: 'workflow.completed',
    severity: 'info',
    source: 'extension',
    workflow: { workflowId: 'billing', runId: `run-${idx}` },
    trace: { traceId: `trc-${idx}` },
    outcome: { status: 'success', certainty: 'confirmed' },
    catalogBinding: binding,
  }
}

async function seedEvents(store: TelemetryOutboxStore, invalidCount: number): Promise<void> {
  const chunkSize = 1000
  for (let start = 0; start < invalidCount; start += chunkSize) {
    const end = Math.min(invalidCount, start + chunkSize)
    const batch: TelemetryEventInput[] = []
    for (let i = start; i < end; i++) batch.push(makeEv(i, INVALID_BINDING))
    await store.appendEventsBatch(batch)
  }
  await store.appendEvent(makeEv(invalidCount, KNOWN_BINDING))
}

function createScheduler(store: TelemetryOutboxStore, uploadedSeqs: number[], maxScanRecordsPerStep?: number, maxScanStepsPerRun?: number) {
  return new TelemetrySyncScheduler({
    store,
    policy: {
      enabled: true,
      endpointUrl: 'http://127.0.0.1:8790/api/v1/telemetry/events/batch',
      enableCompression: false,
      maxBatchEvents: 50,
      maxBatchBytes: 512_000,
    },
    requireCatalogIdentity: true,
    maxScanRecordsPerStep,
    maxScanStepsPerRun,
    getAuthToken: async () => 'test-token',
    fetchImpl: async (_url, init) => {
      const rawBody = typeof init?.body === 'string' ? init.body : '{}'
      const body = JSON.parse(rawBody) as { batchId: string; events: Array<{ eventId: string; sequence: number }> }
      for (const e of body.events) uploadedSeqs.push(e.sequence)
      return new Response(
        JSON.stringify({
          protocolVersion: 1,
          batchId: body.batchId,
          acceptedEventIds: body.events.map(e => e.eventId),
          duplicateEventIds: [],
          rejectedEvents: [],
          quarantinedEventIds: [],
          serverTime: new Date().toISOString(),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    },
  })
}

describe('Phase 10.3-R5.2D D02: scheduler fair scan past abnormal head-of-line boundary', () => {
  it.each([399, 400, 401, 1200])('reaches and uploads known event past %i invalid_reference records (scanCap=400) in one runSync', async n => {
    const store = new TelemetryOutboxStore({ dbName: `r52d-hol-${n}-${Date.now()}` })
    await seedEvents(store, n)

    const uploadedSeqs: number[] = []
    const scheduler = createScheduler(store, uploadedSeqs, 400, 10)
    await scheduler.runSync('manual')

    expect(uploadedSeqs).toEqual([n + 1])
    await store.close()
  }, 30_000)

  it('persists scanResumeAfterSequence across Service Worker / scheduler restart', async () => {
    const dbName = `r52d-restart-${Date.now()}`
    const store1 = new TelemetryOutboxStore({ dbName })
    await seedEvents(store1, 1200)

    const uploaded1: number[] = []
    // Step cap stops at 2 * 400 = 800 on first run; must persist cursor!
    const sched1 = createScheduler(store1, uploaded1, 400, 2)
    await sched1.runSync('manual')
    expect(uploaded1).toEqual([])
    const stAfter1 = await store1.getSyncState()
    expect(stAfter1.scanResumeAfterSequence ?? 0).toBeGreaterThanOrEqual(800)
    await store1.close()

    // Simulate brand-new Service Worker instance reading same IndexedDB
    const store2 = new TelemetryOutboxStore({ dbName })
    const uploaded2: number[] = []
    const sched2 = createScheduler(store2, uploaded2, 400, 2)
    await sched2.runSync('manual')
    expect(uploaded2).toEqual([1201])
    await store2.close()
  })
})

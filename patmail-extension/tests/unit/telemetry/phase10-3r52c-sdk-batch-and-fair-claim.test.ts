import 'fake-indexeddb/auto'
import { describe, expect, it, vi } from 'vitest'
import { TelemetryClient } from '../../../src/telemetry/core/sdk'
import { TelemetryOutboxStore } from '../../../src/telemetry/persistence/indexed-db'
import type { EventCatalogBinding, TelemetryEventInput } from '../../../src/telemetry/contracts/events'

const KNOWN_BINDING: EventCatalogBinding = {
  state: 'known',
  ref: {
    schemaVersion: 2,
    catalogVersion: '10.3r3-1',
    catalogDigest: 'a'.repeat(64),
    extensionVersion: '2.0.0',
  },
}

const INVALID_BINDING: EventCatalogBinding = {
  state: 'invalid_reference',
  reason: 'corrupt_test',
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

describe('Phase 10.3-R5.2C C07: production SDK batch persistence & fair IndexedDB claims', () => {
  it('drains queued events via appendEventsBatch while preserving binding and sequence order', async () => {
    const dbName = `r52c-sdk-batch-${Date.now()}`
    const store = new TelemetryOutboxStore({ dbName })
    const batchSpy = vi.spyOn(store, 'appendEventsBatch')
    const persistedIds: string[] = []
    const client = new TelemetryClient({
      store,
      maxBatchPersistSize: 10,
      onEventPersisted: id => persistedIds.push(id),
    })

    for (let i = 0; i < 25; i++) {
      client.emit(makeEv(i, KNOWN_BINDING))
    }
    await client.flush()

    expect(batchSpy).toHaveBeenCalled()
    expect(persistedIds).toHaveLength(25)
    const listed = await store.listPendingEvents(50)
    expect(listed).toHaveLength(25)
    expect(listed.map(r => r.sequence)).toEqual(Array.from({ length: 25 }, (_, i) => i + 1))
    expect(listed.every(r => r.catalogBinding?.state === 'known')).toBe(true)
    await store.close()
  })

  it('falls back to single-event appendEvent if appendEventsBatch throws once', async () => {
    const dbName = `r52c-sdk-fallback-${Date.now()}`
    const store = new TelemetryOutboxStore({ dbName })
    const batchSpy = vi.spyOn(store, 'appendEventsBatch').mockRejectedValueOnce(new Error('transient_tx_abort'))
    const singleSpy = vi.spyOn(store, 'appendEvent')
    const client = new TelemetryClient({ store, maxBatchPersistSize: 10 })

    for (let i = 0; i < 5; i++) {
      client.emit(makeEv(i, KNOWN_BINDING))
    }
    await client.flush()

    // Ensure flush completes even when queued in multiple ticks
    expect(batchSpy.mock.calls.length + singleSpy.mock.calls.length).toBeGreaterThanOrEqual(1)
    const listed = await store.listPendingEvents(20)
    expect(listed).toHaveLength(5)
    await store.close()
  })

  it('skips past excluded abnormal-catalog head-of-line records across bounded claims', async () => {
    const dbName = `r52c-fair-claim-${Date.now()}`
    const store = new TelemetryOutboxStore({ dbName })
    const badBatch = Array.from({ length: 1200 }, (_, i) => makeEv(i, INVALID_BINDING))
    const goodBatch = Array.from({ length: 15 }, (_, i) => makeEv(1200 + i, KNOWN_BINDING))
    for (let i = 0; i < badBatch.length; i += 200) {
      await store.appendEventsBatch(badBatch.slice(i, i + 200))
    }
    await store.appendEventsBatch(goodBatch)

    const exclude = new Set(['invalid_reference'])
    let claimed = null
    let attempts = 0
    while (!claimed && attempts < 6) {
      attempts += 1
      claimed = await store.claimPendingBatch({
        maxEvents: 50,
        maxBytes: 512_000,
        maxScanRecords: 400,
        excludeBindingKeys: exclude,
      })
    }

    expect(claimed).not.toBeNull()
    expect(claimed?.events).toHaveLength(15)
    expect(claimed?.batch.catalogBinding?.state).toBe('known')
    expect(attempts).toBeLessThanOrEqual(5)
    await store.close()
  })

  it('D06: post-commit onEventPersisted error does NOT trigger duplicate batch re-persistence', async () => {
    const dbName = `r52d-notify-err-${Date.now()}`
    const store = new TelemetryOutboxStore({ dbName })
    const batchSpy = vi.spyOn(store, 'appendEventsBatch')
    const singleSpy = vi.spyOn(store, 'appendEvent')
    let calls = 0
    const client = new TelemetryClient({
      store,
      maxBatchPersistSize: 10,
      onEventPersisted: () => {
        calls += 1
        if (calls === 2) throw new Error('listener_boom')
      },
    })

    for (let i = 0; i < 5; i++) {
      client.emit(makeEv(i, KNOWN_BINDING))
    }
    await client.flush()

    const totalAttempted =
      singleSpy.mock.calls.length + batchSpy.mock.calls.reduce((sum, args) => sum + args[0].length, 0)
    expect(totalAttempted).toBe(5)
    const listed = await store.listPendingEvents(20)
    expect(listed).toHaveLength(5)
    await store.close()
  })
})

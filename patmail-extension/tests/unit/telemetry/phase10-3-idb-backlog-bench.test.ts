import { IDBFactory } from 'fake-indexeddb'
import { describe, expect, it } from 'vitest'
import { TelemetryOutboxStore } from '../../../src/telemetry/persistence/indexed-db'
import type { TelemetryEventInput } from '../../../src/telemetry/contracts/events'

function makeEvent(prefix: string, i: number): TelemetryEventInput {
  return {
    eventType: i % 2 === 0 ? 'workflow.started' : 'workflow.completed',
    severity: 'info',
    source: 'extension',
    workflow: { workflowId: 'billing', runId: `run_${prefix}_${Math.floor(i / 2)}`, attemptId: 'att_1' },
    trace: { traceId: `trc_${prefix}_${Math.floor(i / 2)}` },
    outcome: { status: i % 2 === 0 ? 'started' : 'success' },
  }
}

describe('Phase 10.3 P2-412 / R5.2B B1: IndexedDB cursor backlog benchmark (bounded memory)', () => {
  it('writes, lists, and claims 1,000 events cleanly via single appendEvent', async () => {
    const store = new TelemetryOutboxStore({
      indexedDB: new IDBFactory(),
      dbName: 'p103-idb-bench-1k',
      release: { extensionVersion: '2.0.0' },
    })

    const tWrite0 = performance.now()
    for (let i = 0; i < 1000; i += 1) {
      await store.appendEvent(makeEvent('1k', i))
    }
    const writeMs = Math.round(performance.now() - tWrite0)

    const tList0 = performance.now()
    const pendingPage = await store.listPendingEvents(100)
    const listMs = Math.round(performance.now() - tList0)
    expect(pendingPage).toHaveLength(100)
    expect(pendingPage[0].sequence).toBe(1)

    const tClaim0 = performance.now()
    const batch = await store.claimPendingBatch({ maxEvents: 250, maxBytes: 262_144 })
    const claimMs = Math.round(performance.now() - tClaim0)
    expect(batch).not.toBeNull()
    expect(batch!.events).toHaveLength(250)

    console.log(`[idb-bench-1k] writeMs=${writeMs} listMs=${listMs} claimMs=${claimMs}`)
    expect(writeMs).toBeLessThan(20_000)
  }, 30_000)

  it('writes, lists, and claims 10,000 events via appendEventsBatch + bounded cursors', async () => {
    const store = new TelemetryOutboxStore({
      indexedDB: new IDBFactory(),
      dbName: 'p103r1-idb-bench-10k',
      release: { extensionVersion: '2.0.0' },
    })

    const total = 10_000
    const chunkSize = 500
    const tWrite0 = performance.now()
    for (let offset = 0; offset < total; offset += chunkSize) {
      const chunk: TelemetryEventInput[] = []
      const end = Math.min(offset + chunkSize, total)
      for (let i = offset; i < end; i += 1) {
        chunk.push(makeEvent('10k', i))
      }
      await store.appendEventsBatch(chunk)
    }
    const writeMs = Math.round(performance.now() - tWrite0)

    const tList0 = performance.now()
    const pendingPage = await store.listPendingEvents(200)
    const listMs = Math.round(performance.now() - tList0)
    expect(pendingPage).toHaveLength(200)
    expect(pendingPage[0].sequence).toBe(1)

    const tClaim0 = performance.now()
    const batch = await store.claimPendingBatch({ maxEvents: 250, maxBytes: 262_144 })
    const claimMs = Math.round(performance.now() - tClaim0)
    expect(batch).not.toBeNull()
    expect(batch!.events).toHaveLength(250)
    expect(batch!.events[0].sequence).toBe(1)
    expect(batch!.events[249].sequence).toBe(250)

    console.log(`[idb-bench-10k] writeMs=${writeMs} listMs=${listMs} claimMs=${claimMs}`)
    expect(writeMs).toBeLessThan(30_000)
  }, 60_000)

  it('writes, lists, and claims 50,000 events via appendEventsBatch + bounded cursors', async () => {
    const store = new TelemetryOutboxStore({
      indexedDB: new IDBFactory(),
      dbName: 'p103r52b-idb-bench-50k',
      release: { extensionVersion: '2.0.0' },
    })

    const total = 50_000
    const chunkSize = 500
    const tWrite0 = performance.now()
    for (let offset = 0; offset < total; offset += chunkSize) {
      const chunk: TelemetryEventInput[] = []
      const end = Math.min(offset + chunkSize, total)
      for (let i = offset; i < end; i += 1) {
        chunk.push(makeEvent('50k', i))
      }
      await store.appendEventsBatch(chunk)
    }
    const writeMs = Math.round(performance.now() - tWrite0)

    const tList0 = performance.now()
    const pendingPage = await store.listPendingEvents(200)
    const listMs = Math.round(performance.now() - tList0)
    expect(pendingPage).toHaveLength(200)

    const tClaim0 = performance.now()
    const batch = await store.claimPendingBatch({ maxEvents: 250, maxBytes: 262_144 })
    const claimMs = Math.round(performance.now() - tClaim0)
    expect(batch).not.toBeNull()
    expect(batch!.events).toHaveLength(250)

    console.log(`[idb-bench-50k] writeMs=${writeMs} listMs=${listMs} claimMs=${claimMs}`)
    expect(writeMs).toBeLessThan(60_000)
  }, 90_000)
})

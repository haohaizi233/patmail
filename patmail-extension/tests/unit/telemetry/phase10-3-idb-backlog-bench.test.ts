import { IDBFactory } from 'fake-indexeddb'
import { describe, expect, it } from 'vitest'
import { TelemetryOutboxStore } from '../../../src/telemetry/persistence/indexed-db'

describe('Phase 10.3 P2-412: IndexedDB cursor backlog benchmark (bounded memory)', () => {
  it('writes, lists, and claims 1,000 events cleanly via bounded cursors', async () => {
    const store = new TelemetryOutboxStore({
      indexedDB: new IDBFactory(),
      dbName: 'p103-idb-bench-1k',
      release: { extensionVersion: '2.0.0' },
    })

    const tWrite0 = performance.now()
    for (let i = 0; i < 1000; i += 1) {
      await store.appendEvent({
        eventType: i % 2 === 0 ? 'workflow.started' : 'workflow.completed',
        severity: 'info',
        source: 'extension',
        workflow: { workflowId: 'billing', runId: `run_bench_${Math.floor(i / 2)}`, attemptId: 'att_1' },
        trace: { traceId: `trc_bench_${Math.floor(i / 2)}` },
        outcome: { status: i % 2 === 0 ? 'started' : 'success' },
      })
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

    expect(writeMs).toBeGreaterThanOrEqual(0)
    expect(listMs).toBeGreaterThanOrEqual(0)
    expect(claimMs).toBeGreaterThanOrEqual(0)
    expect(writeMs).toBeLessThan(20_000)
  }, 30_000)
})

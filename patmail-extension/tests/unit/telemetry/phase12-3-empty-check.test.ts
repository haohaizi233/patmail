import { IDBFactory } from 'fake-indexeddb'
import { describe, expect, it, vi } from 'vitest'
import { TelemetryOutboxStore } from '../../../src/telemetry/persistence/indexed-db'
import { TelemetrySyncScheduler } from '../../../src/telemetry/sync/scheduler'
import type { TelemetryEventInput } from '../../../src/telemetry/contracts/events'

function makeEvent(runId: string): TelemetryEventInput {
  return {
    eventType: 'workflow.started',
    eventClass: 'audit',
    severity: 'info',
    source: 'extension',
    workflow: { workflowId: 'hague', runId },
  }
}

function makeScheduler(
  store: TelemetryOutboxStore,
  fetchImpl: typeof fetch,
  nowRef: { ms: number },
  overrides: Partial<{ enableEmptyCheckReceipt: boolean }> = {}
) {
  return new TelemetrySyncScheduler({
    store,
    policy: {
      enabled: true,
      endpointUrl: 'https://telemetry.local/api/v1/telemetry/events/batch',
      timezone: 'Asia/Shanghai',
      windowStart: '12:00',
      windowEnd: '14:00',
      jitterMinutes: 0,
      enableCompression: false,
      ...(overrides.enableEmptyCheckReceipt !== undefined ? { enableEmptyCheckReceipt: overrides.enableEmptyCheckReceipt } : {}),
    },
    enableSessionReceipt: true,
    fetchImpl,
    now: () => nowRef.ms,
  })
}

function newStore(): TelemetryOutboxStore {
  return new TelemetryOutboxStore({
    indexedDB: new IDBFactory(),
    dbName: `p123-empty-${Date.now()}-${Math.random()}`,
    release: { extensionVersion: '2.3.0' },
  })
}

describe('Phase 12.3 W2: real scheduled empty-check receipts & offline recovery', () => {
  it('A14: emits exactly one scheduled empty-check receipt across repeated alarms and SW restart', async () => {
    const store = newStore()
    const nowRef = { ms: Date.parse('2026-12-29T12:20:00+08:00') }
    const receiptBodies: Array<Record<string, unknown>> = []
    const batchBodies: Array<Record<string, unknown>> = []
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>
      if (url.endsWith('/sync-sessions')) {
        receiptBodies.push(body)
        return new Response(JSON.stringify({ ok: true, duplicate: false }), { status: 200 })
      }
      batchBodies.push(body)
      return new Response(JSON.stringify({ protocolVersion: 1, batchId: body.batchId, acceptedEventIds: [], duplicateEventIds: [], rejectedEvents: [], serverTime: '2026-12-29T04:20:00Z' }), { status: 200 })
    })

    const s1 = makeScheduler(store, fetchMock as unknown as typeof fetch, nowRef)
    const r1 = await s1.runSync('scheduled')
    expect(r1.status).toBe('empty')
    expect(batchBodies).toHaveLength(0)
    expect(receiptBodies).toHaveLength(1)
    expect(receiptBodies[0].result).toBe('empty')
    expect(receiptBodies[0].rootTrigger).toBe('scheduled')
    expect(receiptBodies[0].cohortTargetCount).toBe(0)
    expect(receiptBodies[0].pendingCount).toBe(0)
    expect(receiptBodies[0].inFlightCount).toBe(0)

    // Repeat alarm in same window -> idempotent (no duplicate receipt!)
    nowRef.ms = Date.parse('2026-12-29T12:50:00+08:00')
    await s1.runSync('scheduled')
    expect(receiptBodies).toHaveLength(1)

    // Simulated Service Worker restart (fresh scheduler instance sharing same IndexedDB)
    const s2 = makeScheduler(store, fetchMock as unknown as typeof fetch, nowRef)
    nowRef.ms = Date.parse('2026-12-29T13:20:00+08:00')
    await s2.runSync('scheduled')
    expect(receiptBodies).toHaveLength(1)

    await store.close()
  })

  it('A14/A19: retries failed HTTP 503 empty-check with same session ID and does not retry HTTP 409 conflict', async () => {
    const store = newStore()
    const nowRef = { ms: Date.parse('2026-12-29T12:25:00+08:00') }
    let mode: 'fail503' | 'ok' | 'conflict409' = 'fail503'
    const receiptIds: string[] = []
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>
      receiptIds.push(String(body.syncSessionId))
      if (mode === 'fail503') {
        mode = 'ok'
        return new Response('unavailable', { status: 503 })
      }
      if (mode === 'conflict409') {
        return new Response(JSON.stringify({ detail: { errorCode: 'RECEIPT_CONTENT_CONFLICT' } }), { status: 409 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })

    const scheduler = makeScheduler(store, fetchMock as unknown as typeof fetch, nowRef)
    await scheduler.runSync('scheduled')
    expect(receiptIds).toHaveLength(1)
    const st1 = await store.getSyncState()
    // MUST NOT mark lastEmptyCheckKey before HTTP 2xx confirmation
    expect(st1.lastEmptyCheckKey).toBeUndefined()
    expect(st1.pendingSyncReceipts).toHaveLength(1)

    // Advance past backoff -> retry flushes SAME session ID and confirms lastEmptyCheckKey
    nowRef.ms = (st1.pendingSyncReceipts?.[0].nextRetryAtMs ?? nowRef.ms) + 1000
    await scheduler.runSync('retry')
    expect(receiptIds).toHaveLength(2)
    expect(receiptIds[1]).toBe(receiptIds[0])
    const st2 = await store.getSyncState()
    expect(st2.lastEmptyCheckKey).toBeTruthy()
    expect(st2.pendingSyncReceipts).toHaveLength(0)

    // HTTP 409 on next day window -> non-retryable, drops from retry queue and records error code
    mode = 'conflict409'
    nowRef.ms = Date.parse('2026-12-30T12:25:00+08:00')
    await scheduler.runSync('scheduled')
    const st3 = await store.getSyncState()
    expect(st3.pendingSyncReceipts).toHaveLength(0)
    expect(st3.lastSyncErrorCode).toBe('RECEIPT_CONTENT_CONFLICT')

    await store.close()
  })

  it('A15: business event arriving after empty-check in same window still uploads and emits synced receipt', async () => {
    const store = newStore()
    const nowRef = { ms: Date.parse('2026-12-29T12:15:00+08:00') }
    const receipts: Array<Record<string, unknown>> = []
    let batchCount = 0
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>
      if (url.endsWith('/sync-sessions')) {
        receipts.push(body)
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      batchCount += 1
      const evs = Array.isArray(body.events) ? (body.events as Array<{ eventId: string }>) : []
      return new Response(
        JSON.stringify({
          protocolVersion: 1,
          batchId: String(body.batchId),
          acceptedEventIds: evs.map(e => e.eventId),
          duplicateEventIds: [],
          rejectedEvents: [],
          serverTime: '2026-12-29T04:30:00Z',
        }),
        { status: 200 }
      )
    })

    const scheduler = makeScheduler(store, fetchMock as unknown as typeof fetch, nowRef)
    await scheduler.runSync('scheduled')
    expect(receipts).toHaveLength(1)
    expect(receipts[0].result).toBe('empty')

    // Business event arrives later in same window
    await store.appendEvent(makeEvent('run-after-empty'))
    nowRef.ms = Date.parse('2026-12-29T12:45:00+08:00')
    const r2 = await scheduler.runSync('scheduled')
    expect(r2.status).toBe('synced')
    expect(batchCount).toBe(1)
    expect(receipts).toHaveLength(2)
    expect(receipts[1].result).toBe('synced')
    expect(receipts[1].cohortTargetCount).toBe(1)
    expect(receipts[1].cohortAckedCount).toBe(1)

    await store.close()
  })

  it('A16: manual, out-of-window, quarantined, storage error, and rollback switch emit ZERO empty receipts', async () => {
    const store = newStore()
    const nowRef = { ms: Date.parse('2026-12-29T12:20:00+08:00') }
    const sent: string[] = []
    const fetchMock = vi.fn(async (url: string) => {
      sent.push(url)
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })

    // 1. Manual trigger with empty queue -> ZERO receipts
    const s = makeScheduler(store, fetchMock as unknown as typeof fetch, nowRef)
    await s.runSync('manual')
    expect(sent).toHaveLength(0)

    // 2. Out-of-window scheduled trigger -> ZERO receipts
    nowRef.ms = Date.parse('2026-12-29T14:05:00+08:00')
    await s.runSync('scheduled')
    expect(sent).toHaveLength(0)

    // 3. Rollback switch enableEmptyCheckReceipt=false -> ZERO receipts
    nowRef.ms = Date.parse('2026-12-29T12:20:00+08:00')
    const sOff = makeScheduler(store, fetchMock as unknown as typeof fetch, nowRef, { enableEmptyCheckReceipt: false })
    await sOff.runSync('scheduled')
    expect(sent).toHaveLength(0)

    // 4. Storage read failure (captureCohortWatermark rejects) -> failed & ZERO receipts
    const brokenStore = newStore()
    vi.spyOn(brokenStore, 'captureCohortWatermark').mockRejectedValueOnce(new Error('idb_locked'))
    const sBroken = makeScheduler(brokenStore, fetchMock as unknown as typeof fetch, nowRef)
    const rBroken = await sBroken.runSync('scheduled')
    expect(rBroken.status).toBe('failed')
    expect(rBroken.error).toBe('storage_read_failed')
    expect(sent).toHaveLength(0)
    await brokenStore.close()

    // 5. Quarantined event present -> ZERO empty receipts
    const qStore = newStore()
    const rec = await qStore.appendEvent(makeEvent('run-quar'))
    const claimed = await qStore.claimPendingBatch({ maxEvents: 1, maxBytes: 100_000, nowMs: 1 })
    if (claimed && rec) {
      await qStore.settleBatch(
        claimed.batch.batchId,
        { acceptedEventIds: [], duplicateEventIds: [], rejectedEvents: [{ eventId: rec.eventId, errorCode: 'BAD', reason: 'test', permanent: true }] },
        2
      )
    }
    const sQuar = makeScheduler(qStore, fetchMock as unknown as typeof fetch, nowRef)
    await sQuar.runSync('scheduled')
    expect(sent).toHaveLength(0)
    await qStore.close()

    await store.close()
  })
})

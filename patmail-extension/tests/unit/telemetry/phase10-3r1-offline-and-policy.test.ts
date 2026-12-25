import { IDBFactory } from 'fake-indexeddb'
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_TELEMETRY_SYNC_POLICY,
  TELEMETRY_PROTOCOL_VERSION,
  type TelemetryBatchRequest,
  type TelemetrySyncPolicy,
} from '../../../src/telemetry/contracts/events'
import { TelemetryOutboxStore } from '../../../src/telemetry/persistence/indexed-db'
import {
  TelemetrySyncScheduler,
  computeStableJitterMinutes,
  isWithinSyncWindow,
} from '../../../src/telemetry/sync/scheduler'

function makeStore(name: string): TelemetryOutboxStore {
  return new TelemetryOutboxStore({
    indexedDB: new IDBFactory(),
    dbName: name,
    release: { extensionVersion: '2.0.0' },
  })
}

async function seedEvents(store: TelemetryOutboxStore, count: number): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await store.appendEvent({
      eventType: i % 2 === 0 ? 'workflow.started' : 'workflow.completed',
      severity: 'info',
      source: 'extension',
      workflow: { workflowId: 'billing', runId: `run_sched_${Math.floor(i / 2)}`, attemptId: 'att_1' },
      trace: { traceId: `trc_sched_${Math.floor(i / 2)}` },
      outcome: { status: i % 2 === 0 ? 'started' : 'success' },
    })
  }
}

function okBatchResponse(bodyRaw: BodyInit | null | undefined): Response {
  const req = JSON.parse(typeof bodyRaw === 'string' ? bodyRaw : '{}') as TelemetryBatchRequest
  return new Response(
    JSON.stringify({
      protocolVersion: TELEMETRY_PROTOCOL_VERSION,
      batchId: req.batchId,
      acceptedEventIds: req.events.map(e => e.eventId),
      duplicateEventIds: [],
      rejectedEvents: [],
      serverTime: new Date().toISOString(),
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  )
}

describe('Phase 10.3-R2 Stage 3: REAL TelemetrySyncScheduler, lunch window & in-flight revocation (R606/R608)', () => {
  it('evaluates Asia/Shanghai lunch sync window boundaries via production isWithinSyncWindow()', () => {
    const policy: TelemetrySyncPolicy = {
      ...DEFAULT_TELEMETRY_SYNC_POLICY,
      timezone: 'Asia/Shanghai',
      windowStart: '12:00',
      windowEnd: '14:00',
      jitterMinutes: 0,
    }
    expect(isWithinSyncWindow(Date.parse('2026-12-25T03:59:59Z'), policy).inWindow).toBe(false) // 11:59:59
    expect(isWithinSyncWindow(Date.parse('2026-12-25T04:00:00Z'), policy).inWindow).toBe(true) // 12:00:00
    expect(isWithinSyncWindow(Date.parse('2026-12-25T04:30:00Z'), policy).inWindow).toBe(true) // 12:30:00
    expect(isWithinSyncWindow(Date.parse('2026-12-25T05:59:59Z'), policy).inWindow).toBe(true) // 13:59:59
    const end = isWithinSyncWindow(Date.parse('2026-12-25T06:00:00Z'), policy) // 14:00:00
    expect(end.inWindow).toBe(false)
    expect(end.afterWindow).toBe(true)
    expect(isWithinSyncWindow(Date.parse('2026-12-25T06:00:01Z'), policy).afterWindow).toBe(true)

    // Deterministic jitter stability per installation/day & spread across installations
    const j1a = computeStableJitterMinutes('inst-alpha', '2026-12-25', 90)
    const j1b = computeStableJitterMinutes('inst-alpha', '2026-12-25', 90)
    expect(j1a).toBe(j1b)
    expect(j1a).toBeGreaterThanOrEqual(0)
    expect(j1a).toBeLessThan(90)
    const distinctOffsets = new Set(
      Array.from({ length: 20 }, (_, i) => computeStableJitterMinutes(`inst-${i}`, '2026-12-25', 90)),
    )
    expect(distinctOffsets.size).toBeGreaterThan(5)
  })

  it('skips scheduled sync before 12:00, syncs inside 12:00-14:00, and catches up missed window at 14:30', async () => {
    const store = makeStore('p103r2-sched-window')
    await seedEvents(store, 2)
    let nowMs = Date.parse('2026-12-25T03:59:59Z') // 11:59:59 Asia/Shanghai
    const calls: number[] = []
    const scheduler = new TelemetrySyncScheduler({
      store,
      now: () => nowMs,
      policy: {
        enabled: true,
        endpointUrl: 'https://telemetry.example.com/api/v1/telemetry/events/batch',
        timezone: 'Asia/Shanghai',
        windowStart: '12:00',
        windowEnd: '14:00',
        jitterMinutes: 0,
        catchUpMissedWindow: true,
      },
      fetchImpl: async (_url, init) => {
        calls.push(nowMs)
        return okBatchResponse(init?.body)
      },
    })

    // 11:59:59 -> skipped
    const rBefore = await scheduler.runSync('scheduled')
    expect(rBefore.status).toBe('skipped_window')
    expect(calls).toHaveLength(0)

    // 14:30:00 missed lunch window -> catch-up sync executes automatically
    nowMs = Date.parse('2026-12-25T06:30:00Z')
    const rCatchup = await scheduler.runSync('scheduled')
    expect(rCatchup.status).toBe('synced')
    expect(rCatchup.acceptedCount).toBe(2)
    expect(calls).toHaveLength(1)
    const state = await store.getSyncState()
    expect(state.lastSyncedWindowKey).toBe('2026-12-25')
    expect(state.missedWindowDetected).toBe(false)
  })

  it('guards concurrent scheduled alarms via lock and handles lost ACK idempotently', async () => {
    const store = makeStore('p103r2-sched-concurrency')
    await seedEvents(store, 2)
    let fetchCount = 0
    let releaseFirst!: () => void
    const firstGate = new Promise<void>(r => {
      releaseFirst = r
    })
    const scheduler = new TelemetrySyncScheduler({
      store,
      now: () => Date.parse('2026-12-25T04:30:00Z'),
      policy: {
        enabled: true,
        endpointUrl: 'https://telemetry.example.com/api/v1/telemetry/events/batch',
        jitterMinutes: 0,
      },
      fetchImpl: async (_url, init) => {
        fetchCount += 1
        if (fetchCount === 1) {
          await firstGate
          throw new Error('simulated_connection_drop_after_commit')
        }
        return okBatchResponse(init?.body)
      },
    })

    const p1 = scheduler.runSync('scheduled')
    const p2 = await scheduler.runSync('scheduled')
    expect(p2.status).toBe('skipped_busy')

    releaseFirst()
    const r1 = await p1
    expect(r1.status).toBe('offline')
    // Batch must be released back to pending (never dropped!)
    expect((await store.listPendingEvents(10)).length).toBe(2)

    // Retry succeeds cleanly with zero lost events
    const rRetry = await scheduler.runSync('manual')
    expect(rRetry.status).toBe('synced')
    expect(rRetry.acceptedCount).toBe(2)
    expect((await store.listPendingEvents(10)).length).toBe(0)
  })

  it('aborts in-flight fetch via AbortController and releases batch lease when permission is revoked mid-upload', async () => {
    const store = makeStore('p103r2-sched-abort')
    await seedEvents(store, 4)
    let allowUpload = true
    let abortedSeen = false

    const scheduler = new TelemetrySyncScheduler({
      store,
      now: () => Date.parse('2026-12-25T04:30:00Z'),
      canUpload: () => allowUpload,
      policy: {
        enabled: true,
        endpointUrl: 'https://telemetry.example.com/api/v1/telemetry/events/batch',
        maxBatchEvents: 2,
        jitterMinutes: 0,
      },
      fetchImpl: async (_url, init) => {
        return new Promise<Response>((_res, rej) => {
          const signal = init?.signal
          if (signal) {
            signal.addEventListener('abort', () => {
              abortedSeen = true
              rej(new DOMException('Aborted', 'AbortError'))
            })
          }
          // Revoke permission mid-flight immediately after fetch starts
          allowUpload = false
          scheduler.updatePolicy({ enabled: false })
        })
      },
    })

    const r = await scheduler.runSync('manual')
    expect(abortedSeen).toBe(true)
    expect(r.status).toBe('skipped_local_disabled')
    // All 4 events remain safely pending in IndexedDB
    expect((await store.listPendingEvents(10)).length).toBe(4)

    // Re-enabling drains all 4 events cleanly
    allowUpload = true
    scheduler.updatePolicy({ enabled: true })
    const scheduler2 = new TelemetrySyncScheduler({
      store,
      now: () => Date.parse('2026-12-25T04:30:00Z'),
      canUpload: () => true,
      policy: {
        enabled: true,
        endpointUrl: 'https://telemetry.example.com/api/v1/telemetry/events/batch',
        maxBatchEvents: 2,
        jitterMinutes: 0,
      },
      fetchImpl: async (_url, init) => okBatchResponse(init?.body),
    })
    const r2 = await scheduler2.runSync('manual')
    expect(r2.status).toBe('synced')
    expect(r2.acceptedCount).toBe(4)
  })
})

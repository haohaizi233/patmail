import { IDBFactory } from 'fake-indexeddb'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  bootstrapTelemetryRuntime,
  getTelemetryScheduler,
  resetTelemetrySingletonsForTests,
} from '../../../src/telemetry/core/runtime-singleton'
import { TELEMETRY_CONFIG_STORAGE_KEY } from '../../../src/telemetry/configuration/config-store'
import { TELEMETRY_POLICY_STORAGE_KEY } from '../../../src/telemetry/policy/contracts'
import { TelemetryOutboxStore } from '../../../src/telemetry/persistence/indexed-db'
import {
  isWithinSyncWindow,
  TelemetrySyncScheduler,
} from '../../../src/telemetry/sync/scheduler'
import { DEFAULT_TELEMETRY_SYNC_POLICY } from '../../../src/telemetry/contracts/events'

function makeStore(name: string, nowFn = () => Date.now()): TelemetryOutboxStore {
  return new TelemetryOutboxStore({
    indexedDB: new IDBFactory(),
    dbName: name,
    now: nowFn,
    release: { extensionVersion: '2.0.0' },
  })
}

async function seedPending(store: TelemetryOutboxStore, count: number, severity: 'info' | 'debug' = 'info'): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await store.appendEvent({
      eventType: severity === 'debug' ? 'step.started' : 'workflow.started',
      severity,
      source: 'extension',
      workflow: { workflowId: 'hague', runId: `run_${i}`, attemptId: 'att_1' },
      trace: { traceId: `trc_${i}` },
      outcome: { status: 'started' },
    })
  }
}

describe('Phase 10.3 P1-405/P1-406: scheduler recovery, lunch-window, fault matrix & IDB governance', () => {
  afterEach(() => {
    resetTelemetrySingletonsForTests()
    vi.unstubAllGlobals()
  })

  it('auto-recovers scheduler enabled state after bootstrapTelemetryRuntime finishes', async () => {
    const storageData: Record<string, unknown> = {
      [TELEMETRY_CONFIG_STORAGE_KEY]: {
        schemaVersion: 1,
        enabled: true,
        collectionEnabled: true,
        syncEnabled: true,
        controlPlaneEnabled: true,
        nativeMirrorEnabled: false,
        serverBaseUrl: 'https://telemetry.example.invalid',
        syncPolicy: { ...DEFAULT_TELEMETRY_SYNC_POLICY, enabled: true, endpointUrl: 'https://telemetry.example.invalid/api/v1/telemetry/events/batch' },
      },
      [TELEMETRY_POLICY_STORAGE_KEY]: {
        schemaVersion: 1,
        policyId: 'enterprise-default',
        revision: 1,
        status: 'published',
        collection: { enabled: true, workflowLifecycle: true, stepLifecycle: true, businessOutcomes: true, errors: true, wal: true, performance: { enabled: true, sampleRate: 1, slowThresholdMs: 3000 } },
        sync: { enabled: true, timezone: 'Asia/Shanghai', windowStart: '12:00', windowEnd: '14:00', jitterMinutes: 90, maxBatchEvents: 250, maxBatchBytes: 262144, compression: 'gzip', catchUpMissedWindow: true },
        retry: { initialDelayMs: 30000, maxDelayMs: 3600000, multiplier: 2, jitterRatio: 0.2 },
        retention: { acknowledgedDays: 7, diagnosticDays: 7 },
        workflowOverrides: {},
      },
    }
    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: vi.fn(async (key?: string | string[]) => {
            if (typeof key === 'string') return { [key]: storageData[key] }
            return { ...storageData }
          }),
          set: vi.fn(async (items: Record<string, unknown>) => { Object.assign(storageData, items) }),
        },
        onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
      },
      runtime: { getManifest: () => ({ version: '2.0.0' }) },
    })

    // Scheduler created BEFORE bootstrap finishes starts fail-closed.
    const scheduler = getTelemetryScheduler()
    expect(scheduler.getPolicy().enabled).toBe(false)

    await bootstrapTelemetryRuntime()
    // Must automatically refresh once policy cache resolves without manual intervention.
    expect(scheduler.getPolicy().enabled).toBe(true)
  })

  it('aborts in-flight upload on permission revocation and releases batch lease without incrementing failures', async () => {
    const store = makeStore('p103-abort')
    await seedPending(store, 2)

    let aborted = false
    const scheduler = new TelemetrySyncScheduler({
      store,
      policy: {
        enabled: true,
        endpointUrl: 'https://telemetry.example.invalid/api/v1/telemetry/events/batch',
        maxBatchEvents: 10,
      },
      fetchImpl: (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            aborted = true
            reject(new DOMException('aborted', 'AbortError'))
          })
          setTimeout(() => scheduler.abortActiveSync('permission_revoked'), 10)
        }),
    })

    const res = await scheduler.runSync('manual')
    expect(aborted).toBe(true)
    expect(res.status).toBe('skipped_local_disabled')
    const counts = await store.getCounts()
    expect(counts.pendingCount).toBe(2)
    expect(counts.inFlightCount).toBe(0)
    const state = await store.getSyncState()
    expect(state.consecutiveFailures).toBe(0)
  })

  it('evaluates Asia/Shanghai lunch-window boundaries accurately (11:59:59 .. 14:00:01)', () => {
    const policy = { ...DEFAULT_TELEMETRY_SYNC_POLICY, timezone: 'Asia/Shanghai', windowStart: '12:00', windowEnd: '14:00' }
    const at = (iso: string) => Date.parse(iso)
    expect(isWithinSyncWindow(at('2026-12-25T11:59:59+08:00'), policy).inWindow).toBe(false)
    expect(isWithinSyncWindow(at('2026-12-25T12:00:00+08:00'), policy).inWindow).toBe(true)
    expect(isWithinSyncWindow(at('2026-12-25T12:30:00+08:00'), policy).inWindow).toBe(true)
    expect(isWithinSyncWindow(at('2026-12-25T13:59:59+08:00'), policy).inWindow).toBe(true)
    expect(isWithinSyncWindow(at('2026-12-25T14:00:00+08:00'), policy).inWindow).toBe(false)
    expect(isWithinSyncWindow(at('2026-12-25T14:00:01+08:00'), policy).afterWindow).toBe(true)
  })

  it('handles HTTP 200 bad JSON, 409, 413 split, 429 Retry-After, 500/502/503/504 without deleting events', async () => {
    const statuses = [409, 429, 500, 502, 503, 504]
    for (const status of statuses) {
      const store = makeStore(`p103-http-${status}`)
      await seedPending(store, 2)
      const scheduler = new TelemetrySyncScheduler({
        store,
        policy: { enabled: true, endpointUrl: 'https://telemetry.example.invalid/batch' },
        fetchImpl: async () =>
          new Response(JSON.stringify({ error: 'fault' }), {
            status,
            headers: status === 429 ? { 'Retry-After': '120' } : undefined,
          }),
      })
      const res = await scheduler.runSync('manual')
      expect(res.status).toBe('failed')
      expect(res.error).toBe(`HTTP_${status}`)
      expect((await store.getCounts()).pendingCount).toBe(2)
    }

    // Bad JSON on HTTP 200
    const badJsonStore = makeStore('p103-bad-json')
    await seedPending(badJsonStore, 1)
    const badJsonSched = new TelemetrySyncScheduler({
      store: badJsonStore,
      policy: { enabled: true, endpointUrl: 'https://telemetry.example.invalid/batch' },
      fetchImpl: async () => new Response('not-json{{{', { status: 200 }),
    })
    const badRes = await badJsonSched.runSync('manual')
    expect(badRes.status).toBe('failed')
    expect(badRes.error).toBe('invalid_json_response')
    expect((await badJsonStore.getCounts()).pendingCount).toBe(1)

    // HTTP 413 reduces batch cap
    const splitStore = makeStore('p103-413')
    await seedPending(splitStore, 4)
    const splitSched = new TelemetrySyncScheduler({
      store: splitStore,
      policy: { enabled: true, endpointUrl: 'https://telemetry.example.invalid/batch', maxBatchEvents: 4 },
      fetchImpl: async () => new Response('too large', { status: 413 }),
    })
    const r413 = await splitSched.runSync('manual')
    expect(r413.error).toBe('HTTP_413')
    expect(splitSched.getPolicy().maxBatchEvents).toBe(2)
    expect((await splitStore.getCounts()).pendingCount).toBe(4)
  })

  it('uses bounded cursors for listPendingEvents/listRecentEvents and never silently deletes pending business events on pressure', async () => {
    const store = makeStore('p103-idb-cap')
    await seedPending(store, 5, 'info')
    await seedPending(store, 4, 'debug')

    const pendingPage = await store.listPendingEvents(3)
    expect(pendingPage).toHaveLength(3)
    expect(pendingPage[0].sequence).toBe(1)

    const recentPage = await store.listRecentEvents(2)
    expect(recentPage).toHaveLength(2)
    expect(recentPage[0].sequence).toBe(9)

    const budget = await store.enforceCapacityBudget(6, 0)
    expect(budget.droppedDebug).toBe(3)
    expect(budget.degraded).toBe(false)

    // Force tight limit where only critical/info remain -> must mark degraded, NOT delete info events
    const tight = await store.enforceCapacityBudget(2, 0)
    expect(tight.degraded).toBe(true)
    const counts = await store.getCounts()
    expect(counts.pendingCount).toBe(5)
    const health = await store.getStorageHealth()
    expect(health.dataGapDetected).toBe(true)
    expect(health.dataGapReason).toBe('soft_limit_pressure')
  })
})

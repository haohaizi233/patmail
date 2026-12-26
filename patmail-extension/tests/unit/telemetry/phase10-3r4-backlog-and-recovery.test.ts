/**
 * Phase 10.3-R4 (R802.4, R802.5, R803, R807.1/R807.2):
 * Comprehensive tests for:
 * - Catalog A (100) + upgrade -> Catalog B (20) homogeneous batching
 * - Expired lease recovery preserving original catalogRef
 * - Legacy IndexedDB records without catalogRef never stamped with newer digest
 * - Mixed backlog draining without head-of-line starvation
 * - Late download receipt retaining catalogRef across upgrade
 * - Truly old server binary (no serverCatalogVersion) marked recoverableCompatibility + CATALOG_SERVER_UPGRADE_REQUIRED
 * - reevaluateQuarantinedEvents (dry-run + real) blocking sensitive/invalid events
 * - requireCatalogIdentity fail-safe (CATALOG_IDENTITY_UNAVAILABLE)
 * - getTelemetryHealthSnapshot() state transitions
 */
import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TelemetryOutboxStore } from '../../../src/telemetry/persistence/indexed-db'
import { TelemetrySyncScheduler } from '../../../src/telemetry/sync/scheduler'
import type { EventCatalogRef, TelemetryEventInput } from '../../../src/telemetry/contracts/events'
import {
  bootstrapTelemetryRuntime,
  getTelemetryHealthSnapshot,
  getTelemetryStore,
  resetTelemetrySingletonsForTests,
} from '../../../src/telemetry/core/runtime-singleton'
import { TELEMETRY_CONFIG_STORAGE_KEY } from '../../../src/telemetry/configuration/config-store'
import { TELEMETRY_POLICY_STORAGE_KEY } from '../../../src/telemetry/policy/contracts'
import { DownloadReceiptCoordinator } from '../../../src/telemetry/receipts/download-receipt'

const CATALOG_A: EventCatalogRef = {
  schemaVersion: 2,
  catalogVersion: '10.3r3-1',
  catalogDigest: 'a'.repeat(64),
  extensionVersion: '2.0.0',
}

const CATALOG_B: EventCatalogRef = {
  schemaVersion: 2,
  catalogVersion: '10.3r4-1',
  catalogDigest: 'b'.repeat(64),
  extensionVersion: '2.1.0',
}

function makeItemEvent(i: number, workflowId = 'patent-annuity-verification'): TelemetryEventInput {
  return {
    eventType: 'business.item.verified',
    severity: 'info',
    source: 'extension',
    workflow: { workflowId, runId: `run-${i}` },
    trace: { traceId: `trc-${i}` },
    outcome: { status: 'success', certainty: 'confirmed' },
    metrics: { itemCount: 1 },
    attributes: { metricId: 'annuity_verified', businessUnit: 'checked_record', operationId: `anop_${i}`, measurementVersion: 2 },
  }
}

let dbSeq = 0
function nextDbName(): string {
  dbSeq += 1
  return `patmail-r4-backlog-${Date.now()}-${dbSeq}`
}

afterEach(async () => {
  try {
    await getTelemetryStore().close()
  } catch {
    /* ignore */
  }
  resetTelemetrySingletonsForTests()
  vi.unstubAllGlobals()
})

describe('Phase 10.3-R4 backlog catalog snapshots and safe recovery', () => {
  it('keeps Catalog A (100) and Catalog B (20) batches strictly homogeneous with no loss or double count', async () => {
    const dbName = nextDbName()
    let currentRef: EventCatalogRef | null = CATALOG_A
    const store = new TelemetryOutboxStore({ dbName, getCatalogRef: () => currentRef, release: { extensionVersion: '2.0.0' } })
    for (let i = 0; i < 100; i += 1) {
      await store.appendEvent(makeItemEvent(i))
    }
    // Simulate extension upgrade -> Catalog B
    currentRef = CATALOG_B
    const storeB = new TelemetryOutboxStore({ dbName, getCatalogRef: () => currentRef, release: { extensionVersion: '2.1.0' } })
    for (let i = 100; i < 120; i += 1) {
      await storeB.appendEvent(makeItemEvent(i))
    }

    const batches: Array<{ catalogVersion?: string; catalogDigest?: string; count: number; eventIds: string[] }> = []
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const payload = JSON.parse(typeof init?.body === 'string' ? init.body : '') as {
        batchId: string
        catalogVersion?: string
        catalogDigest?: string
        events: Array<{ eventId: string }>
      }
      batches.push({
        catalogVersion: payload.catalogVersion,
        catalogDigest: payload.catalogDigest,
        count: payload.events.length,
        eventIds: payload.events.map(e => e.eventId),
      })
      return new Response(
        JSON.stringify({
          protocolVersion: 1,
          batchId: payload.batchId,
          acceptedEventIds: payload.events.map(e => e.eventId),
          duplicateEventIds: [],
          rejectedEvents: [],
          serverCatalogVersion: CATALOG_B.catalogVersion,
          serverCatalogDigest: CATALOG_B.catalogDigest,
          catalogStatus: payload.catalogDigest === CATALOG_B.catalogDigest ? 'match' : 'client_behind',
          serverTime: new Date().toISOString(),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    })

    const scheduler = new TelemetrySyncScheduler({
      store: storeB,
      policy: {
        enabled: true,
        endpointUrl: 'https://telemetry.example.test/api/v1/telemetry/events/batch',
        windowStart: '00:00',
        windowEnd: '23:59',
        jitterMinutes: 0,
        enableCompression: false,
        maxBatchEvents: 60,
        maxBatchBytes: 512 * 1024,
      },
      fetchImpl: fetchMock,
      getCatalogIdentity: () => CATALOG_B,
      requireCatalogIdentity: true,
    })

    const res = await scheduler.runSync('manual')
    expect(res.status).toBe('synced')
    expect(res.acceptedCount).toBe(120)
    const uniqueIds = new Set(batches.flatMap(b => b.eventIds))
    expect(uniqueIds.size).toBe(120)
    // Catalog A (100) split into 60 + 40; Catalog B (20) in its own homogeneous batch of 20.
    expect(batches.filter(b => b.catalogVersion === '10.3r3-1').reduce((s, b) => s + b.count, 0)).toBe(100)
    expect(batches.filter(b => b.catalogVersion === '10.3r4-1').reduce((s, b) => s + b.count, 0)).toBe(20)
    expect(batches.every(b => b.catalogDigest === CATALOG_A.catalogDigest || b.catalogDigest === CATALOG_B.catalogDigest)).toBe(true)
  })

  it('preserves catalogRef across expired lease recovery and drains mixed legacy + A + B without starvation', async () => {
    const dbName = nextDbName()
    let nowMs = 1_000_000
    const legacyStore = new TelemetryOutboxStore({ dbName, now: () => nowMs, release: { extensionVersion: '1.9.0' } })
    await legacyStore.appendEvent({
      ...makeItemEvent(1, 'billing'),
      catalogBinding: { state: 'legacy_unknown', reason: 'pre_r901_fixture' },
    })
    const storeA = new TelemetryOutboxStore({ dbName, now: () => nowMs, getCatalogRef: () => CATALOG_A, release: { extensionVersion: '2.0.0' } })
    await storeA.appendEvent(makeItemEvent(2))
    const storeB = new TelemetryOutboxStore({ dbName, now: () => nowMs, getCatalogRef: () => CATALOG_B, release: { extensionVersion: '2.1.0' } })
    await storeB.appendEvent(makeItemEvent(3))

    // Claim Catalog A batch and let lease expire without ACK
    const first = await storeA.claimPendingBatch({ maxEvents: 10, maxBytes: 102400, leaseMs: 1000, nowMs })
    expect(first?.batch.catalogRef).toBeUndefined() // legacy record comes first by sequence
    nowMs += 5000
    const recovered = await storeB.recoverExpiredLeases(nowMs)
    expect(recovered).toBe(1)

    const seen: Array<{ catalogVersion?: string; extensionVersion?: string; count: number }> = []
    const scheduler = new TelemetrySyncScheduler({
      store: storeB,
      now: () => nowMs,
      policy: {
        enabled: true,
        endpointUrl: 'https://telemetry.example.test/api/v1/telemetry/events/batch',
        windowStart: '00:00',
        windowEnd: '23:59',
        jitterMinutes: 0,
        enableCompression: false,
        maxBatchEvents: 10,
        maxBatchBytes: 102400,
      },
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        const payload = JSON.parse(typeof init?.body === 'string' ? init.body : '') as {
          batchId: string
          catalogVersion?: string
          extensionVersion?: string
          events: Array<{ eventId: string }>
        }
        seen.push({
          catalogVersion: payload.catalogVersion,
          extensionVersion: payload.extensionVersion,
          count: payload.events.length,
        })
        return new Response(
          JSON.stringify({
            protocolVersion: 1,
            batchId: payload.batchId,
            acceptedEventIds: payload.events.map(e => e.eventId),
            duplicateEventIds: [],
            rejectedEvents: [],
            serverTime: new Date().toISOString(),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }) as unknown as typeof fetch,
      getCatalogIdentity: () => CATALOG_B,
      requireCatalogIdentity: true,
    })

    const res = await scheduler.runSync('manual')
    expect(res.acceptedCount).toBe(3)
    // Legacy record (1.9.0) MUST NOT be stamped with Catalog B!
    expect(seen).toEqual([
      { catalogVersion: undefined, extensionVersion: undefined, count: 1 },
      { catalogVersion: '10.3r3-1', extensionVersion: '2.0.0', count: 1 },
      { catalogVersion: '10.3r4-1', extensionVersion: '2.1.0', count: 1 },
    ])
  })

  it('marks old-binary permanent WORKFLOW_UNKNOWN as recoverableCompatibility and reevaluates safely', async () => {
    const dbName = nextDbName()
    const store = new TelemetryOutboxStore({ dbName, getCatalogRef: () => CATALOG_B, release: { extensionVersion: '2.1.0' } })
    const good = await store.appendEvent(makeItemEvent(10, 'patent-annuity-verification'))
    const sensitive = await store.appendEvent(makeItemEvent(11, 'billing'))
    expect(good).toBeTruthy()
    expect(sensitive).toBeTruthy()

    const scheduler = new TelemetrySyncScheduler({
      store,
      policy: {
        enabled: true,
        endpointUrl: 'https://telemetry.example.test/api/v1/telemetry/events/batch',
        windowStart: '00:00',
        windowEnd: '23:59',
        jitterMinutes: 0,
        enableCompression: false,
      },
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        const payload = JSON.parse(typeof init?.body === 'string' ? init.body : '') as { batchId: string }
        // Simulate truly old server binary WITHOUT serverCatalogVersion/serverCatalogDigest
        return new Response(
          JSON.stringify({
            protocolVersion: 1,
            batchId: payload.batchId,
            acceptedEventIds: [],
            duplicateEventIds: [],
            rejectedEvents: [
              { eventId: good!.eventId, reason: 'workflow_not_in_catalog', errorCode: 'WORKFLOW_UNKNOWN', permanent: true },
              { eventId: sensitive!.eventId, reason: 'secret_detected', errorCode: 'SENSITIVE_DATA_REJECTED', permanent: true },
            ],
            serverTime: new Date().toISOString(),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }) as unknown as typeof fetch,
      getCatalogIdentity: () => CATALOG_B,
      requireCatalogIdentity: true,
    })

    const res = await scheduler.runSync('manual')
    expect(res.rejectedCount).toBe(2)
    expect((await store.getSyncState()).lastSyncErrorCode).toBe('CATALOG_SERVER_UPGRADE_REQUIRED')
    expect(await store.countRecoverableQuarantined()).toBe(1)

    // Dry-run does not mutate status
    const dry = await store.reevaluateQuarantinedEvents({ dryRun: true })
    expect(dry.eligible).toBe(1)
    expect(dry.recovered).toBe(0)
    expect(dry.skippedBlocked).toBe(1)
    expect(dry.eventIds).toEqual([good!.eventId])

    // Real recovery ONLY restores the WORKFLOW_UNKNOWN event, never SENSITIVE_DATA_REJECTED
    const real = await store.reevaluateQuarantinedEvents({ dryRun: false, reason: 'catalog_upgraded' })
    expect(real.recovered).toBe(1)
    expect(real.skippedBlocked).toBe(1)
    expect((await store.getCounts()).pendingCount).toBe(1)
    expect((await store.getCounts()).quarantinedCount).toBe(1)
  })

  it('refuses to send new unversioned batch when requireCatalogIdentity=true and identity is unavailable', async () => {
    const store = new TelemetryOutboxStore({ dbName: nextDbName(), release: { extensionVersion: '2.1.0' } })
    await store.appendEvent(makeItemEvent(99))
    const fetchMock = vi.fn()
    const scheduler = new TelemetrySyncScheduler({
      store,
      policy: {
        enabled: true,
        endpointUrl: 'https://telemetry.example.test/api/v1/telemetry/events/batch',
        windowStart: '00:00',
        windowEnd: '23:59',
        jitterMinutes: 0,
      },
      fetchImpl: fetchMock,
      getCatalogIdentity: () => null,
      requireCatalogIdentity: true,
    })
    const res = await scheduler.runSync('manual')
    expect(res.status).toBe('failed')
    expect(res.error).toBe('CATALOG_IDENTITY_UNAVAILABLE')
    expect(fetchMock).not.toHaveBeenCalled()
    expect((await store.getCounts()).pendingCount).toBe(1)
    expect((await store.getSyncState()).catalogIdentityUnavailable).toBe(true)
  })

  it('retains original catalogRef on pending download receipts across upgrade', async () => {
    const persisted: Record<string, unknown> = {}
    const coord = new DownloadReceiptCoordinator({
      emit: () => undefined,
      storageGet: async k => (k in persisted ? { [k]: persisted[k] } : {}),
      storageSet: async items => { Object.assign(persisted, items) },
    })
    await coord.registerPending({
      operationId: 'op-dl-1',
      runId: 'run-dl-1',
      traceId: 'trc-dl-1',
      workflowId: 'billing',
      metricId: 'billing_workbook',
      businessUnit: 'billing_workbook',
      measurementVersion: 1,
      catalogRef: CATALOG_A,
      downloadId: 77,
    })
    const raw = persisted['patmail_telemetry_pending_receipts_v1'] as Array<{ catalogRef?: EventCatalogRef }>
    expect(raw[0].catalogRef).toEqual(CATALOG_A)
  })

  it('reports accurate telemetry health states for mismatch, pending reclassification, and waiting window', async () => {
    const storage: Record<string, unknown> = {
      [TELEMETRY_CONFIG_STORAGE_KEY]: {
        schemaVersion: 1,
        enabled: true,
        collectionEnabled: true,
        syncEnabled: true,
        controlPlaneEnabled: true,
        nativeMirrorEnabled: false,
        serverBaseUrl: 'https://telemetry.example.test',
        installationId: 'inst-health-1',
        enrollmentStatus: 'enrolled',
        lastUpdatedAt: '2026-12-26T00:00:00.000Z',
        configRevision: 1,
        syncPolicy: {
          enabled: true,
          endpointUrl: 'https://telemetry.example.test/api/v1/telemetry/events/batch',
          timezone: 'Asia/Shanghai',
          windowStart: '12:00',
          windowEnd: '14:00',
          jitterMinutes: 0,
        },
      },
      [TELEMETRY_POLICY_STORAGE_KEY]: {
        schemaVersion: 1,
        policyId: 'enterprise-default',
        revision: 3,
        updatedAt: '2026-12-26T00:00:00.000Z',
        collection: { enabled: true, workflowLifecycle: true, stepLifecycle: true, businessOutcomes: true, errors: true, wal: true, performance: { enabled: true, sampleRate: 1, slowThresholdMs: 3000 } },
        sync: { enabled: true, timezone: 'Asia/Shanghai', windowStart: '12:00', windowEnd: '14:00', jitterMinutes: 0, maxBatchEvents: 50, maxBatchBytes: 262144, compression: 'gzip', catchUpMissedWindow: true },
        retry: { initialDelayMs: 5000, maxDelayMs: 60000, maxAttempts: 5 },
        retention: { acknowledgedDays: 7, quarantinedDays: 30 },
        workflowOverrides: {},
      },
    }
    vi.stubGlobal('chrome', {
      runtime: { getManifest: () => ({ version: '2.0.0' }), sendMessage: vi.fn() },
      storage: {
        local: {
          get: vi.fn(async (k?: string | string[]) => {
            if (!k) return { ...storage }
            if (typeof k === 'string') return k in storage ? { [k]: storage[k] } : {}
            return Object.fromEntries(k.filter(x => x in storage).map(x => [x, storage[x]]))
          }),
          set: vi.fn(async (items: Record<string, unknown>) => Object.assign(storage, items)),
          remove: vi.fn(),
        },
        onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
      },
    })
    await bootstrapTelemetryRuntime()
    const store = getTelemetryStore()
    expect((await getTelemetryHealthSnapshot()).runtimeState).toBe('HEALTHY')

    await store.appendEvent(makeItemEvent(1))
    expect((await getTelemetryHealthSnapshot()).runtimeState).toBe('WAITING_FOR_WINDOW')

    await store.updateSyncState({ lastServerCatalogDigest: 'c'.repeat(64), lastCatalogStatus: 'client_ahead' })
    const mismatch = await getTelemetryHealthSnapshot()
    expect(mismatch.runtimeState).toBe('CATALOG_MISMATCH')
    expect(mismatch.activeCatalogDigestPrefix.length).toBe(12)
    expect(mismatch.serverCatalogDigestPrefix).toBe('c'.repeat(12))
  })
})

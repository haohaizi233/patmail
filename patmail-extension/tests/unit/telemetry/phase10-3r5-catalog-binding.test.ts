import { IDBFactory } from 'fake-indexeddb'
import { describe, expect, it, vi } from 'vitest'
import { TelemetryClient } from '../../../src/telemetry/core/sdk'
import { TelemetryOutboxStore } from '../../../src/telemetry/persistence/indexed-db'
import { TelemetrySyncScheduler } from '../../../src/telemetry/sync/scheduler'
import {
  TELEMETRY_PROTOCOL_VERSION,
  catalogBindingKey,
  resolveEventCatalogBinding,
  type EventCatalogBinding,
  type EventCatalogRef,
  type OutboxRecord,
  type TelemetryBatchRequest,
} from '../../../src/telemetry/contracts/events'

const CATALOG_A: EventCatalogRef = {
  schemaVersion: 2,
  catalogVersion: '10.3r5-catalog-a',
  catalogDigest: 'a'.repeat(64),
  extensionVersion: '2.0.0',
}

const CATALOG_B: EventCatalogRef = {
  schemaVersion: 2,
  catalogVersion: '10.3r5-catalog-b',
  catalogDigest: 'b'.repeat(64),
  extensionVersion: '2.0.0',
}

const CATALOG_C: EventCatalogRef = {
  schemaVersion: 2,
  catalogVersion: '10.3r5-catalog-c',
  catalogDigest: 'c'.repeat(64),
  extensionVersion: '2.1.0',
}

function makeAckResponse(body: TelemetryBatchRequest) {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'Content-Type': 'application/json' }),
    json: async () => ({
      protocolVersion: TELEMETRY_PROTOCOL_VERSION,
      batchId: body.batchId,
      acceptedEventIds: body.events.map(e => e.eventId),
      duplicateEventIds: [],
      rejectedEvents: [],
      serverCatalogVersion: CATALOG_B.catalogVersion,
      serverCatalogDigest: CATALOG_B.catalogDigest,
      catalogStatus: 'matched',
      serverTime: new Date().toISOString(),
    }),
  } as Response
}

async function seedRawLegacyRecord(
  idb: IDBFactory,
  dbName: string,
  eventId: string,
  sequence: number,
  extensionVersion: string,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const req = idb.open(dbName, 1)
    req.onerror = () => reject(req.error ?? new Error('idb open failed'))
    req.onsuccess = () => {
      const db = req.result
      const tx = db.transaction(['events', 'installations'], 'readwrite')
      const instStore = tx.objectStore('installations')
      const getReq = instStore.get('singleton') as IDBRequest<{ nextSequence: number; [k: string]: unknown } | undefined>
      getReq.onsuccess = () => {
        const inst = getReq.result ?? {
          id: 'singleton',
          installationId: 'inst-legacy-test',
          createdAtMs: Date.now(),
          nextSequence: sequence + 1,
          extensionVersion,
          compatibilityTarget: 'chrome114+',
          enrolled: false,
        }
        inst.nextSequence = Math.max(inst.nextSequence, sequence + 1)
        instStore.put(inst)
      }
      const record: OutboxRecord = {
        eventId,
        sequence,
        installationId: 'inst-legacy-test',
        status: 'pending',
        byteSize: 220,
        createdAtMs: Date.now() - 10_000,
        updatedAtMs: Date.now() - 10_000,
        retryCount: 0,
        // Intentionally NO catalogBinding and NO catalogRef (pre-R901 IndexedDB row).
        event: {
          schemaVersion: 1,
          eventId,
          installationId: 'inst-legacy-test',
          sequence,
          occurredAt: new Date(Date.now() - 10_000).toISOString(),
          eventType: 'workflow.completed',
          severity: 'info',
          source: 'extension',
          release: { extensionVersion },
          workflow: { workflowId: 'monthly-report', runId: `run-${eventId}` },
          outcome: { status: 'success', certainty: 'confirmed' },
        },
      }
      tx.objectStore('events').put(record)
      tx.oncomplete = () => {
        db.close()
        resolve()
      }
      tx.onerror = () => {
        db.close()
        reject(tx.error ?? new Error('idb tx failed'))
      }
    }
  })
}

function makeCapturingFetch(captured: TelemetryBatchRequest[]) {
  return vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const text = typeof init?.body === 'string' ? init.body : ''
    const parsed = JSON.parse(text) as TelemetryBatchRequest
    captured.push(parsed)
    return makeAckResponse(parsed)
  })
}

describe('Phase 10.3-R5 R901: immutable catalog binding & starvation-free multi-queue batching', () => {
  it('A05/A06/A07: legacy IDB records without catalogRef (same extVer, diff extVer, mixed) upload as legacy_unknown without Catalog B', async () => {
    const idb = new IDBFactory()
    const dbName = 'r901-legacy-unknown'
    const store = new TelemetryOutboxStore({
      indexedDB: idb,
      dbName,
      release: { extensionVersion: '2.0.0' },
      getCatalogRef: () => CATALOG_B,
    })
    await store.getOrCreateInstallation()
    await store.close()

    await seedRawLegacyRecord(idb, dbName, 'ev-leg-same', 1, '2.0.0')
    await seedRawLegacyRecord(idb, dbName, 'ev-leg-old', 2, '1.0.0')

    const captured: TelemetryBatchRequest[] = []
    const scheduler = new TelemetrySyncScheduler({
      store,
      policy: {
        enabled: true,
        endpointUrl: 'http://localhost:9999/api/v1/telemetry/batches',
        enableCompression: false,
      },
      fetchImpl: makeCapturingFetch(captured),
      getCatalogIdentity: () => CATALOG_B,
      requireCatalogIdentity: true,
      canUpload: () => true,
    })

    const res = await scheduler.runSync('manual')
    expect(res.status).toBe('synced')
    expect(captured).toHaveLength(1)
    expect(captured[0].catalogIdentityState).toBe('legacy_unknown')
    expect(captured[0].catalogDigest).toBeUndefined()
    expect(captured[0].catalogVersion).toBeUndefined()
    expect(captured[0].events).toHaveLength(2)
    await store.close()
  })

  it('A08/A09/A10: capture_unavailable and invalid_reference are deferred without stamping Catalog B', async () => {
    const idb = new IDBFactory()
    const store = new TelemetryOutboxStore({
      indexedDB: idb,
      dbName: 'r901-unavailable-invalid',
      release: { extensionVersion: '2.0.0' },
      getCatalogRef: () => null,
    })

    // A10: capture_unavailable
    const recUnavail = await store.appendEvent({
      eventType: 'workflow.completed',
      severity: 'info',
      source: 'extension',
      workflow: { workflowId: 'monthly-report', runId: 'run-unavail' },
      outcome: { status: 'success', certainty: 'confirmed' },
    })
    expect(recUnavail?.catalogBinding?.state).toBe('capture_unavailable')

    // A08: missing digest -> invalid_reference
    const badBinding: EventCatalogBinding = {
      state: 'known',
      ref: { schemaVersion: 2, catalogVersion: 'bad', catalogDigest: '', extensionVersion: '2.0.0' },
    }
    const recBad = await store.appendEvent({
      eventType: 'workflow.completed',
      severity: 'info',
      source: 'extension',
      workflow: { workflowId: 'monthly-report', runId: 'run-bad' },
      outcome: { status: 'success', certainty: 'confirmed' },
      catalogBinding: badBinding,
    })
    expect(recBad?.catalogBinding?.state).toBe('invalid_reference')

    const captured: TelemetryBatchRequest[] = []
    const scheduler = new TelemetrySyncScheduler({
      store,
      policy: {
        enabled: true,
        endpointUrl: 'http://localhost:9999/api/v1/telemetry/batches',
        enableCompression: false,
      },
      fetchImpl: makeCapturingFetch(captured),
      getCatalogIdentity: () => CATALOG_B,
      requireCatalogIdentity: true,
      canUpload: () => true,
    })

    const res = await scheduler.runSync('manual')
    expect(res.status).toBe('failed')
    expect(res.error).toMatch(/CATALOG_IDENTITY_UNAVAILABLE|INVALID_CATALOG_REFERENCE/)
    expect(captured).toHaveLength(0)

    const counts = await store.getCounts()
    expect(counts.pendingCount).toBe(2)
    expect(counts.captureUnavailableCount).toBe(1)
    expect(counts.invalidCatalogReferenceCount).toBe(1)
    await store.close()
  })

  it('A01/A02/A03/A04/A15/A16: freezes binding at emit time before flush and keeps A/B/C strictly homogeneous', async () => {
    let activeCatalog: EventCatalogRef = CATALOG_A
    const idb = new IDBFactory()
    const store = new TelemetryOutboxStore({
      indexedDB: idb,
      dbName: 'r901-freeze-abc',
      release: { extensionVersion: '2.0.0' },
      getCatalogRef: () => activeCatalog,
    })
    const client = new TelemetryClient({
      store,
      source: 'extension',
      release: { extensionVersion: '2.0.0' },
      getCatalogBinding: () => ({ state: 'known', ref: activeCatalog, capturedAtMs: Date.now() }),
    })

    // Emit under A, switch to B BEFORE flushing memory queue (A15).
    client.emit({
      eventType: 'workflow.completed',
      severity: 'info',
      source: 'extension',
      workflow: { workflowId: 'monthly-report', runId: 'run-a' },
      outcome: { status: 'success', certainty: 'confirmed' },
    })
    activeCatalog = CATALOG_B
    client.emit({
      eventType: 'workflow.completed',
      severity: 'info',
      source: 'extension',
      workflow: { workflowId: 'monthly-report', runId: 'run-b' },
      outcome: { status: 'success', certainty: 'confirmed' },
    })
    activeCatalog = CATALOG_C
    client.emit({
      eventType: 'workflow.completed',
      severity: 'info',
      source: 'extension',
      workflow: { workflowId: 'monthly-report', runId: 'run-c' },
      outcome: { status: 'success', certainty: 'confirmed' },
    })
    await client.flush()

    const captured: TelemetryBatchRequest[] = []
    const scheduler = new TelemetrySyncScheduler({
      store,
      policy: {
        enabled: true,
        endpointUrl: 'http://localhost:9999/api/v1/telemetry/batches',
        enableCompression: false,
      },
      fetchImpl: makeCapturingFetch(captured),
      getCatalogIdentity: () => activeCatalog,
      requireCatalogIdentity: true,
      canUpload: () => true,
    })

    const res = await scheduler.runSync('manual')
    expect(res.status).toBe('synced')
    expect(captured).toHaveLength(3)
    expect(captured.map(b => b.catalogVersion)).toEqual([
      CATALOG_A.catalogVersion,
      CATALOG_B.catalogVersion,
      CATALOG_C.catalogVersion,
    ])
    expect(captured.map(b => b.catalogDigest)).toEqual([
      CATALOG_A.catalogDigest,
      CATALOG_B.catalogDigest,
      CATALOG_C.catalogDigest,
    ])
    await store.close()
  })

  it('A17: capture_unavailable backlog ahead of healthy Catalog B events does NOT starve Catalog B', async () => {
    let activeCatalog: EventCatalogRef | null = null
    const idb = new IDBFactory()
    const store = new TelemetryOutboxStore({
      indexedDB: idb,
      dbName: 'r901-no-starvation',
      release: { extensionVersion: '2.0.0' },
      getCatalogRef: () => activeCatalog,
    })

    // Seed 500 capture_unavailable records first.
    for (let i = 0; i < 500; i += 1) {
      await store.appendEvent({
        eventType: 'workflow.completed',
        severity: 'info',
        source: 'extension',
        workflow: { workflowId: 'monthly-report', runId: `run-unavail-${i}` },
        outcome: { status: 'success', certainty: 'confirmed' },
      })
    }
    // Then 20 healthy known Catalog B records.
    activeCatalog = CATALOG_B
    for (let i = 0; i < 20; i += 1) {
      await store.appendEvent({
        eventType: 'workflow.completed',
        severity: 'info',
        source: 'extension',
        workflow: { workflowId: 'monthly-report', runId: `run-b-${i}` },
        outcome: { status: 'success', certainty: 'confirmed' },
      })
    }

    const captured: TelemetryBatchRequest[] = []
    const scheduler = new TelemetrySyncScheduler({
      store,
      policy: {
        enabled: true,
        endpointUrl: 'http://localhost:9999/api/v1/telemetry/batches',
        enableCompression: false,
      },
      fetchImpl: makeCapturingFetch(captured),
      getCatalogIdentity: () => CATALOG_B,
      requireCatalogIdentity: true,
      canUpload: () => true,
    })

    const res = await scheduler.runSync('manual')
    expect(res.status).toBe('synced')
    expect(res.acceptedCount).toBe(20)
    expect(captured).toHaveLength(1)
    expect(captured[0].catalogVersion).toBe(CATALOG_B.catalogVersion)
    expect(captured[0].catalogDigest).toBe(CATALOG_B.catalogDigest)

    const counts = await store.getCounts()
    expect(counts.acknowledgedCount).toBe(20)
    expect(counts.pendingCount).toBe(500)
    expect(counts.captureUnavailableCount).toBe(500)
    await store.close()
  })

  it('resolveEventCatalogBinding & catalogBindingKey handle malformed inputs deterministically', () => {
    const missing = resolveEventCatalogBinding(undefined, undefined)
    expect(missing.state).toBe('legacy_unknown')
    expect(catalogBindingKey(missing)).toBe('legacy_unknown')

    const badSchema = resolveEventCatalogBinding(undefined, {
      schemaVersion: 0,
      catalogVersion: 'v1',
      catalogDigest: 'd',
      extensionVersion: '2.0.0',
    })
    expect(badSchema.state).toBe('invalid_reference')
    expect(catalogBindingKey(badSchema)).toBe('invalid_reference')

    const valid = resolveEventCatalogBinding(undefined, CATALOG_A)
    expect(valid.state).toBe('known')
    expect(catalogBindingKey(valid)).toContain('10.3r5-catalog-a')
  })
})

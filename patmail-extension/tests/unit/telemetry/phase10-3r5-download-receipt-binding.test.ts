import { IDBFactory } from 'fake-indexeddb'
import { describe, expect, it, vi } from 'vitest'
import { TelemetryClient } from '../../../src/telemetry/core/sdk'
import { TelemetryOutboxStore } from '../../../src/telemetry/persistence/indexed-db'
import { DownloadReceiptCoordinator } from '../../../src/telemetry/receipts/download-receipt'
import { TelemetrySyncScheduler } from '../../../src/telemetry/sync/scheduler'
import {
  TELEMETRY_PROTOCOL_VERSION,
  type EventCatalogRef,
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

function makeAckFetch(captured: TelemetryBatchRequest[]) {
  return vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const text = typeof init?.body === 'string' ? init.body : ''
    const parsed = JSON.parse(text) as TelemetryBatchRequest
    captured.push(parsed)
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'Content-Type': 'application/json' }),
      json: async () => ({
        protocolVersion: TELEMETRY_PROTOCOL_VERSION,
        batchId: parsed.batchId,
        acceptedEventIds: parsed.events.map(e => e.eventId),
        duplicateEventIds: [],
        rejectedEvents: [],
      }),
    } as Response
  })
}

describe('Phase 10.3-R5 R902: cross-version late download receipt catalog inheritance', () => {
  it('B08/B10: receipt registered under Catalog A completed after upgrade to Catalog B (same extVer) uploads with Catalog A', async () => {
    let activeCatalog: EventCatalogRef = CATALOG_A
    const idb = new IDBFactory()
    const store = new TelemetryOutboxStore({
      indexedDB: idb,
      dbName: 'r902-ab-upgrade',
      release: { extensionVersion: '2.0.0' },
      getCatalogRef: () => activeCatalog,
    })
    const client = new TelemetryClient({
      store,
      source: 'background',
      release: { extensionVersion: '2.0.0' },
    })
    const coordinator = new DownloadReceiptCoordinator({
      emit: event => client.emit(event),
    })

    await coordinator.registerPending({
      operationId: 'op-r902-1',
      runId: 'run-r902-1',
      traceId: 'trace-r902-1',
      workflowId: 'billing-export',
      metricId: 'exported_records',
      businessUnit: 'bill_item',
      measurementVersion: 1,
      catalogBinding: { state: 'known', ref: CATALOG_A, capturedAtMs: 1000 },
      downloadId: 42,
    })

    activeCatalog = CATALOG_B
    expect(await coordinator.applyReceipt('op-r902-1', 'download_completed')).toBe('applied')
    // B13: duplicate callback ignored.
    expect(await coordinator.applyReceipt('op-r902-1', 'download_completed')).toBe('duplicate')
    await client.flush()

    const captured: TelemetryBatchRequest[] = []
    const scheduler = new TelemetrySyncScheduler({
      store,
      policy: { enabled: true, endpointUrl: 'http://localhost:9999/api/v1/telemetry/batches', enableCompression: false },
      fetchImpl: makeAckFetch(captured),
      getCatalogIdentity: () => activeCatalog,
      requireCatalogIdentity: true,
      canUpload: () => true,
    })

    const res = await scheduler.runSync('manual')
    expect(res.status).toBe('synced')
    expect(captured).toHaveLength(1)
    expect(captured[0].catalogVersion).toBe(CATALOG_A.catalogVersion)
    expect(captured[0].catalogDigest).toBe(CATALOG_A.catalogDigest)
    expect(captured[0].events).toHaveLength(1)
    await store.close()
  })

  it('B04/B05/B07/B09: timeout then restart hydrate then late completion after A -> B -> C upgrade keeps Catalog A', async () => {
    const storage = new Map<string, unknown>()
    let activeCatalog: EventCatalogRef = CATALOG_A
    const idb = new IDBFactory()
    const store = new TelemetryOutboxStore({
      indexedDB: idb,
      dbName: 'r902-abc-late',
      release: { extensionVersion: '2.0.0' },
      getCatalogRef: () => activeCatalog,
    })
    const client = new TelemetryClient({
      store,
      source: 'background',
      release: { extensionVersion: '2.0.0' },
    })

    const coord1 = new DownloadReceiptCoordinator({
      emit: event => client.emit(event),
      storageGet: async key => ({ [key]: storage.get(key) }),
      storageSet: async items => {
        for (const [k, v] of Object.entries(items)) storage.set(k, v)
      },
    })
    await coord1.registerPending({
      operationId: 'op-r902-late',
      runId: 'run-r902-late',
      traceId: 'trace-r902-late',
      workflowId: 'billing-export',
      metricId: 'exported_records',
      businessUnit: 'bill_item',
      measurementVersion: 1,
      catalogRef: CATALOG_A,
      downloadId: 77,
    })

    // Upgrade A -> B and timeout.
    activeCatalog = CATALOG_B
    expect(await coord1.applyReceipt('op-r902-late', 'confirmation_timeout')).toBe('applied')

    // Upgrade B -> C, simulate SW restart and hydrate.
    activeCatalog = CATALOG_C
    const coord2 = new DownloadReceiptCoordinator({
      emit: event => client.emit(event),
      storageGet: async key => ({ [key]: storage.get(key) }),
      storageSet: async items => {
        for (const [k, v] of Object.entries(items)) storage.set(k, v)
      },
    })
    expect(await coord2.hydrate()).toBe(1)
    expect(await coord2.applyReceipt('op-r902-late', 'download_completed')).toBe('applied')
    await client.flush()

    const captured: TelemetryBatchRequest[] = []
    const scheduler = new TelemetrySyncScheduler({
      store,
      policy: { enabled: true, endpointUrl: 'http://localhost:9999/api/v1/telemetry/batches', enableCompression: false },
      fetchImpl: makeAckFetch(captured),
      getCatalogIdentity: () => activeCatalog,
      requireCatalogIdentity: true,
      canUpload: () => true,
    })
    const res = await scheduler.runSync('manual')
    expect(res.status).toBe('synced')
    expect(captured).toHaveLength(1)
    expect(captured[0].catalogVersion).toBe(CATALOG_A.catalogVersion)
    expect(captured[0].catalogDigest).toBe(CATALOG_A.catalogDigest)
    expect(captured[0].events).toHaveLength(2)
    expect(captured[0].events.map(e => e.eventType)).toEqual(['business.item.unknown', 'business.item.verified'])
    await store.close()
  })

  it('B11/B12: legacy receipt without catalogRef inherits legacy_unknown; corrupt catalogRef becomes invalid_reference', async () => {
    const idb = new IDBFactory()
    const store = new TelemetryOutboxStore({
      indexedDB: idb,
      dbName: 'r902-legacy-corrupt',
      release: { extensionVersion: '2.0.0' },
      getCatalogRef: () => CATALOG_B,
    })
    const client = new TelemetryClient({ store, source: 'background', release: { extensionVersion: '2.0.0' } })
    const coordinator = new DownloadReceiptCoordinator({ emit: event => client.emit(event) })

    await coordinator.registerPending({
      operationId: 'op-legacy',
      runId: 'run-legacy',
      traceId: 'tr-legacy',
      workflowId: 'billing-export',
      metricId: 'exported_records',
      businessUnit: 'bill_item',
      measurementVersion: 1,
      downloadId: 101,
    })
    await coordinator.registerPending({
      operationId: 'op-corrupt',
      runId: 'run-corrupt',
      traceId: 'tr-corrupt',
      workflowId: 'billing-export',
      metricId: 'exported_records',
      businessUnit: 'bill_item',
      measurementVersion: 1,
      catalogRef: { schemaVersion: 0, catalogVersion: '', catalogDigest: '', extensionVersion: '2.0.0' },
      downloadId: 102,
    })

    expect(await coordinator.applyReceipt('op-legacy', 'download_completed')).toBe('applied')
    expect(await coordinator.applyReceipt('op-corrupt', 'download_interrupted', 'NETWORK')).toBe('applied')
    await client.flush()

    const counts = await store.getCounts()
    expect(counts.legacyUnknownCount).toBe(1)
    expect(counts.invalidCatalogReferenceCount).toBe(1)
    await store.close()
  })
})

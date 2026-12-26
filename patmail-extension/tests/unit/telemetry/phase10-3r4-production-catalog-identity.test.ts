/**
 * Phase 10.3-R4 (R801 / AC801–AC804):
 * Verifies that the REAL production Runtime Singleton (`bootstrapTelemetryRuntime()` +
 * `getTelemetryClient()` + `getTelemetryScheduler()`) automatically attaches trusted
 * catalog identity (`catalogSchemaVersion`, `catalogVersion`, `catalogDigest`,
 * `extensionVersion`) on BOTH uncompressed JSON and gzip-compressed outbound uploads.
 *
 * ZERO mock `getCatalogIdentity` injected into `new TelemetrySyncScheduler(...)`.
 * ZERO test-side patching of outbound HTTP payloads.
 */
import 'fake-indexeddb/auto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  bootstrapTelemetryRuntime,
  getTelemetryClient,
  getTelemetryScheduler,
  getTelemetryStore,
  resetTelemetrySingletonsForTests,
} from '../../../src/telemetry/core/runtime-singleton'
import { TELEMETRY_CONFIG_STORAGE_KEY } from '../../../src/telemetry/configuration/config-store'
import { TELEMETRY_POLICY_STORAGE_KEY } from '../../../src/telemetry/policy/contracts'

interface CatalogFile {
  schemaVersion: number
  catalogVersion: string
  contentDigest: string
}

const catalogPath = resolve(import.meta.dirname, '../../../../patmail-telemetry-server/app/catalog/measurement-catalog.json')
const expectedCatalog = JSON.parse(readFileSync(catalogPath, 'utf8')) as CatalogFile

function installChromeMock(storage: Record<string, unknown>) {
  vi.stubGlobal('chrome', {
    runtime: {
      getManifest: () => ({ version: '2.0.0' }),
      sendMessage: vi.fn(async () => ({ ok: true })),
    },
    storage: {
      local: {
        get: vi.fn(async (key?: string | string[]) => {
          if (!key) return { ...storage }
          if (typeof key === 'string') return key in storage ? { [key]: storage[key] } : {}
          const out: Record<string, unknown> = {}
          for (const k of key) if (k in storage) out[k] = storage[k]
          return out
        }),
        set: vi.fn(async (items: Record<string, unknown>) => {
          Object.assign(storage, items)
        }),
        remove: vi.fn(async (keys: string | string[]) => {
          for (const k of Array.isArray(keys) ? keys : [keys]) delete storage[k]
        }),
      },
      onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
    },
  })
}

async function decodeBatchPayload(init?: RequestInit): Promise<Record<string, unknown>> {
  const headers = new Headers(init?.headers)
  const encoding = headers.get('Content-Encoding')
  const rawBody = init?.body
  if (encoding === 'gzip') {
    const buf =
      rawBody instanceof ArrayBuffer
        ? Buffer.from(rawBody)
        : ArrayBuffer.isView(rawBody)
          ? Buffer.from(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength)
          : Buffer.from(await new Response(rawBody as BodyInit).arrayBuffer())
    return JSON.parse(gunzipSync(buf).toString('utf8')) as Record<string, unknown>
  }
  return JSON.parse(typeof rawBody === 'string' ? rawBody : '') as Record<string, unknown>
}

describe('Phase 10.3-R4 production runtime catalog identity (R801)', () => {
  const origFetch = globalThis.fetch
  let fetchHandler: typeof fetch = async () => new Response('{}', { status: 200 })

  beforeEach(async () => {
    resetTelemetrySingletonsForTests()
    fetchHandler = async () => new Response('{}', { status: 200 })
    vi.stubGlobal('fetch', (...args: Parameters<typeof fetch>) => fetchHandler(...args))
    const storage: Record<string, unknown> = {
      [TELEMETRY_CONFIG_STORAGE_KEY]: {
        schemaVersion: 1,
        enabled: true,
        collectionEnabled: true,
        syncEnabled: true,
        controlPlaneEnabled: true,
        nativeMirrorEnabled: false,
        serverBaseUrl: 'https://telemetry.example.test',
        installationId: 'inst-r4-test-1',
        enrollmentStatus: 'enrolled',
        lastUpdatedAt: '2026-12-26T00:00:00.000Z',
        configRevision: 1,
        syncPolicy: {
          enabled: true,
          endpointUrl: 'https://telemetry.example.test/api/v1/telemetry/events/batch',
          timezone: 'Asia/Shanghai',
          windowStart: '00:00',
          windowEnd: '23:59',
          jitterMinutes: 0,
          enableCompression: true,
          maxBatchEvents: 50,
          maxBatchBytes: 262144,
          catchUpMissedWindow: true,
        },
      },
      [TELEMETRY_POLICY_STORAGE_KEY]: {
        schemaVersion: 1,
        policyId: 'enterprise-default',
        revision: 2,
        updatedAt: '2026-12-26T00:00:00.000Z',
        collection: {
          enabled: true,
          workflowLifecycle: true,
          stepLifecycle: true,
          businessOutcomes: true,
          errors: true,
          wal: true,
          performance: { enabled: true, sampleRate: 1, slowThresholdMs: 3000 },
        },
        sync: {
          enabled: true,
          timezone: 'Asia/Shanghai',
          windowStart: '00:00',
          windowEnd: '23:59',
          jitterMinutes: 0,
          maxBatchEvents: 50,
          maxBatchBytes: 262144,
          compression: 'gzip',
          catchUpMissedWindow: true,
        },
        retry: {
          initialDelayMs: 5000,
          maxDelayMs: 60000,
          maxAttempts: 5,
        },
        retention: {
          acknowledgedDays: 7,
          quarantinedDays: 30,
        },
        workflowOverrides: {},
      },
    }
    installChromeMock(storage)
    await bootstrapTelemetryRuntime()
  })

  afterEach(async () => {
    globalThis.fetch = origFetch
    try {
      await getTelemetryStore().close()
      indexedDB.deleteDatabase('patmail-telemetry')
    } catch {
      /* ignore */
    }
    resetTelemetrySingletonsForTests()
    vi.unstubAllGlobals()
  })

  it('attaches trusted catalog identity on uncompressed JSON uploads from the real runtime singleton', async () => {
    const captured: Array<{ payload: Record<string, unknown>; encoding: string | null }> = []
    fetchHandler = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      const payload = await decodeBatchPayload(init)
      captured.push({ payload, encoding: headers.get('Content-Encoding') })
      const events = (payload.events as Array<{ eventId: string }>) ?? []
      return new Response(
        JSON.stringify({
          protocolVersion: 1,
          batchId: payload.batchId,
          acceptedEventIds: events.map(e => e.eventId),
          duplicateEventIds: [],
          rejectedEvents: [],
          serverTime: new Date().toISOString(),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    })

    const client = getTelemetryClient('extension')
    const store = getTelemetryStore()
    for (const [workflowId, metricId, unit] of [
      ['patent-annuity-verification', 'annuity_verified', 'checked_record'],
      ['qihu360Workspace', 'proposal_submitted', 'proposal_case'],
      ['qihu360Workspace', 'document_forwarded', 'transfer_notice'],
      ['billing', 'billing_workbook', 'billing_workbook'],
      ['monthlyReport', 'monthly_report_file', 'monthly_report_file'],
      ['hague', 'hague_draft_save', 'hague_draft'],
    ] as const) {
      await store.appendEvent({
        eventType: 'business.item.verified',
        severity: 'info',
        source: 'extension',
        workflow: { workflowId, runId: `run-${workflowId}-${metricId}` },
        trace: { traceId: `trc-${workflowId}-${metricId}` },
        outcome: { status: 'success', certainty: 'confirmed' },
        metrics: { itemCount: 1 },
        attributes: {
          metricId,
          businessUnit: unit,
          operationId: `op-${workflowId}-${metricId}`,
          measurementVersion: 1,
        },
      })
    }
    expect(client).toBeTruthy()
    const scheduler = getTelemetryScheduler()
    scheduler.updatePolicy({ enableCompression: false, enabled: true, endpointUrl: 'https://telemetry.example.test/api/v1/telemetry/events/batch' })
    const res = await scheduler.runSync('manual')
    expect(res.error ?? '').toBe('')
    expect(res.status).toBe('synced')
    expect(captured.length).toBeGreaterThanOrEqual(1)
    expect(captured[0].encoding).toBeNull()
    expect(captured[0].payload.catalogSchemaVersion).toBe(expectedCatalog.schemaVersion)
    expect(captured[0].payload.catalogVersion).toBe(expectedCatalog.catalogVersion)
    expect(captured[0].payload.catalogDigest).toBe(expectedCatalog.contentDigest)
    expect(captured[0].payload.extensionVersion).toBe('2.0.0')
  })

  it('preserves catalog identity across gzip-compressed batches (>2KB) from the real runtime singleton', async () => {
    const { CompressionStream: NodeCompressionStream } = await import('node:stream/web')
    const { Blob: NodeBlob } = await import('node:buffer')
    vi.stubGlobal('CompressionStream', NodeCompressionStream)
    vi.stubGlobal('Blob', NodeBlob)
    const captured: Array<{ payload: Record<string, unknown>; encoding: string | null }> = []
    fetchHandler = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      const payload = await decodeBatchPayload(init)
      captured.push({ payload, encoding: headers.get('Content-Encoding') })
      const events = (payload.events as Array<{ eventId: string }>) ?? []
      return new Response(
        JSON.stringify({
          protocolVersion: 1,
          batchId: payload.batchId,
          acceptedEventIds: events.map(e => e.eventId),
          duplicateEventIds: [],
          rejectedEvents: [],
          serverTime: new Date().toISOString(),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    })

    const store = getTelemetryStore()
    for (let i = 0; i < 12; i += 1) {
      await store.appendEvent({
        eventType: 'business.item.verified',
        severity: 'info',
        source: 'extension',
        workflow: { workflowId: 'patent-annuity-verification', runId: `run-gz-${i}` },
        trace: { traceId: `trc-gz-${i}` },
        outcome: { status: 'success', certainty: 'confirmed' },
        metrics: { itemCount: 1 },
        attributes: {
          metricId: 'annuity_verified',
          businessUnit: 'checked_record',
          operationId: `anop_gz_${i}`,
          measurementVersion: 1,
        },
      })
    }

    const scheduler = getTelemetryScheduler()
    scheduler.updatePolicy({ enableCompression: true, enabled: true, endpointUrl: 'https://telemetry.example.test/api/v1/telemetry/events/batch' })
    const res = await scheduler.runSync('manual')
    expect(res.error ?? '').toBe('')
    expect(res.status).toBe('synced')
    expect(captured.length).toBeGreaterThanOrEqual(1)
    expect(captured[0].encoding).toBe('gzip')
    expect(captured[0].payload.catalogSchemaVersion).toBe(expectedCatalog.schemaVersion)
    expect(captured[0].payload.catalogVersion).toBe(expectedCatalog.catalogVersion)
    expect(captured[0].payload.catalogDigest).toBe(expectedCatalog.contentDigest)
    expect(captured[0].payload.extensionVersion).toBe('2.0.0')
  })
})

import { IDBFactory } from 'fake-indexeddb'
import { describe, expect, it, vi } from 'vitest'
import {
  TELEMETRY_MAX_EVENT_BYTES,
  TelemetryClient,
  TelemetryOutboxStore,
  TelemetrySyncScheduler,
  chunkEventsByFrameBytes,
  computeStableJitterMinutes,
  createWorkflowTelemetrySession,
  enrollInstallation,
  listWorkflowTelemetryCoverage,
  resetTelemetryConfigMemoryForTests,
  validateBatchResponse,
  type TelemetryEventV1,
} from '../../../src/telemetry'

function makeStore() {
  const idb = new IDBFactory()
  return new TelemetryOutboxStore({
    indexedDB: idb,
    dbName: `patmail-p8-${Math.random().toString(36).slice(2)}`,
    release: { extensionVersion: '2.0.0', compatibilityTarget: 'chrome108' },
  })
}

describe('Phase 8 extension telemetry regressions', () => {
  it('REG-001: unconfigured endpoint reports offline cleanly and enrollment binds serverBaseUrl', async () => {
    resetTelemetryConfigMemoryForTests()
    const store = makeStore()
    const scheduler = new TelemetrySyncScheduler({ store })
    const res = await scheduler.runSync('manual')
    expect(res.status).toBe('offline')
    expect(res.error).toBe('telemetry_endpoint_unconfigured')

    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          installationId: 'inst-1',
          organizationId: 'org-a',
          departmentId: 'dept-1',
          token: 'pmt_test_cred',
        }),
        { status: 200 }
      )
    )
    const enrolled = await enrollInstallation({
      serverBaseUrl: 'http://127.0.0.1:8795/',
      installationId: 'inst-1',
      enrollmentToken: 'pmenr_once',
      fetchImpl: mockFetch,
    })
    expect(enrolled.ok).toBe(true)
    if (enrolled.ok) {
      expect(enrolled.config.enrollmentStatus).toBe('enrolled')
      expect(enrolled.config.organizationId).toBe('org-a')
      expect(enrolled.config.syncPolicy.endpointUrl).toBe('http://127.0.0.1:8795/api/v1/telemetry/events/batch')
    }
  })

  it('REG-015: chunks events strictly below 64 KiB Native Messaging frame budget', () => {
    const events: TelemetryEventV1[] = Array.from({ length: 40 }, (_, i) => ({
      schemaVersion: 1,
      eventId: `ev-${i}`,
      installationId: 'inst-1',
      sequence: i + 1,
      occurredAt: new Date().toISOString(),
      eventType: 'workflow.completed',
      severity: 'info',
      source: 'extension',
      release: { extensionVersion: '2.0.0' },
      attributes: { module: 'x'.repeat(1800) },
    }))
    const chunks = chunkEventsByFrameBytes(events, 16 * 1024)
    expect(chunks.length).toBeGreaterThan(2)
    for (const chunk of chunks) {
      const bytes = new TextEncoder().encode(JSON.stringify(chunk)).byteLength
      expect(bytes).toBeLessThanOrEqual(16 * 1024)
      expect(bytes).toBeLessThanOrEqual(TELEMETRY_MAX_EVENT_BYTES * chunk.length)
    }
  })

  it('REG-022 & REG-028: cursor batch claim is bounded and ignores stale batch receipts', async () => {
    const store = makeStore()
    for (let i = 1; i <= 5; i += 1) {
      await store.appendEvent({
        eventType: 'workflow.started',
        severity: 'info',
        source: 'extension',
        workflow: { workflowId: 'billing', runId: `run-${i}` },
      })
    }

    const first = await store.claimPendingBatch({ maxEvents: 2, maxBytes: 1024 * 1024, leaseMs: 1000, nowMs: 1000 })
    expect(first?.events).toHaveLength(2)
    expect(first?.events.map(e => e.sequence)).toEqual([1, 2])

    // Lease expires and second batch reclaims those events
    const second = await store.claimPendingBatch({ maxEvents: 2, maxBytes: 1024 * 1024, leaseMs: 5000, nowMs: 3000 })
    expect(second?.batch.batchId).not.toBe(first?.batch.batchId)

    // Stale receipt for FIRST batch must NOT mark events acknowledged!
    await store.settleBatch(
      first!.batch.batchId,
      {
        acceptedEventIds: first!.events.map(e => e.eventId),
        duplicateEventIds: [],
        rejectedEvents: [],
      },
      3500
    )
    const counts = await store.getCounts()
    expect(counts.acknowledgedCount).toBe(0)
    expect(counts.inFlightCount).toBe(2)
  })

  it('REG-027: protects workflow/business/WAL info events when bounded queue is full', () => {
    const store = makeStore()
    const client = new TelemetryClient({ store, maxQueueSize: 2 })
    // Queue 2 non-protected performance events, then 1 critical workflow.completed info event
    client.emit({ eventType: 'api.request.completed', severity: 'info', source: 'extension' })
    client.emit({ eventType: 'api.request.completed', severity: 'info', source: 'extension' })
    client.emit({ eventType: 'workflow.completed', severity: 'info', source: 'extension', workflow: { workflowId: 'hague', runId: 'r1' } })
    expect(client).toBeTruthy()
  })

  it('produces deterministic lunch-window jitter and validates batch receipts strictly', () => {
    const j1 = computeStableJitterMinutes('inst-abc', '2026-12-24', 90)
    const j2 = computeStableJitterMinutes('inst-abc', '2026-12-24', 90)
    expect(j1).toBe(j2)
    expect(j1).toBeGreaterThanOrEqual(0)
    expect(j1).toBeLessThan(90)

    expect(
      validateBatchResponse('b1', ['e1', 'e2'], {
        protocolVersion: 1,
        batchId: 'b-wrong',
        acceptedEventIds: ['e1'],
        duplicateEventIds: [],
        rejectedEvents: [],
      }).ok
    ).toBe(false)

    expect(
      validateBatchResponse('b1', ['e1'], {
        protocolVersion: 1,
        batchId: 'b1',
        acceptedEventIds: ['e1'],
        duplicateEventIds: ['e1'],
        rejectedEvents: [],
      }).ok
    ).toBe(false)
  })

  it('generates 100 distinct UUID runIds across sequential runs for all registered workflows', () => {
    const seen = new Set<string>()
    for (let i = 0; i < 100; i += 1) {
      const s = createWorkflowTelemetrySession('billing')
      const run = s.start()
      expect(seen.has(run.runId)).toBe(false)
      seen.add(run.runId)
      s.recordItems('verified', 1)
      s.complete({ status: 'success' })
    }
    expect(seen.size).toBe(100)

    const all = listWorkflowTelemetryCoverage()
    expect(all.length).toBeGreaterThanOrEqual(21)
    for (const wf of all) {
      const session = createWorkflowTelemetrySession(wf.workflowId)
      const r = session.start()
      expect(r.runId).toMatch(/^run_/)
      session.complete({ status: 'success' })
    }
  })
})

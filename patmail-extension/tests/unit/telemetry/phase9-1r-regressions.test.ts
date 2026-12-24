import { describe, expect, it, vi } from 'vitest'
import { createWorkflowTelemetrySession } from '../../../src/telemetry/adapters/workflow-session'
import { TELEMETRY_SCHEMA_VERSION, type OutboxRecord, type TelemetryEventV1 } from '../../../src/telemetry/contracts/events'
import { saveTelemetryConfig, loadTelemetryConfig } from '../../../src/telemetry/configuration/config-store'
import { TelemetryNativeMirror } from '../../../src/telemetry/health/native-mirror'
import { PATMAIL_NATIVE_HOST_NAME } from '../../../src/telemetry/core/runtime-singleton'
import { TelemetrySyncScheduler } from '../../../src/telemetry/sync/scheduler'
import type { TelemetryOutboxStore } from '../../../src/telemetry/persistence/indexed-db'
import { getTelemetryClient } from '../../../src/telemetry/core/runtime-singleton'

function makeEvent(seq: number, eventId = `ev_${seq}`): TelemetryEventV1 {
  return {
    schemaVersion: TELEMETRY_SCHEMA_VERSION,
    eventId,
    installationId: 'inst_test_1',
    sequence: seq,
    occurredAt: new Date(1700000000000 + seq * 1000).toISOString(),
    eventType: 'workflow.started',
    severity: 'info',
    source: 'extension',
    release: { extensionVersion: '2.0.0' },
    workflow: { workflowId: 'hague', runId: `run_${seq}` },
    trace: { traceId: `trc_${seq}` },
  }
}

function makeFakeStore(initialPending: OutboxRecord[] = []) {
  let pending = [...initialPending]
  const state = {
    installationId: 'inst_test_1',
    consecutiveFailures: 0,
    authPaused: false,
    missedWindowDetected: false,
  } as Record<string, unknown>
  let batchSeq = 0
  const settled: Array<{ batchId: string; rejected: unknown[]; accepted: string[] }> = []
  const released: string[] = []

  const store = {
    getOrCreateInstallation: vi.fn(async () => ({ installationId: 'inst_test_1', nextSequence: 1 })),
    getSyncState: vi.fn(async () => ({ ...state })),
    updateSyncState: vi.fn(async (patch: Record<string, unknown>) => {
      Object.assign(state, patch)
    }),
    claimPendingBatch: vi.fn(async ({ maxEvents }: { maxEvents: number }) => {
      const avail = pending.filter(r => r.status === 'pending')
      if (avail.length === 0) return null
      const slice = avail.slice(0, maxEvents)
      batchSeq += 1
      const batchId = `batch_${batchSeq}`
      for (const r of slice) r.status = 'in_flight'
      return {
        batch: {
          batchId,
          installationId: 'inst_test_1',
          firstSequence: slice[0].sequence,
          lastSequence: slice[slice.length - 1].sequence,
          eventIds: slice.map(r => r.event.eventId),
        },
        events: slice.map(r => r.event),
      }
    }),
    releaseBatchToPending: vi.fn(async (batchId: string) => {
      released.push(batchId)
      for (const r of pending) {
        if (r.status === 'in_flight') r.status = 'pending'
      }
    }),
    settleBatch: vi.fn(async (batchId: string, receipt: { acceptedEventIds: string[]; duplicateEventIds: string[]; rejectedEvents: Array<{ eventId: string }> }) => {
      settled.push({ batchId, rejected: receipt.rejectedEvents, accepted: receipt.acceptedEventIds })
      const done = new Set([
        ...receipt.acceptedEventIds,
        ...receipt.duplicateEventIds,
        ...receipt.rejectedEvents.map(r => r.eventId),
      ])
      pending = pending.filter(r => !done.has(r.event.eventId))
    }),
    pruneAcknowledged: vi.fn(async () => 0),
    getCounts: vi.fn(async () => ({
      pendingCount: pending.filter(r => r.status === 'pending').length,
      inFlightCount: pending.filter(r => r.status === 'in_flight').length,
      acknowledgedCount: 0,
      quarantinedCount: 0,
      estimatedBytes: 0,
    })),
    listUnmirroredEvents: vi.fn(async (limit: number) =>
      pending.filter(r => r.status === 'pending' && !r.desktopMirrored).slice(0, limit)
    ),
    markDesktopMirrored: vi.fn(async (ids: readonly string[]) => {
      const idSet = new Set(ids)
      for (const r of pending) {
        if (idSet.has(r.event.eventId)) r.desktopMirrored = true
      }
    }),
  }

  return { store: store as unknown as TelemetryOutboxStore, state, settled, released, getPending: () => pending }
}

describe('Phase 9.1-R regressions', () => {
  it('R01: opened() emits workflow.opened with visitId and WITHOUT fake runId', () => {
    const client = getTelemetryClient('extension')
    const emitSpy = vi.spyOn(client, 'emit')
    const session = createWorkflowTelemetrySession('hague')
    session.opened()
    expect(emitSpy).toHaveBeenCalledTimes(1)
    const ev = emitSpy.mock.calls[0][0]
    expect(ev.eventType).toBe('workflow.opened')
    expect(ev.workflow?.workflowId).toBe('hague')
    expect(ev.workflow?.runId).toBeUndefined()
    expect(ev.trace).toBeUndefined()
    expect(typeof ev.attributes?.visitId).toBe('string')
    expect(String(ev.attributes?.visitId).startsWith('visit_')).toBe(true)
    emitSpy.mockRestore()
  })

  it('R02: beginExecution() isolates 20 concurrent runs and terminal calls are idempotent', () => {
    const client = getTelemetryClient('extension')
    const completeSpy = vi.spyOn(client, 'completeWorkflow')
    const session = createWorkflowTelemetrySession('billing')
    const handles = Array.from({ length: 20 }, () => session.beginExecution())
    const runIds = new Set(handles.map(h => h.context.runId))
    const traceIds = new Set(handles.map(h => h.context.traceId))
    expect(runIds.size).toBe(20)
    expect(traceIds.size).toBe(20)

    const h0 = handles[0]
    h0.complete({ status: 'success' })
    h0.complete({ status: 'success' })
    h0.cancel('late_cancel')
    h0.fail(new Error('late_error'))
    expect(h0.finished).toBe(true)
    const callsForH0 = completeSpy.mock.calls.filter(c => c[0] === h0.context.runId)
    expect(callsForH0.length).toBe(1)

    for (const h of handles.slice(1)) h.complete({ status: 'success' })
    completeSpy.mockRestore()
  })

  it('R04: native host name matches desktop manager and unmirrored cursor avoids starvation', async () => {
    expect(PATMAIL_NATIVE_HOST_NAME).toBe('com.patmail.desktop_manager')
    const records: OutboxRecord[] = Array.from({ length: 80 }, (_, idx) => ({
      eventId: `ev_${idx + 1}`,
      installationId: 'inst_test_1',
      sequence: idx + 1,
      status: 'pending',
      byteSize: 200,
      createdAtMs: 1700000000000 + idx,
      updatedAtMs: 1700000000000 + idx,
      retryCount: 0,
      desktopMirrored: idx < 60,
      event: makeEvent(idx + 1),
    }))
    const { store, getPending } = makeFakeStore(records)
    const sendCommand = vi.fn(async (_cmd: string, payload: Record<string, unknown>) => {
      const evs = (payload.events as TelemetryEventV1[]) ?? []
      return { ok: true, acceptedEventIds: evs.map(e => e.eventId) }
    })
    const mirror = new TelemetryNativeMirror({ store, sendCommand, maxBatch: 50 })
    const res = await mirror.mirrorPending()
    expect(res.mirrored).toBe(20)
    expect(res.degraded).toBe(false)
    expect(getPending().every(r => r.desktopMirrored)).toBe(true)
  })

  it('R05: master enabled constrains syncPolicy.enabled and syncPolicy cannot widen master disable (Phase 10.2-R R204)', async () => {
    await saveTelemetryConfig({ enabled: false })
    const loadedOff = await loadTelemetryConfig()
    expect(loadedOff.enabled).toBe(false)
    expect(loadedOff.syncPolicy.enabled).toBe(false)

    // Changing syncPolicy.enabled MUST NOT re-enable master `enabled`.
    await saveTelemetryConfig({ syncPolicy: { ...loadedOff.syncPolicy, enabled: true } })
    const stillOff = await loadTelemetryConfig()
    expect(stillOff.enabled).toBe(false)
    expect(stillOff.syncEnabled).toBe(true)
    expect(stillOff.syncPolicy.enabled).toBe(false)

    await saveTelemetryConfig({ enabled: true })
    const loadedOn = await loadTelemetryConfig()
    expect(loadedOn.enabled).toBe(true)
    expect(loadedOn.syncPolicy.enabled).toBe(true)
  })

  it('R06: scheduler halves 413 down to 1, does not quarantine generic 400, releases invalid JSON 200, and tracks partial drain', async () => {
    // 1) 413 halves down to 1
    const r413 = makeFakeStore(
      Array.from({ length: 2 }, (_, i) => ({
        eventId: `e413_${i}`,
        installationId: 'inst_test_1',
        sequence: i + 1,
        status: 'pending',
        byteSize: 200,
        createdAtMs: 1700000000000,
        updatedAtMs: 1700000000000,
        retryCount: 0,
        desktopMirrored: false,
        event: makeEvent(i + 1, `e413_${i}`),
      }))
    )
    const s413 = new TelemetrySyncScheduler({
      store: r413.store,
      policy: { endpointUrl: 'https://example.test/batch', maxBatchEvents: 2, enableCompression: false },
      fetchImpl: vi.fn(async () => new Response('too large', { status: 413 })),
    })
    await s413.runSync('manual')
    expect(s413.getPolicy().maxBatchEvents).toBe(1)

    // 2) Generic non-JSON 400 releases instead of quarantining
    const r400 = makeFakeStore([
      {
        eventId: 'e400_1',
        installationId: 'inst_test_1',
        sequence: 1,
        status: 'pending',
        byteSize: 200,
        createdAtMs: 1700000000000,
        updatedAtMs: 1700000000000,
        retryCount: 0,
        desktopMirrored: false,
        event: makeEvent(1, 'e400_1'),
      },
    ])
    const s400 = new TelemetrySyncScheduler({
      store: r400.store,
      policy: { endpointUrl: 'https://example.test/batch', enableCompression: false },
      fetchImpl: vi.fn(async () => new Response('<html>WAF blocked</html>', { status: 400 })),
    })
    const res400 = await s400.runSync('manual')
    expect(res400.status).toBe('failed')
    expect(res400.rejectedCount).toBe(0)
    expect(r400.released.length).toBe(1)
    expect(r400.getPending().length).toBe(1)

    // 3) Invalid JSON 200 releases batch instead of stranding in_flight
    const r200 = makeFakeStore([
      {
        eventId: 'e200_1',
        installationId: 'inst_test_1',
        sequence: 1,
        status: 'pending',
        byteSize: 200,
        createdAtMs: 1700000000000,
        updatedAtMs: 1700000000000,
        retryCount: 0,
        desktopMirrored: false,
        event: makeEvent(1, 'e200_1'),
      },
    ])
    const s200 = new TelemetrySyncScheduler({
      store: r200.store,
      policy: { endpointUrl: 'https://example.test/batch', enableCompression: false },
      fetchImpl: vi.fn(async () => new Response('not json', { status: 200 })),
    })
    const res200 = await s200.runSync('manual')
    expect(res200.status).toBe('failed')
    expect(res200.error).toBe('invalid_json_response')
    expect(r200.released.length).toBe(1)
    expect(r200.getPending()[0].status).toBe('pending')

    // 4) Partial window drain does not mark lastSyncedWindowKey complete
    const rPart = makeFakeStore(
      Array.from({ length: 25 }, (_, i) => ({
        eventId: `ep_${i}`,
        installationId: 'inst_test_1',
        sequence: i + 1,
        status: 'pending',
        byteSize: 200,
        createdAtMs: 1700000000000,
        updatedAtMs: 1700000000000,
        retryCount: 0,
        desktopMirrored: false,
        event: makeEvent(i + 1, `ep_${i}`),
      }))
    )
    const sPart = new TelemetrySyncScheduler({
      store: rPart.store,
      policy: { endpointUrl: 'https://example.test/batch', maxBatchEvents: 1, enableCompression: false },
      fetchImpl: vi.fn<typeof fetch>(async (_url, init) => {
        const rawBody = typeof init?.body === 'string' ? init.body : ''
        const body = JSON.parse(rawBody) as { batchId: string; events: TelemetryEventV1[] }
        return new Response(
          JSON.stringify({
            protocolVersion: 1,
            batchId: body.batchId,
            acceptedEventIds: body.events.map(e => e.eventId),
            duplicateEventIds: [],
            rejectedEvents: [],
            serverTime: new Date().toISOString(),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }),
    })
    const resPart = await sPart.runSync('manual')
    expect(resPart.status).toBe('synced')
    expect(resPart.uploadedBatches).toBe(20)
    expect(rPart.state.lastSyncedWindowKey).toBeUndefined()
    expect(rPart.state.missedWindowDetected).toBe(true)
  })
})

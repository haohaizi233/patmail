import { describe, expect, it, vi } from 'vitest'
import { isWithinWindowHalfOpen, validateWindowDefinition } from '../../../src/telemetry/sync/window'
import { TelemetrySyncScheduler } from '../../../src/telemetry/sync/scheduler'
import type { TelemetryBatchResponse } from '../../../src/telemetry/contracts/events'

describe('Phase 12.2 dynamic window definition', () => {
  it('validates half-open [start, end) and rejects cross-midnight windows', () => {
    expect(
      validateWindowDefinition({
        policyId: 'p1',
        policyRevision: 1,
        timezone: 'Asia/Shanghai',
        windowStart: '12:00',
        windowEnd: '14:00',
        staggerMinutes: 90,
        batchLimit: 250,
        maxBatchBytes: 262144,
        uploadEnabled: true,
      }).ok
    ).toBe(true)

    expect(
      validateWindowDefinition({
        policyId: 'p1',
        policyRevision: 1,
        timezone: 'Asia/Shanghai',
        windowStart: '23:00',
        windowEnd: '01:00',
        staggerMinutes: 30,
        batchLimit: 250,
        maxBatchBytes: 262144,
        uploadEnabled: true,
      })
    ).toEqual({ ok: false, reason: 'cross_midnight_or_empty_window_unsupported' })
  })

  it('enforces exact second-level [start, end) boundaries for default and custom windows', () => {
    const sh = (isoLocal: string) => Date.parse(`${isoLocal}+08:00`)
    expect(isWithinWindowHalfOpen(sh('2026-12-28T11:59:59'), '12:00', '14:00', 'Asia/Shanghai').inWindow).toBe(false)
    expect(isWithinWindowHalfOpen(sh('2026-12-28T12:00:00'), '12:00', '14:00', 'Asia/Shanghai').inWindow).toBe(true)
    expect(isWithinWindowHalfOpen(sh('2026-12-28T13:59:59'), '12:00', '14:00', 'Asia/Shanghai').inWindow).toBe(true)
    expect(isWithinWindowHalfOpen(sh('2026-12-28T14:00:00'), '12:00', '14:00', 'Asia/Shanghai').inWindow).toBe(false)

    // Non-default windows
    expect(isWithinWindowHalfOpen(sh('2026-12-28T11:30:00'), '11:30', '13:00', 'Asia/Shanghai').inWindow).toBe(true)
    expect(isWithinWindowHalfOpen(sh('2026-12-28T13:00:00'), '11:30', '13:00', 'Asia/Shanghai').inWindow).toBe(false)
    expect(isWithinWindowHalfOpen(sh('2026-12-28T12:30:00'), '12:30', '14:30', 'Asia/Shanghai').inWindow).toBe(true)
    expect(isWithinWindowHalfOpen(sh('2026-12-28T14:29:59'), '12:30', '14:30', 'Asia/Shanghai').inWindow).toBe(true)
    expect(isWithinWindowHalfOpen(sh('2026-12-28T13:00:00'), '13:00', '15:00', 'Asia/Shanghai').inWindow).toBe(true)
    expect(isWithinWindowHalfOpen(sh('2026-12-28T15:00:00'), '13:00', '15:00', 'Asia/Shanghai').inWindow).toBe(false)
  })
})

function createMockStore() {
  let syncState: Record<string, unknown> = {
    id: 'singleton',
    consecutiveFailures: 0,
    authPaused: false,
    missedWindowDetected: false,
  }
  const events = [
    {
      eventId: 'ev-1',
      sequence: 1,
      installationId: 'inst-1',
      status: 'pending',
      event: {
        schemaVersion: 1,
        eventId: 'ev-1',
        installationId: 'inst-1',
        sequence: 1,
        occurredAt: '2026-12-28T03:00:00Z',
        eventType: 'workflow.started',
        severity: 'info',
        source: 'extension',
        release: { extensionVersion: '2.2.0' },
        workflow: { workflowId: 'hague', runId: 'run-1' },
      },
    },
  ]
  const store = {
    getSyncState: vi.fn(async () => ({ ...syncState })),
    updateSyncState: vi.fn(async (patch: Record<string, unknown>) => {
      syncState = { ...syncState, ...patch }
    }),
    getOrCreateInstallation: vi.fn(async () => ({
      id: 'singleton',
      installationId: 'inst-1',
      createdAtMs: 0,
      nextSequence: 2,
      extensionVersion: '2.2.0',
      compatibilityTarget: 'chrome-latest',
      enrolled: true,
    })),
    captureCohortWatermark: vi.fn(async () => ({ highWaterSeq: 1, targetCount: 1 })),
    getCohortSummary: vi.fn(async (hw: number) => {
      const pending = events.filter(e => e.sequence <= hw && e.status === 'pending').length
      const acked = events.filter(e => e.sequence <= hw && e.status === 'acknowledged').length
      return {
        highWaterSeq: hw,
        targetCount: 1,
        ackedCount: acked,
        pendingCount: pending,
        inFlightCount: 0,
        quarantinedCount: 0,
        deadLetterCount: 0,
        cohortDrained: pending === 0,
      }
    }),
    claimPendingBatch: vi.fn(async () => {
      const pending = events.filter(e => e.status === 'pending')
      if (!pending.length) return null
      pending[0].status = 'in_flight'
      return {
        batch: {
          batchId: 'batch-1',
          installationId: 'inst-1',
          firstSequence: 1,
          lastSequence: 1,
          eventIds: ['ev-1'],
          status: 'in_flight',
          createdAtMs: 0,
          updatedAtMs: 0,
          attemptCount: 1,
        },
        events: [pending[0].event],
        records: [pending[0]],
      }
    }),
    releaseBatchToPending: vi.fn(async () => {
      events[0].status = 'pending'
    }),
    settleBatch: vi.fn(async () => {
      events[0].status = 'acknowledged'
    }),
    pruneAcknowledged: vi.fn(async () => 0),
    getCounts: vi.fn(async () => ({
      pendingCount: events.filter(e => e.status === 'pending').length,
      inFlightCount: events.filter(e => e.status === 'in_flight').length,
      acknowledgedCount: events.filter(e => e.status === 'acknowledged').length,
      quarantinedCount: 0,
      knownCatalogCount: 1,
      legacyUnknownCount: 0,
      captureUnavailableCount: 0,
      invalidCatalogReferenceCount: 0,
      estimatedBytes: 256,
      desktopMirroredCount: 0,
    })),
  }
  return { store, getSyncState: () => syncState }
}

describe('Phase 12.2 retry origin & post-ACK sync session receipt', () => {
  it('preserves manual rootTrigger across retry and emits post-ACK receipt', async () => {
    const { store, getSyncState } = createMockStore()
    let failFirst = true
    const sentUrls: string[] = []
    const sentBodies: Record<string, unknown>[] = []
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      sentUrls.push(url)
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>
      sentBodies.push(body)
      if (url.endsWith('/sync-sessions')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      if (failFirst) {
        failFirst = false
        throw new Error('network_down')
      }
      const resp: TelemetryBatchResponse = {
        protocolVersion: 1,
        batchId: String(body.batchId),
        acceptedEventIds: ['ev-1'],
        duplicateEventIds: [],
        rejectedEvents: [],
        serverTime: '2026-12-28T04:10:00Z',
      }
      return new Response(JSON.stringify(resp), { status: 200 })
    })

    let currentNow = Date.parse('2026-12-28T12:15:00+08:00')
    const scheduler = new TelemetrySyncScheduler({
      store: store as never,
      policy: {
        enabled: true,
        endpointUrl: 'https://telemetry.local/api/v1/telemetry/events/batch',
        timezone: 'Asia/Shanghai',
        windowStart: '12:00',
        windowEnd: '14:00',
        jitterMinutes: 0,
        enableCompression: false,
      },
      policyId: 'pol-custom',
      policyRevision: 3,
      enableSessionReceipt: true,
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => currentNow,
    })

    // 1. Manual run fails -> persists pendingRetryRootTrigger = 'manual'
    const first = await scheduler.runSync('manual')
    expect(first.status).toBe('offline')
    expect(getSyncState().pendingRetryRootTrigger).toBe('manual')
    const firstParentId = getSyncState().pendingRetryParentSessionId
    expect(typeof firstParentId).toBe('string')

    // Advance past persisted exponential backoff deadline
    currentNow += (first.retryAfterMs ?? 60_000) + 1000

    // 2. Retry inherits rootTrigger = 'manual' (NEVER promoted to 'scheduled'!)
    const retryRes = await scheduler.runSync('retry')
    expect(retryRes.status).toBe('synced')
    expect(retryRes.rootTrigger).toBe('manual')
    expect(retryRes.cohortDrained).toBe(true)

    const retryBatch = sentBodies[1]
    expect(retryBatch.syncTrigger).toBe('retry')
    expect(retryBatch.rootTrigger).toBe('manual')
    expect(retryBatch.parentSyncSessionId).toBe(firstParentId)
    expect(retryBatch.policyRevision).toBe(3)

    // 3. Post-ACK sync session receipt emitted separately after settleBatch
    const receiptIdx = sentUrls.findIndex(u => u.endsWith('/sync-sessions'))
    expect(receiptIdx).toBe(2)
    const receipt = sentBodies[receiptIdx]
    expect(receipt.queueSnapshotStage).toBe('after_ack_commit')
    expect(receipt.rootTrigger).toBe('manual')
    expect(receipt.queueState).toBe('drained')
    expect(receipt.cohortHighWaterSeq).toBe(1)
  })

  it('preserves manual rootTrigger across HTTP 503 retry and propagates updatePolicy revision', async () => {
    const { store, getSyncState } = createMockStore()
    let statusCode = 503
    const sentUrls: string[] = []
    const sentBodies: Record<string, unknown>[] = []
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      sentUrls.push(url)
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>
      sentBodies.push(body)
      if (url.endsWith('/sync-sessions')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      if (statusCode !== 200) {
        const sc = statusCode
        statusCode = 200
        return new Response('unavailable', { status: sc })
      }
      return new Response(
        JSON.stringify({
          protocolVersion: 1,
          batchId: String(body.batchId),
          acceptedEventIds: ['ev-1'],
          duplicateEventIds: [],
          rejectedEvents: [],
          serverTime: '2026-12-28T04:20:00Z',
        }),
        { status: 200 }
      )
    })

    let currentNow = Date.parse('2026-12-28T12:20:00+08:00')
    const scheduler = new TelemetrySyncScheduler({
      store: store as never,
      policy: {
        enabled: true,
        endpointUrl: 'https://telemetry.local/api/v1/telemetry/events/batch',
        timezone: 'Asia/Shanghai',
        windowStart: '12:00',
        windowEnd: '14:00',
        jitterMinutes: 0,
        enableCompression: false,
      },
      enableSessionReceipt: true,
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => currentNow,
    })

    scheduler.updatePolicy({ enabled: true }, { policyId: 'pol-9', policyRevision: 9 })

    const first = await scheduler.runSync('manual')
    expect(first.status).toBe('failed')
    expect(first.error).toBe('HTTP_503')
    expect(getSyncState().pendingRetryRootTrigger).toBe('manual')
    const parentId = getSyncState().pendingRetryParentSessionId

    currentNow += (first.retryAfterMs ?? 60_000) + 1000
    const retryRes = await scheduler.runSync('retry')
    expect(retryRes.status).toBe('synced')
    expect(retryRes.rootTrigger).toBe('manual')

    const retryBatch = sentBodies[1]
    expect(retryBatch.rootTrigger).toBe('manual')
    expect(retryBatch.parentSyncSessionId).toBe(parentId)
    expect(retryBatch.policyRevision).toBe(9)

    const receiptIdx = sentUrls.findIndex(u => u.endsWith('/sync-sessions'))
    expect(receiptIdx).toBe(2)
    expect(sentBodies[receiptIdx].policyId).toBe('pol-9')
    expect(sentBodies[receiptIdx].policyRevision).toBe(9)
    expect(sentBodies[receiptIdx].rootTrigger).toBe('manual')
  })
})

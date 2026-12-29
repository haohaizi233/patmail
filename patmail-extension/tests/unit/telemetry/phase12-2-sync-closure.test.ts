import { IDBFactory } from 'fake-indexeddb'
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
    captureCohortWatermark: vi.fn(async () => {
      const targetIds = events.filter(e => e.status === 'pending' || e.status === 'in_flight').map(e => e.eventId)
      const highWaterSeq = events.reduce((m, e) => Math.max(m, e.sequence), 0)
      return { highWaterSeq, targetCount: targetIds.length, targetEventIds: targetIds }
    }),
    getCohortSummary: vi.fn(async (cohort: number | { highWaterSeq: number; targetCount: number; targetEventIds?: string[] }) => {
      if (typeof cohort === 'number') {
        const pending = events.filter(e => e.sequence <= cohort && e.status === 'pending').length
        const acked = events.filter(e => e.sequence <= cohort && e.status === 'acknowledged').length
        return {
          highWaterSeq: cohort,
          targetCount: pending + acked,
          ackedCount: acked,
          pendingCount: pending,
          inFlightCount: 0,
          quarantinedCount: 0,
          deadLetterCount: 0,
          cohortDrained: pending === 0,
        }
      }
      const targetIds = cohort.targetEventIds ?? []
      const targetSet = new Set(targetIds)
      const scoped = events.filter(e => targetSet.has(e.eventId))
      const pending = scoped.filter(e => e.status === 'pending').length
      const inFlight = scoped.filter(e => e.status === 'in_flight').length
      const acked = scoped.filter(e => e.status === 'acknowledged').length
      return {
        highWaterSeq: cohort.highWaterSeq,
        targetCount: targetIds.length,
        ackedCount: acked,
        pendingCount: pending,
        inFlightCount: inFlight,
        quarantinedCount: 0,
        deadLetterCount: 0,
        cohortDrained: pending === 0 && inFlight === 0,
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

  it('P1-02: fixed cohort targetCount stays invariant with historical ACKed, dead-letter, gap, and new mid-sync events', async () => {
    const { TelemetryOutboxStore } = await import('../../../src/telemetry/persistence/indexed-db')
    const store = new TelemetryOutboxStore({
      indexedDB: new IDBFactory(),
      dbName: `p122-cohort-${Date.now()}-${Math.random()}`,
      release: { extensionVersion: '2.2.0' },
    })
    const makeEv = (id: string) => ({
      eventType: 'workflow.started' as const,
      eventClass: 'audit' as const,
      severity: 'info' as const,
      source: 'extension' as const,
      workflow: { workflowId: 'hague', runId: `run-${id}` },
    })

    // Seed 3 events: historical ACK (ev-1), quarantined/dead-letter (ev-dlq), and target (ev-target)
    const r1 = await store.appendEvent(makeEv('ev-1'))
    const rDlq = await store.appendEvent(makeEv('ev-dlq'))
    const rTarget = await store.appendEvent(makeEv('ev-target'))
    if (!r1 || !rDlq || !rTarget) {
      throw new Error('Expected appendEvent to return persisted records')
    }
    // Settle ev-1 as acknowledged BEFORE cohort capture
    const claimed1 = await store.claimPendingBatch({ maxEvents: 1, maxBytes: 100_000, nowMs: 1 })
    expect(claimed1?.events[0].eventId).toBe(r1.eventId)
    await store.settleBatch(
      claimed1!.batch.batchId,
      { acceptedEventIds: [r1.eventId], duplicateEventIds: [], rejectedEvents: [] },
      2
    )
    // Permanently reject ev-dlq (dead-letter / quarantined distractor) BEFORE cohort capture
    const claimedDlq = await store.claimPendingBatch({ maxEvents: 1, maxBytes: 100_000, nowMs: 3 })
    expect(claimedDlq?.events[0].eventId).toBe(rDlq.eventId)
    await store.settleBatch(
      claimedDlq!.batch.batchId,
      {
        acceptedEventIds: [],
        duplicateEventIds: [],
        rejectedEvents: [{ eventId: rDlq.eventId, errorCode: 'SCHEMA_INVALID', reason: 'distractor', permanent: true }],
      },
      4
    )

    // Capture cohort: ONLY ev-target is pending -> targetCount MUST be 1
    const cohort = await store.captureCohortWatermark()
    expect(cohort.targetCount).toBe(1)
    expect(cohort.targetEventIds).toEqual([rTarget.eventId])

    // Acknowledge ev-target AND append a brand-new ev-new during sync
    const claimed2 = await store.claimPendingBatch({ maxEvents: 1, maxBytes: 100_000, nowMs: 5 })
    await store.settleBatch(
      claimed2!.batch.batchId,
      { acceptedEventIds: [rTarget.eventId], duplicateEventIds: [], rejectedEvents: [] },
      6
    )
    await store.appendEvent(makeEv('ev-new'))

    const summary = await store.getCohortSummary(cohort)
    expect(summary.targetCount).toBe(1)
    expect(summary.ackedCount).toBe(1)
    expect(summary.pendingCount).toBe(0)
    expect(summary.inFlightCount).toBe(0)
    expect(summary.quarantinedCount).toBe(0)
    expect(summary.deadLetterCount).toBe(0)
    expect(summary.missingCount).toBe(0)
    expect(summary.cohortDrained).toBe(true)

    // Duplicate targetEventIds must be counted once; missing target MUST NOT claim cohortDrained=true
    const dupSummary = await store.getCohortSummary({
      highWaterSeq: cohort.highWaterSeq,
      targetEventIds: [rTarget.eventId, rTarget.eventId],
    })
    expect(dupSummary.targetCount).toBe(1)
    expect(dupSummary.ackedCount).toBe(1)
    expect(dupSummary.cohortDrained).toBe(true)

    const missingSummary = await store.getCohortSummary({
      highWaterSeq: cohort.highWaterSeq,
      targetEventIds: ['ev-vanished-missing'],
    })
    expect(missingSummary.targetCount).toBe(1)
    expect(missingSummary.ackedCount).toBe(0)
    expect(missingSummary.missingCount).toBe(1)
    expect(missingSummary.cohortDrained).toBe(false)

    // Quarantined target in cohort MUST NOT claim cohortDrained=true
    const quarSummary = await store.getCohortSummary({
      highWaterSeq: cohort.highWaterSeq,
      targetEventIds: [rDlq.eventId],
    })
    expect(quarSummary.targetCount).toBe(1)
    expect(quarSummary.ackedCount).toBe(0)
    expect(quarSummary.quarantinedCount + quarSummary.deadLetterCount).toBe(1)
    expect(quarSummary.cohortDrained).toBe(false)
    await store.close()
  })

  it('P1-01: retries failed HTTP 503 sync-session receipt without re-uploading ACKed business events', async () => {
    const { store, getSyncState } = createMockStore()
    let failReceipt = true
    const batchCalls: string[] = []
    const receiptCalls: string[] = []
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const bodyText = typeof init?.body === 'string' ? init.body : '{}'
      const body = JSON.parse(bodyText) as Record<string, unknown>
      if (url.endsWith('/sync-sessions')) {
        receiptCalls.push(String(body.syncSessionId))
        if (failReceipt) {
          failReceipt = false
          return new Response('temp error', { status: 503 })
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      batchCalls.push(String(body.batchId))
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

    let currentNow = Date.parse('2026-12-28T12:25:00+08:00')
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

    const r1 = await scheduler.runSync('scheduled')
    expect(r1.status).toBe('synced')
    expect(batchCalls).toHaveLength(1)
    expect(receiptCalls).toHaveLength(1)
    const pending = getSyncState().pendingSyncReceipts as Array<{ nextRetryAtMs: number; receipt: { syncSessionId: string } }>
    expect(pending).toHaveLength(1)

    // Advance past receipt backoff -> next runSync flushes ONLY the receipt (zero extra batch uploads!)
    currentNow = pending[0].nextRetryAtMs + 1000
    const r2 = await scheduler.runSync('retry')
    expect(r2.status).toBe('empty')
    expect(batchCalls).toHaveLength(1)
    expect(receiptCalls).toHaveLength(2)
    expect(receiptCalls[1]).toBe(receiptCalls[0])
    expect(getSyncState().pendingSyncReceipts).toHaveLength(0)
  })
})

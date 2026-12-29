import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it } from 'vitest'

function reqUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.href
  return input.url
}

function bodyText(body: BodyInit | null | undefined): string {
  return typeof body === 'string' ? body : ''
}
import {
  TelemetryOutboxStore,
  TelemetrySyncScheduler,
  runRetainedReconciliation,
} from '../../../src/telemetry'

describe('W5 Retained reconciliation & targeted backfill (T27, T28, T29, T30)', () => {
  const stores: TelemetryOutboxStore[] = []
  afterEach(async () => {
    while (stores.length) {
      await stores.pop()!.close()
    }
  })

  it('T27/T28/T29: FLUSH_PENDING skips acknowledged/quarantined/other workflows; RECONCILE_RETAINED backfills ONLY missing events', async () => {
    const store = new TelemetryOutboxStore({ dbName: `rs-rec-${Math.random()}` })
    stores.push(store)

    // 1. Seed 1 acknowledged hague event (will be reported missing by server)
    await store.appendEvent({
      eventId: 'ev-ack-missing',
      eventType: 'workflow.started',
      severity: 'info',
      source: 'extension',
      occurredAt: '2026-12-29T02:00:00Z',
      workflow: { workflowId: 'hague', runId: 'r-1' },
      trace: { traceId: 't-1' },
      outcome: { status: 'started' },
    })
    const claimAck = await store.claimPendingBatch({ maxEvents: 10, maxBytes: 100_000 })
    await store.settleBatch(claimAck!.batch.batchId, {
      acceptedEventIds: ['ev-ack-missing'],
      duplicateEventIds: [],
      rejectedEvents: [],
    })

    // 2. Seed 1 pending hague event + 1 pending billing event (other workflow)
    await store.appendEvent({
      eventId: 'ev-pending-hague',
      eventType: 'workflow.started',
      severity: 'info',
      source: 'extension',
      occurredAt: '2026-12-29T02:10:00Z',
      workflow: { workflowId: 'hague', runId: 'r-2' },
      trace: { traceId: 't-2' },
      outcome: { status: 'started' },
    })
    await store.appendEvent({
      eventId: 'ev-pending-billing',
      eventType: 'workflow.started',
      severity: 'info',
      source: 'extension',
      occurredAt: '2026-12-29T02:15:00Z',
      workflow: { workflowId: 'billing', runId: 'r-3' },
      trace: { traceId: 't-3' },
      outcome: { status: 'started' },
    })

    // T27/T28: FLUSH_PENDING filtered to hague ONLY uploads ev-pending-hague (never ack, never billing!)
    const uploadedIds: string[] = []
    const fetchFlush: typeof fetch = async (input, init) => {
      const url = reqUrl(input)
      if (url.endsWith('/events/batch')) {
        const body = JSON.parse(bodyText(init?.body)) as { batchId: string; events: Array<{ eventId: string }> }
        uploadedIds.push(...body.events.map(e => e.eventId))
        return new Response(
          JSON.stringify({
            protocolVersion: 1,
            batchId: body.batchId,
            acceptedEventIds: body.events.map(e => e.eventId),
            duplicateEventIds: [],
            rejectedEvents: [],
            serverTime: new Date().toISOString(),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.endsWith('/reconcile')) {
        const body = JSON.parse(bodyText(init?.body)) as { eventRefs: Array<{ eventId: string }> }
        const ids = body.eventRefs.map(r => r.eventId)
        expect(ids).not.toContain('ev-pending-billing')
        const missing = ids.filter(id => id === 'ev-ack-missing')
        return new Response(
          JSON.stringify({
            pageIndex: 0,
            counts: {
              existing: ids.length - missing.length,
              missingRecoverable: missing.length,
            },
            recoverableMissingEventIds: missing,
            cancelRequested: false,
            expired: false,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response('{}', { status: 200 })
    }

    const scheduler = new TelemetrySyncScheduler({
      store,
      policy: { enabled: true, endpointUrl: 'https://telemetry.example/api/v1/telemetry/events/batch' },
      fetchImpl: fetchFlush,
    })

    const flushRes = await scheduler.runRemoteFlushCommand({
      command: {
        commandId: 'cmd-flush-hague',
        type: 'FLUSH_PENDING',
        protocolVersion: 1,
        filter: { workflowIds: ['hague'] },
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        leaseGeneration: 1,
        leaseUntil: new Date(Date.now() + 300_000).toISOString(),
        attempt: 1,
        policyRevision: 1,
      },
      syncSessionId: 'rs-flush-h',
      maxBatchEvents: 100,
      maxBatchBytes: 256 * 1024,
      shouldContinue: () => true,
    })
    expect(flushRes.status).toBe('succeeded')
    expect(uploadedIds).toEqual(['ev-pending-hague'])

    // T29: RECONCILE_RETAINED filtered to hague backfills ONLY ev-ack-missing
    uploadedIds.length = 0
    const recRes = await runRetainedReconciliation({
      command: {
        commandId: 'cmd-rec-hague',
        type: 'RECONCILE_RETAINED',
        protocolVersion: 1,
        filter: { workflowIds: ['hague'] },
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        leaseGeneration: 1,
        leaseUntil: new Date(Date.now() + 300_000).toISOString(),
        attempt: 1,
        policyRevision: 1,
      },
      store,
      scheduler,
      serverBaseUrl: 'https://telemetry.example',
      getAuthToken: async () => 'tok-1',
      ackRetentionMs: 7 * 24 * 3600_000,
      fetchImpl: fetchFlush,
      shouldContinue: () => true,
    })
    expect(recRes.status).toBe('succeeded')
    expect(recRes.missingRecoverableCount).toBe(1)
    expect(recRes.backfilledAcceptedCount).toBe(1)
    expect(uploadedIds).toEqual(['ev-ack-missing'])
  })

  it('T30: ackRetentionMs=0 with no retained events reports partial limited retention honestly', async () => {
    const store = new TelemetryOutboxStore({ dbName: `rs-ret0-${Math.random()}` })
    stores.push(store)
    const scheduler = new TelemetrySyncScheduler({
      store,
      policy: { enabled: true, endpointUrl: 'https://telemetry.example/api/v1/telemetry/events/batch' },
    })
    const res = await runRetainedReconciliation({
      command: {
        commandId: 'cmd-ret0',
        type: 'RECONCILE_RETAINED',
        protocolVersion: 1,
        filter: { workflowIds: [] },
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        leaseGeneration: 1,
        leaseUntil: new Date(Date.now() + 300_000).toISOString(),
        attempt: 1,
        policyRevision: 1,
      },
      store,
      scheduler,
      serverBaseUrl: 'https://telemetry.example',
      getAuthToken: async () => 'tok-1',
      ackRetentionMs: 0,
      shouldContinue: () => true,
    })
    expect(res.status).toBe('partial')
    expect(res.limitedRetentionNotice).toBe(true)
    expect(res.errorCode).toBe('ack_retention_zero_limited_scope')
  })

  it('T17: empty queue or non-matching workflow filter returns empty with zero uploads and zero recursion', async () => {
    const store = new TelemetryOutboxStore({ dbName: `rs-t17-${Math.random()}` })
    stores.push(store)
    await store.appendEvent({
      eventId: 'ev-other-wf-t17',
      eventType: 'workflow.started',
      severity: 'info',
      source: 'extension',
      occurredAt: '2026-12-29T02:00:00Z',
      workflow: { workflowId: 'billing', runId: 'r-t17' },
      trace: { traceId: 't-t17' },
      outcome: { status: 'started' },
    })
    let httpCalls = 0
    const scheduler = new TelemetrySyncScheduler({
      store,
      policy: { enabled: true, endpointUrl: 'https://telemetry.example/api/v1/telemetry/events/batch' },
      fetchImpl: async () => {
        httpCalls += 1
        return new Response('{}', { status: 200 })
      },
    })
    const res = await scheduler.runRemoteFlushCommand({
      command: {
        commandId: 'cmd-t17',
        type: 'FLUSH_PENDING',
        protocolVersion: 1,
        filter: { workflowIds: ['hague'] },
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        leaseGeneration: 1,
        leaseUntil: new Date(Date.now() + 300_000).toISOString(),
        attempt: 1,
        policyRevision: 1,
      },
      syncSessionId: 'rs-t17',
      maxBatchEvents: 50,
      maxBatchBytes: 256 * 1024,
      shouldContinue: () => true,
    })
    expect(res.status).toBe('empty')
    expect(res.targetCount).toBe(0)
    expect(httpCalls).toBe(0)
    expect((await store.getCounts()).pendingCount).toBe(1)
  })

  it('R04: separates existing, initialMissing, recovered, remainingMissing, unrecoverable, and cancel before repair', async () => {
    const store = new TelemetryOutboxStore({ dbName: `rs-r04-${Math.random()}` })
    stores.push(store)
    await store.appendEvent({
      eventId: 'ev-r04-1',
      eventType: 'workflow.started',
      severity: 'info',
      source: 'extension',
      occurredAt: '2026-12-29T02:00:00Z',
      workflow: { workflowId: 'hague', runId: 'r-1' },
      trace: { traceId: 't-1' },
      outcome: { status: 'started' },
    })
    await store.appendEvent({
      eventId: 'ev-r04-2',
      eventType: 'workflow.completed',
      severity: 'info',
      source: 'extension',
      occurredAt: '2026-12-29T02:01:00Z',
      workflow: { workflowId: 'hague', runId: 'r-1' },
      trace: { traceId: 't-1' },
      outcome: { status: 'success' },
    })
    const c = await store.claimPendingBatch({ maxEvents: 10, maxBytes: 100_000 })
    await store.settleBatch(c!.batch.batchId, {
      acceptedEventIds: ['ev-r04-1', 'ev-r04-2'],
      duplicateEventIds: [],
      rejectedEvents: [],
    })
    const mkCmd = (id: string) => ({
      commandId: id,
      type: 'RECONCILE_RETAINED' as const,
      protocolVersion: 1,
      filter: { workflowIds: ['hague'] },
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      leaseGeneration: 1,
      leaseUntil: new Date(Date.now() + 300_000).toISOString(),
      attempt: 1,
      policyRevision: 1,
    })

    // 1. All existing (0 missing, 0 backfill) -> succeeded
    let repaired = 0
    const sAll = await runRetainedReconciliation({
      command: mkCmd('cmd-r04-all'),
      store,
      scheduler: new TelemetrySyncScheduler({ store, policy: { enabled: true, endpointUrl: 'https://t.example/api/v1/telemetry/events/batch' } }),
      serverBaseUrl: 'https://t.example',
      getAuthToken: async () => 'tok',
      ackRetentionMs: 7 * 24 * 3600_000,
      shouldContinue: () => true,
      fetchImpl: async () =>
        new Response(JSON.stringify({ pageIndex: 0, counts: { existing: 2, missingRecoverable: 0 }, recoverableMissingEventIds: [] }), { status: 200 }),
    })
    expect(sAll.status).toBe('succeeded')
    expect(sAll.existingCount).toBe(2)
    expect(sAll.initialMissingCount).toBe(0)
    expect(sAll.recoveredCount).toBe(0)
    expect(sAll.remainingMissingCount).toBe(0)

    // 2. Partial missing -> fully recovered -> remainingMissingCount MUST be 0 (no double count)
    const schedulerRec = new TelemetrySyncScheduler({
      store,
      policy: { enabled: true, endpointUrl: 'https://t.example/api/v1/telemetry/events/batch' },
      fetchImpl: async (_u, init) => {
        repaired += 1
        const b = JSON.parse(bodyText(init?.body)) as { batchId: string; events: Array<{ eventId: string }> }
        return new Response(
          JSON.stringify({ protocolVersion: 1, batchId: b.batchId, acceptedEventIds: b.events.map(e => e.eventId), duplicateEventIds: [], rejectedEvents: [], serverTime: new Date().toISOString() }),
          { status: 200 },
        )
      },
    })
    const sPart = await runRetainedReconciliation({
      command: mkCmd('cmd-r04-part'),
      store,
      scheduler: schedulerRec,
      serverBaseUrl: 'https://t.example',
      getAuthToken: async () => 'tok',
      ackRetentionMs: 7 * 24 * 3600_000,
      shouldContinue: () => true,
      fetchImpl: async () =>
        new Response(JSON.stringify({ pageIndex: 0, counts: { existing: 1, missingRecoverable: 1 }, recoverableMissingEventIds: ['ev-r04-2'] }), { status: 200 }),
    })
    expect(repaired).toBe(1)
    expect(sPart.status).toBe('succeeded')
    expect(sPart.initialMissingCount).toBe(1)
    expect(sPart.recoveredCount).toBe(1)
    expect(sPart.remainingMissingCount).toBe(0)

    // 3. Unrecoverable contentConflict -> partial
    const sConf = await runRetainedReconciliation({
      command: mkCmd('cmd-r04-conf'),
      store,
      scheduler: new TelemetrySyncScheduler({ store, policy: { enabled: true, endpointUrl: 'https://t.example/api/v1/telemetry/events/batch' } }),
      serverBaseUrl: 'https://t.example',
      getAuthToken: async () => 'tok',
      ackRetentionMs: 7 * 24 * 3600_000,
      shouldContinue: () => true,
      fetchImpl: async () =>
        new Response(JSON.stringify({ pageIndex: 0, counts: { existing: 1, contentConflict: 1 }, recoverableMissingEventIds: [] }), { status: 200 }),
    })
    expect(sConf.status).toBe('partial')
    expect(sConf.unrecoverableCount).toBe(1)

    // 4. Cancel requested BEFORE repair batch -> repair batch MUST NOT be sent
    let repairOnCancel = 0
    const sCancel = await runRetainedReconciliation({
      command: mkCmd('cmd-r04-cancel'),
      store,
      scheduler: new TelemetrySyncScheduler({
        store,
        policy: { enabled: true, endpointUrl: 'https://t.example/api/v1/telemetry/events/batch' },
        fetchImpl: async () => {
          repairOnCancel += 1
          return new Response('{}', { status: 200 })
        },
      }),
      serverBaseUrl: 'https://t.example',
      getAuthToken: async () => 'tok',
      ackRetentionMs: 7 * 24 * 3600_000,
      shouldContinue: () => true,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ pageIndex: 0, counts: { existing: 1, missingRecoverable: 1 }, recoverableMissingEventIds: ['ev-r04-2'], cancelRequested: true }),
          { status: 200 },
        ),
    })
    expect(repairOnCancel).toBe(0)
    expect(sCancel.status).toBe('cancelled')
    expect(sCancel.remainingMissingCount).toBe(1)
  })
})

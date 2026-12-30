import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it } from 'vitest'
import { MemoryActivityStorageAdapter, PluginActivityCoordinator } from '../../../src/activity'
import {
  DEFAULT_REMOTE_SYNC_POLICY,
  RemoteSyncCommandPoller,
  TelemetryOutboxStore,
  TelemetrySyncScheduler,
  type TelemetryEventInput,
} from '../../../src/telemetry'

function makeEvent(i: number, workflowId = 'hague', occurredAt = '2026-12-29T01:00:00Z'): TelemetryEventInput {
  return {
    eventId: `ev-rs-${i}-${Math.random().toString(36).slice(2, 6)}`,
    eventType: 'workflow.started',
    severity: 'info',
    source: 'extension',
    occurredAt,
    workflow: { workflowId, runId: `run-${i}` },
    trace: { traceId: `trc-${i}` },
    outcome: { status: 'started' },
  }
}

function reqUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.href
  return input.url
}

function bodyText(body: BodyInit | null | undefined): string {
  return typeof body === 'string' ? body : ''
}

describe('W3/W4 RemoteSyncCommandPoller & FLUSH_PENDING (T07-T09, T12-T13, T19-T20)', () => {
  const stores: TelemetryOutboxStore[] = []
  afterEach(async () => {
    while (stores.length) {
      await stores.pop()!.close()
    }
  })

  it('T07/T08: enforces 09:00->09:30 busy zero-request->09:42 idle->09:43 restart->09:45 single claim timeline', async () => {
    const base = Date.parse('2026-12-29T01:00:00Z') // 09:00 Asia/Shanghai
    let nowMs = base
    const store = new TelemetryOutboxStore({ dbName: `rs-poll-${Math.random()}` })
    stores.push(store)
    const coord = new PluginActivityCoordinator({
      storage: new MemoryActivityStorageAdapter(),
      now: () => nowMs,
      isOnline: () => true,
      isPolicyEligible: () => true,
    })
    await coord.hydrateAndRecover()
    const claims: string[] = []
    const fetchMock: typeof fetch = async (input, init) => {
      const url = reqUrl(input)
      if (url.endsWith('/claim')) {
        claims.push(bodyText(init?.body))
        return new Response(null, { status: 204 })
      }
      return new Response('{}', { status: 200 })
    }
    const scheduler = new TelemetrySyncScheduler({
      store,
      policy: { enabled: true, endpointUrl: 'https://telemetry.example/api/v1/telemetry/events/batch' },
      fetchImpl: fetchMock,
      now: () => nowMs,
    })
    const poller = new RemoteSyncCommandPoller({
      store,
      scheduler,
      activityCoordinator: coord,
      getRemotePolicy: () => ({ ...DEFAULT_REMOTE_SYNC_POLICY, enabled: true, pollIntervalMinutes: 30, idleGraceSeconds: 120 }),
      getServerBaseUrl: async () => 'https://telemetry.example',
      getAuthToken: async () => 'tok-1',
      fetchImpl: fetchMock,
      now: () => nowMs,
      scheduleAlarm: () => undefined,
    })

    // 09:00: idle >= 120s -> first claim returns 204, nextPollAt = 09:30
    nowMs = base + 125_000
    const r0 = await poller.tick()
    expect(r0.action).toBe('no_command')
    expect(claims.length).toBe(1)

    // 09:25: workflow starts
    nowMs = base + 125_000 + 25 * 60_000
    const finishWf1 = coord.beginBackgroundOperation('workflow_run', 'wf-1')

    // 09:30: poll due, but BUSY -> ZERO HTTP claim requests
    nowMs = base + 125_000 + 30 * 60_000
    const rBusy = await poller.tick()
    expect(rBusy.action).toBe('skipped_busy')
    expect(claims.length).toBe(1)

    // 09:42: workflow ends; 09:43: another starts -> resets grace timer
    nowMs = base + 125_000 + 42 * 60_000
    finishWf1()
    nowMs = base + 125_000 + 43 * 60_000
    const finishWf2 = coord.beginBackgroundOperation('workflow_run', 'wf-2')
    expect((await poller.tick()).action).toBe('skipped_busy')
    expect(claims.length).toBe(1)

    // Finish at 09:43:10; 119s later still blocked; 120s later exactly 1 claim request
    nowMs += 10_000
    finishWf2()
    nowMs += 119_000
    expect((await poller.tick()).action).toBe('skipped_busy')
    expect(claims.length).toBe(1)
    nowMs += 1_000
    expect((await poller.tick()).action).toBe('no_command')
    expect(claims.length).toBe(2)
  })

  it('T13/T15/T19: preempts between batches on business start, preserves natural window state, and survives ackRetentionMs=0', async () => {
    let nowMs = Date.parse('2026-12-29T02:00:00Z')
    const store = new TelemetryOutboxStore({ dbName: `rs-flush-${Math.random()}` })
    stores.push(store)
    for (let i = 1; i <= 4; i += 1) {
      await store.appendEvent(makeEvent(i))
    }

    const coord = new PluginActivityCoordinator({
      storage: new MemoryActivityStorageAdapter(),
      now: () => nowMs,
      isOnline: () => true,
      isPolicyEligible: () => true,
    })
    await coord.hydrateAndRecover()
    nowMs += 125_000

    let batchCalls = 0
    const uploadedTriggers: string[] = []
    let finishBusy: (() => void) | null = null
    const fetchMock: typeof fetch = async (input, init) => {
      const url = reqUrl(input)
      if (url.endsWith('/events/batch')) {
        batchCalls += 1
        const body = JSON.parse(bodyText(init?.body)) as { batchId: string; syncTrigger: string; events: Array<{ eventId: string }> }
        uploadedTriggers.push(body.syncTrigger)
        if (batchCalls === 1) {
          // User starts business workflow DURING batch 1!
          finishBusy = coord.beginBackgroundOperation('workflow_run', 'wf-preempt')
        }
        return new Response(
          JSON.stringify({
            protocolVersion: 1,
            batchId: body.batchId,
            acceptedEventIds: body.events.map(e => e.eventId),
            duplicateEventIds: [],
            rejectedEvents: [],
            serverTime: new Date(nowMs).toISOString(),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response('{}', { status: 200 })
    }

    const scheduler = new TelemetrySyncScheduler({
      store,
      policy: { enabled: true, endpointUrl: 'https://telemetry.example/api/v1/telemetry/events/batch', maxBatchEvents: 2, ackRetentionMs: 0 },
      fetchImpl: fetchMock,
      now: () => nowMs,
    })

    // First attempt: settles batch 1, then immediately pauses BEFORE batch 2
    const res1 = await scheduler.runRemoteFlushCommand({
      command: {
        commandId: 'cmd-preempt-1',
        type: 'FLUSH_PENDING',
        protocolVersion: 1,
        filter: { workflowIds: [] },
        issuedAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(nowMs + 3600_000).toISOString(),
        leaseGeneration: 1,
        leaseUntil: new Date(nowMs + 300_000).toISOString(),
        attempt: 1,
        policyRevision: 1,
      },
      syncSessionId: 'rs-sess-1',
      maxBatchEvents: 2,
      maxBatchBytes: 256 * 1024,
      shouldContinue: () => coord.getSnapshot().canStartBatch,
    })
    expect(res1.status).toBe('paused_busy')
    expect(res1.uploadedBatches).toBe(1)
    expect(res1.acceptedCount).toBe(2)
    expect(res1.pendingCount).toBe(2)
    expect(uploadedTriggers).toEqual(['remote_command'])

    // T15: Natural lunch window key is UNTOUCHED by remote command
    const syncState = await store.getSyncState()
    expect(syncState.lastSyncedWindowKey).toBeUndefined()

    // T19: Simulate ackRetentionMs=0 prune wiping acknowledged events from outbox; cohort evidence survives!
    await store.pruneAcknowledged(0, nowMs + 1000)

    // Business ends, idle grace satisfied -> resume finishes remaining 2 events cleanly
    finishBusy!()
    nowMs += 125_000
    const res2 = await scheduler.runRemoteFlushCommand({
      command: {
        commandId: 'cmd-preempt-1',
        type: 'FLUSH_PENDING',
        protocolVersion: 1,
        filter: { workflowIds: [] },
        issuedAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(nowMs + 3600_000).toISOString(),
        leaseGeneration: 2,
        leaseUntil: new Date(nowMs + 300_000).toISOString(),
        attempt: 2,
        policyRevision: 1,
      },
      syncSessionId: 'rs-sess-2',
      maxBatchEvents: 2,
      maxBatchBytes: 256 * 1024,
      shouldContinue: () => coord.getSnapshot().canStartBatch,
    })
    expect(res2.status).toBe('succeeded')
    expect(res2.targetCount).toBe(4)
    expect(res2.acceptedCount).toBe(4)
    expect(res2.pendingCount).toBe(0)
  })

  it('T09: coalesces missed sleep cycles into a single claim and skips offline without retry burn', async () => {
    let nowMs = Date.parse('2026-12-29T03:00:00Z')
    const store = new TelemetryOutboxStore({ dbName: `rs-t09-${Math.random()}` })
    stores.push(store)
    const coord = new PluginActivityCoordinator({
      storage: new MemoryActivityStorageAdapter(),
      now: () => nowMs,
      isOnline: () => false,
      isPolicyEligible: () => true,
    })
    await coord.hydrateAndRecover()
    nowMs += 125_000
    let claims = 0
    const fetchMock: typeof fetch = async () => {
      claims += 1
      return new Response(null, { status: 204 })
    }
    const scheduler = new TelemetrySyncScheduler({
      store,
      policy: { enabled: true, endpointUrl: 'https://telemetry.example/api/v1/telemetry/events/batch' },
      fetchImpl: fetchMock,
      now: () => nowMs,
    })
    const poller = new RemoteSyncCommandPoller({
      store,
      scheduler,
      activityCoordinator: coord,
      getRemotePolicy: () => ({ ...DEFAULT_REMOTE_SYNC_POLICY, enabled: true, pollIntervalMinutes: 30, idleGraceSeconds: 120 }),
      getServerBaseUrl: async () => 'https://telemetry.example',
      getAuthToken: async () => 'tok-1',
      fetchImpl: fetchMock,
      now: () => nowMs,
      scheduleAlarm: () => undefined,
    })
    // Simulate waking up after 3 hours offline: 0 network claims
    nowMs += 3 * 3600_000
    const offRes = await poller.tick()
    expect(offRes.action).toBe('skipped_busy')
    expect(claims).toBe(0)
    expect((await store.getRemoteCommandState()).consecutivePollFailures).toBe(0)

    // Now come online after sleep: coalesced into EXACTLY 1 claim
    coord.configure({ isOnline: () => true })
    const onRes = await poller.tick()
    expect(onRes.action).toBe('no_command')
    expect(claims).toBe(1)
  })

  it('T12: business starting during /claim fetch prevents batch 1 from starting and preserves activeCommand', async () => {
    let nowMs = Date.parse('2026-12-29T04:00:00Z')
    const store = new TelemetryOutboxStore({ dbName: `rs-t12-${Math.random()}` })
    stores.push(store)
    await store.appendEvent(makeEvent(1))
    const coord = new PluginActivityCoordinator({
      storage: new MemoryActivityStorageAdapter(),
      now: () => nowMs,
      isOnline: () => true,
      isPolicyEligible: () => true,
    })
    await coord.hydrateAndRecover()
    nowMs += 125_000

    let batchCalls = 0
    let endWf: (() => void) | null = null
    const fetchMock: typeof fetch = async input => {
      const url = reqUrl(input)
      if (url.endsWith('/claim')) {
        // Business starts while claim is in flight
        endWf = coord.beginBackgroundOperation('workflow_run', 'wf-during-claim')
        return new Response(
          JSON.stringify({
            commandId: 'cmd-t12',
            type: 'FLUSH_PENDING',
            protocolVersion: 1,
            filter: { workflowIds: [] },
            issuedAt: new Date(nowMs).toISOString(),
            expiresAt: new Date(nowMs + 3600_000).toISOString(),
            leaseGeneration: 1,
            leaseUntil: new Date(nowMs + 300_000).toISOString(),
            attempt: 1,
            policyRevision: 1,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.endsWith('/events/batch')) batchCalls += 1
      return new Response('{}', { status: 200 })
    }
    const scheduler = new TelemetrySyncScheduler({
      store,
      policy: { enabled: true, endpointUrl: 'https://telemetry.example/api/v1/telemetry/events/batch' },
      fetchImpl: fetchMock,
      now: () => nowMs,
    })
    const poller = new RemoteSyncCommandPoller({
      store,
      scheduler,
      activityCoordinator: coord,
      getRemotePolicy: () => ({ ...DEFAULT_REMOTE_SYNC_POLICY, enabled: true, pollIntervalMinutes: 30, idleGraceSeconds: 120 }),
      getServerBaseUrl: async () => 'https://telemetry.example',
      getAuthToken: async () => 'tok-1',
      fetchImpl: fetchMock,
      now: () => nowMs,
      scheduleAlarm: () => undefined,
    })
    const res = await poller.tick()
    expect(res.action).toBe('skipped_busy')
    expect(res.status).toBe('paused_busy')
    expect(batchCalls).toBe(0)
    expect((await store.getRemoteCommandState()).activeCommand?.commandId).toBe('cmd-t12')
    endWf!()
  })

  it('T14/T18: concurrent manual+remote stay mutex <=1 and new events after high water stay in normal queue', async () => {
    const nowMs = Date.parse('2026-12-29T05:00:00Z')
    const store = new TelemetryOutboxStore({ dbName: `rs-t14-${Math.random()}` })
    stores.push(store)
    await store.appendEvent(makeEvent(1))
    await store.appendEvent(makeEvent(2))
    let maxInFlight = 0
    let inFlight = 0
    let appendedNew = false
    const fetchMock: typeof fetch = async (input, init) => {
      const url = reqUrl(input)
      if (url.endsWith('/events/batch')) {
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        if (!appendedNew) {
          appendedNew = true
          await store.appendEvent(makeEvent(3))
        }
        await new Promise(r => setTimeout(r, 10))
        inFlight -= 1
        const body = JSON.parse(bodyText(init?.body)) as { batchId: string; events: Array<{ eventId: string }> }
        return new Response(
          JSON.stringify({
            protocolVersion: 1,
            batchId: body.batchId,
            acceptedEventIds: body.events.map(e => e.eventId),
            duplicateEventIds: [],
            rejectedEvents: [],
            serverTime: new Date(nowMs).toISOString(),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response('{}', { status: 200 })
    }
    const scheduler = new TelemetrySyncScheduler({
      store,
      policy: { enabled: true, endpointUrl: 'https://telemetry.example/api/v1/telemetry/events/batch', maxBatchEvents: 1 },
      fetchImpl: fetchMock,
      now: () => nowMs,
    })
    const [rRemote, rManual] = await Promise.all([
      scheduler.runRemoteFlushCommand({
        command: {
          commandId: 'cmd-t18',
          type: 'FLUSH_PENDING',
          protocolVersion: 1,
          filter: { workflowIds: [] },
          issuedAt: new Date(nowMs).toISOString(),
          expiresAt: new Date(nowMs + 3600_000).toISOString(),
          leaseGeneration: 1,
          leaseUntil: new Date(nowMs + 300_000).toISOString(),
          attempt: 1,
          policyRevision: 1,
        },
        syncSessionId: 'rs-t18',
        maxBatchEvents: 1,
        maxBatchBytes: 256 * 1024,
        shouldContinue: () => true,
      }),
      scheduler.runSync('manual'),
    ])
    expect(maxInFlight).toBe(1)
    expect(rRemote.status).toBe('succeeded')
    expect(rRemote.targetCount).toBe(2)
    expect(rManual.status).toBe('skipped_busy')
    const counts = await store.getCounts()
    expect(counts.pendingCount).toBe(1)
  })

  it('T20: replays persisted pendingFinish idempotently and clears terminal 409 conflict without infinite loop', async () => {
    let nowMs = Date.parse('2026-12-29T06:00:00Z')
    const store = new TelemetryOutboxStore({ dbName: `rs-t20-${Math.random()}` })
    stores.push(store)
    const coord = new PluginActivityCoordinator({
      storage: new MemoryActivityStorageAdapter(),
      now: () => nowMs,
      isOnline: () => true,
      isPolicyEligible: () => true,
    })
    await coord.hydrateAndRecover()
    nowMs += 125_000

    await store.updateRemoteCommandState({
      pendingFinish: {
        commandId: 'cmd-t20',
        leaseGeneration: 1,
        attempt: 1,
        resultStatus: 'succeeded',
        highWaterSeq: 2,
        targetCount: 2,
        acceptedCount: 2,
        duplicateCount: 0,
        pendingCount: 0,
        inFlightCount: 0,
        quarantinedCount: 0,
        deadLetterCount: 0,
        missingCount: 0,
      },
      nextPollAtMs: nowMs + 30 * 60_000,
    })

    let finishCalls = 0
    const fetchMock: typeof fetch = async input => {
      if (reqUrl(input).endsWith('/finish')) {
        finishCalls += 1
        return new Response(
          JSON.stringify({ detail: { errorCode: 'FINISH_CONTENT_CONFLICT' } }),
          { status: 409, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(null, { status: 204 })
    }
    const scheduler = new TelemetrySyncScheduler({
      store,
      policy: { enabled: true, endpointUrl: 'https://telemetry.example/api/v1/telemetry/events/batch' },
      fetchImpl: fetchMock,
      now: () => nowMs,
    })
    const poller = new RemoteSyncCommandPoller({
      store,
      scheduler,
      activityCoordinator: coord,
      getRemotePolicy: () => ({ ...DEFAULT_REMOTE_SYNC_POLICY, enabled: true, pollIntervalMinutes: 30, idleGraceSeconds: 120 }),
      getServerBaseUrl: async () => 'https://telemetry.example',
      getAuthToken: async () => 'tok-1',
      fetchImpl: fetchMock,
      now: () => nowMs,
      scheduleAlarm: () => undefined,
    })
    await poller.tick()
    expect(finishCalls).toBe(1)
    const after = await store.getRemoteCommandState()
    expect(after.pendingFinish).toBeNull()
    expect(after.lastErrorCode).toBe('finish_conflict_or_stale_lease')
  })

  it('T21: handles 401, 403, 409, 413, 429, 503, and truncated JSON without false success', async () => {
    const store = new TelemetryOutboxStore({ dbName: `rs-t21-${Math.random()}` })
    stores.push(store)
    await store.appendEvent(makeEvent(1))
    await store.appendEvent(makeEvent(2))
    const cases: Array<{ status: number; body: string; expectedStatus: string; expectedCode?: string }> = [
      { status: 401, body: '{}', expectedStatus: 'paused_auth', expectedCode: 'HTTP_401' },
      { status: 403, body: '{}', expectedStatus: 'paused_auth', expectedCode: 'HTTP_403' },
      { status: 409, body: JSON.stringify({ detail: { errorCode: 'STALE_LEASE_GENERATION' } }), expectedStatus: 'failed', expectedCode: 'STALE_LEASE_GENERATION' },
      { status: 429, body: '{}', expectedStatus: 'failed', expectedCode: 'HTTP_429' },
      { status: 503, body: '{}', expectedStatus: 'failed', expectedCode: 'HTTP_503' },
      { status: 200, body: '{"truncated":', expectedStatus: 'failed', expectedCode: 'invalid_json_response' },
    ]
    for (const c of cases) {
      const scheduler = new TelemetrySyncScheduler({
        store,
        policy: { enabled: true, endpointUrl: 'https://telemetry.example/api/v1/telemetry/events/batch', maxBatchEvents: 2 },
        fetchImpl: async () => new Response(c.body, { status: c.status, headers: { 'Retry-After': '12' } }),
      })
      const res = await scheduler.runRemoteFlushCommand({
        command: {
          commandId: `cmd-t21-${c.status}-${Math.random()}`,
          type: 'FLUSH_PENDING',
          protocolVersion: 1,
          filter: { workflowIds: [] },
          issuedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          leaseGeneration: 1,
          leaseUntil: new Date(Date.now() + 300_000).toISOString(),
          attempt: 1,
          policyRevision: 1,
        },
        syncSessionId: 'rs-t21',
        maxBatchEvents: 2,
        maxBatchBytes: 256 * 1024,
        shouldContinue: () => true,
      })
      expect(res.status).toBe(c.expectedStatus)
      if (c.expectedCode) expect(res.errorCode).toBe(c.expectedCode)
    }

    // 413 splits batch from 2 -> 1 and retries cleanly
    const batchSizes: number[] = []
    const scheduler413 = new TelemetrySyncScheduler({
      store,
      policy: { enabled: true, endpointUrl: 'https://telemetry.example/api/v1/telemetry/events/batch', maxBatchEvents: 2 },
      fetchImpl: async (_input, init) => {
        const body = JSON.parse(bodyText(init?.body)) as { batchId: string; events: Array<{ eventId: string }> }
        batchSizes.push(body.events.length)
        if (body.events.length > 1) return new Response('too large', { status: 413 })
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
      },
    })
    const res413 = await scheduler413.runRemoteFlushCommand({
      command: {
        commandId: 'cmd-t21-413',
        type: 'FLUSH_PENDING',
        protocolVersion: 1,
        filter: { workflowIds: [] },
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        leaseGeneration: 1,
        leaseUntil: new Date(Date.now() + 300_000).toISOString(),
        attempt: 1,
        policyRevision: 1,
      },
      syncSessionId: 'rs-t21-413',
      maxBatchEvents: 2,
      maxBatchBytes: 256 * 1024,
      shouldContinue: () => true,
    })
    expect(batchSizes[0]).toBe(2)
    expect(batchSizes.slice(1)).toEqual([1, 1])
    expect(res413.status).toBe('succeeded')
  })

  it('R05: syncs server-downgraded finish status/errorCode on both initial submit and replay', async () => {
    let nowMs = Date.parse('2026-12-29T07:00:00Z')
    const store = new TelemetryOutboxStore({ dbName: `rs-r05-${Math.random()}` })
    stores.push(store)
    await store.appendEvent(makeEvent(1))
    const coord = new PluginActivityCoordinator({
      storage: new MemoryActivityStorageAdapter(),
      now: () => nowMs,
      isOnline: () => true,
      isPolicyEligible: () => true,
    })
    await coord.hydrateAndRecover()
    nowMs += 125_000

    let finishAttempt = 0
    const fetchMock: typeof fetch = async (input, init) => {
      const url = reqUrl(input)
      if (url.endsWith('/claim')) {
        return new Response(
          JSON.stringify({
            commandId: 'cmd-r05',
            type: 'FLUSH_PENDING',
            protocolVersion: 1,
            filter: { workflowIds: [] },
            issuedAt: new Date(nowMs).toISOString(),
            expiresAt: new Date(nowMs + 3600_000).toISOString(),
            leaseGeneration: 1,
            leaseUntil: new Date(nowMs + 300_000).toISOString(),
            attempt: 1,
            policyRevision: 1,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.endsWith('/events/batch')) {
        const body = JSON.parse(bodyText(init?.body)) as { batchId: string; events: Array<{ eventId: string }> }
        return new Response(
          JSON.stringify({
            protocolVersion: 1,
            batchId: body.batchId,
            acceptedEventIds: body.events.map(e => e.eventId),
            duplicateEventIds: [],
            rejectedEvents: [],
            serverTime: new Date(nowMs).toISOString(),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.endsWith('/finish')) {
        finishAttempt += 1
        if (finishAttempt === 1) {
          // Corrupted/truncated response -> MUST retain pendingFinish
          return new Response('{"ok":true,"status":', { status: 200, headers: { 'Content-Type': 'application/json' } })
        }
        // Valid response downgrading succeeded -> partial / COUNT_CONSERVATION_MISMATCH
        return new Response(
          JSON.stringify({
            ok: true,
            duplicate: false,
            commandId: 'cmd-r05',
            status: 'partial',
            errorCode: 'COUNT_CONSERVATION_MISMATCH',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response('{}', { status: 200 })
    }
    const scheduler = new TelemetrySyncScheduler({
      store,
      policy: { enabled: true, endpointUrl: 'https://telemetry.example/api/v1/telemetry/events/batch', maxBatchEvents: 10 },
      fetchImpl: fetchMock,
      now: () => nowMs,
    })
    const poller = new RemoteSyncCommandPoller({
      store,
      scheduler,
      activityCoordinator: coord,
      getRemotePolicy: () => ({ ...DEFAULT_REMOTE_SYNC_POLICY, enabled: true, pollIntervalMinutes: 30, idleGraceSeconds: 120 }),
      getServerBaseUrl: async () => 'https://telemetry.example',
      getAuthToken: async () => 'tok-1',
      fetchImpl: fetchMock,
      now: () => nowMs,
      scheduleAlarm: () => undefined,
    })

    const r1 = await poller.tick()
    expect(r1.status).toBe('pending_confirmation')
    expect(r1.errorCode).toBe('invalid_finish_response')
    const afterCorrupt = await store.getRemoteCommandState()
    expect(afterCorrupt.pendingFinish).not.toBeNull()
    expect(afterCorrupt.lastCompletedSummary).toBeNull()

    // Second tick replays pendingFinish and records server's authoritative partial status & errorCode
    await poller.tick()
    const afterReplay = await store.getRemoteCommandState()
    expect(afterReplay.pendingFinish).toBeNull()
    expect(afterReplay.lastCompletedSummary?.status).toBe('partial')
    expect(afterReplay.lastCompletedSummary?.errorCode).toBe('COUNT_CONSERVATION_MISMATCH')
    expect(afterReplay.lastCompletedSummary?.localExpectedStatus).toBe('succeeded')
  })

  it('forceCheck immediately claims and uploads a pending FLUSH_PENDING command before nextPollAtMs', async () => {
    const base = Date.parse('2026-12-30T07:00:00Z')
    let nowMs = base
    const store = new TelemetryOutboxStore({ dbName: `rs-force-${Math.random()}` })
    stores.push(store)
    await store.appendEvent(makeEvent(1))
    // Simulate a 30-minute wait scheduled into the future
    await store.updateRemoteCommandState({ nextPollAtMs: base + 125_000 + 30 * 60_000 })

    const coord = new PluginActivityCoordinator({
      storage: new MemoryActivityStorageAdapter(),
      now: () => nowMs,
      isOnline: () => true,
      isPolicyEligible: () => true,
    })
    await coord.hydrateAndRecover()
    nowMs = base + 125_000

    let claims = 0
    let uploads = 0
    let finishes = 0
    const fetchMock: typeof fetch = async (input, init) => {
      const url = reqUrl(input)
      if (url.endsWith('/claim')) {
        claims += 1
        return new Response(
          JSON.stringify({
            commandId: 'cmd-force-1',
            type: 'FLUSH_PENDING',
            leaseGeneration: 1,
            attempt: 1,
            leaseUntil: new Date(nowMs + 300_000).toISOString(),
            expiresAt: new Date(nowMs + 600_000).toISOString(),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.endsWith('/events/batch')) {
        uploads += 1
        const parsed = JSON.parse(bodyText(init?.body)) as { batchId?: string; events?: Array<{ eventId: string }> }
        return new Response(
          JSON.stringify({
            protocolVersion: 1,
            batchId: parsed.batchId,
            acceptedEventIds: (parsed.events ?? []).map(e => e.eventId),
            duplicateEventIds: [],
            rejectedEvents: [],
            serverTime: new Date(nowMs).toISOString(),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.endsWith('/progress')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (url.endsWith('/finish')) {
        finishes += 1
        return new Response(JSON.stringify({ ok: true, duplicate: false, commandId: 'cmd-force-1', status: 'succeeded' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response('{}', { status: 200 })
    }

    const scheduler = new TelemetrySyncScheduler({
      store,
      policy: { enabled: true, endpointUrl: 'https://telemetry.example/api/v1/telemetry/events/batch', maxBatchEvents: 10 },
      fetchImpl: fetchMock,
      now: () => nowMs,
    })
    const poller = new RemoteSyncCommandPoller({
      store,
      scheduler,
      activityCoordinator: coord,
      getRemotePolicy: () => ({ ...DEFAULT_REMOTE_SYNC_POLICY, enabled: true, pollIntervalMinutes: 30, idleGraceSeconds: 120 }),
      getServerBaseUrl: async () => 'https://telemetry.example',
      getAuthToken: async () => 'tok-1',
      fetchImpl: fetchMock,
      now: () => nowMs,
      scheduleAlarm: () => undefined,
    })

    // Default tick respects nextPollAtMs
    const skipped = await poller.tick()
    expect(skipped.action).toBe('skipped_not_due')
    expect(claims).toBe(0)

    // forceCheck immediately claims, uploads pending event, and finishes
    const forced = await poller.tick({ forceCheck: true })
    expect(forced.action).toBe('executed')
    expect(forced.commandId).toBe('cmd-force-1')
    expect(forced.status).toBe('succeeded')
    expect(claims).toBe(1)
    expect(uploads).toBe(1)
    expect(finishes).toBe(1)
    expect((await store.getCounts()).pendingCount).toBe(0)
  })

  it('bypassGrace claims when IDLE before grace expires but still defers during active business', async () => {
    const base = Date.parse('2026-12-30T07:00:00Z')
    const nowMs = base + 5_000 // only 5s idle < 120s grace
    const store = new TelemetryOutboxStore({ dbName: `rs-grace-${Math.random()}` })
    stores.push(store)
    const coord = new PluginActivityCoordinator({
      storage: new MemoryActivityStorageAdapter(),
      now: () => nowMs,
      isOnline: () => true,
      isPolicyEligible: () => true,
    })
    await coord.hydrateAndRecover()

    let claims = 0
    const fetchMock: typeof fetch = async input => {
      if (reqUrl(input).endsWith('/claim')) {
        claims += 1
        return new Response(null, { status: 204 })
      }
      return new Response('{}', { status: 200 })
    }
    const scheduler = new TelemetrySyncScheduler({
      store,
      policy: { enabled: true, endpointUrl: 'https://telemetry.example/api/v1/telemetry/events/batch' },
      fetchImpl: fetchMock,
      now: () => nowMs,
    })
    const poller = new RemoteSyncCommandPoller({
      store,
      scheduler,
      activityCoordinator: coord,
      getRemotePolicy: () => ({ ...DEFAULT_REMOTE_SYNC_POLICY, enabled: true, pollIntervalMinutes: 30, idleGraceSeconds: 120 }),
      getServerBaseUrl: async () => 'https://telemetry.example',
      getAuthToken: async () => 'tok-1',
      fetchImpl: fetchMock,
      now: () => nowMs,
      scheduleAlarm: () => undefined,
    })

    // Active business still blocks even with bypassGrace
    const endOp = coord.beginBackgroundOperation('workflow_run', 'wf-active')
    expect((await poller.tick({ forceCheck: true, bypassGrace: true })).action).toBe('skipped_busy')
    expect(claims).toBe(0)
    endOp()

    // Idle with < 120s grace: bypassGrace proceeds immediately
    expect((await poller.tick({ forceCheck: true, bypassGrace: true })).action).toBe('no_command')
    expect(claims).toBe(1)
  })

  it('shortens nextPollAtMs and reschedules alarm when policy enables remoteSync or lowers pollIntervalMinutes', async () => {
    const nowMs = Date.parse('2026-12-30T07:00:00Z')
    const store = new TelemetryOutboxStore({ dbName: `rs-pol-${Math.random()}` })
    stores.push(store)
    await store.updateRemoteCommandState({ nextPollAtMs: nowMs + 30 * 60_000 })

    const coord = new PluginActivityCoordinator({
      storage: new MemoryActivityStorageAdapter(),
      now: () => nowMs,
      isOnline: () => true,
      isPolicyEligible: () => true,
    })
    await coord.hydrateAndRecover()
    coord.setSyncState('DISABLED')

    const scheduled: Array<{ name: string; whenMs: number }> = []
    let listener: ((policy: { remoteSync?: typeof DEFAULT_REMOTE_SYNC_POLICY }) => void) | null = null
    const fakePolicyManager = {
      subscribe(fn: (policy: { remoteSync?: typeof DEFAULT_REMOTE_SYNC_POLICY }) => void) {
        listener = fn
        return () => {
          listener = null
        }
      },
    }

    const scheduler = new TelemetrySyncScheduler({
      store,
      policy: { enabled: true, endpointUrl: 'https://telemetry.example/api/v1/telemetry/events/batch' },
      fetchImpl: async () => new Response('{}', { status: 200 }),
      now: () => nowMs,
    })
    const poller = new RemoteSyncCommandPoller({
      store,
      scheduler,
      activityCoordinator: coord,
      getRemotePolicy: () => ({ ...DEFAULT_REMOTE_SYNC_POLICY, enabled: true, pollIntervalMinutes: 5, idleGraceSeconds: 120 }),
      getServerBaseUrl: async () => 'https://telemetry.example',
      getAuthToken: async () => 'tok-1',
      fetchImpl: async () => new Response('{}', { status: 200 }),
      now: () => nowMs,
      scheduleAlarm: (name, whenMs) => scheduled.push({ name, whenMs }),
    })

    const cleanup = poller.attachToActivityAndPolicy(fakePolicyManager as never)
    // Enabling from DISABLED pulls nextPollAtMs forward to ~now+1s
    listener!({ remoteSync: { ...DEFAULT_REMOTE_SYNC_POLICY, enabled: true, pollIntervalMinutes: 30 } })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect((await store.getRemoteCommandState()).nextPollAtMs).toBe(nowMs + 1000)
    expect(scheduled.at(-1)?.whenMs).toBe(nowMs + 1000)

    // Already enabled with 30m scheduled -> lowering policy to 5m clamps it immediately
    await store.updateRemoteCommandState({ nextPollAtMs: nowMs + 30 * 60_000 })
    listener!({ remoteSync: { ...DEFAULT_REMOTE_SYNC_POLICY, enabled: true, pollIntervalMinutes: 5 } })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect((await store.getRemoteCommandState()).nextPollAtMs).toBe(nowMs + 5 * 60_000)
    expect(scheduled.at(-1)?.whenMs).toBe(nowMs + 5 * 60_000)
    cleanup()
  })
})

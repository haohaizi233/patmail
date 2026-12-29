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
      const url = String(input)
      if (url.endsWith('/claim')) {
        claims.push(String(init?.body ?? ''))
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
      const url = String(input)
      if (url.endsWith('/events/batch')) {
        batchCalls += 1
        const body = JSON.parse(String(init?.body)) as { batchId: string; syncTrigger: string; events: Array<{ eventId: string }> }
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
})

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
import { MemoryActivityStorageAdapter, PluginActivityCoordinator, installActivityPageBridge, uninstallActivityPageBridge } from '../../src/activity'
import { workflowLifecycleBus } from '../../src/workflow/runtime/lifecycle-bus'
import { executeWorkflowAction } from '../../src/workflow/runtime/execution-runtime'
import {
  DEFAULT_REMOTE_SYNC_POLICY,
  RemoteSyncCommandPoller,
  TelemetryOutboxStore,
  TelemetrySyncScheduler,
  validateTelemetryPolicy,
} from '../../src/telemetry'

describe('W8 Security, Compatibility, Dynamic Workflows & Hot Reload (T23, T26, T34, T35)', () => {
  const stores: TelemetryOutboxStore[] = []
  afterEach(async () => {
    uninstallActivityPageBridge()
    workflowLifecycleBus.clearForTests()
    while (stores.length) {
      await stores.pop()!.close()
    }
  })

  it('T35: dynamic 22nd/50th/100th workflows integrate into activity coordinator with zero scheduler edits and collection off', async () => {
    const coord = new PluginActivityCoordinator({
      storage: new MemoryActivityStorageAdapter(),
      isOnline: () => true,
      isPolicyEligible: () => true,
    })
    await coord.hydrateAndRecover()
    installActivityPageBridge({
      contextInstanceId: 'dyn-tab',
      enableHeartbeat: false,
      send: msg => {
        coord.handleBridgeMessage(msg, { id: 'ext-1', tab: { id: 1 } }, 'ext-1')
      },
    })

    for (const wfNum of [22, 50, 100]) {
      const wfId = `synthetic-workflow-${wfNum}`
      await executeWorkflowAction({
        workflowId: wfId,
        action: async handle => {
          expect(coord.getSnapshot().businessState).toBe('RUNNING')
          expect(coord.getSnapshot().activeRunCount).toBe(1)
          handle.complete({ status: 'success' })
        },
      })
      expect(coord.getSnapshot().activeRunCount).toBe(0)
      expect(coord.getSnapshot().businessState).toBe('IDLE')
    }
  })

  it('T23: hot-reload disabling remoteSync.enabled immediately halts next batch without waiting 30m', async () => {
    const nowMs = Date.parse('2026-12-29T03:00:00Z')
    const store = new TelemetryOutboxStore({ dbName: `rs-hot-${Math.random()}` })
    stores.push(store)
    for (let i = 1; i <= 4; i += 1) {
      await store.appendEvent({
        eventId: `ev-hot-${i}`,
        eventType: 'workflow.started',
        severity: 'info',
        source: 'extension',
        occurredAt: '2026-12-29T02:00:00Z',
        workflow: { workflowId: 'hague', runId: `r-${i}` },
        trace: { traceId: `t-${i}` },
        outcome: { status: 'started' },
      })
    }
    let remoteEnabled = true
    let batchCount = 0
    const fetchMock: typeof fetch = async (input, init) => {
      if (reqUrl(input).endsWith('/events/batch')) {
        batchCount += 1
        const body = JSON.parse(bodyText(init?.body)) as { batchId: string; events: Array<{ eventId: string }> }
        if (batchCount === 1) {
          // Admin flips remoteSync.enabled = false mid-command!
          remoteEnabled = false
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
      policy: { enabled: true, endpointUrl: 'https://telemetry.example/api/v1/telemetry/events/batch', maxBatchEvents: 2 },
      fetchImpl: fetchMock,
      now: () => nowMs,
    })
    const res = await scheduler.runRemoteFlushCommand({
      command: {
        commandId: 'cmd-hot-1',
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
      syncSessionId: 'rs-hot-1',
      maxBatchEvents: 2,
      maxBatchBytes: 256 * 1024,
      shouldContinue: () => remoteEnabled,
    })
    expect(batchCount).toBe(1)
    expect(res.status).toBe('paused_busy')
    expect(res.pendingCount).toBe(2)
  })

  it('T34: legacy server 404 enters graceful unsupported backoff without retry storm', async () => {
    let nowMs = Date.parse('2026-12-29T04:00:00Z')
    const store = new TelemetryOutboxStore({ dbName: `rs-leg-${Math.random()}` })
    stores.push(store)
    const coord = new PluginActivityCoordinator({
      storage: new MemoryActivityStorageAdapter(),
      now: () => nowMs,
      isOnline: () => true,
      isPolicyEligible: () => true,
    })
    await coord.hydrateAndRecover()
    nowMs += 125_000
    let claimCalls = 0
    const fetchLegacy: typeof fetch = async () => {
      claimCalls += 1
      return new Response('Not Found', { status: 404 })
    }
    const scheduler = new TelemetrySyncScheduler({
      store,
      policy: { enabled: true, endpointUrl: 'https://legacy.example/api/v1/telemetry/events/batch' },
      fetchImpl: fetchLegacy,
      now: () => nowMs,
    })
    const poller = new RemoteSyncCommandPoller({
      store,
      scheduler,
      activityCoordinator: coord,
      getRemotePolicy: () => ({ ...DEFAULT_REMOTE_SYNC_POLICY, enabled: true }),
      getServerBaseUrl: async () => 'https://legacy.example',
      getAuthToken: async () => 'tok',
      fetchImpl: fetchLegacy,
      now: () => nowMs,
      scheduleAlarm: () => undefined,
    })
    const r1 = await poller.tick()
    expect(r1.action).toBe('skipped_unsupported')
    expect(claimCalls).toBe(1)
    // Immediate retry skipped due to backoff
    nowMs += 30 * 60_000
    const r2 = await poller.tick()
    expect(r2.action).toBe('skipped_unsupported')
    expect(claimCalls).toBe(1)
  })

  it('T26: policy validator rejects forbidden URLs, invalid command types, and out-of-range poll intervals', () => {
    const base = {
      schemaVersion: 1,
      policyId: 'pol-sec',
      revision: 1,
      status: 'published',
      collection: { enabled: true, workflowLifecycle: true, stepLifecycle: true, businessOutcomes: true, errors: true, wal: true, performance: { enabled: true, sampleRate: 0.25, slowThresholdMs: 3000 } },
      sync: { enabled: true, timezone: 'Asia/Shanghai', windowStart: '12:00', windowEnd: '14:00', jitterMinutes: 90, maxBatchEvents: 250, maxBatchBytes: 262144, compression: 'gzip', catchUpMissedWindow: true },
      retry: { initialDelayMs: 30000, maxDelayMs: 3600000, multiplier: 2, jitterRatio: 0.2 },
      retention: { acknowledgedDays: 7, diagnosticDays: 7 },
    }
    expect(validateTelemetryPolicy({ ...base, remoteSync: { enabled: true, allowedCommandTypes: ['RUN_SHELL'] } }).ok).toBe(false)
    expect(validateTelemetryPolicy({ ...base, remoteSync: { enabled: true, pollIntervalMinutes: 1 } }).ok).toBe(false)
    expect(validateTelemetryPolicy({ ...base, remoteSync: { enabled: true, serverBaseUrl: 'https://evil.example' } }).ok).toBe(false)
    expect(validateTelemetryPolicy({ ...base, remoteSync: { enabled: true, pollIntervalMinutes: 30, idleGraceSeconds: 120, allowedCommandTypes: ['FLUSH_PENDING'] } }).ok).toBe(true)
  })
})

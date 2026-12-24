import { beforeEach, describe, expect, it, vi } from 'vitest'
import { bridgeRequest } from '../../../../patmail-desktop-manager/extension_bridge/native-bridge.js'
import type { SyncStateRecord, TelemetryEventV1 } from '../../../src/telemetry/contracts/events'
import type { TelemetryOutboxStore } from '../../../src/telemetry/persistence/indexed-db'
import { TelemetrySyncScheduler, TELEMETRY_RETRY_ALARM } from '../../../src/telemetry/sync/scheduler'

function createFakeStore(events: TelemetryEventV1[]): TelemetryOutboxStore {
  let syncState: SyncStateRecord = {
    id: 'singleton',
    consecutiveFailures: 0,
    authPaused: false,
    missedWindowDetected: false,
  }
  const pending = [...events]
  return {
    async getSyncState() {
      return { ...syncState }
    },
    async updateSyncState(patch: Partial<SyncStateRecord>) {
      syncState = { ...syncState, ...patch }
    },
    async getOrCreateInstallation() {
      return {
        id: 'singleton',
        installationId: 'inst-test-1',
        createdAtMs: 0,
        nextSequence: 1,
        extensionVersion: '2.0.0',
        compatibilityTarget: 'chrome114+',
        enrolled: true,
      }
    },
    async claimPendingBatch() {
      if (pending.length === 0) return null
      const batchEvents = pending.splice(0, pending.length)
      return {
        batch: {
          batchId: 'batch-test-1',
          installationId: 'inst-test-1',
          firstSequence: batchEvents[0].sequence,
          lastSequence: batchEvents[batchEvents.length - 1].sequence,
          eventIds: batchEvents.map(e => e.eventId),
          status: 'in_flight',
          createdAtMs: Date.now(),
          updatedAtMs: Date.now(),
          attemptCount: 1,
        },
        events: batchEvents,
      }
    },
    async releaseBatchToPending() {
      pending.push(...events)
    },
    async settleBatch() {},
    async pruneAcknowledged() {},
    async getCounts() {
      return { pendingCount: pending.length, inFlightCount: 0, acknowledgedCount: 0, quarantinedCount: 0, estimatedBytes: 0, desktopMirroredCount: 0 }
    },
  } as unknown as TelemetryOutboxStore
}

function makeEvent(id: string, seq: number): TelemetryEventV1 {
  return {
    schemaVersion: 1,
    eventId: id,
    installationId: 'inst-test-1',
    sequence: seq,
    occurredAt: '2026-04-12T04:00:00Z',
    eventType: 'workflow.started',
    eventClass: 'audit',
    severity: 'info',
    source: 'extension',
    release: { extensionVersion: '2.0.0' },
    workflow: { workflowId: 'hague', runId: `run-${id}` },
    outcome: { status: 'started' },
  }
}

describe('Phase 10 Native Bridge v2 Contract & Retry Alarm Coordinator', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('T10-040: bridgeRequest emits strict protocol v2 envelope with sessionNonce and extensionVersion', async () => {
    const posted: Array<Record<string, unknown>> = []
    let onMessageHandler: ((msg: unknown) => void) | null = null
    let onDisconnectHandler: (() => void) | null = null

    const mockPort = {
      onMessage: {
        addListener(fn: (msg: unknown) => void) {
          onMessageHandler = fn
        },
      },
      onDisconnect: {
        addListener(fn: () => void) {
          onDisconnectHandler = fn
        },
      },
      postMessage(msg: Record<string, unknown>) {
        posted.push(msg)
        if (msg.command === 'hello') {
          onMessageHandler?.({
            protocolVersion: 2,
            requestId: msg.requestId,
            messageType: 'hello_result',
            payload: { ok: true, sessionNonce: 'nonce-abc-123' },
          })
        } else if (msg.command === 'telemetry_append_batch') {
          onMessageHandler?.({
            protocolVersion: 2,
            requestId: msg.requestId,
            messageType: 'telemetry_append_batch_result',
            payload: { ok: true, acceptedEventIds: ['ev-1'] },
          })
        }
      },
    }

    const mockRuntime = {
      lastError: undefined,
      connectNative: () => mockPort,
      getManifest: () => ({ version: '2.0.1' }),
    } as unknown as typeof chrome.runtime

    await bridgeRequest('hello', mockRuntime)
    const reply = await bridgeRequest('telemetry_append_batch', mockRuntime, {
      protocolVersion: 1,
      events: [{ eventId: 'ev-1' }],
    })

    expect(reply).toMatchObject({ ok: true, acceptedEventIds: ['ev-1'] })
    expect(posted.length).toBe(2)

    const appendEnvelope = posted[1]
    expect(appendEnvelope.protocolVersion).toBe(2)
    expect(appendEnvelope.command).toBe('telemetry_append_batch')
    expect(appendEnvelope.messageType).toBe('telemetry_append_batch')
    expect(typeof appendEnvelope.requestId).toBe('string')
    expect(typeof appendEnvelope.timestamp).toBe('string')
    expect(appendEnvelope.payload).toMatchObject({
      extensionVersion: '2.0.1',
      sessionNonce: 'nonce-abc-123',
      events: [{ eventId: 'ev-1' }],
    })

    // Disconnect cleanly so singleton port resets for other tests
    onDisconnectHandler?.()
  })

  it('T10-038/T10-039: HTTP 429 schedules TELEMETRY_RETRY_ALARM and respects backoff deadline', async () => {
    const alarmCreate = vi.fn()
    const origChrome = (globalThis as { chrome?: unknown }).chrome
    ;(globalThis as { chrome?: unknown }).chrome = {
      alarms: { create: alarmCreate },
    }
    try {
      const store = createFakeStore([makeEvent('ev-429-1', 1)])

      let fetchCalls = 0
      const nowMs = Date.parse('2026-04-12T04:30:00Z')
      const scheduler = new TelemetrySyncScheduler({
        store,
        now: () => nowMs,
        random: () => 0.5,
        policy: {
          enabled: true,
          endpointUrl: 'http://127.0.0.1:8790/api/v1/telemetry/events/batch',
          maxBatchEvents: 50,
          enableCompression: false,
        },
        fetchImpl: (async () => {
          fetchCalls += 1
          return new Response('rate_limited', { status: 429, headers: { 'Retry-After': '120' } })
        }) as typeof fetch,
      })

      const res1 = await scheduler.runCoordinatedSync('manual')
      expect(res1.status).toBe('failed')
      expect(res1.error).toBe('HTTP_429')
      expect(res1.retryAfterMs).toBe(120_000)
      expect(fetchCalls).toBe(1)
      expect(alarmCreate).toHaveBeenCalledWith(TELEMETRY_RETRY_ALARM, { when: nowMs + 120_000 })

      // Non-manual retry before backoff deadline must NOT send HTTP request
      const res2 = await scheduler.runCoordinatedSync('retry')
      expect(res2.status).toBe('skipped_window')
      expect(fetchCalls).toBe(1)
    } finally {
      ;(globalThis as { chrome?: unknown }).chrome = origChrome
    }
  })

  it('T10-035/T10-037: preserves HTTP 413 adaptive batch cap across updatePolicy and skips upload when disabled', async () => {
    const store = createFakeStore([
      makeEvent('ev-413-0', 1),
      makeEvent('ev-413-1', 2),
      makeEvent('ev-413-2', 3),
      makeEvent('ev-413-3', 4),
    ])

    const scheduler = new TelemetrySyncScheduler({
      store,
      now: () => Date.parse('2026-04-12T04:30:00Z'),
      policy: {
        enabled: true,
        endpointUrl: 'http://127.0.0.1:8790/api/v1/telemetry/events/batch',
        maxBatchEvents: 100,
        enableCompression: false,
      },
      fetchImpl: (async () => new Response('too_large', { status: 413 })) as typeof fetch,
    })

    const res413 = await scheduler.runCoordinatedSync('manual')
    expect(res413.status).toBe('failed')
    expect(res413.error).toBe('HTTP_413')
    expect(scheduler.getPolicy().maxBatchEvents).toBe(50)

    // Ordinary policy update with larger batch size must NOT reset the 413 adaptive cap
    scheduler.updatePolicy({ maxBatchEvents: 500 })
    expect(scheduler.getPolicy().maxBatchEvents).toBe(50)

    // Disabling sync stops uploads immediately
    scheduler.updatePolicy({ enabled: false })
    const resDisabled = await scheduler.runCoordinatedSync('scheduled')
    expect(resDisabled.status).toBe('skipped_window')
  })
})

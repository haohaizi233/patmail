import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  TelemetryClient,
  TelemetryOutboxStore,
  TelemetrySyncScheduler,
  clearActiveRunContextsForTests,
  createRunContext,
  getActiveRunContext,
  loadTelemetryConfig,
  loadTelemetryCredential,
  parseRetryAfterMs,
  popActiveRunContext,
  pushActiveRunContext,
  resetTelemetryConfigMemoryForTests,
  saveTelemetryConfig,
  saveTelemetryCredential,
} from '../../../src/telemetry'

describe('Phase 9 telemetry regressions', () => {
  beforeEach(() => {
    clearActiveRunContextsForTests()
    resetTelemetryConfigMemoryForTests()
  })

  it('P9-006/007: isolates concurrent RunContext stacks per workflowId without cross-contamination', () => {
    const hague = createRunContext({ workflowId: 'hague' })
    const billing = createRunContext({ workflowId: 'billing' })
    pushActiveRunContext(hague)
    pushActiveRunContext(billing)

    expect(getActiveRunContext('hague')?.runId).toBe(hague.runId)
    expect(getActiveRunContext('billing')?.runId).toBe(billing.runId)
    expect(hague.runId).not.toBe(billing.runId)

    popActiveRunContext('hague', hague.runId)
    expect(getActiveRunContext('hague')).toBeUndefined()
    expect(getActiveRunContext('billing')?.runId).toBe(billing.runId)
  })

  it('P9-018/019: enforces strictly bounded queue and marks dataGapDetected on overflow', async () => {
    const store = new TelemetryOutboxStore({ dbName: `p9-bound-${Date.now()}-${Math.random()}` })
    const client = new TelemetryClient({ store, maxQueueSize: 5 })
    for (let i = 0; i < 20; i += 1) {
      client.emit({
        eventType: 'workflow.started',
        eventClass: 'audit',
        severity: 'info',
        source: 'extension',
      })
    }
    await client.flush()
    const health = await client.getHealth()
    // At most 1 item shifted synchronously into drainQueue() + maxQueueSize (5) buffered in pendingQueue.
    expect(health.pendingCount).toBeLessThanOrEqual(6)
    expect(health.dataGapDetected).toBe(true)
    expect(health.dataGapReason).toBe('queue_overflow')
  })

  it('P9-022/023: persists nextRetryAtMs on 429 and parses HTTP-date Retry-After headers', async () => {
    const now = Date.UTC(2026, 11, 24, 4, 30, 0) // 12:30 Asia/Shanghai
    const parsedSeconds = parseRetryAfterMs('120', now, 1_800_000)
    expect(parsedSeconds).toBe(120_000)
    const futureDate = new Date(now + 90_000).toUTCString()
    const parsedDate = parseRetryAfterMs(futureDate, now, 1_800_000)
    expect(parsedDate).toBeGreaterThanOrEqual(89_000)
    expect(parsedDate).toBeLessThanOrEqual(91_000)

    const store = new TelemetryOutboxStore({ dbName: `p9-429-${Date.now()}-${Math.random()}` })
    await store.appendEvent({
      eventType: 'workflow.completed',
      eventClass: 'audit',
      severity: 'info',
      source: 'extension',
    })
    const fetchMock = vi.fn().mockResolvedValue(
      new Response('', { status: 429, headers: { 'Retry-After': '60' } })
    )
    const scheduler = new TelemetrySyncScheduler({
      store,
      policy: { enabled: true, endpointUrl: 'https://obs.example.com/api/v1/telemetry/events/batch', jitterMinutes: 0 },
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => now,
    })
    const first = await scheduler.runSync('scheduled')
    expect(first.status).toBe('failed')
    expect(first.error).toBe('HTTP_429')
    const state = await store.getSyncState()
    expect(state.nextRetryAtMs).toBe(now + 60_000)

    // Subsequent scheduled run before nextRetryAtMs must NOT hit the network
    const second = await scheduler.runSync('scheduled')
    expect(second.status).toBe('skipped_window')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('P9-026: clears stored credential and resets enrollment when server origin changes', async () => {
    await saveTelemetryConfig({
      serverBaseUrl: 'https://server-a.example.com',
      enrollmentStatus: 'enrolled',
      organizationId: 'org-a',
    })
    await saveTelemetryCredential('cred-' + 'secret-a')
    expect(await loadTelemetryCredential()).toBe('cred-' + 'secret-a')

    await saveTelemetryConfig({ serverBaseUrl: 'https://server-b.example.com' })
    const cfg = await loadTelemetryConfig()
    expect(cfg.serverBaseUrl).toBe('https://server-b.example.com')
    expect(cfg.enrollmentStatus).toBe('unenrolled')
    expect(cfg.organizationId).toBeUndefined()
    expect(await loadTelemetryCredential()).toBeNull()
  })
})

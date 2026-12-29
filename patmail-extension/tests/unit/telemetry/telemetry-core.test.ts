import { IDBFactory } from 'fake-indexeddb'
import { describe, expect, it, vi } from 'vitest'
import {
  TelemetryClient,
  TelemetryNativeMirror,
  TelemetryOutboxStore,
  TelemetrySyncScheduler,
  buildErrorFingerprint,
  classifyTelemetryError,
  computeBackoffDelayMs,
  detectContainsSensitiveContent,
  isWithinSyncWindow,
  listWorkflowTelemetryCoverage,
  sanitizeTelemetryEvent,
  sanitizeTelemetryString,
  withSpanTelemetry,
  withWorkflowTelemetry,
  type TelemetryBatchResponse,
} from '../../../src/telemetry'

function createStore(nowFn = () => Date.now()) {
  const idb = new IDBFactory()
  const store = new TelemetryOutboxStore({
    indexedDB: idb,
    dbName: `patmail-telemetry-test-${Math.random().toString(36).slice(2)}`,
    now: nowFn,
    release: { extensionVersion: '2.0.0', compatibilityTarget: 'chrome108' },
  })
  return { idb, store }
}

describe('Telemetry sanitization & redaction', () => {
  it('strips secrets, tokens, emails, absolute paths, and disallowed attribute keys', () => {
    const fakeBearer = ['Bea', 'rer ', 'sk-', '1234567890abcdef'].join('')
    const fakeJwt = ['eyJ', 'hbGciOiJIUzI1NiJ9', '.', 'abcdef123456', '.', 'signature1234'].join('')
    const raw = sanitizeTelemetryString(
      `Authorization: ${fakeBearer} token=mysecret123 user@example.com C:\\Users\\Alice\\secret.docx https://example.com/api?sid=secret`
    )
    expect(raw).not.toContain('1234567890abcdef')
    expect(raw).not.toContain('mysecret123')
    expect(raw).not.toContain('user@example.com')
    expect(raw).not.toContain('C:\\Users\\Alice\\secret.docx')
    expect(raw).not.toContain('sid=secret')
    expect(detectContainsSensitiveContent(`Bea${'rer '} ${fakeJwt}`)).toBe(true)

    const event = sanitizeTelemetryEvent({
      schemaVersion: 1,
      eventId: 'ev-1',
      installationId: 'inst-1',
      sequence: 1,
      occurredAt: new Date().toISOString(),
      eventType: 'api.request.failed',
      severity: 'error',
      source: 'extension',
      release: { extensionVersion: '2.0.0' },
      attributes: {
        module: 'easy-bridge',
        httpStatus: 500,
        cookie: 'SESSION=abc',
        mailBody: 'confidential',
        patentTitle: 'secret patent',
        apiKey: 'sk-1234567890abcdef',
      },
    })
    expect(event.attributes).toEqual({ module: 'easy-bridge', httpStatus: 500 })
  })

  it('does not flag UUID runtime IDs as Chinese mobile numbers while still redacting real phones', () => {
    expect(detectContainsSensitiveContent('run_00000000-0000-4000-8000-a13812345678')).toBe(false)
    expect(detectContainsSensitiveContent('run_00000000-0000-4000-8000-13812345678f')).toBe(false)
    expect(detectContainsSensitiveContent('run_00000000-0000-4000-8000-138123456789')).toBe(false)

    expect(detectContainsSensitiveContent('联系人张三13800138000')).toBe(true)
    expect(detectContainsSensitiveContent('phone=13912345678')).toBe(true)
    expect(sanitizeTelemetryString('手机：18371011021')).toBe('手机:[REDACTED]')
  })

  it('produces deterministic PII-free error fingerprints', () => {
    const a = buildErrorFingerprint({
      workflowId: 'feeReduce',
      errorCategory: 'WAL_PENDING',
      errorCode: 'WAL_PENDING',
      componentId: 'workflow-write',
      stackSignature: 'runLocked > submit',
    })
    const b = buildErrorFingerprint({
      workflowId: 'feeReduce',
      errorCategory: 'WAL_PENDING',
      errorCode: 'WAL_PENDING',
      componentId: 'workflow-write',
      stackSignature: 'runLocked > submit',
    })
    const c = buildErrorFingerprint({
      workflowId: 'pctNotice',
      errorCategory: 'TIMEOUT',
      errorCode: 'TIMEOUT',
      componentId: 'bridge',
    })
    expect(a).toBe(b)
    expect(a).not.toBe(c)
    expect(a.startsWith('err_')).toBe(true)
  })

  it('classifies errors accurately including cancellation and WAL pending', () => {
    expect(classifyTelemetryError(new Error('用户已取消操作')).errorCategory).toBe('USER_CANCELLED')
    expect(classifyTelemetryError(new Error('上次工作流写入结果未确认，已拦截重复执行')).errorCategory).toBe('WAL_PENDING')
    expect(classifyTelemetryError(new Error('HTTP 429 rate limit exceeded')).errorCategory).toBe('RATE_LIMITED')
    expect(classifyTelemetryError(new Error('会话已变化，请重新登录')).errorCategory).toBe('SESSION_CHANGED')
    expect(classifyTelemetryError(new Error('request timed out')).errorCategory).toBe('TIMEOUT')
  })
})

describe('TelemetryOutboxStore & TelemetryClient offline persistence', () => {
  it('allocates atomic monotonic sequences and preserves wrapper return/error semantics', async () => {
    const { store } = createStore()
    const client = new TelemetryClient({ store, source: 'extension' })

    const value = await withWorkflowTelemetry(client, { workflowId: 'billing', categoryId: 'finance-billing' }, async run => {
      const inner = await withSpanTelemetry(
        client,
        { traceId: run.traceId, workflowId: 'billing', runId: run.runId, stepId: 'export-xlsx' },
        () => Promise.resolve(42)
      )
      return inner * 2
    })
    expect(value).toBe(84)

    await expect(
      withWorkflowTelemetry(client, { workflowId: 'feeReduce' }, () => Promise.reject(new Error('写开关已关闭')))
    ).rejects.toThrow('写开关已关闭')

    await client.flush()
    const events = await store.listPendingEvents(50)
    const seqs = events.map(e => e.sequence)
    expect(seqs).toEqual([1, 2, 3, 4, 5, 6])
    expect(events.every((e, i) => i === 0 || e.sequence > events[i - 1].sequence)).toBe(true)

    const counts = await store.getCounts()
    expect(counts.pendingCount).toBe(6)
    expect(counts.acknowledgedCount).toBe(0)
    expect(counts.oldestPendingAtMs).toBeTypeOf('number')
  })

  it('recovers expired in_flight leases after restart and never deletes unacknowledged events during prune', async () => {
    let nowMs = 1_700_000_000_000
    const { store } = createStore(() => nowMs)
    await store.appendEvent({
      eventType: 'workflow.started',
      severity: 'info',
      source: 'extension',
      workflow: { workflowId: 'hague', runId: 'r1' },
      outcome: { status: 'started' },
    })

    const claimed = await store.claimPendingBatch({ maxEvents: 10, maxBytes: 64 * 1024, leaseMs: 10_000, nowMs })
    expect(claimed?.events).toHaveLength(1)
    expect((await store.getCounts()).inFlightCount).toBe(1)

    // Pruning before acknowledgement must NOT remove pending or in_flight events
    expect(await store.pruneAcknowledged(0, nowMs + 999_999)).toBe(0)
    expect((await store.getCounts()).inFlightCount).toBe(1)

    // Advance past lease expiry -> recovered to pending
    nowMs += 15_000
    expect(await store.recoverExpiredLeases(nowMs)).toBe(1)
    expect((await store.getCounts()).pendingCount).toBe(1)
  })
})

describe('TelemetrySyncScheduler incremental sync & retry semantics', () => {
  it('evaluates Asia/Shanghai lunch window and backoff delays', () => {
    const policy = {
      enabled: true,
      endpointUrl: 'https://telemetry.example.com/api/v1/telemetry/events/batch',
      timezone: 'Asia/Shanghai',
      windowStart: '12:00',
      windowEnd: '14:00',
      maxBatchEvents: 200,
      maxBatchBytes: 256 * 1024,
      maxConcurrentUploads: 1,
      jitterMinutes: 90,
      retryPolicy: { baseDelayMs: 30_000, maxDelayMs: 3_600_000, maxAttempts: 6, jitterRatio: 0 },
      syncOnManualRequest: true,
      catchUpMissedWindow: true,
      enableCompression: false,
      ackRetentionMs: 7 * 86_400_000,
      maxEventsSoftLimit: 10_000,
    }
    // 2026-12-24 04:30 UTC == 12:30 Asia/Shanghai
    const inside = Date.parse('2026-12-24T04:30:00Z')
    expect(isWithinSyncWindow(inside, policy).inWindow).toBe(true)
    // 2026-12-24 02:00 UTC == 10:00 Asia/Shanghai
    const before = Date.parse('2026-12-24T02:00:00Z')
    expect(isWithinSyncWindow(before, policy).inWindow).toBe(false)
    expect(isWithinSyncWindow(before, policy).afterWindow).toBe(false)
    // 2026-12-24 07:00 UTC == 15:00 Asia/Shanghai
    const after = Date.parse('2026-12-24T07:00:00Z')
    expect(isWithinSyncWindow(after, policy).afterWindow).toBe(true)

    expect(computeBackoffDelayMs(1, policy.retryPolicy, 0.5)).toBe(30_000)
    expect(computeBackoffDelayMs(3, policy.retryPolicy, 0.5)).toBe(120_000)
  })

  it('handles lost receipt retry, partial rejection quarantine, and offline fallback', async () => {
    const { store } = createStore()
    const ev1 = await store.appendEvent({
      eventType: 'workflow.started',
      severity: 'info',
      source: 'extension',
      workflow: { workflowId: 'billing', runId: 'run-sync-1' },
    })
    const ev2 = await store.appendEvent({
      eventType: 'workflow.failed',
      severity: 'error',
      source: 'extension',
      workflow: { workflowId: 'billing', runId: 'run-sync-1' },
    })
    expect(ev1 && ev2).toBeTruthy()

    const fetchMock = vi
      .fn<typeof fetch>()
      // 1st attempt: network failure / lost receipt
      .mockRejectedValueOnce(new Error('network down'))
      // 2nd attempt: 1 accepted/duplicate, 1 permanently rejected
      .mockImplementationOnce((_url, init) => {
        const rawBody = typeof init?.body === 'string' ? init.body : '{}'
        const body = JSON.parse(rawBody) as { batchId: string }
        const reply: TelemetryBatchResponse = {
          protocolVersion: 1,
          batchId: body.batchId,
          acceptedEventIds: [],
          duplicateEventIds: [ev1!.eventId],
          rejectedEvents: [{ eventId: ev2!.eventId, reason: 'schema_invalid', errorCode: 'SCHEMA', permanent: true }],
          serverTime: new Date().toISOString(),
        }
        return Promise.resolve(new Response(JSON.stringify(reply), { status: 200 }))
      })

    const scheduler = new TelemetrySyncScheduler({
      store,
      fetchImpl: fetchMock,
      policy: {
        endpointUrl: 'https://telemetry.example.com/api/v1/telemetry/events/batch',
        enableCompression: false,
      },
    })

    const first = await scheduler.runSync('manual')
    expect(first.status).toBe('offline')
    expect((await store.getCounts()).pendingCount).toBe(2)

    const second = await scheduler.runSync('manual')
    expect(second.status).toBe('synced')
    expect(second.duplicateCount).toBe(1)
    expect(second.rejectedCount).toBe(1)

    const finalCounts = await store.getCounts()
    expect(finalCounts.pendingCount).toBe(0)
    expect(finalCounts.acknowledgedCount).toBe(1)
    expect(finalCounts.quarantinedCount).toBe(1)
  })

  it('pauses on HTTP 401 without dropping queued events', async () => {
    const { store } = createStore()
    await store.appendEvent({ eventType: 'workflow.started', severity: 'info', source: 'extension' })
    const scheduler = new TelemetrySyncScheduler({
      store,
      fetchImpl: () => Promise.resolve(new Response('unauthorized', { status: 401 })),
      policy: { endpointUrl: 'https://telemetry.example.com/api/v1/telemetry/events/batch', enableCompression: false },
    })
    const res = await scheduler.runSync('manual')
    expect(res.status).toBe('paused_auth')
    expect((await store.getCounts()).pendingCount).toBe(1)
    expect((await store.getSyncState()).authPaused).toBe(true)
  })

  it('degrades gracefully when desktop native mirror is unavailable', async () => {
    const { store } = createStore()
    await store.appendEvent({ eventType: 'workflow.started', severity: 'info', source: 'extension' })
    const mirror = new TelemetryNativeMirror({
      store,
      sendCommand: () => Promise.reject(new Error('Desktop bridge disconnected')),
    })
    const res = await mirror.mirrorPending()
    expect(res.degraded).toBe(true)
    expect(res.mirrored).toBe(0)
  })

  it('covers every workflow in the live registry', () => {
    const specs = listWorkflowTelemetryCoverage()
    expect(specs.length).toBeGreaterThanOrEqual(20)
    for (const spec of specs) {
      expect(spec.workflowId.length).toBeGreaterThan(0)
      expect(spec.businessUnit.length).toBeGreaterThan(0)
      expect(spec.businessUnitLabel.length).toBeGreaterThan(0)
    }
  })
})

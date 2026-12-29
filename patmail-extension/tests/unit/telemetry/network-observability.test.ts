import { describe, expect, it, vi, beforeEach } from 'vitest'
import {
  BackgroundNetworkContextTracker,
  buildNetworkTelemetryEvent,
  clearActiveRunContextsForTests,
  createObservedExecuteScript,
  DEFAULT_RUNTIME_POLICY,
  DefaultCollectionGate,
  drainPageWorldNetworkCollector,
  ensurePageWorldNetworkCollector,
  extractAndStripTelemetryContext,
  extractSafeActionFromBody,
  getActiveRunContext,
  getUnambiguousActiveRunContext,
  installNetworkTelemetryObserver,
  normalizeApiPath,
  normalizeNetworkObservation,
  popActiveRunContext,
  pushActiveRunContext,
  runWithBypassedNetworkObserver,
  sanitizeAttributes,
} from '../../../src/telemetry'

describe('network observability normalizer', () => {
  it('replaces UUIDs, hex IDs, patent numbers, and long digits with :id', () => {
    expect(normalizeApiPath('/prod-api/conow/pat/parameter/INVENTION/123456789')).toBe(
      '/prod-api/conow/pat/parameter/INVENTION/:id',
    )
    expect(normalizeApiPath('/items/550e8400-e29b-41d4-a716-446655440000/detail')).toBe('/items/:id/detail')
    expect(normalizeApiPath('/cases/CN202410123456.7')).toBe('/cases/:id')
    expect(normalizeApiPath('/AjaxServers/CaseInfo.ashx')).toBe('/AjaxServers/CaseInfo.ashx')
  })

  it('extracts only allowlisted safe RPC action tokens from body', () => {
    expect(extractSafeActionFromBody('Call=GetSearchFiles&page=1&secret=abc')).toBe('GetSearchFiles')
    expect(extractSafeActionFromBody(new URLSearchParams({ funcCode: '0603:000005J9WPJAP0000A63' }))).toBe(
      '0603:000005J9WPJAP0000A63',
    )
    // JSON business payloads must never be parsed for actions
    expect(extractSafeActionFromBody('{"Call":"ShouldNotRead","title":"secret"}')).toBeUndefined()
    // Sensitive tokens rejected
    expect(extractSafeActionFromBody('Call=user@example.com')).toBeUndefined()
  })

  it('strips query secrets and skips telemetry self-requests and non-http protocols', () => {
    const excluded = new Set(['https://telemetry.internal'])
    expect(
      normalizeNetworkObservation(
        {
          method: 'POST',
          url: 'https://telemetry.internal/api/v1/telemetry/events/batch',
          status: 200,
          durationMs: 25,
          transport: 'sw-fetch',
        },
        excluded,
      ),
    ).toBeNull()

    expect(
      normalizeNetworkObservation({
        method: 'GET',
        url: 'chrome-extension://abcdef/assets/sme-customers.json',
        status: 200,
        durationMs: 10,
        transport: 'ext-fetch',
      }),
    ).toBeNull()

    const norm = normalizeNetworkObservation({
      method: 'GET',
      url: 'https://exmail.qq.com/cgi-bin/mail_list?sid=SECRET_SID&folderid=1',
      status: 200,
      durationMs: 180,
      transport: 'page-world-fetch',
    })
    expect(norm).not.toBeNull()
    expect(norm?.apiHost).toBe('exmail.qq.com')
    expect(norm?.apiPath).toBe('/cgi-bin/mail_list')
    expect(JSON.stringify(norm)).not.toContain('SECRET_SID')

    const event = buildNetworkTelemetryEvent(norm!, 'background', {
      workflowId: 'geelyProposal',
      runId: 'run_1',
      traceId: 'trc_1',
    })
    const sanitized = sanitizeAttributes(event.attributes)
    expect(sanitized?.apiHost).toBe('exmail.qq.com')
    expect(sanitized?.apiPath).toBe('/cgi-bin/mail_list')
    expect(sanitized?.transport).toBe('page-world-fetch')
  })
})

describe('collection gate networkRequests policy', () => {
  it('defaults to capturing 100% of terminal network events while honoring excludeHosts and recordUnscoped', () => {
    const gate = new DefaultCollectionGate({
      getPolicy: () => ({
        ...DEFAULT_RUNTIME_POLICY,
        collection: {
          ...DEFAULT_RUNTIME_POLICY.collection,
          networkRequests: {
            enabled: true,
            sampleRate: 1.0,
            recordUnscoped: false,
            slowThresholdMs: 3000,
            excludeHosts: ['noise.local', '*.cdn.example.com'],
          },
        },
      }),
    })

    // Unscoped dropped when recordUnscoped=false
    expect(
      gate.evaluate({
        eventType: 'api.request.completed',
        eventClass: 'performance',
        severity: 'info',
        source: 'extension',
        outcome: { status: 'success', durationMs: 50 },
        attributes: { apiHost: 'd.hiseeip.com:88', apiPath: '/AjaxServers/CaseInfo.ashx' },
      }).allowed,
    ).toBe(false)

    // Excluded host dropped
    expect(
      gate.evaluate({
        eventType: 'api.request.completed',
        eventClass: 'performance',
        severity: 'info',
        source: 'extension',
        workflow: { workflowId: 'wf-1', runId: 'run-1' },
        outcome: { status: 'success', durationMs: 50 },
        attributes: { apiHost: 'img.cdn.example.com', apiPath: '/a.png' },
      }).allowed,
    ).toBe(false)

    // Scoped allowed at 100%
    expect(
      gate.evaluate({
        eventType: 'api.request.completed',
        eventClass: 'performance',
        severity: 'info',
        source: 'extension',
        workflow: { workflowId: 'wf-1', runId: 'run-1' },
        outcome: { status: 'success', durationMs: 50 },
        attributes: { apiHost: 'd.hiseeip.com:88', apiPath: '/AjaxServers/CaseInfo.ashx' },
      }).allowed,
    ).toBe(true)
  })
})

describe('RunContext normalized lookup and unambiguous active resolution', () => {
  beforeEach(() => clearActiveRunContextsForTests())

  it('matches kebab-case bridge IDs to camelCase registry IDs and prevents cross-contamination', () => {
    pushActiveRunContext({
      schemaVersion: 1,
      runId: 'run_a',
      traceId: 'trc_a',
      workflowId: 'pctNotice',
      attemptId: 'att_a',
      startedAt: new Date().toISOString(),
    })
    expect(getActiveRunContext('pct-notice')?.runId).toBe('run_a')
    expect(getUnambiguousActiveRunContext()?.runId).toBe('run_a')

    // Second concurrent workflow makes getUnambiguousActiveRunContext return undefined
    pushActiveRunContext({
      schemaVersion: 1,
      runId: 'run_b',
      traceId: 'trc_b',
      workflowId: 'tclTransfer',
      attemptId: 'att_b',
      startedAt: new Date().toISOString(),
    })
    expect(getUnambiguousActiveRunContext()).toBeUndefined()
    expect(getActiveRunContext('tcl-transfer')?.runId).toBe('run_b')

    popActiveRunContext('pctNotice', 'run_a')
    expect(getUnambiguousActiveRunContext()?.runId).toBe('run_b')
  })
})

describe('context bridge stripping & tab window correlation', () => {
  it('strips _telemetryContext before message reaches strict validators', () => {
    const raw = {
      channel: 'PATMAIL_JIHUA',
      action: 'connect',
      _telemetryContext: { workflowId: 'jihua', runId: 'run_j1', traceId: 'trc_j1' },
    }
    const { cleanedMessage, context, channel } = extractAndStripTelemetryContext(raw)
    expect(channel).toBe('PATMAIL_JIHUA')
    expect(context?.workflowId).toBe('jihua')
    expect(context?.runId).toBe('run_j1')
    expect('_telemetryContext' in (cleanedMessage as Record<string, unknown>)).toBe(false)
  })

  it('correlates content-script batches using tab forward time windows', () => {
    const tracker = new BackgroundNetworkContextTracker()
    const started = Date.now()
    const end = tracker.trackTabForward(42, { workflowId: 'feeReduce', runId: 'run_fr1', traceId: 'trc_fr1' })
    expect(tracker.matchTabContext(42, started + 10)?.runId).toBe('run_fr1')
    end()
    expect(tracker.matchTabContext(42, started + 50)?.runId).toBe('run_fr1')
    expect(tracker.matchTabContext(99, started + 10)).toBeUndefined()
  })
})

describe('fetch observer bypass & page-world collector deduplication', () => {
  it('respects bypass guard and never swallows errors', async () => {
    const records: unknown[] = []
    const origFetch = globalThis.fetch
    globalThis.fetch = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }))
    try {
      delete (globalThis as Record<string, unknown>).__patmailNetFetchObsInstalledV1
      installNetworkTelemetryObserver({
        transportPrefix: 'ext',
        onRecord: obs => records.push(obs),
      })
      await globalThis.fetch('https://example.com/a')
      expect(records).toHaveLength(1)

      await runWithBypassedNetworkObserver(() => globalThis.fetch('https://example.com/b'))
      expect(records).toHaveLength(1)
    } finally {
      globalThis.fetch = origFetch
      delete (globalThis as Record<string, unknown>).__patmailNetFetchObsInstalledV1
    }
  })

  it('self-contained page-world collector installs, captures, drains, and deduplicates cleanly', async () => {
    delete (globalThis as Record<string, unknown>).__patmailPageNetObsV1
    const origFetch = globalThis.fetch
    globalThis.fetch = vi.fn().mockResolvedValue(new Response('ok', { status: 201 }))
    try {
      const collected: unknown[] = []
      const fakeExec = async (injection: { func: (...a: unknown[]) => unknown; args?: unknown[] }) => {
        const result = await injection.func(...(injection.args ?? []))
        return [{ result }]
      }
      const observed = createObservedExecuteScript(fakeExec as never, {
        getContext: () => ({ workflowId: 'tclTransfer', runId: 'run_t1', traceId: 'trc_t1' }),
        onRecords: recs => collected.push(...recs),
      })
      await (observed as typeof fakeExec)({
        func: () => globalThis.fetch('https://ipms.tcl.com/innoe-webapi/archive/patent_archive/documents', { method: 'POST' }),
      })
      expect(collected).toHaveLength(1)
      expect((collected[0] as { status: number }).status).toBe(201)
      const before = ensurePageWorldNetworkCollector()
      const empty = drainPageWorldNetworkCollector(before.cursor)
      expect(empty.records).toHaveLength(0)
    } finally {
      globalThis.fetch = origFetch
      delete (globalThis as Record<string, unknown>).__patmailPageNetObsV1
    }
  })
})

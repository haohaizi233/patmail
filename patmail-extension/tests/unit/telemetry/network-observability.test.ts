import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import {
  BackgroundNetworkContextTracker,
  buildNetworkTelemetryEvent,
  captureNetworkObservationSnapshot,
  clearActiveRunContextsForTests,
  createExcludedTelemetryOriginsTracker,
  createObservedExecuteScript,
  createSwObservedExecuteScript,
  DEFAULT_RUNTIME_POLICY,
  DefaultCollectionGate,
  deriveOpaqueBusinessItemId,
  drainPageWorldNetworkCollector,
  ensurePageWorldNetworkCollector,
  extractAndStripTelemetryContext,
  extractSafeActionFromBody,
  getActiveRunContext,
  getNetworkObserverStats,
  getUnambiguousActiveRunContext,
  installExtensionMessageContextBridge,
  installNetworkTelemetryObserver,
  installSwExecuteScriptObserver,
  matchesExcludedHost,
  normalizeApiPath,
  normalizeNetworkObservation,
  OPAQUE_BUSINESS_ITEM_ID_RE,
  popActiveRunContext,
  pushActiveRunContext,
  resetNetworkObserverStatsForTests,
  resolveCanonicalWorkflowId,
  runWithBypassedNetworkObserver,
  sanitizeAttributes,
  teardownPageWorldNetworkCollector,
  TelemetryClient,
  TelemetryOutboxStore,
} from '../../../src/telemetry'
import { createTelemetryWorkflowObserver } from '../../../src/telemetry/lifecycle/observer'
import { installContentNetworkRelay } from '../../../src/telemetry/network/fetch-observer-content'
import {
  TELEMETRY_CONFIG_STORAGE_KEY,
  TELEMETRY_POLICY_STORAGE_KEY,
  TELEMETRY_SCOPE_EPOCH_STORAGE_KEY,
} from '../../../src/telemetry/contracts/storage-keys'
import { bumpOrgSwitchEpoch } from '../../../src/telemetry/core/initiation-snapshot'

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

  it('P0-3: runWithBypassedNetworkObserver does not blind concurrent fetches during pending async promise', async () => {
    const records: unknown[] = []
    const origFetch = globalThis.fetch
    let releaseSlow!: () => void
    globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.includes('/slow-llm')) {
        return new Promise<Response>(res => {
          releaseSlow = () => res(new Response('ok', { status: 200 }))
        })
      }
      return Promise.resolve(new Response('ok', { status: 200 }))
    })
    try {
      delete (globalThis as Record<string, unknown>).__patmailNetFetchObsInstalledV1
      installNetworkTelemetryObserver({
        transportPrefix: 'ext',
        onRecord: obs => records.push(obs),
      })
      const llmPromise = runWithBypassedNetworkObserver(() => globalThis.fetch('https://llm.local/slow-llm'))
      // Concurrent business fetch invoked while LLM promise is still pending MUST be observed!
      await globalThis.fetch('https://biz.local/concurrent-api')
      releaseSlow()
      await llmPromise
      expect(records).toHaveLength(1)
      expect((records[0] as { url: string }).url).toBe('https://biz.local/concurrent-api')
    } finally {
      globalThis.fetch = origFetch
      delete (globalThis as Record<string, unknown>).__patmailNetFetchObsInstalledV1
    }
  })

  it('P0-4: content-script fetch observer yields during active page-world collector window to avoid double counting', async () => {
    const sent: Array<{ records: Array<{ url: string; transport: string }> }> = []
    const origFetch = globalThis.fetch
    const origChrome = (globalThis as Record<string, unknown>).chrome
    const g = globalThis as Record<string, unknown>
    globalThis.fetch = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }))
    g.chrome = {
      storage: {
        local: {
          get: (_keys: unknown, cb: (items: Record<string, unknown>) => void) => {
            cb({
              [TELEMETRY_CONFIG_STORAGE_KEY]: { enabled: true, collectionEnabled: true },
              [TELEMETRY_POLICY_STORAGE_KEY]: { collection: { enabled: true, networkRequests: { enabled: true } } },
              [TELEMETRY_SCOPE_EPOCH_STORAGE_KEY]: {
                scopeRef: 'sr_test_p04',
                enrollmentGeneration: 1,
                switching: false,
                actorEpoch: 1,
                policyReady: true,
                policyNetworkEnabled: true,
              },
            })
          },
        },
        onChanged: {
          addListener: () => undefined,
        },
      },
      runtime: {
        sendMessage: (msg: { records?: Array<{ url: string; transport: string }> }) => {
          if (msg.records) sent.push({ records: msg.records })
        },
        lastError: undefined,
      },
    }
    try {
      delete g.__patmailContentNetObsV1
      delete g.__patmailPageNetObsV1
      delete g.__patmailPageNetActiveTokens
      delete g.__patmailPageNetActiveCount
      delete g.__patmailPageNetActiveUntil
      vi.useFakeTimers()
      installContentNetworkRelay('patmail-telemetry')

      // Active page-world collector window: content observer must yield
      const before = ensurePageWorldNetworkCollector()
      await globalThis.fetch('https://easy.local/during-page-world')
      vi.advanceTimersByTime(200)
      expect(sent).toHaveLength(0)

      // Drain releases active window: content observer must resume
      drainPageWorldNetworkCollector(before.cursor, before.activeToken)
      await globalThis.fetch('https://easy.local/after-page-world')
      vi.advanceTimersByTime(200)
      expect(sent).toHaveLength(1)
      expect(sent[0].records[0].url).toBe('https://easy.local/after-page-world')
      expect(sent[0].records[0].transport).toBe('content-fetch')
    } finally {
      vi.useRealTimers()
      globalThis.fetch = origFetch
      g.chrome = origChrome
      delete g.__patmailContentNetObsV1
      delete g.__patmailPageNetObsV1
      delete g.__patmailPageNetActiveTokens
      delete g.__patmailPageNetActiveCount
      delete g.__patmailPageNetActiveUntil
    }
  })

  it('P1-2: extractAndStripTelemetryContext parses Workspace.forward inside patmail-call without mutating', () => {
    const raw = {
      channel: 'patmail-call',
      id: 'call_1',
      message: {
        type: 'WORKSPACE',
        payload: {
          action: 'forward',
          workflowId: 'fee-reduce',
          telemetryContext: {
            runId: 'run_fr_2',
            traceId: 'trc_fr_2',
            attemptId: 'att_fr_2',
            spanId: 'spn_parent_2',
          },
          message: { type: 'PING' },
        },
      },
    }
    const { cleanedMessage, context, channel } = extractAndStripTelemetryContext(raw)
    expect(channel).toBe('patmail-call')
    expect(cleanedMessage).toBe(raw)
    expect(context?.workflowId).toBe('fee-reduce')
    expect(context?.runId).toBe('run_fr_2')
    expect(context?.traceId).toBe('trc_fr_2')
    expect(context?.parentSpanId).toBe('spn_parent_2')
  })

  it('P1-4: normalizes CN app numbers and non-ASCII segments, and allows web /home/ /Users/ apiPath', () => {
    expect(normalizeApiPath('/cases/202310123456.7/files')).toBe('/cases/:id/files')
    expect(normalizeApiPath('/cases/202310123456X/detail')).toBe('/cases/:id/detail')
    expect(normalizeApiPath(`/files/${encodeURIComponent('中文专利说明书.pdf')}`)).toBe('/files/:file')
    expect(normalizeApiPath(`/cases/${encodeURIComponent('发明专利申请')}/detail`)).toBe('/cases/:segment/detail')

    const gate = new DefaultCollectionGate({ getPolicy: () => DEFAULT_RUNTIME_POLICY })
    expect(
      gate.evaluate({
        eventType: 'api.request.completed',
        eventClass: 'performance',
        severity: 'info',
        source: 'extension',
        outcome: { status: 'success', durationMs: 40 },
        attributes: { apiHost: 'app.example.com', apiPath: '/home/dashboard' },
      }).allowed,
    ).toBe(true)
    expect(
      gate.evaluate({
        eventType: 'api.request.completed',
        eventClass: 'performance',
        severity: 'info',
        source: 'extension',
        outcome: { status: 'success', durationMs: 40 },
        attributes: { apiHost: 'app.example.com', apiPath: '/Users/profile' },
      }).allowed,
    ).toBe(true)
    // Still blocks actual sensitive content in apiPath
    expect(
      gate.evaluate({
        eventType: 'api.request.completed',
        eventClass: 'performance',
        severity: 'info',
        source: 'extension',
        outcome: { status: 'success', durationMs: 40 },
        attributes: { apiHost: 'app.example.com', apiPath: '/cases/CN202410123456.7' },
      }).allowed,
    ).toBe(false)
    // Still blocks Unix local paths on non-apiPath attributes
    expect(
      gate.evaluate({
        eventType: 'api.request.completed',
        eventClass: 'performance',
        severity: 'info',
        source: 'extension',
        outcome: { status: 'success', durationMs: 40 },
        attributes: { apiHost: 'app.example.com', apiAction: '/Users/alice/secret.pdf' },
      }).allowed,
    ).toBe(false)
  })

  it('P1-1: TelemetryClient auto-attaches default actor snapshot to network events only when omitted', async () => {
    const persisted: Array<{ eventType: string; actor?: { sourceSystemId?: string; subjectRef?: string } }> = []
    const fakeStore = {
      isAvailable: true,
      getInstallationId: async () => 'inst_test',
      appendEventsBatch: async (events: Array<{ eventId?: string; eventType: string; actor?: { sourceSystemId?: string; subjectRef?: string } }>) => {
        persisted.push(...events)
        return events.map(e => ({ eventId: e.eventId ?? 'ev' }))
      },
      appendEvent: async (ev: { eventId?: string; eventType: string; actor?: { sourceSystemId?: string; subjectRef?: string } }) => {
        persisted.push(ev)
        return { eventId: ev.eventId ?? 'ev' }
      },
    }
    const client = new TelemetryClient({
      store: fakeStore as unknown as TelemetryOutboxStore,
      source: 'extension',
      getDefaultActor: () => ({
        sourceSystemId: 'large',
        subjectRef: 'subj_123',
        bindingVersion: 1,
        attributionState: 'pending_mapping',
      }),
    })
    client.emit({
      eventType: 'api.request.completed',
      eventClass: 'performance',
      severity: 'info',
      source: 'extension',
      outcome: { status: 'success', durationMs: 25 },
      attributes: { apiHost: 'example.com', apiPath: '/ping' },
    })
    client.emit({
      eventType: 'workflow.started',
      eventClass: 'audit',
      severity: 'info',
      source: 'extension',
      workflow: { workflowId: 'wf-1', runId: 'r-1' },
      outcome: { status: 'started' },
    })
    await client.flush()
    expect(persisted).toHaveLength(2)
    const netEv = persisted.find(e => e.eventType === 'api.request.completed')
    const wfEv = persisted.find(e => e.eventType === 'workflow.started')
    expect(netEv?.actor?.sourceSystemId).toBe('large')
    expect(netEv?.actor?.subjectRef).toBe('subj_123')
    expect(wfEv?.actor).toBeUndefined()
  })

  it('P0-1 & P0-2: zero bare chrome.scripting.executeScript calls exist outside sw-observer and content.js reinjection', () => {
    const srcRoot = resolve(import.meta.dirname, '../../../src')
    const offenders: string[] = []
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const full = resolve(dir, name)
        const st = statSync(full)
        if (st.isDirectory()) walk(full)
        else if (/\.(?:ts|vue)$/.test(name)) {
          const rel = full.slice(srcRoot.length + 1).replace(/\\/g, '/')
          if (rel === 'telemetry/network/sw-observer.ts') continue
          const text = readFileSync(full, 'utf8')
          const re = /chrome\.scripting\.executeScript\s*\(/g
          let match: RegExpExecArray | null
          while ((match = re.exec(text)) !== null) {
            const snippet = text.slice(match.index, match.index + 120)
            if (rel === 'background/index.ts' && snippet.includes("files:['content.js']")) continue
            offenders.push(`${rel}: ${snippet.replace(/\s+/g, ' ')}`)
          }
        }
      }
    }
    expect(existsSync(srcRoot)).toBe(true)
    walk(srcRoot)
    expect(offenders).toEqual([])
  })

  it('R2-3: normalizeApiPath collapses document filenames, dates, short numeric IDs, and embedded patent numbers', () => {
    expect(normalizeApiPath('/download/202310123456.7.pdf')).toBe('/download/:file')
    expect(normalizeApiPath('/files/P202412345HAGUE.docx')).toBe('/files/:file')
    expect(normalizeApiPath('/api/tasks/48291/items/391')).toBe('/api/tasks/:id/items/:id')
    expect(normalizeApiPath('/reports/2026-12-30/summary')).toBe('/reports/:id/summary')
    expect(normalizeApiPath('/cases/case_202310123456.7_v2/meta')).toBe('/cases/:id/meta')
    // Preserve server handler endpoints and short API versions
    expect(normalizeApiPath('/AjaxServers/CaseInfo.ashx')).toBe('/AjaxServers/CaseInfo.ashx')
    expect(normalizeApiPath('/api/v2/records')).toBe('/api/v2/records')
  })

  it('R2-4: token-scoped ensure/drain isolates concurrent windows and collects multi-frame records', async () => {
    const g = globalThis as Record<string, unknown>
    delete g.__patmailPageNetObsV1
    delete g.__patmailPageNetActiveTokens
    delete g.__patmailPageNetActiveCount
    delete g.__patmailPageNetActiveUntil
    const origFetch = globalThis.fetch
    globalThis.fetch = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }))
    try {
      const w1 = ensurePageWorldNetworkCollector()
      const w2 = ensurePageWorldNetworkCollector()
      expect(w1.activeToken).not.toBe(w2.activeToken)
      expect(g.__patmailPageNetActiveCount).toBe(2)

      // Draining w1 must keep w2 active!
      drainPageWorldNetworkCollector(w1.cursor, w1.activeToken)
      expect(g.__patmailPageNetActiveCount).toBe(1)

      // Draining w2 drops count to 0
      drainPageWorldNetworkCollector(w2.cursor, w2.activeToken)
      expect(g.__patmailPageNetActiveCount).toBe(0)

      // Multi-frame executeScript collector aggregation
      const collected: Array<{ url: string }> = []
      const fakeExec = async (injection: { func: (...a: unknown[]) => unknown; args?: unknown[] }) => {
        if (injection.func === ensurePageWorldNetworkCollector) {
          return [
            { result: { instanceId: 'frame_1', cursor: 1, activeToken: 't1' } },
            { result: { instanceId: 'frame_2', cursor: 5, activeToken: 't2' } },
          ]
        }
        if (injection.func === drainPageWorldNetworkCollector) {
          return [
            {
              result: {
                instanceId: 'frame_1',
                records: [
                  { seq: 1, startedAtMs: 1, durationMs: 10, method: 'GET', url: 'https://f1.local/old', status: 200, errorKind: null, transport: 'page-world-fetch' },
                  { seq: 2, startedAtMs: 2, durationMs: 12, method: 'GET', url: 'https://f1.local/new', status: 200, errorKind: null, transport: 'page-world-fetch' },
                ],
              },
            },
            {
              result: {
                instanceId: 'frame_2',
                records: [
                  { seq: 6, startedAtMs: 3, durationMs: 15, method: 'POST', url: 'https://f2.local/new', status: 201, errorKind: null, transport: 'page-world-xhr' },
                ],
              },
            },
          ]
        }
        return [{ result: 'ok' }]
      }
      const observed = createObservedExecuteScript(fakeExec as never, {
        getContext: () => ({ workflowId: 'feeReduce', runId: 'run_mf', traceId: 'trc_mf' }),
        onRecords: recs => collected.push(...(recs as Array<{ url: string }>)),
      })
      await (observed as typeof fakeExec)({ func: () => 'biz' })
      expect(collected.map(r => r.url)).toEqual(['https://f1.local/new', 'https://f2.local/new'])
    } finally {
      globalThis.fetch = origFetch
      delete g.__patmailPageNetObsV1
      delete g.__patmailPageNetActiveTokens
      delete g.__patmailPageNetActiveCount
      delete g.__patmailPageNetActiveUntil
    }
  })

  it('R2-1: resolveCanonicalWorkflowId falls back gracefully for unknown IDs', () => {
    expect(resolveCanonicalWorkflowId(undefined)).toBeUndefined()
    expect(resolveCanonicalWorkflowId('')).toBeUndefined()
    expect(resolveCanonicalWorkflowId('new-synthetic-workflow-99')).toBe('new-synthetic-workflow-99')
  })

  it('R3-1: installSwExecuteScriptObserver wraps bare executeScript without double-wrapping createSwObservedExecuteScript', async () => {
    const g = globalThis as Record<string, unknown>
    const origChrome = g.chrome
    const rawCalls: unknown[] = []
    const fakeRawExec = async (injection: { func: (...a: unknown[]) => unknown; args?: unknown[] }) => {
      rawCalls.push(injection.func?.name || 'anon')
      const result = await injection.func(...(injection.args ?? []))
      return [{ result }]
    }
    g.chrome = { scripting: { executeScript: fakeRawExec } }
    try {
      installSwExecuteScriptObserver()
      const wrappedGlobal = (g.chrome as { scripting: { executeScript: typeof fakeRawExec } }).scripting.executeScript
      expect(wrappedGlobal).not.toBe(fakeRawExec)
      // Calling install again is idempotent
      installSwExecuteScriptObserver()
      expect((g.chrome as { scripting: { executeScript: typeof fakeRawExec } }).scripting.executeScript).toBe(wrappedGlobal)

      // createSwObservedExecuteScript must call original rawExec directly (3 calls total: ensure, biz, drain — NOT 9!)
      rawCalls.length = 0
      const chExec = createSwObservedExecuteScript('PATMAIL_TEST_FUTURE_WF')
      await chExec({ target: { tabId: 1 }, func: () => 'ok' })
      expect(rawCalls).toEqual(['ensurePageWorldNetworkCollector', 'func', 'drainPageWorldNetworkCollector'])
    } finally {
      g.chrome = origChrome
    }
  })

  it('R3-2: BackgroundNetworkContextTracker supports forgetTab and getActiveOrRecentContext', () => {
    const tracker = new BackgroundNetworkContextTracker()
    const endCh = tracker.trackChannelMessage('PATMAIL_FUTURE', {
      workflowId: 'futureWf',
      runId: 'run_f1',
      traceId: 'trc_f1',
    })
    expect(tracker.getActiveOrRecentContext()?.runId).toBe('run_f1')
    endCh()
    // Still unambiguously resolvable within the 2s recent window
    expect(tracker.getActiveOrRecentContext()?.runId).toBe('run_f1')

    const endTab = tracker.trackTabForward(77, { workflowId: 'futureWf', runId: 'run_f1', traceId: 'trc_f1' })
    expect(tracker.matchTabContext(77)?.runId).toBe('run_f1')
    endTab()
    tracker.forgetTab(77)
    expect(tracker.matchTabContext(77)).toBeUndefined()
  })

  it('R3-3: disabling general collection.errors never drops api.request.failed or api.request.timeout', () => {
    const gate = new DefaultCollectionGate({
      getPolicy: () => ({
        ...DEFAULT_RUNTIME_POLICY,
        collection: {
          ...DEFAULT_RUNTIME_POLICY.collection,
          errors: false,
          networkRequests: {
            enabled: true,
            sampleRate: 1.0,
            recordUnscoped: true,
            slowThresholdMs: 3000,
            excludeHosts: [],
          },
        },
      }),
    })
    expect(
      gate.evaluate({
        eventType: 'api.request.failed',
        eventClass: 'diagnostic',
        severity: 'error',
        source: 'extension',
        outcome: { status: 'failed', durationMs: 120 },
        attributes: { apiHost: 'api.example.com', apiPath: '/submit' },
      }).allowed,
    ).toBe(true)
    expect(
      gate.evaluate({
        eventType: 'api.request.timeout',
        eventClass: 'diagnostic',
        severity: 'error',
        source: 'extension',
        outcome: { status: 'failed', durationMs: 30000 },
        attributes: { apiHost: 'api.example.com', apiPath: '/submit' },
      }).allowed,
    ).toBe(true)
  })

  it('final audit: rejects cache-buster timestamps as apiAction while preserving real actions', () => {
    const cacheBust = normalizeNetworkObservation({
      method: 'GET',
      url: 'https://assets.example.com/sme-customers.json?t=1735520000123',
      status: 200,
      durationMs: 25,
      transport: 'ext-fetch',
    })
    expect(cacheBust?.apiAction).toBeUndefined()

    const realRead = normalizeNetworkObservation({
      method: 'GET',
      url: 'https://exmail.qq.com/cgi-bin/readmail?sid=abc&t=readmail',
      status: 200,
      durationMs: 40,
      transport: 'page-world-fetch',
    })
    expect(realRead?.apiAction).toBe('readmail')

    const realSearch = normalizeNetworkObservation({
      method: 'GET',
      url: 'https://exmail.qq.com/cgi-bin/mail_list?sid=abc&s=search',
      status: 200,
      durationMs: 50,
      transport: 'page-world-fetch',
    })
    expect(realSearch?.apiAction).toBe('search')

    const realFlag = normalizeNetworkObservation({
      method: 'POST',
      url: 'https://11.139.66.114:8080/uploadHandler.ashx?flag=file',
      status: 200,
      durationMs: 60,
      transport: 'page-world-fetch',
    })
    expect(realFlag?.apiAction).toBe('file')
  })

  it('final audit: drainPageWorldNetworkCollector supports per-frame cursor and token maps', () => {
    const g = globalThis as Record<string, unknown>
    g.__patmailPageNetObsV1 = {
      instanceId: 'frame_2',
      seq: 5,
      records: [
        { seq: 2, startedAtMs: 1, durationMs: 5, method: 'GET', url: 'https://f2.local/old', status: 200, errorKind: null, transport: 'page-world-fetch' },
        { seq: 3, startedAtMs: 2, durationMs: 6, method: 'GET', url: 'https://f2.local/new', status: 200, errorKind: null, transport: 'page-world-fetch' },
      ],
    }
    g.__patmailPageNetActiveTokens = {
      tok_f1: Date.now() + 60_000,
      tok_f2: Date.now() + 60_000,
    }
    try {
      const res = drainPageWorldNetworkCollector(
        { frame_1: 10, frame_2: 2 },
        { frame_1: 'tok_f1', frame_2: 'tok_f2' },
      )
      expect(res.records.map(r => r.url)).toEqual(['https://f2.local/new'])
      expect((g.__patmailPageNetActiveTokens as Record<string, number>).tok_f2).toBeUndefined()
      expect((g.__patmailPageNetActiveTokens as Record<string, number>).tok_f1).toBeDefined()
      expect(g.__patmailPageNetActiveCount).toBe(1)
    } finally {
      delete g.__patmailPageNetObsV1
      delete g.__patmailPageNetActiveTokens
      delete g.__patmailPageNetActiveCount
      delete g.__patmailPageNetActiveUntil
    }
  })

  it('optimization: isEnabled fast-path skips page-world collector and fetch observer work while incrementing stats', async () => {
    resetNetworkObserverStatsForTests()
    const rawCalls: unknown[] = []
    const fakeExec = async (injection: { func: (...a: unknown[]) => unknown }) => {
      rawCalls.push(injection.func?.name || 'anon')
      return [{ result: 'biz-ok' }]
    }
    const observed = createObservedExecuteScript(fakeExec as never, {
      isEnabled: () => false,
      onRecords: () => {
        throw new Error('must not be called when disabled')
      },
    })
    await (observed as typeof fakeExec)({ func: () => 'biz' })
    expect(rawCalls).toHaveLength(1)
    expect(getNetworkObserverStats().skippedDisabled).toBeGreaterThanOrEqual(1)

    const origFetch = globalThis.fetch
    const emitted: unknown[] = []
    globalThis.fetch = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }))
    try {
      delete (globalThis as Record<string, unknown>).__patmailNetFetchObsInstalledV1
      installNetworkTelemetryObserver({
        transportPrefix: 'ext',
        isEnabled: () => false,
        onRecord: r => emitted.push(r),
      })
      await globalThis.fetch('https://example.com/should-skip')
      expect(emitted).toHaveLength(0)
      expect(getNetworkObserverStats().skippedDisabled).toBeGreaterThanOrEqual(2)
    } finally {
      globalThis.fetch = origFetch
      delete (globalThis as Record<string, unknown>).__patmailNetFetchObsInstalledV1
    }
  })

  it('optimization: createExcludedTelemetryOriginsTracker safely tracks and normalizes origins outside extension runtime', () => {
    const tracker = createExcludedTelemetryOriginsTracker()
    const origins = tracker.getOrigins()
    expect(origins instanceof Set).toBe(true)
    tracker.addOrigin('https://telemetry.example.com/api/v1/events')
    tracker.addOrigin('not-a-valid-url')
    expect(origins.has('https://telemetry.example.com')).toBe(true)
  })
})

describe('Phase 13 CR regression suite (CR-01..CR-05, CR-09, L-01)', () => {
  beforeEach(() => {
    clearActiveRunContextsForTests()
  })

  it('CR-01: suppressDefaultActor prevents SDK from backfilling a new account onto an unresolved pre-switch event', async () => {
    const persisted: Array<{ eventType: string; actor?: { subjectRef?: string } }> = []
    const fakeStore = {
      isAvailable: true,
      getInstallationId: async () => 'inst_cr01',
      getActiveEnrollmentScope: () => ({ organizationId: 'O2', enrollmentGeneration: 2 }),
      appendEventsBatch: async (events: Array<{ eventId?: string; eventType: string; actor?: { subjectRef?: string } }>) => {
        persisted.push(...events)
        return events.map(e => ({ eventId: e.eventId ?? 'ev', installationId: 'inst_cr01' }))
      },
      appendEvent: async (ev: { eventId?: string; eventType: string; actor?: { subjectRef?: string } }) => {
        persisted.push(ev)
        return { eventId: ev.eventId ?? 'ev', installationId: 'inst_cr01' }
      },
    }
    const client = new TelemetryClient({
      store: fakeStore as unknown as TelemetryOutboxStore,
      source: 'extension',
      getDefaultActor: () => ({ sourceSystemId: 'large', subjectRef: 'subj_B', attributionState: 'resolved' }),
    })
    const norm = normalizeNetworkObservation({
      method: 'GET',
      url: 'https://demo.test/pending-org-one',
      status: 200,
      durationMs: 120,
      startedAtMs: 1_700_000_000_000,
      transport: 'ext-fetch',
    })!
    client.emit(
      buildNetworkTelemetryEvent(norm, 'extension', {
        actorUnresolved: true,
        enrollmentScope: { organizationId: 'O2', enrollmentGeneration: 2 },
      }),
    )
    // Same-org A -> B keeps A's frozen subjectRef even after default actor changes to B
    client.emit(
      buildNetworkTelemetryEvent(norm, 'extension', {
        actor: { sourceSystemId: 'large', subjectRef: 'subj_A', attributionState: 'resolved' },
        enrollmentScope: { organizationId: 'O2', enrollmentGeneration: 2 },
      }),
    )
    await client.flush()
    expect(persisted).toHaveLength(2)
    expect(persisted[0].actor).toBeUndefined()
    expect(persisted[1].actor?.subjectRef).toBe('subj_A')
  })

  it('CR-02: same-workflow concurrent runs return undefined, explicit WORKSPACE.forward wins over auto bridge, and terminal cleanup runs when disabled', () => {
    pushActiveRunContext({ schemaVersion: 1, workflowId: 'publicationIntake', runId: 'run_A', traceId: 'tr_A', attemptId: 'att_A', startedAt: new Date().toISOString() })
    pushActiveRunContext({ schemaVersion: 1, workflowId: 'publicationIntake', runId: 'run_B', traceId: 'tr_B', attemptId: 'att_B', startedAt: new Date().toISOString() })
    expect(getUnambiguousActiveRunContext()).toBeUndefined()

    // Explicit WORKSPACE.forward must keep run_A / tr_A / parent-A even after sendMessage bridge + strip
    const g = globalThis as Record<string, unknown>
    const origChrome = g.chrome
    let capturedMsg: unknown
    g.chrome = {
      runtime: {
        sendMessage: (msg: unknown) => {
          capturedMsg = msg
        },
      },
    }
    try {
      delete g.__patmailMsgCtxBridgeInstalledV1
      installExtensionMessageContextBridge()
      const explicitMsg = {
        channel: 'patmail-call',
        message: {
          type: 'WORKSPACE',
          payload: {
            action: 'forward',
            workflowId: 'publicationIntake',
            telemetryContext: { runId: 'run_A', traceId: 'tr_A', spanId: 'parent-A' },
          },
        },
      }
      ;(g.chrome as { runtime: { sendMessage: (m: unknown) => void } }).runtime.sendMessage(explicitMsg)
      const parsed = extractAndStripTelemetryContext(capturedMsg)
      expect(parsed.context?.runId).toBe('run_A')
      expect(parsed.context?.traceId).toBe('tr_A')
      expect(parsed.context?.parentSpanId).toBe('parent-A')
      expect(parsed.context?.contextSource).toBe('explicit')
    } finally {
      g.chrome = origChrome
      delete g.__patmailMsgCtxBridgeInstalledV1
    }

    // Explicit unscoped marker is preserved
    const unscoped = extractAndStripTelemetryContext({
      channel: 'patmail-call',
      _telemetryContext: { unscoped: true },
    })
    expect(unscoped.context?.contextSource).toBe('unscoped')

    // Channel concurrency ambiguity returns undefined
    const tracker = new BackgroundNetworkContextTracker()
    const endA = tracker.trackChannelMessage('CH_CONC', { workflowId: 'wf', runId: 'r1', traceId: 't1' })
    const endB = tracker.trackChannelMessage('CH_CONC', { workflowId: 'wf', runId: 'r2', traceId: 't2' })
    expect(tracker.resolveChannelContext('CH_CONC')).toBeUndefined()
    endA()
    endB()
    expect(tracker.resolveChannelContext('CH_CONC')).toBeUndefined()

    // Terminal cleanup still pops active run context even when collection is disabled mid-run
    clearActiveRunContextsForTests()
    let enabled = true
    const obs = createTelemetryWorkflowObserver({
      emit: () => undefined,
      isWorkflowEnabled: () => enabled,
    })
    const ctx = {
      workflowId: 'wf-cleanup',
      runId: 'run_cleanup_1',
      traceId: 'tr_cleanup_1',
      attemptId: 'att_1',
      rootRunId: 'run_cleanup_1',
      startedAt: new Date().toISOString(),
      startedAtMs: Date.now(),
      trigger: 'manual' as const,
    }
    void obs.onWorkflowEvent({ type: 'workflow.started', context: ctx })
    expect(getUnambiguousActiveRunContext()?.runId).toBe('run_cleanup_1')
    enabled = false
    void obs.onWorkflowEvent({ type: 'workflow.completed', context: ctx, status: 'success' })
    expect(getUnambiguousActiveRunContext()).toBeUndefined()
  })

  it('CR-03: page-world collector bypasses zero-window requests and isolates concurrent windows strictly', async () => {
    const g = globalThis as Record<string, unknown>
    const origFetch = globalThis.fetch
    globalThis.fetch = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }))
    try {
      teardownPageWorldNetworkCollector()
      const wA = ensurePageWorldNetworkCollector()
      const wB = ensurePageWorldNetworkCollector()
      await globalThis.fetch('https://demo.test/overlap')
      const drainedB = drainPageWorldNetworkCollector(wB.cursor, wB.activeToken)
      const drainedA = drainPageWorldNetworkCollector(wA.cursor, wA.activeToken)
      expect(drainedB.records).toHaveLength(1)
      expect(drainedB.records[0].ownerToken).toBe('__ambiguous__')
      expect(drainedA.records).toHaveLength(0)

      // Zero active window: fetch MUST bypass without incrementing seq or buffering
      const state = g.__patmailPageNetObsV1 as { seq: number; records: unknown[] }
      const seqBefore = state.seq
      await globalThis.fetch('https://demo.test/disabled-secret-file.pdf')
      expect(state.seq).toBe(seqBefore)
      expect(state.records).toHaveLength(0)

      // Deferred fetch started during zero-window resolving inside window C MUST NOT be drained by C
      let resolveDeferred!: () => void
      teardownPageWorldNetworkCollector()
      globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
        const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        if (u.includes('deferred-while-disabled')) {
          return new Promise<Response>(r => {
            resolveDeferred = () => r(new Response('ok', { status: 200 }))
          })
        }
        return Promise.resolve(new Response('ok', { status: 200 }))
      })
      const initC = ensurePageWorldNetworkCollector()
      drainPageWorldNetworkCollector(initC.cursor, initC.activeToken)
      // activeCount is now 0, collector is installed wrapping the deferred-aware mock fetch
      const deferredPromise = globalThis.fetch('https://demo.test/deferred-while-disabled')
      const wC = ensurePageWorldNetworkCollector()
      resolveDeferred()
      await deferredPromise
      await globalThis.fetch('https://demo.test/inside-C')
      const drainedC = drainPageWorldNetworkCollector(wC.cursor, wC.activeToken)
      expect(drainedC.records.map(r => r.url)).toEqual(['https://demo.test/inside-C'])

      // Safe teardown restores original fetch
      teardownPageWorldNetworkCollector()
      expect(g.__patmailPageNetObsV1).toBeUndefined()
    } finally {
      teardownPageWorldNetworkCollector()
      globalThis.fetch = origFetch
    }
  })

  it('CR-04: matchesExcludedHost handles ports, trailing dots, and subdomain boundaries; generic query s= is dropped', () => {
    expect(matchesExcludedHost('api.example.test:8443', 'api.example.test')).toBe(true)
    expect(matchesExcludedHost('api.example.test:8443', '*.example.test')).toBe(true)
    expect(matchesExcludedHost('api.example.test.', 'api.example.test')).toBe(true)
    expect(matchesExcludedHost('notexample.test', '*.example.test')).toBe(false)
    expect(matchesExcludedHost('api.example.test:9443', 'api.example.test:8443')).toBe(false)
    expect(matchesExcludedHost('api.example.test:8443', 'api.example.test:8443')).toBe(true)

    const generic = normalizeNetworkObservation({
      method: 'GET',
      url: 'https://demo.test/get?s=ProjectLotAlpha9',
      status: 200,
      durationMs: 25,
      transport: 'ext-fetch',
    })
    expect(generic?.apiAction).toBeUndefined()
    expect(generic?.apiPath).toBe('/get')
  })

  it('CR-05 & CR-09: gate emits sampleRate/samplingMode metadata and normalizer preserves requestStartedAtMs', () => {
    const gate = new DefaultCollectionGate({
      getPolicy: () => ({
        ...DEFAULT_RUNTIME_POLICY,
        collection: {
          ...DEFAULT_RUNTIME_POLICY.collection,
          networkRequests: {
            enabled: true,
            sampleRate: 0,
            recordUnscoped: true,
            slowThresholdMs: 3000,
            excludeHosts: [],
          },
        },
      }),
    })
    const errDecision = gate.evaluate({
      eventType: 'api.request.failed',
      eventClass: 'diagnostic',
      severity: 'error',
      source: 'extension',
      outcome: { status: 'failed', durationMs: 120 },
      attributes: { apiHost: 'demo.test', apiPath: '/fail' },
    })
    expect(errDecision.allowed).toBe(true)
    expect(errDecision.sampleRate).toBe(0)
    expect(errDecision.samplingMode).toBe('forced_error')

    const norm = normalizeNetworkObservation({
      method: 'POST',
      url: 'https://demo.test/submit',
      status: 200,
      durationMs: 3000,
      startedAtMs: 1_700_000_001_000,
      transport: 'ext-fetch',
    })!
    const ev = buildNetworkTelemetryEvent(norm, 'extension')
    expect(ev.attributes?.requestStartedAtMs).toBe(1_700_000_001_000)
    expect(ev.attributes?.timestampBasis).toBe('completed')
  })

  it('L-01: deriveOpaqueBusinessItemId prevents raw patent numbers and [REDACTED] collisions', () => {
    const a = deriveOpaqueBusinessItemId('publicationIntake', 'CN|CN202610123456.7')
    const b = deriveOpaqueBusinessItemId('publicationIntake', 'CN|CN202610123457.5')
    expect(a).toMatch(OPAQUE_BUSINESS_ITEM_ID_RE)
    expect(b).toMatch(OPAQUE_BUSINESS_ITEM_ID_RE)
    expect(a).not.toBe(b)
    expect(deriveOpaqueBusinessItemId('publicationIntake', a)).toBe(a)
  })

  it('GAP-1: standalone fetch observer + TelemetryClient freezes actor and org scope at request initiation (A->B and O1->O2->O1)', async () => {
    const persisted: Array<{ actor?: { subjectRef?: string }; enrollmentScope?: { organizationId?: string; enrollmentGeneration?: number; switching?: boolean } }> = []
    let liveOrg = 'O1'
    let liveGen = 1
    let liveActor: { sourceSystemId: string; subjectRef: string; attributionState: 'resolved' } = {
      sourceSystemId: 'large',
      subjectRef: 'subj_A',
      attributionState: 'resolved',
    }
    const fakeStore = {
      isAvailable: true,
      getInstallationId: async () => 'inst_gap1',
      getActiveEnrollmentScope: () => ({ organizationId: liveOrg, enrollmentGeneration: liveGen }),
      appendEventsBatch: async (events: Array<{ eventId?: string; actor?: { subjectRef?: string }; enrollmentScope?: { organizationId?: string; enrollmentGeneration?: number; switching?: boolean } }>) => {
        persisted.push(...events)
        return events.map(e => ({ eventId: e.eventId ?? 'ev', installationId: 'inst_gap1' }))
      },
      appendEvent: async (ev: { eventId?: string; actor?: { subjectRef?: string }; enrollmentScope?: { organizationId?: string; enrollmentGeneration?: number; switching?: boolean } }) => {
        persisted.push(ev)
        return { eventId: ev.eventId ?? 'ev', installationId: 'inst_gap1' }
      },
    }
    const client = new TelemetryClient({
      store: fakeStore as unknown as TelemetryOutboxStore,
      source: 'extension',
      getDefaultActor: () => liveActor,
    })

    const origFetch = globalThis.fetch
    let resolveAtoB!: () => void
    let resolveOrgSwitch!: () => void
    globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (u.includes('a-to-b')) {
        return new Promise<Response>(r => { resolveAtoB = () => r(new Response('ok', { status: 200 })) })
      }
      return new Promise<Response>(r => { resolveOrgSwitch = () => r(new Response('ok', { status: 200 })) })
    })
    const g = globalThis as Record<string, unknown>
    delete g.__patmailNetFetchObsInstalledV1
    try {
      installNetworkTelemetryObserver({
        transportPrefix: 'ext',
        getContext: () => undefined,
        onRecord: (obs, ctx) => {
          const norm = normalizeNetworkObservation(obs)
          if (norm) client.emit(buildNetworkTelemetryEvent(norm, 'extension', ctx))
        },
      })
      const p1 = globalThis.fetch('https://demo.test/a-to-b')
      // Same-org actor switch A -> B while p1 is in flight
      liveActor = { sourceSystemId: 'large', subjectRef: 'subj_B', attributionState: 'resolved' }
      resolveAtoB()
      await p1
      await client.flush()

      const p2 = globalThis.fetch('https://demo.test/o1-to-o2-to-o1')
      // Same-ms org switch O1 -> O2 -> O1 while p2 is in flight
      liveOrg = 'O2'
      liveGen = 2
      bumpOrgSwitchEpoch()
      liveOrg = 'O1'
      liveGen = 3
      bumpOrgSwitchEpoch()
      resolveOrgSwitch()
      await p2
      await client.flush()

      expect(persisted).toHaveLength(2)
      expect(persisted[0].actor?.subjectRef).toBe('subj_A')
      expect(persisted[1].actor?.subjectRef).toBe('subj_B')
      expect(persisted[1].enrollmentScope?.organizationId).toBe('O1')
      expect(persisted[1].enrollmentScope?.enrollmentGeneration).toBe(1)
      expect(persisted[1].enrollmentScope?.switching).toBe(true)
    } finally {
      globalThis.fetch = origFetch
      delete g.__patmailNetFetchObsInstalledV1
    }
  })

  it('GAP-2: BackgroundNetworkContextTracker.getActiveOrRecentContext returns undefined during concurrent runs', () => {
    const tracker = new BackgroundNetworkContextTracker()
    const endA = tracker.trackChannelMessage('CH_A', { workflowId: 'wfA', runId: 'run_a', traceId: 'tr_a' })
    const endB = tracker.trackChannelMessage('CH_B', { workflowId: 'wfB', runId: 'run_b', traceId: 'tr_b' })
    expect(tracker.getActiveOrRecentContext()).toBeUndefined()
    endA()
    endB()
    expect(tracker.getActiveOrRecentContext()).toBeUndefined()
  })

  it('GAP-3: drainPageWorldNetworkCollector removes drained __ambiguous__ records while another window stays open', () => {
    const g = globalThis as Record<string, unknown>
    g.__patmailPageNetObsV1 = {
      instanceId: 'inst_gap3',
      seq: 3,
      records: [
        { seq: 2, startedAtMs: 1, durationMs: 5, method: 'GET', url: 'https://demo.test/ambig', status: 200, errorKind: null, transport: 'page-world-fetch', ownerToken: '__ambiguous__' },
        { seq: 3, startedAtMs: 2, durationMs: 5, method: 'GET', url: 'https://demo.test/b-only', status: 200, errorKind: null, transport: 'page-world-fetch', ownerToken: 'tok_b' },
      ],
    }
    g.__patmailPageNetActiveTokens = {
      tok_a: Date.now() + 60_000,
      tok_b: Date.now() + 60_000,
    }
    try {
      const drainedA = drainPageWorldNetworkCollector(1, 'tok_a')
      expect(drainedA.records.map(r => r.url)).toEqual(['https://demo.test/ambig'])
      const state = g.__patmailPageNetObsV1 as { records: Array<{ url: string }> }
      expect(state.records.map(r => r.url)).toEqual(['https://demo.test/b-only'])
    } finally {
      delete g.__patmailPageNetObsV1
      delete g.__patmailPageNetActiveTokens
      delete g.__patmailPageNetActiveCount
      delete g.__patmailPageNetActiveUntil
    }
  })

  it('GAP-6: sanitizeAttributes redacts unprefixed CN patent application numbers', () => {
    const out = sanitizeAttributes({ businessItemId: 'CN|202610123456.7' })
    expect(out?.businessItemId).toBe('CN|[REDACTED]')
  })

  it('GAP-1b: captureNetworkObservationSnapshot preserves actorUnresolved and pre-frozen enrollmentScope', () => {
    const snap = captureNetworkObservationSnapshot({
      actorUnresolved: true,
      enrollmentScope: { organizationId: 'O1', enrollmentGeneration: 1 },
    })
    expect(snap.actorUnresolved).toBe(true)
    expect(snap.actor).toBeUndefined()
    expect(snap.enrollmentScope).toEqual({ organizationId: 'O1', enrollmentGeneration: 1 })
  })
})

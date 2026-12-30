import { IDBFactory } from 'fake-indexeddb'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_RUNTIME_POLICY,
  DefaultCollectionGate,
  TelemetryClient,
  TelemetryOutboxStore,
  TELEMETRY_CONFIG_STORAGE_KEY,
  TELEMETRY_POLICY_STORAGE_KEY,
  TELEMETRY_SCOPE_EPOCH_STORAGE_KEY,
  ingestContentNetworkBatch,
  type TelemetryActorInfo,
  type TelemetryScopeEpochSnapshot,
} from '../../../src/telemetry'
import { installContentNetworkRelay } from '../../../src/telemetry/network/fetch-observer-content'

type StorageChangeListener = (changes: Record<string, { newValue?: unknown }>, area: string) => void

interface MockChromeHarness {
  storageData: Record<string, unknown>
  sentMessages: Array<Record<string, unknown>>
  emitStorageChange: (changes: Record<string, { newValue?: unknown }>) => void
  resolveInitialGet: () => void
  setHandshakeResponse: (fn: (msg: Record<string, unknown>) => unknown) => void
  install: () => void
  restore: () => void
}

function createMockChromeHarness(options: { deferInitialGet?: boolean; initial?: Record<string, unknown> } = {}): MockChromeHarness {
  const g = globalThis as Record<string, unknown>
  const origChrome = g.chrome
  const storageData: Record<string, unknown> = { ...(options.initial ?? {}) }
  const sentMessages: Array<Record<string, unknown>> = []
  const listeners: StorageChangeListener[] = []
  let deferredGetCb: ((items: Record<string, unknown>) => void) | null = null
  let handshakeFn: ((msg: Record<string, unknown>) => unknown) | null = null

  const emitStorageChange = (changes: Record<string, { newValue?: unknown }>): void => {
    for (const [k, v] of Object.entries(changes)) {
      if (v.newValue === undefined) delete storageData[k]
      else storageData[k] = v.newValue
    }
    for (const fn of listeners) {
      fn(changes, 'local')
    }
  }

  const resolveInitialGet = (): void => {
    if (deferredGetCb) {
      const cb = deferredGetCb
      deferredGetCb = null
      cb({ ...storageData })
    }
  }

  const install = (): void => {
    g.chrome = {
      storage: {
        local: {
          get: (_keys: unknown, cb: (items: Record<string, unknown>) => void) => {
            if (options.deferInitialGet) {
              deferredGetCb = cb
              return
            }
            cb({ ...storageData })
          },
          set: (items: Record<string, unknown>) => {
            const changes: Record<string, { newValue?: unknown }> = {}
            for (const [k, v] of Object.entries(items)) {
              storageData[k] = v
              changes[k] = { newValue: v }
            }
            return Promise.resolve()
          },
        },
        onChanged: {
          addListener: (fn: StorageChangeListener) => {
            listeners.push(fn)
          },
          removeListener: (fn: StorageChangeListener) => {
            const idx = listeners.indexOf(fn)
            if (idx >= 0) listeners.splice(idx, 1)
          },
        },
      },
      runtime: {
        lastError: undefined,
        sendMessage: (msg: Record<string, unknown>, cb?: (resp: unknown) => void) => {
          if (msg.action === 'get-scope-epoch' && handshakeFn) {
            cb?.(handshakeFn(msg))
            return
          }
          sentMessages.push(msg)
          cb?.({ ok: true })
        },
      },
    }
  }

  const restore = (): void => {
    g.chrome = origChrome
  }

  return {
    storageData,
    sentMessages,
    emitStorageChange,
    resolveInitialGet,
    setHandshakeResponse: fn => {
      handshakeFn = fn
    },
    install,
    restore,
  }
}

class ControllableMockXhr {
  static pending: ControllableMockXhr[] = []
  private method = 'GET'
  private url = ''
  status = 0
  private listeners = new Map<string, Array<() => void>>()

  open(method: string, url: string | URL): void {
    this.method = method
    this.url = typeof url === 'string' ? url : url.href
  }

  addEventListener(type: string, fn: () => void): void {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }

  send(_body?: unknown): void {
    ControllableMockXhr.pending.push(this)
  }

  finish(status = 200, event: 'loadend' | 'network' | 'abort' = 'loadend'): void {
    this.status = event === 'loadend' ? status : 0
    if (event === 'abort') {
      for (const fn of this.listeners.get('abort') ?? []) fn()
    }
    for (const fn of this.listeners.get('loadend') ?? []) fn()
  }

  getUrl(): string {
    return `${this.method} ${this.url}`
  }
}

function makeWorkerRuntime(
  idb: IDBFactory,
  dbName: string,
  getOrg: () => string,
  options: {
    now?: () => number
    onEpoch?: (epoch: TelemetryScopeEpochSnapshot) => void
    actor?: () => TelemetryActorInfo
    actorForEpoch?: (epoch: number) => TelemetryActorInfo | undefined
  } = {},
) {
  const store = new TelemetryOutboxStore({
    indexedDB: idb,
    dbName,
    getOrganizationId: getOrg,
    now: options.now,
    onScopeEpochChanged: options.onEpoch,
  })
  const client = new TelemetryClient({
    store,
    source: 'background',
    collectionGate: new DefaultCollectionGate({ getPolicy: () => DEFAULT_RUNTIME_POLICY }),
    getDefaultActor: options.actor,
  })
  const ingest = (records: unknown[], ready = true) =>
    ingestContentNetworkBatch(records, 3, {
      ensureRuntimeReady: () => Promise.resolve(ready),
      hydrateAuthoritativeScope: () => store.hydrateAuthoritativeScope(),
      isCollectionAllowed: () => true,
      matchTabContext: () => undefined,
      resolveWorkflowId: id => id,
      captureSnapshot: base => ({ ...(base ?? {}) }),
      isBeforeLastActorSwitch: () => false,
      getActorForEpoch: options.actorForEpoch,
      excludedOrigins: new Set(),
      emit: ev => client.emit(ev),
    })
  return { store, client, ingest }
}

function collectSentRecords(messages: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  for (const m of messages) {
    if (m.action === 'emit-network-batch' && Array.isArray(m.records)) {
      for (const r of m.records) {
        if (r && typeof r === 'object') out.push(r as Record<string, unknown>)
      }
    }
  }
  return out
}

const g = globalThis as Record<string, unknown>

const origMockXhrOpenDesc = Object.getOwnPropertyDescriptor(ControllableMockXhr.prototype, 'open')
const origMockXhrSendDesc = Object.getOwnPropertyDescriptor(ControllableMockXhr.prototype, 'send')

afterEach(() => {
  vi.useRealTimers()
  delete g.__patmailContentNetObsV1
  delete g.__patmailPageNetActiveTokens
  delete g.__patmailPageNetActiveCount
  delete g.__patmailPageNetActiveUntil
  if (origMockXhrOpenDesc) Object.defineProperty(ControllableMockXhr.prototype, 'open', origMockXhrOpenDesc)
  if (origMockXhrSendDesc) Object.defineProperty(ControllableMockXhr.prototype, 'send', origMockXhrSendDesc)
  ControllableMockXhr.pending = []
})

describe('Release review P0: content-script scopeRef/generation across SW restarts', () => {
  it('blocks in-flight Fetch & XHR from O1 across live SW, restarted SW, O1->O2->O1 with backward clock skew, and failed requests', async () => {
    const origFetch = globalThis.fetch
    const origXhr = globalThis.XMLHttpRequest
    const pendingFetches = new Map<string, { resolve: (r: Response) => void; reject: (e: Error) => void }>()
    globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      return new Promise<Response>((resolve, reject) => {
        pendingFetches.set(url, { resolve, reject })
      })
    })
    g.XMLHttpRequest = ControllableMockXhr

    const harness = createMockChromeHarness({
      initial: {
        [TELEMETRY_CONFIG_STORAGE_KEY]: { enabled: true, collectionEnabled: true },
        [TELEMETRY_POLICY_STORAGE_KEY]: { collection: { enabled: true, networkRequests: { enabled: true } } },
      },
    })
    harness.install()

    try {
      const idb = new IDBFactory()
      const dbName = 'p0-sw-restart-matrix'
      let org = 'O1'
      let nowMs = 1_798_600_000_000
      const publishedEpochs: TelemetryScopeEpochSnapshot[] = []
      const publishEpoch = (epoch: TelemetryScopeEpochSnapshot): void => {
        publishedEpochs.push(epoch)
        // Assert ZERO PII in content-visible storage key
        const raw = epoch as unknown as Record<string, unknown>
        expect(raw.organizationId).toBeUndefined()
        expect(raw.installationId).toBeUndefined()
        expect(raw.operatorId).toBeUndefined()
        expect(raw.subjectRef).toBeUndefined()
        harness.emitStorageChange({ [TELEMETRY_SCOPE_EPOCH_STORAGE_KEY]: { newValue: epoch } })
      }

      const w1 = makeWorkerRuntime(idb, dbName, () => org, {
        now: () => nowMs,
        onEpoch: publishEpoch,
        actor: () => ({ sourceSystemId: 'large', subjectRef: 'subj_o1', attributionState: 'resolved' }),
      })
      await w1.store.setInstallationOrganization('O1')
      const o1Scope = await w1.store.hydrateAuthoritativeScope()
      expect(o1Scope.enrollmentGeneration).toBe(1)

      installContentNetworkRelay()
      expect(harness.storageData[TELEMETRY_SCOPE_EPOCH_STORAGE_KEY]).toBeDefined()

      // Start held O1 Fetch, failed Fetch, and delayed XHR
      const fOk = globalThis.fetch('https://demo.test/o1-inflight-fetch')
      const fFail = globalThis.fetch('https://demo.test/o1-inflight-fail')
      const xhrO1 = new ControllableMockXhr()
      xhrO1.open('POST', 'https://demo.test/o1-inflight-xhr')
      xhrO1.send()

      // Switch O1 -> O2 -> O1 (same millisecond AND backward clock skew -60s!)
      w1.store.beginOrgSwitch()
      await w1.store.quarantineForOrgChange('O2')
      org = 'O2'
      const o2Scope = await w1.store.hydrateAuthoritativeScope()
      expect(o2Scope.enrollmentGeneration).toBe(2)
      expect(o2Scope.scopeRef).not.toBe(o1Scope.scopeRef)

      // Restart SW into O2 on SAME IndexedDB
      const w2 = makeWorkerRuntime(idb, dbName, () => org, {
        now: () => nowMs,
        onEpoch: publishEpoch,
        actor: () => ({ sourceSystemId: 'large', subjectRef: 'subj_o2', attributionState: 'resolved' }),
      })
      const w2Scope = await w2.store.hydrateAuthoritativeScope()
      expect(w2Scope.organizationId).toBe('O2')
      expect(w2Scope.enrollmentGeneration).toBe(2)
      expect(w2Scope.lastOrgSwitchAtMs).toBe(nowMs)

      // Settle old O1 in-flight Fetch, failed Fetch, and XHR after SW restart
      pendingFetches.get('https://demo.test/o1-inflight-fetch')!.resolve(new Response('ok', { status: 200 }))
      pendingFetches.get('https://demo.test/o1-inflight-fail')!.reject(new TypeError('Failed to fetch'))
      await fOk
      await expect(fFail).rejects.toThrow()
      xhrO1.finish(200, 'loadend')
      await new Promise(r => setTimeout(r, 200))

      // Even if a rogue/delayed message somehow carried old O1 records to restarted SW, ingestor MUST reject them!
      const forgedRes = await w2.ingest([
        {
          method: 'GET',
          url: 'https://demo.test/o1-inflight-fetch',
          status: 200,
          durationMs: 10,
          startedAtMs: nowMs - 10,
          transport: 'content-fetch',
          scopeRef: o1Scope.scopeRef,
          enrollmentGeneration: o1Scope.enrollmentGeneration,
          actorEpoch: o1Scope.actorEpoch,
        },
        {
          method: 'POST',
          url: 'https://demo.test/o1-inflight-xhr',
          status: 200,
          durationMs: 10,
          startedAtMs: nowMs - 10,
          transport: 'content-xhr',
          scopeRef: o1Scope.scopeRef,
          enrollmentGeneration: o1Scope.enrollmentGeneration,
          actorEpoch: o1Scope.actorEpoch,
        },
        {
          // Missing scopeRef/enrollmentGeneration completely
          method: 'GET',
          url: 'https://demo.test/missing-scope',
          status: 200,
          durationMs: 10,
          startedAtMs: nowMs,
          transport: 'content-fetch',
        },
      ])
      expect(forgedRes.accepted).toBe(0)
      expect(forgedRes.dropped).toBe(3)
      await w2.client.flush()
      expect(await w2.store.claimPendingBatch({ maxEvents: 50, maxBytes: 200_000 })).toBeNull()

      // Positive control: fresh O2 Fetch & XHR MUST be relayed and claimed
      const fO2 = globalThis.fetch('https://demo.test/o2-fresh-fetch')
      pendingFetches.get('https://demo.test/o2-fresh-fetch')!.resolve(new Response('ok', { status: 200 }))
      await fO2
      const xhrO2 = new ControllableMockXhr()
      xhrO2.open('GET', 'https://demo.test/o2-fresh-xhr')
      xhrO2.send()
      xhrO2.finish(200, 'loadend')
      await new Promise(r => setTimeout(r, 220))
      const o2Batch = collectSentRecords(harness.sentMessages)
      expect(o2Batch.map(r => r.url)).toEqual([
        'https://demo.test/o2-fresh-fetch',
        'https://demo.test/o2-fresh-xhr',
      ])
      const o2Ingest = await w2.ingest(o2Batch)
      expect(o2Ingest.accepted).toBe(2)
      await w2.client.flush()
      const o2Claimed = await w2.store.claimPendingBatch({ maxEvents: 50, maxBytes: 200_000 })
      expect(o2Claimed?.events.map(e => e.attributes?.apiPath)).toEqual(['/o2-fresh-fetch', '/o2-fresh-xhr'])

      // Now switch O2 -> O1 (O1->O2->O1) with backward clock skew (-60s) and restart SW
      harness.sentMessages.length = 0
      nowMs -= 60_000
      w2.store.beginOrgSwitch()
      const qRes = await w2.store.quarantineForOrgChange('O1')
      expect(qRes.quarantinedEvents).toBeGreaterThanOrEqual(2)
      org = 'O1'
      const w3 = makeWorkerRuntime(idb, dbName, () => org, {
        now: () => nowMs,
        onEpoch: publishEpoch,
        actor: () => ({ sourceSystemId: 'large', subjectRef: 'subj_o1_gen3', attributionState: 'resolved' }),
      })
      const w3Scope = await w3.store.hydrateAuthoritativeScope()
      expect(w3Scope.enrollmentGeneration).toBe(3)
      expect(w3Scope.scopeRef).not.toBe(o1Scope.scopeRef)
      expect(w3Scope.scopeRef).not.toBe(o2Scope.scopeRef)

      // Old gen-1 O1 record arriving in gen-3 O1 MUST still be rejected!
      const staleO1 = await w3.ingest([
        {
          method: 'GET',
          url: 'https://demo.test/o1-gen1-stale',
          status: 200,
          durationMs: 10,
          startedAtMs: nowMs,
          transport: 'content-fetch',
          scopeRef: o1Scope.scopeRef,
          enrollmentGeneration: 1,
          actorEpoch: 1,
        },
      ])
      expect(staleO1.accepted).toBe(0)
      expect(staleO1.dropped).toBe(1)

      // Cold-start SW not ready yet rejects without queuing
      const coldRes = await w3.ingest(
        [
          {
            method: 'GET',
            url: 'https://demo.test/cold-start-blocked',
            status: 200,
            durationMs: 10,
            startedAtMs: nowMs,
            transport: 'content-fetch',
            scopeRef: w3Scope.scopeRef,
            enrollmentGeneration: 3,
            actorEpoch: w3Scope.actorEpoch,
          },
        ],
        false,
      )
      expect(coldRes.accepted).toBe(0)
      expect(coldRes.reason).toBe('runtime_not_ready')

      // Fresh gen-3 O1 request succeeds
      const freshO1 = await w3.ingest([
        {
          method: 'GET',
          url: 'https://demo.test/o1-gen3-fresh',
          status: 200,
          durationMs: 10,
          startedAtMs: nowMs,
          transport: 'content-fetch',
          scopeRef: w3Scope.scopeRef,
          enrollmentGeneration: 3,
          actorEpoch: w3Scope.actorEpoch,
        },
      ])
      expect(freshO1.accepted).toBe(1)
      await w3.client.flush()
      const gen3Claimed = await w3.store.claimPendingBatch({ maxEvents: 50, maxBytes: 200_000 })
      expect(gen3Claimed?.events.map(e => e.attributes?.apiPath)).toEqual(['/o1-gen3-fresh'])
      expect(publishedEpochs.length).toBeGreaterThanOrEqual(3)
    } finally {
      globalThis.fetch = origFetch
      g.XMLHttpRequest = origXhr
      harness.restore()
    }
  })

  it('same-org A->B preserves A on live SW via actorEpoch map and leaves actor unresolved after SW restart', async () => {
    const idb = new IDBFactory()
    const dbName = 'p0-same-org-actor-epoch'
    const actorA: TelemetryActorInfo = { sourceSystemId: 'large', subjectRef: 'subj_A', attributionState: 'resolved' }
    const actorB: TelemetryActorInfo = { sourceSystemId: 'large', subjectRef: 'subj_B', attributionState: 'resolved' }

    const epochMap = new Map<number, TelemetryActorInfo>()
    const live = makeWorkerRuntime(idb, dbName, () => 'O1', {
      actor: () => actorB,
      actorForEpoch: ep => epochMap.get(ep),
    })
    await live.store.setInstallationOrganization('O1')
    const s1 = await live.store.hydrateAuthoritativeScope()
    epochMap.set(s1.actorEpoch, actorA)
    const nextEpoch = await live.store.bumpActorEpoch()
    expect(nextEpoch).toBeGreaterThan(s1.actorEpoch)

    // Live SW resolves old unscoped content record to actorA (never B)
    const liveRes = await live.ingest([
      {
        method: 'GET',
        url: 'https://demo.test/actor-a-live',
        status: 200,
        durationMs: 15,
        startedAtMs: Date.now(),
        transport: 'content-fetch',
        scopeRef: s1.scopeRef,
        enrollmentGeneration: s1.enrollmentGeneration,
        actorEpoch: s1.actorEpoch,
      },
    ])
    expect(liveRes.accepted).toBe(1)
    await live.client.flush()
    const liveBatch = await live.store.claimPendingBatch({ maxEvents: 10, maxBytes: 50_000 })
    expect(liveBatch?.events[0].actor?.subjectRef).toBe('subj_A')

    // Restarted SW loses in-memory actorEpoch map, but IndexedDB retains persisted actorEpoch=2
    const restarted = makeWorkerRuntime(idb, dbName, () => 'O1', {
      actor: () => actorB,
      actorForEpoch: () => undefined,
    })
    const s2 = await restarted.store.hydrateAuthoritativeScope()
    expect(s2.actorEpoch).toBe(nextEpoch)
    const rstRes = await restarted.ingest([
      {
        method: 'GET',
        url: 'https://demo.test/actor-a-restarted',
        status: 200,
        durationMs: 15,
        startedAtMs: Date.now(),
        transport: 'content-fetch',
        scopeRef: s1.scopeRef,
        enrollmentGeneration: s1.enrollmentGeneration,
        actorEpoch: s1.actorEpoch,
      },
    ])
    expect(rstRes.accepted).toBe(1)
    await restarted.client.flush()
    const rstBatch = await restarted.store.claimPendingBatch({ maxEvents: 10, maxBytes: 50_000 })
    expect(rstBatch?.events[0].actor).toBeUndefined()
  })
})

describe('Release review P1: content-script policy hot-disable & fail-closed (Fetch + XHR)', () => {
  it('pauses before initial load, honors real patmail_telemetry_policy_v1 on hot-disable & resume, and preserves positive control', async () => {
    const origFetch = globalThis.fetch
    const origXhr = globalThis.XMLHttpRequest
    const pendingFetches = new Map<string, () => void>()
    globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      return new Promise<Response>(resolve => {
        pendingFetches.set(url, () => resolve(new Response('ok', { status: 200 })))
      })
    })
    g.XMLHttpRequest = ControllableMockXhr

    const harness = createMockChromeHarness({
      deferInitialGet: true,
      initial: {
        [TELEMETRY_CONFIG_STORAGE_KEY]: { enabled: true, collectionEnabled: true },
        [TELEMETRY_POLICY_STORAGE_KEY]: { collection: { enabled: true, networkRequests: { enabled: false } } },
        [TELEMETRY_SCOPE_EPOCH_STORAGE_KEY]: {
          scopeRef: 'sr_p1',
          enrollmentGeneration: 1,
          switching: false,
          actorEpoch: 1,
          policyReady: true,
          policyNetworkEnabled: false,
        },
      },
    })
    harness.install()

    try {
      installContentNetworkRelay()

      // 1) Before initial storage.local.get resolves: Fetch & XHR MUST be paused
      const fBefore = globalThis.fetch('https://demo.test/before-hydrate')
      pendingFetches.get('https://demo.test/before-hydrate')!()
      await fBefore
      const xhrBefore = new ControllableMockXhr()
      xhrBefore.open('GET', 'https://demo.test/xhr-before-hydrate')
      xhrBefore.send()
      xhrBefore.finish(200)
      await new Promise(r => setTimeout(r, 200))
      expect(collectSentRecords(harness.sentMessages)).toHaveLength(0)

      // 2) Resolve initial load with real policy key disabled -> still 0 relays
      harness.resolveInitialGet()
      const fDisabled = globalThis.fetch('https://demo.test/init-disabled-fetch')
      const xhrDisabled = new ControllableMockXhr()
      xhrDisabled.open('GET', 'https://demo.test/init-disabled-xhr')
      xhrDisabled.send()

      // Re-enable policy while those two requests were initiated during disabled window
      harness.emitStorageChange({
        [TELEMETRY_POLICY_STORAGE_KEY]: {
          newValue: { collection: { enabled: true, networkRequests: { enabled: true } } },
        },
      })
      pendingFetches.get('https://demo.test/init-disabled-fetch')!()
      await fDisabled
      xhrDisabled.finish(200)
      await new Promise(r => setTimeout(r, 200))
      expect(collectSentRecords(harness.sentMessages)).toHaveLength(0)

      // 3) Hot-disable invalidates already-buffered AND already in-flight Fetch & XHR
      const fInflight = globalThis.fetch('https://demo.test/hot-disable-inflight-fetch')
      const xhrInflight = new ControllableMockXhr()
      xhrInflight.open('POST', 'https://demo.test/hot-disable-inflight-xhr')
      xhrInflight.send()
      // Buffer one completed request (flush timer 150ms hasn't fired yet)
      const fBuf = globalThis.fetch('https://demo.test/buffered-before-disable')
      pendingFetches.get('https://demo.test/buffered-before-disable')!()
      await fBuf

      // Hot-disable via REAL patmail_telemetry_policy_v1 key
      harness.emitStorageChange({
        [TELEMETRY_POLICY_STORAGE_KEY]: {
          newValue: { collection: { enabled: true, networkRequests: { enabled: false } } },
        },
      })
      // Re-enable before in-flight settles -> old in-flight MUST still be invalidated!
      harness.emitStorageChange({
        [TELEMETRY_POLICY_STORAGE_KEY]: {
          newValue: { collection: { enabled: true, networkRequests: { enabled: true } } },
        },
      })
      pendingFetches.get('https://demo.test/hot-disable-inflight-fetch')!()
      await fInflight
      xhrInflight.finish(200)
      await new Promise(r => setTimeout(r, 220))
      expect(collectSentRecords(harness.sentMessages)).toHaveLength(0)

      // 4) Positive control: new Fetch & XHR initiated AFTER re-enable DO relay
      const fPos = globalThis.fetch('https://demo.test/positive-fetch')
      pendingFetches.get('https://demo.test/positive-fetch')!()
      await fPos
      const xhrPos = new ControllableMockXhr()
      xhrPos.open('GET', 'https://demo.test/positive-xhr')
      xhrPos.send()
      xhrPos.finish(200)
      await new Promise(r => setTimeout(r, 220))
      expect(collectSentRecords(harness.sentMessages).map(r => r.url)).toEqual([
        'https://demo.test/positive-fetch',
        'https://demo.test/positive-xhr',
      ])
    } finally {
      globalThis.fetch = origFetch
      g.XMLHttpRequest = origXhr
      harness.restore()
    }
  })
})

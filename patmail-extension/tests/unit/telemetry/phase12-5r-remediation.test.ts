import { describe, expect, it, vi } from 'vitest'
import { IDBFactory } from 'fake-indexeddb'
import { LARGE_CUSTOMER_ORIGIN } from '../../../src/api/config'
import type { EasyConnectionContext } from '../../../src/shared/connection'
import { TelemetryIdentityManager } from '../../../src/telemetry/identity/identity-manager'
import { createEasyDirectoryFetcher } from '../../../src/telemetry/identity/directory-adapter'
import { DepartmentResolver } from '../../../src/telemetry/identity/department-resolver'
import { sanitizeAttributes, sanitizeTelemetryEvent } from '../../../src/telemetry/redaction/sanitizer'
import { OUTCOME_KEY_RE, deriveStableOutcomeKey } from '../../../src/telemetry/redaction/outcome-key'
import { TelemetryOutboxStore } from '../../../src/telemetry/persistence/indexed-db'
import { TelemetrySyncScheduler } from '../../../src/telemetry/sync/scheduler'
import { RemoteSyncCommandPoller } from '../../../src/telemetry/remote/poller'
import { MemoryActivityStorageAdapter, PluginActivityCoordinator } from '../../../src/activity'
import { MeasurementSnapshotStore } from '../../../src/telemetry/measurement/contract-resolver'
import { runRetainedReconciliation } from '../../../src/telemetry/remote/reconciler'
import { autoEnrollInstallation, enrollInstallation } from '../../../src/telemetry/enrollment/enrollment-client'
import { saveTelemetryConfig } from '../../../src/telemetry/configuration/config-store'
import { DEFAULT_TELEMETRY_SYNC_POLICY } from '../../../src/telemetry/contracts/events'
import { createTelemetryWorkflowObserver } from '../../../src/telemetry/lifecycle/observer'
import type { IdentityObservationPayload, LocalIdentityBindingRecord } from '../../../src/telemetry/identity/contracts'

const GUID_A = '11111111-1111-4111-8111-111111111111'
const GUID_B = '22222222-2222-4222-8222-222222222222'
const DEPT_P = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.toString()
  return input.url
}

function requestBodyText(init?: RequestInit): string {
  return typeof init?.body === 'string' ? init.body : ''
}

function makeConn(operatorId: string, version: number, status: EasyConnectionContext['sessionStatus'] = 'authenticated'): EasyConnectionContext {
  return {
    easyOrigin: LARGE_CUSTOMER_ORIGIN,
    easyTabId: 1,
    operatorId,
    lastOperatorId: operatorId,
    sessionStatus: status,
    lastCheckedAt: '2026-12-29T01:00:00Z',
    displayName: '合成用户',
    lastDisplayName: '合成用户',
    accountOffer: null,
    message: 'ok',
    connectionVersion: version,
  }
}

describe('Phase 12.5-R Remediation (R1, R4, R6, R7, R8)', () => {
  it('R1: synchronously clears prior subject during A->B->A switch and prevents late A write from overwriting B', async () => {
    let releaseA!: () => void
    let enteredA!: () => void
    const aEntered = new Promise<void>(r => { enteredA = r })
    const aGate = new Promise<void>(r => { releaseA = r })
    const bindings = new Map<string, LocalIdentityBindingRecord>()
    const observations: IdentityObservationPayload[] = []

    const mgr = new TelemetryIdentityManager({
      getOrganizationId: () => 'O1',
      storage: {
        getBinding: async k => bindings.get(k) ?? null,
        saveBinding: async r => { bindings.set(r.key, r) },
        enqueueObservation: async o => {
          observations.push(o)
          if (o.departmentObservation?.deptName === 'A') {
            enteredA()
            await aGate
          }
        },
      },
    })

    const slowAPromise = mgr.onConnectionUpdated({ ...makeConn(GUID_A, 1), deptName: 'A' })
    await aEntered
    // While A is suspended, B starts switching -> interim snapshot must NOT leak A
    const bPromise = mgr.onConnectionUpdated({ ...makeConn(GUID_B, 2), deptName: 'B' })
    expect(mgr.captureRunIdentitySnapshot().state).toBe('unknown')
    const snapB = await bPromise
    expect(snapB.subjectRef).toBeTruthy()
    expect(mgr.captureRunIdentitySnapshot().subjectRef).toBe(snapB.subjectRef)

    // Release delayed A write -> MUST NOT overwrite B
    releaseA()
    const snapA = await slowAPromise
    expect(snapA.subjectRef).not.toBe(snapB.subjectRef)
    expect(mgr.captureRunIdentitySnapshot().subjectRef).toBe(snapB.subjectRef)

    // Rapid A return (version 3) cleanly produces A again as fresh transition
    const snapA2 = await mgr.onConnectionUpdated({ ...makeConn(GUID_A, 3), deptName: 'A2' })
    expect(mgr.captureRunIdentitySnapshot().subjectRef).toBe(snapA2.subjectRef)

    // pending with empty operator revokes immediately
    const snapPending = await mgr.onConnectionUpdated(makeConn('', 4, 'pending'))
    expect(snapPending.state).toBe('unknown')
    expect(mgr.captureRunIdentitySnapshot().subjectRef).toBeUndefined()
  })

  it('R6: observer -> outbox -> sanitizer derives opaque outcomeKey only when businessItemId is present', async () => {
    const validKey = deriveStableOutcomeKey({
      sourceSystemId: 'large',
      workflowId: 'publicationIntake',
      metricId: 'default',
      businessUnit: 'publication_notice',
      measurementVersion: 1,
      operationSemantic: 'verified_publication',
      businessPeriod: '2026-12',
      stableBusinessId: 'item-123',
    })
    expect(validKey).toBeTruthy()
    expect(OUTCOME_KEY_RE.test(validKey!)).toBe(true)

    const sanitizedBad = sanitizeAttributes({
      outcomeKey: 'CN202610001234.5',
      businessPeriod: 'not-a-period',
      operationSemantic: 'BAD-SEMANTIC!',
      businessItemId: 'item-123',
    })
    expect(sanitizedBad?.outcomeKey).toBeUndefined()
    expect(sanitizedBad?.businessPeriod).toBeUndefined()
    expect(sanitizedBad?.operationSemantic).toBeUndefined()
    expect(sanitizedBad?.businessItemId).toBe('item-123')

    const wfId = 'r6_test_wf'
    const store = new TelemetryOutboxStore({ indexedDB: new IDBFactory(), getOrganizationId: () => 'O1' })
    try {
      const pendingWrites: Promise<unknown>[] = []
      const snapshotStore = new MeasurementSnapshotStore()
      snapshotStore.bind('run-r6-1', {
        workflowId: wfId,
        measurementVersion: 1,
        profileId: 'query',
        profileVersion: 1,
        plan: {
          workflowId: wfId,
          categoryId: 'test',
          runtimeType: 'standalone',
          operationType: 'readonly',
          profileId: 'query',
          profileVersion: 1,
          measurementVersion: 1,
          lifecycleEnabled: true,
          stepObservationEnabled: true,
          apiObservationEnabled: false,
          businessMeasurementEnabled: true,
          businessUnit: 'query_record',
          businessUnitLabel: '条',
          primaryMetric: 'query_count',
          metrics: [
            {
              metricId: 'query_count',
              unit: 'query_record',
              unitLabel: '条',
              aggregation: 'sum',
              confirmation: 'receipt_required',
              measurementVersion: 1,
            },
          ],
          legacyWorkflowIds: [],
          supportedEvents: ['business.item.result'],
          resolutionSource: 'workflow',
          warnings: [],
        },
      })
      const obs = createTelemetryWorkflowObserver({
        snapshotStore,
        emit: ev => {
          pendingWrites.push(store.appendEvent(ev))
        },
      })
      const context = {
        workflowId: wfId,
        runId: 'run-r6-1',
        rootRunId: 'run-r6-1',
        traceId: 'trc-r6-1',
        attemptId: 'att-1',
        startedAt: '2026-12-29T04:00:00Z',
        startedAtMs: Date.parse('2026-12-29T04:00:00Z'),
        trigger: 'manual' as const,
        source: 'page' as const,
        identitySnapshot: {
          version: 1 as const,
          sourceSystemId: 'large',
          subjectRef: 'sref_r6',
          bindingVersion: 1,
          state: 'resolved' as const,
          capturedAt: '2026-12-29T04:00:00Z',
          evidenceSource: 'easy_session' as const,
        },
      }
      // 1. With businessItemId -> derives opaque ok_v1_... outcomeKey
      void obs.onWorkflowEvent({
        type: 'business.item.result',
        context,
        result: {
          resultStatus: 'verified',
          outcome: 'verified',
          count: 1,
          operationId: 'op-with-id',
          businessItemId: 'item-stable-001',
        },
      })
      // 2. Without businessItemId -> MUST omit outcomeKey
      void obs.onWorkflowEvent({
        type: 'business.item.result',
        context,
        result: {
          resultStatus: 'verified',
          outcome: 'verified',
          count: 1,
          operationId: 'op-no-id',
        },
      })
      await Promise.all(pendingWrites)
      const claimed = await store.claimPendingBatch({ maxEvents: 10, maxBytes: 128 * 1024 })
      expect(claimed?.events).toHaveLength(2)
      const reSanitized = claimed!.events.map(e => sanitizeTelemetryEvent(e))
      const withId = reSanitized.find(e => e.attributes?.operationId === 'op-with-id')
      const withoutId = reSanitized.find(e => e.attributes?.operationId === 'op-no-id')
      expect(typeof withId?.attributes?.outcomeKey).toBe('string')
      expect(OUTCOME_KEY_RE.test(String(withId?.attributes?.outcomeKey))).toBe(true)
      expect(withoutId?.attributes?.outcomeKey).toBeUndefined()
    } finally {
      await store.close()
    }
  })

  it('R7: createEasyDirectoryFetcher normalizes parent_id/pId and numeric ids for LoadDeptTree + GetTreeUser', async () => {
    const mockFetch: typeof fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const bodyStr = requestBodyText(init)
      if (bodyStr.includes('LoadDeptTree')) {
        return new Response(
          JSON.stringify({ DeptTree: [{ dept_id: DEPT_P, dept_name: '流程部', parent_id: '0' }] }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({ TreeUser: [{ id: GUID_A, pId: DEPT_P, TreeType: 'user' }] }),
        { status: 200 },
      )
    })
    const fetcher = createEasyDirectoryFetcher(() => LARGE_CUSTOMER_ORIGIN, { fetchImpl: mockFetch })
    const resolver = new DepartmentResolver({ fetcher })
    const res = await resolver.resolve({ organizationId: 'O1', sourceSystemId: 'large', userId: GUID_A })
    expect(res.method).toBe('tree_user_exact')
    expect(res.state).toBe('resolved')
    expect(res.sourceDepartmentKey).toBe(DEPT_P)
  })

  it('R4: holds Phase 12.5 actor events pending on legacy server and drains after server upgrades', async () => {
    const store = new TelemetryOutboxStore({ indexedDB: new IDBFactory(), getOrganizationId: () => 'O1' })
    try {
      await store.getOrCreateInstallation()
      await store.enqueueIdentityObservation({
        observationId: 'obs-compat-1',
        sourceSystemId: 'large',
        subjectRef: 'sref_compat',
      })
      await store.appendEvent({
        eventId: 'ev-compat-1',
        eventType: 'workflow.started',
        severity: 'info',
        source: 'extension',
        actor: {
          sourceSystemId: 'large',
          subjectRef: 'sref_compat',
          bindingVersion: 1,
          attributionState: 'pending_mapping',
        },
        workflow: { workflowId: 'publicationIntake', runId: 'run-compat-1' },
        trace: { traceId: 'trc-compat-1' },
        outcome: { status: 'started', certainty: 'not_applicable' },
      })

      let upgraded = false
      const mockFetch: typeof fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        const s = requestUrl(url)
        if (s.endsWith('/api/v1/telemetry/config')) {
          return new Response(
            JSON.stringify(
              upgraded
                ? { protocolVersion: 1, supportsIdentityProtocol: true, protocolCapabilities: ['identity_scope_v1'] }
                : { protocolVersion: 1 },
            ),
            { status: 200 },
          )
        }
        if (s.endsWith('/api/v1/telemetry/identity/observations')) {
          return upgraded ? new Response(JSON.stringify({ processed: 1 }), { status: 200 }) : new Response('Not Found', { status: 404 })
        }
        if (s.endsWith('/api/v1/telemetry/events/batch')) {
          const body = JSON.parse(requestBodyText(init)) as { batchId: string; events: Array<{ eventId: string }> }
          return new Response(
            JSON.stringify({
              protocolVersion: 1,
              batchId: body.batchId,
              acceptedEventIds: body.events.map(e => e.eventId),
              duplicateEventIds: [],
              rejectedEvents: [],
              serverProtocolCapabilities: upgraded ? ['identity_scope_v1'] : [],
              serverTime: '2026-12-29T04:00:00Z',
            }),
            { status: 200 },
          )
        }
        return new Response('unexpected', { status: 500 })
      })

      const scheduler = new TelemetrySyncScheduler({
        store,
        policy: {
          ...DEFAULT_TELEMETRY_SYNC_POLICY,
          enabled: true,
          endpointUrl: 'https://telemetry.example.test/api/v1/telemetry/events/batch',
          enableCompression: false,
        },
        fetchImpl: mockFetch,
      })

      // 1. Legacy server -> holds actor event pending (0 quarantined)
      const run1 = await scheduler.runSync('manual')
      expect(run1.status).toBe('failed')
      expect(run1.error).toBe('IDENTITY_SERVER_UPGRADE_REQUIRED')
      expect((await store.getCounts()).pendingCount).toBe(1)
      expect((await store.getCounts()).quarantinedCount).toBe(0)

      // 2. Server upgrades -> next manual sync probes /config, flushes obs, uploads event cleanly
      upgraded = true
      const run2 = await scheduler.runSync('manual')
      expect(run2.status).toBe('synced')
      expect(run2.acceptedCount).toBe(1)
      expect((await store.getCounts()).pendingCount).toBe(0)
      expect((await store.getCounts()).acknowledgedCount).toBe(1)
      expect(await store.claimPendingIdentityObservations()).toHaveLength(0)
    } finally {
      await store.close()
    }
  })

  it('R4: splits mid-session SCHEMA_INVALID on mixed batch, guards runRemoteFlushCommand, and falls back on 422 in poller/reconciler', async () => {
    const store = new TelemetryOutboxStore({ indexedDB: new IDBFactory(), getOrganizationId: () => 'O1' })
    try {
      await store.getOrCreateInstallation()
      await store.appendEventsBatch([
        {
          eventId: 'ev-leg-1',
          eventType: 'workflow.started',
          severity: 'info',
          source: 'extension',
          workflow: { workflowId: 'publicationIntake', runId: 'r-mix' },
          trace: { traceId: 't-mix' },
          outcome: { status: 'started', certainty: 'not_applicable' },
        },
        {
          eventId: 'ev-id-1',
          eventType: 'workflow.completed',
          severity: 'info',
          source: 'extension',
          actor: {
            sourceSystemId: 'large',
            subjectRef: 'sref_mix',
            bindingVersion: 1,
            attributionState: 'pending_mapping',
          },
          workflow: { workflowId: 'publicationIntake', runId: 'r-mix' },
          trace: { traceId: 't-mix' },
          outcome: { status: 'success', certainty: 'confirmed' },
        },
      ])

      const batchFetch: typeof fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        const s = requestUrl(url)
        if (s.endsWith('/api/v1/telemetry/events/batch')) {
          const body = JSON.parse(requestBodyText(init)) as { batchId: string }
          return new Response(
            JSON.stringify({
              protocolVersion: 1,
              batchId: body.batchId,
              acceptedEventIds: ['ev-leg-1'],
              duplicateEventIds: [],
              rejectedEvents: [{ eventId: 'ev-id-1', errorCode: 'SCHEMA_INVALID', reason: 'unknown actor field', permanent: true }],
              serverTime: '2026-12-29T04:00:00Z',
            }),
            { status: 200 },
          )
        }
        return new Response('unexpected', { status: 500 })
      })

      const scheduler = new TelemetrySyncScheduler({
        store,
        policy: {
          ...DEFAULT_TELEMETRY_SYNC_POLICY,
          enabled: true,
          endpointUrl: 'https://telemetry.example.test/api/v1/telemetry/events/batch',
          enableCompression: false,
        },
        fetchImpl: batchFetch,
      })

      // Mixed batch: legacy event ACKed, identity event kept pending (NOT quarantined!)
      const mixRes = await scheduler.runSync('manual')
      expect(mixRes.status).toBe('failed')
      expect(mixRes.error).toBe('IDENTITY_SERVER_UPGRADE_REQUIRED')
      const countsAfterMix = await store.getCounts()
      expect(countsAfterMix.acknowledgedCount).toBe(1)
      expect(countsAfterMix.pendingCount).toBe(1)
      expect(countsAfterMix.quarantinedCount).toBe(0)

      // runRemoteFlushCommand respects unsupported state and holds identity event pending
      const flushRes = await scheduler.runRemoteFlushCommand({
        command: {
          commandId: 'cmd-r4',
          type: 'FLUSH_PENDING',
          protocolVersion: 1,
          issuedAt: '2026-12-29T04:00:00Z',
          leaseGeneration: 1,
          leaseUntil: '2026-12-29T05:00:00Z',
          expiresAt: '2026-12-29T06:00:00Z',
          attempt: 1,
          policyRevision: 1,
          filter: { workflowIds: [] },
        },
        syncSessionId: 'ss-r4',
        maxBatchEvents: 10,
        maxBatchBytes: 64 * 1024,
        shouldContinue: () => true,
      })
      expect(flushRes.status).toBe('failed')
      expect(flushRes.errorCode).toBe('IDENTITY_SERVER_UPGRADE_REQUIRED')
      expect((await store.getCounts()).quarantinedCount).toBe(0)

      // Poller 422 fallback strips supportedCapabilities
      const claimBodies: Array<Record<string, unknown>> = []
      const pollerFetch: typeof fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(requestBodyText(init)) as Record<string, unknown>
        claimBodies.push(body)
        if ('supportedCapabilities' in body) {
          return new Response('unprocessable', { status: 422 })
        }
        return new Response(null, { status: 204 })
      })
      await store.updateSyncState({ serverIdentityProtocol: 'unknown' })
      let pollNowMs = Date.now()
      const activity = new PluginActivityCoordinator({
        storage: new MemoryActivityStorageAdapter(),
        now: () => pollNowMs,
        isOnline: () => true,
        isPolicyEligible: () => true,
      })
      await activity.hydrateAndRecover()
      activity.setSyncState('IDLE')
      const poller = new RemoteSyncCommandPoller({
        store,
        scheduler,
        activityCoordinator: activity,
        getServerBaseUrl: async () => 'https://telemetry.example.test',
        getAuthToken: async () => 'tok',
        getRemotePolicy: () => ({
          enabled: true,
          pollIntervalMinutes: 30,
          idleGraceSeconds: 0,
          busyRecheckMinutes: 5,
          maxRetries: 3,
          defaultTtlMinutes: 240,
          maxBatchEvents: 50,
          maxBatchBytes: 64 * 1024,
          allowedCommandTypes: ['FLUSH_PENDING', 'RECONCILE_RETAINED'],
        }),
        getAckRetentionMs: () => 86_400_000,
        fetchImpl: pollerFetch,
        now: () => pollNowMs,
        scheduleAlarm: () => undefined,
      })
      pollNowMs += 125_000
      await store.updateRemoteCommandState({ nextPollAtMs: 1, activeCommand: null })
      const pollRes = await poller.tick()
      expect(pollRes.action).toBe('no_command')
      expect(claimBodies).toHaveLength(2)
      expect('supportedCapabilities' in claimBodies[0]).toBe(true)
      expect('supportedCapabilities' in claimBodies[1]).toBe(false)

      // Reconciler 422 fallback strips identity fields on legacy command
      const recBodies: Array<{ eventRefs: Array<Record<string, unknown>> }> = []
      const recFetch: typeof fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(requestBodyText(init)) as { eventRefs: Array<Record<string, unknown>> }
        recBodies.push(body)
        if (body.eventRefs.some(r => 'subjectRef' in r)) {
          return new Response('unprocessable', { status: 422 })
        }
        return new Response(JSON.stringify({ counts: { existing: 1 }, recoverableMissingEventIds: [] }), { status: 200 })
      })
      await store.updateSyncState({ serverIdentityProtocol: 'unknown' })
      const recRes = await runRetainedReconciliation({
        command: {
          commandId: 'cmd-rec-r4',
          type: 'RECONCILE_RETAINED',
          protocolVersion: 1,
          issuedAt: '2026-12-29T04:00:00Z',
          leaseGeneration: 1,
          leaseUntil: '2026-12-29T05:00:00Z',
          expiresAt: '2026-12-29T06:00:00Z',
          attempt: 1,
          policyRevision: 1,
          filter: { workflowIds: [] },
        },
        store,
        scheduler,
        serverBaseUrl: 'https://telemetry.example.test',
        getAuthToken: async () => 'tok',
        ackRetentionMs: 86_400_000,
        fetchImpl: recFetch,
        shouldContinue: () => true,
      })
      expect(recRes.status).toBe('succeeded')
      expect(recBodies).toHaveLength(2)
      expect(recBodies[1].eventRefs.every(r => !('subjectRef' in r))).toBe(true)
    } finally {
      await store.close()
    }
  })

  it('R8: stamps appendEvent, quarantines pending/in_flight/acknowledged, and fails closed on enroll/autoEnroll', async () => {
    const store = new TelemetryOutboxStore({ indexedDB: new IDBFactory(), getOrganizationId: () => 'O1' })
    try {
      await store.getOrCreateInstallation()
      // Single appendEvent MUST stamp organizationId & enrollmentGeneration
      const singleRec = await store.appendEvent({
        eventId: 'org1-single',
        eventType: 'workflow.started',
        severity: 'info',
        source: 'extension',
        workflow: { workflowId: 'publicationIntake', runId: 'r1' },
        trace: { traceId: 't1' },
        outcome: { status: 'started', certainty: 'not_applicable' },
      })
      expect(singleRec?.organizationId).toBe('O1')
      expect(singleRec?.enrollmentGeneration).toBe(1)

      await store.appendEvent({
        eventId: 'org1-ack',
        eventType: 'workflow.completed',
        severity: 'info',
        source: 'extension',
        workflow: { workflowId: 'publicationIntake', runId: 'r1' },
        trace: { traceId: 't1' },
        outcome: { status: 'success', certainty: 'confirmed' },
      })
      const claimed = await store.claimPendingBatch({ maxEvents: 1, maxBytes: 64 * 1024 })
      expect(claimed).not.toBeNull()
      await store.settleBatch(claimed!.batch.batchId, {
        acceptedEventIds: [claimed!.events[0].eventId],
        duplicateEventIds: [],
        rejectedEvents: [],
      })
      await store.enqueueIdentityObservation({
        observationId: 'obs-org1',
        sourceSystemId: 'large',
        subjectRef: 'sref-org1',
      })

      const q = await store.quarantineForOrgChange('O2')
      expect(q.quarantinedEvents).toBe(2)

      const counts = await store.getCounts()
      expect(counts.pendingCount).toBe(0)
      expect(counts.inFlightCount).toBe(0)
      expect(counts.acknowledgedCount).toBe(0)
      expect(counts.quarantinedCount).toBe(2)

      expect((await store.scanRetainedEventRefsPage({ filter: { workflowIds: [] } })).refs).toHaveLength(0)
      expect(await store.claimExplicitEventIdsForRepair(['org1-single', 'org1-ack'])).toBeNull()
      expect(await store.claimPendingIdentityObservations()).toHaveLength(0)

      // Fail-closed enroll & autoEnroll when quarantine throws
      await saveTelemetryConfig({
        serverBaseUrl: 'https://telemetry.example.test',
        installationId: 'inst-r8',
        organizationId: 'O1',
        enrollmentStatus: 'enrolled',
      })
      const failingStore = {
        getOrCreateInstallation: vi.fn(async () => ({
          id: 'singleton',
          installationId: 'inst-r8',
          createdAtMs: 0,
          nextSequence: 1,
          extensionVersion: '2.5.0',
          compatibilityTarget: 'chrome114+',
          enrolled: true,
          organizationId: 'O1',
          enrollmentGeneration: 1,
        })),
        quarantineForOrgChange: vi.fn(async () => {
          throw new Error('idb_tx_aborted')
        }),
        setInstallationOrganization: vi.fn(async () => undefined),
      } as unknown as TelemetryOutboxStore
      const enrollFetch: typeof fetch = async () =>
        new Response(
          JSON.stringify({ installationId: 'inst-r8', organizationId: 'O2', token: 'new-secret-tok' }),
          { status: 200 },
        )
      const enrollRes = await enrollInstallation({
        serverBaseUrl: 'https://telemetry.example.test',
        installationId: 'inst-r8',
        enrollmentToken: 'tok-123',
        store: failingStore,
        fetchImpl: enrollFetch,
      })
      expect(enrollRes.ok).toBe(false)

      const autoRes = await autoEnrollInstallation({
        serverBaseUrl: 'https://telemetry.example.test',
        installationId: 'inst-r8',
        store: failingStore,
        fetchImpl: enrollFetch,
      })
      expect(autoRes.ok).toBe(false)
    } finally {
      await store.close()
    }
  })

  it('CR-01: freezes enrollmentScope on queued events & identity observations across org switch', async () => {
    let currentOrg = 'O1'
    const store = new TelemetryOutboxStore({ indexedDB: new IDBFactory(), getOrganizationId: () => currentOrg })
    try {
      await store.getOrCreateInstallation()
      // Queue 115 events tagged with O1 scope snapshot
      const oldScope = { organizationId: 'O1', enrollmentGeneration: 1 }
      for (let i = 0; i < 115; i += 1) {
        await store.appendEvent({
          eventId: `cr01-ev-${i}`,
          eventType: 'workflow.started',
          severity: 'info',
          source: 'extension',
          enrollmentScope: oldScope,
          workflow: { workflowId: 'publicationIntake', runId: 'run-cr01' },
          trace: { traceId: 'trc-cr01' },
          outcome: { status: 'started', certainty: 'not_applicable' },
        })
      }

      // Begin org switch -> subsequent writes with old scope MUST be quarantined, not stamped O2
      store.beginOrgSwitch()
      await store.appendEvent({
        eventId: 'cr01-late-during-switch',
        eventType: 'workflow.completed',
        severity: 'info',
        source: 'extension',
        enrollmentScope: oldScope,
        workflow: { workflowId: 'publicationIntake', runId: 'run-cr01' },
        trace: { traceId: 'trc-cr01' },
        outcome: { status: 'success', certainty: 'confirmed' },
      })

      await store.quarantineForOrgChange('O2')
      currentOrg = 'O2'

      // Late batch with old O1 scope after switch MUST be quarantined, not stamped O2
      await store.appendEventsBatch([
        {
          eventId: 'cr01-late-batch',
          eventType: 'workflow.completed',
          severity: 'info',
          source: 'extension',
          enrollmentScope: oldScope,
          workflow: { workflowId: 'publicationIntake', runId: 'run-cr01' },
          trace: { traceId: 'trc-cr01' },
          outcome: { status: 'success', certainty: 'confirmed' },
        },
      ])

      // Late identity observation with old O1 scope MUST be dropped/quarantined
      await store.enqueueIdentityObservation({
        observationId: 'cr01-obs-old',
        sourceSystemId: 'large',
        subjectRef: 'sref-old',
        enrollmentScope: oldScope,
      })

      const counts = await store.getCounts()
      expect(counts.pendingCount).toBe(0)
      expect(counts.quarantinedCount).toBe(117)
      expect(await store.claimPendingIdentityObservations()).toHaveLength(0)

      // Fresh O2 event is accepted into pending under O2 gen 2
      const fresh = await store.appendEvent({
        eventId: 'cr01-fresh-o2',
        eventType: 'workflow.started',
        severity: 'info',
        source: 'extension',
        enrollmentScope: { organizationId: 'O2', enrollmentGeneration: 2 },
        workflow: { workflowId: 'publicationIntake', runId: 'run-o2' },
        trace: { traceId: 'trc-o2' },
        outcome: { status: 'started', certainty: 'not_applicable' },
      })
      expect(fresh?.organizationId).toBe('O2')
      expect(fresh?.enrollmentGeneration).toBe(2)
      expect((await store.getCounts()).pendingCount).toBe(1)
    } finally {
      await store.close()
    }
  })

  it('CR-07: observer defaults missing businessPeriod to all and omits outcomeKey when count > 1', async () => {
    const store = new TelemetryOutboxStore({ indexedDB: new IDBFactory(), getOrganizationId: () => 'O1' })
    try {
      const pendingWrites: Promise<unknown>[] = []
      const snapshotStore = new MeasurementSnapshotStore()
      const wfId = 'cr07_test_wf'
      snapshotStore.bind('run-cr07', {
        workflowId: wfId,
        measurementVersion: 1,
        profileId: 'document-recognition',
        profileVersion: 1,
        plan: {
          workflowId: wfId,
          categoryId: 'test',
          runtimeType: 'standalone',
          operationType: 'write',
          profileId: 'document-recognition',
          profileVersion: 1,
          measurementVersion: 1,
          lifecycleEnabled: true,
          stepObservationEnabled: false,
          apiObservationEnabled: false,
          businessMeasurementEnabled: true,
          businessUnit: 'publication_notice',
          businessUnitLabel: '件',
          primaryMetric: 'intake_count',
          metrics: [
            {
              metricId: 'intake_count',
              unit: 'publication_notice',
              unitLabel: '件',
              aggregation: 'sum',
              confirmation: 'receipt_required',
              measurementVersion: 1,
            },
          ],
          legacyWorkflowIds: [],
          supportedEvents: ['business.item.result'],
          resolutionSource: 'workflow',
          warnings: [],
        },
      })
      const obs = createTelemetryWorkflowObserver({
        snapshotStore,
        emit: ev => {
          pendingWrites.push(store.appendEvent(ev))
        },
      })
      const makeCtx = (startedAt: string) => ({
        workflowId: wfId,
        runId: 'run-cr07',
        rootRunId: 'run-cr07',
        traceId: 'trc-cr07',
        attemptId: 'att-1',
        startedAt,
        startedAtMs: Date.parse(startedAt),
        trigger: 'manual' as const,
        source: 'page' as const,
        identitySnapshot: {
          version: 1 as const,
          sourceSystemId: 'large',
          subjectRef: 'sref_cr07',
          bindingVersion: 1,
          state: 'resolved' as const,
          capturedAt: startedAt,
          evidenceSource: 'easy_session' as const,
        },
      })
      // Single item without explicit businessPeriod in Dec -> defaults to 'all' and derives ok_v1_...
      void obs.onWorkflowEvent({
        type: 'business.item.result',
        context: makeCtx('2026-12-29T04:00:00Z'),
        result: { resultStatus: 'confirmed', outcome: 'verified', count: 1, businessItemId: 'item-1', operationId: 'op-dec' },
      })
      // Same single item in Jan without explicit businessPeriod -> MUST produce identical outcomeKey
      void obs.onWorkflowEvent({
        type: 'business.item.result',
        context: makeCtx('2027-01-05T04:00:00Z'),
        result: { resultStatus: 'confirmed', outcome: 'verified', count: 1, businessItemId: 'item-1', operationId: 'op-jan' },
      })
      // Aggregate count > 1 with businessItemId -> MUST omit outcomeKey
      void obs.onWorkflowEvent({
        type: 'business.item.result',
        context: makeCtx('2026-12-29T04:00:00Z'),
        result: { resultStatus: 'confirmed', outcome: 'verified', count: 25, businessItemId: 'item-agg', operationId: 'op-agg' },
      })
      await Promise.all(pendingWrites)
      const claimed = await store.claimPendingBatch({ maxEvents: 10, maxBytes: 128 * 1024 })
      const dec = claimed!.events.find(e => e.attributes?.operationId === 'op-dec')
      const jan = claimed!.events.find(e => e.attributes?.operationId === 'op-jan')
      const agg = claimed!.events.find(e => e.attributes?.operationId === 'op-agg')
      expect(OUTCOME_KEY_RE.test(String(dec?.attributes?.outcomeKey))).toBe(true)
      expect(jan?.attributes?.outcomeKey).toBe(dec?.attributes?.outcomeKey)
      expect(agg?.attributes?.outcomeKey).toBeUndefined()
    } finally {
      await store.close()
    }
  })
})

import { describe, expect, it } from 'vitest'
import { IDBFactory } from 'fake-indexeddb'
import { TelemetryOutboxStore } from '../../../src/telemetry/persistence/indexed-db'
import { TELEMETRY_DB_VERSION } from '../../../src/telemetry/contracts/events'

describe('Phase 12.5 IDB v3, identityScope filter & cross-org quarantine (T22-T24, T37, T40)', () => {
  it('upgrades DB to v3 and persists identity bindings & observations', async () => {
    expect(TELEMETRY_DB_VERSION).toBe(3)
    const store = new TelemetryOutboxStore({ indexedDB: new IDBFactory() })
    await store.saveIdentityBinding({ key: 'O1\u0000large\u0000sub1', subjectRef: 'sref_1', bindingVersion: 1 })
    const loaded = await store.getIdentityBinding<{ subjectRef: string }>('O1\u0000large\u0000sub1')
    expect(loaded?.subjectRef).toBe('sref_1')

    await store.enqueueIdentityObservation({ observationId: 'obs_1', subjectRef: 'sref_1' })
    const pending = await store.claimPendingIdentityObservations<{ observationId: string }>(10)
    expect(pending.map(p => p.observationId)).toEqual(['obs_1'])
    await store.ackIdentityObservations(['obs_1'])
    expect(await store.claimPendingIdentityObservations(10)).toHaveLength(0)
    await store.close()
  })

  it('T23/T37/T40: remote identityScope strictly isolates A from B and rejects empty clauses', async () => {
    const store = new TelemetryOutboxStore({ indexedDB: new IDBFactory() })
    const mk = (id: string, subjectRef: string, dref: string, occurredAt: string) => ({
      eventId: id,
      occurredAt,
      eventType: 'workflow.started' as const,
      severity: 'info' as const,
      source: 'extension' as const,
      actor: {
        sourceSystemId: 'large',
        subjectRef,
        bindingVersion: 1,
        departmentObservationRef: dref,
        attributionState: 'resolved' as const,
      },
      workflow: { workflowId: 'publicationIntake', runId: `r-${id}` },
    })

    await store.appendEvent(mk('ev-A1', 'sref_A', 'dobs_P', '2026-12-28T01:00:00Z'))
    await store.appendEvent(mk('ev-B1', 'sref_B', 'dobs_Q', '2026-12-28T02:00:00Z'))
    await store.appendEvent(mk('ev-A2', 'sref_A', 'dobs_Q', '2026-12-28T03:00:00Z'))

    // Only A in dobs_P allowed -> must ONLY match ev-A1 (never ev-B1 or ev-A2!)
    const cohortA = await store.captureFilteredCohort('cmd-A', {
      workflowIds: [],
      identityScope: {
        scopeVersion: 1,
        match: 'any_clause',
        clauses: [{ subjectRef: 'sref_A', bindingVersion: 1, departmentObservationRefs: ['dobs_P'] }],
      },
    })
    expect(cohortA.targetEventIds).toEqual(['ev-A1'])

    // Empty clauses -> matches NOTHING (never widens to device-wide!)
    const cohortEmpty = await store.captureFilteredCohort('cmd-empty', {
      workflowIds: [],
      identityScope: { scopeVersion: 1, match: 'any_clause', clauses: [] },
    })
    expect(cohortEmpty.targetEventIds).toEqual([])
    await store.close()
  })

  it('T24: quarantineForOrgChange isolates old pending events and clears old bindings', async () => {
    const store = new TelemetryOutboxStore({ indexedDB: new IDBFactory() })
    await store.saveIdentityBinding({ key: 'O1\u0000large\u0000sub1', subjectRef: 'sref_old' })
    await store.appendEvent({
      eventId: 'ev-old-org',
      occurredAt: '2026-12-28T01:00:00Z',
      eventType: 'workflow.started',
      severity: 'info',
      source: 'extension',
      workflow: { workflowId: 'publicationIntake', runId: 'r-old' },
    })

    const res = await store.quarantineForOrgChange('O2')
    expect(res.quarantinedEvents).toBe(1)
    expect(res.clearedBindings).toBe(1)
    const counts = await store.getCounts()
    expect(counts.pendingCount).toBe(0)
    expect(counts.quarantinedCount).toBe(1)
    expect(await store.getIdentityBinding('O1\u0000large\u0000sub1')).toBeNull()
    await store.close()
  })

  it('T22: upgrades legacy IDB v2 DB to v3 preserving existing records', async () => {
    const factory = new IDBFactory()
    const dbName = 'patmail-telemetry-v2-upgrade'
    await new Promise<void>((resolve, reject) => {
      const req = factory.open(dbName, 2)
      req.onupgradeneeded = () => {
        const db = req.result
        const ev = db.createObjectStore('events', { keyPath: 'eventId' })
        ev.createIndex('by_status', 'status', { unique: false })
        ev.createIndex('by_sequence', 'sequence', { unique: true })
        ev.createIndex('by_status_sequence', ['status', 'sequence'], { unique: false })
        ev.createIndex('by_acknowledged_at', 'acknowledgedAtMs', { unique: false })
        db.createObjectStore('sync_batches', { keyPath: 'batchId' })
        db.createObjectStore('sync_state', { keyPath: 'id' })
        db.createObjectStore('installations', { keyPath: 'id' })
        db.createObjectStore('workflow_run_state', { keyPath: 'runId' })
        db.createObjectStore('dead_letter_events', { keyPath: 'eventId' })
        db.createObjectStore('storage_health', { keyPath: 'id' })
        db.createObjectStore('remote_command_cohorts', { keyPath: 'commandId' })
        db.createObjectStore('remote_command_state', { keyPath: 'id' })
      }
      req.onsuccess = () => {
        const db = req.result
        const tx = db.transaction(['events'], 'readwrite')
        tx.objectStore('events').put({
          eventId: 'ev-legacy-v2',
          sequence: 1,
          status: 'pending',
          event: {
            schemaVersion: 1,
            eventId: 'ev-legacy-v2',
            installationId: 'D-V2',
            sequence: 1,
            occurredAt: '2026-12-27T01:00:00Z',
            eventType: 'workflow.started',
            severity: 'info',
            source: 'extension',
            release: {},
          },
          createdAtMs: 1000,
          updatedAtMs: 1000,
          attemptCount: 0,
        })
        tx.oncomplete = () => {
          db.close()
          resolve()
        }
        tx.onerror = () => reject(tx.error ?? new Error('idb_tx_failed'))
      }
      req.onerror = () => reject(req.error ?? new Error('idb_open_failed'))
    })

    const store = new TelemetryOutboxStore({ indexedDB: factory, dbName })
    await store.saveIdentityBinding({ key: 'O1\u0000large\u0000sub-v3', subjectRef: 'sref_v3', synced: false })
    const counts = await store.getCounts()
    expect(counts.pendingCount).toBe(1)
    await store.close()
  })

  it('scanRetainedEventRefsPage includes subjectRef/bindingVersion/departmentObservationRef and T50 flushIdentityOutbox handles 200 & 404', async () => {
    const store = new TelemetryOutboxStore({ indexedDB: new IDBFactory() })
    await store.appendEvent({
      eventId: 'ev-ref-1',
      occurredAt: '2026-12-28T01:00:00Z',
      eventType: 'workflow.started',
      severity: 'info',
      source: 'extension',
      actor: {
        sourceSystemId: 'large',
        subjectRef: 'sref_ref1',
        bindingVersion: 2,
        departmentObservationRef: 'dobs_P',
        attributionState: 'resolved',
      },
      workflow: { workflowId: 'publicationIntake', runId: 'r-ref-1' },
    })
    const page = await store.scanRetainedEventRefsPage({
      filter: { workflowIds: [] },
    })
    expect(page.refs).toHaveLength(1)
    expect(page.refs[0].subjectRef).toBe('sref_ref1')
    expect(page.refs[0].bindingVersion).toBe(2)
    expect(page.refs[0].departmentObservationRef).toBe('dobs_P')

    const { TelemetrySyncScheduler } = await import('../../../src/telemetry/sync/scheduler')
    await store.saveIdentityBinding({ key: 'O1\u0000large\u0000s1', subjectRef: 'sref_ref1', synced: false })
    await store.enqueueIdentityObservation({ observationId: 'obs_t50_1', subjectRef: 'sref_ref1' })

    // Old server 404 -> graceful fallback, observation retained
    const sched404 = new TelemetrySyncScheduler({
      store,
      policy: { enabled: true, endpointUrl: 'http://127.0.0.1/api/v1/telemetry/events/batch' },
      fetchImpl: async () => new Response('Not Found', { status: 404 }),
    })
    const r404 = await sched404.flushIdentityOutbox()
    expect(r404.unsupported).toBe(true)
    expect(r404.sent).toBe(0)
    expect(await store.claimPendingIdentityObservations(10)).toHaveLength(1)

    // New server 200 -> acked and binding marked synced
    const sched200 = new TelemetrySyncScheduler({
      store,
      policy: { enabled: true, endpointUrl: 'http://127.0.0.1/api/v1/telemetry/events/batch' },
      fetchImpl: async () => new Response(JSON.stringify({ processed: 1 }), { status: 200 }),
    })
    const r200 = await sched200.flushIdentityOutbox()
    expect(r200.sent).toBe(1)
    expect(await store.claimPendingIdentityObservations(10)).toHaveLength(0)
    const b = await store.getIdentityBinding<{ synced: boolean }>('O1\u0000large\u0000s1')
    expect(b?.synced).toBe(true)
    await store.close()
  })

  it('T17: DownloadReceiptCoordinator preserves original actor on late download receipt after account switch', async () => {
    const { DownloadReceiptCoordinator } = await import('../../../src/telemetry/receipts/download-receipt')
    const emitted: Array<{ actor?: { subjectRef?: string }; eventType: string }> = []
    const coord = new DownloadReceiptCoordinator({
      emit: ev => {
        emitted.push({ eventType: ev.eventType, actor: ev.actor })
      },
    })
    await coord.registerPending({
      operationId: 'op-t17',
      runId: 'run-t17',
      traceId: 'trc-t17',
      workflowId: 'publicationIntake',
      metricId: 'default',
      businessUnit: 'publication_notice',
      measurementVersion: 1,
      downloadId: 42,
      actor: { sourceSystemId: 'large', subjectRef: 'sref_orig_A', bindingVersion: 1, attributionState: 'resolved' },
    })
    const status = await coord.applyReceipt('op-t17', 'download_completed')
    expect(status).toBe('applied')
    expect(emitted).toHaveLength(1)
    expect(emitted[0].actor?.subjectRef).toBe('sref_orig_A')
  })
})

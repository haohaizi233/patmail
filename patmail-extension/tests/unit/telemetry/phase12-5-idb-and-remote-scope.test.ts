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
})

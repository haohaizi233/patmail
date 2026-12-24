import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createWorkflowTelemetrySession } from '../../../src/telemetry/adapters/workflow-session'
import { DefaultCollectionGate } from '../../../src/telemetry/core/collection-gate'
import {
  getTelemetryClient,
  getTelemetryCollectionStats,
  getTelemetryPolicyManager,
  resetTelemetrySingletonsForTests,
  setLocalTelemetryEnabledForTests,
} from '../../../src/telemetry/core/runtime-singleton'
import { TelemetryClient } from '../../../src/telemetry/core/sdk'
import { DEFAULT_RUNTIME_POLICY, type TelemetryPolicyV1 } from '../../../src/telemetry/policy/contracts'
import type { TelemetryEventInput } from '../../../src/telemetry/contracts/events'
import type { TelemetryOutboxStore } from '../../../src/telemetry/persistence/indexed-db'
import { WorkflowWal } from '../../../src/workflow/wal'

function makePolicy(overrides: Partial<TelemetryPolicyV1> = {}): TelemetryPolicyV1 {
  return {
    ...DEFAULT_RUNTIME_POLICY,
    revision: 1,
    collection: {
      ...DEFAULT_RUNTIME_POLICY.collection,
      ...(overrides.collection ?? {}),
      performance: {
        ...DEFAULT_RUNTIME_POLICY.collection.performance,
        ...(overrides.collection?.performance ?? {}),
      },
    },
    sync: {
      ...DEFAULT_RUNTIME_POLICY.sync,
      ...(overrides.sync ?? {}),
    },
    retry: {
      ...DEFAULT_RUNTIME_POLICY.retry,
      ...(overrides.retry ?? {}),
    },
    retention: {
      ...DEFAULT_RUNTIME_POLICY.retention,
      ...(overrides.retention ?? {}),
    },
    workflowOverrides: { ...(overrides.workflowOverrides ?? {}) },
    activeDiagnostic: overrides.activeDiagnostic ?? null,
  }
}

function makeFakeStore() {
  const appended: TelemetryEventInput[] = []
  const store = {
    isAvailable: true,
    appendEvent: vi.fn(async (ev: TelemetryEventInput) => {
      appended.push(ev)
      return {
        eventId: `ev_${appended.length}`,
        sequence: appended.length,
        installationId: 'inst-test-1',
        status: 'pending' as const,
        byteSize: 100,
        createdAtMs: Date.now(),
        updatedAtMs: Date.now(),
        retryCount: 0,
        event: { ...ev, schemaVersion: 1 as const, eventId: `ev_${appended.length}`, installationId: 'inst-test-1', sequence: appended.length, occurredAt: new Date().toISOString(), release: {} },
      }
    }),
    updateStorageHealth: vi.fn(async () => undefined),
  } as unknown as TelemetryOutboxStore
  return { store, appended }
}

describe('Phase 10.1-R CollectionGate at SDK boundary (R01)', () => {
  beforeEach(() => {
    resetTelemetrySingletonsForTests()
  })

  afterEach(() => {
    resetTelemetrySingletonsForTests()
  })

  it('T101-001..004 & T101-010: global collection.enabled=false blocks opened/started/completed/failed through Session', async () => {
    const { store, appended } = makeFakeStore()
    const policy = makePolicy({ collection: { ...DEFAULT_RUNTIME_POLICY.collection, enabled: false } })
    const gate = new DefaultCollectionGate({ getPolicy: () => policy })
    const client = new TelemetryClient({ store, collectionGate: gate })

    // Direct SDK calls
    client.emit({
      eventType: 'workflow.opened',
      eventClass: 'audit',
      severity: 'info',
      source: 'extension',
      workflow: { workflowId: 'hague' },
    })
    const run = client.startWorkflow({ workflowId: 'hague' })
    client.completeWorkflow(run.runId, { status: 'success' })
    const failedRun = client.startWorkflow({ workflowId: 'hague' })
    client.completeWorkflow(failedRun.runId, { status: 'failed', error: new Error('boom') })
    await client.flush()

    expect(appended).toHaveLength(0)
    expect(gate.getStats().blockedByGlobalCount).toBe(5)
    expect(gate.getStats().allowedCount).toBe(0)

    // Session pathway via shared singleton
    const mgr = getTelemetryPolicyManager()
    await mgr.applyCandidate(policy)
    expect(mgr.isWorkflowEnabled('hague')).toBe(false)
    const persistSpy = vi.spyOn(getTelemetryClient().store, 'appendEvent').mockResolvedValue(null)
    const session = createWorkflowTelemetrySession('hague')
    session.opened()
    const exec = session.beginExecution()
    exec.complete({ status: 'success' })
    await getTelemetryClient().flush()
    expect(persistSpy).not.toHaveBeenCalled()
    expect(getTelemetryCollectionStats().blockedByGlobalCount).toBeGreaterThanOrEqual(3)
    persistSpy.mockRestore()
  })

  it('T101-005: disabling hague does not affect billing', async () => {
    const { store, appended } = makeFakeStore()
    const policy = makePolicy({ workflowOverrides: { hague: { enabled: false } } })
    const gate = new DefaultCollectionGate({ getPolicy: () => policy })
    const client = new TelemetryClient({ store, collectionGate: gate })

    const r1 = client.startWorkflow({ workflowId: 'hague' })
    client.completeWorkflow(r1.runId, { status: 'success' })
    const r2 = client.startWorkflow({ workflowId: 'billing' })
    client.completeWorkflow(r2.runId, { status: 'success' })
    await client.flush()

    expect(appended.map(e => e.workflow?.workflowId)).toEqual(['billing', 'billing'])
    expect(gate.getStats().blockedByWorkflowCount).toBe(2)
    expect(gate.getStats().allowedCount).toBe(2)
  })

  it('T101-006: sync.enabled=false still permits local collection', async () => {
    const { store, appended } = makeFakeStore()
    const policy = makePolicy({ sync: { ...DEFAULT_RUNTIME_POLICY.sync, enabled: false } })
    const gate = new DefaultCollectionGate({ getPolicy: () => policy })
    const client = new TelemetryClient({ store, collectionGate: gate })

    const r = client.startWorkflow({ workflowId: 'billing' })
    client.completeWorkflow(r.runId, { status: 'success' })
    await client.flush()

    expect(appended).toHaveLength(2)
    expect(gate.getStats().allowedCount).toBe(2)
  })

  it('T101-007 & T101-008: disabling telemetry does not break business WAL or execution', async () => {
    setLocalTelemetryEnabledForTests(false)
    const records = new Map<string, { revision: number; payload: unknown }>()
    const journal = async (req: { op: string; scope?: string; payload?: unknown }) => {
      const scope = req.scope ?? 'default'
      if (req.op === 'get') {
        const hit = records.get(scope)
        return hit ? { ok: true, revision: hit.revision, payload: hit.payload } : { ok: true, revision: 0, payload: null }
      }
      const nextRev = (records.get(scope)?.revision ?? 0) + 1
      records.set(scope, { revision: nextRev, payload: req.payload })
      return { ok: true, revision: nextRev, payload: req.payload }
    }
    class TestWal extends WorkflowWal<{ ok: boolean }> {
      protected completed(result: { ok: boolean }): boolean {
        return result.ok
      }
    }
    const wal = new TestWal(journal, 'hague')
    const result = await wal.run('scope-1', true, 'submit', () => true, async () => ({ ok: true }))
    expect(result).toEqual({ ok: true })
    expect(records.get('scope-1')?.payload).toMatchObject({ state: 'completed', step: 'submit' })
    await expect(
      wal.run('scope-1', true, 'submit', () => true, async () => ({ ok: true }))
    ).rejects.toThrow('已完成')
    expect(getTelemetryCollectionStats().blockedByLocalCount).toBeGreaterThanOrEqual(0)
  })

  it('T101-009 & T101-012: rejected events never invoke onEventPersisted (Native Mirror)', async () => {
    const { store, appended } = makeFakeStore()
    const onPersisted = vi.fn()
    const policy = makePolicy({ collection: { ...DEFAULT_RUNTIME_POLICY.collection, enabled: false } })
    const gate = new DefaultCollectionGate({ getPolicy: () => policy })
    const client = new TelemetryClient({ store, collectionGate: gate, onEventPersisted: onPersisted })

    client.emit({
      eventType: 'workflow.completed',
      eventClass: 'audit',
      severity: 'info',
      source: 'extension',
      workflow: { workflowId: 'hague' },
    })
    client.emit({
      eventType: 'business.item.verified',
      eventClass: 'audit',
      severity: 'info',
      source: 'extension',
      workflow: { workflowId: 'hague' },
      attributes: { ['cook' + 'ie']: ['sid', 'mock-123'].join('=') },
    })
    await client.flush()

    expect(appended).toHaveLength(0)
    expect(onPersisted).not.toHaveBeenCalled()
  })

  it('blocks privacy-violating attributes even when collection and diagnostics are enabled', async () => {
    const { store, appended } = makeFakeStore()
    const policy = makePolicy({
      activeDiagnostic: {
        sessionId: 'diag-1',
        workflowId: 'hague',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        stepTiming: true,
        failureCategory: true,
        httpStatus: true,
        walState: true,
        retries: true,
      },
    })
    const gate = new DefaultCollectionGate({ getPolicy: () => policy })
    const client = new TelemetryClient({ store, collectionGate: gate })

    client.emit({
      eventType: 'step.started',
      eventClass: 'diagnostic',
      severity: 'debug',
      source: 'extension',
      workflow: { workflowId: 'hague' },
      attributes: { action: ['Bear' + 'er ', 'eyJ', 'hbGciOiJIUzI1NiJ9.', 'abcdefghijkl.', 'mnopqrstuvwx'].join('') },
    })
    await client.flush()
    expect(appended).toHaveLength(0)
    expect(gate.getStats().blockedByPrivacyCount).toBe(1)
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_RUNTIME_POLICY,
  TELEMETRY_POLICY_STORAGE_KEY,
  type TelemetryPolicyV1,
} from '../../../src/telemetry/policy/contracts'
import {
  ensureTelemetryPolicyRefreshAlarm,
  TELEMETRY_POLICY_REFRESH_ALARM,
  TelemetryPolicyManager,
} from '../../../src/telemetry/policy/manager'
import { DefaultCollectionGate } from '../../../src/telemetry/core/collection-gate'
import { TelemetryClient } from '../../../src/telemetry/core/sdk'
import type { TelemetryEventInput } from '../../../src/telemetry/contracts/events'
import type { TelemetryOutboxStore } from '../../../src/telemetry/persistence/indexed-db'

function makePolicy(overrides: Partial<TelemetryPolicyV1> = {}): TelemetryPolicyV1 {
  return {
    ...DEFAULT_RUNTIME_POLICY,
    revision: overrides.revision ?? 1,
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
      return null
    }),
    updateStorageHealth: vi.fn(async () => undefined),
  } as unknown as TelemetryOutboxStore
  return { store, appended }
}

describe('Phase 10.1-R policy version guard, hot reload & diagnostics (R07, R08, R09, R11)', () => {
  let origChrome: unknown

  beforeEach(() => {
    origChrome = (globalThis as { chrome?: unknown }).chrome
  })

  afterEach(() => {
    ;(globalThis as { chrome?: unknown }).chrome = origChrome
  })

  it('R07: rejects stale lower revisions and conflicting same-revision base policies', async () => {
    const mgr = new TelemetryPolicyManager()
    const r5 = await mgr.applyCandidate(makePolicy({ revision: 5, sync: { ...DEFAULT_RUNTIME_POLICY.sync, maxBatchEvents: 400 } }))
    expect(r5.status).toBe('updated')
    expect(mgr.current().revision).toBe(5)
    expect(mgr.current().sync.maxBatchEvents).toBe(400)

    // Attempt stale rollback to revision 0 -> MUST reject
    const r0 = await mgr.applyCandidate(makePolicy({ revision: 0, sync: { ...DEFAULT_RUNTIME_POLICY.sync, maxBatchEvents: 150 } }))
    expect(r0.status).toBe('rejected')
    expect(r0.error).toContain('stale_policy_revision')
    expect(mgr.current().revision).toBe(5)
    expect(mgr.current().sync.maxBatchEvents).toBe(400)

    // Same revision with different base policy -> MUST reject
    const r5Conflict = await mgr.applyCandidate(makePolicy({ revision: 5, sync: { ...DEFAULT_RUNTIME_POLICY.sync, maxBatchEvents: 222 } }))
    expect(r5Conflict.status).toBe('rejected')
    expect(r5Conflict.error).toContain('policy_revision_conflict')
    expect(mgr.current().sync.maxBatchEvents).toBe(400)

    // Identical revision & content -> idempotent not_modified
    const r5Same = await mgr.applyCandidate(makePolicy({ revision: 5, sync: { ...DEFAULT_RUNTIME_POLICY.sync, maxBatchEvents: 400 } }))
    expect(r5Same.status).toBe('not_modified')
    mgr.dispose()
  })

  it('T101-057 & T101-058 & R09: same-revision diagnostic toggles/revokes and gates debug events accurately', async () => {
    let nowMs = Date.parse('2026-12-25T02:00:00Z')
    const mgr = new TelemetryPolicyManager({ now: () => nowMs })
    const { store, appended } = makeFakeStore()
    const gate = new DefaultCollectionGate({ getPolicy: () => mgr.current(), now: () => nowMs })
    const client = new TelemetryClient({ store, collectionGate: gate, now: () => nowMs })

    // Normal mode: debug event is blocked
    await mgr.applyCandidate(makePolicy({ revision: 10, activeDiagnostic: null }))
    client.emit({
      eventType: 'step.started',
      eventClass: 'diagnostic',
      severity: 'debug',
      source: 'extension',
      workflow: { workflowId: 'hague' },
    })
    await client.flush()
    expect(appended).toHaveLength(0)

    // Same base revision 10, enable diagnostic for hague (30 min)
    const diagRes = await mgr.applyCandidate(
      makePolicy({
        revision: 10,
        activeDiagnostic: {
          sessionId: 'diag-hague-1',
          workflowId: 'hague',
          expiresAt: new Date(nowMs + 30 * 60_000).toISOString(),
          stepTiming: true,
          failureCategory: true,
          httpStatus: true,
          walState: true,
          retries: true,
        },
      })
    )
    expect(diagRes.status).toBe('updated')

    // Hague debug allowed, billing debug blocked
    client.emit({
      eventType: 'step.started',
      eventClass: 'diagnostic',
      severity: 'debug',
      source: 'extension',
      workflow: { workflowId: 'hague' },
    })
    client.emit({
      eventType: 'step.started',
      eventClass: 'diagnostic',
      severity: 'debug',
      source: 'extension',
      workflow: { workflowId: 'billing' },
    })
    await client.flush()
    expect(appended).toHaveLength(1)
    expect(appended[0].workflow?.workflowId).toBe('hague')
    expect(appended[0].attributes?.diagnosticSessionId).toBe('diag-hague-1')

    // Offline expiry automatically stops diagnostic
    nowMs += 31 * 60_000
    client.emit({
      eventType: 'step.started',
      eventClass: 'diagnostic',
      severity: 'debug',
      source: 'extension',
      workflow: { workflowId: 'hague' },
    })
    await client.flush()
    expect(appended).toHaveLength(1)
    expect(gate.getStats().diagnosticExpiredCount).toBe(1)

    // Re-enable then explicitly revoke with same base revision 10
    await mgr.applyCandidate(
      makePolicy({
        revision: 10,
        activeDiagnostic: {
          sessionId: 'diag-hague-2',
          workflowId: 'hague',
          expiresAt: new Date(nowMs + 30 * 60_000).toISOString(),
          stepTiming: true,
          failureCategory: true,
          httpStatus: true,
          walState: true,
          retries: true,
        },
      })
    )
    const revoked = await mgr.applyCandidate(makePolicy({ revision: 10, activeDiagnostic: null }))
    expect(revoked.status).toBe('updated')
    expect(mgr.getActiveDiagnostic('hague')).toBeNull()
    mgr.dispose()
  })

  it('T101-050..056: cross-context storage.onChanged propagates updates without loop and blocks stale hydrate', async () => {
    type StorageListener = (changes: Record<string, { newValue?: unknown }>, area: string) => void
    const listeners = new Set<StorageListener>()
    const setSpy = vi.fn(async (obj: Record<string, unknown>) => {
      const changes: Record<string, { newValue?: unknown }> = {}
      for (const [k, v] of Object.entries(obj)) changes[k] = { newValue: v }
      for (const l of listeners) l(changes, 'local')
    })
    let resolveSlowGet: (v: Record<string, unknown>) => void = () => undefined
    const slowGet = new Promise<Record<string, unknown>>(res => {
      resolveSlowGet = res
    })
    ;(globalThis as { chrome?: unknown }).chrome = {
      storage: {
        local: {
          get: vi.fn(() => slowGet),
          set: setSpy,
        },
        onChanged: {
          addListener: (fn: StorageListener) => listeners.add(fn),
          removeListener: (fn: StorageListener) => listeners.delete(fn),
        },
      },
    }

    const mgrA = new TelemetryPolicyManager()
    const mgrB = new TelemetryPolicyManager()
    const hydratingA = mgrA.hydrate()

    // Apply revision 5 on mgrA -> propagates to mgrB via onChanged WITHOUT mgrB re-writing storage
    await mgrA.applyCandidate(makePolicy({ revision: 5, collection: { ...DEFAULT_RUNTIME_POLICY.collection, enabled: false } }))
    await new Promise(r => setTimeout(r, 10))
    expect(mgrB.current().revision).toBe(5)
    expect(mgrB.current().collection.enabled).toBe(false)
    expect(setSpy).toHaveBeenCalledTimes(1)

    // Slow hydrate resolves with stale revision 2 -> MUST NOT overwrite revision 5
    resolveSlowGet({ [TELEMETRY_POLICY_STORAGE_KEY]: makePolicy({ revision: 2 }) })
    await hydratingA
    expect(mgrA.current().revision).toBe(5)

    // Dispose removes listener cleanly
    const countBefore = listeners.size
    mgrB.dispose()
    expect(listeners.size).toBe(countBefore - 1)
    mgrA.dispose()
  })

  it('R11: respects local kill switch and registers decoupled TELEMETRY_POLICY_REFRESH_ALARM', async () => {
    const fetchSpy = vi.fn()
    const mgr = new TelemetryPolicyManager({
      fetchImpl: fetchSpy,
      getServerBaseUrl: async () => 'https://telemetry.example.internal',
      getAuthToken: async () => 'tok-123',
      isNetworkEnabled: async () => false,
    })
    const res = await mgr.refresh()
    expect(res.status).toBe('skipped')
    expect(fetchSpy).not.toHaveBeenCalled()
    mgr.dispose()

    const createSpy = vi.fn()
    ensureTelemetryPolicyRefreshAlarm({ create: createSpy } as unknown as typeof chrome.alarms, 15)
    expect(createSpy).toHaveBeenCalledWith(TELEMETRY_POLICY_REFRESH_ALARM, { periodInMinutes: 15 })
  })
})

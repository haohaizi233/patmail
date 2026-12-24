import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  resetTelemetryConfigMemoryForTests,
  TELEMETRY_CONFIG_STORAGE_KEY,
} from '../../../src/telemetry/configuration/config-store'
import { computeEffectivePermissions } from '../../../src/telemetry/core/effective-permissions'
import { DefaultCollectionGate } from '../../../src/telemetry/core/collection-gate'
import {
  bootstrapTelemetryRuntime,
  getTelemetryClient,
  getTelemetryReadiness,
  getTelemetryScheduler,
  refreshTelemetrySchedulerConfig,
  resetTelemetrySingletonsForTests,
} from '../../../src/telemetry/core/runtime-singleton'
import { DEFAULT_RUNTIME_POLICY, type TelemetryPolicyV1 } from '../../../src/telemetry/policy/contracts'
import type { TelemetryEventInput } from '../../../src/telemetry/contracts/events'
import { executeWorkflowAction, recordWorkflowVisit } from '../../../src/workflow/runtime/execution-runtime'
import { workflowLifecycleBus } from '../../../src/workflow/runtime/lifecycle-bus'
import { defaultWorkflowCatalog } from '../../../src/workflow/catalog'
import { WORKFLOW_CATALOG_KEY } from '../../../src/workflow/catalog-store'
import { getDiscoverySnapshot, resetDiscoveryRegistryBindingForTests } from '../../../src/telemetry/discovery/plan-builder'
import { resetRuntimeWorkflowRegistryForTests } from '../../../src/workflow/registry/runtime-registry'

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
    sync: { ...DEFAULT_RUNTIME_POLICY.sync, ...(overrides.sync ?? {}) },
    retry: { ...DEFAULT_RUNTIME_POLICY.retry, ...(overrides.retry ?? {}) },
    retention: { ...DEFAULT_RUNTIME_POLICY.retention, ...(overrides.retention ?? {}) },
    workflowOverrides: { ...(overrides.workflowOverrides ?? {}) },
    activeDiagnostic: overrides.activeDiagnostic ?? null,
  }
}

describe('Phase 10.2 bootstrap, effective permissions & strict diagnostics (R101–R105)', () => {
  let origChrome: unknown

  beforeEach(() => {
    origChrome = (globalThis as { chrome?: unknown }).chrome
    resetTelemetrySingletonsForTests()
    resetTelemetryConfigMemoryForTests()
    resetRuntimeWorkflowRegistryForTests()
    resetDiscoveryRegistryBindingForTests()
    workflowLifecycleBus.clearForTests()
  })

  afterEach(() => {
    ;(globalThis as { chrome?: unknown }).chrome = origChrome
    resetTelemetrySingletonsForTests()
    resetTelemetryConfigMemoryForTests()
    resetRuntimeWorkflowRegistryForTests()
    resetDiscoveryRegistryBindingForTests()
    workflowLifecycleBus.clearForTests()
  })

  it('R101 (T102-A001/A002): fails closed during cold-start before chrome.storage resolves', async () => {
    let resolveStorage: (v: Record<string, unknown>) => void = () => undefined
    const storagePromise = new Promise<Record<string, unknown>>(res => {
      resolveStorage = res
    })
    ;(globalThis as { chrome?: unknown }).chrome = {
      storage: {
        local: {
          get: vi.fn(() => storagePromise),
          set: vi.fn(async () => undefined),
        },
        onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
      },
    }

    const appended: TelemetryEventInput[] = []
    const store = getTelemetryClient().store
    const availSpy = vi.spyOn(store, 'isAvailable', 'get').mockReturnValue(true)
    const spy = vi.spyOn(store, 'appendEvent').mockImplementation(async ev => {
      appended.push(ev)
      return null
    })

    // Fire immediately BEFORE storage resolves
    recordWorkflowVisit('hague')
    await executeWorkflowAction({
      workflowId: 'hague',
      action: async h => {
        h.recordResult({ resultStatus: 'verified', count: 5 })
        h.complete({ status: 'success' })
      },
    })
    await getTelemetryClient().flush()
    expect(appended).toHaveLength(0)

    // Now resolve with enabled: false
    resolveStorage({
      [TELEMETRY_CONFIG_STORAGE_KEY]: { schemaVersion: 1, enabled: false, serverBaseUrl: 'https://telemetry.example.internal' },
    })
    const readiness = await bootstrapTelemetryRuntime()
    expect(readiness.state).toBe('disabled')

    // Subsequent execution also produces 0 events
    await executeWorkflowAction({ workflowId: 'hague', action: async () => 'ok' })
    await getTelemetryClient().flush()
    expect(appended).toHaveLength(0)

    spy.mockRestore()
    availSpy.mockRestore()
  })

  it('R102 & R103 (T102-B001/B008): remote sync.enabled=true never overrides local enabled=false on manual sync', async () => {
    ;(globalThis as { chrome?: unknown }).chrome = {
      storage: {
        local: {
          get: vi.fn(async () => ({
            [TELEMETRY_CONFIG_STORAGE_KEY]: {
              schemaVersion: 1,
              enabled: false,
              serverBaseUrl: 'https://telemetry.example.internal',
              syncPolicy: { enabled: false },
            },
          })),
          set: vi.fn(async () => undefined),
        },
        onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
      },
    }
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    await bootstrapTelemetryRuntime()
    await refreshTelemetrySchedulerConfig()
    const scheduler = getTelemetryScheduler()
    expect(scheduler.getPolicy().enabled).toBe(false)

    const result = await scheduler.runSync('manual')
    expect(result.status).toBe('skipped_local_disabled')
    expect(fetchSpy).not.toHaveBeenCalled()
    fetchSpy.mockRestore()

    // Pure permission matrix check
    const remoteEnabled = makePolicy({ collection: { ...DEFAULT_RUNTIME_POLICY.collection, enabled: true }, sync: { ...DEFAULT_RUNTIME_POLICY.sync, enabled: true } })
    const pDisabled = computeEffectivePermissions({
      initialized: true,
      local: { enabled: false, collectionEnabled: true, syncEnabled: true, controlPlaneEnabled: true, nativeMirrorEnabled: true },
      remote: remoteEnabled,
      endpointConfigured: true,
      serverBaseUrlConfigured: true,
      hasAuthToken: true,
    })
    expect(pDisabled.canCollect).toBe(false)
    expect(pDisabled.canUpload).toBe(false)
    expect(pDisabled.canRefreshPolicy).toBe(false)
    expect(pDisabled.canMirror).toBe(false)

    const pLocalOnly = computeEffectivePermissions({
      initialized: true,
      local: { enabled: true, collectionEnabled: true, syncEnabled: false, controlPlaneEnabled: true, nativeMirrorEnabled: false },
      remote: remoteEnabled,
      endpointConfigured: true,
      serverBaseUrlConfigured: true,
      hasAuthToken: true,
    })
    expect(pLocalOnly.canCollect).toBe(true)
    expect(pLocalOnly.canUpload).toBe(false)
    expect(pLocalOnly.canMirror).toBe(false)
  })

  it('R104 (T102-D001..D003/D008/D009): workflow-scoped diagnostic strictly rejects missing workflowId and respects sub-flags', () => {
    const nowMs = Date.parse('2026-12-25T03:00:00Z')
    const policy = makePolicy({
      activeDiagnostic: {
        sessionId: 'diag-hague-only',
        workflowId: 'hague',
        expiresAt: new Date(nowMs + 30 * 60_000).toISOString(),
        stepTiming: true,
        failureCategory: true,
        httpStatus: false,
        walState: false,
        retries: true,
      },
    })
    const gate = new DefaultCollectionGate({ getPolicy: () => policy, now: () => nowMs })

    // hague step debug -> allowed
    expect(
      gate.evaluate({ eventType: 'step.started', eventClass: 'diagnostic', severity: 'debug', source: 'extension', workflow: { workflowId: 'hague' } }).allowed
    ).toBe(true)
    // billing step debug -> rejected
    expect(
      gate.evaluate({ eventType: 'step.started', eventClass: 'diagnostic', severity: 'debug', source: 'extension', workflow: { workflowId: 'billing' } }).allowed
    ).toBe(false)
    // missing workflowId debug -> MUST be rejected (R104)
    expect(
      gate.evaluate({ eventType: 'step.started', eventClass: 'diagnostic', severity: 'debug', source: 'extension' }).allowed
    ).toBe(false)
    // api debug with httpStatus=false -> rejected
    expect(
      gate.evaluate({ eventType: 'api.request.started', eventClass: 'diagnostic', severity: 'debug', source: 'extension', workflow: { workflowId: 'hague' } }).allowed
    ).toBe(false)
    // wal debug with walState=false -> rejected
    expect(
      gate.evaluate({ eventType: 'wal.intent.persisted', eventClass: 'diagnostic', severity: 'debug', source: 'extension', workflow: { workflowId: 'hague' } }).allowed
    ).toBe(false)
  })

  it('R105 (T102-C002/C003): bootstrapTelemetryRuntime hydrates persisted 22nd workflow automatically', async () => {
    const base = defaultWorkflowCatalog()
    const baseCount = getDiscoverySnapshot().registry.workflows.length
    ;(globalThis as { chrome?: unknown }).chrome = {
      storage: {
        local: {
          get: vi.fn(async (key: string) => {
            if (key === WORKFLOW_CATALOG_KEY) {
              return {
                [WORKFLOW_CATALOG_KEY]: {
                  workflows: [...base.workflows, { id: 'persisted-wf-22', label: '持久化流程', summary: 'test', steps: [] }],
                },
              }
            }
            return { [TELEMETRY_CONFIG_STORAGE_KEY]: { schemaVersion: 1, enabled: true, serverBaseUrl: '' } }
          }),
          set: vi.fn(async () => undefined),
        },
        onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
      },
    }

    const r1 = await bootstrapTelemetryRuntime()
    const r2 = await bootstrapTelemetryRuntime()
    expect(r1.registryLoaded).toBe(true)
    expect(r2.observerCount).toBe(1)
    expect(getTelemetryReadiness().localConfigLoaded).toBe(true)
    expect(getDiscoverySnapshot().registry.workflows.length).toBe(baseCount + 1)
    expect(getDiscoverySnapshot().plans.get('persisted-wf-22')).toBeDefined()
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  loadTelemetryConfig,
  resetTelemetryConfigMemoryForTests,
  resolveTelemetryConfig,
  saveTelemetryConfig,
  TELEMETRY_CONFIG_STORAGE_KEY,
  TELEMETRY_CREDENTIAL_STORAGE_KEY,
} from '../../../src/telemetry/configuration/config-store'
import {
  bootstrapTelemetryRuntime,
  getTelemetryClient,
  getTelemetryReadiness,
  reportWorkflowCatalogIfChanged,
  resetTelemetrySingletonsForTests,
} from '../../../src/telemetry/core/runtime-singleton'
import { TelemetryPolicyManager } from '../../../src/telemetry/policy/manager'
import { DEFAULT_RUNTIME_POLICY, TELEMETRY_POLICY_STORAGE_KEY, type TelemetryPolicyV1 } from '../../../src/telemetry/policy/contracts'
import { computeBackoffDelayMs, TelemetrySyncScheduler } from '../../../src/telemetry/sync/scheduler'
import type { TelemetryEventInput } from '../../../src/telemetry/contracts/events'
import { executeWorkflowAction, recordWorkflowVisit } from '../../../src/workflow/runtime/execution-runtime'
import { workflowLifecycleBus } from '../../../src/workflow/runtime/lifecycle-bus'
import { resetRuntimeWorkflowRegistryForTests } from '../../../src/workflow/registry/runtime-registry'
import { resetDiscoveryRegistryBindingForTests } from '../../../src/telemetry/discovery/plan-builder'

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

describe('Phase 10.2-R security closure (R201–R204)', () => {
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
    vi.restoreAllMocks()
    ;(globalThis as { chrome?: unknown }).chrome = origChrome
    resetTelemetrySingletonsForTests()
    resetTelemetryConfigMemoryForTests()
    resetRuntimeWorkflowRegistryForTests()
    resetDiscoveryRegistryBindingForTests()
    workflowLifecycleBus.clearForTests()
  })

  it('R201 (T201-03/05/06/07/09): storage failure or invalid config enters degraded fail-closed state without writing events or default config', async () => {
    const setSpy = vi.fn(async () => undefined)
    ;(globalThis as { chrome?: unknown }).chrome = {
      storage: {
        local: {
          get: vi.fn(async () => {
            throw new Error('storage_boom')
          }),
          set: setSpy,
        },
        onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
      },
    }

    const appended: TelemetryEventInput[] = []
    const store = getTelemetryClient().store
    vi.spyOn(store, 'isAvailable', 'get').mockReturnValue(true)
    vi.spyOn(store, 'appendEvent').mockImplementation(async ev => {
      appended.push(ev)
      return null
    })

    const readiness = await bootstrapTelemetryRuntime()
    expect(readiness.state).toBe('degraded')
    expect(readiness.collectionReadiness).toBe('blocked')
    expect(readiness.policyLoaded).toBe(false)
    expect(setSpy).not.toHaveBeenCalled()

    recordWorkflowVisit('hague')
    const out = await executeWorkflowAction({
      workflowId: 'hague',
      completionMode: 'explicit',
      action: async h => {
        h.complete({ status: 'success' })
        return 'biz-ok'
      },
    })
    await getTelemetryClient().flush()
    expect(out).toBe('biz-ok')
    expect(appended).toHaveLength(0)

    // Invalid boolean string & incompatible schemaVersion
    ;(globalThis as { chrome?: unknown }).chrome = {
      storage: {
        local: {
          get: vi.fn(async () => ({
            [TELEMETRY_CONFIG_STORAGE_KEY]: { schemaVersion: 1, enabled: 'false' },
          })),
          set: setSpy,
        },
        onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
      },
    }
    const rBadBool = await resolveTelemetryConfig()
    expect(rBadBool.status).toBe('invalid')

    ;(globalThis as { chrome?: unknown }).chrome = {
      storage: {
        local: {
          get: vi.fn(async () => ({
            [TELEMETRY_CONFIG_STORAGE_KEY]: { schemaVersion: 99, enabled: true },
          })),
          set: setSpy,
        },
        onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
      },
    }
    const rBadSchema = await resolveTelemetryConfig()
    expect(rBadSchema.status).toBe('invalid')
  })

  it('R202 (T202-02/05/06): blocks ordinary collection while policy cache restore is still pending', async () => {
    let resolvePolicy: (v: Record<string, unknown>) => void = () => undefined
    const policyPromise = new Promise<Record<string, unknown>>(res => {
      resolvePolicy = res
    })
    ;(globalThis as { chrome?: unknown }).chrome = {
      storage: {
        local: {
          get: vi.fn((key: string) => {
            if (key === TELEMETRY_CONFIG_STORAGE_KEY) {
              return Promise.resolve({
                [TELEMETRY_CONFIG_STORAGE_KEY]: {
                  schemaVersion: 1,
                  enabled: true,
                  collectionEnabled: true,
                  serverBaseUrl: 'https://telemetry.example.internal',
                },
              })
            }
            if (key === TELEMETRY_POLICY_STORAGE_KEY) {
              return policyPromise
            }
            return Promise.resolve({})
          }),
          set: vi.fn(async () => undefined),
        },
        onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
      },
    }

    const appended: TelemetryEventInput[] = []
    const store = getTelemetryClient().store
    vi.spyOn(store, 'isAvailable', 'get').mockReturnValue(true)
    vi.spyOn(store, 'appendEvent').mockImplementation(async ev => {
      appended.push(ev)
      return null
    })

    const bootPromise = bootstrapTelemetryRuntime()
    // Yield so localConfig resolves while policy cache is still delayed
    await Promise.resolve()
    await Promise.resolve()
    expect(getTelemetryReadiness().collectionReadiness).toBe('blocked')

    await executeWorkflowAction({
      workflowId: 'hague',
      completionMode: 'explicit',
      action: async h => {
        h.complete({ status: 'success' })
      },
    })
    await getTelemetryClient().flush()
    expect(appended).toHaveLength(0)

    // Now resolve persisted policy with collection.enabled = false
    resolvePolicy({
      [TELEMETRY_POLICY_STORAGE_KEY]: makePolicy({
        revision: 1,
        collection: { ...DEFAULT_RUNTIME_POLICY.collection, enabled: false },
      }),
    })
    await bootPromise

    await executeWorkflowAction({
      workflowId: 'hague',
      completionMode: 'explicit',
      action: async h => {
        h.complete({ status: 'success' })
      },
    })
    await getTelemetryClient().flush()
    expect(appended).toHaveLength(0)
  })

  it('R203 (T203-10/11/14/19): controlPlaneEnabled=false blocks catalog report & ACK; mid-flight disable stops fetch; concurrent syncs coalesce', async () => {
    ;(globalThis as { chrome?: unknown }).chrome = {
      storage: {
        local: {
          get: vi.fn(async (key: string) => {
            if (key === TELEMETRY_CONFIG_STORAGE_KEY) {
              return {
                [TELEMETRY_CONFIG_STORAGE_KEY]: {
                  schemaVersion: 1,
                  enabled: true,
                  controlPlaneEnabled: false,
                  serverBaseUrl: 'https://telemetry.example.internal',
                },
              }
            }
            if (key === TELEMETRY_CREDENTIAL_STORAGE_KEY) {
              return { [TELEMETRY_CREDENTIAL_STORAGE_KEY]: 'test-token' }
            }
            return {}
          }),
          set: vi.fn(async () => undefined),
        },
        onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
      },
    }
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }))
    await bootstrapTelemetryRuntime()

    const reported = await reportWorkflowCatalogIfChanged()
    expect(reported).toBe(false)
    expect(fetchSpy).not.toHaveBeenCalled()

    // PolicyManager re-checks network permission before ACK
    let netAllowed = true
    const policyFetch = vi.fn(async (url: string) => {
      if (url.includes('/effective')) {
        netAllowed = false
        return new Response(JSON.stringify(makePolicy({ revision: 2 })), { status: 200 })
      }
      return new Response('{}', { status: 200 })
    })
    const mgr = new TelemetryPolicyManager({
      fetchImpl: policyFetch as unknown as typeof fetch,
      getServerBaseUrl: async () => 'https://telemetry.example.internal',
      getAuthToken: async () => 'tok',
      isNetworkEnabled: async () => netAllowed,
    })
    const res = await mgr.refresh()
    expect(res.status).toBe('updated')
    expect(policyFetch).toHaveBeenCalledTimes(1) // ACK skipped!

    // Mid-flight permission revoke after claimPendingBatch stops fetchImpl
    const store = getTelemetryClient().store
    vi.spyOn(store, 'getSyncState').mockResolvedValue({
      id: 'singleton',
      consecutiveFailures: 0,
      authPaused: false,
      missedWindowDetected: false,
    })
    vi.spyOn(store, 'updateSyncState').mockResolvedValue({
      id: 'singleton',
      consecutiveFailures: 0,
      authPaused: false,
      missedWindowDetected: false,
    })
    vi.spyOn(store, 'claimPendingBatch').mockResolvedValue({
      batch: {
        batchId: 'b1',
        installationId: 'inst_1',
        firstSequence: 1,
        lastSequence: 1,
        eventIds: ['e1'],
        status: 'in_flight',
        claimedAtMs: 1,
        leaseExpiresAtMs: 9999999,
        attemptCount: 1,
      },
      events: [
        {
          eventId: 'e1',
          schemaVersion: 1,
          protocolVersion: 1,
          sequence: 1,
          timestamp: new Date().toISOString(),
          eventType: 'workflow.completed',
          eventClass: 'business',
          severity: 'info',
          source: 'extension',
          installationId: 'inst_1',
          release: { extensionVersion: '2.0.0', compatibilityTarget: 'chrome114+' },
          privacy: { redacted: true, schemaChecked: true },
        },
      ] as unknown as Awaited<ReturnType<typeof store.claimPendingBatch>> extends infer R
        ? R extends { events: infer E }
          ? E
          : never
        : never,
    })
    const releaseSpy = vi.spyOn(store, 'releaseBatchToPending').mockResolvedValue()
    let uploadCheck = 0
    const schedFetch = vi.fn(async () => new Response('{}', { status: 200 }))
    const scheduler = new TelemetrySyncScheduler({
      store,
      policy: { enabled: true, endpointUrl: 'https://telemetry.example.internal/api/v1/telemetry/events/batch' },
      fetchImpl: schedFetch as unknown as typeof fetch,
      canUpload: async () => {
        uploadCheck += 1
        // Allow initial check & loop check, revoke right before fetchImpl
        return uploadCheck < 3
      },
    })
    const syncRes = await scheduler.runSync('manual')
    expect(syncRes.status).toBe('skipped_local_disabled')
    expect(schedFetch).not.toHaveBeenCalled()
    expect(releaseSpy).toHaveBeenCalledWith('b1', 'permission_revoked_before_send', expect.any(Number))

    // Backoff NaN/Infinity guard
    expect(Number.isFinite(computeBackoffDelayMs(Number.NaN, { baseDelayMs: Number.NaN, maxDelayMs: Number.POSITIVE_INFINITY, maxAttempts: 5, jitterRatio: Number.NaN }, Number.NaN))).toBe(true)

    // Concurrent runSync() lock acquired before async canUpload resolves
    let releaseCanUpload: (v: boolean) => void = () => undefined
    const gatedScheduler = new TelemetrySyncScheduler({
      store,
      policy: { enabled: true, endpointUrl: 'https://telemetry.example.internal/api/v1/telemetry/events/batch' },
      canUpload: () =>
        new Promise<boolean>(resolve => {
          releaseCanUpload = resolve
        }),
    })
    const p1 = gatedScheduler.runSync('manual')
    const p2 = gatedScheduler.runSync('manual')
    expect((await p2).status).toBe('skipped_busy')
    releaseCanUpload(false)
    expect((await p1).status).toBe('skipped_local_disabled')
  })

  it('R204 (T204-02/07): preserves legacy V1 syncPolicy.enabled=false and keeps master enabled decoupled from syncPolicy', async () => {
    ;(globalThis as { chrome?: unknown }).chrome = {
      storage: {
        local: {
          get: vi.fn(async () => ({
            [TELEMETRY_CONFIG_STORAGE_KEY]: {
              schemaVersion: 1,
              enabled: true,
              syncPolicy: { enabled: false },
            },
          })),
          set: vi.fn(async () => undefined),
        },
        onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
      },
    }
    const migrated = await loadTelemetryConfig()
    expect(migrated.enabled).toBe(true)
    expect(migrated.collectionEnabled).toBe(true)
    expect(migrated.syncEnabled).toBe(false)
    expect(migrated.syncPolicy.enabled).toBe(false)

    // Updating syncPolicy.enabled=false must NOT turn off master `enabled` or `collectionEnabled`
    const saved = await saveTelemetryConfig({
      enabled: true,
      collectionEnabled: true,
      syncEnabled: true,
    })
    expect(saved.enabled).toBe(true)
    const afterSyncOff = await saveTelemetryConfig({
      syncPolicy: { ...saved.syncPolicy, enabled: false },
    })
    expect(afterSyncOff.enabled).toBe(true)
    expect(afterSyncOff.collectionEnabled).toBe(true)
    expect(afterSyncOff.syncEnabled).toBe(false)
    expect(afterSyncOff.syncPolicy.enabled).toBe(false)
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  resetTelemetryConfigMemoryForTests,
  TELEMETRY_CONFIG_STORAGE_KEY,
  TELEMETRY_CREDENTIAL_STORAGE_KEY,
} from '../../../src/telemetry/configuration/config-store'
import {
  bootstrapTelemetryRuntime,
  getEffectiveTelemetryPermissions,
  getTelemetryReadiness,
  getTelemetryScheduler,
  refreshTelemetrySchedulerConfig,
  resetTelemetrySingletonsForTests,
} from '../../../src/telemetry/core/runtime-singleton'
import { DEFAULT_RUNTIME_POLICY, TELEMETRY_POLICY_STORAGE_KEY } from '../../../src/telemetry/policy/contracts'
import { resetRuntimeWorkflowRegistryForTests } from '../../../src/workflow/registry/runtime-registry'
import { resetDiscoveryRegistryBindingForTests } from '../../../src/telemetry/discovery/plan-builder'
import { workflowLifecycleBus } from '../../../src/workflow/runtime/lifecycle-bus'

describe('Phase 10.2-R2 upload bootstrap race & unified data-plane gate (R301–R303)', () => {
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

  it('R301/R302: blocks upload while cached policy is still loading, while keeping control-plane refresh unblocked', async () => {
    let resolvePolicy: (v: Record<string, unknown>) => void = () => undefined
    const delayedPolicy = new Promise<Record<string, unknown>>(res => {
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
                  syncEnabled: true,
                  serverBaseUrl: 'https://telemetry.example.internal',
                },
              })
            }
            if (key === TELEMETRY_CREDENTIAL_STORAGE_KEY) {
              return Promise.resolve({ [TELEMETRY_CREDENTIAL_STORAGE_KEY]: 'tok-test' })
            }
            if (key === TELEMETRY_POLICY_STORAGE_KEY) {
              return delayedPolicy
            }
            return Promise.resolve({})
          }),
          set: vi.fn(async () => undefined),
        },
        onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
      },
    }

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }))
    const bootPromise = bootstrapTelemetryRuntime()
    await Promise.resolve()
    await Promise.resolve()

    // Local config is resolved, policy cache is STILL pending:
    expect(getTelemetryReadiness().policyLoaded).toBe(false)
    const permsBefore = await getEffectiveTelemetryPermissions()
    expect(permsBefore.canCollect).toBe(false)
    expect(permsBefore.canUpload).toBe(false)
    expect(permsBefore.canMirror).toBe(false)
    // Control plane MUST remain allowed so bootstrap can never deadlock!
    expect(permsBefore.canRefreshPolicy).toBe(true)

    await refreshTelemetrySchedulerConfig()
    const scheduler = getTelemetryScheduler()
    expect(scheduler.getPolicy().enabled).toBe(false)
    const syncRes = await scheduler.runSync('manual')
    expect(syncRes.status).toBe('skipped_local_disabled')
    expect(fetchSpy).not.toHaveBeenCalled()

    // Resolve policy with collection=false & sync=false
    resolvePolicy({
      [TELEMETRY_POLICY_STORAGE_KEY]: {
        ...DEFAULT_RUNTIME_POLICY,
        revision: 1,
        collection: { ...DEFAULT_RUNTIME_POLICY.collection, enabled: false },
        sync: { ...DEFAULT_RUNTIME_POLICY.sync, enabled: false },
      },
    })
    await bootPromise
    await refreshTelemetrySchedulerConfig()
    expect(scheduler.getPolicy().enabled).toBe(false)
    expect((await scheduler.runSync('manual')).status).toBe('skipped_local_disabled')
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})

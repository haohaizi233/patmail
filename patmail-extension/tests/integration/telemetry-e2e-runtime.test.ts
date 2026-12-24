import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearRecentVisitsForTests,
  executeWorkflowAction,
  recordWorkflowVisit,
} from '../../src/workflow/runtime/execution-runtime'
import { workflowLifecycleBus } from '../../src/workflow/runtime/lifecycle-bus'
import {
  ensureTelemetryLifecycleObserver,
  getTelemetryClient,
  getTelemetryPolicyManager,
  resetTelemetrySingletonsForTests,
  setLocalTelemetryEnabledForTests,
} from '../../src/telemetry/core/runtime-singleton'
import type { TelemetryEventInput } from '../../src/telemetry/contracts/events'
import { defaultWorkflowCatalog } from '../../src/workflow/catalog'
import { saveWorkflowCatalog } from '../../src/workflow/catalog-store'
import { buildWorkflowCatalogSummary, getDiscoverySnapshot, resetDiscoveryRegistryBindingForTests } from '../../src/telemetry/discovery/plan-builder'
import { resetRuntimeWorkflowRegistryForTests } from '../../src/workflow/registry/runtime-registry'
import { DEFAULT_RUNTIME_POLICY } from '../../src/telemetry/policy/contracts'

describe('Phase 10.1-R end-to-end runtime integration (Scenarios A–K)', () => {
  const baselineCatalog = defaultWorkflowCatalog()

  beforeEach(async () => {
    resetTelemetrySingletonsForTests()
    resetRuntimeWorkflowRegistryForTests()
    resetDiscoveryRegistryBindingForTests()
    workflowLifecycleBus.clearForTests()
    clearRecentVisitsForTests()
    await saveWorkflowCatalog(baselineCatalog)
    ensureTelemetryLifecycleObserver()
  })

  afterEach(async () => {
    workflowLifecycleBus.clearForTests()
    clearRecentVisitsForTests()
    await saveWorkflowCatalog(baselineCatalog)
    resetTelemetrySingletonsForTests()
    resetRuntimeWorkflowRegistryForTests()
    resetDiscoveryRegistryBindingForTests()
  })

  it('Scenario A & B: Hague partial success separates newly saved (5), pre-existing skipped (3), failed (2), and visit != run', async () => {
    const appended: TelemetryEventInput[] = []
    const store = getTelemetryClient().store
    const availSpy = vi.spyOn(store, 'isAvailable', 'get').mockReturnValue(true)
    const spy = vi.spyOn(store, 'appendEvent').mockImplementation(async ev => {
      appended.push(ev)
      return null
    })

    // Scenario B: open page only
    recordWorkflowVisit('hague')
    await getTelemetryClient().flush()
    expect(appended.filter(e => e.eventType === 'workflow.opened')).toHaveLength(1)
    expect(appended.filter(e => e.eventType === 'workflow.started')).toHaveLength(0)

    // Scenario A: real execution with 5 new saved, 3 already existing, 2 failed
    await executeWorkflowAction({
      workflowId: 'hague',
      action: async h => {
        h.recordResult({ outcome: 'detected', count: 10 })
        h.recordResult({ resultStatus: 'verified', count: 5 })
        h.recordResult({ resultStatus: 'skipped', count: 3 })
        h.recordResult({ resultStatus: 'failed', count: 2 })
        h.complete({ status: 'partial_success' })
      },
    })
    await getTelemetryClient().flush()
    spy.mockRestore()
    availSpy.mockRestore()

    expect(appended.filter(e => e.eventType === 'workflow.started')).toHaveLength(1)
    expect(appended.filter(e => e.eventType === 'workflow.partially_completed')).toHaveLength(1)
    expect(appended.find(e => e.eventType === 'business.item.verified')?.metrics?.itemCount).toBe(5)
    expect(appended.find(e => e.eventType === 'business.item.skipped')?.metrics?.itemCount).toBe(3)
    expect(appended.find(e => e.eventType === 'business.item.failed')?.metrics?.itemCount).toBe(2)
  })

  it('Scenario E, F, K: 22nd dynamic workflow discovery, remote hague disable without refresh, and local kill switch', async () => {
    const appended: TelemetryEventInput[] = []
    const store = getTelemetryClient().store
    const availSpy = vi.spyOn(store, 'isAvailable', 'get').mockReturnValue(true)
    const spy = vi.spyOn(store, 'appendEvent').mockImplementation(async ev => {
      appended.push(ev)
      return null
    })

    // Scenario E: save 22nd workflow via catalog-store
    const baseCount = getDiscoverySnapshot().registry.workflows.length
    await saveWorkflowCatalog({
      workflows: [
        ...baselineCatalog.workflows,
        { id: 'dyn-wf-22', label: '客户私有流程名称', summary: 'e2e', steps: [] },
      ],
    })
    expect(getDiscoverySnapshot().registry.workflows.length).toBe(baseCount + 1)
    const catEntry = buildWorkflowCatalogSummary().workflows.find(w => w.workflowId === 'dyn-wf-22')
    expect(catEntry?.displayName).toMatch(/^自定义工作流 [0-9A-F]{4}$/)

    // Scenario F: remote disable hague without page refresh
    await getTelemetryPolicyManager().applyCandidate({
      ...DEFAULT_RUNTIME_POLICY,
      revision: 2,
      workflowOverrides: { hague: { enabled: false } },
    })
    await executeWorkflowAction({ workflowId: 'hague', action: async () => 'ok' })
    await executeWorkflowAction({ workflowId: 'dyn-wf-22', action: async () => 'ok' })
    await getTelemetryClient().flush()
    expect(appended.filter(e => e.workflow?.workflowId === 'hague')).toHaveLength(0)
    expect(appended.filter(e => e.workflow?.workflowId === 'dyn-wf-22')).toHaveLength(2)

    // Scenario K: local kill switch blocks everything
    setLocalTelemetryEnabledForTests(false)
    await executeWorkflowAction({ workflowId: 'billing', action: async () => 'ok' })
    await getTelemetryClient().flush()
    expect(appended.filter(e => e.workflow?.workflowId === 'billing')).toHaveLength(0)

    spy.mockRestore()
    availSpy.mockRestore()
  })
})

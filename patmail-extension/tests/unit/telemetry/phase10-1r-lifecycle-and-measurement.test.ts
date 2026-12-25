import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearRecentVisitsForTests,
  executeWorkflowAction,
  recordWorkflowVisit,
} from '../../../src/workflow/runtime/execution-runtime'
import { workflowLifecycleBus } from '../../../src/workflow/runtime/lifecycle-bus'
import {
  ensureTelemetryLifecycleObserver,
  getTelemetryClient,
  resetTelemetrySingletonsForTests,
} from '../../../src/telemetry/core/runtime-singleton'
import type { TelemetryEventInput } from '../../../src/telemetry/contracts/events'
import { defaultWorkflowCatalog, type WorkflowDefinition } from '../../../src/workflow/catalog'
import { saveWorkflowCatalog } from '../../../src/workflow/catalog-store'
import { resetRuntimeWorkflowRegistryForTests } from '../../../src/workflow/registry/runtime-registry'
import { resetDiscoveryRegistryBindingForTests } from '../../../src/telemetry/discovery/plan-builder'

describe('Phase 10.1-R unified lifecycle runtime & MeasurementProfile integration (R04 + R06)', () => {
  const baselineCatalog = defaultWorkflowCatalog()

  beforeEach(async () => {
    vi.unstubAllGlobals()
    resetTelemetrySingletonsForTests()
    resetRuntimeWorkflowRegistryForTests()
    resetDiscoveryRegistryBindingForTests()
    workflowLifecycleBus.clearForTests()
    clearRecentVisitsForTests()
    await saveWorkflowCatalog(baselineCatalog)
  })

  afterEach(async () => {
    workflowLifecycleBus.clearForTests()
    clearRecentVisitsForTests()
    await saveWorkflowCatalog(baselineCatalog)
    resetTelemetrySingletonsForTests()
    resetRuntimeWorkflowRegistryForTests()
    resetDiscoveryRegistryBindingForTests()
    vi.unstubAllGlobals()
  })

  it('registers telemetry observer idempotently and isolates sync/async observer failures', async () => {
    const unsub1 = ensureTelemetryLifecycleObserver()
    const unsub2 = ensureTelemetryLifecycleObserver()
    expect(unsub1).toBe(unsub2)
    expect(workflowLifecycleBus.observerCount).toBe(1)

    workflowLifecycleBus.subscribe({
      onWorkflowEvent() {
        throw new Error('sync_observer_crash')
      },
    })
    workflowLifecycleBus.subscribe({
      async onWorkflowEvent() {
        throw new Error('async_observer_crash')
      },
    })

    const value = await executeWorkflowAction({
      workflowId: 'hague',
      action: async () => 'business-ok',
    })
    expect(value).toBe('business-ok')
    await Promise.resolve()
    expect(workflowLifecycleBus.isolatedErrorCount).toBeGreaterThanOrEqual(2)
  })

  it('runs concurrent executions with isolated contexts and exactly one terminal event each', async () => {
    ensureTelemetryLifecycleObserver()
    const appended: TelemetryEventInput[] = []
    const store = getTelemetryClient().store
    const availSpy = vi.spyOn(store, 'isAvailable', 'get').mockReturnValue(true)
    const spy = vi.spyOn(store, 'appendEvent').mockImplementation(async ev => {
      appended.push(ev)
      return null
    })

    const [a, b] = await Promise.all([
      executeWorkflowAction({
        workflowId: 'hague',
        action: async h => {
          await new Promise(r => setTimeout(r, 15))
          return h.context.runId
        },
      }),
      executeWorkflowAction({
        workflowId: 'hague',
        action: async h => {
          await new Promise(r => setTimeout(r, 5))
          return h.context.runId
        },
      }),
    ])
    await getTelemetryClient().flush()
    spy.mockRestore()
    availSpy.mockRestore()

    expect(a).not.toBe(b)
    const starts = appended.filter(e => e.eventType === 'workflow.started')
    const completes = appended.filter(e => e.eventType === 'workflow.completed')
    expect(starts).toHaveLength(2)
    expect(completes).toHaveLength(2)
    expect(new Set(starts.map(s => s.workflow?.runId))).toEqual(new Set([a, b]))
  })

  it('normalizes business results through MeasurementProfile and never promotes needs-review/conflict or generic', async () => {
    ensureTelemetryLifecycleObserver()
    const appended: TelemetryEventInput[] = []
    const store = getTelemetryClient().store
    const availSpy = vi.spyOn(store, 'isAvailable', 'get').mockReturnValue(true)
    const spy = vi.spyOn(store, 'appendEvent').mockImplementation(async ev => {
      appended.push(ev)
      return null
    })

    await executeWorkflowAction({
      workflowId: 'publicationIntake',
      action: async h => {
        h.recordResult({ resultStatus: 'confirmed', count: 3 })
        h.recordResult({ resultStatus: 'needs-review', count: 2 })
        h.recordResult({ resultStatus: 'conflict', count: 1 })
        h.recordResult({ resultStatus: 'not-publication', count: 4 })
      },
    })

    const customGeneric: WorkflowDefinition = {
      id: 'custom-generic-check',
      label: '无量化模型测试流程',
      summary: 'test',
      steps: [],
    }
    await saveWorkflowCatalog({ workflows: [...baselineCatalog.workflows, customGeneric] })
    await executeWorkflowAction({
      workflowId: 'custom-generic-check',
      action: async h => {
        h.recordResult({ resultStatus: 'confirmed', outcome: 'verified', count: 1 })
      },
    })

    await getTelemetryClient().flush()
    spy.mockRestore()
    availSpy.mockRestore()

    const pubItems = appended.filter(e => e.workflow?.workflowId === 'publicationIntake' && e.eventType.startsWith('business.item.'))
    expect(pubItems.find(e => e.eventType === 'business.item.verified')?.metrics?.itemCount).toBe(3)
    expect(pubItems.filter(e => e.eventType === 'business.item.unknown').map(e => e.metrics?.itemCount)).toEqual([2, 1])
    expect(pubItems.find(e => e.eventType === 'business.item.skipped')?.metrics?.itemCount).toBe(4)

    // Generic custom workflow must NEVER fabricate verified=1
    const genItems = appended.filter(e => e.workflow?.workflowId === 'custom-generic-check' && e.eventType.startsWith('business.item.'))
    expect(genItems.some(e => e.eventType === 'business.item.verified')).toBe(false)
    expect(genItems[0]?.eventType).toBe('business.item.unknown')
  })

  it('recordWorkflowVisit deduplicates rapid calls and never creates workflow.started', async () => {
    ensureTelemetryLifecycleObserver()
    const appended: TelemetryEventInput[] = []
    const store = getTelemetryClient().store
    const availSpy = vi.spyOn(store, 'isAvailable', 'get').mockReturnValue(true)
    const spy = vi.spyOn(store, 'appendEvent').mockImplementation(async ev => {
      appended.push(ev)
      return null
    })

    const v1 = recordWorkflowVisit('hague', { nowMs: 1000 })
    const v2 = recordWorkflowVisit('hague', { nowMs: 1200 })
    const vOther = recordWorkflowVisit('billing', { nowMs: 1200 })
    const vAfterWindow = recordWorkflowVisit('hague', { nowMs: 3000 })
    await getTelemetryClient().flush()
    spy.mockRestore()
    availSpy.mockRestore()

    expect(v1).toBeTruthy()
    expect(v2).toBe('')
    expect(vOther).toBeTruthy()
    expect(vAfterWindow).toBeTruthy()
    const opened = appended.filter(e => e.eventType === 'workflow.opened')
    expect(opened).toHaveLength(3)
    expect(opened.filter(e => e.workflow?.workflowId === 'hague')).toHaveLength(2)
    expect(opened.filter(e => e.workflow?.workflowId === 'billing')).toHaveLength(1)
    expect(appended.filter(e => e.eventType === 'workflow.started')).toHaveLength(0)
  })
})

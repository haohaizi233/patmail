import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defaultWorkflowCatalog, type WorkflowCatalog, type WorkflowDefinition } from '../../../src/workflow/catalog'
import { saveWorkflowCatalog } from '../../../src/workflow/catalog-store'
import {
  getRuntimeWorkflowRegistry,
  resetRuntimeWorkflowRegistryForTests,
  RuntimeWorkflowRegistry,
} from '../../../src/workflow/registry/runtime-registry'
import {
  buildWorkflowCatalogSummary,
  getDiscoverySnapshot,
  resetDiscoveryRegistryBindingForTests,
} from '../../../src/telemetry/discovery/plan-builder'

function makeCustomWorkflow(id: string, title = '敏感客户名称专利提案', capabilityId?: string): WorkflowDefinition {
  return {
    id,
    label: title,
    summary: '动态自定义工作流测试',
    steps: [
      {
        id: 'extra-step-1',
        title: '第一步',
        detail: '执行',
        params: [],
        ...(capabilityId ? { capabilityId } : {}),
      },
    ],
  }
}

describe('Phase 10.1-R dynamic RuntimeWorkflowRegistry & discovery (R02 + R12)', () => {
  const baselineCatalog = defaultWorkflowCatalog()

  beforeEach(async () => {
    resetRuntimeWorkflowRegistryForTests()
    resetDiscoveryRegistryBindingForTests()
    await saveWorkflowCatalog(baselineCatalog)
  })

  afterEach(async () => {
    await saveWorkflowCatalog(baselineCatalog)
    resetRuntimeWorkflowRegistryForTests()
    resetDiscoveryRegistryBindingForTests()
  })

  it('T101-020..023: saveWorkflowCatalog dynamically updates default discovery snapshot and default catalog summary', async () => {
    const baseSnapshot = getDiscoverySnapshot()
    const baseCount = baseSnapshot.registry.workflows.length

    const nextCatalog: WorkflowCatalog = {
      workflows: [...baselineCatalog.workflows, makeCustomWorkflow('custom-wf-22', '客户机密提案CN20261001', 'cap.excel-export')],
    }
    await saveWorkflowCatalog(nextCatalog)

    // No explicit registry passed anywhere!
    const nextSnapshot = getDiscoverySnapshot()
    expect(nextSnapshot.registry.workflows.length).toBe(baseCount + 1)
    expect(nextSnapshot.plans.get('custom-wf-22')).toBeDefined()
    expect(nextSnapshot.plans.get('custom-wf-22')?.profileId).toBe('report-export')
    expect(nextSnapshot.plans.get('custom-wf-22')?.resolutionSource).toBe('capability')

    const summary = buildWorkflowCatalogSummary()
    expect(summary.workflows.length).toBe(baseCount + 1)
    const entry = summary.workflows.find(w => w.workflowId === 'custom-wf-22')
    expect(entry).toBeDefined()
    // R12 privacy: custom workflow raw display name must NOT leak by default
    expect(entry?.displayName).toMatch(/^自定义工作流 [0-9A-F]{4}$/)
    expect(entry?.displayName).not.toContain('机密')
    expect(entry?.displayName).not.toContain('CN20261001')
  })

  it('T101-024 & T101-025: editing capabilities or renaming without changing count bumps revision & fingerprint', async () => {
    const reg = getRuntimeWorkflowRegistry()
    const wf = makeCustomWorkflow('custom-edit-1', '初始自定义流程', 'cap.easy-query')
    await saveWorkflowCatalog({ workflows: [...baselineCatalog.workflows, wf] })
    const s1 = reg.getSnapshot()
    expect(getDiscoverySnapshot().plans.get('custom-edit-1')?.profileId).toBe('query')

    // Change capability (same count)
    await saveWorkflowCatalog({
      workflows: [...baselineCatalog.workflows, makeCustomWorkflow('custom-edit-1', '初始自定义流程', 'file.upload')],
    })
    const s2 = reg.getSnapshot()
    expect(s2.workflows.length).toBe(s1.workflows.length)
    expect(s2.revision).toBeGreaterThan(s1.revision)
    expect(s2.fingerprint).not.toBe(s1.fingerprint)
    expect(getDiscoverySnapshot().plans.get('custom-edit-1')?.profileId).toBe('file-upload')

    // Rename only (same count)
    await saveWorkflowCatalog({
      workflows: [...baselineCatalog.workflows, makeCustomWorkflow('custom-edit-1', '重命名后的自定义流程', 'file.upload')],
    })
    const s3 = reg.getSnapshot()
    expect(s3.workflows.length).toBe(s2.workflows.length)
    expect(s3.revision).toBeGreaterThan(s2.revision)
    expect(s3.fingerprint).not.toBe(s2.fingerprint)
  })

  it('T101-026 & T101-029: deleting dynamic workflow removes it from default discovery and notifies open subscribers', async () => {
    const reg = getRuntimeWorkflowRegistry()
    const listener = vi.fn()
    const unsub = reg.subscribe(listener)
    const baseCount = reg.getSnapshot().workflows.length

    await saveWorkflowCatalog({
      workflows: [...baselineCatalog.workflows, makeCustomWorkflow('custom-del-1', '待删除')],
    })
    expect(getDiscoverySnapshot().registry.workflows.length).toBe(baseCount + 1)
    expect(listener).toHaveBeenCalledTimes(1)

    await saveWorkflowCatalog(baselineCatalog)
    expect(getDiscoverySnapshot().registry.workflows.length).toBe(baseCount)
    expect(getDiscoverySnapshot().plans.get('custom-del-1')).toBeUndefined()
    expect(listener).toHaveBeenCalledTimes(2)
    unsub()
  })

  it('T101-030: adding 100 workflows coalesces cleanly without runaway listeners', async () => {
    const reg = new RuntimeWorkflowRegistry({ debounceMs: 0 })
    const listener = vi.fn()
    reg.subscribe(listener)
    const baseCount = reg.getSnapshot().workflows.length
    const extras = Array.from({ length: 100 }, (_, i) => makeCustomWorkflow(`bulk-${i}`, `批量-${i}`))
    await saveWorkflowCatalog({ workflows: [...baselineCatalog.workflows, ...extras] })
    const snap = reg.getSnapshot()
    expect(snap.workflows.length).toBe(baseCount + 100)
    expect(listener).toHaveBeenCalledTimes(1)
    reg.dispose()
  })

  it('T101-031: load failure retains last valid snapshot and stale hydrate never overwrites watch push', async () => {
    let resolveStaleLoad: (c: WorkflowCatalog) => void = () => undefined
    const stalePromise = new Promise<WorkflowCatalog>(res => {
      resolveStaleLoad = res
    })
    const watchRef: { cb: ((c: WorkflowCatalog) => void) | null } = { cb: null }
    const reg = new RuntimeWorkflowRegistry({
      loadCatalog: () => stalePromise,
      watchCatalog: cb => {
        watchRef.cb = cb
        return () => {
          watchRef.cb = null
        }
      },
    })
    const baseCount = reg.getSnapshot().workflows.length
    const hydrating = reg.hydrate()

    // Watch pushes newer catalog with +1 workflow BEFORE stale hydrate resolves
    watchRef.cb?.({ workflows: [...baselineCatalog.workflows, makeCustomWorkflow('watch-new', '新推送')] })
    expect(reg.getSnapshot().workflows.length).toBe(baseCount + 1)

    // Stale load resolves with old baseline catalog — must NOT overwrite
    resolveStaleLoad(baselineCatalog)
    await hydrating
    expect(reg.getSnapshot().workflows.length).toBe(baseCount + 1)
    expect(reg.getSnapshot().byId.get('watch-new')).toBeDefined()
    reg.dispose()

    // Failing loader retains snapshot
    const failReg = new RuntimeWorkflowRegistry({
      loadCatalog: async () => {
        throw new Error('storage_boom')
      },
      watchCatalog: () => () => undefined,
    })
    await failReg.hydrate()
    expect(failReg.getSnapshot().workflows.length).toBe(baseCount)
    failReg.dispose()
  })
})

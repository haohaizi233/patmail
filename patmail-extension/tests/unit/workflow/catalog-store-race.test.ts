import { beforeEach, describe, expect, it, vi } from 'vitest'
import { defaultWorkflowCatalog, type WorkflowCatalog, type WorkflowDefinition } from '../../../src/workflow/catalog'

// 模块级状态（current/revision/listeners/watching）在导入间共享，用 resetModules 隔离。
describe('workflow catalog store race', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.unstubAllGlobals()
  })

  function lateEntry(): WorkflowDefinition {
    return {
      id: 'late-added',
      label: '迟到加入',
      summary: '竞态守卫用例',
      steps: [],
      workspace: { categoryId: 'custom', customerNames: [], aliases: [], priority: 200, lifecycle: 'active' },
    }
  }

  function catalogWithLateEntry(): WorkflowCatalog {
    const next = defaultWorkflowCatalog()
    next.workflows.push(lateEntry())
    return next
  }

  it('an in-flight stale read never overwrites a newer live update', async () => {
    // 存储桩：首次 get 挂起（模拟慢读），之后立即返回当前存储值。
    const storage: { value?: WorkflowCatalog } = {}
    let resolveFirstGet!: (value: Record<string, unknown>) => void
    const firstGet = new Promise<Record<string, unknown>>(resolve => {
      resolveFirstGet = resolve
    })
    const getState = { calls: 0 }
    const handlers: { onChanged?: (changes: Record<string, { newValue?: unknown }>, area: string) => void } = {}
    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: () => {
            getState.calls += 1
            if (getState.calls === 1) return firstGet
            return Promise.resolve(storage.value ? { 'patmail.workflowCatalog.v1': storage.value } : {})
          },
          set: async () => {},
        },
        onChanged: {
          addListener: (handler: (changes: Record<string, { newValue?: unknown }>, area: string) => void) => {
            handlers.onChanged = handler
          },
        },
      },
    })
    const store = await import('../../../src/workflow/catalog-store')

    const observed: string[][] = []
    store.watchWorkflowCatalog(catalog => observed.push(catalog.workflows.map(item => item.id)))

    // 挂载即发起的异步读（此刻存储里还是旧目录，读会挂起）。
    const loading = store.loadWorkflowCatalog()

    // 外部上下文写入含新工作流的目录，onChanged 实时推送。
    storage.value = catalogWithLateEntry()
    handlers.onChanged?.({ 'patmail.workflowCatalog.v1': { newValue: storage.value } }, 'local')
    expect(observed.at(-1)).toContain('late-added')

    // 在途读此刻才返回旧快照——不得回退目录。
    resolveFirstGet({ 'patmail.workflowCatalog.v1': defaultWorkflowCatalog() })
    const loaded = await loading
    expect(loaded.workflows.map(item => item.id)).toContain('late-added')

    // 后续读取拿到存储中的新值。
    const fresh = await store.loadWorkflowCatalog()
    expect(fresh.workflows.map(item => item.id)).toContain('late-added')
  })

  it('a later load still applies storage changes when no live update intervened', async () => {
    const storage: { value?: WorkflowCatalog } = {}
    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: () => Promise.resolve(storage.value ? { 'patmail.workflowCatalog.v1': storage.value } : {}),
          set: async () => {},
        },
        onChanged: { addListener: () => {} },
      },
    })
    const store = await import('../../../src/workflow/catalog-store')
    await store.loadWorkflowCatalog()
    storage.value = catalogWithLateEntry()
    const fresh = await store.loadWorkflowCatalog()
    expect(fresh.workflows.map(item => item.id)).toContain('late-added')
  })
})

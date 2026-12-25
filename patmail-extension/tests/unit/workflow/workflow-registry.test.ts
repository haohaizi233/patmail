import { describe, expect, it } from 'vitest'
import { defaultWorkflowCatalog, duplicateWorkflow, normalizeWorkflowCatalog } from '../../../src/workflow/catalog'
import { buildWorkflowRegistry, buildWorkflowSearch } from '../../../src/workflow/registry/registry'

describe('Workflow Center registry', () => {
  const catalog = defaultWorkflowCatalog()
  const registry = buildWorkflowRegistry(catalog.workflows)
  const search = buildWorkflowSearch(registry)
  it('registers every built-in entry and groups official transfers', () => {
    const ids = registry.workflows.map(workflow => workflow.metadata.id)
    expect(ids).toHaveLength(21)
    expect(registry.byCategory('quality-inspection').map(workflow => workflow.metadata.id)).toContain('patent-annuity-verification')
    expect(registry.byCategory('official-sync').map(workflow => workflow.metadata.id)).toContain('lawArticleRemarks')
    expect(registry.byCategory('official-sync').map(workflow => workflow.metadata.id)).toContain('publicationIntake')
    expect(registry.byCategory('data-analytics').map(workflow => workflow.metadata.id)).toContain('agentQuota')
    expect(registry.byCategory('data-analytics').map(workflow => workflow.metadata.id)).toContain('monthlyReport')
    expect(new Set(ids).size).toBe(ids.length)
    expect(registry.byCategory('official-transfer').map(workflow => workflow.metadata.id))
      .toEqual(['cmbTransfer', 'tclTransfer'])
    expect(registry.byCategory('proposal-management').map(workflow => workflow.metadata.id))
      .toContain('qihu360Workspace')
  })
  it.each([
    ['３６０', 'qihu360Workspace'], ['奇虎', 'qihu360Workspace'], ['PCT 官文', 'pctNotice'],
    ['季华 上传', 'jihua'], ['WIPO', 'hague'], ['美的 OA反馈', 'mideaOaFeedback']
  ])('ranks %s against the indexed fields', (query, id) => {
    expect(search(query)[0]?.workflow.metadata.id).toBe(id)
  })
  it('combines category, customer and platform filters', () => {
    expect(search('转文', { categoryId: 'proposal-management', customerId: 'qihu360', platform: 'IPMS' })
      .map(result => result.workflow.metadata.id)).toEqual(['qihu360Workspace'])
    expect(search('转文 不存在')).toEqual([])
  })
  it('loads legacy and modern custom workflows without losing steps', () => {
    const migrated = normalizeWorkflowCatalog({ workflows: [...catalog.workflows,
      { id: 'legacy', label: '历史流程', steps: [] },
      { id: 'custom-flow', label: '团队流程', steps: [], workspace: {
        categoryId: 'unknown', customerNames: ['测试客户'], aliases: ['别名']
      } }
    ] })
    const next = buildWorkflowRegistry(migrated.workflows)
    expect(next.get('legacy')?.metadata.categoryId).toBe('uncategorized')
    expect(next.get('custom-flow')?.metadata.categoryId).toBe('uncategorized')
    expect(buildWorkflowSearch(next)('测试客户 别名')[0]?.workflow.metadata.id).toBe('custom-flow')
    expect(normalizeWorkflowCatalog(migrated)).toEqual(migrated)
  })
  it('rejects duplicate registrations', () => {
    expect(() => buildWorkflowRegistry([...catalog.workflows, ...catalog.workflows])).toThrow(/duplicate/i)
  })
  it('calibrates eHague metadata, migrates colliding custom IDs, and inherits copy metadata', () => {
    expect(registry.get('hague')?.metadata.platforms).toEqual(['EASY', 'eHague'])
    expect(search('eHague')[0]?.workflow.metadata.id).toBe('hague')

    const migrated = normalizeWorkflowCatalog({
      workflows: [...catalog.workflows, { id: 'hague', label: '冲突自定义', steps: [] }],
    })
    const reg = buildWorkflowRegistry(migrated.workflows)
    expect(reg.get('migrated-hague-1')?.metadata.title).toBe('冲突自定义')

    const pengcheng = catalog.workflows.find(w => w.id === 'pct-pengcheng')!
    const copy = duplicateWorkflow(pengcheng, catalog.workflows.map(w => w.id), catalog.workflows.map(w => w.label))
    expect(copy.workspace).toEqual({
      categoryId: 'mail-processing',
      customerNames: ['鹏城实验室'],
      aliases: ['鹏城'],
    })
  })
})

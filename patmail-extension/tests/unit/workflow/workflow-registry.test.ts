import { describe, expect, it } from 'vitest'
import { defaultWorkflowCatalog, normalizeWorkflowCatalog } from '../../../src/workflow/catalog'
import { buildWorkflowRegistry, buildWorkflowSearch } from '../../../src/workflow/registry/registry'

describe('Workflow Center registry', () => {
  const catalog = defaultWorkflowCatalog()
  const registry = buildWorkflowRegistry(catalog.workflows)
  const search = buildWorkflowSearch(registry)
  it('registers every built-in entry and groups official transfers', () => {
    const ids = registry.workflows.map(workflow => workflow.metadata.id)
    expect(ids).toHaveLength(13)
    expect(new Set(ids).size).toBe(ids.length)
    expect(registry.byCategory('official-transfer').map(workflow => workflow.metadata.id))
      .toEqual(['cmbTransfer', 'qihu360Transfer'])
  })
  it.each([
    ['３６０', 'qihu360Transfer'], ['奇虎', 'qihu360Transfer'], ['PCT 官文', 'pctNotice'],
    ['季华 上传', 'jihua'], ['WIPO', 'hague']
  ])('ranks %s against the indexed fields', (query, id) => {
    expect(search(query)[0]?.workflow.metadata.id).toBe(id)
  })
  it('combines category, customer and platform filters', () => {
    expect(search('转文', { categoryId: 'official-transfer', customerId: 'qihu360', platform: 'IPMS' })
      .map(result => result.workflow.metadata.id)).toEqual(['qihu360Transfer'])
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
})

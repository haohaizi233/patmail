import { describe, expect, it } from 'vitest'
import {
  KNOWLEDGE_OCEAN_COMPOSITION_DISABLE_STORAGE_KEY,
  KNOWLEDGE_OCEAN_COMPOSITION_ENABLE_STORAGE_KEY,
  KNOWLEDGE_OCEAN_COMPOSITION_ENABLED,
  KNOWLEDGE_OCEAN_DISABLE_STORAGE_KEY,
  isKnowledgeOceanCompositionEnabled,
  setKnowledgeOceanCompositionEnabled,
} from '../../../src/knowledge-ocean/explorer-gate'
import { listCapabilities } from '../../../src/workflow/capabilities/registry'
import type { CapabilityDefinition } from '../../../src/workflow/capabilities/types'
import {
  buildCapabilityCatalog,
  normalizeCapabilityGraphId,
  searchCapabilityCatalog,
} from '../../../src/knowledge-ocean/composition/catalog-adapter'
import type { OceanDomainView } from '../../../src/knowledge-ocean/ocean-domain-view.mjs'

function makeFakeDomainView(view: 'business' | 'engineering', extraCapNodes: Array<Record<string, unknown>> = []): OceanDomainView {
  const caps = listCapabilities()
  const visibleNodes = [
    ...caps.map(c => ({
      id: `capability:${c.id}`,
      kind: 'capability',
      label: c.title,
      categoryId: c.categoryId,
      evidenceIds: [],
    })),
    ...extraCapNodes,
  ]
  return {
    manifest: {
      view,
      contentId: `v2-${view}-test`,
      sourceCommit: 'e3fa3973900c10fe17c924e2f4eb766ddac03399',
    },
    projection: {
      sourceDigest: 'a'.repeat(64),
      visibleNodes,
      displayLinks: [],
      unboundCapabilities: caps.map(c => ({ id: `capability:${c.id}`, label: c.title })),
      assetIndex: {},
    },
  } as unknown as OceanDomainView
}

describe('Phase 14.5-A capability discovery adapter & gate', () => {
  it('keeps composition OFF by default, honors disable precedence, and fails closed on storage errors', () => {
    const store = new Map<string, string>()
    const prev = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, String(v)) },
        removeItem: (k: string) => { store.delete(k) },
      },
    })
    try {
      expect(KNOWLEDGE_OCEAN_COMPOSITION_ENABLED).toBe(false)
      expect(isKnowledgeOceanCompositionEnabled()).toBe(false)

      setKnowledgeOceanCompositionEnabled(true)
      expect(isKnowledgeOceanCompositionEnabled()).toBe(true)

      store.set(KNOWLEDGE_OCEAN_COMPOSITION_DISABLE_STORAGE_KEY, '1')
      expect(isKnowledgeOceanCompositionEnabled()).toBe(false)

      store.delete(KNOWLEDGE_OCEAN_COMPOSITION_DISABLE_STORAGE_KEY)
      store.set(KNOWLEDGE_OCEAN_DISABLE_STORAGE_KEY, '1')
      expect(isKnowledgeOceanCompositionEnabled()).toBe(false)

      store.delete(KNOWLEDGE_OCEAN_DISABLE_STORAGE_KEY)
      store.set(KNOWLEDGE_OCEAN_COMPOSITION_ENABLE_STORAGE_KEY, '1')
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: {
          getItem: () => {
            throw new Error('storage blocked')
          },
          setItem: () => {},
          removeItem: () => {},
        },
      })
      expect(isKnowledgeOceanCompositionEnabled()).toBe(false)
    } finally {
      if (prev) Object.defineProperty(globalThis, 'localStorage', prev)
      else delete (globalThis as Record<string, unknown>).localStorage
    }
  })

  it('T01: discovers all 8 reference capabilities as unbound without fabricating edges', () => {
    expect(normalizeCapabilityGraphId('file.parse-table')).toBe('capability:file.parse-table')
    expect(normalizeCapabilityGraphId('capability:file.parse-table')).toBe('capability:file.parse-table')

    for (const view of ['business', 'engineering'] as const) {
      const catalog = buildCapabilityCatalog({ domainView: makeFakeDomainView(view) })
      expect(catalog.entries).toHaveLength(8)
      expect(catalog.entries.every(e => e.declaredBindingCount === 0)).toBe(true)
      expect(catalog.entries.every(e => e.bindingStatusLabel === '当前静态图未发现已声明绑定')).toBe(true)
      expect(catalog.entries.every(e => e.versionStatus === 'undeclared_in_graph')).toBe(true)
    }

    const catalog = buildCapabilityCatalog({ domainView: makeFakeDomainView('business') })
    const queryCap = catalog.byCapabilityId.get('easy.query-records')!
    expect(queryCap.schemaDivergences.some(d => d.key === 'query' && d.kind === 'input_only_key')).toBe(true)
    expect(queryCap.boundaryNotes.some(n => n.includes('不访问任何业务站点'))).toBe(true)

    const manualCap = catalog.byCapabilityId.get('manual.confirm')!
    expect(manualCap.schemaDivergences.some(d => d.key === 'payload' && d.kind === 'input_only_key')).toBe(true)
    expect(manualCap.boundaryNotes.some(n => n.includes('默认值 true'))).toBe(true)

    expect(searchCapabilityCatalog(catalog.entries, { query: '表格' }).map(e => e.capabilityId)).toContain('file.parse-table')
    expect(searchCapabilityCatalog(catalog.entries, { query: 'file.parse-table' }).map(e => e.capabilityId)).toEqual(['file.parse-table'])
    expect(searchCapabilityCatalog(catalog.entries, { filter: 'manual' }).length).toBeGreaterThanOrEqual(1)
    expect(searchCapabilityCatalog(catalog.entries, { filter: 'declared' })).toHaveLength(0)
  })

  it('T02: handles 9th dynamic capability, shuffled order, duplicate IDs, version mismatch, and missing definitions', () => {
    const base = listCapabilities()
    const ninth: CapabilityDefinition = {
      id: 'zz.synthetic-check',
      version: 2,
      title: '合成检查',
      description: '测试用第 9 个能力',
      categoryId: 'quality-inspection',
      maturity: 'available',
      operationType: 'pure',
      inputSchema: { records: 'array' },
      outputSchema: { ok: 'boolean' },
      parameterSchema: [{ key: 'records', label: '输入记录', description: '记录数组', type: 'array', required: true }],
      requiredContext: [],
      requiredPermissions: [],
      supportsDryRun: true,
      supportsCheckpoint: true,
      supportsResume: true,
      retryPolicy: { maxAttempts: 1, backoffMs: 0 },
      errorContract: [],
      executorId: 'exec.synthetic',
    }
    const shuffled = [...base, ninth, base[0]].reverse()
    const catalog = buildCapabilityCatalog({
      capabilities: shuffled,
      domainView: makeFakeDomainView('business', [
        { id: 'capability:ghost.missing', kind: 'capability', label: '幽灵节点', categoryId: 'docs', evidenceIds: [] },
        { id: 'capability:file.parse-table', kind: 'capability', label: '解析表格', version: 99, categoryId: 'quality-inspection', evidenceIds: [] },
      ]),
    })
    expect(catalog.byCapabilityId.has('zz.synthetic-check')).toBe(true)
    expect(catalog.byCapabilityId.get('zz.synthetic-check')?.inProjection).toBe(false)
    expect(catalog.byCapabilityId.get('ghost.missing')?.connectable).toBe(false)
    expect(catalog.byCapabilityId.get('ghost.missing')?.versionStatus).toBe('missing_definition')
    expect(catalog.diagnostics.some(d => d.code === 'DUPLICATE_CAPABILITY_ID')).toBe(true)
    expect(catalog.diagnostics.some(d => d.code === 'MISSING_CAPABILITY_DEFINITION')).toBe(true)
    const ids = catalog.entries.map(e => e.capabilityId)
    expect(ids).toEqual([...ids].sort())
  })
})

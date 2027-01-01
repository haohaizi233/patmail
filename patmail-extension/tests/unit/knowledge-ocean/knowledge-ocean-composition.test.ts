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
import { recommendCandidatesForOutput } from '../../../src/knowledge-ocean/composition/candidates'
import {
  addDraftInput,
  addDraftStep,
  addDraftVariable,
  bindStepParameter,
  createEmptyDraft,
  duplicateDraftStep,
  moveDraftStep,
  previewMoveStep,
  previewRemoveStep,
  redoDraft,
  removeDraftStep,
  unbindStepParameter,
  undoDraft,
} from '../../../src/knowledge-ocean/composition/draft-store'
import { deriveCompositionOverlay } from '../../../src/knowledge-ocean/composition/overlay'
import { assessCompositionDraft, parseSafeOutputPath } from '../../../src/knowledge-ocean/composition/validator'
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

describe('Phase 14.5-B static composition validator, recommender, draft store & perf (T03-T11)', () => {
  const catalog = buildCapabilityCatalog({ domainView: makeFakeDomainView('business') })
  const cap = (id: string) => catalog.byCapabilityId.get(id)!

  function buildDemo4StepDraft(options: { withItemFields?: boolean } = {}) {
    let s = createEmptyDraft()
    s = addDraftInput(s, {
      name: 'tableText',
      label: '表格文本',
      type: 'string',
      required: true,
    }).state
    const p = addDraftStep(s, cap('file.parse-table'), { stepId: 'parse' })
    s = bindStepParameter(p.state, 'parse', 'rawText', { source: 'input', name: 'tableText' }).state
    if (options.withItemFields) {
      s = {
        ...s,
        steps: s.steps.map(st =>
          st.stepId === 'parse' ? { ...st, declaredOutputItemFields: { records: ['status', 'caseVolume'] } } : st,
        ),
      }
    }
    const f = addDraftStep(s, cap('data.filter-records'), { stepId: 'filter' })
    s = bindStepParameter(f.state, 'filter', 'records', { source: 'step', stepId: 'parse', path: 'records' }).state
    const d = addDraftStep(s, cap('data.deduplicate-records'), { stepId: 'dedup' })
    s = bindStepParameter(d.state, 'dedup', 'records', { source: 'step', stepId: 'filter', path: 'records' }).state
    const e = addDraftStep(s, cap('excel.export-sheet'), { stepId: 'export' })
    s = bindStepParameter(e.state, 'export', 'records', { source: 'step', stepId: 'dedup', path: 'records' }).state
    return s
  }

  it('T03 & T10: validates 4-step demo chain, keeps unconfirmed array fields visible, and clears when declared', () => {
    const unconfirmed = buildDemo4StepDraft({ withItemFields: false })
    const res = assessCompositionDraft(unconfirmed, catalog)
    expect(res.executionAllowed).toBe(false)
    expect(res.state).toBe('review')
    expect(res.diagnostics.some(d => d.code === 'UNCONFIRMED_ARRAY_ITEM_FIELDS' && d.message.includes('status'))).toBe(true)
    expect(res.diagnostics.some(d => d.code === 'UNCONFIRMED_ARRAY_ITEM_FIELDS' && d.message.includes('caseVolume'))).toBe(true)
    expect(cap('excel.export-sheet').outputTypeByKey.get('artifactId')).toBe('artifactRef')

    const declared = buildDemo4StepDraft({ withItemFields: true })
    const resDeclared = assessCompositionDraft(declared, catalog)
    expect(resDeclared.executionAllowed).toBe(false)
    expect(resDeclared.state).toBe('structurally_valid')
    expect(resDeclared.summaryText).toContain('未执行')
    expect(resDeclared.diagnostics.some(d => d.code === 'UNCONFIRMED_ARRAY_ITEM_FIELDS')).toBe(false)

    // Overlay derives numbered steps & confirmed links strictly from bindings
    const ov = deriveCompositionOverlay(declared, resDeclared, makeFakeDomainView('business'), { heldStepId: 'filter' })
    expect(ov.steps).toHaveLength(4)
    expect(ov.links).toHaveLength(3)
    expect(ov.steps.find(x => x.stepId === 'filter')?.isHeld).toBe(true)
    expect(ov.steps.find(x => x.stepId === 'export')?.isHighlighted).toBe(false)
  })

  it('T04 & T05: blocks all 4 baseline compiler gaps (type mismatch, missing output, duplicate stepId, undeclared input)', () => {
    const base = buildDemo4StepDraft()

    // 1. parse.total -> filter.records
    const intToArr = bindStepParameter(base, 'filter', 'records', { source: 'step', stepId: 'parse', path: 'total' }).state
    const r1 = assessCompositionDraft(intToArr, catalog)
    expect(r1.state).toBe('invalid')
    expect(r1.diagnostics.some(d => d.code === 'TYPE_MISMATCH' && d.message.includes('整数') && d.message.includes('数组'))).toBe(true)

    // 2. parse.unknown -> filter.records
    const missingOut = bindStepParameter(base, 'filter', 'records', { source: 'step', stepId: 'parse', path: 'unknown' }).state
    const r2 = assessCompositionDraft(missingOut, catalog)
    expect(r2.state).toBe('invalid')
    expect(r2.diagnostics.some(d => d.code === 'MISSING_OUTPUT_PORT')).toBe(true)

    // 3. Duplicate stepId
    const dupId = { ...base, steps: [base.steps[0], base.steps[0]] }
    const r3 = assessCompositionDraft(dupId, catalog)
    expect(r3.state).toBe('invalid')
    expect(r3.diagnostics.some(d => d.code === 'DUPLICATE_STEP_ID')).toBe(true)

    // 4. Empty inputs[] referencing tableText
    const undeclInput = { ...base, inputs: [], steps: [base.steps[0]] }
    const r4 = assessCompositionDraft(undeclInput, catalog)
    expect(r4.state).toBe('invalid')
    expect(r4.diagnostics.some(d => d.code === 'UNDECLARED_WORKFLOW_INPUT')).toBe(true)

    // Same capability with different stepId is allowed
    const dupCap = duplicateDraftStep(createEmptyDraft().steps.length ? base : addDraftStep(createEmptyDraft(), cap('file.parse-table'), { stepId: 'p1' }).state, 'p1')
    expect(dupCap.ok).toBe(true)
    expect(dupCap.createdStepId).not.toBe('p1')
  })

  it('T06: distinguishes self-ref, forward-ref, 3-node cycle, and legal diamond DAG', () => {
    const empty = createEmptyDraft()
    // Self reference
    let self = addDraftStep(empty, cap('data.filter-records'), { stepId: 'f' }).state
    self = bindStepParameter(self, 'f', 'records', { source: 'step', stepId: 'f', path: 'records' }).state
    expect(assessCompositionDraft(self, catalog).diagnostics.some(d => d.code === 'SELF_REFERENCE')).toBe(true)

    // Forward reference
    let fwd = addDraftStep(empty, cap('data.filter-records'), { stepId: 'f' }).state
    fwd = addDraftStep(fwd, cap('file.parse-table'), { stepId: 'p' }).state
    fwd = bindStepParameter(fwd, 'f', 'records', { source: 'step', stepId: 'p', path: 'records' }).state
    expect(assessCompositionDraft(fwd, catalog).diagnostics.some(d => d.code === 'FORWARD_STEP_REFERENCE')).toBe(true)

    // 3-node cycle
    let cyc = addDraftStep(empty, cap('data.filter-records'), { stepId: 'a' }).state
    cyc = addDraftStep(cyc, cap('data.filter-records'), { stepId: 'b' }).state
    cyc = addDraftStep(cyc, cap('data.filter-records'), { stepId: 'c' }).state
    cyc = bindStepParameter(cyc, 'a', 'records', { source: 'step', stepId: 'b', path: 'records' }).state
    cyc = bindStepParameter(cyc, 'b', 'records', { source: 'step', stepId: 'c', path: 'records' }).state
    cyc = bindStepParameter(cyc, 'c', 'records', { source: 'step', stepId: 'a', path: 'records' }).state
    expect(assessCompositionDraft(cyc, catalog).diagnostics.some(d => d.code === 'CYCLE_DETECTED')).toBe(true)

    // Legal diamond DAG (parse -> filterA, parse -> filterB)
    let dia = addDraftInput(empty, { name: 't', label: 't', type: 'string', required: true }).state
    dia = addDraftStep(dia, cap('file.parse-table'), { stepId: 'parse' }).state
    dia = bindStepParameter(dia, 'parse', 'rawText', { source: 'input', name: 't' }).state
    dia = addDraftStep(dia, cap('data.filter-records'), { stepId: 'f1' }).state
    dia = bindStepParameter(dia, 'f1', 'records', { source: 'step', stepId: 'parse', path: 'records' }).state
    dia = addDraftStep(dia, cap('data.filter-records'), { stepId: 'f2' }).state
    dia = bindStepParameter(dia, 'f2', 'records', { source: 'step', stepId: 'parse', path: 'records' }).state
    expect(assessCompositionDraft(dia, catalog).diagnostics.some(d => d.code === 'CYCLE_DETECTED')).toBe(false)

    // Move preview warns about affected upstream/downstream and blocks illegal move before mutating
    const moveImpact = previewMoveStep(dia, 'parse', 2)
    expect(moveImpact.allowed).toBe(false)
    expect(moveImpact.affectedDownstream.sort()).toEqual(['f1', 'f2'])
    expect(moveDraftStep(dia, 'parse', 2).ok).toBe(false)
    expect(moveDraftStep(dia, 'f1', 2).ok).toBe(true)
  })

  it('T07, T08, T09: checks versions, falsy const values, all 6 binding sources, path guards, and risk separation', () => {
    expect(parseSafeOutputPath('__proto__.polluted').ok).toBe(false)
    expect(parseSafeOutputPath('a..b').ok).toBe(false)
    expect(parseSafeOutputPath('a.b.c.d.e.f.g').ok).toBe(false)

    let s = addDraftStep(createEmptyDraft(), cap('file.parse-table'), { stepId: 'p' }).state
    // Future version rejected
    const futureVer = { ...s, steps: [{ ...s.steps[0], capabilityVersion: 99 }] }
    expect(assessCompositionDraft(futureVer, catalog).diagnostics.some(d => d.code === 'FUTURE_CAPABILITY_VERSION')).toBe(true)

    // Explicit "" on const string must NOT be treated as MISSING_REQUIRED_PARAMETER
    s = bindStepParameter(s, 'p', 'rawText', { source: 'const', value: '' }).state
    expect(assessCompositionDraft(s, catalog).diagnostics.some(d => d.code === 'MISSING_REQUIRED_PARAMETER')).toBe(false)

    // Variable / context / template / unknown source
    s = addDraftVariable(s, { name: 'vText', label: 'v', type: 'string' }).state
    s = bindStepParameter(s, 'p', 'rawText', { source: 'variable', name: 'vText' }).state
    expect(assessCompositionDraft(s, catalog).state).toBe('structurally_valid')

    s = bindStepParameter(s, 'p', 'rawText', { source: 'context', key: 'easySession' }).state
    expect(assessCompositionDraft(s, catalog).diagnostics.some(d => d.code === 'CONTEXT_REQUIRES_REVIEW')).toBe(true)

    s = bindStepParameter(s, 'p', 'rawText', { source: 'template', templateId: 't1', field: 'body' }).state
    expect(assessCompositionDraft(s, catalog).diagnostics.some(d => d.code === 'TEMPLATE_REQUIRES_REVIEW')).toBe(true)

    s = bindStepParameter(s, 'p', 'rawText', { source: 'magic' } as unknown as Parameters<typeof bindStepParameter>[3]).state
    expect(assessCompositionDraft(s, catalog).diagnostics.some(d => d.code === 'UNSUPPORTED_BINDING_SOURCE')).toBe(true)

    // Manual confirm with default true still requires human review
    const manualDraft = addDraftStep(createEmptyDraft(), cap('manual.confirm'), { stepId: 'm' }).state
    const mRes = assessCompositionDraft(manualDraft, catalog)
    expect(mRes.state).toBe('review')
    expect(mRes.diagnostics.some(d => d.code === 'MANUAL_REVIEW_REQUIRED')).toBe(true)

    // Synthetic write & restricted capabilities are always blocked even with supportsDryRun=true
    const extraCaps: CapabilityDefinition[] = [
      ...listCapabilities(),
      {
        id: 'test.write-op',
        version: 1,
        title: '写入测试',
        description: '合成写入',
        categoryId: 'data-analytics',
        maturity: 'available',
        operationType: 'write',
        inputSchema: {},
        outputSchema: { ok: 'boolean' },
        parameterSchema: [],
        requiredContext: [],
        requiredPermissions: [],
        supportsDryRun: true,
        supportsCheckpoint: false,
        supportsResume: false,
        retryPolicy: { maxAttempts: 1, backoffMs: 0 },
        errorContract: [],
        executorId: 'exec.none',
      },
      {
        id: 'test.restricted-op',
        version: 1,
        title: '受限测试',
        description: '合成受限',
        categoryId: 'data-analytics',
        maturity: 'restricted',
        operationType: 'pure',
        inputSchema: {},
        outputSchema: { ok: 'boolean' },
        parameterSchema: [],
        requiredContext: [],
        requiredPermissions: [],
        supportsDryRun: true,
        supportsCheckpoint: false,
        supportsResume: false,
        retryPolicy: { maxAttempts: 1, backoffMs: 0 },
        errorContract: [],
        executorId: 'exec.none',
      },
    ]
    const cat2 = buildCapabilityCatalog({ capabilities: extraCaps })
    const blockedDraft = {
      inputs: [],
      variables: [],
      steps: [
        { stepId: 'w', capabilityId: 'test.write-op', capabilityVersion: 1, title: '写入测试', bindings: {} },
        { stepId: 'r', capabilityId: 'test.restricted-op', capabilityVersion: 1, title: '受限测试', bindings: {} },
      ],
    }
    const bRes = assessCompositionDraft(blockedDraft, cat2)
    expect(bRes.state).toBe('invalid')
    expect(bRes.executionAllowed).toBe(false)
    expect(bRes.diagnostics.some(d => d.code === 'BLOCKED_OPERATION_TYPE')).toBe(true)
    expect(bRes.diagnostics.some(d => d.code === 'RESTRICTED_CAPABILITY')).toBe(true)
  })

  it('T11: supports undo/redo, safe remove without auto-rewire, recommender ranking, and limits', () => {
    const demo = buildDemo4StepDraft()
    expect(previewRemoveStep(demo, 'filter').dependentSteps).toEqual(['dedup'])
    const removed = removeDraftStep(demo, 'filter')
    expect(removed.ok).toBe(true)
    // dedup still points to missing 'filter' (never auto-rewired to 'parse'!)
    const afterRemoveAssess = assessCompositionDraft(removed.state, catalog)
    expect(afterRemoveAssess.diagnostics.some(d => d.code === 'MISSING_UPSTREAM_STEP' && d.stepId === 'dedup')).toBe(true)

    const undone = undoDraft(removed.state)
    expect(undone.ok).toBe(true)
    expect(undone.state.steps).toHaveLength(4)
    const redone = redoDraft(undone.state)
    expect(redone.ok).toBe(true)
    expect(redone.state.steps).toHaveLength(3)

    expect(unbindStepParameter(demo, 'export', 'records').state.steps.find(s => s.stepId === 'export')?.bindings.records).toBeUndefined()

    // Recommender for parse.records puts array-matching targets in recommended and non-array in incompatible
    const rec = recommendCandidatesForOutput({
      draft: demo,
      sourceStepId: 'parse',
      outputKey: 'records',
      catalogIndex: catalog,
    })
    expect(rec.recommended.some(c => c.targetCapabilityId === 'data.filter-records' && c.targetParameterKey === 'records')).toBe(true)
    expect(rec.incompatible.some(c => c.targetType === 'string')).toBe(true)

    // Step limit enforced cleanly without corrupting draft
    let limited = createEmptyDraft({ maxSteps: 2, maxBindings: 2, maxHistory: 2 })
    limited = addDraftStep(limited, cap('file.parse-table'), { stepId: 's1' }).state
    limited = addDraftStep(limited, cap('file.parse-table'), { stepId: 's2' }).state
    const over = addDraftStep(limited, cap('file.parse-table'), { stepId: 's3' })
    expect(over.ok).toBe(false)
    expect(over.errorCode).toBe('STEP_LIMIT_EXCEEDED')
    expect(over.state.steps).toHaveLength(2)
  })

  it('benchmarks pure candidate & rule calculation on 8 caps and synthetic 100 caps / 32 steps / 128 bindings', () => {
    const percentile = (arr: number[], p: number) => {
      const sorted = [...arr].sort((a, b) => a - b)
      return Number(sorted[Math.max(0, Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1))].toFixed(3))
    }
    const baseDemo = buildDemo4StepDraft()
    // Warmup
    for (let i = 0; i < 10; i += 1) {
      assessCompositionDraft(baseDemo, catalog)
      recommendCandidatesForOutput({ draft: baseDemo, sourceStepId: 'parse', outputKey: 'records', catalogIndex: catalog })
    }
    const smallSamples: number[] = []
    for (let i = 0; i < 100; i += 1) {
      const t0 = performance.now()
      assessCompositionDraft(baseDemo, catalog)
      recommendCandidatesForOutput({ draft: baseDemo, sourceStepId: 'parse', outputKey: 'records', catalogIndex: catalog })
      smallSamples.push(performance.now() - t0)
    }

    // Synthetic 100 capabilities / 32 steps / 128 bindings
    const synthCaps: CapabilityDefinition[] = Array.from({ length: 100 }, (_, i) => ({
      id: `synth.cap-${String(i).padStart(3, '0')}`,
      version: 1,
      title: `合成能力${i}`,
      description: '性能测试',
      categoryId: 'data-analytics',
      maturity: 'available',
      operationType: 'pure',
      inputSchema: { records: 'array' },
      outputSchema: { records: 'array', count: 'integer' },
      parameterSchema: [
        { key: 'records', label: '记录', description: '', type: 'array', required: true },
        { key: 'p1', label: 'p1', description: '', type: 'string', defaultValue: 'a' },
        { key: 'p2', label: 'p2', description: '', type: 'string', defaultValue: 'b' },
        { key: 'p3', label: 'p3', description: '', type: 'integer', defaultValue: 1 },
      ],
      requiredContext: [],
      requiredPermissions: [],
      supportsDryRun: true,
      supportsCheckpoint: true,
      supportsResume: true,
      retryPolicy: { maxAttempts: 1, backoffMs: 0 },
      errorContract: [],
      executorId: 'exec.synth',
    }))
    const synthCat = buildCapabilityCatalog({ capabilities: synthCaps })
    const synthSteps = Array.from({ length: 32 }, (_, i) => ({
      stepId: `s${i}`,
      capabilityId: `synth.cap-${String(i).padStart(3, '0')}`,
      capabilityVersion: 1,
      title: `合成能力${i}`,
      bindings: {
        records:
          i === 0
            ? ({ source: 'input', name: 'init' } as const)
            : ({ source: 'step', stepId: `s${i - 1}`, path: 'records' } as const),
        p1: { source: 'const', value: 'x' } as const,
        p2: { source: 'const', value: 'y' } as const,
        p3: { source: 'const', value: 1 } as const,
      },
    }))
    const synthDraft = {
      inputs: [{ name: 'init', label: 'init', type: 'array' as const, required: true }],
      variables: [],
      steps: synthSteps,
    }
    for (let i = 0; i < 10; i += 1) {
      assessCompositionDraft(synthDraft, synthCat)
      recommendCandidatesForOutput({ draft: synthDraft, sourceStepId: 's0', outputKey: 'records', catalogIndex: synthCat })
    }
    const largeSamples: number[] = []
    for (let i = 0; i < 100; i += 1) {
      const t0 = performance.now()
      assessCompositionDraft(synthDraft, synthCat)
      recommendCandidatesForOutput({ draft: synthDraft, sourceStepId: 's0', outputKey: 'records', catalogIndex: synthCat })
      largeSamples.push(performance.now() - t0)
    }
    const smallP95 = percentile(smallSamples, 0.95)
    const largeP95 = percentile(largeSamples, 0.95)
    console.log(
      `[composition-bench] 8caps p50=${percentile(smallSamples, 0.5)}ms p95=${smallP95}ms max=${percentile(smallSamples, 1)}ms | ` +
        `100caps/32steps/128binds p50=${percentile(largeSamples, 0.5)}ms p95=${largeP95}ms max=${percentile(largeSamples, 1)}ms`,
    )
    expect(Number.isFinite(smallP95)).toBe(true)
    expect(Number.isFinite(largeP95)).toBe(true)
    expect(largeP95).toBeLessThan(100)
  })
})

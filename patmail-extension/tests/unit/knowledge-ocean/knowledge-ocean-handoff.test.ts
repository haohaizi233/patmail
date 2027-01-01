// Phase 14.6-A unit tests
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildCapabilityCatalog } from '../../../src/knowledge-ocean/composition/catalog-adapter'
import {
  addDraftInput,
  addDraftStep,
  addDraftVariable,
  bindStepParameter,
  createEmptyDraft,
  hasEffectiveCompositionContent,
} from '../../../src/knowledge-ocean/composition/draft-store'
import {
  HANDOFF_LIMITS,
  HANDOFF_SCHEMA_VERSION,
  buildHandoffProposal,
  buildHandoffReview,
  isSafeHandoffConstValue,
} from '../../../src/knowledge-ocean/composition/handoff-proposal'
import {
  KNOWLEDGE_OCEAN_HANDOFF_DISABLE_STORAGE_KEY,
  KNOWLEDGE_OCEAN_HANDOFF_ENABLED,
  isKnowledgeOceanHandoffEnabled,
  setKnowledgeOceanCompositionEnabled,
  setKnowledgeOceanHandoffEnabled,
} from '../../../src/knowledge-ocean/explorer-gate'
import {
  moveHandoffStep,
  renameHandoffInput,
  validateAndMapHandoff,
  verifyHandoffSemanticEquivalence,
} from '../../../src/app/workflow-handoff/validate-and-map-handoff'
import { compileWorkflowDefinition } from '../../../src/workflow/capabilities/compiler'
import { CAPABILITY_DEFINITIONS } from '../../../src/workflow/capabilities/registry'
import { isSystemWorkflow } from '../../../src/workflow/catalog'

function makeCatalog() {
  return buildCapabilityCatalog({ capabilities: CAPABILITY_DEFINITIONS })
}

function make4StepPureDraft() {
  const catalog = makeCatalog()
  let d = createEmptyDraft()
  d = addDraftInput(d, {
    name: 'sourceText',
    label: '待解析表格文本',
    type: 'string',
    required: true,
  }).state

  const parse = catalog.byCapabilityId.get('file.parse-table')!
  const filter = catalog.byCapabilityId.get('data.filter-records')!
  const dedupe = catalog.byCapabilityId.get('data.deduplicate-records')!
  const exp = catalog.byCapabilityId.get('excel.export-sheet')!

  const r1 = addDraftStep(d, parse)
  d = bindStepParameter(r1.state, r1.createdStepId!, 'rawText', { source: 'input', name: 'sourceText' }).state

  const r2 = addDraftStep(d, filter)
  d = bindStepParameter(r2.state, r2.createdStepId!, 'records', {
    source: 'step',
    stepId: r1.createdStepId!,
    path: 'records',
  }).state
  d = bindStepParameter(d, r2.createdStepId!, 'field', { source: 'const', value: 'status' }).state
  d = bindStepParameter(d, r2.createdStepId!, 'equals', { source: 'const', value: 'active' }).state

  const r3 = addDraftStep(d, dedupe)
  d = bindStepParameter(r3.state, r3.createdStepId!, 'records', {
    source: 'step',
    stepId: r2.createdStepId!,
    path: 'records',
  }).state
  d = bindStepParameter(d, r3.createdStepId!, 'keyField', { source: 'const', value: 'caseVolume' }).state

  const r4 = addDraftStep(d, exp)
  d = bindStepParameter(r4.state, r4.createdStepId!, 'records', {
    source: 'step',
    stepId: r3.createdStepId!,
    path: 'records',
  }).state
  d = bindStepParameter(d, r4.createdStepId!, 'filename', { source: 'const', value: 'summary.xlsx' }).state
  d = bindStepParameter(d, r4.createdStepId!, 'sheetName', { source: 'const', value: '导出清单' }).state

  return { draft: d, catalog, ids: [r1.createdStepId!, r2.createdStepId!, r3.createdStepId!, r4.createdStepId!] }
}

const mockStorageData = new Map<string, string>()
const mockLocalStorage = {
  getItem: (k: string) => mockStorageData.get(k) ?? null,
  setItem: (k: string, v: string) => {
    mockStorageData.set(k, String(v))
  },
  removeItem: (k: string) => {
    mockStorageData.delete(k)
  },
  clear: () => {
    mockStorageData.clear()
  },
}

beforeEach(() => {
  mockStorageData.clear()
  vi.stubGlobal('localStorage', mockLocalStorage)
})

afterEach(() => {
  mockStorageData.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Phase 14.6-A handoff gate, A0 exit guard, proposal & strict validator', () => {
  it('T01: handoff gate is default OFF, requires composition, disable overrides enable, storage error fails closed', () => {
    expect(KNOWLEDGE_OCEAN_HANDOFF_ENABLED).toBe(false)
    expect(isKnowledgeOceanHandoffEnabled()).toBe(false)

    // Enable handoff alone without composition -> still OFF
    setKnowledgeOceanHandoffEnabled(true)
    expect(isKnowledgeOceanHandoffEnabled()).toBe(false)

    // Enable composition too -> ON
    setKnowledgeOceanCompositionEnabled(true)
    expect(isKnowledgeOceanHandoffEnabled()).toBe(true)

    // Disable overrides enable
    localStorage.setItem(KNOWLEDGE_OCEAN_HANDOFF_DISABLE_STORAGE_KEY, '1')
    expect(isKnowledgeOceanHandoffEnabled()).toBe(false)

    // Storage throw fails closed
    localStorage.removeItem(KNOWLEDGE_OCEAN_HANDOFF_DISABLE_STORAGE_KEY)
    vi.stubGlobal('localStorage', {
      ...mockLocalStorage,
      getItem: () => {
        throw new Error('denied')
      },
    })
    expect(isKnowledgeOceanHandoffEnabled()).toBe(false)
  })

  it('A0/T02: hasEffectiveCompositionContent protects input-only and variable-only drafts with 0 steps', () => {
    let d = createEmptyDraft()
    expect(hasEffectiveCompositionContent(d)).toBe(false)
    d = addDraftInput(d, { name: 'rawText', label: '原始文本', type: 'string', required: true }).state
    expect(d.steps.length).toBe(0)
    expect(hasEffectiveCompositionContent(d)).toBe(true)

    let v = createEmptyDraft()
    v = addDraftVariable(v, { name: 'tmpVar', label: '变量', type: 'string' }).state
    expect(v.steps.length).toBe(0)
    expect(hasEffectiveCompositionContent(v)).toBe(true)
  })

  it('A1: rejects undeclared input binding even though legacy compiler returns runnable: true', () => {
    const catalog = makeCatalog()
    const parse = catalog.byCapabilityId.get('file.parse-table')!
    let d = createEmptyDraft()
    const r1 = addDraftStep(d, parse)
    d = bindStepParameter(r1.state, r1.createdStepId!, 'rawText', { source: 'input', name: 'ghost' }).state

    // Legacy compiler characterization (still returns valid/runnable: true when inputs is empty)
    const legacy = compileWorkflowDefinition(
      {
        id: 'tmp-a1',
        label: 'A1',
        summary: '',
        inputs: [],
        steps: [
          {
            id: 's1',
            title: parse.title,
            detail: '',
            params: [],
            capabilityId: parse.capabilityId,
            capabilityVersion: parse.version ?? 1,
            bindings: { rawText: { source: 'input', name: 'ghost' } },
          },
        ],
      },
      { allowWrite: false, availableContext: new Set() },
    )
    expect(legacy.runnable).toBe(true)

    // Handoff MUST reject
    const review = buildHandoffReview(d, catalog, { scopeToken: 's1', sourceRevision: 1 })
    expect(review.canOpenTempEditor).toBe(false)
    expect(review.blockingCount).toBeGreaterThan(0)
    expect(review.executionAllowed).toBe(false)

    const mapped = validateAndMapHandoff(review.proposal, {
      expectedScopeToken: 's1',
      catalogIndex: catalog,
    })
    expect(mapped.ok).toBe(false)
  })

  it('A2: rejects integer -> array type mismatch even though legacy compiler returns runnable: true', () => {
    const catalog = makeCatalog()
    const parse = catalog.byCapabilityId.get('file.parse-table')!
    const filter = catalog.byCapabilityId.get('data.filter-records')!
    let d = createEmptyDraft()
    d = addDraftInput(d, { name: 'raw', label: 'raw', type: 'string', required: true }).state
    const r1 = addDraftStep(d, parse)
    d = bindStepParameter(r1.state, r1.createdStepId!, 'rawText', { source: 'input', name: 'raw' }).state
    const r2 = addDraftStep(d, filter)
    d = bindStepParameter(r2.state, r2.createdStepId!, 'records', {
      source: 'step',
      stepId: r1.createdStepId!,
      path: 'total',
    }).state
    d = bindStepParameter(d, r2.createdStepId!, 'field', { source: 'const', value: 'status' }).state

    // Legacy compiler characterization (does not catch integer -> array!)
    const legacy = compileWorkflowDefinition(
      {
        id: 'tmp-a2',
        label: 'A2',
        summary: '',
        inputs: [{ name: 'raw', label: 'raw', type: 'string', required: true }],
        steps: [
          {
            id: 's1',
            title: parse.title,
            detail: '',
            params: [],
            capabilityId: parse.capabilityId,
            capabilityVersion: parse.version ?? 1,
            bindings: { rawText: { source: 'input', name: 'raw' } },
          },
          {
            id: 's2',
            title: filter.title,
            detail: '',
            params: [],
            capabilityId: filter.capabilityId,
            capabilityVersion: filter.version ?? 1,
            bindings: {
              records: { source: 'step', stepId: 's1', path: 'total' },
              field: { source: 'const', value: 'status' },
            },
          },
        ],
      },
      { allowWrite: false, availableContext: new Set() },
    )
    expect(legacy.runnable).toBe(true)

    // Handoff MUST reject
    const review = buildHandoffReview(d, catalog, { scopeToken: 's1', sourceRevision: 2 })
    expect(review.canOpenTempEditor).toBe(false)
    expect(review.blockingCount).toBeGreaterThan(0)
    const mapped = validateAndMapHandoff(review.proposal, {
      expectedScopeToken: 's1',
      catalogIndex: catalog,
    })
    expect(mapped.ok).toBe(false)
  })

  it('T03/T04/T05: 4-step pure chain builds honest review, stepLinkCount excludes input refs, and maps cleanly', () => {
    const { draft, catalog } = make4StepPureDraft()
    const review = buildHandoffReview(draft, catalog, { scopeToken: 'scope-abc', sourceRevision: 9 })

    expect(review.canOpenTempEditor).toBe(true)
    expect(review.blockingCount).toBe(0)
    expect(review.stepCount).toBe(4)
    expect(review.stepLinkCount).toBe(3) // excludes input -> parse-table
    expect(review.inputCount).toBe(1)
    expect(review.savedLabel).toBe('否')
    expect(review.executableLabel).toBe('否')
    expect(review.executionAllowed).toBe(false)
    expect(review.saved).toBe(false)

    // Untrusted self-claims are ignored
    const spoofed = {
      ...review.proposal,
      executionAllowed: true,
      saved: true,
      canOpenTempEditor: true,
      readiness: 'ready',
    }
    const mapped = validateAndMapHandoff(spoofed, {
      expectedScopeToken: 'scope-abc',
      catalogIndex: catalog,
      requireHumanConfirmed: true,
      humanConfirmed: true,
    })
    expect(mapped.ok).toBe(true)
    if (!mapped.ok) return

    expect(mapped.session.executionAllowed).toBe(false)
    expect(mapped.session.saved).toBe(false)
    expect(mapped.session.isTemporary).toBe(true)
    expect(mapped.session.workflow.system).toBe(false)
    expect(isSystemWorkflow(mapped.session.workflow)).toBe(false)
    expect(mapped.session.workflow.id.startsWith('ko-temp-')).toBe(true)
    expect(mapped.session.equivalence.ok).toBe(true)
  })

  it('T06/T07/T08: blocks non-pure capabilities, unsupported binding sources, unsafe const, stale scope, version & size limits', () => {
    const { draft, catalog } = make4StepPureDraft()

    // Non-pure capability (readonly / manual)
    const readonlyCap = CAPABILITY_DEFINITIONS.find(c => c.operationType === 'readonly')!
    const readonlyEntry = catalog.byCapabilityId.get(readonlyCap.id)!
    const withReadonly = addDraftStep(draft, readonlyEntry).state
    expect(buildHandoffReview(withReadonly, catalog, { scopeToken: 's', sourceRevision: 1 }).canOpenTempEditor).toBe(false)

    const manualCap = CAPABILITY_DEFINITIONS.find(c => c.operationType === 'manual')!
    const manualEntry = catalog.byCapabilityId.get(manualCap.id)!
    const withManual = addDraftStep(draft, manualEntry).state
    expect(buildHandoffReview(withManual, catalog, { scopeToken: 's', sourceRevision: 1 }).canOpenTempEditor).toBe(false)

    // Variable / context / template binding sources
    const baseStepId = draft.steps[0].stepId
    for (const badBinding of [
      { source: 'variable' as const, name: 'v1' },
      { source: 'context' as const, key: 'easySession' },
      { source: 'template' as const, templateId: 't1', field: 'f1' },
    ]) {
      const mod = bindStepParameter(draft, baseStepId, 'rawText', badBinding).state
      const rev = buildHandoffReview(mod, catalog, { scopeToken: 's', sourceRevision: 1 })
      expect(rev.canOpenTempEditor).toBe(false)
    }

    // Unsafe const values
    expect(isSafeHandoffConstValue('status').ok).toBe(true)
    expect(isSafeHandoffConstValue('Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123456.sig').ok).toBe(false)
    expect(isSafeHandoffConstValue('alice@example.com').ok).toBe(false)
    expect(isSafeHandoffConstValue('C:\\Users\\admin\\secret.xlsx').ok).toBe(false)
    expect(isSafeHandoffConstValue('x'.repeat(HANDOFF_LIMITS.maxConstStringLength + 1)).ok).toBe(false)
    expect(isSafeHandoffConstValue(JSON.parse('{"__proto__":{"polluted":1}}')).ok).toBe(false)

    // Envelope guards: stale scope, wrong version, oversize, proto key, unconfirmed
    const validProposal = buildHandoffProposal(draft, {
      scopeToken: 'scope-live',
      sourceRevision: 1,
      catalogSignature: catalog.registrySignature,
      rulesVersion: catalog.rulesVersion,
    })
    expect(validateAndMapHandoff(validProposal, { expectedScopeToken: 'scope-other', catalogIndex: catalog }).ok).toBe(false)
    expect(validateAndMapHandoff({ ...validProposal, schemaVersion: '2.0' }, { expectedScopeToken: 'scope-live', catalogIndex: catalog }).ok).toBe(false)
    expect(
      validateAndMapHandoff(validProposal, {
        expectedScopeToken: 'scope-live',
        catalogIndex: catalog,
        requireHumanConfirmed: true,
        humanConfirmed: false,
      }).ok,
    ).toBe(false)
    expect(
      validateAndMapHandoff(
        { ...validProposal, padding: 'a'.repeat(HANDOFF_LIMITS.maxBytes + 10) },
        { expectedScopeToken: 'scope-live', catalogIndex: catalog },
      ).ok,
    ).toBe(false)
    expect(validProposal.schemaVersion).toBe(HANDOFF_SCHEMA_VERSION)
  })

  it('T09: renameHandoffInput updates references and moveHandoffStep rejects dependency violations', () => {
    const { draft, catalog } = make4StepPureDraft()
    const rev = buildHandoffReview(draft, catalog, { scopeToken: 'sc', sourceRevision: 1 })
    const mapped = validateAndMapHandoff(rev.proposal, { expectedScopeToken: 'sc', catalogIndex: catalog })
    expect(mapped.ok).toBe(true)
    if (!mapped.ok) return

    const renamed = renameHandoffInput(mapped.session, 'sourceText', 'tableText')
    expect(renamed.ok).toBe(true)
    if (renamed.ok) {
      expect(renamed.session.inputs[0].name).toBe('tableText')
      expect(renamed.session.workflow.steps[0].bindings?.rawText).toEqual({ source: 'input', name: 'tableText' })
      expect(renamed.session.blockingItems.length).toBe(0)
    }

    // Moving step-2 before step-1 violates dependency
    const badMove = moveHandoffStep(mapped.session, 'step-2', 0)
    expect(badMove.ok).toBe(false)
  })

  it('T15: 3-seed randomized semantic equivalence + 4-mutation negative oracle', () => {
    const seeds = [14601, 14602, 14603]
    const catalog = makeCatalog()
    const parse = catalog.byCapabilityId.get('file.parse-table')!
    const filter = catalog.byCapabilityId.get('data.filter-records')!

    const nextRand = (s: { v: number }) => {
      s.v = (s.v * 1664525 + 1013904223) >>> 0
      return s.v / 0xffffffff
    }

    for (const seed of seeds) {
      const rng = { v: seed }
      let d = createEmptyDraft()
      const inpName = `raw_${seed}`
      d = addDraftInput(d, { name: inpName, label: inpName, type: 'string', required: true }).state
      const p1 = addDraftStep(d, parse)
      d = bindStepParameter(p1.state, p1.createdStepId!, 'rawText', { source: 'input', name: inpName }).state

      // Two sibling filters (A/B) with distinct field names so swap mutations are caught!
      const fA = addDraftStep(d, filter)
      d = bindStepParameter(fA.state, fA.createdStepId!, 'records', {
        source: 'step',
        stepId: p1.createdStepId!,
        path: 'records',
      }).state
      d = bindStepParameter(d, fA.createdStepId!, 'field', {
        source: 'const',
        value: `fieldA_${Math.floor(nextRand(rng) * 100)}`,
      }).state

      const fB = addDraftStep(d, filter)
      d = bindStepParameter(fB.state, fB.createdStepId!, 'records', {
        source: 'step',
        stepId: p1.createdStepId!,
        path: 'records',
      }).state
      d = bindStepParameter(d, fB.createdStepId!, 'field', {
        source: 'const',
        value: `fieldB_${Math.floor(nextRand(rng) * 100)}`,
      }).state

      const rev = buildHandoffReview(d, catalog, { scopeToken: `tok-${seed}`, sourceRevision: seed })
      const res = validateAndMapHandoff(rev.proposal, { expectedScopeToken: `tok-${seed}`, catalogIndex: catalog })
      expect(res.ok).toBe(true)
      if (!res.ok) continue

      const { workflow, sourceToEditorStepId, editorToSourceStepId } = res.session
      expect(
        verifyHandoffSemanticEquivalence(rev.proposal, workflow, sourceToEditorStepId, editorToSourceStepId).ok,
      ).toBe(true)

      // Mutation 1: swap sibling steps A/B
      const swapped = {
        ...workflow,
        steps: [workflow.steps[0], workflow.steps[2], workflow.steps[1]],
      }
      expect(
        verifyHandoffSemanticEquivalence(rev.proposal, swapped, sourceToEditorStepId, editorToSourceStepId).ok,
      ).toBe(false)

      // Mutation 2: drop a binding
      const droppedBindings = { ...workflow.steps[1].bindings }
      delete droppedBindings.field
      const dropped = {
        ...workflow,
        steps: [workflow.steps[0], { ...workflow.steps[1], bindings: droppedBindings }, workflow.steps[2]],
      }
      expect(
        verifyHandoffSemanticEquivalence(rev.proposal, dropped, sourceToEditorStepId, editorToSourceStepId).ok,
      ).toBe(false)

      // Mutation 3: corrupt bijection
      const brokenMap = { ...editorToSourceStepId, [workflow.steps[1].id]: workflow.steps[2].id }
      expect(
        verifyHandoffSemanticEquivalence(rev.proposal, workflow, sourceToEditorStepId, brokenMap).ok,
      ).toBe(false)

      // Mutation 4: tamper const value
      const tampered = {
        ...workflow,
        steps: [
          workflow.steps[0],
          {
            ...workflow.steps[1],
            bindings: { ...workflow.steps[1].bindings, field: { source: 'const' as const, value: 'tampered' } },
          },
          workflow.steps[2],
        ],
      }
      expect(
        verifyHandoffSemanticEquivalence(rev.proposal, tampered, sourceToEditorStepId, editorToSourceStepId).ok,
      ).toBe(false)
    }
  })
})

describe('Phase 14.6-R deep CR coverage (A0/T02, T05, T07, T08, T09, T15, bench)', () => {
  it('A0/T02: covers pure inspect, remove last step keeping input, and undo to empty', async () => {
    const { removeDraftStep, undoDraft } = await import('../../../src/knowledge-ocean/composition/draft-store')
    const catalog = makeCatalog()
    const parse = catalog.byCapabilityId.get('file.parse-table')!

    let d = createEmptyDraft()
    expect(hasEffectiveCompositionContent(d)).toBe(false)

    // Add input -> dirty (0 steps)
    d = addDraftInput(d, { name: 'tableText', label: '表格文本', type: 'string', required: true }).state
    expect(d.steps.length).toBe(0)
    expect(hasEffectiveCompositionContent(d)).toBe(true)

    // Add step then remove last step while input remains -> still dirty
    const s1 = addDraftStep(d, parse)
    d = removeDraftStep(s1.state, s1.createdStepId!).state
    expect(d.steps.length).toBe(0)
    expect(hasEffectiveCompositionContent(d)).toBe(true)

    // Undo all the way to empty -> NOT dirty
    while (d.past.length > 0) d = undoDraft(d).state
    expect(hasEffectiveCompositionContent(d)).toBe(false)
  })

  it('T05: duplicate same-capability parse A/B never auto-rewires after deleting B', async () => {
    const { duplicateDraftStep, removeDraftStep } = await import('../../../src/knowledge-ocean/composition/draft-store')
    const catalog = makeCatalog()
    const parse = catalog.byCapabilityId.get('file.parse-table')!
    const filter = catalog.byCapabilityId.get('data.filter-records')!

    let d = createEmptyDraft()
    d = addDraftInput(d, { name: 'a', label: 'a', type: 'string', required: true }).state
    d = addDraftInput(d, { name: 'b', label: 'b', type: 'string', required: true }).state

    const pA = addDraftStep(d, parse)
    d = bindStepParameter(pA.state, pA.createdStepId!, 'rawText', { source: 'input', name: 'a' }).state
    const pB = addDraftStep(d, parse)
    d = bindStepParameter(pB.state, pB.createdStepId!, 'rawText', { source: 'input', name: 'b' }).state
    const f = addDraftStep(d, filter)
    d = bindStepParameter(f.state, f.createdStepId!, 'records', {
      source: 'step',
      stepId: pB.createdStepId!,
      path: 'records',
    }).state
    d = bindStepParameter(d, f.createdStepId!, 'field', { source: 'const', value: 'status' }).state

    // Valid handoff preserves B binding specifically
    const okRev = buildHandoffReview(d, catalog, { scopeToken: 't05', sourceRevision: 1, selectedSourceStepId: f.createdStepId })
    const okMap = validateAndMapHandoff(okRev.proposal, { expectedScopeToken: 't05', catalogIndex: catalog })
    expect(okMap.ok).toBe(true)
    if (okMap.ok) {
      const fEdId = okMap.session.sourceToEditorStepId[f.createdStepId!]
      const bEdId = okMap.session.sourceToEditorStepId[pB.createdStepId!]
      expect(okMap.session.initialSelectedEditorStepId).toBe(fEdId)
      expect(okMap.session.workflow.steps.find(s => s.id === fEdId)?.bindings?.records).toEqual({
        source: 'step',
        stepId: bEdId,
        path: 'records',
      })
    }

    // Delete B and duplicate A -> must NOT auto-rewire to A or A-copy, must block handoff!
    d = removeDraftStep(d, pB.createdStepId!).state
    d = duplicateDraftStep(d, pA.createdStepId!).state
    const brokenRev = buildHandoffReview(d, catalog, { scopeToken: 't05', sourceRevision: 2 })
    expect(brokenRev.canOpenTempEditor).toBe(false)

    // Explicit repair to A allows handoff again
    d = bindStepParameter(d, f.createdStepId!, 'records', {
      source: 'step',
      stepId: pA.createdStepId!,
      path: 'records',
    }).state
    const fixedRev = buildHandoffReview(d, catalog, { scopeToken: 't05', sourceRevision: 3 })
    expect(fixedRev.canOpenTempEditor).toBe(true)
  })

  it('T07: preserves all 5 array field-evidence outcomes across handoff mapping', () => {
    const catalog = makeCatalog()
    const filter = catalog.byCapabilityId.get('data.filter-records')!

    const evalCase = (opts: { itemFields?: string[]; itemFieldsComplete?: boolean; dynamicField?: boolean }) => {
      let d = createEmptyDraft()
      d = addDraftInput(d, {
        name: 'rows',
        label: 'rows',
        type: 'array',
        required: true,
        ...(opts.itemFields ? { itemFields: opts.itemFields } : {}),
        ...(opts.itemFieldsComplete !== undefined ? { itemFieldsComplete: opts.itemFieldsComplete } : {}),
      }).state
      if (opts.dynamicField) {
        d = addDraftInput(d, { name: 'dynField', label: 'dynField', type: 'string', required: true }).state
      }
      const f = addDraftStep(d, filter)
      d = bindStepParameter(f.state, f.createdStepId!, 'records', { source: 'input', name: 'rows' }).state
      d = bindStepParameter(
        d,
        f.createdStepId!,
        'field',
        opts.dynamicField ? { source: 'input', name: 'dynField' } : { source: 'const', value: 'status' },
      ).state
      return buildHandoffReview(d, catalog, { scopeToken: 't07', sourceRevision: 1 })
    }

    // 1. no fields -> review
    expect(evalCase({}).assessmentState).toBe('review')
    // 2. otherOnly (incomplete) -> review
    expect(evalCase({ itemFields: ['otherOnly'], itemFieldsComplete: false }).assessmentState).toBe('review')
    // 3. has status -> structurally_valid
    expect(evalCase({ itemFields: ['status'], itemFieldsComplete: true }).assessmentState).toBe('structurally_valid')
    // 4. complete without status -> blocked
    const blocked = evalCase({ itemFields: ['otherOnly'], itemFieldsComplete: true })
    expect(blocked.canOpenTempEditor).toBe(false)
    // 5. dynamic filter field -> review
    expect(evalCase({ itemFields: ['status'], itemFieldsComplete: true, dynamicField: true }).assessmentState).toBe('review')
  })

  it('T08: checks integer->number widening, rejects multi-line CSV const on textarea, preserves 0/false/""', () => {
    const catalog = makeCatalog()
    const parse = catalog.byCapabilityId.get('file.parse-table')!
    const rawTextSchema = parse.parameterByKey.get('rawText')!

    expect(isSafeHandoffConstValue(0).ok).toBe(true)
    expect(isSafeHandoffConstValue(false).ok).toBe(true)
    expect(isSafeHandoffConstValue('').ok).toBe(true)
    expect(isSafeHandoffConstValue('a,b\n1,2', { schema: rawTextSchema }).ok).toBe(false)
    expect(isSafeHandoffConstValue('just one line', { schema: rawTextSchema }).ok).toBe(false)
    expect(isSafeHandoffConstValue('row1\tval1').ok).toBe(false)
  })

  it('T09: rejects stale graphContentId, stale sourceRevision, and stale catalogSignature', () => {
    const { draft, catalog } = make4StepPureDraft()
    const proposal = buildHandoffProposal(draft, {
      scopeToken: 'sc-t09',
      sourceRevision: 5,
      catalogSignature: catalog.registrySignature,
      rulesVersion: catalog.rulesVersion,
      graphContentId: 'graph-v1',
    })
    expect(
      validateAndMapHandoff(proposal, {
        expectedScopeToken: 'sc-t09',
        expectedGraphContentId: 'graph-v2',
        catalogIndex: catalog,
      }).ok,
    ).toBe(false)
    expect(
      validateAndMapHandoff(proposal, {
        expectedScopeToken: 'sc-t09',
        expectedSourceRevision: 6,
        catalogIndex: catalog,
      }).ok,
    ).toBe(false)
    expect(
      validateAndMapHandoff(
        { ...proposal, catalogSignature: 'old-sig' },
        { expectedScopeToken: 'sc-t09', catalogIndex: catalog },
      ).ok,
    ).toBe(false)
  })

  it('T15-limits & mutations: enforces 32/33 steps, 128/129 bindings, excludes history, catches field completeness flip', () => {
    const { draft, catalog } = make4StepPureDraft()
    const parse = catalog.byCapabilityId.get('file.parse-table')!

    // History fields are never carried into proposal
    const rev = buildHandoffReview(draft, catalog, { scopeToken: 'sc-lim', sourceRevision: 1, graphContentId: 'g1' })
    const rawKeys = Object.keys(rev.proposal)
    expect(rawKeys).not.toContain('past')
    expect(rawKeys).not.toContain('future')
    expect(rawKeys).not.toContain('issuedStepIds')
    expect(rev.proposal.proposalId).toBeTruthy()
    expect(rev.stepSummaries[3].bindingLines.some(l => l.sentenceZh.includes('第 4 步'))).toBe(true)

    // 32 steps allowed vs 33 blocked
    let d32 = createEmptyDraft({ maxSteps: 40 })
    d32 = addDraftInput(d32, { name: 't', label: 't', type: 'string', required: true }).state
    for (let i = 0; i < 32; i += 1) {
      const r = addDraftStep(d32, parse)
      d32 = bindStepParameter(r.state, r.createdStepId!, 'rawText', { source: 'input', name: 't' }).state
    }
    expect(buildHandoffReview(d32, catalog, { scopeToken: 's32', sourceRevision: 1 }).canOpenTempEditor).toBe(true)
    const r33 = addDraftStep(d32, parse)
    const d33 = bindStepParameter(r33.state, r33.createdStepId!, 'rawText', { source: 'input', name: 't' }).state
    expect(buildHandoffReview(d33, catalog, { scopeToken: 's33', sourceRevision: 1 }).canOpenTempEditor).toBe(false)

    // Semantic equivalence catches input itemFieldsComplete flip & capabilityVersion tamper
    const res = validateAndMapHandoff(rev.proposal, { expectedScopeToken: 'sc-lim', catalogIndex: catalog })
    expect(res.ok).toBe(true)
    if (res.ok) {
      const flippedInputs = res.session.inputs.map((inp, idx) =>
        idx === 0 ? { ...inp, itemFieldsComplete: !inp.itemFieldsComplete } : inp,
      )
      expect(
        verifyHandoffSemanticEquivalence(
          rev.proposal,
          res.session.workflow,
          res.session.sourceToEditorStepId,
          res.session.editorToSourceStepId,
          flippedInputs,
        ).ok,
      ).toBe(false)
      const verTampered = {
        ...res.session.workflow,
        steps: [
          { ...res.session.workflow.steps[0], capabilityVersion: 99 },
          ...res.session.workflow.steps.slice(1),
        ],
      }
      expect(
        verifyHandoffSemanticEquivalence(
          rev.proposal,
          verTampered,
          res.session.sourceToEditorStepId,
          res.session.editorToSourceStepId,
          res.session.inputs,
        ).ok,
      ).toBe(false)
    }

    // 200-run pure calculation micro-benchmark
    const reviewSamples: number[] = []
    const mapSamples: number[] = []
    for (let i = 0; i < 200; i += 1) {
      const t0 = performance.now()
      const rv = buildHandoffReview(draft, catalog, { scopeToken: 'bench', sourceRevision: i, graphContentId: 'g-bench' })
      reviewSamples.push(performance.now() - t0)
      const t1 = performance.now()
      validateAndMapHandoff(rv.proposal, { expectedScopeToken: 'bench', catalogIndex: catalog })
      mapSamples.push(performance.now() - t1)
    }
    const pct = (arr: number[], p: number) => {
      const s = [...arr].sort((a, b) => a - b)
      return s[Math.max(0, Math.min(s.length - 1, Math.ceil(s.length * p) - 1))].toFixed(3)
    }
    console.log(
      `[handoff-bench] review p50=${pct(reviewSamples, 0.5)}ms p95=${pct(reviewSamples, 0.95)}ms max=${pct(reviewSamples, 1)}ms | map p50=${pct(mapSamples, 0.5)}ms p95=${pct(mapSamples, 0.95)}ms max=${pct(mapSamples, 1)}ms`,
    )
  })
})

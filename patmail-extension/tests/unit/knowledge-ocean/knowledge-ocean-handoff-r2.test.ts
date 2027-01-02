// Permanent Phase 14.6-R2 regression suite covering R2-01 through R2-06
// using direct module imports and real Vue SFC mounts (no dynamic Function extraction).

import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref } from 'vue'
import { buildCapabilityCatalog } from '../../../src/knowledge-ocean/composition/catalog-adapter'
import {
  HANDOFF_LIMITS,
  buildHandoffReview,
  measureSerializedJsonUtf8Bytes,
  measureUtf8ByteLength,
  type HandoffProposal,
} from '../../../src/knowledge-ocean/composition/handoff-proposal'
import {
  reassessHandoffSession,
  validateAndMapHandoff,
  verifyHandoffSemanticEquivalence,
  type HandoffMappedSession,
} from '../../../src/app/workflow-handoff/validate-and-map-handoff'
import {
  addHandoffInput,
  addHandoffStep,
  bindHandoffStepParameter,
  createHandoffReviewAuthority,
  moveHandoffStepCommand,
  previewRemoveHandoffStep,
  removeHandoffStep,
  renameHandoffInputCommand,
  syncHandoffInputs,
  updateHandoffDraftTitle,
  updateHandoffInputFields,
  updateHandoffInputLabel,
  updateHandoffInputRequired,
  updateHandoffInputType,
  updateHandoffStepBindings,
  updateHandoffStepTitle,
} from '../../../src/app/workflow-handoff/session-commands'
import type { FieldCompleteness } from '../../../src/knowledge-ocean/composition/field-evidence'
import type { DraftStep } from '../../../src/knowledge-ocean/composition/types'
import type { ParameterType, WorkflowInputSpec } from '../../../src/workflow/capabilities/types'
import { CAPABILITY_DEFINITIONS } from '../../../src/workflow/capabilities/registry'
import WorkflowCapabilityEditor from '../../../src/app/components/workflow-center/WorkflowCapabilityEditor.vue'

import KnowledgeOceanHandoffReview from '../../../src/app/components/knowledge-ocean/KnowledgeOceanHandoffReview.vue'

vi.mock('../../../src/workflow/capabilities/runtime', () => ({ runCompiledWorkflowPlan: vi.fn() }))

const catalog = buildCapabilityCatalog({ capabilities: CAPABILITY_DEFINITIONS })

function makeProposal(options?: {
  withOutputEvidence?: boolean
  distinctOutputEvidence?: boolean
  multiConsumer?: boolean
  graphContentId?: string
  scopeToken?: string
  sourceRevision?: number
  inputType?: 'string' | 'number' | 'object' | 'array'
}) {
  const scopeToken = options?.scopeToken ?? 'r2-scope'
  const sourceRevision = options?.sourceRevision ?? 1
  const graphContentId = options?.graphContentId ?? 'graph-r2'
  const stepA: DraftStep = {
    stepId: 'A',
    capabilityId: 'file.parse-table',
    capabilityVersion: 1,
    title: '解析A',
    bindings: { rawText: { source: 'input', name: 'a' } },
    ...(options?.distinctOutputEvidence ? { declaredOutputItemFields: { records: ['otherField'] } } : {}),
  }
  const stepB: DraftStep = {
    stepId: 'B',
    capabilityId: 'file.parse-table',
    capabilityVersion: 1,
    title: '解析B',
    bindings: { rawText: { source: 'input', name: 'b' } },
    ...(options?.withOutputEvidence || options?.distinctOutputEvidence
      ? { declaredOutputItemFields: { records: ['status'] } }
      : {}),
  }
  const stepF: DraftStep = {
    stepId: 'F',
    capabilityId: 'data.filter-records',
    capabilityVersion: 1,
    title: '过滤F',
    bindings: {
      records: { source: 'step', stepId: 'B', path: 'records' },
      field: { source: 'const', value: 'status' },
    },
  }
  const steps: DraftStep[] = [stepA, stepB, stepF]
  if (options?.multiConsumer) {
    steps.push({
      stepId: 'D',
      capabilityId: 'data.deduplicate-records',
      capabilityVersion: 1,
      title: '去重D',
      bindings: {
        records: { source: 'step', stepId: 'B', path: 'records' },
        keyField: { source: 'const', value: 'caseVolume' },
      },
    })
  }
  const inputs = [
    { name: 'a', label: 'a', type: options?.inputType ?? 'string', required: true },
    { name: 'b', label: 'b', type: 'string' as const, required: true },
  ]
  return buildHandoffReview(
    { inputs, variables: [], steps },
    catalog,
    { scopeToken, sourceRevision, graphContentId },
  )
}

function mapProposal(proposal: HandoffProposal, overrides?: Partial<Parameters<typeof validateAndMapHandoff>[1]>) {
  return validateAndMapHandoff(proposal, {
    expectedScopeToken: 'r2-scope',
    expectedSourceRevision: 1,
    expectedGraphContentId: 'graph-r2',
    catalogIndex: catalog,
    requireHumanConfirmed: true,
    humanConfirmed: true,
    ...overrides,
  })
}

function openSession(options?: Parameters<typeof makeProposal>[0]): HandoffMappedSession {
  const rev = makeProposal(options)
  const res = mapProposal(rev.proposal)
  if (!res.ok) throw new Error(res.message)
  return res.session
}

afterEach(() => {
  document.body.innerHTML = ''
})

describe('R2-01: monotonic non-recycling step identity & explicit broken links', () => {
  it('never silently rewires F to newly added C after deleting B and A, even after moving C before F', () => {
    let s = openSession()
    expect(s.sourceToEditorStepId).toEqual({ A: 'step-1', B: 'step-2', F: 'step-3' })
    expect(s.editorToSourceStepId).toEqual({ 'step-1': 'A', 'step-2': 'B', 'step-3': 'F' })

    // Preview removing B shows consumer F
    const preview = previewRemoveHandoffStep(s, 'step-2', catalog)
    expect(preview).not.toBeNull()
    expect(preview!.affectedConsumers).toHaveLength(1)
    expect(preview!.affectedConsumers[0].stepId).toBe('step-3')
    expect(preview!.affectedConsumers[0].parameterKey).toBe('records')
    // Preview never mutates session
    expect(s.workflow.steps.map(st => st.id)).toEqual(['step-1', 'step-2', 'step-3'])

    // Confirm remove B -> F actively detached and marked broken (NOT auto-rewired to A)
    const rmB = removeHandoffStep(s, 'step-2', catalog)
    expect(rmB.ok).toBe(true)
    if (!rmB.ok) return
    s = rmB.session
    expect(s.workflow.steps.find(st => st.id === 'step-3')?.bindings?.records).toBeUndefined()
    expect(s.brokenBindingsByStepId['step-3']?.records).toMatchObject({
      previousStepId: 'step-2',
      previousPath: 'records',
      reason: 'upstream_removed',
    })
    expect(s.blockingItems.some(b => b.code === 'MISSING_UPSTREAM_STEP')).toBe(true)
    expect(s.removedStepTombstones['step-2']?.sourceStepId).toBe('B')
    expect(s.editorToSourceStepId['step-2']).toBeUndefined()
    expect(s.sourceToEditorStepId.B).toBeUndefined()

    // Remove A
    const rmA = removeHandoffStep(s, 'step-1', catalog)
    expect(rmA.ok).toBe(true)
    if (!rmA.ok) return
    s = rmA.session

    // Add C -> MUST get fresh ID (step-4), NEVER recycling step-2!
    const addC = addHandoffStep(s, 'file.parse-table', catalog)
    expect(addC.ok && addC.createdStepId).toBeTruthy()
    if (!addC.ok || !addC.createdStepId) return
    s = addC.session
    const idC = addC.createdStepId
    expect(idC).toBe('step-4')
    expect(idC).not.toBe('step-2')
    expect(s.stepOriginById[idC]).toBe('local')
    expect(s.localStepIds).toContain(idC)
    expect(s.editorToSourceStepId[idC]).toBeUndefined()

    // Bind C to input a, move C before F -> F MUST remain broken!
    const bindC = bindHandoffStepParameter(s, idC, 'rawText', { source: 'input', name: 'a' }, catalog)
    expect(bindC.ok).toBe(true)
    if (!bindC.ok) return
    s = bindC.session

    const moveC = moveHandoffStepCommand(s, idC, 0)
    expect(moveC.ok).toBe(true)
    if (!moveC.ok) return
    s = moveC.session

    expect(s.workflow.steps.map(st => st.id)).toEqual([idC, 'step-3'])
    expect(s.workflow.steps.find(st => st.id === 'step-3')?.bindings?.records).toBeUndefined()
    expect(s.brokenBindingsByStepId['step-3']?.records).toBeDefined()
    expect(s.blockingItems.some(b => b.code === 'MISSING_UPSTREAM_STEP')).toBe(true)

    // Explicit rebind F.records -> C.records clears the gap
    const rebindF = bindHandoffStepParameter(
      s,
      'step-3',
      'records',
      { source: 'step', stepId: idC, path: 'records' },
      catalog,
    )
    expect(rebindF.ok).toBe(true)
    if (!rebindF.ok) return
    s = rebindF.session
    expect(s.brokenBindingsByStepId['step-3']).toBeUndefined()
    expect(s.blockingItems.filter(b => b.code === 'MISSING_UPSTREAM_STEP')).toEqual([])
    expect(s.workflow.steps.find(st => st.id === 'step-3')?.bindings?.records).toEqual({
      source: 'step',
      stepId: idC,
      path: 'records',
    })
    // Unrelated const parameter preserved
    expect(s.workflow.steps.find(st => st.id === 'step-3')?.bindings?.field).toEqual({
      source: 'const',
      value: 'status',
    })
  })

  it('lists all consumers in multi-consumer removal preview and atomically marks every consumer broken', () => {
    const s0 = openSession({ multiConsumer: true })
    const preview = previewRemoveHandoffStep(s0, 'step-2', catalog)
    expect(preview?.affectedConsumers.map(c => c.stepId).sort()).toEqual(['step-3', 'step-4'])

    const rm = removeHandoffStep(s0, 'step-2', catalog)
    expect(rm.ok).toBe(true)
    if (!rm.ok) return
    expect(rm.session.brokenBindingsByStepId['step-3']?.records?.previousStepId).toBe('step-2')
    expect(rm.session.brokenBindingsByStepId['step-4']?.records?.previousStepId).toBe('step-2')
  })

  it('enforces pre-write 32-step and 128-binding limits (allowing replacement at 128) and rejects invalid bindings without mutating', () => {
    let s = openSession()
    // Fill up to 32 steps
    while (s.workflow.steps.length < HANDOFF_LIMITS.maxSteps) {
      const r = addHandoffStep(s, 'file.parse-table', catalog)
      expect(r.ok).toBe(true)
      if (!r.ok) return
      s = r.session
    }
    const revAt32 = s.sessionRevision
    const overStep = addHandoffStep(s, 'file.parse-table', catalog)
    expect(overStep.ok).toBe(false)
    expect(overStep.session.sessionRevision).toBe(revAt32)
    expect(overStep.session.workflow.steps.length).toBe(32)

    // Test binding rejection without draft pollution: self-ref, forward ref, unknown path, type mismatch
    const base = openSession()
    const baseRev = base.sessionRevision
    expect(
      bindHandoffStepParameter(base, 'step-3', 'records', { source: 'step', stepId: 'step-3', path: 'records' }, catalog).ok,
    ).toBe(false)
    expect(
      bindHandoffStepParameter(base, 'step-1', 'rawText', { source: 'step', stepId: 'step-3', path: 'records' }, catalog).ok,
    ).toBe(false)
    expect(
      bindHandoffStepParameter(base, 'step-3', 'records', { source: 'step', stepId: 'step-2', path: 'nonexistent' }, catalog).ok,
    ).toBe(false)
    expect(
      bindHandoffStepParameter(base, 'step-3', 'records', { source: 'step', stepId: 'step-2', path: 'total' }, catalog).ok,
    ).toBe(false)
    expect(base.sessionRevision).toBe(baseRev)

    // Verify 128-binding cap allows replacing an existing key without extra slot
    const sMax = openSession()
    const syntheticSteps = Array.from({ length: 32 }, (_, idx) => ({
      id: `step-${idx + 1}`,
      title: `p${idx + 1}`,
      detail: '',
      params: [],
      capabilityId: 'excel.export-sheet',
      capabilityVersion: 1,
      bindings:
        idx < 32
          ? {
              filename: { source: 'const' as const, value: `f${idx}.xlsx` },
              sheetName: { source: 'const' as const, value: 'S1' },
            }
          : {},
    }))
    // 32 * 2 = 64 bindings -> add 64 more bindings? Use data.filter-records (3 params) + parse-table; test with exact 128 via custom bindings record check
    const full128Steps = [
      ...syntheticSteps.slice(0, 32).map(st => ({
        ...st,
        bindings: {
          records: { source: 'const' as const, value: [] },
          filename: { source: 'const' as const, value: 'a.xlsx' },
          sheetName: { source: 'const' as const, value: 'S' },
          extraPlaceholder: { source: 'const' as const, value: 'x' },
        },
      })),
    ]
    const sessionAt128: HandoffMappedSession = {
      ...sMax,
      nextStepSeq: 33,
      issuedStepIds: full128Steps.map(st => st.id),
      workflow: { ...sMax.workflow, steps: full128Steps },
    }
    const replaceRes = updateHandoffStepBindings(
      sessionAt128,
      'step-1',
      {
        records: { source: 'const', value: [] },
        filename: { source: 'const', value: 'replaced.xlsx' },
        sheetName: { source: 'const', value: 'S2' },
      },
      catalog,
    )
    expect(replaceRes.ok).toBe(true)
    const exceedRes = bindHandoffStepParameter(
      {
        ...sessionAt128,
        workflow: {
          ...sessionAt128.workflow,
          steps: full128Steps.map((st, idx) =>
            idx === 0
              ? {
                  ...st,
                  bindings: {
                    filename: { source: 'const' as const, value: 'a.xlsx' },
                    sheetName: { source: 'const' as const, value: 'S' },
                    extra1: { source: 'const' as const, value: '1' },
                    extra2: { source: 'const' as const, value: '2' },
                  },
                }
              : st,
          ),
        },
      },
      'step-1',
      'records',
      { source: 'const', value: [] },
      catalog,
    )
    expect(exceedRes.ok).toBe(false)
    if (!exceedRes.ok) expect(exceedRes.errorCode).toBe('HANDOFF_BINDING_LIMIT_EXCEEDED')
  })

  it('property test: 3 fixed-seed random editing sequences preserve exact business-object source identity', () => {
    const seeds = [146201, 146202, 146203]
    for (const seed of seeds) {
      let rng = seed
      const rand = () => {
        rng = (rng * 1664525 + 1013904223) >>> 0
        return rng / 0xffffffff
      }

      let s = openSession({ multiConsumer: true })
      // Map editorStepId -> independent business object UUID (never reused!)
      let objSeq = 0
      const stepIdToBiz = new Map<string, string>()
      for (const st of s.workflow.steps) {
        objSeq += 1
        stepIdToBiz.set(st.id, `biz-${seed}-${objSeq}`)
      }
      // Track expected consumer binding: consumerBizId -> upstreamBizId | null (broken)
      const expectedUpstreamBiz = new Map<string, string | null>()
      const bizF = stepIdToBiz.get('step-3')!
      const bizD = stepIdToBiz.get('step-4')!
      const bizB = stepIdToBiz.get('step-2')!
      expectedUpstreamBiz.set(bizF, bizB)
      expectedUpstreamBiz.set(bizD, bizB)

      const assertInvariants = () => {
        const seenIds = new Set<string>()
        for (const st of s.workflow.steps) {
          expect(seenIds.has(st.id)).toBe(false)
          seenIds.add(st.id)
          const cBiz = stepIdToBiz.get(st.id)
          if (cBiz && expectedUpstreamBiz.has(cBiz)) {
            const wantBiz = expectedUpstreamBiz.get(cBiz)
            const binding = st.bindings?.records
            if (wantBiz === null) {
              expect(binding).toBeUndefined()
              expect(s.brokenBindingsByStepId[st.id]?.records).toBeDefined()
            } else {
              expect(binding?.source).toBe('step')
              if (binding?.source === 'step') {
                expect(stepIdToBiz.get(binding.stepId)).toBe(wantBiz)
              }
            }
          }
        }
      }

      assertInvariants()

      for (let i = 0; i < 18; i += 1) {
        const roll = rand()
        const parsers = s.workflow.steps.filter(st => st.capabilityId === 'file.parse-table')
        if (roll < 0.3 && parsers.length > 0) {
          const victim = parsers[Math.floor(rand() * parsers.length)]
          const victimBiz = stepIdToBiz.get(victim.id)!
          const rm = removeHandoffStep(s, victim.id, catalog)
          if (rm.ok) {
            s = rm.session
            for (const [cBiz, uBiz] of expectedUpstreamBiz.entries()) {
              if (uBiz === victimBiz) expectedUpstreamBiz.set(cBiz, null)
            }
          }
        } else if (roll < 0.55) {
          const add = addHandoffStep(s, 'file.parse-table', catalog)
          if (add.ok && add.createdStepId) {
            s = add.session
            objSeq += 1
            stepIdToBiz.set(add.createdStepId, `biz-${seed}-${objSeq}`)
            const bind = bindHandoffStepParameter(
              s,
              add.createdStepId,
              'rawText',
              { source: 'input', name: rand() < 0.5 ? 'a' : 'b' },
              catalog,
            )
            if (bind.ok) s = bind.session
          }
        } else if (roll < 0.78 && s.workflow.steps.length > 1) {
          const st = s.workflow.steps[Math.floor(rand() * s.workflow.steps.length)]
          const targetIdx = Math.floor(rand() * s.workflow.steps.length)
          const mv = moveHandoffStepCommand(s, st.id, targetIdx)
          if (mv.ok) s = mv.session
        } else if (roll < 0.92 && parsers.length > 0) {
          const consumer = s.workflow.steps.find(st => expectedUpstreamBiz.get(stepIdToBiz.get(st.id)!) === null)
          if (consumer) {
            const cIdx = s.workflow.steps.findIndex(st => st.id === consumer.id)
            const validUp = s.workflow.steps.slice(0, cIdx).find(st => st.capabilityId === 'file.parse-table')
            if (validUp) {
              const rb = bindHandoffStepParameter(
                s,
                consumer.id,
                'records',
                { source: 'step', stepId: validUp.id, path: 'records' },
                catalog,
              )
              if (rb.ok) {
                s = rb.session
                expectedUpstreamBiz.set(stepIdToBiz.get(consumer.id)!, stepIdToBiz.get(validUp.id)!)
              }
            }
          }
        } else {
          // Reassess / session reopen check
          s = reassessHandoffSession(s, catalog)
        }
        assertInvariants()
      }
    }
  })
})

describe('R2-02: authoritative input model, controlled SFC editing & 3-state completeness', () => {
  it('changing input type once in real WorkflowCapabilityEditor updates both models, diagnostics, and dirty immediately', async () => {
    const sessionRef = ref(openSession())
    const dirty = ref(false)
    const notice = ref('')
    const host = document.createElement('div')
    document.body.append(host)

    const app = createApp({
      render: () =>
        h(WorkflowCapabilityEditor, {
          workflow: sessionRef.value.workflow,
          selectedStep: sessionRef.value.workflow.steps[0],
          handoffMode: true,
          handoffDiagnostics: [...sessionRef.value.blockingItems, ...sessionRef.value.reviewItems],
          handoffAssessmentState: sessionRef.value.assessmentState,
          handoffInputEvidence: sessionRef.value.inputs,
          mode: 'edit',
          onUpdate: () => {
            dirty.value = true
          },
          onUpdateInputType: (name: string, type: ParameterType) => {
            const res = updateHandoffInputType(sessionRef.value, name, type)
            if (res.ok && res.changed) {
              sessionRef.value = res.session
              dirty.value = true
              notice.value = res.notice ?? ''
            }
          },
          onUpdateInputs: (inputs: WorkflowInputSpec[]) => {
            const res = syncHandoffInputs(sessionRef.value, inputs)
            if (res.ok && res.changed) {
              sessionRef.value = res.session
              dirty.value = true
            }
          },
        }),
    })
    app.directive('hint', {})
    app.mount(host)

    try {
      const selectBtn = host.querySelector<HTMLButtonElement>('.wfc-cap-input-row [role=combobox]')
      expect(selectBtn).toBeTruthy()
      selectBtn!.click()
      await nextTick()
      const intOption = Array.from(document.querySelectorAll('[role=option]')).find(
        el => el.textContent?.trim() === '整数',
      ) as HTMLElement | null
      expect(intOption).toBeTruthy()
      intOption!.click()
      await nextTick()

      expect(sessionRef.value.workflow.inputs?.[0].type).toBe('integer')
      expect(sessionRef.value.inputs[0].type).toBe('integer')
      expect(dirty.value).toBe(true)
      expect(sessionRef.value.blockingItems.length).toBeGreaterThan(0)
      expect(sessionRef.value.blockingItems.some(b => b.code === 'TYPE_MISMATCH')).toBe(true)

      // Switch back to 文本 -> clears TYPE_MISMATCH
      selectBtn!.click()
      await nextTick()
      const strOption = Array.from(document.querySelectorAll('[role=option]')).find(
        el => el.textContent?.trim() === '文本',
      ) as HTMLElement | null
      expect(strOption).toBeTruthy()
      strOption!.click()
      await nextTick()
      expect(sessionRef.value.workflow.inputs?.[0].type).toBe('string')
      expect(sessionRef.value.inputs[0].type).toBe('string')
      expect(sessionRef.value.blockingItems.filter(b => b.code === 'TYPE_MISMATCH')).toEqual([])
    } finally {
      app.unmount()
      host.remove()
    }
  })

  it('handles rename validation, non-colliding input_N, array->non-array->array clearing, and 3-state completeness', () => {
    let s = openSession()
    const rev0 = s.sessionRevision

    // Invalid renames leave session & revision unchanged
    expect(renameHandoffInputCommand(s, 'a', '').ok).toBe(false)
    expect(renameHandoffInputCommand(s, 'a', 'b').ok).toBe(false)
    expect(renameHandoffInputCommand(s, 'a', '__proto__').ok).toBe(false)
    expect(renameHandoffInputCommand(s, 'a', '123bad').ok).toBe(false)
    expect(s.sessionRevision).toBe(rev0)

    // Non-colliding input_N
    const add1 = addHandoffInput(s, { name: 'input_1', type: 'array' })
    expect(add1.ok).toBe(true)
    if (!add1.ok) return
    s = add1.session
    const addAuto = addHandoffInput(s)
    expect(addAuto.ok).toBe(true)
    if (!addAuto.ok) return
    s = addAuto.session
    expect(s.inputs.some(i => i.name === 'input_2')).toBe(true)

    // Entering one field sets partial (NOT complete)
    const f1 = updateHandoffInputFields(s, 'input_1', ['status'])
    expect(f1.ok).toBe(true)
    if (!f1.ok) return
    s = f1.session
    expect(s.inputs.find(i => i.name === 'input_1')?.itemFieldsComplete).toBe(false)

    // Explicitly mark complete
    const f2 = updateHandoffInputFields(s, 'input_1', ['status'], 'complete')
    expect(f2.ok).toBe(true)
    if (!f2.ok) return
    s = f2.session
    expect(s.inputs.find(i => i.name === 'input_1')?.itemFieldsComplete).toBe(true)

    // Array -> string clears itemFields and completeness; switching back to array starts unknown
    const toStr = updateHandoffInputType(s, 'input_1', 'string')
    expect(toStr.ok).toBe(true)
    if (!toStr.ok) return
    expect(toStr.notice).toContain('清空')
    s = toStr.session
    expect(s.inputs.find(i => i.name === 'input_1')?.itemFields).toBeUndefined()
    expect(s.inputs.find(i => i.name === 'input_1')?.itemFieldsComplete).toBeUndefined()

    const backArr = updateHandoffInputType(s, 'input_1', 'array')
    expect(backArr.ok).toBe(true)
    if (!backArr.ok) return
    s = backArr.session
    expect(s.inputs.find(i => i.name === 'input_1')?.itemFields).toBeUndefined()
    expect(s.inputs.find(i => i.name === 'input_1')?.itemFieldsComplete).toBeUndefined()

    // No-op label update does not bump revision
    const rLabel = updateHandoffInputLabel(s, 'a', 'a')
    expect(rLabel.ok && rLabel.changed).toBe(false)
  })
})

describe('R2-03: preserve step declaredOutputItemFields & idempotent reassessment', () => {
  it('reassessment is idempotent and survives rename/title/label edits while catching swapped output declarations', () => {
    const s0 = openSession({ withOutputEvidence: true, distinctOutputEvidence: true })
    expect(s0.assessmentState).toBe('structurally_valid')
    expect(s0.review.proposal.steps[1].declaredOutputItemFields).toEqual({ records: ['status'] })

    const once = reassessHandoffSession(s0, catalog)
    const twice = reassessHandoffSession(once, catalog)
    expect(once.assessmentState).toBe('structurally_valid')
    expect(twice.assessmentState).toBe('structurally_valid')
    expect(once.review.proposal.steps[1].declaredOutputItemFields).toEqual({ records: ['status'] })
    expect(twice.review.proposal.steps[1].declaredOutputItemFields).toEqual({ records: ['status'] })
    expect(twice.fieldEvidence).toEqual(once.fieldEvidence)
    expect(twice.blockingItems).toEqual(once.blockingItems)
    expect(twice.reviewItems).toEqual(once.reviewItems)

    // Renaming input & editing titles preserves structurally_valid
    const renamed = renameHandoffInputCommand(once, 'a', 'alpha')
    expect(renamed.ok).toBe(true)
    if (!renamed.ok) return
    const titled = updateHandoffDraftTitle(renamed.session, '新临时标题')
    expect(titled.ok).toBe(true)
    if (!titled.ok) return
    const stepTitled = updateHandoffStepTitle(titled.session, 'step-1', '新解析A标题')
    expect(stepTitled.ok).toBe(true)
    if (!stepTitled.ok) return
    expect(stepTitled.session.assessmentState).toBe('structurally_valid')

    // Changing filter field to an undeclared field triggers review; restoring restores structurally_valid
    const badField = bindHandoffStepParameter(
      stepTitled.session,
      'step-3',
      'field',
      { source: 'const', value: 'missingCol' },
      catalog,
    )
    expect(badField.ok).toBe(true)
    if (!badField.ok) return
    expect(badField.session.assessmentState).toBe('review')

    const restoredField = bindHandoffStepParameter(
      badField.session,
      'step-3',
      'field',
      { source: 'const', value: 'status' },
      catalog,
    )
    expect(restoredField.ok).toBe(true)
    if (!restoredField.ok) return
    expect(restoredField.session.assessmentState).toBe('structurally_valid')

    // Negative semantic equivalence oracle: swapping declaredOutputItemFields between A and B is caught!
    const swappedOutputs = {
      'step-1': s0.declaredOutputItemFieldsByStepId['step-2'],
      'step-2': s0.declaredOutputItemFieldsByStepId['step-1'],
    }
    expect(
      verifyHandoffSemanticEquivalence(
        s0.review.proposal,
        s0.workflow,
        s0.sourceToEditorStepId,
        s0.editorToSourceStepId,
        s0.inputs,
        swappedOutputs,
      ).ok,
    ).toBe(false)
  })
})

describe('R2-04, R2-05, R2-06: strict envelope, rules/catalog matching, ticket authority, UTF-8 byte limits', () => {
  it('rejects missing/stale rulesVersion, missing/stale catalogSignature, omitted graphContentId, and invalid revisions', () => {
    const rev = makeProposal()
    const base = rev.proposal

    expect(mapProposal({ ...base, rulesVersion: 'outdated' }).ok).toBe(false)
    expect(mapProposal({ ...base, rulesVersion: '' }).ok).toBe(false)
    const noRules = { ...base } as Record<string, unknown>
    delete noRules.rulesVersion
    expect(mapProposal(noRules as unknown as HandoffProposal).ok).toBe(false)

    const noSig = { ...base } as Record<string, unknown>
    delete noSig.catalogSignature
    expect(mapProposal(noSig as unknown as HandoffProposal).ok).toBe(false)
    expect(mapProposal({ ...base, catalogSignature: '' }).ok).toBe(false)
    expect(mapProposal({ ...base, catalogSignature: 'wrong' }).ok).toBe(false)

    const noGraph = { ...base } as Record<string, unknown>
    delete noGraph.graphContentId
    expect(mapProposal(noGraph as unknown as HandoffProposal).ok).toBe(false)

    for (const badRev of [-1, 1.5, Number.NaN, '1', undefined]) {
      expect(
        mapProposal({ ...base, sourceRevision: badRev } as unknown as HandoffProposal).ok,
      ).toBe(false)
    }

    // Strict input & output field type checks (no silent coercion)
    const badReq = {
      ...base,
      inputs: [{ ...base.inputs[0], required: 'true' }, base.inputs[1]],
    } as unknown as HandoffProposal
    expect(mapProposal(badReq).ok).toBe(false)

    const badFields = {
      ...base,
      inputs: [{ ...base.inputs[0], itemFields: ['ok', 123] }, base.inputs[1]],
    } as unknown as HandoffProposal
    expect(mapProposal(badFields).ok).toBe(false)

    const badOut = {
      ...base,
      steps: [
        base.steps[0],
        { ...base.steps[1], declaredOutputItemFields: { total: ['x'] } },
        base.steps[2],
      ],
    } as unknown as HandoffProposal
    expect(mapProposal(badOut).ok).toBe(false)
  })

  it('enforces exact UTF-8 byte limit (262143/262144/262145) on ASCII, CJK, Emoji, and escapes on both source and receiver', () => {
    expect(measureUtf8ByteLength('a')).toBe(1)
    expect(measureUtf8ByteLength('例')).toBe(3)
    expect(measureUtf8ByteLength('😀')).toBe(4)

    const base = makeProposal().proposal
    // Multibyte CJK over 256 KiB even though JS length < 262144
    const bigCjk = {
      ...base,
      inputs: [{ ...base.inputs[0], label: '例'.repeat(90000) }, base.inputs[1]],
    }
    const bigSize = measureSerializedJsonUtf8Bytes(bigCjk)
    expect(bigSize.ok && bigSize.bytes > HANDOFF_LIMITS.maxBytes).toBe(true)
    expect(mapProposal(bigCjk).ok).toBe(false)

    // Exact boundary test via padding ASCII field
    const emptyPadSize = measureSerializedJsonUtf8Bytes({ ...base, pad: '' })
    expect(emptyPadSize.ok).toBe(true)
    if (!emptyPadSize.ok) return
    const delta262143 = HANDOFF_LIMITS.maxBytes - 1 - emptyPadSize.bytes
    const p262143 = { ...base, pad: 'x'.repeat(delta262143) }
    const p262144 = { ...base, pad: 'x'.repeat(delta262143 + 1) }
    const p262145 = { ...base, pad: 'x'.repeat(delta262143 + 2) }
    expect(measureSerializedJsonUtf8Bytes(p262143)).toEqual({ ok: true, bytes: 262143 })
    expect(measureSerializedJsonUtf8Bytes(p262144)).toEqual({ ok: true, bytes: 262144 })
    expect(measureSerializedJsonUtf8Bytes(p262145)).toEqual({ ok: true, bytes: 262145 })
    expect(mapProposal(p262143).ok).toBe(true)
    expect(mapProposal(p262144).ok).toBe(true)
    expect(mapProposal(p262145).ok).toBe(false)

    // Circular object rejected without leaking payload
    const circular: Record<string, unknown> = { ...base }
    circular.self = circular
    const circRes = mapProposal(circular as unknown as HandoffProposal)
    expect(circRes.ok).toBe(false)
    if (!circRes.ok) expect(circRes.errorCode).toBe('HANDOFF_UNSERIALIZABLE')
  })

  it('host review authority rejects duplicate/consumed tickets and epoch changes (A -> B -> A)', () => {
    const auth = createHandoffReviewAuthority()
    const t1 = auth.registerReview({
      scopeToken: 's1',
      sourceRevision: 1,
      graphContentId: 'g1',
      catalogSignature: catalog.registrySignature,
      rulesVersion: catalog.rulesVersion,
      contentDigest: 'abc',
      hostEpoch: 1,
    })
    expect(auth.verifyTicket(t1, 1).ok).toBe(true)
    // Account switch increments epoch A->B->A
    expect(auth.verifyTicket(t1, 2).ok).toBe(false)
    expect(auth.verifyTicket(t1, 3).ok).toBe(false)
    // Consume ticket prevents duplicate submit
    auth.consumeTicket(t1)
    expect(auth.verifyTicket(t1, 1).ok).toBe(false)
  })

  it('KnowledgeOceanHandoffReview resets confirmation on content/rule change, preserves on locate, and emits recheck', async () => {
    const rev1 = makeProposal({ withOutputEvidence: true })
    const revRef = ref(rev1)
    const recheckCount = ref(0)
    const host = document.createElement('div')
    document.body.append(host)

    const app = createApp({
      render: () =>
        h(KnowledgeOceanHandoffReview, {
          review: revRef.value,
          submitError: '规则版本不匹配',
          onRecheck: () => {
            recheckCount.value += 1
          },
        }),
    })
    app.mount(host)

    try {
      const cb = host.querySelector('[data-testid="ko-handoff-confirm-checkbox"]') as HTMLInputElement
      cb.click()
      await nextTick()
      expect(cb.checked).toBe(true)

      // Locating another step within SAME content keeps checkbox checked
      const locateBtns = host.querySelectorAll('[data-testid="ko-handoff-steps"] button')
      ;(locateBtns[0] as HTMLButtonElement).click()
      await nextTick()
      expect(cb.checked).toBe(true)

      // Changing rulesVersion resets confirmation checkbox
      revRef.value = {
        ...rev1,
        proposal: { ...rev1.proposal, rulesVersion: 'new-rules-v2' },
      }
      await nextTick()
      expect(cb.checked).toBe(false)

      // Clicking recheck emits event
      const recheckBtn = host.querySelector('[data-testid="ko-handoff-recheck"]') as HTMLButtonElement
      expect(recheckBtn).toBeTruthy()
      recheckBtn.click()
      await nextTick()
      expect(recheckCount.value).toBe(1)
    } finally {
      app.unmount()
      host.remove()
    }
  })

  it('R2-01 optional parameter: deleting upstream bound to optional equals keeps broken notice instead of defaulting', () => {
    const rev = buildHandoffReview(
      {
        inputs: [
          { name: 'raw', label: 'raw', type: 'string', required: true },
          { name: 'rows', label: 'rows', type: 'array', required: true, itemFields: ['status'], itemFieldsComplete: true },
        ],
        variables: [],
        steps: [
          {
            stepId: 'P',
            capabilityId: 'file.parse-table',
            capabilityVersion: 1,
            title: '解析P',
            bindings: { rawText: { source: 'input', name: 'raw' } },
            declaredOutputItemFields: { records: ['status'] },
          },
          {
            stepId: 'E',
            capabilityId: 'excel.export-sheet',
            capabilityVersion: 1,
            title: '导出E',
            bindings: { records: { source: 'step', stepId: 'P', path: 'records' } },
          },
          {
            stepId: 'F',
            capabilityId: 'data.filter-records',
            capabilityVersion: 1,
            title: '过滤F',
            bindings: {
              records: { source: 'step', stepId: 'P', path: 'records' },
              field: { source: 'const', value: 'status' },
              equals: { source: 'step', stepId: 'E', path: 'filename' },
            },
          },
        ],
      },
      catalog,
      { scopeToken: 'r2-opt', sourceRevision: 1, graphContentId: 'g-opt' },
    )
    const mapped = validateAndMapHandoff(rev.proposal, {
      expectedScopeToken: 'r2-opt',
      expectedSourceRevision: 1,
      expectedGraphContentId: 'g-opt',
      catalogIndex: catalog,
      requireHumanConfirmed: true,
      humanConfirmed: true,
    })
    expect(mapped.ok).toBe(true)
    if (!mapped.ok) return

    const rmE = removeHandoffStep(mapped.session, 'step-2', catalog)
    expect(rmE.ok).toBe(true)
    if (!rmE.ok) return
    expect(rmE.session.workflow.steps.find(st => st.id === 'step-3')?.bindings?.equals).toBeUndefined()
    expect(rmE.session.brokenBindingsByStepId['step-3']?.equals).toMatchObject({
      previousStepId: 'step-2',
      previousPath: 'filename',
      wasRequired: false,
      reason: 'upstream_removed',
    })
    expect(rmE.session.blockingItems.some(b => b.code === 'MISSING_UPSTREAM_STEP' && b.parameterKey === 'equals')).toBe(true)
  })

  it('R2-02 SFC: duplicate rename snaps DOM back, number/object stay un-downgraded, minimal mount syncs both models', async () => {
    const sInit = openSession()
    const withExtra = addHandoffInput(sInit, { name: 'numIn', label: '数值输入', type: 'number' })
    expect(withExtra.ok).toBe(true)
    if (!withExtra.ok) return
    const withObj = addHandoffInput(withExtra.session, { name: 'objIn', label: '对象输入', type: 'object' })
    expect(withObj.ok).toBe(true)
    if (!withObj.ok) return

    const sessionRef = ref(withObj.session)
    const dirty = ref(false)
    const host = document.createElement('div')
    document.body.append(host)

    const app = createApp({
      render: () =>
        h(WorkflowCapabilityEditor, {
          workflow: sessionRef.value.workflow,
          selectedStep: sessionRef.value.workflow.steps[0],
          handoffMode: true,
          handoffDiagnostics: [...sessionRef.value.blockingItems, ...sessionRef.value.reviewItems],
          handoffAssessmentState: sessionRef.value.assessmentState,
          handoffInputEvidence: sessionRef.value.inputs,
          mode: 'edit',
          onRenameInput: (oldName: string, newName: string) => {
            const res = renameHandoffInputCommand(sessionRef.value, oldName, newName)
            if (res.ok && res.changed) {
              sessionRef.value = res.session
              dirty.value = true
            }
          },
          onUpdateInputs: (inputs: WorkflowInputSpec[]) => {
            const res = syncHandoffInputs(sessionRef.value, inputs)
            if (res.ok && res.changed) {
              sessionRef.value = res.session
              dirty.value = true
            }
          },
        }),
    })
    app.directive('hint', {})
    app.mount(host)

    try {
      // 1. Existing number and object inputs render without downgrade
      const combos = host.querySelectorAll<HTMLButtonElement>('.wfc-cap-input-row [role=combobox]')
      expect(combos.length).toBe(4)
      expect(combos[2].textContent?.trim()).toBe('数字')
      expect(combos[3].textContent?.trim()).toBe('对象')

      // 2. Duplicate rename (a -> b) fails and snaps DOM input back to 'a' without dirtying
      const revBefore = sessionRef.value.sessionRevision
      const nameInput0 = host.querySelector<HTMLInputElement>('[data-testid="wfc-input-name-0"]')!
      nameInput0.value = 'b'
      nameInput0.dispatchEvent(new Event('change'))
      await nextTick()
      await nextTick()
      expect(nameInput0.value).toBe('a')
      expect(sessionRef.value.sessionRevision).toBe(revBefore)
      expect(dirty.value).toBe(false)

      // 3. Minimal standalone mount (no onUpdateInputType listener) still syncs via fallback onUpdateInputs
      combos[0].click()
      await nextTick()
      const intOption = Array.from(document.querySelectorAll<HTMLElement>('[role=option]')).find(
        el => el.textContent?.trim() === '整数',
      )
      expect(intOption).toBeTruthy()
      intOption!.click()
      await nextTick()
      expect(sessionRef.value.workflow.inputs?.[0].type).toBe('integer')
      expect(sessionRef.value.inputs[0].type).toBe('integer')
      expect(dirty.value).toBe(true)
      expect(sessionRef.value.blockingItems.some(b => b.code === 'TYPE_MISMATCH')).toBe(true)
    } finally {
      app.unmount()
      host.remove()
    }
  })

  it('CR-1..5: contentDigest mismatch, sibling edit under type mismatch, input no-ops, R2-03/R2-06 extras, and SFC fields/completeness', async () => {
    // 1. expectedContentDigest mismatch rejected even when scopeToken/sourceRevision/stepCount match
    const rev = makeProposal({ withOutputEvidence: true })
    const mismatchRes = mapProposal(rev.proposal, { expectedContentDigest: 'deadbeefdeadbeef' })
    expect(mismatchRes.ok).toBe(false)
    if (!mismatchRes.ok) expect(mismatchRes.errorCode).toBe('HANDOFF_CONTENT_MISMATCH')

    // Same content with different selectedSourceStepId keeps identical contentDigest and succeeds
    const relocProposal = { ...rev.proposal, selectedSourceStepId: 'F' }
    const sameRes = mapProposal(relocProposal, { expectedContentDigest: rev.proposal.contentDigest })
    expect(sameRes.ok).toBe(true)

    // review-state chain (missing output field declaration) still maps cleanly with executionAllowed=false
    const reviewRev = makeProposal({ withOutputEvidence: false })
    expect(reviewRev.assessmentState).toBe('review')
    const reviewMapped = mapProposal(reviewRev.proposal)
    expect(reviewMapped.ok).toBe(true)
    if (reviewMapped.ok) {
      expect(reviewMapped.session.assessmentState).toBe('review')
      expect(reviewMapped.session.executionAllowed).toBe(false)
      expect(reviewMapped.session.saved).toBe(false)
    }

    // 2. Sibling parameter edit succeeds even when another param on the step is broken by input type change
    let s = openSession({ withOutputEvidence: true })
    const typeRes = updateHandoffInputType(s, 'a', 'integer')
    expect(typeRes.ok && typeRes.changed).toBe(true)
    if (!typeRes.ok) return
    s = typeRes.session
    expect(s.blockingItems.some(b => b.code === 'TYPE_MISMATCH')).toBe(true)
    // Now edit a valid sibling param on step-1? On step-3 edit field while keeping records untouched
    const bindField = updateHandoffStepBindings(
      s,
      'step-3',
      {
        records: s.workflow.steps[2].bindings!.records,
        field: { source: 'const', value: 'caseVolume' },
      },
      catalog,
    )
    expect(bindField.ok && bindField.changed).toBe(true)
    if (!bindField.ok) return
    const revAfterField = bindField.session.sessionRevision
    // No-op updateHandoffStepBindings does NOT bump sessionRevision
    const noopBind = updateHandoffStepBindings(
      bindField.session,
      'step-3',
      {
        records: bindField.session.workflow.steps[2].bindings!.records,
        field: { source: 'const', value: 'caseVolume' },
      },
      catalog,
    )
    expect(noopBind.ok && noopBind.changed).toBe(false)
    expect(noopBind.session.sessionRevision).toBe(revAfterField)

    // 3. updateHandoffInputRequired + updateHandoffInputFields no-op + 'unknown' reset
    const reqToggle = updateHandoffInputRequired(openSession(), 'a', false)
    expect(reqToggle.ok && reqToggle.changed).toBe(true)
    if (!reqToggle.ok) return
    const reqNoop = updateHandoffInputRequired(reqToggle.session, 'a', false)
    expect(reqNoop.ok && reqNoop.changed).toBe(false)

    const arrAdded = addHandoffInput(openSession(), { name: 'rows', type: 'array' })
    expect(arrAdded.ok).toBe(true)
    if (!arrAdded.ok) return
    const fSet = updateHandoffInputFields(arrAdded.session, 'rows', ['status'], 'partial')
    expect(fSet.ok && fSet.changed).toBe(true)
    if (!fSet.ok) return
    const fNoop = updateHandoffInputFields(fSet.session, 'rows', ['status'], 'partial')
    expect(fNoop.ok && fNoop.changed).toBe(false)
    expect(fNoop.session.sessionRevision).toBe(fSet.session.sessionRevision)
    const fReset = updateHandoffInputFields(fSet.session, 'rows', ['status'], 'unknown')
    expect(fReset.ok && fReset.changed).toBe(true)
    if (!fReset.ok) return
    expect(fReset.session.inputs.find(i => i.name === 'rows')?.itemFields).toBeUndefined()
    expect(fReset.session.inputs.find(i => i.name === 'rows')?.itemFieldsComplete).toBeUndefined()

    // 4. R2-03 extras: legal move of unrelated step preserves structurally_valid; deleting B & adding C never inherits B's output fields
    const sOut = openSession({ withOutputEvidence: true, distinctOutputEvidence: true })
    const movedA = moveHandoffStepCommand(sOut, 'step-1', 1)
    expect(movedA.ok).toBe(true)
    if (!movedA.ok) return
    expect(movedA.session.assessmentState).toBe('structurally_valid')

    const rmB = removeHandoffStep(sOut, 'step-2', catalog)
    expect(rmB.ok).toBe(true)
    if (!rmB.ok) return
    const addC = addHandoffStep(rmB.session, 'file.parse-table', catalog)
    expect(addC.ok && addC.createdStepId).toBeTruthy()
    if (!addC.ok || !addC.createdStepId) return
    expect(addC.session.declaredOutputItemFieldsByStepId[addC.createdStepId]).toBeUndefined()
    // Diagnostic stepIds strictly reference current editor step IDs
    const liveIds = new Set(addC.session.workflow.steps.map(st => st.id))
    for (const d of [...addC.session.blockingItems, ...addC.session.reviewItems]) {
      if (d.stepId) expect(liveIds.has(d.stepId)).toBe(true)
    }

    // 5. R2-06 extras: escape chars, emoji, depth > 12, BigInt, zero payload leakage in error message
    expect(measureUtf8ByteLength('🧪')).toBe(4)
    const escBytes = measureSerializedJsonUtf8Bytes({ s: '"\\\n' })
    expect(escBytes.ok).toBe(true)
    if (escBytes.ok) expect(escBytes.bytes).toBeGreaterThan(6)

    let deep: unknown = 'leaf'
    for (let i = 0; i < 15; i += 1) deep = { nested: deep }
    const deepRes = mapProposal({ ...rev.proposal, extraDeep: deep } as unknown as HandoffProposal)
    expect(deepRes.ok).toBe(false)
    if (!deepRes.ok) expect(deepRes.errorCode).toBe('HANDOFF_MAX_DEPTH_EXCEEDED')

    const bigIntRes = mapProposal({ ...rev.proposal, big: 1n } as unknown as HandoffProposal)
    expect(bigIntRes.ok).toBe(false)
    if (!bigIntRes.ok) expect(bigIntRes.errorCode).toBe('HANDOFF_UNSERIALIZABLE')

    const secretMarker = 'UNIQUE_LEAK_GUARD_MARKER_999'
    const bigLeak = {
      ...rev.proposal,
      inputs: [{ ...rev.proposal.inputs[0], label: secretMarker + '例'.repeat(90000) }, rev.proposal.inputs[1]],
    }
    const bigLeakRes = mapProposal(bigLeak)
    expect(bigLeakRes.ok).toBe(false)
    if (!bigLeakRes.ok) expect(bigLeakRes.message).not.toContain(secretMarker)

    // 6. Real SFC interaction with wfc-input-fields-* and wfc-input-completeness-*
    const sfcSession = ref(arrAdded.session)
    const host = document.createElement('div')
    document.body.append(host)
    const app = createApp({
      render: () =>
        h(WorkflowCapabilityEditor, {
          workflow: sfcSession.value.workflow,
          selectedStep: sfcSession.value.workflow.steps[0],
          handoffMode: true,
          handoffInputEvidence: sfcSession.value.inputs,
          mode: 'edit',
          onUpdateInputFields: (name: string, fields: string[], completeness?: FieldCompleteness) => {
            const r = updateHandoffInputFields(sfcSession.value, name, fields, completeness)
            if (r.ok && r.changed) sfcSession.value = r.session
          },
        }),
    })
    app.directive('hint', {})
    app.mount(host)
    try {
      const fieldsEl = host.querySelector<HTMLInputElement>('[data-testid="wfc-input-fields-rows"]')!
      expect(fieldsEl).toBeTruthy()
      fieldsEl.value = 'status'
      fieldsEl.dispatchEvent(new Event('change'))
      await nextTick()
      expect(sfcSession.value.inputs.find(i => i.name === 'rows')?.itemFields).toEqual(['status'])
      expect(sfcSession.value.inputs.find(i => i.name === 'rows')?.itemFieldsComplete).toBe(false)

      const compEl = host.querySelector<HTMLSelectElement>('[data-testid="wfc-input-completeness-rows"]')!
      expect(compEl).toBeTruthy()
      expect(compEl.value).toBe('partial')
      compEl.value = 'complete'
      compEl.dispatchEvent(new Event('change'))
      await nextTick()
      expect(sfcSession.value.inputs.find(i => i.name === 'rows')?.itemFieldsComplete).toBe(true)
    } finally {
      app.unmount()
      host.remove()
    }
  })
})

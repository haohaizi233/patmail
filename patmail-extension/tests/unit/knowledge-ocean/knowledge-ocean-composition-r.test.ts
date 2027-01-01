import { describe, expect, it } from 'vitest'
import { buildCapabilityCatalog } from '../../../src/knowledge-ocean/composition/catalog-adapter'
import { recommendCandidatesForOutput } from '../../../src/knowledge-ocean/composition/candidates'
import {
  addDraftInput,
  addDraftStep,
  addDraftVariable,
  addStepAndBind,
  bindStepParameter,
  createEmptyDraft,
  duplicateDraftStep,
  moveDraftStep,
  previewMoveStep,
  previewRemoveStep,
  redoDraft,
  removeDraftStep,
  undoDraft,
} from '../../../src/knowledge-ocean/composition/draft-store'
import {
  evaluateTargetBinding,
  serializeBinding,
  verifyPendingProposal,
  type PendingBindingProposal,
} from '../../../src/knowledge-ocean/composition/field-evidence'
import { deriveCompositionOverlay } from '../../../src/knowledge-ocean/composition/overlay'
import {
  placeCompositionStepMarkers,
  placeScreenLabels,
  type CompositionMarkerCandidate,
  type LabelCandidate,
} from '../../../src/app/components/knowledge-ocean/rendering/label-placer'
import type { DraftState } from '../../../src/knowledge-ocean/composition/types'
import { assessCompositionDraft } from '../../../src/knowledge-ocean/composition/validator'

const catalog = buildCapabilityCatalog()
const cap = (id: string) => catalog.byCapabilityId.get(id)!

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

describe('Phase 14.5-R1 identity, history, and safe move/delete model (R01, R05, R06)', () => {
  it('R01: never recycles deleted step IDs when duplicating or adding across undo/redo/branches', () => {
    let s = createEmptyDraft()
    s = addDraftInput(s, { name: 'tableText', label: 'tableText', type: 'string', required: true }).state
    s = addDraftInput(s, { name: 'otherTable', label: 'otherTable', type: 'string', required: true }).state

    const addA = addDraftStep(s, cap('file.parse-table'))
    expect(addA.ok).toBe(true)
    const idA = addA.createdStepId!
    s = bindStepParameter(addA.state, idA, 'rawText', { source: 'input', name: 'tableText' }).state

    const dupB = duplicateDraftStep(s, idA)
    expect(dupB.ok).toBe(true)
    const idB = dupB.createdStepId!
    expect(idB).not.toBe(idA)
    s = bindStepParameter(dupB.state, idB, 'rawText', { source: 'input', name: 'otherTable' }).state

    const addF = addStepAndBind(s, cap('data.filter-records'), 'records', {
      source: 'step',
      stepId: idB,
      path: 'records',
    })
    expect(addF.ok).toBe(true)
    const idF = addF.createdStepId!
    s = addF.state

    // Verify F points strictly to B (reading otherTable)
    expect(s.steps.find(x => x.stepId === idF)?.bindings.records).toEqual({
      source: 'step',
      stepId: idB,
      path: 'records',
    })
    expect(s.steps.find(x => x.stepId === idB)?.bindings.rawText).toEqual({
      source: 'input',
      name: 'otherTable',
    })

    // Preview remove B lists consumer F and parameter records
    const rmPreview = previewRemoveStep(s, idB)
    expect(rmPreview.dependentSteps).toEqual([idF])
    expect(rmPreview.affectedConsumers).toEqual([
      { stepId: idF, stepTitle: '记录条件过滤', parameterKeys: ['records'] },
    ])
    expect(rmPreview.summary).toContain('记录条件过滤')
    expect(rmPreview.summary).toContain('records')

    // Remove B -> F is explicitly marked broken & MISSING_UPSTREAM_STEP, 0 active confirmed links
    const afterRemoveB = removeDraftStep(s, idB).state
    const fAfterRemove = afterRemoveB.steps.find(x => x.stepId === idF)!
    expect(fAfterRemove.brokenBindings?.records?.previousStepId).toBe(idB)
    expect(assessCompositionDraft(afterRemoveB, catalog).diagnostics.some(d => d.code === 'MISSING_UPSTREAM_STEP')).toBe(true)
    const ovRemoved = deriveCompositionOverlay(afterRemoveB, assessCompositionDraft(afterRemoveB, catalog), null)
    expect(ovRemoved.links).toHaveLength(0)
    expect(ovRemoved.brokenLinks).toHaveLength(1)
    expect(ovRemoved.brokenLinks[0].isBroken).toBe(true)

    // Duplicate A -> MUST NOT reuse idB, and F MUST stay broken!
    const dupC = duplicateDraftStep(afterRemoveB, idA)
    expect(dupC.ok).toBe(true)
    const idC = dupC.createdStepId!
    expect(idC).not.toBe(idB)
    expect(idC).not.toBe(idA)
    const afterDupC = dupC.state
    expect(assessCompositionDraft(afterDupC, catalog).diagnostics.some(d => d.code === 'MISSING_UPSTREAM_STEP')).toBe(true)
    const ovAfterDup = deriveCompositionOverlay(afterDupC, assessCompositionDraft(afterDupC, catalog), null)
    expect(ovAfterDup.links).toHaveLength(0)
    expect(ovAfterDup.brokenLinks).toHaveLength(1)

    // Adding another parse step via addDraftStep also must never reuse idB
    const addD = addDraftStep(afterDupC, cap('file.parse-table'))
    expect(addD.ok).toBe(true)
    expect(addD.createdStepId).not.toBe(idB)
    expect(addD.createdStepId).not.toBe(idC)

    // Explicit stepId matching a previously issued/removed ID is rejected
    const explicitReuse = addDraftStep(afterDupC, cap('file.parse-table'), { stepId: idB })
    expect(explicitReuse.ok).toBe(false)
    expect(explicitReuse.errorCode).toBe('STEP_ID_ALREADY_ISSUED')

    // Undo C -> Undo remove B restores original B -> F reconnects strictly to original B!
    const undoneC = undoDraft(afterDupC).state
    expect(undoneC.steps.some(x => x.stepId === idC)).toBe(false)
    const undoneRemoveB = undoDraft(undoneC).state
    expect(undoneRemoveB.steps.some(x => x.stepId === idB)).toBe(true)
    expect(undoneRemoveB.steps.find(x => x.stepId === idF)?.brokenBindings).toBeUndefined()
    expect(assessCompositionDraft(undoneRemoveB, catalog).diagnostics.some(d => d.code === 'MISSING_UPSTREAM_STEP')).toBe(false)

    // Branch after undo: adding a brand-new step must STILL not recycle idC!
    const branchAdd = addDraftStep(undoneRemoveB, cap('file.parse-table'))
    expect(branchAdd.ok).toBe(true)
    expect(branchAdd.createdStepId).not.toBe(idC)
    expect(branchAdd.state.future).toHaveLength(0)

    // Redo path after undo remove B restores broken state cleanly
    const redoneRemoveB = redoDraft(undoneC).state
    expect(redoneRemoveB.steps.some(x => x.stepId === idC)).toBe(true)
    expect(assessCompositionDraft(redoneRemoveB, catalog).diagnostics.some(d => d.code === 'MISSING_UPSTREAM_STEP')).toBe(true)
  })

  it('R05: addStepAndBind is atomic (1 history entry, undo restores 3 steps / 2 links + prior selection, failure rolls back cleanly)', () => {
    let s = createEmptyDraft()
    s = addDraftInput(s, { name: 'tableText', label: 'tableText', type: 'string', required: true }).state
    const p = addDraftStep(s, cap('file.parse-table'))
    const pId = p.createdStepId!
    s = bindStepParameter(p.state, pId, 'rawText', { source: 'input', name: 'tableText' }).state

    const f = addStepAndBind(s, cap('data.filter-records'), 'records', { source: 'step', stepId: pId, path: 'records' })
    const fId = f.createdStepId!
    s = f.state

    const d = addStepAndBind(s, cap('data.deduplicate-records'), 'records', { source: 'step', stepId: fId, path: 'records' })
    const dId = d.createdStepId!
    s = d.state

    expect(s.steps).toHaveLength(3)
    const pastLenBefore = s.past.length
    const prevSelected = s.selectedStepId
    expect(prevSelected).toBe(dId)

    // Single compound user action: join & connect export
    const e = addStepAndBind(s, cap('excel.export-sheet'), 'records', { source: 'step', stepId: dId, path: 'records' }, {
      prevSelectedStepId: prevSelected,
    })
    expect(e.ok).toBe(true)
    expect(e.state.steps).toHaveLength(4)
    expect(e.state.past.length).toBe(pastLenBefore + 1)

    // Single Undo restores 3 steps / 2 links, no orphan export, and prior selected step dId
    const undone = undoDraft(e.state)
    expect(undone.ok).toBe(true)
    expect(undone.state.steps).toHaveLength(3)
    expect(undone.selectedStepId).toBe(dId)
    const ovUndone = deriveCompositionOverlay(undone.state, assessCompositionDraft(undone.state, catalog), null)
    expect(ovUndone.steps).toHaveLength(3)
    expect(ovUndone.links).toHaveLength(2)

    // Redo restores 4 steps / 3 links
    const redone = redoDraft(undone.state)
    expect(redone.ok).toBe(true)
    expect(redone.state.steps).toHaveLength(4)
    const ovRedone = deriveCompositionOverlay(redone.state, assessCompositionDraft(redone.state, catalog), null)
    expect(ovRedone.links).toHaveLength(3)

    // Failure inside validateCandidate leaves zero orphan step, zero history push, unchanged revision
    const revBefore = undone.state.revision
    const failed = addStepAndBind(
      undone.state,
      cap('excel.export-sheet'),
      'records',
      { source: 'step', stepId: dId, path: 'records' },
      { validateCandidate: () => ({ ok: false, errorCode: 'SYNTH_REJECT', message: '拒绝' }) },
    )
    expect(failed.ok).toBe(false)
    expect(failed.errorCode).toBe('SYNTH_REJECT')
    expect(failed.state.steps).toHaveLength(3)
    expect(failed.state.past.length).toBe(undone.state.past.length)
    expect(failed.state.revision).toBe(revBefore)
  })

  it('R06: rejects illegal moves before mutating and enforces 32-step / 128-binding (overwrite allowed) / 50-history limits', () => {
    let s = createEmptyDraft()
    const p = addDraftStep(s, cap('file.parse-table'))
    const pId = p.createdStepId!
    s = p.state
    const f = addStepAndBind(s, cap('data.filter-records'), 'records', { source: 'step', stepId: pId, path: 'records' })
    const fId = f.createdStepId!
    s = f.state
    const d = addStepAndBind(s, cap('data.deduplicate-records'), 'records', { source: 'step', stepId: fId, path: 'records' })
    const dId = d.createdStepId!
    s = d.state

    // Illegal: move filter before parse
    const mvPreview = previewMoveStep(s, fId, 0)
    expect(mvPreview.allowed).toBe(false)
    expect(mvPreview.upstreamBlockers.map(b => b.stepId)).toEqual([pId])
    expect(mvPreview.reason).toContain('解析文本/表格记录')
    const pastLen = s.past.length
    const illegalMv = moveDraftStep(s, fId, 0)
    expect(illegalMv.ok).toBe(false)
    expect(illegalMv.errorCode).toBe('ILLEGAL_STEP_ORDER')
    expect(illegalMv.state.steps.map(x => x.stepId)).toEqual([pId, fId, dId])
    expect(illegalMv.state.past.length).toBe(pastLen)

    // Illegal: move filter after dedup
    expect(moveDraftStep(s, fId, 2).ok).toBe(false)

    // Legal: add an independent step at end and move it to position 0
    const independent = addDraftStep(s, cap('file.parse-table'))
    const indId = independent.createdStepId!
    const legalMv = moveDraftStep(independent.state, indId, 0)
    expect(legalMv.ok).toBe(true)
    expect(legalMv.state.steps[0].stepId).toBe(indId)

    // 32 steps limit
    let limSteps = createEmptyDraft()
    for (let i = 0; i < 32; i += 1) {
      const r = addDraftStep(limSteps, cap('file.parse-table'))
      expect(r.ok).toBe(true)
      limSteps = r.state
    }
    const overStep = addDraftStep(limSteps, cap('file.parse-table'))
    expect(overStep.ok).toBe(false)
    expect(overStep.errorCode).toBe('STEP_LIMIT_EXCEEDED')
    expect(overStep.state.steps).toHaveLength(32)
    expect(limSteps.past.length).toBeLessThanOrEqual(50)

    // 128 bindings limit: overwriting an existing key MUST succeed; adding a new key MUST fail
    let limBind = createEmptyDraft({ maxSteps: 32, maxBindings: 128, maxHistory: 50 })
    const stepIds: string[] = []
    for (let i = 0; i < 32; i += 1) {
      const r = addDraftStep(limBind, cap('easy.query-records'))
      expect(r.ok).toBe(true)
      stepIds.push(r.createdStepId!)
      limBind = r.state
    }
    const paramKeys = ['customer', 'keyword', 'limit', 'records']
    for (const sid of stepIds) {
      for (const pk of paramKeys) {
        const val = pk === 'limit' ? 10 : pk === 'records' ? [] : 'a'
        const r = bindStepParameter(limBind, sid, pk, { source: 'const', value: val })
        expect(r.ok).toBe(true)
        limBind = r.state
      }
    }
    // Now at 128 bindings. Overwriting existing key MUST succeed!
    const overwrite = bindStepParameter(limBind, stepIds[0], 'customer', { source: 'const', value: 'b' })
    expect(overwrite.ok).toBe(true)
    expect(overwrite.state.steps[0].bindings.customer).toEqual({ source: 'const', value: 'b' })

    // Adding a brand-new binding key MUST fail cleanly
    const extraKey = bindStepParameter(overwrite.state, stepIds[0], 'extraKey', { source: 'const', value: 'x' })
    expect(extraKey.ok).toBe(false)
    expect(extraKey.errorCode).toBe('BINDING_LIMIT_EXCEEDED')

    // History cap stays <= 50
    expect(overwrite.state.past.length).toBe(50)
  })

  it('oracle: randomized add/copy/remove/bind/move/undo/redo across 3 fixed seeds never silently rebinds or recycles IDs', () => {
    const capIds = ['file.parse-table', 'data.filter-records', 'data.deduplicate-records', 'excel.export-sheet']
    for (const seed of [14501, 14502, 14503]) {
      const rng = mulberry32(seed)
      let s: DraftState = createEmptyDraft({ maxSteps: 12, maxBindings: 40, maxHistory: 50 })
      s = addDraftInput(s, { name: 'inA', label: 'inA', type: 'string', required: true }).state
      const everSeenIds = new Set<string>()
      const deletedIds = new Set<string>()
      const trace: string[] = []

      for (let step = 0; step < 180; step += 1) {
        const pick = rng()
        if (pick < 0.25) {
          const cid = capIds[Math.floor(rng() * capIds.length)]
          const r = addDraftStep(s, cap(cid))
          if (r.ok) {
            const newId = r.createdStepId!
            expect(deletedIds.has(newId), `seed=${seed} step=${step} recycled deleted id ${newId}; trace=${trace.slice(-10).join(',')}`).toBe(false)
            expect(everSeenIds.has(newId), `seed=${seed} step=${step} duplicated issued id ${newId}`).toBe(false)
            everSeenIds.add(newId)
            s = r.state
            trace.push(`add:${newId}`)
          }
        } else if (pick < 0.42 && s.steps.length > 0) {
          const src = s.steps[Math.floor(rng() * s.steps.length)]
          const r = duplicateDraftStep(s, src.stepId)
          if (r.ok) {
            const newId = r.createdStepId!
            expect(deletedIds.has(newId), `seed=${seed} step=${step} recycled deleted id ${newId}`).toBe(false)
            expect(everSeenIds.has(newId), `seed=${seed} step=${step} duplicated issued id ${newId}`).toBe(false)
            everSeenIds.add(newId)
            s = r.state
            trace.push(`dup:${src.stepId}->${newId}`)
          }
        } else if (pick < 0.57 && s.steps.length > 0) {
          const idx = Math.floor(rng() * s.steps.length)
          const targetId = s.steps[idx].stepId
          const r = removeDraftStep(s, targetId)
          if (r.ok) {
            deletedIds.add(targetId)
            s = r.state
            trace.push(`rm:${targetId}`)
          }
        } else if (pick < 0.72 && s.steps.length >= 2) {
          const toIdx = 1 + Math.floor(rng() * (s.steps.length - 1))
          const fromIdx = Math.floor(rng() * toIdx)
          const fromStep = s.steps[fromIdx]
          const toStep = s.steps[toIdx]
          const outKey = cap(fromStep.capabilityId).outputs[0]?.key ?? 'records'
          const r = bindStepParameter(s, toStep.stepId, 'records', {
            source: 'step',
            stepId: fromStep.stepId,
            path: outKey,
          })
          if (r.ok) {
            s = r.state
            trace.push(`bind:${fromStep.stepId}->${toStep.stepId}`)
          }
        } else if (pick < 0.82 && s.steps.length >= 2) {
          const idx = Math.floor(rng() * s.steps.length)
          const dst = Math.floor(rng() * s.steps.length)
          const r = moveDraftStep(s, s.steps[idx].stepId, dst)
          if (r.ok) {
            s = r.state
            trace.push(`mv:${s.steps[Math.min(dst, s.steps.length - 1)]?.stepId}->${dst}`)
          }
        } else if (pick < 0.92) {
          const r = undoDraft(s)
          if (r.ok) {
            s = r.state
            trace.push('undo')
          }
        } else {
          const r = redoDraft(s)
          if (r.ok) {
            s = r.state
            trace.push('redo')
          }
        }

        // Universal invariants after EVERY operation
        const livingIds = s.steps.map(x => x.stepId)
        expect(new Set(livingIds).size).toBe(livingIds.length)
        expect(s.steps.length).toBeLessThanOrEqual(12)
        expect(s.past.length).toBeLessThanOrEqual(50)
        const totalBinds = s.steps.reduce((acc, x) => acc + Object.keys(x.bindings).length, 0)
        expect(totalBinds).toBeLessThanOrEqual(40)

        const livingSet = new Set(livingIds)
        const assessment = assessCompositionDraft(s, catalog)
        const ov = deriveCompositionOverlay(s, assessment, null)
        // Every active confirmed link must have both endpoints living; dangling refs must live in brokenLinks
        for (const l of ov.links) {
          expect(livingSet.has(l.fromStepId)).toBe(true)
          expect(livingSet.has(l.toStepId)).toBe(true)
        }
        for (const bl of ov.brokenLinks) {
          expect(livingSet.has(bl.fromStepId)).toBe(false)
          expect(bl.isBroken).toBe(true)
          expect(bl.compatibility === 'match' && bl.review === 'clear').toBe(false)
        }
      }
    }
  })
})

describe('Phase 14.5-R2 unified field evidence, matrix & binding confirmation (R02, R03, R04)', () => {
  const makeRowsDraft = (source: 'input' | 'variable', itemFields?: string[], itemFieldsComplete?: boolean) => {
    let s = createEmptyDraft()
    if (source === 'input') {
      s = addDraftInput(s, {
        name: 'rows',
        label: 'rows',
        type: 'array',
        required: true,
        ...(itemFields ? { itemFields } : {}),
        ...(itemFieldsComplete ? { itemFieldsComplete } : {}),
      }).state
    } else {
      s = addDraftVariable(s, {
        name: 'rows',
        label: 'rows',
        type: 'array',
        ...(itemFields ? { itemFields } : {}),
        ...(itemFieldsComplete ? { itemFieldsComplete } : {}),
      }).state
    }
    const f = addDraftStep(s, cap('data.filter-records'), { stepId: 'filter' })
    return bindStepParameter(f.state, 'filter', 'records', { source, name: 'rows' }).state
  }

  it('R02 matrix: unifies input, variable, step, and const array row-field checks identically', () => {
    // 1. rows:array undeclared -> review status (NOT structurally_valid)
    const undeclared = assessCompositionDraft(makeRowsDraft('input'), catalog)
    expect(undeclared.state).toBe('review')
    expect(undeclared.diagnostics.some(d => d.code === 'UNCONFIRMED_ARRAY_ITEM_FIELDS' && d.message.includes('status'))).toBe(true)

    // 2. rows:array only otherOnly -> review status (NOT structurally_valid)
    const otherOnly = assessCompositionDraft(makeRowsDraft('input', ['otherOnly']), catalog)
    expect(otherOnly.state).toBe('review')
    expect(otherOnly.diagnostics.some(d => d.code === 'UNCONFIRMED_ARRAY_ITEM_FIELDS' && d.message.includes('status'))).toBe(true)

    // 3. rows:array with status -> clears status warning
    const withStatus = assessCompositionDraft(makeRowsDraft('input', ['status']), catalog)
    expect(withStatus.state).toBe('structurally_valid')
    expect(withStatus.diagnostics.some(d => d.code === 'UNCONFIRMED_ARRAY_ITEM_FIELDS')).toBe(false)

    // 4. rows:array with status (no caseVolume) through filter -> dedup still needs caseVolume
    let chain = makeRowsDraft('input', ['status'])
    const dStep = addStepAndBind(chain, cap('data.deduplicate-records'), 'records', {
      source: 'step',
      stepId: 'filter',
      path: 'records',
    })
    chain = dStep.state
    const dId = dStep.createdStepId!
    const chainAssess = assessCompositionDraft(chain, catalog)
    expect(chainAssess.state).toBe('review')
    expect(chainAssess.diagnostics.some(d => d.stepId === dId && d.message.includes('caseVolume'))).toBe(true)
    const chainOverlay = deriveCompositionOverlay(chain, chainAssess, null)
    const f2dLink = chainOverlay.links.find(l => l.fromStepId === 'filter' && l.toStepId === dId)
    // Container compatibility is 'match', while field review is 'needs_review'
    expect(f2dLink?.compatibility).toBe('match')
    expect(f2dLink?.review).toBe('needs_review')

    // Recommender agrees with validator & overlay on caseVolume
    const rec = recommendCandidatesForOutput({
      draft: chain,
      sourceStepId: 'filter',
      outputKey: 'records',
      catalogIndex: catalog,
    })
    const dedupCand = rec.recommended.find(c => c.targetStepId === dId && c.targetParameterKey === 'records')
    expect(dedupCand?.compatibility).toBe('match')
    expect(dedupCand?.review).toBe('needs_review')
    expect(dedupCand?.missingConditions.some(m => m.includes('caseVolume'))).toBe(true)

    // 5. Declaring status + caseVolume through filter -> dedup -> export clears all field warnings
    let full = makeRowsDraft('input', ['status', 'caseVolume'])
    const fd = addStepAndBind(full, cap('data.deduplicate-records'), 'records', {
      source: 'step',
      stepId: 'filter',
      path: 'records',
    })
    full = addStepAndBind(fd.state, cap('excel.export-sheet'), 'records', {
      source: 'step',
      stepId: fd.createdStepId!,
      path: 'records',
    }).state
    const fullAssess = assessCompositionDraft(full, catalog)
    expect(fullAssess.state).toBe('structurally_valid')
    expect(fullAssess.diagnostics.some(d => d.code === 'UNCONFIRMED_ARRAY_ITEM_FIELDS')).toBe(false)

    // 6. Variable declaration produces identical result to input declaration
    expect(assessCompositionDraft(makeRowsDraft('variable'), catalog).state).toBe('review')
    expect(assessCompositionDraft(makeRowsDraft('variable', ['otherOnly']), catalog).state).toBe('review')
    expect(assessCompositionDraft(makeRowsDraft('variable', ['status']), catalog).state).toBe('structurally_valid')

    // 7. integer / boolean / string -> records:array blocked
    for (const badType of ['integer', 'boolean', 'string'] as const) {
      let bd = createEmptyDraft()
      bd = addDraftInput(bd, { name: 'bad', label: 'bad', type: badType, required: true }).state
      bd = addDraftStep(bd, cap('data.filter-records'), { stepId: 'filter' }).state
      const dec = evaluateTargetBinding({
        draft: bd,
        targetEntry: cap('data.filter-records'),
        targetStepId: 'filter',
        parameterKey: 'records',
        binding: { source: 'input', name: 'bad' },
        catalogIndex: catalog,
      })
      expect(dec.allowed).toBe(false)
      expect(dec.compatibility).toBe('mismatch')
      expect(dec.review).toBe('blocked')
    }

    // 8. Nested field name or dynamic non-const filter.field keeps needs_review
    let nested = makeRowsDraft('input', ['meta.status'])
    expect(assessCompositionDraft(nested, catalog).state).toBe('review')
    nested = addDraftVariable(nested, { name: 'dynField', label: 'dynField', type: 'string' }).state
    nested = bindStepParameter(nested, 'filter', 'field', { source: 'variable', name: 'dynField' }).state
    const dynAssess = assessCompositionDraft(nested, catalog)
    expect(dynAssess.state).toBe('review')
    expect(dynAssess.diagnostics.some(d => d.code === 'UNCONFIRMED_ARRAY_ITEM_FIELDS')).toBe(true)

    // Explicit complete closed schema without required field blocks
    const closed = assessCompositionDraft(makeRowsDraft('input', ['otherOnly'], true), catalog)
    expect(closed.state).toBe('invalid')
    expect(closed.diagnostics.some(d => d.code === 'MISSING_REQUIRED_ROW_FIELD')).toBe(true)
  })

  it('R03 & R04: computes replace impact summary, rejects invalid input without losing existing link, and guards stale proposals', () => {
    let s = createEmptyDraft()
    s = addDraftInput(s, { name: 'tableText', label: 'tableText', type: 'string', required: true }).state
    const p = addDraftStep(s, cap('file.parse-table'))
    const pId = p.createdStepId!
    s = bindStepParameter(p.state, pId, 'rawText', { source: 'input', name: 'tableText' }).state
    const f = addStepAndBind(s, cap('data.filter-records'), 'records', { source: 'step', stepId: pId, path: 'records' })
    const fId = f.createdStepId!
    const d = addStepAndBind(f.state, cap('data.deduplicate-records'), 'records', { source: 'step', stepId: fId, path: 'records' })
    const dId = d.createdStepId!
    const e = addStepAndBind(d.state, cap('excel.export-sheet'), 'records', { source: 'step', stepId: dId, path: 'records' })
    const eId = e.createdStepId!
    s = e.state

    // R03: Trial parse.records -> export.records detects existing dedup binding & skipped intermediate steps
    const trialDecision = evaluateTargetBinding({
      draft: s,
      targetEntry: cap('excel.export-sheet'),
      targetStepId: eId,
      parameterKey: 'records',
      binding: { source: 'step', stepId: pId, path: 'records' },
      catalogIndex: catalog,
    })
    expect(trialDecision.allowed).toBe(true)
    expect(trialDecision.requiresConfirmReplace).toBe(true)
    expect(trialDecision.skippedIntermediateSteps.map(x => x.stepId)).toEqual([fId, dId])
    expect(trialDecision.replaceImpactSummary).toContain('记录条件过滤')
    expect(trialDecision.replaceImpactSummary).toContain('记录去重')

    // Build proposal at revision R
    const proposal: PendingBindingProposal = {
      draftRevision: s.revision,
      entryPoint: 'trial',
      sourceStepId: pId,
      outputKey: 'records',
      targetCapabilityId: 'excel.export-sheet',
      targetStepId: eId,
      targetParameterKey: 'records',
      binding: { source: 'step', stepId: pId, path: 'records' },
      originalBindingSignature: serializeBinding(trialDecision.existingBinding),
      isNewStep: false,
      decision: trialDecision,
      sourceLabel: `${pId}.records`,
      targetLabel: `${eId}.records`,
    }
    expect(verifyPendingProposal(proposal, s, catalog).ok).toBe(true)

    // Mutate draft -> stale proposal MUST be rejected!
    const mutated = bindStepParameter(s, fId, 'equals', { source: 'const', value: 'active' }).state
    const staleCheck = verifyPendingProposal(proposal, mutated, catalog)
    expect(staleCheck.ok).toBe(false)
    if (!staleCheck.ok) expect(staleCheck.errorCode).toBe('STALE_PROPOSAL')

    // Confirm valid proposal replaces binding in 1 history entry; 1 Undo restores dedup
    const replaced = bindStepParameter(s, eId, 'records', proposal.binding).state
    expect(replaced.steps.find(x => x.stepId === eId)?.bindings.records).toEqual({
      source: 'step',
      stepId: pId,
      path: 'records',
    })
    const undone = undoDraft(replaced).state
    expect(undone.steps.find(x => x.stepId === eId)?.bindings.records).toEqual({
      source: 'step',
      stepId: dId,
      path: 'records',
    })

    // Same-binding click is a no-op (0 history push)
    const noopBind = bindStepParameter(s, eId, 'records', { source: 'step', stepId: dId, path: 'records' })
    expect(noopBind.ok).toBe(true)
    expect(noopBind.noop).toBe(true)
    expect(noopBind.state.past.length).toBe(s.past.length)

    // R04: tableText:string -> filter.records:array is rejected by evaluateTargetBinding
    const badInput = evaluateTargetBinding({
      draft: s,
      targetEntry: cap('data.filter-records'),
      targetStepId: fId,
      parameterKey: 'records',
      binding: { source: 'input', name: 'tableText' },
      catalogIndex: catalog,
    })
    expect(badInput.allowed).toBe(false)
    expect(badInput.reason).toContain('文本')
    expect(badInput.reason).toContain('数组')
  })

  it('R08: places 4 ordered step markers (and duplicates) inside safe viewport with 0 overlap against ordinary labels like 货不对板筛查', () => {
    const overlap = (a: { x1: number; y1: number; x2: number; y2: number }, b: { x1: number; y1: number; x2: number; y2: number }) =>
      !(a.x2 <= b.x1 || a.x1 >= b.x2 || a.y2 <= b.y1 || a.y1 >= b.y2)

    for (const [vpW, vpH] of [
      [752, 668], // stage width inside 1280x720 with sidebars open
      [838, 716], // stage width inside 1366x768 with sidebars open
      [1312, 1028], // stage width inside 1920x1080 with sidebars open
    ] as const) {
      const markerCandidates: CompositionMarkerCandidate[] = [
        { stepId: 'p1', order: 1, title: '解析文本/表格记录', status: 'ok', anchorX: 286, anchorY: 286, depth: 0.2, isSelected: false, isHeld: false, isHighlighted: true },
        { stepId: 'f1', order: 2, title: '记录条件过滤', status: 'review', anchorX: 287, anchorY: 313, depth: 0.2, isSelected: true, isHeld: false, isHighlighted: true },
        { stepId: 'd1', order: 3, title: '记录去重', status: 'review', anchorX: 247, anchorY: 313, depth: 0.2, isSelected: false, isHeld: false, isHighlighted: true },
        { stepId: 'e1', order: 4, title: '生成 Excel 表格', status: 'ok', anchorX: 368, anchorY: 313, depth: 0.2, isSelected: false, isHeld: false, isHighlighted: true },
      ]
      const placedMarkers = placeCompositionStepMarkers(markerCandidates, {
        width: vpW,
        height: vpH,
        padding: 14,
        safeTop: 14,
        safeBottom: 118,
      })
      expect(placedMarkers).toHaveLength(4)
      for (let i = 0; i < placedMarkers.length; i += 1) {
        const m = placedMarkers[i]
        expect(m.box.x1).toBeGreaterThanOrEqual(14)
        expect(m.box.x2).toBeLessThanOrEqual(vpW - 14)
        expect(m.box.y1).toBeGreaterThanOrEqual(14)
        expect(m.box.y2).toBeLessThanOrEqual(vpH - 118)
        for (let j = i + 1; j < placedMarkers.length; j += 1) {
          expect(overlap(m.box, placedMarkers[j].box), `markers overlapped at ${vpW}x${vpH}`).toBe(false)
        }
      }

      // Ordinary label 货不对板筛查 placed directly on step 1 anchor must avoid all reserved marker boxes!
      const labels: LabelCandidate[] = [
        { nodeId: 'workflow:mismatchCheck', text: '货不对板筛查', x: 286, y: 286, depth: 0.2, priority: 420, kind: 'workflow' },
        { nodeId: 'workflow:publicationIntake', text: '收文公布', x: 287, y: 313, depth: 0.3, priority: 420, kind: 'workflow' },
      ]
      const labelRes = placeScreenLabels(labels, {
        width: vpW,
        height: vpH,
        padding: 12,
        safeTop: 12,
        safeBottom: 118,
        reservedBoxes: placedMarkers.map(m => m.box),
      })
      expect(labelRes.overlapCount).toBe(0)
      for (const lbl of labelRes.visibleLabels) {
        for (const m of placedMarkers) {
          expect(overlap(lbl.box, m.box), `label ${lbl.text} overlapped marker ${m.order} at ${vpW}x${vpH}`).toBe(false)
        }
      }
    }
  })
})

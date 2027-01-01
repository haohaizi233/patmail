import { describe, expect, it } from 'vitest'
import { buildCapabilityCatalog } from '../../../src/knowledge-ocean/composition/catalog-adapter'
import {
  addDraftInput,
  addDraftStep,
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
import { deriveCompositionOverlay } from '../../../src/knowledge-ocean/composition/overlay'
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

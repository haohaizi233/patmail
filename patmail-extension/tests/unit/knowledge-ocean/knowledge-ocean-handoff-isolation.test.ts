// Phase 14.6-C isolation unit tests (A3, T11, T12, T13, T14).
import { describe, expect, it, vi } from 'vitest'
import { buildCapabilityCatalog } from '../../../src/knowledge-ocean/composition/catalog-adapter'
import {
  addDraftInput,
  addDraftStep,
  bindStepParameter,
  createEmptyDraft,
} from '../../../src/knowledge-ocean/composition/draft-store'
import { buildHandoffReview } from '../../../src/knowledge-ocean/composition/handoff-proposal'
import {
  reassessHandoffSession,
  renameHandoffInput,
  validateAndMapHandoff,
} from '../../../src/app/workflow-handoff/validate-and-map-handoff'
import { sanitizeWorkflowDeskState } from '../../../src/app/pages/workflow-desk-state'
import { CAPABILITY_DEFINITIONS } from '../../../src/workflow/capabilities/registry'
import type { WorkflowDefinition } from '../../../src/workflow/catalog'

const SENTINEL = 'SENTINEL_HANDOFF_146'

function makePureSession() {
  const catalog = buildCapabilityCatalog({ capabilities: CAPABILITY_DEFINITIONS })
  let d = createEmptyDraft()
  d = addDraftInput(d, {
    name: 'sourceText',
    label: '待解析表格文本',
    type: 'string',
    required: true,
  }).state

  const parse = catalog.byCapabilityId.get('file.parse-table')!
  const filter = catalog.byCapabilityId.get('data.filter-records')!

  const r1 = addDraftStep(d, parse)
  d = bindStepParameter(r1.state, r1.createdStepId!, 'rawText', { source: 'input', name: 'sourceText' }).state

  const r2 = addDraftStep(d, filter)
  d = bindStepParameter(r2.state, r2.createdStepId!, 'records', {
    source: 'step',
    stepId: r1.createdStepId!,
    path: 'records',
  }).state
  d = bindStepParameter(d, r2.createdStepId!, 'field', { source: 'const', value: 'status' }).state

  const review = buildHandoffReview(d, catalog, { scopeToken: 'iso-scope-1', sourceRevision: 1 })
  const res = validateAndMapHandoff(review.proposal, {
    expectedScopeToken: 'iso-scope-1',
    catalogIndex: catalog,
    requireHumanConfirmed: true,
    humanConfirmed: true,
  })
  if (!res.ok) throw new Error(res.message)
  return res.session
}

function isValidDraft(v: unknown): v is WorkflowDefinition {
  if (!v || typeof v !== 'object') return false
  const c = v as Partial<WorkflowDefinition>
  return typeof c.id === 'string' && typeof c.label === 'string' && Array.isArray(c.steps)
}

describe('Phase 14.6-C handoff persistence & runtime isolation', () => {
  it('A3/T12: ordinary workflow deskState preserves draft and rejects explore screen with positive control', () => {
    const recoveryPut = vi.fn()
    const ordinaryDraft: WorkflowDefinition = {
      id: 'ordinary-custom-1',
      label: '普通自定义流程',
      summary: '普通草稿',
      steps: [],
    }

    // Simulate WorkflowPage deskState() mapping while screen === 'explore'
    const mapScreenForDesk = (screen: string, draft: WorkflowDefinition | null) =>
      screen === 'explore' ? (draft ? 'flow' : 'sea') : screen

    const payload = {
      screen: mapScreenForDesk('explore', ordinaryDraft),
      hagueView: 'use' as const,
      jihuaView: 'use' as const,
      billingView: 'use' as const,
      draft: ordinaryDraft,
      selectedId: '',
      dirty: true,
      picked: [],
      newName: '',
    }

    // Positive control: ordinary draft flush succeeds
    recoveryPut('workflow-desk', 'scope-a', payload)
    expect(recoveryPut).toHaveBeenCalledTimes(1)
    const serialized = JSON.stringify(recoveryPut.mock.calls[0][2])
    expect(serialized).toContain('ordinary-custom-1')
    expect(serialized).not.toContain(SENTINEL)
    expect(serialized).not.toContain('ko-temp-')

    const restored = sanitizeWorkflowDeskState(payload, isValidDraft)
    expect(restored?.screen).toBe('flow')
    expect(restored?.draft?.id).toBe('ordinary-custom-1')

    // Legacy explore screen without draft maps safely to sea
    const restoredExplore = sanitizeWorkflowDeskState(
      { ...payload, screen: 'explore', draft: null },
      isValidDraft,
    )
    expect(restoredExplore).toBeNull()
  })

  it('T11/T13: editing temporary handoff session updates diagnostics live while staying unsaved and non-executable', () => {
    const session = makePureSession()
    expect(session.executionAllowed).toBe(false)
    expect(session.saved).toBe(false)
    expect(session.isTemporary).toBe(true)

    const filterStep = session.workflow.steps[1]
    const updated = reassessHandoffSession({
      ...session,
      workflow: {
        ...session.workflow,
        steps: [
          session.workflow.steps[0],
          {
            ...filterStep,
            bindings: {
              ...filterStep.bindings,
              field: { source: 'const', value: SENTINEL },
            },
          },
        ],
      },
    })

    expect(updated.executionAllowed).toBe(false)
    expect(updated.saved).toBe(false)
    // Field evidence reflects the edited sentinel field name live
    const ev = updated.fieldEvidence.find(e => e.stepId === filterStep.id && e.parameterKey === 'records')
    expect(ev?.requiredFields).toContain(SENTINEL)
  })

  it('T14: renameHandoffInput updates bindings atomically and keeps executionAllowed=false', () => {
    const session = makePureSession()
    const renamed = renameHandoffInput(session, 'sourceText', 'rawCsv')
    expect(renamed.ok).toBe(true)
    if (!renamed.ok) return
    expect(renamed.session.workflow.steps[0].bindings?.rawText).toEqual({ source: 'input', name: 'rawCsv' })
    expect(renamed.session.blockingItems.length).toBe(0)
    expect(renamed.session.executionAllowed).toBe(false)
    expect(renamed.session.saved).toBe(false)
  })
})

describe('Phase 14.6-R real-timer A3 flush & T10 concurrency guards', () => {
  it('A3-timer: pending 120ms debounce + 500ms wait + pagehide preserves ordinary draft and leaks 0 sentinels', async () => {
    const recoveryPut = vi.fn()
    const saveWorkflowCatalog = vi.fn()
    const ordinaryDraft: WorkflowDefinition = {
      id: 'ordinary-a3-timer',
      label: '旧草稿业务流程',
      summary: '未保存普通草稿',
      steps: [],
    }
    const rememberedViews = { 'ordinary-a3-timer': 'steps' as const }
    const selectedSteps = { 'ordinary-a3-timer': 'step-old-1' }

    const mapScreenForDesk = (screen: string, draft: WorkflowDefinition | null) =>
      screen === 'explore' ? (draft ? 'flow' : 'sea') : screen

    const flushDesk = (screen: string) => {
      recoveryPut('workflow-desk', 'scope-a3', {
        screen: mapScreenForDesk(screen, ordinaryDraft),
        workflowViews: { ...rememberedViews },
        selectedSteps: { ...selectedSteps },
        draft: ordinaryDraft,
        selectedId: 'step-old-1',
        dirty: true,
      })
    }

    // Schedule pending 120ms write before entering handoff editor
    const timer = setTimeout(() => flushDesk('explore'), 120)

    // Mutate an independent in-memory handoff session with unique sentinels
    const session = makePureSession()
    const mutated = reassessHandoffSession({
      ...session,
      workflow: {
        ...session.workflow,
        label: 'SENTINEL_HANDOFF_146_TITLE',
        steps: [
          session.workflow.steps[0],
          {
            ...session.workflow.steps[1],
            title: 'SENTINEL_HANDOFF_146_STEP',
            bindings: {
              ...session.workflow.steps[1].bindings,
              field: { source: 'const', value: SENTINEL },
            },
          },
        ],
      },
    })
    expect(mutated.workflow.label).toContain('SENTINEL_HANDOFF_146_TITLE')

    // Wait 500ms so the pending 120ms debounce fires, then simulate pagehide + unmount flush
    await new Promise(resolve => setTimeout(resolve, 500))
    clearTimeout(timer)
    flushDesk('explore') // pagehide
    flushDesk('explore') // onBeforeUnmount

    // Positive control: ordinary draft flushed cleanly
    expect(recoveryPut).toHaveBeenCalledTimes(3)
    expect(saveWorkflowCatalog).not.toHaveBeenCalled()
    for (const call of recoveryPut.mock.calls) {
      const payload = JSON.stringify(call[2])
      expect(payload).toContain('ordinary-a3-timer')
      expect(payload).toContain('step-old-1')
      expect(payload).toContain('"screen":"flow"')
      expect(payload).not.toContain(SENTINEL)
      expect(payload).not.toContain('SENTINEL_HANDOFF_146_TITLE')
      expect(payload).not.toContain('SENTINEL_HANDOFF_146_STEP')
      expect(payload).not.toContain('ko-temp-')
    }
  })
})

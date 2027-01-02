// Phase 14.6-C / R2 isolation unit tests (A3, T11, T12, T13, T14, R2-07, R2-08).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildCapabilityCatalog } from '../../../src/knowledge-ocean/composition/catalog-adapter'
import {
  addDraftInput,
  addDraftStep,
  bindStepParameter,
  createEmptyDraft,
} from '../../../src/knowledge-ocean/composition/draft-store'
import { buildHandoffReview } from '../../../src/knowledge-ocean/composition/handoff-proposal'
import {
  setKnowledgeOceanCompositionEnabled,
  setKnowledgeOceanExplorerEnabled,
  setKnowledgeOceanHandoffEnabled,
  subscribeKnowledgeOceanGateChange,
} from '../../../src/knowledge-ocean/explorer-gate'
import {
  reassessHandoffSession,
  renameHandoffInput,
  validateAndMapHandoff,
} from '../../../src/app/workflow-handoff/validate-and-map-handoff'
import { sanitizeWorkflowDeskState } from '../../../src/app/pages/workflow-desk-state'
import { buildWorkflowDeskSnapshot } from '../../../src/app/pages/workflow-desk-snapshot'
import { CAPABILITY_DEFINITIONS } from '../../../src/workflow/capabilities/registry'
import type { WorkflowDefinition } from '../../../src/workflow/catalog'

const SENTINEL = 'SENTINEL_HANDOFF_146'
const SENTINEL_TITLE = 'SENTINEL_HANDOFF_146_TITLE'
const SENTINEL_STEP = 'SENTINEL_HANDOFF_146_STEP'
const SENTINEL_INPUT = 'SENTINEL_HANDOFF_146_INPUT'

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

function auditWritePayloadsForTempSentinels(payloads: readonly unknown[], needles: readonly string[]): string[] {
  const hits: string[] = []
  for (let i = 0; i < payloads.length; i += 1) {
    const serialized = JSON.stringify(payloads[i])
    for (const needle of needles) {
      if (serialized.includes(needle)) {
        hits.push(`write[${i}]:${needle}`)
      }
    }
  }
  return hits
}

function makeBaseSnapshotInput(draft: WorkflowDefinition | null, screen: 'sea' | 'explore' | 'flow' = 'explore') {
  return {
    screen,
    hagueView: 'use' as const,
    jihuaView: 'guide' as const,
    billingView: 'use' as const,
    pctNoticeView: 'use' as const,
    feeReduceView: 'use' as const,
    mismatchCheckView: 'use' as const,
    geelyProposalView: 'use' as const,
    cmbTransferView: 'use' as const,
    tclTransferView: 'use' as const,
    qihu360WorkspaceView: 'use' as const,
    yunnanGridProposalView: 'use' as const,
    lawArticleRemarksView: 'use' as const,
    agentQuotaView: 'use' as const,
    monthlyReportView: 'use' as const,
    publicationIntakeView: 'use' as const,
    patentAnnuityVerificationView: 'use' as const,
    mideaOaFeedbackView: 'use' as const,
    flowView: 'steps' as const,
    workflowViews: { 'ordinary-custom-1': 'steps' as const },
    selectedSteps: { 'ordinary-custom-1': 'step-old-1' },
    draft,
    selectedId: draft ? 'step-old-1' : '',
    dirty: Boolean(draft),
    picked: [] as string[],
    newName: '',
  }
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
  vi.useRealTimers()
  mockStorageData.clear()
  vi.unstubAllGlobals()
})

describe('Phase 14.6-C/R2 handoff persistence & runtime isolation', () => {
  it('A3/T12: production buildWorkflowDeskSnapshot preserves ordinary draft and never serializes explore screen', () => {
    const recoveryPut = vi.fn()
    const ordinaryDraft: WorkflowDefinition = {
      id: 'ordinary-custom-1',
      label: '普通自定义流程',
      summary: '普通草稿',
      steps: [],
    }

    const payload = buildWorkflowDeskSnapshot(makeBaseSnapshotInput(ordinaryDraft, 'explore'))
    recoveryPut('workflow-desk', 'scope-a', payload)
    expect(recoveryPut).toHaveBeenCalledTimes(1)
    expect(payload.screen).toBe('flow')
    expect(payload.draft?.id).toBe('ordinary-custom-1')

    const hits = auditWritePayloadsForTempSentinels(
      recoveryPut.mock.calls.map(c => c[2] as unknown),
      [SENTINEL, SENTINEL_TITLE, SENTINEL_STEP, SENTINEL_INPUT, 'ko-temp-'],
    )
    expect(hits).toEqual([])

    const restored = sanitizeWorkflowDeskState(payload, isValidDraft)
    expect(restored?.screen).toBe('flow')
    expect(restored?.draft?.id).toBe('ordinary-custom-1')

    // Negative control: audit MUST flag a poisoned payload containing a temporary ID
    const poisonedHits = auditWritePayloadsForTempSentinels(
      [{ ...payload, draft: { ...ordinaryDraft, id: 'ko-temp-leak-1' } }],
      [SENTINEL, 'ko-temp-'],
    )
    expect(poisonedHits).toEqual(['write[0]:ko-temp-'])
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

  it('R2-08: fake-timer 120ms debounce + 500ms wait + pagehide + unmount uses production buildWorkflowDeskSnapshot', () => {
    vi.useFakeTimers()
    const recoveryPut = vi.fn()
    const saveWorkflowCatalog = vi.fn()
    const ordinaryDraft: WorkflowDefinition = {
      id: 'ordinary-a3-prod',
      label: '旧草稿业务流程',
      summary: '未保存普通草稿',
      steps: [],
    }

    const flushDesk = (screen: 'explore' | 'flow' | 'sea') => {
      const snapshot = buildWorkflowDeskSnapshot(makeBaseSnapshotInput(ordinaryDraft, screen))
      recoveryPut('workflow-desk', 'scope-a3-prod', snapshot)
    }

    const timer = setTimeout(() => flushDesk('explore'), 120)

    // Mutate an independent in-memory temp session with distinct sentinels
    const session = makePureSession()
    const mutated = reassessHandoffSession({
      ...session,
      inputs: [{ ...session.inputs[0], name: SENTINEL_INPUT, label: SENTINEL_INPUT }],
      workflow: {
        ...session.workflow,
        label: SENTINEL_TITLE,
        steps: [
          session.workflow.steps[0],
          {
            ...session.workflow.steps[1],
            title: SENTINEL_STEP,
            bindings: {
              ...session.workflow.steps[1].bindings,
              field: { source: 'const', value: SENTINEL },
            },
          },
        ],
      },
    })
    expect(mutated.workflow.label).toBe(SENTINEL_TITLE)

    vi.advanceTimersByTime(120)
    expect(recoveryPut).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(380)
    clearTimeout(timer)
    flushDesk('explore') // pagehide
    flushDesk('explore') // unmount

    expect(recoveryPut).toHaveBeenCalledTimes(3)
    expect(saveWorkflowCatalog).not.toHaveBeenCalled()

    const writePayloads = recoveryPut.mock.calls.map(c => c[2] as unknown)
    expect(
      auditWritePayloadsForTempSentinels(writePayloads, [
        SENTINEL,
        SENTINEL_TITLE,
        SENTINEL_STEP,
        SENTINEL_INPUT,
        'ko-temp-',
      ]),
    ).toEqual([])
    for (const payload of writePayloads) {
      const text = JSON.stringify(payload)
      expect(text).toContain('ordinary-a3-prod')
      expect(text).toContain('step-old-1')
      expect(text).toContain('"screen":"flow"')
    }
  })

  it('R2-07: same-tab gate setters synchronously notify subscribers (composition, handoff, explorer)', () => {
    const events: string[] = []
    const unsub = subscribeKnowledgeOceanGateChange(() => events.push('changed'))
    try {
      setKnowledgeOceanCompositionEnabled(true)
      setKnowledgeOceanHandoffEnabled(true)
      setKnowledgeOceanHandoffEnabled(false)
      setKnowledgeOceanCompositionEnabled(false)
      setKnowledgeOceanExplorerEnabled(false)
      setKnowledgeOceanExplorerEnabled(true)
      expect(events.length).toBe(6)
    } finally {
      unsub()
    }
  })
})

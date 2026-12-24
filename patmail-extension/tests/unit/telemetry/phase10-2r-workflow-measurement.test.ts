import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { executeWorkflowAction } from '../../../src/workflow/runtime/execution-runtime'
import { workflowLifecycleBus } from '../../../src/workflow/runtime/lifecycle-bus'
import type { WorkflowDomainEvent } from '../../../src/workflow/runtime/lifecycle-events'

describe('Phase 10.2-R completionMode migration & verified outcomes (R206–R207)', () => {
  const events: WorkflowDomainEvent[] = []

  beforeEach(() => {
    events.length = 0
    workflowLifecycleBus.clearForTests()
    workflowLifecycleBus.subscribe({
      onWorkflowEvent(ev) {
        events.push(ev)
      },
    })
  })

  afterEach(() => {
    workflowLifecycleBus.clearForTests()
  })

  it('defaults omitted completionMode to explicit so undefined returns emit unknown, never fake success', async () => {
    const ret = await executeWorkflowAction({
      workflowId: 'monthlyReport',
      action: async () => undefined,
    })
    expect(ret).toBeUndefined()
    const term = events.find(e => e.type === 'workflow.completed')
    expect(term && 'status' in term ? term.status : '').toBe('unknown')
    expect(term && 'attributes' in term ? term.attributes?.reason : '').toBe('unconfirmed_completion')
  })

  it('records distinct detected/verified/skipped/failed outcomes for Hague partial success', async () => {
    await executeWorkflowAction({
      workflowId: 'hague',
      completionMode: 'explicit',
      action: async h => {
        h.recordResult({ outcome: 'detected', count: 10 })
        h.recordResult({ resultStatus: 'verified', count: 5 })
        h.recordResult({ resultStatus: 'skipped', count: 3 })
        h.recordResult({ resultStatus: 'failed', count: 2 })
        h.complete({ status: 'partial_success' })
      },
    })
    const results = events.filter(e => e.type === 'business.item.result')
    expect(results).toHaveLength(4)
    const term = events.find(e => e.type === 'workflow.partially_completed')
    expect(term).toBeDefined()
  })

  it('all production executeWorkflowAction callers declare explicit completionMode', () => {
    const extRoot = resolve(__dirname, '../../..')
    const files = [
      'src/workflow/capabilities/runtime.ts',
      'src/app/pages/AgentQuotaWorkflowPage.vue',
      'src/app/pages/BillingWorkflowPage.vue',
      'src/app/pages/CmbTransferWorkflowPage.vue',
      'src/app/pages/FeeReduceWorkflowPage.vue',
      'src/app/pages/GeelyProposalWorkflowPage.vue',
      'src/app/pages/HaguePage.vue',
      'src/app/pages/JihuaUploadPage.vue',
      'src/app/pages/LawRemarksWorkflowPage.vue',
      'src/app/pages/MideaOaFeedbackWorkflowPage.vue',
      'src/app/pages/MismatchCheckWorkflowPage.vue',
      'src/app/pages/MonthlyReportWorkflowPage.vue',
      'src/app/pages/PctNoticeWorkflowPage.vue',
      'src/app/pages/PublicationIntakeWorkflowPage.vue',
      'src/app/pages/Qihu360ProposalWorkflowPage.vue',
      'src/app/pages/Qihu360TransferWorkflowPage.vue',
      'src/app/pages/TclTransferWorkflowPage.vue',
      'src/app/pages/YunnanGridProposalWorkflowPage.vue',
    ]
    const adaptersSrc = readFileSync(resolve(extRoot, 'src/workflow/runtime/result-adapters.ts'), 'utf8')
    expect(adaptersSrc, 'result-adapters.ts must emit recordResult()').toContain('recordResult(')
    expect(adaptersSrc, 'result-adapters.ts must declare .complete() terminal').toContain('.complete(')
    for (const rel of files) {
      const src = readFileSync(resolve(extRoot, rel), 'utf8')
      expect(src, `${rel} must explicitly specify completionMode`).toContain("completionMode: 'explicit'")
      const usesResultAdapter = src.includes('applyExportResults(') || src.includes('applyDraftResults(')
      expect(
        src.includes('recordResult(') || usesResultAdapter,
        `${rel} must wire honest recordResult() business fact reporting or a typed result adapter`,
      ).toBe(true)
      expect(
        src.includes('.complete(') || usesResultAdapter,
        `${rel} must explicitly declare .complete() terminal or delegate to a typed result adapter`,
      ).toBe(true)
    }
  })
})

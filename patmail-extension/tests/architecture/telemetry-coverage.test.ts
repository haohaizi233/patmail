import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildWorkflowRegistry } from '../../src/workflow/registry/registry'
import { listResolvedTelemetryPlans, listWorkflowTelemetryCoverage } from '../../src/telemetry/adapters/workflow-coverage'

const STANDALONE_WORKFLOW_PAGES: Record<string, string> = {
  hague: 'src/app/pages/HaguePage.vue',
  jihua: 'src/app/pages/JihuaUploadPage.vue',
  billing: 'src/app/pages/BillingWorkflowPage.vue',
  pctNotice: 'src/app/pages/PctNoticeWorkflowPage.vue',
  feeReduce: 'src/app/pages/FeeReduceWorkflowPage.vue',
  mismatchCheck: 'src/app/pages/MismatchCheckWorkflowPage.vue',
  geelyProposal: 'src/app/pages/GeelyProposalWorkflowPage.vue',
  cmbTransfer: 'src/app/pages/CmbTransferWorkflowPage.vue',
  tclTransfer: 'src/app/pages/TclTransferWorkflowPage.vue',
  qihu360Transfer: 'src/app/pages/Qihu360TransferWorkflowPage.vue',
  qihu360Proposal: 'src/app/pages/Qihu360ProposalWorkflowPage.vue',
  yunnanGridProposal: 'src/app/pages/YunnanGridProposalWorkflowPage.vue',
  mideaOaFeedback: 'src/app/pages/MideaOaFeedbackWorkflowPage.vue',
  lawArticleRemarks: 'src/app/pages/LawRemarksWorkflowPage.vue',
  agentQuota: 'src/app/pages/AgentQuotaWorkflowPage.vue',
  monthlyReport: 'src/app/pages/MonthlyReportWorkflowPage.vue',
  publicationIntake: 'src/app/pages/PublicationIntakeWorkflowPage.vue',
}

describe('telemetry workflow coverage gate (Phase 10.1-R unified runtime)', () => {
  it('auto-discovers every registered system workflow with a resolved telemetry plan', () => {
    const registry = buildWorkflowRegistry()
    const coverage = listWorkflowTelemetryCoverage()
    const plans = listResolvedTelemetryPlans()

    expect(coverage.length).toBe(registry.workflows.length)
    expect(plans.length).toBe(registry.workflows.length)

    for (const wf of registry.workflows) {
      const plan = plans.find(p => p.workflowId === wf.metadata.id)
      expect(plan, `missing plan for ${wf.metadata.id}`).toBeDefined()
      expect(plan?.lifecycleEnabled).toBe(true)
      expect(plan?.businessUnit).toBeTruthy()
      expect(plan?.resolutionSource).not.toBe('default')
    }
  })

  it('verifies all standalone workflow pages, WorkflowPage and capability runtime use business-neutral workflow/runtime', () => {
    const root = resolve(__dirname, '../..')
    const missingIntegration: string[] = []
    const forbiddenTelemetryImports: string[] = []

    for (const [workflowId, relPath] of Object.entries(STANDALONE_WORKFLOW_PAGES)) {
      const source = readFileSync(resolve(root, relPath), 'utf8')
      if (source.includes('createWorkflowTelemetrySession')) {
        forbiddenTelemetryImports.push(`${workflowId} (${relPath}) still imports createWorkflowTelemetrySession`)
      }
      if (!source.includes('executeWorkflowAction') || !source.includes(`workflowId: '${workflowId}'`)) {
        missingIntegration.push(`${workflowId} (${relPath}) missing executeWorkflowAction`)
      }
    }

    const runtimeSource = readFileSync(resolve(root, 'src/workflow/capabilities/runtime.ts'), 'utf8')
    expect(runtimeSource).not.toContain('createWorkflowTelemetrySession')
    expect(runtimeSource).toContain('executeWorkflowAction')
    expect(runtimeSource).not.toContain('run-${Date.now()}')

    const workflowPageSource = readFileSync(resolve(root, 'src/app/pages/WorkflowPage.vue'), 'utf8')
    expect(workflowPageSource).not.toContain('createWorkflowTelemetrySession')
    expect(workflowPageSource).toContain('recordWorkflowVisit')

    const bgSource = readFileSync(resolve(root, 'src/background/index.ts'), 'utf8')
    expect(bgSource).toMatch(/bootstrapTelemetryRuntime\(\)|ensureTelemetryLifecycleObserver\(\)/)

    const mainSource = readFileSync(resolve(root, 'src/app/main.ts'), 'utf8')
    expect(mainSource).toMatch(/bootstrapTelemetryRuntime\(\)|ensureTelemetryLifecycleObserver\(\)/)

    expect(forbiddenTelemetryImports).toEqual([])
    expect(missingIntegration).toEqual([])
  })
})

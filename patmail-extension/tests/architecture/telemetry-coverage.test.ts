import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildWorkflowRegistry } from '../../src/workflow/registry/registry'
import { WORKFLOW_TELEMETRY_SPECS, listWorkflowTelemetryCoverage } from '../../src/telemetry/adapters/workflow-coverage'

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

describe('telemetry workflow coverage gate', () => {
  it('ensures every registered system workflow has an explicit telemetry contract and business unit', () => {
    const registry = buildWorkflowRegistry()
    const coverage = listWorkflowTelemetryCoverage()
    expect(coverage.length).toBe(registry.workflows.length)

    const missing = registry.workflows
      .filter(wf => !Object.hasOwn(WORKFLOW_TELEMETRY_SPECS, wf.metadata.id))
      .map(wf => wf.metadata.id)

    expect(missing).toEqual([])
  })

  it('verifies real entry-point integration across all 17 standalone workflow pages, WorkflowPage and capability runtime', () => {
    const root = resolve(__dirname, '../..')
    const missingIntegration: string[] = []
    for (const [workflowId, relPath] of Object.entries(STANDALONE_WORKFLOW_PAGES)) {
      const source = readFileSync(resolve(root, relPath), 'utf8')
      if (!source.includes(`createWorkflowTelemetrySession('${workflowId}')`)) {
        missingIntegration.push(`${workflowId} (${relPath})`)
      }
      if ((!source.includes('.start(') && !source.includes('.beginExecution(')) || !source.includes('.complete(')) {
        missingIntegration.push(`${workflowId} missing start/complete (${relPath})`)
      }
    }
    const runtimeSource = readFileSync(resolve(root, 'src/workflow/capabilities/runtime.ts'), 'utf8')
    expect(runtimeSource).toContain('createWorkflowTelemetrySession(plan.workflowId)')
    expect(runtimeSource).not.toContain('run-${Date.now()}')

    const workflowPageSource = readFileSync(resolve(root, 'src/app/pages/WorkflowPage.vue'), 'utf8')
    expect(workflowPageSource).toContain('.opened()')

    expect(missingIntegration).toEqual([])
  })
})

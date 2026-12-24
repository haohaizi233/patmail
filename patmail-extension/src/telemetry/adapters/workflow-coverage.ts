import { buildWorkflowRegistry } from '../../workflow/registry/registry'
import type { WorkflowTelemetrySpec } from '../contracts/events'

/**
 * Business unit definitions keyed by registered workflow ID.
 * Every system workflow in `buildWorkflowRegistry()` MUST have an entry here
 * (enforced by scripts/quality/telemetry-coverage-check.mjs & architecture tests).
 */
export const WORKFLOW_TELEMETRY_SPECS: Readonly<Record<string, Omit<WorkflowTelemetrySpec, 'workflowId' | 'categoryId' | 'operationType'>>> = {
  'pct-reminder': { businessUnit: 'mail_draft', businessUnitLabel: '已核验提醒邮件', runtimeType: 'bridge' },
  'pct-pengcheng': { businessUnit: 'mail_draft', businessUnitLabel: '已核验专案邮件', runtimeType: 'bridge' },
  'file-manage': { businessUnit: 'mail_draft', businessUnitLabel: '已核验发文邮件', runtimeType: 'bridge' },
  'filing-export': { businessUnit: 'export_row', businessUnitLabel: '已导出递交记录', runtimeType: 'bridge' },
  hague: { businessUnit: 'hague_draft', businessUnitLabel: '已创建海牙草稿', runtimeType: 'standalone' },
  jihua: { businessUnit: 'uploaded_file', businessUnitLabel: '已确认上传文件', runtimeType: 'standalone' },
  billing: { businessUnit: 'billing_record', businessUnitLabel: '已校验请款记录', runtimeType: 'bridge' },
  pctNotice: { businessUnit: 'official_notice', businessUnitLabel: '已同步PCT官文', runtimeType: 'bridge' },
  feeReduce: { businessUnit: 'fee_reduce_case', businessUnitLabel: '已递交费减案件', runtimeType: 'bridge' },
  mismatchCheck: { businessUnit: 'checked_file', businessUnitLabel: '已筛查附件记录', runtimeType: 'bridge' },
  geelyProposal: { businessUnit: 'proposal_case', businessUnitLabel: '已创建或核对提案', runtimeType: 'standalone' },
  cmbTransfer: { businessUnit: 'transfer_notice', businessUnitLabel: '已规划招行官文', runtimeType: 'standalone' },
  tclTransfer: { businessUnit: 'transfer_notice', businessUnitLabel: '已归档TCL官文', runtimeType: 'standalone' },
  qihu360Transfer: { businessUnit: 'transfer_notice', businessUnitLabel: '已提交360官文', runtimeType: 'standalone' },
  qihu360Proposal: { businessUnit: 'proposal_case', businessUnitLabel: '已创建360提案', runtimeType: 'standalone' },
  yunnanGridProposal: { businessUnit: 'proposal_case', businessUnitLabel: '已创建云南电网立案', runtimeType: 'standalone' },
  lawArticleRemarks: { businessUnit: 'remark_record', businessUnitLabel: '已备注处理事项', runtimeType: 'bridge' },
  mideaOaFeedback: { businessUnit: 'feedback_case', businessUnitLabel: '已提交美的OA反馈', runtimeType: 'standalone' },
  agentQuota: { businessUnit: 'report_record', businessUnitLabel: '已统计代理额度记录', runtimeType: 'bridge' },
  monthlyReport: { businessUnit: 'report_file', businessUnitLabel: '已生成大客户月报', runtimeType: 'bridge' },
  publicationIntake: { businessUnit: 'publication_notice', businessUnitLabel: '已识别公开著录', runtimeType: 'standalone' },
}

export function listWorkflowTelemetryCoverage(): WorkflowTelemetrySpec[] {
  const registry = buildWorkflowRegistry()
  return registry.workflows.map(record => {
    const id = record.metadata.id
    const preset = Object.hasOwn(WORKFLOW_TELEMETRY_SPECS, id) ? WORKFLOW_TELEMETRY_SPECS[id] : undefined
    return {
      workflowId: id,
      categoryId: record.metadata.categoryId,
      operationType: record.metadata.operationType,
      businessUnit: preset?.businessUnit ?? 'workflow_item',
      businessUnitLabel: preset?.businessUnitLabel ?? '已处理业务单元',
      runtimeType: preset?.runtimeType ?? 'capability',
    }
  })
}

export function getWorkflowTelemetrySpec(workflowId: string): WorkflowTelemetrySpec {
  const all = listWorkflowTelemetryCoverage()
  return (
    all.find(item => item.workflowId === workflowId) ?? {
      workflowId,
      categoryId: 'uncategorized',
      operationType: 'unknown',
      businessUnit: 'workflow_item',
      businessUnitLabel: '已处理业务单元',
      runtimeType: 'capability',
    }
  )
}

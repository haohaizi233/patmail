import type { WorkflowDefinition } from '../../workflow/catalog'
import type { WorkflowToolTarget } from '../../workflow/registry/presentation-types'
import type { WorkflowDeskState, WorkflowViewTab } from './workflow-desk-state'

export type WorkflowPageScreen = 'sea' | 'ocean' | 'explore' | 'flow' | WorkflowToolTarget

export interface WorkflowDeskSnapshotInput {
  screen: WorkflowPageScreen
  hagueView: WorkflowViewTab
  jihuaView: WorkflowViewTab
  billingView: WorkflowViewTab
  pctNoticeView: WorkflowViewTab
  feeReduceView: WorkflowViewTab
  mismatchCheckView: WorkflowViewTab
  geelyProposalView: WorkflowViewTab
  cmbTransferView: WorkflowViewTab
  tclTransferView: WorkflowViewTab
  qihu360WorkspaceView: WorkflowViewTab
  qihu360WorkspaceMode?: 'proposal' | 'transfer'
  yunnanGridProposalView: WorkflowViewTab
  lawArticleRemarksView: WorkflowViewTab
  agentQuotaView: WorkflowViewTab
  monthlyReportView: WorkflowViewTab
  publicationIntakeView: WorkflowViewTab
  patentAnnuityVerificationView: WorkflowViewTab
  mideaOaFeedbackView: WorkflowViewTab
  flowView: WorkflowViewTab
  workflowViews: Readonly<Record<string, WorkflowViewTab>>
  selectedSteps: Readonly<Record<string, string>>
  draft: WorkflowDefinition | null
  selectedId: string
  dirty: boolean
  picked: readonly string[]
  newName: string
}

/**
 * Pure production desk recovery snapshot builder used directly by WorkflowPage.vue.
 * Never receives or serializes temporary knowledge-ocean handoff session state.
 * Mapping `explore` -> `flow` (when an ordinary draft is open) or `sea` ensures
 * entering Knowledge Ocean or its temporary editor never overwrites an ordinary draft.
 */
export function buildWorkflowDeskSnapshot(
  input: WorkflowDeskSnapshotInput,
): WorkflowDeskState<WorkflowDefinition> {
  const mappedScreen: WorkflowDeskState<WorkflowDefinition>['screen'] =
    input.screen === 'explore' ? (input.draft ? 'flow' : 'sea') : input.screen

  const snapshot: WorkflowDeskState<WorkflowDefinition> = {
    screen: mappedScreen,
    hagueView: input.hagueView === 'guide' ? 'guide' : 'use',
    jihuaView: input.jihuaView === 'guide' ? 'guide' : 'use',
    billingView: input.billingView === 'guide' ? 'guide' : 'use',
    pctNoticeView: input.pctNoticeView === 'guide' ? 'guide' : 'use',
    feeReduceView: input.feeReduceView === 'guide' ? 'guide' : 'use',
    mismatchCheckView: input.mismatchCheckView === 'guide' ? 'guide' : 'use',
    geelyProposalView: input.geelyProposalView === 'guide' ? 'guide' : 'use',
    cmbTransferView: input.cmbTransferView === 'guide' ? 'guide' : 'use',
    tclTransferView: input.tclTransferView === 'guide' ? 'guide' : 'use',
    qihu360WorkspaceView: input.qihu360WorkspaceView === 'guide' ? 'guide' : 'use',
    ...(input.qihu360WorkspaceMode ? { qihu360WorkspaceMode: input.qihu360WorkspaceMode } : {}),
    yunnanGridProposalView: input.yunnanGridProposalView === 'guide' ? 'guide' : 'use',
    lawArticleRemarksView: input.lawArticleRemarksView === 'guide' ? 'guide' : 'use',
    agentQuotaView: input.agentQuotaView === 'guide' ? 'guide' : 'use',
    monthlyReportView: input.monthlyReportView === 'guide' ? 'guide' : 'use',
    publicationIntakeView: input.publicationIntakeView === 'guide' ? 'guide' : 'use',
    patentAnnuityVerificationView: input.patentAnnuityVerificationView === 'guide' ? 'guide' : 'use',
    mideaOaFeedbackView: input.mideaOaFeedbackView === 'guide' ? 'guide' : 'use',
    flowView: input.flowView,
    workflowViews: { ...input.workflowViews },
    selectedSteps: { ...input.selectedSteps },
    draft: input.draft,
    selectedId: input.selectedId,
    dirty: input.dirty,
    picked: [...input.picked],
    newName: input.newName,
  }

  return JSON.parse(JSON.stringify(snapshot)) as WorkflowDeskState<WorkflowDefinition>
}

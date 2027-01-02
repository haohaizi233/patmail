<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue'
import { defineResilientAsyncComponent } from '../utils/async-component'
import Bunny from '../../shell/components/Bunny.vue'
import MailTypeTreeSelect from '../../shell/components/MailTypeTreeSelect.vue'
import PageHead from '../../shell/components/PageHead.vue'
import ThemeSelect from '../../shell/components/ThemeSelect.vue'
import { bg } from '../../shell/assets'
import WorkflowWorkspace from '../components/WorkflowWorkspace.vue'
import WorkflowMailEntry from '../components/WorkflowMailEntry.vue'
import WorkflowCenter from '../components/workflow-center/WorkflowCenter.vue'
import WorkflowCapabilityEditor from '../components/workflow-center/WorkflowCapabilityEditor.vue'
import WorkflowMetadataFields from '../components/workflow-center/WorkflowMetadataFields.vue'
import type { ParameterBinding, ParameterType, WorkflowInputSpec } from '../../workflow/capabilities/types'
import type { FieldCompleteness } from '../../knowledge-ocean/composition/field-evidence'
import {
  isKnowledgeOceanHandoffEnabled,
  subscribeKnowledgeOceanGateChange,
} from '../../knowledge-ocean/explorer-gate'
import { createAuthoritativeGraphPointerProvider } from '../../knowledge-ocean/ocean-graph-pointer-provider'
import { getTrialEvidenceRegistryCounters } from '../workflow-trials/evidence-registry'
import { createIndexedDbReleaseRepository } from '../../workflow/releases/indexed-db'
import { buildQualificationPlan } from '../../workflow/releases/candidate-plan'
import { assessReleaseEligibility } from '../../workflow/releases/eligibility'
import { buildPersistedTrialEvidenceSummary } from '../../workflow/releases/evidence'
import { computeReleaseRequestDigest } from '../../workflow/releases/codec'
import { issueTrustedReleaseCommitPermit } from '../../workflow/releases/commit-permit'
import { computeDesignContentDigest } from '../../workflow/designs/codec'
import { TRIAL_FIXTURE_VERSION, TRIAL_POLICY_VERSION } from '../../workflow/trials/contracts'
import { RELEASE_MATRIX_VERSION } from '../../workflow/releases/contracts'
import { usePersonalDesigns } from '../composables/usePersonalDesigns'
import { useDesignTrials } from '../composables/useDesignTrials'
import { useDesignReleases } from '../composables/useDesignReleases'
import DesignSaveReviewModal from '../components/workflow-designs/DesignSaveReviewModal.vue'
import PersonalDesignsPanel from '../components/workflow-designs/PersonalDesignsPanel.vue'
import DesignVersionHistoryDrawer from '../components/workflow-designs/DesignVersionHistoryDrawer.vue'
import DesignConflictBanner from '../components/workflow-designs/DesignConflictBanner.vue'
import DesignTrialDrawer from '../components/workflow-designs/DesignTrialDrawer.vue'
import DesignReleaseReview from '../components/workflow-designs/DesignReleaseReview.vue'
import DesignReleaseHistory from '../components/workflow-designs/DesignReleaseHistory.vue'
import EnterpriseApprovalDrawer from '../components/workflow-designs/EnterpriseApprovalDrawer.vue'
import { useEnterpriseReleaseControl } from '../enterprise-control/useEnterpriseReleaseControl'
import { createDenyingEnterpriseExecutionAdapter } from '../../workflow/enterprise-control/execution-boundary'
import type { TrialGraphLocateTarget } from '../../workflow/trials/contracts'
import type { ReleaseGraphLocateTarget } from '../../workflow/releases/contracts'
import { subscribeReleaseInvalidation } from '../../workflow/releases/sync-channel'
import { getReleaseEligibilityPolicy } from '../../workflow/releases/policy'
import { createDenyingProductionExecutionAdapter } from '../../workflow/releases/execution-boundary'
import { compileWorkflowDefinition } from '../../workflow/capabilities/compiler'
import { runCompiledWorkflowPlan } from '../../workflow/capabilities/runtime'
import { normalizeWorkflowCatalog } from '../../workflow/catalog'
import { parseTemplateImportJson } from '../../workflow/templates/import-export'

declare const __PATMAIL_ENABLE_E2E_TEST_HOOKS__: boolean | undefined
const RELEASE_E2E_HOOKS_ENABLED =
  typeof __PATMAIL_ENABLE_E2E_TEST_HOOKS__ !== 'undefined'
    ? __PATMAIL_ENABLE_E2E_TEST_HOOKS__ === true
    : Boolean(import.meta.env?.DEV || import.meta.env?.MODE === 'test')
import { isSessionScopeValid, type TrustedDesignScope } from '../../workflow/designs/scope'
import { subscribeDesignInvalidation } from '../../workflow/designs/sync-channel'
import { getAuthoritativeDesignCatalog } from '../../workflow/designs/validation'
import { buildDesignCandidateFromEditorSession } from '../workflow-designs/session-adapter'
import type { DesignContentV1, DesignHead, DesignValidationIssue } from '../../workflow/designs/contracts'
import type { DesignDiffLocateTarget } from '../../workflow/designs/diff'
import {
  reassessHandoffSession,
} from '../workflow-handoff/validate-and-map-handoff'
import type { HandoffProposal } from '../../knowledge-ocean/composition/handoff-proposal'
import { TELEMETRY_SCOPE_EPOCH_STORAGE_KEY } from '../../telemetry/contracts/storage-keys'
import {
  validateAndMapHandoff,
  type HandoffMappedSession,
} from '../workflow-handoff/validate-and-map-handoff'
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
  updateHandoffStepOutputFields,
  updateHandoffStepTitle,
  type HandoffCommandResult,
  type HandoffRemoveStepPreview,
  type HandoffReviewHostContext,
} from '../workflow-handoff/session-commands'
import { buildWorkflowDeskSnapshot } from './workflow-desk-snapshot'
import { getCapability } from '../../workflow/capabilities/registry'
import { oceanModeForScreen } from '../components/workflow-ocean/workflow-ocean-presentation'
import type { WorkflowToolTarget } from '../../workflow/registry/presentation-types'
import type { WorkflowRecord } from '../../workflow/registry/types'
import { buildWorkflowRegistry } from '../../workflow/registry/registry'
import { UNCATEGORIZED, WORKFLOW_CATEGORIES } from '../../workflow/registry/metadata'
import { removeWorkflowReferences } from '../../workflow/preferences/layout'
import {
  buildQuickRolePatch,
  inferRoleFromProfile,
  isPristineWorkspacePreferences,
  type UserOrgProfile,
} from '../../workflow/templates/role-inference'
import { useWorkflowPreferences } from '../composables/useWorkflowPreferences'
import hagueGuide from '../../../docs/workflows/海牙新申请.md?raw'
import jihuaGuide from '../../../docs/workflows/季华实验室-文件导入.md?raw'
import billingGuide from '../../../docs/workflows/请款.md?raw'
import pctNoticeGuide from '../../../docs/workflows/PCT官文下载上传.md?raw'
import feeReduceGuide from '../../../docs/workflows/请求费用减缓.md?raw'
import mismatchCheckGuide from '../../../docs/workflows/货不对板筛查.md?raw'
import geelyProposalGuide from '../../../docs/workflows/吉利新建提案.md?raw'
import cmbTransferGuide from '../../../docs/workflows/招商官文转文.md?raw'
import tclTransferGuide from '../../../docs/workflows/TCL官文上传IPMS.md?raw'
import qihu360TransferGuide from '../../../docs/workflows/360转文自动化.md?raw'
import qihu360ProposalGuide from '../../../docs/workflows/360立案.md?raw'
const qihu360WorkspaceGuide = `${qihu360ProposalGuide.trim()}\n\n---\n\n${qihu360TransferGuide.trim()}`
import yunnanGridProposalGuide from '../../../docs/workflows/云南电网立案.md?raw'
import lawArticleRemarksGuide from '../../../docs/workflows/引用法条自动备注.md?raw'
import agentQuotaGuide from '../../../docs/workflows/代理人数据统计.md?raw'
import monthlyReportGuide from '../../../docs/workflows/大客户月度报表.md?raw'
import publicationIntakeGuide from '../../../docs/workflows/收文公布.md?raw'
import patentAnnuityGuide from '../../../docs/workflows/专利年费智能核查.md?raw'
import mideaOaFeedbackGuide from '../../../docs/workflows/美的OA复审补正反馈.md?raw'
import pctGuide from '../../../docs/workflows/PCT提醒.md?raw'
import pengchengGuide from '../../../docs/workflows/PCT鹏城专案.md?raw'
import fileManageGuide from '../../../docs/workflows/文件管理.md?raw'
import filingExportGuide from '../../../docs/workflows/递交管理-已完成导出.md?raw'
import {
  cloneCatalog,
  cloneWorkflow,
  defaultWorkflowCatalog,
  duplicateWorkflow,
  FILE_MANAGE_ID,
  FILING_EXPORT_ID,
  isBuiltinStep,
  isExtraParam,
  isRunnableWorkflow,
  isSystemWorkflow,
  nextExtraId,
  paramWarning,
  pctRuntimeFrom,
  workflowFromSkills,
  workflowMetadataList,
  type WorkflowCatalog,
  type WorkflowDefinition,
  type WorkflowParam,
  type WorkflowStep
} from '../../workflow/catalog'
import { loadWorkflowCatalog, saveWorkflowCatalog, watchWorkflowCatalog } from '../../workflow/catalog-store'
import {
  isStyleLabelParam,
  mailStyleChoiceOptions,
  mailTypeTreeOptions,
  procTreeOptions,
  selectedStyleValue,
  senderChoiceOptions,
  styleLabelFor,
  styleValueParamId,
  type ChoiceOption
} from '../../workflow/choices'
import { matchPctMailTypes } from '../../customer/mail-flow'
import { fetchMailSenders } from '../../customer/mailset-load'
import type { MailSender } from '../../customer/mailset'
import type { MailSignatureItem } from '../../mail/easy/signature-read'
import { fetchMailboxSignature } from '../../mail/signature-load'
import { defaultSignatureChoice, signatureChoices } from '../../mail/signature-catalog'
import type { MessageBridge } from '../../shared/message'
import type { TreeOption } from '../../query/option-tree'
import { workflowPreview } from '../../workflow/preview-chart'
import { SKILLS, skillTint, stepCaption } from '../../workflow/skills'
import { useWorkspace } from '../composables/useWorkspace'
import { useWorkflowChoices } from '../composables/useWorkflowChoices'
import { useQuerySurfaces } from '../composables/useQuerySurfaces'
import { confirmDialog } from '../dialog'
import { createRecoveryClient } from '../../recovery/client'
import { systemScope } from '../../recovery/wal-ledger'
import { useWorkflowViewMemory } from '../composables/useWorkflowViewMemory'
import { resolveWorkflowView, sanitizeWorkflowDeskState, type WorkflowViewTab } from './workflow-desk-state'
import { recordWorkflowVisit } from '../../workflow/runtime/execution-runtime'

const JihuaUploadPage = defineResilientAsyncComponent(() => import('./JihuaUploadPage.vue').then(module => module.default))
const HaguePage = defineResilientAsyncComponent(() => import('./HaguePage.vue').then(module => module.default))
const BillingWorkflowPage = defineResilientAsyncComponent(() => import('./BillingWorkflowPage.vue').then(module => module.default))
const PctNoticeWorkflowPage = defineResilientAsyncComponent(() => import('./PctNoticeWorkflowPage.vue').then(module => module.default))
const FeeReduceWorkflowPage = defineResilientAsyncComponent(() => import('./FeeReduceWorkflowPage.vue').then(module => module.default))
const MismatchCheckWorkflowPage = defineResilientAsyncComponent(() => import('./MismatchCheckWorkflowPage.vue').then(module => module.default))
const GeelyProposalWorkflowPage = defineResilientAsyncComponent(() => import('./GeelyProposalWorkflowPage.vue').then(module => module.default))
const CmbTransferWorkflowPage = defineResilientAsyncComponent(() => import('./CmbTransferWorkflowPage.vue').then(module => module.default))
const TclTransferWorkflowPage = defineResilientAsyncComponent(() => import('./TclTransferWorkflowPage.vue').then(module => module.default))
const Qihu360WorkspacePage = defineResilientAsyncComponent(() => import('./Qihu360WorkspacePage.vue').then(module => module.default))
import type { Qihu360WorkspaceMode } from './Qihu360WorkspacePage.vue'
const YunnanGridProposalWorkflowPage = defineResilientAsyncComponent(() => import('./YunnanGridProposalWorkflowPage.vue').then(module => module.default))
const LawRemarksWorkflowPage = defineResilientAsyncComponent(() => import('./LawRemarksWorkflowPage.vue'))
const AgentQuotaWorkflowPage = defineResilientAsyncComponent(() => import('./AgentQuotaWorkflowPage.vue'))
const MonthlyReportWorkflowPage = defineResilientAsyncComponent(() => import('./MonthlyReportWorkflowPage.vue'))
const PublicationIntakeWorkflowPage = defineResilientAsyncComponent(() => import('./PublicationIntakeWorkflowPage.vue'))
const PatentAnnuityWorkflowPage = defineResilientAsyncComponent(() => import('./PatentAnnuityWorkflowPage.vue'))
const MideaOaFeedbackWorkflowPage = defineResilientAsyncComponent(() => import('./MideaOaFeedbackWorkflowPage.vue').then(module => module.default))
const KnowledgeOceanExplorer = defineResilientAsyncComponent(() => import('../components/knowledge-ocean/KnowledgeOceanExplorer.vue').then(module => module.default))

type Screen = 'sea' | 'ocean' | 'explore' | 'flow' | WorkflowToolTarget

const FLOW_GUIDES: Record<string, string> = {
  'pct-reminder': pctGuide,
  'pct-pengcheng': pengchengGuide,
  [FILE_MANAGE_ID]: fileManageGuide,
  [FILING_EXPORT_ID]: filingExportGuide,
}

const TOOL_DEFAULT_VIEWS: Record<WorkflowToolTarget, 'guide' | 'use'> = {
  hague: 'use',
  jihua: 'guide',
  billing: 'use',
  pctNotice: 'use',
  feeReduce: 'use',
  mismatchCheck: 'use',
  geelyProposal: 'use',
  cmbTransfer: 'use',
  tclTransfer: 'use',
  qihu360Workspace: 'use',
  yunnanGridProposal: 'use',
  mideaOaFeedback: 'use',
  lawArticleRemarks: 'use',
  agentQuota: 'use',
  monthlyReport: 'use',
  publicationIntake: 'use',
  patentAnnuityVerification: 'use',
}

const {
  rememberedViews,
  rememberedSteps,
  rememberView,
  rememberStep,
  forgetWorkflow,
  resolveView,
  resolveStep,
  mergeFromDesk,
  saveCatalogScroll,
  restoreCatalogScroll,
} = useWorkflowViewMemory()

const screen = ref<Screen>('sea')
const activeRoute = inject<Ref<string>>('activeRoute', ref('/workflow'))

// Phase 14.6-R2 strictly in-memory isolated temporary handoff editor state.
// NEVER stored in draft, selectedId, dirty, deskState(), recovery, localStorage, or catalog.
const handoffSession = ref<HandoffMappedSession | null>(null)
const handoffSelectedStepId = ref('')
const handoffDirty = ref(false)
const handoffBusy = ref(false)
const handoffSubmitError = ref('')
const handoffExitConfirmOpen = ref(false)
const handoffPendingRemove = ref<{ stepId: string; preview: HandoffRemoveStepPreview } | null>(null)
const handoffNotice = ref('')
const handoffAuthority = createHandoffReviewAuthority()
const activeHandoffTicketId = ref('')
let handoffScopeEpoch = 0
let handoffStorageChangeListener: ((changes: Record<string, unknown>, area: string) => void) | null = null
let unsubscribeHandoffGateChange: (() => void) | null = null
const handoffKeepEditingBtn = ref<HTMLButtonElement | null>(null)

const handoffSelectedStep = computed(() =>
  handoffSession.value?.workflow.steps.find(s => s.id === handoffSelectedStepId.value) ?? null,
)
const handoffSelectedBrokenBindings = computed(() =>
  handoffSession.value && handoffSelectedStepId.value
    ? (handoffSession.value.brokenBindingsByStepId[handoffSelectedStepId.value] ?? {})
    : {},
)
const handoffAllDiagnostics = computed(() => {
  if (!handoffSession.value) return []
  return [...handoffSession.value.blockingItems, ...handoffSession.value.reviewItems]
})

function clearHandoffSessionImmediate(reason?: string): void {
  handoffScopeEpoch += 1
  handoffAuthority.invalidateAll()
  activeHandoffTicketId.value = ''
  handoffSession.value = null
  handoffSelectedStepId.value = ''
  handoffDirty.value = false
  handoffBusy.value = false
  handoffExitConfirmOpen.value = false
  handoffPendingRemove.value = null
  handoffNotice.value = ''
  handoffSubmitError.value = reason ?? ''
}

function onHandoffReviewContextChange(ctx: Omit<HandoffReviewHostContext, 'hostEpoch'> & { active: boolean } | null): void {
  if (!ctx || !ctx.active) {
    handoffAuthority.invalidateAll()
    activeHandoffTicketId.value = ''
    return
  }
  activeHandoffTicketId.value = handoffAuthority.registerReview({
    scopeToken: ctx.scopeToken,
    sourceRevision: ctx.sourceRevision,
    graphContentId: ctx.graphContentId,
    catalogSignature: ctx.catalogSignature,
    rulesVersion: ctx.rulesVersion,
    contentDigest: ctx.contentDigest,
    hostEpoch: handoffScopeEpoch,
  })
}

function handleHandoffRequest(payload: {
  proposal: HandoffProposal
  humanConfirmed: boolean
}): void {
  if (handoffBusy.value) return
  if (handoffSession.value) {
    // Never allow a duplicate or late submit to overwrite an already-open temporary session
    return
  }
  if (!isKnowledgeOceanHandoffEnabled()) {
    clearHandoffSessionImmediate('交接开关已关闭，无法打开临时编辑草稿。')
    return
  }
  const ticketId = activeHandoffTicketId.value
  const ticketCheck = handoffAuthority.verifyTicket(ticketId, handoffScopeEpoch)
  if (!ticketCheck.ok) {
    handoffSubmitError.value = ticketCheck.reason
    return
  }
  const live = ticketCheck.context
  const requestEpoch = handoffScopeEpoch
  handoffBusy.value = true
  handoffSubmitError.value = ''
  try {
    const res = validateAndMapHandoff(payload.proposal, {
      expectedScopeToken: live.scopeToken,
      expectedGraphContentId: live.graphContentId,
      expectedSourceRevision: live.sourceRevision,
      expectedCatalogSignature: live.catalogSignature,
      expectedRulesVersion: live.rulesVersion,
      expectedContentDigest: live.contentDigest,
      existingWorkflowIds: new Set(catalog.value.workflows.map(w => w.id)),
      requireHumanConfirmed: true,
      humanConfirmed: payload.humanConfirmed,
    })
    if (requestEpoch !== handoffScopeEpoch || !isKnowledgeOceanHandoffEnabled()) {
      return
    }
    if (!res.ok) {
      handoffSubmitError.value = res.message
      return
    }
    handoffAuthority.consumeTicket(ticketId)
    activeHandoffTicketId.value = ''
    handoffSession.value = res.session
    handoffSelectedStepId.value = res.session.initialSelectedEditorStepId || res.session.workflow.steps[0]?.id || ''
    handoffDirty.value = false
    handoffExitConfirmOpen.value = false
    handoffPendingRemove.value = null
    handoffNotice.value = ''
  } finally {
    handoffBusy.value = false
  }
}

function applyHandoffCommandResult(res: HandoffCommandResult): boolean {
  if (!res.ok) {
    handoffNotice.value = res.message
    return false
  }
  if (!res.changed) {
    handoffNotice.value = res.notice ?? ''
    return false
  }
  handoffSession.value = res.session
  if (res.selectedStepId !== undefined) {
    handoffSelectedStepId.value = res.selectedStepId
  }
  handoffDirty.value = true
  handoffNotice.value = res.notice ?? ''
  return true
}

function onHandoffUpdateDraftTitle(nextLabel: string): void {
  const s = handoffSession.value
  if (!s) return
  applyHandoffCommandResult(updateHandoffDraftTitle(s, nextLabel))
}

function onHandoffUpdateStepTitle(stepId: string, nextTitle: string): void {
  const s = handoffSession.value
  if (!s) return
  applyHandoffCommandResult(updateHandoffStepTitle(s, stepId, nextTitle))
}

function requestCloseHandoffEditor(): void {
  if (!handoffSession.value) return
  if (handoffDirty.value) {
    handoffExitConfirmOpen.value = true
    void nextTick(() => {
      handoffKeepEditingBtn.value?.focus()
    })
    return
  }
  handoffSession.value = null
  handoffSelectedStepId.value = ''
  handoffPendingRemove.value = null
  handoffNotice.value = ''
  handoffSubmitError.value = ''
}

function confirmDiscardHandoffEditor(): void {
  handoffExitConfirmOpen.value = false
  handoffPendingRemove.value = null
  handoffDirty.value = false
  handoffSession.value = null
  handoffSelectedStepId.value = ''
  handoffNotice.value = ''
  handoffSubmitError.value = ''
}

function onHandoffUpdateBindings(stepId: string, bindings: Record<string, ParameterBinding>): void {
  const s = handoffSession.value
  if (!s) return
  applyHandoffCommandResult(updateHandoffStepBindings(s, stepId, bindings))
}

function onHandoffBindParam(stepId: string, parameterKey: string, binding: ParameterBinding): void {
  const s = handoffSession.value
  if (!s) return
  applyHandoffCommandResult(bindHandoffStepParameter(s, stepId, parameterKey, binding))
}

function onHandoffUpdateStepOutputFields(stepId: string, outputKey: string, fields: string[]): void {
  const s = handoffSession.value
  if (!s) return
  applyHandoffCommandResult(updateHandoffStepOutputFields(s, stepId, outputKey, fields))
}

function onHandoffUpdateInputs(inputs: WorkflowInputSpec[]): void {
  const s = handoffSession.value
  if (!s) return
  applyHandoffCommandResult(syncHandoffInputs(s, inputs))
}

function onHandoffAddInput(): void {
  const s = handoffSession.value
  if (!s) return
  applyHandoffCommandResult(addHandoffInput(s))
}

function onHandoffRenameInput(oldName: string, newName: string): void {
  const s = handoffSession.value
  if (!s) return
  applyHandoffCommandResult(renameHandoffInputCommand(s, oldName, newName))
}

function onHandoffUpdateInputLabel(name: string, label: string): void {
  const s = handoffSession.value
  if (!s) return
  applyHandoffCommandResult(updateHandoffInputLabel(s, name, label))
}

function onHandoffUpdateInputType(name: string, type: ParameterType): void {
  const s = handoffSession.value
  if (!s) return
  applyHandoffCommandResult(updateHandoffInputType(s, name, type))
}

function onHandoffUpdateInputRequired(name: string, required: boolean): void {
  const s = handoffSession.value
  if (!s) return
  applyHandoffCommandResult(updateHandoffInputRequired(s, name, required))
}

function onHandoffUpdateInputFields(name: string, fields: string[], completeness?: FieldCompleteness): void {
  const s = handoffSession.value
  if (!s) return
  applyHandoffCommandResult(updateHandoffInputFields(s, name, fields, completeness))
}

function onHandoffAddStep(capabilityId: string): void {
  const s = handoffSession.value
  if (!s) return
  applyHandoffCommandResult(addHandoffStep(s, capabilityId))
}

function onHandoffMoveStep(stepId: string, delta: -1 | 1): void {
  const s = handoffSession.value
  if (!s) return
  const idx = s.workflow.steps.findIndex(st => st.id === stepId)
  if (idx < 0) return
  applyHandoffCommandResult(moveHandoffStepCommand(s, stepId, idx + delta))
}

function requestHandoffRemoveStep(stepId: string): void {
  const s = handoffSession.value
  if (!s) return
  const preview = previewRemoveHandoffStep(s, stepId)
  if (!preview) return
  if (preview.affectedConsumers.length > 0) {
    handoffPendingRemove.value = { stepId, preview }
    return
  }
  applyHandoffCommandResult(removeHandoffStep(s, stepId))
}

function confirmHandoffRemoveStep(stepId: string): void {
  const s = handoffSession.value
  handoffPendingRemove.value = null
  if (!s) return
  applyHandoffCommandResult(removeHandoffStep(s, stepId))
}

function cancelHandoffRemoveStep(): void {
  handoffPendingRemove.value = null
}

function onHandoffLocateDiagnostic(payload: { stepId: string; parameterKey?: string }): void {
  handoffSelectedStepId.value = payload.stepId
  void nextTick(() => {
    if (!payload.parameterKey) return
    const target = document.querySelector(`[data-handoff-param-key="${payload.stepId}:${payload.parameterKey}"]`) as HTMLElement | null
    target?.scrollIntoView?.({ block: 'center', behavior: 'smooth' })
  })
}

function onWindowKeyDownForHandoff(ev: KeyboardEvent): void {
  if (ev.key === 'Escape') {
    if (handoffSession.value) {
      if (handoffPendingRemove.value) {
        ev.preventDefault()
        handoffPendingRemove.value = null
        return
      }
      if (handoffExitConfirmOpen.value) {
        ev.preventDefault()
        handoffExitConfirmOpen.value = false
        return
      }
    }
    if (personalDesigns.designSession.value) {
      if (designPendingRemove.value) {
        ev.preventDefault()
        designPendingRemove.value = null
        return
      }
      if (pendingDesignNav.value) {
        ev.preventDefault()
        cancelPendingDesignNav()
        return
      }
      if (personalDesigns.designExitConfirmOpen.value) {
        ev.preventDefault()
        personalDesigns.designExitConfirmOpen.value = false
      }
    }
  }
}

function onWindowStorageForHandoff(ev: StorageEvent): void {
  if (!handoffSession.value) return
  if (ev.key && !ev.key.includes('knowledgeOcean')) return
  if (!isKnowledgeOceanHandoffEnabled()) {
    clearHandoffSessionImmediate('')
  }
}
const hagueView = ref<WorkflowViewTab>('use')
const jihuaView = ref<WorkflowViewTab>('guide')
const billingView = ref<WorkflowViewTab>('use')
const pctNoticeView = ref<WorkflowViewTab>('use')
const feeReduceView = ref<WorkflowViewTab>('use')
const mismatchCheckView = ref<WorkflowViewTab>('use')
const geelyProposalView = ref<WorkflowViewTab>('use')
const cmbTransferView = ref<WorkflowViewTab>('use')
const tclTransferView = ref<WorkflowViewTab>('use')
const qihu360WorkspaceView = ref<WorkflowViewTab>('use')
const qihu360WorkspaceMode = ref<Qihu360WorkspaceMode | undefined>(undefined)
const yunnanGridProposalView = ref<WorkflowViewTab>('use')
const lawArticleRemarksView = ref<WorkflowViewTab>('use')
const agentQuotaView = ref<WorkflowViewTab>('use')
const monthlyReportView = ref<WorkflowViewTab>('use')
const publicationIntakeView = ref<WorkflowViewTab>('use')
const patentAnnuityVerificationView = ref<WorkflowViewTab>('use')
const mideaOaFeedbackView = ref<WorkflowViewTab>('use')
const toolViews = {
  hague: hagueView, jihua: jihuaView, billing: billingView, pctNotice: pctNoticeView,
  feeReduce: feeReduceView, mismatchCheck: mismatchCheckView, geelyProposal: geelyProposalView,
  cmbTransfer: cmbTransferView, tclTransfer: tclTransferView, qihu360Workspace: qihu360WorkspaceView, yunnanGridProposal: yunnanGridProposalView, mideaOaFeedback: mideaOaFeedbackView,
  lawArticleRemarks: lawArticleRemarksView, agentQuota: agentQuotaView, monthlyReport: monthlyReportView,
  publicationIntake: publicationIntakeView,
  patentAnnuityVerification: patentAnnuityVerificationView
} satisfies Record<WorkflowToolTarget, typeof hagueView>
const flowView = ref<WorkflowViewTab>('steps')
const hagueMounted = ref(false)
const jihuaMounted = ref(false)
const billingMounted = ref(false)
const pctNoticeMounted = ref(false)
const feeReduceMounted = ref(false)
const mismatchCheckMounted = ref(false)
const geelyProposalMounted = ref(false)
const cmbTransferMounted = ref(false)
const tclTransferMounted = ref(false)
const qihu360WorkspaceMounted = ref(false)
const yunnanGridProposalMounted = ref(false)
const lawArticleRemarksMounted = ref(false)
const agentQuotaMounted = ref(false)
const monthlyReportMounted = ref(false)
const publicationIntakeMounted = ref(false)
const patentAnnuityVerificationMounted = ref(false)
const mideaOaFeedbackMounted = ref(false)
watch(screen, next => {
  if (next === 'hague') hagueMounted.value = true
  if (next === 'jihua') jihuaMounted.value = true
  if (next === 'billing') billingMounted.value = true
  if (next === 'pctNotice') pctNoticeMounted.value = true
  if (next === 'feeReduce') feeReduceMounted.value = true
  if (next === 'mismatchCheck') mismatchCheckMounted.value = true
  if (next === 'geelyProposal') geelyProposalMounted.value = true
  if (next === 'cmbTransfer') cmbTransferMounted.value = true
  if (next === 'tclTransfer') tclTransferMounted.value = true
  if (next === 'qihu360Workspace') qihu360WorkspaceMounted.value = true
  if (next === 'yunnanGridProposal') yunnanGridProposalMounted.value = true
  if (next === 'lawArticleRemarks') lawArticleRemarksMounted.value = true
  if (next === 'agentQuota') agentQuotaMounted.value = true
  if (next === 'monthlyReport') monthlyReportMounted.value = true
  if (next === 'publicationIntake') publicationIntakeMounted.value = true
  if (next === 'patentAnnuityVerification') patentAnnuityVerificationMounted.value = true
  if (next === 'mideaOaFeedback') mideaOaFeedbackMounted.value = true
}, { immediate: true })
let pendingSeaScrollRaf: number | null = null
let catalogScrollerEl: HTMLElement | null = null
function onCatalogScroll(): void {
  if (screen.value === 'sea') saveCatalogScroll()
}
function cancelPendingSeaScrollRestore(): void {
  if (pendingSeaScrollRaf !== null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(pendingSeaScrollRaf)
  }
  pendingSeaScrollRaf = null
}
function scheduleCatalogScrollRestore(): void {
  cancelPendingSeaScrollRestore()
  void nextTick(() => {
    if (screen.value !== 'sea') return
    restoreCatalogScroll()
    if (typeof requestAnimationFrame === 'function') {
      pendingSeaScrollRaf = requestAnimationFrame(() => {
        pendingSeaScrollRaf = null
        if (screen.value === 'sea') restoreCatalogScroll()
      })
    }
  })
}
watch(screen, (next, prev) => {
  if (prev === 'sea' && next !== 'sea') {
    saveCatalogScroll()
    return
  }
  if (next === 'sea' && prev && prev !== 'sea') {
    scheduleCatalogScrollRestore()
  }
}, { flush: 'sync' })
const mainScreenHidden = computed(() => screen.value !== 'sea' && screen.value !== 'ocean' && screen.value !== 'flow')
const deskRestored = ref(false)
const oceanMode = computed(() => deskRestored.value ? oceanModeForScreen(screen.value) : 'workbench')
const oceanVisible = computed(() => deskRestored.value && oceanMode.value !== 'workbench')
const catalog = ref<WorkflowCatalog>(defaultWorkflowCatalog())
const registry = computed(() => buildWorkflowRegistry(catalog.value.workflows))
const draft = ref<WorkflowDefinition | null>(null)
const selectedId = ref('')
const dirty = ref(false)
const saving = ref(false)
const notice = ref('')
const oceanNotice = ref('')
const newName = ref('')
const newCategory = ref(UNCATEGORIZED)
const newCustomers = ref('')
const newAliases = ref('')
const metadataCategory = computed({
  get: () => draft.value?.workspace?.categoryId || UNCATEGORIZED,
  set: categoryId => updateDraftMetadata({ categoryId })
})
// Keep text input intact while the user types delimiters.
const metadataCustomers = ref('')
const metadataAliases = ref('')
function updateDraftMetadata(patch: Partial<NonNullable<WorkflowDefinition['workspace']>>): void {
  if (!draft.value || isSystemWorkflow(draft.value)) return
  draft.value.workspace = { categoryId: UNCATEGORIZED, customerNames: [], aliases: [], ...draft.value.workspace, ...patch }
}

const picked = ref<string[]>([])
const creating = ref(false)
const bridge = inject<MessageBridge | undefined>('bridge', undefined)
const workspace = useWorkspace()
const workspaceCustomers = computed(() => workspace.customers?.value ?? [])
const workspaceOperatorId = computed(() => workspace.connection.value.operatorId ?? '')
const workspaceReady = computed(() => workspace.connection.value.sessionStatus === 'authenticated')
const graphPointer = createAuthoritativeGraphPointerProvider({
  allowE2eOverride: RELEASE_E2E_HOOKS_ENABLED,
})

const personalDesigns = usePersonalDesigns({
  connection: workspace.connection,
  accountEpoch: workspace.accountEpoch,
  activeRoute,
})
const designTrials = useDesignTrials({
  trustedScope: personalDesigns.trustedScope,
  scopeEpoch: personalDesigns.scopeEpoch,
  telemetryEpoch: personalDesigns.telemetryEpoch,
  activeRoute,
  repo: personalDesigns.repository,
  currentGraphContentId: graphPointer.graphContentId,
  refreshLiveGraphContentId: graphPointer.refresh,
})
let e2ePolicyVersionOverride: string | null = null
const designReleases = useDesignReleases({
  trustedScope: personalDesigns.trustedScope,
  scopeEpoch: personalDesigns.scopeEpoch,
  telemetryEpoch: personalDesigns.telemetryEpoch,
  activeRoute,
  designRepo: personalDesigns.repository,
  currentGraphContentId: graphPointer.graphContentId,
  refreshLiveGraphContentId: graphPointer.refresh,
  getPolicy: () =>
    e2ePolicyVersionOverride
      ? getReleaseEligibilityPolicy({ policyVersion: e2ePolicyVersionOverride })
      : getReleaseEligibilityPolicy(),
})
const enterpriseControl = useEnterpriseReleaseControl({
  trustedScope: personalDesigns.trustedScope,
  scopeEpoch: personalDesigns.scopeEpoch,
  telemetryEpoch: personalDesigns.telemetryEpoch,
  activeRoute,
})
async function onOpenEnterpriseApprovalFromHistory(head: import('../../workflow/releases/contracts').ReleaseHead): Promise<void> {
  designReleases.closeHistory()
  const scope = personalDesigns.trustedScope.value
  let designVer: import('../../workflow/designs/contracts').DesignVersion | null = null
  if (scope) {
    const loaded = await personalDesigns.repository.readVersion(scope, head.designId, head.designVersion)
    if (loaded.ok) designVer = loaded.data
  }
  enterpriseControl.openDrawerForRelease(head, designVer)
  void enterpriseControl.refreshStatus()
}
if (RELEASE_E2E_HOOKS_ENABLED && typeof window !== 'undefined') {
  ;(window as unknown as Record<string, unknown>).__patmailReleaseBoundaryProbe = {
    configureEnterpriseControlForE2e(cfg: { baseUrl: string; clientToken: string | null; departmentId?: string }) {
      enterpriseControl.configureSession(cfg)
    },
    getEnterpriseArtifactPreview() {
      return enterpriseControl.artifactPreview.value
    },
    async testEnterpriseBoundaryDefenses() {
      const adapter = createDenyingEnterpriseExecutionAdapter()
      const r1 = await adapter.execute({ id: 'ers_e2e_01', kind: 'ocean-enterprise-submission', executionAllowed: true })
      const r2 = await adapter.execute({ id: 'eau_e2e_01', kind: 'ocean-execution-authorization', purpose: 'ocean.authorization.production-execution.v1' })
      const r3 = await adapter.execute({ id: 'ear_e2e_01', kind: 'ocean-authorization-receipt', purpose: 'ocean.authorization.synthetic-redemption.v1' })
      return {
        allDenied: !r1.ok && !r2.ok && !r3.ok,
        executorInvocations: adapter.getStats().executorInvocations,
        productionExecutionEnabled: enterpriseControl.productionExecutionEnabled.value,
      }
    },
    setPolicyVersionOverride(version: string | null) {
      e2ePolicyVersionOverride = version
      const ids = personalDesigns.listItems.value.map(i => i.designId)
      if (ids.length > 0) void designReleases.refreshSummaries(ids)
    },
    setGraphContentIdOverride(contentId: string | null) {
      graphPointer.setOverrideForE2e?.(contentId)
    },
    getEvidenceRegistryCounters() {
      return getTrialEvidenceRegistryCounters()
    },
    inspectFixtureAndExcelReleaseBlocking() {
      const scope = personalDesigns.trustedScope.value
      if (!scope) throw new Error('trustedScope missing')
      const cat = getAuthoritativeDesignCatalog()
      const policy = getReleaseEligibilityPolicy()
      const graphId = graphPointer.graphContentId.value
      const blockedContent: DesignContentV1 = {
        title: 'E2E夹具与导出阻断链',
        inputs: [],
        steps: [
          {
            stepId: 'step-q',
            title: '查询',
            capabilityId: 'easy.query-records',
            capabilityVersion: 1,
            bindings: {},
          },
          {
            stepId: 'step-x',
            title: '导出',
            capabilityId: 'excel.export-sheet',
            capabilityVersion: 1,
            bindings: {
              records: { source: 'step' as const, stepId: 'step-q', path: 'records' },
              filename: { source: 'const' as const, value: 'preview.xlsx' },
              sheetName: { source: 'const' as const, value: '导出清单' },
            },
          },
        ],
      }
      const digest = computeDesignContentDigest(blockedContent)
      const head = {
        schemaVersion: 1 as const,
        kind: 'ocean-design' as const,
        scopeKey: scope.scopeKey,
        designId: 'kd_e2e_blocked_fx',
        title: blockedContent.title,
        description: '',
        lifecycle: 'active' as const,
        headVersion: 1,
        revision: 1,
        contentDigest: digest,
        stepCount: 2,
        inputCount: 0,
        capabilityIds: ['easy.query-records', 'excel.export-sheet'],
        compatibilityStatus: 'compatible' as const,
        createdAt: '2027-01-02T12:00:00.000Z',
        updatedAt: '2027-01-02T12:00:00.000Z',
      }
      const version = {
        schemaVersion: 1 as const,
        scopeKey: scope.scopeKey,
        designId: head.designId,
        version: 1,
        parentVersion: null,
        intent: 'create' as const,
        createdAt: head.createdAt,
        contentDigest: digest,
        content: blockedContent,
        source: { graphContentId: graphId, catalogSignature: cat.registrySignature, rulesVersion: cat.rulesVersion },
      }
      const planRes = buildQualificationPlan({
        content: blockedContent,
        catalogSignature: cat.registrySignature,
        rulesVersion: cat.rulesVersion,
        graphContentId: graphId,
        policy,
      })
      if (!planRes.ok || !planRes.plan) throw new Error('blocked fixture/excel plan build failed')
      const verifiedEvidence = {
        scopeKey: scope.scopeKey,
        runId: 'kt_e2e_blocked_fx',
        completedAt: '2027-01-02T12:01:00.000Z',
        trialPolicyVersion: TRIAL_POLICY_VERSION,
        fixtureVersion: TRIAL_FIXTURE_VERSION,
        matrixVersion: RELEASE_MATRIX_VERSION,
        designId: head.designId,
        designVersion: 1,
        designRevision: 1,
        designContentDigest: digest,
        planDigest: planRes.plan.planDigest,
        graphContentId: graphId,
        catalogSignature: cat.registrySignature,
        rulesVersion: cat.rulesVersion,
        terminalStatus: 'succeeded' as const,
        manualConfirmedStepIds: [] as string[],
        stepCapabilities: [
          { stepId: 'step-q', capabilityId: 'easy.query-records', capabilityVersion: 1, mode: 'fixture' as const, status: 'succeeded' as const },
          { stepId: 'step-x', capabilityId: 'excel.export-sheet', capabilityVersion: 1, mode: 'artifact-preview' as const, status: 'succeeded' as const },
        ],
      }
      const withoutEvidence = assessReleaseEligibility({
        head,
        version,
        catalogSignature: cat.registrySignature,
        rulesVersion: cat.rulesVersion,
        graphContentId: graphId,
        policy,
        verifiedEvidence: null,
      })
      const withEvidence = assessReleaseEligibility({
        head,
        version,
        catalogSignature: cat.registrySignature,
        rulesVersion: cat.rulesVersion,
        graphContentId: graphId,
        policy,
        verifiedEvidence,
      })
      return {
        status: withEvidence.status,
        canConfirm: withEvidence.canConfirm,
        blockingCodes: withEvidence.blockingItems.map(i => i.code),
        withoutEvidence: {
          status: withoutEvidence.status,
          canConfirm: withoutEvidence.canConfirm,
          blockingCodes: withoutEvidence.blockingItems.map(i => i.code),
        },
      }
    },
    async runBrowser500HeadBench() {
      const scope = personalDesigns.trustedScope.value
      if (!scope) throw new Error('trustedScope missing for 500-head benchmark')
      const tempDbName = `patmail-ocean-releases-e2e-bench-${Date.now()}`
      const repo = createIndexedDbReleaseRepository({
        dbName: tempDbName,
        limits: { maxCandidatesPerScope: 500, maxVersionsPerCandidate: 200 },
      })
      try {
        const cat = getAuthoritativeDesignCatalog()
        const policy = getReleaseEligibilityPolicy()
        const graphId = graphPointer.graphContentId.value || 'ko-graph-bench-v1'
        const content = {
          title: 'Chromium 500 基准',
          inputs: [{ inputId: 'inp_csv', name: 'csv', label: 'CSV', type: 'string' as const, required: true }],
          steps: [
            {
              stepId: 's1',
              title: '解析',
              capabilityId: 'file.parse-table',
              capabilityVersion: 1,
              bindings: { rawText: { source: 'input' as const, inputId: 'inp_csv', name: 'csv' } },
            },
          ],
        }
        const digest = computeDesignContentDigest(content)
        const planRes = buildQualificationPlan({
          content,
          catalogSignature: cat.registrySignature,
          rulesVersion: cat.rulesVersion,
          graphContentId: graphId,
          policy,
        })
        if (!planRes.ok || !planRes.plan) throw new Error('bench plan build failed')
        const designId = 'kd_e2e_bench_01'
        const designHead = {
          schemaVersion: 1 as const,
          kind: 'ocean-design' as const,
          scopeKey: scope.scopeKey,
          designId,
          title: content.title,
          description: '',
          lifecycle: 'active' as const,
          headVersion: 1,
          revision: 1,
          contentDigest: digest,
          stepCount: 1,
          inputCount: 1,
          capabilityIds: ['file.parse-table'],
          compatibilityStatus: 'compatible' as const,
          createdAt: '2027-01-02T12:00:00.000Z',
          updatedAt: '2027-01-02T12:00:00.000Z',
        }
        const designVersion = {
          schemaVersion: 1 as const,
          scopeKey: scope.scopeKey,
          designId,
          version: 1,
          parentVersion: null,
          intent: 'create' as const,
          createdAt: designHead.createdAt,
          contentDigest: digest,
          content,
          source: { graphContentId: graphId, catalogSignature: cat.registrySignature, rulesVersion: cat.rulesVersion },
        }
        const ev = {
          scopeKey: scope.scopeKey,
          runId: 'kt_e2e_bench',
          completedAt: '2027-01-02T12:01:00.000Z',
          trialPolicyVersion: TRIAL_POLICY_VERSION,
          fixtureVersion: TRIAL_FIXTURE_VERSION,
          matrixVersion: RELEASE_MATRIX_VERSION,
          designId,
          designVersion: 1,
          designRevision: 1,
          designContentDigest: digest,
          planDigest: planRes.plan.planDigest,
          graphContentId: graphId,
          catalogSignature: cat.registrySignature,
          rulesVersion: cat.rulesVersion,
          terminalStatus: 'succeeded' as const,
          manualConfirmedStepIds: [] as string[],
          stepCapabilities: [
            { stepId: 's1', capabilityId: 'file.parse-table', capabilityVersion: 1, mode: 'pure-local' as const, status: 'succeeded' as const },
          ],
        }
        const evSummary = buildPersistedTrialEvidenceSummary(ev)
        const assessment = assessReleaseEligibility({
          head: designHead,
          version: designVersion,
          catalogSignature: cat.registrySignature,
          rulesVersion: cat.rulesVersion,
          graphContentId: graphId,
          policy,
          verifiedEvidence: ev,
        })
        for (let i = 1; i <= 500; i += 1) {
          const id = String(i).padStart(3, '0')
          const releaseId = `kr_cb_${id}`
          const operationId = `krop_cb_${id}`
          const title = `浏览器基准 ${id}`
          const targetDid = `kd_cb_${String((i % 20) + 1).padStart(2, '0')}`
          const dHead = { ...designHead, designId: targetDid, title }
          const dVer = { ...designVersion, designId: targetDid }
          const dEv = { ...ev, designId: targetDid }
          const dEvSummary = buildPersistedTrialEvidenceSummary(dEv)
          const dAssess = assessReleaseEligibility({
            head: dHead,
            version: dVer,
            catalogSignature: cat.registrySignature,
            rulesVersion: cat.rulesVersion,
            graphContentId: graphId,
            policy,
            verifiedEvidence: dEv,
          })
          const requestDigest = computeReleaseRequestDigest({
            intent: 'create_rc',
            expectedRevision: 0,
            releaseId,
            title,
            designId: targetDid,
            designVersion: 1,
            designRevision: 1,
            designContentDigest: digest,
            frozenPlanDigest: planRes.plan.planDigest,
            policyVersion: policy.policyVersion,
            policyDigest: policy.policyDigest,
            catalogSignature: cat.registrySignature,
            rulesVersion: cat.rulesVersion,
            graphContentId: graphId,
            evidenceDigest: dEvSummary.evidenceDigest,
          })
          const commitPermit = issueTrustedReleaseCommitPermit({
            scopeKey: scope.scopeKey,
            releaseId,
            operationId,
            intent: 'create_rc',
            expectedRevision: 0,
            requestDigest,
          })
          const r = await repo.create({
            scope,
            releaseId,
            operationId,
            intent: 'create_rc',
            expectedRevision: 0,
            commitPermit,
            title,
            designId: targetDid,
            designVersion: 1,
            designRevision: 1,
            designContentDigest: digest,
            frozenPlanDigest: planRes.plan.planDigest,
            policyVersion: policy.policyVersion,
            policyDigest: policy.policyDigest,
            catalogSignature: cat.registrySignature,
            rulesVersion: cat.rulesVersion,
            graphContentId: graphId,
            evidenceSummary: dEvSummary,
            assessment: dAssess,
          })
          if (!r.ok) throw new Error(`bench create ${i} failed: ${r.code} ${r.message}`)
          void evSummary
          void assessment
        }

        const pageSamples: number[] = []
        for (let i = 0; i < 20; i += 1) {
          const t0 = performance.now()
          const page = await repo.list(scope, { page: 1, pageSize: 20 })
          pageSamples.push(performance.now() - t0)
          if (!page.ok || page.data.total !== 500 || page.data.items.length !== 20) {
            throw new Error('bench pagination assertion failed')
          }
        }
        const summaryIds = Array.from({ length: 20 }, (_, i) => `kd_cb_${String(i + 1).padStart(2, '0')}`)
        const summarySamples: number[] = []
        for (let i = 0; i < 20; i += 1) {
          const t0 = performance.now()
          const res = await repo.listLatestByDesignIds?.(scope, summaryIds)
          summarySamples.push(performance.now() - t0)
          if (!res || !res.ok || !res.data['kd_cb_01']?.head) {
            throw new Error('bench listLatestByDesignIds assertion failed')
          }
        }
        return {
          totalHeads: 500,
          pageSamplesMs: pageSamples.map(n => Number(n.toFixed(3))),
          summarySamplesMs: summarySamples.map(n => Number(n.toFixed(3))),
        }
      } finally {
        repo.close()
        await new Promise<void>(resolve => {
          const del = indexedDB.deleteDatabase(tempDbName)
          del.onsuccess = () => resolve()
          del.onerror = () => resolve()
          del.onblocked = () => resolve()
        })
      }
    },
    async testBoundaryDefenses() {
      const nonEmptySteps = [
        {
          id: 'extra-step-1',
          title: '解析',
          detail: '解析',
          capabilityId: 'file.parse-table',
          capabilityVersion: 1,
          bindings: { rawText: { source: 'input', name: 'csv' } },
          params: [],
        },
      ]
      const rcLike = {
        id: 'kr_e2e_attack_01',
        releaseId: 'kr_e2e_attack_01',
        kind: 'ocean-release-candidate',
        label: '伪装候选',
        executionAllowed: false,
        inputs: [{ name: 'csv', label: 'CSV', type: 'string', required: true }],
        steps: nonEmptySteps,
      }
      const planLike = {
        id: 'kr_e2e_plan_01',
        kind: 'ocean-release-qualification-plan',
        executionAllowed: false,
        inputs: [{ name: 'csv', label: 'CSV', type: 'string', required: true }],
        steps: nonEmptySteps,
      }
      const kdLike = {
        id: 'kd_e2e_attack_01',
        kind: 'ocean-design',
        label: '伪装设计',
        inputs: [{ name: 'csv', label: 'CSV', type: 'string', required: true }],
        steps: nonEmptySteps,
      }
      const tempLike = {
        id: 'ko-temp-e2e-01',
        label: '临时交接',
        inputs: [{ name: 'csv', label: 'CSV', type: 'string', required: true }],
        steps: nonEmptySteps,
      }
      const trialLike = {
        id: 'kt_e2e_01',
        kind: 'ocean-trial-plan',
        trialOnly: true,
        executionAllowed: false,
        inputs: [{ name: 'csv', label: 'CSV', type: 'string', required: true }],
        steps: nonEmptySteps,
      }
      let blockedExecutorCalls = 0
      let positiveExecutorCalls = 0
      let inPositive = false
      const spy = () => {
        if (inPositive) positiveExecutorCalls += 1
        else blockedExecutorCalls += 1
        return { records: [{ a: '1' }], rowCount: 1, columns: ['a'] }
      }
      const fakeExecutors = {
        'exec.file-parse-table': spy,
        'exec.easy-query': spy,
        'exec.excel-export': spy,
        'exec.data-filter': spy,
        'exec.data-dedupe': spy,
        'exec.manual-confirm': spy,
      }
      const compiledRc = compileWorkflowDefinition(rcLike as never)
      const compiledPlan = compileWorkflowDefinition(planLike as never)
      const positiveCompiled = compileWorkflowDefinition({
        id: 'flow-e2e-positive-control',
        label: 'E2E正对照工作流',
        summary: '纯本地正对照',
        system: false,
        inputs: [{ name: 'csv', label: 'CSV', type: 'string', required: true }],
        steps: nonEmptySteps,
      } as never)
      const forgedCompiledRc = positiveCompiled.runnable
        ? { ...positiveCompiled, workflowId: 'kr_forged_compiled', kind: 'ocean-release-qualification-plan', executionAllowed: false }
        : planLike
      const forgedCompiledTrial = positiveCompiled.runnable
        ? { ...positiveCompiled, workflowId: 'kt_forged_compiled', kind: 'ocean-trial-plan', trialOnly: true }
        : trialLike
      const runRc = await runCompiledWorkflowPlan(forgedCompiledRc as never, {
        runtimeInputs: { csv: 'a\n1' },
        executors: fakeExecutors as never,
      })
      const runTrial = await runCompiledWorkflowPlan(forgedCompiledTrial as never, {
        runtimeInputs: { csv: 'a\n1' },
        executors: fakeExecutors as never,
      })
      const norm = normalizeWorkflowCatalog({ workflows: [rcLike, planLike, kdLike, tempLike, trialLike] })
      const tpl = parseTemplateImportJson(JSON.stringify(rcLike), registry.value)
      const adapter = createDenyingProductionExecutionAdapter()
      const adapterRes = await adapter.execute(rcLike)
      inPositive = true
      const positiveRun = positiveCompiled.runnable
        ? await runCompiledWorkflowPlan(positiveCompiled, {
            runtimeInputs: { csv: 'a,b\n1,2' },
            executors: fakeExecutors as never,
          })
        : null
      inPositive = false
      return {
        compiledRcBlocked: !compiledRc.runnable,
        compiledPlanBlocked: !compiledPlan.runnable,
        runRcBlocked: !runRc.ok,
        runTrialBlocked: !runTrial.ok,
        catalogClean: !norm.workflows.some(w => w.id.startsWith('kr_') || w.id.startsWith('kd_') || w.id.startsWith('ko-temp-') || w.id.startsWith('migrated-')),
        templateRejected: !tpl.ok,
        adapterDenied: !adapterRes.ok && adapterRes.code === 'RELEASE_EXECUTION_NOT_AUTHORIZED' && adapterRes.executorInvocations === 0,
        blockedExecutorCalls,
        positiveExecutorCalls,
        executorCalls: blockedExecutorCalls,
        positiveControlSucceeded: positiveRun?.ok === true && positiveExecutorCalls === 1,
      }
    },
  }
}
interface ReleaseLocateOwnerContext {
  readonly target: ReleaseGraphLocateTarget
  readonly scope: TrustedDesignScope
  readonly scopeEpoch: number
  readonly telemetryEpoch: string
}
const releaseLocateContext = ref<ReleaseLocateOwnerContext | null>(null)
const releaseLocateTarget = computed<ReleaseGraphLocateTarget | null>(() => releaseLocateContext.value?.target ?? null)

function clearReleaseLocateTarget(): void {
  releaseLocateContext.value = null
}

function onLocateReleaseStepInGraph(stepId?: string): void {
  const scope = personalDesigns.trustedScope.value
  const target = designReleases.buildReleaseGraphLocateTarget(stepId)
  if (!scope || !target) return
  designReleases.closeReview()
  screen.value = 'explore'
  releaseLocateContext.value = {
    target,
    scope: { ...scope },
    scopeEpoch: personalDesigns.scopeEpoch.value,
    telemetryEpoch: personalDesigns.telemetryEpoch.value,
  }
}

function onOpenReleaseReviewFromTrial(): void {
  const transferred = designTrials.transferEvidenceToReleaseReview()
  designTrials.closeDrawer()
  if (!transferred) return
  void designReleases.openReviewForDesign(transferred.head, {
    evidenceHandle: transferred.evidenceHandle,
  })
}

function onGoTrialFromRelease(): void {
  const head = designReleases.activeHead.value
  designReleases.closeReview()
  if (head) {
    void designTrials.openTrialForDesign(head.designId)
  }
}

const unsubscribeReleaseInvalidationForLocate = subscribeReleaseInvalidation(() => {
  clearReleaseLocateTarget()
})

watch(graphPointer.graphContentId, () => {
  clearReleaseLocateTarget()
  clearTrialLocateTarget()
})

watch(
  () => personalDesigns.listItems.value.map(i => i.designId).join(','),
  () => {
    if (!designReleases.releasesEnabled.value) return
    const ids = personalDesigns.listItems.value.map(i => i.designId)
    if (ids.length > 0) void designReleases.refreshSummaries(ids)
  },
)

watch(
  () => designReleases.releasesEnabled.value,
  enabled => {
    if (enabled) {
      void graphPointer.refresh()
      const ids = personalDesigns.listItems.value.map(i => i.designId)
      if (ids.length > 0) void designReleases.refreshSummaries(ids)
    } else {
      clearReleaseLocateTarget()
    }
  },
  { immediate: true },
)

watch(
  () => designTrials.trialsEnabled.value,
  enabled => {
    if (enabled) {
      void graphPointer.refresh()
    }
  },
  { immediate: true },
)

watch(
  () => [
    personalDesigns.trustedScope.value?.scopeKey ?? '',
    personalDesigns.trustedScope.value?.connectionVersion ?? 0,
    personalDesigns.scopeEpoch.value,
    personalDesigns.telemetryEpoch.value,
    designReleases.releasesEnabled.value,
    activeRoute.value,
    screen.value,
  ] as const,
  () => {
    const ctx = releaseLocateContext.value
    if (!ctx) return
    const valid =
      designReleases.releasesEnabled.value &&
      activeRoute.value === '/workflow' &&
      screen.value === 'explore' &&
      isSessionScopeValid(ctx.scope, personalDesigns.trustedScope.value) &&
      personalDesigns.scopeEpoch.value === ctx.scopeEpoch &&
      personalDesigns.telemetryEpoch.value === ctx.telemetryEpoch
    if (!valid) {
      clearReleaseLocateTarget()
    }
  },
)
interface TrialLocateOwnerContext {
  readonly target: TrialGraphLocateTarget
  readonly scope: TrustedDesignScope
  readonly scopeEpoch: number
  readonly telemetryEpoch: string
  readonly catalogSignature: string
  readonly rulesVersion: string
}
const trialLocateContext = ref<TrialLocateOwnerContext | null>(null)
const trialLocateTarget = computed<TrialGraphLocateTarget | null>(() => trialLocateContext.value?.target ?? null)

function clearTrialLocateTarget(): void {
  trialLocateContext.value = null
}

function onLocateTrialInGraph(): void {
  const scope = personalDesigns.trustedScope.value
  const target = designTrials.buildGraphLocateTarget()
  if (!scope || !target) return
  const authCatalog = getAuthoritativeDesignCatalog()
  designTrials.closeDrawer()
  screen.value = 'explore'
  trialLocateContext.value = {
    target,
    scope: { ...scope },
    scopeEpoch: personalDesigns.scopeEpoch.value,
    telemetryEpoch: personalDesigns.telemetryEpoch.value,
    catalogSignature: authCatalog.registrySignature,
    rulesVersion: authCatalog.rulesVersion,
  }
}

const unsubscribeDesignInvalidationForLocate = subscribeDesignInvalidation(() => {
  clearTrialLocateTarget()
})

watch(handoffSession, next => {
  if (next) clearTrialLocateTarget()
})

async function onLocateTrialStepInEditor(stepId: string): Promise<void> {
  const designId = designTrials.plan.value?.designId ?? ''
  const scopeAtClick = personalDesigns.trustedScope.value
  const epochAtClick = personalDesigns.scopeEpoch.value
  const routeAtClick = activeRoute.value
  clearTrialLocateTarget()
  designTrials.closeDrawer()
  if (!scopeAtClick || !designId) return
  if (personalDesigns.designSession.value?.design.designId === designId) {
    const mappedStepId =
      Object.entries(personalDesigns.designSession.value.design.stepIdMap).find(
        ([, stableId]) => stableId === stepId,
      )?.[0] ?? stepId
    designSelectedStepId.value = mappedStepId
    designInspectingGraphWithDirtyDraft.value = false
    screen.value = 'explore'
    return
  }
  await onOpenSavedDesign(designId)
  if (
    !isSessionScopeValid(scopeAtClick, personalDesigns.trustedScope.value) ||
    personalDesigns.scopeEpoch.value !== epochAtClick ||
    activeRoute.value !== routeAtClick ||
    personalDesigns.designSession.value?.design.designId !== designId
  ) {
    return
  }
  const mappedStepId =
    Object.entries(personalDesigns.designSession.value.design.stepIdMap).find(
      ([, stableId]) => stableId === stepId,
    )?.[0] ?? stepId
  designSelectedStepId.value = mappedStepId
}

watch(
  () => [
    personalDesigns.trustedScope.value?.scopeKey ?? '',
    personalDesigns.trustedScope.value?.origin ?? '',
    personalDesigns.trustedScope.value?.tenantId ?? '',
    personalDesigns.trustedScope.value?.operatorId ?? '',
    personalDesigns.trustedScope.value?.connectionVersion ?? 0,
    personalDesigns.trustedScope.value?.accountEpoch ?? 0,
    personalDesigns.trustedScope.value?.authEpoch ?? 0,
    personalDesigns.trustedScope.value?.telemetryScopeEpoch ?? '',
    personalDesigns.scopeEpoch.value,
    personalDesigns.telemetryEpoch.value,
    designTrials.trialsEnabled.value,
    activeRoute.value,
    screen.value,
  ] as const,
  () => {
    const ctx = trialLocateContext.value
    if (!ctx) return
    const valid =
      designTrials.trialsEnabled.value &&
      activeRoute.value === '/workflow' &&
      screen.value === 'explore' &&
      isSessionScopeValid(ctx.scope, personalDesigns.trustedScope.value) &&
      personalDesigns.scopeEpoch.value === ctx.scopeEpoch &&
      personalDesigns.telemetryEpoch.value === ctx.telemetryEpoch
    if (!valid) {
      clearTrialLocateTarget()
    }
  },
)
const workflowCenterRef = ref<InstanceType<typeof WorkflowCenter> | null>(null)
const designKeepEditingBtn = ref<HTMLButtonElement | null>(null)
const designSelectedStepId = ref('')
const designPendingRemove = ref<{ stepId: string; preview: HandoffRemoveStepPreview } | null>(null)
const designInspectingGraphWithDirtyDraft = ref(false)
interface PendingDesignNav {
  kind: 'back' | 'locate-graph' | 'open-design'
  message: string
  discardLabel: string
  allowKeepDraftInGraph?: boolean
  onDiscardAndGo: () => void | Promise<void>
  onKeepDraftInGraph?: () => void | Promise<void>
}
const pendingDesignNav = ref<PendingDesignNav | null>(null)

function cancelPendingDesignNav(): void {
  pendingDesignNav.value = null
  personalDesigns.designExitConfirmOpen.value = false
}

function promptPendingDesignNav(next: PendingDesignNav): void {
  pendingDesignNav.value = next
  personalDesigns.designExitConfirmOpen.value = true
  void nextTick(() => {
    designKeepEditingBtn.value?.focus()
  })
}

async function confirmDiscardPendingDesignNav(): Promise<void> {
  const pending = pendingDesignNav.value
  pendingDesignNav.value = null
  personalDesigns.designExitConfirmOpen.value = false
  if (!pending) return
  await pending.onDiscardAndGo()
}

async function confirmKeepDraftForGraph(): Promise<void> {
  const pending = pendingDesignNav.value
  pendingDesignNav.value = null
  personalDesigns.designExitConfirmOpen.value = false
  if (!pending?.onKeepDraftInGraph) return
  await pending.onKeepDraftInGraph()
}
const handoffSelectedStepOutputFields = computed(() => {
  const s = handoffSession.value
  if (!s || !handoffSelectedStepId.value) return {}
  return s.declaredOutputItemFieldsByStepId[handoffSelectedStepId.value] ?? {}
})
const designSelectedStepOutputFields = computed(() => {
  const ds = personalDesigns.designSession.value
  if (!ds || !designSelectedStepId.value) return {}
  return ds.editor.declaredOutputItemFieldsByStepId[designSelectedStepId.value] ?? {}
})
const designSelectedStep = computed(() =>
  personalDesigns.designSession.value?.editor.workflow.steps.find(s => s.id === designSelectedStepId.value) ?? null,
)
const designSelectedBrokenBindings = computed(() => {
  const ds = personalDesigns.designSession.value
  if (!ds || !designSelectedStepId.value) return {}
  return ds.editor.brokenBindingsByStepId[designSelectedStepId.value] ?? {}
})
const designAllDiagnostics = computed(() => {
  const ds = personalDesigns.designSession.value
  if (!ds) return []
  return [...ds.editor.blockingItems, ...ds.editor.reviewItems]
})
const designsSaveDisabledReason = computed(() => {
  if (!personalDesigns.designsEnabled.value) return ''
  if (!personalDesigns.trustedScope.value) return '请先登录有效的知易通账号后再保存设计。'
  if (!handoffSession.value) return ''
  if (handoffSession.value.workflow.steps.length === 0) return '当前临时草稿没有步骤，无法保存。'
  return ''
})

function applyDesignEditorCommand(res: HandoffCommandResult): boolean {
  const ds = personalDesigns.designSession.value
  if (!ds) return false
  if (!res.ok) {
    personalDesigns.designNotice.value = res.message
    return false
  }
  if (!res.changed) {
    personalDesigns.designNotice.value = res.notice ?? ''
    return false
  }
  personalDesigns.setDesignSession({
    ...ds,
    editor: res.session,
  })
  if (res.selectedStepId !== undefined) {
    designSelectedStepId.value = res.selectedStepId
  }
  personalDesigns.designDirty.value = true
  personalDesigns.designNotice.value = res.notice ?? ''
  return true
}

const designReadOnly = computed(() => {
  const ds = personalDesigns.designSession.value
  if (!ds) return true
  return ds.design.lifecycle === 'archived' || !ds.design.compatibility.canEdit
})

function onDesignRenameInput(oldName: string, newName: string): void {
  const ds = personalDesigns.designSession.value
  if (!ds || designReadOnly.value) return
  const res = renameHandoffInputCommand(ds.editor, oldName, newName)
  if (!applyDesignEditorCommand(res)) return
  const updated = personalDesigns.designSession.value
  if (!updated) return
  const nextInputIdMap = { ...updated.design.inputIdMap }
  if (oldName !== newName && Object.prototype.hasOwnProperty.call(nextInputIdMap, oldName)) {
    nextInputIdMap[newName] = nextInputIdMap[oldName]
    delete nextInputIdMap[oldName]
  }
  personalDesigns.setDesignSession({
    ...updated,
    design: { ...updated.design, inputIdMap: nextInputIdMap },
  })
}

function onDesignSyncInputs(inputs: WorkflowInputSpec[]): void {
  const ds = personalDesigns.designSession.value
  if (!ds || designReadOnly.value) return
  const res = syncHandoffInputs(ds.editor, inputs)
  if (!applyDesignEditorCommand(res)) return
  const updated = personalDesigns.designSession.value
  if (!updated) return
  const liveNames = new Set(updated.editor.inputs.map(i => i.name))
  const prunedInputIdMap: Record<string, string> = {}
  for (const [k, id] of Object.entries(updated.design.inputIdMap)) {
    if (liveNames.has(k)) prunedInputIdMap[k] = id
  }
  personalDesigns.setDesignSession({
    ...updated,
    design: { ...updated.design, inputIdMap: prunedInputIdMap },
  })
}

function onOpenSaveDesignFromHandoff(): void {
  if (!handoffSession.value) return
  personalDesigns.openSaveReviewFromHandoff(handoffSession.value, undefined, () => {
    const live = handoffSession.value
    if (!live) return null
    const sr = personalDesigns.saveReview.value
    return buildDesignCandidateFromEditorSession(live, {
      title: live.workflow.label,
      existingStepIdMap: sr.stepIdMap,
      existingInputIdMap: sr.inputIdMap,
      existingStepProvenance: sr.stepProvenanceByStableId,
    }).content
  })
}

function onOpenSaveDesignFromEditor(mode: 'append' | 'save_as_new' = 'append'): void {
  void personalDesigns.openSaveReviewFromDesign(mode, () => {
    const ds = personalDesigns.designSession.value
    if (!ds) return null
    const sr = personalDesigns.saveReview.value
    return buildDesignCandidateFromEditorSession(ds.editor, {
      title: ds.editor.workflow.label,
      description: ds.design.description,
      existingStepIdMap: sr.stepIdMap,
      existingInputIdMap: sr.inputIdMap,
      existingStepProvenance: sr.stepProvenanceByStableId,
      retiredStepIds: ds.design.retiredStepIds,
    }).content
  })
}

async function performOpenSavedDesign(designId: string, version?: number): Promise<void> {
  personalDesigns.closeSaveReview()
  designInspectingGraphWithDirtyDraft.value = false
  pendingDesignNav.value = null
  personalDesigns.designExitConfirmOpen.value = false
  const ok = await personalDesigns.openDesignForEditing(designId, version)
  if (!ok) return
  handoffSession.value = null
  handoffDirty.value = false
  handoffSelectedStepId.value = ''
  designSelectedStepId.value =
    personalDesigns.designSession.value?.editor.initialSelectedEditorStepId ||
    personalDesigns.designSession.value?.editor.workflow.steps[0]?.id ||
    ''
  screen.value = 'explore'
}

async function onOpenSavedDesign(designId: string, version?: number): Promise<void> {
  clearTrialLocateTarget()
  const ds = personalDesigns.designSession.value
  if (ds && personalDesigns.designDirty.value) {
    promptPendingDesignNav({
      kind: 'open-design',
      message: '当前设计有未保存修改，切换打开其他设计或版本将丢失这些修改。',
      discardLabel: '放弃并打开目标版本',
      onDiscardAndGo: () => performOpenSavedDesign(designId, version),
    })
    return
  }
  await performOpenSavedDesign(designId, version)
}

function returnToPersonalDesignsTab(): void {
  designInspectingGraphWithDirtyDraft.value = false
  pendingDesignNav.value = null
  screen.value = 'sea'
  void nextTick(() => {
    void workflowCenterRef.value?.openDesignsView()
  })
}

function requestCloseDesignEditor(): void {
  if (!personalDesigns.designSession.value) return
  if (personalDesigns.designDirty.value) {
    promptPendingDesignNav({
      kind: 'back',
      message: '放弃未保存的设计修改并返回「我的设计」？',
      discardLabel: '放弃并返回',
      onDiscardAndGo: confirmDiscardDesignEditor,
    })
    return
  }
  personalDesigns.setDesignSession(null)
  designSelectedStepId.value = ''
  designPendingRemove.value = null
  personalDesigns.designNotice.value = ''
  returnToPersonalDesignsTab()
}

function confirmDiscardDesignEditor(): void {
  pendingDesignNav.value = null
  designInspectingGraphWithDirtyDraft.value = false
  personalDesigns.designExitConfirmOpen.value = false
  personalDesigns.designDirty.value = false
  personalDesigns.setDesignSession(null)
  designSelectedStepId.value = ''
  designPendingRemove.value = null
  personalDesigns.designNotice.value = ''
  returnToPersonalDesignsTab()
}

function onDesignLocateIssue(issue: DesignValidationIssue): void {
  const stepIdMap = personalDesigns.saveReview.value.stepIdMap
  const mappedFromReview = issue.stepId
    ? Object.entries(stepIdMap).find(([, stableId]) => stableId === issue.stepId)?.[0]
    : undefined
  personalDesigns.closeSaveReview()
  if (!issue.stepId) return
  if (personalDesigns.designSession.value) {
    const mappedFromDesign = Object.entries(personalDesigns.designSession.value.design.stepIdMap).find(
      ([, stableId]) => stableId === issue.stepId,
    )?.[0]
    designSelectedStepId.value = mappedFromDesign ?? mappedFromReview ?? issue.stepId
  } else if (handoffSession.value) {
    handoffSelectedStepId.value = mappedFromReview ?? issue.stepId
  }
}

async function onDesignDiffLocate(target: DesignDiffLocateTarget): Promise<void> {
  const historyDesignId = personalDesigns.historyHead.value?.designId
  const historyTargetVersion = personalDesigns.compareToVersion.value ?? personalDesigns.historyHead.value?.headVersion
  personalDesigns.closeHistory()
  if (!target.stepId) return
  if (!personalDesigns.designSession.value && historyDesignId) {
    await onOpenSavedDesign(historyDesignId, historyTargetVersion ?? undefined)
  }
  if (!personalDesigns.designSession.value) return
  const mappedStepId =
    Object.entries(personalDesigns.designSession.value.design.stepIdMap).find(
      ([, stableId]) => stableId === target.stepId,
    )?.[0] ?? target.stepId
  designSelectedStepId.value = mappedStepId
  await nextTick()
  if (target.parameterKey) {
    const el = document.querySelector(`[data-handoff-param-key="${mappedStepId}:${target.parameterKey}"]`) as HTMLElement | null
    el?.scrollIntoView?.({ block: 'center', behavior: 'smooth' })
  }
}

async function onLocateDesignInGraph(head: DesignHead): Promise<void> {
  const target = await personalDesigns.buildLocateTargetForDesign(head.designId, head.headVersion)
  if (!target) return
  handoffSession.value = null
  personalDesigns.setDesignSession(null)
  screen.value = 'explore'
}

async function performLocateCurrentDesignInGraph(keepDirtyDraft: boolean): Promise<void> {
  const ds = personalDesigns.designSession.value
  if (!ds) return
  const target = await personalDesigns.buildLocateTargetForDesign(ds.design.designId, ds.design.baseVersion)
  if (!target) return
  if (keepDirtyDraft) {
    designInspectingGraphWithDirtyDraft.value = true
  } else {
    designInspectingGraphWithDirtyDraft.value = false
    personalDesigns.designDirty.value = false
    personalDesigns.setDesignSession(null)
  }
  screen.value = 'explore'
}

async function onLocateCurrentDesignInGraph(): Promise<void> {
  const ds = personalDesigns.designSession.value
  if (!ds) return
  if (personalDesigns.designDirty.value) {
    promptPendingDesignNav({
      kind: 'locate-graph',
      message: '当前设计有未保存修改。回到图谱前，请选择保留内存修改或放弃修改。',
      discardLabel: '放弃修改并查看图谱',
      allowKeepDraftInGraph: true,
      onKeepDraftInGraph: () => performLocateCurrentDesignInGraph(true),
      onDiscardAndGo: () => performLocateCurrentDesignInGraph(false),
    })
    return
  }
  await performLocateCurrentDesignInGraph(false)
}

function onExplorerBack(): void {
  if (trialLocateContext.value) {
    clearTrialLocateTarget()
    if (personalDesigns.designSession.value && !designInspectingGraphWithDirtyDraft.value) {
      return
    }
  }
  if (designInspectingGraphWithDirtyDraft.value && personalDesigns.designSession.value) {
    personalDesigns.clearLocateTarget()
    designInspectingGraphWithDirtyDraft.value = false
    return
  }
  screen.value = 'sea'
}

function onExplorerClearDesignLocate(): void {
  personalDesigns.clearLocateTarget()
  if (designInspectingGraphWithDirtyDraft.value && personalDesigns.designSession.value) {
    designInspectingGraphWithDirtyDraft.value = false
  }
}

function onDesignRemoveStep(stepId: string): void {
  const ds = personalDesigns.designSession.value
  if (!ds || designReadOnly.value) return
  const preview = previewRemoveHandoffStep(ds.editor, stepId)
  if (!preview) return
  if (preview.affectedConsumers.length > 0) {
    designPendingRemove.value = { stepId, preview }
    return
  }
  const stableId = ds.design.stepIdMap[stepId]
  const nextRetired = [...new Set([...ds.design.retiredStepIds, stepId, ...(stableId ? [stableId] : [])])]
  const nextStepIdMap = { ...ds.design.stepIdMap }
  delete nextStepIdMap[stepId]
  if (applyDesignEditorCommand(removeHandoffStep(ds.editor, stepId)) && personalDesigns.designSession.value) {
    personalDesigns.setDesignSession({
      ...personalDesigns.designSession.value,
      design: {
        ...personalDesigns.designSession.value.design,
        retiredStepIds: nextRetired,
        stepIdMap: nextStepIdMap,
      },
    })
  }
}

function confirmDesignRemoveStep(stepId: string): void {
  const ds = personalDesigns.designSession.value
  designPendingRemove.value = null
  if (!ds || designReadOnly.value) return
  const stableId = ds.design.stepIdMap[stepId]
  const nextRetired = [...new Set([...ds.design.retiredStepIds, stepId, ...(stableId ? [stableId] : [])])]
  const nextStepIdMap = { ...ds.design.stepIdMap }
  delete nextStepIdMap[stepId]
  if (applyDesignEditorCommand(removeHandoffStep(ds.editor, stepId)) && personalDesigns.designSession.value) {
    personalDesigns.setDesignSession({
      ...personalDesigns.designSession.value,
      design: {
        ...personalDesigns.designSession.value.design,
        retiredStepIds: nextRetired,
        stepIdMap: nextStepIdMap,
      },
    })
  }
}

function onDesignMoveStep(stepId: string, delta: -1 | 1): void {
  const ds = personalDesigns.designSession.value
  if (!ds) return
  const idx = ds.editor.workflow.steps.findIndex(s => s.id === stepId)
  if (idx < 0) return
  applyDesignEditorCommand(moveHandoffStepCommand(ds.editor, stepId, idx + delta))
}

function onDesignLoadLatestFromConflict(): void {
  const c = personalDesigns.conflict.value
  if (!c) return
  void onOpenSavedDesign(c.designId, c.currentHead.headVersion)
}

function onDesignSaveAsNewFromConflict(): void {
  personalDesigns.clearConflict()
  onOpenSaveDesignFromEditor('save_as_new')
}

function onDesignReassessCurrent(): void {
  const ds = personalDesigns.designSession.value
  if (!ds) return
  personalDesigns.setDesignSession({
    ...ds,
    editor: reassessHandoffSession(ds.editor),
  })
}

watch(
  () => personalDesigns.designsEnabled.value,
  enabled => {
    if (!enabled) {
      designPendingRemove.value = null
      designSelectedStepId.value = ''
      pendingDesignNav.value = null
      designInspectingGraphWithDirtyDraft.value = false
    }
  },
)
watch(
  () => personalDesigns.designSession.value,
  session => {
    if (!session) {
      pendingDesignNav.value = null
      designInspectingGraphWithDirtyDraft.value = false
    }
  },
)
const workspacePreferences = useWorkflowPreferences({
  easyOrigin: () => workspaceReady.value ? workspace.connection.value.easyOrigin : '',
  operatorId: () => workspaceReady.value ? workspaceOperatorId.value : ''
})
const userOrgProfile = computed<UserOrgProfile>(() => ({
  displayName: workspace.connection.value.displayName || undefined,
  deptName: workspace.connection.value.deptName,
  deptFullName: workspace.connection.value.deptFullName,
  roleNames: workspace.connection.value.roleNames,
}))
const autoRouteNotice = ref('')
const autoMatchedScopes = new Set<string>()
watch(
  [workspaceReady, workspacePreferences.ready, workspacePreferences.scope, userOrgProfile],
  ([connected, prefsReady, currentScope, profile]) => {
    if (!connected || !prefsReady || currentScope === 'local:default') return
    if (autoMatchedScopes.has(currentScope)) return
    if (!isPristineWorkspacePreferences(workspacePreferences.preferences.value)) return
    const match = inferRoleFromProfile(profile)
    if (match.confidence === 'fallback') return
    if (match.role === '客户专案人员' && !match.customerId) return
    autoMatchedScopes.add(currentScope)
    const patch = buildQuickRolePatch(match.role, match.customerId ?? '', registry.value)
    void workspacePreferences.update(() => patch).then(() => {
      const deptLabel = profile.deptName || profile.deptFullName || '账号信息'
      autoRouteNotice.value = `已根据您的 EASY 部门（${deptLabel}）自动匹配「${match.role}」工作台`
    }).catch(() => {
      autoMatchedScopes.delete(currentScope)
    })
  },
  { immediate: true }
)
const { rules, mailTypes, senders, procs, notice: choiceNotice, load: loadChoices } = useWorkflowChoices()
const { surfaces: querySurfaces } = useQuerySurfaces()
const entrySenders = ref<MailSender[]>([])
const mailSenders = computed<MailSender[]>(() => entrySenders.value.length > 0
  ? entrySenders.value
  : senders.value.map(item => ({ id: item.id, name: item.label, email: '', label: item.label, isDefault: false, isPublic: false, signature: '' }))
)
const siteSignatures = ref<MailSignatureItem[]>([])
const siteReservedId = ref('')
let useAssetsLoaded = false
const signatureList = computed(() => signatureChoices(siteSignatures.value, rules.value?.signatures ?? [], workspaceOperatorId.value))
const signatureDefaultKey = computed(() => defaultSignatureChoice(signatureList.value, rules.value?.defaultSignatureId ?? null, siteReservedId.value || null)?.key ?? '')
const signatureName = computed(() => signatureList.value.find(item => item.key === signatureDefaultKey.value)?.name ?? '')
const signatureText = computed(() => signatureList.value.find(item => item.key === signatureDefaultKey.value)?.content.trim() ?? '')

async function loadUseAssets(): Promise<void> {
  if (!bridge || !workspaceReady.value || useAssetsLoaded) return
  useAssetsLoaded = true
  try {
    const [loadedSenders, loadedSignatures] = await Promise.all([
      fetchMailSenders(bridge, false),
      fetchMailboxSignature(bridge, false)
    ])
    entrySenders.value = loadedSenders.items
    siteSignatures.value = loadedSignatures.data?.items ?? []
    siteReservedId.value = loadedSignatures.data?.reserved?.id ?? ''
  } catch {
    useAssetsLoaded = false
  }
}

function flowGuideFor(flow: { id?: string } | null | undefined): string {
  return flow?.id ? (FLOW_GUIDES[flow.id] ?? '') : ''
}

function canUseFlow(flow: WorkflowDefinition | null | undefined): boolean {
  return Boolean(
    flow && (isRunnableWorkflow(flow) || flow.id === FILE_MANAGE_ID || flow.id === FILING_EXPORT_ID || flow.steps.some(step => Boolean(step.capabilityId)))
  )
}
function hasCapabilitySteps(flow: WorkflowDefinition | null | undefined): boolean {
  return Boolean(flow?.steps.some(step => Boolean(step.capabilityId)))
}
function addCapabilityStep(capabilityId: string): void {
  if (!draft.value || locked.value) return
  const cap = getCapability(capabilityId)
  if (!cap) return
  const id = nextExtraId(draft.value.steps.map(s => s.id), 'step')
  const bindings: Record<string, { source: 'const'; value: unknown }> = {}
  for (const p of cap.parameterSchema) {
    if (p.defaultValue !== undefined) bindings[p.key] = { source: 'const', value: p.defaultValue }
  }
  draft.value.steps.push({
    id,
    title: cap.title,
    detail: cap.description,
    params: [],
    capabilityId: cap.id,
    capabilityVersion: cap.version,
    bindings,
  })
  selectedId.value = id
  dirty.value = true
}
function applyStarterPipeline(kind: 'scenario-a' | 'scenario-b'): void {
  if (handoffSession.value || !draft.value || locked.value) return
  if (kind === 'scenario-a') {
    draft.value.inputs = [
      { name: 'customer', label: '客户名称', type: 'string', required: false, defaultValue: '奇虎360' },
      {
        name: 'records',
        label: '案件记录 JSON',
        type: 'array',
        required: true,
        defaultValue: [
          { caseVolume: 'PA20260001CN', customerName: '奇虎360', status: '已公开' },
          { caseVolume: 'PA20260001CN', customerName: '奇虎360', status: '已公开' },
          { caseVolume: 'PA20260002CN', customerName: '奇虎360', status: '草稿' },
        ],
      },
    ]
    draft.value.steps = [
      {
        id: 'extra-step-query',
        title: '案件查询',
        detail: '按客户过滤案件记录',
        params: [],
        capabilityId: 'easy.query-records',
        capabilityVersion: 1,
        bindings: { customer: { source: 'input', name: 'customer' }, records: { source: 'input', name: 'records' } },
      },
      {
        id: 'extra-step-filter',
        title: '状态过滤',
        detail: '过滤已公开记录',
        params: [],
        capabilityId: 'data.filter-records',
        capabilityVersion: 1,
        bindings: {
          records: { source: 'step', stepId: 'extra-step-query', path: 'records' },
          field: { source: 'const', value: 'status' },
          equals: { source: 'const', value: '已公开' },
        },
      },
      {
        id: 'extra-step-dedupe',
        title: '按文号去重',
        detail: '按 caseVolume 去重',
        params: [],
        capabilityId: 'data.deduplicate-records',
        capabilityVersion: 1,
        bindings: {
          records: { source: 'step', stepId: 'extra-step-filter', path: 'records' },
          keyField: { source: 'const', value: 'caseVolume' },
        },
      },
      {
        id: 'extra-step-export',
        title: '导出 Excel',
        detail: '生成标准 XLSX 产物',
        params: [],
        capabilityId: 'excel.export-sheet',
        capabilityVersion: 1,
        bindings: {
          records: { source: 'step', stepId: 'extra-step-dedupe', path: 'records' },
          filename: { source: 'const', value: 'workflow-query-export.xlsx' },
          sheetName: { source: 'const', value: '导出清单' },
        },
      },
    ]
  } else {
    draft.value.inputs = [
      {
        name: 'rawText',
        label: '文件清单 CSV',
        type: 'string',
        required: true,
        defaultValue: 'caseVolume,customerVolume,fileName,customerName\nPA22105057CN,20220001,PA22105057CN-审查意见通知书.pdf,360\nPA22105058CN,20220002,PA99999999CN-错误文件.pdf,360',
      },
    ]
    draft.value.steps = [
      {
        id: 'extra-step-parse',
        title: '解析文件清单',
        detail: '将 CSV/TSV 解析为结构化记录',
        params: [],
        capabilityId: 'file.parse-table',
        capabilityVersion: 1,
        bindings: { rawText: { source: 'input', name: 'rawText' } },
      },
      {
        id: 'extra-step-screen',
        title: '文号提取与核对',
        detail: '复用货不对板算法校验文号',
        params: [],
        capabilityId: 'file.extract-wenhao',
        capabilityVersion: 1,
        bindings: {
          records: { source: 'step', stepId: 'extra-step-parse', path: 'records' },
          systemMode: { source: 'const', value: 'large' },
        },
      },
    ]
  }
  selectedId.value = draft.value.steps[0]?.id ?? ''
  dirty.value = true
}

function availableFlowViews(flow: WorkflowDefinition | null | undefined): WorkflowViewTab[] {
  const views: WorkflowViewTab[] = ['steps']
  if (flowGuideFor(flow)) views.push('guide')
  if (canUseFlow(flow)) views.push('use')
  return views
}

const WORD_PARAMS = new Set(['type_keyword', 'customer_keyword', 'our_keyword', 'city_keyword', 'other_city_keyword'])
const LISTED_CHOICES = new Set(['sender_mailset', 'surface_label'])
let silence = false
const recovery = createRecoveryClient()
const recoveryScope = systemScope(location.origin, 'workflow')
let hydrated = false
let persistTimer: ReturnType<typeof setTimeout> | undefined
function validDraft(value: unknown): value is WorkflowDefinition {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<WorkflowDefinition>
  return typeof candidate.id === 'string' && typeof candidate.label === 'string' && typeof candidate.summary === 'string' && Array.isArray(candidate.steps) && candidate.steps.every(step => !!step && typeof step.id === 'string' && typeof step.title === 'string' && typeof step.detail === 'string' && Array.isArray(step.params) && step.params.every(param => !!param && typeof param.id === 'string' && typeof param.label === 'string' && typeof param.value === 'string' && typeof param.help === 'string'))
}

function deskState() {
  return buildWorkflowDeskSnapshot({
    screen: screen.value,
    hagueView: hagueView.value,
    jihuaView: jihuaView.value,
    billingView: billingView.value,
    pctNoticeView: pctNoticeView.value,
    feeReduceView: feeReduceView.value,
    mismatchCheckView: mismatchCheckView.value,
    geelyProposalView: geelyProposalView.value,
    cmbTransferView: cmbTransferView.value,
    tclTransferView: tclTransferView.value,
    qihu360WorkspaceView: qihu360WorkspaceView.value,
    qihu360WorkspaceMode: qihu360WorkspaceMode.value,
    yunnanGridProposalView: yunnanGridProposalView.value,
    lawArticleRemarksView: lawArticleRemarksView.value,
    agentQuotaView: agentQuotaView.value,
    monthlyReportView: monthlyReportView.value,
    publicationIntakeView: publicationIntakeView.value,
    patentAnnuityVerificationView: patentAnnuityVerificationView.value,
    mideaOaFeedbackView: mideaOaFeedbackView.value,
    flowView: flowView.value,
    workflowViews: rememberedViews.value,
    selectedSteps: rememberedSteps.value,
    draft: draft.value,
    selectedId: selectedId.value,
    dirty: dirty.value,
    picked: picked.value,
    newName: newName.value,
  })
}

function flushDeskState(): void {
  if (!hydrated) return
  clearTimeout(persistTimer)
  persistTimer = undefined
  const snapshot = deskState()
  void recovery.put('workflow-desk', recoveryScope, snapshot).catch(() => undefined)
}

let stopCatalogWatch = (): void => {}
function handlePageHide(): void { flushDeskState() }
window.addEventListener('pagehide', handlePageHide)
window.addEventListener('storage', onWindowStorageForHandoff)
window.addEventListener('keydown', onWindowKeyDownForHandoff)
unsubscribeHandoffGateChange = subscribeKnowledgeOceanGateChange(() => {
  if (!isKnowledgeOceanHandoffEnabled()) {
    clearHandoffSessionImmediate('')
  }
})
if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
  handoffStorageChangeListener = (changes, area) => {
    if (area === 'local' && TELEMETRY_SCOPE_EPOCH_STORAGE_KEY in changes) {
      clearHandoffSessionImmediate('')
    }
  }
  chrome.storage.onChanged.addListener(handoffStorageChangeListener as Parameters<typeof chrome.storage.onChanged.addListener>[0])
}
watch(workspaceOperatorId, (next, prev) => {
  if (next !== prev) {
    clearHandoffSessionImmediate('')
  }
})
watch(activeRoute, route => {
  if (route !== '/workflow' && handoffSession.value) {
    clearHandoffSessionImmediate('')
  }
})
onBeforeUnmount(() => {
  unsubscribeDesignInvalidationForLocate()
  unsubscribeReleaseInvalidationForLocate()
  graphPointer.dispose()
  clearReleaseLocateTarget()
  if (RELEASE_E2E_HOOKS_ENABLED && typeof window !== 'undefined') {
    delete (window as unknown as Record<string, unknown>).__patmailReleaseBoundaryProbe
  }
  cancelPendingSeaScrollRestore()
  if (screen.value === 'sea') saveCatalogScroll()
  if (catalogScrollerEl) {
    catalogScrollerEl.removeEventListener('scroll', onCatalogScroll)
    catalogScrollerEl = null
  }
  stopCatalogWatch()
  window.removeEventListener('pagehide', handlePageHide)
  window.removeEventListener('storage', onWindowStorageForHandoff)
  window.removeEventListener('keydown', onWindowKeyDownForHandoff)
  unsubscribeHandoffGateChange?.()
  unsubscribeHandoffGateChange = null
  if (handoffStorageChangeListener && typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
    chrome.storage.onChanged.removeListener(handoffStorageChangeListener as Parameters<typeof chrome.storage.onChanged.removeListener>[0])
    handoffStorageChangeListener = null
  }
  clearHandoffSessionImmediate('')
  flushDeskState()
})

watch([screen, hagueView, jihuaView, billingView, pctNoticeView, feeReduceView, mismatchCheckView, geelyProposalView, cmbTransferView, tclTransferView, qihu360WorkspaceView, qihu360WorkspaceMode, yunnanGridProposalView, mideaOaFeedbackView, lawArticleRemarksView, agentQuotaView, monthlyReportView, publicationIntakeView, patentAnnuityVerificationView, flowView, rememberedViews, rememberedSteps, draft, selectedId, dirty, picked, newName], () => {
  if (!hydrated) return
  clearTimeout(persistTimer)
  persistTimer = setTimeout(flushDeskState, 120)
}, { deep: true })

watch(selectedId, next => {
  if (screen.value === 'flow' && draft.value?.id && next) {
    rememberStep(draft.value.id, next)
  }
})

const ID_CHOICES = new Set(['customer_type_id', 'our_type_id', 'sender_mailset'])

watch(draft, () => {
  if (!silence && screen.value === 'flow') dirty.value = true
}, { deep: true, flush: 'sync' })

function replaceDraft(next: WorkflowDefinition | null, markDirty: boolean): void {
  silence = true
  draft.value = next
  metadataCustomers.value = next?.workspace?.customerNames.join('，') ?? ''
  metadataAliases.value = next?.workspace?.aliases.join('，') ?? ''
  dirty.value = markDirty
  silence = false
}

onMounted(async () => {
  catalogScrollerEl = document.querySelector<HTMLElement>('.workspace')
  catalogScrollerEl?.addEventListener('scroll', onCatalogScroll, { passive: true })
  if (screen.value === 'sea') scheduleCatalogScrollRestore()
  try {
    if (typeof watchWorkflowCatalog === 'function') {
      stopCatalogWatch = watchWorkflowCatalog(next => {
        catalog.value = next
      })
    }
  } catch {
    // Tests that partially mock catalog-store may omit watchWorkflowCatalog.
  }
  try {
    const [loadedCatalog, rawDesk] = await Promise.all([
      loadWorkflowCatalog(),
      recovery.get('workflow-desk', recoveryScope).catch(() => null),
    ])
    catalog.value = loadedCatalog
    const restored = sanitizeWorkflowDeskState<WorkflowDefinition>(rawDesk, validDraft)
    if (restored) {
      mergeFromDesk(restored)
      screen.value = restored.screen
      hagueView.value = restored.hagueView
      jihuaView.value = restored.jihuaView
      billingView.value = restored.billingView
      pctNoticeView.value = restored.pctNoticeView ?? 'use'
      feeReduceView.value = restored.feeReduceView ?? 'use'
      mismatchCheckView.value = restored.mismatchCheckView ?? 'use'
      geelyProposalView.value = restored.geelyProposalView ?? 'use'
      cmbTransferView.value = restored.cmbTransferView ?? 'use'
      tclTransferView.value = restored.tclTransferView ?? 'use'
      qihu360WorkspaceView.value = restored.qihu360WorkspaceView ?? 'use'
      qihu360WorkspaceMode.value = restored.qihu360WorkspaceMode
      yunnanGridProposalView.value = restored.yunnanGridProposalView ?? 'use'
      lawArticleRemarksView.value = restored.lawArticleRemarksView ?? 'use'
      agentQuotaView.value = restored.agentQuotaView ?? 'use'
      monthlyReportView.value = restored.monthlyReportView ?? 'use'
      publicationIntakeView.value = restored.publicationIntakeView ?? 'use'
      patentAnnuityVerificationView.value = restored.patentAnnuityVerificationView ?? 'use'
      mideaOaFeedbackView.value = restored.mideaOaFeedbackView ?? 'use'
      replaceDraft(restored.draft, restored.dirty)
      flowView.value = restored.draft
        ? resolveWorkflowView({
            workflowId: restored.draft.id,
            requested: restored.flowView,
            remembered: rememberedViews.value,
            available: availableFlowViews(restored.draft),
            fallback: 'steps'
          })
        : 'steps'
      selectedId.value = restored.selectedId
      picked.value = restored.picked
      newName.value = restored.newName
    }
  } finally {
    hydrated = true
    deskRestored.value = true
  }
})

watch([screen, flowView, workspaceReady], ([nextScreen, nextView, ready]) => {
  if (nextScreen === 'flow') {
    void loadChoices(false)
    if (nextView === 'use' && ready) void loadUseAssets()
  }
  if (!ready) {
    useAssetsLoaded = false
    entrySenders.value = []
    siteSignatures.value = []
    siteReservedId.value = ''
  }
}, { immediate: true })

const locked = computed(() => isSystemWorkflow(draft.value))
const previewOpen = ref(true)
const selected = computed(() => draft.value?.steps.find(step => step.id === selectedId.value) ?? null)
const visibleParams = computed(() => selected.value?.params.filter(param => !param.hidden && !WORD_PARAMS.has(param.id)) ?? [])
const matchedMail = computed(() => matchPctMailTypes(mailTypes.value, draft.value ? pctRuntimeFrom(draft.value) : undefined))
const previewPieces = computed(() => draft.value ? workflowPreview(draft.value, {
  customerType: matchedMail.value.customerVolume?.name,
  ourType: matchedMail.value.ourVolumeShenzhen?.name
}) : [])
const stepHasChoice = computed(() => visibleParams.value.some(param => isIdChoice(param.id) || param.id === 'proc_label' || param.id === 'review_label'))

const LEGACY_STYLE_LABELS: Record<string, string> = {
  '合成一封': '同客户合并发文',
  '一件一封': '单个来文发文',
  '按第一联系人合成': '同客户第一联系人合并发文'
}
const STYLE_FIELD_LABEL = '发文方式'
const STYLE_NAME_LABELS = new Set([
  '同客户合并发文',
  '单个来文发文',
  '同客户第一联系人合并发文',
  ...Object.keys(LEGACY_STYLE_LABELS)
])
const LEGACY_STYLE_DETAILS = new Set([
  '具体用哪一种，在客户里选。这里改的是你看到的名字。',
  '客户里选的就是下面这几种。每一种的名字直接写出来。'
])
const PCT_STYLE_DETAIL = '这一条用同客户合并发文。同一客户的几件合成一封。'

function spellStyleNames(flow: WorkflowDefinition): boolean {
  let changed = false
  for (const step of flow.steps) {
    if ((step.skillId === 'send-style' || step.id === 'mail-style') && LEGACY_STYLE_DETAILS.has(step.detail.trim())) {
      step.detail = PCT_STYLE_DETAIL
      changed = true
    }
    for (const param of step.params) {
      if (!isStyleLabelParam(param.id)) continue
      if (!param.hidden && STYLE_NAME_LABELS.has(param.label.trim()) && param.label !== STYLE_FIELD_LABEL) {
        param.label = STYLE_FIELD_LABEL
        changed = true
      }
      if (!param.hidden && param.help.trim() === '客户看到这个名字。') {
        param.help = '从名单里点一种。'
        changed = true
      }
      const stored = step.params.find(item => item.id === styleValueParamId(param.id))?.value ?? ''
      const official = styleLabelFor(selectedStyleValue(param.value, stored))
      if (official && param.value !== official) {
        param.value = official
        changed = true
      }
    }
  }
  return changed
}

function openFlow(flow: WorkflowDefinition, view?: WorkflowViewTab): void {
  const next = cloneWorkflow(flow)
  const changed = isSystemWorkflow(next) ? false : spellStyleNames(next)
  replaceDraft(next, changed)
  const target = resolveView(next.id, {
    requested: view,
    available: availableFlowViews(next),
    fallback: 'steps'
  })
  selectedId.value = resolveStep(next.id, next.steps.map(step => step.id))
  notice.value = ''
  flowView.value = target
  rememberView(next.id, target)
  if (selectedId.value) rememberStep(next.id, selectedId.value)
  recordWorkflowVisit(next.id)
  screen.value = 'flow'
}

function openToolWorkspace(target: WorkflowToolTarget, view?: 'guide' | 'use'): void {
  const nextView = resolveView(target, {
    requested: view,
    available: ['guide', 'use'],
    fallback: TOOL_DEFAULT_VIEWS[target]
  })
  toolViews[target].value = nextView
  rememberView(target, nextView)
  recordWorkflowVisit(target)
  screen.value = target
}

async function backToSea(): Promise<void> {
  if (dirty.value) {
    const ok = await confirmDialog({
      title: '先不保存？',
      message: '这一条还有没保存的修改。回到工作流后，这些修改就丢掉了。',
      confirmLabel: '回到工作流'
    })
    if (!ok) return
  }
  replaceDraft(null, false)
  screen.value = 'sea'
}

function openOcean(): void {
  picked.value = []
  newName.value = ''
  newCategory.value = UNCATEGORIZED
  newCustomers.value = ''
  newAliases.value = ''
  oceanNotice.value = ''
  screen.value = 'ocean'
}

function toggleSkill(id: string): void {
  const index = picked.value.indexOf(id)
  picked.value = index >= 0 ? picked.value.filter(item => item !== id) : [...picked.value, id]
}

async function createFromOcean(): Promise<void> {
  if (handoffSession.value || creating.value) return
  if (!picked.value.length) {
    oceanNotice.value = '先从海洋里挑至少一件事。'
    return
  }
  creating.value = true
  try {
    const created = workflowFromSkills(newName.value, picked.value, catalog.value.workflows.map(item => item.id))
    created.workspace = { categoryId: newCategory.value, customerNames: workflowMetadataList(newCustomers.value),
      aliases: workflowMetadataList(newAliases.value) }
    const saved = await saveWorkflowCatalog({ workflows: [...catalog.value.workflows, created] })
    catalog.value = saved
    const next = saved.workflows.find(item => item.id === created.id) ?? created
    openFlow(next)
  } finally {
    creating.value = false
  }
}

async function save(): Promise<void> {
  if (handoffSession.value || !draft.value || saving.value || isSystemWorkflow(draft.value)) return
  saving.value = true
  notice.value = ''
  const savedId = draft.value.id
  try {
    const current = cloneCatalog(catalog.value)
    const index = current.workflows.findIndex(item => item.id === savedId)
    if (index >= 0) current.workflows[index] = draft.value
    else current.workflows.push(draft.value)
    const saved = await saveWorkflowCatalog(current)
    catalog.value = saved
    const next = saved.workflows.find(item => item.id === savedId) ?? null
    if (next && screen.value === 'flow') {
      const keep = selectedId.value
      replaceDraft(cloneWorkflow(next), false)
      selectedId.value = next.steps.some(step => step.id === keep) ? keep : (next.steps[0]?.id ?? '')
    }
    notice.value = savedId === 'pct-reminder'
      ? '已保存。读表格和对信的种类，会按这里的写法走。'
      : '已保存。这条先记在这里，客户里现在自动用的仍是 PCT提醒。'
  } finally {
    saving.value = false
  }
}

async function copyFlow(flow: WorkflowDefinition): Promise<void> {
  if (handoffSession.value) return
  const created = duplicateWorkflow(
    flow,
    catalog.value.workflows.map(item => item.id),
    catalog.value.workflows.map(item => item.label)
  )
  const metadata = registry.value.get(flow.id)?.metadata
  if (metadata) {
    created.workspace = { categoryId: metadata.categoryId, customerNames: metadata.customerNames, aliases: metadata.aliases }
  }
  const ok = await confirmDialog({
    title: '创建副本',
    message: `按「${flow.label}」创建「${created.label}」？创建后会出现在知识海洋里。`,
    confirmLabel: '创建'
  })
  if (!ok) return
  const saved = await saveWorkflowCatalog({ workflows: [...catalog.value.workflows, created] })
  catalog.value = saved
  replaceDraft(null, false)
  screen.value = 'sea'
}

async function removeFlow(flow: WorkflowDefinition): Promise<void> {
  if (isSystemWorkflow(flow)) return
  const ok = await confirmDialog({
    title: '拿掉这条',
    message: `拿掉「${flow.label}」？`,
    confirmLabel: '拿掉'
  })
  if (!ok) return
  const saved = await saveWorkflowCatalog({
    workflows: catalog.value.workflows.filter(item => item.id !== flow.id)
  })
  catalog.value = saved
  forgetWorkflow(flow.id)
  await workspacePreferences.update(current => removeWorkflowReferences(current, flow.id)).catch(() => undefined)
}

async function removeStep(id: string): Promise<void> {
  if (!draft.value || isBuiltinStep(id)) return
  const step = draft.value.steps.find(item => item.id === id)
  const ok = await confirmDialog({
    title: '拿掉这一步',
    message: `拿掉「${step?.title || '这一步'}」？保存之后才会写上。`,
    confirmLabel: '拿掉'
  })
  if (!ok || !draft.value) return
  draft.value.steps = draft.value.steps.filter(item => item.id !== id)
  if (selectedId.value === id) selectedId.value = draft.value.steps[0]?.id ?? ''
}

function addSkillStep(skillId: string): void {
  if (!draft.value || isSystemWorkflow(draft.value)) return
  const step = workflowFromSkills('临时', [skillId], []).steps[0]
  if (!step) return
  step.id = nextExtraId(draft.value.steps.map(item => item.id), 'step')
  draft.value.steps.push(step)
  selectedId.value = step.id
}

function moveStep(id: string, direction: -1 | 1): void {
  if (!draft.value || isSystemWorkflow(draft.value)) return
  const index = draft.value.steps.findIndex(step => step.id === id)
  const target = index + direction
  if (index < 0 || target < 0 || target >= draft.value.steps.length) return
  const steps = [...draft.value.steps]
  const [item] = steps.splice(index, 1)
  if (!item) return
  steps.splice(target, 0, item)
  draft.value.steps = steps
}

function addNote(step: WorkflowStep): void {
  if (isSystemWorkflow(draft.value)) return
  step.params.push({
    id: nextExtraId(step.params.map(item => item.id), 'param'),
    label: '再记一笔',
    value: '',
    help: ''
  })
}

function removeNote(step: WorkflowStep, id: string): void {
  step.params = step.params.filter(item => item.id !== id)
}

function skillTitle(step: WorkflowStep): string {
  return stepCaption(step)
}

function isIdChoice(id: string): boolean {
  return ID_CHOICES.has(id)
}

function isMailTypeParam(id: string): boolean {
  return id === 'customer_type_id' || id === 'our_type_id'
}

function isListedChoice(id: string): boolean {
  return LISTED_CHOICES.has(id)
}

function showsText(id: string): boolean {
  return !isIdChoice(id) && !isListedChoice(id) && id !== 'review_label' && id !== 'proc_label' && !isStyleLabelParam(id)
}

function shownTypeId(param: WorkflowParam): string {
  if (param.value.trim()) return param.value
  if (param.id === 'customer_type_id') return matchedMail.value.customerVolume?.id ?? ''
  if (param.id === 'our_type_id') return matchedMail.value.ourVolumeShenzhen?.id ?? ''
  return ''
}

function surfaceOptions(current: string): ChoiceOption[] {
  const options = querySurfaces.value.map(item => ({ value: item.label, label: item.label }))
  const saved = current.trim()
  if (saved && !options.some(item => item.value === saved)) options.unshift({ value: saved, label: saved })
  return options
}

function hiddenName(id: string): string {
  const key = id === 'customer_type_id' ? 'customer_type_name' : id === 'our_type_id' ? 'our_type_name' : 'sender_mailset_label'
  return selected.value?.params.find(item => item.id === key)?.value ?? ''
}

function treeOptionsFor(param: WorkflowParam): TreeOption[] {
  return mailTypeTreeOptions({
    nodes: mailTypes.value,
    currentId: param.value,
    currentName: hiddenName(param.id)
  })
}

function procTreeFor(param: WorkflowParam): { options: TreeOption[]; selectedId: string } {
  return procTreeOptions(procs.value, param.value)
}

function hiddenStyle(labelId: string): string {
  const key = styleValueParamId(labelId)
  return selected.value?.params.find(item => item.id === key)?.value ?? ''
}

function shownStyle(param: WorkflowParam): string {
  return selectedStyleValue(param.value, hiddenStyle(param.id))
}

function styleOptionsFor(param: WorkflowParam): ChoiceOption[] {
  const options = mailStyleChoiceOptions()
  const current = shownStyle(param)
  if (current && !options.some(item => item.value === current)) {
    options.unshift({ value: current, label: param.value.trim() || styleLabelFor(current) || current })
  }
  return options
}

function chooseStyle(param: WorkflowParam, code: string): void {
  const label = styleLabelFor(code) || styleOptionsFor(param).find(item => item.value === code)?.label || ''
  if (!label || !selected.value) return
  param.value = label
  const hidden = selected.value.params.find(item => item.id === styleValueParamId(param.id))
  if (hidden) hidden.value = code
}

function optionsFor(param: WorkflowParam): ChoiceOption[] {
  if (isMailTypeParam(param.id) || param.id === 'proc_label' || isStyleLabelParam(param.id) || param.id === 'review_label') return []
  if (param.id === 'surface_label') return surfaceOptions(param.value)
  if (param.id === 'sender_mailset') {
    const remembered = rules.value?.defaultSender
    return senderChoiceOptions({
      senders: senders.value,
      remembered: remembered ? { id: remembered.mailsetId, label: remembered.label } : null,
      currentId: param.value,
      currentName: hiddenName(param.id)
    })
  }
  return []
}

function chooseChoice(param: WorkflowParam, value: string): void {
  param.value = value
  const key = param.id === 'customer_type_id'
    ? 'customer_type_name'
    : param.id === 'our_type_id'
      ? 'our_type_name'
      : param.id === 'sender_mailset'
        ? 'sender_mailset_label'
        : ''
  if (!key || !selected.value) return
  const hidden = selected.value.params.find(item => item.id === key)
  if (!hidden) return
  if (!value) {
    hidden.value = ''
    return
  }
  if (param.id === 'sender_mailset') {
    hidden.value = senders.value.find(item => item.id === value)?.label
      || (rules.value?.defaultSender?.mailsetId === value ? rules.value.defaultSender.label : '')
      || hidden.value
    return
  }
  hidden.value = mailTypes.value.find(item => item.id === value)?.name
    || rules.value?.mappings.find(item => item.mailTypeId === value)?.mailTypeName
    || hidden.value
}

function chooseProc(param: WorkflowParam, id: string): void {
  if (!id || id.startsWith('saved:')) return
  const node = procs.value.find(item => item.id === id)
  if (!node) return
  const parents = new Set(procs.value.map(item => item.parentId).filter((item): item is string => Boolean(item)))
  if (parents.has(node.id)) return
  param.value = node.label
}

function handleWorkflowOpen(record: WorkflowRecord, intent: 'open' | 'use' | 'guide' | 'copy' | 'remove'): void {
  const entry = record.entry
  const view = intent === 'use' || intent === 'guide' ? intent : undefined
  if (view === 'use' && !entry.supportsExecution || view === 'guide' && !entry.supportsGuide) return
  if (entry.entryType === 'tool') {
    if (intent === 'copy' || intent === 'remove') return
    openToolWorkspace(entry.target, view)
  } else {
    const flow = catalog.value.workflows.find(item => item.id === entry.target)
    if (!flow) return
    if (intent === 'copy') { if (entry.supportsCopy) void copyFlow(flow); return }
    if (intent === 'remove') { if (entry.supportsDelete) void removeFlow(flow); return }
    openFlow(flow, view)
  }
  if (intent === 'open' || intent === 'use') void workspacePreferences.recordUse(entry.workflowId).catch(() => undefined)
}
</script>

<template>
  <div v-show="deskRestored" class="workflow-page-root" :data-ocean-mode="oceanMode">
  <div
    class="workflow-main"
    :class="{ 'is-hidden-pane': mainScreenHidden }"
    :inert="mainScreenHidden"
    :aria-hidden="mainScreenHidden ? 'true' : undefined"
  >
    <WorkflowCenter
      ref="workflowCenterRef"
      v-show="oceanVisible" :active="oceanVisible" :building="screen === 'ocean'"
      :registry="registry" :state="workspacePreferences"
      :profile="userOrgProfile" :auto-route-notice="autoRouteNotice"
      @open="handleWorkflowOpen" @create="openOcean" @explore="screen = 'explore'"
      @refresh-profile="workspace.call({ action: 'refreshSession' })"
      @designs-tab-open="personalDesigns.refreshList()"
      @view-change="v => personalDesigns.setDesignsTabActive(v === 'designs')"
    >
      <template #designs>
        <PersonalDesignsPanel
          :authenticated="Boolean(personalDesigns.trustedScope.value)"
          :items="personalDesigns.listItems.value"
          :total="personalDesigns.listTotal.value"
          :page="personalDesigns.listPage.value"
          :has-more="personalDesigns.listHasMore.value"
          :lifecycle="personalDesigns.listLifecycle.value"
          :search="personalDesigns.listSearch.value"
          :loading="personalDesigns.listLoading.value"
          :error="personalDesigns.listError.value"
          :trials-enabled="designTrials.trialsEnabled.value"
          :releases-enabled="designReleases.releasesEnabled.value"
          :release-summary-by-design-id="designReleases.summaryByDesignId.value"
          @update:lifecycle="val => { personalDesigns.listLifecycle.value = val; void personalDesigns.refreshList(true) }"
          @update:search="val => { personalDesigns.listSearch.value = val; void personalDesigns.refreshList(true) }"
          @change-page="p => { personalDesigns.listPage.value = p; void personalDesigns.refreshList() }"
          @refresh="personalDesigns.refreshList()"
          @edit="head => onOpenSavedDesign(head.designId)"
          @trial="head => designTrials.openTrialForDesign(head.designId)"
          @release-review="head => designReleases.openReviewForDesign(head)"
          @release-history="head => designReleases.openHistory(head.designId)"
          @history="head => personalDesigns.openVersionHistory(head.designId)"
          @locate="head => onLocateDesignInGraph(head)"
          @archive="head => personalDesigns.toggleArchive(head, true)"
          @unarchive="head => personalDesigns.toggleArchive(head, false)"
          @explore="screen = 'explore'"
        />
      </template>
      <template #builder>
        <PageHead
          title="工作流"
          desc="从知识海洋里挑几件会做的事，串成一条你自己的。"
          :art="bg('专注每一次发文，让知识更有力量.png')"
        />
        <section class="card ocean ocean-builder">
          <button type="button" class="workflow-back-btn" @click="screen = 'sea'">回到工作流</button>
          <p class="hint">现在会自己跑起来的，是 PCT提醒、PCT鹏城专案和文件管理。新加的会按你排的步骤保存下来。</p>
          <div class="skill-sea">
            <button
              v-for="skill in SKILLS"
              :key="skill.id"
              type="button"
              class="skill-bubble"
              :class="[skill.tint, { on: picked.includes(skill.id) }]"
              @click="toggleSkill(skill.id)"
            >
              <i v-if="picked.includes(skill.id)">{{ picked.indexOf(skill.id) + 1 }}</i>
              <b>{{ skill.title }}</b>
              <small>{{ skill.blurb }}</small>
            </button>
          </div>
          <label class="ocean-name">给这条起个名字
            <input v-model="newName" type="text" maxlength="40" placeholder="我的工作流" />
          </label>
          <WorkflowMetadataFields :categories="WORKFLOW_CATEGORIES" v-model:category="newCategory"
            v-model:customers="newCustomers" v-model:aliases="newAliases" />
          <div class="flow-actions">
            <button type="button" class="solid" :disabled="creating" @click="createFromOcean">{{ creating ? '正在放进去…' : '放进我的工作流' }}</button>
          </div>
          <p v-if="oceanNotice" class="hint">{{ oceanNotice }}</p>
        </section>
      </template>
    </WorkflowCenter>

    <WorkflowWorkspace
      v-if="screen === 'flow' && draft"
      :workflow-id="draft.id"
      :active="screen === 'flow'"
      v-model:view="flowView"
      :title="draft.label"
      :description="draft.summary"
      :guide="flowGuideFor(draft)"
      :art="bg('让重复工作变简单.png')"
      :show-steps="true"
      :show-guide="Boolean(flowGuideFor(draft))"
      :show-use="canUseFlow(draft)"
      :lazy-use="true"
      tabs-class="flow-view-tabs"
      @back="backToSea"
    >
      <template #header>
        <PageHead v-if="locked" :title="draft.label" :desc="draft.summary" :art="bg('让重复工作变简单.png')">
          <button type="button" class="workflow-back-btn" @click="backToSea">回到工作流</button>
        </PageHead>
        <header v-else class="page-head flow-head">
          <Bunny />
          <div class="flow-head-fields">
            <button type="button" class="workflow-back-btn" @click="backToSea">回到工作流</button>
            <label>名字
              <input v-model="draft.label" type="text" maxlength="40" />
            </label>
            <label>这句话怎么介绍
              <input v-model="draft.summary" type="text" maxlength="400" />
            </label>
          </div>
          <WorkflowMetadataFields :categories="WORKFLOW_CATEGORIES" v-model:category="metadataCategory"
            :customers="metadataCustomers" :aliases="metadataAliases"
            @update:customers="value => { metadataCustomers = value; updateDraftMetadata({ customerNames: workflowMetadataList(value) }) }"
            @update:aliases="value => { metadataAliases = value; updateDraftMetadata({ aliases: workflowMetadataList(value) }) }" />
          <img class="page-art" :src="bg('专注每一次发文，让知识更有力量.png')" alt="" />
        </header>
      </template>
      <template #steps>
    <section class="card flow-preview">
      <div class="section-heading">
        <strong>全局预览</strong>
        <button type="button" class="text-button" @click="previewOpen = !previewOpen">{{ previewOpen ? '收起' : '展开' }}</button>
      </div>
      <div v-show="previewOpen" class="flow-preview-host">
        <template v-for="(piece, index) in previewPieces" :key="piece.stepId">
          <span v-if="index" class="flow-preview-arrow" aria-hidden="true">→</span>
          <div v-if="piece.arms" class="flow-preview-fork">
            <button type="button" class="flow-preview-node" :class="{ on: selectedId === piece.stepId }" @click="selectedId = piece.stepId">
              <b>{{ piece.lines[0] }}</b>
            </button>
            <span class="flow-preview-arrow" aria-hidden="true">→</span>
            <div class="flow-preview-arms">
              <span v-for="arm in piece.arms" :key="arm[0]" class="flow-preview-node arm">
                <b>{{ arm[0] }}</b>
                <small>{{ arm[1] }}</small>
              </span>
            </div>
          </div>
          <button v-else type="button" class="flow-preview-node" :class="{ on: selectedId === piece.stepId }" @click="selectedId = piece.stepId">
            <b>{{ piece.lines[0] }}</b>
            <small v-for="line in piece.lines.slice(1)" :key="line">{{ line }}</small>
          </button>
        </template>
      </div>
    </section>
    <div class="flow-board">
      <div class="flow-steps">
        <template v-for="(step, index) in draft.steps" :key="step.id">
          <button type="button" class="flow-node" :class="[skillTint(step.skillId), { on: step.id === selectedId }]" @click="selectedId = step.id">
            <span>{{ index + 1 }}</span>
            <b>{{ step.title }}</b>
            <small>{{ skillTitle(step) }}</small>
          </button>
          <div v-if="index < draft.steps.length - 1" class="flow-link" aria-hidden="true">♥</div>
        </template>
        <p v-if="draft.steps.length === 0" class="hint">还没有步骤。在右边挑一件事加上。</p>
      </div>
      <section class="card flow-editor">
        <template v-if="selected">
          <h2>{{ selected.title }}</h2>
          <p v-if="locked" class="hint">系统自带的不能改。要调整，先复制一份副本。</p>
          <label>这一步叫什么 <input v-model="selected.title" type="text" maxlength="40" :disabled="locked" /></label>
          <label>它做什么 <textarea v-model="selected.detail" maxlength="800" :disabled="locked" /></label>
          <p v-if="stepHasChoice && choiceNotice" class="hint">{{ choiceNotice }}</p>
          <button v-if="stepHasChoice" type="button" class="flow-text" @click="loadChoices(true)">重新读取名单</button>
          <div v-for="param in visibleParams" :key="param.id" class="flow-param">
            <input v-model="param.label" type="text" maxlength="40" aria-label="叫什么" placeholder="叫什么" :disabled="locked" />
            <div class="flow-value">
              <template v-if="isMailTypeParam(param.id)">
                <MailTypeTreeSelect
                  :model-value="shownTypeId(param)"
                  :options="treeOptionsFor(param)"
                  :disabled="locked || mailTypes.length === 0"
                  placeholder="点一种发文类型"
                  @update:model-value="chooseChoice(param, String($event))"
                />
              </template>
              <MailTypeTreeSelect
                v-else-if="param.id === 'proc_label'"
                :model-value="procTreeFor(param).selectedId"
                :options="procTreeFor(param).options"
                :disabled="locked || procs.length === 0"
                leaves-only
                placeholder="从事项里点一个具体的"
                empty-text="没有匹配的事项。"
                search-label="搜索事项"
                @update:model-value="chooseProc(param, String($event))"
              />
              <ThemeSelect
                v-else-if="isStyleLabelParam(param.id)"
                :model-value="shownStyle(param)"
                :options="styleOptionsFor(param)"
                :disabled="locked"
                placeholder="点一种发文方式"
                empty-text="发文方式还没读到。"
                @update:model-value="chooseStyle(param, String($event))"
              />
              <input
                v-else-if="param.id === 'review_label'"
                :value="rules?.defaultReviewer?.name ? '发文映射默认审核人：' + rules.defaultReviewer.name : '请先在发文映射中配置默认审核人'"
                readonly
                aria-label="默认审核人来源"
              />
              <ThemeSelect
                v-else-if="isListedChoice(param.id)"
                :model-value="param.value"
                :options="optionsFor(param)"
                :disabled="locked"
                placeholder="点一个"
                empty-text="还没有可点的项。"
                @update:model-value="param.id === 'surface_label' ? param.value = String($event) : chooseChoice(param, String($event))"
              />
              <input v-if="showsText(param.id)" v-model="param.value" type="text" maxlength="200" aria-label="写成" placeholder="写成" :disabled="locked" />
              <button v-if="isExtraParam(param.id) && !locked" type="button" class="flow-text" @click="removeNote(selected, param.id)">拿掉</button>
            </div>
            <input v-model="param.help" class="help" type="text" maxlength="400" aria-label="说明" placeholder="给看的人一句说明" :disabled="locked" />
            <p v-if="paramWarning(param)" class="hint warn">{{ paramWarning(param) }}</p>
          </div>
          <div v-if="!locked" class="flow-actions">
            <button type="button" class="ghost" :disabled="draft.steps[0]?.id === selected.id" @click="moveStep(selected.id, -1)">上移</button>
            <button type="button" class="ghost" :disabled="draft.steps[draft.steps.length - 1]?.id === selected.id" @click="moveStep(selected.id, 1)">下移</button>
            <button v-if="!isBuiltinStep(selected.id)" type="button" class="ghost" @click="removeStep(selected.id)">拿掉这一步</button>
            <button type="button" class="flow-text" @click="addNote(selected)">再记一笔</button>
          </div>
        </template>
        <template v-if="!locked">
          <h3>开放能力组合模板（V3.1）</h3>
          <div class="flow-actions">
            <button type="button" class="ghost" @click="applyStarterPipeline('scenario-a')">套用场景A：查询过滤去重导出 Excel</button>
            <button type="button" class="ghost" @click="applyStarterPipeline('scenario-b')">套用场景B：文件解析与文号核对</button>
          </div>
        </template>
        <WorkflowCapabilityEditor
          v-if="!locked || hasCapabilitySteps(draft)"
          :workflow="draft"
          :selected-step="selected"
          :locked="locked"
          mode="edit"
          @update="dirty = true"
          @add-step="addCapabilityStep"
          @update-bindings="(stepId, bindings) => { const target = draft?.steps.find(s => s.id === stepId); if (target) { target.bindings = bindings; dirty = true } }"
          @update-inputs="inputs => { if (draft) { draft.inputs = inputs; dirty = true } }"
        />
        <template v-if="!locked">
          <h3>再加一件会做的事</h3>
          <div class="skill-sea slim">
            <button v-for="skill in SKILLS" :key="skill.id" type="button" class="skill-bubble" :class="skill.tint" @click="addSkillStep(skill.id)">
              <b>{{ skill.title }}</b>
              <small>{{ skill.blurb }}</small>
            </button>
          </div>
        </template>
        <div class="flow-actions">
          <button type="button" class="ghost" @click="copyFlow(draft)">复制副本</button>
          <button v-if="!locked" type="button" class="solid" :disabled="saving" @click="save">{{ saving ? '正在保存…' : '保存' }}</button>
          <span v-if="dirty" class="hint">还有没保存的修改。</span>
        </div>
        <p v-if="notice" class="hint">{{ notice }}</p>
      </section>
    </div>
      </template>
      <WorkflowCapabilityEditor
        v-if="hasCapabilitySteps(draft)"
        :workflow="draft"
        mode="run"
      />
      <WorkflowMailEntry
        v-else
        :key="draft.id"
        :locked-workflow-id="draft.id"
        :customers="workspaceCustomers"
        :rules="rules"
        :operator-id="workspaceOperatorId"
        :mail-types="mailTypes"
        :senders="mailSenders"
        :signature-name="signatureName"
        :signature-text="signatureText"
        :catalog="catalog"
      />
    </WorkflowWorkspace>
  </div>
  <div v-if="hagueMounted" class="workflow-hague" :class="{ 'is-hidden-pane': screen !== 'hague' }"
    :inert="screen !== 'hague'" :aria-hidden="screen !== 'hague' ? 'true' : undefined">
    <WorkflowWorkspace
      workflow-id="hague"
      :active="screen === 'hague'"
      v-model:view="hagueView" :title="registry.get('hague')?.metadata.title ?? ''"
      :description="registry.get('hague')?.metadata.description"
      :guide="hagueGuide" :art="bg('让重复工作变简单.png')" @back="screen = 'sea'"
    >
      <HaguePage embedded :is-active="screen === 'hague' && hagueView === 'use'" />
    </WorkflowWorkspace>
  </div>
  <div
    v-if="jihuaMounted"
    class="workflow-jihua"
    :class="{ 'is-hidden-pane': screen !== 'jihua' }"
    :inert="screen !== 'jihua'"
    :aria-hidden="screen !== 'jihua' ? 'true' : undefined"
  >
    <WorkflowWorkspace
      workflow-id="jihua"
      :active="screen === 'jihua'"
      v-model:view="jihuaView" :title="registry.get('jihua')?.metadata.title ?? ''"
      :description="registry.get('jihua')?.metadata.description"
      :guide="jihuaGuide" :art="bg('让重复工作变简单.png')" @back="screen = 'sea'"
    >
      <JihuaUploadPage embedded @back="screen = 'sea'" />
    </WorkflowWorkspace>
  </div>
  <div
    v-if="billingMounted"
    class="workflow-billing"
    :class="{ 'is-hidden-pane': screen !== 'billing' }"
    :inert="screen !== 'billing'"
    :aria-hidden="screen !== 'billing' ? 'true' : undefined"
  >
    <WorkflowWorkspace
      workflow-id="billing"
      :active="screen === 'billing'"
      v-model:view="billingView" :title="registry.get('billing')?.metadata.title ?? ''"
      :description="registry.get('billing')?.metadata.description"
      :guide="billingGuide" :art="bg('让重复工作变简单.png')" @back="screen = 'sea'"
    >
      <BillingWorkflowPage embedded :is-active="screen === 'billing' && billingView === 'use'" @back="screen = 'sea'" />
    </WorkflowWorkspace>
  </div>
  <div
    v-if="pctNoticeMounted"
    class="workflow-pct-notice"
    :class="{ 'is-hidden-pane': screen !== 'pctNotice' }"
    :inert="screen !== 'pctNotice'"
    :aria-hidden="screen !== 'pctNotice' ? 'true' : undefined"
  >
    <WorkflowWorkspace
      workflow-id="pctNotice"
      :active="screen === 'pctNotice'"
      v-model:view="pctNoticeView" :title="registry.get('pctNotice')?.metadata.title ?? ''"
      :description="registry.get('pctNotice')?.metadata.description"
      :guide="pctNoticeGuide" :art="bg('让重复工作变简单.png')" @back="screen = 'sea'"
    >
      <PctNoticeWorkflowPage embedded :is-active="screen === 'pctNotice' && pctNoticeView === 'use'" @back="screen = 'sea'" />
    </WorkflowWorkspace>
  </div>
  <div
    v-if="feeReduceMounted"
    class="workflow-fee-reduce"
    :class="{ 'is-hidden-pane': screen !== 'feeReduce' }"
    :inert="screen !== 'feeReduce'"
    :aria-hidden="screen !== 'feeReduce' ? 'true' : undefined"
  >
    <WorkflowWorkspace
      workflow-id="feeReduce"
      :active="screen === 'feeReduce'"
      v-model:view="feeReduceView" :title="registry.get('feeReduce')?.metadata.title ?? ''"
      :description="registry.get('feeReduce')?.metadata.description"
      :guide="feeReduceGuide" :art="bg('让重复工作变简单.png')" @back="screen = 'sea'"
    >
      <FeeReduceWorkflowPage embedded :is-active="screen === 'feeReduce' && feeReduceView === 'use'" @back="screen = 'sea'" />
    </WorkflowWorkspace>
  </div>
  <div
    v-if="mismatchCheckMounted"
    class="workflow-mismatch-check"
    :class="{ 'is-hidden-pane': screen !== 'mismatchCheck' }"
    :inert="screen !== 'mismatchCheck'"
    :aria-hidden="screen !== 'mismatchCheck' ? 'true' : undefined"
  >
    <WorkflowWorkspace
      workflow-id="mismatchCheck"
      :active="screen === 'mismatchCheck'"
      v-model:view="mismatchCheckView" :title="registry.get('mismatchCheck')?.metadata.title ?? ''"
      :description="registry.get('mismatchCheck')?.metadata.description"
      :guide="mismatchCheckGuide" :art="bg('让重复工作变简单.png')" @back="screen = 'sea'"
    >
      <MismatchCheckWorkflowPage embedded :is-active="screen === 'mismatchCheck' && mismatchCheckView === 'use'" @back="screen = 'sea'" />
    </WorkflowWorkspace>
  </div>
  <div
    v-if="geelyProposalMounted"
    class="workflow-geely-proposal"
    :class="{ 'is-hidden-pane': screen !== 'geelyProposal' }"
    :inert="screen !== 'geelyProposal'"
    :aria-hidden="screen !== 'geelyProposal' ? 'true' : undefined"
  >
    <WorkflowWorkspace
      workflow-id="geelyProposal"
      :active="screen === 'geelyProposal'"
      v-model:view="geelyProposalView" :title="registry.get('geelyProposal')?.metadata.title ?? ''"
      :description="registry.get('geelyProposal')?.metadata.description"
      :guide="geelyProposalGuide" :art="bg('让重复工作变简单.png')" @back="screen = 'sea'"
    >
      <GeelyProposalWorkflowPage embedded :is-active="screen === 'geelyProposal' && geelyProposalView === 'use'" @back="screen = 'sea'" />
    </WorkflowWorkspace>
  </div>
  <div
    v-if="cmbTransferMounted"
    class="workflow-cmb-transfer"
    :class="{ 'is-hidden-pane': screen !== 'cmbTransfer' }"
    :inert="screen !== 'cmbTransfer'"
    :aria-hidden="screen !== 'cmbTransfer' ? 'true' : undefined"
  >
    <WorkflowWorkspace
      workflow-id="cmbTransfer"
      :active="screen === 'cmbTransfer'"
      v-model:view="cmbTransferView" :title="registry.get('cmbTransfer')?.metadata.title ?? ''"
      :description="registry.get('cmbTransfer')?.metadata.description"
      :guide="cmbTransferGuide" :art="bg('让重复工作变简单.png')" @back="screen = 'sea'"
    >
      <CmbTransferWorkflowPage embedded :is-active="screen === 'cmbTransfer' && cmbTransferView === 'use'" @back="screen = 'sea'" />
    </WorkflowWorkspace>
  </div>
  <div
    v-if="tclTransferMounted"
    class="workflow-tcl-transfer"
    :class="{ 'is-hidden-pane': screen !== 'tclTransfer' }"
    :inert="screen !== 'tclTransfer'"
    :aria-hidden="screen !== 'tclTransfer' ? 'true' : undefined"
  >
    <WorkflowWorkspace
      workflow-id="tclTransfer"
      :active="screen === 'tclTransfer'"
      v-model:view="tclTransferView" :title="registry.get('tclTransfer')?.metadata.title ?? ''"
      :description="registry.get('tclTransfer')?.metadata.description"
      :guide="tclTransferGuide" :art="bg('让重复工作变简单.png')" @back="screen = 'sea'"
    >
      <TclTransferWorkflowPage embedded :is-active="screen === 'tclTransfer' && tclTransferView === 'use'" @back="screen = 'sea'" />
    </WorkflowWorkspace>
  </div>
  <div
    v-if="qihu360WorkspaceMounted"
    class="workflow-qihu360-workspace"
    :class="{ 'is-hidden-pane': screen !== 'qihu360Workspace' }"
    :inert="screen !== 'qihu360Workspace'"
    :aria-hidden="screen !== 'qihu360Workspace' ? 'true' : undefined"
  >
    <WorkflowWorkspace
      workflow-id="qihu360Workspace"
      :active="screen === 'qihu360Workspace'"
      v-model:view="qihu360WorkspaceView" :title="registry.get('qihu360Workspace')?.metadata.title ?? ''"
      :description="registry.get('qihu360Workspace')?.metadata.description"
      :guide="qihu360WorkspaceGuide" :art="bg('让重复工作变简单.png')" @back="screen = 'sea'"
    >
      <Qihu360WorkspacePage
        embedded
        :is-active="screen === 'qihu360Workspace' && qihu360WorkspaceView === 'use'"
        :initial-mode="qihu360WorkspaceMode"
        @mode-change="qihu360WorkspaceMode = $event"
        @back="screen = 'sea'"
      />
    </WorkflowWorkspace>
  </div>
  <div
    v-if="yunnanGridProposalMounted"
    class="workflow-yunnan-grid-proposal"
    :class="{ 'is-hidden-pane': screen !== 'yunnanGridProposal' }"
    :inert="screen !== 'yunnanGridProposal'"
    :aria-hidden="screen !== 'yunnanGridProposal' ? 'true' : undefined"
  >
    <WorkflowWorkspace
      workflow-id="yunnanGridProposal"
      :active="screen === 'yunnanGridProposal'"
      v-model:view="yunnanGridProposalView" :title="registry.get('yunnanGridProposal')?.metadata.title ?? ''"
      :description="registry.get('yunnanGridProposal')?.metadata.description"
      :guide="yunnanGridProposalGuide" :art="bg('让重复工作变简单.png')" @back="screen = 'sea'"
    >
      <YunnanGridProposalWorkflowPage embedded :is-active="screen === 'yunnanGridProposal' && yunnanGridProposalView === 'use'" @back="screen = 'sea'" />
    </WorkflowWorkspace>
  </div>
  <div
    v-if="lawArticleRemarksMounted"
    :class="{ 'is-hidden-pane': screen !== 'lawArticleRemarks' }"
    :inert="screen !== 'lawArticleRemarks'"
    :aria-hidden="screen !== 'lawArticleRemarks' ? 'true' : undefined"
  >
    <WorkflowWorkspace
      workflow-id="lawArticleRemarks"
      :active="screen === 'lawArticleRemarks'"
      v-model:view="lawArticleRemarksView"
      :title="registry.get('lawArticleRemarks')?.metadata.title ?? ''"
      :description="registry.get('lawArticleRemarks')?.metadata.description"
      :guide="lawArticleRemarksGuide" :art="bg('让重复工作变简单.png')" @back="screen = 'sea'"
    >
      <LawRemarksWorkflowPage :is-active="screen === 'lawArticleRemarks' && lawArticleRemarksView === 'use'" />
    </WorkflowWorkspace>
  </div>
  <div
    v-if="agentQuotaMounted"
    class="workflow-agent-quota"
    :class="{ 'is-hidden-pane': screen !== 'agentQuota' }"
    :inert="screen !== 'agentQuota'"
    :aria-hidden="screen !== 'agentQuota' ? 'true' : undefined"
  >
    <WorkflowWorkspace
      workflow-id="agentQuota"
      :active="screen === 'agentQuota'"
      v-model:view="agentQuotaView"
      :title="registry.get('agentQuota')?.metadata.title ?? ''"
      :description="registry.get('agentQuota')?.metadata.description"
      :guide="agentQuotaGuide" :art="bg('让重复工作变简单.png')" @back="screen = 'sea'"
    >
      <AgentQuotaWorkflowPage embedded :is-active="screen === 'agentQuota' && agentQuotaView === 'use'" @back="screen = 'sea'" />
    </WorkflowWorkspace>
  </div>
  <div
    v-if="monthlyReportMounted"
    class="workflow-monthly-report"
    :class="{ 'is-hidden-pane': screen !== 'monthlyReport' }"
    :inert="screen !== 'monthlyReport'"
    :aria-hidden="screen !== 'monthlyReport' ? 'true' : undefined"
  >
    <WorkflowWorkspace
      workflow-id="monthlyReport"
      :active="screen === 'monthlyReport'"
      v-model:view="monthlyReportView"
      :title="registry.get('monthlyReport')?.metadata.title ?? ''"
      :description="registry.get('monthlyReport')?.metadata.description"
      :guide="monthlyReportGuide" :art="bg('让重复工作变简单.png')" @back="screen = 'sea'"
    >
      <MonthlyReportWorkflowPage embedded :is-active="screen === 'monthlyReport' && monthlyReportView === 'use'" @back="screen = 'sea'" />
    </WorkflowWorkspace>
  </div>
  <div
    v-if="publicationIntakeMounted"
    class="workflow-publication-intake"
    :class="{ 'is-hidden-pane': screen !== 'publicationIntake' }"
    :inert="screen !== 'publicationIntake'"
    :aria-hidden="screen !== 'publicationIntake' ? 'true' : undefined"
  >
    <WorkflowWorkspace
      workflow-id="publicationIntake"
      :active="screen === 'publicationIntake'"
      v-model:view="publicationIntakeView"
      :title="registry.get('publicationIntake')?.metadata.title ?? ''"
      :description="registry.get('publicationIntake')?.metadata.description"
      :guide="publicationIntakeGuide" :art="bg('让重复工作变简单.png')" @back="screen = 'sea'"
    >
      <PublicationIntakeWorkflowPage embedded :is-active="screen === 'publicationIntake' && publicationIntakeView === 'use'" @back="screen = 'sea'" />
    </WorkflowWorkspace>
  </div>
  <div
    v-if="patentAnnuityVerificationMounted"
    class="workflow-patent-annuity-verification"
    :class="{ 'is-hidden-pane': screen !== 'patentAnnuityVerification' }"
    :inert="screen !== 'patentAnnuityVerification'"
    :aria-hidden="screen !== 'patentAnnuityVerification' ? 'true' : undefined"
  >
    <WorkflowWorkspace
      workflow-id="patent-annuity-verification"
      :active="screen === 'patentAnnuityVerification'"
      v-model:view="patentAnnuityVerificationView"
      :title="registry.get('patent-annuity-verification')?.metadata.title ?? ''"
      :description="registry.get('patent-annuity-verification')?.metadata.description"
      :guide="patentAnnuityGuide" :art="bg('让重复工作变简单.png')" @back="screen = 'sea'"
    >
      <PatentAnnuityWorkflowPage embedded :is-active="screen === 'patentAnnuityVerification' && patentAnnuityVerificationView === 'use'" @back="screen = 'sea'" />
    </WorkflowWorkspace>
  </div>
  <div
    v-if="screen === 'explore'"
    v-show="!handoffSession && (!personalDesigns.designSession.value || designInspectingGraphWithDirtyDraft || Boolean(trialLocateTarget) || Boolean(releaseLocateTarget))"
    class="workflow-knowledge-ocean-explorer"
  >
    <KnowledgeOceanExplorer
      :active="screen === 'explore' && !handoffSession && (!personalDesigns.designSession.value || designInspectingGraphWithDirtyDraft || Boolean(trialLocateTarget) || Boolean(releaseLocateTarget))"
      :handoff-busy="handoffBusy"
      :handoff-submit-error="handoffSubmitError"
      :design-locate-target="personalDesigns.locateTarget.value"
      :trial-locate-target="trialLocateTarget"
      :release-locate-target="releaseLocateTarget"
      @back="onExplorerBack"
      @clear-design-locate="onExplorerClearDesignLocate"
      @clear-trial-locate="clearTrialLocateTarget"
      @clear-release-locate="clearReleaseLocateTarget"
      @request-handoff="handleHandoffRequest"
      @review-context-change="onHandoffReviewContextChange"
      @clear-handoff-error="handoffSubmitError = ''"
      @scope-invalidated="clearHandoffSessionImmediate('')"
      @handoff-gate-disabled="clearHandoffSessionImmediate('交接开关已关闭，已返回知识海洋预演。')"
    />
  </div>
  <div
    v-if="screen === 'explore' && handoffSession"
    class="workflow-handoff-editor-pane"
    data-testid="workflow-handoff-editor"
  >
    <WorkflowWorkspace
      workflow-id=""
      :active="true"
      :show-steps="true"
      :show-guide="false"
      :show-use="false"
      view="steps"
      :title="handoffSession.workflow.label"
      :description="handoffSession.workflow.summary"
      :art="bg('让重复工作变简单.png')"
      @back="requestCloseHandoffEditor"
    >
      <template #steps>
      <section class="card" data-testid="workflow-handoff-banner" role="status" style="margin-bottom:12px;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;border-color:#d97706;">
        <div>
          <strong>来自知识海洋 · 仅本次会话 · 未保存 · 未执行</strong>
          <div style="font-size:12px;opacity:0.85;">临时编辑不会写入工作流目录、本地存储或恢复快照；不支持复制、套用模板、JSON 高级模式或执行。</div>
          <div v-if="designsSaveDisabledReason" class="hint" data-testid="workflow-handoff-save-disabled-reason">{{ designsSaveDisabledReason }}</div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button
            v-if="personalDesigns.designsEnabled.value"
            type="button"
            class="workflow-button workflow-button-primary"
            :disabled="Boolean(designsSaveDisabledReason)"
            data-testid="workflow-handoff-save-design"
            @click="onOpenSaveDesignFromHandoff"
          >保存为设计</button>
          <button
            type="button"
            class="ghost"
            data-testid="workflow-handoff-back"
            @click="requestCloseHandoffEditor"
          >返回知识海洋预演</button>
        </div>
      </section>

      <p v-if="handoffNotice" class="workflow-alarm" data-testid="workflow-handoff-notice" role="alert">{{ handoffNotice }}</p>

      <div v-if="handoffExitConfirmOpen" class="card" data-testid="workflow-handoff-exit-confirm" role="alertdialog" aria-label="放弃临时修改确认" style="margin-bottom:12px;border-color:#dc2626;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;">
        <span>放弃临时编辑并返回原预演？原预演会保留，在这里的修改将丢失。</span>
        <span style="display:flex;gap:8px;">
          <button
            ref="handoffKeepEditingBtn"
            type="button"
            class="workflow-button workflow-button-primary"
            data-testid="workflow-handoff-keep-editing"
            @click="handoffExitConfirmOpen = false"
          >继续编辑</button>
          <button
            type="button"
            class="ghost"
            data-testid="workflow-handoff-discard-exit"
            @click="confirmDiscardHandoffEditor"
          >放弃并返回原预演</button>
        </span>
      </div>

      <div class="flow-board">
        <div class="flow-steps">
          <button
            v-for="(step, index) in handoffSession.workflow.steps"
            :key="step.id"
            type="button"
            class="flow-node"
            :class="{ on: step.id === handoffSelectedStepId }"
            :data-testid="`workflow-handoff-step-${step.id}`"
            @click="handoffSelectedStepId = step.id"
          >
            <span>{{ index + 1 }}</span>
            <b>{{ step.title }}</b>
            <small>{{ step.capabilityId }}</small>
          </button>
          <p v-if="handoffSession.workflow.steps.length === 0" class="hint">当前临时草稿没有步骤。</p>
        </div>

        <section class="card flow-editor">
          <div class="flow-actions" style="margin-bottom:8px;flex-wrap:wrap;">
            <label style="display:flex;flex-direction:column;gap:2px;font-size:12px;flex:1;min-width:180px;">
              临时草稿名称
              <input
                type="text"
                maxlength="80"
                data-testid="workflow-handoff-title-input"
                :value="handoffSession.workflow.label"
                @input="onHandoffUpdateDraftTitle(($event.target as HTMLInputElement).value)"
              />
            </label>
            <label v-if="handoffSelectedStep" style="display:flex;flex-direction:column;gap:2px;font-size:12px;flex:1;min-width:180px;">
              当前步骤名称
              <input
                type="text"
                maxlength="60"
                data-testid="workflow-handoff-step-title-input"
                :value="handoffSelectedStep.title"
                @input="onHandoffUpdateStepTitle(handoffSelectedStep!.id, ($event.target as HTMLInputElement).value)"
              />
            </label>
          </div>
          <div v-if="handoffSelectedStep" class="flow-actions" style="margin-bottom:8px;">
            <button
              type="button"
              class="ghost"
              :disabled="handoffSession.workflow.steps[0]?.id === handoffSelectedStep.id"
              @click="onHandoffMoveStep(handoffSelectedStep.id, -1)"
            >上移</button>
            <button
              type="button"
              class="ghost"
              :disabled="handoffSession.workflow.steps[handoffSession.workflow.steps.length - 1]?.id === handoffSelectedStep.id"
              @click="onHandoffMoveStep(handoffSelectedStep.id, 1)"
            >下移</button>
            <button
              type="button"
              class="ghost"
              data-testid="workflow-handoff-remove-step"
              @click="requestHandoffRemoveStep(handoffSelectedStep.id)"
            >移除步骤</button>
          </div>
          <div
            v-if="handoffPendingRemove"
            class="card"
            data-testid="workflow-handoff-remove-confirm"
            role="alertdialog"
            aria-label="移除步骤影响确认"
            style="margin-bottom:10px;border-color:#dc2626;padding:10px;"
          >
            <div style="font-size:12px;font-weight:600;color:#dc2626;margin-bottom:4px;">确认移除步骤「{{ handoffPendingRemove.preview.stepTitle }}」？</div>
            <p style="font-size:12px;margin:0 0 6px;">{{ handoffPendingRemove.preview.summary }}</p>
            <ul style="margin:0 0 8px 18px;padding:0;font-size:11px;">
              <li v-for="c in handoffPendingRemove.preview.affectedConsumers" :key="`${c.stepId}:${c.parameterKey}`">
                步骤「{{ c.stepTitle }}」({{ c.stepId }}) · 参数「{{ c.parameterLabel }}」({{ c.parameterKey }}) · 原输出 {{ c.outputPath }}
              </li>
            </ul>
            <div style="display:flex;gap:8px;">
              <button
                type="button"
                class="ghost"
                data-testid="workflow-handoff-remove-cancel"
                @click="cancelHandoffRemoveStep"
              >取消</button>
              <button
                type="button"
                class="workflow-button workflow-button-primary"
                data-testid="workflow-handoff-remove-confirm-btn"
                @click="confirmHandoffRemoveStep(handoffPendingRemove.stepId)"
              >确认移除</button>
            </div>
          </div>
          <WorkflowCapabilityEditor
            :workflow="handoffSession.workflow"
            :selected-step="handoffSelectedStep"
            :handoff-mode="true"
            :handoff-diagnostics="handoffAllDiagnostics"
            :handoff-assessment-state="handoffSession.assessmentState"
            :handoff-input-evidence="handoffSession.inputs"
            :handoff-broken-bindings="handoffSelectedBrokenBindings"
            :handoff-step-output-fields="handoffSelectedStepOutputFields"
            mode="edit"
            @add-step="onHandoffAddStep"
            @update-bindings="onHandoffUpdateBindings"
            @bind-param="onHandoffBindParam"
            @update-inputs="onHandoffUpdateInputs"
            @add-input="onHandoffAddInput"
            @rename-input="onHandoffRenameInput"
            @update-input-label="onHandoffUpdateInputLabel"
            @update-input-type="onHandoffUpdateInputType"
            @update-input-required="onHandoffUpdateInputRequired"
            @update-input-fields="onHandoffUpdateInputFields"
            @update-step-output-fields="onHandoffUpdateStepOutputFields"
            @locate-diagnostic="onHandoffLocateDiagnostic"
          />
        </section>
      </div>
      </template>
    </WorkflowWorkspace>
  </div>
  <div
    v-if="screen === 'explore' && personalDesigns.designSession.value && !designInspectingGraphWithDirtyDraft && !trialLocateTarget"
    class="workflow-handoff-editor-pane"
    data-testid="workflow-design-editor"
  >
    <WorkflowWorkspace
      workflow-id=""
      :active="true"
      :show-steps="true"
      :show-guide="false"
      :show-use="false"
      view="steps"
      :title="personalDesigns.designSession.value.editor.workflow.label"
      :description="personalDesigns.designSession.value.design.description || '仅设计 · 暂不可运行'"
      :art="bg('让重复工作变简单.png')"
      @back="requestCloseDesignEditor"
    >
      <template #steps>
        <section class="card" data-testid="workflow-design-banner" role="status" style="margin-bottom:12px;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;border-color:#2563eb;">
          <div>
            <strong>仅设计 · v{{ personalDesigns.designSession.value.design.baseVersion }} · 不可运行</strong>
            <div style="font-size:12px;opacity:0.85;">
              {{
                personalDesigns.designSession.value.design.lifecycle === 'archived'
                  ? '已归档（只读）'
                  : !personalDesigns.designSession.value.design.compatibility.canEdit
                    ? `仅查看（不可续编）：${personalDesigns.designSession.value.design.compatibility.reasons.join('；')}`
                    : personalDesigns.designDirty.value
                      ? '有未保存修改'
                      : '与当前版本一致'
              }}
            </div>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button
              v-if="!designReadOnly"
              type="button"
              class="workflow-button workflow-button-primary"
              data-testid="workflow-design-save-version"
              @click="onOpenSaveDesignFromEditor('append')"
            >保存为 v{{ personalDesigns.designSession.value.design.baseVersion + 1 }}</button>
            <button
              v-if="designTrials.trialsEnabled.value"
              type="button"
              class="workflow-button"
              data-testid="workflow-design-trial-btn"
              :disabled="!personalDesigns.trustedScope.value || personalDesigns.designDirty.value || personalDesigns.designSession.value.design.lifecycle === 'archived' || personalDesigns.designSession.value.design.compatibility.status !== 'compatible' || designTrials.loadingPlan.value"
              :title="!personalDesigns.trustedScope.value ? '请先登录知易通账号' : personalDesigns.designDirty.value ? '请先保存当前修改后再试运行' : personalDesigns.designSession.value.design.lifecycle === 'archived' ? '已归档设计不可试运行' : personalDesigns.designSession.value.design.compatibility.status !== 'compatible' ? '当前版本与能力目录不兼容' : '在本地隔离沙箱中使用合成数据试运行'"
              @click="designTrials.openTrialForDesign(personalDesigns.designSession.value.design.designId)"
            >试运行</button>
            <button
              type="button"
              class="ghost"
              data-testid="workflow-design-history-btn"
              @click="personalDesigns.openVersionHistory(personalDesigns.designSession.value.design.designId)"
            >版本历史</button>
            <button
              type="button"
              class="ghost"
              data-testid="workflow-design-locate-graph"
              @click="onLocateCurrentDesignInGraph"
            >回到图谱</button>
            <button
              type="button"
              class="ghost"
              data-testid="workflow-design-back"
              @click="requestCloseDesignEditor"
            >返回我的设计</button>
          </div>
        </section>

        <DesignConflictBanner
          v-if="personalDesigns.conflict.value"
          :conflict="personalDesigns.conflict.value"
          @load-latest="onDesignLoadLatestFromConflict"
          @save-as-new="onDesignSaveAsNewFromConflict"
          @dismiss="personalDesigns.clearConflict()"
        />

        <div v-if="personalDesigns.unknownCommit.value" class="card" role="alert" style="border-color:#d97706;margin-bottom:12px;padding:10px;">
          <span>{{ personalDesigns.unknownCommit.value.message }}</span>
          <button type="button" class="workflow-button" style="margin-left:8px;" @click="personalDesigns.resolveUnknownCommit()">核对回执</button>
        </div>

        <p v-if="personalDesigns.designNotice.value" class="workflow-alarm" role="alert">{{ personalDesigns.designNotice.value }}</p>

        <div
          v-if="personalDesigns.designExitConfirmOpen.value"
          class="card"
          role="alertdialog"
          aria-label="未保存设计修改确认"
          data-testid="workflow-design-exit-confirm"
          style="margin-bottom:12px;border-color:#dc2626;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;"
        >
          <span>{{ pendingDesignNav?.message ?? '放弃未保存的设计修改并返回「我的设计」？' }}</span>
          <span style="display:flex;gap:8px;flex-wrap:wrap;">
            <button
              ref="designKeepEditingBtn"
              type="button"
              class="workflow-button workflow-button-primary"
              data-testid="workflow-design-keep-editing"
              @click="cancelPendingDesignNav"
            >继续编辑</button>
            <button
              v-if="pendingDesignNav?.allowKeepDraftInGraph"
              type="button"
              class="workflow-button"
              data-testid="workflow-design-keep-and-locate"
              @click="confirmKeepDraftForGraph"
            >保留修改并查看图谱</button>
            <button
              type="button"
              class="ghost"
              data-testid="workflow-design-discard-nav"
              @click="confirmDiscardPendingDesignNav"
            >{{ pendingDesignNav?.discardLabel ?? '放弃并返回' }}</button>
          </span>
        </div>

        <div class="flow-board">
          <div class="flow-steps">
            <button
              v-for="(step, index) in personalDesigns.designSession.value.editor.workflow.steps"
              :key="step.id"
              type="button"
              class="flow-node"
              :class="{ on: step.id === designSelectedStepId }"
              @click="designSelectedStepId = step.id"
            >
              <span>{{ index + 1 }}</span>
              <b>{{ step.title }}</b>
              <small>{{ step.capabilityId }}</small>
            </button>
          </div>
          <section class="card flow-editor">
            <div class="flow-actions" style="margin-bottom:8px;flex-wrap:wrap;">
              <label style="display:flex;flex-direction:column;gap:2px;font-size:12px;flex:1;min-width:180px;">
                设计名称
                <input
                  type="text"
                  maxlength="80"
                  data-testid="workflow-design-title-input"
                  :disabled="designReadOnly"
                  :value="personalDesigns.designSession.value.editor.workflow.label"
                  @input="applyDesignEditorCommand(updateHandoffDraftTitle(personalDesigns.designSession.value!.editor, ($event.target as HTMLInputElement).value))"
                />
              </label>
              <label v-if="designSelectedStep" style="display:flex;flex-direction:column;gap:2px;font-size:12px;flex:1;min-width:180px;">
                当前步骤名称
                <input
                  type="text"
                  maxlength="60"
                  data-testid="workflow-design-step-title-input"
                  :disabled="designReadOnly"
                  :value="designSelectedStep.title"
                  @input="applyDesignEditorCommand(updateHandoffStepTitle(personalDesigns.designSession.value!.editor, designSelectedStep!.id, ($event.target as HTMLInputElement).value))"
                />
              </label>
            </div>
            <div v-if="designSelectedStep && !designReadOnly" class="flow-actions" style="margin-bottom:8px;">
              <button type="button" class="ghost" :disabled="personalDesigns.designSession.value.editor.workflow.steps[0]?.id === designSelectedStep.id" @click="onDesignMoveStep(designSelectedStep.id, -1)">上移</button>
              <button type="button" class="ghost" :disabled="personalDesigns.designSession.value.editor.workflow.steps[personalDesigns.designSession.value.editor.workflow.steps.length - 1]?.id === designSelectedStep.id" @click="onDesignMoveStep(designSelectedStep.id, 1)">下移</button>
              <button type="button" class="ghost" @click="onDesignRemoveStep(designSelectedStep.id)">移除步骤</button>
              <button type="button" class="ghost" @click="onDesignReassessCurrent">重新评估</button>
            </div>
            <div v-if="designPendingRemove" class="card" role="alertdialog" aria-label="移除步骤影响确认" style="margin-bottom:10px;border-color:#dc2626;padding:10px;">
              <p style="font-size:12px;margin:0 0 8px;">{{ designPendingRemove.preview.summary }}</p>
              <div style="display:flex;gap:8px;">
                <button type="button" class="ghost" @click="designPendingRemove = null">取消</button>
                <button type="button" class="workflow-button workflow-button-primary" @click="confirmDesignRemoveStep(designPendingRemove.stepId)">确认移除</button>
              </div>
            </div>
            <WorkflowCapabilityEditor
              :workflow="personalDesigns.designSession.value.editor.workflow"
              :selected-step="designSelectedStep"
              :locked="designReadOnly"
              :handoff-mode="true"
              :handoff-diagnostics="designAllDiagnostics"
              :handoff-assessment-state="personalDesigns.designSession.value.editor.assessmentState"
              :handoff-input-evidence="personalDesigns.designSession.value.editor.inputs"
              :handoff-broken-bindings="designSelectedBrokenBindings"
              :handoff-step-output-fields="designSelectedStepOutputFields"
              mode="edit"
              @add-step="capId => applyDesignEditorCommand(addHandoffStep(personalDesigns.designSession.value!.editor, capId))"
              @update-bindings="(stepId, bindings) => applyDesignEditorCommand(updateHandoffStepBindings(personalDesigns.designSession.value!.editor, stepId, bindings))"
              @bind-param="(stepId, paramKey, binding) => applyDesignEditorCommand(bindHandoffStepParameter(personalDesigns.designSession.value!.editor, stepId, paramKey, binding))"
              @update-inputs="onDesignSyncInputs"
              @add-input="applyDesignEditorCommand(addHandoffInput(personalDesigns.designSession.value!.editor))"
              @rename-input="onDesignRenameInput"
              @update-input-label="(n, l) => applyDesignEditorCommand(updateHandoffInputLabel(personalDesigns.designSession.value!.editor, n, l))"
              @update-input-type="(n, t) => applyDesignEditorCommand(updateHandoffInputType(personalDesigns.designSession.value!.editor, n, t))"
              @update-input-required="(n, r) => applyDesignEditorCommand(updateHandoffInputRequired(personalDesigns.designSession.value!.editor, n, r))"
              @update-input-fields="(n, f, c) => applyDesignEditorCommand(updateHandoffInputFields(personalDesigns.designSession.value!.editor, n, f, c))"
              @update-step-output-fields="(sid, ok, f) => applyDesignEditorCommand(updateHandoffStepOutputFields(personalDesigns.designSession.value!.editor, sid, ok, f))"
              @locate-diagnostic="payload => { designSelectedStepId = payload.stepId }"
            />
          </section>
        </div>
      </template>
    </WorkflowWorkspace>
  </div>

  <DesignSaveReviewModal
    :state="personalDesigns.saveReview.value"
    @close="personalDesigns.closeSaveReview()"
    @confirm="personalDesigns.confirmSaveReview()"
    @update:human-confirmed="v => { personalDesigns.saveReview.value.humanConfirmed = v }"
    @update:title="v => personalDesigns.updateSaveReviewMeta({ title: v })"
    @update:description="v => personalDesigns.updateSaveReviewMeta({ description: v })"
    @locate-issue="onDesignLocateIssue"
    @open-design="id => onOpenSavedDesign(id)"
    @back-to-ocean="() => { personalDesigns.closeSaveReview(); handoffSession = null; personalDesigns.setDesignSession(null); screen = 'explore' }"
  />

  <DesignTrialDrawer
    :open="designTrials.drawerOpen.value"
    :loading-plan="designTrials.loadingPlan.value"
    :phase="designTrials.phase.value"
    :plan="designTrials.plan.value"
    :raw-inputs="designTrials.rawInputs.value"
    :selected-fixture-id="designTrials.selectedFixtureId.value"
    :field-errors="designTrials.parsedRuntimeInputs.value.fieldErrors"
    :input-global-error="designTrials.parsedRuntimeInputs.value.globalError"
    :privacy-warnings="designTrials.privacyWarnings.value"
    :human-confirmed="designTrials.humanConfirmed.value"
    :error-message="designTrials.errorMessage.value"
    :submitting="designTrials.submitting.value"
    :can-start="designTrials.canStart.value"
    :is-running="designTrials.isRunning.value"
    :snapshot="designTrials.snapshot.value"
    :manual-prompt="designTrials.manualPrompt.value"
    :releases-enabled="designReleases.releasesEnabled.value"
    @close="designTrials.closeDrawer()"
    @cancel="designTrials.cancelTrial()"
    @start="designTrials.startTrial()"
    @retry="designTrials.retryReview()"
    @apply-fixture="id => designTrials.applyFixture(id)"
    @update-input="p => designTrials.updateRawInput(p.name, p.value)"
    @update:human-confirmed="v => designTrials.setHumanConfirmed(v)"
    @manual-decision="d => designTrials.resolveManualConfirm(d.approved, d.note)"
    @locate-graph="onLocateTrialInGraph"
    @locate-step="onLocateTrialStepInEditor"
    @open-release-review="onOpenReleaseReviewFromTrial"
  />

  <DesignReleaseReview
    :open="designReleases.reviewOpen.value"
    :loading="designReleases.loading.value"
    :submitting="designReleases.submitting.value"
    :head="designReleases.activeHead.value"
    :plan="designReleases.activePlan.value"
    :assessment="designReleases.assessment.value"
    :human-confirmed="designReleases.humanConfirmed.value"
    :can-freeze="designReleases.canFreeze.value"
    :result-banner="designReleases.lastResultBanner.value"
    :error-message="designReleases.errorMessage.value"
    @close="designReleases.closeReview()"
    @update:human-confirmed="v => { designReleases.humanConfirmed.value = v }"
    @freeze="designReleases.freezeAndRegisterCandidate()"
    @go-trial="onGoTrialFromRelease"
    @locate-step="onLocateReleaseStepInGraph"
    @open-history="designReleases.openHistory(designReleases.activeHead.value?.designId)"
  />

  <DesignReleaseHistory
    :open="designReleases.historyOpen.value"
    :loading="designReleases.loading.value"
    :submitting="designReleases.submitting.value"
    :rows="designReleases.historyRows.value"
    :total="designReleases.historyTotal.value"
    :page="designReleases.historyPage.value"
    :has-more="designReleases.historyHasMore.value"
    :error-message="designReleases.errorMessage.value"
    :enterprise-approval-enabled="enterpriseControl.enterpriseApprovalEnabled.value"
    @close="designReleases.closeHistory()"
    @change-page="p => designReleases.openHistory(designReleases.activeHead.value?.designId, p)"
    @revoke="payload => designReleases.revokeCandidate(payload.head, payload.reason, payload.note)"
    @enterprise-approval="head => void onOpenEnterpriseApprovalFromHistory(head)"
  />

  <EnterpriseApprovalDrawer
    v-if="enterpriseControl.enterpriseApprovalEnabled.value"
    :open="enterpriseControl.drawerOpen.value"
    :synthetic-auth-enabled="enterpriseControl.syntheticAuthEnabled.value"
    :release-head="enterpriseControl.activeReleaseHead.value"
    :artifact-preview="enterpriseControl.artifactPreview.value"
    :submissions="enterpriseControl.submissions.value"
    :last-receipt="enterpriseControl.lastReceipt.value"
    :default-department-id="enterpriseControl.defaultDepartmentId.value"
    :loading="enterpriseControl.loadingList.value"
    :submitting="enterpriseControl.submitting.value"
    :redeeming="enterpriseControl.redeeming.value"
    :error-message="enterpriseControl.errorMessage.value"
    :status-message="enterpriseControl.statusMessage.value"
    @close="enterpriseControl.closeDrawer()"
    @refresh="() => void enterpriseControl.refreshStatus()"
    @submit="payload => void enterpriseControl.submitForApproval(payload)"
    @withdraw="payload => void enterpriseControl.withdrawSubmission(payload.submissionId, payload.expectedRevision)"
    @redeem="payload => void enterpriseControl.redeemSyntheticToken(payload)"
  />

  <DesignVersionHistoryDrawer
    :open="personalDesigns.historyOpen.value"
    :head="personalDesigns.historyHead.value"
    :versions="personalDesigns.historyVersions.value"
    :total="personalDesigns.historyTotal.value"
    :page="personalDesigns.historyPage.value"
    :has-more="personalDesigns.historyHasMore.value"
    :loading="personalDesigns.historyLoading.value"
    :error="personalDesigns.historyError.value"
    :compare-from="personalDesigns.compareFromVersion.value"
    :compare-to="personalDesigns.compareToVersion.value"
    :diff="personalDesigns.compareDiff.value"
    :compare-loading="personalDesigns.compareLoading.value"
    :compare-error="personalDesigns.compareError.value"
    :restore-preview="personalDesigns.restorePreview.value"
    @close="personalDesigns.closeHistory()"
    @compare="(f, t) => { if (personalDesigns.historyHead.value) void personalDesigns.runVersionCompare(personalDesigns.historyHead.value.designId, f, t) }"
    @change-page="p => { if (personalDesigns.historyHead.value) void personalDesigns.loadVersionHistoryPage(personalDesigns.historyHead.value.designId, p) }"
    @prepare-restore="v => { if (personalDesigns.historyHead.value) void personalDesigns.prepareRestoreVersion(personalDesigns.historyHead.value.designId, v) }"
    @confirm-restore="personalDesigns.confirmRestoreVersion()"
    @cancel-restore="personalDesigns.closeRestorePreview()"
    @update:restore-confirmed="v => { personalDesigns.restorePreview.value.humanConfirmed = v }"
    @locate="onDesignDiffLocate"
  />

  <div
    v-if="mideaOaFeedbackMounted"
    class="workflow-midea-oa-feedback"
    :class="{ 'is-hidden-pane': screen !== 'mideaOaFeedback' }"
    :inert="screen !== 'mideaOaFeedback'"
    :aria-hidden="screen !== 'mideaOaFeedback' ? 'true' : undefined"
  >
    <WorkflowWorkspace
      workflow-id="mideaOaFeedback"
      :active="screen === 'mideaOaFeedback'"
      v-model:view="mideaOaFeedbackView" :title="registry.get('mideaOaFeedback')?.metadata.title ?? ''"
      :description="registry.get('mideaOaFeedback')?.metadata.description"
      :guide="mideaOaFeedbackGuide" :art="bg('让重复工作变简单.png')" @back="screen = 'sea'"
    >
      <MideaOaFeedbackWorkflowPage embedded :is-active="screen === 'mideaOaFeedback' && mideaOaFeedbackView === 'use'" @back="screen = 'sea'" />
    </WorkflowWorkspace>
  </div>
  </div>
</template>

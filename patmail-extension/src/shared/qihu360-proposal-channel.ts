import type {
  GeelyExecutionStep,
  GeelyOriginState,
  GeelyProposalFlowSubmitOptions,
  GeelyProposalFlowSubmitReply,
  GeelyProposalServerState,
} from './geely-proposal-channel'

export const QIHU360_PROPOSAL_CHANNEL = 'PATMAIL_QIHU360_PROPOSAL_AUTOMATION'

export type Qihu360OaTaskScope = 'confirm_delegate' | 'all_new_app'

export interface Qihu360OaAttachment {
  fileId: string
  fileName: string
  actionName: string
  fileSizeKb?: number
  uploadDate?: string
}

export type Qihu360CheckStatus = 'pending' | 'checking' | 'available' | 'exists' | 'error'

export interface Qihu360OaDelegationItem {
  id: string
  wfOInsId: string
  managerNo: string
  patentTitle: string
  patentType: string
  countryCode: string
  countryName: string
  taskMemo: string
  transactorName: string
  transactorEmail: string
  transactorPhone: string
  applicantNames: string[]
  inventorNames: string[]
  attorneyName: string
  consignDate: string
  deliverDate: string
  dueDate: string
  explainToOffice: string
  remark: string
  attachments: Qihu360OaAttachment[]
  selectedAttachmentId: string
  checkStatus: Qihu360CheckStatus
  checkMessage: string
  existingCount: number
  warnings: string[]
}

export interface Qihu360ProposalSubmitPayload {
  managerNo: string
  patentTitle: string
  patentType: string
  applyTypeId: string
  countryCode: string
  customerName: string
  contactName: string
  contactEmail: string
  contactPhone: string
  applicantNames: string[]
  inventorNames: string[]
  attorneyName: string
  undertakerName?: string
  procName?: string
  dueDate: string
  remark: string
  disclosureFile?: {
    fileId: string
    fileName: string
  }
}

export interface Qihu360ProposalReceipt {
  managerNo: string
  status: 'created' | 'already_submitted' | 'pending_verification' | 'failed'
  steps: GeelyExecutionStep[]
  finishedAt: string
  error?: string
  applyId?: string
  applyCaseId?: string
  caseVolume?: string
  easyOrigin?: string
  writeStarted?: boolean
  retryable?: boolean
  confirmedAbsent?: boolean
  originState?: GeelyOriginState
  failedStep?: string
  missingSteps?: string[]
  canResume?: boolean
  serverState?: GeelyProposalServerState
  flowSubmitted?: boolean
  flowSubmitLabel?: string
  delegateConfirmed?: boolean
  delegateConfirmedLabel?: string
  delegateEasyHandler?: string
  delegateAttorneyName?: string
  delegateError?: string
}

export interface Qihu360ProposalWalProgress {
  phase: 'init' | 'writing' | 'completed'
  originState?: 'removed'
  writeStarted: boolean
  applyId?: string
  applyCaseId?: string
  caseVolume?: string
  disclosureFileName?: string
  lastStep?: string
}

export type Qihu360ListOaDelegationsReply =
  | {
      ok: true
      items: Qihu360OaDelegationItem[]
      totalTasks: number
      warnings: string[]
    }
  | {
      ok: false
      error: string
    }

export interface Qihu360ExecuteProposalReply {
  ok: boolean
  error?: string
  receipt?: Qihu360ProposalReceipt
}

export interface Qihu360VerifyProposalReply {
  ok: boolean
  error?: string
  receipt?: Qihu360ProposalReceipt
}

export type Qihu360SyncWalStatesReply =
  | {
      ok: true
      easyOrigin?: string
      receipts: Record<string, Qihu360ProposalReceipt>
    }
  | {
      ok: false
      error: string
    }

export interface Qihu360OpenEasyProposalReply {
  ok: boolean
  error?: string
  needsVerification?: boolean
}

export type Qihu360ProposalSubmitFlowReply = GeelyProposalFlowSubmitReply

export interface Qihu360UndertakerOption {
  id: string
  name: string
  deptId?: string
  deptName?: string
}

export type Qihu360ListUndertakersReply =
  | {
      ok: true
      users: Qihu360UndertakerOption[]
    }
  | {
      ok: false
      error: string
    }

export interface Qihu360ConfirmDelegateReply {
  ok: boolean
  confirmed?: boolean
  alreadyConfirmed?: boolean
  mismatch?: boolean
  pendingVerification?: boolean
  managerNo: string
  caseVolume?: string
  easyHandler?: string
  attorneyName?: string
  nextNode?: string
  error?: string
}

export type Qihu360ProposalRequest =
  | {
      channel: typeof QIHU360_PROPOSAL_CHANNEL
      action: 'listOaDelegations'
      scope: Qihu360OaTaskScope
    }
  | {
      channel: typeof QIHU360_PROPOSAL_CHANNEL
      action: 'cancelListOaDelegations'
    }
  | {
      channel: typeof QIHU360_PROPOSAL_CHANNEL
      action: 'executeProposal'
      payload: Qihu360ProposalSubmitPayload
      resumeApplyId?: string
    }
  | {
      channel: typeof QIHU360_PROPOSAL_CHANNEL
      action: 'verifyProposal'
      managerNo: string
      applyId?: string
      expectUpload?: boolean
      disclosureFileName?: string
      payload?: Partial<Qihu360ProposalSubmitPayload>
    }
  | {
      channel: typeof QIHU360_PROPOSAL_CHANNEL
      action: 'syncWalStates'
      managerNos: string[]
    }
  | {
      channel: typeof QIHU360_PROPOSAL_CHANNEL
      action: 'submitProposalFlow'
      applyId: string
      managerNo: string
      options: GeelyProposalFlowSubmitOptions
    }
  | {
      channel: typeof QIHU360_PROPOSAL_CHANNEL
      action: 'confirmDelegate'
      dataId: string
      wfOInsId: string
      managerNo: string
      applyId?: string
      caseVolume?: string
      attorneyName?: string
    }
  | {
      channel: typeof QIHU360_PROPOSAL_CHANNEL
      action: 'listUndertakers'
    }
  | {
      channel: typeof QIHU360_PROPOSAL_CHANNEL
      action: 'openEasyProposal'
      applyId: string
      title: string
      caseTypeId?: string
    }

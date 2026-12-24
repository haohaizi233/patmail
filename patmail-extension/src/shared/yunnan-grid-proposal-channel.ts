import type {
  GeelyExecutionStep,
  GeelyOriginState,
  GeelyProposalFlowSubmitOptions,
  GeelyProposalFlowSubmitReply,
  GeelyProposalServerState,
  GeelyUploadFilePayload,
} from './geely-proposal-channel'

export const YUNNAN_GRID_PROPOSAL_CHANNEL = 'PATMAIL_YUNNAN_GRID_PROPOSAL_AUTOMATION'

export type YunnanGridCheckStatus = 'pending' | 'checking' | 'available' | 'exists' | 'error'

export type YunnanGridFileMatchConfidence =
  | 'exact_docx'
  | 'exact_filename'
  | 'substring'
  | 'fuzzy'
  | 'single_fallback'
  | 'manual'
  | 'unmatched'

export interface YunnanGridParsedContact {
  name: string
  phone: string
  email: string
}

export interface YunnanGridContactEntry {
  role: '发明人' | '技术联系人' | '发明人及技术联系人'
  name: string
  phone: string
  email: string
}

export interface YunnanGridParsedFileMeta {
  id: string
  name: string
  size: number
  mimeType: string
  extractedTitle: string
  extractedPatentType: string
  extractedApplicants: string[]
  extractedContact: YunnanGridParsedContact | null
  candidateTitleFromName: string
  parseWarning?: string
  /** 基于内容字节与来源的去重指纹，避免不同案件里的同名文件（如 技术交底书.doc）被误丢。 */
  fingerprint?: string
  /** 单案 ZIP 整包保留标记。 */
  isArchiveBundle?: boolean
  /** ZIP 整包内含的文件清单，用于前端展示与悬停提示。 */
  archiveEntries?: string[]
  /** 从多案批量压缩包中拆分出来的来源包名。 */
  sourceArchive?: string
}

export interface YunnanGridProposalItem {
  id: string
  businessKey: string
  patentTitle: string
  patentType: string
  customerName: string
  applicantNames: string[]
  contactLabel: string
  contactName: string
  contactPhone: string
  contactEmail: string
  contacts?: YunnanGridContactEntry[]
  extraContactPhone?: string
  agentName: string
  procName: string
  dueDate: string
  isEssenceExam: boolean
  isAheadPub: boolean
  isFeeReduce: boolean
  isFeeMonitor?: boolean
  remark: string
  extraNote: string
  includeSearchReport: boolean
  matchedFileId: string
  matchedFileName: string
  matchConfidence: YunnanGridFileMatchConfidence
  matchScore: number
  checkStatus: YunnanGridCheckStatus
  checkMessage: string
  existingCount: number
  existingCaseId?: string
  existingCaseVolume?: string
  warnings: string[]
}

export interface YunnanGridProposalSubmitPayload {
  businessKey: string
  patentTitle: string
  patentType: string
  applyTypeId: string
  customerName: string
  applicantNames: string[]
  contactName: string
  contactPhone: string
  contactEmail: string
  contacts?: YunnanGridContactEntry[]
  bindContact: boolean
  agentName: string
  procName: string
  dueDate: string
  isEssenceExam: boolean
  isAheadPub: boolean
  isFeeReduce: boolean
  isFeeMonitor?: boolean
  remark: string
}

export interface YunnanGridProposalReceipt {
  businessKey: string
  patentTitle: string
  status: 'created' | 'already_submitted' | 'pending_verification' | 'failed'
  steps: GeelyExecutionStep[]
  finishedAt: string
  error?: string
  applyId?: string
  applyCaseId?: string
  caseVolume?: string
  existingCaseId?: string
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
}

export interface YunnanGridProposalWalProgress {
  phase: 'init' | 'writing' | 'completed'
  originState?: 'removed'
  writeStarted: boolean
  applyId?: string
  applyCaseId?: string
  caseVolume?: string
  uploadedFileNames?: string[]
  lastStep?: string
}

export interface YunnanGridExecuteProposalReply {
  ok: boolean
  error?: string
  receipt?: YunnanGridProposalReceipt
}

export interface YunnanGridVerifyProposalReply {
  ok: boolean
  error?: string
  receipt?: YunnanGridProposalReceipt
}

export type YunnanGridSyncWalStatesReply =
  | {
      ok: true
      easyOrigin?: string
      receipts: Record<string, YunnanGridProposalReceipt>
    }
  | {
      ok: false
      error: string
    }

export interface YunnanGridOpenEasyProposalReply {
  ok: boolean
  error?: string
  needsVerification?: boolean
}

export type YunnanGridProposalSubmitFlowReply = GeelyProposalFlowSubmitReply

export interface YunnanGridUndertakerOption {
  id: string
  name: string
  deptId?: string
  deptName?: string
}

export type YunnanGridListUndertakersReply =
  | {
      ok: true
      users: YunnanGridUndertakerOption[]
    }
  | {
      ok: false
      error: string
    }

export type YunnanGridProposalRequest =
  | {
      channel: typeof YUNNAN_GRID_PROPOSAL_CHANNEL
      action: 'listUndertakers'
    }
  | {
      channel: typeof YUNNAN_GRID_PROPOSAL_CHANNEL
      action: 'executeProposal'
      payload: YunnanGridProposalSubmitPayload
      uploadFiles: GeelyUploadFilePayload[]
      resumeApplyId?: string
    }
  | {
      channel: typeof YUNNAN_GRID_PROPOSAL_CHANNEL
      action: 'verifyProposal'
      businessKey: string
      patentTitle: string
      customerName?: string
      applyId?: string
      expectedFileNames?: string[]
      payload?: Partial<YunnanGridProposalSubmitPayload>
    }
  | {
      channel: typeof YUNNAN_GRID_PROPOSAL_CHANNEL
      action: 'syncWalStates'
      businessKeys: string[]
    }
  | {
      channel: typeof YUNNAN_GRID_PROPOSAL_CHANNEL
      action: 'submitProposalFlow'
      applyId: string
      businessKey: string
      options: GeelyProposalFlowSubmitOptions
    }
  | {
      channel: typeof YUNNAN_GRID_PROPOSAL_CHANNEL
      action: 'openEasyProposal'
      applyId: string
      title: string
      caseTypeId?: string
    }
  | {
      channel: typeof YUNNAN_GRID_PROPOSAL_CHANNEL
      action: 'openEasyCase'
      caseId?: string
      caseVolume?: string
      patentTitle: string
      customerName?: string
    }

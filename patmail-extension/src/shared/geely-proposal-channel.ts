export const GEELY_AUTOMATION_CHANNEL = 'PATMAIL_GEELY_AUTOMATION'

export interface GeelyContactPayload {
  name: string
  phone: string
  email: string
}

export interface GeelyProcModePayload {
  allocate: boolean
  procName: '不分配' | '案前检索' | '新申请'
}

export interface GeelyProposalSubmitPayload {
  caseNumber: string
  patentName: string
  patentType: string
  applyTypeId: string
  engineer: GeelyContactPayload
  technical: GeelyContactPayload
  inventorNames: string[]
  applicantName: string
  resolvedAgent: string
  procMode: GeelyProcModePayload
  dueDate: string
  remark: string
}

export interface GeelyUploadFilePayload {
  name: string
  mimeType: string
  base64: string
}

export interface GeelyExmailTabInfo {
  id: number
  title: string
  url: string
  authenticated?: boolean
}

export interface GeelyExmailFetchItem {
  caseNumber: string
  ok: boolean
  subject: string
  bodyText: string
  error?: string
}

export interface GeelyExmailCandidate {
  caseNumber: string
  mailid: string
  subject: string
}

export interface GeelyExecutionStep {
  name: string
  ok: boolean
  detail?: string
}

export interface GeelyProposalServerState {
  applyId: string
  proposalExists: boolean
  patentName: string
  contactNames: string[]
  inventorNames: string[]
  applicantNames: string[]
  subcase: { applyCaseId: string; caseVolume: string; customerVolume: string } | null
  fileNames: string[]
}

export type GeelyOriginState = 'unverified' | 'present' | 'partial' | 'removed' | 'conflict' | 'unavailable'

export interface GeelyProposalExecutionReceipt {
  caseNumber: string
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
}

export interface GeelyProposalWalProgress {
  phase: 'init' | 'writing' | 'completed'
  originState?: 'removed'
  writeStarted: boolean
  applyId?: string
  applyCaseId?: string
  caseVolume?: string
  disclosureFileName?: string
  lastStep?: string
}

export interface GeelyWalHistoryItem {
  caseNumber: string
  status: 'created' | 'pending_verification' | 'failed'
  applyId?: string
  applyCaseId?: string
  caseVolume?: string
  easyOrigin: string
  updatedAt: string
  lastStep?: string
}

export type GeelyAutomationRequest =
  | {
      channel: typeof GEELY_AUTOMATION_CHANNEL
      action: 'listExmailTabs'
    }
  | {
      channel: typeof GEELY_AUTOMATION_CHANNEL
      action: 'fetchExmailMails'
      tabId: number
      caseNumbers: string[]
      keyword: string
      senderFilter?: string
    }
  | {
      channel: typeof GEELY_AUTOMATION_CHANNEL
      action: 'scanExmailDomesticMails'
      tabId: number
      keyword: string
      senderFilter?: string
      maxPages?: number
      dateStart?: string
      dateEnd?: string
    }
  | {
      channel: typeof GEELY_AUTOMATION_CHANNEL
      action: 'listExmailDomesticBatch'
      tabId: number
      keyword: string
      senderFilter?: string
      startPage: number
      pageCount: number
      dateStart?: string
      dateEnd?: string
    }
  | {
      channel: typeof GEELY_AUTOMATION_CHANNEL
      action: 'readExmailBodies'
      tabId: number
      candidates: GeelyExmailCandidate[]
    }
  | {
      channel: typeof GEELY_AUTOMATION_CHANNEL
      action: 'executeProposal'
      item: GeelyProposalSubmitPayload
      uploadFile?: GeelyUploadFilePayload | null
      forceCreate?: boolean
    }
  | {
      channel: typeof GEELY_AUTOMATION_CHANNEL
      action: 'verifyProposal'
      item: GeelyProposalSubmitPayload
      applyId?: string
      expectUpload?: boolean
    }
  | {
      channel: typeof GEELY_AUTOMATION_CHANNEL
      action: 'resumeProposal'
      item: GeelyProposalSubmitPayload
      applyId?: string
      uploadFile?: GeelyUploadFilePayload | null
    }
  | {
      channel: typeof GEELY_AUTOMATION_CHANNEL
      action: 'syncWalStates'
      caseNumbers: string[]
    }
  | {
      channel: typeof GEELY_AUTOMATION_CHANNEL
      action: 'listWalHistory'
    }
  | {
      channel: typeof GEELY_AUTOMATION_CHANNEL
      action: 'openEasyProposal'
      applyId: string
      title?: string
      caseTypeId?: string
    }

export type GeelyListExmailTabsReply =
  | { ok: true; tabs: GeelyExmailTabInfo[] }
  | { ok: false; error: string }

export type GeelyFetchExmailMailsReply =
  | { ok: true; results: GeelyExmailFetchItem[] }
  | { ok: false; error: string }

export type GeelyScanExmailMailsReply =
  | {
      ok: true
      results: GeelyExmailFetchItem[]
      scannedEmails: number
      skippedForeign: number
    }
  | { ok: false; error: string }

export type GeelyListExmailBatchReply =
  | {
      ok: true
      candidates: GeelyExmailCandidate[]
      scannedEmails: number
      skippedForeign: number
      totalPages: number
      hasMore: boolean
    }
  | { ok: false; error: string }

export type GeelyReadExmailBodiesReply =
  | {
      ok: true
      results: GeelyExmailFetchItem[]
      skippedForeign: number
    }
  | { ok: false; error: string }

export type GeelyExecuteProposalReply =
  | { ok: true; receipt: GeelyProposalExecutionReceipt }
  | { ok: false; error: string; receipt?: GeelyProposalExecutionReceipt }

export type GeelySyncWalStatesReply =
  | { ok: true; easyOrigin?: string; receipts: Record<string, GeelyProposalExecutionReceipt> }
  | { ok: false; error: string }

export type GeelyListWalHistoryReply =
  | { ok: true; easyOrigin: string; items: GeelyWalHistoryItem[] }
  | { ok: false; error: string }

export type GeelyOpenEasyProposalReply =
  | { ok: true }
  | { ok: false; error: string; needsVerification?: boolean }

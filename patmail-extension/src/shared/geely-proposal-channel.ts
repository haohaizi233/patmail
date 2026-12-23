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
  mailId?: string
  sentAt?: number
  error?: string
}

export interface GeelyExmailCandidate {
  caseNumber: string
  mailid: string
  subject: string
  sentAt?: number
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

export type GeelyActiveProposalStage = 'draft' | 'in_review'

export interface GeelyActiveProposalHit {
  caseNumber: string
  applyId: string
  stage: GeelyActiveProposalStage
  stageLabel: string
  caseVolume?: string
  patentName?: string
  matchedBy: 'customer_volume' | 'title_without_subcase'
}

export interface GeelyProbeActiveProposalsReply {
  ok: boolean
  hits?: Record<string, GeelyActiveProposalHit>
  error?: string
}

export interface GeelyMultipleInventorNotice {
  inventorName: string
  matchCount: number
  selectedId: string
  selectedNameCn?: string
  selectedSummary?: string
  isEnglish?: boolean
  reason: 'ambiguous' | 'deduplicated' | 'created_new' | 'replaced_with_bilingual'
}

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
  flowSubmitted?: boolean
  flowSubmitLabel?: string
  activeStage?: GeelyActiveProposalStage
  activeStageLabel?: string
  multipleInventorNotices?: GeelyMultipleInventorNotice[]
}

export interface GeelyProposalFlowSubmitOptions {
  reviewerId: string
  reviewerName: string
  urgencyId: string
  remark: string
}

export interface GeelyProposalFlowSubmitReply {
  ok: boolean
  applyId?: string
  submitted?: boolean
  nodeLabel?: string
  pendingVerification?: boolean
  steps?: GeelyExecutionStep[]
  error?: string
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

export interface GeelyEasyCaseFlags {
  is_essence_exam: boolean
  is_ahead_pub: boolean
  is_confidential_request: boolean
  is_speed_checkd: boolean
  is_request_das: boolean
  hearing_the_case: boolean
  is_fast_services_case: boolean
  is_fee_reduce: boolean
  is_examine_delay: boolean
}

export interface GeelyEasyCaseApplicant {
  applicantId: string
  name: string
  customerId?: string
  applicantNameEn?: string
  contactAddressCn?: string
  tel?: string
  proxyNo?: string
  idNumber?: string
  postcode?: string
  applicantCode?: string
}

export interface GeelyEasyCaseInventor {
  inventorId: string
  name: string
  nameEn?: string
  idNumber: string
  country: string
}

export interface GeelyEasyCaseSnapshot {
  caseId: string
  caseVolume: string
  customerVolume: string
  customerId: string
  caseName: string
  appNo: string
  caseStatus: string
  countryName: string
  flags: GeelyEasyCaseFlags
  feeReduceStage: string
  feeReduceGrade: string
  examineDelay: string
  applicants: GeelyEasyCaseApplicant[]
  inventors: GeelyEasyCaseInventor[]
  customerApplicants: GeelyEasyCaseApplicant[]
  applicantRosterComplete?: boolean
  inventorRosterComplete?: boolean
}

export interface GeelyEasyProcItem {
  procId: string
  ctrlProc: string
  reviewStage: string
  procStatus: string
  intDueDate: string
  cusDueDate: string
  legalDueDate: string
  finishDate: string
  pics: string
  foreignPics: string
  reviseUser: string
  procNote: string
}

export interface GeelyGrantCaseSnapshot {
  caseId: string
  caseVolume: string
  customerVolume: string
  caseName: string
  appNo: string
  caseStatus: string
  countryName: string
  isFeeReduce: boolean
  feeReduceGrade: string
  procs: GeelyEasyProcItem[]
}

export interface GeelyFilingSyncPayload {
  caseNumber: string
  caseId: string
  caseVolume: string
  customerId: string
  basicFields: Record<string, string>
  advanceFields: Record<string, string>
  applicantsToAdd: Array<{ applicantId: string; name: string }>
  applicantsToCreate?: string[]
  isPreExam?: boolean
  isPct?: boolean
  inventorsToAdd: Array<{ name: string; country: string; idType: string; idNumber: string }>
  inventorsToUpdateId?: Array<{ inventorId: string; name: string; country: string; idType: string; idNumber: string }>
  exactApplicants?: string[]
  exactInventors?: Array<{ name: string; country: string; idType: string; idNumber: string }>
  approvedApplicantRemovals?: string[]
  approvedInventorRemovals?: string[]
  filingMailId?: string
}

export interface GeelyFilingSyncReceipt {
  caseNumber: string
  caseId: string
  caseVolume: string
  status: 'synced' | 'no_changes' | 'pending_verification' | 'failed'
  steps: GeelyExecutionStep[]
  finishedAt: string
  verifiedByReadback?: boolean
  error?: string
  writeStarted?: boolean
  inventorNotices?: GeelyMultipleInventorNotice[]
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
  | {
      channel: typeof GEELY_AUTOMATION_CHANNEL
      action: 'openEasyCase'
      caseId: string
      caseVolume?: string
      caseNumber?: string
      patentTitle?: string
    }
  | {
      channel: typeof GEELY_AUTOMATION_CHANNEL
      action: 'inspectGeelyFilingCase'
      caseNumber: string
    }
  | {
      channel: typeof GEELY_AUTOMATION_CHANNEL
      action: 'executeGeelyFilingSync'
      payload: GeelyFilingSyncPayload
    }
  | {
      channel: typeof GEELY_AUTOMATION_CHANNEL
      action: 'inspectGeelyGrantCase'
      caseNumber: string
    }
  | {
      channel: typeof GEELY_AUTOMATION_CHANNEL
      action: 'syncGeelyFilingWalStates'
      caseNumbers: string[]
    }
  | {
      channel: typeof GEELY_AUTOMATION_CHANNEL
      action: 'probeActiveProposals'
      items: Array<{ caseNumber: string; patentName: string }>
    }
  | {
      channel: typeof GEELY_AUTOMATION_CHANNEL
      action: 'submitProposalFlow'
      caseNumber: string
      applyId: string
      options: GeelyProposalFlowSubmitOptions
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

export type GeelyOpenEasyCaseReply =
  | { ok: true }
  | { ok: false; error: string }

export type GeelyInspectFilingCaseReply =
  | { ok: true; snapshot: GeelyEasyCaseSnapshot }
  | { ok: false; notFound?: boolean; error: string }

export type GeelyExecuteFilingSyncReply =
  | { ok: true; receipt: GeelyFilingSyncReceipt }
  | { ok: false; error: string; receipt?: GeelyFilingSyncReceipt }

export type GeelyInspectGrantCaseReply =
  | { ok: true; snapshot: GeelyGrantCaseSnapshot }
  | { ok: false; notFound?: boolean; error: string }

export type GeelySyncFilingWalStatesReply =
  | { ok: true; receipts: Record<string, GeelyFilingSyncReceipt> }
  | { ok: false; error: string }

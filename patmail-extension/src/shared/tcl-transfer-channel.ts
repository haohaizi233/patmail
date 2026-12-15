export const TCL_AUTOMATION_CHANNEL = 'PATMAIL_TCL_AUTOMATION'

export type TclParseType = 'cpc' | 'ocr' | 'case_number' | 'apply_number'

export interface TclExecutionStep {
  name: string
  ok: boolean
  detail?: string
}

export interface TclEasyTemplateOption {
  id: string
  tempName: string
  newFilename: string
  fileNameType: string
}

export interface TclIpmsTabInfo {
  tabId: number
  title: string
  url: string
}

export interface TclIpmsSessionInfo {
  authenticated: boolean
  tabId: number
  userName?: string
  userSid?: string
  companySid?: string
  error?: string
}

export interface TclIpmsBatchDocItem {
  sid?: string
  fileName: string
  parseFileName: string
  matchSn: string
  matchStatus: string
  archiveStatus: string
  approveStatus: string
  errorMsg?: string
  isRepeated?: boolean
  stage: 'UPLOAD' | 'APPROVE' | 'ARCHIVED'
}

export interface TclIpmsBatchVerification {
  archiveName: string
  parserStatus: string
  uploadedCount: number
  unmatchedCount: number
  repeatedCount: number
  approveCount: number
  archivedCount: number
  totalCount: number
  items: TclIpmsBatchDocItem[]
  checkedAt: string
}

export interface TclIpmsArchiveStatus {
  status: string
  resultCount: number
  checkedAt: string
  uploadedTotal?: number
  unmatchedCount?: number
  repeatedCount?: number
  approveTotal?: number
  pendingApproveCount?: number
  backedApproveCount?: number
  archivedTotal?: number
  matchedArchiveCount?: number
  recentArchiveNames?: string[]
  batch?: TclIpmsBatchVerification
}

export interface TclTransferFileItem {
  fileId: string
  fileNo: string
  fileName: string
}

export interface TclUploadReceipt {
  batchKey: string
  fileIds: string[]
  archiveName: string
  byteLength: number
  fileGuid?: string
  parseType: TclParseType
  status: 'uploaded' | 'pending_verification' | 'failed'
  steps: TclExecutionStep[]
  finishedAt: string
  error?: string
  easyOrigin?: string
  retryable?: boolean
  writeStarted?: boolean
  notice?: string
  resumedFrom?: 'packed' | 's3_uploaded'
  resumeStage?: 'packed' | 's3_uploaded'
}

export interface TclWalProgress {
  phase: 'init' | 'packing' | 'staging' | 'uploading' | 'completed'
  writeStarted: boolean
  fileIds: string[]
  archiveName?: string
  fileGuid?: string
  byteLength?: number
  parseType?: TclParseType
  lastStep?: string
}

export type TclAutomationRequest =
  | { channel: typeof TCL_AUTOMATION_CHANNEL; action: 'listTemplates' }
  | { channel: typeof TCL_AUTOMATION_CHANNEL; action: 'listIpmsTabs' }
  | { channel: typeof TCL_AUTOMATION_CHANNEL; action: 'checkIpmsSession'; tabId?: number }
  | { channel: typeof TCL_AUTOMATION_CHANNEL; action: 'verifyIpmsArchive'; tabId?: number; archiveName?: string; waitForIdle?: boolean }
  | { channel: typeof TCL_AUTOMATION_CHANNEL; action: 'openIpmsTab'; view?: 'upload' | 'loop' }
  | {
      channel: typeof TCL_AUTOMATION_CHANNEL
      action: 'transferFromEasy'
      batchKey: string
      items: TclTransferFileItem[]
      tempId: string
      archiveName: string
      parseType: TclParseType
      ipmsTabId?: number
      resumeFileGuid?: string
    }
  | {
      channel: typeof TCL_AUTOMATION_CHANNEL
      action: 'uploadLocalZip'
      batchKey: string
      archiveName: string
      chunksBase64: string[]
      byteLength: number
      parseType: TclParseType
      ipmsTabId?: number
    }
  | {
      channel: typeof TCL_AUTOMATION_CHANNEL
      action: 'syncWalStates'
    }

export type TclListTemplatesReply =
  | { ok: true; templates: TclEasyTemplateOption[] }
  | { ok: false; error: string }

export type TclListIpmsTabsReply =
  | { ok: true; tabs: TclIpmsTabInfo[] }
  | { ok: false; error: string }

export type TclCheckIpmsSessionReply =
  | { ok: true; session: TclIpmsSessionInfo }
  | { ok: false; error: string; session?: TclIpmsSessionInfo }

export type TclVerifyIpmsArchiveReply =
  | { ok: true; archive: TclIpmsArchiveStatus }
  | { ok: false; error: string }

export type TclOpenIpmsTabReply =
  | { ok: true; tabId: number }
  | { ok: false; error: string }

export type TclUploadReply =
  | { ok: true; receipt: TclUploadReceipt }
  | { ok: false; error: string; receipt?: TclUploadReceipt }

export type TclSyncWalStatesReply =
  | {
      ok: true
      easyOrigin?: string
      receipts: TclUploadReceipt[]
      uploadedFileIds: string[]
      pendingFileIds: string[]
    }
  | { ok: false; error: string }

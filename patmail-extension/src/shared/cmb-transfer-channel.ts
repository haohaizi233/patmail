import type { CmbMailConfig } from '../workflow/cmb-transfer'

export const CMB_AUTOMATION_CHANNEL = 'PATMAIL_CMB_AUTOMATION'

export interface CmbExecutionStep {
  name: string
  ok: boolean
  detail?: string
}

export interface CmbFnReceipt {
  batchKey: string
  fileIds: string[]
  status: 'marked' | 'pending_verification' | 'failed'
  steps: CmbExecutionStep[]
  finishedAt: string
  error?: string
  easyOrigin?: string
  retryable?: boolean
}

export interface CmbSendReceipt {
  taskKey: string
  caseVolume: string
  status: 'submitted' | 'draft_saved' | 'pending_verification' | 'failed'
  mailId?: string
  steps: CmbExecutionStep[]
  finishedAt: string
  error?: string
  easyOrigin?: string
  writeStarted?: boolean
  retryable?: boolean
  canResume?: boolean
  failedStep?: string
  attachmentNames?: string[]
}

export interface CmbSendTaskFilePayload {
  fileId: string
  fileName: string
  fileDescription: string
  caseId?: string
}

export interface CmbSendTaskPayload {
  taskKey: string
  branchIndex: number
  branchLabel: string
  caseVolume: string
  mailTypeId: string
  mailTypeName: string
  paired: boolean
  needAttachments: boolean
  attachmentKeyword?: string
  replaceReplyText: boolean
  files: CmbSendTaskFilePayload[]
  mailConfig: CmbMailConfig
  submitFlow: boolean
}

export interface CmbFnWalProgress {
  phase: 'init' | 'writing' | 'completed'
  writeStarted: boolean
  fileIds: string[]
  lastStep?: string
}

export interface CmbSendWalProgress {
  phase: 'init' | 'writing' | 'completed'
  writeStarted: boolean
  mailId?: string
  submitFlow?: boolean
  resultStatus?: 'submitted' | 'draft_saved'
  lastStep?: string
  attachmentNames?: string[]
}

export interface CmbCrossVerifyTaskInput {
  taskKey: string
  caseVolume: string
  mailTypeName: string
  fileDescriptions: string[]
}

export type CmbAutomationRequest =
  | {
      channel: typeof CMB_AUTOMATION_CHANNEL
      action: 'markFnBatch'
      batchKey: string
      fileIds: string[]
    }
  | {
      channel: typeof CMB_AUTOMATION_CHANNEL
      action: 'verifyFnBatch'
      batchKey: string
      fileIds: string[]
    }
  | {
      channel: typeof CMB_AUTOMATION_CHANNEL
      action: 'executeSendTask'
      task: CmbSendTaskPayload
    }
  | {
      channel: typeof CMB_AUTOMATION_CHANNEL
      action: 'resumeSendTask'
      task: CmbSendTaskPayload
      mailId?: string
    }
  | {
      channel: typeof CMB_AUTOMATION_CHANNEL
      action: 'verifySendTask'
      taskKey: string
      mailId?: string
    }
  | {
      channel: typeof CMB_AUTOMATION_CHANNEL
      action: 'syncWalStates'
      taskKeys: string[]
      fnFileIds: string[]
      customerName?: string
      createStartDate?: string
      sendTasks?: CmbCrossVerifyTaskInput[]
    }
  | {
      channel: typeof CMB_AUTOMATION_CHANNEL
      action: 'openEasyMail'
      mailId: string
      title?: string
    }

export type CmbMarkFnReply =
  | { ok: true; receipt: CmbFnReceipt }
  | { ok: false; error: string; receipt?: CmbFnReceipt }

export type CmbExecuteSendReply =
  | { ok: true; receipt: CmbSendReceipt }
  | { ok: false; error: string; receipt?: CmbSendReceipt }

export type CmbSyncWalStatesReply =
  | {
      ok: true
      easyOrigin?: string
      sendReceipts: Record<string, CmbSendReceipt>
      clearedSendTaskKeys?: string[]
      crossVerifiedCount?: number
      fnMarkedFileIds: string[]
      fnPendingFileIds: string[]
    }
  | { ok: false; error: string }

export type CmbOpenEasyMailReply =
  | { ok: true }
  | { ok: false; error: string }

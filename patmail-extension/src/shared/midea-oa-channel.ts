export const MIDEA_AUTOMATION_CHANNEL = 'PATMAIL_MIDEA_OA'
export const MIDEA_IPMS_ORIGIN = 'https://ipms.midea.com'
export const MIDEA_IPMS_LOGIN_URL = 'https://ipms.midea.com/login.html'

export type MideaZtreeTypeLabel =
  | '官方回执（Official Receipt）'
  | '意见陈述书（OA Response/Argument）'

export interface MideaIpmsTabInfo {
  id: number
  title: string
  url: string
}

export interface MideaSessionInfo {
  loggedIn: boolean
  userName?: string
  userCode?: string
  message?: string
}

export interface MideaAutoLoginCredentials {
  account: string
  password: string
  emailPrefix: string
}

export type MideaSessionReply =
  | { ok: true; loggedIn: boolean; userName?: string; userCode?: string; tabs: MideaIpmsTabInfo[]; message: string }
  | { ok: false; error: string; tabs?: MideaIpmsTabInfo[] }

export type MideaAutoLoginReply =
  | {
      ok: true
      reused: boolean
      loggedIn: true
      userName?: string
      tab?: MideaIpmsTabInfo
      codeUsed?: boolean
      message: string
    }
  | {
      ok: false
      reused: false
      loggedIn: false
      tab?: MideaIpmsTabInfo
      error: string
    }

export interface MideaUploadAttachment {
  name: string
  mimeType: string
  base64: string
  targetTypeLabel: MideaZtreeTypeLabel
}

export interface MideaIpmsTaskIdentity {
  pendingTaskId: string
  workflowInstanceId: string
  taskId: string
}

export function isMideaUploadAttachment(value: unknown): value is MideaUploadAttachment {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const file = value as Partial<MideaUploadAttachment>
  const base64 = typeof file.base64 === 'string' ? file.base64.trim() : ''
  const paddingIndex = base64.indexOf('=')
  const dataLength = paddingIndex === -1 ? base64.length : paddingIndex
  const paddingLength = base64.length - dataLength
  let validBase64 = base64.length > 0 && base64.length % 4 === 0 && paddingLength <= 2
  if (paddingLength > 0 && dataLength % 4 !== 4 - paddingLength) validBase64 = false
  if (paddingLength === 0 && dataLength % 4 !== 0) validBase64 = false
  for (let index = 0; validBase64 && index < dataLength; index += 1) {
    const code = base64.charCodeAt(index)
    const isAlphaNumeric = (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 48 && code <= 57)
    if (!isAlphaNumeric && code !== 43 && code !== 47) validBase64 = false
  }
  if (paddingLength > 0 && base64.slice(dataLength) !== '='.repeat(paddingLength)) validBase64 = false
  return typeof file.name === 'string' && file.name.trim().length > 0 &&
    typeof file.mimeType === 'string' && file.mimeType.trim().length > 0 &&
    validBase64 &&
    (file.targetTypeLabel === '官方回执（Official Receipt）' ||
      file.targetTypeLabel === '意见陈述书（OA Response/Argument）')
}

export interface MideaEasyFileRef {
  fileId: string
  fileNo: string
  fileName: string
  fileDescription: string
  targetTypeLabel: MideaZtreeTypeLabel
}

export type MideaFetchEasyFileReply =
  | { ok: true; files: MideaUploadAttachment[] }
  | { ok: false; error: string }

export interface MideaCaseSubmitPayload {
  caseNumber: string
  officialPostDate: string
  appNo: string
  dateRange: string
  files: MideaUploadAttachment[]
  expectedTask?: MideaIpmsTaskIdentity
}

export interface MideaExecutionStep {
  name: string
  ok: boolean
  detail?: string
}

export interface MideaCaseSubmitReceipt {
  caseNumber: string
  status: 'submitted' | 'already_submitted' | 'failed'
  appNo?: string
  steps: MideaExecutionStep[]
  finishedAt: string
  error?: string
  taskIdentity?: MideaIpmsTaskIdentity
}

export type MideaListTabsReply =
  | { ok: true; tabs: MideaIpmsTabInfo[] }
  | { ok: false; error: string }

export type MideaOpenLoginTabReply =
  | { ok: true; tab: MideaIpmsTabInfo }
  | { ok: false; error: string }

export type MideaVerifyCodeReply =
  | { ok: true; code: string; subject: string }
  | { ok: false; error: string }

export interface MideaIpmsTaskContext {
  caseNumber: string
  pendingTaskId?: string
  workflowInstanceId?: string
  taskId?: string
  appNo?: string
  workClass?: string
  processStartDate?: string
  submitNodeStartDate?: string
  deadline?: string
}

export type MideaIpmsExportReply =
  | { ok: true; managementIds: string[]; tasks?: MideaIpmsTaskContext[]; exportTriggered: boolean; message: string }
  | { ok: false; error: string }

export type MideaSubmitCaseReply =
  | { ok: true; receipt: MideaCaseSubmitReceipt }
  | { ok: false; error: string; receipt?: MideaCaseSubmitReceipt }

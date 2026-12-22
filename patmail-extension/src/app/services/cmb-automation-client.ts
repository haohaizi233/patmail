import {
  CMB_AUTOMATION_CHANNEL,
  type CmbCrossVerifyTaskInput,
  type CmbExecuteSendReply,
  type CmbMarkFnReply,
  type CmbOpenEasyMailReply,
  type CmbSendTaskPayload,
  type CmbSyncWalStatesReply,
} from '../../shared/cmb-transfer-channel'

const SW_WAKE_ERROR_RE = /Receiving end does not exist|message port closed/i
const MAX_READ_RETRIES = 2

function sendCmbChannelOnce<T>(message: Record<string, unknown>): Promise<T> {
  return new Promise((resolve, reject) => {
    if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
      reject(new Error('当前环境不支持扩展后台通道。'))
      return
    }
    chrome.runtime.sendMessage({ channel: CMB_AUTOMATION_CHANNEL, ...message }, (response: T) => {
      const err = chrome.runtime.lastError?.message
      if (err) reject(new Error(err))
      else resolve(response)
    })
  })
}

async function sendCmbReadChannel<T>(message: Record<string, unknown>): Promise<T> {
  let lastError: unknown
  for (let attempt = 0; attempt <= MAX_READ_RETRIES; attempt += 1) {
    try {
      return await sendCmbChannelOnce<T>(message)
    } catch (error) {
      lastError = error
      const msg = error instanceof Error ? error.message : String(error)
      if (!SW_WAKE_ERROR_RE.test(msg) || attempt >= MAX_READ_RETRIES) {
        throw error
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error('扩展后台通道请求失败。')
}

export function markCmbFnBatch(params: { batchKey: string; fileIds: string[] }): Promise<CmbMarkFnReply> {
  return sendCmbChannelOnce<CmbMarkFnReply>({ action: 'markFnBatch', ...params })
}

export function verifyCmbFnBatch(params: { batchKey: string; fileIds: string[] }): Promise<CmbMarkFnReply> {
  return sendCmbReadChannel<CmbMarkFnReply>({ action: 'verifyFnBatch', ...params })
}

export function executeCmbSendTask(params: { task: CmbSendTaskPayload }): Promise<CmbExecuteSendReply> {
  return sendCmbChannelOnce<CmbExecuteSendReply>({ action: 'executeSendTask', ...params })
}

export function resumeCmbSendTask(params: { task: CmbSendTaskPayload; mailId?: string }): Promise<CmbExecuteSendReply> {
  return sendCmbChannelOnce<CmbExecuteSendReply>({ action: 'resumeSendTask', ...params })
}

export function verifyCmbSendTask(params: { taskKey: string; mailId?: string }): Promise<CmbExecuteSendReply> {
  return sendCmbReadChannel<CmbExecuteSendReply>({ action: 'verifySendTask', ...params })
}

export function submitCmbMailFlow(params: {
  taskKey: string
  linkedTaskKeys?: string[]
  mailId: string
  caseVolume?: string
  reviewerId?: string
  reviewerName?: string
  urgencyId?: string
  remark?: string
}): Promise<CmbExecuteSendReply> {
  return sendCmbChannelOnce<CmbExecuteSendReply>({ action: 'submitMailFlow', ...params })
}

export function syncCmbWalStates(params: {
  taskKeys: string[]
  fnFileIds: string[]
  customerName?: string
  createStartDate?: string
  sendTasks?: CmbCrossVerifyTaskInput[]
}): Promise<CmbSyncWalStatesReply> {
  return sendCmbReadChannel<CmbSyncWalStatesReply>({ action: 'syncWalStates', ...params })
}

export function openCmbEasyMail(params: { mailId: string; title?: string }): Promise<CmbOpenEasyMailReply> {
  return sendCmbReadChannel<CmbOpenEasyMailReply>({ action: 'openEasyMail', ...params })
}

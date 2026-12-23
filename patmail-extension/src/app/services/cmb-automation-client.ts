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

function sendCmbChannelOnce<T>(message: Record<string, unknown>, timeoutMs = 60_000): Promise<T> {
  return new Promise((resolve, reject) => {
    if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
      reject(new Error('当前环境不支持扩展后台通道。'))
      return
    }
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new Error('招商转文后台请求超时，请核验原站状态后重试。'))
    }, timeoutMs)
    const settleResolve = (value: T) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const settleReject = (error: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    }
    try {
      chrome.runtime.sendMessage({ channel: CMB_AUTOMATION_CHANNEL, ...message }, (response: T) => {
        const err = chrome.runtime.lastError?.message
        if (err) settleReject(new Error(err))
        else settleResolve(response)
      })
    } catch (error) {
      settleReject(error instanceof Error ? error : new Error(String(error)))
    }
  })
}

async function sendCmbReadChannel<T>(message: Record<string, unknown>, timeoutMs = 60_000): Promise<T> {
  let lastError: unknown
  for (let attempt = 0; attempt <= MAX_READ_RETRIES; attempt += 1) {
    try {
      return await sendCmbChannelOnce<T>(message, timeoutMs)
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
  return sendCmbChannelOnce<CmbMarkFnReply>({ action: 'markFnBatch', ...params }, 180_000)
}

export function verifyCmbFnBatch(params: { batchKey: string; fileIds: string[] }): Promise<CmbMarkFnReply> {
  return sendCmbReadChannel<CmbMarkFnReply>({ action: 'verifyFnBatch', ...params }, 60_000)
}

export function executeCmbSendTask(params: { task: CmbSendTaskPayload }): Promise<CmbExecuteSendReply> {
  return sendCmbChannelOnce<CmbExecuteSendReply>({ action: 'executeSendTask', ...params }, 180_000)
}

export function resumeCmbSendTask(params: { task: CmbSendTaskPayload; mailId?: string }): Promise<CmbExecuteSendReply> {
  return sendCmbChannelOnce<CmbExecuteSendReply>({ action: 'resumeSendTask', ...params }, 180_000)
}

export function verifyCmbSendTask(params: { taskKey: string; mailId?: string }): Promise<CmbExecuteSendReply> {
  return sendCmbReadChannel<CmbExecuteSendReply>({ action: 'verifySendTask', ...params }, 60_000)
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
  return sendCmbChannelOnce<CmbExecuteSendReply>({ action: 'submitMailFlow', ...params }, 120_000)
}

export function syncCmbWalStates(params: {
  taskKeys: string[]
  fnFileIds: string[]
  customerName?: string
  createStartDate?: string
  sendTasks?: CmbCrossVerifyTaskInput[]
}): Promise<CmbSyncWalStatesReply> {
  return sendCmbReadChannel<CmbSyncWalStatesReply>({ action: 'syncWalStates', ...params }, 60_000)
}

export function openCmbEasyMail(params: { mailId: string; title?: string }): Promise<CmbOpenEasyMailReply> {
  return sendCmbReadChannel<CmbOpenEasyMailReply>({ action: 'openEasyMail', ...params }, 60_000)
}

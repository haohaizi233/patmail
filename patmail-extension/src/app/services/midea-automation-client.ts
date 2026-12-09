import {
  MIDEA_AUTOMATION_CHANNEL,
  type MideaAutoLoginCredentials,
  type MideaAutoLoginReply,
  type MideaCaseSubmitPayload,
  type MideaEasyFileRef,
  type MideaFetchEasyFileReply,
  type MideaIpmsExportReply,
  type MideaListTabsReply,
  type MideaOpenLoginTabReply,
  type MideaSessionReply,
  type MideaSubmitCaseReply,
  type MideaVerifyCodeReply,
} from '../../shared/midea-oa-channel'

function sendMideaChannel<T>(message: Record<string, unknown>): Promise<T> {
  return new Promise((resolve, reject) => {
    if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
      reject(new Error('当前环境不支持扩展后台通道。'))
      return
    }
    chrome.runtime.sendMessage({ channel: MIDEA_AUTOMATION_CHANNEL, ...message }, (response: T) => {
      const err = chrome.runtime.lastError?.message
      if (err) reject(new Error(err))
      else resolve(response)
    })
  })
}

export function listMideaIpmsTabs(): Promise<MideaListTabsReply> {
  return sendMideaChannel<MideaListTabsReply>({ action: 'listIpmsTabs' })
}

export function checkMideaIpmsSession(): Promise<MideaSessionReply> {
  return sendMideaChannel<MideaSessionReply>({ action: 'checkIpmsSession' })
}

export function autoLoginMideaIpms(credentials?: MideaAutoLoginCredentials): Promise<MideaAutoLoginReply> {
  return sendMideaChannel<MideaAutoLoginReply>({ action: 'autoLoginIpms', credentials })
}

export function openMideaIpmsLoginTab(): Promise<MideaOpenLoginTabReply> {
  return sendMideaChannel<MideaOpenLoginTabReply>({ action: 'openIpmsLoginTab' })
}

export function fetchMideaEasyAttachments(files: MideaEasyFileRef[]): Promise<MideaFetchEasyFileReply> {
  return sendMideaChannel<MideaFetchEasyFileReply>({ action: 'fetchEasyAttachments', files })
}

export function fetchMideaExmailVerifyCode(): Promise<MideaVerifyCodeReply> {
  return sendMideaChannel<MideaVerifyCodeReply>({ action: 'fetchExmailVerifyCode' })
}

export function navigateAndExportMideaIpms(params: {
  tabId: number
  triggerExcelExport: boolean
}): Promise<MideaIpmsExportReply> {
  return sendMideaChannel<MideaIpmsExportReply>({ action: 'navigateAndExportIpms', ...params })
}

export function submitMideaIpmsCase(params: {
  tabId: number
  item: MideaCaseSubmitPayload
}): Promise<MideaSubmitCaseReply> {
  return sendMideaChannel<MideaSubmitCaseReply>({ action: 'submitIpmsCase', ...params })
}

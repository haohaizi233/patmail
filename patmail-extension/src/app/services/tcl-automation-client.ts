import {
  TCL_AUTOMATION_CHANNEL,
  type TclAutomationRequest,
  type TclCheckIpmsSessionReply,
  type TclListIpmsTabsReply,
  type TclListTemplatesReply,
  type TclOpenIpmsTabReply,
  type TclSyncWalStatesReply,
  type TclUploadReply,
  type TclVerifyIpmsArchiveReply,
} from '../../shared/tcl-transfer-channel'

const READ_ACTIONS = new Set(['listTemplates', 'listIpmsTabs', 'checkIpmsSession', 'verifyIpmsArchive', 'syncWalStates'])

async function sendTclCommand<T>(request: TclAutomationRequest): Promise<T> {
  const isRead = READ_ACTIONS.has(request.action)
  let lastErr: unknown
  for (let attempt = 1; attempt <= (isRead ? 2 : 1); attempt += 1) {
    try {
      const response = (await chrome.runtime.sendMessage(request)) as T | undefined
      if (response === undefined) {
        throw new Error('扩展后台没有返回结果，请刷新页面后重试。')
      }
      return response
    } catch (err) {
      lastErr = err
      const msg = err instanceof Error ? err.message : String(err)
      if (!isRead || attempt >= 2 || !/port closed|receiving end does not exist|没有返回/i.test(msg)) {
        throw err
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('TCL 后台调用失败。')
}

export function listTclEasyTemplates(): Promise<TclListTemplatesReply> {
  return sendTclCommand({ channel: TCL_AUTOMATION_CHANNEL, action: 'listTemplates' })
}

export function listTclIpmsTabs(): Promise<TclListIpmsTabsReply> {
  return sendTclCommand({ channel: TCL_AUTOMATION_CHANNEL, action: 'listIpmsTabs' })
}

export function checkTclIpmsSession(tabId?: number): Promise<TclCheckIpmsSessionReply> {
  return sendTclCommand({ channel: TCL_AUTOMATION_CHANNEL, action: 'checkIpmsSession', tabId })
}

export function verifyTclIpmsArchive(
  tabId?: number,
  archiveName?: string,
  waitForIdle?: boolean
): Promise<TclVerifyIpmsArchiveReply> {
  return sendTclCommand({ channel: TCL_AUTOMATION_CHANNEL, action: 'verifyIpmsArchive', tabId, archiveName, waitForIdle })
}

export function openTclIpmsTab(view: 'upload' | 'loop' = 'upload'): Promise<TclOpenIpmsTabReply> {
  return sendTclCommand({ channel: TCL_AUTOMATION_CHANNEL, action: 'openIpmsTab', view })
}

export function transferTclFromEasy(
  payload: Omit<Extract<TclAutomationRequest, { action: 'transferFromEasy' }>, 'channel' | 'action'>
): Promise<TclUploadReply> {
  return sendTclCommand({ channel: TCL_AUTOMATION_CHANNEL, action: 'transferFromEasy', ...payload })
}

export function uploadTclLocalZip(
  payload: Omit<Extract<TclAutomationRequest, { action: 'uploadLocalZip' }>, 'channel' | 'action'>
): Promise<TclUploadReply> {
  return sendTclCommand({ channel: TCL_AUTOMATION_CHANNEL, action: 'uploadLocalZip', ...payload })
}

export function syncTclWalStates(): Promise<TclSyncWalStatesReply> {
  return sendTclCommand({ channel: TCL_AUTOMATION_CHANNEL, action: 'syncWalStates' })
}

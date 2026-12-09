import {
  GEELY_AUTOMATION_CHANNEL,
  type GeelyExecuteProposalReply,
  type GeelyFetchExmailMailsReply,
  type GeelyListExmailTabsReply,
  type GeelyProposalSubmitPayload,
  type GeelyUploadFilePayload,
} from '../../shared/geely-proposal-channel'

function sendGeelyChannel<T>(message: Record<string, unknown>): Promise<T> {
  return new Promise((resolve, reject) => {
    if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
      reject(new Error('当前环境不支持扩展后台通道。'))
      return
    }
    chrome.runtime.sendMessage({ channel: GEELY_AUTOMATION_CHANNEL, ...message }, (response: T) => {
      const err = chrome.runtime.lastError?.message
      if (err) reject(new Error(err))
      else resolve(response)
    })
  })
}

export function listGeelyExmailTabs(): Promise<GeelyListExmailTabsReply> {
  return sendGeelyChannel<GeelyListExmailTabsReply>({ action: 'listExmailTabs' })
}

export function fetchGeelyExmailMails(params: {
  tabId: number
  caseNumbers: string[]
  keyword: string
  senderFilter?: string
}): Promise<GeelyFetchExmailMailsReply> {
  return sendGeelyChannel<GeelyFetchExmailMailsReply>({ action: 'fetchExmailMails', ...params })
}

export function executeGeelyProposal(params: {
  item: GeelyProposalSubmitPayload
  uploadFile?: GeelyUploadFilePayload | null
}): Promise<GeelyExecuteProposalReply> {
  return sendGeelyChannel<GeelyExecuteProposalReply>({ action: 'executeProposal', ...params })
}

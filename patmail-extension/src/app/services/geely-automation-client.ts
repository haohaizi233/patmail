import {
  GEELY_AUTOMATION_CHANNEL,
  type GeelyExmailCandidate,
  type GeelyExecuteProposalReply,
  type GeelyFetchExmailMailsReply,
  type GeelyListExmailBatchReply,
  type GeelyListExmailTabsReply,
  type GeelyListWalHistoryReply,
  type GeelyOpenEasyProposalReply,
  type GeelyProposalSubmitPayload,
  type GeelyReadExmailBodiesReply,
  type GeelyScanExmailMailsReply,
  type GeelySyncWalStatesReply,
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

export function scanGeelyExmailDomesticMails(params: {
  tabId: number
  keyword: string
  senderFilter?: string
  maxPages?: number
  dateStart?: string
  dateEnd?: string
}): Promise<GeelyScanExmailMailsReply> {
  return sendGeelyChannel<GeelyScanExmailMailsReply>({ action: 'scanExmailDomesticMails', ...params })
}

export function listGeelyExmailDomesticBatch(params: {
  tabId: number
  keyword: string
  senderFilter?: string
  startPage: number
  pageCount: number
  dateStart?: string
  dateEnd?: string
}): Promise<GeelyListExmailBatchReply> {
  return sendGeelyChannel<GeelyListExmailBatchReply>({ action: 'listExmailDomesticBatch', ...params })
}

export function readGeelyExmailBodies(params: {
  tabId: number
  candidates: GeelyExmailCandidate[]
}): Promise<GeelyReadExmailBodiesReply> {
  return sendGeelyChannel<GeelyReadExmailBodiesReply>({ action: 'readExmailBodies', ...params })
}

export function executeGeelyProposal(params: {
  item: GeelyProposalSubmitPayload
  uploadFile?: GeelyUploadFilePayload | null
}): Promise<GeelyExecuteProposalReply> {
  return sendGeelyChannel<GeelyExecuteProposalReply>({ action: 'executeProposal', ...params })
}

export function verifyGeelyProposal(params: {
  item: GeelyProposalSubmitPayload
  applyId?: string
  expectUpload?: boolean
}): Promise<GeelyExecuteProposalReply> {
  return sendGeelyChannel<GeelyExecuteProposalReply>({ action: 'verifyProposal', ...params })
}

export function resumeGeelyProposal(params: {
  item: GeelyProposalSubmitPayload
  applyId?: string
  uploadFile?: GeelyUploadFilePayload | null
}): Promise<GeelyExecuteProposalReply> {
  return sendGeelyChannel<GeelyExecuteProposalReply>({ action: 'resumeProposal', ...params })
}

export function syncGeelyWalStates(caseNumbers: string[]): Promise<GeelySyncWalStatesReply> {
  return sendGeelyChannel<GeelySyncWalStatesReply>({ action: 'syncWalStates', caseNumbers })
}

export function listGeelyWalHistory(): Promise<GeelyListWalHistoryReply> {
  return sendGeelyChannel<GeelyListWalHistoryReply>({ action: 'listWalHistory' })
}

export function openGeelyEasyProposal(params: {
  applyId: string
  title?: string
  caseTypeId?: string
}): Promise<GeelyOpenEasyProposalReply> {
  return sendGeelyChannel<GeelyOpenEasyProposalReply>({ action: 'openEasyProposal', ...params })
}

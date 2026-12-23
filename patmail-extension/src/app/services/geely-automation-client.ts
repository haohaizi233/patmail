import {
  GEELY_AUTOMATION_CHANNEL,
  type GeelyExmailCandidate,
  type GeelyExecuteFilingSyncReply,
  type GeelyExecuteProposalReply,
  type GeelyFetchExmailMailsReply,
  type GeelyFilingSyncPayload,
  type GeelyInspectFilingCaseReply,
  type GeelyInspectGrantCaseReply,
  type GeelyListExmailBatchReply,
  type GeelyListExmailTabsReply,
  type GeelyListWalHistoryReply,
  type GeelyOpenEasyCaseReply,
  type GeelyOpenEasyProposalReply,
  type GeelyProbeActiveProposalsReply,
  type GeelyProposalFlowSubmitOptions,
  type GeelyProposalFlowSubmitReply,
  type GeelyProposalSubmitPayload,
  type GeelyReadExmailBodiesReply,
  type GeelyScanExmailMailsReply,
  type GeelySyncFilingWalStatesReply,
  type GeelySyncWalStatesReply,
  type GeelyUploadFilePayload,
} from '../../shared/geely-proposal-channel'

const SW_WAKE_ERROR_RE = /Receiving end does not exist|message port closed|未返回有效响应/i
const READ_RETRY_DELAYS_MS = [300, 800, 1500] as const

function sendGeelyChannelOnce<T>(message: Record<string, unknown>): Promise<T> {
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

async function sendGeelyReadChannel<T>(message: Record<string, unknown>): Promise<T> {
  let lastError: unknown
  for (let attempt = 0; attempt <= READ_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      const res = await sendGeelyChannelOnce<T>(message)
      if (res === undefined || res === null) {
        throw new Error('扩展后台通道未返回有效响应。')
      }
      return res
    } catch (error) {
      lastError = error
      const msg = error instanceof Error ? error.message : String(error)
      if (!SW_WAKE_ERROR_RE.test(msg) || attempt >= READ_RETRY_DELAYS_MS.length) {
        throw error
      }
      await new Promise(resolve => setTimeout(resolve, READ_RETRY_DELAYS_MS[attempt]))
    }
  }
  throw lastError instanceof Error ? lastError : new Error('扩展后台通道请求失败。')
}

export function listGeelyExmailTabs(): Promise<GeelyListExmailTabsReply> {
  return sendGeelyReadChannel<GeelyListExmailTabsReply>({ action: 'listExmailTabs' })
}

export function fetchGeelyExmailMails(params: {
  tabId: number
  caseNumbers: string[]
  keyword: string
  senderFilter?: string
}): Promise<GeelyFetchExmailMailsReply> {
  return sendGeelyReadChannel<GeelyFetchExmailMailsReply>({ action: 'fetchExmailMails', ...params })
}

export function scanGeelyExmailDomesticMails(params: {
  tabId: number
  keyword: string
  senderFilter?: string
  maxPages?: number
  dateStart?: string
  dateEnd?: string
}): Promise<GeelyScanExmailMailsReply> {
  return sendGeelyReadChannel<GeelyScanExmailMailsReply>({ action: 'scanExmailDomesticMails', ...params })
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
  return sendGeelyReadChannel<GeelyListExmailBatchReply>({ action: 'listExmailDomesticBatch', ...params })
}

export function readGeelyExmailBodies(params: {
  tabId: number
  candidates: GeelyExmailCandidate[]
}): Promise<GeelyReadExmailBodiesReply> {
  return sendGeelyReadChannel<GeelyReadExmailBodiesReply>({ action: 'readExmailBodies', ...params })
}

export function executeGeelyProposal(params: {
  item: GeelyProposalSubmitPayload
  uploadFile?: GeelyUploadFilePayload | null
}): Promise<GeelyExecuteProposalReply> {
  return sendGeelyChannelOnce<GeelyExecuteProposalReply>({ action: 'executeProposal', ...params })
}

export function verifyGeelyProposal(params: {
  item: GeelyProposalSubmitPayload
  applyId?: string
  expectUpload?: boolean
}): Promise<GeelyExecuteProposalReply> {
  return sendGeelyReadChannel<GeelyExecuteProposalReply>({ action: 'verifyProposal', ...params })
}

export function resumeGeelyProposal(params: {
  item: GeelyProposalSubmitPayload
  applyId?: string
  uploadFile?: GeelyUploadFilePayload | null
}): Promise<GeelyExecuteProposalReply> {
  return sendGeelyChannelOnce<GeelyExecuteProposalReply>({ action: 'resumeProposal', ...params })
}

export function syncGeelyWalStates(caseNumbers: string[]): Promise<GeelySyncWalStatesReply> {
  return sendGeelyReadChannel<GeelySyncWalStatesReply>({ action: 'syncWalStates', caseNumbers })
}

export function listGeelyWalHistory(): Promise<GeelyListWalHistoryReply> {
  return sendGeelyReadChannel<GeelyListWalHistoryReply>({ action: 'listWalHistory' })
}

export function openGeelyEasyProposal(params: {
  applyId: string
  title?: string
  caseTypeId?: string
}): Promise<GeelyOpenEasyProposalReply> {
  return sendGeelyReadChannel<GeelyOpenEasyProposalReply>({ action: 'openEasyProposal', ...params })
}

export function openGeelyEasyCase(params: {
  caseId: string
  caseVolume?: string
  caseNumber?: string
  patentTitle?: string
}): Promise<GeelyOpenEasyCaseReply> {
  return sendGeelyReadChannel<GeelyOpenEasyCaseReply>({ action: 'openEasyCase', ...params })
}

export function inspectGeelyFilingCase(caseNumber: string): Promise<GeelyInspectFilingCaseReply> {
  return sendGeelyReadChannel<GeelyInspectFilingCaseReply>({ action: 'inspectGeelyFilingCase', caseNumber })
}

export function executeGeelyFilingSync(payload: GeelyFilingSyncPayload): Promise<GeelyExecuteFilingSyncReply> {
  return sendGeelyChannelOnce<GeelyExecuteFilingSyncReply>({ action: 'executeGeelyFilingSync', payload })
}

export function inspectGeelyGrantCase(caseNumber: string): Promise<GeelyInspectGrantCaseReply> {
  return sendGeelyReadChannel<GeelyInspectGrantCaseReply>({ action: 'inspectGeelyGrantCase', caseNumber })
}

export function syncGeelyFilingWalStates(caseNumbers: string[]): Promise<GeelySyncFilingWalStatesReply> {
  return sendGeelyReadChannel<GeelySyncFilingWalStatesReply>({ action: 'syncGeelyFilingWalStates', caseNumbers })
}

export function submitGeelyProposalFlow(params: {
  caseNumber: string
  applyId: string
  options: GeelyProposalFlowSubmitOptions
}): Promise<GeelyProposalFlowSubmitReply> {
  return sendGeelyChannelOnce<GeelyProposalFlowSubmitReply>({ action: 'submitProposalFlow', ...params })
}

export function probeGeelyActiveProposals(
  items: Array<{ caseNumber: string; patentName: string }>
): Promise<GeelyProbeActiveProposalsReply> {
  return sendGeelyReadChannel<GeelyProbeActiveProposalsReply>({ action: 'probeActiveProposals', items })
}

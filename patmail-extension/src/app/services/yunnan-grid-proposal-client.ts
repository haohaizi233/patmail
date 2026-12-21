import type { GeelyProposalFlowSubmitOptions, GeelyUploadFilePayload } from '../../shared/geely-proposal-channel'
import {
  YUNNAN_GRID_PROPOSAL_CHANNEL,
  type YunnanGridExecuteProposalReply,
  type YunnanGridListUndertakersReply,
  type YunnanGridOpenEasyProposalReply,
  type YunnanGridProposalRequest,
  type YunnanGridProposalSubmitFlowReply,
  type YunnanGridProposalSubmitPayload,
  type YunnanGridSyncWalStatesReply,
  type YunnanGridVerifyProposalReply,
} from '../../shared/yunnan-grid-proposal-channel'

function sendRequest<T>(payload: YunnanGridProposalRequest): Promise<T> {
  return new Promise((resolve, reject) => {
    try {
      chrome.runtime.sendMessage(payload, (response: T) => {
        const err = chrome.runtime.lastError?.message
        if (err) {
          reject(new Error(err))
          return
        }
        resolve(response)
      })
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)))
    }
  })
}

export function executeYunnanGridProposal(
  payload: YunnanGridProposalSubmitPayload,
  uploadFiles: GeelyUploadFilePayload[],
  resumeApplyId?: string
): Promise<YunnanGridExecuteProposalReply> {
  return sendRequest<YunnanGridExecuteProposalReply>({
    channel: YUNNAN_GRID_PROPOSAL_CHANNEL,
    action: 'executeProposal',
    payload,
    uploadFiles,
    ...(resumeApplyId ? { resumeApplyId } : {}),
  })
}

export function verifyYunnanGridProposal(params: {
  businessKey: string
  patentTitle: string
  customerName?: string
  applyId?: string
  expectedFileNames?: string[]
  payload?: Partial<YunnanGridProposalSubmitPayload>
}): Promise<YunnanGridVerifyProposalReply> {
  return sendRequest<YunnanGridVerifyProposalReply>({
    channel: YUNNAN_GRID_PROPOSAL_CHANNEL,
    action: 'verifyProposal',
    ...params,
  })
}

export function syncYunnanGridProposalWalStates(businessKeys: string[]): Promise<YunnanGridSyncWalStatesReply> {
  return sendRequest<YunnanGridSyncWalStatesReply>({
    channel: YUNNAN_GRID_PROPOSAL_CHANNEL,
    action: 'syncWalStates',
    businessKeys,
  })
}

export function submitYunnanGridProposalFlow(
  applyId: string,
  businessKey: string,
  options: GeelyProposalFlowSubmitOptions
): Promise<YunnanGridProposalSubmitFlowReply> {
  return sendRequest<YunnanGridProposalSubmitFlowReply>({
    channel: YUNNAN_GRID_PROPOSAL_CHANNEL,
    action: 'submitProposalFlow',
    applyId,
    businessKey,
    options,
  })
}

export function listYunnanGridUndertakers(): Promise<YunnanGridListUndertakersReply> {
  return sendRequest<YunnanGridListUndertakersReply>({
    channel: YUNNAN_GRID_PROPOSAL_CHANNEL,
    action: 'listUndertakers',
  })
}

export function openYunnanGridEasyProposal(
  applyId: string,
  title: string,
  caseTypeId?: string
): Promise<YunnanGridOpenEasyProposalReply> {
  return sendRequest<YunnanGridOpenEasyProposalReply>({
    channel: YUNNAN_GRID_PROPOSAL_CHANNEL,
    action: 'openEasyProposal',
    applyId,
    title,
    ...(caseTypeId ? { caseTypeId } : {}),
  })
}

export function openYunnanGridEasyCase(params: {
  caseId?: string
  caseVolume?: string
  patentTitle: string
  customerName?: string
}): Promise<YunnanGridOpenEasyProposalReply> {
  return sendRequest<YunnanGridOpenEasyProposalReply>({
    channel: YUNNAN_GRID_PROPOSAL_CHANNEL,
    action: 'openEasyCase',
    ...params,
  })
}

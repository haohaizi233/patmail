import type { GeelyProposalFlowSubmitOptions } from '../../shared/geely-proposal-channel'
import {
  QIHU360_PROPOSAL_CHANNEL,
  type Qihu360ConfirmDelegateReply,
  type Qihu360ExecuteProposalReply,
  type Qihu360ListOaDelegationsReply,
  type Qihu360OaTaskScope,
  type Qihu360OpenEasyProposalReply,
  type Qihu360ProposalRequest,
  type Qihu360ProposalSubmitFlowReply,
  type Qihu360ProposalSubmitPayload,
  type Qihu360SyncWalStatesReply,
  type Qihu360VerifyProposalReply,
} from '../../shared/qihu360-proposal-channel'

function sendRequest<T>(payload: Qihu360ProposalRequest): Promise<T> {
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

export function list360OaDelegations(scope: Qihu360OaTaskScope): Promise<Qihu360ListOaDelegationsReply> {
  return sendRequest<Qihu360ListOaDelegationsReply>({
    channel: QIHU360_PROPOSAL_CHANNEL,
    action: 'listOaDelegations',
    scope,
  })
}

export function execute360Proposal(
  payload: Qihu360ProposalSubmitPayload,
  resumeApplyId?: string
): Promise<Qihu360ExecuteProposalReply> {
  return sendRequest<Qihu360ExecuteProposalReply>({
    channel: QIHU360_PROPOSAL_CHANNEL,
    action: 'executeProposal',
    payload,
    ...(resumeApplyId ? { resumeApplyId } : {}),
  })
}

export function verify360Proposal(params: {
  managerNo: string
  applyId?: string
  expectUpload?: boolean
  disclosureFileName?: string
  payload?: Partial<Qihu360ProposalSubmitPayload>
}): Promise<Qihu360VerifyProposalReply> {
  return sendRequest<Qihu360VerifyProposalReply>({
    channel: QIHU360_PROPOSAL_CHANNEL,
    action: 'verifyProposal',
    ...params,
  })
}

export function sync360ProposalWalStates(managerNos: string[]): Promise<Qihu360SyncWalStatesReply> {
  return sendRequest<Qihu360SyncWalStatesReply>({
    channel: QIHU360_PROPOSAL_CHANNEL,
    action: 'syncWalStates',
    managerNos,
  })
}

export function submit360ProposalFlow(
  applyId: string,
  managerNo: string,
  options: GeelyProposalFlowSubmitOptions
): Promise<Qihu360ProposalSubmitFlowReply> {
  return sendRequest<Qihu360ProposalSubmitFlowReply>({
    channel: QIHU360_PROPOSAL_CHANNEL,
    action: 'submitProposalFlow',
    applyId,
    managerNo,
    options,
  })
}

export function confirm360ProposalDelegate(params: {
  dataId: string
  wfOInsId: string
  managerNo: string
  applyId?: string
  caseVolume?: string
  attorneyName?: string
}): Promise<Qihu360ConfirmDelegateReply> {
  return sendRequest<Qihu360ConfirmDelegateReply>({
    channel: QIHU360_PROPOSAL_CHANNEL,
    action: 'confirmDelegate',
    ...params,
  })
}

export function open360EasyProposal(
  applyId: string,
  title: string,
  caseTypeId?: string
): Promise<Qihu360OpenEasyProposalReply> {
  return sendRequest<Qihu360OpenEasyProposalReply>({
    channel: QIHU360_PROPOSAL_CHANNEL,
    action: 'openEasyProposal',
    applyId,
    title,
    ...(caseTypeId ? { caseTypeId } : {}),
  })
}

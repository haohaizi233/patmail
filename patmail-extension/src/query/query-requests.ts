import { MessageType, type ContentRequest, type MessageBridge } from '../shared/message'

type QueryPayload<T extends ContentRequest['type']> = Extract<ContentRequest, { type: T }>['payload']

/** 使用调用方的 EASY 通道，保留其账号作用域、工作流标识和原始回执。 */
export function searchFilings(bridge: MessageBridge, payload: QueryPayload<typeof MessageType.SearchFiling>, signal?: AbortSignal) {
  return bridge.request({ type: MessageType.SearchFiling, payload }, signal)
}

export function searchFees(bridge: MessageBridge, payload: QueryPayload<typeof MessageType.SearchFee>, signal?: AbortSignal) {
  return bridge.request({ type: MessageType.SearchFee, payload }, signal)
}

export function searchPatents(bridge: MessageBridge, payload: QueryPayload<typeof MessageType.SearchPatent>, signal?: AbortSignal) {
  return bridge.request({ type: MessageType.SearchPatent, payload }, signal)
}

export function searchNotices(bridge: MessageBridge, payload: QueryPayload<typeof MessageType.SearchNotice>, signal?: AbortSignal) {
  return bridge.request({ type: MessageType.SearchNotice, payload }, signal)
}

export function readEasyCaseAnnuity(bridge: MessageBridge, payload: QueryPayload<typeof MessageType.ReadEasyCaseAnnuity>, signal?: AbortSignal) {
  return bridge.request({ type: MessageType.ReadEasyCaseAnnuity, payload }, signal)
}

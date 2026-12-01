import { sameOperatorId } from './connection'
import { isRecord } from './guards'

export const PCT_SAME_OPERATOR_REQUIRED = '请用同一人的 EASY 账号登录两端，再执行或续办全流程。'

type PctOperator = { operatorId: string; loginName?: string }

export function samePctNoticeOperator(left: PctOperator, right: PctOperator): boolean {
  if (!left.operatorId || !right.operatorId) return false
  const first = left.loginName?.trim().toLowerCase()
  const second = right.loginName?.trim().toLowerCase()
  // Login names can match even when each EASY system assigns a different user GUID.
  return first && second ? first === second : sameOperatorId(left.operatorId, right.operatorId)
}

export interface PctNoticeRunOwner {
  runId: string
  origin: string
  operatorId: string
}

export interface PctNoticeWriteTag extends PctNoticeRunOwner {
  importRound?: 1 | 2
  replayIdentities?: PctReplayHold[]
  deleteIdentities?: PctReplayHold[]
  reconcileImportOnly?: true
  retryFailedReplay?: true
}

export const PCT_NOTICE_WRITE_TIMEOUT_MS = 30 * 60_000
export const PCT_NOTICE_SME_LIST_TIMEOUT_MS = 600_000

export interface PctReplayHold {
  fid: string
  serial: string
  applications: string[]
}
export function isPctReplayHold(value: unknown): value is PctReplayHold {
  return isRecord(value) && typeof value.fid === 'string' && Boolean(value.fid.trim()) &&
    typeof value.serial === 'string' && Boolean(value.serial.trim()) &&
    Array.isArray(value.applications) && value.applications.length > 0 &&
    value.applications.every((app: unknown) => typeof app === 'string' && Boolean(app.trim()))
}

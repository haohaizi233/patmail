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
  progressId?: string
  importRound?: 1 | 2
  replayIdentities?: PctReplayHold[]
  deleteIdentities?: PctReplayHold[]
  deleteAccounts?: string[]
  reconcileDeleteOnly?: true
  reconcileImportOnly?: true
  retryFailedReplay?: true
  replayRetryLimit?: number
}

export const PCT_DELETION_PROGRESS_CHANNEL = 'patmail-pct-deletion-progress'

export interface PctDeletionReadbackProgress {
  phase: 'reading' | 'waiting' | 'received' | 'failed'
  query: 'application' | 'original'
  accountIndex: number
  accountCount: number
  pageIndex: number
  elapsedMs: number
}

export function isPctDeletionReadbackProgress(value: unknown): value is PctDeletionReadbackProgress {
  if (!isRecord(value)) return false
  const { phase, query, accountIndex, accountCount, pageIndex, elapsedMs } = value
  const isCount = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0
  return (phase === 'reading' || phase === 'waiting' || phase === 'received' || phase === 'failed') &&
    (query === 'application' || query === 'original') && isCount(accountIndex) && isCount(accountCount) &&
    accountIndex <= accountCount && isCount(pageIndex) && pageIndex <= 50 &&
    typeof elapsedMs === 'number' && Number.isSafeInteger(elapsedMs) && elapsedMs >= 0
}

export const PCT_NOTICE_WRITE_TIMEOUT_MS = 30 * 60_000
export const PCT_REPLAY_RETRY_LIMIT = 5
export const PCT_REPLAY_RETRY_MAX = 10
export const PCT_REPLAY_RECEIPT_BATCH_SIZE = 50
export const PCT_REPLAY_QUEUE_WAIT_MINUTES = [5, 10, 20] as const
export const PCT_REPLAY_QUEUE_WAIT_DEFAULT = 10
export const PCT_REPLAY_QUEUE_CHECK_INTERVAL_MS = 30_000

export function isPctReplayRetryLimit(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= PCT_REPLAY_RETRY_MAX
}

export function isPctReplayQueueWait(value: unknown): value is typeof PCT_REPLAY_QUEUE_WAIT_MINUTES[number] {
  return PCT_REPLAY_QUEUE_WAIT_MINUTES.some(minutes => minutes === value)
}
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

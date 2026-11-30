import { isRecord } from './guards'

export interface PctNoticeRunOwner {
  runId: string
  origin: string
  operatorId: string
}

export interface PctNoticeWriteTag extends PctNoticeRunOwner {
  importRound?: 1 | 2
  replayIdentities?: PctReplayHold[]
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

import type { ExpectedAccountScope } from './connection'
import { isRecord } from './guards'

export const LAW_REMARKS_WORKFLOW_ID = 'law-article-remarks'
export const LAW_REMARKS_MAX_CASES = 300

export const LAW_REMARK_STATUSES = [
  'queued', 'ready', 'not-found', 'ambiguous', 'no-process', 'no-laws', 'already-present',
  'unsupported', 'saved', 'verified', 'stale', 'pending', 'failed'
] as const
export type LawRemarkStatus = typeof LAW_REMARK_STATUSES[number]

export interface LawRemarkTarget {
  caseId: string
  procId: string
  snapshot: string
  receipt: string
}

export interface LawRemarkPdfRef {
  caseId: string
  procId: string
  fileNo: string
  fileName: string
}

export interface LawRemarkRow {
  volume: string
  status: LawRemarkStatus
  message: string
  process?: string
  procId?: string
  stage?: string
  original?: string
  proposed?: string
  target?: LawRemarkTarget
  pdfRef?: LawRemarkPdfRef
  pdfLaws?: string[]
}

export interface LawRemarkWrite extends LawRemarkTarget {
  volume: string
  expectedScope: ExpectedAccountScope
  verifyOnly?: boolean
  pdfLaws?: string[]
}

export const isLawVolume = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 100 && !/[\s<>&]/u.test(value)

export const isLawId = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)

export const isLawDigest = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)

export const isPatentLawCitation = (value: unknown): value is string =>
  typeof value === 'string' && /^(?:专利法|专利法实施细则)第\d+条(?:第\d+款)?$/u.test(value)

export const isLawPdfFileNo = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 40 && /^[A-Za-z0-9_-]+$/.test(value)

export const isLawPdfFileName = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 180 && !/[;<>\r\n]/.test(value)

export function isLawRemarkPdfRef(value: unknown): value is LawRemarkPdfRef {
  return isRecord(value) && isLawId(value.caseId) && isLawId(value.procId) &&
    isLawPdfFileNo(value.fileNo) && isLawPdfFileName(value.fileName)
}

export function isLawRemarkPdfLaws(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 32 && value.every(isPatentLawCitation)
}

export function isLawRemarkTarget(value: unknown): value is LawRemarkTarget {
  return isRecord(value) && isLawId(value.caseId) && isLawId(value.procId) &&
    isLawDigest(value.snapshot) && isLawDigest(value.receipt)
}

export function isLawRemarkRow(value: unknown): value is LawRemarkRow {
  return isRecord(value) && isLawVolume(value.volume) &&
    LAW_REMARK_STATUSES.some(status => value.status === status) && typeof value.message === 'string' &&
    (value.process === undefined || typeof value.process === 'string') &&
    (value.procId === undefined || isLawId(value.procId)) &&
    (value.stage === undefined || typeof value.stage === 'string') &&
    (value.original === undefined || typeof value.original === 'string') &&
    (value.proposed === undefined || typeof value.proposed === 'string') &&
    (value.target === undefined || isLawRemarkTarget(value.target)) &&
    (value.pdfRef === undefined || isLawRemarkPdfRef(value.pdfRef)) &&
    (value.pdfLaws === undefined || isLawRemarkPdfLaws(value.pdfLaws))
}

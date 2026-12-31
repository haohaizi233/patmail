export type QueryExecutionStatus =
  | 'QUEUED'
  | 'RUNNING'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'PARTIAL'
  | 'PAUSED'
  | 'CANCELLED'
  | 'AUTH_REQUIRED'
  | 'UNKNOWN'

export type PatentLegalStatus =
  | 'PENDING'
  | 'GRANTED'
  | 'VALID'
  | 'TERMINATED'
  | 'INVALIDATED'
  | 'UNKNOWN'

export type PaymentStatus =
  | 'PAID'
  | 'UNPAID'
  | 'PARTIALLY_PAID'
  | 'NOT_APPLICABLE'
  | 'NO_PAYABLE_RECORD'
  | 'UNKNOWN'

export type VerificationRiskStatus =
  | 'NORMAL'
  | 'UPCOMING'
  | 'URGENT'
  | 'OVERDUE'
  | 'LEGAL_STATUS_RISK'
  | 'RECONCILIATION_CONFLICT'
  | 'MANUAL_REVIEW_REQUIRED'
  | 'UNKNOWN'

export type SourceCoverageStatus =
  | 'NOT_REQUESTED'
  | 'PENDING'
  | 'COMPLETE'
  | 'EXPLICIT_EMPTY'
  | 'PARTIAL'
  | 'UNKNOWN'
  | 'ERROR'
  | 'AUTH_REQUIRED'
  | 'PERMISSION_DENIED'
  | 'RATE_LIMITED'

export type SourceSubqueryKind =
  | 'cnipa_cpquery_fyxx'
  | 'cnipa_cpquery_sqxx'
  | 'cnipa_interactive_batch'
  | 'cnipa_fjba'
  | 'easy_fee_search'
  | 'easy_ic_search'
  | 'easy_case_proc'
  | 'easy_case_official_fee'

export interface SourceCoverageRecord {
  source: 'CNIPA' | 'EASY'
  system?: 'large' | 'sme' | 'cpquery' | 'interactive'
  subquery: SourceSubqueryKind
  caseId?: string
  status: SourceCoverageStatus
  requestedPages: number
  retrievedPages: number
  reportedTotal: number | null
  uniqueRows: number
  invalidRows: number
  deduplicatedRows: number
  completionReason: string
  errorCode?: string
  errorMessage?: string
  observedAt: string
  evidenceRefs: string[]
}

export type BusinessVerdict =
  | 'MATCHED'
  | 'MISMATCH'
  | 'NEEDS_REVIEW'
  | 'NOT_APPLICABLE'
  | 'IDENTITY_CONFLICT'

export function isCoverageComplete(status: SourceCoverageStatus): boolean {
  return status === 'COMPLETE' || status === 'EXPLICIT_EMPTY'
}

export interface PatentFeeRecord {
  recordId: string
  applicationNumber: string
  source: 'CNIPA' | 'EASY'
  feeType: string | null
  feeTypeRaw: string | null
  feeCategory: 'ANNUAL_FEE' | 'SURCHARGE' | 'GRANT_FEE' | 'OTHER' | 'UNCLASSIFIED'
  patentYear: number | null
  payableAmount: string | null
  paidAmount: string | null
  surchargeAmount: string | null
  currency: string | null
  normalDueDate: string | null
  additionalPaymentDueDate: string | null
  actualPaymentDate: string | null
  paymentStatus: PaymentStatus
  sourceRecordId: string | null
  isAgencyFee?: boolean
  canonicalKey?: string
  weakIdentity?: boolean
  rawPaymentStatus?: string | null
  paymentStatusConflict?: boolean
  system?: 'large' | 'sme'
  easyCaseId?: string
  observedAt: string
  evidenceRef: string | null
  parserVersion: string
}

export const ANNUITY_PARSER_VERSION = 'cnipa-annuity-v1.0.0'

const YEAR_CN_MAP: Record<string, number> = {
  一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
}

export function extractPatentYear(feeTypeRaw: string | null | undefined): number | null {
  if (!feeTypeRaw) return null
  const numMatch = /第\s*(\d{1,2})\s*年/.exec(feeTypeRaw)
  if (numMatch) {
    const year = Number(numMatch[1])
    return year >= 1 && year <= 25 ? year : null
  }
  const cnMatch = /第\s*([一二三四五六七八九十]{1,3})\s*年/.exec(feeTypeRaw)
  if (cnMatch) {
    const token = cnMatch[1]
    if (token in YEAR_CN_MAP) return YEAR_CN_MAP[token]
    if (token.startsWith('十') && token.length === 2 && token[1] in YEAR_CN_MAP) return 10 + YEAR_CN_MAP[token[1]]
    if (token === '二十') return 20
    if (token.startsWith('二十') && token.length === 3 && token[2] in YEAR_CN_MAP) return 20 + YEAR_CN_MAP[token[2]]
  }
  return null
}

export function classifyFeeType(feeTypeRaw: string | null | undefined): {
  feeType: string | null
  feeCategory: PatentFeeRecord['feeCategory']
} {
  if (!feeTypeRaw || !feeTypeRaw.trim()) {
    return { feeType: null, feeCategory: 'UNCLASSIFIED' }
  }
  const text = feeTypeRaw.trim()
  if (/滞纳金/.test(text)) {
    return { feeType: '年费滞纳金', feeCategory: 'SURCHARGE' }
  }
  if (/年费/.test(text)) {
    const year = extractPatentYear(text)
    return {
      feeType: year ? `第${year}年年费` : '年费',
      feeCategory: 'ANNUAL_FEE',
    }
  }
  if (/登记费|印花税|公告印刷费/.test(text)) {
    return { feeType: text, feeCategory: 'GRANT_FEE' }
  }
  if (/申请费|公布印刷费|印刷费|附加费|实质审查|实审|复审|恢复权利|著录项目变更|优先权|延长期限/.test(text)) {
    return { feeType: text, feeCategory: 'OTHER' }
  }
  return { feeType: text, feeCategory: 'UNCLASSIFIED' }
}

/**
 * 精确日历月份加减（处理闰年、月底对齐，严禁使用固定 180 天替代 6 个月期限）。
 */
export function addCalendarMonths(isoDate: string, months: number): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim())
  if (!m) return null
  const year = Number(m[1])
  const monthIndex = Number(m[2]) - 1
  const day = Number(m[3])
  if (monthIndex < 0 || monthIndex > 11 || day < 1 || day > 31) return null

  const totalMonths = year * 12 + monthIndex + months
  const targetYear = Math.floor(totalMonths / 12)
  const targetMonthIndex = ((totalMonths % 12) + 12) % 12
  const maxDay = new Date(Date.UTC(targetYear, targetMonthIndex + 1, 0)).getUTCDate()
  const targetDay = Math.min(day, maxDay)
  return `${targetYear}-${String(targetMonthIndex + 1).padStart(2, '0')}-${String(targetDay).padStart(2, '0')}`
}

export function diffDaysFromDate(fromIsoDate: string, toIsoDate: string): number | null {
  const a = /^(\d{4})-(\d{2})-(\d{2})$/.exec(fromIsoDate.trim())
  const b = /^(\d{4})-(\d{2})-(\d{2})$/.exec(toIsoDate.trim())
  if (!a || !b) return null
  const t1 = Date.UTC(Number(a[1]), Number(a[2]) - 1, Number(a[3]))
  const t2 = Date.UTC(Number(b[1]), Number(b[2]) - 1, Number(b[3]))
  return Math.round((t2 - t1) / 86_400_000)
}

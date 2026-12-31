export type CnipaCapabilityStatus = 'AVAILABLE' | 'UNAVAILABLE' | 'UNKNOWN'

export type CnipaErrorClass =
  | 'retryable'
  | 'manual_intervention'
  | 'non_retryable'
  | 'empty_business_result'
  | 'unknown'

export type CnipaReadOnlyOperation =
  | 'check_interactive_session'
  | 'check_cpquery_session'
  | 'query_batch_payable_fees'
  | 'query_single_payable_fees'
  | 'query_cpquery_fee_detail'
  | 'query_cpquery_basic_info'
  | 'query_fee_reduction_filing'

export const CNIPA_READONLY_OPERATION_WHITELIST: ReadonlySet<CnipaReadOnlyOperation> = new Set([
  'check_interactive_session',
  'check_cpquery_session',
  'query_batch_payable_fees',
  'query_single_payable_fees',
  'query_cpquery_fee_detail',
  'query_cpquery_basic_info',
  'query_fee_reduction_filing',
])

export const CNIPA_CAPABILITIES = {
  checkSession: 'AVAILABLE' as CnipaCapabilityStatus,
  queryPayableFees: 'AVAILABLE' as CnipaCapabilityStatus,
  queryBatchPayableFees: 'AVAILABLE' as CnipaCapabilityStatus,
  queryPatent: 'UNKNOWN' as CnipaCapabilityStatus,
  queryHistoricalFees: 'AVAILABLE' as CnipaCapabilityStatus,
  queryLegalStatus: 'UNKNOWN' as CnipaCapabilityStatus,
} as const

export interface CnipaRawFeeItem {
  feiyongmc?: string
  feiyongdm?: string
  yingjiaoje?: string | number | null
  shijiaoje?: string | number | null
  feiyongbz?: string | number | null
  jiaofeiqxjmr?: string | null
  bizhong?: string | number | null
  waibije?: string | number | null
  beizhu?: string | null
}

export interface CnipaPayableFeeEntry {
  applicationNumber: string
  feeTypeRaw: string | null
  feeCode: string | null
  payableAmount: string | null
  currency: string | null
  dueDate: string | null
  remark: string | null
  paymentStatus?: 'PAID' | 'UNPAID' | 'PARTIALLY_PAID' | 'UNKNOWN'
  paidAmount?: string | null
  actualPaymentDate?: string | null
  receiptNumber?: string | null
  payerName?: string | null
  rawStatus?: string | null
  isSurcharge?: boolean
  raw?: CnipaRawFeeItem
}

export interface CnipaPatentBasicInfo {
  applicationDate: string | null
  patentTitle: string | null
  applicant: string | null
  patentType: string | null
  patentTypeSource?: 'inferred_from_app_no' | 'official'
  officialCaseStatus: string | null
  legalStatusText: string | null
}

export interface CnipaFeeReductionRecord {
  businessType: string | null
  filerType: string | null
  filerName: string
  idNumber: string
  idType: string | null
  filingDate: string | null
  filingYear: string | null
  validUntil: string | null
  filingStatus: string | null
  filingStatusCode: number | null
}

export interface CnipaFeeReductionQueryOutcome {
  filerName: string
  idNumber: string
  outcome: 'has_records' | 'no_record' | 'auth_required' | 'rate_limited' | 'parse_error' | 'error'
  records: CnipaFeeReductionRecord[]
  total: number | null
  size?: number
  current?: number
  invalidRowCount?: number
  coverageStatus?: 'COMPLETE' | 'EXPLICIT_EMPTY' | 'PARTIAL' | 'ERROR' | 'AUTH_REQUIRED' | 'RATE_LIMITED'
  message: string
  errorClass?: CnipaErrorClass
  httpStatus?: number
  businessCode?: number | string | null
  retryAfterMs?: number | null
  observedAt: string
  evidenceRef: string
}

export interface CnipaSurchargeTier {
  periodText: string | null
  startDate: string | null
  endDate: string | null
  annualFeeAmount: string | null
  surchargeAmount: string | null
  totalAmount: string | null
}

export interface CnipaApplicationFeeOutcome {
  applicationNumber: string
  outcome:
    | 'has_payable'
    | 'all_paid'
    | 'no_payable_record'
    | 'invalid_number'
    | 'auth_required'
    | 'permission_denied'
    | 'rate_limited'
    | 'parse_error'
    | 'error'
  dataSource?: 'cpquery' | 'interactive'
  basicInfo?: CnipaPatentBasicInfo
  fees: CnipaPayableFeeEntry[]
  surchargeSchedule?: CnipaSurchargeTier[]
  invalidRowCount?: number
  unknownStatusCount?: number
  coverageStatus?: 'COMPLETE' | 'EXPLICIT_EMPTY' | 'PARTIAL' | 'ERROR' | 'AUTH_REQUIRED' | 'PERMISSION_DENIED' | 'RATE_LIMITED'
  message: string
  errorClass?: CnipaErrorClass
  httpStatus?: number
  businessCode?: number | string | null
  retryAfterMs?: number | null
  observedAt: string
  evidenceRef: string
}

export interface CnipaBatchFeeQueryResult {
  ok: boolean
  outcomes: CnipaApplicationFeeOutcome[]
  missingApplicationNumbers: string[]
  total: number | null
  size: number
  current: number
  errorClass?: CnipaErrorClass
  code?: string
  message: string
  httpStatus?: number
  businessCode?: number | string | null
  observedAt: string
}

export interface CnipaPlatformCapabilities {
  checkSession(options?: { force?: boolean }): Promise<{
    interactive: { authenticated: boolean; status: string; message: string; tabId: number | null }
    cpquery: { authenticated: boolean; status: string; message: string; tabId: number | null }
  }>
  queryPayableFees(applicationNumber: string, tabId?: number): Promise<CnipaApplicationFeeOutcome>
  queryBatchPayableFees(
    applicationNumbers: readonly string[],
    options?: { tabId?: number; size?: number; current?: number },
  ): Promise<CnipaBatchFeeQueryResult>
  queryCpqueryFees?(applicationNumber: string, tabId?: number): Promise<CnipaApplicationFeeOutcome>
  queryCpqueryBasicInfo?(
    applicationNumber: string,
    tabId?: number,
  ): Promise<{
    ok: boolean
    rateLimited?: boolean
    authRequired?: boolean
    permissionDenied?: boolean
    basicInfo?: CnipaPatentBasicInfo
    retryAfterMs?: number | null
  }>
  queryFeeReductionFiling?(
    filerName: string,
    idNumber: string,
    options?: { tabId?: number; size?: number; current?: number },
  ): Promise<CnipaFeeReductionQueryOutcome>
}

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

export const CNIPA_READONLY_OPERATION_WHITELIST: ReadonlySet<CnipaReadOnlyOperation> = new Set([
  'check_interactive_session',
  'check_cpquery_session',
  'query_batch_payable_fees',
  'query_single_payable_fees',
])

export const CNIPA_CAPABILITIES = {
  checkSession: 'AVAILABLE' as CnipaCapabilityStatus,
  queryPayableFees: 'AVAILABLE' as CnipaCapabilityStatus,
  queryBatchPayableFees: 'AVAILABLE' as CnipaCapabilityStatus,
  queryPatent: 'UNKNOWN' as CnipaCapabilityStatus,
  queryHistoricalFees: 'UNKNOWN' as CnipaCapabilityStatus,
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
  raw?: CnipaRawFeeItem
}

export interface CnipaApplicationFeeOutcome {
  applicationNumber: string
  outcome: 'has_payable' | 'no_payable_record' | 'invalid_number' | 'auth_required' | 'permission_denied' | 'rate_limited' | 'parse_error' | 'error'
  fees: CnipaPayableFeeEntry[]
  message: string
  errorClass?: CnipaErrorClass
  httpStatus?: number
  businessCode?: number | string | null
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
  checkSession(): Promise<{
    interactive: { authenticated: boolean; status: string; message: string; tabId: number | null }
    cpquery: { authenticated: boolean; status: string; message: string; tabId: number | null }
  }>
  queryPayableFees(applicationNumber: string, tabId?: number): Promise<CnipaApplicationFeeOutcome>
  queryBatchPayableFees(
    applicationNumbers: readonly string[],
    options?: { tabId?: number; size?: number; current?: number },
  ): Promise<CnipaBatchFeeQueryResult>
}

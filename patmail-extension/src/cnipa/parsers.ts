import { isRecord } from '../shared/guards'
import type {
  CnipaApplicationFeeOutcome,
  CnipaBatchFeeQueryResult,
  CnipaErrorClass,
  CnipaPayableFeeEntry,
  CnipaRawFeeItem,
} from './types'

function normalizeAppNoForMatch(value: string): string {
  return value.trim().replace(/^[A-Za-z]{2}/, '').replace(/[\W_]/g, '').toUpperCase()
}

function toStringOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed.length ? trimmed : null
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return null
}

function mapCurrency(raw: unknown): string | null {
  if (raw === null || raw === undefined || raw === '') return null
  if (raw === 1 || raw === '1') return 'CNY'
  if (typeof raw === 'string' || typeof raw === 'number') return String(raw).trim() || null
  return null
}

function parseFeeItem(applicationNumber: string, raw: unknown): CnipaPayableFeeEntry | null {
  if (!isRecord(raw)) return null
  const item = raw as CnipaRawFeeItem
  const dueRaw = toStringOrNull(item.jiaofeiqxjmr)
  const dueDate = dueRaw ? dueRaw.slice(0, 10).replaceAll('/', '-') : null
  return {
    applicationNumber,
    feeTypeRaw: toStringOrNull(item.feiyongmc),
    feeCode: toStringOrNull(item.feiyongdm),
    payableAmount: toStringOrNull(item.yingjiaoje ?? item.shijiaoje ?? item.feiyongbz),
    currency: mapCurrency(item.bizhong),
    dueDate,
    remark: toStringOrNull(item.beizhu),
    raw: item,
  }
}

export function classifyCnipaError(
  httpStatus: number,
  businessCode: number | string | null | undefined,
  message: string,
): { errorClass: CnipaErrorClass; code: string } {
  if (httpStatus === 401 || businessCode === 401) {
    return { errorClass: 'manual_intervention', code: 'AUTH_REQUIRED' }
  }
  if (httpStatus === 403 || /验证码|captcha|安全校验/i.test(message)) {
    return { errorClass: 'manual_intervention', code: 'FORBIDDEN_OR_CHALLENGE' }
  }
  if (httpStatus === 429) {
    return { errorClass: 'manual_intervention', code: 'RATE_LIMITED' }
  }
  if (businessCode === 999998 || /无权访问/.test(message)) {
    return { errorClass: 'manual_intervention', code: 'PERMISSION_DENIED' }
  }
  if (businessCode === 939016) {
    return { errorClass: 'non_retryable', code: 'INVALID_APPLICATION_NUMBER' }
  }
  if (httpStatus === 400 && businessCode === 400 && /无应缴费/.test(message)) {
    return { errorClass: 'empty_business_result', code: 'NO_PAYABLE_RECORD' }
  }
  if (httpStatus >= 500 || businessCode === 910400 || httpStatus === 0) {
    return { errorClass: 'retryable', code: 'UPSTREAM_ERROR' }
  }
  return { errorClass: 'unknown', code: 'UNKNOWN_BUSINESS_CODE' }
}

export interface ParseBatchPayableInput {
  requestedApplicationNumbers: readonly string[]
  httpStatus: number
  body: unknown
  observedAt?: string
  evidenceRefPrefix?: string
  size?: number
  current?: number
}

/**
 * 解析 CNIPA `POST /zljffw/fycx/yjfywbl/listyjf-batchhdpage` 响应。
 * 严格遵循：
 * - HTTP 200 不等于业务成功（必须校验 `code === 200`）。
 * - 缺少 `feeList` 的记录判定为 `no_payable_record`，绝不标为已缴费。
 * - 按 `shenqingh` 匹配回输入案件，严禁依赖数组顺序。
 * - 结构突变时显式返回 `parse_error` / `unknown`。
 */
export function parseBatchPayableResponse(input: ParseBatchPayableInput): CnipaBatchFeeQueryResult {
  const observedAt = input.observedAt ?? new Date().toISOString()
  const prefix = input.evidenceRefPrefix ?? `cnipa-fee-${Date.now()}`
  const size = input.size ?? Math.max(10, input.requestedApplicationNumbers.length)
  const current = input.current ?? 1
  const normalizedRequested = input.requestedApplicationNumbers.map(appNo => ({
    raw: appNo,
    key: normalizeAppNoForMatch(appNo),
  }))

  if (!isRecord(input.body)) {
    return {
      ok: false,
      outcomes: normalizedRequested.map(({ raw }, idx) => ({
        applicationNumber: raw,
        outcome: 'parse_error',
        fees: [],
        message: '原站返回非 JSON 或空响应体，无法判定费用状态。',
        errorClass: 'unknown',
        httpStatus: input.httpStatus,
        businessCode: null,
        observedAt,
        evidenceRef: `${prefix}#${idx}`,
      })),
      missingApplicationNumbers: [...input.requestedApplicationNumbers],
      total: null,
      size,
      current,
      errorClass: 'unknown',
      code: 'NON_JSON_RESPONSE',
      message: '原站返回非 JSON 响应。',
      httpStatus: input.httpStatus,
      businessCode: null,
      observedAt,
    }
  }

  const businessCode = (input.body.code ?? null) as number | string | null
  const message =
    typeof input.body.message === 'string'
      ? input.body.message
      : typeof input.body.msg === 'string'
        ? input.body.msg
        : ''

  // 单件无应缴费：HTTP 400 + code 400 + "<sqh>无应缴费!"
  if (input.httpStatus === 400 && businessCode === 400 && /无应缴费/.test(message)) {
    const outcomes: CnipaApplicationFeeOutcome[] = normalizedRequested.map(({ raw }, idx) => ({
      applicationNumber: raw,
      outcome: 'no_payable_record',
      fees: [],
      message: message || '当前无应缴费记录（不代表历史费用已全部缴纳）。',
      errorClass: 'empty_business_result',
      httpStatus: input.httpStatus,
      businessCode,
      observedAt,
      evidenceRef: `${prefix}#${idx}`,
    }))
    return {
      ok: true,
      outcomes,
      missingApplicationNumbers: [],
      total: outcomes.length,
      size,
      current,
      code: 'NO_PAYABLE_RECORD',
      message: message || '无应缴费记录',
      httpStatus: input.httpStatus,
      businessCode,
      observedAt,
    }
  }

  // HTTP 异常或业务 code !== 200
  if (input.httpStatus !== 200 || businessCode !== 200) {
    const { errorClass, code } = classifyCnipaError(input.httpStatus, businessCode, message)
    const outcomeKind: CnipaApplicationFeeOutcome['outcome'] =
      code === 'AUTH_REQUIRED'
        ? 'auth_required'
        : code === 'PERMISSION_DENIED'
          ? 'permission_denied'
          : code === 'RATE_LIMITED'
            ? 'rate_limited'
            : code === 'INVALID_APPLICATION_NUMBER'
              ? 'invalid_number'
              : 'error'
    return {
      ok: false,
      outcomes: normalizedRequested.map(({ raw }, idx) => ({
        applicationNumber: raw,
        outcome: outcomeKind,
        fees: [],
        message: message || `CNIPA 请求异常（HTTP ${input.httpStatus} / code ${String(businessCode)}）`,
        errorClass,
        httpStatus: input.httpStatus,
        businessCode,
        observedAt,
        evidenceRef: `${prefix}#${idx}`,
      })),
      missingApplicationNumbers: [],
      total: null,
      size,
      current,
      errorClass,
      code,
      message: message || `CNIPA 请求异常（HTTP ${input.httpStatus} / code ${String(businessCode)}）`,
      httpStatus: input.httpStatus,
      businessCode,
      observedAt,
    }
  }

  const result = input.body.result
  if (!isRecord(result) || !Array.isArray(result.records)) {
    return {
      ok: false,
      outcomes: normalizedRequested.map(({ raw }, idx) => ({
        applicationNumber: raw,
        outcome: 'parse_error',
        fees: [],
        message: '原站响应缺少 result.records 结构，已拒绝静默判定。',
        errorClass: 'unknown',
        httpStatus: input.httpStatus,
        businessCode,
        observedAt,
        evidenceRef: `${prefix}#${idx}`,
      })),
      missingApplicationNumbers: [...input.requestedApplicationNumbers],
      total: null,
      size,
      current,
      errorClass: 'unknown',
      code: 'SCHEMA_CHANGED',
      message: '原站响应缺少 result.records 数组。',
      httpStatus: input.httpStatus,
      businessCode,
      observedAt,
    }
  }

  const recordMap = new Map<string, Record<string, unknown>>()
  for (const row of result.records) {
    if (!isRecord(row)) continue
    const sqh = toStringOrNull(row.shenqingh)
    if (!sqh) continue
    recordMap.set(normalizeAppNoForMatch(sqh), row)
  }

  const outcomes: CnipaApplicationFeeOutcome[] = []
  const missingApplicationNumbers: string[] = []
  for (let idx = 0; idx < normalizedRequested.length; idx += 1) {
    const { raw, key } = normalizedRequested[idx]
    const matched = recordMap.get(key)
    if (!matched) {
      missingApplicationNumbers.push(raw)
      continue
    }
    const rawFeeList = Array.isArray(matched.feeList) ? matched.feeList : []
    const fees = rawFeeList
      .map(item => parseFeeItem(raw, item))
      .filter((item): item is CnipaPayableFeeEntry => item !== null)
    outcomes.push({
      applicationNumber: raw,
      outcome: fees.length > 0 ? 'has_payable' : 'no_payable_record',
      fees,
      message:
        fees.length > 0
          ? `查到 ${fees.length} 笔待缴费用记录`
          : '当前无应缴费记录（不代表历史费用已全部缴纳）',
      errorClass: fees.length > 0 ? undefined : 'empty_business_result',
      httpStatus: input.httpStatus,
      businessCode,
      observedAt,
      evidenceRef: `${prefix}#${idx}`,
    })
  }

  const total = typeof result.total === 'number' && Number.isFinite(result.total) ? result.total : result.records.length
  return {
    ok: true,
    outcomes,
    missingApplicationNumbers,
    total,
    size: typeof result.size === 'number' ? result.size : size,
    current: typeof result.current === 'number' ? result.current : current,
    message: message || '请求成功',
    httpStatus: input.httpStatus,
    businessCode,
    observedAt,
  }
}

import { isRecord } from '../shared/guards'
import type {
  CnipaApplicationFeeOutcome,
  CnipaBatchFeeQueryResult,
  CnipaErrorClass,
  CnipaFeeReductionQueryOutcome,
  CnipaFeeReductionRecord,
  CnipaPatentBasicInfo,
  CnipaPayableFeeEntry,
  CnipaRawFeeItem,
  CnipaSurchargeTier,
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
      dataSource: 'interactive',
      fees,
      message:
        fees.length > 0
          ? `查到 ${fees.length} 笔待缴费用记录（缴费服务清单未核验「费足」状态）`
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

export function inferPatentTypeFromAppNo(appNo: string): string | null {
  const digits = appNo.trim().replace(/^[A-Za-z]{2}/, '').replace(/[\W_]/g, '')
  const typeChar = digits.length === 13 ? digits[4] : digits.length === 9 ? digits[2] : ''
  if (typeChar === '1' || typeChar === '8') return '发明专利'
  if (typeChar === '2' || typeChar === '9') return '实用新型'
  if (typeChar === '3') return '外观设计'
  return null
}

function normalizeBusinessCode(raw: unknown): number | string | null {
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return null
    if (/^\d+$/.test(trimmed)) return Number(trimmed)
    return trimmed
  }
  return null
}

function toNonNegativeIntOrNull(value: unknown): number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const n = Number(value.trim())
    return Number.isSafeInteger(n) && n >= 0 ? n : null
  }
  return null
}

export function parseCpqueryBasicInfo(applicationNumber: string, basicBody: unknown): CnipaPatentBasicInfo | undefined {
  if (!isRecord(basicBody)) return undefined
  // A08: 非 200 业务码（含 code: 401）绝不从本地申请号推断伪造成功基本信息
  if (Object.prototype.hasOwnProperty.call(basicBody, 'code')) {
    const code = normalizeBusinessCode(basicBody.code)
    if (code !== 200) return undefined
  }
  const data = isRecord(basicBody.data) ? basicBody.data : null
  if (!data) return undefined
  const zlxSection = isRecord(data.zhuluxmxx) ? data.zhuluxmxx : null
  const zlx = zlxSection && isRecord(zlxSection.zhuluxmxx) ? zlxSection.zhuluxmxx : null
  const sqrSection = isRecord(data.shenqingren) ? data.shenqingren : null
  const sqrList = Array.isArray(sqrSection?.shenqingrenList) ? sqrSection.shenqingrenList : []
  const applicants = sqrList
    .map(item => (isRecord(item) ? toStringOrNull(item.shenqingrxm) : null))
    .filter((name): name is string => Boolean(name))
  const applicationDateRaw = zlx ? toStringOrNull(zlx.shenqingr) : null
  const applicationDate = applicationDateRaw ? applicationDateRaw.slice(0, 10).replaceAll('/', '-') : null
  const patentTitle = zlx ? toStringOrNull(zlx.zhuanlimc) : null
  const officialCaseStatus = zlx ? toStringOrNull(zlx.anjianywzt) : null
  const legalStatusText = zlx ? toStringOrNull(zlx.falvzt) : null
  // 必须至少存在一个官方返回的著录项目字段，绝不单凭本地推断专利类型冒充官方查询成功
  if (!applicationDate && !patentTitle && applicants.length === 0 && !officialCaseStatus && !legalStatusText) {
    return undefined
  }
  const patentType = inferPatentTypeFromAppNo(applicationNumber)
  return {
    applicationDate,
    patentTitle,
    applicant: applicants.length > 0 ? applicants.join('、') : null,
    patentType,
    officialCaseStatus,
    legalStatusText,
  }
}

export interface ParseCpqueryFeeDetailInput {
  applicationNumber: string
  httpStatus: number
  body: unknown
  basicBody?: unknown
  observedAt?: string
  evidenceRef?: string
}

function normalizeFeeNameKey(name: string | null | undefined): string {
  return (name ?? '').replace(/\s+/g, '').trim()
}

function pad2(value: string): string {
  return value.padStart(2, '0')
}

export function parseSurchargePeriod(periodText: string | null): { startDate: string | null; endDate: string | null } {
  if (!periodText) return { startDate: null, endDate: null }
  const normalized = periodText.trim()
  const cnMatch =
    /^(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*(?:到|至|-|~|～)\s*(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日$/.exec(
      normalized,
    )
  if (cnMatch) {
    return {
      startDate: `${cnMatch[1]}-${pad2(cnMatch[2])}-${pad2(cnMatch[3])}`,
      endDate: `${cnMatch[4]}-${pad2(cnMatch[5])}-${pad2(cnMatch[6])}`,
    }
  }
  const isoMatch =
    /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})\s*(?:到|至|-|~|～)\s*(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(normalized)
  if (isoMatch) {
    return {
      startDate: `${isoMatch[1]}-${pad2(isoMatch[2])}-${pad2(isoMatch[3])}`,
      endDate: `${isoMatch[4]}-${pad2(isoMatch[5])}-${pad2(isoMatch[6])}`,
    }
  }
  return { startDate: null, endDate: null }
}

function mapCpqueryPaymentStatus(rawStatus: string | null): 'PAID' | 'UNPAID' | 'PARTIALLY_PAID' | 'UNKNOWN' {
  if (!rawStatus) return 'UNKNOWN'
  const text = rawStatus.trim()
  // A07: 部分已缴/欠费必须在通用「已缴」匹配之前识别
  if (/部分已缴|部分缴纳|部分缴|部分已付|欠费/.test(text)) return 'PARTIALLY_PAID'
  if (/未缴|未付|待缴/.test(text)) return 'UNPAID'
  if (/费足|已缴|已付|已支付/.test(text)) return 'PAID'
  return 'UNKNOWN'
}

/**
 * 解析 CNIPA 审查信息查询 `POST /api/view/gn/fyxx` 响应。
 * - `yingjiaofei.svYingjfList` 含权威 `yingjiaoffyzt`（`费足` / `未缴`）。
 * - `yijiaofei.svYijfList` 含历史已缴记录、收据号与实际缴费日期，按费用名称合并回应缴记录，未匹配项追加为历史已缴。
 * - `zhinajin.svZnjList` 含滞纳金记录。
 * - HTTP 400 + 空/非 JSON 响应体（或 412 / 429）识别为 `rate_limited`（可重试/频控暂停）。
 */
export function parseCpqueryFeeDetailResponse(input: ParseCpqueryFeeDetailInput): CnipaApplicationFeeOutcome {
  const observedAt = input.observedAt ?? new Date().toISOString()
  const evidenceRef = input.evidenceRef ?? `cnipa-cpq-fyxx-${Date.now()}`
  const appNo = input.applicationNumber

  if ((input.httpStatus === 400 && !isRecord(input.body)) || input.httpStatus === 429 || input.httpStatus === 412) {
    return {
      applicationNumber: appNo,
      outcome: 'rate_limited',
      dataSource: 'cpquery',
      fees: [],
      message: 'CNIPA 审查信息查询触发访问频控（HTTP 400/429），请稍后继续或重试。',
      errorClass: 'retryable',
      httpStatus: input.httpStatus,
      businessCode: null,
      observedAt,
      evidenceRef,
    }
  }

  if (input.httpStatus === 401) {
    return {
      applicationNumber: appNo,
      outcome: 'auth_required',
      dataSource: 'cpquery',
      fees: [],
      message: '专利审查信息查询未登录或登录已过期，请在浏览器重新登录。',
      errorClass: 'manual_intervention',
      httpStatus: input.httpStatus,
      businessCode: 401,
      observedAt,
      evidenceRef,
    }
  }

  if (!isRecord(input.body)) {
    return {
      applicationNumber: appNo,
      outcome: input.httpStatus === 0 ? 'error' : 'parse_error',
      dataSource: 'cpquery',
      fees: [],
      message:
        input.httpStatus === 0
          ? '请求 CNIPA 审查信息查询网络异常或超时。'
          : '审查信息查询返回非 JSON 或空响应体，无法判定费用状态。',
      errorClass: input.httpStatus === 0 ? 'retryable' : 'unknown',
      httpStatus: input.httpStatus,
      businessCode: null,
      observedAt,
      evidenceRef,
    }
  }

  const businessCode = normalizeBusinessCode(input.body.code)
  const message =
    typeof input.body.msg === 'string'
      ? input.body.msg
      : typeof input.body.message === 'string'
        ? input.body.message
        : ''

  if (businessCode === 401) {
    return {
      applicationNumber: appNo,
      outcome: 'auth_required',
      dataSource: 'cpquery',
      fees: [],
      coverageStatus: 'AUTH_REQUIRED',
      message: message || '专利审查信息查询登录已过期，请重新登录。',
      errorClass: 'manual_intervention',
      httpStatus: input.httpStatus,
      businessCode,
      observedAt,
      evidenceRef,
    }
  }

  if (businessCode === 999998 || /无权访问/.test(message)) {
    return {
      applicationNumber: appNo,
      outcome: 'permission_denied',
      dataSource: 'cpquery',
      fees: [],
      coverageStatus: 'PERMISSION_DENIED',
      message: message || '当前账号无权访问该案件费用资源。',
      errorClass: 'manual_intervention',
      httpStatus: input.httpStatus,
      businessCode,
      observedAt,
      evidenceRef,
    }
  }

  const data = input.body.data
  if (input.httpStatus !== 200 || businessCode !== 200 || !isRecord(data)) {
    const classified = classifyCnipaError(input.httpStatus, businessCode, message)
    return {
      applicationNumber: appNo,
      outcome: classified.code === 'INVALID_APPLICATION_NUMBER' ? 'invalid_number' : 'error',
      dataSource: 'cpquery',
      fees: [],
      coverageStatus: 'ERROR',
      message: message || `审查信息查询异常（HTTP ${input.httpStatus} / code ${String(businessCode)}）`,
      errorClass: classified.errorClass,
      httpStatus: input.httpStatus,
      businessCode,
      observedAt,
      evidenceRef,
    }
  }

  // A05: 必须至少明确包含 yingjiaofei 与 yijiaofei 两个契约字段（允许其中之一为 null，但绝不允许 data={} 冒充无应缴）
  const hasYingjiaoKey = Object.prototype.hasOwnProperty.call(data, 'yingjiaofei')
  const hasYijiaoKey = Object.prototype.hasOwnProperty.call(data, 'yijiaofei')
  if (!hasYingjiaoKey || !hasYijiaoKey || (data.yingjiaofei === null && data.yijiaofei === null)) {
    return {
      applicationNumber: appNo,
      outcome: 'parse_error',
      dataSource: 'cpquery',
      fees: [],
      coverageStatus: 'ERROR',
      message: '审查信息查询响应缺少必需的费用区块（yingjiaofei / yijiaofei），已拒绝判定为无应缴。',
      errorClass: 'unknown',
      httpStatus: input.httpStatus,
      businessCode,
      observedAt,
      evidenceRef,
    }
  }

  const validateSection = (sectionVal: unknown, listKey: string): { ok: true; rows: unknown[] } | { ok: false } => {
    if (sectionVal === null || sectionVal === undefined) return { ok: true, rows: [] }
    if (!isRecord(sectionVal)) return { ok: false }
    const list = sectionVal[listKey]
    if (Array.isArray(list)) return { ok: true, rows: list }
    if ((list === null || list === undefined) && sectionVal.isShow === false) return { ok: true, rows: [] }
    return { ok: false }
  }

  const yijiaoValidated = validateSection(data.yijiaofei, 'svYijfList')
  const yingjiaoValidated = validateSection(data.yingjiaofei, 'svYingjfList')
  const zhinajinValidated = validateSection(data.zhinajin, 'svZnjList')
  if (!yijiaoValidated.ok || !yingjiaoValidated.ok || !zhinajinValidated.ok) {
    return {
      applicationNumber: appNo,
      outcome: 'parse_error',
      dataSource: 'cpquery',
      fees: [],
      coverageStatus: 'ERROR',
      message: '审查信息查询费用区块数组结构异常，已拒绝判定为无应缴。',
      errorClass: 'unknown',
      httpStatus: input.httpStatus,
      businessCode,
      observedAt,
      evidenceRef,
    }
  }

  const paidRows = yijiaoValidated.rows
  let invalidRowCount = 0
  let unknownStatusCount = 0

  interface ParsedPaidRow {
    index: number
    merged: boolean
    feeTypeRaw: string | null
    paidAmount: string | null
    actualPaymentDate: string | null
    receiptNumber: string | null
    payerName: string | null
    feeCode: string | null
  }

  const paidEntries: ParsedPaidRow[] = []
  const paidByName = new Map<string, ParsedPaidRow[]>()
  for (let i = 0; i < paidRows.length; i += 1) {
    const row: unknown = paidRows[i]
    if (!isRecord(row)) {
      invalidRowCount += 1
      continue
    }
    const feeTypeRaw = toStringOrNull(row.yijiaofjfzlmc)
    const entry: ParsedPaidRow = {
      index: i,
      merged: false,
      feeTypeRaw,
      paidAmount: toStringOrNull(row.yijiaofjfje),
      actualPaymentDate: toStringOrNull(row.yijiaofjfrq)?.slice(0, 10).replaceAll('/', '-') ?? null,
      receiptNumber: toStringOrNull(row.yijiaofpjhm),
      payerName: toStringOrNull(row.yijiaofjfrxm),
      feeCode: toStringOrNull(row.yijiaofpjdm),
    }
    paidEntries.push(entry)
    const key = normalizeFeeNameKey(feeTypeRaw)
    if (key) {
      const bucket = paidByName.get(key) ?? []
      bucket.push(entry)
      paidByName.set(key, bucket)
    }
  }

  const fees: CnipaPayableFeeEntry[] = []

  const payableRows = yingjiaoValidated.rows
  for (const row of payableRows) {
    if (!isRecord(row)) {
      invalidRowCount += 1
      continue
    }
    const feeTypeRaw = toStringOrNull(row.yingjiaoffyzlmc)
    const payableAmount = toStringOrNull(row.yingjiaoje)
    const dueRaw = toStringOrNull(row.jiaofeijzr)
    const dueDate = dueRaw ? dueRaw.slice(0, 10).replaceAll('/', '-') : null
    const rawStatus = toStringOrNull(row.yingjiaoffyzt)
    const paymentStatus = mapCpqueryPaymentStatus(rawStatus)
    if (paymentStatus === 'UNKNOWN') unknownStatusCount += 1

    let paidAmount: string | null = null
    let actualPaymentDate: string | null = null
    let receiptNumber: string | null = null
    let payerName: string | null = null
    let feeCode: string | null = null

    if (paymentStatus === 'PAID') {
      const key = normalizeFeeNameKey(feeTypeRaw)
      const candidates = key ? paidByName.get(key) : undefined
      const matched = candidates?.find(item => !item.merged)
      if (matched) {
        matched.merged = true
        paidAmount = matched.paidAmount
        actualPaymentDate = matched.actualPaymentDate
        receiptNumber = matched.receiptNumber
        payerName = matched.payerName
        feeCode = matched.feeCode
      }
    }

    fees.push({
      applicationNumber: appNo,
      feeTypeRaw,
      feeCode,
      payableAmount,
      currency: 'CNY',
      dueDate,
      remark: rawStatus,
      paymentStatus,
      paidAmount,
      actualPaymentDate,
      receiptNumber,
      payerName,
      rawStatus,
    })
  }

  const surchargeSchedule: CnipaSurchargeTier[] = []
  const surchargeRows = zhinajinValidated.rows
  for (const row of surchargeRows) {
    if (!isRecord(row)) {
      invalidRowCount += 1
      continue
    }
    const periodText = toStringOrNull(row.zhinajjfsj)
    const annualFeeAmount = toStringOrNull(row.zhinajdqnfje)
    const surchargeAmount = toStringOrNull(row.zhinajyjznje ?? row.zhinajinje ?? row.yingjiaoje ?? row.jine)
    const totalAmount = toStringOrNull(row.zhinajzj)
    const { startDate, endDate } = parseSurchargePeriod(periodText)
    if (periodText || surchargeAmount || annualFeeAmount || totalAmount) {
      surchargeSchedule.push({
        periodText,
        startDate,
        endDate,
        annualFeeAmount,
        surchargeAmount,
        totalAmount,
      })
    }
    const feeTypeRaw = periodText
      ? `年费滞纳金（${periodText}）`
      : (toStringOrNull(row.zhinajinmc ?? row.feiyongzlmc ?? row.yingjiaoffyzlmc ?? row.zhinajinfyzlmc) ?? '年费滞纳金')
    const dueRaw = toStringOrNull(row.jiaofeijzr ?? row.zhinajinjzr)
    const dueDate = endDate ?? (dueRaw ? dueRaw.slice(0, 10).replaceAll('/', '-') : null)
    const rawStatus = toStringOrNull(row.feiyongzt ?? row.zhinajinzt)
    const status = rawStatus ? mapCpqueryPaymentStatus(rawStatus) : 'UNPAID'
    if (rawStatus && status === 'UNKNOWN') unknownStatusCount += 1
    fees.push({
      applicationNumber: appNo,
      feeTypeRaw,
      feeCode: null,
      payableAmount: surchargeAmount,
      currency: 'CNY',
      dueDate,
      remark: totalAmount ? `总计：${totalAmount}` : (rawStatus ?? '滞纳金'),
      paymentStatus: status,
      isSurcharge: true,
      rawStatus,
    })
  }

  for (const paid of paidEntries) {
    if (paid.merged) continue
    fees.push({
      applicationNumber: appNo,
      feeTypeRaw: paid.feeTypeRaw,
      feeCode: paid.feeCode,
      payableAmount: null,
      currency: 'CNY',
      dueDate: null,
      remark: paid.receiptNumber ? `票据号：${paid.receiptNumber}` : '历史已缴',
      paymentStatus: 'PAID',
      paidAmount: paid.paidAmount,
      actualPaymentDate: paid.actualPaymentDate,
      receiptNumber: paid.receiptNumber,
      payerName: paid.payerName,
      rawStatus: '已缴',
    })
  }

  const hasUnpaid = fees.some(f => f.paymentStatus === 'UNPAID' || f.paymentStatus === 'PARTIALLY_PAID')
  const hasPaid = fees.some(f => f.paymentStatus === 'PAID')
  const hasIncomplete = invalidRowCount > 0 || unknownStatusCount > 0
  // A06: 未知付款状态或坏行存在时，绝不能判定为 no_payable_record 或 all_paid
  const outcome: CnipaApplicationFeeOutcome['outcome'] = hasUnpaid
    ? 'has_payable'
    : hasIncomplete
      ? 'parse_error'
      : hasPaid
        ? 'all_paid'
        : 'no_payable_record'
  const coverageStatus: CnipaApplicationFeeOutcome['coverageStatus'] = hasIncomplete
    ? 'PARTIAL'
    : outcome === 'no_payable_record'
      ? 'EXPLICIT_EMPTY'
      : 'COMPLETE'

  const unpaidCount = fees.filter(f => f.paymentStatus === 'UNPAID' || f.paymentStatus === 'PARTIALLY_PAID').length
  const paidCount = fees.filter(f => f.paymentStatus === 'PAID').length
  const basicInfo = parseCpqueryBasicInfo(appNo, input.basicBody)

  return {
    applicationNumber: appNo,
    outcome,
    dataSource: 'cpquery',
    ...(basicInfo ? { basicInfo } : {}),
    fees,
    ...(surchargeSchedule.length > 0 ? { surchargeSchedule } : {}),
    invalidRowCount,
    unknownStatusCount,
    coverageStatus,
    message:
      outcome === 'has_payable'
        ? `审查信息查询核验：待缴 ${unpaidCount} 笔 / 已缴 ${paidCount} 笔${hasIncomplete ? `（另含 ${unknownStatusCount} 条未知状态、${invalidRowCount} 条畸形行待人工核查）` : ''}`
        : outcome === 'parse_error'
          ? `审查信息查询存在未识别状态（${unknownStatusCount} 条）或畸形行（${invalidRowCount} 条），已拒绝判定为无应缴。`
          : outcome === 'all_paid'
            ? `审查信息查询核验：全部 ${paidCount} 笔费用已缴（费足）`
            : '未查到应缴或已缴费用记录（不代表历史费用已全部缴纳）',
    errorClass: outcome === 'no_payable_record' ? 'empty_business_result' : outcome === 'parse_error' ? 'unknown' : undefined,
    httpStatus: input.httpStatus,
    businessCode,
    observedAt,
    evidenceRef,
  }
}

export interface ParseFeeReductionFilingInput {
  filerName: string
  idNumber: string
  httpStatus: number
  body: unknown
  observedAt?: string
  evidenceRef?: string
}

/**
 * 解析 CNIPA 专利事务服务 `POST /zlswfw/fjba/fjbagzcx/list`（费减备案公共查询）响应。
 */
export function parseFeeReductionFilingResponse(
  input: ParseFeeReductionFilingInput,
): CnipaFeeReductionQueryOutcome {
  const observedAt = input.observedAt ?? new Date().toISOString()
  const evidenceRef = input.evidenceRef ?? `cnipa-fjba-${Date.now()}`

  if (input.httpStatus === 401) {
    return {
      filerName: input.filerName,
      idNumber: input.idNumber,
      outcome: 'auth_required',
      records: [],
      total: null,
      message: '专利业务办理系统登录已失效，请重新登录。',
      errorClass: 'manual_intervention',
      httpStatus: input.httpStatus,
      businessCode: 401,
      observedAt,
      evidenceRef,
    }
  }
  if (input.httpStatus === 429) {
    return {
      filerName: input.filerName,
      idNumber: input.idNumber,
      outcome: 'rate_limited',
      records: [],
      total: null,
      message: 'CNIPA 费减备案查询触发访问频控（HTTP 429），请稍后重试。',
      errorClass: 'retryable',
      httpStatus: input.httpStatus,
      businessCode: null,
      observedAt,
      evidenceRef,
    }
  }
  if (!isRecord(input.body)) {
    return {
      filerName: input.filerName,
      idNumber: input.idNumber,
      outcome: input.httpStatus === 0 ? 'error' : 'parse_error',
      records: [],
      total: null,
      message: input.httpStatus === 0 ? '请求 CNIPA 费减备案查询网络中断。' : '原站返回非 JSON 响应。',
      errorClass: input.httpStatus === 0 ? 'retryable' : 'unknown',
      httpStatus: input.httpStatus,
      businessCode: null,
      observedAt,
      evidenceRef,
    }
  }

  const businessCode = normalizeBusinessCode(input.body.code)
  const message =
    typeof input.body.message === 'string'
      ? input.body.message
      : typeof input.body.msg === 'string'
        ? input.body.msg
        : ''

  if (input.httpStatus !== 200 || businessCode !== 200) {
    const classified = classifyCnipaError(input.httpStatus, businessCode, message)
    return {
      filerName: input.filerName,
      idNumber: input.idNumber,
      outcome: classified.code === 'AUTH_REQUIRED' ? 'auth_required' : classified.code === 'RATE_LIMITED' ? 'rate_limited' : 'error',
      records: [],
      total: null,
      coverageStatus: classified.code === 'AUTH_REQUIRED' ? 'AUTH_REQUIRED' : classified.code === 'RATE_LIMITED' ? 'RATE_LIMITED' : 'ERROR',
      message: message || `费减备案查询异常（HTTP ${input.httpStatus} / code ${String(businessCode)}）`,
      errorClass: classified.errorClass,
      httpStatus: input.httpStatus,
      businessCode,
      observedAt,
      evidenceRef,
    }
  }

  const result = input.body.result
  if (!isRecord(result) || !Array.isArray(result.records)) {
    return {
      filerName: input.filerName,
      idNumber: input.idNumber,
      outcome: 'parse_error',
      records: [],
      total: null,
      coverageStatus: 'ERROR',
      message: '费减备案响应缺少 result.records 数组。',
      errorClass: 'unknown',
      httpStatus: input.httpStatus,
      businessCode,
      observedAt,
      evidenceRef,
    }
  }

  const records: CnipaFeeReductionRecord[] = []
  let invalidRowCount = 0
  for (const row of result.records) {
    if (!isRecord(row)) {
      invalidRowCount += 1
      continue
    }
    const filerName = toStringOrNull(row.beianrmc)
    const idNumber = toStringOrNull(row.zhengjianhm)
    const filingDateRaw = toStringOrNull(row.beianrq)
    const filingYear = toStringOrNull(row.beiannd)
    const filingStatus = toStringOrNull(row.beianzt_)
    const statusCodeRaw = typeof row.beianzt === 'number' && Number.isFinite(row.beianzt) ? row.beianzt : null
    if (!filerName && !idNumber && !filingDateRaw && !filingYear && !filingStatus && statusCodeRaw === null) {
      invalidRowCount += 1
      continue
    }
    records.push({
      businessType: toStringOrNull(row.beianlx_),
      filerType: toStringOrNull(row.beianrlx_),
      filerName: filerName ?? input.filerName,
      idNumber: idNumber ?? input.idNumber,
      idType: toStringOrNull(row.zhengjianlx_),
      filingDate: filingDateRaw ? filingDateRaw.slice(0, 10).replaceAll('/', '-') : null,
      filingYear,
      validUntil: toStringOrNull(row.beianyxr),
      filingStatus,
      filingStatusCode: statusCodeRaw,
    })
  }

  const total = toNonNegativeIntOrNull(result.total)
  const size = toNonNegativeIntOrNull(result.size) ?? undefined
  const current = toNonNegativeIntOrNull(result.current) ?? undefined

  // A18: 坏行或 total>0 但无有效记录，绝不信任为 no_record
  if (invalidRowCount > 0 || (total !== null && total > 0 && records.length === 0)) {
    return {
      filerName: input.filerName,
      idNumber: input.idNumber,
      outcome: 'parse_error',
      records,
      total,
      ...(size !== undefined ? { size } : {}),
      ...(current !== undefined ? { current } : {}),
      invalidRowCount,
      coverageStatus: 'PARTIAL',
      message: `费减备案响应存在 ${invalidRowCount} 条畸形记录或总数(${total ?? '未知'})与有效记录数(${records.length})不符，已拒绝判定为无记录。`,
      errorClass: 'unknown',
      httpStatus: input.httpStatus,
      businessCode,
      observedAt,
      evidenceRef,
    }
  }

  return {
    filerName: input.filerName,
    idNumber: input.idNumber,
    outcome: records.length > 0 ? 'has_records' : 'no_record',
    records,
    total: total ?? records.length,
    ...(size !== undefined ? { size } : {}),
    ...(current !== undefined ? { current } : {}),
    invalidRowCount: 0,
    coverageStatus: records.length > 0 ? 'COMPLETE' : 'EXPLICIT_EMPTY',
    message: records.length > 0 ? `查到 ${records.length} 条费减备案记录` : '未查到费减备案记录',
    errorClass: records.length > 0 ? undefined : 'empty_business_result',
    httpStatus: input.httpStatus,
    businessCode,
    observedAt,
    evidenceRef,
  }
}

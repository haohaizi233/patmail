import type { FeeSearchRow } from '../api/fee-search-types'
import {
  ANNUITY_PARSER_VERSION,
  classifyFeeType,
  extractPatentYear,
  type PatentFeeRecord,
  type PatentLegalStatus,
  type PaymentStatus,
  type SourceCoverageRecord,
} from './fee-model'
import { buildIdentityBatch, normalizeApplicationNumber, type IdentityBatchSummary } from './identity'
import { normalizeMoneyText } from './money'

export type EasySystemMode = 'large' | 'sme'

export type EasyProcDisposition = 'OPEN' | 'COMPLETED' | 'CLIENT_SELF_PAID' | 'ABANDONED' | 'TERMINATED'

export interface EasyProcSnapshotLike {
  procId: string
  ctrlProc: string
  reviewStage: string
  procStatus: string
  legalDueDate: string
  intDueDate: string
  finishDate: string
}

export interface EasyOfficialFeeSnapshotLike {
  feeId: string
  ctrlProc: string
  ctrlProcCaseStatus: string
  feeName: string
  feeType: string
  amount: string
  currency: string
  payDueDate: string
  payDate: string
  payStatus: string
  feeClass: string
}

export interface EasyNearestAnnualFee {
  patentYear: number | null
  yearLabel: string | null
  amount: string | null
  dueDate: string | null
  source: 'proc_and_fee' | 'proc_only' | 'fee_fallback'
  ambiguous?: boolean
  currency?: string | null
  paymentStatus?: PaymentStatus
}

export interface EasyAnnuityFeeSnapshot {
  easyFeesByAppNo: Record<string, PatentFeeRecord[]>
  easyMatchesByAppNo: Record<
    string,
    Array<{
      easyCaseId: string
      caseVolume: string
      customerName?: string
      system: EasySystemMode
      observedAt?: string
    }>
  >
  easyNearestByAppNo?: Record<string, EasyNearestAnnualFee>
  sourceCoveragesByAppNo?: Record<string, SourceCoverageRecord[]>
  easyQueryComplete: boolean
  queriedRows: number
  errors: string[]
}

export interface ParsedEasyPaymentStatus {
  paymentStatus: PaymentStatus
  rawPaymentStatus: string | null
  conflict: boolean
  conflictReason?: string
}

function normalizeIsoDate(raw: string | null | undefined): string | null {
  const cleaned = (raw || '').trim().slice(0, 10).replaceAll('/', '-')
  return /^\d{4}-\d{2}-\d{2}$/.test(cleaned) ? cleaned : null
}

/**
 * 统一纯函数解析 EASY 费用支付状态：
 * 1. 「部分已缴/部分缴纳」等部分支付优先于通用「已缴」匹配（A02）。
 * 2. 明确未缴（'0' / '未缴'等）若同时出现有效付款日期 -> 矛盾，标 UNKNOWN + conflict（不默默覆盖成已缴）。
 * 3. 明确已缴（'1' / '已缴'等）即使无付款日期也保持 PAID（A04）。
 * 4. 空状态且有有效付款日期 -> PAID；空状态且无日期 -> UNKNOWN。
 * 5. 其余未识别状态一律保持 UNKNOWN（A03）。
 */
export function parseEasyPaymentStatus(
  payStatus: string | null | undefined,
  payDate: string | null | undefined,
): ParsedEasyPaymentStatus {
  const raw = (payStatus ?? '').trim()
  const validPayDate = normalizeIsoDate(payDate)

  if (/部分已缴|部分缴纳|部分已付|部分支付|部分缴|部分付/.test(raw)) {
    return { paymentStatus: 'PARTIALLY_PAID', rawPaymentStatus: raw || null, conflict: false }
  }
  if (raw === '0' || /未缴|未付|待缴|待付|未支付|待支付/.test(raw)) {
    if (validPayDate) {
      return {
        paymentStatus: 'UNKNOWN',
        rawPaymentStatus: raw || null,
        conflict: true,
        conflictReason: 'EXPLICIT_UNPAID_WITH_PAY_DATE',
      }
    }
    return { paymentStatus: 'UNPAID', rawPaymentStatus: raw || null, conflict: false }
  }
  if (raw === '1' || /已缴|已付|已支付|已缴清|缴清|费足/.test(raw)) {
    return { paymentStatus: 'PAID', rawPaymentStatus: raw || null, conflict: false }
  }
  if (!raw) {
    return {
      paymentStatus: validPayDate ? 'PAID' : 'UNKNOWN',
      rawPaymentStatus: null,
      conflict: false,
    }
  }
  return {
    paymentStatus: 'UNKNOWN',
    rawPaymentStatus: raw,
    conflict: Boolean(validPayDate),
    ...(validPayDate ? { conflictReason: 'UNKNOWN_STATUS_WITH_PAY_DATE' } : {}),
  }
}

/**
 * 拆分 EASY 处理事项处置状态：
 * ABANDONED（放弃/已放弃）与 TERMINATED（终结）绝不等于已缴款。
 */
export function classifyEasyProcDisposition(proc: EasyProcSnapshotLike): EasyProcDisposition {
  const status = (proc.procStatus || '').trim()
  if (/已放弃|放弃/.test(status)) return 'ABANDONED'
  if (/终结/.test(status)) return 'TERMINATED'
  if (/^客户自缴$/.test(status)) return 'CLIENT_SELF_PAID'
  if (/^完成$/.test(status)) return 'COMPLETED'
  if ((proc.finishDate || '').trim()) return 'COMPLETED'
  return 'OPEN'
}

function isClosedNonAbandonedProc(proc: EasyProcSnapshotLike): boolean {
  const disp = classifyEasyProcDisposition(proc)
  return disp === 'COMPLETED' || disp === 'CLIENT_SELF_PAID'
}

function isFinishedProcStatus(status: string): boolean {
  return /^(完成|客户自缴|放弃|已放弃|终结)$/.test(status.trim())
}

/**
 * 仅提取流程上已完成或客户自缴的年费年度，供处理事项进度参考；
 * 严禁包含「放弃/已放弃/终结」，且严禁用来覆写明确未缴的官费支付状态（A01）。
 */
export function extractFinishedAnnualFeeYears(procs: readonly EasyProcSnapshotLike[]): Set<number> {
  const years = new Set<number>()
  for (const proc of procs) {
    const isAnnualProc =
      proc.ctrlProc.includes('缴年费') ||
      (proc.reviewStage.includes('年费') && /缴年费|办理登记手续/.test(proc.ctrlProc))
    if (!isAnnualProc) continue
    if (!isClosedNonAbandonedProc(proc)) continue
    const year = extractPatentYear(proc.reviewStage) ?? extractPatentYear(proc.ctrlProc)
    if (year !== null) years.add(year)
  }
  return years
}

function compareOptionalYearAndDate(
  a: { patentYear: number | null; dueDate: string | null; key: string },
  b: { patentYear: number | null; dueDate: string | null; key: string },
): number {
  if (a.patentYear !== null && b.patentYear !== null && a.patentYear !== b.patentYear) {
    return a.patentYear - b.patentYear
  }
  if (a.patentYear !== null && b.patentYear === null) return -1
  if (a.patentYear === null && b.patentYear !== null) return 1
  if (a.dueDate && b.dueDate && a.dueDate !== b.dueDate) {
    return a.dueDate.localeCompare(b.dueDate)
  }
  if (a.dueDate && !b.dueDate) return -1
  if (!a.dueDate && b.dueDate) return 1
  return a.key.localeCompare(b.key)
}

function isOfficialFeeSnapshotRow(row: EasyOfficialFeeSnapshotLike): boolean {
  const cls = (row.feeClass || '').trim().toUpperCase()
  if (cls === 'A' || cls === 'T') return false
  if (/代理费|内所代理|翻译费|第三方/.test(`${row.feeName} ${row.feeType}`)) return false
  return true
}

/**
 * 按知易通《基本信息 → 案件处理事项》与《费用信息 → 官费列表》业务规则提取最近一期应缴年费：
 * 1. 从 GetProcList 筛选「缴年费」（或含年费的「办理登记手续」）且未完成的记录；
 * 2. 在官费中匹配同年度且非已缴的年费记录（严格排除滞纳金、代理费与已缴费用）；
 * 3. 若同年度存在多笔金额冲突的年费记录，不盲选第一条，返回 amount=null, ambiguous=true；
 * 4. 若处理事项无未完成记录，则降级从官费列表仅取明确未缴/部分已缴的年费（排除已缴即使日期空 A04、排除未知）。
 */
export function extractEasyNearestAnnualFee(
  procs: readonly EasyProcSnapshotLike[],
  officialFees: readonly EasyOfficialFeeSnapshotLike[],
): EasyNearestAnnualFee | null {
  const unfinishedProcs = procs
    .filter(p => {
      const isAnnualProc =
        p.ctrlProc.includes('缴年费') ||
        (p.reviewStage.includes('年费') && /缴年费|办理登记手续/.test(p.ctrlProc))
      if (!isAnnualProc) return false
      if (p.finishDate.trim()) return false
      if (isFinishedProcStatus(p.procStatus)) return false
      return true
    })
    .map(p => ({
      proc: p,
      patentYear: extractPatentYear(p.reviewStage) ?? extractPatentYear(p.ctrlProc),
      dueDate: normalizeIsoDate(p.legalDueDate),
      key: p.procId || p.reviewStage || p.ctrlProc,
    }))
    .sort(compareOptionalYearAndDate)

  const annualFeeRows = officialFees
    .filter(f => isOfficialFeeSnapshotRow(f) && classifyFeeType(f.feeName || f.feeType).feeCategory === 'ANNUAL_FEE')
    .map(f => {
      const parsedStatus = parseEasyPaymentStatus(f.payStatus, f.payDate)
      return {
        fee: f,
        patentYear: extractPatentYear(f.ctrlProcCaseStatus || f.ctrlProc || f.feeName || f.feeType),
        dueDate: normalizeIsoDate(f.payDueDate),
        amount: normalizeMoneyText(f.amount),
        paymentStatus: parsedStatus.paymentStatus,
        currency: (f.currency || 'CNY').trim() || 'CNY',
        key: f.feeId || `${f.ctrlProcCaseStatus}:${f.feeName}`,
      }
    })

  if (unfinishedProcs.length > 0) {
    const picked = unfinishedProcs[0]
    const stageText = picked.proc.reviewStage.trim()
    const yearLabel = picked.patentYear !== null ? `第${picked.patentYear}年年费` : (stageText || null)
    const candidates = annualFeeRows.filter(item => {
      if (item.paymentStatus === 'PAID') return false
      if (picked.patentYear !== null) return item.patentYear === picked.patentYear
      return Boolean(stageText && item.fee.ctrlProcCaseStatus.includes(stageText))
    })
    if (candidates.length === 0) {
      return {
        patentYear: picked.patentYear,
        yearLabel,
        amount: null,
        dueDate: picked.dueDate,
        source: 'proc_only',
      }
    }
    const distinctAmounts = new Set(candidates.map(c => `${c.currency}:${c.amount ?? 'null'}`))
    if (candidates.length > 1 && distinctAmounts.size > 1) {
      return {
        patentYear: picked.patentYear,
        yearLabel,
        amount: null,
        dueDate: picked.dueDate ?? candidates[0].dueDate,
        source: 'proc_and_fee',
        ambiguous: true,
      }
    }
    const matchedFee = [...candidates].sort(compareOptionalYearAndDate)[0]
    return {
      patentYear: picked.patentYear,
      yearLabel,
      amount: matchedFee.amount,
      dueDate: picked.dueDate ?? matchedFee.dueDate ?? null,
      source: 'proc_and_fee',
    }
  }

  const finishedYears = extractFinishedAnnualFeeYears(procs)
  const unpaidFees = annualFeeRows
    .filter(item => {
      // 明确已缴（即使 payDate 为空）或未知状态都绝不可作为应缴 fallback（A04）
      if (item.paymentStatus !== 'UNPAID' && item.paymentStatus !== 'PARTIALLY_PAID') return false
      if (item.patentYear !== null && finishedYears.has(item.patentYear)) return false
      return true
    })
    .sort(compareOptionalYearAndDate)

  if (unpaidFees.length === 0) return null
  const first = unpaidFees[0]
  return {
    patentYear: first.patentYear,
    yearLabel: first.patentYear !== null ? `第${first.patentYear}年年费` : (first.fee.feeName || first.fee.feeType || null),
    amount: first.amount,
    dueDate: first.dueDate,
    source: 'fee_fallback',
  }
}

export function buildCanonicalFeeRecordKey(parts: {
  ownerScope?: string
  system: EasySystemMode
  caseId?: string
  recordType: 'official_fee' | 'fee_search'
  sourceRecordId?: string | null
  appNo: string
  feeType: string | null
  patentYear: number | null
  dueDate: string | null
}): { canonicalKey: string; weakIdentity: boolean } {
  const scope = (parts.ownerScope || 'local').trim()
  const cid = (parts.caseId || 'no-case').trim().toLowerCase()
  const srcId = (parts.sourceRecordId || '').trim().toLowerCase()
  if (srcId) {
    return {
      canonicalKey: `${scope}|${parts.system}|${cid}|${parts.recordType}|${srcId}`,
      weakIdentity: false,
    }
  }
  return {
    canonicalKey: `${scope}|${parts.system}|${cid}|${parts.recordType}|weak:${parts.appNo}:${parts.patentYear ?? 'na'}:${parts.feeType ?? 'na'}:${parts.dueDate ?? 'na'}`,
    weakIdentity: true,
  }
}

export function mapEasyCaseOfficialFeeRowToPatentFeeRecord(
  appNo: string,
  row: EasyOfficialFeeSnapshotLike,
  observedAt: string,
  system: EasySystemMode,
  _finishedYears?: ReadonlySet<number>,
  meta?: { ownerScope?: string; caseId?: string },
): PatentFeeRecord | null {
  const normalized = normalizeApplicationNumber(appNo)
  if (!normalized.normalized) return null
  const yearLabelBasis = row.ctrlProcCaseStatus || row.ctrlProc || row.feeName || row.feeType
  const patentYear = extractPatentYear(yearLabelBasis) ?? extractPatentYear(row.feeName || row.feeType)
  const classified = classifyFeeType(row.feeName || row.feeType || row.ctrlProc || null)
  const feeType =
    classified.feeCategory === 'ANNUAL_FEE' && patentYear !== null
      ? `第${patentYear}年年费`
      : classified.feeType
  const amount = normalizeMoneyText(row.amount)
  // 严禁使用事项完成集合（_finishedYears）覆写明确未缴或任意官费的支付事实（A01）
  const parsedStatus = parseEasyPaymentStatus(row.payStatus, row.payDate)
  const paymentStatus = parsedStatus.paymentStatus
  const isAgencyFee = !isOfficialFeeSnapshotRow(row)
  const normalDueDate = normalizeIsoDate(row.payDueDate)
  const { canonicalKey, weakIdentity } = buildCanonicalFeeRecordKey({
    ownerScope: meta?.ownerScope,
    system,
    caseId: meta?.caseId,
    recordType: 'official_fee',
    sourceRecordId: row.feeId || null,
    appNo: normalized.normalized,
    feeType,
    patentYear,
    dueDate: normalDueDate,
  })
  return {
    recordId: `easy-case:${system}:${meta?.caseId ? `${meta.caseId}:` : ''}${row.feeId || `${normalized.normalized}:${patentYear ?? feeType}`}`,
    applicationNumber: normalized.normalized,
    source: 'EASY',
    feeType,
    feeTypeRaw: row.ctrlProcCaseStatus || row.feeName || row.feeType || null,
    feeCategory: classified.feeCategory,
    patentYear,
    payableAmount: amount,
    paidAmount: paymentStatus === 'PAID' ? amount : null,
    surchargeAmount: classified.feeCategory === 'SURCHARGE' ? amount : null,
    currency: (row.currency || 'CNY').trim() || 'CNY',
    normalDueDate,
    additionalPaymentDueDate: null,
    actualPaymentDate: normalizeIsoDate(row.payDate),
    paymentStatus,
    sourceRecordId: row.feeId || null,
    isAgencyFee,
    canonicalKey,
    weakIdentity,
    rawPaymentStatus: parsedStatus.rawPaymentStatus,
    paymentStatusConflict: parsedStatus.conflict,
    system,
    ...(meta?.caseId ? { easyCaseId: meta.caseId } : {}),
    observedAt,
    evidenceRef: `easy-case-${system}-fee-${row.feeId || patentYear || 'unknown'}`,
    parserVersion: ANNUITY_PARSER_VERSION,
  }
}

function mapEasyPaymentStatus(row: FeeSearchRow): ParsedEasyPaymentStatus {
  return parseEasyPaymentStatus(row.payStatus, row.payDate)
}

export function isEasyAgencyFeeRow(row: FeeSearchRow): boolean {
  const cls = (row.feeClass || '').trim().toUpperCase()
  const clsName = (row.feeClassName || '').trim()
  const feeType = (row.feeType || '').trim()
  if (cls === 'A' || cls === 'T') return true
  return /代理费|内所代理|翻译费|第三方/.test(`${clsName} ${feeType}`)
}

export function mapOfficialCaseStatusToLegalStatus(statusText: string | null | undefined): PatentLegalStatus {
  const text = (statusText || '').trim()
  if (!text) return 'UNKNOWN'
  if (/无效/.test(text)) return 'INVALIDATED'
  if (/终止|届满|放弃|撤回|驳回/.test(text)) return 'TERMINATED'
  if (/专利权维持|专利权有效|已授权|授权/.test(text)) return 'VALID'
  if (/实质审查|初审|受理|审中|待审|等待/.test(text)) return 'PENDING'
  return 'UNKNOWN'
}

export function mapEasyFeeRowToPatentFeeRecord(
  row: FeeSearchRow,
  observedAt: string,
  system: EasySystemMode,
  ownerScope?: string,
): PatentFeeRecord | null {
  const normalized = normalizeApplicationNumber(row.appNo || '')
  if (!normalized.normalized) return null
  const yearFromFee = extractPatentYear(row.feeType)
  const yearFromCtrl = extractPatentYear(row.ctrlProc)
  const patentYear = yearFromFee ?? yearFromCtrl
  const rawBasis = row.feeType || row.ctrlProc || null
  const classified = classifyFeeType(rawBasis)
  const feeType =
    classified.feeCategory === 'ANNUAL_FEE' && patentYear !== null
      ? `第${patentYear}年年费`
      : classified.feeType
  const feeCategory = classified.feeCategory
  const feeTypeRaw =
    yearFromFee === null && yearFromCtrl !== null && row.ctrlProc
      ? `${row.feeType || '年费'}（${row.ctrlProc}）`
      : row.feeType || row.ctrlProc || null
  const amount = normalizeMoneyText(row.amount)
  const parsedStatus = mapEasyPaymentStatus(row)
  const paymentStatus = parsedStatus.paymentStatus
  const isAgencyFee = isEasyAgencyFeeRow(row)
  const dueDate = normalizeIsoDate(row.payDueDate)
  const actualDate = normalizeIsoDate(row.payDate)
  const { canonicalKey, weakIdentity } = buildCanonicalFeeRecordKey({
    ownerScope,
    system,
    caseId: row.caseId || undefined,
    recordType: 'fee_search',
    sourceRecordId: row.feeId || null,
    appNo: normalized.normalized,
    feeType,
    patentYear,
    dueDate,
  })

  return {
    recordId: `easy:${system}:${row.feeId || `${row.caseId}:${row.sn}`}`,
    applicationNumber: normalized.normalized,
    source: 'EASY',
    feeType,
    feeTypeRaw,
    feeCategory,
    patentYear,
    payableAmount: amount,
    paidAmount: paymentStatus === 'PAID' ? amount : null,
    surchargeAmount: feeCategory === 'SURCHARGE' ? amount : null,
    currency: (row.currency || 'CNY').trim() || 'CNY',
    normalDueDate: dueDate,
    additionalPaymentDueDate: null,
    actualPaymentDate: actualDate,
    paymentStatus,
    sourceRecordId: row.feeId || null,
    isAgencyFee,
    canonicalKey,
    weakIdentity,
    rawPaymentStatus: parsedStatus.rawPaymentStatus,
    paymentStatusConflict: parsedStatus.conflict,
    system,
    ...(row.caseId ? { easyCaseId: row.caseId } : {}),
    observedAt,
    evidenceRef: `easy-${system}-fee-${row.feeId || row.sn}`,
    parserVersion: ANNUITY_PARSER_VERSION,
  }
}

export function buildIdentityBatchFromEasyFeeRows(
  rowsBySystem: ReadonlyArray<{ system: EasySystemMode; rows: readonly FeeSearchRow[] }>,
): IdentityBatchSummary {
  const entries: Array<{
    rawInput: string
    source: 'easy_large' | 'easy_sme'
    sourceRowIndex: number
    easyCaseId?: string
    caseVolume?: string
    clientName?: string
    patentTitle?: string
    patentType?: string
    internalFeeAmount?: string | null
    internalDueDate?: string | null
    internalFeeStatus?: string | null
    internalStatus?: string
  }> = []

  let rowIdx = 1
  for (const { system, rows } of rowsBySystem) {
    const source = system === 'large' ? 'easy_large' : 'easy_sme'
    for (const row of rows) {
      if (!row.appNo?.trim()) continue
      entries.push({
        rawInput: row.appNo.trim(),
        source,
        sourceRowIndex: rowIdx++,
        easyCaseId: row.caseId || undefined,
        caseVolume: row.caseVolume || undefined,
        clientName: row.customerName || undefined,
        patentTitle: row.caseName || undefined,
        patentType: row.applyType || undefined,
        internalFeeAmount: normalizeMoneyText(row.amount),
        internalDueDate: row.payDueDate ? row.payDueDate.trim().slice(0, 10) : null,
        internalFeeStatus: row.payStatus || null,
        internalStatus: row.caseStatus || undefined,
      })
    }
  }
  return buildIdentityBatch(entries)
}

export function aggregateEasyFeeSnapshots(
  rowsBySystem: ReadonlyArray<{ system: EasySystemMode; rows: readonly FeeSearchRow[] }>,
  observedAt: string,
  errors: string[],
  complete: boolean,
): EasyAnnuityFeeSnapshot {
  const easyFeesByAppNo: Record<string, PatentFeeRecord[]> = {}
  const easyMatchesByAppNo: EasyAnnuityFeeSnapshot['easyMatchesByAppNo'] = {}
  const seenCaseKeys = new Set<string>()
  let queriedRows = 0

  for (const { system, rows } of rowsBySystem) {
    for (const row of rows) {
      queriedRows += 1
      const mapped = mapEasyFeeRowToPatentFeeRecord(row, observedAt, system)
      if (!mapped) continue
      const appNo = mapped.applicationNumber
      const feeList = easyFeesByAppNo[appNo] ?? []
      feeList.push(mapped)
      easyFeesByAppNo[appNo] = feeList

      const caseKey = `${system}:${row.caseId || row.caseVolume}:${appNo}`
      if (!seenCaseKeys.has(caseKey)) {
        seenCaseKeys.add(caseKey)
        const matches = easyMatchesByAppNo[appNo] ?? []
        matches.push({
          easyCaseId: row.caseId || `${system}:${row.caseVolume}`,
          caseVolume: row.caseVolume || '',
          ...(row.customerName?.trim() ? { customerName: row.customerName.trim() } : {}),
          system,
          observedAt,
        })
        easyMatchesByAppNo[appNo] = matches
      }
    }
  }

  return {
    easyFeesByAppNo,
    easyMatchesByAppNo,
    easyQueryComplete: complete && errors.length === 0,
    queriedRows,
    errors,
  }
}

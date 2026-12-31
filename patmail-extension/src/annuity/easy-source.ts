import type { FeeSearchRow } from '../api/fee-search-types'
import { ANNUITY_PARSER_VERSION, classifyFeeType, extractPatentYear, type PatentFeeRecord, type PatentLegalStatus, type PaymentStatus } from './fee-model'
import { buildIdentityBatch, normalizeApplicationNumber, type IdentityBatchSummary } from './identity'
import { normalizeMoneyText } from './money'

export type EasySystemMode = 'large' | 'sme'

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
  easyQueryComplete: boolean
  queriedRows: number
  errors: string[]
}

function normalizeIsoDate(raw: string | null | undefined): string | null {
  const cleaned = (raw || '').trim().slice(0, 10).replaceAll('/', '-')
  return /^\d{4}-\d{2}-\d{2}$/.test(cleaned) ? cleaned : null
}

function isFinishedProcStatus(status: string): boolean {
  return /^(完成|客户自缴|放弃|已放弃|终结)$/.test(status.trim())
}

export function extractFinishedAnnualFeeYears(procs: readonly EasyProcSnapshotLike[]): Set<number> {
  const years = new Set<number>()
  for (const proc of procs) {
    const isAnnualProc =
      proc.ctrlProc.includes('缴年费') ||
      (proc.reviewStage.includes('年费') && /缴年费|办理登记手续/.test(proc.ctrlProc))
    if (!isAnnualProc) continue
    if (!proc.finishDate.trim() && !isFinishedProcStatus(proc.procStatus)) continue
    const year = extractPatentYear(proc.reviewStage) ?? extractPatentYear(proc.ctrlProc)
    if (year !== null) years.add(year)
  }
  return years
}

/**
 * 按知易通《基本信息 → 案件处理事项》与《费用信息 → 官费列表》业务规则提取最近一期应缴年费：
 * 1. 从 GetProcList 筛选「缴年费」（或含年费的「办理登记手续」）且完成日为空、状态非已完成/客户自缴的记录；
 * 2. 取年度最小（同年度按官方期限最早）的一条，其案件阶段为应缴年度，官方期限为缴费截止日；
 * 3. 在 GetFeeListByCase（fee_class=O）官费中按 ctrl_proc_case_status（如「缴年费(第6年年费)」）匹配同年度年费金额（排除滞纳金）；
 * 4. 若处理事项无未完成记录，则降级从官费列表按未付日期（pay_date 为空）取最近一年年费。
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
    }))
    .sort((a, b) => {
      const ya = a.patentYear ?? 999
      const yb = b.patentYear ?? 999
      if (ya !== yb) return ya - yb
      return (a.dueDate ?? '9999-99-99').localeCompare(b.dueDate ?? '9999-99-99')
    })

  const annualFeeRows = officialFees
    .filter(f => classifyFeeType(f.feeName || f.feeType).feeCategory === 'ANNUAL_FEE')
    .map(f => ({
      fee: f,
      patentYear: extractPatentYear(f.ctrlProcCaseStatus || f.ctrlProc || f.feeName || f.feeType),
      dueDate: normalizeIsoDate(f.payDueDate),
      amount: normalizeMoneyText(f.amount),
    }))

  if (unfinishedProcs.length > 0) {
    const picked = unfinishedProcs[0]
    const stageText = picked.proc.reviewStage.trim()
    const yearLabel = picked.patentYear !== null ? `第${picked.patentYear}年年费` : (stageText || null)
    const matchedFee =
      (picked.patentYear !== null
        ? annualFeeRows.find(item => item.patentYear === picked.patentYear)
        : undefined) ??
      (stageText
        ? annualFeeRows.find(item => item.fee.ctrlProcCaseStatus.includes(stageText))
        : undefined)
    return {
      patentYear: picked.patentYear,
      yearLabel,
      amount: matchedFee?.amount ?? null,
      dueDate: picked.dueDate ?? matchedFee?.dueDate ?? null,
      source: matchedFee ? 'proc_and_fee' : 'proc_only',
    }
  }

  const finishedYears = extractFinishedAnnualFeeYears(procs)
  const unpaidFees = annualFeeRows
    .filter(item => {
      if (item.fee.payDate.trim()) return false
      if (item.patentYear !== null && finishedYears.has(item.patentYear)) return false
      return true
    })
    .sort((a, b) => {
      const ya = a.patentYear ?? 999
      const yb = b.patentYear ?? 999
      if (ya !== yb) return ya - yb
      return (a.dueDate ?? '9999-99-99').localeCompare(b.dueDate ?? '9999-99-99')
    })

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

export function mapEasyCaseOfficialFeeRowToPatentFeeRecord(
  appNo: string,
  row: EasyOfficialFeeSnapshotLike,
  observedAt: string,
  system: EasySystemMode,
  finishedYears?: ReadonlySet<number>,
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
  const isPaidByYear = patentYear !== null && Boolean(finishedYears?.has(patentYear))
  const paymentStatus: PaymentStatus =
    row.payDate.trim() || isPaidByYear || /已缴|已付|已支付/.test(row.payStatus)
      ? 'PAID'
      : 'UNPAID'
  return {
    recordId: `easy-case:${system}:${row.feeId || `${normalized.normalized}:${patentYear ?? feeType}`}`,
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
    normalDueDate: normalizeIsoDate(row.payDueDate),
    additionalPaymentDueDate: null,
    actualPaymentDate: normalizeIsoDate(row.payDate),
    paymentStatus,
    sourceRecordId: row.feeId || null,
    isAgencyFee: false,
    observedAt,
    evidenceRef: `easy-case-${system}-fee-${row.feeId || patentYear || 'unknown'}`,
    parserVersion: ANNUITY_PARSER_VERSION,
  }
}

function mapEasyPaymentStatus(row: FeeSearchRow): PaymentStatus {
  const payStatus = (row.payStatus || '').trim()
  const payDate = (row.payDate || '').trim()
  if (payDate || /已缴|已付|已支付/.test(payStatus)) return 'PAID'
  if (/部分/.test(payStatus)) return 'PARTIALLY_PAID'
  if (/未缴|未付|待缴|待付|未支付/.test(payStatus)) return 'UNPAID'
  return 'UNKNOWN'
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
  const paymentStatus = mapEasyPaymentStatus(row)
  const isAgencyFee = isEasyAgencyFeeRow(row)
  const dueDate = row.payDueDate ? row.payDueDate.trim().slice(0, 10).replaceAll('/', '-') : null
  const actualDate = row.payDate ? row.payDate.trim().slice(0, 10).replaceAll('/', '-') : null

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
    normalDueDate: dueDate && /^\d{4}-\d{2}-\d{2}$/.test(dueDate) ? dueDate : null,
    additionalPaymentDueDate: null,
    actualPaymentDate: actualDate && /^\d{4}-\d{2}-\d{2}$/.test(actualDate) ? actualDate : null,
    paymentStatus,
    sourceRecordId: row.feeId || null,
    isAgencyFee,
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

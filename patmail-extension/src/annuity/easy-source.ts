import type { FeeSearchRow } from '../api/fee-search-types'
import { ANNUITY_PARSER_VERSION, classifyFeeType, extractPatentYear, type PatentFeeRecord, type PaymentStatus } from './fee-model'
import { buildIdentityBatch, normalizeApplicationNumber, type IdentityBatchSummary } from './identity'
import { normalizeMoneyText } from './money'

export type EasySystemMode = 'large' | 'sme'

export interface EasyAnnuityFeeSnapshot {
  easyFeesByAppNo: Record<string, PatentFeeRecord[]>
  easyMatchesByAppNo: Record<
    string,
    Array<{
      easyCaseId: string
      caseVolume: string
      system: EasySystemMode
      observedAt?: string
    }>
  >
  easyQueryComplete: boolean
  queriedRows: number
  errors: string[]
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

export function mapEasyFeeRowToPatentFeeRecord(
  row: FeeSearchRow,
  observedAt: string,
  system: EasySystemMode,
): PatentFeeRecord | null {
  const normalized = normalizeApplicationNumber(row.appNo || '')
  if (!normalized.normalized) return null
  const { feeType, feeCategory } = classifyFeeType(row.feeType)
  const patentYear = extractPatentYear(row.feeType)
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
    feeTypeRaw: row.feeType || null,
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

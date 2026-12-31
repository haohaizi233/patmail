import type { CnipaFeeReductionQueryOutcome, CnipaFeeReductionRecord } from '../cnipa/types'
import type { QueryExecutionStatus, SourceCoverageRecord } from './fee-model'

export type FeeReductionInputSource = 'manual' | 'excel' | 'csv'

export interface FeeReductionQueryItem {
  recordKey: string
  rawInput: string
  filerName: string
  idNumber: string
  validationStatus: 'VALID' | 'MISSING_NAME' | 'MISSING_ID' | 'EMPTY'
  source: FeeReductionInputSource
  sourceRowIndex?: number
  warnings: string[]
}

export interface FeeReductionBatchSummary {
  totalRaw: number
  validUniqueCount: number
  duplicateCount: number
  invalidCount: number
  items: FeeReductionQueryItem[]
  uniqueValidItems: Array<{ filerName: string; idNumber: string }>
}

export interface FeeReductionCaseResult {
  key: string
  filerName: string
  idNumber: string
  executionStatus: 'SUCCEEDED' | 'FAILED' | 'AUTH_REQUIRED' | 'UNKNOWN'
  outcome: CnipaFeeReductionQueryOutcome['outcome']
  records: CnipaFeeReductionRecord[]
  errorMessage?: string
  observedAt: string
  coverage?: SourceCoverageRecord
  pagesFetched?: number
  reportedTotal?: number | null
}

export interface FeeReductionTask {
  taskId: string
  schemaVersion: 1
  ownerScope: string
  createdAt: string
  updatedAt: string
  status: QueryExecutionStatus
  items: Array<{ filerName: string; idNumber: string }>
  resultsByKey: Record<string, FeeReductionCaseResult>
  completedKeys: string[]
  pendingKeys: string[]
  nextEligibleAt?: string | null
  storageWarning?: string | null
  telemetry: {
    requestCount: number
    retryCount: number
    authExpiredCount: number
  }
}

export function feeReductionKey(filerName: string, idNumber: string): string {
  return `${filerName.trim()}||${idNumber.trim().toUpperCase()}`
}

export type FeeReductionYearRange = 'latest' | 'this_year' | 'last_3_years' | 'last_5_years' | 'all'

export const FEE_REDUCTION_YEAR_RANGE_OPTIONS: ReadonlyArray<{
  value: FeeReductionYearRange
  label: string
}> = [
  { value: 'latest', label: '最新一条' },
  { value: 'this_year', label: '今年' },
  { value: 'last_3_years', label: '近三年' },
  { value: 'last_5_years', label: '近五年' },
  { value: 'all', label: '历史所有' },
]

export interface FilteredFeeReductionCaseResult extends FeeReductionCaseResult {
  rawRecordCount: number
  filteredOutCount: number
}

export function parseFeeReductionYear(
  record: Pick<CnipaFeeReductionRecord, 'filingYear' | 'filingDate'>,
): number | null {
  const yearMatch = /(19|20)\d{2}/.exec(record.filingYear ?? '')
  if (yearMatch) return Number(yearMatch[0])
  const dateMatch = /(19|20)\d{2}/.exec(record.filingDate ?? '')
  return dateMatch ? Number(dateMatch[0]) : null
}

export function matchesFeeReductionYearRange(
  record: Pick<CnipaFeeReductionRecord, 'filingYear' | 'filingDate'>,
  range: FeeReductionYearRange,
  referenceYear = new Date().getFullYear(),
): boolean {
  if (range === 'all' || range === 'latest') return true
  const year = parseFeeReductionYear(record)
  if (year === null) return false
  if (range === 'this_year') return year === referenceYear
  if (range === 'last_3_years') return year >= referenceYear - 2
  return year >= referenceYear - 4
}

function normalizeDateKey(raw: string | null | undefined): string {
  const digits = (raw ?? '').replace(/\D+/g, '')
  if (digits.length >= 8) return digits.slice(0, 8)
  if (digits.length === 4) return `${digits}0000`
  return ''
}

export function selectLatestFeeReductionRecord(
  records: readonly CnipaFeeReductionRecord[],
): CnipaFeeReductionRecord | null {
  if (records.length === 0) return null
  let best = records[0]
  let bestYear = parseFeeReductionYear(best) ?? -Infinity
  let bestDate = normalizeDateKey(best.filingDate)
  let bestValid = normalizeDateKey(best.validUntil)

  for (let i = 1; i < records.length; i += 1) {
    const rec = records[i]
    const year = parseFeeReductionYear(rec) ?? -Infinity
    const date = normalizeDateKey(rec.filingDate)
    const valid = normalizeDateKey(rec.validUntil)

    if (
      year > bestYear ||
      (year === bestYear && date > bestDate) ||
      (year === bestYear && date === bestDate && valid > bestValid)
    ) {
      best = rec
      bestYear = year
      bestDate = date
      bestValid = valid
    }
  }
  return best
}

export function filterFeeReductionResultsByYearRange(
  results: readonly FeeReductionCaseResult[],
  range: FeeReductionYearRange,
  referenceYear = new Date().getFullYear(),
): FilteredFeeReductionCaseResult[] {
  return results.map(item => {
    const rawRecordCount = item.records.length
    if (range === 'all' || rawRecordCount === 0) {
      return {
        ...item,
        rawRecordCount,
        filteredOutCount: 0,
      }
    }
    if (range === 'latest') {
      const latest = selectLatestFeeReductionRecord(item.records)
      const records = latest ? [latest] : []
      return {
        ...item,
        records,
        rawRecordCount,
        filteredOutCount: rawRecordCount - records.length,
      }
    }
    const records = item.records.filter(rec => matchesFeeReductionYearRange(rec, range, referenceYear))
    return {
      ...item,
      records,
      rawRecordCount,
      filteredOutCount: rawRecordCount - records.length,
    }
  })
}

/**
 * 将单行费减备案输入拆分为 `[备案人名称, 备案证件号码]`。
 * 支持 Tab、中英文逗号、分号，以及末尾空白分隔的 8-24 位证件号/统一社会信用代码。
 */
export function splitFeeReductionLine(line: string): { filerName: string; idNumber: string } {
  const trimmed = line.replace(/\u3000/g, ' ').trim()
  if (!trimmed) return { filerName: '', idNumber: '' }

  // 1) 优先按制表符 / 逗号 / 分号分隔
  const sepParts = trimmed.split(/[\t,，;；]+/).map(s => s.trim()).filter(Boolean)
  if (sepParts.length >= 2) {
    return { filerName: sepParts[0], idNumber: sepParts[1].toUpperCase() }
  }

  // 2) 退化为末尾空白 + 字母数字证件号
  const wsMatch = /^(.*?)\s+([A-Za-z0-9]{8,24})$/.exec(trimmed)
  if (wsMatch) {
    return { filerName: wsMatch[1].trim(), idNumber: wsMatch[2].trim().toUpperCase() }
  }

  // 仅填了一个字段时按是否为证件号区分
  if (/^[A-Za-z0-9]{8,24}$/.test(trimmed)) {
    return { filerName: '', idNumber: trimmed.toUpperCase() }
  }
  return { filerName: trimmed, idNumber: '' }
}

export function buildFeeReductionBatch(
  entries: ReadonlyArray<{
    rawInput: string
    filerName: string
    idNumber: string
    source: FeeReductionInputSource
    sourceRowIndex?: number
  }>,
): FeeReductionBatchSummary {
  const items: FeeReductionQueryItem[] = []
  const seenKeys = new Set<string>()
  const uniqueValidItems: Array<{ filerName: string; idNumber: string }> = []
  let duplicateCount = 0
  let invalidCount = 0

  entries.forEach((entry, idx) => {
    const filerName = entry.filerName.trim()
    const idNumber = entry.idNumber.trim().toUpperCase()
    const warnings: string[] = []
    let validationStatus: FeeReductionQueryItem['validationStatus'] = 'VALID'

    if (!filerName && !idNumber) {
      validationStatus = 'EMPTY'
      invalidCount += 1
      warnings.push('空行')
    } else if (!filerName) {
      validationStatus = 'MISSING_NAME'
      invalidCount += 1
      warnings.push('缺少备案人名称')
    } else if (!idNumber) {
      validationStatus = 'MISSING_ID'
      invalidCount += 1
      warnings.push('缺少备案证件号码')
    } else {
      const key = feeReductionKey(filerName, idNumber)
      if (seenKeys.has(key)) {
        duplicateCount += 1
        warnings.push('与批内其他记录重复')
      } else {
        seenKeys.add(key)
        uniqueValidItems.push({ filerName, idNumber })
      }
    }

    items.push({
      recordKey: `${entry.source}:${entry.sourceRowIndex ?? idx}:${idx}`,
      rawInput: entry.rawInput,
      filerName,
      idNumber,
      validationStatus,
      source: entry.source,
      ...(entry.sourceRowIndex !== undefined ? { sourceRowIndex: entry.sourceRowIndex } : {}),
      warnings,
    })
  })

  return {
    totalRaw: entries.length,
    validUniqueCount: uniqueValidItems.length,
    duplicateCount,
    invalidCount,
    items,
    uniqueValidItems,
  }
}

export function buildFeeReductionBatchFromManualInput(rawText: string): FeeReductionBatchSummary {
  const lines = rawText
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean)
  return buildFeeReductionBatch(
    lines.map((line, idx) => {
      const { filerName, idNumber } = splitFeeReductionLine(line)
      return {
        rawInput: line,
        filerName,
        idNumber,
        source: 'manual',
        sourceRowIndex: idx + 1,
      }
    }),
  )
}

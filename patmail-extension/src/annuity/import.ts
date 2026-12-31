import { readXlsxSheets } from '../customer/xlsx-table'
import { buildFeeReductionBatch, type FeeReductionBatchSummary } from './fee-reduction-filing'
import { buildIdentityBatch, splitManualInput, type IdentityBatchSummary, type PatentInputSource } from './identity'

export type AnnuityImportFormat = 'annuity' | 'fee_reduction' | 'unknown'

export type AnnuityExcelColumnKey =
  | 'applicationNumber'
  | 'caseVolume'
  | 'clientName'
  | 'patentTitle'
  | 'patentType'
  | 'internalFeeAmount'
  | 'internalDueDate'
  | 'internalFeeStatus'
  | 'internalStatus'

export type FeeReductionExcelColumnKey = 'filerName' | 'idNumber'

export interface AnnuitySheetPreview {
  availableSheets: string[]
  selectedSheet: string
  detectedFormat: AnnuityImportFormat
  headers: string[]
  sampleRows: string[][]
  allRows: string[][]
  headerRowIndex: number
  suggestedMapping: Partial<Record<AnnuityExcelColumnKey, number>>
  suggestedFeeReductionMapping: Partial<Record<FeeReductionExcelColumnKey, number>>
}

const COLUMN_ALIASES: Record<AnnuityExcelColumnKey, readonly string[]> = {
  applicationNumber: ['申请号', '专利号', '申请号/专利号', '申请号或专利号', 'application_no', 'app_no', 'shenqingh'],
  caseVolume: ['我方文号', '代理文号', '案卷号', '文号', 'case_volume'],
  clientName: ['客户名称', '客户', '申请人', 'client', 'customer_name'],
  patentTitle: ['专利名称', '发明名称', '名称', 'title'],
  patentType: ['专利类型', '申请类型', '类型', 'app_type'],
  internalFeeAmount: ['内部费用', '应缴金额', '官费金额', '金额', 'fee_amount'],
  internalDueDate: ['内部期限', '缴费期限', '截止日', '绝限', 'due_date'],
  internalFeeStatus: ['缴费状态', '费用状态', 'fee_status'],
  internalStatus: ['案件状态', '法律状态', 'case_status'],
}

const FEE_REDUCTION_ALIASES: Record<FeeReductionExcelColumnKey, readonly string[]> = {
  filerName: ['备案人名称', '备案人', '申请人名称', 'filer_name', 'beianrmc'],
  idNumber: ['备案证件号码', '备案证件号', '证件号码', '证件号', '统一社会信用代码', 'id_number', 'zhengjianhm'],
}

function normalizeHeader(value: string): string {
  return value.trim().toLowerCase().replace(/[\s\u3000()（）【】[\]:：/]/g, '')
}

function suggestMappingWithAliases<K extends string>(
  headerRow: readonly string[],
  aliasesMap: Record<K, readonly string[]>,
): Partial<Record<K, number>> {
  const mapping: Partial<Record<K, number>> = {}
  for (let i = 0; i < headerRow.length; i += 1) {
    const norm = normalizeHeader(headerRow[i] ?? '')
    if (!norm) continue
    for (const [key, aliases] of Object.entries(aliasesMap) as Array<[K, readonly string[]]>) {
      if (mapping[key] !== undefined) continue
      if (aliases.some(alias => normalizeHeader(alias) === norm || norm.includes(normalizeHeader(alias)))) {
        mapping[key] = i
        break
      }
    }
  }
  return mapping
}

function detectFormatFromRows(rows: readonly string[][]): {
  headerRowIndex: number
  detectedFormat: AnnuityImportFormat
  suggestedMapping: Partial<Record<AnnuityExcelColumnKey, number>>
  suggestedFeeReductionMapping: Partial<Record<FeeReductionExcelColumnKey, number>>
} {
  const scanLimit = Math.min(rows.length, 10)
  for (let i = 0; i < scanLimit; i += 1) {
    const row = rows[i] ?? []
    const ann = suggestMappingWithAliases(row, COLUMN_ALIASES)
    const fj = suggestMappingWithAliases(row, FEE_REDUCTION_ALIASES)
    if (fj.filerName !== undefined && fj.idNumber !== undefined) {
      return { headerRowIndex: i, detectedFormat: 'fee_reduction', suggestedMapping: ann, suggestedFeeReductionMapping: fj }
    }
    if (ann.applicationNumber !== undefined) {
      return { headerRowIndex: i, detectedFormat: 'annuity', suggestedMapping: ann, suggestedFeeReductionMapping: fj }
    }
  }
  const firstRow = rows[0] ?? []
  return {
    headerRowIndex: 0,
    detectedFormat: 'unknown',
    suggestedMapping: suggestMappingWithAliases(firstRow, COLUMN_ALIASES),
    suggestedFeeReductionMapping: suggestMappingWithAliases(firstRow, FEE_REDUCTION_ALIASES),
  }
}

function parseCsvLine(line: string): string[] {
  const cells: string[] = []
  let current = ''
  let inQuotes = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"'
        i += 1
      } else {
        inQuotes = !inQuotes
      }
    } else if (ch === ',' && !inQuotes) {
      cells.push(current.trim())
      current = ''
    } else {
      current += ch
    }
  }
  cells.push(current.trim())
  return cells
}

export function previewCsvText(text: string): AnnuitySheetPreview {
  const lines = text
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .filter(line => line.trim().length > 0)
  const rows = lines.map(parseCsvLine)
  const detected = detectFormatFromRows(rows)
  const headers = rows[detected.headerRowIndex] ?? []
  return {
    availableSheets: ['CSV'],
    selectedSheet: 'CSV',
    detectedFormat: detected.detectedFormat,
    headers,
    sampleRows: rows.slice(detected.headerRowIndex + 1, detected.headerRowIndex + 6),
    allRows: rows,
    headerRowIndex: detected.headerRowIndex,
    suggestedMapping: detected.suggestedMapping,
    suggestedFeeReductionMapping: detected.suggestedFeeReductionMapping,
  }
}

export async function previewSpreadsheetBuffer(
  buffer: ArrayBuffer,
  preferredSheet?: string,
): Promise<AnnuitySheetPreview> {
  const sheets = await readXlsxSheets(buffer)
  if (!sheets.length) {
    return {
      availableSheets: [],
      selectedSheet: '',
      detectedFormat: 'unknown',
      headers: [],
      sampleRows: [],
      allRows: [],
      headerRowIndex: 0,
      suggestedMapping: {},
      suggestedFeeReductionMapping: {},
    }
  }
  const availableSheets = sheets.map(s => s.name)
  const chosen = sheets.find(s => s.name === preferredSheet) ?? sheets[0]
  const rows = chosen.rows.map(row => row.map(cell => String(cell ?? '').trim()))
  const detected = detectFormatFromRows(rows)
  const headers = rows[detected.headerRowIndex] ?? []
  return {
    availableSheets,
    selectedSheet: chosen.name,
    detectedFormat: detected.detectedFormat,
    headers,
    sampleRows: rows.slice(detected.headerRowIndex + 1, detected.headerRowIndex + 6),
    allRows: rows,
    headerRowIndex: detected.headerRowIndex,
    suggestedMapping: detected.suggestedMapping,
    suggestedFeeReductionMapping: detected.suggestedFeeReductionMapping,
  }
}

export function buildBatchFromManualInput(rawText: string): IdentityBatchSummary {
  const tokens = splitManualInput(rawText)
  return buildIdentityBatch(
    tokens.map((rawInput, idx) => ({
      rawInput,
      source: 'manual' as const,
      sourceRowIndex: idx + 1,
    })),
  )
}

export function buildBatchFromMappedSheet(
  preview: AnnuitySheetPreview,
  mapping: Partial<Record<AnnuityExcelColumnKey, number>>,
  source: Extract<PatentInputSource, 'excel' | 'csv'> = 'excel',
): IdentityBatchSummary {
  const appNoCol = mapping.applicationNumber
  if (appNoCol === undefined) {
    return buildIdentityBatch([])
  }
  const dataRows = preview.allRows.slice(preview.headerRowIndex + 1)
  const entries = dataRows
    .map((row, idx) => {
      const read = (key: AnnuityExcelColumnKey) => {
        const col = mapping[key]
        return col !== undefined ? (row[col] ?? '').trim() : ''
      }
      const rawInput = read('applicationNumber')
      if (!rawInput) return null
      return {
        rawInput,
        source,
        sourceRowIndex: preview.headerRowIndex + 2 + idx,
        caseVolume: read('caseVolume') || undefined,
        clientName: read('clientName') || undefined,
        patentTitle: read('patentTitle') || undefined,
        patentType: read('patentType') || undefined,
        internalFeeAmount: read('internalFeeAmount') || null,
        internalDueDate: read('internalDueDate') || null,
        internalFeeStatus: read('internalFeeStatus') || null,
        internalStatus: read('internalStatus') || undefined,
      }
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
  return buildIdentityBatch(entries)
}

export function buildFeeReductionBatchFromMappedSheet(
  preview: AnnuitySheetPreview,
  mapping: Partial<Record<FeeReductionExcelColumnKey, number>>,
  source: 'excel' | 'csv' = 'excel',
): FeeReductionBatchSummary {
  const nameCol = mapping.filerName
  const idCol = mapping.idNumber
  if (nameCol === undefined || idCol === undefined) {
    return buildFeeReductionBatch([])
  }
  const dataRows = preview.allRows.slice(preview.headerRowIndex + 1)
  const entries = dataRows
    .map((row, idx) => {
      const filerName = (row[nameCol] ?? '').trim()
      const idNumber = (row[idCol] ?? '').trim()
      if (!filerName && !idNumber) return null
      return {
        rawInput: `${filerName}\t${idNumber}`,
        filerName,
        idNumber,
        source,
        sourceRowIndex: preview.headerRowIndex + 2 + idx,
      }
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
  return buildFeeReductionBatch(entries)
}

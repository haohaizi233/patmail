import { readXlsxSheets, type XlsxSheet } from '../customer/xlsx-table'
import type { CustomerMode } from '../settings/customer-mode'
import { evaluateMismatchRow, type MismatchCheckRow } from './mismatch-check'

export type MismatchImportColumnKey =
  | 'systemLabel'
  | 'caseVolume'
  | 'customerVolume'
  | 'fileName'
  | 'caseStatus'
  | 'uploadTime'
  | 'applicationType'
  | 'customerName'

export interface MismatchExcelImportOptions {
  sheetName?: string
  defaultSystemMode?: CustomerMode
  maxRows?: number
}

export interface MismatchExcelImportResult {
  rows: MismatchCheckRow[]
  selectedSheet: string
  availableSheets: string[]
  headerRowNumber: number
  detectedColumns: Partial<Record<MismatchImportColumnKey, string>>
  hasSystemColumn: boolean
  skippedEmptyRows: number
  hiddenRows: number
  truncated: boolean
  warnings: string[]
}

const DEFAULT_MAX_IMPORT_ROWS = 50_000
const HEADER_SCAN_LIMIT = 10
const PREFERRED_ALL_SHEET = '全部筛查结果'

const COLUMN_ALIASES: Record<MismatchImportColumnKey, readonly string[]> = {
  fileName: ['附件名称', '文件名称', '文件名', 'file_name', 'filename'],
  caseVolume: ['我方文号', '代理文号', '案卷号', 'case_volume'],
  customerVolume: ['客户文号', '对方文号', 'case_volume_customer'],
  caseStatus: ['案件状态', 'case_status'],
  uploadTime: ['上传时间', 'upload_time'],
  applicationType: ['申请类型', '专利类型', 'apply_type'],
  customerName: ['客户名称', 'customer_name'],
  systemLabel: ['系统', '来源系统', 'system']
}

function normalizeHeader(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[\s\u3000()（）【】[\]:：]/g, '')
}

const ALIAS_TO_KEY = new Map<string, MismatchImportColumnKey>()
for (const [key, aliases] of Object.entries(COLUMN_ALIASES) as Array<[MismatchImportColumnKey, readonly string[]]>) {
  for (const alias of aliases) {
    ALIAS_TO_KEY.set(normalizeHeader(alias), key)
  }
}

interface DetectedHeader {
  headerRowIndex: number
  columnIndexes: Partial<Record<MismatchImportColumnKey, number>>
  detectedColumns: Partial<Record<MismatchImportColumnKey, string>>
  matchedCount: number
}

function detectHeaderInRows(rows: readonly string[][]): DetectedHeader | null {
  const limit = Math.min(rows.length, HEADER_SCAN_LIMIT)
  let best: DetectedHeader | null = null

  for (let rowIdx = 0; rowIdx < limit; rowIdx += 1) {
    const row = rows[rowIdx]
    const columnIndexes: Partial<Record<MismatchImportColumnKey, number>> = {}
    const detectedColumns: Partial<Record<MismatchImportColumnKey, string>> = {}
    let matchedCount = 0

    for (let colIdx = 0; colIdx < row.length; colIdx += 1) {
      const raw = (row[colIdx] ?? '').trim()
      if (!raw) continue
      const key = ALIAS_TO_KEY.get(normalizeHeader(raw))
      if (!key || columnIndexes[key] !== undefined) continue
      columnIndexes[key] = colIdx
      detectedColumns[key] = raw
      matchedCount += 1
    }

    const hasFileName = columnIndexes.fileName !== undefined
    const hasVolume = columnIndexes.caseVolume !== undefined || columnIndexes.customerVolume !== undefined
    if (!hasFileName || !hasVolume) continue

    if (!best || matchedCount > best.matchedCount) {
      best = { headerRowIndex: rowIdx, columnIndexes, detectedColumns, matchedCount }
    }
  }

  return best
}

function collectSampleHeaders(rows: readonly string[][]): string[] {
  for (let i = 0; i < Math.min(rows.length, 3); i += 1) {
    const nonEmpty = rows[i].map(cell => cell.trim()).filter(Boolean)
    if (nonEmpty.length > 1) return nonEmpty.slice(0, 12)
  }
  return []
}

function resolveSystemFromCell(
  raw: string,
  fallbackMode: CustomerMode
): { mode: CustomerMode; labelOverride?: string } {
  const text = raw.trim()
  if (!text) return { mode: fallbackMode, labelOverride: '离线导入' }
  const lower = text.toLowerCase()
  if (text.includes('中小') || lower === 'sme' || lower.includes('small')) {
    return { mode: 'sme' }
  }
  if (text.includes('大客户') || lower === 'large') {
    return { mode: 'large' }
  }
  return { mode: fallbackMode, labelOverride: text }
}

function pickTargetSheet(
  sheets: readonly XlsxSheet[],
  requestedName?: string
): { sheet: XlsxSheet; header: DetectedHeader } {
  if (sheets.length === 0) {
    throw new Error('Excel 文件中没有可读取的工作表。')
  }

  if (requestedName !== undefined) {
    const target = sheets.find(item => item.name === requestedName)
    if (!target) {
      throw new Error(`未找到名为「${requestedName}」的工作表（当前包含：${sheets.map(s => s.name).join('、')}）。`)
    }
    const header = detectHeaderInRows(target.rows)
    if (!header) {
      const sample = collectSampleHeaders(target.rows)
      const hint = sample.length ? `，检测到列：${sample.join('、')}` : ''
      throw new Error(`工作表「${target.name}」缺少必需列（需包含「附件名称」及「我方文号」或「客户文号」之一）${hint}。`)
    }
    return { sheet: target, header }
  }

  const candidates = sheets
    .map(sheet => ({ sheet, header: detectHeaderInRows(sheet.rows) }))
    .filter((entry): entry is { sheet: XlsxSheet; header: DetectedHeader } => entry.header !== null)

  if (candidates.length === 0) {
    const firstSample = collectSampleHeaders(sheets[0].rows)
    const hint = firstSample.length ? `；首表检测到列：${firstSample.join('、')}` : ''
    throw new Error(`未在工作簿中识别到有效表头（需包含「附件名称」以及「我方文号」或「客户文号」之一）${hint}。`)
  }

  const preferred = candidates.find(entry => entry.sheet.name === PREFERRED_ALL_SHEET)
  return preferred ?? candidates[0]
}

export function parseMismatchSheets(
  sheets: readonly XlsxSheet[],
  options: MismatchExcelImportOptions = {}
): MismatchExcelImportResult {
  const defaultMode: CustomerMode = options.defaultSystemMode ?? 'large'
  const { sheet, header } = pickTargetSheet(sheets, options.sheetName)
  const cols = header.columnIndexes
  const hasSystemColumn = cols.systemLabel !== undefined

  const cell = (row: readonly string[], key: MismatchImportColumnKey): string => {
    const idx = cols[key]
    return idx === undefined ? '' : (row[idx] ?? '').trim()
  }

  const rows: MismatchCheckRow[] = []
  let skippedEmptyRows = 0

  for (let i = header.headerRowIndex + 1; i < sheet.rows.length; i += 1) {
    const line = sheet.rows[i]
    const fileName = cell(line, 'fileName')
    const caseVolume = cell(line, 'caseVolume')
    const customerVolume = cell(line, 'customerVolume')
    if (!fileName && !caseVolume && !customerVolume) {
      skippedEmptyRows += 1
      continue
    }

    const systemResolved = hasSystemColumn
      ? resolveSystemFromCell(cell(line, 'systemLabel'), defaultMode)
      : { mode: defaultMode, labelOverride: '离线导入' }

    const rowNumber = i + 1
    rows.push(evaluateMismatchRow({
      fileId: `offline:${sheet.name}:${rowNumber}`,
      fileName,
      caseVolume,
      customerVolume,
      caseStatus: cell(line, 'caseStatus'),
      uploadTime: cell(line, 'uploadTime'),
      applicationType: cell(line, 'applicationType'),
      customerName: cell(line, 'customerName')
    }, systemResolved.mode, systemResolved.labelOverride))
  }

  const warnings: string[] = []
  if (sheet.truncated) {
    warnings.push(`工作表超过单次读取上限（${options.maxRows ?? DEFAULT_MAX_IMPORT_ROWS} 行），仅导入前段记录。`)
  }
  if (sheet.hiddenRows) {
    warnings.push(`原表存在自动筛选，已跳过 ${sheet.hiddenRows} 条被筛选隐藏的行。`)
  }
  if (cols.caseVolume === undefined) {
    warnings.push('未检测到「我方文号」列，二次比对将仅依据「客户文号」判定。')
  }
  if (cols.customerVolume === undefined) {
    warnings.push('未检测到「客户文号」列，将直接依据「我方文号」判定。')
  }

  return {
    rows,
    selectedSheet: sheet.name,
    availableSheets: sheets.map(item => item.name),
    headerRowNumber: header.headerRowIndex + 1,
    detectedColumns: header.detectedColumns,
    hasSystemColumn,
    skippedEmptyRows,
    hiddenRows: sheet.hiddenRows ?? 0,
    truncated: Boolean(sheet.truncated),
    warnings
  }
}

export async function parseMismatchWorkbookBuffer(
  buffer: ArrayBuffer,
  options: MismatchExcelImportOptions = {}
): Promise<MismatchExcelImportResult> {
  const maxRows = options.maxRows ?? DEFAULT_MAX_IMPORT_ROWS
  const sheets = await readXlsxSheets(buffer, undefined, { maxRows })
  return parseMismatchSheets(sheets, { ...options, maxRows })
}

import type { BasicDataSnapshot, FileTypeTreeSnapshot } from '../api/dictionaries/types'
import type { PatentFile } from '../api/file-search-types'
import type { XlsxSheetSpec } from '../customer/xlsx-table'
import type { CustomerMode } from '../settings/customer-mode'

export type MatchFlag = 'TRUE' | 'FALSE' | ''

export interface MismatchFilterResolution {
  ok: boolean
  caseTypeId: string
  caseTypeName: string
  customerCountry: string
  customerCountryName: string
  filetypeId: string
  filetypeName: string
  ctrlProcId: string
  ctrlProcName: string
  procStatusId: string
  procStatusName: string
  missing: string[]
}

export interface MismatchCheckRow {
  systemMode: CustomerMode
  systemLabel: string
  fileId: string
  caseVolume: string
  customerVolume: string
  fileName: string
  extractedWenhao: string
  matchCustomer: MatchFlag
  matchOur: MatchFlag
  isMismatch: boolean
  caseStatus: string
  uploadTime: string
  applicationType: string
  customerName: string
}

export interface MismatchSummary {
  total: number
  customerMatched: number
  ourMatched: number
  mismatchCount: number
  emptyExtractedCount: number
}

const EXTENSION_SUFFIX_RE = /\.(docx?|pdf|txt|zip|rar|xlsx?|pptx?|png|jpg|jpeg|gif|bmp|tiff?|xml|html?|css|js)$/i
const PRIORITY_PI_RE = /PI[0-9]{4}-[0-9]{4}/

function isAsciiUpper(ch: string): boolean {
  const code = ch.charCodeAt(0)
  return code >= 65 && code <= 90
}

function isAsciiLower(ch: string): boolean {
  const code = ch.charCodeAt(0)
  return code >= 97 && code <= 122
}

function isAsciiDigit(ch: string): boolean {
  const code = ch.charCodeAt(0)
  return code >= 48 && code <= 57
}

function tryExtractWenhao(name: string, startPos: number): string {
  const n = name.length
  let result = ''
  let i = startPos

  while (i < n) {
    const ch = name[i]
    if (isAsciiUpper(ch)) {
      const start = i
      while (i < n && isAsciiUpper(name[i])) i += 1
      result += name.slice(start, i)
    } else if (isAsciiDigit(ch)) {
      const start = i
      while (i < n && isAsciiDigit(name[i])) i += 1
      result += name.slice(start, i)
    } else if (ch === '-') {
      const nextI = i + 1
      if (nextI >= n) {
        result += '-'
        break
      }
      const after = name[nextI]
      if (!(isAsciiUpper(after) || isAsciiDigit(after) || isAsciiLower(after))) break
      if (isAsciiLower(after)) break

      result += '-'
      i += 1

      if (isAsciiDigit(name[i])) {
        const start = i
        while (i < n && (isAsciiDigit(name[i]) || isAsciiUpper(name[i]))) i += 1
        result += name.slice(start, i)
      } else if (isAsciiUpper(name[i])) {
        const letterStart = i
        while (i < n && isAsciiUpper(name[i])) i += 1
        const letters = name.slice(letterStart, i)

        if (i < n && isAsciiDigit(name[i])) {
          const digitStart = i
          while (i < n && isAsciiDigit(name[i])) i += 1
          const digitCount = i - digitStart
          const digits = name.slice(digitStart, i)

          if (digitCount <= 2) {
            result += letters + digits
          } else if (digitCount >= 4 && /\d/.test(result)) {
            i = letterStart
            result = result.slice(0, -1)
            break
          } else {
            result += letters + digits
          }
        } else if (letters.toUpperCase() === 'ZTE') {
          break
        } else {
          result += letters
        }
      } else {
        break
      }
    } else if (ch === '.') {
      const nextI = i + 1
      if (nextI >= n) {
        result += '.'
        break
      }
      if (isAsciiLower(name[nextI])) break

      result += '.'
      i += 1

      if (isAsciiDigit(name[i])) {
        const start = i
        while (i < n && (isAsciiDigit(name[i]) || isAsciiUpper(name[i]))) i += 1
        result += name.slice(start, i)
      } else if (isAsciiUpper(name[i])) {
        const start = i
        while (i < n && (isAsciiUpper(name[i]) || isAsciiDigit(name[i]))) i += 1
        result += name.slice(start, i)
      } else {
        result = result.slice(0, -1)
        break
      }
    } else {
      break
    }
  }

  return result.replace(/^[-.]+|[-.]+$/g, '')
}

/**
 * 从附件名称中提取文号（1:1 对齐 auto_check/check.py 的 extract_wenhao_from_filename）。
 * 1. 先剥离常见扩展名；2. 优先匹配 PI+4位年份-4位数字；3. 按状态机扫描首个含字母与数字的文号。
 */
export function extractWenhaoFromFilename(filename: string): string {
  const name = filename.replace(EXTENSION_SUFFIX_RE, '')
  const priority = PRIORITY_PI_RE.exec(name)
  if (priority) return priority[0]

  for (let pos = 0; pos < name.length; pos += 1) {
    const ch = name[pos]
    if (!(isAsciiUpper(ch) || isAsciiDigit(ch))) continue
    const extracted = tryExtractWenhao(name, pos)
    if (extracted && /\d/.test(extracted) && /[A-Z]/.test(extracted)) {
      return extracted
    }
  }
  return ''
}

export function systemModeLabel(mode: CustomerMode): string {
  return mode === 'large' ? '大客户' : '中小客户'
}

/**
 * 从站点实时字典中解析「货不对板筛查」固定筛选条件对应的内部 ID，避免硬编码站点差异 ID。
 */
export function resolveMismatchFilterIds(
  basic: BasicDataSnapshot,
  fileType?: FileTypeTreeSnapshot | null
): MismatchFilterResolution {
  const caseTypeOpt =
    basic.dictionaries.caseType?.options.find(opt => opt.metadata?.code === 'P') ??
    basic.dictionaries.caseType?.options.find(opt => opt.label === '专利')
  const caseTypeId = caseTypeOpt?.value ?? ''
  const caseTypeName = caseTypeOpt?.label ?? ''

  const countryOpt =
    basic.dictionaries.country?.options.find(opt => opt.value === 'CN' || opt.metadata?.countryCode === 'CN') ??
    basic.dictionaries.country?.options.find(opt => opt.label === '中国')
  const customerCountry = countryOpt?.value ?? ''
  const customerCountryName = countryOpt?.label ?? ''

  const procOpt =
    basic.dictionaries.ctrlProc?.options.find(
      opt => opt.label === '新申请' && (!caseTypeId || opt.metadata?.caseTypeId === caseTypeId)
    ) ??
    basic.dictionaries.ctrlProc?.options.find(opt => opt.label === '新申请')
  const ctrlProcId = procOpt?.value ?? ''
  const ctrlProcName = procOpt?.label ?? ''

  const statusOpt =
    basic.dictionaries.procStatus?.options.find(opt => opt.metadata?.code === 'FS') ??
    basic.dictionaries.procStatus?.options.find(opt => opt.label === '完成')
  const procStatusId = statusOpt?.value ?? ''
  const procStatusName = statusOpt?.label ?? ''

  const nodes = fileType?.nodes ?? []
  const fileTypeNode =
    nodes.find(node => node.name === '新申请文档') ??
    nodes.find(node => /^新申请文档(?:\(|$)/.test(node.name) && !/XML/i.test(node.name))
  const filetypeId = fileTypeNode?.id ?? ''
  const filetypeName = fileTypeNode?.name ?? ''

  const missing: string[] = []
  if (!caseTypeId) missing.push('案件类型「专利」')
  if (!customerCountry) missing.push('客户国家「中国」')
  if (!filetypeId) missing.push('文件描述「新申请文档」')
  if (!ctrlProcId) missing.push('处理事项「新申请」')
  if (!procStatusId) missing.push('处理事项状态「完成」')

  return {
    ok: missing.length === 0,
    caseTypeId,
    caseTypeName,
    customerCountry,
    customerCountryName,
    filetypeId,
    filetypeName,
    ctrlProcId,
    ctrlProcName,
    procStatusId,
    procStatusName,
    missing
  }
}

export function evaluateMismatchRow(
  file: PatentFile,
  systemMode: CustomerMode,
  systemLabelOverride?: string
): MismatchCheckRow {
  const caseVolume = (file.caseVolume ?? '').trim()
  const customerVolume = (file.customerVolume ?? '').trim()
  const fileName = (file.fileName ?? '').trim()
  const extractedWenhao = extractWenhaoFromFilename(fileName)

  let matchCustomer: MatchFlag = 'FALSE'
  let matchOur: MatchFlag = ''
  if (extractedWenhao && extractedWenhao === customerVolume) {
    matchCustomer = 'TRUE'
  } else {
    matchCustomer = 'FALSE'
    matchOur = extractedWenhao && extractedWenhao === caseVolume ? 'TRUE' : 'FALSE'
  }

  return {
    systemMode,
    systemLabel: systemLabelOverride ?? systemModeLabel(systemMode),
    fileId: file.fileId,
    caseVolume,
    customerVolume,
    fileName,
    extractedWenhao,
    matchCustomer,
    matchOur,
    isMismatch: matchCustomer === 'FALSE' && matchOur === 'FALSE',
    caseStatus: (file.caseStatus ?? '').trim(),
    uploadTime: (file.uploadTime ?? '').trim(),
    applicationType: (file.applicationType ?? '').trim(),
    customerName: (file.customerName ?? '').trim()
  }
}

export function summarizeMismatchRows(rows: readonly MismatchCheckRow[]): MismatchSummary {
  let customerMatched = 0
  let ourMatched = 0
  let mismatchCount = 0
  let emptyExtractedCount = 0
  for (const row of rows) {
    if (row.matchCustomer === 'TRUE') customerMatched += 1
    else if (row.matchOur === 'TRUE') ourMatched += 1
    if (row.isMismatch) mismatchCount += 1
    if (!row.extractedWenhao) emptyExtractedCount += 1
  }
  return {
    total: rows.length,
    customerMatched,
    ourMatched,
    mismatchCount,
    emptyExtractedCount
  }
}

export type MismatchExportFilenameParams =
  | { mode: 'online'; startDate: string; endDate: string }
  | { mode: 'offline'; sourceFileName?: string; dateStamp?: string }

function todayDateStamp(): string {
  const now = new Date()
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function sanitizeExportBaseName(fileName: string): string {
  const withoutExt = fileName.replace(/\.xlsx?$/i, '')
  const cleaned = withoutExt.replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim()
  return cleaned.slice(0, 48).replace(/^[._ ]+|[._ ]+$/g, '')
}

export function buildMismatchExportFilename(params: MismatchExportFilenameParams): string {
  if (params.mode === 'online') {
    return `货不对板排查清单_${params.startDate}_${params.endDate}.xlsx`
  }
  const stamp = params.dateStamp || todayDateStamp()
  const safeBase = params.sourceFileName ? sanitizeExportBaseName(params.sourceFileName) : ''
  return safeBase
    ? `货不对板排查清单_离线_${safeBase}_${stamp}.xlsx`
    : `货不对板排查清单_离线_${stamp}.xlsx`
}

export function buildMismatchWorkbookSheets(
  rows: readonly MismatchCheckRow[],
  includeSystemColumn: boolean
): XlsxSheetSpec[] {
  const headers = includeSystemColumn
    ? ['系统', '我方文号', '客户文号', '附件名称', '提取文号', '比对客户文号', '比对我方文号', '案件状态', '上传时间', '申请类型', '客户名称']
    : ['我方文号', '客户文号', '附件名称', '提取文号', '比对客户文号', '比对我方文号', '案件状态', '上传时间', '申请类型', '客户名称']

  const toCells = (row: MismatchCheckRow): string[] => {
    const base = [
      row.caseVolume,
      row.customerVolume,
      row.fileName,
      row.extractedWenhao,
      row.matchCustomer,
      row.matchOur,
      row.caseStatus,
      row.uploadTime,
      row.applicationType,
      row.customerName
    ]
    return includeSystemColumn ? [row.systemLabel, ...base] : base
  }

  const offset = includeSystemColumn ? 1 : 0
  const fileNameCol = 2 + offset
  const extractedCol = 3 + offset
  const matchCustomerCol = 4 + offset
  const matchOurCol = 5 + offset
  const columnWidths: Record<number, number> = {
    [fileNameCol]: 42,
    [extractedCol]: 24,
    [matchCustomerCol]: 14,
    [matchOurCol]: 14
  }
  if (includeSystemColumn) {
    columnWidths[0] = 12
  }

  const sharedLayout = {
    freezeHeader: true,
    styledHeader: true,
    autoFilter: true,
    headerRowHeight: 25,
    dataRowHeight: 18,
    wrapColumns: [fileNameCol],
    columnWidths
  }

  const mismatchRows = rows.filter(row => row.isMismatch)
  const allHighlightRows: number[] = []
  rows.forEach((row, index) => {
    if (row.isMismatch) allHighlightRows.push(index + 1)
  })

  return [
    {
      name: '货不对板排查清单',
      ...sharedLayout,
      rows: [headers, ...mismatchRows.map(toCells)]
    },
    {
      name: '全部筛查结果',
      ...sharedLayout,
      ...(allHighlightRows.length > 0 ? { highlightRows: allHighlightRows } : {}),
      rows: [headers, ...rows.map(toCells)]
    }
  ]
}

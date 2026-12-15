import type { PatentFile } from '../api/file-search-types'
import type { XlsxSheetSpec } from '../customer/xlsx-table'
import { systemScope } from '../recovery/wal-ledger'
import { isRecord } from '../shared/guards'
import type { TclParseType, TclUploadReceipt } from '../shared/tcl-transfer-channel'

export interface TclFileRecord {
  fileId: string
  fileNo: string
  fileName: string
  fileDescription: string
  caseVolume: string
  customerVolume: string
  applicationNo: string
  caseName: string
  uploadTime: string
}

export type TclFileClass = '.zip' | 'cpc'

export const TCL_FILE_CLASS_OPTIONS: ReadonlyArray<{ value: TclFileClass; label: string }> = [
  { value: '.zip', label: '官方来文zip（原始 CPC 包 · 推荐）' },
  { value: 'cpc', label: '官方来文(CPC文件)（拆解 PDF）' },
]

export function recommendedParseTypeForFileClass(fileClass: TclFileClass): TclParseType {
  return fileClass === '.zip' ? 'cpc' : 'ocr'
}

export const TCL_DEFAULT_QUERY = {
  customerName: 'TCL实业',
  flowDirection: 'II,OI',
  fileClass: '.zip' as TclFileClass,
  fileStatus: 'UN',
  updateStart: '2025-09-22',
  defaultTemplateKeyword: '中石油官文',
  defaultParseType: 'cpc' as TclParseType,
} as const

export const TCL_PARSE_TYPE_OPTIONS: ReadonlyArray<{ value: TclParseType; label: string }> = [
  { value: 'ocr', label: 'OCR 识别解析' },
  { value: 'cpc', label: 'CPC 智能解析' },
  { value: 'case_number', label: '按案号命名解析' },
  { value: 'apply_number', label: '按申请号命名解析' },
]

export function patentFileToTclRecord(file: PatentFile): TclFileRecord {
  return {
    fileId: (file.fileId ?? '').trim(),
    fileNo: (file.fileNo ?? '').trim(),
    fileName: (file.fileName ?? '').trim(),
    fileDescription: (file.fileDescription ?? '').trim(),
    caseVolume: (file.caseVolume ?? '').trim(),
    customerVolume: (file.customerVolume ?? '').trim(),
    applicationNo: (file.applicationNo ?? '').trim(),
    caseName: (file.caseName ?? '').trim(),
    uploadTime: (file.uploadTime ?? '').trim(),
  }
}

export function buildTclArchiveName(templateName = '', now: Date = new Date()): string {
  const pad = (v: number) => String(v).padStart(2, '0')
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  const base = templateName
    .trim()
    .replace(/\.zip$/i, '')
    .split('')
    .map(char => (/[<>:"/\\|?*]/.test(char) || char.charCodeAt(0) < 0x20 ? '_' : char))
    .join('')
    .replace(/^[. ]+|[. ]+$/g, '')
    .slice(0, 60)
  return `${base || 'TCL实业_CPC官文'}_${stamp}.zip`
}

export function buildTclExportSheets(
  rows: readonly TclFileRecord[],
  receiptsByFileId: Readonly<Record<string, TclUploadReceipt>> = {}
): XlsxSheetSpec[] {
  const header = ['我方文号', '客户文号', '申请号', '案件名称', '文件描述', '原文件名', '上传时间', '上传状态', '压缩包名称', '备注/错误']
  const statusText = (r?: TclUploadReceipt) => {
    if (!r) return '待上传'
    if (r.status === 'uploaded') return '已上传 IPMS'
    if (r.status === 'pending_verification') return '待核验'
    return '失败'
  }
  const body = rows.map(row => {
    const receipt = receiptsByFileId[row.fileId]
    return [
      row.caseVolume,
      row.customerVolume,
      row.applicationNo,
      row.caseName,
      row.fileDescription,
      row.fileName,
      row.uploadTime,
      statusText(receipt),
      receipt?.archiveName ?? '',
      receipt?.error ?? receipt?.notice ?? '',
    ]
  })
  return [{ name: 'TCL官文清单', rows: [header, ...body] }]
}

export interface TclDeskSnapshot {
  version: 1
  savedAt: number
  customerName: string
  updateStart: string
  updateEnd: string
  fileClass: TclFileClass
  templateId: string
  parseType: TclParseType
  keyword: string
  files: TclFileRecord[]
  selectedFileIds: string[]
  receiptsByFileId: Record<string, TclUploadReceipt>
  statusMessage: string
}

const VALID_PARSE_TYPES = new Set<string>(['cpc', 'ocr', 'case_number', 'apply_number'])
const VALID_FILE_CLASSES = new Set<string>(['.zip', 'cpc'])

export function tclDeskScope(account: { easyOrigin: string; operatorId: string } | null): string {
  if (!account) return systemScope('local', 'tcl-ipms-transfer:anonymous')
  const op = account.operatorId.trim().toLowerCase() || 'default'
  return systemScope(account.easyOrigin, `tcl-ipms-transfer:${op}`)
}

export function parseTclDeskSnapshot(raw: unknown): TclDeskSnapshot | null {
  if (!isRecord(raw) || raw.forgotten === true || raw.version !== 1 || !Array.isArray(raw.files)) {
    return null
  }
  const files: TclFileRecord[] = []
  for (const item of raw.files) {
    if (!isRecord(item) || typeof item.fileId !== 'string' || typeof item.fileName !== 'string') continue
    files.push({
      fileId: item.fileId,
      fileNo: typeof item.fileNo === 'string' ? item.fileNo : '',
      fileName: item.fileName,
      fileDescription: typeof item.fileDescription === 'string' ? item.fileDescription : '',
      caseVolume: typeof item.caseVolume === 'string' ? item.caseVolume : '',
      customerVolume: typeof item.customerVolume === 'string' ? item.customerVolume : '',
      applicationNo: typeof item.applicationNo === 'string' ? item.applicationNo : '',
      caseName: typeof item.caseName === 'string' ? item.caseName : '',
      uploadTime: typeof item.uploadTime === 'string' ? item.uploadTime : '',
    })
  }
  const selectedFileIds = Array.isArray(raw.selectedFileIds)
    ? raw.selectedFileIds.filter((v): v is string => typeof v === 'string')
    : []
  const receiptsByFileId: Record<string, TclUploadReceipt> = {}
  if (isRecord(raw.receiptsByFileId)) {
    for (const [k, v] of Object.entries(raw.receiptsByFileId)) {
      if (isRecord(v) && typeof v.status === 'string') {
        receiptsByFileId[k] = v as unknown as TclUploadReceipt
      }
    }
  }
  const parseType: TclParseType =
    typeof raw.parseType === 'string' && VALID_PARSE_TYPES.has(raw.parseType)
      ? (raw.parseType as TclParseType)
      : TCL_DEFAULT_QUERY.defaultParseType
  const fileClass: TclFileClass =
    typeof raw.fileClass === 'string' && VALID_FILE_CLASSES.has(raw.fileClass)
      ? (raw.fileClass as TclFileClass)
      : TCL_DEFAULT_QUERY.fileClass
  return {
    version: 1,
    savedAt: typeof raw.savedAt === 'number' ? raw.savedAt : 0,
    customerName: typeof raw.customerName === 'string' ? raw.customerName : TCL_DEFAULT_QUERY.customerName,
    updateStart: typeof raw.updateStart === 'string' ? raw.updateStart : TCL_DEFAULT_QUERY.updateStart,
    updateEnd: typeof raw.updateEnd === 'string' ? raw.updateEnd : '',
    fileClass,
    templateId: typeof raw.templateId === 'string' ? raw.templateId : '',
    parseType,
    keyword: typeof raw.keyword === 'string' ? raw.keyword : '',
    files,
    selectedFileIds,
    receiptsByFileId,
    statusMessage: typeof raw.statusMessage === 'string' ? raw.statusMessage : '',
  }
}

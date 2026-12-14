import type { XlsxSheetSpec } from '../customer/xlsx-table'
import { MIDEA_OA_BUILTIN_TEMPLATE } from '../query/file-builtin-templates'
import type { MideaCaseSubmitReceipt, MideaEasyFileRef, MideaZtreeTypeLabel } from '../shared/midea-oa-channel'

export const MIDEA_RECEIPT_DESCRIPTIONS = new Set([
  '电子申请回执',
  '复审、无效宣告程序中电子文件提交回执',
])

export const MIDEA_ALLOWED_CTRL_PROCS = [
  '请求复审',
  '处理审查意见',
  '复审意见陈述',
  '电话补正',
] as const

export const MIDEA_ALLOWED_CTRL_PROC_SET = new Set<string>(MIDEA_ALLOWED_CTRL_PROCS)

export const MIDEA_FALLBACK_CTRL_PROC_IDS = [
  '533e5719-d804-4985-8c03-65497e5ce3dd',
  '8b96378e-05a0-4a8d-b3d1-39af92fddaf5',
  '96B9ED56-AB51-4B45-A20E-7CF11A8C1484',
  'be3d524a-fbd9-46a1-9310-4ff4fdbf9c11',
] as const

const { i_ctrl_proc: _mideaCtrlProcIds, ...MIDEA_TEMPLATE_SEARCH_FIELDS } = MIDEA_OA_BUILTIN_TEMPLATE.fields

/**
 * Built-in EASY FileSearch template derived from `MIDEA_OA_BUILTIN_TEMPLATE`.
 * - `resolvedFields` omits `i_ctrl_proc` (applied client-side on `ctrlProc` to avoid
 *   the 71s SQL JOIN bottleneck) and strictly excludes download-naming controls
 *   (`filetemp` / `selfilename*` / `txtfilename*`), which live under `downloadNaming`.
 */
export const MIDEA_EASY_QUERY_TEMPLATE = {
  id: MIDEA_OA_BUILTIN_TEMPLATE.id,
  title: MIDEA_OA_BUILTIN_TEMPLATE.name,
  resolvedFields: MIDEA_TEMPLATE_SEARCH_FIELDS,
  ctrlProcs: MIDEA_ALLOWED_CTRL_PROCS,
  downloadNaming: MIDEA_OA_BUILTIN_TEMPLATE.downloadNaming,
} as const

export function normalizeMideaCtrlProcName(value: unknown): string {
  return cellText(value)
    .replace(/[（(][^）)]*[）)]\s*$/, '')
    .trim()
}

export function isAllowedMideaCtrlProc(value: unknown): boolean {
  const normalized = normalizeMideaCtrlProcName(value)
  return normalized.length > 0 && MIDEA_ALLOWED_CTRL_PROC_SET.has(normalized)
}

export function resolveAllowedMideaCtrlProcIds(
  options?: ReadonlyArray<{ value: string; label: string }>
): string[] {
  if (!options || options.length === 0) return [...MIDEA_FALLBACK_CTRL_PROC_IDS]
  const ids: string[] = []
  const seen = new Set<string>()
  for (const opt of options) {
    if (!isAllowedMideaCtrlProc(opt.label)) continue
    const id = typeof opt.value === 'string' ? opt.value.trim() : ''
    if (!id || seen.has(id)) continue
    seen.add(id)
    ids.push(id)
  }
  return ids.length > 0 ? ids : [...MIDEA_FALLBACK_CTRL_PROC_IDS]
}

export interface MideaPendingCase {
  id: string
  caseNumber: string
  officialPostDate: string
  fileDescription: string
  appNo: string
  fileName: string
  fileId: string
  source: 'easy' | 'excel'
  taskIdentity?: { pendingTaskId: string; workflowInstanceId: string; taskId: string }
  workClass?: string
  easyAttachments?: MideaEasyFileRef[]
}

export interface MideaCaseMatchContext {
  caseNumber?: string
  appNo?: string
  workClass?: string
  processStartDate?: string
  submitNodeStartDate?: string
  pendingTaskId?: string
  workflowInstanceId?: string
  taskId?: string
}

export interface EasyFileSearchRowLike {
  fileId?: string
  fileNo?: string
  fileName?: string
  fileDescription?: string
  fileType?: string
  ctrlProc?: string
  customerVolume?: string
  applicationNo?: string
  officialPostDate?: string
  uploadTime?: string
}

export interface MideaLocalFileRef {
  name: string
  relativePath: string
}

function cellText(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' || typeof value === 'boolean') return String(value).trim()
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const y = value.getFullYear()
    const m = String(value.getMonth() + 1).padStart(2, '0')
    const d = String(value.getDate()).padStart(2, '0')
    return `${y}-${m}-${d}`
  }
  return ''
}

export function normalizeMideaDate(value: unknown): string {
  const raw = cellText(value)
  if (!raw) return ''
  const m = /(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(raw)
  if (!m) return raw
  return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`
}

/**
 * Extract Midea management IDs from `Data_export-shijihengcheng*.xlsx` rows,
 * scanning the first 3 rows for column `管理编号` and filtering out `-WO` foreign IDs.
 */
export function parseMideaManagementIdsFromRows(rows: readonly (readonly unknown[])[]): {
  valid: string[]
  skippedWo: string[]
} {
  let headerIdx = -1
  let colIdx = -1
  const limit = Math.min(3, rows.length)
  for (let r = 0; r < limit; r += 1) {
    const row = rows[r]
    const idx = row.findIndex(cell => cellText(cell) === '管理编号')
    if (idx >= 0) {
      headerIdx = r
      colIdx = idx
      break
    }
  }
  if (headerIdx < 0 || colIdx < 0) {
    return { valid: [], skippedWo: [] }
  }

  const valid: string[] = []
  const skippedWo: string[] = []
  const seen = new Set<string>()

  for (let r = headerIdx + 1; r < rows.length; r += 1) {
    const val = cellText(rows[r]?.[colIdx])
    if (!val || val.toLowerCase() === 'nan') continue
    if (val.includes('-WO')) {
      if (!skippedWo.includes(val)) skippedWo.push(val)
      continue
    }
    if (!seen.has(val)) {
      seen.add(val)
      valid.push(val)
    }
  }
  return { valid, skippedWo }
}

/**
 * Parse EASY exported `文件清单*.xlsx` rows by auto-detecting the header row
 * within the first 5 rows (`文件描述`, `客户文号`, `官方发文日`, optional `申请号`)
 * and keeping only official submission receipts.
 */
export function parseEasyFileListRows(rows: readonly (readonly unknown[])[]): MideaPendingCase[] {
  const required = ['文件描述', '客户文号', '官方发文日']
  let headerIdx = -1
  const colIndex: Record<string, number> = {}

  const limit = Math.min(5, rows.length)
  for (let r = 0; r < limit; r += 1) {
    const row = rows[r].map(cellText)
    if (required.every(col => row.includes(col))) {
      headerIdx = r
      row.forEach((name, idx) => {
        if (name && colIndex[name] === undefined) colIndex[name] = idx
      })
      break
    }
  }
  if (headerIdx < 0) return []

  const descIdx = colIndex['文件描述']
  const caseIdx = colIndex['客户文号']
  const dateIdx = colIndex['官方发文日']
  const appNoIdx = colIndex['申请号'] ?? -1
  const fileNameIdx = colIndex['文件名称'] ?? colIndex['文件名'] ?? -1
  const ctrlProcIdx = colIndex['处理事项'] ?? -1

  const cases: MideaPendingCase[] = []
  for (let r = headerIdx + 1; r < rows.length; r += 1) {
    const row = rows[r]
    const desc = cellText(row?.[descIdx])
    if (!MIDEA_RECEIPT_DESCRIPTIONS.has(desc)) continue
    if (ctrlProcIdx >= 0 && !isAllowedMideaCtrlProc(cellText(row?.[ctrlProcIdx]))) continue
    const caseNumber = cellText(row?.[caseIdx])
    const officialPostDate = normalizeMideaDate(row?.[dateIdx])
    if (!caseNumber || !officialPostDate) continue
    const appNo = appNoIdx >= 0 ? cellText(row?.[appNoIdx]) : ''
    const fileName = fileNameIdx >= 0 ? cellText(row?.[fileNameIdx]) : ''
    cases.push({
      id: `${caseNumber}-${r}`,
      caseNumber,
      officialPostDate,
      fileDescription: desc,
      appNo,
      fileName,
      fileId: '',
      source: 'excel',
    })
  }
  return cases
}

export function resolveMideaFileTypeLabel(fileName: string): MideaZtreeTypeLabel {
  if (fileName.toLowerCase().includes('回执')) {
    return '官方回执（Official Receipt）'
  }
  return '意见陈述书（OA Response/Argument）'
}

export function isCompanionOaResponseFile(fileDescription: string, fileName: string): boolean {
  const combined = `${fileDescription} ${fileName}`.trim()
  if (!combined) return false
  if (MIDEA_RECEIPT_DESCRIPTIONS.has(fileDescription.trim())) return false
  if (/(通知书|回执|收据|发票|缴费|账单|凭证)/.test(combined)) return false
  return /(意见陈述|补正|答复|修改|复审|陈述书|递交文件合并档|复审请求理由)/.test(combined)
}

function sanitizeFilePart(value: string): string {
  return value.replace(/[\\/:*?"<>|]/g, '_').trim()
}

function splitFileExtension(fileName: string): { stem: string; ext: string } {
  const trimmed = fileName.trim()
  const idx = trimmed.lastIndexOf('.')
  if (idx <= 0 || idx === trimmed.length - 1) return { stem: trimmed, ext: '' }
  return { stem: trimmed.slice(0, idx), ext: trimmed.slice(idx) }
}

/**
 * Format an attachment filename according to `MIDEA_EASY_QUERY_TEMPLATE.downloadNaming`
 * (`app_no` + `-` + `file_desc`), preserving the original file extension.
 */
export function formatMideaAttachmentFileName(input: {
  appNo?: string
  fileDescription?: string
  originalFileName: string
}): string {
  const { ext } = splitFileExtension(input.originalFileName)
  const appNo = sanitizeFilePart(cellText(input.appNo))
  const desc = sanitizeFilePart(cellText(input.fileDescription))
  if (appNo && desc) return `${appNo}-${desc}${ext}`
  if (appNo || desc) return `${appNo || desc}${ext}`
  return sanitizeFilePart(input.originalFileName) || `attachment${ext}`
}

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/

export function normalizeAppNo(value: unknown): string {
  return cellText(value).toUpperCase().replace(/[\s.]+/g, '')
}

export function shiftIsoDate(isoDate: string, days: number): string {
  const m = ISO_DATE_RE.exec(isoDate)
  if (!m) return ''
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days))
  if (Number.isNaN(dt.getTime())) return ''
  const y = dt.getUTCFullYear()
  const mo = String(dt.getUTCMonth() + 1).padStart(2, '0')
  const d = String(dt.getUTCDate()).padStart(2, '0')
  return `${y}-${mo}-${d}`
}

const CN_ROUND_MAP: Record<string, number> = {
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
}

export function extractOaRound(text: string): number | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  const oaMatch = /\bOA\s*[-_]?(\d+)\b/i.exec(trimmed)
  if (oaMatch) return Number(oaMatch[1])
  const ordMatch = /\b(\d+)(?:st|nd|rd|th)\s*OA\b/i.exec(trimmed)
  if (ordMatch) return Number(ordMatch[1])
  const cnMatch = /(?:第([一二三四五六\d]+)次审查|([一二三四五六])通)/.exec(trimmed)
  if (cnMatch) {
    const raw = cnMatch[1] || cnMatch[2]
    if (raw in CN_ROUND_MAP) return CN_ROUND_MAP[raw]
    const n = Number(raw)
    return Number.isFinite(n) && n > 0 ? n : null
  }
  return null
}

export function resolveMinReceiptDate(context?: MideaCaseMatchContext): string {
  const cdate = normalizeMideaDate(context?.processStartDate)
  const sdate = normalizeMideaDate(context?.submitNodeStartDate)
  const validC = ISO_DATE_RE.test(cdate) ? cdate : ''
  const validS = ISO_DATE_RE.test(sdate) ? shiftIsoDate(sdate, -2) : ''
  if (validC && validS) return validC > validS ? validC : validS
  return validC || validS || ''
}

function rowMatchesCaseIdentity(
  row: EasyFileSearchRowLike,
  expectedCase: string,
  expectedAppNo: string
): boolean {
  const rowCase = String(row.customerVolume ?? '').trim().toUpperCase()
  if (rowCase && expectedCase && rowCase !== expectedCase) return false
  const rowAppNo = normalizeAppNo(row.applicationNo)
  if (expectedAppNo && rowAppNo && rowAppNo !== expectedAppNo) return false
  return true
}

/**
 * Pair EASY receipt rows with their own downloadable file ref plus any companion
 * OA response/argument files (`意见陈述书` / `补正` / `答复`...) in the same case,
 * isolated to the current IPMS round and exact case/application identity.
 */
export function pairEasyReceiptsWithAttachments(
  rows: readonly EasyFileSearchRowLike[],
  fallbackCaseNumber: string,
  defaultDate: string,
  context?: MideaCaseMatchContext,
  options?: { requireAllowedCtrlProc?: boolean; useTemplateNaming?: boolean }
): MideaPendingCase[] {
  const expectedCase = (context?.caseNumber || fallbackCaseNumber).trim().toUpperCase()
  const expectedAppNo = normalizeAppNo(context?.appNo)
  const minReceiptDate = resolveMinReceiptDate(context)
  const expectedRound = extractOaRound(context?.workClass ?? '')
  const workClass = context?.workClass?.trim() || ''

  const cases: MideaPendingCase[] = []
  for (const row of rows) {
    const desc = String(row.fileDescription ?? row.fileType ?? '').trim()
    if (!MIDEA_RECEIPT_DESCRIPTIONS.has(desc)) continue
    if (options?.requireAllowedCtrlProc) {
      if (!isAllowedMideaCtrlProc(row.ctrlProc)) continue
    } else if (row.ctrlProc !== undefined && !isAllowedMideaCtrlProc(row.ctrlProc)) {
      continue
    }
    if (!rowMatchesCaseIdentity(row, expectedCase, expectedAppNo)) continue

    const caseNumber = String(row.customerVolume || context?.caseNumber || fallbackCaseNumber).trim()
    const appNo = String(row.applicationNo ?? context?.appNo ?? '').trim()
    const postDate = normalizeMideaDate(row.officialPostDate) || normalizeMideaDate(row.uploadTime) || defaultDate
    if (minReceiptDate && ISO_DATE_RE.test(postDate) && postDate < minReceiptDate) continue

    const fileId = String(row.fileId ?? '').trim()
    const fileNo = String(row.fileNo ?? '').trim()
    const fileName = String(row.fileName ?? '').trim() || `${caseNumber}_回执.pdf`

    const attachments: MideaEasyFileRef[] = []
    const seenFileKeys = new Set<string>()
    const usedFileNames = new Map<string, number>()
    const allocateName = (rawName: string, itemDesc: string): string => {
      const baseName = options?.useTemplateNaming
        ? formatMideaAttachmentFileName({ appNo, fileDescription: itemDesc, originalFileName: rawName })
        : rawName
      const key = baseName.toLowerCase()
      const count = (usedFileNames.get(key) ?? 0) + 1
      usedFileNames.set(key, count)
      if (count === 1) return baseName
      const { stem, ext } = splitFileExtension(baseName)
      return `${stem}-${count}${ext}`
    }
    const addAttachment = (ref: MideaEasyFileRef) => {
      const key = ref.fileNo || ref.fileId || ref.fileName
      if (!key || !ref.fileNo || seenFileKeys.has(key)) return
      seenFileKeys.add(key)
      attachments.push({
        ...ref,
        fileName: allocateName(ref.fileName, ref.fileDescription),
      })
    }

    if (fileNo) {
      addAttachment({
        fileId,
        fileNo,
        fileName,
        fileDescription: desc,
        targetTypeLabel: '官方回执（Official Receipt）',
      })
    }

    const receiptAppNo = normalizeAppNo(appNo) || expectedAppNo
    const postWindowStart = ISO_DATE_RE.test(postDate) ? shiftIsoDate(postDate, -3) : ''
    const postWindowEnd = ISO_DATE_RE.test(postDate) ? shiftIsoDate(postDate, 1) : ''

    for (const candidate of rows) {
      if (!rowMatchesCaseIdentity(candidate, expectedCase, receiptAppNo)) continue
      const candDesc = String(candidate.fileDescription ?? candidate.fileType ?? '').trim()
      const candName = String(candidate.fileName ?? '').trim()
      const candNo = String(candidate.fileNo ?? '').trim()
      if (!candNo || !isCompanionOaResponseFile(candDesc, candName)) continue

      const candDate = normalizeMideaDate(candidate.uploadTime) || normalizeMideaDate(candidate.officialPostDate)
      if (ISO_DATE_RE.test(candDate)) {
        if (postWindowStart && candDate < postWindowStart) continue
        if (postWindowEnd && candDate > postWindowEnd) continue
        if (minReceiptDate && candDate < minReceiptDate) continue
      }

      if (expectedRound !== null) {
        const candRound = extractOaRound(`${candDesc} ${candName}`)
        if (candRound !== null && candRound !== expectedRound) continue
      }

      addAttachment({
        fileId: String(candidate.fileId ?? '').trim(),
        fileNo: candNo,
        fileName: candName || `${caseNumber}_意见陈述书.pdf`,
        fileDescription: candDesc,
        targetTypeLabel: '意见陈述书（OA Response/Argument）',
      })
    }

    cases.push({
      id: `${caseNumber}-${fileId || cases.length}`,
      caseNumber,
      officialPostDate: postDate,
      fileDescription: desc,
      appNo,
      fileName,
      fileId,
      source: 'easy',
      ...(context?.pendingTaskId && context.workflowInstanceId && context.taskId
        ? { taskIdentity: { pendingTaskId: context.pendingTaskId, workflowInstanceId: context.workflowInstanceId, taskId: context.taskId } }
        : {}),
      ...(workClass ? { workClass } : {}),
      easyAttachments: attachments,
    })
  }
  return cases.sort((a, b) => b.officialPostDate.localeCompare(a.officialPostDate))
}

export function matchLocalFilesForCase<T extends MideaLocalFileRef>(
  appNo: string,
  files: readonly T[]
): Array<{ file: T; targetTypeLabel: MideaZtreeTypeLabel }> {
  const key = appNo.trim()
  if (!key) return []
  return files
    .filter(f => f.name.includes(key) || f.relativePath.includes(key))
    .map(file => ({
      file,
      targetTypeLabel: resolveMideaFileTypeLabel(file.name),
    }))
}

export function buildMideaFeedbackWorkbookSheets(
  cases: readonly MideaPendingCase[],
  receipts: Readonly<Record<string, MideaCaseSubmitReceipt>>
): XlsxSheetSpec[] {
  const headers = ['客户文号', '官方发文日', '申请号', '文件描述', '来源', '提交状态', '完成时间', '说明']
  const rows = cases.map(item => {
    const rec = receipts[item.id]
    const statusText = rec
      ? rec.status === 'submitted'
        ? '提交成功'
        : rec.status === 'already_submitted'
          ? '已提交（WAL防重）'
          : '失败'
      : '待提交'
    return [
      item.caseNumber,
      item.officialPostDate,
      rec?.appNo || item.appNo,
      item.fileDescription,
      item.source === 'easy' ? 'EASY实时检索' : '文件清单Excel',
      statusText,
      rec?.finishedAt ?? '',
      rec?.error ?? '',
    ]
  })
  return [
    {
      name: '美的OA递交反馈清单',
      freezeHeader: true,
      rows: [headers, ...rows],
    },
  ]
}

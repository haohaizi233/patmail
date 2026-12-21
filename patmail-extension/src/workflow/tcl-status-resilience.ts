import type {
  TclIpmsArchiveStatus,
  TclIpmsBatchDocItem,
  TclIpmsBatchVerification,
} from '../shared/tcl-transfer-channel'

export const TCL_EASY_ENDPOINTS = {
  listTemplates: '/AjaxServers/BaseInfo.ashx',
  getFileName: '/AjaxServers/CaseInfo.ashx',
  packDownload: '/AjaxServers/BaseInfo.ashx',
  fileHandler: '/AjaxServers/FileHandler.ashx',
} as const

export const TCL_IPMS_ENDPOINTS = {
  userInfo: '/innoe-webapi/model/user_info/do/my?flat=1',
  batchPreSign: '/innoe-webapi/upload/patent_archive/do/batchPreSign',
  archiveUploadPreSign: '/innoe-webapi/archive/patent_archive/do/uploadPreSign',
  uploadResult: '/innoe-webapi/archive/patent_archive/upload-result',
  documents: '/innoe-webapi/archive/patent_archive/documents',
} as const

/**
 * Extracts `pre_sign_files` across IPMS response envelope variants.
 * Live TCL IPMS returns `data.record.pre_sign_files`.
 */
export function extractTclPreSignFiles(json: unknown): Array<Record<string, unknown>> {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return []
  const root = json as Record<string, unknown>
  const data = root.data && typeof root.data === 'object' && !Array.isArray(root.data)
    ? (root.data as Record<string, unknown>)
    : null
  const dataRecord = data?.record && typeof data.record === 'object' && !Array.isArray(data.record)
    ? (data.record as Record<string, unknown>)
    : null
  const rootRecord = root.record && typeof root.record === 'object' && !Array.isArray(root.record)
    ? (root.record as Record<string, unknown>)
    : null
  const candidates = [
    dataRecord?.pre_sign_files,
    rootRecord?.pre_sign_files,
    data?.pre_sign_files,
    root.pre_sign_files,
  ]
  for (const list of candidates) {
    if (Array.isArray(list)) {
      return list.filter((it): it is Record<string, unknown> => Boolean(it && typeof it === 'object' && !Array.isArray(it)))
    }
  }
  return []
}

export const TCL_RETRY_DELAYS_MS = [500, 1000, 2000, 3500] as const

const TCL_TRANSIENT_RE =
  /系统繁忙|稍后重试|请稍候|请求超时|超时|HTTP\s*(?:408|429|5\d\d)|Failed to fetch|NetworkError|timeout|aborted|busy/i

export interface TclUploadResultSnapshot {
  status: string
  resultCount: number
}

export function isTclBusyOrTransient(message: string, httpStatus?: number): boolean {
  if (typeof httpStatus === 'number' && (httpStatus === 408 || httpStatus === 429 || httpStatus >= 500)) {
    return true
  }
  return TCL_TRANSIENT_RE.test(message)
}

/**
 * Verifies ZIP magic header bytes: PK\x03\x04 (local file) or PK\x05\x06 (empty archive).
 * Prevents forwarding HTML login redirects or error pages to IPMS.
 */
export function isTclZipMagic(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05)
}

export interface TclZipContentSummary {
  entryCount: number
  pdfCount: number
  xmlCount: number
  nestedZipCount: number
  isPurePdfZip: boolean
}

const EMPTY_ZIP_SUMMARY: TclZipContentSummary = {
  entryCount: 0,
  pdfCount: 0,
  xmlCount: 0,
  nestedZipCount: 0,
  isPurePdfZip: false,
}

/**
 * Inspects a ZIP archive's Central Directory to detect pure-PDF bundles
 * (no CPC XML metadata and no nested .zip/.rar archives).
 * Safely returns an empty summary for truncated or non-ZIP stub buffers.
 */
export function inspectTclZipContent(bytes: Uint8Array): TclZipContentSummary {
  if (bytes.byteLength < 22) return { ...EMPTY_ZIP_SUMMARY }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const minEocdOffset = Math.max(0, bytes.byteLength - 65557)
  let eocdOffset = -1
  for (let i = bytes.byteLength - 22; i >= minEocdOffset; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset < 0) return { ...EMPTY_ZIP_SUMMARY }

  const totalEntries = view.getUint16(eocdOffset + 10, true)
  const cdOffset = view.getUint32(eocdOffset + 16, true)
  if (totalEntries === 0 || cdOffset >= bytes.byteLength) return { ...EMPTY_ZIP_SUMMARY }

  const decoder = new TextDecoder('utf-8')
  let offset = cdOffset
  let entryCount = 0
  let pdfCount = 0
  let xmlCount = 0
  let nestedZipCount = 0

  for (let i = 0; i < totalEntries; i += 1) {
    if (offset + 46 > bytes.byteLength) return { ...EMPTY_ZIP_SUMMARY }
    if (view.getUint32(offset, true) !== 0x02014b50) return { ...EMPTY_ZIP_SUMMARY }

    const fileNameLen = view.getUint16(offset + 28, true)
    const extraLen = view.getUint16(offset + 30, true)
    const commentLen = view.getUint16(offset + 32, true)
    const nameStart = offset + 46
    const nameEnd = nameStart + fileNameLen
    if (nameEnd > bytes.byteLength) return { ...EMPTY_ZIP_SUMMARY }

    const name = decoder.decode(bytes.subarray(nameStart, nameEnd))
    offset = nameEnd + extraLen + commentLen
    if (offset > bytes.byteLength) return { ...EMPTY_ZIP_SUMMARY }

    if (name.endsWith('/')) continue
    entryCount += 1
    const lower = name.toLowerCase()
    if (lower.endsWith('.pdf')) pdfCount += 1
    else if (lower.endsWith('.xml')) xmlCount += 1
    else if (lower.endsWith('.zip') || lower.endsWith('.rar')) nestedZipCount += 1
  }

  return {
    entryCount,
    pdfCount,
    xmlCount,
    nestedZipCount,
    isPurePdfZip: pdfCount > 0 && xmlCount === 0 && nestedZipCount === 0,
  }
}

/**
 * Pre-validates EASY DownLoad parameters (mirrors src/api/file-download.ts:buildDownloadParams).
 * Returns a Chinese error message when invalid, or null when valid.
 */
export function validateTclDownloadInputs(fileNos: string[], fileNames: string[]): string | null {
  if (!fileNos.length || fileNos.length !== fileNames.length) {
    return '打包参数数量不匹配，已拦截打包。'
  }
  if (fileNos.some(no => !no || no.length > 40 || no.includes(';'))) {
    return '存在无效的 EASY 文件编号(file_no)，已拦截打包。'
  }
  if (fileNames.some(name => !name || name.length > 180 || name.includes(';'))) {
    return '存在无效的文件名（为空、超长或含分号），已拦截打包。'
  }
  return null
}

/**
 * Evaluates whether an ambiguous uploadPreSign response (5xx/timeout/network error)
 * can be safely recovered as uploaded using GET /archive/patent_archive/upload-result.
 */
export function classifyTclUploadRecovery(
  baseline: TclUploadResultSnapshot | null,
  current: TclUploadResultSnapshot | null
): { recovered: boolean; reason: string } {
  if (!current) return { recovered: false, reason: '' }
  const curStatus = current.status.trim().toUpperCase()
  if (curStatus === 'RUNNING' || curStatus === 'INIT') {
    return { recovered: true, reason: `回查确认 IPMS 已进入解析队列(${curStatus})` }
  }
  if (baseline) {
    const baseStatus = baseline.status.trim().toUpperCase()
    const baseRunning = baseStatus === 'RUNNING' || baseStatus === 'INIT'
    if (!baseRunning && current.resultCount > baseline.resultCount) {
      return {
        recovered: true,
        reason: `回查确认 IPMS 解析结果已新增(${baseline.resultCount}→${current.resultCount})`,
      }
    }
  }
  return { recovered: false, reason: '' }
}

export function isTclParserBusy(status?: string): boolean {
  const st = (status || '').trim().toUpperCase()
  return st === 'RUNNING' || st === 'INIT'
}

/**
 * Formats live IPMS archive verification status into a concise Chinese summary.
 */
export function formatTclIpmsArchiveSummary(archive: TclIpmsArchiveStatus): string {
  const st = (archive.status || '').trim().toUpperCase()
  if (isTclParserBusy(st)) {
    const landed = archive.matchedArchiveCount ?? archive.batch?.totalCount ?? 0
    return landed > 0
      ? `IPMS 正在解析中（${st} · 已落库 ${landed} 条）`
      : `IPMS 正在解析中（${st}）`
  }
  const uploaded = archive.uploadedTotal ?? 0
  const unmatched = archive.unmatchedCount ?? 0
  const repeated = archive.repeatedCount ?? 0
  const approve = archive.approveTotal ?? 0
  const archived = archive.archivedTotal ?? 0
  const parts = [`已上传 ${uploaded}（未匹配 ${unmatched} / 重复 ${repeated}）`, `待审核 ${approve}`, `已归档 ${archived}`]
  if (typeof archive.matchedArchiveCount === 'number' && archive.matchedArchiveCount > 0) {
    parts.push(`本批命中 ${archive.matchedArchiveCount} 条`)
  }
  return `IPMS 回传核验：${parts.join(' · ')}`
}

export function normalizeTclAppNo(raw: string): string {
  return (raw || '').replace(/[\s.-]/g, '').toUpperCase()
}

export function matchTclFileToIpmsDoc(
  file: { applicationNo: string; caseVolume: string; fileName: string },
  items: readonly TclIpmsBatchDocItem[]
): TclIpmsBatchDocItem | null {
  const splitMatchSegs = (raw: string): string[] =>
    (raw || '')
      .split('/')
      .map(s => s.trim())
      .filter(s => s && s !== '-')

  const targetAppNo = normalizeTclAppNo(file.applicationNo)
  if (targetAppNo) {
    const byAppNo = items.find(it => {
      if (normalizeTclAppNo(it.matchSn) === targetAppNo) return true
      return splitMatchSegs(it.matchSn).some(seg => normalizeTclAppNo(seg) === targetAppNo)
    })
    if (byAppNo) return byAppNo
  }
  const caseVol = (file.caseVolume || '').trim()
  if (caseVol.length >= 6) {
    const byVol = items.find(
      it =>
        splitMatchSegs(it.matchSn).some(seg => seg === caseVol) ||
        Boolean(it.parseFileName && it.parseFileName.includes(caseVol))
    )
    if (byVol) return byVol
  }
  const stem = (file.fileName || '').replace(/\.[^.]+$/, '').trim()
  if (stem.length >= 6) {
    const byStem = items.find(it => it.parseFileName && it.parseFileName.includes(stem))
    if (byStem) return byStem
  }
  return null
}

export function formatTclIpmsBatchSummary(batch: TclIpmsBatchVerification): string {
  const st = (batch.parserStatus || '').trim().toUpperCase()
  if (isTclParserBusy(st)) {
    if (batch.totalCount > 0) {
      return `本批「${batch.archiveName}」正在 IPMS 解析中（${st} · 已落库 ${batch.totalCount} 条：已上传 ${batch.uploadedCount} / 待审核 ${batch.approveCount} / 已归档 ${batch.archivedCount}）...`
    }
    return `本批「${batch.archiveName}」正在 IPMS 解析队列中（${st}）...`
  }
  if (batch.totalCount > 0) {
    const uploadPart = `已上传 ${batch.uploadedCount}${batch.unmatchedCount > 0 ? `/未匹配 ${batch.unmatchedCount}` : ''}`
    return `本批「${batch.archiveName}」IPMS 已落库 ${batch.totalCount} 条（${uploadPart} · 待审核 ${batch.approveCount} · 已归档 ${batch.archivedCount}）`
  }
  return `未在 IPMS 查到本批「${batch.archiveName}」的入库记录（0 条），若包内为纯 PDF 请改选「OCR 智能解析」后重试`
}

export function formatTclIpmsDocBadge(doc: TclIpmsBatchDocItem): { label: string; tone: 'green' | 'amber' | 'rose' } {
  if (doc.stage === 'ARCHIVED') {
    return { label: 'IPMS 已归档', tone: 'green' }
  }
  if (doc.stage === 'APPROVE') {
    return (doc.approveStatus || '').toUpperCase() === 'BACKED'
      ? { label: 'IPMS 已退回', tone: 'rose' }
      : { label: 'IPMS 待审核', tone: 'amber' }
  }
  if ((doc.matchStatus || '').toUpperCase() === 'UN_MATCHED' || Boolean(doc.errorMsg)) {
    return { label: 'IPMS 未匹配', tone: 'rose' }
  }
  if (doc.isRepeated) {
    return { label: 'IPMS 重复', tone: 'amber' }
  }
  return { label: 'IPMS 已入库', tone: 'green' }
}

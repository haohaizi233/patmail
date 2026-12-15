export const TCL_EASY_ENDPOINTS = {
  listTemplates: '/AjaxServers/BaseInfo.ashx',
  getFileName: '/AjaxServers/CaseInfo.ashx',
  packDownload: '/AjaxServers/BaseInfo.ashx',
  fileHandler: '/AjaxServers/FileHandler.ashx',
} as const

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

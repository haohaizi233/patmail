import { Uint8ArrayReader, Uint8ArrayWriter, ZipReader, type FileEntry } from '@zip.js/zip.js'
import { MessageType, type MessageBridge } from '../shared/message'
import { buildDownloadParams, readDownloadHandle } from './file-download'
import { extractPdfTextFromBytes, format360DesignBriefText } from '../workflow/qihu360-pdf-parser'

function sanitizeEasyFileName(name: string): string {
  const cleaned = name.trim().replace(/[;<>:"/\\|?*]/g, '_') || 'notice.pdf'
  return cleaned.length > 160 ? cleaned.slice(0, 160) : cleaned
}

function isPdfBytes(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46
}

function isZipBytes(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b
}

async function extractPdfFromZip(zipBytes: Uint8Array, preferredName: string): Promise<{ bytes: Uint8Array; fileName: string }> {
  const reader = new ZipReader(new Uint8ArrayReader(zipBytes))
  try {
    const entries = await reader.getEntries()
    const pdfEntries = entries.filter((e): e is FileEntry => !e.directory && /\.pdf$/i.test(e.filename))
    if (pdfEntries.length === 0) {
      throw new Error('EASY 下载压缩包内未找到 PDF 文件')
    }
    const basePref = preferredName.replace(/\.pdf$/i, '').toLowerCase()
    const chosen =
      pdfEntries.find(e => e.filename.toLowerCase().includes(basePref)) ??
      pdfEntries[0]
    const bytes = await chosen.getData(new Uint8ArrayWriter())
    const shortName = chosen.filename.split('/').pop() || preferredName
    return { bytes, fileName: shortName }
  } finally {
    await reader.close()
  }
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise(resolve => setTimeout(resolve, ms))
  if (signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'))
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(new DOMException('Aborted', 'AbortError'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function isNonRetryableEasyError(err: unknown): boolean {
  if (err instanceof DOMException && err.name === 'AbortError') return true
  const msg = err instanceof Error ? err.message : String(err)
  return /登录|会话|参数无效|缺少 EASY 文件编号|未找到 PDF/.test(msg)
}

async function downloadEasyPdfBytesOnce(
  cleanOrigin: string,
  cleanFileNo: string,
  safeName: string,
  signal?: AbortSignal
): Promise<{ bytes: Uint8Array; fileName: string }> {
  const params = buildDownloadParams([cleanFileNo], [safeName])
  if (!params) {
    throw new Error('EASY 下载参数无效')
  }

  const downRes = await fetch(`${cleanOrigin}/AjaxServers/BaseInfo.ashx`, {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'X-Requested-With': 'XMLHttpRequest',
    },
    body: params.toString(),
    signal,
  })

  if (!downRes.ok) {
    throw new Error(`EASY 打包请求失败 (HTTP ${downRes.status})`)
  }
  const downJson: unknown = await downRes.json()
  const handle = readDownloadHandle(downJson)
  if (!handle.ok) {
    throw new Error(handle.error.message)
  }

  const fileRes = await fetch(
    `${cleanOrigin}/AjaxServers/FileHandler.ashx?guid=${encodeURIComponent(handle.data.fileGuid)}`,
    { credentials: 'include', signal }
  )
  if (!fileRes.ok) {
    throw new Error(`EASY 文件流读取失败 (HTTP ${fileRes.status})`)
  }

  const buffer = await fileRes.arrayBuffer()
  const rawBytes = new Uint8Array(buffer)

  if (isPdfBytes(rawBytes)) {
    return { bytes: rawBytes, fileName: safeName.endsWith('.pdf') ? safeName : `${safeName}.pdf` }
  }
  if (isZipBytes(rawBytes)) {
    return extractPdfFromZip(rawBytes, safeName)
  }
  throw new Error('EASY 返回的不是有效的 PDF 或 ZIP 文件')
}

/**
 * Download an EASY file directly into memory (without touching browser Downloads folder)
 * and unwrap ZIP archives if EASY packs the PDF into a zip.
 * Retries transient network/HTTP errors up to 2 times with exponential backoff.
 */
export async function downloadEasyPdfBytes(
  easyOrigin: string,
  fileNo: string,
  fileName: string,
  signal?: AbortSignal
): Promise<{ bytes: Uint8Array; fileName: string }> {
  const cleanOrigin = easyOrigin.replace(/\/+$/, '')
  const cleanFileNo = fileNo.trim()
  if (!cleanFileNo) {
    throw new Error('缺少 EASY 文件编号 (file_no)，无法下载官文 PDF')
  }
  const safeName = sanitizeEasyFileName(fileName)
  const retryDelays = [600, 1500]
  let lastError: unknown

  for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError')
    }
    try {
      return await downloadEasyPdfBytesOnce(cleanOrigin, cleanFileNo, safeName, signal)
    } catch (err) {
      lastError = err
      if (attempt >= retryDelays.length || isNonRetryableEasyError(err)) {
        throw err
      }
      await sleepWithAbort(retryDelays[attempt], signal)
    }
  }
  throw lastError
}

/**
 * For design patent acceptance notices, query EASY for the same case's
 * "外观设计简要说明" file and extract its formatted text.
 */
export async function fetchDesignBriefTextFromEasy(
  bridge: MessageBridge,
  easyOrigin: string,
  customerVolume: string,
  signal?: AbortSignal
): Promise<string> {
  const mgr = customerVolume.trim()
  if (!mgr) return ''

  const res = await bridge.request(
    {
      type: MessageType.SearchFiles,
      payload: {
        query: {
          resolvedFields: {
            case_volume_customer: mgr,
            file_desc: '外观设计简要说明',
          },
          pageIndex: 1,
          pageSize: 20,
        },
        timeoutMs: 60_000,
        batch: true,
      },
    },
    signal
  )

  if (res.type !== MessageType.SearchFilesResult || !res.payload.ok) {
    return ''
  }

  const target = res.payload.data.items.find(
    item =>
      (item.fileDescription ?? '').includes('外观设计简要说明') ||
      item.fileName.includes('外观设计简要说明')
  )
  if (!target?.fileNo) {
    return ''
  }

  const pdf = await downloadEasyPdfBytes(easyOrigin, target.fileNo, target.fileName, signal)
  const rawText = await extractPdfTextFromBytes(pdf.bytes, 5)
  return format360DesignBriefText(rawText)
}

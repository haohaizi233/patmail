import { Uint8ArrayReader, Uint8ArrayWriter, ZipReader, type FileEntry } from '@zip.js/zip.js'
import { MessageType, type MessageBridge } from '../shared/message'
import { buildDownloadParams, readDownloadHandle } from './file-download'
import { extractPdfTextFromBytes, format360DesignBriefText } from '../workflow/qihu360-pdf-parser'
import type { Qihu360TransferTask } from '../workflow/qihu360-transfer'

function sanitizeEasyFileName(name: string): string {
  const cleaned = name.trim().replace(/[;<>:"/\\|?*]/g, '_') || 'notice.pdf'
  return cleaned.length > 160 ? cleaned.slice(0, 160) : cleaned
}

export function isPdfBytes(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46
}

export function isZipBytes(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b
}

function isOoxmlEntries(entries: ReadonlyArray<{ filename: string }>): boolean {
  const names = new Set(entries.map(e => e.filename.replace(/\\/g, '/').toLowerCase()))
  return (
    names.has('[content_types].xml') &&
    (names.has('word/document.xml') || names.has('xl/workbook.xml') || names.has('ppt/presentation.xml'))
  )
}

function matchesNonZipDocument(bytes: Uint8Array, fileName: string): boolean {
  const ext = fileName.split('.').pop()?.toLowerCase()
  const startsWith = (signature: readonly number[]) => signature.every((byte, index) => bytes[index] === byte)
  switch (ext) {
    case 'doc': return startsWith([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])
    case 'rtf': return startsWith([0x7b, 0x5c, 0x72, 0x74, 0x66])
    case 'tif':
    case 'tiff': return startsWith([0x49, 0x49, 0x2a, 0x00]) || startsWith([0x4d, 0x4d, 0x00, 0x2a])
    case 'jpg':
    case 'jpeg': return startsWith([0xff, 0xd8, 0xff])
    case 'png': return startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    default: return false
  }
}

function ensureDocxExtension(name: string, entries: ReadonlyArray<{ filename: string }>): string {
  if (/\.(docx|xlsx|pptx)$/i.test(name)) return name
  const names = new Set(entries.map(e => e.filename.replace(/\\/g, '/').toLowerCase()))
  const ext = names.has('word/document.xml') ? '.docx' : names.has('xl/workbook.xml') ? '.xlsx' : '.pptx'
  const stem = name.replace(/\.[^.]+$/, '') || 'notice'
  return `${stem}${ext}`
}

async function extractDocumentFromZip(zipBytes: Uint8Array, preferredName: string): Promise<{ bytes: Uint8Array; fileName: string }> {
  const reader = new ZipReader(new Uint8ArrayReader(zipBytes))
  try {
    const entries = await reader.getEntries()
    if (isOoxmlEntries(entries)) {
      return { bytes: zipBytes, fileName: ensureDocxExtension(preferredName, entries) }
    }
    const basePref = preferredName.replace(/\.[^.]+$/, '').toLowerCase()
    const pdfEntries = entries.filter((e): e is FileEntry => !e.directory && /\.pdf$/i.test(e.filename))
    const docEntries = entries.filter((e): e is FileEntry => !e.directory && /\.(docx|doc)$/i.test(e.filename))
    const chosen =
      pdfEntries.find(e => e.filename.toLowerCase().includes(basePref)) ??
      pdfEntries[0] ??
      docEntries.find(e => e.filename.toLowerCase().includes(basePref)) ??
      docEntries[0]
    if (!chosen) {
      throw new Error('EASY 下载压缩包内未找到可用官文文件 (PDF/DOC/DOCX)')
    }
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
  return /登录|会话|参数无效|缺少 EASY 文件编号|未找到可用官文文件|未找到 PDF/.test(msg)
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
    return { bytes: rawBytes, fileName: safeName.toLowerCase().endsWith('.pdf') ? safeName : `${safeName}.pdf` }
  }
  if (isZipBytes(rawBytes)) {
    return extractDocumentFromZip(rawBytes, safeName)
  }
  if (matchesNonZipDocument(rawBytes, safeName)) {
    return { bytes: rawBytes, fileName: safeName }
  }
  throw new Error('EASY 返回的不是有效的 PDF 或文档文件')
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

async function extractDocxText(docxBytes: Uint8Array): Promise<string> {
  const reader = new ZipReader(new Uint8ArrayReader(docxBytes))
  try {
    const entries = await reader.getEntries()
    const docEntry = entries.find(
      (e): e is FileEntry => !e.directory && e.filename.replace(/\\/g, '/').toLowerCase() === 'word/document.xml'
    )
    if (!docEntry) return ''
    const xmlBytes = await docEntry.getData(new Uint8ArrayWriter())
    const xml = new TextDecoder('utf-8').decode(xmlBytes)
    const paras = xml.split(/<\/w:p>/i).map(chunk => {
      const texts: string[] = []
      const re = /<w:t(?:\s+[^>]*)?>([\s\S]*?)<\/w:t>/gi
      let m: RegExpExecArray | null
      while ((m = re.exec(chunk)) !== null) {
        texts.push(m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'))
      }
      return texts.join('')
    })
    return paras.filter(Boolean).join('\n')
  } catch {
    return ''
  } finally {
    await reader.close()
  }
}

/** 旧工作台快照没有 publicationNo 时，只按同一文件 ID 回查 EASY，禁止从同案其它文件猜公布号。 */
export async function lookup360FilePublicationNo(
  bridge: MessageBridge,
  task: Pick<Qihu360TransferTask, 'fileId' | 'fileNo' | 'fileName' | 'customerVolume'>,
  signal?: AbortSignal
): Promise<string> {
  if (!task.customerVolume.trim() || !task.fileName.trim()) return ''
  const res = await bridge.request({
    type: MessageType.SearchFiles,
    payload: {
      query: {
        resolvedFields: {
          case_volume_customer: task.customerVolume,
          file_name: task.fileName,
          fileclass: 'cpc',
        },
        pageIndex: 1,
        pageSize: 20,
      },
      timeoutMs: 60_000,
      batch: true,
    },
  }, signal)
  if (res.type !== MessageType.SearchFilesResult || !res.payload.ok) return ''
  const target = res.payload.data.items.find(item =>
    item.fileId === task.fileId || (task.fileNo && item.fileNo === task.fileNo)
  )
  return target?.publicationNo?.trim() ?? ''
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

  const doc = await downloadEasyPdfBytes(easyOrigin, target.fileNo, target.fileName, signal)
  let rawText = ''
  if (isPdfBytes(doc.bytes)) {
    rawText = await extractPdfTextFromBytes(doc.bytes, 5)
  } else if (isZipBytes(doc.bytes)) {
    rawText = await extractDocxText(doc.bytes)
  }
  return format360DesignBriefText(rawText)
}

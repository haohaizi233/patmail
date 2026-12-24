import { configure, Uint8ArrayReader, Uint8ArrayWriter, ZipReader, ZipWriter } from '@zip.js/zip.js'
import type { GeelyUploadFilePayload } from '../shared/geely-proposal-channel'
import type { YunnanGridParsedContact } from '../shared/yunnan-grid-proposal-channel'

// Disable Web Workers so zip reading/writing behaves identically in browser and Vitest/jsdom.
configure({ useWebWorkers: false })

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

export interface ExtractedDisclosureMeta {
  extractedTitle: string
  extractedPatentType: string
  extractedApplicants: string[]
  extractedContact: YunnanGridParsedContact | null
  candidateTitleFromName: string
  parseWarning?: string
}

export interface ExpandedUploadFile {
  name: string
  size: number
  mimeType: string
  bytes: Uint8Array
  isArchiveBundle?: boolean
  archiveEntries?: string[]
  sourceArchive?: string
  relativePath?: string
}

export interface ExpandUploadOptions {
  knownTitles?: readonly string[]
}

interface MinimalFileSystemEntry {
  readonly isFile: boolean
  readonly isDirectory: boolean
  readonly name: string
  file?(success: (file: File) => void, error?: () => void): void
  createReader?(): {
    readEntries(success: (entries: MinimalFileSystemEntry[]) => void, error?: () => void): void
  }
}

const SUPPORTED_UPLOAD_EXT_RE = /\.(docx?|pdf|zip)$/i

/**
 * Detects plain-text Windows local or UNC file paths (e.g. from Explorer Ctrl+Shift+C "复制文件地址").
 */
export function isLikelyWindowsFilePathText(text: string): boolean {
  const lines = text
    .split(/\r?\n/)
    .map(line => line.trim().replace(/^["']|["']$/g, ''))
    .filter(Boolean)
  if (lines.length === 0) return false
  const winPathRe = /^(?:[A-Za-z]:\\|\\\\[^\\]+\\[^\\]+)/
  return lines.every(line => winPathRe.test(line))
}

async function readAllEntryFiles(entry: MinimalFileSystemEntry): Promise<File[]> {
  if (entry.isFile && typeof entry.file === 'function') {
    const file = await new Promise<File | null>(resolve => {
      entry.file!(f => resolve(f), () => resolve(null))
    })
    return file && SUPPORTED_UPLOAD_EXT_RE.test(file.name) && !file.name.startsWith('~$') ? [file] : []
  }
  if (entry.isDirectory && typeof entry.createReader === 'function') {
    const reader = entry.createReader()
    const collected: MinimalFileSystemEntry[] = []
    for (;;) {
      const batch = await new Promise<MinimalFileSystemEntry[]>(resolve => {
        reader.readEntries(entries => resolve(entries), () => resolve([]))
      })
      if (batch.length === 0) break
      collected.push(...batch)
    }
    const nested = await Promise.all(collected.map(child => readAllEntryFiles(child)))
    return nested.flat()
  }
  return []
}

/**
 * Extracts File objects from a DragEvent.dataTransfer or ClipboardEvent.clipboardData,
 * recursively scanning pasted/dropped folders when webkitGetAsEntry is available.
 */
export async function extractFilesFromDataTransfer(dataTransfer: DataTransfer | null): Promise<File[]> {
  if (!dataTransfer) return []
  const seen = new Set<string>()
  const out: File[] = []
  const pushUnique = (file: File | null | undefined): void => {
    if (!file) return
    const key = `${file.name}::${file.size}::${file.lastModified}`
    if (seen.has(key)) return
    seen.add(key)
    out.push(file)
  }

  const items = Array.from(dataTransfer.items ?? [])
  const fileItems = items.filter(item => item.kind === 'file')
  if (fileItems.length > 0) {
    for (const item of fileItems) {
      const itemWithEntry = item as DataTransferItem & { webkitGetAsEntry?: () => MinimalFileSystemEntry | null }
      const entry = typeof itemWithEntry.webkitGetAsEntry === 'function' ? itemWithEntry.webkitGetAsEntry() : null
      if (entry && entry.isDirectory) {
        const inner = await readAllEntryFiles(entry)
        for (const f of inner) pushUnique(f)
      } else {
        pushUnique(item.getAsFile())
      }
    }
  }

  if (out.length === 0 && dataTransfer.files?.length) {
    for (const file of Array.from(dataTransfer.files)) {
      pushUnique(file)
    }
  }

  return out
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&amp;/g, '&')
}

function xmlEscape(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function cleanSpace(text: string): string {
  return text.replace(/[\u00a0\s]+/g, ' ').trim()
}

export function sanitizeFileName(name: string): string {
  return name.replace(/[\\/:*?"<>|\r\n]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 80)
}

const PATENT_TYPE_PREFIX_RE = /^(?:[（(【[]\s*(发明专利|实用新型专利|外观设计专利|发明|实用新型|外观设计|外观)\s*[）)】\]]\s*|(发明专利|实用新型专利|外观设计专利|发明|实用新型|外观设计|外观)\s*[-_—·:：]\s*)/

const GENERIC_DISCLOSURE_NAME_RE =
  /^(?:(?:技术)?交底(?:书|资料)?|专利(?:技术)?交底(?:书|资料)?|附图|说明书(?:附图)?|权利要求书?|查新?检索报告|检索报告|附件\s*\d*|新建\s*.*文档|doc\d*|文档\d*)(?:[（(][^）)]*[）)])?(?:v\d+(?:\.\d+)?)?$/i

export function inferPatentTypeFromFileName(fileName: string): string {
  const base = fileName.replace(/^.*[\\/]/, '').replace(/\.(docx?|pdf|zip)$/i, '').trim()
  const match = PATENT_TYPE_PREFIX_RE.exec(base)
  const raw = match?.[1] || match?.[2] || ''
  if (!raw) return ''
  if (raw.includes('实用')) return '实用新型'
  if (raw.includes('外观')) return '外观设计'
  if (raw.includes('发明')) return '发明'
  return ''
}

export function isGenericDisclosureFileName(fileName: string): boolean {
  const base = cleanSpace(fileName.replace(/^.*[\\/]/, '').replace(/\.(docx?|pdf|zip)$/i, ''))
  if (!base) return true
  return GENERIC_DISCLOSURE_NAME_RE.test(base)
}

function normalizeForTitleMatch(value: string): string {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\-_—·.,，。；;、：:()（）【】[\]「」『』《》"'“”‘’!?！？/\\]+/g, '')
    .trim()
}

export function computeUploadFingerprint(name: string, bytes: Uint8Array, sourceArchive = ''): string {
  // Fast 32-bit FNV-1a over file bytes + length + archive context so same-named files with different content never collide.
  let hash = 0x811c9dc5
  const meta = `${sourceArchive}\0${name}\0${bytes.byteLength}\0`
  for (let i = 0; i < meta.length; i += 1) {
    hash ^= meta.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  const stride = bytes.byteLength > 262_144 ? Math.floor(bytes.byteLength / 65_536) : 1
  for (let i = 0; i < bytes.byteLength; i += stride) {
    hash ^= bytes[i]
    hash = Math.imul(hash, 0x01000193)
  }
  return `${name.toLowerCase()}#${bytes.byteLength}#${(hash >>> 0).toString(16).padStart(8, '0')}`
}

export function inferCandidateTitleFromFileName(fileName: string): string {
  let base = fileName.replace(/^.*[\\/]/, '').replace(/\.(docx?|pdf|zip)$/i, '')
  base = base.replace(/^\s*(?:\d+[\s._-、）)]+)+/, '')
  base = base.replace(/^(?:附件\s*\d+[\s._-]*)+/i, '')
  base = base.replace(PATENT_TYPE_PREFIX_RE, '')
  base = base.replace(/(?:[-_—·\s]*(?:技术)?交底书(?:模板|定稿|终稿|初稿)?(?:v\d+(?:\.\d+)?)?)$/i, '')
  base = base.replace(/^(?:技术)?交底书[-_—·\s]*/i, '')
  base = base.replace(/[（(]\s*(?:终稿|定稿|初稿|修改版|反馈版|v\d+(?:\.\d+)?)\s*[)）]\s*$/i, '')
  return cleanSpace(base)
}

function extractXmlCellText(cellXml: string): string {
  const parts: string[] = []
  const re = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g
  let match: RegExpExecArray | null
  while ((match = re.exec(cellXml)) !== null) {
    parts.push(decodeXmlEntities(match[1]))
  }
  return cleanSpace(parts.join(''))
}

function parseDocxTableRows(documentXml: string): string[][] {
  const rows: string[][] = []
  const trRe = /<w:tr(?:\s[^>]*)?>([\s\S]*?)<\/w:tr>/g
  let trMatch: RegExpExecArray | null
  while ((trMatch = trRe.exec(documentXml)) !== null) {
    const rowXml = trMatch[1]
    const cells: string[] = []
    const tcRe = /<w:tc(?:\s[^>]*)?>([\s\S]*?)<\/w:tc>/g
    let tcMatch: RegExpExecArray | null
    while ((tcMatch = tcRe.exec(rowXml)) !== null) {
      cells.push(extractXmlCellText(tcMatch[1]))
    }
    if (cells.length > 0) rows.push(cells)
  }
  return rows
}

function detectPatentTypeFromRow(text: string): string {
  if (/[☑√■✓]\s*发明/.test(text)) return '发明'
  if (/[☑√■✓]\s*实用新型/.test(text)) return '实用新型'
  if (/[☑√■✓]\s*外观/.test(text)) return '外观设计'
  return ''
}

function detectPatentTypeFromXmlParagraphs(documentXml: string): string {
  const allText = extractXmlCellText(documentXml)
  return detectPatentTypeFromRow(allText)
}

function isIgnoredPlaceholderValue(val: string): boolean {
  const cleaned = cleanSpace(val)
  if (!cleaned) return true
  return /^(?:无|\/|-+|待定|暂未填写|请填写.*)$/.test(cleaned)
}

function parseDisclosureMetadataFromXml(documentXml: string): Omit<ExtractedDisclosureMeta, 'candidateTitleFromName'> {
  const rows = parseDocxTableRows(documentXml)
  let extractedTitle = ''
  let extractedPatentType = ''
  const applicants: string[] = []
  let contactName = ''
  let contactPhone = ''
  let contactEmail = ''

  const addApplicant = (raw: string): void => {
    const val = cleanSpace(raw)
    if (!val || isIgnoredPlaceholderValue(val)) return
    if (!applicants.includes(val)) applicants.push(val)
  }

  for (const cells of rows) {
    const joined = cells.join(' | ')
    for (let i = 0; i < cells.length; i += 1) {
      const label = cells[i].replace(/[\s：:]+/g, '')
      const next = cells[i + 1] ?? ''

      if (!extractedTitle && (label === '专利名称' || label === '发明创造名称' || label === '案件名称')) {
        if (!isIgnoredPlaceholderValue(next)) extractedTitle = next
      }

      if (!extractedPatentType && label === '专利类型') {
        extractedPatentType = detectPatentTypeFromRow(joined)
      }

      if (label === '第一申请人名称' || label === '第一申请人' || label === '申请人名称') {
        addApplicant(next)
      }
      if (label === '第二申请人' || label === '第二申请人名称') {
        addApplicant(next)
      }

      if (!contactName && label === '姓名' && /院内联系人|联系人/.test(joined)) {
        if (!isIgnoredPlaceholderValue(next)) contactName = next
      }
      if (!contactPhone && (label === '电话' || label === '手机' || label === '联系电话')) {
        const m = /(\d{11}|\d{3,4}-\d{7,8})/.exec(next)
        if (m) contactPhone = m[1]
        else if (!isIgnoredPlaceholderValue(next)) contactPhone = next
      }
      if (!contactEmail && (label === '邮箱' || label === '电子邮箱')) {
        const m = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.exec(next)
        if (m) contactEmail = m[0]
      }
    }
  }

  if (!extractedPatentType) {
    extractedPatentType = detectPatentTypeFromXmlParagraphs(documentXml)
  }

  const extractedContact: YunnanGridParsedContact | null =
    contactName || contactPhone || contactEmail
      ? { name: contactName, phone: contactPhone, email: contactEmail }
      : null

  return {
    extractedTitle,
    extractedPatentType,
    extractedApplicants: applicants,
    extractedContact,
  }
}

export async function extractDisclosureDocxMeta(
  bytes: Uint8Array,
  fileName: string
): Promise<ExtractedDisclosureMeta> {
  const candidateTitleFromName = inferCandidateTitleFromFileName(fileName)
  const inferredType = inferPatentTypeFromFileName(fileName)
  const isZip = /\.zip$/i.test(fileName)
  if (isZip) {
    try {
      const reader = new ZipReader(new Uint8ArrayReader(bytes))
      try {
        const entries = await reader.getEntries()
        let extractedTitle = ''
        let extractedPatentType = inferredType
        const extractedApplicants: string[] = []
        let extractedContact: YunnanGridParsedContact | null = null
        for (const entry of entries) {
          if (entry.directory || !('getData' in entry) || typeof entry.getData !== 'function') continue
          const normPath = entry.filename.replace(/\\/g, '/')
          if (normPath.startsWith('__MACOSX/') || normPath.includes('/__MACOSX/')) continue
          const baseName = normPath.replace(/^.*\//, '')
          if (!baseName || baseName.startsWith('~$') || baseName.startsWith('._')) continue
          if (!/\.docx$/i.test(baseName)) continue
          const writer = new Uint8ArrayWriter()
          const innerBytes = await entry.getData(writer)
          const innerMeta = await extractDisclosureDocxMeta(innerBytes, baseName)
          if (!extractedTitle && innerMeta.extractedTitle) extractedTitle = innerMeta.extractedTitle
          if (!extractedPatentType && innerMeta.extractedPatentType) extractedPatentType = innerMeta.extractedPatentType
          for (const app of innerMeta.extractedApplicants) {
            if (!extractedApplicants.includes(app)) extractedApplicants.push(app)
          }
          if (!extractedContact && innerMeta.extractedContact) extractedContact = innerMeta.extractedContact
        }
        return {
          extractedTitle,
          extractedPatentType,
          extractedApplicants,
          extractedContact,
          candidateTitleFromName,
        }
      } finally {
        await reader.close()
      }
    } catch {
      return {
        extractedTitle: '',
        extractedPatentType: inferredType,
        extractedApplicants: [],
        extractedContact: null,
        candidateTitleFromName,
        parseWarning: 'ZIP 内部元数据读取失败，已按文件名识别',
      }
    }
  }
  const isDocx = /\.docx$/i.test(fileName)
  if (!isDocx) {
    return {
      extractedTitle: '',
      extractedPatentType: inferredType,
      extractedApplicants: [],
      extractedContact: null,
      candidateTitleFromName,
    }
  }

  try {
    const reader = new ZipReader(new Uint8ArrayReader(bytes))
    try {
      const entries = await reader.getEntries()
      const docEntry = entries.find(e => e.filename === 'word/document.xml' && !e.directory)
      if (!docEntry || docEntry.directory || !('getData' in docEntry) || typeof docEntry.getData !== 'function') {
        return {
          extractedTitle: '',
          extractedPatentType: inferredType,
          extractedApplicants: [],
          extractedContact: null,
          candidateTitleFromName,
          parseWarning: '未找到 word/document.xml，已按文件名识别',
        }
      }
      const writer = new Uint8ArrayWriter()
      const xmlBytes = await docEntry.getData(writer)
      const xmlText = new TextDecoder('utf-8').decode(xmlBytes)
      const parsed = parseDisclosureMetadataFromXml(xmlText)
      return {
        ...parsed,
        extractedPatentType: parsed.extractedPatentType || inferredType,
        candidateTitleFromName,
      }
    } finally {
      await reader.close()
    }
  } catch {
    return {
      extractedTitle: '',
      extractedPatentType: inferredType,
      extractedApplicants: [],
      extractedContact: null,
      candidateTitleFromName,
      parseWarning: 'DOCX 解析失败，已回退为文件名识别',
    }
  }
}

export function guessMimeType(fileName: string): string {
  const lower = fileName.toLowerCase()
  if (lower.endsWith('.zip')) return 'application/zip'
  if (lower.endsWith('.docx')) return DOCX_MIME
  if (lower.endsWith('.doc')) return 'application/msword'
  if (lower.endsWith('.pdf')) return 'application/pdf'
  if (lower.endsWith('.xlsx')) return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  if (lower.endsWith('.xls')) return 'application/vnd.ms-excel'
  return 'application/octet-stream'
}

export function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000
  const chunks: string[] = []
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize)
    chunks.push(String.fromCharCode(...slice))
  }
  return btoa(chunks.join(''))
}

interface ZipDocEntry {
  path: string
  baseName: string
  topFolder: string
  bytes: Uint8Array
}

function archiveNameMatchesKnownTitles(archiveName: string, knownTitles: readonly string[]): boolean {
  const normArchive = normalizeForTitleMatch(inferCandidateTitleFromFileName(archiveName))
  if (!normArchive || normArchive.length < 4) return false
  for (const title of knownTitles) {
    const normTitle = normalizeForTitleMatch(title)
    if (!normTitle || normTitle.length < 4) continue
    if (normArchive === normTitle || normArchive.includes(normTitle) || normTitle.includes(normArchive)) {
      return true
    }
  }
  return false
}

function looksLikeSingleCaseArchiveName(archiveName: string): boolean {
  if (inferPatentTypeFromFileName(archiveName)) return true
  const candidate = inferCandidateTitleFromFileName(archiveName)
  return /^(?:一种|基于)/.test(candidate) && candidate.length >= 6
}

async function packSubfolderZip(entries: readonly ZipDocEntry[]): Promise<Uint8Array> {
  const writer = new ZipWriter(new Uint8ArrayWriter())
  const usedPaths = new Set<string>()
  for (const item of entries) {
    let entryPath = item.baseName
    let suffix = 2
    while (usedPaths.has(entryPath)) {
      const dot = item.baseName.lastIndexOf('.')
      entryPath = dot > 0
        ? `${item.baseName.slice(0, dot)}_${suffix}${item.baseName.slice(dot)}`
        : `${item.baseName}_${suffix}`
      suffix += 1
    }
    usedPaths.add(entryPath)
    await writer.add(entryPath, new Uint8ArrayReader(item.bytes))
  }
  return writer.close()
}

async function expandZipBytes(
  rawBytes: Uint8Array,
  archiveName: string,
  options: ExpandUploadOptions,
  depth: number,
  parentArchive = ''
): Promise<ExpandedUploadFile[]> {
  const reader = new ZipReader(new Uint8ArrayReader(rawBytes))
  const nestedZips: ZipDocEntry[] = []
  const docs: ZipDocEntry[] = []
  try {
    const entries = await reader.getEntries()
    for (const entry of entries) {
      if (entry.directory || !('getData' in entry) || typeof entry.getData !== 'function') continue
      const normPath = entry.filename.replace(/\\/g, '/').replace(/^\/+/, '')
      if (!normPath || normPath.startsWith('__MACOSX/') || normPath.includes('/__MACOSX/')) continue
      const segments = normPath.split('/').filter(Boolean)
      const baseName = segments[segments.length - 1] ?? ''
      if (!baseName || baseName.startsWith('~$') || baseName.startsWith('._')) continue
      const topFolder = segments.length > 1 ? segments[0] : ''
      if (/\.zip$/i.test(baseName)) {
        const innerBytes = await entry.getData(new Uint8ArrayWriter())
        nestedZips.push({ path: normPath, baseName, topFolder, bytes: innerBytes })
      } else if (/\.(docx?|pdf)$/i.test(baseName)) {
        const innerBytes = await entry.getData(new Uint8ArrayWriter())
        docs.push({ path: normPath, baseName, topFolder, bytes: innerBytes })
      }
    }
  } finally {
    await reader.close()
  }

  // Batch ZIP wrapping per-case ZIP archives
  if (nestedZips.length > 0 && depth < 2) {
    const out: ExpandedUploadFile[] = []
    for (const nz of nestedZips) {
      const inner = await expandZipBytes(nz.bytes, nz.baseName, options, depth + 1, archiveName)
      out.push(...inner)
    }
    for (const doc of docs) {
      out.push({
        name: doc.baseName,
        size: doc.bytes.byteLength,
        mimeType: guessMimeType(doc.baseName),
        bytes: doc.bytes,
        sourceArchive: archiveName,
        relativePath: doc.path,
      })
    }
    return out
  }

  if (docs.length === 0) return []

  const knownTitles = options.knownTitles ?? []
  const distinctNonGenericTitles = new Set<string>()
  for (const doc of docs) {
    if (!isGenericDisclosureFileName(doc.baseName)) {
      const norm = normalizeForTitleMatch(inferCandidateTitleFromFileName(doc.baseName))
      if (norm) distinctNonGenericTitles.add(norm)
    }
  }

  const keepAsBundle =
    docs.length === 1 ||
    archiveNameMatchesKnownTitles(archiveName, knownTitles) ||
    looksLikeSingleCaseArchiveName(archiveName) ||
    distinctNonGenericTitles.size <= 1

  if (keepAsBundle) {
    return [
      {
        name: archiveName,
        size: rawBytes.byteLength,
        mimeType: 'application/zip',
        bytes: rawBytes,
        isArchiveBundle: true,
        archiveEntries: docs.map(d => d.path),
        ...(parentArchive ? { sourceArchive: parentArchive } : {}),
      },
    ]
  }

  // Multi-case batch ZIP: group by top-level subfolder when multiple subfolders exist
  const folderGroups = new Map<string, ZipDocEntry[]>()
  for (const doc of docs) {
    if (!doc.topFolder) continue
    const list = folderGroups.get(doc.topFolder) ?? []
    list.push(doc)
    folderGroups.set(doc.topFolder, list)
  }

  if (folderGroups.size >= 2) {
    const out: ExpandedUploadFile[] = []
    for (const [folderName, groupDocs] of folderGroups) {
      if (groupDocs.length > 1) {
        const bundleBytes = await packSubfolderZip(groupDocs)
        const bundleName = `${folderName}.zip`
        out.push({
          name: bundleName,
          size: bundleBytes.byteLength,
          mimeType: 'application/zip',
          bytes: bundleBytes,
          isArchiveBundle: true,
          archiveEntries: groupDocs.map(d => d.baseName),
          sourceArchive: archiveName,
        })
      } else {
        const doc = groupDocs[0]
        out.push({
          name: doc.baseName,
          size: doc.bytes.byteLength,
          mimeType: guessMimeType(doc.baseName),
          bytes: doc.bytes,
          sourceArchive: archiveName,
          relativePath: doc.path,
        })
      }
    }
    for (const doc of docs) {
      if (doc.topFolder) continue
      out.push({
        name: doc.baseName,
        size: doc.bytes.byteLength,
        mimeType: guessMimeType(doc.baseName),
        bytes: doc.bytes,
        sourceArchive: archiveName,
        relativePath: doc.path,
      })
    }
    return out
  }

  // Flat multi-case ZIP: unpack each document with sourceArchive context
  return docs.map(doc => ({
    name: doc.baseName,
    size: doc.bytes.byteLength,
    mimeType: guessMimeType(doc.baseName),
    bytes: doc.bytes,
    sourceArchive: archiveName,
    relativePath: doc.path,
  }))
}

export async function expandUploadedFiles(
  files: readonly File[],
  options: ExpandUploadOptions = {}
): Promise<ExpandedUploadFile[]> {
  const out: ExpandedUploadFile[] = []
  for (const file of files) {
    const rawBytes = new Uint8Array(await file.arrayBuffer())
    if (/\.zip$/i.test(file.name)) {
      try {
        const expanded = await expandZipBytes(rawBytes, file.name, options, 0)
        if (expanded.length > 0) {
          out.push(...expanded)
          continue
        }
      } catch {
        // If zip unpacking fails, fall through and ignore invalid archive or keep as-is
      }
    }
    if (file.name.startsWith('~$')) continue
    out.push({
      name: file.name,
      size: file.size || rawBytes.byteLength,
      mimeType: file.type || guessMimeType(file.name),
      bytes: rawBytes,
    })
  }
  return out
}

function buildParagraphXml(text: string, opts?: { bold?: boolean; sizeHalfPt?: number; align?: 'left' | 'center'; spaceAfter?: number }): string {
  const sz = opts?.sizeHalfPt ?? 21
  const jc = opts?.align ? `<w:jc w:val="${opts.align}"/>` : ''
  const after = opts?.spaceAfter ?? 60
  const bold = opts?.bold ? '<w:b/>' : ''
  const lines = text.split('\n')
  const runs = lines
    .map((line, idx) => {
      const br = idx > 0 ? '<w:br/>' : ''
      const content = line ? `<w:t xml:space="preserve">${xmlEscape(line)}</w:t>` : ''
      return `${br}<w:r><w:rPr><w:rFonts w:ascii="宋体" w:hAnsi="宋体" w:eastAsia="宋体" w:cs="宋体"/>${bold}<w:sz w:val="${sz}"/><w:szCs w:val="${sz}"/></w:rPr>${content}</w:r>`
    })
    .join('')
  return `<w:p><w:pPr>${jc}<w:spacing w:before="40" w:after="${after}" w:line="280" w:lineRule="auto"/></w:pPr>${runs}</w:p>`
}

function buildCellXml(
  text: string,
  opts?: { gridSpan?: number; width?: number; bold?: boolean; align?: 'left' | 'center'; shade?: string; vAlign?: 'top' | 'center' }
): string {
  const span = opts?.gridSpan && opts.gridSpan > 1 ? `<w:gridSpan w:val="${opts.gridSpan}"/>` : ''
  const tcW = opts?.width ? `<w:tcW w:w="${opts.width}" w:type="dxa"/>` : '<w:tcW w:w="0" w:type="auto"/>'
  const shd = opts?.shade ? `<w:shd w:val="clear" w:color="auto" w:fill="${opts.shade}"/>` : ''
  const vAlign = `<w:vAlign w:val="${opts?.vAlign ?? 'center'}"/>`
  const mar = '<w:tcMar><w:top w:w="80" w:type="dxa"/><w:left w:w="100" w:type="dxa"/><w:bottom w:w="80" w:type="dxa"/><w:right w:w="100" w:type="dxa"/></w:tcMar>'
  return `<w:tc><w:tcPr>${tcW}${span}${shd}${mar}${vAlign}</w:tcPr>${buildParagraphXml(text, { bold: opts?.bold, align: opts?.align ?? 'left', spaceAfter: 40 })}</w:tc>`
}

function buildSearchReportDocumentXml(patentTitle: string): string {
  const titleText = patentTitle.trim()
  const rows: string[] = [
    `<w:tr>${buildCellXml('发明创造名称', { width: 1700, bold: true, shade: 'F5F7FA' })}${buildCellXml(titleText, { gridSpan: 5, width: 7300 })}</w:tr>`,
    `<w:tr>${buildCellXml('发明点概述', { width: 1700, bold: true, shade: 'F5F7FA' })}${buildCellXml('（简明阐述技术方案实质创新点，说明核心改进/区别于现有技术的关键特征）', { gridSpan: 5, width: 7300 })}</w:tr>`,
    `<w:tr>${buildCellXml('检索范围', { width: 1700, bold: true, shade: 'F5F7FA' })}${buildCellXml('地    区： 国内  国外  文献类型： 专利文献  科技文献   其他：', { gridSpan: 5, width: 7300 })}</w:tr>`,
    `<w:tr>${buildCellXml('检索日期', { width: 1700, bold: true, shade: 'F5F7FA' })}${buildCellXml('', { width: 1600 })}${buildCellXml('检索数据库', { gridSpan: 2, width: 2200, bold: true, shade: 'F5F7FA' })}${buildCellXml('', { gridSpan: 2, width: 3500 })}</w:tr>`,
    `<w:tr>${buildCellXml('对比文件', { gridSpan: 6, width: 9000, bold: true, align: 'center', shade: 'EEF2F7' })}</w:tr>`,
    `<w:tr>${buildCellXml('序号', { width: 900, bold: true, align: 'center', shade: 'F5F7FA' })}${buildCellXml('名称', { gridSpan: 2, width: 3800, bold: true, align: 'center', shade: 'F5F7FA' })}${buildCellXml('公开号', { gridSpan: 2, width: 2700, bold: true, align: 'center', shade: 'F5F7FA' })}${buildCellXml('公开日', { width: 1600, bold: true, align: 'center', shade: 'F5F7FA' })}</w:tr>`,
    `<w:tr>${buildCellXml('1', { width: 900, align: 'center' })}${buildCellXml('', { gridSpan: 2, width: 3800 })}${buildCellXml('', { gridSpan: 2, width: 2700 })}${buildCellXml('', { width: 1600 })}</w:tr>`,
    `<w:tr>${buildCellXml('2', { width: 900, align: 'center' })}${buildCellXml('', { gridSpan: 2, width: 3800 })}${buildCellXml('', { gridSpan: 2, width: 2700 })}${buildCellXml('', { width: 1600 })}</w:tr>`,
    `<w:tr>${buildCellXml('3', { width: 900, align: 'center' })}${buildCellXml('', { gridSpan: 2, width: 3800 })}${buildCellXml('', { gridSpan: 2, width: 2700 })}${buildCellXml('', { width: 1600 })}</w:tr>`,
    `<w:tr>${buildCellXml(
      [
        '非正常申请风险核查：',
        '1. 发明人/申请人是否存在提交大量内容相同/实质相似专利申请的情形',
        '□是，提供相关专利信息                                        □否',
        '2. 技术方案是否为现有技术简单修改或采用计算机随机生成',
        '□是，在技术交底书作出相关标注提示                              □否',
        '注：该处需判断方案是否为：',
        '①已知技术简单拼凑、要素替换；现有专利/论文简单仿写、语序调整；',
        '②方案术语堆砌，逻辑混乱，方案逻辑断层或不构成一个完整技术方案（用于判断是否采用计算机随机生成）；',
        '3. 技术方案是否违背常理',
        '□是，在技术交底书作出相关标注提示                              □否',
        '非正常申请风险结论：',
        '□风险较低    □风险较高',
      ].join('\n'),
      { gridSpan: 6, width: 9000, vAlign: 'top' }
    )}</w:tr>`,
    `<w:tr>${buildCellXml(
      [
        '新颖性评价：',
        '对比文件        为最接近现有技术，其技术领域/问题/效果与本提案相同/相近；',
        '对比文件公开了：',
        '本提案与该文件的核心区别特征：',
        '结论：□具有新颖性    □无新颖性',
      ].join('\n'),
      { gridSpan: 6, width: 9000, vAlign: 'top' }
    )}</w:tr>`,
    `<w:tr>${buildCellXml(
      [
        '创造性评价：',
        '针对上述区别技术特征，其所解决的技术问题是……，达到××技术效果。',
        '若区别技术特征为很明显的领域内公知或明显常规设计，则需论述其为公知或常规设计，反之则可不论述（可无对比文件2论述）。',
        '针对区别技术特征，对比文件2公开了……，本领域技术人员在已知对比文件1的……情况下，是否存在技术启示……。',
        '结论：□具有创造性    □无创造性',
      ].join('\n'),
      { gridSpan: 6, width: 9000, vAlign: 'top' }
    )}</w:tr>`,
    `<w:tr>${buildCellXml(
      [
        '检索结论：',
        '关于三性的结论（只需给出明确的总结论）：',
        '关于非正常申请判断的结论（只需给出明确的总结论）：',
        '是否建议预审及领域：',
        '检索人及联系方式：',
        '建议（给出是否建议申请专利、技术资料的补充方向等相关建议）：',
      ].join('\n'),
      { gridSpan: 6, width: 9000, vAlign: 'top' }
    )}</w:tr>`,
  ]

  const borders =
    '<w:tblBorders>' +
    '<w:top w:val="single" w:sz="6" w:space="0" w:color="333333"/>' +
    '<w:left w:val="single" w:sz="6" w:space="0" w:color="333333"/>' +
    '<w:bottom w:val="single" w:sz="6" w:space="0" w:color="333333"/>' +
    '<w:right w:val="single" w:sz="6" w:space="0" w:color="333333"/>' +
    '<w:insideH w:val="single" w:sz="4" w:space="0" w:color="666666"/>' +
    '<w:insideV w:val="single" w:sz="4" w:space="0" w:color="666666"/>' +
    '</w:tblBorders>'

  const grid =
    '<w:tblGrid>' +
    '<w:gridCol w:w="1700"/>' +
    '<w:gridCol w:w="1600"/>' +
    '<w:gridCol w:w="1400"/>' +
    '<w:gridCol w:w="1100"/>' +
    '<w:gridCol w:w="1600"/>' +
    '<w:gridCol w:w="1600"/>' +
    '</w:tblGrid>'

  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    '<w:body>' +
    buildParagraphXml('查新检索报告', { bold: true, sizeHalfPt: 32, align: 'center', spaceAfter: 180 }) +
    `<w:tbl><w:tblPr><w:tblW w:w="9000" w:type="dxa"/><w:jc w:val="center"/>${borders}<w:tblLayout w:type="fixed"/></w:tblPr>${grid}${rows.join('')}</w:tbl>` +
    '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1080" w:right="1080" w:bottom="1080" w:left="1080"/></w:sectPr>' +
    '</w:body></w:document>'
  )
}

const CONTENT_TYPES_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
  '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
  '</Types>'

const ROOT_RELS_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
  '</Relationships>'

const DOC_RELS_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
  '</Relationships>'

const STYLES_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
  '<w:docDefaults><w:rPrDefault><w:rPr>' +
  '<w:rFonts w:ascii="宋体" w:hAnsi="宋体" w:eastAsia="宋体" w:cs="宋体"/>' +
  '<w:sz w:val="21"/><w:szCs w:val="21"/>' +
  '</w:rPr></w:rPrDefault></w:docDefaults>' +
  '</w:styles>'

function textReader(xml: string): Uint8ArrayReader {
  return new Uint8ArrayReader(new TextEncoder().encode(xml))
}

export function buildSearchReportFileName(patentTitle = ''): string {
  const safe = sanitizeFileName(patentTitle)
  return safe ? `查新检索报告-${safe}.docx` : '查新检索报告.docx'
}

export async function buildSearchReportDocxBytes(patentTitle = ''): Promise<Uint8Array> {
  const writer = new ZipWriter(new Uint8ArrayWriter())
  await writer.add('[Content_Types].xml', textReader(CONTENT_TYPES_XML))
  await writer.add('_rels/.rels', textReader(ROOT_RELS_XML))
  await writer.add('word/_rels/document.xml.rels', textReader(DOC_RELS_XML))
  await writer.add('word/styles.xml', textReader(STYLES_XML))
  await writer.add('word/document.xml', textReader(buildSearchReportDocumentXml(patentTitle)))
  return writer.close()
}

export async function buildSearchReportUploadPayload(patentTitle = ''): Promise<GeelyUploadFilePayload> {
  const bytes = await buildSearchReportDocxBytes(patentTitle)
  return {
    name: buildSearchReportFileName(patentTitle),
    mimeType: DOCX_MIME,
    base64: bytesToBase64(bytes),
  }
}

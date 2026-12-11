import type { Qihu360TransferTask } from './qihu360-transfer'

export interface Qihu360ParsedFields {
  reviewRound: number | null
  officialSendDate: string
  regPayYear: string
  registerDate: string
  firstStandardDate: string
  openNo: string
  openDate: string
  enterExamDate: string
  regPublishDate: string
  appNo: string
  appDate: string
  claimsCount: string
  abstractText: string
  /** Map of 360 form field name -> extracted value for display & submission */
  fieldValues: Record<string, string>
  missingFields: string[]
  fileName: string
}

const CHINESE_NUMS: Record<string, number> = {
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

export function parse360ReviewRoundFromText(text: string): number | null {
  const compact = text.replace(/\s+/g, '')
  const cnMatch = compact.match(/第([一二三四五六七八九十]+)次审查意见通知书/)
  if (cnMatch) {
    const token = cnMatch[1]
    if (token in CHINESE_NUMS) return CHINESE_NUMS[token]
    if (token.startsWith('十') && token.length === 2 && token[1] in CHINESE_NUMS) {
      return 10 + CHINESE_NUMS[token[1]]
    }
  }
  const digitMatch = compact.match(/第(\d+)次审查意见通知书/)
  if (digitMatch) {
    const num = Number(digitMatch[1])
    return Number.isFinite(num) && num > 0 ? num : null
  }
  return null
}

export function parse360YearFromText(text: string): number | null {
  const compact = text.replace(/\s+/g, '')
  const m = compact.match(/第(\d+)年度年费/)
  if (!m) return null
  const num = Number(m[1])
  return Number.isFinite(num) && num > 0 ? num : null
}

export function parse360AcceptanceInfoFromText(text: string): {
  appNo: string
  appDate: string
  claimsCount: string
} {
  const compact = text.replace(/\s+/g, '')
  const appNoMatch = compact.match(/申请号[：:]([\d.A-Za-z]+)/)
  const appDateMatch = compact.match(/申请日[：:](\d{4})年(\d{1,2})月(\d{1,2})日/)
  const claimsMatch = compact.match(/权利要求项数[：:](\d+)/)

  return {
    appNo: appNoMatch ? appNoMatch[1] : '',
    appDate: appDateMatch
      ? `${appDateMatch[1]}-${pad2(Number(appDateMatch[2]))}-${pad2(Number(appDateMatch[3]))}`
      : '',
    claimsCount: claimsMatch ? claimsMatch[1] : '',
  }
}

export function parse360DateFromText(
  text: string,
  labels: readonly string[] = ['发文日']
): string {
  const compact = text.replace(/[\s\r\n]+/g, '')
  for (const label of labels) {
    const re = new RegExp(`${label}[：:].*?(\\d{4})年(\\d{1,2})月(\\d{1,2})日`)
    const m = compact.match(re)
    if (m) {
      return `${m[1]}-${pad2(Number(m[2]))}-${pad2(Number(m[3]))}`
    }
  }
  return ''
}

export function normalize360OpenNo(value: string): string {
  const compact = value.replace(/\s+/g, '').toUpperCase()
  return /^CN\d+[A-Z]\d?$/.test(compact) ? compact : ''
}

export function parse360OpenNoFromText(text: string): string {
  const compact = text.replace(/\s+/g, '')
  const m = compact.match(/(?:申请公布号|公开号|公布号)[：:](CN[\dA-Za-z]+)/i)
  return m ? normalize360OpenNo(m[1]) : ''
}

export function format360DesignBriefText(rawText: string): string {
  const cleanedLines: string[] = []
  for (const rawLine of rawText.split('\n')) {
    let line = rawLine.trim().replace(/^[\u3000\s]+|[\u3000\s]+$/g, '')
    if (!line) continue
    line = line.replace(/外\s*观\s*设\s*计\s*简\s*要\s*说\s*明/g, '').trim()
    if (!line) continue
    if (/^[\d\s.]+$/.test(line)) continue
    line = line.replace(/\d{6,}\.\d{2,3}(?=[\s\u4e00-\u9fff]|$)/g, '')
    line = line.replace(/\d{6,}\.\d{2,3}\s*/g, '')
    line = line.trim()
    if (line) cleanedLines.push(line)
  }

  const merged = cleanedLines.join(' ')
  if (!merged) return ''

  const itemRegex = /([1-9])\.(.+?)(?=。\s*[1-9]\.|$)/g
  const items: string[] = []
  let match: RegExpExecArray | null
  while ((match = itemRegex.exec(merged)) !== null) {
    items.push(`${match[1]}.${match[2].trim()}`)
  }
  return items.length > 0 ? items.join('\n') : merged
}

export function extract360TaskFieldsFromPdfText(
  task: Qihu360TransferTask,
  page1Text: string,
  fileName: string,
  designBriefRawText = ''
): Qihu360ParsedFields {
  const reviewRound =
    task.branch === 'examination'
      ? parse360ReviewRoundFromText(page1Text) ?? task.reviewRound
      : task.reviewRound

  const mailingDate = parse360DateFromText(page1Text, ['发文日'])
  const officialSendDate = mailingDate || task.officialPostDate || ''
  const year = parse360YearFromText(page1Text)
  const regPayYear = year !== null ? String(year) : ''
  const registerDate = task.officialPostDate || mailingDate || ''
  const firstStandardDate = mailingDate || task.officialPostDate || ''
  const openNo = parse360OpenNoFromText(page1Text) || normalize360OpenNo(task.publicationNo ?? '')
  const openDate = mailingDate || task.officialPostDate || ''
  const enterExamDate = mailingDate || task.officialPostDate || ''
  const regPublishDate = parse360DateFromText(page1Text, ['授权公告日'])
  const acc = parse360AcceptanceInfoFromText(page1Text)
  const appNo = acc.appNo || task.applicationNo || ''
  const appDate = acc.appDate
  const claimsCount = acc.claimsCount
  const abstractText = designBriefRawText ? format360DesignBriefText(designBriefRawText) : ''

  const lookup: Record<string, string> = {
    OFFICIALSENDDATE: officialSendDate,
    REGPAYYEAR: regPayYear,
    REGISTERDATE: registerDate,
    FIRSTSTANDARDDATE: firstStandardDate,
    OPENNO: openNo,
    OPENDATE: openDate,
    ENTEREXAMDATE: enterExamDate,
    REGPUBLISHDATE: regPublishDate,
    APPNO: appNo,
    APPDATE: appDate,
    CLAIMSCOUNT: claimsCount,
    外观设计简要说明: abstractText,
  }

  const fieldValues: Record<string, string> = {}
  const missingFields: string[] = []
  for (const key of task.requiredFields) {
    const val = (lookup[key] ?? '').trim()
    if (val) {
      fieldValues[key] = val
    } else {
      missingFields.push(key)
    }
  }

  return {
    reviewRound,
    officialSendDate,
    regPayYear,
    registerDate,
    firstStandardDate,
    openNo,
    openDate,
    enterExamDate,
    regPublishDate,
    appNo,
    appDate,
    claimsCount,
    abstractText,
    fieldValues,
    missingFields,
    fileName,
  }
}

interface PdfTextContentItem {
  str?: string
}

interface PdfPageLike {
  getTextContent(): Promise<{ items: PdfTextContentItem[] }>
}

interface PdfDocumentLike {
  numPages: number
  getPage(pageNumber: number): Promise<PdfPageLike>
  destroy(): Promise<void>
}

interface PdfJsModuleLike {
  GlobalWorkerOptions?: { workerSrc: string }
  getDocument(src: {
    data: Uint8Array
    isEvalSupported: boolean
    useSystemFonts: boolean
    disableFontFace: boolean
  }): { promise: Promise<PdfDocumentLike> }
}

/** Extract plain text from the first `maxPages` pages of a PDF byte array. */
export async function extractPdfTextFromBytes(bytes: Uint8Array, maxPages = 1): Promise<string> {
  const pdfjs = (await import('pdfjs-dist/legacy/build/pdf.mjs')) as unknown as PdfJsModuleLike
  if (typeof window !== 'undefined' && pdfjs.GlobalWorkerOptions) {
    const { default: workerUrl } = await import('pdfjs-dist/legacy/build/pdf.worker.mjs?url')
    pdfjs.GlobalWorkerOptions.workerSrc = workerUrl
  }
  const task = pdfjs.getDocument({
    // PDF.js transfers its input to the worker. Keep the caller's bytes available for upload.
    data: bytes.slice(),
    isEvalSupported: false,
    useSystemFonts: true,
    disableFontFace: true,
  })
  const doc = await task.promise
  try {
    const limit = Math.min(doc.numPages, Math.max(1, maxPages))
    const pages: string[] = []
    for (let p = 1; p <= limit; p += 1) {
      const page = await doc.getPage(p)
      const content = await page.getTextContent()
      const line = content.items.map(item => item.str ?? '').join(' ')
      pages.push(line)
    }
    return pages.join('\n')
  } finally {
    await doc.destroy()
  }
}

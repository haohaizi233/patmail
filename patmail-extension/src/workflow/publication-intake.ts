import type { PublicationDocKind, PublicationLlmResult } from '../shared/publication-intake-channel'

export type PublicationPdfKind = 'text' | 'image' | 'unknown'
export type PublicationDetectMethod = 'rule' | 'llm-text' | 'llm-vision' | 'manual'
export type PublicationReviewStatus = 'confirmed' | 'conflict' | 'needs-review' | 'not-publication'

export interface PublicationCandidateScore {
  shouldInspectPdf: boolean
  priority: 'high' | 'normal' | 'skip'
  signals: string[]
  inferredDocketNos: string[]
  inferredAppNos: string[]
}

export interface PublicationPreFilterResult {
  keep: boolean
  skipReason: string
}

export interface PublicationParseResult {
  isPublication: boolean
  country: string
  docKind: PublicationDocKind
  publicationNo: string
  publicationDate: string
  applicationNo: string
  docketNo: string
  title: string
  confidence: number
  missingFields: string[]
  reason: string
}

export interface PublicationAttachmentAnalysis {
  fileName: string
  href: string
  pdfKind: PublicationPdfKind
  meaningfulChars: number
  detectMethod: PublicationDetectMethod
  parsed: PublicationParseResult
  model?: string
  error?: string
  visionUnsupported?: boolean
  rawTextPreview?: string
}

export interface PublicationIntakeRow {
  id: string
  mailid: string
  subject: string
  sender: string
  senderDomain: string
  sentAt: number
  sentTimeText: string
  topReplyText: string
  country: string
  docKind: PublicationDocKind
  publicationNo: string
  publicationDate: string
  applicationNo: string
  docketNo: string
  title: string
  pdfKind: PublicationPdfKind
  detectMethod: PublicationDetectMethod
  confidence: number
  reviewStatus: PublicationReviewStatus
  reviewNote: string
  primaryFileName: string
  attachments: PublicationAttachmentAnalysis[]
}

export type PublicationLlmContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail?: 'auto' | 'low' | 'high' } }

export interface PublicationLlmMessage {
  role: 'system' | 'user'
  content: string | PublicationLlmContentPart[]
}

const KNOWN_US_FIRM_DOMAINS = new Set(['westbridgeip.com', 'fidelilaw.com', 'ipfirm.com'])

const FALSE_PUBLICATION_PHRASE_RE =
  /Notice\s+of\s+(?:New\s+or\s+)?Revised\s+(?:Projected\s+)?Publication(?:\s+Date)?|NTC\.PUB\.DATE|预计公布日期|预计公开日期|公开日更新|公开日修订|WO\s+publication|PCT[_\s-]?Publication|request\s+for\s+early\s+publication|请求提前公开|non-?publication\s+request|不公开请求|projected\s+publication\s+date|已经公开/gi

const TRADEMARK_MAIL_RE =
  /\bus-tm@|\btm@|trademark|美国商标|注册商标|商标审查|商标转让|商标续展/i

const US_DESIGN_MAIL_RE =
  /U\.?S\.?\s+Design\s+Application|\b(?:29|30)\/\d{3},\d{3}\b/i

const POSITIVE_PUBLICATION_CUE_RE =
  /\b(publication|published|pgpub|pub\.?\s*no\.?|notice\s+of\s+publication|report\s+of\s+publication|published\s+application|patent\s+application\s+publication)\b|NTC\.PUB(?!\.DATE)|官方的?公开通知|公开通知|公布通知|收文公布|公开文本/i

const STRONG_NON_PUBLICATION_BODY_RE =
  /\b(eGrant|Issue\s+Notification|Patent\s+Certificate|Web85B|Office\s+Action|Ex\s+Parte\s+Quayle|Non-Final\s+OA|Final\s+OA|OA\d|EPQ_Response|Notice\s+of\s+Allowance|Notice\s+of\s+Abandonment|Notice\s+Regarding\s+POA|Post\s+Allowance\s+Review|Issue\s+Fee|Notice\s+of\s+Recordation|Notice\s+of\s+Patent\s+Expiration|Statement\s+of\s+Account|Statement\s+of\s+Grant\s+of\s+Protection|PCT\/RO\/\d+|Invitation\s+to\s+Correct\s+Defects|Notification\s+of\s+Prescribed\s+Fees|Filing\s+Receipt|New\s+Application\s+Letter|Request\s+for\s+Early\s+Publication|Notice\s+of\s+(?:New\s+or\s+)?Revised\s+(?:Projected\s+)?Publication(?:\s+Date)?|NTC\.PUB\.DATE|Potential\s+new\s+case\s+to\s+file\s+in\s+CN|English\s+translation\s+of\s+the\s+attached\s+WO\s+publication|INVOICE|Power\s+of\s+Attorney|Assignment|RCE|Amendment|Restriction|Reminder|IDS)\b|缴纳了授权费|授权通知|视撤通知书|授予保护声明|预计公布日期|预计公开日期|公开日更新|请求提前公开|转让获准|证据获准|账单|请款|办登/i

const STRONG_NON_PUBLICATION_SUBJECT_RE =
  /OA答复|审查意见|Office\s+Action|Ex\s+Parte\s+Quayle|Non-Final\s+OA|Final\s+OA|\bOA\d\b|EPQ_Response|Restriction|SE\s+CLEAR\s+REPORT|Examination\s+Report|Response\s+filed|一撰|二撰|对比文件|复审补正|Notice\s+of\s+Grant|Intention\s+to\s+Grant|Notice\s+of\s+Allowance|Notice\s+of\s+Abandonment|视撤通知书|Notice\s+Regarding\s+POA|Post\s+Allowance\s+Review|Issue\s+Fee|Notice\s+of\s+Recordation|Notice\s+of\s+Patent\s+Expiration|Statement\s+of\s+Account|Statement\s+of\s+Grant\s+of\s+Protection|授予保护声明|PCT\/RO\/\d+|Invitation\s+to\s+Correct\s+Defects|Notification\s+of\s+Prescribed\s+Fees|Notice\s+of\s+(?:New\s+or\s+)?Revised\s+(?:Projected\s+)?Publication(?:\s+Date)?|NTC\.PUB\.DATE|预计公布日期|预计公开日期|公开日更新|Potential\s+new\s+case\s+to\s+file\s+in\s+CN|eGrant|Issue\s+Notification|授权通知|办登|电子证书|Filing\s+report|Filing\s+receipt|Pre\s*filing|New\s+application|新申请|递交汇报|递交报告|请求提前公开|Request\s+for\s+Early\s+Publication|转让获准|证据获准|\binvoice\b|OVERDUE|Debit\s+Note|账单|请款|催款|付款|Trademark|商标|转让报告|\bAssignment\b|签字文件|Power\s+of\s+Attorney|Renewal|年费|Annuity/i

function stripFalsePublicationPhrases(text: string): string {
  return text.replace(FALSE_PUBLICATION_PHRASE_RE, ' ')
}

function isKnownUsFirmDomain(domain: string): boolean {
  const lower = domain.trim().toLowerCase()
  if (!lower) return false
  for (const known of KNOWN_US_FIRM_DOMAINS) {
    if (lower === known || lower.endsWith(`.${known}`)) return true
  }
  return false
}

const NON_PUBLICATION_ATTACHMENT_RE =
  /invoice|debit|bill|账单|请款|receipt|poa|power[_\s-]?of[_\s-]?attorney|assignment|draft[_\s-]?response|oa\d|对比文件|prior[_\s-]?art/i

const ATTACHMENT_PUBLICATION_OVERRIDE_RE = /publication|pub|公开|公布/i

const TEXT_LLM_PUBLICATION_CUE_RE =
  /\b(publication|published|pub\.?\s*no\.?|pgpub|veröffentlichung|veroeffentlichung)\b|公开|公布|公開|공개/i

const MONTH_MAP: Record<string, string> = {
  jan: '01',
  january: '01',
  feb: '02',
  february: '02',
  mar: '03',
  march: '03',
  apr: '04',
  april: '04',
  may: '05',
  jun: '06',
  june: '06',
  jul: '07',
  july: '07',
  aug: '08',
  august: '08',
  sep: '09',
  sept: '09',
  september: '09',
  oct: '10',
  october: '10',
  nov: '11',
  november: '11',
  dec: '12',
  december: '12',
}

function pad2(n: number | string): string {
  return String(n).padStart(2, '0')
}

function isValidYmd(year: number, month: number, day: number): boolean {
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return false
  const dt = new Date(Date.UTC(year, month - 1, day))
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day
}

function normalizeUsAppDigits(raw: string): string {
  return raw.replace(/\D+/g, '')
}

function extractUsAppNos(text: string): string[] {
  return Array.from(new Set(Array.from(text.matchAll(/\b(\d{2}\/\d{3},?\d{3})\b/g), m => m[1])))
}

function parseYmdUtcMs(ymd: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd.trim())
  if (!m) return null
  const y = Number(m[1])
  const mo = Number(m[2])
  const d = Number(m[3])
  if (!isValidYmd(y, mo, d)) return null
  return Date.UTC(y, mo - 1, d)
}

/**
 * Strip quoted history from an email thread so earlier stages (e.g., Issue / Publication / Filing)
 * never contaminate classification of the latest message.
 */
export function extractTopReplyText(rawBody: string): string {
  if (!rawBody) return ''
  const normalized = rawBody.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const lines = normalized.split('\n')
  const cutPatterns: RegExp[] = [
    /^\s*-{2,}\s*Original Message\s*-{2,}/i,
    /^\s*-{2,}\s*原始邮件\s*-{2,}/,
    /^\s*_{8,}\s*$/,
    /^\s*发件人\s*[:：].+(?:<[^>]+>|@)/,
    /^\s*From\s*[:：].+(?:<[^>]+>|@)/i,
    /^\s*On\s+.+\s+wrote:\s*$/i,
    /^\s*在\s*\d{4}[-/年].+写道[:：]\s*$/,
  ]

  const out: string[] = []
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (i > 0 && cutPatterns.some(re => re.test(line))) {
      break
    }
    if (i === 0 && /^\s*发件人\s*[:：]/.test(line) && lines[i + 1] && /^\s*发送时间\s*[:：]/.test(lines[i + 1])) {
      break
    }
    out.push(line)
  }
  return out.join('\n').trim()
}

export function extractSenderDomain(sender: string): string {
  const match = /@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/.exec(sender)
  return match ? match[1].toLowerCase() : ''
}

function isInternalDomain(domain: string, excludeDomains?: string[]): boolean {
  const excluded = (excludeDomains ?? ['centips.com']).map(d => d.trim().toLowerCase()).filter(Boolean)
  return Boolean(domain) && excluded.some(d => domain === d || domain.endsWith(`.${d}`))
}

/**
 * Cheap list-stage pre-filter before calling readmail / downloading PDFs / invoking LLM.
 * Generic threads (e.g. "回复: RE: U.S. Utility Application 19/082,464") are kept.
 */
export function preFilterExmailListRow(
  row: { subject: string; sender: string; senderDomain: string; hasAttachment: boolean },
  excludeDomains?: string[]
): PublicationPreFilterResult {
  if (!row.hasAttachment) {
    return { keep: false, skipReason: '无附件' }
  }
  const domain = row.senderDomain || extractSenderDomain(row.sender)
  if (isInternalDomain(domain, excludeDomains)) {
    return { keep: false, skipReason: '内部域名' }
  }
  const subject = row.subject.trim()
  if (TRADEMARK_MAIL_RE.test(`${row.sender} ${subject}`)) {
    return { keep: false, skipReason: '商标业务（预筛跳过）' }
  }
  if (US_DESIGN_MAIL_RE.test(subject)) {
    return { keep: false, skipReason: '美国外观无早期公开（预筛跳过）' }
  }
  const cleanedSubject = stripFalsePublicationPhrases(subject)
  if (POSITIVE_PUBLICATION_CUE_RE.test(cleanedSubject)) {
    return { keep: true, skipReason: '' }
  }
  if (STRONG_NON_PUBLICATION_SUBJECT_RE.test(subject)) {
    return { keep: false, skipReason: '非公布业务（主题预筛跳过）' }
  }
  return { keep: true, skipReason: '' }
}

/**
 * Skip clearly non-publication PDFs (e.g. invoices, OA drafts, prior art) before downloading.
 */
export function shouldInspectPdfAttachment(fileName: string): boolean {
  const name = fileName.trim()
  if (!/\.pdf\b/i.test(name)) return false
  if (/NTC\.PUB\.DATE|Notice\s+of\s+(?:New\s+or\s+)?Revised\s+(?:Projected\s+)?Publication(?:\s+Date)?|\bF_IDS\b|_EAR\.pdf$/i.test(name)) {
    return false
  }
  if (ATTACHMENT_PUBLICATION_OVERRIDE_RE.test(name)) return true
  if (NON_PUBLICATION_ATTACHMENT_RE.test(name)) return false
  return true
}

/**
 * Avoid wasting text-LLM calls on text PDFs that have zero publication cues.
 */
export function shouldInvokeTextLlmFallback(page1Text: string, fileName = ''): boolean {
  return TEXT_LLM_PUBLICATION_CUE_RE.test(`${fileName}\n${page1Text}`)
}

/**
 * Extract normalized US publication number from attachment filename if present
 * (e.g. "US20260390568A1.pdf" or "PA2610533PCT-US CNF075WOUS10-Notice of Publication US-2026-0384769-A1.PDF").
 */
export function extractPubNoFromFileName(fileName: string): string {
  const cleaned = fileName.trim().replace(/\s*\([^)]+\)\s*$/, '').trim()
  const m = /\b(US[-\s]?(?:20\d{2}|19\d{2})[-/\s]?\d{7}[-\s]?[A-Z]\d?)\b/i.exec(cleaned)
  if (m) return normalizePublicationNo(m[1])
  // Ladas & Parry etc.: "PUBLICATION 20260407810.pdf" / "PUB_20260407810_A1.pdf"
  const labeled = /\b(?:PUBLICATION|PUB)[\s_-]*(20\d{2})(\d{7})(?:[\s_-]*([A-Z]\d?))?\b/i.exec(cleaned)
  if (labeled) return `US-${labeled[1]}-${labeled[2]}-${(labeled[3] || 'A1').toUpperCase()}`
  // Hauptman Ham 2025 format: bare 11-digit "20250196715.pdf"
  const baseName = cleaned.split(/[/\\]/).pop() ?? cleaned
  const bare = /^(20\d{2})(\d{7})\.pdf$/i.exec(baseName)
  return bare ? `US-${bare[1]}-${bare[2]}-A1` : ''
}

/**
 * Sort PDF attachments so small 1-page Publication Notices ("Notice of Publication" / "NTC.PUB")
 * are inspected first before large multi-page Published Application PDFs.
 */
export function sortPublicationPdfAttachments<T extends { name: string }>(atts: readonly T[]): T[] {
  const priority = (name: string): number => {
    if (/notice\s+of\s+(?:new\s+or\s+)?revised\s+(?:projected\s+)?publication/i.test(name)) return 2
    if (/notice\s*of\s*publication|publication\s*notice|ntc\.pub(?!\.date)|_np\.pdf$/i.test(name)) return 0
    if (
      /patent\s*application\s*publication|\bUS[-\s]?20\d{2}[-/\s]?\d{7}[-\s]?[A-Z]\d?\b|\b(?:PUBLICATION|PUB)[\s_-]*20\d{2}\d{7}\b/i.test(
        name
      )
    ) {
      return 1
    }
    return 2
  }
  return [...atts].sort((a, b) => priority(a.name) - priority(b.name))
}

/**
 * Decide whether an email needs PDF download after readmail returns its top reply & attachment names.
 * Handles Westbridge's generic thread subjects (where only the top reply / filename reveals publication)
 * while skipping eGrant / Issue Notification / Web85B / OA / Invoice / Filing / IDS mails with 0 PDF downloads.
 */
export function classifyEmailBeforePdfDownload(input: {
  subject: string
  sender: string
  topReplyText: string
  attachmentNames: string[]
  excludeDomains?: string[]
  knownUsFirm?: boolean
}): { shouldInspectPdf: boolean; hasStrongPubCue: boolean; reason: string } {
  const pdfNames = input.attachmentNames.filter(name => /\.pdf\b/i.test(name))
  if (pdfNames.length === 0) {
    return { shouldInspectPdf: false, hasStrongPubCue: false, reason: '无 PDF 附件' }
  }
  const domain = extractSenderDomain(input.sender)
  if (isInternalDomain(domain, input.excludeDomains)) {
    return { shouldInspectPdf: false, hasStrongPubCue: false, reason: '内部域名' }
  }
  if (TRADEMARK_MAIL_RE.test(`${input.sender} ${input.subject} ${pdfNames.join(' ')}`)) {
    return { shouldInspectPdf: false, hasStrongPubCue: false, reason: '商标业务（跳过）' }
  }
  if (US_DESIGN_MAIL_RE.test(input.subject)) {
    return { shouldInspectPdf: false, hasStrongPubCue: false, reason: '美国外观无早期公开（跳过）' }
  }
  const replyAndFiles = `${input.topReplyText}\n${pdfNames.join('\n')}`
  const cleanedReplyAndFiles = stripFalsePublicationPhrases(replyAndFiles)
  const cleanedSubject = stripFalsePublicationPhrases(input.subject)

  if (POSITIVE_PUBLICATION_CUE_RE.test(cleanedReplyAndFiles)) {
    return { shouldInspectPdf: true, hasStrongPubCue: true, reason: '命中公布业务特征' }
  }
  if (POSITIVE_PUBLICATION_CUE_RE.test(cleanedSubject)) {
    if (
      STRONG_NON_PUBLICATION_BODY_RE.test(replyAndFiles) ||
      /\bF_IDS\b|copy\s+of\s+the\s+IDS\s+filed/i.test(replyAndFiles)
    ) {
      return { shouldInspectPdf: false, hasStrongPubCue: false, reason: '旧公布主题续发非公布业务（跳过）' }
    }
    return { shouldInspectPdf: true, hasStrongPubCue: true, reason: '命中公布业务特征' }
  }
  const knownFirm = input.knownUsFirm ?? isKnownUsFirmDomain(domain)
  if (knownFirm) {
    return { shouldInspectPdf: false, hasStrongPubCue: false, reason: '常用所来信未含公布特征（跳过）' }
  }
  if (STRONG_NON_PUBLICATION_BODY_RE.test(replyAndFiles) || STRONG_NON_PUBLICATION_SUBJECT_RE.test(input.subject)) {
    return { shouldInspectPdf: false, hasStrongPubCue: false, reason: '非公布阶段来信（跳过 PDF 下载）' }
  }
  const scored = scorePublicationEmailCandidate(input)
  return {
    shouldInspectPdf: scored.shouldInspectPdf,
    hasStrongPubCue: scored.priority === 'high',
    reason: scored.signals.join('、') || '常规筛选',
  }
}

/**
 * Fast-path extractor for firms (like Fideli Law) that put Publication No. and Publication Date
 * directly in the email body. Returns null when either field is missing so PDF Vision runs as fallback.
 */
export function parsePublicationFromEmailBody(input: {
  subject: string
  topReplyText: string
  attachmentNames: string[]
}): PublicationParseResult | null {
  const combined = `${input.subject}\n${input.topReplyText}\n${input.attachmentNames.join('\n')}`
  if (!POSITIVE_PUBLICATION_CUE_RE.test(combined)) return null

  const body = input.topReplyText.replace(/\u00a0/g, ' ')
  const pubNoMatch =
    /Publication\s*No\.?(?:\s*【[^】]*】)?\s*[:：]\s*(US[-\s]?\d{4}[-/\s]?\d{7}[-\s]?[A-Z]\d?)/i.exec(body)
  const pubDateMatch =
    /Publication\s*Date(?:\s*【[^】]*】)?\s*[:：]\s*(\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}\/\d{1,2}\/\d{4}|[A-Za-z]{3,9}\.?\s+\d{1,2},?\s+\d{4})/i.exec(body)

  if (!pubNoMatch || !pubDateMatch) return null
  const publicationNo = normalizePublicationNo(pubNoMatch[1])
  const publicationDate = normalizePublicationDate(pubDateMatch[1])
  if (!publicationNo || !publicationDate) return null

  const refSource = `${input.subject}\n${input.topReplyText}`
  const paMatch = /\b(PA\d{6,}[A-Z0-9-]*)\b/i.exec(refSource)
  const pMatch = /\b(P-\d{2}[A-Z0-9-]{4,})\b/i.exec(refSource)
  const ourRefMatch = /Our\s*Ref\.?\s*[:：]\s*([A-Z0-9._-]{4,32})/i.exec(refSource)
  const docketNo = (paMatch?.[1] || pMatch?.[1] || ourRefMatch?.[1] || '').toUpperCase()
  const appNo = extractUsAppNos(refSource)[0] || ''

  return {
    isPublication: true,
    country: 'US',
    docKind: 'publication_notice',
    publicationNo,
    publicationDate,
    applicationNo: appNo,
    docketNo,
    title: '',
    confidence: 0.96,
    missingFields: [],
    reason: '邮件正文已直接包含公开号与公开日（免下载 PDF）',
  }
}

export function scorePublicationEmailCandidate(input: {
  subject: string
  sender: string
  topReplyText: string
  attachmentNames: string[]
  excludeDomains?: string[]
}): PublicationCandidateScore {
  const pdfNames = input.attachmentNames.filter(name => /\.pdf\b/i.test(name))
  const domain = extractSenderDomain(input.sender)
  const internal = isInternalDomain(domain, input.excludeDomains)

  const combinedText = `${input.subject}\n${input.topReplyText}\n${pdfNames.join('\n')}`
  const replyAndFiles = `${input.topReplyText}\n${pdfNames.join('\n')}`
  const signals: string[] = []

  const pubKeywordRe = /\b(publication|published|pgpub|pub\.?\s*no\.?|notice\s+of\s+publication)\b|公开|公布/i
  const usPubNoRe = /\bUS[-\s]?(?:20\d{2})[-/\s]?\d{7}[-\s]?[A-Z]\d?\b/i
  const docketRe = /\b(?:P-\d{2}[A-Z0-9-]{4,}|PA\d{6,}[A-Z0-9-]*|PO\d{6,}[A-Z0-9-]*)\b/gi

  const inferredDocketNos = Array.from(new Set(Array.from(combinedText.matchAll(docketRe), m => m[0].toUpperCase())))
  const inferredAppNos = extractUsAppNos(combinedText)

  if (pdfNames.length > 0) signals.push(`PDF附件(${pdfNames.length})`)
  if (pubKeywordRe.test(combinedText)) signals.push('公布关键词')
  if (usPubNoRe.test(combinedText)) signals.push('公开号格式')
  if (inferredDocketNos.length > 0) signals.push(`案号(${inferredDocketNos[0]})`)
  if (inferredAppNos.length > 0) signals.push(`申请号(${inferredAppNos[0]})`)
  if (/\b(USPTO|U\.?S\.?\s*(?:Utility|Design|Patent|Application)|美国)\b/i.test(combinedText)) {
    signals.push('美国案件线索')
  }

  if (pdfNames.length === 0 || internal) {
    return {
      shouldInspectPdf: false,
      priority: 'skip',
      signals: internal ? [...signals, '内部域名跳过'] : signals,
      inferredDocketNos,
      inferredAppNos,
    }
  }

  // Stage-level negative guard: if neither the latest reply nor attachment names mention publication,
  // skip emails whose subject/reply clearly belong to OA/Grant/Filing/Invoice/Trademark stages.
  const hasPositiveCueInReplyOrFiles = POSITIVE_PUBLICATION_CUE_RE.test(replyAndFiles) || usPubNoRe.test(replyAndFiles)
  if (
    !hasPositiveCueInReplyOrFiles &&
    !POSITIVE_PUBLICATION_CUE_RE.test(input.subject) &&
    STRONG_NON_PUBLICATION_SUBJECT_RE.test(input.subject)
  ) {
    return {
      shouldInspectPdf: false,
      priority: 'skip',
      signals: [...signals, '非公布业务阶段'],
      inferredDocketNos,
      inferredAppNos,
    }
  }

  if (pubKeywordRe.test(combinedText) || usPubNoRe.test(combinedText)) {
    return {
      shouldInspectPdf: true,
      priority: 'high',
      signals,
      inferredDocketNos,
      inferredAppNos,
    }
  }

  if (inferredDocketNos.length > 0 || inferredAppNos.length > 0 || /\b(USPTO|U\.?S\.?|EP|WO|JP|KR)\b/i.test(combinedText)) {
    return {
      shouldInspectPdf: true,
      priority: 'normal',
      signals,
      inferredDocketNos,
      inferredAppNos,
    }
  }

  return {
    shouldInspectPdf: false,
    priority: 'skip',
    signals,
    inferredDocketNos,
    inferredAppNos,
  }
}

export function normalizePublicationNo(raw: string): string {
  const cleaned = raw.trim().toUpperCase().replace(/[–—]/g, '-')
  if (!cleaned) return ''

  const usMatch = /^US[\s-]*(20\d{2}|19\d{2})[\s/-]*(\d{7})[\s-]*([A-Z]\d?)?$/.exec(cleaned)
  if (usMatch) {
    const kind = usMatch[3] || 'A1'
    return `US-${usMatch[1]}-${usMatch[2]}-${kind}`
  }

  const woMatch = /^WO[\s-]*(20\d{2}|19\d{2})[\s/-]*(\d{5,7})[\s-]*([A-Z]\d?)?$/.exec(cleaned)
  if (woMatch) {
    return `WO-${woMatch[1]}-${woMatch[2]}${woMatch[3] ? `-${woMatch[3]}` : ''}`
  }

  return cleaned.replace(/\s+/g, '')
}

export function normalizePublicationDate(raw: string): string {
  const text = raw.trim()
  if (!text) return ''

  const ymd = /\b(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\b/.exec(text)
  if (ymd) {
    const y = Number(ymd[1])
    const m = Number(ymd[2])
    const d = Number(ymd[3])
    if (isValidYmd(y, m, d)) return `${y}-${pad2(m)}-${pad2(d)}`
  }

  const cn = /(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/.exec(text)
  if (cn) {
    const y = Number(cn[1])
    const m = Number(cn[2])
    const d = Number(cn[3])
    if (isValidYmd(y, m, d)) return `${y}-${pad2(m)}-${pad2(d)}`
  }

  const monFirst = /\b([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})\b/.exec(text)
  if (monFirst) {
    const monthStr = MONTH_MAP[monFirst[1].toLowerCase()]
    const day = Number(monFirst[2])
    const year = Number(monFirst[3])
    if (monthStr && isValidYmd(year, Number(monthStr), day)) {
      return `${year}-${monthStr}-${pad2(day)}`
    }
  }

  const dayFirst = /\b(\d{1,2})\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})\b/.exec(text)
  if (dayFirst) {
    const monthStr = MONTH_MAP[dayFirst[2].toLowerCase()]
    const day = Number(dayFirst[1])
    const year = Number(dayFirst[3])
    if (monthStr && isValidYmd(year, Number(monthStr), day)) {
      return `${year}-${monthStr}-${pad2(day)}`
    }
  }

  const mdy = /\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/.exec(text)
  if (mdy) {
    const m = Number(mdy[1])
    const d = Number(mdy[2])
    const y = Number(mdy[3])
    if (isValidYmd(y, m, d)) return `${y}-${pad2(m)}-${pad2(d)}`
  }

  return ''
}

function emptyParse(docKind: PublicationDocKind, reason: string): PublicationParseResult {
  return {
    isPublication: false,
    country: '',
    docKind,
    publicationNo: '',
    publicationDate: '',
    applicationNo: '',
    docketNo: '',
    title: '',
    confidence: 0,
    missingFields: ['publicationNo', 'publicationDate'],
    reason,
  }
}

export function parsePublicationFromText(page1Text: string, fileName = ''): PublicationParseResult {
  const raw = page1Text.trim()
  if (!raw) return emptyParse('unknown', 'PDF 第 1 页无可用文字层')

  const normalized = raw.replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ')
  const upper = normalized.toUpperCase()

  const isUsptoNotice =
    (upper.includes('PUBLICATION NOTICE') || upper.includes('NOTICE OF PUBLICATION OF APPLICATION') || upper.includes('NOTICE OF PUBLICATION')) &&
    (upper.includes('UNITED STATES PATENT') || upper.includes('USPTO') || /PUBLICATION\s*NO\.?\s*[:：]?\s*US/i.test(normalized))

  const isUsptoPubFront =
    upper.includes('PATENT APPLICATION PUBLICATION') &&
    (upper.includes('UNITED STATES') || upper.includes('PUB. NO.') || upper.includes('PUB. DATE'))

  if (!isUsptoNotice && !isUsptoPubFront) {
    return emptyParse('not_publication', fileName ? `${fileName} 未命中 USPTO 公布官文文字指纹` : '未命中 USPTO 公布官文文字指纹')
  }

  const docKind: PublicationDocKind = isUsptoNotice ? 'publication_notice' : 'patent_publication'

  const pubNoMatch =
    /(?:Publication\s*No\.?|Pub\.?\s*No\.?)\s*[:：]?\s*(US[-\s]?\d{4}[-/\s]?\d{7}[-\s]?[A-Z]\d?)/i.exec(normalized) ||
    /\b(US[-\s]?(?:20\d{2}|19\d{2})[-/\s]?\d{7}[-\s]?[A-Z]\d?)\b/i.exec(normalized)
  const publicationNo = pubNoMatch ? normalizePublicationNo(pubNoMatch[1]) : ''

  const pubDateMatch =
    /(?:Publication\s*Date|Pub\.?\s*Date)\s*[:：]?\s*(\d{1,2}\/\d{1,2}\/\d{4}|[A-Za-z]{3,9}\.?\s+\d{1,2},?\s+\d{4}|\d{4}[-/.]\d{1,2}[-/.]\d{1,2})/i.exec(normalized) ||
    /(?:\(43\)\s*Pub\.?\s*Date\s*[:：]?\s*)([A-Za-z]{3,9}\.?\s+\d{1,2},?\s+\d{4})/i.exec(normalized)
  const publicationDate = pubDateMatch ? normalizePublicationDate(pubDateMatch[1]) : ''

  const appNoMatch =
    /(?:APPLICATION\s*NUMBER|Appl\.?\s*No\.?)\s*[:：]?\s*(\d{2}\/\d{3},?\d{3})/i.exec(normalized) ||
    /\b(\d{2}\/\d{3},\d{3})\b/.exec(normalized)
  const applicationNo = appNoMatch ? appNoMatch[1] : ''

  const docketMatch =
    /(?:ATTY\.?\s*DOCKET\s*NO\.?(?:\/TITLE)?)\s*[:：]?\s*([A-Z0-9][A-Z0-9._/-]{3,32})/i.exec(normalized) ||
    /\b(P-\d{2}[A-Z0-9-]{4,}|PA\d{6,}[A-Z0-9-]*)\b/i.exec(normalized)
  let docketNo = docketMatch ? docketMatch[1].trim() : ''
  if (/^CONFIRMATION$/i.test(docketNo)) docketNo = ''

  let title = ''
  const titleNoticeMatch = /Title\s*[:：]\s*([^\n\r]+?)(?=\s*(?:Publication\s*No\.?|Pub\.?\s*No\.?|NOTICE\s+OF\s+PUBLICATION|$))/i.exec(normalized)
  if (titleNoticeMatch) {
    title = titleNoticeMatch[1].trim()
  } else {
    const titleFrontMatch = /\(54\)\s*([^\n\r]+?)(?=\s*(?:\(71\)|\(72\)|\(73\)|Publication\s+Classification|$))/i.exec(normalized)
    if (titleFrontMatch) {
      title = titleFrontMatch[1].trim()
    }
  }

  const missingFields: string[] = []
  if (!publicationNo) missingFields.push('publicationNo')
  if (!publicationDate) missingFields.push('publicationDate')

  const confidence = missingFields.length === 0 ? 0.96 : missingFields.length === 1 ? 0.72 : 0.45

  return {
    isPublication: true,
    country: 'US',
    docKind,
    publicationNo,
    publicationDate,
    applicationNo,
    docketNo,
    title,
    confidence,
    missingFields,
    reason: isUsptoNotice ? '命中 USPTO Publication Notice 文字特征' : '命中 USPTO Patent Application Publication 首页文字特征',
  }
}

const PUBLICATION_LLM_SYSTEM_PROMPT = `你是专利国际部官文识别专家。请判断提供的专利官文 PDF 第 1 页内容（以及附带的邮件线索）是否属于「收文公布 / 公开通知 / 专利申请公开文本」业务，并提取关键著录项目。
注意：
1. 不要依赖某家律所的邮件格式，重点以官文 PDF 第 1 页本体内容为准。
2. 严防误判 OA 对比文件：如果该 PDF 是审查意见引用的对比文件/现有技术（例如申请号与邮件主题/正文提到的当前案件不符，或公开年份明显早于当前邮件超过 2 年），必须返回 "isPublication": false, "docKind": "not_publication"。
3. 严防误判非正式公布通知：遇到 NEW OR REVISED PPD NOTICE / NOTICE OF NEW OR REVISED PROJECTED PUBLICATION DATE（预计公开日期变更通知）、Request for Early Publication（请求提前公开）、Filing Receipt（受理通知）等尚未正式公开的通知书，必须返回 "isPublication": false, "docKind": "not_publication"。
4. 如果图片为空白、模糊或页面未清晰展示公开号/公开日，严禁依据邮件线索猜测或杜撰；图片空白时必须返回 "isPublication": false, "docKind": "not_publication", "confidence": 0。
5. 当前重点支持美国 USPTO（PUBLICATION NOTICE / NOTICE OF PUBLICATION OF APPLICATION / Patent Application Publication），同时兼容 EP/WO/JP/KR/CN 等国公布官文。
6. docKind 严格只允许以下枚举值之一："publication_notice" | "patent_publication" | "other_publication" | "not_publication"。
7. 严格只输出一个 JSON 对象，不要输出任何额外解释或 Markdown。字段如下：
{
  "isPublication": true 或 false,
  "country": "US" / "EP" / "WO" / "JP" / "KR" / "CN" / "",
  "docKind": "publication_notice" | "patent_publication" | "other_publication" | "not_publication",
  "publicationNo": "如 US-2025-0296743-A1（无则空字符串）",
  "publicationDate": "YYYY-MM-DD（如 2025-09-25，无则空字符串）",
  "applicationNo": "如 19/082,464（无则空字符串）",
  "docketNo": "外方/我方案号，如 P-25HC1727US（无则空字符串）",
  "title": "专利名称（无则空字符串）",
  "confidence": 0 到 1 之间的小数,
  "reason": "一句话说明判断依据"
}`

export function buildPublicationLlmMessages(input: {
  mode: 'vision' | 'text'
  fileName: string
  emailSubject: string
  emailSender: string
  topReplyText: string
  pdfPageText?: string
  imageDataUrl?: string
}): PublicationLlmMessage[] {
  const emailAppNos = extractUsAppNos(`${input.emailSubject}\n${input.topReplyText}`)
  const contextText = [
    `附件文件名: ${input.fileName}`,
    `邮件主题: ${input.emailSubject}`,
    `发件人: ${input.emailSender}`,
    ...(emailAppNos.length > 0 ? [`邮件提及的本案申请号: ${emailAppNos.join(', ')}（若 PDF 申请号与此不符且为对比文件，请判 isPublication=false）`] : []),
    `最新回复正文摘要: ${input.topReplyText.slice(0, 600)}`,
    input.mode === 'text' && input.pdfPageText
      ? `\nPDF 第 1 页提取文本:\n${input.pdfPageText.slice(0, 5000)}`
      : '\n请直接识别所附图片中的官文第 1 页内容，准确提取公开号（Publication No. / Pub. No.）和公开日（Publication Date / Pub. Date）。',
  ].join('\n')

  if (input.mode === 'vision' && input.imageDataUrl) {
    return [
      { role: 'system', content: PUBLICATION_LLM_SYSTEM_PROMPT },
      {
        role: 'user',
        content: [
          { type: 'text', text: contextText },
          { type: 'image_url', image_url: { url: input.imageDataUrl, detail: 'high' } },
        ],
      },
    ]
  }

  return [
    { role: 'system', content: PUBLICATION_LLM_SYSTEM_PROMPT },
    { role: 'user', content: contextText },
  ]
}

export function parsePublicationLlmJson(rawContent: string): PublicationLlmResult {
  const trimmed = rawContent.trim()
  if (!trimmed) {
    throw new SyntaxError('AI 返回内容为空，请重试')
  }
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  const candidate = fenceMatch ? fenceMatch[1].trim() : trimmed
  const firstBrace = candidate.indexOf('{')
  const lastBrace = candidate.lastIndexOf('}')
  const jsonText = firstBrace >= 0 && lastBrace > firstBrace ? candidate.slice(firstBrace, lastBrace + 1) : candidate

  const parsed = JSON.parse(jsonText) as Record<string, unknown>
  const validKinds = new Set<PublicationDocKind>([
    'publication_notice',
    'patent_publication',
    'other_publication',
    'not_publication',
    'unknown',
  ])
  const rawKind = typeof parsed.docKind === 'string' ? parsed.docKind.trim() : 'unknown'
  const lowerKind = rawKind.toLowerCase()
  const docKind: PublicationDocKind = validKinds.has(rawKind as PublicationDocKind)
    ? (rawKind as PublicationDocKind)
    : lowerKind.includes('notice')
      ? 'publication_notice'
      : (lowerKind.includes('patent') || lowerKind.includes('application')) && lowerKind.includes('pub')
        ? 'patent_publication'
        : parsed.isPublication === true
          ? 'other_publication'
          : 'not_publication'

  const isPublication = Boolean(parsed.isPublication)
  const publicationNo = typeof parsed.publicationNo === 'string' ? normalizePublicationNo(parsed.publicationNo) : ''
  const publicationDate = typeof parsed.publicationDate === 'string' ? normalizePublicationDate(parsed.publicationDate) : ''
  const applicationNo = typeof parsed.applicationNo === 'string' ? parsed.applicationNo.trim() : ''
  const docketNo = typeof parsed.docketNo === 'string' ? parsed.docketNo.trim() : ''
  const title = typeof parsed.title === 'string' ? parsed.title.trim() : ''
  const country = typeof parsed.country === 'string' ? parsed.country.trim().toUpperCase() : (publicationNo.startsWith('US-') ? 'US' : '')
  const rawConf = typeof parsed.confidence === 'number' ? parsed.confidence : Number(parsed.confidence)
  const confidence = Number.isFinite(rawConf) ? Math.min(1, Math.max(0, rawConf)) : (isPublication ? 0.8 : 0.6)
  const reason = typeof parsed.reason === 'string' ? parsed.reason.trim() : ''

  return {
    isPublication,
    country,
    docKind,
    publicationNo,
    publicationDate,
    applicationNo,
    docketNo,
    title,
    confidence,
    reason,
  }
}

export function mergeAttachmentPublicationResults(
  mail: {
    mailid: string
    subject: string
    sender: string
    senderDomain: string
    sentAt: number
    sentTimeText: string
    topReplyText: string
  },
  attachments: PublicationAttachmentAnalysis[]
): PublicationIntakeRow {
  const mailAppNos = extractUsAppNos(`${mail.subject}\n${mail.topReplyText}`)
  const mailAppDigits = new Set(mailAppNos.map(normalizeUsAppDigits).filter(Boolean))
  const refMs = mail.sentAt > 0 ? mail.sentAt : Date.now()
  const TWO_YEARS_MS = 730 * 86_400_000

  // Apply cited prior art ("对比文件") guard on every attachment before merging
  const guardedAttachments: PublicationAttachmentAnalysis[] = attachments.map(att => {
    if (!att.parsed.isPublication) return att

    if (mailAppDigits.size > 0 && att.parsed.applicationNo) {
      const pdfDigits = normalizeUsAppDigits(att.parsed.applicationNo)
      if (pdfDigits && !mailAppDigits.has(pdfDigits)) {
        return {
          ...att,
          parsed: {
            ...att.parsed,
            isPublication: false,
            docKind: 'not_publication',
            confidence: 0,
            reason: `疑似对比文件：PDF 申请号(${att.parsed.applicationNo})与邮件案件(${mailAppNos.join('/')})不符`,
          },
        }
      }
    }

    if (att.parsed.docKind === 'patent_publication' && att.parsed.publicationDate) {
      const pubMs = parseYmdUtcMs(att.parsed.publicationDate)
      if (pubMs !== null && refMs - pubMs > TWO_YEARS_MS) {
        return {
          ...att,
          parsed: {
            ...att.parsed,
            isPublication: false,
            docKind: 'not_publication',
            confidence: 0,
            reason: `疑似历史对比文件：公开日(${att.parsed.publicationDate})早于发信时间超过 2 年`,
          },
        }
      }
    }

    return att
  })

  const pubHits = guardedAttachments.filter(a => a.parsed.isPublication)

  if (pubHits.length === 0) {
    const first = guardedAttachments[0]
    const anyError = guardedAttachments.some(a => Boolean(a.error))
    const rejectedPriorArt = guardedAttachments.find(a => a.parsed.reason.startsWith('疑似'))
    return {
      id: `${mail.mailid}`,
      mailid: mail.mailid,
      subject: mail.subject,
      sender: mail.sender,
      senderDomain: mail.senderDomain,
      sentAt: mail.sentAt,
      sentTimeText: mail.sentTimeText,
      topReplyText: mail.topReplyText,
      country: '',
      docKind: anyError ? 'unknown' : 'not_publication',
      publicationNo: '',
      publicationDate: '',
      applicationNo: '',
      docketNo: '',
      title: '',
      pdfKind: first?.pdfKind ?? 'unknown',
      detectMethod: first?.detectMethod ?? 'rule',
      confidence: 0,
      reviewStatus: anyError ? 'needs-review' : 'not-publication',
      reviewNote: anyError
        ? guardedAttachments.map(a => a.error).filter(Boolean).join('；')
        : (rejectedPriorArt?.parsed.reason || '未在 PDF 附件中识别到本案公布官文'),
      primaryFileName: first?.fileName ?? '',
      attachments: guardedAttachments,
    }
  }

  const sorted = [...pubHits].sort((a, b) => {
    const score = (x: PublicationAttachmentAnalysis): number =>
      (x.parsed.publicationNo ? 4 : 0) +
      (x.parsed.publicationDate ? 4 : 0) +
      (x.parsed.applicationNo ? 2 : 0) +
      (x.pdfKind !== 'unknown' ? 1 : 0) +
      (x.parsed.docKind === 'publication_notice' ? 1 : 0) +
      x.parsed.confidence
    return score(b) - score(a)
  })
  const primary = sorted[0]

  const distinctPubNos = Array.from(new Set(pubHits.map(a => a.parsed.publicationNo).filter(Boolean)))
  const distinctPubDates = Array.from(new Set(pubHits.map(a => a.parsed.publicationDate).filter(Boolean)))

  const refSource = `${mail.subject}\n${mail.topReplyText}`
  const mailPaMatch = /\b(PA\d{6,}[A-Z0-9-]*)\b/i.exec(refSource)
  const mailPMatch = /\b(P-\d{2}[A-Z0-9-]{4,})\b/i.exec(refSource)
  const mergedNo = primary.parsed.publicationNo || distinctPubNos[0] || ''
  const mergedDate = primary.parsed.publicationDate || distinctPubDates[0] || ''
  const mergedAppNo =
    primary.parsed.applicationNo ||
    pubHits.find(a => a.parsed.applicationNo)?.parsed.applicationNo ||
    mailAppNos[0] ||
    ''
  const mergedDocketNo =
    mailPaMatch?.[1]?.toUpperCase() ||
    primary.parsed.docketNo ||
    pubHits.find(a => a.parsed.docketNo)?.parsed.docketNo ||
    mailPMatch?.[1]?.toUpperCase() ||
    ''
  const mergedTitle = primary.parsed.title || pubHits.find(a => a.parsed.title)?.parsed.title || ''
  const mergedCountry = primary.parsed.country || (mergedNo.startsWith('US-') ? 'US' : '')

  let reviewStatus: PublicationReviewStatus = 'needs-review'
  let reviewNote = primary.parsed.reason || ''

  if (distinctPubNos.length > 1 || distinctPubDates.length > 1) {
    reviewStatus = 'conflict'
    const parts: string[] = []
    if (distinctPubNos.length > 1) parts.push(`公开号不一致(${distinctPubNos.join(' vs ')})`)
    if (distinctPubDates.length > 1) parts.push(`公开日不一致(${distinctPubDates.join(' vs ')})`)
    reviewNote = `多份附件交叉校验冲突：${parts.join('，')}`
  } else if (!mergedNo || !mergedDate) {
    reviewStatus = 'needs-review'
    const missing: string[] = []
    if (!mergedNo) missing.push('公开号')
    if (!mergedDate) missing.push('公开日')
    reviewNote = `缺少关键字段：${missing.join('、')}`
  } else if (pubHits.length >= 2) {
    reviewStatus = 'confirmed'
    const hasBodyCrossCheck = pubHits.some(a => a.fileName === '邮件正文')
    const pdfHitCount = pubHits.filter(a => a.fileName !== '邮件正文').length
    if (hasBodyCrossCheck) {
      reviewNote =
        pdfHitCount >= 2
          ? `已通过 ${pdfHitCount} 份附件并与邮件正文交叉校验一致`
          : '已与邮件正文交叉校验一致'
    } else {
      reviewNote = `已通过 ${pubHits.length} 份附件交叉校验一致`
    }
  } else if (primary.parsed.confidence >= 0.85) {
    reviewStatus = 'confirmed'
  } else {
    reviewStatus = 'needs-review'
  }

  return {
    id: `${mail.mailid}`,
    mailid: mail.mailid,
    subject: mail.subject,
    sender: mail.sender,
    senderDomain: mail.senderDomain,
    sentAt: mail.sentAt,
    sentTimeText: mail.sentTimeText,
    topReplyText: mail.topReplyText,
    country: mergedCountry,
    docKind: primary.parsed.docKind,
    publicationNo: mergedNo,
    publicationDate: mergedDate,
    applicationNo: mergedAppNo,
    docketNo: mergedDocketNo,
    title: mergedTitle,
    pdfKind: primary.pdfKind,
    detectMethod: primary.detectMethod,
    confidence: primary.parsed.confidence,
    reviewStatus,
    reviewNote,
    primaryFileName: primary.fileName,
    attachments: guardedAttachments,
  }
}

export function docKindLabel(kind: PublicationDocKind): string {
  switch (kind) {
    case 'publication_notice':
      return '公开通知书'
    case 'patent_publication':
      return '公开文本首页'
    case 'other_publication':
      return '其他公布官文'
    case 'not_publication':
      return '非公布'
    default:
      return '未识别'
  }
}

export function reviewStatusLabel(status: PublicationReviewStatus): string {
  switch (status) {
    case 'confirmed':
      return '已确认'
    case 'conflict':
      return '交叉冲突'
    case 'needs-review':
      return '需复核'
    case 'not-publication':
      return '非公布'
  }
}

const EXPORT_HEADERS = [
  '邮件时间',
  '发件人域名',
  '发件人',
  '邮件主题',
  '国家',
  '文书类型',
  '公开号',
  '公开日',
  '申请号',
  '案号',
  '专利名称',
  'PDF形态',
  '识别方式',
  '复核状态',
  '备注',
  '主附件名',
] as const

function rowToExportCells(row: PublicationIntakeRow): string[] {
  const pdfKindMap: Record<PublicationPdfKind, string> = {
    text: '文字型',
    image: '图片型',
    unknown: '未知',
  }
  const methodMap: Record<PublicationDetectMethod, string> = {
    rule: '规则',
    'llm-text': 'AI文本',
    'llm-vision': '视觉AI',
    manual: '人工修订',
  }
  return [
    row.sentTimeText,
    row.senderDomain,
    row.sender,
    row.subject,
    row.country,
    docKindLabel(row.docKind),
    row.publicationNo,
    row.publicationDate,
    row.applicationNo,
    row.docketNo,
    row.title,
    pdfKindMap[row.pdfKind],
    methodMap[row.detectMethod],
    reviewStatusLabel(row.reviewStatus),
    row.reviewNote,
    row.primaryFileName,
  ]
}

function escapeCsvCell(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`
  }
  return value
}

export function buildPublicationCsv(rows: readonly PublicationIntakeRow[]): string {
  const lines = [
    EXPORT_HEADERS.map(escapeCsvCell).join(','),
    ...rows.map(row => rowToExportCells(row).map(escapeCsvCell).join(',')),
  ]
  return `\uFEFF${lines.join('\r\n')}`
}

export function buildPublicationTsv(rows: readonly PublicationIntakeRow[]): string {
  const clean = (value: string): string => value.replace(/[\t\r\n]+/g, ' ').trim()
  const lines = [
    EXPORT_HEADERS.map(clean).join('\t'),
    ...rows.map(row => rowToExportCells(row).map(clean).join('\t')),
  ]
  return lines.join('\n')
}

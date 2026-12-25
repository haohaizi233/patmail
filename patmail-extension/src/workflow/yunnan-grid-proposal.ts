import type { XlsxSheet } from '../customer/xlsx-table'
import { systemScope } from '../recovery/wal-ledger'
import type { ExpectedAccountScope } from '../shared/connection'
import type {
  YunnanGridContactEntry,
  YunnanGridFileMatchConfidence,
  YunnanGridParsedFileMeta,
  YunnanGridProposalItem,
  YunnanGridProposalReceipt,
} from '../shared/yunnan-grid-proposal-channel'

export const YUNNAN_GRID_DEFAULT_CUSTOMER_NAME = '云南电网'
export const YUNNAN_GRID_DEFAULT_AGENT_NAME = '晏波'
export const YUNNAN_GRID_DEFAULT_PROC_NAME = '案前检索'
export const YUNNAN_GRID_DEFAULT_DUE_DAYS = 3
export const YUNNAN_GRID_FIXED_SEARCH_REPORT_INSTRUCTION =
  '先返检索报告，检索报告中写明是否建议预审及领域、是否有非正风险、检索人及联系方式；如需补资料请在检索报告中说明。'

export const YUNNAN_GRID_SAMPLE_WECHAT_TEXT = [
  '您好，请查收发明专利新申请1件，申请人：云南电网有限责任公司，案件名称：一种极端气象典型场景库生成方法及系统，发明人及技术联系人：张聪通18314120314，邮箱：zcongtong@163.com。',
  '本来要求12月底受理，处理完之前那些急结算和受理的案件后，请优先处理一下这件。',
  YUNNAN_GRID_FIXED_SEARCH_REPORT_INSTRUCTION,
].join('\n')

export const YUNNAN_GRID_PATENT_TYPES = ['发明', '实用新型', '外观设计'] as const
export const YUNNAN_GRID_PROC_OPTIONS = ['案前检索', '新申请', '不分配'] as const

export interface YunnanGridParseOptions {
  baseDate?: Date
  defaultCustomerName?: string
  defaultAgentName?: string
  defaultProcName?: string
  defaultDueDays?: number
  fixedInstruction?: string
  includeSearchReport?: boolean
}

export interface YunnanGridProposalDeskSnapshot {
  version: 1
  savedAt: number
  rawText: string
  customerName: string
  defaultAgentName: string
  defaultProcName: string
  defaultDueDays: number
  fixedInstruction: string
  includeSearchReport: boolean
  bindContact: boolean
  bindContactExplicit?: boolean
  items: YunnanGridProposalItem[]
  selectedIds: string[]
  receipts: Record<string, YunnanGridProposalReceipt>
  statusMessage: string
}

function asText(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' || typeof value === 'boolean') return String(value).trim()
  return ''
}

function isRec(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function formatYmd(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function rollWeekendToMonday(date: Date): Date {
  const next = new Date(date.getFullYear(), date.getMonth(), date.getDate())
  const day = next.getDay()
  if (day === 6) next.setDate(next.getDate() + 2)
  else if (day === 0) next.setDate(next.getDate() + 1)
  return next
}

/**
 * Default due date: today + N business days (skipping Saturday/Sunday).
 */
export function computeYunnanGridDueDate(
  baseDate: Date = new Date(),
  offsetDays: number = YUNNAN_GRID_DEFAULT_DUE_DAYS
): string {
  const safeDays = Number.isFinite(offsetDays) && offsetDays >= 0 ? Math.floor(offsetDays) : YUNNAN_GRID_DEFAULT_DUE_DAYS
  const target = new Date(baseDate.getFullYear(), baseDate.getMonth(), baseDate.getDate())
  if (safeDays === 0) {
    return formatYmd(rollWeekendToMonday(target))
  }
  let added = 0
  while (added < safeDays) {
    target.setDate(target.getDate() + 1)
    const day = target.getDay()
    if (day !== 0 && day !== 6) {
      added += 1
    }
  }
  return formatYmd(target)
}

export function normalizeCompareText(value: string): string {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\-_—·.,，。；;、：:()（）【】[\]「」『』《》"'“”‘’!?！？/\\]+/g, '')
    .trim()
}

export function buildYunnanGridBusinessKey(customerName: string, patentTitle: string): string {
  const normCustomer = normalizeCompareText(customerName || YUNNAN_GRID_DEFAULT_CUSTOMER_NAME)
  const normTitle = normalizeCompareText(patentTitle)
  if (!normTitle) return ''
  return `${normCustomer}::${normTitle}`
}

export function normalizeYunnanGridPatentType(raw: string): string {
  const t = raw.trim()
  if (t.includes('发明')) return '发明'
  if (t.includes('实用')) return '实用新型'
  if (t.includes('外观')) return '外观设计'
  return '发明'
}

export function splitApplicantNames(raw: string): string[] {
  const clean = raw.replace(/\s+/g, ' ').trim()
  if (!clean) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of clean.split(/[;；、,，\n]+/)) {
    const item = part.trim().replace(/[。；;，,]+$/, '').trim()
    if (!item || seen.has(item)) continue
    seen.add(item)
    out.push(item)
  }
  return out
}

export function buildYunnanGridCaseRemark(input: {
  contactLabel?: string
  contactName: string
  contactPhone: string
  contactEmail: string
  contacts?: YunnanGridContactEntry[]
  extraTechPhone?: string
  fixedInstruction?: string
}): string {
  const instruction = (input.fixedInstruction ?? YUNNAN_GRID_FIXED_SEARCH_REPORT_INSTRUCTION).trim()
  const extraTechPhone = (input.extraTechPhone ?? '').trim()
  const list = Array.isArray(input.contacts)
    ? input.contacts.filter(c => c && (c.name.trim() || c.phone.trim() || c.email.trim()))
    : []

  if (list.length > 0) {
    const contactParts: string[] = []
    let hasTechPhone = false
    for (const c of list) {
      const label = (c.role || '发明人及技术联系人').replace(/[：:]\s*$/, '').trim()
      const namePhone = `${c.name.trim()}${c.phone.trim()}`.trim()
      if (extraTechPhone && c.phone.trim() === extraTechPhone) hasTechPhone = true
      if (namePhone) contactParts.push(`${label}：${namePhone}`)
      if (c.email.trim()) contactParts.push(`邮箱：${c.email.trim()}`)
    }
    if (extraTechPhone && !hasTechPhone) {
      contactParts.push(`技术联系人电话：${extraTechPhone}`)
    }
    const prefix = contactParts.length > 0 ? `${contactParts.join('，')}。` : ''
    return `${prefix}${instruction}`
  }

  const label = (input.contactLabel || '发明人及技术联系人').replace(/[：:]\s*$/, '').trim()
  const name = input.contactName.trim()
  const phone = input.contactPhone.trim()
  const email = input.contactEmail.trim()

  const contactParts: string[] = []
  const namePhone = `${name}${phone}`.trim()
  if (namePhone) contactParts.push(`${label}：${namePhone}`)
  if (email) contactParts.push(`邮箱：${email}`)
  if (extraTechPhone && extraTechPhone !== phone) {
    contactParts.push(`技术联系人电话：${extraTechPhone}`)
  }

  const prefix = contactParts.length > 0 ? `${contactParts.join('，')}。` : ''
  return `${prefix}${instruction}`
}

function buildWarnings(item: {
  patentTitle: string
  applicantNames: string[]
  contactName: string
  contactPhone: string
  contactEmail: string
  matchedFileId: string
}): string[] {
  const warnings: string[] = []
  if (!item.patentTitle.trim()) warnings.push('缺少案件名称')
  if (item.applicantNames.length === 0) warnings.push('缺少申请人')
  if (!item.contactName.trim()) warnings.push('缺少技术联系人')
  if (!item.contactPhone.trim() && !item.contactEmail.trim()) warnings.push('缺少联系人电话/邮箱')
  if (!item.matchedFileId) warnings.push('待匹配技术交底书文件')
  return warnings
}

function extractFieldUntilDelimiter(text: string, labelPattern: RegExp): string {
  const match = labelPattern.exec(text)
  if (!match) return ''
  return match[1].replace(/[。；;，,\s]+$/, '').trim()
}

function detectPatentTypeFromText(text: string): string {
  const explicit = /(?:专利类型|申请类型)[：:]\s*(发明专利|实用新型专利|外观设计专利|发明|实用新型|外观设计|外观)/.exec(text)
  if (explicit) return normalizeYunnanGridPatentType(explicit[1])
  if (/实用新型/.test(text)) return '实用新型'
  if (/外观设计/.test(text)) return '外观设计'
  if (/发明专利|发明/.test(text)) return '发明'
  return ''
}

const TITLE_LABEL_RE = /(?:案件名称|专利名称|发明创造名称|发明名称)[：:]/
const HEADER_FIELD_RE = /(?:(?:第一)?申请人(?:名称)?|发明人(?:及技术联系人|及联系人)?|技术联系人(?:电话|手机)?|院内联系人|联系人(?:电话|手机)?|专利类型|申请类型)[：:]/
const INLINE_AFTER_TITLE_FIELD_RE = /(?:[，,；;。]\s*)?(?:(?:第一)?申请人(?:名称)?|发明人(?:及技术联系人|及联系人)?|技术联系人(?:电话|手机)?|院内联系人|联系人(?:电话|手机)?|电子邮箱|邮箱|联系电话|电话|手机|专利类型|申请类型)[：:]/
const LIST_MARKER_RE = /^\s*(?:\d+[.、)）]\s*|[（(]\d+[)）]\s*|[①②③④⑤⑥⑦⑧⑨⑩]\s*|[-•·]\s*)/

function isNonTitleStopLine(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed) return true
  if (/^(?:要求|备注|说明|注意|时间要求|受理要求|申请要求|申请人|第一申请人|发明人(?:及技术联系人|及联系人)?|技术联系人(?:电话|手机)?|院内联系人|联系人(?:电话|手机)?|电子邮箱|邮箱|联系电话|电话|手机|专利类型|申请类型|客户|配案|承办|绝限|交底书|附件|项目名称|项目|单位)[：:]/.test(trimmed)) {
    return true
  }
  if (/^(?:您好|你好|先返检索报告|本来要求|请优先|麻烦|谢谢|感谢|辛苦|收到|请查收|请尽快|尽快|以上|附件|注[：:\s]|PS[：:\s])/i.test(trimmed)) {
    return true
  }
  if (/先返检索报告|请优先|请尽快|非正风险/.test(trimmed)) {
    return true
  }
  if (/^(?:1[3-9]\d{9}|\d{3,4}-\d{7,8}|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})$/.test(trimmed)) {
    return true
  }
  if (!LIST_MARKER_RE.test(trimmed) && /，.*[。！!？?]$/.test(trimmed)) {
    return true
  }
  return false
}

function cleanTitleLine(raw: string): string {
  return raw
    .replace(LIST_MARKER_RE, '')
    .replace(/[。；;，,\s]+$/, '')
    .trim()
}

function mergeContactEntries(entries: YunnanGridContactEntry[]): YunnanGridContactEntry[] {
  const out: YunnanGridContactEntry[] = []
  const byName = new Map<string, YunnanGridContactEntry>()
  for (const raw of entries) {
    const name = raw.name.trim()
    const phone = raw.phone.trim()
    const email = raw.email.trim()
    if (!name) continue
    const existing = byName.get(name)
    if (existing) {
      if (!existing.phone && phone) existing.phone = phone
      if (!existing.email && email) existing.email = email
      if (existing.role !== raw.role) existing.role = '发明人及技术联系人'
      continue
    }
    const next: YunnanGridContactEntry = { role: raw.role, name, phone, email }
    byName.set(name, next)
    out.push(next)
  }
  return out
}

function parseContactSegment(segment: string): { name: string; phone: string; email: string } {
  const emailMatch = /([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/.exec(segment)
  const email = emailMatch ? emailMatch[1].trim() : ''

  const phoneMatch = /(?<!\d)(1[3-9]\d{9})(?!\d)/.exec(segment)
    ?? /(?<!\d)(\d{3,4}-\d{7,8})(?!\d)/.exec(segment)
  const phone = phoneMatch ? phoneMatch[1].trim() : ''

  let cleaned = segment
  if (email) cleaned = cleaned.replace(email, '')
  cleaned = cleaned.replace(/[,，、\s]*(?:电子)?邮箱[：:]?\s*/g, '')
  if (phone) cleaned = cleaned.replace(phone, '')
  cleaned = cleaned.replace(/[,，、\s]*(?:电话|手机|联系电话)[：:]?\s*/g, '')
  cleaned = cleaned.replace(/[()（）【】[\]]+/g, ' ').replace(/[,，、。；;\s]+/g, ' ').trim()
  const token = cleaned.split(/\s+/)[0] ?? ''
  const name = token && !/^(?:无|待定|暂无)$/.test(token) ? token : ''
  return { name, phone, email }
}

function extractContactsFromText(text: string): {
  contacts: YunnanGridContactEntry[]
  extraTechPhone: string
  primaryLabel: string
  primaryName: string
  primaryPhone: string
  primaryEmail: string
} {
  const entries: YunnanGridContactEntry[] = []
  const labelStop = '(?=(?:[，,；;。\\n]\\s*)?(?:发明人(?:及技术联系人|及联系人)?|技术联系人(?:电话|手机)?|院内联系人|联系人(?:电话|手机)?|(?:第一)?申请人(?:名称)?|案件名称|专利名称|发明创造名称|发明名称|要求|备注|说明|专利类型|申请类型)[：:]|\\n[ \\t]*\\n|[。；;]|$)'
  const fieldRe = new RegExp(
    `(发明人及技术联系人|发明人及联系人|技术联系人|院内联系人|联系人|发明人)[：:]\\s*([\\s\\S]*?)${labelStop}`,
    'g'
  )

  let m: RegExpExecArray | null
  while ((m = fieldRe.exec(text)) !== null) {
    const rawLabel = m[1].trim()
    const rawSeg = m[2].replace(/\n/g, ' ').trim()
    if (!rawSeg) continue
    // Skip standalone "技术联系人电话：" handled below
    const nextChar = text.slice(m.index + rawLabel.length, m.index + rawLabel.length + 2)
    if (nextChar === '电话' || nextChar === '手机') continue

    const parsed = parseContactSegment(rawSeg)
    if (!parsed.name) continue
    const role: YunnanGridContactEntry['role'] =
      rawLabel === '发明人及技术联系人' || rawLabel === '发明人及联系人'
        ? '发明人及技术联系人'
        : rawLabel === '发明人'
          ? '发明人'
          : '技术联系人'
    entries.push({
      role,
      name: parsed.name,
      phone: parsed.phone,
      email: parsed.email,
    })
  }

  const techPhoneMatch = /(?:技术联系人(?:电话|手机)|院内联系人(?:电话|手机))[：:]\s*(1[3-9]\d{9}|\d{3,4}-\d{7,8})/.exec(text)
  const extraTechPhone = techPhoneMatch ? techPhoneMatch[1].trim() : ''

  const merged = mergeContactEntries(entries)
  if (merged.length > 0) {
    const first = merged[0]
    return {
      contacts: merged,
      extraTechPhone,
      primaryLabel: first.role,
      primaryName: first.name,
      primaryPhone: first.phone,
      primaryEmail: first.email,
    }
  }

  // Fallback for texts with phone/email only (no name label match)
  const emailMatch = /([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/.exec(text)
  const phoneMatch = /(?<!\d)(1[3-9]\d{9})(?!\d)/.exec(text)
    ?? /(?<!\d)(\d{3,4}-\d{7,8})(?!\d)/.exec(text)
  const primaryPhone = extraTechPhone || (phoneMatch ? phoneMatch[1].trim() : '')
  const primaryEmail = emailMatch ? emailMatch[1].trim() : ''
  return {
    contacts: [],
    extraTechPhone,
    primaryLabel: '发明人及技术联系人',
    primaryName: '',
    primaryPhone,
    primaryEmail,
  }
}

function hasTitleHint(s: string): boolean {
  return TITLE_LABEL_RE.test(s) || /[《「“][^》」”\n]{4,80}[》」”]/.test(s)
}

function hasHeaderHint(s: string): boolean {
  return HEADER_FIELD_RE.test(s)
}

function splitEntrustmentGroups(rawText: string): string[] {
  const normalized = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\u00a0/g, ' ').trim()
  if (!normalized) return []

  const sections = normalized
    .split(/\n\s*[-=_]{3,}\s*\n/)
    .map(s => s.trim())
    .filter(Boolean)

  const rawParagraphs: string[] = []
  for (const section of sections) {
    const byBlankLine = section
      .split(/\n[ \t]*\n+/)
      .map(s => s.trim())
      .filter(Boolean)
    for (const para of byBlankLine) {
      const byGreeting = para
        .split(/(?=(?:^|\n)\s*您好[，,\s]*请查收)/)
        .map(s => s.trim())
        .filter(Boolean)
      rawParagraphs.push(...byGreeting)
    }
  }

  const groups: string[] = []
  for (const p of rawParagraphs) {
    if (groups.length > 0 && !hasTitleHint(p) && !hasHeaderHint(p)) {
      groups[groups.length - 1] = `${groups[groups.length - 1]}\n${p}`
    } else if (
      groups.length > 0 &&
      !hasTitleHint(groups[groups.length - 1]) &&
      hasHeaderHint(groups[groups.length - 1]) &&
      hasTitleHint(p) &&
      !hasHeaderHint(p)
    ) {
      groups[groups.length - 1] = `${groups[groups.length - 1]}\n${p}`
    } else {
      groups.push(p)
    }
  }

  return groups
}

function extractMultiLineTitles(text: string): { titles: string[]; metaText: string } | null {
  const lines = text.split('\n')
  const lineRe = /^(.*?)(?:案件名称|专利名称|发明创造名称|发明名称)[：:](.*)$/
  let labelIdx = -1
  let match: RegExpExecArray | null = null
  for (let i = 0; i < lines.length; i += 1) {
    const m = lineRe.exec(lines[i])
    if (m) {
      labelIdx = i
      match = m
      break
    }
  }
  if (labelIdx === -1 || !match) return null

  const prefix = match[1].trim()
  const rest = match[2].trim()
  if (INLINE_AFTER_TITLE_FIELD_RE.test(rest)) return null

  const titles: string[] = []
  const consumed = new Set<number>([labelIdx])
  if (rest) {
    const first = cleanTitleLine(rest)
    if (first) titles.push(first)
  }

  for (let j = labelIdx + 1; j < lines.length; j += 1) {
    const trimmed = lines[j].trim()
    if (!trimmed) break
    if (TITLE_LABEL_RE.test(trimmed) || isNonTitleStopLine(trimmed)) break
    const cleaned = cleanTitleLine(trimmed)
    if (!cleaned) break
    titles.push(cleaned)
    consumed.add(j)
  }

  if (titles.length === 0) return null

  const metaLines: string[] = []
  for (let k = 0; k < lines.length; k += 1) {
    if (k === labelIdx) {
      if (prefix) metaLines.push(prefix)
      continue
    }
    if (!consumed.has(k)) {
      metaLines.push(lines[k])
    }
  }

  return {
    titles,
    metaText: metaLines.join('\n').trim(),
  }
}

interface SharedHeaderDefaults {
  patentType: string
  applicantNames: string[]
  contactLabel: string
  contactName: string
  contactPhone: string
  contactEmail: string
  contacts: YunnanGridContactEntry[]
  extraTechPhone: string
}

function parseSingleWechatBlock(
  block: string,
  index: number,
  options: Required<Pick<YunnanGridParseOptions, 'baseDate' | 'defaultCustomerName' | 'defaultAgentName' | 'defaultProcName' | 'defaultDueDays' | 'fixedInstruction' | 'includeSearchReport'>>,
  shared?: SharedHeaderDefaults,
  titleOverride?: string
): YunnanGridProposalItem {
  const text = block.replace(/\u00a0/g, ' ').trim()

  const patentTitle = titleOverride !== undefined
    ? titleOverride.trim()
    : (
        extractFieldUntilDelimiter(text, /(?:案件名称|专利名称|发明创造名称|发明名称)[：:]\s*([^\n，,；;。]+)/)
        || extractFieldUntilDelimiter(text, /[《「“]([^》」”\n]{4,80})[》」”]/)
      )

  const detectedType = detectPatentTypeFromText(text)
  const patentType = detectedType || shared?.patentType || '发明'

  const applicantRaw = extractFieldUntilDelimiter(text, /(?:第一)?申请人(?:名称)?[：:]\s*([^\n，,；;。]+)/)
  const parsedApplicants = splitApplicantNames(applicantRaw)
  const applicantNames = parsedApplicants.length > 0
    ? parsedApplicants
    : (shared?.applicantNames.length ? [...shared.applicantNames] : [options.defaultCustomerName])

  const extracted = extractContactsFromText(text)
  const contacts = extracted.contacts.length > 0
    ? extracted.contacts
    : (shared?.contacts.length ? shared.contacts.map(c => ({ ...c })) : [])
  const extraTechPhone = extracted.extraTechPhone || shared?.extraTechPhone || ''
  const contactLabel = extracted.primaryName || extracted.primaryPhone || extracted.primaryEmail
    ? extracted.primaryLabel
    : (shared?.contactLabel || '发明人及技术联系人')
  const contactName = extracted.primaryName || shared?.contactName || ''
  const contactPhone = extracted.primaryPhone || shared?.contactPhone || ''
  const contactEmail = extracted.primaryEmail || shared?.contactEmail || ''

  const extraLines: string[] = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    if (/先返检索报告/.test(trimmed)) continue
    if (/^您好[，,\s]*请查收/.test(trimmed)) continue
    if (/(?:案件名称|专利名称|发明创造名称|发明名称)[：:]/.test(trimmed)) continue
    extraLines.push(trimmed)
  }
  const extraNote = extraLines.join(' ')

  const isInvention = patentType === '发明'
  const dueDate = computeYunnanGridDueDate(options.baseDate, options.defaultDueDays)
  const customerName = options.defaultCustomerName
  const remark = buildYunnanGridCaseRemark({
    contactLabel,
    contactName,
    contactPhone,
    contactEmail,
    contacts,
    extraTechPhone,
    fixedInstruction: options.fixedInstruction,
  })
  const businessKey = buildYunnanGridBusinessKey(customerName, patentTitle) || `yn-${index + 1}`

  const warnings = buildWarnings({
    patentTitle,
    applicantNames,
    contactName,
    contactPhone,
    contactEmail,
    matchedFileId: '',
  })

  return {
    id: `yn-${index + 1}-${businessKey.slice(-12)}`,
    businessKey,
    patentTitle,
    patentType,
    customerName,
    applicantNames,
    contactLabel,
    contactName,
    contactPhone,
    contactEmail,
    contacts,
    ...(extraTechPhone ? { extraContactPhone: extraTechPhone } : {}),
    agentName: options.defaultAgentName,
    procName: options.defaultProcName,
    dueDate,
    isEssenceExam: isInvention,
    isAheadPub: isInvention,
    isFeeReduce: false,
    isFeeMonitor: true,
    remark,
    extraNote,
    includeSearchReport: options.includeSearchReport,
    matchedFileId: '',
    matchedFileName: '',
    matchConfidence: 'unmatched',
    matchScore: 0,
    checkStatus: 'pending',
    checkMessage: '',
    existingCount: 0,
    warnings,
  }
}

export function parseYunnanGridWechatBatch(
  rawText: string,
  options: YunnanGridParseOptions = {}
): YunnanGridProposalItem[] {
  const resolved = {
    baseDate: options.baseDate ?? new Date(),
    defaultCustomerName: (options.defaultCustomerName ?? YUNNAN_GRID_DEFAULT_CUSTOMER_NAME).trim() || YUNNAN_GRID_DEFAULT_CUSTOMER_NAME,
    defaultAgentName: (options.defaultAgentName ?? YUNNAN_GRID_DEFAULT_AGENT_NAME).trim() || YUNNAN_GRID_DEFAULT_AGENT_NAME,
    defaultProcName: (options.defaultProcName ?? YUNNAN_GRID_DEFAULT_PROC_NAME).trim() || YUNNAN_GRID_DEFAULT_PROC_NAME,
    defaultDueDays: options.defaultDueDays ?? YUNNAN_GRID_DEFAULT_DUE_DAYS,
    fixedInstruction: (options.fixedInstruction ?? YUNNAN_GRID_FIXED_SEARCH_REPORT_INSTRUCTION).trim() || YUNNAN_GRID_FIXED_SEARCH_REPORT_INSTRUCTION,
    includeSearchReport: options.includeSearchReport ?? true,
  }

  const groups = splitEntrustmentGroups(rawText)
  if (groups.length === 0) return []

  const items: YunnanGridProposalItem[] = []
  for (const group of groups) {
    const titleMatches = [...group.matchAll(/(?:^|[\n，,；;。、\s])(?:案件名称|专利名称|发明创造名称|发明名称)[：:]/g)]
    if (titleMatches.length > 1) {
      const subBlocks = group
        .split(/\n(?=\s*(?:\d+[.、）)]\s*|[（(]\d+[)）]\s*|案件\s*\d+[：:\s]|(?:案件名称|专利名称|发明创造名称|发明名称)[：:]))/)
        .map(s => s.trim())
        .filter(Boolean)

      let shared: SharedHeaderDefaults | undefined
      const caseBlocks: string[] = []
      for (const block of subBlocks) {
        const hasTitle = TITLE_LABEL_RE.test(block)
        if (!hasTitle && subBlocks.length > 1 && HEADER_FIELD_RE.test(block)) {
          const c = extractContactsFromText(block)
          const appRaw = extractFieldUntilDelimiter(block, /(?:第一)?申请人(?:名称)?[：:]\s*([^\n，,；;。]+)/)
          shared = {
            patentType: detectPatentTypeFromText(block) || shared?.patentType || '',
            applicantNames: splitApplicantNames(appRaw).length ? splitApplicantNames(appRaw) : (shared?.applicantNames ?? []),
            contactLabel: c.primaryLabel || shared?.contactLabel || '发明人及技术联系人',
            contactName: c.primaryName || shared?.contactName || '',
            contactPhone: c.primaryPhone || shared?.contactPhone || '',
            contactEmail: c.primaryEmail || shared?.contactEmail || '',
            contacts: c.contacts.length > 0 ? c.contacts : (shared?.contacts ?? []),
            extraTechPhone: c.extraTechPhone || shared?.extraTechPhone || '',
          }
          continue
        }
        caseBlocks.push(block)
      }

      for (let i = 0; i < caseBlocks.length; i += 1) {
        const item = parseSingleWechatBlock(caseBlocks[i], items.length, resolved, shared)
        if (i === 0 && !shared) {
          shared = {
            patentType: item.patentType,
            applicantNames: [...item.applicantNames],
            contactLabel: item.contactLabel,
            contactName: item.contactName,
            contactPhone: item.contactPhone,
            contactEmail: item.contactEmail,
            contacts: item.contacts ? item.contacts.map(c => ({ ...c })) : [],
            extraTechPhone: item.extraContactPhone || '',
          }
        }
        items.push(item)
      }
      continue
    }

    const multi = extractMultiLineTitles(group)
    if (multi && multi.titles.length >= 1) {
      for (const title of multi.titles) {
        items.push(parseSingleWechatBlock(multi.metaText, items.length, resolved, undefined, title))
      }
      continue
    }

    items.push(parseSingleWechatBlock(group, items.length, resolved))
  }

  return items
}

export function createItemFromDisclosureMeta(
  meta: YunnanGridParsedFileMeta,
  index: number,
  options: YunnanGridParseOptions = {}
): YunnanGridProposalItem {
  const defaultCustomerName = (options.defaultCustomerName ?? YUNNAN_GRID_DEFAULT_CUSTOMER_NAME).trim() || YUNNAN_GRID_DEFAULT_CUSTOMER_NAME
  const defaultAgentName = (options.defaultAgentName ?? YUNNAN_GRID_DEFAULT_AGENT_NAME).trim() || YUNNAN_GRID_DEFAULT_AGENT_NAME
  const defaultProcName = (options.defaultProcName ?? YUNNAN_GRID_DEFAULT_PROC_NAME).trim() || YUNNAN_GRID_DEFAULT_PROC_NAME
  const defaultDueDays = options.defaultDueDays ?? YUNNAN_GRID_DEFAULT_DUE_DAYS
  const fixedInstruction = (options.fixedInstruction ?? YUNNAN_GRID_FIXED_SEARCH_REPORT_INSTRUCTION).trim() || YUNNAN_GRID_FIXED_SEARCH_REPORT_INSTRUCTION

  const patentTitle = meta.extractedTitle || meta.candidateTitleFromName || meta.name.replace(/\.[^.]+$/, '')
  const patentType = meta.extractedPatentType || '发明'
  const isInvention = patentType === '发明'
  const applicantNames = meta.extractedApplicants.length > 0 ? [...meta.extractedApplicants] : [defaultCustomerName]
  const contactName = meta.extractedContact?.name ?? ''
  const contactPhone = meta.extractedContact?.phone ?? ''
  const contactEmail = meta.extractedContact?.email ?? ''
  const businessKey = buildYunnanGridBusinessKey(defaultCustomerName, patentTitle) || `yn-file-${index + 1}`

  return {
    id: `yn-file-${index + 1}-${businessKey.slice(-12)}`,
    businessKey,
    patentTitle,
    patentType,
    customerName: defaultCustomerName,
    applicantNames,
    contactLabel: '发明人及技术联系人',
    contactName,
    contactPhone,
    contactEmail,
    contacts: contactName
      ? [{ role: '发明人及技术联系人', name: contactName, phone: contactPhone, email: contactEmail }]
      : [],
    agentName: defaultAgentName,
    procName: defaultProcName,
    dueDate: computeYunnanGridDueDate(options.baseDate ?? new Date(), defaultDueDays),
    isEssenceExam: isInvention,
    isAheadPub: isInvention,
    isFeeReduce: false,
    isFeeMonitor: true,
    remark: buildYunnanGridCaseRemark({
      contactLabel: '发明人及技术联系人',
      contactName,
      contactPhone,
      contactEmail,
      fixedInstruction,
    }),
    extraNote: '',
    includeSearchReport: options.includeSearchReport ?? true,
    matchedFileId: meta.id,
    matchedFileName: meta.name,
    matchConfidence: meta.extractedTitle ? 'exact_docx' : 'exact_filename',
    matchScore: meta.extractedTitle ? 100 : 95,
    checkStatus: 'pending',
    checkMessage: '',
    existingCount: 0,
    warnings: buildWarnings({
      patentTitle,
      applicantNames,
      contactName,
      contactPhone,
      contactEmail,
      matchedFileId: meta.id,
    }),
  }
}

function bigramDice(a: string, b: string): number {
  if (!a || !b) return 0
  if (a === b) return 1
  if (a.length < 2 || b.length < 2) return 0
  const mapA = new Map<string, number>()
  for (let i = 0; i < a.length - 1; i += 1) {
    const bg = a.slice(i, i + 2)
    mapA.set(bg, (mapA.get(bg) ?? 0) + 1)
  }
  let intersection = 0
  for (let i = 0; i < b.length - 1; i += 1) {
    const bg = b.slice(i, i + 2)
    const count = mapA.get(bg) ?? 0
    if (count > 0) {
      intersection += 1
      mapA.set(bg, count - 1)
    }
  }
  return (2 * intersection) / ((a.length - 1) + (b.length - 1))
}

function scoreTitleAgainstFile(
  itemTitle: string,
  file: YunnanGridParsedFileMeta
): { score: number; confidence: YunnanGridFileMatchConfidence } {
  const normItem = normalizeCompareText(itemTitle)
  if (!normItem) return { score: 0, confidence: 'unmatched' }

  const normDocx = normalizeCompareText(file.extractedTitle)
  const normFile = normalizeCompareText(file.candidateTitleFromName)
  const normRawName = normalizeCompareText(file.name.replace(/\.[^.]+$/, ''))

  if (normDocx && normDocx === normItem) return { score: 100, confidence: 'exact_docx' }
  if (normFile && normFile === normItem) return { score: 95, confidence: 'exact_filename' }
  if (normRawName && normRawName === normItem) return { score: 94, confidence: 'exact_filename' }

  for (const candidate of [normDocx, normFile, normRawName]) {
    if (!candidate) continue
    if (candidate.includes(normItem) || normItem.includes(candidate)) {
      const ratio = Math.min(candidate.length, normItem.length) / Math.max(candidate.length, normItem.length)
      const score = Math.round(75 + ratio * 15)
      return { score, confidence: 'substring' }
    }
  }

  let bestDice = 0
  for (const candidate of [normDocx, normFile, normRawName]) {
    if (!candidate) continue
    const d = bigramDice(normItem, candidate)
    if (d > bestDice) bestDice = d
  }
  if (bestDice >= 0.45) {
    return { score: Math.min(74, Math.round(45 + (bestDice - 0.45) * 53)), confidence: 'fuzzy' }
  }
  return { score: 0, confidence: 'unmatched' }
}

function backfillItemFromFile(
  item: YunnanGridProposalItem,
  file: YunnanGridParsedFileMeta,
  confidence: YunnanGridFileMatchConfidence,
  score: number
): YunnanGridProposalItem {
  const patentTitle = item.patentTitle || file.extractedTitle || file.candidateTitleFromName
  const patentType = item.patentType || file.extractedPatentType || '发明'
  const isInvention = patentType === '发明'
  const hasOnlyDefaultApplicant =
    item.applicantNames.length === 0 ||
    (item.applicantNames.length === 1 && item.applicantNames[0] === item.customerName)
  const applicantNames =
    hasOnlyDefaultApplicant && file.extractedApplicants.length > 0
      ? [...file.extractedApplicants]
      : item.applicantNames
  const contactName = item.contactName || file.extractedContact?.name || ''
  const contactPhone = item.contactPhone || file.extractedContact?.phone || ''
  const contactEmail = item.contactEmail || file.extractedContact?.email || ''

  const updated: YunnanGridProposalItem = {
    ...item,
    patentTitle,
    patentType,
    isEssenceExam: item.patentType ? item.isEssenceExam : isInvention,
    isAheadPub: item.patentType ? item.isAheadPub : isInvention,
    applicantNames,
    contactName,
    contactPhone,
    contactEmail,
    businessKey: buildYunnanGridBusinessKey(item.customerName, patentTitle) || item.businessKey,
    matchedFileId: file.id,
    matchedFileName: file.name,
    matchConfidence: confidence,
    matchScore: score,
  }
  updated.warnings = buildWarnings(updated)
  return updated
}

export function matchYunnanGridFilesToItems(
  items: readonly YunnanGridProposalItem[],
  files: readonly YunnanGridParsedFileMeta[]
): YunnanGridProposalItem[] {
  const fileById = new Map(files.map(f => [f.id, f]))
  const usedFileIds = new Set<string>()
  const result: YunnanGridProposalItem[] = items.map((item): YunnanGridProposalItem => {
    if (item.matchConfidence === 'manual' && item.matchedFileId && fileById.has(item.matchedFileId)) {
      usedFileIds.add(item.matchedFileId)
      return { ...item }
    }
    return {
      ...item,
      matchedFileId: '',
      matchedFileName: '',
      matchConfidence: 'unmatched',
      matchScore: 0,
    }
  })

  // Build candidate pairs sorted by descending score
  const pairs: Array<{ itemIdx: number; fileId: string; score: number; confidence: YunnanGridFileMatchConfidence }> = []
  for (let i = 0; i < result.length; i += 1) {
    if (result[i].matchConfidence === 'manual' && result[i].matchedFileId) continue
    for (const file of files) {
      if (usedFileIds.has(file.id)) continue
      const scored = scoreTitleAgainstFile(result[i].patentTitle, file)
      if (scored.score > 0) {
        pairs.push({ itemIdx: i, fileId: file.id, score: scored.score, confidence: scored.confidence })
      }
    }
  }
  pairs.sort((a, b) => b.score - a.score)

  const matchedItemIdxs = new Set<number>()
  for (const pair of pairs) {
    if (matchedItemIdxs.has(pair.itemIdx) || usedFileIds.has(pair.fileId)) continue
    const file = fileById.get(pair.fileId)
    if (!file) continue
    result[pair.itemIdx] = backfillItemFromFile(result[pair.itemIdx], file, pair.confidence, pair.score)
    matchedItemIdxs.add(pair.itemIdx)
    usedFileIds.add(pair.fileId)
  }

  // Single-item + single-unmatched-file convenience fallback
  const remainingItems = result
    .map((item, idx) => ({ item, idx }))
    .filter(({ item, idx }) => !matchedItemIdxs.has(idx) && item.matchConfidence !== 'manual')
  const remainingFiles = files.filter(f => !usedFileIds.has(f.id))
  if (remainingItems.length === 1 && remainingFiles.length === 1) {
    const target = remainingItems[0]
    const file = remainingFiles[0]
    result[target.idx] = backfillItemFromFile(result[target.idx], file, 'single_fallback', 40)
  } else {
    for (const { idx } of remainingItems) {
      result[idx].warnings = buildWarnings(result[idx])
    }
  }

  return result
}

export function buildYunnanGridExportSheets(
  items: readonly YunnanGridProposalItem[],
  receipts: Readonly<Record<string, YunnanGridProposalReceipt>>
): XlsxSheet[] {
  const rows: string[][] = [
    [
      '案件名称',
      '专利类型',
      'EASY客户',
      '申请人',
      '技术联系人',
      '联系电话',
      '联系邮箱',
      '默认配案人',
      '承办事项',
      '计算绝限',
      '同时提实审',
      '提前公布',
      '请求费减',
      '匹配交底书',
      '附带查新检索报告',
      '案件备注',
      '查重状态',
      '建案结果',
      '我方文号',
      '提醒',
    ],
  ]

  for (const item of items) {
    const r = receipts[item.businessKey]
    rows.push([
      item.patentTitle,
      item.patentType,
      item.customerName,
      item.applicantNames.join('；'),
      item.contactName,
      item.contactPhone,
      item.contactEmail,
      item.agentName,
      item.procName,
      item.dueDate,
      item.isEssenceExam ? '是' : '否',
      item.isAheadPub ? '是' : '否',
      item.isFeeReduce ? '是' : '否',
      item.matchedFileName || '未匹配',
      item.includeSearchReport ? '是' : '否',
      item.remark,
      item.checkMessage || item.checkStatus,
      r?.status ?? '',
      r?.caseVolume ?? '',
      item.warnings.join('；'),
    ])
  }

  return [{ name: '云南电网立案清单', rows }]
}

export function yunnanGridProposalDeskScope(account: ExpectedAccountScope | null): string {
  if (!account) return systemScope('local', 'yunnan-grid-proposal:anonymous')
  const op = account.operatorId.trim().toLowerCase() || 'default'
  return systemScope(account.easyOrigin, `yunnan-grid-proposal:${op}`)
}

export function parseYunnanGridProposalDeskSnapshot(raw: unknown): YunnanGridProposalDeskSnapshot | null {
  if (!isRec(raw)) return null
  if (raw.version !== 1) return null
  const migrateCustomerName = (name: string): string => {
    const clean = name.trim()
    if (!clean || clean === '云南电网有限责任公司') return YUNNAN_GRID_DEFAULT_CUSTOMER_NAME
    return clean
  }
  const legacyKeyPrefix = '云南电网有限责任公司::'
  const newKeyPrefix = `${YUNNAN_GRID_DEFAULT_CUSTOMER_NAME}::`
  const migrateBusinessKey = (key: string): string =>
    key.startsWith(legacyKeyPrefix) ? `${newKeyPrefix}${key.slice(legacyKeyPrefix.length)}` : key

  const rawItems = Array.isArray(raw.items) ? (raw.items as YunnanGridProposalItem[]) : []
  const items = rawItems.map(item =>
    item && typeof item === 'object'
      ? {
          ...item,
          customerName: migrateCustomerName(asText(item.customerName)),
          businessKey: migrateBusinessKey(asText(item.businessKey)),
          isFeeMonitor: typeof item.isFeeMonitor === 'boolean' ? item.isFeeMonitor : true,
          ...(item.checkStatus === 'checking'
            ? { checkStatus: 'pending' as const, checkMessage: '待查重' }
            : {}),
        }
      : item
  )
  const selectedIds = Array.isArray(raw.selectedIds)
    ? raw.selectedIds.filter((x): x is string => typeof x === 'string')
    : []
  const rawReceipts = isRec(raw.receipts) ? (raw.receipts as Record<string, YunnanGridProposalReceipt>) : {}
  const receipts: Record<string, YunnanGridProposalReceipt> = {}
  for (const [k, v] of Object.entries(rawReceipts)) {
    const nextKey = migrateBusinessKey(k)
    if (nextKey === k) {
      receipts[k] = v
    } else if (!(nextKey in rawReceipts)) {
      receipts[nextKey] = v && typeof v === 'object' ? { ...v, businessKey: nextKey } : v
    }
  }
  return {
    version: 1,
    savedAt: typeof raw.savedAt === 'number' ? raw.savedAt : Date.now(),
    rawText: asText(raw.rawText),
    customerName: migrateCustomerName(asText(raw.customerName)),
    defaultAgentName: asText(raw.defaultAgentName) || YUNNAN_GRID_DEFAULT_AGENT_NAME,
    defaultProcName: asText(raw.defaultProcName) || YUNNAN_GRID_DEFAULT_PROC_NAME,
    defaultDueDays: typeof raw.defaultDueDays === 'number' && Number.isFinite(raw.defaultDueDays) ? raw.defaultDueDays : YUNNAN_GRID_DEFAULT_DUE_DAYS,
    fixedInstruction: asText(raw.fixedInstruction) || YUNNAN_GRID_FIXED_SEARCH_REPORT_INSTRUCTION,
    includeSearchReport: raw.includeSearchReport !== false,
    bindContact: raw.bindContactExplicit === true ? raw.bindContact === true : true,
    bindContactExplicit: raw.bindContactExplicit === true,
    items,
    selectedIds,
    receipts,
    statusMessage: asText(raw.statusMessage),
  }
}

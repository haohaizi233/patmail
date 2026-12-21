import type { XlsxSheet } from '../customer/xlsx-table'
import { systemScope } from '../recovery/wal-ledger'
import type { ExpectedAccountScope } from '../shared/connection'
import type {
  YunnanGridFileMatchConfidence,
  YunnanGridParsedFileMeta,
  YunnanGridProposalItem,
  YunnanGridProposalReceipt,
} from '../shared/yunnan-grid-proposal-channel'

export const YUNNAN_GRID_DEFAULT_CUSTOMER_NAME = '云南电网有限责任公司'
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
 * Default due date: today + 3 days (configurable), rolling Saturday/Sunday to Monday.
 */
export function computeYunnanGridDueDate(
  baseDate: Date = new Date(),
  offsetDays: number = YUNNAN_GRID_DEFAULT_DUE_DAYS
): string {
  const safeDays = Number.isFinite(offsetDays) && offsetDays >= 0 ? Math.floor(offsetDays) : YUNNAN_GRID_DEFAULT_DUE_DAYS
  const target = new Date(baseDate.getFullYear(), baseDate.getMonth(), baseDate.getDate() + safeDays)
  return formatYmd(rollWeekendToMonday(target))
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
  fixedInstruction?: string
}): string {
  const instruction = (input.fixedInstruction ?? YUNNAN_GRID_FIXED_SEARCH_REPORT_INSTRUCTION).trim()
  const label = (input.contactLabel || '发明人及技术联系人').replace(/[：:]\s*$/, '').trim()
  const name = input.contactName.trim()
  const phone = input.contactPhone.trim()
  const email = input.contactEmail.trim()

  const contactParts: string[] = []
  const namePhone = `${name}${phone}`.trim()
  if (namePhone) contactParts.push(`${label}：${namePhone}`)
  if (email) contactParts.push(`邮箱：${email}`)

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

function extractContactFromText(text: string): {
  label: string
  name: string
  phone: string
  email: string
} {
  const contactLineRe =
    /(发明人及技术联系人|技术联系人|院内联系人|联系人|发明人(?:及联系人)?)[：:]\s*([^\n。；;]+)/
  const match = contactLineRe.exec(text)
  let label = match ? match[1].trim() : '发明人及技术联系人'
  const segment = match ? match[2].trim() : text

  const emailMatch = /([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/.exec(segment)
    ?? /邮箱[：:]\s*([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/.exec(text)
  const email = emailMatch ? emailMatch[1].trim() : ''

  const phoneMatch = /(?<!\d)(1[3-9]\d{9})(?!\d)/.exec(segment)
    ?? /(?<!\d)(\d{3,4}-\d{7,8})(?!\d)/.exec(segment)
  const phone = phoneMatch ? phoneMatch[1].trim() : ''

  let name = ''
  if (match) {
    let cleaned = segment
    if (email) cleaned = cleaned.replace(email, '')
    cleaned = cleaned.replace(/[,，、\s]*(?:电子)?邮箱[：:]?\s*/g, '')
    if (phone) cleaned = cleaned.replace(phone, '')
    cleaned = cleaned.replace(/[,，、\s]*(?:电话|手机|联系电话)[：:]?\s*/g, '')
    cleaned = cleaned.replace(/[()（）【】[\]]+/g, ' ').replace(/[,，、。；;\s]+/g, ' ').trim()
    const token = cleaned.split(/\s+/)[0] ?? ''
    if (token && !/^(?:无|待定|暂无)$/.test(token)) {
      name = token
    }
  }

  if (label === '发明人') label = '发明人及技术联系人'
  return { label, name, phone, email }
}

function splitWechatBlocks(rawText: string): string[] {
  const normalized = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim()
  if (!normalized) return []

  // 1. Explicit horizontal separators
  const bySep = normalized
    .split(/\n\s*[-=_]{3,}\s*\n/)
    .map(s => s.trim())
    .filter(Boolean)
  if (bySep.length > 1) return bySep

  // 2. Repeated greeting "您好，请查收"
  const byGreeting = normalized
    .split(/(?=(?:^|\n)\s*您好[，,\s]*请查收)/)
    .map(s => s.trim())
    .filter(Boolean)
  if (byGreeting.length > 1) return byGreeting

  // 3. Multiple explicit case/patent titles inside one message
  const titleMatches = [...normalized.matchAll(/(?:^|[\n，,；;。、\s])(?:案件名称|专利名称|发明创造名称|名称)[：:]/g)]
  if (titleMatches.length > 1) {
    const lineSplit = normalized
      .split(/\n(?=\s*(?:\d+[.、）)]\s*|[（(]\d+[)）]\s*|案件\s*\d+[：:\s]|(?:案件名称|专利名称|发明创造名称)[：:]))/)
      .map(s => s.trim())
      .filter(Boolean)
    if (lineSplit.length > 1) return lineSplit
  }

  return [normalized]
}

interface SharedHeaderDefaults {
  patentType: string
  applicantNames: string[]
  contactLabel: string
  contactName: string
  contactPhone: string
  contactEmail: string
}

function parseSingleWechatBlock(
  block: string,
  index: number,
  options: Required<Pick<YunnanGridParseOptions, 'baseDate' | 'defaultCustomerName' | 'defaultAgentName' | 'defaultProcName' | 'defaultDueDays' | 'fixedInstruction' | 'includeSearchReport'>>,
  shared?: SharedHeaderDefaults
): YunnanGridProposalItem {
  const text = block.replace(/\u00a0/g, ' ').trim()

  const patentTitle =
    extractFieldUntilDelimiter(text, /(?:案件名称|专利名称|发明创造名称|发明名称)[：:]\s*([^\n，,；;。]+)/)
    || extractFieldUntilDelimiter(text, /[《「“]([^》」”\n]{4,80})[》」”]/)

  const detectedType = detectPatentTypeFromText(text)
  const patentType = detectedType || shared?.patentType || '发明'

  const applicantRaw = extractFieldUntilDelimiter(text, /(?:第一)?申请人(?:名称)?[：:]\s*([^\n，,；;。]+)/)
  const parsedApplicants = splitApplicantNames(applicantRaw)
  const applicantNames = parsedApplicants.length > 0
    ? parsedApplicants
    : (shared?.applicantNames.length ? [...shared.applicantNames] : [options.defaultCustomerName])

  const contact = extractContactFromText(text)
  const contactLabel = contact.name || contact.phone || contact.email
    ? contact.label
    : (shared?.contactLabel || '发明人及技术联系人')
  const contactName = contact.name || shared?.contactName || ''
  const contactPhone = contact.phone || shared?.contactPhone || ''
  const contactEmail = contact.email || shared?.contactEmail || ''

  const extraLines: string[] = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    if (/先返检索报告/.test(trimmed)) continue
    if (/^您好[，,\s]*请查收/.test(trimmed)) continue
    if (/(?:案件名称|专利名称|发明创造名称)[：:]/.test(trimmed)) continue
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
    agentName: options.defaultAgentName,
    procName: options.defaultProcName,
    dueDate,
    isEssenceExam: isInvention,
    isAheadPub: isInvention,
    isFeeReduce: false,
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

  const blocks = splitWechatBlocks(rawText)
  if (blocks.length === 0) return []

  // Detect shared header block (no patent title, only applicant/contact/type)
  let shared: SharedHeaderDefaults | undefined
  const caseBlocks: string[] = []
  for (const block of blocks) {
    const hasTitle = /(?:案件名称|专利名称|发明创造名称|发明名称)[：:]/.test(block)
    if (!hasTitle && blocks.length > 1 && /(?:申请人|联系人|发明人|专利类型)[：:]/.test(block)) {
      const c = extractContactFromText(block)
      const appRaw = extractFieldUntilDelimiter(block, /(?:第一)?申请人(?:名称)?[：:]\s*([^\n，,；;。]+)/)
      shared = {
        patentType: detectPatentTypeFromText(block) || shared?.patentType || '',
        applicantNames: splitApplicantNames(appRaw).length ? splitApplicantNames(appRaw) : (shared?.applicantNames ?? []),
        contactLabel: c.label || shared?.contactLabel || '发明人及技术联系人',
        contactName: c.name || shared?.contactName || '',
        contactPhone: c.phone || shared?.contactPhone || '',
        contactEmail: c.email || shared?.contactEmail || '',
      }
      continue
    }
    caseBlocks.push(block)
  }

  // Fallback: propagate first block's contact/applicant if subsequent items omit them
  const items: YunnanGridProposalItem[] = []
  for (let i = 0; i < caseBlocks.length; i += 1) {
    const item = parseSingleWechatBlock(caseBlocks[i], i, resolved, shared)
    if (i === 0 && !shared) {
      shared = {
        patentType: item.patentType,
        applicantNames: [...item.applicantNames],
        contactLabel: item.contactLabel,
        contactName: item.contactName,
        contactPhone: item.contactPhone,
        contactEmail: item.contactEmail,
      }
    }
    items.push(item)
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
    agentName: defaultAgentName,
    procName: defaultProcName,
    dueDate: computeYunnanGridDueDate(options.baseDate ?? new Date(), defaultDueDays),
    isEssenceExam: isInvention,
    isAheadPub: isInvention,
    isFeeReduce: false,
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
  const items = Array.isArray(raw.items) ? (raw.items as YunnanGridProposalItem[]) : []
  const selectedIds = Array.isArray(raw.selectedIds)
    ? raw.selectedIds.filter((x): x is string => typeof x === 'string')
    : []
  const receipts = isRec(raw.receipts) ? (raw.receipts as Record<string, YunnanGridProposalReceipt>) : {}
  return {
    version: 1,
    savedAt: typeof raw.savedAt === 'number' ? raw.savedAt : Date.now(),
    rawText: asText(raw.rawText),
    customerName: asText(raw.customerName) || YUNNAN_GRID_DEFAULT_CUSTOMER_NAME,
    defaultAgentName: asText(raw.defaultAgentName) || YUNNAN_GRID_DEFAULT_AGENT_NAME,
    defaultProcName: asText(raw.defaultProcName) || YUNNAN_GRID_DEFAULT_PROC_NAME,
    defaultDueDays: typeof raw.defaultDueDays === 'number' && Number.isFinite(raw.defaultDueDays) ? raw.defaultDueDays : YUNNAN_GRID_DEFAULT_DUE_DAYS,
    fixedInstruction: asText(raw.fixedInstruction) || YUNNAN_GRID_FIXED_SEARCH_REPORT_INSTRUCTION,
    includeSearchReport: raw.includeSearchReport !== false,
    bindContact: raw.bindContact === true,
    items,
    selectedIds,
    receipts,
    statusMessage: asText(raw.statusMessage),
  }
}

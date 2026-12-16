import type { BasicDataSnapshot, FileTypeTreeSnapshot } from '../api/dictionaries/types'
import { xlsxBytes, type XlsxSheetSpec } from '../customer/xlsx-table'
import type { GeelyProposalSubmitPayload, GeelyUploadFilePayload } from '../shared/geely-proposal-channel'

export interface GeelyContactInfo {
  name: string
  phone: string
  email: string
}

export interface GeelyProcMode {
  allocate: boolean
  procName: '不分配' | '案前检索' | '新申请'
}

export type GeelyCheckStatus = 'unchecked' | 'checking' | 'available' | 'exists' | 'error'

export interface GeelyProposalItem {
  id: string
  caseNumber: string
  patentName: string
  patentType: string
  engineer: GeelyContactInfo
  technical: GeelyContactInfo
  inventorNames: string[]
  applicantName: string
  deadline: string
  assignmentRequirement: string
  agent: string
  resolvedAgent: string
  urgent: string
  dueDate: string
  procMode: GeelyProcMode
  remark: string
  skip: boolean
  skipReason: string
  warnings: string[]
  checkStatus: GeelyCheckStatus
  existingCount: number
  checkMessage: string
  rawEngineerLine?: string
  rawTechnicalLine?: string
  rawAssignmentRequirement?: string
}

export interface GeelyDictionaryResolution {
  ok: boolean
  patentCaseTypeId: string
  applyTypeIds: Record<string, string>
  procIds: Record<string, string>
  fileTypeJiaodiId: string
  fileTypeJiaodiName: string
  missing: string[]
}

const CASE_NUMBER_RE = /(JL\d{6}[A-Za-z0-9-]*)/
const PLAIN_CASE_NUMBER_RE = /^JL\d{6}$/
const SUFFIX_CASE_NUMBER_RE = /^JL\d{6}[A-Za-z0-9-]+$/i
const PERSON_LINE_RE = /([^\s(（,，]+)[\s(（]([^)）]*)[)）]/

function extractPhone(text: string, fallback = ''): string {
  const m = /(\d{11})/.exec(text)
  return m ? m[1] : fallback
}

function extractEmail(text: string): string {
  const m = /([A-Za-z0-9.@_-]+@[A-Za-z0-9.-]+\.[A-Za-z]+)/.exec(text)
  return m ? m[1] : ''
}

function extractFieldLine(body: string, labelPattern: RegExp): string {
  const m = labelPattern.exec(body)
  if (!m) return ''
  return m[1].trim()
}

function extractOptionalField(body: string, labelPattern: RegExp): string {
  const val = extractFieldLine(body, labelPattern)
  return val && val !== '无' ? val : ''
}

export function computeGeelyDueDate(patentType: string, baseDate: Date = new Date()): string {
  const offsetDays = patentType === '发明' || patentType === '实用新型' ? 5 : 7
  const due = new Date(baseDate.getFullYear(), baseDate.getMonth(), baseDate.getDate() + offsetDays)
  while (due.getDay() === 0 || due.getDay() === 6) {
    due.setDate(due.getDate() + 1)
  }
  const y = due.getFullYear()
  const m = String(due.getMonth() + 1).padStart(2, '0')
  const d = String(due.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

export function resolveGeelyAgentName(agent: string, patentType: string): string {
  if (agent) {
    const m = /^([^(（]+)/.exec(agent)
    const picked = m ? m[1].trim() : ''
    if (picked) return picked
  }
  return patentType === '外观设计' ? '罗炜墙' : '晏波'
}

export function resolveGeelyProcMode(patentType: string): GeelyProcMode {
  if (patentType === '发明' || patentType === '实用新型') {
    return { allocate: true, procName: '案前检索' }
  }
  if (patentType === '外观设计') {
    return { allocate: false, procName: '新申请' }
  }
  return { allocate: true, procName: '新申请' }
}

export function buildGeelyCaseRemark(input: {
  urgent: string
  deadline: string
  assignmentRequirement: string
  agent: string
}): string {
  const lines: string[] = []
  if (input.urgent) lines.push(`是否加急：${input.urgent}`)
  if (input.deadline) lines.push(`要求递交期限：${input.deadline}`)
  if (input.assignmentRequirement) lines.push(`委案要求：${input.assignmentRequirement}`)
  if (input.agent) lines.push(`代理人：${input.agent}`)
  return lines.join('\n')
}

function splitMailBlocks(rawText: string): string[] {
  const normalized = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim()
  if (!normalized) return []
  const bySeparator = normalized.split(/\n\s*[-=]{3,}\s*\n/).map(s => s.trim()).filter(Boolean)
  if (bySeparator.length > 1) return bySeparator

  const lines = normalized.split('\n')
  const blocks: string[] = []
  let current: string[] = []
  for (const line of lines) {
    const isStart = /^(?:主题|Subject|案卷编号|客户文号)\s*[：:]/i.test(line.trim()) ||
      (/^JL\d{6}/.test(line.trim()) && current.some(l => /专利名称\s*[：:]/.test(l)))
    if (isStart && current.length > 0 && current.some(l => /专利名称\s*[：:]/.test(l))) {
      blocks.push(current.join('\n').trim())
      current = [line]
    } else {
      current.push(line)
    }
  }
  if (current.length > 0) blocks.push(current.join('\n').trim())
  return blocks.filter(Boolean)
}

export function parseGeelyMailBlock(rawBlockText: string, index: number, baseDate: Date = new Date()): GeelyProposalItem {
  const blockText = rawBlockText.replace(/\u00a0/g, ' ')
  const caseMatch = CASE_NUMBER_RE.exec(blockText)
  const caseNumber = caseMatch ? caseMatch[1] : ''
  const hasForeignCountry = /^(?:申请国家|国别|目标国家)[：:]\s*(?!中国)\S+/m.test(blockText)
  const hasSuffix = Boolean(caseNumber && SUFFIX_CASE_NUMBER_RE.test(caseNumber) && !PLAIN_CASE_NUMBER_RE.test(caseNumber))
  const skip = hasSuffix || hasForeignCountry
  const skipReason = hasSuffix
    ? '涉外/PCT/衍生案号（带后缀，已跳过）'
    : hasForeignCountry
      ? '涉外申请（已跳过）'
      : ''

  const rawPatentName = extractFieldLine(blockText, /专利名称[：:]\s*(.+?)(?:\n|$)/)
  const patentName = rawPatentName.replace(/\s+/g, ' ').trim()
  const patentType = extractFieldLine(blockText, /专利类型[：:]\s*(.+?)(?:\n|$)/)

  const engLine = extractFieldLine(blockText, /专利工程师[：:]\s*(.+?)(?:\n|$)/)
  const engMatch = PERSON_LINE_RE.exec(engLine)
  const engineer: GeelyContactInfo = engMatch
    ? {
        name: engMatch[1].trim(),
        phone: extractPhone(engMatch[2]),
        email: extractEmail(engMatch[2])
      }
    : { name: engLine.trim(), phone: '', email: '' }

  const techLine = extractFieldLine(blockText, /技术联系人[：:]\s*(.+?)(?:\n|$)/)
  const techMatch = PERSON_LINE_RE.exec(techLine)
  const technical: GeelyContactInfo = techMatch
    ? {
        name: techMatch[1].trim(),
        phone: extractPhone(techMatch[2], '/'),
        email: extractEmail(techMatch[2])
      }
    : { name: techLine.trim(), phone: techLine ? '/' : '', email: '' }

  const inventorsRaw = extractFieldLine(blockText, /发\s*明\s*人[：:]\s*(.+?)(?:\n|$)/)
  const inventorNames = inventorsRaw
    ? inventorsRaw.split(/[，,、;；]/).map(s => s.trim()).filter(Boolean)
    : []

  const applicantName = extractFieldLine(blockText, /申请人[：:]\s*(.+?)(?:\n|$)/)
  const deadline = extractOptionalField(blockText, /要求递交期限[：:][^\S\r\n]*(.*?)(?:\n|$)/)
  const rawAssignmentRequirement = extractFieldLine(blockText, /委案要求[：:][^\S\r\n]*(.*?)(?:\n|$)/)
  const assignmentRequirement = rawAssignmentRequirement && rawAssignmentRequirement !== '无' ? rawAssignmentRequirement : ''
  const agent = extractOptionalField(blockText, /代理人[：:][^\S\r\n]*(.*?)(?:\n|$)/)
  const urgent = extractOptionalField(blockText, /是否加急[：:][^\S\r\n]*(.*?)(?:\n|$)/)

  const dueDate = computeGeelyDueDate(patentType, baseDate)
  const resolvedAgent = resolveGeelyAgentName(agent, patentType)
  const procMode = resolveGeelyProcMode(patentType)
  const remark = buildGeelyCaseRemark({ urgent, deadline, assignmentRequirement, agent })

  const warnings: string[] = []
  if (!caseNumber) warnings.push('缺少文号(JLxxxxxx)')
  if (!patentName) warnings.push('缺少专利名称')
  if (!engineer.name) warnings.push('缺少专利工程师')
  if (!technical.name) warnings.push('缺少技术联系人')
  if (inventorNames.length === 0) warnings.push('缺少发明人')

  return {
    id: `${caseNumber || 'item'}-${index + 1}`,
    caseNumber,
    patentName,
    patentType: patentType || '发明',
    engineer,
    technical,
    inventorNames,
    applicantName,
    deadline,
    assignmentRequirement,
    agent,
    resolvedAgent,
    urgent,
    dueDate,
    procMode,
    remark,
    skip,
    skipReason,
    warnings,
    checkStatus: 'unchecked',
    existingCount: 0,
    checkMessage: skip ? skipReason : '待查重',
    rawEngineerLine: engLine.trim(),
    rawTechnicalLine: techLine.trim(),
    rawAssignmentRequirement,
  }
}

export function parseGeelyMailBatch(rawText: string, baseDate: Date = new Date()): GeelyProposalItem[] {
  return splitMailBlocks(rawText).map((block, index) => parseGeelyMailBlock(block, index, baseDate))
}

export function resolveGeelyDictionaryIds(
  basic: BasicDataSnapshot,
  fileType?: FileTypeTreeSnapshot | null
): GeelyDictionaryResolution {
  const patentOpt =
    basic.dictionaries.caseType?.options.find(opt => opt.metadata?.code === 'P') ??
    basic.dictionaries.caseType?.options.find(opt => opt.label === '专利')
  const patentCaseTypeId = patentOpt?.value ?? ''

  const applyTypeIds: Record<string, string> = {}
  for (const name of ['发明', '实用新型', '外观设计']) {
    const found = basic.dictionaries.applyType?.options.find(
      opt => opt.label === name && (!patentCaseTypeId || opt.metadata?.caseTypeId === patentCaseTypeId)
    )
    if (found) applyTypeIds[name] = found.value
  }

  const procIds: Record<string, string> = {}
  for (const name of ['案前检索', '新申请']) {
    const found = basic.dictionaries.ctrlProc?.options.find(
      opt => opt.label === name && (!patentCaseTypeId || opt.metadata?.caseTypeId === patentCaseTypeId)
    )
    if (found) procIds[name] = found.value
  }

  const jiaodiNode = (fileType?.nodes ?? []).find(node => node.name === '技术交底书') ??
    (fileType?.nodes ?? []).find(node => node.name.includes('技术交底书'))
  const fileTypeJiaodiId = jiaodiNode?.id ?? ''
  const fileTypeJiaodiName = jiaodiNode?.name ?? ''

  const missing: string[] = []
  if (!patentCaseTypeId) missing.push('案件类型「专利」')
  if (!applyTypeIds['发明']) missing.push('申请类型「发明」')
  if (!procIds['案前检索']) missing.push('处理事项「案前检索」')
  if (!fileTypeJiaodiId) missing.push('文件类型「技术交底书」')

  return {
    ok: missing.length === 0,
    patentCaseTypeId,
    applyTypeIds,
    procIds,
    fileTypeJiaodiId,
    fileTypeJiaodiName,
    missing
  }
}

export function parseGeelyCaseNumbers(raw: string): { valid: string[]; invalid: string[] } {
  const valid: string[] = []
  const invalid: string[] = []
  const seen = new Set<string>()
  for (const line of raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')) {
    for (const token of line.trim().split(/[\s,;，；]+/)) {
      const cleaned = token.trim().toUpperCase()
      if (!cleaned) continue
      if (PLAIN_CASE_NUMBER_RE.test(cleaned)) {
        if (!seen.has(cleaned)) {
          seen.add(cleaned)
          valid.push(cleaned)
        }
      } else {
        invalid.push(token.trim())
      }
    }
  }
  return { valid, invalid }
}

export function toGeelySubmitPayload(
  item: GeelyProposalItem,
  dict?: GeelyDictionaryResolution | null
): GeelyProposalSubmitPayload {
  const applyTypeId = dict?.applyTypeIds[item.patentType] ?? ''
  return {
    caseNumber: item.caseNumber,
    patentName: item.patentName,
    patentType: item.patentType || '发明',
    applyTypeId,
    engineer: { ...item.engineer },
    technical: { ...item.technical },
    inventorNames: [...item.inventorNames],
    applicantName: item.applicantName,
    resolvedAgent: item.resolvedAgent,
    procMode: { ...item.procMode },
    dueDate: item.dueDate,
    remark: item.remark,
  }
}

export const GEELY_PROPOSAL_EXPORT_COLUMNS = [
  '客户文号', '专利名称', '专利类型', 'IPR经办人', 'IPR电话', 'IPR邮箱',
  '技术联系人', '技术电话', '技术邮箱', '发明人', '申请人',
  '承办代理人', '流程分配', '计算绝限', '案件备注', '查重状态', '提醒/跳过原因'
] as const

export function buildGeelyWorkbookSheets(items: readonly GeelyProposalItem[]): XlsxSheetSpec[] {
  const headers = [...GEELY_PROPOSAL_EXPORT_COLUMNS]

  const toCells = (item: GeelyProposalItem): string[] => [
    item.caseNumber,
    item.patentName,
    item.patentType,
    item.engineer.name,
    item.engineer.phone,
    item.engineer.email,
    item.technical.name,
    item.technical.phone,
    item.technical.email,
    item.inventorNames.join('、'),
    item.applicantName,
    item.resolvedAgent,
    item.procMode.procName,
    item.dueDate,
    item.remark,
    item.checkMessage,
    item.skip ? item.skipReason : item.warnings.join('；')
  ]

  const readyItems = items.filter(item => !item.skip)
  const skippedOrWarn = items.filter(item => item.skip || item.warnings.length > 0 || item.checkStatus === 'exists')

  return [
    {
      name: '吉利建案清单',
      freezeHeader: true,
      rows: [headers, ...readyItems.map(toCells)]
    },
    {
      name: '跳过与异常项',
      freezeHeader: true,
      rows: [headers, ...skippedOrWarn.map(toCells)]
    }
  ]
}

export const GEELY_DISCLOSURE_HEADERS = [
  '案卷编号',
  '专利名称',
  '专利类型',
  '发明人',
  '技术联系人',
  '专利工程师',
  '是否加急',
  '要求递交期限',
  '委案要求',
  '代理人',
] as const

function formatContactFallback(contact: GeelyContactInfo): string {
  if (!contact.name) return ''
  const parts = [contact.phone && contact.phone !== '/' ? contact.phone : '', contact.email].filter(Boolean)
  return parts.length ? `${contact.name}(${parts.join(',')})` : contact.name
}

export function buildGeelyDisclosureRows(items: readonly GeelyProposalItem[]): string[][] {
  const ready = items.filter(item => !item.skip && Boolean(item.caseNumber))
  const dataRows = ready.map(item => [
    item.caseNumber,
    item.patentName,
    item.patentType,
    item.inventorNames.join(','),
    item.rawTechnicalLine || formatContactFallback(item.technical),
    item.rawEngineerLine || formatContactFallback(item.engineer),
    item.urgent,
    item.deadline,
    item.rawAssignmentRequirement ?? (item.assignmentRequirement || '无'),
    item.agent,
  ])
  return [[...GEELY_DISCLOSURE_HEADERS], ...dataRows]
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf)
  const chunks: string[] = []
  const step = 0x8000
  for (let i = 0; i < bytes.length; i += step) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + step)))
  }
  return btoa(chunks.join(''))
}

export function buildGeelyDisclosureUploadPayload(
  items: readonly GeelyProposalItem[],
  filename?: string
): GeelyUploadFilePayload {
  const rows = buildGeelyDisclosureRows(items)
  const buf = xlsxBytes(rows, '交底书')
  const today = new Date()
  const stamp = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
  return {
    name: filename || `吉利交底书_${stamp}.xlsx`,
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    base64: arrayBufferToBase64(buf),
  }
}

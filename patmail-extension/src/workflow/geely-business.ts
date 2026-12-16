import type {
  GeelyEasyCaseSnapshot,
  GeelyEasyProcItem,
  GeelyFilingSyncPayload,
  GeelyFilingSyncReceipt,
  GeelyGrantCaseSnapshot,
} from '../shared/geely-proposal-channel'

export type GeelyBusinessMode = 'proposal-create' | 'filing-sync' | 'grant-export' | 'mail-viewer'

export interface GeelyBusinessPreset {
  id: string
  keyword: string
  label: string
  mode: GeelyBusinessMode
  modeBadge: string
  description: string
  defaultDaysBack: number
}

export const GEELY_CUSTOM_PRESET_ID = '__custom__'

export const GEELY_MAIL_BUSINESS_PRESETS: readonly GeelyBusinessPreset[] = [
  {
    id: 'proposal-create',
    keyword: '代理机构确认收到委托',
    label: '代理机构确认收到委托 · 自动建案',
    mode: 'proposal-create',
    modeBadge: '自动建案',
    description: '抓取委托邮件，推导绝限/代理人/流程并 6 路查重，受 WAL 保护批量新建提案并上传交底书。',
    defaultDaysBack: 0,
  },
  {
    id: 'filing-sync',
    keyword: '代理机构递交',
    label: '代理机构递交 · 智能核对回填',
    mode: 'filing-sync',
    modeBadge: '核对回填',
    description: '格式化递交指令邮件，自动比对 EASY 基本信息（含费减 85%/70%、提前公开、实审、延迟审查）及申请人/发明人，仅补缺失不覆盖已有。',
    defaultDaysBack: 7,
  },
  {
    id: 'grant-export',
    keyword: '授权办登意见',
    label: '授权办登意见 · 智能导表',
    mode: 'grant-export',
    modeBadge: '只读导表',
    description: '只读合并邮件办登意见与 EASY 案件「办理登记手续」处理事项，一键生成可核对 Excel 表格，不写入原站。',
    defaultDaysBack: 14,
  },
  {
    id: 'reply-opinion',
    keyword: '答复意见',
    label: '答复意见 · 邮件整理导出',
    mode: 'mail-viewer',
    modeBadge: '邮件整理',
    description: '抓取并结构化展示答复意见类邮件，支持导出清单核对。',
    defaultDaysBack: 7,
  },
  {
    id: 'audit-revise',
    keyword: '审核后需要修改',
    label: '审核后需要修改 · 邮件整理导出',
    mode: 'mail-viewer',
    modeBadge: '邮件整理',
    description: '抓取并整理需要修改的稿件审核意见邮件。',
    defaultDaysBack: 7,
  },
  {
    id: 'oa-revise',
    keyword: '意见答复审核后需要修改',
    label: '意见答复审核后需要修改 · 邮件整理导出',
    mode: 'mail-viewer',
    modeBadge: '邮件整理',
    description: '抓取并整理意见答复审核退回修改类邮件。',
    defaultDaysBack: 7,
  },
  {
    id: 'termination-close',
    keyword: '专利权终止通知书结案',
    label: '专利权终止通知书结案 · 邮件整理导出',
    mode: 'mail-viewer',
    modeBadge: '邮件整理',
    description: '抓取并整理专利权终止通知书结案邮件。',
    defaultDaysBack: 14,
  },
  {
    id: 'reexam-opinion',
    keyword: '复审请求意见',
    label: '复审请求意见 · 邮件整理导出',
    mode: 'mail-viewer',
    modeBadge: '邮件整理',
    description: '抓取并整理复审请求意见类邮件。',
    defaultDaysBack: 14,
  },
  {
    id: GEELY_CUSTOM_PRESET_ID,
    keyword: '',
    label: '自定义主题关键词 · 邮件整理导出',
    mode: 'mail-viewer',
    modeBadge: '自定义',
    description: '输入任意邮件主题关键词检索吉利邮件并导出整理清单。',
    defaultDaysBack: 7,
  },
]

export function resolveGeelyBusinessPreset(keywordOrId: string): GeelyBusinessPreset {
  const key = keywordOrId.trim()
  const byId = GEELY_MAIL_BUSINESS_PRESETS.find(p => p.id === key)
  if (byId) return byId
  const byKeyword = GEELY_MAIL_BUSINESS_PRESETS.find(p => p.keyword && p.keyword === key)
  if (byKeyword) return byKeyword
  return GEELY_MAIL_BUSINESS_PRESETS.find(p => p.id === GEELY_CUSTOM_PRESET_ID)!
}

export interface GeelyParsedInventor {
  name: string
  country: string
  idType: string
  idNumber: string
}

export interface GeelyFeeReduceInfo {
  enabled: boolean
  stage: 'a' | ''
  grade: 'm' | 's' | ''
  percent: 85 | 70 | null
  rawText: string
}

export interface GeelyFilingMailParsed {
  caseNumber: string
  subject: string
  patentName: string
  patentType: string
  applicants: string[]
  inventors: GeelyParsedInventor[]
  aheadPub: boolean
  feeReduce: GeelyFeeReduceInfo
  accelerateMode: string
  reviewStrategy: string
  delayYears: '1' | '2' | '3' | ''
  delayRaw: string
  confidentialRequest: boolean
  essenceExam: boolean
  sameDayApply: boolean
  engineer: string
  applyChannel: string
  priorityClaim: string
  rawBody: string
}

export interface GeelyFilingApplicantDiff {
  name: string
  status: 'matched' | 'unmatched'
  applicantId?: string
}

export interface GeelyFilingDiff {
  basicFields: Record<string, string>
  advanceFields: Record<string, string>
  missingApplicants: GeelyFilingApplicantDiff[]
  missingInventors: GeelyParsedInventor[]
  summaryTags: string[]
  hasActionableChanges: boolean
}

export interface GeelyGrantMailParsed {
  caseNumber: string
  subject: string
  patentName: string
  engineer: string
  isDivisional: string
  shouldPay: string
  payRequirement: string
  decisionReason: string
  applicationNo: string
  country: string
  rawBody: string
}

export interface GeelyGenericMailRow {
  caseNumber: string
  mailType: string
  subject: string
  patentName: string
  applicationNo: string
  country: string
  engineer: string
  decisions: Array<{ label: string; value: string }>
  summary: string
}

function normalizeText(raw: string): string {
  return raw
    .replace(/\u00a0/g, ' ')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
}

export function normalizeCompareName(raw: string): string {
  return raw
    .replace(/\s+/g, '')
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .trim()
    .toLowerCase()
}

function cleanFieldValue(raw: string | undefined): string {
  if (!raw) return ''
  return raw
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function extractLineField(text: string, labelPattern: RegExp): string {
  const m = text.match(labelPattern)
  return cleanFieldValue(m?.[1])
}

function parseBoolYes(raw: string): boolean {
  const v = raw.trim()
  return /^是(\b|[^否]|$)/.test(v) || /^true$/i.test(v) || /^yes$/i.test(v)
}

function parseFeeReduce(raw: string): GeelyFeeReduceInfo {
  const text = cleanFieldValue(raw)
  if (!text || /不减缓|无|否/.test(text)) {
    return { enabled: false, stage: '', grade: '', percent: null, rawText: text }
  }
  if (/85\s*%/.test(text)) {
    return { enabled: true, stage: 'a', grade: 'm', percent: 85, rawText: text }
  }
  if (/70\s*%/.test(text)) {
    return { enabled: true, stage: 'a', grade: 's', percent: 70, rawText: text }
  }
  return { enabled: false, stage: '', grade: '', percent: null, rawText: text }
}

function parseDelayYears(raw: string): '1' | '2' | '3' | '' {
  const text = cleanFieldValue(raw)
  if (!text || /无|否|不延迟/.test(text)) return ''
  const m = text.match(/([123])\s*年/)
  if (m) return m[1] as '1' | '2' | '3'
  if (/^1|2|3$/.test(text)) return text as '1' | '2' | '3'
  return ''
}

function extractCaseNumber(subject: string, text: string): string {
  const fromBody = text.match(/案卷编号\s*[：:]\s*([A-Z0-9_-]+)/i)?.[1]
  if (fromBody) return fromBody.trim().toUpperCase()
  const fromSubject = subject.match(/(JL\d{6}[A-Z0-9]*)(?=[^A-Z0-9]|$)/i)?.[1]
  if (fromSubject) return fromSubject.trim().toUpperCase()
  const fromQuoted = text.match(/["“]\s*(JL\d{6}[A-Z0-9]*)\s*\//i)?.[1]
  if (fromQuoted) return fromQuoted.trim().toUpperCase()
  return ''
}

function splitNames(raw: string): string[] {
  return raw
    .split(/[,，;；、]+/)
    .map(s => cleanFieldValue(s))
    .filter(Boolean)
}

function parseInventorDetails(text: string): GeelyParsedInventor[] {
  const sectionMatch = text.match(
    /所有发明人证件信息\s*[：:]\s*([\s\S]*?)(?=\n\s*(?:提前公开|费用减缓|加快方式|审查策略|延迟时间|保密审查|申请时提实审|是否同日申请|专利工程师|申请途径|要求优先权|如有任何问题|$))/
  )
  if (!sectionMatch) return []
  const out: GeelyParsedInventor[] = []
  const lines = sectionMatch[1]
    .split('\n')
    .map(l => cleanFieldValue(l))
    .filter(Boolean)
  for (const line of lines) {
    const m = line.match(/^([^()（）]+)[(（]\s*([^,，)]+)\s*[,，]\s*([^,，)]+)\s*[,，]\s*([^)）]+?)\s*[)）]/)
    if (!m) continue
    const name = cleanFieldValue(m[1])
    const country = cleanFieldValue(m[2]) || '中国'
    const rawIdType = cleanFieldValue(m[3]) || '身份证'
    const idType = rawIdType === '居民身份证' ? '身份证' : rawIdType
    const idNumber = cleanFieldValue(m[4]).toUpperCase()
    if (name) out.push({ name, country, idType, idNumber })
  }
  return out
}

export function parseGeelyFilingMail(subject: string, bodyText: string): GeelyFilingMailParsed {
  const text = normalizeText(bodyText)
  // Collapse broken labels such as "申\n 请  人：" into a single line for robust extraction
  const folded = text
    .replace(/申\s*请\s*人\s*[：:]/g, '申请人：')
    .replace(/专利类型\s*[：:]\s*\n\s*/g, '专利类型：')
    .replace(/申请途径\s*[：:]\s*\n\s*/g, '申请途径：')

  const caseNumber = extractCaseNumber(subject, folded)
  const patentName = extractLineField(folded, /专利名称\s*[：:]\s*([^\n]+)/)
  const patentType = extractLineField(folded, /专利类型\s*[：:]\s*([^\n]+)/)
  const applicants = splitNames(extractLineField(folded, /申请人\s*[：:]\s*([^\n]+)/))
  const inventorNames = splitNames(extractLineField(folded, /所有发明人\s*[：:]\s*([^\n]+)/))
  const detailInventors = parseInventorDetails(folded)

  const detailByName = new Map<string, GeelyParsedInventor>()
  for (const inv of detailInventors) {
    detailByName.set(normalizeCompareName(inv.name), inv)
  }
  const inventors: GeelyParsedInventor[] = []
  const seenInv = new Set<string>()
  for (const name of inventorNames) {
    const key = normalizeCompareName(name)
    if (!key || seenInv.has(key)) continue
    seenInv.add(key)
    inventors.push(detailByName.get(key) ?? { name, country: '中国', idType: '身份证', idNumber: '' })
  }
  for (const inv of detailInventors) {
    const key = normalizeCompareName(inv.name)
    if (!key || seenInv.has(key)) continue
    seenInv.add(key)
    inventors.push(inv)
  }

  const aheadPubRaw = extractLineField(folded, /提前公开\s*[：:]\s*([^\n]*)/)
  const feeReduceRaw = extractLineField(folded, /费用减缓\s*[：:]\s*([^\n]*)/)
  const accelerateMode = extractLineField(folded, /加快方式\s*[：:]\s*([^\n]*)/)
  const reviewStrategy = extractLineField(folded, /审查策略\s*[：:]\s*([^\n]*)/)
  const delayRaw = extractLineField(folded, /延迟时间\s*[：:]\s*([^\n]*)/)
  const confidentialRaw = extractLineField(folded, /保密审查\s*[：:]\s*([^\n]*)/)
  const essenceRaw = extractLineField(folded, /申请时提实审\s*[：:]\s*([^\n]*)/)
  const sameDayRaw = extractLineField(folded, /是否同日申请\s*[：:]\s*([^\n]*)/)
  const engineer = extractLineField(folded, /专利工程师\s*[：:]\s*([^\n]*)/)
  const applyChannel = extractLineField(folded, /申请途径\s*[：:]\s*([^\n]*)/)
  const priorityClaim = extractLineField(folded, /要求优先权\s*[：:]\s*([^\n]*)/)

  return {
    caseNumber,
    subject: subject.trim(),
    patentName,
    patentType,
    applicants,
    inventors,
    aheadPub: parseBoolYes(aheadPubRaw),
    feeReduce: parseFeeReduce(feeReduceRaw),
    accelerateMode,
    reviewStrategy,
    delayYears: parseDelayYears(delayRaw),
    delayRaw,
    confidentialRequest: parseBoolYes(confidentialRaw),
    essenceExam: parseBoolYes(essenceRaw),
    sameDayApply: parseBoolYes(sameDayRaw),
    engineer,
    applyChannel,
    priorityClaim,
    rawBody: bodyText,
  }
}

export function computeGeelyFilingDiff(
  mail: GeelyFilingMailParsed,
  easyCase: GeelyEasyCaseSnapshot
): GeelyFilingDiff {
  const basicFields: Record<string, string> = {}
  const advanceFields: Record<string, string> = {}
  const summaryTags: string[] = []

  // Strictly additive: only fill empty case_name, never overwrite non-empty
  if (mail.patentName && !easyCase.caseName.trim()) {
    basicFields.case_name = mail.patentName
    summaryTags.push('+案件名称')
  }

  // Strictly additive boolean flags: never uncheck an already-true flag on EASY
  if (mail.aheadPub && !easyCase.flags.is_ahead_pub) {
    basicFields.is_ahead_pub = 'true'
    summaryTags.push('+提前公布')
  }
  if (mail.essenceExam && !easyCase.flags.is_essence_exam) {
    basicFields.is_essence_exam = 'true'
    summaryTags.push('+同时提实审')
  }
  if (mail.confidentialRequest && !easyCase.flags.is_confidential_request) {
    basicFields.is_confidential_request = 'true'
    summaryTags.push('+请求保密审查')
  }
  if (mail.accelerateMode && /优先审查/.test(mail.accelerateMode) && !easyCase.flags.is_speed_checkd) {
    basicFields.is_speed_checkd = 'true'
    summaryTags.push('+优先审查')
  }
  if (mail.accelerateMode && /预审/.test(mail.accelerateMode) && !easyCase.flags.hearing_the_case) {
    basicFields.hearing_the_case = 'true'
    summaryTags.push('+预审案件')
  }
  if (mail.accelerateMode && /快维/.test(mail.accelerateMode) && !easyCase.flags.is_fast_services_case) {
    basicFields.is_fast_services_case = 'true'
    summaryTags.push('+快维案件')
  }

  // Fee reduction: only 85% ('m') or 70% ('s') triggers check + stage='a'
  if (mail.feeReduce.enabled && mail.feeReduce.grade) {
    const alreadySame =
      easyCase.flags.is_fee_reduce &&
      easyCase.feeReduceGrade === mail.feeReduce.grade
    if (!alreadySame) {
      basicFields.is_fee_reduce = 'true'
      basicFields.fee_reduce_stage = 'a'
      basicFields.fee_reduce_grade = mail.feeReduce.grade
      summaryTags.push(`+费减${mail.feeReduce.percent}%`)
    }
  }

  // Delay examination: only additive when mail specifies 1/2/3 years
  if (mail.delayYears) {
    const alreadySame = easyCase.flags.is_examine_delay && easyCase.examineDelay === mail.delayYears
    if (!alreadySame) {
      basicFields.is_examine_delay = 'true'
      advanceFields.examine_delay = mail.delayYears
      summaryTags.push(`+延迟审查${mail.delayYears}年`)
    }
  }

  // Applicants diff
  const existingApps = new Set(easyCase.applicants.map(a => normalizeCompareName(a.name)))
  const poolApps = new Map<string, string>()
  for (const ca of easyCase.customerApplicants) {
    const key = normalizeCompareName(ca.name)
    if (key && ca.applicantId) poolApps.set(key, ca.applicantId)
  }
  const missingApplicants: GeelyFilingApplicantDiff[] = []
  const seenMissingApp = new Set<string>()
  for (const name of mail.applicants) {
    const key = normalizeCompareName(name)
    if (!key || existingApps.has(key) || seenMissingApp.has(key)) continue
    seenMissingApp.add(key)
    const applicantId = poolApps.get(key)
    missingApplicants.push(applicantId ? { name, status: 'matched', applicantId } : { name, status: 'unmatched' })
  }
  if (missingApplicants.length > 0) {
    summaryTags.push(`+申请人(${missingApplicants.length})`)
  }

  // Inventors diff (match by idNumber first when present, else normalized name)
  const existingInvNames = new Set(easyCase.inventors.map(i => normalizeCompareName(i.name)))
  const existingInvIds = new Set(
    easyCase.inventors.map(i => i.idNumber.trim().toUpperCase()).filter(Boolean)
  )
  const missingInventors: GeelyParsedInventor[] = []
  const seenMissingInv = new Set<string>()
  for (const inv of mail.inventors) {
    const nameKey = normalizeCompareName(inv.name)
    const idKey = inv.idNumber.trim().toUpperCase()
    if (!nameKey) continue
    if (existingInvNames.has(nameKey) || (idKey && existingInvIds.has(idKey))) continue
    const dedupKey = idKey || nameKey
    if (seenMissingInv.has(dedupKey)) continue
    seenMissingInv.add(dedupKey)
    missingInventors.push(inv)
  }
  if (missingInventors.length > 0) {
    summaryTags.push(`+发明人(${missingInventors.length})`)
  }

  const hasMatchedApplicants = missingApplicants.some(a => a.status === 'matched' && a.applicantId)
  const hasActionableChanges =
    Object.keys(basicFields).length > 0 ||
    Object.keys(advanceFields).length > 0 ||
    hasMatchedApplicants ||
    missingInventors.length > 0

  return {
    basicFields,
    advanceFields,
    missingApplicants,
    missingInventors,
    summaryTags,
    hasActionableChanges,
  }
}

export function buildGeelyFilingSyncPayload(
  mail: GeelyFilingMailParsed,
  easyCase: GeelyEasyCaseSnapshot,
  diff: GeelyFilingDiff
): GeelyFilingSyncPayload {
  return {
    caseNumber: mail.caseNumber,
    caseId: easyCase.caseId,
    caseVolume: easyCase.caseVolume,
    customerId: easyCase.customerId,
    basicFields: diff.basicFields,
    advanceFields: diff.advanceFields,
    applicantsToAdd: diff.missingApplicants
      .filter((a): a is GeelyFilingApplicantDiff & { applicantId: string } => a.status === 'matched' && Boolean(a.applicantId))
      .map(a => ({ applicantId: a.applicantId, name: a.name })),
    inventorsToAdd: diff.missingInventors.map(i => ({
      name: i.name,
      country: i.country || '中国',
      idType: i.idType === '居民身份证' ? '身份证' : i.idType || '身份证',
      idNumber: i.idNumber,
    })),
  }
}

export function parseGeelyGrantMail(subject: string, bodyText: string): GeelyGrantMailParsed {
  const text = normalizeText(bodyText)
  const caseNumber = extractCaseNumber(subject, text)
  const patentName = extractLineField(text, /专利名称\s*[：:]\s*([^\n]+)/)
  const engineer = extractLineField(text, /专利工程师\s*[：:]\s*([^\n]*)/)
  const isDivisional = extractLineField(text, /是否分案\s*[：:]\s*([^\n]*)/)
  const shouldPay = extractLineField(text, /是否缴费\s*[：:]\s*([^\n]*)/)
  const payRequirement = extractLineField(text, /缴费要求\s*[：:]\s*([^\n]*)/)
  const decisionReason = extractLineField(text, /决策理由\s*[：:]\s*([^\n]*)/)
  const applicationNo = extractLineField(text, /申请号\s*[：:]\s*([^\n]*)/)
  const country = extractLineField(text, /申请国家\s*[：:]\s*([^\n]*)/)

  return {
    caseNumber,
    subject: subject.trim(),
    patentName,
    engineer,
    isDivisional,
    shouldPay,
    payRequirement,
    decisionReason,
    applicationNo,
    country,
    rawBody: bodyText,
  }
}

export function pickGeelyRegistrationProc(procs: readonly GeelyEasyProcItem[]): GeelyEasyProcItem | null {
  if (!procs.length) return null
  const exact = procs.find(p => p.ctrlProc.includes('办理登记'))
  if (exact) return exact
  const fallback = procs.find(p => /办登|授权/.test(p.ctrlProc))
  return fallback ?? null
}

function formatEasyFeeReduce(snap: GeelyGrantCaseSnapshot | null): string {
  if (!snap || !snap.isFeeReduce) return ''
  if (snap.feeReduceGrade === 'm') return '85%'
  if (snap.feeReduceGrade === 's') return '70%'
  return '是'
}

export const GEELY_GRANT_EXPORT_COLUMNS = [
  '客户文号',
  '我方文号',
  '专利名称',
  '申请号',
  '申请国家',
  '案件状态',
  '是否分案',
  '是否缴费',
  '缴费要求',
  '决策理由',
  '专利工程师',
  '处理事项',
  '案件阶段',
  '处理状态',
  '内控期限',
  '客户期限',
  '官方期限',
  '处理人',
  '费减比例',
  '事项备注',
] as const

export const GEELY_FILING_EXPORT_COLUMNS = [
  '客户文号',
  '我方文号',
  '专利名称',
  '专利类型',
  '申请人',
  '发明人',
  '提前公开',
  '费用减缓',
  '申请时提实审',
  '保密审查',
  '加快方式',
  '审查策略',
  '延迟时间',
  '原站状态',
  '待补充差异',
  '同步状态',
  '回执说明',
] as const

export const GEELY_GENERIC_MAIL_EXPORT_COLUMNS = [
  '案卷编号',
  '业务类型',
  '专利名称',
  '申请号',
  '申请国家',
  '专利工程师',
  '核心结论/意见',
  '邮件主题',
] as const

export function buildGeelyGrantExportRows(
  rows: ReadonlyArray<{ mail: GeelyGrantMailParsed; easy: GeelyGrantCaseSnapshot | null }>
): Array<Record<string, string>> {
  return rows.map(({ mail, easy }) => {
    const proc = easy ? pickGeelyRegistrationProc(easy.procs) : null
    return {
      客户文号: mail.caseNumber,
      我方文号: easy?.caseVolume ?? '',
      专利名称: mail.patentName || easy?.caseName || '',
      申请号: mail.applicationNo || easy?.appNo || '',
      申请国家: mail.country,
      案件状态: easy?.caseStatus ?? '',
      是否分案: mail.isDivisional,
      是否缴费: mail.shouldPay,
      缴费要求: mail.payRequirement,
      决策理由: mail.decisionReason,
      专利工程师: mail.engineer,
      处理事项: proc?.ctrlProc ?? '',
      案件阶段: proc?.reviewStage ?? '',
      处理状态: proc?.procStatus ?? '',
      内控期限: proc?.intDueDate ?? '',
      客户期限: proc?.cusDueDate ?? '',
      官方期限: proc?.legalDueDate ?? '',
      处理人: proc?.pics ?? '',
      费减比例: formatEasyFeeReduce(easy),
      事项备注: proc?.procNote ?? '',
    }
  })
}

export function buildGeelyFilingExportRows(
  rows: ReadonlyArray<{
    mail: GeelyFilingMailParsed
    easy: GeelyEasyCaseSnapshot | null
    diff: GeelyFilingDiff | null
    receipt: GeelyFilingSyncReceipt | null
  }>
): Array<Record<string, string>> {
  return rows.map(({ mail, easy, diff, receipt }) => ({
    客户文号: mail.caseNumber,
    我方文号: easy?.caseVolume ?? '',
    专利名称: mail.patentName,
    专利类型: mail.patentType,
    申请人: mail.applicants.join('、'),
    发明人: mail.inventors.map(i => (i.idNumber ? `${i.name}(${i.idNumber})` : i.name)).join('；'),
    提前公开: mail.aheadPub ? '是' : '否',
    费用减缓: mail.feeReduce.percent ? `减缓${mail.feeReduce.percent}%` : mail.feeReduce.rawText || '不减缓',
    申请时提实审: mail.essenceExam ? '是' : '否',
    保密审查: mail.confidentialRequest ? '是' : '否',
    加快方式: mail.accelerateMode,
    审查策略: mail.reviewStrategy,
    延迟时间: mail.delayYears ? `${mail.delayYears}年` : mail.delayRaw,
    原站状态: easy?.caseStatus ?? '',
    待补充差异: diff ? diff.summaryTags.join(' · ') || '无需修改' : '未查案',
    同步状态: receipt
      ? receipt.status === 'synced'
        ? '已同步并回查'
        : receipt.status === 'no_changes'
          ? '无需修改'
          : receipt.status === 'pending_verification'
            ? '待核验'
            : '失败'
      : '未执行',
    回执说明: receipt?.error || (receipt ? receipt.steps.map(s => `${s.name}:${s.ok ? '成功' : '失败'}`).join('；') : ''),
  }))
}

function stripMailBoilerplate(raw: string): string {
  let text = normalizeText(raw)
  // Remove leading repeated "主题：..." line if present
  text = text.replace(/^\s*主题\s*[：:][^\n]*\n?/, '')
  // Cut off everything starting at link footer / disclaimer
  const cutMatch = text.search(/(?:请点击此链接|免责声明\s*[：:]|Disclaimer\s*[：:])/i)
  if (cutMatch >= 0) text = text.slice(0, cutMatch)
  return text.trim()
}

export function parseGeelyGenericMail(subject: string, bodyText: string): GeelyGenericMailRow {
  const cleanSubj = subject.trim()
  const text = stripMailBoilerplate(bodyText)
  const caseNumber = extractCaseNumber(cleanSubj, text)

  const usIdx = cleanSubj.indexOf('_')
  const mailType = usIdx >= 0 && usIdx < cleanSubj.length - 1
    ? cleanSubj.slice(usIdx + 1).trim()
    : cleanSubj

  let patentName = extractLineField(text, /专利名称\s*[：:]\s*([^\n]+)/)
  if (!patentName) {
    const quoted = text.match(/["“]\s*JL\d{6}[A-Z0-9]*\s*\/\s*([^"”\n]+?)\s*["”]/i)
    if (quoted) patentName = cleanFieldValue(quoted[1])
  }

  const applicationNo = extractLineField(text, /申请号\s*[：:]\s*([^\n]*)/)
  const country = extractLineField(text, /申请国家\s*[：:]\s*([^\n]*)/)
  const rawEngineer = extractLineField(text, /专利工程师\s*[：:]\s*([^\n]*)/)
  const engineer = rawEngineer.replace(/[,，]\s*在职\s*(?=[)）]|$)/g, '').trim()

  const decisionLabels = [
    '是否答复',
    '是否分案',
    '是否缴费',
    '缴费要求',
    '是否复审',
    '决策理由',
    '修改意见',
    '审查意见',
    '办理期限',
  ]
  const decisions: Array<{ label: string; value: string }> = []
  for (const label of decisionLabels) {
    const value = extractLineField(text, new RegExp(`${label}\\s*[：:]\\s*([^\\n]*)`))
    if (value) decisions.push({ label, value })
  }

  let summary = ''
  if (decisions.length > 0) {
    summary = decisions.map(d => `${d.label}：${d.value}`).join(' · ')
  } else if (/经我方\s*IPR\s*审核后需要修改/i.test(text)) {
    summary = '经我方 IPR 审核后需要修改'
  } else if (/专利权终止通知书/.test(text) && /结案/.test(text)) {
    summary = '专利权终止通知书已复核，请结案'
  } else {
    const lines = text
      .split('\n')
      .map(l => cleanFieldValue(l))
      .filter(l => l && !/^(您好|你好|案卷编号|专利名称|专利工程师|申请号|申请国家)/.test(l))
    summary = (lines[0] || '').slice(0, 80)
  }

  return {
    caseNumber,
    mailType,
    subject: cleanSubj,
    patentName,
    applicationNo,
    country,
    engineer,
    decisions,
    summary,
  }
}

export function buildGeelyGenericMailExportRows(
  rows: readonly GeelyGenericMailRow[]
): Array<Record<string, string>> {
  return rows.map(r => ({
    案卷编号: r.caseNumber,
    业务类型: r.mailType,
    专利名称: r.patentName,
    申请号: r.applicationNo,
    申请国家: r.country,
    专利工程师: r.engineer,
    '核心结论/意见': r.summary,
    邮件主题: r.subject,
  }))
}

export interface GeelyBusinessDeskSnapshot {
  version: 1
  presetId: string
  savedAt: number
  filingRows?: Array<{
    mail: GeelyFilingMailParsed
    easy: GeelyEasyCaseSnapshot | null
    diff: GeelyFilingDiff | null
    receipt: GeelyFilingSyncReceipt | null
    error: string
    selected: boolean
  }>
  grantRows?: Array<{
    mail: GeelyGrantMailParsed
    easy: GeelyGrantCaseSnapshot | null
    error: string
  }>
  genericMailRows?: GeelyGenericMailRow[]
  statusMessage: string
}

export function geelyBusinessDeskScope(accountScope: string, presetId: string): string {
  const acct = accountScope.trim() || 'anon'
  const preset = presetId.trim() || 'default'
  return `geely-biz:${acct}:${preset}`
}

export function parseGeelyBusinessDeskSnapshot(raw: unknown): GeelyBusinessDeskSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (r.version !== 1 || typeof r.presetId !== 'string' || !r.presetId.trim()) return null
  if (typeof r.savedAt !== 'number' || !Number.isFinite(r.savedAt)) return null
  const statusMessage = typeof r.statusMessage === 'string' ? r.statusMessage : ''
  const out: GeelyBusinessDeskSnapshot = {
    version: 1,
    presetId: r.presetId.trim(),
    savedAt: r.savedAt,
    statusMessage,
  }
  if (Array.isArray(r.filingRows)) {
    out.filingRows = r.filingRows.filter(
      (item): item is NonNullable<GeelyBusinessDeskSnapshot['filingRows']>[number] =>
        Boolean(item && typeof item === 'object' && 'mail' in item)
    )
  }
  if (Array.isArray(r.grantRows)) {
    out.grantRows = r.grantRows.filter(
      (item): item is NonNullable<GeelyBusinessDeskSnapshot['grantRows']>[number] =>
        Boolean(item && typeof item === 'object' && 'mail' in item)
    )
  }
  if (Array.isArray(r.genericMailRows)) {
    out.genericMailRows = r.genericMailRows.filter(
      (item): item is GeelyGenericMailRow =>
        Boolean(item && typeof item === 'object' && 'caseNumber' in item && 'subject' in item)
    )
  }
  return out
}

/** Checks whether every requested change in a filing sync payload is already present on live EASY. */
export function isGeelyFilingPayloadSatisfied(
  payload: GeelyFilingSyncPayload,
  live: GeelyEasyCaseSnapshot
): boolean {
  const flagMap = live.flags as unknown as Record<string, boolean>
  for (const [key, wanted] of Object.entries(payload.basicFields || {})) {
    if (wanted === 'true') {
      if (!flagMap[key]) return false
    } else if (key === 'fee_reduce_stage') {
      if (live.feeReduceStage !== wanted) return false
    } else if (key === 'fee_reduce_grade') {
      if (live.feeReduceGrade !== wanted) return false
    } else if (key === 'case_name') {
      if (live.caseName.trim() !== wanted.trim()) return false
    }
  }
  for (const [key, wanted] of Object.entries(payload.advanceFields || {})) {
    if (key === 'examine_delay' && live.examineDelay !== wanted) return false
  }
  if (payload.applicantsToAdd?.length) {
    const existingApps = new Set(live.applicants.map(a => normalizeCompareName(a.name)))
    for (const app of payload.applicantsToAdd) {
      if (!existingApps.has(normalizeCompareName(app.name))) return false
    }
  }
  if (payload.inventorsToAdd?.length) {
    const existingInvNames = new Set(live.inventors.map(i => normalizeCompareName(i.name)))
    const existingInvIds = new Set(
      live.inventors.map(i => i.idNumber.trim().toUpperCase()).filter(Boolean)
    )
    for (const inv of payload.inventorsToAdd) {
      const nameHit = existingInvNames.has(normalizeCompareName(inv.name))
      const idHit = Boolean(inv.idNumber.trim()) && existingInvIds.has(inv.idNumber.trim().toUpperCase())
      if (!nameHit && !idHit) return false
    }
  }
  return true
}

export function filterExportRowsByColumns(
  rows: ReadonlyArray<Record<string, string>>,
  selectedColumns: readonly string[]
): string[][] {
  if (!rows.length || !selectedColumns.length) return []
  return [
    [...selectedColumns],
    ...rows.map(row => selectedColumns.map(col => row[col] ?? '')),
  ]
}

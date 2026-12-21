import type { XlsxSheet } from '../customer/xlsx-table'
import { systemScope } from '../recovery/wal-ledger'
import type { ExpectedAccountScope } from '../shared/connection'
import type {
  Qihu360OaAttachment,
  Qihu360OaDelegationItem,
  Qihu360OaTaskScope,
  Qihu360ProposalReceipt,
} from '../shared/qihu360-proposal-channel'

export const QIHU360_DEFAULT_CUSTOMER_NAME = '360-奇虎'
export const QIHU360_DEFAULT_APPLICANT_NAME = '北京奇虎科技有限公司'

export const QIHU360_OA_SCOPE_OPTIONS: Array<{ value: Qihu360OaTaskScope; label: string }> = [
  { value: 'confirm_delegate', label: '新申请委托（代理机构确认撰写委托）' },
  { value: 'all_new_app', label: '全部国内新申请在办（含撰写初稿）' },
]

export interface Qihu360ProposalDeskSnapshot {
  version: 1
  savedAt: number
  scope: Qihu360OaTaskScope
  items: Qihu360OaDelegationItem[]
  selectedIds: string[]
  receipts: Record<string, Qihu360ProposalReceipt>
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

function addDays(date: Date, days: number): Date {
  const next = new Date(date.getFullYear(), date.getMonth(), date.getDate())
  next.setDate(next.getDate() + days)
  return next
}

function parseYmd(raw: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim())
  if (!m) return null
  const y = Number(m[1])
  const mo = Number(m[2])
  const d = Number(m[3])
  const dt = new Date(y, mo - 1, d)
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null
  return dt
}

/**
 * Parses ASP.NET JSON date `/Date(1801152000000)/` or plain `YYYY-MM-DD` strings
 * into `YYYY-MM-DD` in Asia/Shanghai calendar (UTC+8).
 */
export function parseDotNetDate(raw: unknown): string {
  const text = asText(raw)
  if (!text) return ''
  const dotNet = /\/Date\((-?\d+)(?:[+-]\d+)?\)\//.exec(text)
  if (dotNet) {
    const ms = Number(dotNet[1])
    if (!Number.isFinite(ms)) return ''
    // Format in UTC+8 so dates are stable across test runners and local browsers.
    const shanghai = new Date(ms + 8 * 3600_000)
    const y = shanghai.getUTCFullYear()
    const m = String(shanghai.getUTCMonth() + 1).padStart(2, '0')
    const d = String(shanghai.getUTCDate()).padStart(2, '0')
    return `${y}-${m}-${d}`
  }
  const ymd = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(text)
  if (ymd) {
    return `${ymd[1]}-${String(Number(ymd[2])).padStart(2, '0')}-${String(Number(ymd[3])).padStart(2, '0')}`
  }
  return ''
}

/**
 * Parses 360 OA transactor display name (e.g. `张行素(zhangxingsu)`) and contact link
 * (e.g. `zhangxingsu@360.cn,13810880521`).
 */
export function parseTransactor(
  nameRaw: unknown,
  linkRaw: unknown
): { name: string; email: string; phone: string } {
  const rawName = asText(nameRaw)
  const name = rawName.replace(/[（(][^）)]*[）)]\s*$/, '').trim()
  const link = asText(linkRaw)
  const emailMatch = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.exec(link)
  const phoneMatch = /(?<!\d)(1[3-9]\d{9})(?!\d)/.exec(link)
  return {
    name,
    email: emailMatch ? emailMatch[0].trim() : '',
    phone: phoneMatch ? phoneMatch[1] : '',
  }
}

export function splitPeopleNames(raw: unknown): string[] {
  const text = asText(raw)
  if (!text) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of text.split(/[;；、,，\r\n]+/)) {
    const clean = part.trim()
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
  }
  return out
}

/**
 * Computes default internal/customer due date for 360 new-application proposals:
 * `deliverDate - 21 days` (clamped to at least `now + 5 days`), or `now + 18 days`
 * when `deliverDate` is absent. Weekends roll forward to Monday.
 */
export function compute360DueDate(deliverDate: string, now = new Date()): string {
  const baseToday = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const minDue = addDays(baseToday, 5)
  const parsedDeliver = parseYmd(deliverDate)
  let target = parsedDeliver ? addDays(parsedDeliver, -21) : addDays(baseToday, 18)
  if (target < minDue) target = minDue
  return formatYmd(rollWeekendToMonday(target))
}

export function build360Remark(
  attorneyName: string,
  deliverDate: string,
  explainToOffice: string
): string {
  const lines: string[] = []
  const agent = attorneyName.trim()
  const deliver = deliverDate.trim()
  const explain = explainToOffice.trim()
  if (agent) lines.push(`指定代理人：${agent}`)
  if (deliver) lines.push(`要求递交期限：${deliver}`)
  if (explain && explain !== '无') lines.push(`委托说明：${explain}`)
  return lines.join('\n')
}

export function pickDisclosureAttachment(
  attachments: readonly Qihu360OaAttachment[]
): Qihu360OaAttachment | null {
  if (!attachments.length) return null
  const exact = attachments.find(a => a.actionName.includes('技术交底书') || a.fileName.includes('交底书'))
  if (exact) return exact
  const doc = attachments.find(a => /\.(docx?|pdf)$/i.test(a.fileName))
  return doc ?? attachments[0] ?? null
}

function normalizePatentType(raw: unknown): string {
  const t = asText(raw)
  if (t.includes('发明')) return '发明'
  if (t.includes('实用')) return '实用新型'
  if (t.includes('外观')) return '外观设计'
  return t || '发明'
}

export function normalizeOaDelegation(
  taskRow: Record<string, unknown>,
  detailRow: Record<string, unknown> | null,
  rawAttachments: readonly Record<string, unknown>[],
  now = new Date()
): Qihu360OaDelegationItem {
  const data = detailRow ?? {}
  const id = asText(data.ID) || asText(taskRow.DATAID) || asText(taskRow.ID)
  const wfOInsId = asText(taskRow.ID)
  const managerNo = asText(data.MANAGERNO) || asText(taskRow['DATAID.MANAGERNO'])
  const patentTitle = asText(data.PATENTTITLE) || asText(data.IDEATITLE) || asText(taskRow['DATAID.PATENTTITLE'])
  const patentType = normalizePatentType(data.APPTYPENAME || taskRow['DATAID.APPTYPENAME'])
  const countryCode = (asText(data.COUNTRYCODE) || 'CN').toUpperCase()
  const countryName = asText(data.COUNTRYCODENAME) || asText(data.APPCOUNTRYNAME) || asText(taskRow['DATAID.APPCOUNTRYNAME']) || '中国'
  const taskMemo = asText(taskRow['FINSID.CTASKMEMO'])
  const transactor = parseTransactor(
    data.TRANSACTORNAME || taskRow['DATAID.TRANSACTORNAME'],
    data.TRANSACTORLINK
  )
  const parsedApplicants = splitPeopleNames(data.ALLAPPLICANTCODENAME)
  const applicantNames = parsedApplicants.length > 0 ? parsedApplicants : [QIHU360_DEFAULT_APPLICANT_NAME]
  const inventorNames = splitPeopleNames(data.ALLINVENTORNAME)
  const attorneyName = asText(data.ATTORNEYNAME)
  const consignDate = parseDotNetDate(data.CONSIGNDATE) || parseDotNetDate(taskRow['FINSID.CDATE'])
  const deliverDate =
    parseDotNetDate(data.DELIVERDATE) ||
    parseDotNetDate(taskRow['DATAID.DELIVERDATE']) ||
    parseDotNetDate(data.FIRSTDRAFTLIMIT)
  const dueDate = compute360DueDate(deliverDate, now)
  const explainToOffice = asText(data.EXPLAINTOOFFICE)
  const remark = build360Remark(attorneyName, deliverDate, explainToOffice)

  const attachments: Qihu360OaAttachment[] = rawAttachments
    .map(att => {
      const fileId = asText(att.ID)
      const fileName = asText(att.FILENAME)
      if (!fileId || !fileName) return null
      const sizeRaw = Number(att.FILESIZE)
      return {
        fileId,
        fileName,
        actionName: asText(att.ACTIONNAMENAME) || '附件',
        ...(Number.isFinite(sizeRaw) && sizeRaw > 0 ? { fileSizeKb: sizeRaw } : {}),
        ...(parseDotNetDate(att.UPLOADDATE) ? { uploadDate: parseDotNetDate(att.UPLOADDATE) } : {}),
      } satisfies Qihu360OaAttachment
    })
    .filter((x): x is Qihu360OaAttachment => x !== null)

  const disclosure = pickDisclosureAttachment(attachments)
  const warnings: string[] = []
  if (!managerNo) warnings.push('缺少客户文号(MANAGERNO)')
  if (!patentTitle) warnings.push('缺少专利名称')
  if (!transactor.name) warnings.push('缺少经办人')
  if (inventorNames.length === 0) warnings.push('缺少发明人')
  if (!disclosure) warnings.push('未发现技术交底书附件')
  if (parsedApplicants.length === 0) warnings.push(`未返回申请人，默认使用「${QIHU360_DEFAULT_APPLICANT_NAME}」`)

  return {
    id,
    wfOInsId,
    managerNo,
    patentTitle,
    patentType,
    countryCode,
    countryName,
    taskMemo,
    transactorName: transactor.name,
    transactorEmail: transactor.email,
    transactorPhone: transactor.phone,
    applicantNames,
    inventorNames,
    attorneyName,
    consignDate,
    deliverDate,
    dueDate,
    explainToOffice,
    remark,
    attachments,
    selectedAttachmentId: disclosure?.fileId ?? '',
    checkStatus: 'pending',
    checkMessage: '',
    existingCount: 0,
    warnings,
  }
}

export function build360ProposalExportSheets(
  items: readonly Qihu360OaDelegationItem[],
  receipts: Record<string, Qihu360ProposalReceipt>
): XlsxSheet[] {
  const header = [
    '客户文号',
    '专利名称',
    '专利类型',
    '申请国家',
    '待办节点',
    '经办人',
    '经办人邮箱',
    '经办人手机',
    '申请人',
    '发明人',
    '指定代理人',
    '要求递交期限',
    '计划绝限',
    '交底书附件',
    '查重状态',
    '建案回执',
    '我方文号',
    '提审状态',
    '备注',
  ]
  const rows = items.map(item => {
    const r = receipts[item.id]
    const att = item.attachments.find(a => a.fileId === item.selectedAttachmentId)
    const statusText = r
      ? r.status === 'created'
        ? '已建案'
        : r.status === 'already_submitted'
          ? '已存在'
          : r.status === 'pending_verification'
            ? '待核验'
            : '失败'
      : '未执行'
    return [
      item.managerNo,
      item.patentTitle,
      item.patentType,
      item.countryCode,
      item.taskMemo,
      item.transactorName,
      item.transactorEmail,
      item.transactorPhone,
      item.applicantNames.join('；'),
      item.inventorNames.join('；'),
      item.attorneyName,
      item.deliverDate,
      item.dueDate,
      att?.fileName ?? '',
      item.checkMessage || item.checkStatus,
      statusText,
      r?.caseVolume ?? '',
      r?.flowSubmitted ? (r.flowSubmitLabel || '已提审') : (r?.status === 'created' ? '待提审' : ''),
      item.remark,
    ]
  })
  return [{ name: '360立案清单', rows: [header, ...rows] }]
}

export function qihu360ProposalDeskScope(account: ExpectedAccountScope | null): string {
  if (!account) return systemScope('local', 'qihu360-proposal:anonymous')
  const op = account.operatorId.trim().toLowerCase() || 'default'
  return systemScope(account.easyOrigin, `qihu360-proposal:${op}`)
}

export function parseQihu360ProposalDeskSnapshot(raw: unknown): Qihu360ProposalDeskSnapshot | null {
  if (!isRec(raw) || raw.version !== 1) return null
  const scope: Qihu360OaTaskScope = raw.scope === 'all_new_app' ? 'all_new_app' : 'confirm_delegate'
  const items = Array.isArray(raw.items)
    ? raw.items.filter((x): x is Qihu360OaDelegationItem => isRec(x) && typeof x.id === 'string' && Boolean(x.id))
    : []
  const selectedIds = Array.isArray(raw.selectedIds)
    ? raw.selectedIds.filter((x): x is string => typeof x === 'string')
    : []
  const receipts = isRec(raw.receipts) ? (raw.receipts as Record<string, Qihu360ProposalReceipt>) : {}
  return {
    version: 1,
    savedAt: typeof raw.savedAt === 'number' ? raw.savedAt : Date.now(),
    scope,
    items,
    selectedIds,
    receipts,
    statusMessage: typeof raw.statusMessage === 'string' ? raw.statusMessage : '',
  }
}

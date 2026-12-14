import { PATENT_CASE_TYPE_ID } from '../api/patent-form'
import type { PatentInitData, PatentSearchQuery } from '../api/patent-search-types'
import type { TreeOption } from '../query/option-tree'

export const AGENT_QUOTA_WORKFLOW_ID = 'agent-quota'

export const AGENT_QUOTA_EXPORT_COLUMNS: Array<{ value: string; text: string }> = [
  { value: 'case_volume', text: '我方文号' },
  { value: 'apply_type', text: '申请类型' },
  { value: 'divisional_date', text: '新申请递交日' },
  { value: 'agents', text: '案件代理人' },
]

export interface AgentQuotaParams {
  monthlyInventUtilityTotal: number
  monthlyDesign: number
  yearlyLimitTwo: number
  yearlyLimitThree: number
  startDate: string
  cutoffDate: string
}

export interface AgentQuotaCaseRow {
  caseVolume: string
  agent: string
  filingDate: string
  applyType: string
}

export interface AgentQuotaMonthValues {
  month: string
  inventUtilityRemaining: number
  designRemaining: number
}

export interface AgentQuotaResultRow {
  agent: string
  months: AgentQuotaMonthValues[]
  yearlyTwoRemaining: number
  yearlyThreeRemaining: number
  hasNegative: boolean
}

export interface AgentQuotaReport {
  months: string[]
  rows: AgentQuotaResultRow[]
  totalInputCases: number
  validCases: number
  negativeAgents: number
}

export interface AgentQuotaQueryFilters {
  caseTypeId: string
  country: { value: string; label: string }
  businessTypes: Array<{ value: string; label: string }>
  ctrlProcs: Array<{ value: string; label: string }>
}

const REQUIRED_BUSS_TYPES = ['普通新申请', 'PCT案件进入国家阶段'] as const
const REQUIRED_CTRL_PROCS = ['新申请', '客户自撰'] as const

function findOptionByLabel(options: readonly TreeOption[], targetLabel: string): TreeOption | undefined {
  return options.find(opt => opt.label.trim() === targetLabel)
}

/** 从专利初始化字典与处理事项树中解析代理人统计所需的筛选条件 ID。 */
export function resolveAgentQuotaQueryFilters(
  initData: Pick<PatentInitData, 'caseTypeId' | 'countries' | 'bussTypes' | 'ctrlProcs'>,
  extraCtrlProcs: readonly TreeOption[] = []
): { ok: true; filters: AgentQuotaQueryFilters } | { ok: false; missing: string[] } {
  const missing: string[] = []
  const cn =
    initData.countries.find(opt => opt.value.trim().toUpperCase() === 'CN') ??
    findOptionByLabel(initData.countries, '中国') ??
    { value: 'CN', label: '中国' }

  const businessTypes: Array<{ value: string; label: string }> = []
  for (const label of REQUIRED_BUSS_TYPES) {
    const found = findOptionByLabel(initData.bussTypes, label)
    if (!found) missing.push(`业务类型「${label}」`)
    else businessTypes.push({ value: found.value.trim(), label: found.label.trim() })
  }

  const mergedCtrlProcs = new Map<string, TreeOption>()
  for (const opt of [...initData.ctrlProcs, ...extraCtrlProcs]) {
    const key = opt.label.trim()
    if (key && !mergedCtrlProcs.has(key)) mergedCtrlProcs.set(key, opt)
  }

  const ctrlProcs: Array<{ value: string; label: string }> = []
  for (const label of REQUIRED_CTRL_PROCS) {
    const found = mergedCtrlProcs.get(label)
    if (!found) missing.push(`处理事项「${label}」`)
    else ctrlProcs.push({ value: found.value.trim(), label: found.label.trim() })
  }

  if (missing.length > 0) return { ok: false, missing }
  return {
    ok: true,
    filters: {
      caseTypeId: initData.caseTypeId || PATENT_CASE_TYPE_ID,
      country: { value: cn.value.trim(), label: cn.label.trim() },
      businessTypes,
      ctrlProcs,
    },
  }
}

/** 构造与原版 `downloader.py` 一致的 EASY 专利查询条件。 */
export function buildAgentQuotaPatentQuery(
  filters: AgentQuotaQueryFilters,
  startDate: string,
  endDate: string
): PatentSearchQuery {
  return {
    pageIndex: 1,
    pageSize: 20,
    is_proc: true,
    is_first: true,
    fields: {
      case_type: filters.caseTypeId,
      divisional_date_start: startDate,
      divisional_date_end: endDate,
      country: filters.country.value,
      business_type: filters.businessTypes.map(item => item.value).join(','),
      i_ctrl_proc: filters.ctrlProcs.map(item => item.value).join(','),
    },
    displayValues: {
      country: filters.country.label,
      business_type: filters.businessTypes.map(item => item.label).join(','),
      i_ctrl_proc: filters.ctrlProcs.map(item => item.label).join(','),
    },
    checks: { is_proc: true },
  }
}

function validYmd(year: number, month: number, day: number): string | null {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return null
  const dt = new Date(Date.UTC(year, month - 1, day))
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) return null
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

/** 解析 EASY Excel 中的日期单元格（支持 Excel 序列号及常见 YYYY-MM-DD / YYYY/MM/DD / 中文日期）。 */
export function parseExcelDate(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const serial = Number(trimmed)
    if (serial >= 1 && serial < 100_000) {
      const utcMs = Date.UTC(1899, 11, 30) + Math.floor(serial) * 86_400_000
      const dt = new Date(utcMs)
      return validYmd(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate())
    }
    return null
  }
  const match = trimmed.match(/^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})/)
  if (!match) return null
  return validYmd(Number(match[1]), Number(match[2]), Number(match[3]))
}

const HEADER_ALIASES: Record<string, 'agent' | 'filingDate' | 'applyType' | 'caseVolume'> = {
  案件代理人: 'agent',
  代理人: 'agent',
  新申请递交日: 'filingDate',
  分案日期: 'filingDate',
  申请类型: 'applyType',
  我方文号: 'caseVolume',
}

/** 探测表头并提取代理人额度统计所需的案件行（对齐 `analysis.py` 的前 3 行探测与无表头回退）。 */
export function parseAgentQuotaSheetRows(rows: string[][]): {
  records: AgentQuotaCaseRow[]
  detectedHeaderRow: number | null
} {
  if (!rows.length) throw new Error('Excel 表格为空，没有可统计的数据。')

  let headerIdx: number | null = null
  const scanLimit = Math.min(3, rows.length)
  for (let i = 0; i < scanLimit; i += 1) {
    const row = rows[i] ?? []
    const matched = new Set<string>()
    for (const cell of row) {
      const role = HEADER_ALIASES[cell.trim()]
      if (role && role !== 'caseVolume') matched.add(role)
    }
    if (matched.size >= 2) {
      headerIdx = i
      break
    }
  }

  const records: AgentQuotaCaseRow[] = []
  if (headerIdx !== null) {
    const header = rows[headerIdx] ?? []
    const colIndex: Partial<Record<'agent' | 'filingDate' | 'applyType' | 'caseVolume', number>> = {}
    header.forEach((cell, idx) => {
      const role = HEADER_ALIASES[cell.trim()]
      if (role && colIndex[role] === undefined) colIndex[role] = idx
    })

    const missing: string[] = []
    if (colIndex.agent === undefined) missing.push('案件代理人')
    if (colIndex.filingDate === undefined) missing.push('新申请递交日')
    if (colIndex.applyType === undefined) missing.push('申请类型')
    if (missing.length > 0) {
      throw new Error(`缺少必要的列：${missing.join('、')}`)
    }

    for (let r = headerIdx + 1; r < rows.length; r += 1) {
      const row = rows[r] ?? []
      if (!row.some(cell => cell.trim() !== '')) continue
      records.push({
        caseVolume: colIndex.caseVolume !== undefined ? (row[colIndex.caseVolume] ?? '').trim() : '',
        agent: (row[colIndex.agent!] ?? '').trim(),
        filingDate: parseExcelDate(row[colIndex.filingDate!] ?? '') ?? (row[colIndex.filingDate!] ?? '').trim(),
        applyType: (row[colIndex.applyType!] ?? '').trim(),
      })
    }
    return { records, detectedHeaderRow: headerIdx + 1 }
  }

  const maxCols = rows.reduce((acc, r) => Math.max(acc, r.length), 0)
  if (maxCols < 3) {
    throw new Error('Excel 文件必须至少包含三列数据（案件代理人、新申请递交日、申请类型）。')
  }
  for (const row of rows) {
    if (!row.some(cell => cell.trim() !== '')) continue
    records.push({
      caseVolume: '',
      agent: (row[0] ?? '').trim(),
      filingDate: parseExcelDate(row[1] ?? '') ?? (row[1] ?? '').trim(),
      applyType: (row[2] ?? '').trim(),
    })
  }
  return { records, detectedHeaderRow: null }
}

/** 按截止日期计算各代理人月度累计剩余额度与两类/三类年度余额。 */
export function calculateAgentQuota(
  records: readonly AgentQuotaCaseRow[],
  params: AgentQuotaParams
): AgentQuotaReport {
  const cutoffMatch = params.cutoffDate.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!cutoffMatch) throw new Error('截止日期格式无效，应为 YYYY-MM-DD。')
  const targetYear = Number(cutoffMatch[1])
  const targetMonth = Number(cutoffMatch[2])

  const months: string[] = []
  for (let m = 1; m <= targetMonth; m += 1) {
    months.push(`${targetYear}-${String(m).padStart(2, '0')}`)
  }

  const filtered: Array<{ agent: string; ymd: string; applyType: string }> = []
  for (const row of records) {
    const ymd = parseExcelDate(row.filingDate)
    if (!ymd || ymd > params.cutoffDate) continue
    filtered.push({
      agent: row.agent.trim() || '（未填写）',
      ymd,
      applyType: row.applyType.trim(),
    })
  }

  const agentOrder: string[] = []
  const seenAgents = new Set<string>()
  const counts = new Map<string, Map<string, { inv: number; util: number; design: number }>>()

  for (const item of filtered) {
    if (!seenAgents.has(item.agent)) {
      seenAgents.add(item.agent)
      agentOrder.push(item.agent)
    }
    if (Number(item.ymd.slice(0, 4)) !== targetYear) continue
    const ym = item.ymd.slice(0, 7)
    let byMonth = counts.get(item.agent)
    if (!byMonth) {
      byMonth = new Map()
      counts.set(item.agent, byMonth)
    }
    let entry = byMonth.get(ym)
    if (!entry) {
      entry = { inv: 0, util: 0, design: 0 }
      byMonth.set(ym, entry)
    }
    if (item.applyType === '发明') entry.inv += 1
    else if (item.applyType === '实用新型') entry.util += 1
    else if (item.applyType === '外观设计') entry.design += 1
  }

  const rows: AgentQuotaResultRow[] = agentOrder.map(agent => {
    const byMonth = counts.get(agent)
    let prevCombined = 0
    let prevDesign = 0
    let totalInv = 0
    let totalUtil = 0
    let totalDesign = 0
    let hasNegative = false

    const monthValues: AgentQuotaMonthValues[] = months.map((month, idx) => {
      const entry = byMonth?.get(month) ?? { inv: 0, util: 0, design: 0 }
      totalInv += entry.inv
      totalUtil += entry.util
      totalDesign += entry.design

      const currentCombined = params.monthlyInventUtilityTotal - (entry.inv + entry.util)
      const currentDesign = params.monthlyDesign - entry.design
      const inventUtilityRemaining = idx === 0 ? currentCombined : prevCombined + currentCombined
      const designRemaining = idx === 0 ? currentDesign : prevDesign + currentDesign
      prevCombined = inventUtilityRemaining
      prevDesign = designRemaining

      if (inventUtilityRemaining < 0 || designRemaining < 0) hasNegative = true
      return { month, inventUtilityRemaining, designRemaining }
    })

    const yearlyTwoRemaining = params.yearlyLimitTwo - (totalInv + totalUtil)
    const yearlyThreeRemaining = params.yearlyLimitThree - (totalInv + totalUtil + totalDesign)
    if (yearlyTwoRemaining < 0 || yearlyThreeRemaining < 0) hasNegative = true

    return {
      agent,
      months: monthValues,
      yearlyTwoRemaining,
      yearlyThreeRemaining,
      hasNegative,
    }
  })

  return {
    months,
    rows,
    totalInputCases: records.length,
    validCases: filtered.length,
    negativeAgents: rows.filter(r => r.hasNegative).length,
  }
}

/** 生成用于 Excel 导出的二维表头与行数据，并返回含负值行（0-based）以供高亮。 */
export function buildAgentQuotaExportRows(report: AgentQuotaReport): {
  rows: Array<Array<string | number>>
  highlightRows: number[]
} {
  const headers: string[] = ['案件代理人']
  for (const month of report.months) {
    headers.push(`${month}_发明和实用型总剩余`)
    headers.push(`${month}_外观剩余`)
  }
  headers.push('两类年度余额', '三类年度余额')

  const rows: Array<Array<string | number>> = [headers]
  const highlightRows: number[] = []

  report.rows.forEach((row, index) => {
    const line: Array<string | number> = [row.agent]
    for (const m of row.months) {
      line.push(m.inventUtilityRemaining, m.designRemaining)
    }
    line.push(row.yearlyTwoRemaining, row.yearlyThreeRemaining)
    rows.push(line)
    if (row.hasNegative) highlightRows.push(index + 1)
  })

  return { rows, highlightRows }
}

function escapeCsvCell(value: string | number): string {
  const text = String(value)
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

/** 生成带 UTF-8 BOM 的 CSV 文本。 */
export function buildAgentQuotaCsv(report: AgentQuotaReport): string {
  const { rows } = buildAgentQuotaExportRows(report)
  return `\uFEFF${rows.map(line => line.map(escapeCsvCell).join(',')).join('\r\n')}`
}

export function decodeBase64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes.buffer
}

export interface AgentQuotaDateRange {
  startDate: string
  endDate: string
  label: string
}

const MS_PER_DAY = 86_400_000

function parseUtcYmd(ymd: string): { year: number; month: number; day: number; ms: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd.trim())
  if (!m) return null
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  const ms = Date.UTC(year, month - 1, day)
  const check = new Date(ms)
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    return null
  }
  return { year, month, day, ms }
}

function formatUtcYmd(ms: number): string {
  const d = new Date(ms)
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
}

/** 将起止日期按自然月切片，用于流式分片拉取并降低单次 EASY 导出负载。 */
export function splitDateRangeByMonth(startDate: string, cutoffDate: string): AgentQuotaDateRange[] {
  const start = parseUtcYmd(startDate)
  const end = parseUtcYmd(cutoffDate)
  if (!start || !end || start.ms > end.ms) return []

  const ranges: AgentQuotaDateRange[] = []
  let year = start.year
  let month = start.month
  while (year < end.year || (year === end.year && month <= end.month)) {
    const monthStartMs = Date.UTC(year, month - 1, 1)
    const monthEndMs = Date.UTC(year, month, 0)
    const chunkStartMs = Math.max(start.ms, monthStartMs)
    const chunkEndMs = Math.min(end.ms, monthEndMs)
    if (chunkStartMs <= chunkEndMs) {
      ranges.push({
        startDate: formatUtcYmd(chunkStartMs),
        endDate: formatUtcYmd(chunkEndMs),
        label: `${year}-${String(month).padStart(2, '0')}`,
      })
    }
    month += 1
    if (month > 12) {
      month = 1
      year += 1
    }
  }
  return ranges
}

/** 当分片导出失败或超时时，将多天区间二分拆分为两个子区间重试。 */
export function bisectDateRange(range: AgentQuotaDateRange): [AgentQuotaDateRange, AgentQuotaDateRange] | null {
  const start = parseUtcYmd(range.startDate)
  const end = parseUtcYmd(range.endDate)
  if (!start || !end || end.ms <= start.ms) return null

  const totalDays = Math.round((end.ms - start.ms) / MS_PER_DAY)
  const midOffset = Math.floor(totalDays / 2)
  const leftEndMs = start.ms + midOffset * MS_PER_DAY
  const rightStartMs = leftEndMs + MS_PER_DAY

  const leftStart = formatUtcYmd(start.ms)
  const leftEnd = formatUtcYmd(leftEndMs)
  const rightStart = formatUtcYmd(rightStartMs)
  const rightEnd = formatUtcYmd(end.ms)

  return [
    { startDate: leftStart, endDate: leftEnd, label: `${leftStart.slice(5)}~${leftEnd.slice(5)}` },
    { startDate: rightStart, endDate: rightEnd, label: `${rightStart.slice(5)}~${rightEnd.slice(5)}` },
  ]
}

/** 校验下载队列项是否属于当前提交的导出任务，防止误命中历史失败项。 */
export function isMatchedExportQueueItem(
  item: { fileGuid: string; submittedAt?: string },
  knownGuids: ReadonlySet<string>,
  targetGuid?: string,
  submittedAtMs?: number,
): boolean {
  const guid = item.fileGuid.toLowerCase()
  if (targetGuid) {
    return guid === targetGuid.toLowerCase()
  }
  if (knownGuids.has(guid)) return false
  if (typeof submittedAtMs === 'number' && Number.isFinite(submittedAtMs) && item.submittedAt) {
    const parsedMs = Date.parse(item.submittedAt.trim().replace(/\//g, '-'))
    if (Number.isFinite(parsedMs) && parsedMs < submittedAtMs - 15_000) {
      return false
    }
  }
  return true
}

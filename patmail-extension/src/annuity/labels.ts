/**
 * 专利年费核查统一中文智能映射表。
 * 用于确保所有 UI 表格、详情抽屉与导出 Excel 报表中不出现生硬的英文枚举/代码值。
 */

const FEE_SOURCE_LABELS: Record<string, string> = {
  CNIPA: '国知局官网',
  EASY: '知易通',
  INTERACTIVE: '专利缴费服务',
  CPQUERY: '审查信息查询',
  MANUAL: '手动导入',
  EXCEL: 'Excel导入',
  CSV: 'CSV导入',
  EASY_LARGE: '大客户知易通',
  EASY_SME: '中小客户知易通',
  HISTORY: '历史任务',
}

const FEE_CATEGORY_LABELS: Record<string, string> = {
  ANNUAL_FEE: '年费',
  SURCHARGE: '滞纳金',
  RESTORATION_FEE: '恢复权利费',
  OTHER: '其他费用',
  UNCLASSIFIED: '待分类费用',
}

const CURRENCY_LABELS: Record<string, string> = {
  CNY: '人民币',
  RMB: '人民币',
  USD: '美元',
  EUR: '欧元',
  JPY: '日元',
  GBP: '英镑',
  CHF: '瑞士法郎',
  HKD: '港币',
  TWD: '新台币',
  KRW: '韩元',
}

const PAYMENT_STATUS_LABELS: Record<string, string> = {
  PAID: '已缴',
  UNPAID: '未缴',
  PARTIALLY_PAID: '部分已缴',
  NO_PAYABLE_RECORD: '无应缴记录',
  UNKNOWN: '未知',
}

const LEGAL_STATUS_LABELS: Record<string, string> = {
  VALID: '专利权有效',
  PENDING: '审查中',
  TERMINATED: '专利权终止',
  INVALIDATED: '已无效',
  UNKNOWN: '未知',
}

const RISK_STATUS_LABELS: Record<string, string> = {
  NORMAL: '正常',
  UPCOMING: '临期提醒',
  OVERDUE: '已逾期',
  SURCHARGE_WINDOW: '滞纳金窗口期',
  RECONCILIATION_CONFLICT: '双源异常',
  TERMINATED_OR_INVALID: '权属终止/无效',
  UNKNOWN: '未知',
}

const EXECUTION_STATUS_LABELS: Record<string, string> = {
  QUEUED: '排队中',
  RUNNING: '核查中',
  SUCCEEDED: '查询成功',
  FAILED: '查询失败',
  PARTIAL: '部分完成',
  PAUSED: '已暂停',
  CANCELLED: '已取消',
  AUTH_REQUIRED: '需重新登录',
  UNKNOWN: '状态未知',
}

const SEVERITY_LABELS: Record<string, string> = {
  P0: '严重',
  P1: '高风险',
  P2: '提示',
}

const CONFIDENCE_LABELS: Record<string, string> = {
  CONFIRMED: '已确认',
  INFERRED: '系统推断',
  UNKNOWN: '待人工核实',
}

const MANUAL_REVIEW_STATUS_LABELS: Record<string, string> = {
  PENDING: '待复核',
  CONFIRMED_ANOMALY: '已确认异常',
  ACCEPTED_DIFF: '已接受差异',
  MANUAL_FOLLOWUP: '待人工跟进',
}

const ERROR_CODE_LABELS: Record<string, string> = {
  AUTH_REQUIRED: '会话未登录或已过期',
  RATE_LIMITED: '官网访问频控',
  PERMISSION_DENIED: '无查询权限',
  INVALID_NUMBER: '申请号格式无效',
  PARSE_ERROR: '响应解析异常',
  TIMEOUT: '请求超时',
  ERROR: '网络或接口异常',
}

function lookupLabel(map: Record<string, string>, raw: string | null | undefined, fallback = ''): string {
  const text = (raw ?? '').trim()
  if (!text) return fallback
  return map[text.toUpperCase()] ?? text
}

export function formatFeeSourceLabel(source: string | null | undefined): string {
  return lookupLabel(FEE_SOURCE_LABELS, source)
}

export function formatFeeCategoryLabel(category: string | null | undefined): string {
  return lookupLabel(FEE_CATEGORY_LABELS, category)
}

export function formatCurrencyLabel(currency: string | null | undefined): string {
  return lookupLabel(CURRENCY_LABELS, currency)
}

export function formatPaymentStatusLabel(status: string | null | undefined): string {
  return lookupLabel(PAYMENT_STATUS_LABELS, status)
}

export function formatLegalStatusLabel(status: string | null | undefined): string {
  return lookupLabel(LEGAL_STATUS_LABELS, status)
}

export function formatRiskStatusLabel(status: string | null | undefined): string {
  return lookupLabel(RISK_STATUS_LABELS, status)
}

export function formatExecutionStatusLabel(status: string | null | undefined): string {
  return lookupLabel(EXECUTION_STATUS_LABELS, status)
}

export function formatSeverityLabel(severity: string | null | undefined): string {
  return lookupLabel(SEVERITY_LABELS, severity)
}

export function formatConfidenceLabel(confidence: string | null | undefined): string {
  return lookupLabel(CONFIDENCE_LABELS, confidence)
}

export function formatManualReviewStatusLabel(status: string | null | undefined): string {
  return lookupLabel(MANUAL_REVIEW_STATUS_LABELS, status)
}

export function formatErrorCodeLabel(code: string | null | undefined): string {
  return lookupLabel(ERROR_CODE_LABELS, code)
}

/**
 * 将 ISO 时间戳（如 2026-12-31T03:07:55.292Z）格式化为本地 `YYYY-MM-DD HH:mm:ss`。
 */
export function formatLocalDateTime(iso: string | null | undefined): string {
  const text = (iso ?? '').trim()
  if (!text) return ''
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(text)) return text
  const date = new Date(text)
  if (Number.isNaN(date.getTime())) return text
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

const ALL_LABEL_MAPS: ReadonlyArray<Record<string, string>> = [
  FEE_CATEGORY_LABELS,
  PAYMENT_STATUS_LABELS,
  CURRENCY_LABELS,
  FEE_SOURCE_LABELS,
  LEGAL_STATUS_LABELS,
  RISK_STATUS_LABELS,
  EXECUTION_STATUS_LABELS,
  SEVERITY_LABELS,
  CONFIDENCE_LABELS,
  MANUAL_REVIEW_STATUS_LABELS,
  ERROR_CODE_LABELS,
]

/**
 * 通用智能映射：命中任一已知英文代码（大小写不敏感）即返回中文说明，已是中文或未知业务文本原样保留。
 */
export function smartMapAnnuityText(raw: string | null | undefined): string {
  const text = (raw ?? '').trim()
  if (!text) return ''
  const upper = text.toUpperCase()
  for (const map of ALL_LABEL_MAPS) {
    if (map[upper]) return map[upper]
  }
  return text
}

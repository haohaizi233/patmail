export interface OverviewMetrics {
  organizationId: string
  totalRuns: number
  activeUsers: number
  activeTerminals?: number
  verifiedItems: number
  failedItems: number
  unknownItems: number
  confirmedSuccessRate: number | null
  verificationCoverageRate?: number | null
  volumeByWorkflow?: Record<string, { verified: number; failed: number; unknown: number }>
  automationWallClockHours?: number
  baselineWorkloadHours: number | null
  humanInterventionHours?: number | null
  estimatedNetLaborSavedHours?: number | null
  estimatedSavedHours: number | null
  totalInstallations: number
  unsyncedInstallations: number
  lastDataSyncedAt: string | null
}

export interface WorkflowMetric {
  workflowId: string
  categoryId: string
  runCount: number
  activeUsers: number
  verifiedItems: number
  failedItems: number
  unknownItems: number
  confirmedSuccessRate: number | null
  avgDurationMs: number
  p50DurationMs: number
  p95DurationMs: number
  errorCount: number
}

export interface DepartmentMetric {
  departmentId: string
  runCount: number
  activeUsers: number
  workflowCount: number
  verifiedItems: number
  failedItems: number
  confirmedSuccessRate: number | null
}

export interface WorkflowRunItem {
  installation_id?: string
  run_id: string
  workflow_id: string
  extension_version: string | null
  status: string
  started_at: string
  duration_ms: number | null
  item_verified: number
  item_failed: number
  item_unknown: number
  error_count: number
  has_wal_pending: number
  data_complete: number
  completeness_status?: string
}

export interface SpanItem {
  event_id: string
  event_type: string
  severity: string
  occurred_at: string
  span_id: string | null
  parent_span_id: string | null
  step_id: string | null
  capability_id: string | null
  outcome_status: string | null
  duration_ms: number | null
  error_code: string | null
  side_effect_state: string | null
}

export interface ErrorItem {
  fingerprint: string
  workflow_id: string
  error_category: string
  error_code: string
  component_id: string
  status: string
  occurrence_count: number
  first_seen_at: string
  last_seen_at: string
  primary_version: string | null
  sample_run_id: string | null
  recoverable: number
}

export interface InstallationItem {
  installation_id: string
  extension_version: string
  desktop_version: string | null
  browser_major_version: number | null
  compatibility_target: string | null
  last_received_at: string | null
  last_sync_at: string | null
  last_sync_error: string | null
  healthStatus: string
}

export interface RegressionItem {
  extensionVersion: string
  sampleSize: number
  sufficientSample: boolean
  failedRunRate: number
  p50DurationMs: number
  p95DurationMs: number
  walPendingCount: number
}

export interface BaselineItem {
  baseline_id: string
  workflow_id: string
  business_unit: string
  baseline_seconds_per_unit: number
  hourly_cost_cny: number | null
  sample_size: number
  confidence_level: string
  review_status: string
  effective_from: string
  effective_until: string | null
}

export interface SessionAuth {
  token: string
  userId: string
  organizationId: string
  roles: string[]
  departmentIds: string[]
}

export function buildHeaders(token: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  }
  if (token) headers.Authorization = `Bearer ${token}`
  return headers
}

export async function apiLogin(username: string, password: string): Promise<SessionAuth> {
  const resp = await fetch('/api/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  if (!resp.ok) throw new Error(`登录失败（HTTP ${resp.status}）`)
  return (await resp.json()) as SessionAuth
}

export async function apiLogout(token: string): Promise<void> {
  if (!token) return
  try {
    await fetch('/api/v1/auth/logout', {
      method: 'POST',
      headers: buildHeaders(token),
    })
  } catch {
    /* ignore logout network errors */
  }
}

export async function apiGet<T>(path: string, token: string, signal?: AbortSignal): Promise<T> {
  const resp = await fetch(path, { headers: buildHeaders(token), signal })
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
  return (await resp.json()) as T
}

export async function apiPost<T>(path: string, body: unknown, token: string): Promise<T> {
  const resp = await fetch(path, {
    method: 'POST',
    headers: buildHeaders(token),
    body: JSON.stringify(body),
  })
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
  return (await resp.json()) as T
}

export async function apiPatch<T>(path: string, body: unknown, token: string): Promise<T> {
  const resp = await fetch(path, {
    method: 'PATCH',
    headers: buildHeaders(token),
    body: JSON.stringify(body),
  })
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
  return (await resp.json()) as T
}

export const WORKFLOW_DISPLAY_NAMES: Record<string, string> = {
  'pct-reminder': 'PCT 提醒',
  'pct-pengcheng': 'PCT 鹏城专案',
  'file-manage': '文件管理（自动发文）',
  'filing-export': '递交管理导出',
  hague: '海牙新申请',
  jihua: '季华实验室文件导入',
  billing: '涉外请款',
  pctNotice: 'PCT 官文下载上传',
  feeReduce: '请求费用减缓',
  mismatchCheck: '货不对板筛查',
  geelyProposal: '吉利新建提案',
  cmbTransfer: '招商官文转文',
  tclTransfer: 'TCL 官文上传',
  qihu360Transfer: '360 转文自动化',
  qihu360Proposal: '360 立案',
  yunnanGridProposal: '云南电网立案',
  lawArticleRemarks: '引用法条自动备注',
  mideaOaFeedback: '美的 OA 反馈',
  agentQuota: '代理人数据统计',
  monthlyReport: '大客户月度报表',
  publicationIntake: '收文公布',
}

export function workflowLabel(id: string): string {
  return WORKFLOW_DISPLAY_NAMES[id] ?? id
}

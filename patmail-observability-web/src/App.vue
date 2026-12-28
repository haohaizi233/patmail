<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  apiGet,
  apiLogin,
  apiLogout,
  apiPatch,
  apiPost,
  clearCatalogCache,
  fetchWorkflowCatalog,
  formatSavedHoursDisplay,
  workflowLabel,
  type BaselineItem,
  type DepartmentMetric,
  type ErrorItem,
  type InstallationItem,
  type OverviewMetrics,
  type ReconciliationReport,
  type RegressionItem,
  type SessionAuth,
  type SpanItem,
  type WorkflowMetric,
  type WorkflowRunItem,
} from './services/api'
import PolicyCenterPanel from './components/PolicyCenterPanel.vue'
import DataFreshnessPanel from './components/DataFreshnessPanel.vue'
import BusinessVolumeGrid from './components/BusinessVolumeGrid.vue'
import ReconciliationSummary from './components/ReconciliationSummary.vue'
import {
  DEFAULT_REPORT_TIMEZONE,
  buildDateQueryParams,
  computeQuickDateRange,
  formatDateInTimeZone,
  validateDateRangeInput,
} from './utils/report-date'
import {
  completenessLabelZh,
  computeRunShareBreakdown,
  computeVerificationPassRate,
  formatIdentityCount,
  runGroupLabelZh,
} from './utils/metric-semantics'

type PageId =
  | 'overview'
  | 'workflows'
  | 'departments'
  | 'baselines'
  | 'runs'
  | 'trace'
  | 'errors'
  | 'releases'
  | 'installations'
  | 'reconciliation'
  | 'policies'

const SESSION_KEY = 'patmail_obs_session_v1'
const activePage = ref<PageId>('overview')
const session = ref<SessionAuth | null>(null)
const loginUser = ref('')
const loginPass = ref('')
const loginError = ref('')

const loading = ref(false)
const errorState = ref('')
let activeController: AbortController | null = null

const dateFrom = ref('')
const dateTo = ref('')
const reportTimezone = ref(DEFAULT_REPORT_TIMEZONE)
const activeQuickDate = ref<'today' | 'yesterday' | '7d' | '30d' | ''>('')

const overview = ref<OverviewMetrics | null>(null)
const workflowMetrics = ref<WorkflowMetric[]>([])
const departmentMetrics = ref<DepartmentMetric[]>([])
const baselines = ref<BaselineItem[]>([])
const runs = ref<WorkflowRunItem[]>([])
const runsTotal = ref(0)
const runsAllTotal = ref(0)
const runFilterGroup = ref<'counted' | 'all' | 'subflow' | 'orphan' | 'uncounted'>('counted')
const runGroupCounts = ref<Record<'counted' | 'subflow' | 'orphan' | 'uncounted', number>>({
  counted: 0,
  subflow: 0,
  orphan: 0,
  uncounted: 0,
})
const runsOffset = ref(0)
const runsLimit = 25
const selectedRunId = ref('')
const selectedInstallationId = ref('')
const spans = ref<SpanItem[]>([])
const errors = ref<ErrorItem[]>([])
const regressions = ref<RegressionItem[]>([])
const installations = ref<InstallationItem[]>([])
const reconciliation = ref<ReconciliationReport | null>(null)
const copyTraceMsg = ref('')

const runFilterWorkflow = ref('')
const runFilterStatus = ref('')

const enrollDeptInput = ref('')
const issuedEnrollToken = ref('')
const issuedEnrollExpires = ref('')
const issuedEnrollOrg = ref('')
const issuedEnrollDept = ref('')
const enrollIssueMsg = ref('')
let enrollClearTimer: ReturnType<typeof setTimeout> | null = null

function clearIssuedEnrollToken(): void {
  if (enrollClearTimer !== null) {
    clearTimeout(enrollClearTimer)
    enrollClearTimer = null
  }
  issuedEnrollToken.value = ''
  issuedEnrollExpires.value = ''
  issuedEnrollOrg.value = ''
  issuedEnrollDept.value = ''
}

async function issueEnrollmentToken(): Promise<void> {
  if (!session.value?.token) return
  enrollIssueMsg.value = ''
  clearIssuedEnrollToken()
  try {
    const res = await apiPost<{ enrollmentToken: string; expiresAt: string; organizationId?: string; departmentId?: string | null }>(
      '/api/v1/enrollment-tokens',
      { departmentId: enrollDeptInput.value.trim() || null, purpose: 'terminal_enroll', expiresInHours: 72 },
      session.value.token,
    )
    issuedEnrollToken.value = res.enrollmentToken
    issuedEnrollExpires.value = res.expiresAt
    issuedEnrollOrg.value = res.organizationId || session.value.organizationId || ''
    issuedEnrollDept.value = res.departmentId || enrollDeptInput.value.trim() || '未分配部门'
    enrollIssueMsg.value = '已签发一次性注册凭证（仅显示一次，请勿转发至公开群；5 分钟或离开本页后自动清除）'
    enrollClearTimer = setTimeout(() => {
      clearIssuedEnrollToken()
      enrollIssueMsg.value = '凭证已因超时自动清除显示'
    }, 5 * 60_000)
  } catch (err) {
    enrollIssueMsg.value = err instanceof Error ? err.message : '签发失败'
  }
}

async function copyEnrollToken(): Promise<void> {
  const token = issuedEnrollToken.value
  if (!token) return
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(token)
    } else {
      const ta = document.createElement('textarea')
      ta.value = token
      ta.setAttribute('readonly', '')
      ta.style.position = 'fixed'
      ta.style.left = '-9999px'
      document.body.appendChild(ta)
      ta.select()
      const ok = document.execCommand('copy')
      document.body.removeChild(ta)
      if (!ok) throw new Error('execCommand copy failed')
    }
    enrollIssueMsg.value = '已复制到剪贴板，去 PatMail「系统设置 → 运行日志与诊断」粘贴并点「终端注册」即可'
  } catch {
    enrollIssueMsg.value = '复制失败，请手动选中凭证复制'
  }
}

const newBl = ref({
  workflowId: 'publicationIntake',
  businessUnit: 'publication_notice',
  baselineSecondsPerUnit: 120,
  sampleSize: 30,
  effectiveFrom: formatDateInTimeZone(new Date(), DEFAULT_REPORT_TIMEZONE),
  reviewStatus: 'draft' as 'draft' | 'approved',
})

const pageTitles: Record<PageId, string> = {
  overview: '企业自动化总览',
  workflows: '工作流效能分析',
  departments: '部门分析',
  baselines: '自动化效能基线',
  runs: '工作流运行列表',
  trace: '运行链路追踪',
  errors: '错误聚类分析',
  releases: '版本回归检测',
  installations: '终端健康管理',
  reconciliation: '数据对账',
  policies: '遥测策略中心',
}

const traceTimeline = computed(() => {
  if (!spans.value.length) return []
  const times = spans.value.map(s => Date.parse(s.occurred_at) || 0)
  const minT = Math.min(...times)
  const maxT = Math.max(...times.map((t, i) => t + (spans.value[i].duration_ms || 100)))
  const total = Math.max(100, maxT - minT)
  return spans.value.map((s, idx) => {
    const startPct = ((times[idx] - minT) / total) * 100
    const widthPct = s.duration_ms !== null ? Math.max(2, (s.duration_ms / total) * 100) : 2
    return {
      ...s,
      depth: s.parent_span_id ? 1 : 0,
      startPct: Math.min(98, startPct),
      widthPct: Math.min(100 - startPct, widthPct),
    }
  })
})

function timeQuery(): string {
  const s = buildDateQueryParams(dateFrom.value, dateTo.value).toString()
  return s ? `?${s}` : ''
}

function formatRate(rate: number | null | undefined): string {
  if (rate === null || rate === undefined) return '暂无数据'
  return `${(rate * 100).toFixed(1)}%`
}

const pageSubtitles: Record<PageId, string> = {
  overview: '实时掌握自动化执行规模、分单位业务产量与终端同步健康度',
  workflows: '按工作流维度下钻查看执行次数、时延分布与错误情况',
  departments: '跨部门自动化覆盖率与分单位业务产量聚合分析',
  baselines: '维护人工处理耗时基线，支撑可审计的节省工时估算',
  runs: '按工作流、状态与时间范围检索终端上报的单次运行记录',
  trace: '可视化查看单次运行各步骤耗时与副作用状态瀑布图',
  errors: '聚合高频异常指纹并跟踪排查、修复与关闭状态',
  releases: '按扩展版本横向对比失败率、时延分位与 WAL 待核验量',
  installations: '签发一次性注册凭证并监控各终端同步与在线健康状态',
  reconciliation: '独立校验事件守恒、运行终态与业务投影一致性',
  policies: '统一管理采集开关、午休上传窗口、工作流覆盖与限时诊断',
}

function statusBadgeClass(status: string): string {
  if (status === 'success' || status === 'approved' || status === 'resolved' || status === 'healthy') return 'badge ok'
  if (status === 'failed' || status === 'sync_failed' || status === 'error') return 'badge err'
  if (status === 'open' || status === 'investigating' || status === 'draft' || status === 'unknown' || status === 'pending') return 'badge warn'
  return 'badge neutral'
}

function formatTime(iso: string | null | undefined): string {
  if (!iso) return '尚未同步'
  const dt = new Date(iso)
  return Number.isNaN(dt.getTime()) ? iso : dt.toLocaleString('zh-CN', { hour12: false })
}

async function doLogin(): Promise<void> {
  loginError.value = ''
  clearIssuedEnrollToken()
  try {
    const res = await apiLogin(loginUser.value.trim(), loginPass.value)
    session.value = res
    localStorage.setItem(SESSION_KEY, JSON.stringify(res))
    loginPass.value = ''
    await loadCurrentPage()
  } catch (err) {
    loginError.value = err instanceof Error ? err.message : '登录失败'
  }
}

function logout(): void {
  const tok = session.value?.token
  clearIssuedEnrollToken()
  clearCatalogCache()
  enrollIssueMsg.value = ''
  if (tok) void apiLogout(tok)
  session.value = null
  localStorage.removeItem(SESSION_KEY)
  errorState.value = ''
}

async function loadCurrentPage(): Promise<void> {
  if (!session.value?.token) return
  if (activePage.value !== 'installations' && issuedEnrollToken.value) {
    clearIssuedEnrollToken()
  }
  const rangeCheck = validateDateRangeInput(dateFrom.value, dateTo.value)
  if (!rangeCheck.ok) {
    if (activeController) activeController.abort()
    errorState.value = rangeCheck.message
    return
  }
  if (activeController) activeController.abort()
  const controller = new AbortController()
  activeController = controller
  loading.value = true
  errorState.value = ''
  const tok = session.value.token

  try {
    const tq = timeQuery()
    if (activePage.value === 'overview') {
      const [ov, wf] = await Promise.all([
        apiGet<OverviewMetrics>(`/api/v1/metrics/overview${tq}`, tok, controller.signal),
        apiGet<{ items: WorkflowMetric[] }>(`/api/v1/metrics/workflows${tq}`, tok, controller.signal),
      ])
      overview.value = ov
      if (ov.reportTimezone) reportTimezone.value = ov.reportTimezone
      workflowMetrics.value = wf.items
    } else if (activePage.value === 'workflows') {
      const wf = await apiGet<{ items: WorkflowMetric[] }>(`/api/v1/metrics/workflows${tq}`, tok, controller.signal)
      workflowMetrics.value = wf.items
    } else if (activePage.value === 'departments') {
      const dm = await apiGet<{ items: DepartmentMetric[] }>(`/api/v1/metrics/departments${tq}`, tok, controller.signal)
      departmentMetrics.value = dm.items
    } else if (activePage.value === 'baselines') {
      const res = await apiGet<{ items: BaselineItem[] }>('/api/v1/baselines', tok, controller.signal)
      baselines.value = res.items
    } else if (activePage.value === 'runs') {
      const params = buildDateQueryParams(dateFrom.value, dateTo.value, {
        ...(runFilterWorkflow.value ? { workflowId: runFilterWorkflow.value } : {}),
        ...(runFilterStatus.value ? { status: runFilterStatus.value } : {}),
        runGroup: runFilterGroup.value,
        limit: String(runsLimit),
        offset: String(runsOffset.value),
      })
      const res = await apiGet<{
        total: number
        allTotal?: number
        groupCounts?: Record<'counted' | 'subflow' | 'orphan' | 'uncounted', number>
        items: WorkflowRunItem[]
      }>(`/api/v1/workflow-runs?${params.toString()}`, tok, controller.signal)
      runs.value = res.items
      runsTotal.value = res.total
      runsAllTotal.value = res.allTotal ?? res.total
      if (res.groupCounts) {
        runGroupCounts.value = res.groupCounts
      }
    } else if (activePage.value === 'trace' && selectedRunId.value) {
      const traceUrl = selectedInstallationId.value
        ? `/api/v1/installations/${encodeURIComponent(selectedInstallationId.value)}/workflow-runs/${encodeURIComponent(selectedRunId.value)}/spans`
        : `/api/v1/workflow-runs/${encodeURIComponent(selectedRunId.value)}/spans`
      const res = await apiGet<{ items: SpanItem[] }>(traceUrl, tok, controller.signal)
      spans.value = res.items
    } else if (activePage.value === 'errors') {
      const res = await apiGet<{ items: ErrorItem[] }>('/api/v1/errors', tok, controller.signal)
      errors.value = res.items
    } else if (activePage.value === 'releases') {
      const res = await apiGet<{ items: RegressionItem[] }>('/api/v1/releases/regressions', tok, controller.signal)
      regressions.value = res.items
    } else if (activePage.value === 'installations') {
      const res = await apiGet<{ items: InstallationItem[] }>('/api/v1/installations', tok, controller.signal)
      installations.value = res.items
    } else if (activePage.value === 'reconciliation') {
      const rec = await apiGet<ReconciliationReport>(`/api/v1/reconciliation${tq}`, tok, controller.signal)
      reconciliation.value = rec
      if (rec.reportTimezone) reportTimezone.value = rec.reportTimezone
    }
    // Unified cached fetch of dynamic workflow catalog (never swallows errors into [])
    void fetchWorkflowCatalog(tok, { signal: controller.signal })
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') return
    const msg = err instanceof Error ? err.message : '请求失败'
    if (msg.includes('401')) {
      logout()
      errorState.value = '登录态已过期，请重新登录'
    } else if (msg.includes('403')) {
      errorState.value = '无权限访问当前视图（后端 RBAC 已拦截）'
    } else {
      errorState.value = `接口加载失败：${msg}`
    }
  } finally {
    if (activeController === controller) {
      loading.value = false
      activeController = null
    }
  }
}

async function createBaseline(): Promise<void> {
  if (!session.value?.token) return
  try {
    await apiPost('/api/v1/baselines', newBl.value, session.value.token)
    await loadCurrentPage()
  } catch (err) {
    errorState.value = err instanceof Error ? err.message : '创建基线失败'
  }
}

function drillToWorkflow(workflowId: string): void {
  runFilterWorkflow.value = workflowId
  runFilterGroup.value = 'counted'
  runsOffset.value = 0
  activePage.value = 'runs'
}

function drillToCountedRuns(): void {
  runFilterWorkflow.value = ''
  runFilterStatus.value = ''
  runFilterGroup.value = 'counted'
  runsOffset.value = 0
  if (activePage.value === 'runs') {
    void loadCurrentPage()
  } else {
    activePage.value = 'runs'
  }
}

function selectRunGroup(group: 'counted' | 'all' | 'subflow' | 'orphan' | 'uncounted'): void {
  runFilterGroup.value = group
  runsOffset.value = 0
  void loadCurrentPage()
}

const overviewRunShares = computed(() =>
  overview.value
    ? computeRunShareBreakdown(overview.value)
    : { completedPct: '暂无可核验结果', partialPct: '暂无可核验结果', failedPct: '暂无可核验结果', remainingCount: 0 },
)

const overviewUnitPassSummary = computed(() => {
  const units = overview.value?.volumeByUnit ?? []
  if (!units.length) return { primary: '暂无可核验结果', detail: '暂无分单位业务核验记录' }
  const first = units[0]
  const r = computeVerificationPassRate(first.verified, first.failed)
  const detail = units
    .slice(0, 3)
    .map(u => {
      const ur = computeVerificationPassRate(u.verified, u.failed)
      return ur.denominator > 0 ? `${u.verified}/${ur.denominator} (${ur.label})` : ur.label
    })
    .join(' · ')
  return {
    primary: r.denominator > 0 ? `${first.verified}/${r.denominator} · ${r.label}` : r.label,
    detail: units.length > 1 ? `按单位分列：${detail}` : `跳过 ${first.skipped} 项不计入分母`,
  }
})

const overviewQualityHint = computed(() => {
  const ov = overview.value
  if (!ov) return ''
  const parts: string[] = []
  if (ov.catalogSnapshotConsistent === false) parts.push('计量目录快照待同步')
  if ((ov.unknownOutcomeRunCount ?? 0) > 0) parts.push(`未知结果 ${ov.unknownOutcomeRunCount} 次`)
  if ((ov.workflowPartialCount ?? 0) > 0) parts.push(`部分完成 ${ov.workflowPartialCount} 次`)
  if (ov.unsyncedInstallations > 0) parts.push(`未同步终端 ${ov.unsyncedInstallations} 台`)
  return parts.join(' · ')
})

function applyQuickDate(preset: 'today' | 'yesterday' | '7d' | '30d'): void {
  activeQuickDate.value = preset
  const range = computeQuickDateRange(preset, new Date(), reportTimezone.value)
  dateFrom.value = range.from
  dateTo.value = range.to
  void loadCurrentPage()
}

function clearDateRange(): void {
  activeQuickDate.value = ''
  dateFrom.value = ''
  dateTo.value = ''
  errorState.value = ''
  void loadCurrentPage()
}

async function copySanitizedTrace(): Promise<void> {
  if (!spans.value.length) return
  copyTraceMsg.value = ''
  const payload = JSON.stringify({ runId: selectedRunId.value, installationId: selectedInstallationId.value, spans: spans.value }, null, 2)
  try {
    await navigator.clipboard.writeText(payload)
    copyTraceMsg.value = '已复制脱敏诊断 JSON'
  } catch {
    copyTraceMsg.value = '复制失败，请手动选中'
  }
}

function openTrace(runId: string, installationId = ''): void {
  selectedRunId.value = runId
  selectedInstallationId.value = installationId
  activePage.value = 'trace'
}

async function updateErrorLifecycle(fp: string, status: string): Promise<void> {
  if (!session.value?.token) return
  try {
    await apiPatch(`/api/v1/errors/${encodeURIComponent(fp)}`, { status }, session.value.token)
    await loadCurrentPage()
  } catch (err) {
    errorState.value = err instanceof Error ? err.message : '更新状态失败'
  }
}

watch(activePage, () => {
  void loadCurrentPage()
})

function handleVisibilityRefresh(): void {
  if (document.visibilityState === 'visible' && session.value?.token && !loading.value) {
    void loadCurrentPage()
  }
}

onMounted(() => {
  try {
    const raw = localStorage.getItem(SESSION_KEY)
    if (raw) session.value = JSON.parse(raw) as SessionAuth
  } catch {
    /* ignore */
  }
  if (session.value?.token) void loadCurrentPage()
  document.addEventListener('visibilitychange', handleVisibilityRefresh)
})

onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', handleVisibilityRefresh)
  if (activeController) activeController.abort()
})
</script>

<template>
  <div v-if="!session" class="login-shell">
    <div class="login-card">
      <div class="login-brand">
        <div class="brand-mark" aria-hidden="true">P</div>
        <div>
          <h2 class="login-title">PatMail Observability</h2>
          <p class="login-sub">企业自动化可观测性与治理平台</p>
        </div>
      </div>
      <p class="muted" style="margin: 0; font-size: 13px;">请使用管理员签发的账号登录（服务端 RBAC 会话认证）。</p>
      <form class="login-form" @submit.prevent="doLogin">
        <label class="field-label">
          <span>用户名</span>
          <input v-model="loginUser" class="field-input" placeholder="输入管理员用户名" autocomplete="username" required />
        </label>
        <label class="field-label">
          <span>密码</span>
          <input v-model="loginPass" class="field-input" type="password" placeholder="输入登录密码" autocomplete="current-password" required />
        </label>
        <div v-if="loginError" class="alert-banner err">{{ loginError }}</div>
        <button class="btn primary login-submit" type="submit">登录控制台</button>
      </form>
    </div>
  </div>

  <div v-else class="layout">
    <aside class="sidebar">
      <div class="brand">
        <div class="brand-row">
          <div class="brand-mark" aria-hidden="true">P</div>
          <div>
            <div class="brand-title">PatMail Observability</div>
            <div class="brand-subtitle">企业级可观测性中心</div>
          </div>
        </div>
        <div class="brand-meta">
          <span class="meta-chip" :title="session.organizationId">{{ session.organizationId }}</span>
          <span class="meta-chip" :title="session.roles.join(', ')">{{ session.roles.join(', ') }}</span>
        </div>
      </div>

      <div class="nav-group">
        <div class="nav-label">管理者效能看板</div>
        <button class="nav-btn" :class="{ active: activePage === 'overview' }" @click="activePage = 'overview'">企业自动化总览</button>
        <button class="nav-btn" :class="{ active: activePage === 'workflows' }" @click="activePage = 'workflows'">工作流效能分析</button>
        <button class="nav-btn" :class="{ active: activePage === 'departments' }" @click="activePage = 'departments'">部门分析</button>
        <button class="nav-btn" :class="{ active: activePage === 'baselines' }" @click="activePage = 'baselines'">自动化效能基线</button>
      </div>

      <div class="nav-group">
        <div class="nav-label">开发者诊断中心</div>
        <button class="nav-btn" :class="{ active: activePage === 'runs' }" @click="activePage = 'runs'">工作流运行列表</button>
        <button class="nav-btn" :class="{ active: activePage === 'trace' }" @click="activePage = 'trace'">运行链路追踪</button>
        <button class="nav-btn" :class="{ active: activePage === 'errors' }" @click="activePage = 'errors'">错误聚类分析</button>
        <button class="nav-btn" :class="{ active: activePage === 'releases' }" @click="activePage = 'releases'">版本回归检测</button>
        <button class="nav-btn" :class="{ active: activePage === 'installations' }" @click="activePage = 'installations'">终端健康管理</button>
        <button class="nav-btn" :class="{ active: activePage === 'reconciliation' }" @click="activePage = 'reconciliation'">数据对账</button>
        <button class="nav-btn" :class="{ active: activePage === 'policies' }" @click="activePage = 'policies'">遥测策略中心</button>
      </div>

      <div class="sidebar-footer">
        <button class="btn logout-btn" @click="logout">退出登录</button>
      </div>
    </aside>

    <main class="main">
      <header class="topbar">
        <div class="topbar-title-wrap">
          <h1>{{ pageTitles[activePage] }}</h1>
          <span class="topbar-sub">{{ pageSubtitles[activePage] }}</span>
        </div>
        <div class="toolbar-controls">
          <div class="quick-date-group" role="group" aria-label="快捷时间范围">
            <button class="quick-date-btn" :class="{ active: activeQuickDate === 'today' }" @click="applyQuickDate('today')">今天</button>
            <button class="quick-date-btn" :class="{ active: activeQuickDate === 'yesterday' }" @click="applyQuickDate('yesterday')">昨天</button>
            <button class="quick-date-btn" :class="{ active: activeQuickDate === '7d' }" @click="applyQuickDate('7d')">近 7 天</button>
            <button class="quick-date-btn" :class="{ active: activeQuickDate === '30d' }" @click="applyQuickDate('30d')">近 30 天</button>
          </div>
          <div class="date-range-group">
            <input v-model="dateFrom" type="date" class="field-input compact" aria-label="开始日期" @change="activeQuickDate = ''" />
            <span class="date-sep">至</span>
            <input v-model="dateTo" type="date" class="field-input compact" aria-label="截止日期" @change="activeQuickDate = ''" />
            <button v-if="dateFrom || dateTo" class="quick-date-btn" type="button" @click="clearDateRange">清空</button>
          </div>
          <span class="badge neutral" title="报表与自然日筛选使用的业务时区">统计时区：{{ reportTimezone }}</span>
          <button class="btn primary" :disabled="loading" @click="loadCurrentPage">
            {{ loading ? '加载中…' : '刷新数据' }}
          </button>
        </div>
      </header>

      <div v-if="errorState" class="alert-banner err">
        {{ errorState }}
      </div>

      <template v-if="activePage === 'overview'">
        <DataFreshnessPanel
          :overview="overview"
          :format-time="formatTime"
          :catalog-snapshot-consistent="overview?.catalogSnapshotConsistent"
          :catalog-recovery-pending="overview?.catalogRecoveryPending"
        />
        <div v-if="overview" class="kpi-grid">
          <div class="kpi kpi-clickable" data-testid="kpi-effective-runs" @click="drillToCountedRuns">
            <span>有效执行 / 页面访问</span>
            <strong>{{ overview.totalRuns }} / {{ overview.pageVisitCount ?? 0 }}</strong>
            <small>
              完成 {{ overviewRunShares.completedPct }} · 部分 {{ overviewRunShares.partialPct }} · 失败 {{ overviewRunShares.failedPct }}
              <template v-if="overviewRunShares.remainingCount > 0"> · 其他 {{ overviewRunShares.remainingCount }} 次</template>
            </small>
          </div>
          <div class="kpi" data-testid="kpi-identity">
            <span>活跃终端 / 员工身份</span>
            <strong>{{ overview.activeTerminals ?? 0 }} 台</strong>
            <small>{{ formatIdentityCount(overview.identityMode, overview.activeUsers, overview.activeTerminals) }}</small>
          </div>
          <div class="kpi kpi-clickable" @click="activePage = 'workflows'">
            <span>已确认业务操作 / 指标事实</span>
            <strong>{{ overview.confirmedOperationCount ?? 0 }} / {{ overview.measurementFactCount ?? 0 }}</strong>
            <small>按唯一逻辑操作去重 · 分单位产量见下方分组卡片</small>
          </div>
          <div class="kpi" data-testid="kpi-verification-rate">
            <span>业务核验率（按单位分列）</span>
            <strong>{{ overviewUnitPassSummary.primary }}</strong>
            <small>{{ overviewUnitPassSummary.detail }}</small>
          </div>
          <div class="kpi kpi-clickable" @click="activePage = 'baselines'">
            <span>节省工时估算</span>
            <strong>{{ formatSavedHoursDisplay(overview.estimatedSavedHours) }}</strong>
            <small>人工基准 {{ overview.baselineWorkloadHours ?? '未配置' }} · 自动化耗时 {{ overview.automationWallClockHours ?? 0 }}h</small>
          </div>
        </div>
        <div v-if="overviewQualityHint" class="alert-banner warn" data-testid="overview-quality-hint">
          数据质量提示：{{ overviewQualityHint }}
        </div>
        <BusinessVolumeGrid v-if="overview?.volumeByUnit?.length" :items="overview.volumeByUnit" />
      </template>

      <section v-if="activePage === 'workflows' || activePage === 'overview'" class="card">
        <div class="card-head">
          <div class="card-title-group">
            <h3 class="card-title">
              工作流效能（动态中文目录）
              <span class="badge neutral">{{ workflowMetrics.length }}</span>
            </h3>
            <span class="card-sub">点击任意工作流行可下钻查看对应运行明细</span>
          </div>
        </div>
        <div v-if="workflowMetrics.length" class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>工作流</th>
                <th>分类</th>
                <th>执行次数</th>
                <th>活跃人数</th>
                <th>分单位业务量（严禁跨单位相加）</th>
                <th>成功率</th>
                <th>P50 / P95 (ms)</th>
                <th>错误数</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="wf in workflowMetrics" :key="wf.workflowId" class="row-clickable" @click="drillToWorkflow(wf.workflowId)">
                <td>
                  <div class="wf-cell">
                    <strong>{{ workflowLabel(wf.workflowId) }}</strong>
                    <small>{{ wf.workflowId }}</small>
                  </div>
                </td>
                <td><span class="badge neutral">{{ wf.categoryId }}</span></td>
                <td class="tabular"><strong>{{ wf.runCount }}</strong></td>
                <td class="tabular">{{ wf.activeUsers }}</td>
                <td>
                  <div v-if="wf.volumeByUnit?.length" class="unit-badges">
                    <span
                      v-for="u in wf.volumeByUnit"
                      :key="`${u.businessUnit}:v${u.measurementVersion}:${u.metricId}`"
                      class="badge ok"
                    >
                      {{ u.businessUnit }} v{{ u.measurementVersion }}: 核验 {{ u.verified }}
                      <template v-if="u.failed"> · 失败 {{ u.failed }}</template>
                      <template v-if="u.unknown"> · 未知 {{ u.unknown }}</template>
                    </span>
                  </div>
                  <small v-else class="muted">暂无分单位计量</small>
                </td>
                <td class="tabular">{{ formatRate(wf.confirmedSuccessRate) }}</td>
                <td class="tabular mono">{{ wf.p50DurationMs }} / {{ wf.p95DurationMs }}</td>
                <td>
                  <span class="badge tabular" :class="wf.errorCount > 0 ? 'err' : 'neutral'">{{ wf.errorCount }}</span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-else class="empty">当前时间范围内暂无已同步的工作流数据</div>
      </section>

      <section v-if="activePage === 'departments'" class="card">
        <div class="card-head">
          <div class="card-title-group">
            <h3 class="card-title">
              部门聚合分析（不含个人效率排行）
              <span class="badge neutral">{{ departmentMetrics.length }}</span>
            </h3>
            <span class="card-sub">仅展示部门级聚合统计，严格保护员工隐私</span>
          </div>
        </div>
        <div v-if="departmentMetrics.length" class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>部门 ID</th>
                <th>覆盖工作流数</th>
                <th>活跃人数</th>
                <th>执行次数</th>
                <th>分单位业务量（严禁跨单位相加）</th>
                <th>成功率</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="dm in departmentMetrics" :key="dm.departmentId">
                <td><code>{{ dm.departmentId }}</code></td>
                <td class="tabular">{{ dm.workflowCount }}</td>
                <td class="tabular">{{ dm.activeUsers }}</td>
                <td class="tabular"><strong>{{ dm.runCount }}</strong></td>
                <td>
                  <div v-if="dm.volumeByUnit?.length" class="unit-badges">
                    <span
                      v-for="u in dm.volumeByUnit"
                      :key="`${u.workflowId}:${u.businessUnit}:v${u.measurementVersion}:${u.metricId}`"
                      class="badge ok"
                    >
                      {{ u.businessUnit }}: 核验 {{ u.verified }}
                      <template v-if="u.failed"> · 失败 {{ u.failed }}</template>
                    </span>
                  </div>
                  <small v-else class="muted">暂无分单位计量</small>
                </td>
                <td class="tabular">{{ formatRate(dm.confirmedSuccessRate) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-else class="empty">暂无部门聚合数据</div>
      </section>

      <section v-if="activePage === 'policies' && session?.token">
        <PolicyCenterPanel :token="session.token" />
      </section>

      <ReconciliationSummary v-if="activePage === 'reconciliation'" :reconciliation="reconciliation" />

      <section v-if="activePage === 'baselines'" class="card">
        <div class="card-head">
          <div class="card-title-group">
            <h3 class="card-title">
              自动化效能基线
              <span class="badge neutral">{{ baselines.length }}</span>
            </h3>
            <span class="card-sub">配置各工作流单件人工基准耗时与审批生效区间</span>
          </div>
        </div>
        <form class="filter-bar" @submit.prevent="createBaseline">
          <input v-model="newBl.workflowId" class="field-input" placeholder="workflowId" />
          <input v-model="newBl.businessUnit" class="field-input" placeholder="业务单位" />
          <input v-model.number="newBl.baselineSecondsPerUnit" type="number" min="1" class="field-input" style="width: 118px" placeholder="秒/件" />
          <input v-model="newBl.effectiveFrom" type="date" class="field-input" aria-label="生效日期" />
          <select v-model="newBl.reviewStatus" class="field-select">
            <option value="draft">草稿</option>
            <option value="approved">已审批</option>
          </select>
          <button class="btn primary" type="submit">新增基线版本</button>
        </form>
        <div v-if="baselines.length" class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>工作流</th>
                <th>业务单元</th>
                <th>人工基准 (秒/件)</th>
                <th>样本量</th>
                <th>审核状态</th>
                <th>生效区间</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="bl in baselines" :key="bl.baseline_id">
                <td>
                  <div class="wf-cell">
                    <strong>{{ workflowLabel(bl.workflow_id) }}</strong>
                    <small>{{ bl.workflow_id }}</small>
                  </div>
                </td>
                <td><code>{{ bl.business_unit }}</code></td>
                <td class="tabular"><strong>{{ bl.baseline_seconds_per_unit }}</strong></td>
                <td class="tabular">{{ bl.sample_size }}</td>
                <td><span :class="statusBadgeClass(bl.review_status)">{{ bl.review_status === 'approved' ? '已审批' : '草稿' }}</span></td>
                <td class="mono muted nowrap">{{ bl.effective_from }} ~ {{ bl.effective_until || '长期' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-else class="empty">暂未配置人工耗时基线</div>
      </section>

      <section v-if="activePage === 'runs'" class="card">
        <div class="card-head">
          <div class="card-title-group">
            <h3 class="card-title">
              工作流运行列表
              <span class="badge neutral">{{ runsTotal }}</span>
            </h3>
            <span class="card-sub">筛选并下钻查看单次执行的链路瀑布图与诊断详情</span>
          </div>
        </div>
        <div class="filter-bar">
          <div class="quick-date-group" role="group" aria-label="运行诊断分组">
            <button
              class="quick-date-btn"
              :class="{ active: runFilterGroup === 'counted' }"
              data-testid="run-group-counted"
              @click="selectRunGroup('counted')"
            >
              {{ runGroupLabelZh('counted') }} {{ runGroupCounts.counted }}
            </button>
            <button
              class="quick-date-btn"
              :class="{ active: runFilterGroup === 'all' }"
              data-testid="run-group-all"
              @click="selectRunGroup('all')"
            >
              {{ runGroupLabelZh('all') }} {{ runsAllTotal }}
            </button>
            <button
              class="quick-date-btn"
              :class="{ active: runFilterGroup === 'orphan' }"
              data-testid="run-group-orphan"
              @click="selectRunGroup('orphan')"
            >
              {{ runGroupLabelZh('orphan') }} {{ runGroupCounts.orphan }}
            </button>
            <button
              class="quick-date-btn"
              :class="{ active: runFilterGroup === 'subflow' }"
              data-testid="run-group-subflow"
              @click="selectRunGroup('subflow')"
            >
              {{ runGroupLabelZh('subflow') }} {{ runGroupCounts.subflow }}
            </button>
            <button
              class="quick-date-btn"
              :class="{ active: runFilterGroup === 'uncounted' }"
              data-testid="run-group-uncounted"
              @click="selectRunGroup('uncounted')"
            >
              {{ runGroupLabelZh('uncounted') }} {{ runGroupCounts.uncounted }}
            </button>
          </div>
          <input v-model="runFilterWorkflow" class="field-input" style="min-width: 220px;" placeholder="按 workflowId 筛选" />
          <select v-model="runFilterStatus" class="field-select">
            <option value="">全部状态</option>
            <option value="success">success</option>
            <option value="failed">failed</option>
            <option value="cancelled">cancelled</option>
            <option value="unknown">unknown</option>
          </select>
          <button class="btn primary" @click="runsOffset = 0; loadCurrentPage()">查询</button>
        </div>
        <div v-if="runs.length" class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>运行时间</th>
                <th>工作流</th>
                <th>版本</th>
                <th>状态</th>
                <th>耗时 (ms)</th>
                <th>已核验 / 失败 / 未知</th>
                <th>完整性</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="r in runs" :key="`${r.installation_id ?? 'default'}:${r.run_id}`">
                <td class="nowrap muted mono">{{ formatTime(r.started_at) }}</td>
                <td>
                  <div class="wf-cell">
                    <strong>{{ workflowLabel(r.workflow_id) }}</strong>
                    <small>{{ r.workflow_id }}</small>
                  </div>
                </td>
                <td class="mono">{{ r.extension_version || '-' }}</td>
                <td><span :class="statusBadgeClass(r.status)">{{ r.status }}</span></td>
                <td class="tabular mono">{{ r.duration_ms ?? '-' }}</td>
                <td class="tabular">{{ r.item_verified }} / {{ r.item_failed }} / {{ r.item_unknown }}</td>
                <td>
                  <span class="badge" :class="(r.completeness_status || (r.data_complete ? 'complete' : 'partial')) === 'complete' ? 'ok' : 'warn'">
                    {{ completenessLabelZh(r.completeness_status || (r.data_complete ? 'complete' : 'partial')) }}
                  </span>
                  <small v-if="r.run_group" class="muted" style="margin-left: 6px;">{{ runGroupLabelZh(r.run_group) }}</small>
                </td>
                <td><button class="btn sm" @click="openTrace(r.run_id, r.installation_id ?? '')">查看链路</button></td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-else class="empty">暂无匹配的工作流运行记录</div>
        <div class="pagination-bar">
          <span>共 <strong>{{ runsTotal }}</strong> 条记录</span>
          <div class="pagination-actions">
            <button class="btn sm" :disabled="runsOffset === 0" @click="runsOffset = Math.max(0, runsOffset - runsLimit); loadCurrentPage()">上一页</button>
            <button class="btn sm" :disabled="runsOffset + runsLimit >= runsTotal" @click="runsOffset += runsLimit; loadCurrentPage()">下一页</button>
          </div>
        </div>
      </section>

      <section v-if="activePage === 'trace'" class="card">
        <div class="card-head">
          <div class="card-title-group">
            <h3 class="card-title">运行链路追踪</h3>
            <span class="card-sub">按时间轴展示步骤调用层级、耗时与副作用状态</span>
          </div>
        </div>
        <div class="filter-bar">
          <input v-model="selectedRunId" class="field-input mono" style="flex: 1; min-width: 240px;" placeholder="输入或从运行列表选择 runId" />
          <button class="btn primary" @click="loadCurrentPage">加载链路</button>
          <button v-if="traceTimeline.length" class="btn" @click="copySanitizedTrace">复制脱敏诊断 JSON</button>
          <span v-if="copyTraceMsg" class="badge ok">{{ copyTraceMsg }}</span>
        </div>
        <div v-if="traceTimeline.length" class="waterfall-list">
          <div v-for="sp in traceTimeline" :key="sp.event_id" class="waterfall-row">
            <div class="waterfall-label" :style="{ paddingLeft: `${sp.depth * 18}px` }">
              <strong>{{ sp.step_id || sp.event_type }}</strong>
              <small>{{ sp.side_effect_state ? `副作用: ${sp.side_effect_state}` : sp.outcome_status || '未完成' }}</small>
            </div>
            <div class="waterfall-track">
              <div
                class="waterfall-bar"
                :class="{ failed: sp.severity === 'error', waiting: sp.outcome_status === 'waiting_for_confirmation' }"
                :style="{ left: `${sp.startPct}%`, width: `${sp.widthPct}%` }"
              ></div>
            </div>
            <div class="waterfall-dur">{{ sp.duration_ms !== null ? `${sp.duration_ms} ms` : '耗时未知' }}</div>
          </div>
        </div>
        <div v-else class="empty">尚未选择 runId 或该运行暂无已同步链路事件</div>
      </section>

      <section v-if="activePage === 'errors'" class="card">
        <div class="card-head">
          <div class="card-title-group">
            <h3 class="card-title">
              错误聚类分析
              <span class="badge" :class="errors.length > 0 ? 'warn' : 'neutral'">{{ errors.length }}</span>
            </h3>
            <span class="card-sub">按异常指纹归并统计并流转问题处置状态</span>
          </div>
        </div>
        <div v-if="errors.length" class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>指纹 / 组件</th>
                <th>工作流</th>
                <th>分类 / 错误码</th>
                <th>事件数 / 影响运行</th>
                <th>样本运行</th>
                <th>主版本</th>
                <th>状态</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="er in errors" :key="er.fingerprint" :data-testid="`error-row-${er.component_id || er.fingerprint}`">
                <td>
                  <div class="wf-cell">
                    <code>{{ er.fingerprint }}</code>
                    <small>{{ er.component_id || 'unknown' }}</small>
                  </div>
                </td>
                <td><strong>{{ workflowLabel(er.workflow_id) }}</strong></td>
                <td class="mono">{{ er.error_category }} / {{ er.error_code }}</td>
                <td class="tabular">
                  <strong>{{ er.eventCount ?? er.occurrence_count }}</strong> / {{ er.affectedRunCount ?? 0 }}
                  <span v-if="er.attributionEvidence === 'EVIDENCE_MISSING'" class="badge warn" style="margin-left: 6px;">证据不足</span>
                </td>
                <td>
                  <div v-if="er.sampleRuns?.length" class="unit-badges">
                    <button
                      v-for="sr in er.sampleRuns"
                      :key="`${sr.installationId}:${sr.runId}`"
                      class="btn sm"
                      type="button"
                      @click="openTrace(sr.runId, sr.installationId)"
                    >
                      {{ sr.runId }}
                    </button>
                  </div>
                  <small v-else class="muted">无可用样本</small>
                </td>
                <td class="mono">{{ er.primary_version || '-' }}</td>
                <td><span :class="statusBadgeClass(er.status)">{{ er.status }}</span></td>
                <td>
                  <select class="field-select compact" :value="er.status" @change="updateErrorLifecycle(er.fingerprint, ($event.target as HTMLSelectElement).value)">
                    <option value="open">open</option>
                    <option value="investigating">investigating</option>
                    <option value="fixed">fixed</option>
                    <option value="monitoring">monitoring</option>
                    <option value="resolved">resolved</option>
                  </select>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-else class="empty">当前无异常指纹记录</div>
      </section>

      <section v-if="activePage === 'releases'" class="card">
        <div class="card-head">
          <div class="card-title-group">
            <h3 class="card-title">
              版本回归检测
              <span class="badge neutral">{{ regressions.length }}</span>
            </h3>
            <span class="card-sub">横向比较各扩展版本的样本量、失败率与性能分位</span>
          </div>
        </div>
        <div v-if="regressions.length" class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>扩展版本</th>
                <th>样本量</th>
                <th>样本充足性</th>
                <th>失败率</th>
                <th>P50 / P95 (ms)</th>
                <th>WAL 待核验</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="rg in regressions" :key="rg.extensionVersion">
                <td><code>{{ rg.extensionVersion }}</code></td>
                <td class="tabular"><strong>{{ rg.sampleSize }}</strong></td>
                <td><span class="badge" :class="rg.sufficientSample ? 'ok' : 'warn'">{{ rg.sufficientSample ? '充足' : '样本偏少' }}</span></td>
                <td>
                  <span class="badge tabular" :class="rg.failedRunRate > 0.1 ? 'err' : rg.failedRunRate > 0 ? 'warn' : 'ok'">
                    {{ formatRate(rg.failedRunRate) }}
                  </span>
                </td>
                <td class="tabular mono">{{ rg.p50DurationMs }} / {{ rg.p95DurationMs }}</td>
                <td class="tabular">{{ rg.walPendingCount }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-else class="empty">暂无版本对比数据</div>
      </section>

      <section v-if="activePage === 'installations'" class="card">
        <div class="card-head">
          <div class="card-title-group">
            <h3 class="card-title">签发终端一次性注册凭证</h3>
            <span class="card-sub">72 小时内有效，用于新终端首次绑定接入遥测服务</span>
          </div>
        </div>
        <div class="filter-bar" style="margin-bottom: 0;">
          <input v-model="enrollDeptInput" class="field-input" placeholder="部门 ID（可选，留空为未分配部门）" style="min-width: 260px;" />
          <button class="btn primary" @click="issueEnrollmentToken">生成注册凭证</button>
        </div>
        <div v-if="issuedEnrollToken" class="token-box">
          <code class="token-code">{{ issuedEnrollToken }}</code>
          <button class="btn sm" @click="copyEnrollToken">复制凭证</button>
          <button class="btn sm ghost" @click="clearIssuedEnrollToken">清除显示</button>
          <span class="badge neutral">组织 {{ issuedEnrollOrg || '未知' }}</span>
          <span class="badge neutral">部门 {{ issuedEnrollDept || '未分配' }}</span>
          <span class="badge neutral">有效期至 {{ formatTime(issuedEnrollExpires) }}</span>
        </div>
        <div v-if="enrollIssueMsg" class="alert-banner info" style="margin-top: 10px;">{{ enrollIssueMsg }}</div>
      </section>

      <section v-if="activePage === 'installations'" class="card">
        <div class="card-head">
          <div class="card-title-group">
            <h3 class="card-title">
              已接入终端列表
              <span class="badge neutral">{{ installations.length }} 台设备</span>
            </h3>
            <span class="card-sub">设备数不等于员工人数；未上报字段标注为「未知」，策略心跳不等同于业务上传成功</span>
          </div>
        </div>
        <div v-if="installations.length" class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>实例 ID（脱敏）</th>
                <th>所属部门</th>
                <th>扩展版本</th>
                <th>兼容目标</th>
                <th>上次业务上传</th>
                <th>健康状态</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="inst in installations" :key="inst.installation_id">
                <td><code>{{ inst.installation_id }}</code></td>
                <td class="muted">{{ inst.department_id || '未分配' }}</td>
                <td class="mono">{{ inst.extension_version || '未知' }}</td>
                <td class="muted">{{ inst.compatibility_target || '未知' }}</td>
                <td class="nowrap muted mono">{{ inst.last_received_at ? formatTime(inst.last_received_at) : '未知（尚未上报）' }}</td>
                <td>
                  <span :class="statusBadgeClass(inst.healthStatus)">
                    {{ inst.healthStatus }}
                  </span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-else class="empty">暂无已注册终端</div>
      </section>
    </main>
  </div>
</template>

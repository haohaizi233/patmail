<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  apiGet,
  apiLogin,
  apiLogout,
  apiPatch,
  apiPost,
  formatSavedHoursDisplay,
  setDynamicWorkflowCatalog,
  unitLabel,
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
  type WorkflowCatalogEntry,
  type WorkflowMetric,
  type WorkflowRunItem,
} from './services/api'
import PolicyCenterPanel from './components/PolicyCenterPanel.vue'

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

const overview = ref<OverviewMetrics | null>(null)
const workflowMetrics = ref<WorkflowMetric[]>([])
const departmentMetrics = ref<DepartmentMetric[]>([])
const baselines = ref<BaselineItem[]>([])
const runs = ref<WorkflowRunItem[]>([])
const runsTotal = ref(0)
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
const enrollIssueMsg = ref('')

async function issueEnrollmentToken(): Promise<void> {
  if (!session.value?.token) return
  enrollIssueMsg.value = ''
  try {
    const res = await apiPost<{ enrollmentToken: string; expiresAt: string }>(
      '/api/v1/enrollment-tokens',
      { departmentId: enrollDeptInput.value.trim() || null, purpose: 'terminal_enroll', expiresInHours: 72 },
      session.value.token,
    )
    issuedEnrollToken.value = res.enrollmentToken
    issuedEnrollExpires.value = res.expiresAt
    enrollIssueMsg.value = '已签发一次性注册凭证（72 小时内有效，请复制到插件设置页完成绑定）'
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
  effectiveFrom: new Date().toISOString().slice(0, 10),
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
  const params = new URLSearchParams()
  if (dateFrom.value) params.set('from', dateFrom.value)
  if (dateTo.value) params.set('to', dateTo.value)
  const s = params.toString()
  return s ? `?${s}` : ''
}

function formatRate(rate: number | null | undefined): string {
  if (rate === null || rate === undefined) return '暂无数据'
  return `${(rate * 100).toFixed(1)}%`
}

function formatTime(iso: string | null | undefined): string {
  if (!iso) return '尚未同步'
  const dt = new Date(iso)
  return Number.isNaN(dt.getTime()) ? iso : dt.toLocaleString('zh-CN', { hour12: false })
}

async function doLogin(): Promise<void> {
  loginError.value = ''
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
  if (tok) void apiLogout(tok)
  session.value = null
  localStorage.removeItem(SESSION_KEY)
  errorState.value = ''
}

async function loadCurrentPage(): Promise<void> {
  if (!session.value?.token) return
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
      const params = new URLSearchParams()
      if (runFilterWorkflow.value) params.set('workflowId', runFilterWorkflow.value)
      if (runFilterStatus.value) params.set('status', runFilterStatus.value)
      if (dateFrom.value) params.set('from', dateFrom.value)
      if (dateTo.value) params.set('to', dateTo.value)
      params.set('limit', String(runsLimit))
      params.set('offset', String(runsOffset.value))
      const res = await apiGet<{ total: number; items: WorkflowRunItem[] }>(`/api/v1/workflow-runs?${params.toString()}`, tok, controller.signal)
      runs.value = res.items
      runsTotal.value = res.total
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
      reconciliation.value = await apiGet<ReconciliationReport>(`/api/v1/reconciliation${tq}`, tok, controller.signal)
    }
    // Best-effort refresh of dynamic workflow catalog (never blocks main view)
    void apiGet<{ items: WorkflowCatalogEntry[] }>('/api/v1/catalog/workflows', tok, controller.signal)
      .then(cat => { if (cat?.items) setDynamicWorkflowCatalog(cat.items) })
      .catch(() => undefined)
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
  runsOffset.value = 0
  activePage.value = 'runs'
}

function applyQuickDate(preset: 'today' | 'yesterday' | '7d' | '30d'): void {
  const fmt = (d: Date) => d.toISOString().slice(0, 10)
  const now = new Date()
  if (preset === 'today') {
    dateFrom.value = fmt(now)
    dateTo.value = fmt(now)
  } else if (preset === 'yesterday') {
    const y = new Date(now.getTime() - 86_400_000)
    dateFrom.value = fmt(y)
    dateTo.value = fmt(y)
  } else if (preset === '7d') {
    dateFrom.value = fmt(new Date(now.getTime() - 6 * 86_400_000))
    dateTo.value = fmt(now)
  } else {
    dateFrom.value = fmt(new Date(now.getTime() - 29 * 86_400_000))
    dateTo.value = fmt(now)
  }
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
  <div v-if="!session" style="min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 24px;">
    <form class="card" style="width: 100%; max-width: 380px; display: flex; flex-direction: column; gap: 12px;" @submit.prevent="doLogin">
      <h2 style="margin: 0;">PatMail Observability Center</h2>
      <p style="margin: 0; font-size: 13px; color: var(--muted);">请使用管理员签发的账号登录（服务端 RBAC 会话认证）。</p>
      <input v-model="loginUser" class="btn" placeholder="用户名" required />
      <input v-model="loginPass" class="btn" type="password" placeholder="密码" required />
      <div v-if="loginError" style="color: var(--err); font-size: 13px;">{{ loginError }}</div>
      <button class="btn primary" type="submit">登录控制台</button>
    </form>
  </div>

  <div v-else class="layout">
    <aside class="sidebar">
      <div class="brand">
        PatMail Observability
        <small>{{ session.organizationId }} · {{ session.roles.join(', ') }}</small>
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

      <button class="btn" style="margin-top: auto;" @click="logout">退出登录</button>
    </aside>

    <main class="main">
      <header class="topbar">
        <h1>{{ pageTitles[activePage] }}</h1>
        <div style="display: flex; gap: 8px; align-items: center; flex-wrap: wrap;">
          <button class="btn" @click="applyQuickDate('today')">今天</button>
          <button class="btn" @click="applyQuickDate('yesterday')">昨天</button>
          <button class="btn" @click="applyQuickDate('7d')">近 7 天</button>
          <button class="btn" @click="applyQuickDate('30d')">近 30 天</button>
          <input v-model="dateFrom" type="date" class="btn" aria-label="开始日期" />
          <input v-model="dateTo" type="date" class="btn" aria-label="截止日期" />
          <button class="btn primary" :disabled="loading" @click="loadCurrentPage">
            {{ loading ? '加载中…' : '刷新数据' }}
          </button>
        </div>
      </header>

      <div v-if="errorState" class="card" style="border-color: #f3c4c4; background: #fff7f7; color: #b53a3a;">
        {{ errorState }}
      </div>

      <template v-if="activePage === 'overview'">
        <div class="freshness">
          数据新鲜度：最近收到日志 {{ formatTime(overview?.lastDataSyncedAt) }} ·
          已同步终端 {{ overview?.syncedInstallations ?? 0 }} / {{ overview?.totalInstallations ?? 0 }} ·
          未同步终端 {{ overview?.unsyncedInstallations ?? 0 }} ·
          待确认业务项 {{ overview?.pendingItems ?? 0 }}（午休窗口 12:00–14:00 分散上报，未同步不代表今日无业务使用）
        </div>
        <div v-if="overview" class="kpi-grid">
          <div class="kpi" @click="activePage = 'runs'">
            <span>工作流执行 / 页面访问</span>
            <strong>{{ overview.totalRuns }} / {{ overview.pageVisitCount ?? 0 }}</strong>
            <small>完成 {{ overview.workflowCompletedCount ?? 0 }} · 部分 {{ overview.workflowPartialCount ?? 0 }} · 失败 {{ overview.workflowFailedCount ?? 0 }} · 无增量 {{ overview.noOpRunCount ?? 0 }}</small>
          </div>
          <div class="kpi">
            <span>活跃终端 / 已识别用户</span>
            <strong>{{ overview.activeTerminals ?? 0 }} / {{ overview.activeUsers }}</strong>
            <small>{{ overview.identityMode === 'terminal_only' ? '仅终端标识（未上报员工身份）' : '终端与假名化用户分离统计' }}</small>
          </div>
          <div class="kpi" @click="activePage = 'workflows'">
            <span>已核验 / 待确认 / 失败</span>
            <strong>{{ overview.verifiedItems }} / {{ overview.pendingItems ?? overview.unknownItems }} / {{ overview.failedItems }}</strong>
            <small>核验覆盖率 {{ formatRate(overview.verificationCoverageRate) }} · 不同单位不直接相加</small>
          </div>
          <div class="kpi">
            <span>已确认成功率</span>
            <strong>{{ formatRate(overview.confirmedSuccessRate) }}</strong>
            <small>unknown {{ overview.unknownOutcomeRunCount ?? 0 }} 笔旁路明示，不计入成功</small>
          </div>
          <div class="kpi" @click="activePage = 'baselines'">
            <span>节省工时估算</span>
            <strong>{{ formatSavedHoursDisplay(overview.estimatedSavedHours) }}</strong>
            <small>人工基准 {{ overview.baselineWorkloadHours ?? '未配置' }} · 自动化耗时 {{ overview.automationWallClockHours ?? 0 }}h</small>
          </div>
        </div>
        <section v-if="overview?.volumeByUnit?.length" class="card" style="margin-bottom: 16px;">
          <h3 style="margin-top: 0;">按业务单位分组产量（严禁跨单位相加）</h3>
          <div class="kpi-grid">
            <div v-for="u in overview.volumeByUnit" :key="`${u.workflowId}:${u.businessUnit}:${u.measurementVersion}:${u.metricId}`" class="kpi">
              <span>{{ unitLabel(u.businessUnit) }} <small style="color: var(--muted)">v{{ u.measurementVersion }}</small></span>
              <strong>{{ u.verified }}</strong>
              <small>{{ workflowLabel(u.workflowId) }} · 失败 {{ u.failed }} · 跳过 {{ u.skipped }} · 待确认 {{ u.pending + u.unknown }}</small>
            </div>
          </div>
        </section>
      </template>

      <section v-if="activePage === 'workflows' || activePage === 'overview'" class="card table-wrap">
        <h3 style="margin-top: 0;">工作流效能（动态中文目录）</h3>
        <table v-if="workflowMetrics.length">
          <thead>
            <tr>
              <th>工作流</th>
              <th>分类</th>
              <th>执行次数</th>
              <th>活跃人数</th>
              <th>已核验</th>
              <th>待核验</th>
              <th>成功率</th>
              <th>P50 / P95 (ms)</th>
              <th>错误数</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="wf in workflowMetrics" :key="wf.workflowId" style="cursor: pointer;" @click="drillToWorkflow(wf.workflowId)">
              <td><strong>{{ workflowLabel(wf.workflowId) }}</strong> <small style="color: var(--muted)">{{ wf.workflowId }}</small></td>
              <td>{{ wf.categoryId }}</td>
              <td>{{ wf.runCount }}</td>
              <td>{{ wf.activeUsers }}</td>
              <td>{{ wf.verifiedItems }}</td>
              <td>{{ wf.unknownItems }}</td>
              <td>{{ formatRate(wf.confirmedSuccessRate) }}</td>
              <td>{{ wf.p50DurationMs }} / {{ wf.p95DurationMs }}</td>
              <td>{{ wf.errorCount }}</td>
            </tr>
          </tbody>
        </table>
        <div v-else class="empty">当前时间范围内暂无已同步的工作流数据</div>
      </section>

      <section v-if="activePage === 'departments'" class="card table-wrap">
        <h3 style="margin-top: 0;">部门聚合分析（不含个人效率排行）</h3>
        <table v-if="departmentMetrics.length">
          <thead>
            <tr>
              <th>部门 ID</th>
              <th>覆盖工作流数</th>
              <th>活跃人数</th>
              <th>执行次数</th>
              <th>已核验 / 失败</th>
              <th>成功率</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="dm in departmentMetrics" :key="dm.departmentId">
              <td><code>{{ dm.departmentId }}</code></td>
              <td>{{ dm.workflowCount }}</td>
              <td>{{ dm.activeUsers }}</td>
              <td>{{ dm.runCount }}</td>
              <td>{{ dm.verifiedItems }} / {{ dm.failedItems }}</td>
              <td>{{ formatRate(dm.confirmedSuccessRate) }}</td>
            </tr>
          </tbody>
        </table>
        <div v-else class="empty">暂无部门聚合数据</div>
      </section>

      <section v-if="activePage === 'policies' && session?.token">
        <PolicyCenterPanel :token="session.token" />
      </section>

      <section v-if="activePage === 'reconciliation'" class="card table-wrap">
        <h3 style="margin-top: 0;">数据对账与投影一致性</h3>
        <div v-if="reconciliation">
          <div class="kpi-grid" style="margin-bottom: 14px;">
            <div class="kpi"><span>接收 / 唯一 / 重复 / 拒绝</span><strong>{{ reconciliation.receivedEvents }} / {{ reconciliation.uniqueEvents }} / {{ reconciliation.duplicateEvents }} / {{ reconciliation.rejectedEvents }}</strong></div>
            <div class="kpi"><span>运行数 / 业务操作数</span><strong>{{ reconciliation.runCount }} / {{ reconciliation.operationCount }}</strong></div>
            <div class="kpi"><span>投影差异 / 缺失终态</span><strong>{{ reconciliation.projectionDriftCount }} / {{ reconciliation.missingTerminalRuns }}</strong><small><span class="badge" :class="reconciliation.consistent ? 'ok' : 'err'">{{ reconciliation.consistent ? '一致' : '存在差异' }}</span></small></div>
            <div class="kpi"><span>缺失单位 / 版本异常</span><strong>{{ reconciliation.missingBusinessUnitEvents }} / {{ reconciliation.incompatibleMeasurementVersions }}</strong></div>
          </div>
          <table v-if="reconciliation.volumeByUnit.length">
            <thead>
              <tr><th>业务单位</th><th>版本</th><th>工作流</th><th>指标 ID</th><th>已核验</th><th>待确认</th><th>失败</th><th>跳过</th><th>历史失败尝试</th></tr>
            </thead>
            <tbody>
              <tr v-for="u in reconciliation.volumeByUnit" :key="`${u.workflowId}:${u.businessUnit}:${u.measurementVersion}:${u.metricId}`">
                <td><code>{{ u.businessUnit }}</code></td><td>v{{ u.measurementVersion }}</td><td>{{ workflowLabel(u.workflowId) }}</td><td><code>{{ u.metricId }}</code></td>
                <td>{{ u.verified }}</td><td>{{ u.pending + u.unknown }}</td><td>{{ u.failed }}</td><td>{{ u.skipped }}</td><td>{{ u.failureAttempts }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-else class="empty">点击刷新加载对账报告（需管理员/开发者/审计权限）</div>
      </section>

      <section v-if="activePage === 'baselines'" class="card table-wrap">
        <form style="display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 14px;" @submit.prevent="createBaseline">
          <input v-model="newBl.workflowId" class="btn" placeholder="workflowId" />
          <input v-model="newBl.businessUnit" class="btn" placeholder="业务单位" />
          <input v-model.number="newBl.baselineSecondsPerUnit" type="number" min="1" class="btn" style="width: 110px" placeholder="秒/件" />
          <input v-model="newBl.effectiveFrom" type="date" class="btn" />
          <select v-model="newBl.reviewStatus" class="btn">
            <option value="draft">草稿</option>
            <option value="approved">已审批</option>
          </select>
          <button class="btn primary" type="submit">新增基线版本</button>
        </form>
        <table v-if="baselines.length">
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
              <td><strong>{{ workflowLabel(bl.workflow_id) }}</strong></td>
              <td>{{ bl.business_unit }}</td>
              <td>{{ bl.baseline_seconds_per_unit }}</td>
              <td>{{ bl.sample_size }}</td>
              <td><span class="badge" :class="bl.review_status === 'approved' ? 'ok' : 'warn'">{{ bl.review_status }}</span></td>
              <td>{{ bl.effective_from }} ~ {{ bl.effective_until || '长期' }}</td>
            </tr>
          </tbody>
        </table>
        <div v-else class="empty">暂未配置人工耗时基线</div>
      </section>

      <section v-if="activePage === 'runs'" class="card table-wrap">
        <div style="display: flex; gap: 8px; margin-bottom: 12px; flex-wrap: wrap;">
          <input v-model="runFilterWorkflow" class="btn" placeholder="按 workflowId 筛选" />
          <select v-model="runFilterStatus" class="btn">
            <option value="">全部状态</option>
            <option value="success">success</option>
            <option value="failed">failed</option>
            <option value="cancelled">cancelled</option>
            <option value="unknown">unknown</option>
          </select>
          <button class="btn" @click="runsOffset = 0; loadCurrentPage()">查询</button>
        </div>
        <table v-if="runs.length">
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
              <td>{{ formatTime(r.started_at) }}</td>
              <td><strong>{{ workflowLabel(r.workflow_id) }}</strong></td>
              <td>{{ r.extension_version || '-' }}</td>
              <td><span class="badge" :class="r.status === 'success' ? 'ok' : r.status === 'failed' ? 'err' : 'warn'">{{ r.status }}</span></td>
              <td>{{ r.duration_ms ?? '-' }}</td>
              <td>{{ r.item_verified }} / {{ r.item_failed }} / {{ r.item_unknown }}</td>
              <td>{{ r.completeness_status || (r.data_complete ? 'complete' : 'partial') }}</td>
              <td><button class="btn" @click="openTrace(r.run_id, r.installation_id ?? '')">查看链路</button></td>
            </tr>
          </tbody>
        </table>
        <div v-else class="empty">暂无匹配的工作流运行记录</div>
        <div style="display: flex; justify-content: space-between; align-items: center; margin-top: 12px; font-size: 13px;">
          <span>共 {{ runsTotal }} 条</span>
          <div style="display: flex; gap: 8px;">
            <button class="btn" :disabled="runsOffset === 0" @click="runsOffset = Math.max(0, runsOffset - runsLimit); loadCurrentPage()">上一页</button>
            <button class="btn" :disabled="runsOffset + runsLimit >= runsTotal" @click="runsOffset += runsLimit; loadCurrentPage()">下一页</button>
          </div>
        </div>
      </section>

      <section v-if="activePage === 'trace'" class="card">
        <div style="display: flex; gap: 8px; margin-bottom: 12px; align-items: center; flex-wrap: wrap;">
          <input v-model="selectedRunId" class="btn" style="flex: 1" placeholder="输入或从运行列表选择 runId" />
          <button class="btn primary" @click="loadCurrentPage">加载链路</button>
          <button v-if="traceTimeline.length" class="btn" @click="copySanitizedTrace">复制脱敏诊断 JSON</button>
          <span v-if="copyTraceMsg" style="font-size: 12px; color: var(--muted);">{{ copyTraceMsg }}</span>
        </div>
        <div v-if="traceTimeline.length">
          <div v-for="sp in traceTimeline" :key="sp.event_id" class="waterfall-row">
            <div :style="{ paddingLeft: `${sp.depth * 16}px` }">
              <strong>{{ sp.step_id || sp.event_type }}</strong>
              <div style="color: var(--muted);">{{ sp.side_effect_state ? `副作用: ${sp.side_effect_state}` : sp.outcome_status || '未完成' }}</div>
            </div>
            <div class="waterfall-track">
              <div
                class="waterfall-bar"
                :class="{ failed: sp.severity === 'error', waiting: sp.outcome_status === 'waiting_for_confirmation' }"
                :style="{ left: `${sp.startPct}%`, width: `${sp.widthPct}%` }"
              ></div>
            </div>
            <div>{{ sp.duration_ms !== null ? `${sp.duration_ms} ms` : '耗时未知' }}</div>
          </div>
        </div>
        <div v-else class="empty">尚未选择 runId 或该运行暂无已同步链路事件</div>
      </section>

      <section v-if="activePage === 'errors'" class="card table-wrap">
        <table v-if="errors.length">
          <thead>
            <tr>
              <th>指纹</th>
              <th>工作流</th>
              <th>分类 / 错误码</th>
              <th>次数</th>
              <th>主版本</th>
              <th>状态</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="er in errors" :key="er.fingerprint">
              <td><code>{{ er.fingerprint }}</code></td>
              <td>{{ workflowLabel(er.workflow_id) }}</td>
              <td>{{ er.error_category }} / {{ er.error_code }}</td>
              <td>{{ er.occurrence_count }}</td>
              <td>{{ er.primary_version || '-' }}</td>
              <td><span class="badge" :class="er.status === 'resolved' ? 'ok' : 'warn'">{{ er.status }}</span></td>
              <td>
                <select class="btn" :value="er.status" @change="updateErrorLifecycle(er.fingerprint, ($event.target as HTMLSelectElement).value)">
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
        <div v-else class="empty">当前无异常指纹记录</div>
      </section>

      <section v-if="activePage === 'releases'" class="card table-wrap">
        <table v-if="regressions.length">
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
              <td>{{ rg.sampleSize }}</td>
              <td><span class="badge" :class="rg.sufficientSample ? 'ok' : 'warn'">{{ rg.sufficientSample ? '充足' : '样本偏少' }}</span></td>
              <td>{{ formatRate(rg.failedRunRate) }}</td>
              <td>{{ rg.p50DurationMs }} / {{ rg.p95DurationMs }}</td>
              <td>{{ rg.walPendingCount }}</td>
            </tr>
          </tbody>
        </table>
        <div v-else class="empty">暂无版本对比数据</div>
      </section>

      <section v-if="activePage === 'installations'" class="card" style="margin-bottom: 14px;">
        <h3 style="margin-top: 0;">签发终端一次性注册凭证</h3>
        <div style="display: flex; gap: 8px; flex-wrap: wrap; align-items: center;">
          <input v-model="enrollDeptInput" class="btn" placeholder="部门 ID（可选，留空为未分配部门）" style="min-width: 240px;" />
          <button class="btn primary" @click="issueEnrollmentToken">生成注册凭证</button>
        </div>
        <div v-if="issuedEnrollToken" style="display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-top: 10px;">
          <code style="padding: 6px 10px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg);">{{ issuedEnrollToken }}</code>
          <button class="btn" @click="copyEnrollToken">复制凭证</button>
          <span style="font-size: 12px; color: var(--muted);">有效期至 {{ formatTime(issuedEnrollExpires) }}</span>
        </div>
        <p v-if="enrollIssueMsg" style="margin: 8px 0 0; font-size: 12px; color: var(--muted);">{{ enrollIssueMsg }}</p>
      </section>

      <section v-if="activePage === 'installations'" class="card table-wrap">
        <table v-if="installations.length">
          <thead>
            <tr>
              <th>实例 ID</th>
              <th>扩展版本</th>
              <th>兼容目标</th>
              <th>最近收到日志</th>
              <th>离线状态</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="inst in installations" :key="inst.installation_id">
              <td><code>{{ inst.installation_id }}</code></td>
              <td>{{ inst.extension_version }}</td>
              <td>{{ inst.compatibility_target || '-' }}</td>
              <td>{{ formatTime(inst.last_received_at) }}</td>
              <td>
                <span class="badge" :class="inst.healthStatus === 'healthy' ? 'ok' : inst.healthStatus === 'sync_failed' ? 'err' : 'warn'">
                  {{ inst.healthStatus }}
                </span>
              </td>
            </tr>
          </tbody>
        </table>
        <div v-else class="empty">暂无已注册终端</div>
      </section>
    </main>
  </div>
</template>

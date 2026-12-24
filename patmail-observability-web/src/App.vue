<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  apiGet,
  apiPatch,
  type AuthConfig,
  type BaselineItem,
  type ErrorItem,
  type InstallationItem,
  type OverviewMetrics,
  type RegressionItem,
  type SpanItem,
  type WorkflowMetric,
  type WorkflowRunItem,
} from './services/api'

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

const activePage = ref<PageId>('overview')
const auth = ref<AuthConfig>({
  orgId: 'org-default',
  role: 'system_admin',
  adminKey: '',
})

const loading = ref(false)
const errorState = ref<string>('')
let activeController: AbortController | null = null

const overview = ref<OverviewMetrics | null>(null)
const workflowMetrics = ref<WorkflowMetric[]>([])
const baselines = ref<BaselineItem[]>([])
const runs = ref<WorkflowRunItem[]>([])
const selectedRunId = ref('')
const spans = ref<SpanItem[]>([])
const errors = ref<ErrorItem[]>([])
const regressions = ref<RegressionItem[]>([])
const installations = ref<InstallationItem[]>([])

const runFilterWorkflow = ref('')
const runFilterStatus = ref('')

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
}

const traceTimeline = computed(() => {
  if (!spans.value.length) return []
  const times = spans.value.map(s => Date.parse(s.occurred_at) || 0)
  const minT = Math.min(...times)
  const maxT = Math.max(...times.map((t, i) => t + (spans.value[i].duration_ms || 100)))
  const total = Math.max(100, maxT - minT)
  return spans.value.map((s, idx) => {
    const startPct = ((times[idx] - minT) / total) * 100
    const widthPct = Math.max(2, ((s.duration_ms || 50) / total) * 100)
    return {
      ...s,
      startPct: Math.min(98, startPct),
      widthPct: Math.min(100 - startPct, widthPct),
    }
  })
})

function formatRate(rate: number | null | undefined): string {
  if (rate === null || rate === undefined) return '暂无数据'
  return `${(rate * 100).toFixed(1)}%`
}

function formatTime(iso: string | null | undefined): string {
  if (!iso) return '尚未同步'
  const dt = new Date(iso)
  return Number.isNaN(dt.getTime()) ? iso : dt.toLocaleString('zh-CN', { hour12: false })
}

async function loadCurrentPage(): Promise<void> {
  if (activeController) activeController.abort()
  const controller = new AbortController()
  activeController = controller
  loading.value = true
  errorState.value = ''

  try {
    if (activePage.value === 'overview' || activePage.value === 'departments') {
      overview.value = await apiGet<OverviewMetrics>('/api/v1/metrics/overview', auth.value, controller.signal)
      const wf = await apiGet<{ items: WorkflowMetric[] }>('/api/v1/metrics/workflows', auth.value, controller.signal)
      workflowMetrics.value = wf.items
    } else if (activePage.value === 'workflows') {
      const wf = await apiGet<{ items: WorkflowMetric[] }>('/api/v1/metrics/workflows', auth.value, controller.signal)
      workflowMetrics.value = wf.items
    } else if (activePage.value === 'baselines') {
      const res = await apiGet<{ items: BaselineItem[] }>('/api/v1/baselines', auth.value, controller.signal)
      baselines.value = res.items
    } else if (activePage.value === 'runs') {
      const params = new URLSearchParams()
      if (runFilterWorkflow.value) params.set('workflowId', runFilterWorkflow.value)
      if (runFilterStatus.value) params.set('status', runFilterStatus.value)
      const res = await apiGet<{ items: WorkflowRunItem[] }>(`/api/v1/workflow-runs?${params.toString()}`, auth.value, controller.signal)
      runs.value = res.items
    } else if (activePage.value === 'trace' && selectedRunId.value) {
      const res = await apiGet<{ items: SpanItem[] }>(`/api/v1/workflow-runs/${encodeURIComponent(selectedRunId.value)}/spans`, auth.value, controller.signal)
      spans.value = res.items
    } else if (activePage.value === 'errors') {
      const res = await apiGet<{ items: ErrorItem[] }>('/api/v1/errors', auth.value, controller.signal)
      errors.value = res.items
    } else if (activePage.value === 'releases') {
      const res = await apiGet<{ items: RegressionItem[] }>('/api/v1/releases/regressions', auth.value, controller.signal)
      regressions.value = res.items
    } else if (activePage.value === 'installations') {
      const res = await apiGet<{ items: InstallationItem[] }>('/api/v1/installations', auth.value, controller.signal)
      installations.value = res.items
    }
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') return
    const msg = err instanceof Error ? err.message : '请求失败'
    errorState.value = msg.includes('403')
      ? '无权限访问当前视图（RBAC 门禁已拦截）'
      : msg.includes('401')
        ? '认证失败，请核对组织与管理凭证'
        : `接口加载失败：${msg}`
  } finally {
    if (activeController === controller) {
      loading.value = false
      activeController = null
    }
  }
}

function drillToWorkflow(workflowId: string): void {
  runFilterWorkflow.value = workflowId
  activePage.value = 'runs'
}

function openTrace(runId: string): void {
  selectedRunId.value = runId
  activePage.value = 'trace'
}

async function updateErrorLifecycle(fp: string, status: string): Promise<void> {
  try {
    await apiPatch(`/api/v1/errors/${encodeURIComponent(fp)}`, { status }, auth.value)
    await loadCurrentPage()
  } catch (err) {
    errorState.value = err instanceof Error ? err.message : '更新状态失败'
  }
}

watch(activePage, () => {
  void loadCurrentPage()
})

onMounted(() => {
  void loadCurrentPage()
})

onBeforeUnmount(() => {
  if (activeController) activeController.abort()
})
</script>

<template>
  <div class="layout">
    <aside class="sidebar">
      <div class="brand">
        PatMail Observability
        <small>离线遥测 · 效能量化 · 全链路诊断</small>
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
      </div>
    </aside>

    <main class="main">
      <header class="topbar">
        <h1>{{ pageTitles[activePage] }}</h1>
        <div style="display: flex; gap: 8px; align-items: center;">
          <input v-model="auth.orgId" class="btn" style="width: 120px" placeholder="组织 ID" />
          <select v-model="auth.role" class="btn">
            <option value="system_admin">系统管理员</option>
            <option value="enterprise_manager">企业管理者</option>
            <option value="department_manager">部门管理者</option>
            <option value="developer">开发者</option>
            <option value="auditor">审计人员</option>
          </select>
          <button class="btn primary" :disabled="loading" @click="loadCurrentPage">
            {{ loading ? '加载中…' : '刷新真实数据' }}
          </button>
        </div>
      </header>

      <div v-if="errorState" class="card" style="border-color: #f3c4c4; background: #fff7f7; color: #b53a3a;">
        {{ errorState }}
      </div>

      <template v-if="activePage === 'overview'">
        <div class="freshness">
          数据新鲜度：最近收到日志 {{ formatTime(overview?.lastDataSyncedAt) }} ·
          终端总数 {{ overview?.totalInstallations ?? 0 }} ·
          尚未同步终端 {{ overview?.unsyncedInstallations ?? 0 }}（午休窗口 12:00–14:00 分散上报，未同步不代表今日无业务使用）
        </div>
        <div v-if="overview" class="kpi-grid">
          <div class="kpi" @click="activePage = 'runs'">
            <span>工作流执行次数 (runId)</span>
            <strong>{{ overview.totalRuns }}</strong>
            <small>不含重试 attempt</small>
          </div>
          <div class="kpi">
            <span>活跃执行用户</span>
            <strong>{{ overview.activeUsers }}</strong>
            <small>仅计有效业务运行</small>
          </div>
          <div class="kpi" @click="activePage = 'workflows'">
            <span>已核验业务单元</span>
            <strong>{{ overview.verifiedItems }}</strong>
            <small>失败 {{ overview.failedItems }} / 待核验 {{ overview.unknownItems }}</small>
          </div>
          <div class="kpi">
            <span>已确认成功率</span>
            <strong>{{ formatRate(overview.confirmedSuccessRate) }}</strong>
            <small>已隐藏 unknown 不计入分母，但旁路明示</small>
          </div>
          <div class="kpi" @click="activePage = 'baselines'">
            <span>预计节省工时 (小时)</span>
            <strong>{{ overview.estimatedSavedHours ?? '暂无可靠估算' }}</strong>
            <small>基于已审核人工耗时基线</small>
          </div>
        </div>
      </template>

      <section v-if="activePage === 'workflows' || activePage === 'overview'" class="card table-wrap">
        <h3 style="margin-top: 0;">动态注册工作流效能（无硬编码卡片）</h3>
        <table v-if="workflowMetrics.length">
          <thead>
            <tr>
              <th>工作流 ID</th>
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
              <td><code>{{ wf.workflowId }}</code></td>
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

      <section v-if="activePage === 'departments'" class="card">
        <h3 style="margin-top: 0;">部门聚合视角</h3>
        <p style="color: var(--muted); font-size: 13px;">
          仅展示部门级聚合覆盖与业务产出，不提供个人活跃时长排行榜。当前组织活跃执行用户：<strong>{{ overview?.activeUsers ?? 0 }}</strong>，累计运行：<strong>{{ overview?.totalRuns ?? 0 }}</strong>。
        </p>
      </section>

      <section v-if="activePage === 'baselines'" class="card table-wrap">
        <table v-if="baselines.length">
          <thead>
            <tr>
              <th>工作流</th>
              <th>业务单元</th>
              <th>人工基准 (秒/件)</th>
              <th>样本量</th>
              <th>可信度</th>
              <th>审核状态</th>
              <th>生效时间</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="bl in baselines" :key="bl.baseline_id">
              <td><code>{{ bl.workflow_id }}</code></td>
              <td>{{ bl.business_unit }}</td>
              <td>{{ bl.baseline_seconds_per_unit }}</td>
              <td>{{ bl.sample_size }}</td>
              <td>{{ bl.confidence_level }}</td>
              <td><span class="badge" :class="bl.review_status === 'approved' ? 'ok' : 'warn'">{{ bl.review_status }}</span></td>
              <td>{{ bl.effective_from }}</td>
            </tr>
          </tbody>
        </table>
        <div v-else class="empty">暂未配置已审核的人工耗时基线（工时节省将显示「暂无可靠估算」）</div>
      </section>

      <section v-if="activePage === 'runs'" class="card table-wrap">
        <div style="display: flex; gap: 8px; margin-bottom: 12px;">
          <input v-model="runFilterWorkflow" class="btn" placeholder="按 workflowId 筛选" />
          <select v-model="runFilterStatus" class="btn">
            <option value="">全部状态</option>
            <option value="success">success</option>
            <option value="failed">failed</option>
            <option value="cancelled">cancelled</option>
            <option value="unknown">unknown</option>
          </select>
          <button class="btn" @click="loadCurrentPage">查询</button>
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
            <tr v-for="r in runs" :key="r.run_id">
              <td>{{ formatTime(r.started_at) }}</td>
              <td><code>{{ r.workflow_id }}</code></td>
              <td>{{ r.extension_version || '-' }}</td>
              <td><span class="badge" :class="r.status === 'success' ? 'ok' : r.status === 'failed' ? 'err' : 'warn'">{{ r.status }}</span></td>
              <td>{{ r.duration_ms ?? '-' }}</td>
              <td>{{ r.item_verified }} / {{ r.item_failed }} / {{ r.item_unknown }}</td>
              <td>{{ r.data_complete ? '完整' : '链路不完整' }}</td>
              <td><button class="btn" @click="openTrace(r.run_id)">查看链路</button></td>
            </tr>
          </tbody>
        </table>
        <div v-else class="empty">暂无匹配的工作流运行记录</div>
      </section>

      <section v-if="activePage === 'trace'" class="card">
        <div style="display: flex; gap: 8px; margin-bottom: 12px;">
          <input v-model="selectedRunId" class="btn" style="flex: 1" placeholder="输入或从运行列表选择 runId" />
          <button class="btn primary" @click="loadCurrentPage">加载链路</button>
        </div>
        <div v-if="traceTimeline.length">
          <div v-for="sp in traceTimeline" :key="sp.event_id" class="waterfall-row">
            <div>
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
            <div>{{ sp.duration_ms !== null ? `${sp.duration_ms} ms` : '结果未知' }}</div>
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
              <td>{{ er.workflow_id }}</td>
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

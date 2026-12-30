<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useRefreshBus } from '../../composables/useRefreshBus'
import { useRequestCancellation } from '../../composables/useRequestCancellation'
import { useSession } from '../../composables/useSession'
import type { SpanRecord } from '../../models/diagnostics'
import { workflowLabel, type WorkflowRunItem } from '../../services/api'
import { fetchRunDetail, fetchRunSpans, fetchWorkflowRuns } from '../../services/diagnostics-api'
import { buildDiagnosticSummary } from '../../utils/diagnostic-rules'
import { formatDateTimeInTz, formatDuration } from '../../utils/duration-format'
import { completenessLabelZh } from '../../utils/metric-semantics'
import { methodBadgeClass, transportLabelZh } from '../../utils/network-api-format'
import { maskInstallationId } from '../../utils/number-format'
import RunWaterfallChart from '../../components/charts/RunWaterfallChart.vue'
import CopyButton from '../../components/common/CopyButton.vue'
import EmptyState from '../../components/common/EmptyState.vue'
import ErrorState from '../../components/common/ErrorState.vue'
import LoadingSkeleton from '../../components/common/LoadingSkeleton.vue'
import StatusBadge from '../../components/common/StatusBadge.vue'

type TraceTab = 'waterfall' | 'network' | 'timeline' | 'business' | 'errors' | 'perf' | 'raw'

const route = useRoute()
const router = useRouter()
const { token } = useSession()
const { begin } = useRequestCancellation()
const { globalVersion } = useRefreshBus()

const activeTab = ref<TraceTab>('waterfall')
const installationId = computed(() => String(route.params.installationId ?? route.query.installationId ?? ''))
const runId = computed(() => String(route.params.runId ?? route.query.runId ?? ''))

const searchInst = ref(installationId.value)
const searchRun = ref(runId.value)

const runDetail = ref<WorkflowRunItem | null>(null)
const spans = ref<SpanRecord[]>([])
const recentRuns = ref<WorkflowRunItem[]>([])
const loading = ref(false)
const error = ref('')

const diagnosticSummary = computed(() =>
  buildDiagnosticSummary(spans.value, runDetail.value?.extension_version ?? null),
)

const networkSpans = computed(() =>
  spans.value
    .filter(
      s =>
        s.event_type.startsWith('api.request.') ||
        s.event_type.startsWith('agent.request.') ||
        s.event_type.startsWith('download.'),
    )
    .map(s => {
      let attrs: Record<string, unknown> = {}
      if (s.attributes_json) {
        try {
          const parsed = JSON.parse(s.attributes_json)
          if (parsed && typeof parsed === 'object') attrs = parsed as Record<string, unknown>
        } catch {
          attrs = {}
        }
      }
      const apiHost = s.api_host || String(attrs.apiHost ?? attrs.provider ?? '') || '—'
      const apiPath = s.api_path || String(attrs.apiPath ?? '') || '—'
      const apiAction = s.api_action || String(attrs.apiAction ?? attrs.messageType ?? attrs.model ?? '') || ''
      const httpMethod = s.http_method || String(attrs.httpMethod ?? '') || '—'
      const httpStatus =
        s.http_status !== null && s.http_status !== undefined
          ? s.http_status
          : typeof attrs.httpStatus === 'number'
            ? attrs.httpStatus
            : null
      const transport = s.transport || String(attrs.transport ?? (attrs.module === 'full-page-bridge' ? 'extension-bridge' : '')) || '—'
      return { raw: s, apiHost, apiPath, apiAction, httpMethod, httpStatus, transport }
    }),
)

const sanitizedPayload = computed(() =>
  JSON.stringify(
    {
      installationId: installationId.value,
      runId: runId.value,
      run: runDetail.value,
      spans: spans.value,
    },
    null,
    2,
  ),
)

async function loadTrace(): Promise<void> {
  if (!token.value) return
  const req = begin('trace')
  if (!runId.value) {
    const res = await fetchWorkflowRuns(token.value, { runGroup: 'counted', limit: 10 }, req.signal).catch(() => null)
    if (!req.isCurrent()) return
    recentRuns.value = res?.items ?? []
    spans.value = []
    runDetail.value = null
    return
  }
  loading.value = true
  error.value = ''
  try {
    const [spRes, detRes] = await Promise.all([
      fetchRunSpans(token.value, runId.value, installationId.value || undefined, req.signal),
      installationId.value
        ? fetchRunDetail(token.value, installationId.value, runId.value, req.signal).catch(() => null)
        : Promise.resolve(null),
    ])
    if (!req.isCurrent()) return
    spans.value = spRes.items
    runDetail.value = detRes
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') return
    if (req.isCurrent()) error.value = err instanceof Error ? err.message : '加载运行链路失败'
  } finally {
    if (req.isCurrent()) loading.value = false
  }
}

function submitSearch(): void {
  const r = searchRun.value.trim()
  const i = searchInst.value.trim()
  if (!r) return
  if (i) void router.push(`/trace/${encodeURIComponent(i)}/${encodeURIComponent(r)}`)
  else void router.push({ path: '/trace', query: { runId: r } })
}

watch([installationId, runId, globalVersion], () => {
  searchInst.value = installationId.value
  searchRun.value = runId.value
  void loadTrace()
})

onMounted(() => loadTrace())
</script>

<template>
  <div class="page-stack">
    <section class="card trace-search-card">
      <form class="trace-search" @submit.prevent="submitSearch">
        <input v-model="searchInst" class="field-input compact mono" placeholder="installationId（推荐）" style="width: 220px" />
        <input v-model="searchRun" class="field-input compact mono" placeholder="runId" style="width: 260px" required />
        <button type="submit" class="btn primary sm">定位运行链路</button>
        <CopyButton v-if="spans.length" :value="sanitizedPayload" label="复制脱敏诊断" />
      </form>
    </section>

    <template v-if="!runId">
      <section class="card">
        <div class="card-head">
          <div class="card-title-group">
            <h3 class="card-title">选择最近运行进入链路追踪</h3>
            <span class="card-sub">使用复合身份 (installationId, runId) 精确定位跨终端记录</span>
          </div>
        </div>
        <div v-if="recentRuns.length" class="table-wrap">
          <table>
            <thead><tr><th>工作流</th><th>Run ID</th><th>终端</th><th>知易通账号</th><th>所属部门</th><th>状态</th><th>开始时间</th><th>耗时</th></tr></thead>
            <tbody>
              <tr
                v-for="r in recentRuns"
                :key="`${r.installation_id}:${r.run_id}`"
                class="row-clickable"
                @click="router.push(`/trace/${encodeURIComponent(r.installation_id || '')}/${encodeURIComponent(r.run_id)}`)"
              >
                <td><strong>{{ workflowLabel(r.workflow_id) }}</strong></td>
                <td class="mono">{{ r.run_id }}</td>
                <td class="mono muted">{{ maskInstallationId(r.installation_id) }}</td>
                <td class="nowrap">
                  <template v-if="r.account_display_alias && r.account_id">
                    <button
                      type="button"
                      class="btn sm ghost"
                      style="padding: 0 4px; font-weight: 600"
                      @click.stop="router.push(`/accounts/${encodeURIComponent(r.account_id)}`)"
                    >
                      {{ r.account_display_alias }}
                    </button>
                  </template>
                  <template v-else-if="r.installation_account_alias && r.installation_account_id">
                    <button
                      type="button"
                      class="btn sm ghost"
                      style="padding: 0 4px; font-weight: 600"
                      title="该历史运行未记录当时账号，此处显示该终端最近关联的知易通账号"
                      @click.stop="router.push(`/accounts/${encodeURIComponent(r.installation_account_id)}`)"
                    >
                      {{ r.installation_account_alias }}
                    </button>
                    <span class="badge neutral" style="margin-left: 4px; font-size: 10px" title="该历史运行未记录当时账号，此处显示该终端最近关联的知易通账号">终端关联</span>
                  </template>
                  <span v-else class="muted">未识别</span>
                </td>
                <td class="nowrap">
                  <span v-if="r.business_department_name" class="badge ok" :title="r.business_department_id || undefined">
                    {{ r.business_department_name }}
                  </span>
                  <span v-else-if="r.installation_department_name" class="badge neutral" :title="r.installation_department_id || undefined">
                    {{ r.installation_department_name }}
                  </span>
                  <span v-else class="muted">—</span>
                </td>
                <td><StatusBadge :status="r.status" /></td>
                <td class="mono nowrap">{{ formatDateTimeInTz(r.started_at) }}</td>
                <td class="tabular mono">{{ formatDuration(r.duration_ms) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <EmptyState v-else title="暂无可选运行记录" description="请先在上方输入 installationId 与 runId，或前往「工作流运行」列表点击下钻。" />
      </section>
    </template>

    <template v-else>
      <LoadingSkeleton v-if="loading && !spans.length" :rows="6" />
      <ErrorState v-else-if="error && !spans.length" :message="error" @retry="loadTrace" />

      <template v-else>
        <section v-if="runDetail" class="card">
          <div class="trace-meta-grid">
            <div><span class="muted">工作流</span><strong>{{ workflowLabel(runDetail.workflow_id) }}</strong></div>
            <div><span class="muted">运行状态</span><StatusBadge :status="runDetail.status" /></div>
            <div><span class="muted">执行耗时</span><strong class="tabular mono">{{ formatDuration(runDetail.duration_ms) }}</strong></div>
            <div><span class="muted">完整性</span><StatusBadge :status="runDetail.completeness_status || 'complete'" :label="completenessLabelZh(runDetail.completeness_status)" /></div>
            <div><span class="muted">扩展版本</span><strong class="mono">{{ runDetail.extension_version || '—' }}</strong></div>
            <div><span class="muted">脱敏终端</span><strong class="mono">{{ maskInstallationId(runDetail.installation_id) }}</strong></div>
            <div>
              <span class="muted">知易通账号</span>
              <strong v-if="runDetail.account_display_alias">{{ runDetail.account_display_alias }}</strong>
              <strong v-else-if="runDetail.installation_account_alias" :title="'该历史运行未记录当时账号，此处显示该终端最近关联的知易通账号'">
                {{ runDetail.installation_account_alias }}
                <small class="muted" style="font-weight: 400">（终端关联）</small>
              </strong>
              <strong v-else class="muted">未识别</strong>
            </div>
            <div>
              <span class="muted">所属部门</span>
              <strong>{{ runDetail.business_department_name || runDetail.installation_department_name || '—' }}</strong>
            </div>
          </div>
        </section>

        <section class="card">
          <div class="tab-bar">
            <div class="segmented">
              <button type="button" class="seg-btn" :class="{ active: activeTab === 'waterfall' }" @click="activeTab = 'waterfall'">执行链路</button>
              <button type="button" class="seg-btn" :class="{ active: activeTab === 'network' }" @click="activeTab = 'network'">网络接口 ({{ networkSpans.length }})</button>
              <button type="button" class="seg-btn" :class="{ active: activeTab === 'timeline' }" @click="activeTab = 'timeline'">事件时间线</button>
              <button type="button" class="seg-btn" :class="{ active: activeTab === 'business' }" @click="activeTab = 'business'">业务结果</button>
              <button type="button" class="seg-btn" :class="{ active: activeTab === 'errors' }" @click="activeTab = 'errors'">异常信息</button>
              <button type="button" class="seg-btn" :class="{ active: activeTab === 'raw' }" @click="activeTab = 'raw'">脱敏技术信息</button>
            </div>
          </div>

          <div v-if="activeTab === 'waterfall'">
            <RunWaterfallChart v-if="spans.length" :spans="spans" />
            <EmptyState
              v-else
              title="暂无 Span 或事件记录"
              description="可能原因：该历史版本未采集步骤事件、离线数据尚未同步，或当前账号无权查看。"
            />
          </div>

          <div v-else-if="activeTab === 'network'" class="table-wrap">
            <table v-if="networkSpans.length">
              <thead>
                <tr>
                  <th>发生时间</th>
                  <th>方法</th>
                  <th>目标域名</th>
                  <th>接口路径 / 动作</th>
                  <th>通道</th>
                  <th>状态码</th>
                  <th>耗时</th>
                  <th>错误码</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="n in networkSpans" :key="n.raw.event_id">
                  <td class="mono nowrap">{{ formatDateTimeInTz(n.raw.occurred_at) }}</td>
                  <td><span class="badge mono" :class="methodBadgeClass(n.httpMethod)">{{ n.httpMethod }}</span></td>
                  <td class="mono">{{ n.apiHost }}</td>
                  <td class="mono">
                    {{ n.apiPath }}
                    <span v-if="n.apiAction" class="muted"> · {{ n.apiAction }}</span>
                  </td>
                  <td><span class="badge neutral" :title="n.transport">{{ transportLabelZh(n.transport) }}</span></td>
                  <td>
                    <span v-if="n.httpStatus !== null" class="badge mono" :class="n.httpStatus >= 400 ? 'err' : 'ok'">
                      {{ n.httpStatus }}
                    </span>
                    <span v-else class="muted">—</span>
                  </td>
                  <td class="tabular mono">{{ formatDuration(n.raw.duration_ms) }}</td>
                  <td><span v-if="n.raw.error_code" class="badge err mono">{{ n.raw.error_code }}</span><span v-else class="muted">—</span></td>
                </tr>
              </tbody>
            </table>
            <EmptyState v-else title="本次运行未记录网络接口调用" description="可能为旧版本终端上报或策略关闭了网络接口采集。" />
          </div>

          <div v-else-if="activeTab === 'timeline'" class="table-wrap">
            <table v-if="spans.length">
              <thead><tr><th>发生时间</th><th>事件类型</th><th>步骤 / 接口</th><th>结果</th><th>耗时</th><th>错误码</th></tr></thead>
              <tbody>
                <tr v-for="s in spans" :key="s.event_id">
                  <td class="mono nowrap">{{ formatDateTimeInTz(s.occurred_at) }}</td>
                  <td class="mono">{{ s.event_type }}</td>
                  <td class="mono">{{ s.step_id || s.capability_id || (s.api_path ? `${s.http_method || ''} ${s.api_path}${s.api_action ? ' · ' + s.api_action : ''}` : '—') }}</td>
                  <td><StatusBadge v-if="s.outcome_status" :status="s.outcome_status" /><span v-else class="muted">—</span></td>
                  <td class="tabular mono">{{ formatDuration(s.duration_ms) }}</td>
                  <td><span v-if="s.error_code" class="badge err mono">{{ s.error_code }}</span><span v-else class="muted">—</span></td>
                </tr>
              </tbody>
            </table>
            <EmptyState v-else title="暂无事件时间线" />
          </div>

          <div v-else-if="activeTab === 'business'">
            <div v-if="runDetail" class="kpi-grid-5">
              <div class="kpi"><span>已核验</span><strong class="text-success">{{ runDetail.item_verified }}</strong></div>
              <div class="kpi"><span>业务失败</span><strong class="text-error">{{ runDetail.item_failed }}</strong></div>
              <div class="kpi"><span>未知结果</span><strong>{{ runDetail.item_unknown }}</strong></div>
              <div class="kpi"><span>错误事件数</span><strong>{{ runDetail.error_count }}</strong></div>
              <div class="kpi"><span>WAL 待核验</span><strong>{{ runDetail.has_wal_pending ? '是' : '否' }}</strong></div>
            </div>
            <EmptyState v-else title="未找到运行投影详情" description="若仅传入 runId 且无 installationId，部分摘要可能不可用。" />
          </div>

          <div v-else-if="activeTab === 'errors'">
            <div v-if="diagnosticSummary" class="diag-box">
              <div class="diag-head">
                <strong>{{ diagnosticSummary.guidanceTitle }}</strong>
                <span class="badge err mono">{{ diagnosticSummary.errorCode }}</span>
              </div>
              <div class="diag-meta">
                <span>失败步骤：<code>{{ diagnosticSummary.failedStep }}</code></span>
                <span>类别：<code>{{ diagnosticSummary.errorCategory }}</code></span>
                <span>重试次数：<strong>{{ diagnosticSummary.retryCount }}</strong></span>
                <span>耗时：<strong>{{ formatDuration(diagnosticSummary.durationMs) }}</strong></span>
              </div>
              <ul class="diag-steps">
                <li v-for="(step, i) in diagnosticSummary.guidanceSteps" :key="i">{{ step }}</li>
              </ul>
            </div>
            <EmptyState v-else title="本次运行未发现失败或错误事件" />
          </div>

          <div v-else-if="activeTab === 'raw'">
            <pre class="raw-json">{{ sanitizedPayload }}</pre>
          </div>
        </section>
      </template>
    </template>
  </div>
</template>

<style scoped>
.page-stack { display: flex; flex-direction: column; gap: var(--space-4); }
.trace-search-card { padding: 12px 16px; }
.trace-search { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.trace-meta-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 12px; }
.trace-meta-grid > div { display: flex; flex-direction: column; align-items: flex-start; gap: 4px; font-size: 13px; }
.trace-meta-grid .muted { font-size: 11px; }
.tab-bar { margin-bottom: 14px; }
.diag-box { border: 1px solid var(--status-error-border); background: var(--status-error-soft); border-radius: var(--radius-lg); padding: 14px 16px; display: flex; flex-direction: column; gap: 8px; }
.diag-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.diag-meta { display: flex; gap: 14px; flex-wrap: wrap; font-size: 12px; color: var(--text-secondary); }
.diag-steps { margin: 4px 0 0; padding-left: 18px; font-size: 13px; color: var(--text-primary); }
.raw-json { margin: 0; padding: 14px; border-radius: var(--radius-lg); background: #0f172a; color: #e2e8f0; font-family: var(--font-mono); font-size: 12px; overflow: auto; max-height: 460px; }
</style>

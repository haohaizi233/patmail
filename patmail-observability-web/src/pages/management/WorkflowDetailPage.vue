<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useDashboardFilters } from '../../composables/useDashboardFilters'
import { useDrilldown } from '../../composables/useDrilldown'
import { useRefreshBus } from '../../composables/useRefreshBus'
import { useRequestCancellation } from '../../composables/useRequestCancellation'
import { useSession } from '../../composables/useSession'
import type { WorkflowDetailResponse } from '../../models/analytics'
import { fetchWorkflowDetail } from '../../services/analytics-api'
import { CHART_COLORS } from '../../utils/chart-format'
import { formatDateTimeInTz, formatDuration } from '../../utils/duration-format'
import { formatGroupIdentityLabel } from '../../utils/metric-semantics'
import { methodBadgeClass, transportLabelZh } from '../../utils/network-api-format'
import { formatPercent } from '../../utils/number-format'
import BusinessVolumeGrid from '../../components/BusinessVolumeGrid.vue'
import DistributionChart from '../../components/charts/DistributionChart.vue'
import TimeSeriesChart from '../../components/charts/TimeSeriesChart.vue'
import ErrorState from '../../components/common/ErrorState.vue'
import LoadingSkeleton from '../../components/common/LoadingSkeleton.vue'
import StatusBadge from '../../components/common/StatusBadge.vue'
import TruncatedText from '../../components/common/TruncatedText.vue'
import KpiGrid from '../../components/dashboard/KpiGrid.vue'
import MetricCard from '../../components/dashboard/MetricCard.vue'

const route = useRoute()
const router = useRouter()
const { token } = useSession()
const { filters, queryParamsKey } = useDashboardFilters()
const { goToRuns, goToTrace } = useDrilldown()
const { begin } = useRequestCancellation()
const { globalVersion } = useRefreshBus()

const workflowId = computed(() => String(route.params.workflowId ?? ''))
const detail = ref<WorkflowDetailResponse | null>(null)
const loading = ref(false)
const error = ref('')

async function load(): Promise<void> {
  if (!token.value || !workflowId.value) return
  const req = begin('workflow-detail')
  loading.value = true
  error.value = ''
  try {
    const res = await fetchWorkflowDetail(token.value, workflowId.value, {
      from: filters.value.from || undefined,
      to: filters.value.to || undefined,
      departmentId: filters.value.departmentId || undefined,
      extensionVersion: filters.value.extensionVersion || undefined,
    }, req.signal)
    if (req.isCurrent()) detail.value = res
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') return
    if (req.isCurrent()) error.value = err instanceof Error ? err.message : '加载工作流详情失败'
  } finally {
    if (req.isCurrent()) loading.value = false
  }
}

watch([workflowId, queryParamsKey, globalVersion], () => load())
onMounted(() => load())

const wf = computed(() => detail.value?.workflow ?? null)
</script>

<template>
  <div class="page-stack">
    <div class="detail-nav">
      <button type="button" class="btn sm ghost" @click="router.push('/workflows')">← 返回工作流列表</button>
      <div v-if="wf" class="detail-head-meta">
        <h2>{{ wf.displayName }}</h2>
        <code>{{ wf.workflowId }}</code>
        <span class="badge neutral">{{ wf.categoryId }}</span>
        <StatusBadge :status="wf.status" />
      </div>
    </div>

    <LoadingSkeleton v-if="loading && !detail" :rows="6" />
    <ErrorState v-else-if="error && !detail" :message="error" @retry="load" />

    <template v-else-if="detail && wf">
      <KpiGrid :columns="5">
        <MetricCard title="有效执行次数" :value="wf.runCount" clickable @click="goToRuns({ workflowId: wf.workflowId, runGroup: 'counted' })" />
        <MetricCard title="活跃终端 / 用户" :value="`${wf.activeTerminals} 台`" :subtext="formatGroupIdentityLabel(wf.groupIdentityMode, wf.activeUsers)" />
        <MetricCard title="完整完成率" :value="formatPercent(wf.completedRate)" :subtext="`失败率 ${formatPercent(wf.failedRate)}`" :accent-color="CHART_COLORS.success" />
        <MetricCard title="P50 / P95 耗时" :value="`${formatDuration(wf.p50DurationMs)}`" :subtext="`P95: ${formatDuration(wf.p95DurationMs)}`" />
        <MetricCard title="异常影响运行" :value="wf.errorAffectedRuns" :subtext="`累计错误事件 ${wf.errorCount}`" :accent-color="wf.errorCount > 0 ? CHART_COLORS.error : CHART_COLORS.slate" />
      </KpiGrid>

      <div class="grid-12">
        <section class="card col-span-8">
          <div class="card-head">
            <h3 class="card-title">执行趋势（occurredAt）</h3>
          </div>
          <TimeSeriesChart
            v-if="detail.trend.length"
            :labels="detail.trend.map(p => p.label)"
            :series="[
              { name: '有效执行', data: detail.trend.map(p => p.totalRuns), color: CHART_COLORS.blue, area: true },
              { name: '失败', data: detail.trend.map(p => p.failedRuns), color: CHART_COLORS.error },
            ]"
            height="240px"
          />
          <div v-else class="empty">当前时间范围内无趋势数据</div>
        </section>

        <section class="card col-span-4">
          <div class="card-head"><h3 class="card-title">运行状态分布</h3></div>
          <DistributionChart
            v-if="detail.statusDistribution.length"
            :slices="detail.statusDistribution.map(s => ({ key: s.status, value: s.count }))"
            :center-value="wf.runCount"
            center-label="有效运行"
            height="170px"
          />
          <div v-else class="empty">暂无运行状态记录</div>
        </section>
      </div>

      <BusinessVolumeGrid v-if="wf.volumeByUnit.length" :items="wf.volumeByUnit" />

      <div class="grid-12">
        <section class="card col-span-6">
          <div class="card-head"><h3 class="card-title">扩展版本分布</h3></div>
          <div v-if="detail.versionDistribution.length" class="table-wrap">
            <table>
              <thead><tr><th>版本</th><th>运行数</th><th>失败数</th><th>P95 耗时</th></tr></thead>
              <tbody>
                <tr v-for="v in detail.versionDistribution" :key="v.extensionVersion">
                  <td class="mono">{{ v.extensionVersion }}</td>
                  <td class="tabular">{{ v.runCount }}</td>
                  <td class="tabular" :class="v.failedCount > 0 ? 'text-error' : ''">{{ v.failedCount }}</td>
                  <td class="tabular mono">{{ formatDuration(v.p95DurationMs) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <div v-else class="empty">暂无版本分布数据</div>
        </section>

        <section class="card col-span-6">
          <div class="card-head"><h3 class="card-title">适用人工基线</h3></div>
          <div v-if="detail.baselines.length" class="table-wrap">
            <table>
              <thead><tr><th>业务单位</th><th>秒/件</th><th>状态</th><th>生效区间</th></tr></thead>
              <tbody>
                <tr v-for="b in detail.baselines" :key="b.baseline_id">
                  <td><code>{{ b.business_unit }}</code></td>
                  <td class="tabular">{{ b.baseline_seconds_per_unit }}</td>
                  <td><StatusBadge :status="b.review_status" /></td>
                  <td class="mono muted">{{ b.effective_from }} ~ {{ b.effective_until || '长期' }}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <div v-else class="empty">暂未配置人工基线，可前往「效能基线」页新增。</div>
        </section>
      </div>

      <section class="card">
        <div class="card-head">
          <div class="card-title-group">
            <h3 class="card-title">关联网络接口（自动发现）</h3>
            <span class="card-sub">汇总该工作流实际调用的真实 HTTP / XHR / 页内注入 / 模型接口</span>
          </div>
          <button
            type="button"
            class="btn sm ghost"
            @click="router.push({ path: '/network-apis', query: { workflowId: wf.workflowId } })"
          >
            在接口观测中查看全部 →
          </button>
        </div>
        <div v-if="detail.networkApis && detail.networkApis.length" class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>方法 & 路径</th>
                <th>目标域名</th>
                <th>通道</th>
                <th>调用量</th>
                <th>失败</th>
                <th>成功率</th>
                <th>P95 耗时</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="api in detail.networkApis"
                :key="api.endpointKey"
                class="row-clickable"
                @click="api.sampleRun ? goToTrace(api.sampleRun.installationId, api.sampleRun.runId) : router.push({ path: '/network-apis', query: { workflowId: wf.workflowId, apiHost: api.apiHost } })"
              >
                <td class="mono">
                  <div style="display:flex;align-items:center;gap:6px;min-width:0">
                    <span class="badge" :class="methodBadgeClass(api.httpMethod)">{{ api.httpMethod }}</span>
                    <TruncatedText class="mono" :text="api.apiPath" max-width="260px" />
                  </div>
                  <div v-if="api.apiAction" class="muted" style="font-size:11px">{{ api.apiAction }}</div>
                </td>
                <td><TruncatedText class="mono" :text="api.apiHost" max-width="180px" /></td>
                <td><span class="badge neutral" :title="api.transport">{{ transportLabelZh(api.transport) }}</span></td>
                <td class="tabular">{{ api.totalCount }}</td>
                <td class="tabular" :class="api.failedCount > 0 ? 'text-error' : 'muted'">{{ api.failedCount }}</td>
                <td class="tabular">{{ formatPercent(api.successRate) }}</td>
                <td class="tabular mono">{{ formatDuration(api.p95DurationMs) }}</td>
                <td>
                  <button
                    type="button"
                    class="btn sm ghost"
                    @click.stop="api.sampleRun ? goToTrace(api.sampleRun.installationId, api.sampleRun.runId) : router.push({ path: '/network-apis', query: { workflowId: wf.workflowId, apiHost: api.apiHost } })"
                  >
                    {{ api.sampleRun ? '链路 →' : '查看 →' }}
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-else class="empty">当前时间范围内暂无该工作流的真实网络接口记录</div>
      </section>

      <section class="card">
        <div class="card-head">
          <h3 class="card-title">最近运行记录</h3>
          <button type="button" class="btn sm ghost" @click="goToRuns({ workflowId: wf.workflowId, runGroup: 'counted' })">查看全部 →</button>
        </div>
        <div v-if="detail.recentRuns.length" class="table-wrap">
          <table>
            <thead><tr><th>Run ID</th><th>状态</th><th>开始时间</th><th>耗时</th><th>版本</th><th>错误</th></tr></thead>
            <tbody>
              <tr
                v-for="r in detail.recentRuns"
                :key="`${r.installation_id}:${r.run_id}`"
                class="row-clickable"
                @click="goToTrace(r.installation_id, r.run_id)"
              >
                <td class="mono">{{ r.run_id }}</td>
                <td><StatusBadge :status="r.status" /></td>
                <td class="mono nowrap">{{ formatDateTimeInTz(r.started_at, detail.reportTimezone) }}</td>
                <td class="tabular mono">{{ formatDuration(r.duration_ms) }}</td>
                <td class="mono">{{ r.extension_version || '—' }}</td>
                <td class="tabular">{{ r.error_count }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-else class="empty">当前时间范围内暂无运行记录</div>
      </section>
    </template>
  </div>
</template>

<style scoped>
.page-stack { display: flex; flex-direction: column; gap: var(--space-4); }
.detail-nav { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.detail-head-meta { display: inline-flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.detail-head-meta h2 { font-size: 18px; }
</style>

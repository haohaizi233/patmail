<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useDashboardFilters } from '../../composables/useDashboardFilters'
import { useDrilldown } from '../../composables/useDrilldown'
import { useRefreshBus } from '../../composables/useRefreshBus'
import { useRequestCancellation } from '../../composables/useRequestCancellation'
import { useSession } from '../../composables/useSession'
import { useTableSort } from '../../composables/useTableSort'
import type { NetworkApiEndpointItem, NetworkApisResponse } from '../../models/diagnostics'
import { workflowLabel } from '../../services/api'
import { fetchNetworkApis } from '../../services/diagnostics-api'
import { categoryColor, CHART_COLORS } from '../../utils/chart-format'
import { exportRowsToCsv } from '../../utils/csv-export'
import { formatDateTimeInTz, formatDuration } from '../../utils/duration-format'
import { formatPercent } from '../../utils/number-format'
import DistributionChart from '../../components/charts/DistributionChart.vue'
import CopyButton from '../../components/common/CopyButton.vue'
import DetailDrawer from '../../components/common/DetailDrawer.vue'
import EmptyState from '../../components/common/EmptyState.vue'
import ErrorState from '../../components/common/ErrorState.vue'
import LoadingSkeleton from '../../components/common/LoadingSkeleton.vue'
import Pagination from '../../components/common/Pagination.vue'
import SortableTh from '../../components/common/SortableTh.vue'
import StatusBadge from '../../components/common/StatusBadge.vue'
import TruncatedText from '../../components/common/TruncatedText.vue'
import KpiGrid from '../../components/dashboard/KpiGrid.vue'
import MetricCard from '../../components/dashboard/MetricCard.vue'

const route = useRoute()
const router = useRouter()
const { token } = useSession()
const { filters, queryParamsKey } = useDashboardFilters()
const { goToTrace } = useDrilldown()
const { begin } = useRequestCancellation()
const { globalVersion } = useRefreshBus()

const data = ref<NetworkApisResponse | null>(null)
const loading = ref(false)
const error = ref('')

const workflowFilter = ref(String(route.query.workflowId || ''))
const apiHostFilter = ref(String(route.query.apiHost || ''))
const transportFilter = ref(String(route.query.transport || ''))
const statusClassFilter = ref('')
const searchInput = ref('')
const onlyErrors = ref(false)
const includeUnscoped = ref(true)
const includeBridgeRpc = ref(false)
const selected = ref<NetworkApiEndpointItem | null>(null)
const pageSize = 50
const offset = ref(0)

const hasActiveLocalFilter = computed(() =>
  Boolean(
    workflowFilter.value ||
    apiHostFilter.value ||
    transportFilter.value ||
    statusClassFilter.value ||
    searchInput.value.trim() ||
    onlyErrors.value ||
    includeBridgeRpc.value ||
    !includeUnscoped.value,
  ),
)

function resetLocalFilters(): void {
  workflowFilter.value = ''
  apiHostFilter.value = ''
  transportFilter.value = ''
  statusClassFilter.value = ''
  searchInput.value = ''
  onlyErrors.value = false
  includeUnscoped.value = true
  includeBridgeRpc.value = false
  offset.value = 0
  const nextQuery = { ...route.query }
  delete nextQuery.workflowId
  delete nextQuery.apiHost
  delete nextQuery.transport
  void router.replace({ query: nextQuery })
}

const activeWorkflowFilter = computed(() =>
  workflowFilter.value || filters.value.workflowId || '',
)

const workflowFacetOptions = computed(() => {
  const list = data.value?.facets.workflows ?? []
  if (workflowFilter.value && !list.some(w => w.workflowId === workflowFilter.value)) {
    return [{ workflowId: workflowFilter.value, count: 0, errorCount: 0 }, ...list]
  }
  return list
})

watch(
  () => [route.query.workflowId, route.query.apiHost, route.query.transport],
  ([wf, host, tr]) => {
    const nextWf = typeof wf === 'string' ? wf : ''
    const nextHost = typeof host === 'string' ? host : ''
    const nextTr = typeof tr === 'string' ? tr : ''
    if (nextWf !== workflowFilter.value) workflowFilter.value = nextWf
    if (nextHost !== apiHostFilter.value) apiHostFilter.value = nextHost
    if (nextTr !== transportFilter.value) transportFilter.value = nextTr
  },
)

function onWorkflowFilterChange(): void {
  offset.value = 0
  const nextQuery = { ...route.query }
  if (workflowFilter.value) nextQuery.workflowId = workflowFilter.value
  else delete nextQuery.workflowId
  void router.replace({ query: nextQuery })
}

function toggleHostSlice(host: string): void {
  apiHostFilter.value = apiHostFilter.value === host ? '' : host
  offset.value = 0
}

function toggleTransportSlice(transport: string): void {
  transportFilter.value = transportFilter.value === transport ? '' : transport
  offset.value = 0
}

type NetworkSortKey = 'apiPath' | 'apiHost' | 'totalCount' | 'failedCount' | 'successRate' | 'p95DurationMs'

const items = computed(() => data.value?.items ?? [])
const { sortKey, sortDir, toggleSort, sortedItems: sortedRows } = useTableSort<NetworkApiEndpointItem, NetworkSortKey>(
  items,
  {
    apiPath: r => r.apiPath,
    apiHost: r => r.apiHost,
    totalCount: r => r.totalCount,
    failedCount: r => r.failedCount,
    successRate: r => r.successRate ?? -1,
    p95DurationMs: r => r.p95DurationMs ?? -1,
  },
  'failedCount',
  'desc',
)

function onSortHeader(key: string): void {
  toggleSort(key as NetworkSortKey)
}

const hostChartSlices = computed(() =>
  (data.value?.facets.hosts ?? []).slice(0, 8).map((h, idx) => ({
    key: h.host,
    label: h.host,
    value: h.count,
    color: categoryColor(idx),
  })),
)

const transportChartSlices = computed(() =>
  (data.value?.facets.transports ?? []).slice(0, 8).map((t, idx) => ({
    key: t.transport,
    label: t.transport,
    value: t.count,
    color: categoryColor(idx + 2),
  })),
)

function wfDisplayName(id: string): string {
  return id === '__unscoped__' ? '独立/未绑定工作流' : workflowLabel(id)
}

function methodBadgeClass(method: string): string {
  const m = method.toUpperCase()
  if (m === 'GET') return 'ok'
  if (m === 'POST') return 'info'
  if (m === 'PUT' || m === 'PATCH') return 'warn'
  if (m === 'DELETE') return 'err'
  return 'neutral'
}

function statusCodeClass(code: string): string {
  if (code.startsWith('2') || code.startsWith('3') || code === 'ok') return 'ok'
  if (code.startsWith('4')) return 'warn'
  return 'err'
}

function exportCsv(): void {
  if (!sortedRows.value.length) return
  exportRowsToCsv(`patmail-network-apis-${new Date().toISOString().slice(0, 10)}.csv`, sortedRows.value, [
    { label: '域名', value: i => i.apiHost },
    { label: '方法', value: i => i.httpMethod },
    { label: '接口路径', value: i => i.apiPath },
    { label: '动作', value: i => i.apiAction || '' },
    { label: '通道', value: i => i.transport },
    { label: '关联工作流', value: i => i.workflows.map(w => wfDisplayName(w.workflowId)).join(' / ') },
    { label: '调用量', value: i => i.totalCount },
    { label: '失败量', value: i => i.failedCount },
    { label: '成功率', value: i => (i.successRate === null ? '' : `${(i.successRate * 100).toFixed(1)}%`) },
    { label: 'P50(ms)', value: i => i.p50DurationMs ?? '' },
    { label: 'P95(ms)', value: i => i.p95DurationMs ?? '' },
    {
      label: '状态码分布',
      value: i =>
        Object.entries(i.statusCodes)
          .map(([k, v]) => `${k}:${v}`)
          .join(' '),
    },
  ])
}

async function load(): Promise<void> {
  if (!token.value) return
  const req = begin('network-apis')
  loading.value = true
  error.value = ''
  try {
    const res = await fetchNetworkApis(
      token.value,
      {
        from: filters.value.from || undefined,
        to: filters.value.to || undefined,
        departmentId: filters.value.departmentId || undefined,
        workflowId: activeWorkflowFilter.value || undefined,
        extensionVersion: filters.value.extensionVersion || undefined,
        apiHost: apiHostFilter.value || undefined,
        transport: transportFilter.value || undefined,
        statusClass: statusClassFilter.value || undefined,
        search: searchInput.value.trim() || undefined,
        onlyErrors: onlyErrors.value,
        includeUnscoped: includeUnscoped.value,
        includeBridgeRpc: includeBridgeRpc.value,
        sortBy: 'errors',
        limit: pageSize,
        offset: offset.value,
      },
      req.signal,
    )
    if (req.isCurrent()) data.value = res
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') return
    if (req.isCurrent()) error.value = err instanceof Error ? err.message : '加载接口观测数据失败'
  } finally {
    if (req.isCurrent()) loading.value = false
  }
}

watch(
  [
    queryParamsKey,
    globalVersion,
    activeWorkflowFilter,
    apiHostFilter,
    transportFilter,
    statusClassFilter,
    onlyErrors,
    includeUnscoped,
    includeBridgeRpc,
  ],
  () => {
    offset.value = 0
    void load()
  },
)

function onPageChange(nextOffset: number): void {
  offset.value = nextOffset
  void load()
}

onMounted(() => load())
</script>

<template>
  <div class="page-stack" data-testid="network-apis-page">
    <KpiGrid :columns="5">
      <MetricCard
        title="总请求量"
        :value="data?.summary.totalRequests ?? 0"
        :subtext="`发现 ${data?.summary.uniqueEndpoints ?? 0} 个接口`"
      />
      <MetricCard
        title="总体成功率"
        :value="formatPercent(data?.summary.successRate ?? null)"
        :subtext="`异常 ${data?.summary.failedCount ?? 0} · 超时 ${data?.summary.timeoutCount ?? 0}`"
        :accent-color="(data?.summary.failedCount ?? 0) > 0 ? CHART_COLORS.warn : CHART_COLORS.success"
      />
      <MetricCard
        title="覆盖域名数"
        :value="data?.summary.uniqueHosts ?? 0"
        :subtext="`关联 ${data?.summary.uniqueWorkflows ?? 0} 个工作流`"
      />
      <MetricCard
        title="P50 / P95 耗时"
        :value="formatDuration(data?.summary.p50DurationMs ?? null)"
        :subtext="`P95: ${formatDuration(data?.summary.p95DurationMs ?? null)}`"
      />
      <MetricCard
        :title="`慢请求数 (≥${formatDuration(data?.summary.slowThresholdMs ?? 3000)})`"
        :value="data?.summary.slowCount ?? 0"
        :subtext="data?.dataAsOf ? `最新上报 ${formatDateTimeInTz(data.dataAsOf, data.reportTimezone)}` : '等待终端上报'"
        :accent-color="(data?.summary.slowCount ?? 0) > 0 ? CHART_COLORS.error : CHART_COLORS.slate"
      />
    </KpiGrid>

    <div v-if="hostChartSlices.length || transportChartSlices.length" class="grid-12">
      <section class="card col-span-6">
        <div class="card-head">
          <div class="card-title-group">
            <h3 class="card-title">目标域名分布</h3>
            <span class="card-sub">点击扇区或图例可联动筛选目标域名</span>
          </div>
        </div>
        <DistributionChart
          :slices="hostChartSlices"
          :center-value="data?.summary.uniqueHosts ?? 0"
          center-label="域名"
          height="190px"
          @slice-click="toggleHostSlice"
        />
      </section>
      <section class="card col-span-6">
        <div class="card-head">
          <div class="card-title-group">
            <h3 class="card-title">传输通道分布</h3>
            <span class="card-sub">点击扇区或图例可联动筛选传输通道</span>
          </div>
        </div>
        <DistributionChart
          :slices="transportChartSlices"
          :center-value="data?.summary.totalRequests ?? 0"
          center-label="请求"
          height="190px"
          @slice-click="toggleTransportSlice"
        />
      </section>
    </div>

    <section class="card">
      <div v-if="data?.truncated" class="alert-banner warn" role="status" style="margin-bottom: 12px">
        当前时间范围原始记录超过 {{ data.maxScanRows ?? 20000 }} 条，已基于最新 {{ data.sampledRowCount ?? 20000 }} 条聚合并提示缩短时间范围以查看完整分布。
      </div>
      <div class="na-toolbar">
        <form class="na-filters" @submit.prevent="load">
          <select
            v-model="workflowFilter"
            class="field-select compact"
            aria-label="工作流筛选"
            @change="onWorkflowFilterChange"
          >
            <option value="">全部工作流 ({{ workflowFacetOptions.length }})</option>
            <option v-for="w in workflowFacetOptions" :key="w.workflowId" :value="w.workflowId">
              {{ wfDisplayName(w.workflowId) }} ({{ w.count }})
            </option>
          </select>
          <select v-model="apiHostFilter" class="field-select compact" aria-label="目标域名筛选">
            <option value="">全部域名 ({{ data?.facets.hosts.length ?? 0 }})</option>
            <option v-for="h in data?.facets.hosts ?? []" :key="h.host" :value="h.host">
              {{ h.host }} ({{ h.count }})
            </option>
          </select>
          <select v-model="transportFilter" class="field-select compact" aria-label="传输通道筛选">
            <option value="">全部通道</option>
            <option v-for="t in data?.facets.transports ?? []" :key="t.transport" :value="t.transport">
              {{ t.transport }} ({{ t.count }})
            </option>
          </select>
          <select v-model="statusClassFilter" class="field-select compact" aria-label="状态码筛选">
            <option value="">全部状态</option>
            <option value="2xx">2xx 成功</option>
            <option value="3xx">3xx 重定向</option>
            <option value="4xx">4xx 客户端异常</option>
            <option value="5xx">5xx 服务端异常</option>
            <option value="timeout">超时</option>
            <option value="error">全部失败</option>
          </select>
          <input
            v-model="searchInput"
            class="field-input compact"
            placeholder="搜索路径 / 动作 / 域名…"
            style="width: 210px"
          />
          <button type="submit" class="btn sm primary">筛选</button>
          <button v-if="hasActiveLocalFilter" type="button" class="btn sm ghost" @click="resetLocalFilters">
            重置筛选
          </button>
        </form>

        <div class="na-toggles">
          <label class="na-check"><input v-model="onlyErrors" type="checkbox" /> 仅异常</label>
          <label class="na-check"><input v-model="includeUnscoped" type="checkbox" /> 含未绑定请求</label>
          <label class="na-check"><input v-model="includeBridgeRpc" type="checkbox" /> 含桥接 RPC</label>
          <button type="button" class="btn sm" :disabled="!sortedRows.length" @click="exportCsv">导出 CSV</button>
        </div>
      </div>

      <LoadingSkeleton v-if="loading && !data" :rows="6" />
      <ErrorState v-else-if="error && !data" :message="error" @retry="load" />
      <div v-else-if="sortedRows.length">
        <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <SortableTh label="接口路径 / 动作" sort-key="apiPath" :active-key="sortKey" :active-dir="sortDir" @sort="onSortHeader" />
              <SortableTh label="目标域名" sort-key="apiHost" :active-key="sortKey" :active-dir="sortDir" @sort="onSortHeader" />
              <th>关联工作流</th>
              <th>通道</th>
              <SortableTh label="调用量" sort-key="totalCount" :active-key="sortKey" :active-dir="sortDir" @sort="onSortHeader" />
              <SortableTh label="失败" sort-key="failedCount" :active-key="sortKey" :active-dir="sortDir" @sort="onSortHeader" />
              <SortableTh label="成功率" sort-key="successRate" :active-key="sortKey" :active-dir="sortDir" @sort="onSortHeader" />
              <SortableTh label="P95 耗时" sort-key="p95DurationMs" :active-key="sortKey" :active-dir="sortDir" @sort="onSortHeader" />
              <th>状态码分布</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="item in sortedRows"
              :key="item.endpointKey"
              class="row-clickable"
              @click="selected = item"
            >
              <td class="na-endpoint-cell">
                <div class="na-ep-line">
                  <span class="badge mini mono" :class="methodBadgeClass(item.httpMethod)">{{ item.httpMethod }}</span>
                  <TruncatedText class="mono na-path" :text="item.apiPath" />
                </div>
                <div v-if="item.apiAction" class="na-action mono muted">{{ item.apiAction }}</div>
              </td>
              <td><TruncatedText class="mono" :text="item.apiHost" max-width="180px" /></td>
              <td>
                <div class="na-wf-chips">
                  <span v-for="wf in item.workflows.slice(0, 2)" :key="wf.workflowId" class="badge neutral mini">
                    {{ wfDisplayName(wf.workflowId) }}
                  </span>
                  <span v-if="item.workflows.length > 2" class="muted mini">+{{ item.workflows.length - 2 }}</span>
                </div>
              </td>
              <td><span class="badge neutral mini mono">{{ item.transport }}</span></td>
              <td class="tabular align-right">{{ item.totalCount }}</td>
              <td class="tabular align-right" :class="item.failedCount > 0 ? 'text-error' : 'muted'">{{ item.failedCount }}</td>
              <td class="tabular align-right">{{ formatPercent(item.successRate) }}</td>
              <td class="tabular align-right mono">{{ formatDuration(item.p95DurationMs) }}</td>
              <td>
                <div class="na-codes">
                  <span
                    v-for="(cnt, code) in item.statusCodes"
                    :key="code"
                    class="badge mini mono"
                    :class="statusCodeClass(String(code))"
                  >
                    {{ code }}: {{ cnt }}
                  </span>
                </div>
              </td>
              <td>
                <button
                  v-if="item.sampleRun"
                  type="button"
                  class="btn sm ghost"
                  @click.stop="goToTrace(item.sampleRun.installationId, item.sampleRun.runId)"
                >
                  链路 →
                </button>
                <span v-else class="muted">—</span>
              </td>
            </tr>
          </tbody>
        </table>
        </div>
        <Pagination
          :total="data?.total ?? sortedRows.length"
          :limit="pageSize"
          :offset="offset"
          @change="onPageChange"
        />
      </div>
      <EmptyState
        v-else
        title="当前条件下暂无已采集的网络接口"
        description="新增工作流调用任意 HTTP / XHR / 页内注入 / LLM 接口后将自动出现在此列表，无需配置接口清单。"
      />
    </section>

    <DetailDrawer :open="Boolean(selected)" :title="selected ? `${selected.httpMethod} ${selected.apiPath}` : ''" @close="selected = null">
      <div v-if="selected" class="na-drawer">
        <div class="na-kv">
          <div><span class="muted">目标域名</span><strong class="mono">{{ selected.apiHost }}</strong></div>
          <div><span class="muted">RPC 动作 / Call</span><strong class="mono">{{ selected.apiAction || '—' }}</strong></div>
          <div><span class="muted">传输通道</span><span class="badge neutral mono">{{ selected.transport }}</span></div>
          <div><span class="muted">调用量 / 失败</span><strong>{{ selected.totalCount }} / <span :class="selected.failedCount > 0 ? 'text-error' : ''">{{ selected.failedCount }}</span></strong></div>
          <div><span class="muted">P50 / P95 / Max</span><strong class="mono">{{ formatDuration(selected.p50DurationMs) }} / {{ formatDuration(selected.p95DurationMs) }} / {{ formatDuration(selected.maxDurationMs) }}</strong></div>
          <div><span class="muted">最近错误码</span><StatusBadge v-if="selected.lastErrorCode" status="failed" :label="selected.lastErrorCode" /><span v-else class="muted">无</span></div>
        </div>

        <div class="na-drawer-sec">
          <h4>调用工作流分布</h4>
          <div class="table-wrap">
            <table>
              <thead><tr><th>工作流</th><th class="align-right">调用量</th><th class="align-right">失败量</th></tr></thead>
              <tbody>
                <tr
                  v-for="wf in selected.workflows"
                  :key="wf.workflowId"
                  :class="{ 'row-clickable': wf.workflowId !== '__unscoped__' }"
                  @click="wf.workflowId !== '__unscoped__' && router.push(`/workflows/${encodeURIComponent(wf.workflowId)}`)"
                >
                  <td>{{ wfDisplayName(wf.workflowId) }}</td>
                  <td class="tabular align-right">{{ wf.count }}</td>
                  <td class="tabular align-right" :class="wf.errorCount > 0 ? 'text-error' : 'muted'">{{ wf.errorCount }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        <div class="na-drawer-actions">
          <button
            v-if="selected.sampleRun"
            type="button"
            class="btn primary sm"
            @click="goToTrace(selected.sampleRun.installationId, selected.sampleRun.runId)"
          >
            定位最近{{ selected.failedCount > 0 ? '失败' : '' }}运行链路
          </button>
          <CopyButton :value="JSON.stringify(selected, null, 2)" label="复制脱敏摘要 JSON" />
        </div>
      </div>
    </DetailDrawer>
  </div>
</template>

<style scoped>
.page-stack { display: flex; flex-direction: column; gap: var(--space-4); }
.na-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-bottom: 12px; }
.na-filters { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.na-toggles { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.na-check { display: inline-flex; align-items: center; gap: 5px; font-size: 12px; color: var(--text-secondary); cursor: pointer; }
.na-endpoint-cell { max-width: 340px; }
.na-ep-line { display: flex; align-items: center; gap: 6px; min-width: 0; }
.na-path { font-size: 12px; font-weight: 500; }
.na-action { font-size: 11px; margin-top: 2px; padding-left: 2px; }
.na-wf-chips, .na-codes { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
.badge.mini { padding: 1px 5px; font-size: 10px; line-height: 1.45; }
.align-right { text-align: right; }
.na-drawer { display: flex; flex-direction: column; gap: 16px; }
.na-kv { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.na-kv > div { display: flex; flex-direction: column; gap: 4px; font-size: 13px; }
.na-kv .muted { font-size: 11px; }
.na-drawer-sec h4 { font-size: 13px; margin: 0 0 8px; color: var(--text-primary); }
.na-drawer-actions { display: flex; gap: 8px; flex-wrap: wrap; }
</style>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useDashboardFilters } from '../../composables/useDashboardFilters'
import { useDrilldown } from '../../composables/useDrilldown'
import { useRefreshBus } from '../../composables/useRefreshBus'
import { useRequestCancellation } from '../../composables/useRequestCancellation'
import { useSession } from '../../composables/useSession'
import type { NetworkApiEndpointItem, NetworkApisResponse } from '../../models/diagnostics'
import { workflowLabel } from '../../services/api'
import { fetchNetworkApis, type NetworkApisQueryParams } from '../../services/diagnostics-api'
import { categoryColor, CHART_COLORS } from '../../utils/chart-format'
import { exportRowsToCsv } from '../../utils/csv-export'
import { formatDateTimeInTz, formatDuration } from '../../utils/duration-format'
import { buildNetworkApiCsvColumns, formatSuccessSubtext, methodBadgeClass, statusCodeClass, transportLabelZh } from '../../utils/network-api-format'
import { formatPercent } from '../../utils/number-format'
import DistributionChart from '../../components/charts/DistributionChart.vue'
import EmptyState from '../../components/common/EmptyState.vue'
import ErrorState from '../../components/common/ErrorState.vue'
import LoadingSkeleton from '../../components/common/LoadingSkeleton.vue'
import Pagination from '../../components/common/Pagination.vue'
import SortableTh from '../../components/common/SortableTh.vue'
import TruncatedText from '../../components/common/TruncatedText.vue'
import KpiGrid from '../../components/dashboard/KpiGrid.vue'
import MetricCard from '../../components/dashboard/MetricCard.vue'
import NetworkApiDetailDrawer from '../../components/diagnostics/NetworkApiDetailDrawer.vue'

type ServerSortKey = NonNullable<NetworkApisQueryParams['sortBy']>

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
const loadedFilterKey = ref('')
const lastSuccessAt = ref('')

const workflowFilter = ref(String(route.query.workflowId || ''))
const apiHostFilter = ref(String(route.query.apiHost || ''))
const transportFilter = ref(String(route.query.transport || ''))
const statusClassFilter = ref('')
const searchInput = ref('')
const debouncedSearch = ref('')
const onlyErrors = ref(false)
const includeUnscoped = ref(true)
const includeBridgeRpc = ref(false)
const selected = ref<NetworkApiEndpointItem | null>(null)

const sortKey = ref<ServerSortKey>('errors')
const sortDir = ref<'asc' | 'desc'>('desc')
const pageSize = 50
const offset = ref(0)

const activeWorkflowFilter = computed(() => workflowFilter.value || filters.value.workflowId || '')
const currentFilterKey = computed(() =>
  JSON.stringify([
    queryParamsKey.value, activeWorkflowFilter.value, apiHostFilter.value, transportFilter.value,
    statusClassFilter.value, debouncedSearch.value, onlyErrors.value, includeUnscoped.value,
    includeBridgeRpc.value, sortKey.value, sortDir.value, offset.value,
  ]),
)
// CR-07: Track whether loaded data matches active filters; never present stale data as a new filter result.
const isDataStale = computed(() => Boolean(data.value) && loadedFilterKey.value !== currentFilterKey.value)
const displayData = computed(() => (isDataStale.value && error.value ? null : data.value))
const canExportCsv = computed(() => rows.value.length > 0 && !error.value && !isDataStale.value)

let searchTimer: ReturnType<typeof setTimeout> | null = null
watch(searchInput, val => {
  if (searchTimer) clearTimeout(searchTimer)
  searchTimer = setTimeout(() => {
    const next = val.trim()
    if (next !== debouncedSearch.value) { debouncedSearch.value = next; offset.value = 0; void load() }
  }, 300)
})
function clearSearch(): void {
  if (searchTimer) clearTimeout(searchTimer)
  searchInput.value = ''
  if (debouncedSearch.value) { debouncedSearch.value = ''; offset.value = 0; void load() }
}
function submitSearchNow(): void {
  if (searchTimer) clearTimeout(searchTimer)
  debouncedSearch.value = searchInput.value.trim()
  offset.value = 0
  void load()
}
onBeforeUnmount(() => { if (searchTimer) clearTimeout(searchTimer) })

const hasActiveLocalFilter = computed(() =>
  Boolean(
    workflowFilter.value || apiHostFilter.value || transportFilter.value ||
    statusClassFilter.value || searchInput.value.trim() || onlyErrors.value ||
    includeBridgeRpc.value || !includeUnscoped.value,
  ),
)

const activeFilterChips = computed(() => {
  const chips: Array<{ key: string; label: string; remove: () => void }> = []
  if (workflowFilter.value) chips.push({ key: 'workflow', label: `工作流: ${wfDisplayName(workflowFilter.value)}`, remove: () => { workflowFilter.value = ''; onWorkflowFilterChange() } })
  if (apiHostFilter.value) chips.push({ key: 'host', label: `域名: ${apiHostFilter.value}`, remove: () => { apiHostFilter.value = ''; offset.value = 0 } })
  if (transportFilter.value) chips.push({ key: 'transport', label: `通道: ${transportLabelZh(transportFilter.value)}`, remove: () => { transportFilter.value = ''; offset.value = 0 } })
  if (statusClassFilter.value) chips.push({ key: 'status', label: `状态: ${statusClassFilter.value}`, remove: () => { statusClassFilter.value = ''; offset.value = 0 } })
  if (debouncedSearch.value) chips.push({ key: 'search', label: `搜索: ${debouncedSearch.value}`, remove: clearSearch })
  return chips
})

function resetLocalFilters(): void {
  if (searchTimer) clearTimeout(searchTimer)
  workflowFilter.value = ''; apiHostFilter.value = ''; transportFilter.value = ''
  statusClassFilter.value = ''; searchInput.value = ''; debouncedSearch.value = ''
  onlyErrors.value = false; includeUnscoped.value = true; includeBridgeRpc.value = false; offset.value = 0
  const nextQuery = { ...route.query }
  delete nextQuery.workflowId; delete nextQuery.apiHost; delete nextQuery.transport
  void router.replace({ query: nextQuery })
}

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
function toggleHostSlice(host: string): void { apiHostFilter.value = apiHostFilter.value === host ? '' : host; offset.value = 0 }
function toggleTransportSlice(transport: string): void { transportFilter.value = transportFilter.value === transport ? '' : transport; offset.value = 0 }
function onSortHeader(key: string): void {
  const nextKey = key as ServerSortKey
  if (sortKey.value === nextKey) sortDir.value = sortDir.value === 'desc' ? 'asc' : 'desc'
  else { sortKey.value = nextKey; sortDir.value = nextKey === 'apiPath' || nextKey === 'apiHost' ? 'asc' : 'desc' }
  offset.value = 0
  void load()
}

const rows = computed(() => displayData.value?.items ?? [])
const isSampled = computed(() => Boolean(displayData.value?.summary.isSampled))
const hostChartSlices = computed(() => (displayData.value?.facets.hosts ?? []).slice(0, 8).map((h, idx) => ({ key: h.host, label: h.host, value: h.count, color: categoryColor(idx) })))
const transportChartSlices = computed(() => (displayData.value?.facets.transports ?? []).slice(0, 8).map((t, idx) => ({ key: t.transport, label: transportLabelZh(t.transport), value: t.count, color: categoryColor(idx + 2) })))

function wfDisplayName(id: string): string {
  return id === '__unscoped__' ? '独立/未绑定工作流' : workflowLabel(id)
}

function exportCsv(): void {
  if (!canExportCsv.value) return
  exportRowsToCsv(`patmail-network-apis-${new Date().toISOString().slice(0, 10)}.csv`, rows.value, buildNetworkApiCsvColumns(wfDisplayName))
}

async function load(): Promise<void> {
  if (!token.value) return
  const req = begin('network-apis')
  const requestedKey = currentFilterKey.value
  loading.value = true
  error.value = ''
  try {
    const res = await fetchNetworkApis(
      token.value,
      {
        from: filters.value.from || undefined, to: filters.value.to || undefined,
        departmentId: filters.value.departmentId || undefined, workflowId: activeWorkflowFilter.value || undefined,
        extensionVersion: filters.value.extensionVersion || undefined, apiHost: apiHostFilter.value || undefined,
        transport: transportFilter.value || undefined, statusClass: statusClassFilter.value || undefined,
        search: debouncedSearch.value || undefined, onlyErrors: onlyErrors.value,
        includeUnscoped: includeUnscoped.value, includeBridgeRpc: includeBridgeRpc.value,
        sortBy: sortKey.value, sortDir: sortDir.value, limit: pageSize, offset: offset.value,
      },
      req.signal,
    )
    if (req.isCurrent()) {
      data.value = res
      loadedFilterKey.value = requestedKey
      lastSuccessAt.value = new Date().toISOString()
    }
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') return
    if (req.isCurrent()) error.value = err instanceof Error ? err.message : '加载接口观测数据失败'
  } finally {
    if (req.isCurrent()) loading.value = false
  }
}

watch(
  [queryParamsKey, globalVersion, activeWorkflowFilter, apiHostFilter, transportFilter, statusClassFilter, onlyErrors, includeUnscoped, includeBridgeRpc],
  () => { offset.value = 0; void load() },
)
function onPageChange(nextOffset: number): void { offset.value = nextOffset; void load() }
onMounted(() => load())
</script>

<template>
  <div class="page-stack" data-testid="network-apis-page">
    <KpiGrid :columns="5">
      <MetricCard
        :title="isSampled ? '已采集请求数' : '总请求量'"
        :value="displayData?.summary.totalRequests ?? 0"
        :subtext="`发现 ${displayData?.summary.uniqueEndpoints ?? 0} 个接口`"
      />
      <MetricCard
        :title="isSampled ? '样本成功率' : '总体成功率'"
        :value="formatPercent(displayData?.summary.successRate ?? null)"
        :subtext="formatSuccessSubtext(displayData?.summary)"
        :accent-color="(displayData?.summary.failedCount ?? 0) > 0 ? CHART_COLORS.warn : CHART_COLORS.success"
      />
      <MetricCard title="覆盖域名数" :value="displayData?.summary.uniqueHosts ?? 0" :subtext="`关联 ${displayData?.summary.uniqueWorkflows ?? 0} 个工作流`" />
      <MetricCard title="P50 / P95 耗时" :value="formatDuration(displayData?.summary.p50DurationMs ?? null)" :subtext="`P95: ${formatDuration(displayData?.summary.p95DurationMs ?? null)}`" />
      <MetricCard
        :title="`慢请求数 (≥${formatDuration(displayData?.summary.slowThresholdMs ?? 3000)})`"
        :value="displayData?.summary.slowCount ?? 0"
        :subtext="displayData?.dataAsOf ? `最新上报 ${formatDateTimeInTz(displayData.dataAsOf, displayData.reportTimezone)}` : '等待终端上报'"
        :accent-color="(displayData?.summary.slowCount ?? 0) > 0 ? CHART_COLORS.error : CHART_COLORS.slate"
      />
    </KpiGrid>

    <div v-if="hostChartSlices.length || transportChartSlices.length" class="grid-12">
      <section class="card col-span-6">
        <div class="card-head"><div class="card-title-group"><h3 class="card-title">目标域名分布</h3><span class="card-sub">点击扇区或图例可联动筛选目标域名</span></div></div>
        <DistributionChart :slices="hostChartSlices" :center-value="displayData?.summary.uniqueHosts ?? 0" center-label="域名" height="190px" @slice-click="toggleHostSlice" />
      </section>
      <section class="card col-span-6">
        <div class="card-head"><div class="card-title-group"><h3 class="card-title">传输通道分布</h3><span class="card-sub">点击扇区或图例可联动筛选传输通道</span></div></div>
        <DistributionChart :slices="transportChartSlices" :center-value="displayData?.summary.totalRequests ?? 0" center-label="请求" height="190px" @slice-click="toggleTransportSlice" />
      </section>
    </div>

    <section class="card">
      <div v-if="isSampled" class="alert-banner warn" role="status" style="margin-bottom: 10px">
        当前启用采样观测（采样率 {{ Math.round((displayData?.summary.effectiveSampleRate ?? 0) * 100) }}%），错误与慢请求强制采集；上方指标仅反映已采集样本，不可直接等价为全量真实总量。
      </div>
      <div v-if="data?.backfillIncomplete" class="alert-banner warn" role="status" style="margin-bottom: 10px">
        历史索引回填仍在进行中，当前查询已自动切换为兼容过滤模式以确保数据一致。
      </div>
      <div v-if="data?.truncated" class="alert-banner warn" role="status" style="margin-bottom: 10px">
        当前时间范围原始记录超过 {{ data.maxScanRows ?? 20000 }} 条，已基于最新 {{ data.sampledRowCount ?? 20000 }} 条聚合；建议缩短时间范围以查看完整分布。
      </div>
      <div v-if="error && data && !isDataStale" class="alert-banner err" role="alert" style="margin-bottom: 10px; display: flex; justify-content: space-between; align-items: center; gap: 8px">
        <span>刷新失败：{{ error }}（当前展示上次成功结果 {{ lastSuccessAt ? formatDateTimeInTz(lastSuccessAt, data.reportTimezone) : '' }}，导出已暂停）</span>
        <button type="button" class="btn sm" @click="load">重试</button>
      </div>

      <div class="na-toolbar">
        <form class="na-filters" @submit.prevent="submitSearchNow">
          <select v-model="workflowFilter" class="field-select compact" aria-label="工作流筛选" @change="onWorkflowFilterChange">
            <option value="">全部工作流 ({{ workflowFacetOptions.length }})</option>
            <option v-for="w in workflowFacetOptions" :key="w.workflowId" :value="w.workflowId">{{ wfDisplayName(w.workflowId) }} ({{ w.count }})</option>
          </select>
          <select v-model="apiHostFilter" class="field-select compact" aria-label="目标域名筛选">
            <option value="">全部域名 ({{ data?.facets.hosts.length ?? 0 }})</option>
            <option v-for="h in data?.facets.hosts ?? []" :key="h.host" :value="h.host">{{ h.host }} ({{ h.count }})</option>
          </select>
          <select v-model="transportFilter" class="field-select compact" aria-label="传输通道筛选">
            <option value="">全部通道</option>
            <option v-for="t in data?.facets.transports ?? []" :key="t.transport" :value="t.transport">{{ transportLabelZh(t.transport) }} ({{ t.count }})</option>
          </select>
          <select v-model="statusClassFilter" class="field-select compact" aria-label="状态码筛选">
            <option value="">全部状态</option>
            <option value="2xx">2xx 成功</option><option value="3xx">3xx 重定向</option>
            <option value="4xx">4xx 客户端异常</option><option value="5xx">5xx 服务端异常</option>
            <option value="timeout">超时</option><option value="cancelled">已取消</option><option value="error">全部失败</option>
          </select>
          <div class="na-search-wrap">
            <input v-model="searchInput" class="field-input compact" placeholder="搜索路径 / 动作 / 域名…" style="width: 210px" />
            <button v-if="searchInput" type="button" class="na-clear-btn" aria-label="清空搜索" @click="clearSearch">×</button>
          </div>
          <button type="submit" class="btn sm primary">筛选</button>
        </form>
        <div class="na-toggles">
          <label class="na-check"><input v-model="onlyErrors" type="checkbox" /> 仅异常</label>
          <label class="na-check"><input v-model="includeUnscoped" type="checkbox" /> 含未绑定请求</label>
          <label class="na-check"><input v-model="includeBridgeRpc" type="checkbox" /> 含桥接 RPC</label>
          <button type="button" class="btn sm" :disabled="!canExportCsv" @click="exportCsv">导出 CSV</button>
        </div>
      </div>

      <div v-if="activeFilterChips.length || hasActiveLocalFilter" class="na-chips-bar">
        <span v-for="chip in activeFilterChips" :key="chip.key" class="na-chip">
          {{ chip.label }}
          <button type="button" class="na-chip-x" :aria-label="`移除${chip.label}`" @click="chip.remove">×</button>
        </span>
        <button v-if="hasActiveLocalFilter" type="button" class="btn sm ghost" @click="resetLocalFilters">重置全部</button>
      </div>

      <LoadingSkeleton v-if="loading && !data" :rows="6" />
      <ErrorState v-else-if="error && (!data || isDataStale)" :message="error" @retry="load" />
      <div v-else-if="rows.length" :class="{ 'na-refetching': loading && data }">
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <SortableTh label="接口路径 / 动作" sort-key="apiPath" :active-key="sortKey" :active-dir="sortDir" @sort="onSortHeader" />
                <SortableTh label="目标域名" sort-key="apiHost" :active-key="sortKey" :active-dir="sortDir" @sort="onSortHeader" />
                <th>关联工作流</th><th>通道</th>
                <SortableTh label="调用量" sort-key="count" :active-key="sortKey" :active-dir="sortDir" @sort="onSortHeader" />
                <SortableTh label="失败" sort-key="errors" :active-key="sortKey" :active-dir="sortDir" @sort="onSortHeader" />
                <SortableTh label="成功率" sort-key="successRate" :active-key="sortKey" :active-dir="sortDir" @sort="onSortHeader" />
                <SortableTh label="P95 耗时" sort-key="p95" :active-key="sortKey" :active-dir="sortDir" @sort="onSortHeader" />
                <th>状态码分布</th><th>操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="item in rows" :key="item.endpointKey" class="row-clickable" @click="selected = item">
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
                    <span v-for="wf in item.workflows.slice(0, 2)" :key="wf.workflowId" class="badge neutral mini">{{ wfDisplayName(wf.workflowId) }}</span>
                    <span v-if="item.workflows.length > 2" class="muted mini">+{{ item.workflows.length - 2 }}</span>
                  </div>
                </td>
                <td><span class="badge neutral mini" :title="item.transport">{{ transportLabelZh(item.transport) }}</span></td>
                <td class="tabular align-right">{{ item.totalCount }}</td>
                <td class="tabular align-right" :class="item.failedCount > 0 ? 'text-error' : 'muted'">{{ item.failedCount }}</td>
                <td class="tabular align-right">{{ formatPercent(item.successRate) }}</td>
                <td class="tabular align-right mono">{{ formatDuration(item.p95DurationMs) }}</td>
                <td>
                  <div class="na-codes">
                    <span v-for="(cnt, code) in item.statusCodes" :key="code" class="badge mini mono" :class="statusCodeClass(String(code))">{{ code }}: {{ cnt }}</span>
                  </div>
                </td>
                <td>
                  <button v-if="item.sampleRun" type="button" class="btn sm ghost" @click.stop="goToTrace(item.sampleRun.installationId, item.sampleRun.runId)">链路 →</button>
                  <span v-else class="muted">—</span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <Pagination :total="data?.total ?? rows.length" :limit="pageSize" :offset="offset" @change="onPageChange" />
      </div>
      <EmptyState
        v-else-if="data?.truncated"
        :title="`最近 ${data.maxScanRows ?? 20000} 条样本内未命中`"
        description="当前时间范围记录已超过扫描上限，请缩短时间范围或调整筛选条件后重试。"
      />
      <EmptyState v-else title="当前条件下暂无已采集的网络接口" description="新增工作流调用任意 HTTP / XHR / 页内注入 / LLM 接口后将自动出现在此列表，无需配置接口清单。" />
    </section>

    <NetworkApiDetailDrawer
      :endpoint="selected"
      :wf-display-name="wfDisplayName"
      @close="selected = null"
      @jump-workflow="wfId => router.push(`/workflows/${encodeURIComponent(wfId)}`)"
      @jump-trace="(instId, rId) => goToTrace(instId, rId)"
    />
  </div>
</template>

<style scoped>
.page-stack { display: flex; flex-direction: column; gap: var(--space-4); }
.na-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-bottom: 10px; }
.na-filters { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.na-toggles { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.na-check { display: inline-flex; align-items: center; gap: 5px; font-size: 12px; color: var(--text-secondary); cursor: pointer; }
.na-search-wrap { position: relative; display: inline-flex; align-items: center; }
.na-search-wrap .field-input { padding-right: 24px; }
.na-clear-btn { position: absolute; right: 6px; border: 0; background: transparent; color: var(--text-muted); cursor: pointer; font-size: 14px; line-height: 1; padding: 2px; }
.na-chips-bar { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-bottom: 10px; }
.na-chip { display: inline-flex; align-items: center; gap: 4px; padding: 2px 8px; border-radius: 999px; font-size: 12px; background: var(--bg-subtle, #f1f5f9); color: var(--text-primary); border: 1px solid var(--border-subtle, #e2e8f0); }
.na-chip-x { border: 0; background: transparent; color: var(--text-muted); cursor: pointer; font-size: 13px; line-height: 1; padding: 0 2px; }
.na-refetching { opacity: 0.6; transition: opacity 0.18s ease; pointer-events: none; }
.na-endpoint-cell { max-width: 340px; }
.na-ep-line { display: flex; align-items: center; gap: 6px; min-width: 0; }
.na-path { font-size: 12px; font-weight: 500; }
.na-action { font-size: 11px; margin-top: 2px; padding-left: 2px; }
.na-wf-chips, .na-codes { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
.badge.mini { padding: 1px 5px; font-size: 10px; line-height: 1.45; }
.align-right { text-align: right; }
</style>

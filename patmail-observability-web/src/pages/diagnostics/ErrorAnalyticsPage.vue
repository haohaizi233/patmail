<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useDashboardFilters } from '../../composables/useDashboardFilters'
import { useDrilldown } from '../../composables/useDrilldown'
import { usePermissions } from '../../composables/usePermissions'
import { useRefreshBus } from '../../composables/useRefreshBus'
import { useRequestCancellation } from '../../composables/useRequestCancellation'
import { useSession } from '../../composables/useSession'
import { useTableSort } from '../../composables/useTableSort'
import { useToast } from '../../composables/useToast'
import type { ErrorAnalyticsResponse } from '../../models/analytics'
import { workflowLabel, type ErrorItem } from '../../services/api'
import { fetchErrorAnalytics, fetchErrors, updateErrorStatus } from '../../services/diagnostics-api'
import { CHART_COLORS } from '../../utils/chart-format'
import { errorStatusLabel } from '../../utils/domain-labels'
import { formatDateTimeInTz } from '../../utils/duration-format'
import StackedBarChart from '../../components/charts/StackedBarChart.vue'
import TimeSeriesChart from '../../components/charts/TimeSeriesChart.vue'
import CopyButton from '../../components/common/CopyButton.vue'
import DetailDrawer from '../../components/common/DetailDrawer.vue'
import EmptyState from '../../components/common/EmptyState.vue'
import ErrorState from '../../components/common/ErrorState.vue'
import RefreshingBar from '../../components/common/RefreshingBar.vue'
import SortableTh from '../../components/common/SortableTh.vue'
import StatusBadge from '../../components/common/StatusBadge.vue'
import KpiGrid from '../../components/dashboard/KpiGrid.vue'
import MetricCard from '../../components/dashboard/MetricCard.vue'

const { token } = useSession()
const { canWriteErrors } = usePermissions()
const { filters, queryParamsKey, reportTimezone } = useDashboardFilters()
const { goToTrace } = useDrilldown()
const { begin } = useRequestCancellation()
const { globalVersion } = useRefreshBus()
const toast = useToast()

const analytics = ref<ErrorAnalyticsResponse | null>(null)
const items = ref<ErrorItem[]>([])
const loading = ref(false)
const error = ref('')
const statusFilter = ref('')
const searchText = ref('')
const selectedErr = ref<ErrorItem | null>(null)

const filteredItems = computed(() => {
  const q = searchText.value.trim().toLowerCase()
  if (!q) return items.value
  return items.value.filter(i =>
    i.error_code.toLowerCase().includes(q) ||
    i.error_category.toLowerCase().includes(q) ||
    i.component_id.toLowerCase().includes(q) ||
    workflowLabel(i.workflow_id).toLowerCase().includes(q),
  )
})

const { sortKey, sortDir, toggleSort, sortedItems } = useTableSort(filteredItems, {
  count: e => e.eventCount ?? e.occurrence_count,
  lastSeen: e => e.last_seen_at,
})

async function load(): Promise<void> {
  if (!token.value) return
  const req = begin('errors')
  loading.value = true
  error.value = ''
  try {
    const [an, list] = await Promise.all([
      fetchErrorAnalytics(token.value, {
        from: filters.value.from || undefined,
        to: filters.value.to || undefined,
        workflowId: filters.value.workflowId || undefined,
        extensionVersion: filters.value.extensionVersion || undefined,
      }, req.signal),
      fetchErrors(token.value, statusFilter.value || undefined, req.signal),
    ])
    if (!req.isCurrent()) return
    analytics.value = an && an.summary ? an : null
    items.value = Array.isArray(list?.items) ? list.items : []
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') return
    if (req.isCurrent()) error.value = err instanceof Error ? err.message : '加载错误分析失败'
  } finally {
    if (req.isCurrent()) loading.value = false
  }
}

async function changeStatus(fp: string, status: 'open' | 'investigating' | 'resolved' | 'ignored'): Promise<void> {
  if (!token.value) return
  try {
    await updateErrorStatus(token.value, fp, status)
    toast.success(`已更新为：${errorStatusLabel(status)}`)
    if (selectedErr.value?.fingerprint === fp) {
      selectedErr.value = { ...selectedErr.value, status }
    }
    await load()
  } catch (err) {
    error.value = err instanceof Error ? err.message : '更新错误状态失败'
  }
}

watch([queryParamsKey, statusFilter, globalVersion], () => load())
onMounted(() => load())

const sum = computed(() => analytics.value?.summary ?? null)
</script>

<template>
  <div class="page-stack">
    <RefreshingBar :active="loading && Boolean(analytics)" />
    <ErrorState v-if="error && !analytics" :message="error" @retry="load" />

    <KpiGrid :columns="6">
      <MetricCard title="未解决指纹" :value="sum?.openFingerprints ?? '—'" :accent-color="CHART_COLORS.error" :loading="loading && !analytics" />
      <MetricCard title="新增指纹" :value="sum?.newFingerprints ?? '—'" :accent-color="CHART_COLORS.warn" :loading="loading && !analytics" />
      <MetricCard title="错误事件总数" :value="sum?.totalErrorEvents ?? '—'" :loading="loading && !analytics" />
      <MetricCard title="受影响运行" :value="sum?.affectedRuns ?? '—'" :loading="loading && !analytics" />
      <MetricCard title="受影响终端" :value="sum?.affectedTerminals ?? '—'" :loading="loading && !analytics" />
      <MetricCard title="已解决指纹" :value="sum?.resolvedFingerprints ?? '—'" :accent-color="CHART_COLORS.success" :loading="loading && !analytics" />
    </KpiGrid>

    <div class="grid-12">
      <section class="card col-span-7">
        <div class="card-head"><h3 class="card-title">错误发生趋势</h3></div>
        <TimeSeriesChart
          v-if="analytics?.trend?.length"
          :labels="analytics.trend.map(t => t.label)"
          :series="[{ name: '错误事件', data: analytics.trend.map(t => t.errorEvents), color: CHART_COLORS.error, type: 'bar' }]"
          height="220px"
        />
        <EmptyState v-else title="当前周期无错误趋势记录" />
      </section>

      <section class="card col-span-5">
        <div class="card-head"><h3 class="card-title">错误类别分布</h3></div>
        <StackedBarChart
          v-if="analytics?.byCategory?.length"
          :labels="analytics.byCategory.slice(0, 8).map(c => c.category)"
          :series="[{ name: '发生次数', data: analytics.byCategory.slice(0, 8).map(c => c.count), color: CHART_COLORS.warn }]"
          horizontal
          height="220px"
        />
        <EmptyState v-else title="暂无类别分布数据" />
      </section>
    </div>

    <section class="card">
      <div class="card-head">
        <div class="card-title-group">
          <h3 class="card-title">
            错误指纹列表
            <span class="badge neutral">{{ items.length }}</span>
          </h3>
          <span class="card-sub">严格按精确错误指纹关联样本运行，禁止仅按 errorCode 模糊匹配</span>
        </div>
        <div class="card-actions">
          <input v-model="searchText" class="field-input compact" placeholder="搜索错误码 / 类别 / 组件" style="width: 210px" />
          <select v-model="statusFilter" class="field-select compact" aria-label="状态筛选">
            <option value="">全部状态</option>
            <option value="open">未解决</option>
            <option value="investigating">排查中</option>
            <option value="resolved">已解决</option>
            <option value="ignored">已忽略</option>
          </select>
        </div>
      </div>

      <div v-if="sortedItems.length" class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>错误码 / 类别</th>
              <th>工作流</th>
              <th>组件</th>
              <SortableTh label="次数" sort-key="count" :active-key="sortKey" :active-dir="sortDir" @sort="k => toggleSort(k as any)" />
              <th>样本运行（精确指纹）</th>
              <SortableTh label="最近发生" sort-key="lastSeen" :active-key="sortKey" :active-dir="sortDir" @sort="k => toggleSort(k as any)" />
              <th>版本</th>
              <th>状态</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="errItem in sortedItems"
              :key="errItem.fingerprint"
              :data-testid="`error-row-${errItem.component_id}`"
            >
              <td>
                <div class="wf-cell">
                  <strong class="mono">{{ errItem.error_code }}</strong>
                  <small>{{ errItem.error_category }}</small>
                </div>
              </td>
              <td>{{ workflowLabel(errItem.workflow_id) }}</td>
              <td class="mono">{{ errItem.component_id }}</td>
              <td class="tabular"><strong>{{ errItem.eventCount ?? errItem.occurrence_count }}</strong></td>
              <td>
                <div v-if="errItem.sampleRuns?.length" class="unit-badges">
                  <button
                    v-for="sr in errItem.sampleRuns.slice(0, 3)"
                    :key="`${sr.installationId}:${sr.runId}`"
                    type="button"
                    class="btn sm ghost mono"
                    @click="goToTrace(sr.installationId, sr.runId)"
                  >
                    {{ sr.runId }}
                  </button>
                </div>
                <span v-else class="muted">无关联运行</span>
              </td>
              <td class="mono nowrap">{{ formatDateTimeInTz(errItem.last_seen_at, reportTimezone) }}</td>
              <td class="mono">{{ errItem.primary_version || '—' }}</td>
              <td><StatusBadge :status="errItem.status" :label="errorStatusLabel(errItem.status)" /></td>
              <td class="nowrap">
                <button type="button" class="btn sm ghost" @click="selectedErr = errItem">详情</button>
                <button v-if="canWriteErrors && errItem.status !== 'resolved'" type="button" class="btn sm ghost" @click="changeStatus(errItem.fingerprint, 'resolved')">解决</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <EmptyState v-else title="当前无错误指纹记录" />
    </section>

    <DetailDrawer
      :open="Boolean(selectedErr)"
      :title="selectedErr?.error_code || '错误详情'"
      :subtitle="selectedErr?.fingerprint"
      @close="selectedErr = null"
    >
      <div v-if="selectedErr" class="drawer-kv">
        <p style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap;">
          <span class="muted">错误指纹：</span>
          <code class="break-all">{{ selectedErr.fingerprint }}</code>
          <CopyButton :value="selectedErr.fingerprint" />
        </p>
        <p><span class="muted">所属工作流：</span>{{ workflowLabel(selectedErr.workflow_id) }} ({{ selectedErr.workflow_id }})</p>
        <p><span class="muted">组件：</span><code>{{ selectedErr.component_id }}</code></p>
        <p><span class="muted">首次发生：</span>{{ formatDateTimeInTz(selectedErr.first_seen_at, reportTimezone) }}</p>
        <p><span class="muted">最近发生：</span>{{ formatDateTimeInTz(selectedErr.last_seen_at, reportTimezone) }}</p>
        <p><span class="muted">归因依据：</span><code>{{ selectedErr.attributionEvidence || 'exact_fingerprint' }}</code></p>
        <div v-if="canWriteErrors" class="lifecycle-btns">
          <button type="button" class="btn sm" @click="changeStatus(selectedErr.fingerprint, 'investigating')">标记排查中</button>
          <button type="button" class="btn sm primary" @click="changeStatus(selectedErr.fingerprint, 'resolved')">标记已解决</button>
          <button type="button" class="btn sm" @click="changeStatus(selectedErr.fingerprint, 'ignored')">忽略</button>
          <button type="button" class="btn sm ghost" @click="changeStatus(selectedErr.fingerprint, 'open')">重新打开</button>
        </div>
      </div>
    </DetailDrawer>
  </div>
</template>

<style scoped>
.page-stack { display: flex; flex-direction: column; gap: var(--space-4); }
.drawer-kv { display: flex; flex-direction: column; gap: 10px; font-size: 13px; }
.drawer-kv p { margin: 0; }
.lifecycle-btns { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 8px; }
</style>

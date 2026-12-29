<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useDashboardFilters } from '../../composables/useDashboardFilters'
import { useDrilldown } from '../../composables/useDrilldown'
import { useRefreshBus } from '../../composables/useRefreshBus'
import { useRequestCancellation } from '../../composables/useRequestCancellation'
import { useSession } from '../../composables/useSession'
import { useTableSort } from '../../composables/useTableSort'
import type { DepartmentAnalyticsResponse } from '../../models/analytics'
import { fetchDepartmentAnalytics } from '../../services/analytics-api'
import { CHART_COLORS } from '../../utils/chart-format'
import { exportRowsToCsv } from '../../utils/csv-export'
import { formatGroupIdentityLabel } from '../../utils/metric-semantics'
import { formatPercent } from '../../utils/number-format'
import StackedBarChart from '../../components/charts/StackedBarChart.vue'
import EmptyState from '../../components/common/EmptyState.vue'
import ErrorState from '../../components/common/ErrorState.vue'
import LoadingSkeleton from '../../components/common/LoadingSkeleton.vue'
import RefreshingBar from '../../components/common/RefreshingBar.vue'
import SortableTh from '../../components/common/SortableTh.vue'
import StatusBadge from '../../components/common/StatusBadge.vue'
import KpiGrid from '../../components/dashboard/KpiGrid.vue'
import MetricCard from '../../components/dashboard/MetricCard.vue'

const { token } = useSession()
const { filters, queryParamsKey } = useDashboardFilters()
const { goTo } = useDrilldown()
const { begin } = useRequestCancellation()
const { globalVersion } = useRefreshBus()

const data = ref<DepartmentAnalyticsResponse | null>(null)
const loading = ref(false)
const error = ref('')

async function load(): Promise<void> {
  if (!token.value) return
  const req = begin('departments')
  loading.value = true
  error.value = ''
  try {
    const res = await fetchDepartmentAnalytics(token.value, {
      from: filters.value.from || undefined,
      to: filters.value.to || undefined,
      workflowId: filters.value.workflowId || undefined,
      extensionVersion: filters.value.extensionVersion || undefined,
    }, req.signal)
    if (req.isCurrent()) data.value = res
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') return
    if (req.isCurrent()) error.value = err instanceof Error ? err.message : '加载部门分析失败'
  } finally {
    if (req.isCurrent()) loading.value = false
  }
}

watch([queryParamsKey, globalVersion], () => load())
onMounted(() => load())

const sum = computed(() => data.value?.summary ?? null)
const deptItems = computed(() => data.value?.items ?? [])
const { sortKey, sortDir, toggleSort, sortedItems } = useTableSort(deptItems, {
  enrolled: d => d.enrolledTerminals,
  active: d => d.activeTerminals,
  workflows: d => d.workflowCount,
  runs: d => d.runCount,
  completedRate: d => d.completedRate,
})

function onExportCsv(): void {
  exportRowsToCsv('patmail-departments', sortedItems.value, [
    { label: '部门', value: d => d.displayName },
    { label: '已接入终端', value: d => d.enrolledTerminals },
    { label: '活跃终端', value: d => d.activeTerminals },
    { label: '活跃账号', value: d => d.activeAccounts ?? 0 },
    { label: '覆盖工作流', value: d => d.workflowCount },
    { label: '有效执行', value: d => d.runCount },
    { label: '完整完成率', value: d => formatPercent(d.completedRate) },
  ])
}
</script>

<template>
  <div class="page-stack">
    <RefreshingBar :active="loading && Boolean(data)" />
    <ErrorState v-if="error && !data" :message="error" @retry="load" />

    <KpiGrid :columns="5">
      <MetricCard title="已识别部门" :value="sum?.identifiedDepartments ?? '—'" :loading="loading && !data" />
      <MetricCard title="活跃部门" :value="sum?.activeDepartments ?? '—'" :accent-color="CHART_COLORS.blue" :loading="loading && !data" />
      <MetricCard title="已分配部门比例" :value="formatPercent(sum?.assignedTerminalRatio)" :accent-color="CHART_COLORS.success" :loading="loading && !data" />
      <MetricCard title="未分配终端" :value="sum?.unassignedTerminals ?? '—'" clickable @click="goTo('/installations')" :loading="loading && !data" />
      <MetricCard
        title="身份覆盖模式"
        :value="sum?.userIdentityCoverage === 'account_identity' ? '账号口径' : sum?.userIdentityCoverage === 'pseudonymous_user' ? '全员可识别' : sum?.userIdentityCoverage === 'mixed' ? '混合身份' : '仅终端'"
        :loading="loading && !data"
      />
    </KpiGrid>

    <div class="grid-12">
      <section class="card col-span-6">
        <div class="card-head">
          <div class="card-title-group">
            <h3 class="card-title">部门自动化执行次数</h3>
            <span class="card-sub">仅部门级聚合，不含员工个人排行</span>
          </div>
        </div>
        <StackedBarChart
          v-if="data && data.items.length"
          :labels="data.items.map(i => i.displayName)"
          :series="[{ name: '有效执行', data: data.items.map(i => i.runCount), color: CHART_COLORS.blue }]"
          height="240px"
        />
        <EmptyState v-else title="暂无部门执行记录" />
      </section>

      <section class="card col-span-6">
        <div class="card-head">
          <div class="card-title-group">
            <h3 class="card-title">部门工作流覆盖度</h3>
            <span class="card-sub">各部门产生有效执行的工作流数量</span>
          </div>
        </div>
        <StackedBarChart
          v-if="data && data.items.length"
          :labels="data.items.map(i => i.displayName)"
          :series="[{ name: '覆盖工作流', data: data.items.map(i => i.workflowCount), color: CHART_COLORS.cyan }]"
          height="240px"
        />
        <EmptyState v-else title="暂无部门覆盖记录" />
      </section>
    </div>

    <section class="card">
      <div class="card-head">
        <h3 class="card-title">部门汇总明细</h3>
        <div class="card-actions">
          <span class="badge neutral">不含个人效率排行</span>
          <button v-if="sortedItems.length" type="button" class="btn sm ghost" @click="onExportCsv">导出 CSV</button>
        </div>
      </div>
      <LoadingSkeleton v-if="loading && !data" :rows="4" />
      <div v-else-if="sortedItems.length" class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>部门</th>
              <SortableTh label="已接入终端" sort-key="enrolled" :active-key="sortKey" :active-dir="sortDir" @sort="k => toggleSort(k as any)" />
              <SortableTh label="活跃终端" sort-key="active" :active-key="sortKey" :active-dir="sortDir" @sort="k => toggleSort(k as any)" />
              <th>活跃账号</th>
              <th>活跃用户</th>
              <SortableTh label="覆盖工作流" sort-key="workflows" :active-key="sortKey" :active-dir="sortDir" @sort="k => toggleSort(k as any)" />
              <SortableTh label="有效执行" sort-key="runs" :active-key="sortKey" :active-dir="sortDir" @sort="k => toggleSort(k as any)" />
              <SortableTh label="完整完成率" sort-key="completedRate" :active-key="sortKey" :active-dir="sortDir" @sort="k => toggleSort(k as any)" />
              <th>分单位产量</th>
              <th>完整性</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="dm in sortedItems" :key="dm.departmentId">
              <td><strong>{{ dm.displayName }}</strong></td>
              <td class="tabular">{{ dm.enrolledTerminals }}</td>
              <td class="tabular">{{ dm.activeTerminals }}</td>
              <td class="tabular">{{ dm.activeAccounts ?? 0 }}</td>
              <td class="tabular">{{ dm.runCount > 0 ? formatGroupIdentityLabel(dm.groupIdentityMode, dm.groupIdentityMode === 'account_identity' ? (dm.activeAccounts ?? 0) : dm.activeUsers) : '—' }}</td>
              <td class="tabular">{{ dm.workflowCount }}</td>
              <td class="tabular"><strong>{{ dm.runCount }}</strong></td>
              <td class="tabular">{{ formatPercent(dm.completedRate) }}</td>
              <td>
                <div v-if="dm.volumeByUnit.length" class="unit-badges">
                  <span v-for="u in dm.volumeByUnit" :key="`${u.workflowId}:${u.businessUnit}:${u.metricId}`" class="badge ok">
                    {{ u.businessUnit }}: {{ u.verified }}
                  </span>
                </div>
                <span v-else class="muted">—</span>
              </td>
              <td><StatusBadge :status="dm.dataCompleteness === 'complete' ? 'complete' : 'unknown'" /></td>
            </tr>
          </tbody>
        </table>
      </div>
      <EmptyState v-else title="暂无部门聚合数据" />
    </section>
  </div>
</template>

<style scoped>
.page-stack { display: flex; flex-direction: column; gap: var(--space-4); }
</style>

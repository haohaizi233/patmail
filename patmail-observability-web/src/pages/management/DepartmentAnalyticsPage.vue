<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useDashboardFilters } from '../../composables/useDashboardFilters'
import { useDrilldown } from '../../composables/useDrilldown'
import { useSession } from '../../composables/useSession'
import type { DepartmentAnalyticsResponse } from '../../models/analytics'
import { fetchDepartmentAnalytics } from '../../services/analytics-api'
import { CHART_COLORS } from '../../utils/chart-format'
import { formatGroupIdentityLabel } from '../../utils/metric-semantics'
import { formatPercent } from '../../utils/number-format'
import StackedBarChart from '../../components/charts/StackedBarChart.vue'
import EmptyState from '../../components/common/EmptyState.vue'
import ErrorState from '../../components/common/ErrorState.vue'
import LoadingSkeleton from '../../components/common/LoadingSkeleton.vue'
import StatusBadge from '../../components/common/StatusBadge.vue'
import KpiGrid from '../../components/dashboard/KpiGrid.vue'
import MetricCard from '../../components/dashboard/MetricCard.vue'

const { token } = useSession()
const { filters, queryParamsKey } = useDashboardFilters()
const { goTo } = useDrilldown()

const data = ref<DepartmentAnalyticsResponse | null>(null)
const loading = ref(false)
const error = ref('')

async function load(): Promise<void> {
  if (!token.value) return
  loading.value = true
  error.value = ''
  try {
    data.value = await fetchDepartmentAnalytics(token.value, {
      from: filters.value.from || undefined,
      to: filters.value.to || undefined,
      workflowId: filters.value.workflowId || undefined,
      extensionVersion: filters.value.extensionVersion || undefined,
    })
  } catch (err) {
    error.value = err instanceof Error ? err.message : '加载部门分析失败'
  } finally {
    loading.value = false
  }
}

watch(queryParamsKey, () => load())
onMounted(() => load())

const sum = computed(() => data.value?.summary ?? null)
</script>

<template>
  <div class="page-stack">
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
        <span class="badge neutral">不含个人效率排行</span>
      </div>
      <LoadingSkeleton v-if="loading && !data" :rows="4" />
      <div v-else-if="data && data.items.length" class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>部门</th>
              <th>已接入终端</th>
              <th>活跃终端</th>
              <th>活跃账号</th>
              <th>活跃用户</th>
              <th>覆盖工作流</th>
              <th>有效执行</th>
              <th>完整完成率</th>
              <th>分单位产量</th>
              <th>完整性</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="dm in data.items" :key="dm.departmentId">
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

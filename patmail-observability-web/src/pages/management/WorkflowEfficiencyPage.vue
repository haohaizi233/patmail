<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useDashboardFilters } from '../../composables/useDashboardFilters'
import { useDrilldown } from '../../composables/useDrilldown'
import { useRequestCancellation } from '../../composables/useRequestCancellation'
import { useSession } from '../../composables/useSession'
import type { WorkflowRankingItem, WorkflowRankingResponse } from '../../models/analytics'
import { apiGet } from '../../services/api'
import { fetchWorkflowRanking } from '../../services/analytics-api'
import { categoryColor, CHART_COLORS } from '../../utils/chart-format'
import { formatDuration } from '../../utils/duration-format'
import { formatGroupIdentityLabel } from '../../utils/metric-semantics'
import { formatPercent } from '../../utils/number-format'
import BaseChart from '../../components/charts/BaseChart.vue'
import EmptyState from '../../components/common/EmptyState.vue'
import ErrorState from '../../components/common/ErrorState.vue'
import LoadingSkeleton from '../../components/common/LoadingSkeleton.vue'
import StatusBadge from '../../components/common/StatusBadge.vue'
import KpiGrid from '../../components/dashboard/KpiGrid.vue'
import MetricCard from '../../components/dashboard/MetricCard.vue'
import MetricTrend from '../../components/dashboard/MetricTrend.vue'

const { token } = useSession()
const { filters, queryParamsKey } = useDashboardFilters()
const { goToWorkflowDetail } = useDrilldown()
const { begin } = useRequestCancellation()

const data = ref<WorkflowRankingResponse | null>(null)
const loading = ref(false)
const error = ref('')

const searchText = ref('')
const categoryFilter = ref('')
const statusFilter = ref('')
const sortBy = ref<'runCount' | 'completedRate' | 'failedCount' | 'p95DurationMs'>('runCount')
const matrixY = ref<'completedRate' | 'failedRate'>('completedRate')

async function load(): Promise<void> {
  if (!token.value) return
  const req = begin('wf-eff')
  loading.value = true
  error.value = ''
  try {
    const f = filters.value
    const res = await fetchWorkflowRanking(
      token.value,
      {
        from: f.from || undefined,
        to: f.to || undefined,
        departmentId: f.departmentId || undefined,
        extensionVersion: f.extensionVersion || undefined,
        comparison: f.comparison,
        includeUnused: true,
      },
      req.signal,
    )
    if (!req.isCurrent()) return
    const items = Array.isArray(res?.items) ? res.items : []
    // CR-03: Legitimate empty ranking response from Phase 12.1 API must stay empty (never fall back to legacy /metrics/workflows).
    if (res && Array.isArray(res.items) && (res.summary !== undefined || res.organizationId !== undefined || (items.length > 0 && 'displayName' in items[0]))) {
      data.value = res
      return
    }
    const wfLegacy = await apiGet<{ items: Array<{ workflowId: string; categoryId: string; runCount: number; activeUsers: number; confirmedSuccessRate: number | null; avgDurationMs: number; p50DurationMs: number; p95DurationMs: number; errorCount: number }> }>('/api/v1/metrics/workflows', token.value, req.signal)
    if (!req.isCurrent()) return
    data.value = {
      organizationId: '',
      reportTimezone: 'Asia/Shanghai',
      generatedAt: new Date().toISOString(),
      dataAsOf: null,
      summary: { catalogCount: wfLegacy.items.length, activeCount: wfLegacy.items.filter(w => w.runCount > 0).length, measuredCount: 0, baselinedCount: 0, anomalousCount: 0, pendingConfigCount: 0 },
      items: (wfLegacy.items ?? []).map(w => ({
        workflowId: w.workflowId,
        displayName: w.workflowId,
        categoryId: w.categoryId,
        status: w.runCount > 0 ? 'active_used' : 'registered_unused',
        runCount: w.runCount,
        activeTerminals: 0,
        activeUsers: w.activeUsers,
        groupIdentityMode: w.activeUsers > 0 ? 'pseudonymous_user' : 'terminal_only',
        completedCount: 0,
        partialCount: 0,
        failedCount: 0,
        otherCount: w.runCount,
        completedRate: w.confirmedSuccessRate,
        partialRate: null,
        failedRate: null,
        avgDurationMs: w.avgDurationMs,
        p50DurationMs: w.p50DurationMs,
        p95DurationMs: w.p95DurationMs,
        errorAffectedRuns: w.errorCount,
        errorCount: w.errorCount,
        operationCount: 0,
        volumeByUnit: [],
        hasMeasurementConfig: false,
        hasApprovedBaseline: false,
        baselineWorkloadHours: null,
        estimatedSavedHours: null,
        comparisonDelta: null,
        sufficientSample: w.runCount >= 10,
      })),
    }
  } catch (err) {
    if (!req.isCurrent()) return
    error.value = err instanceof Error ? err.message : '加载工作流效能失败'
  } finally {
    if (req.isCurrent()) loading.value = false
  }
}

watch(queryParamsKey, () => load())
onMounted(() => load())

const categories = computed(() =>
  Array.from(new Set((data.value?.items ?? []).map(i => i.categoryId))).sort(),
)

const filteredItems = computed<WorkflowRankingItem[]>(() => {
  const q = searchText.value.trim().toLowerCase()
  const list = (data.value?.items ?? []).filter(item => {
    if (categoryFilter.value && item.categoryId !== categoryFilter.value) return false
    if (statusFilter.value && item.status !== statusFilter.value) return false
    if (q && !item.displayName.toLowerCase().includes(q) && !item.workflowId.toLowerCase().includes(q)) return false
    return true
  })
  return [...list].sort((a, b) => {
    const va = Number(a[sortBy.value] ?? -1)
    const vb = Number(b[sortBy.value] ?? -1)
    return vb - va
  })
})

const scatterOption = computed(() => {
  const active = (data.value?.items ?? []).filter(i => i.runCount > 0)
  if (!active.length) return null
  const cats = Array.from(new Set(active.map(i => i.categoryId)))
  return {
    tooltip: {
      backgroundColor: '#172033',
      borderWidth: 0,
      textStyle: { color: '#F8FAFC', fontSize: 12 },
      formatter: (p: unknown) => {
        const d = (p as { data?: { meta?: WorkflowRankingItem } }).data?.meta
        if (!d) return ''
        return `<b>${d.displayName}</b><br/>执行：${d.runCount} 次 · 终端：${d.activeTerminals} 台<br/>完整完成率：${formatPercent(d.completedRate)} · 失败率：${formatPercent(d.failedRate)}${d.sufficientSample ? '' : '<br/><span style="color:#FBBF24">样本不足（<10 次）</span>'}`
      },
    },
    grid: { left: 48, right: 24, top: 28, bottom: 38 },
    xAxis: {
      type: 'value',
      name: '有效执行次数',
      nameLocation: 'middle',
      nameGap: 24,
      splitLine: { lineStyle: { color: CHART_COLORS.gridLine, type: 'dashed' } },
    },
    yAxis: {
      type: 'value',
      name: matrixY.value === 'completedRate' ? '完整完成率 (%)' : '失败率 (%)',
      min: 0,
      max: 100,
      splitLine: { lineStyle: { color: CHART_COLORS.gridLine, type: 'dashed' } },
    },
    series: [
      {
        type: 'scatter',
        symbolSize: (val: number[]) => Math.max(12, Math.min(44, 10 + (val[2] ?? 1) * 5)),
        data: active.map(i => ({
          value: [
            i.runCount,
            Math.round(((matrixY.value === 'completedRate' ? i.completedRate : i.failedRate) ?? 0) * 1000) / 10,
            i.activeTerminals,
          ],
          meta: i,
          symbol: i.sufficientSample ? 'circle' : 'diamond',
          itemStyle: {
            color: categoryColor(cats.indexOf(i.categoryId)),
            opacity: i.sufficientSample ? 0.85 : 0.5,
            borderColor: '#FFFFFF',
            borderWidth: 1.5,
          },
        })),
      },
    ],
  }
})

function onScatterClick(params: unknown): void {
  const meta = (params as { data?: { meta?: WorkflowRankingItem } }).data?.meta
  if (meta) goToWorkflowDetail(meta.workflowId)
}

function statusLabel(st: string): string {
  const map: Record<string, string> = {
    active_used: '本周期活跃',
    registered_unused: '已注册未使用',
    no_business_measurement: '无业务计量',
    zero_output: '零业务产出',
    archived: '已归档',
    catalog_unknown: '目录未知',
  }
  return map[st] ?? st
}
</script>

<template>
  <div class="page-stack">
    <ErrorState v-if="error && !data" :message="error" @retry="load" />

    <KpiGrid :columns="6">
      <MetricCard title="目录工作流数" :value="data?.summary.catalogCount ?? '—'" :loading="loading && !data" />
      <MetricCard title="本周期活跃" :value="data?.summary.activeCount ?? '—'" :accent-color="CHART_COLORS.blue" :loading="loading && !data" />
      <MetricCard title="已具备业务计量" :value="data?.summary.measuredCount ?? '—'" :accent-color="CHART_COLORS.cyan" :loading="loading && !data" />
      <MetricCard title="已配置人工基线" :value="data?.summary.baselinedCount ?? '—'" :accent-color="CHART_COLORS.success" :loading="loading && !data" />
      <MetricCard title="存在异常波动" :value="data?.summary.anomalousCount ?? '—'" :accent-color="CHART_COLORS.error" :loading="loading && !data" />
      <MetricCard title="待完善计量配置" :value="data?.summary.pendingConfigCount ?? '—'" :accent-color="CHART_COLORS.warn" :loading="loading && !data" />
    </KpiGrid>

    <section class="card">
      <div class="card-head">
        <div class="card-title-group">
          <h3 class="card-title">工作流使用规模与质量矩阵</h3>
          <span class="card-sub">气泡大小代表活跃终端数；菱形代表样本不足（&lt;10 次），点击气泡进入工作流详情</span>
        </div>
        <div class="segmented">
          <button type="button" class="seg-btn" :class="{ active: matrixY === 'completedRate' }" @click="matrixY = 'completedRate'">完整完成率</button>
          <button type="button" class="seg-btn" :class="{ active: matrixY === 'failedRate' }" @click="matrixY = 'failedRate'">失败率</button>
        </div>
      </div>
      <BaseChart
        v-if="scatterOption"
        :option="scatterOption"
        height="270px"
        aria-label="工作流使用规模与运行质量散点图"
        @chart-click="onScatterClick"
      />
      <EmptyState v-else title="暂无活跃工作流数据" description="当前统计周期内暂无有效执行可绘制质量矩阵。" />
    </section>

    <section class="card">
      <div class="card-head">
        <div class="card-title-group">
          <h3 class="card-title">
            全量工作流目录
            <span class="badge neutral">{{ filteredItems.length }}</span>
          </h3>
          <span class="card-sub">保留未使用的已注册工作流，点击任意行进入统一详情视图</span>
        </div>
      </div>
      <div class="filter-bar">
        <input v-model="searchText" class="field-input compact" placeholder="搜索中文名称或 ID" style="width: 220px" />
        <select v-model="categoryFilter" class="field-select compact" aria-label="按分类筛选">
          <option value="">全部分类</option>
          <option v-for="c in categories" :key="c" :value="c">{{ c }}</option>
        </select>
        <select v-model="statusFilter" class="field-select compact" aria-label="按状态筛选">
          <option value="">全部状态</option>
          <option value="active_used">本周期活跃</option>
          <option value="registered_unused">已注册未使用</option>
          <option value="no_business_measurement">无业务计量</option>
          <option value="archived">已归档</option>
        </select>
        <select v-model="sortBy" class="field-select compact" aria-label="排序方式">
          <option value="runCount">按执行次数</option>
          <option value="completedRate">按完整完成率</option>
          <option value="failedCount">按失败次数</option>
          <option value="p95DurationMs">按 P95 耗时</option>
        </select>
      </div>

      <LoadingSkeleton v-if="loading && !data" :rows="6" />
      <div v-else-if="filteredItems.length" class="table-wrap">
        <table>
          <thead>
            <tr>
              <th class="sticky-col">工作流</th>
              <th>分类</th>
              <th>目录状态</th>
              <th>有效执行</th>
              <th>活跃终端</th>
              <th>已识别用户</th>
              <th>完整完成率</th>
              <th>失败率</th>
              <th>P50 / P95</th>
              <th>分单位产量</th>
              <th>环比变化</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="wf in filteredItems"
              :key="wf.workflowId"
              class="row-clickable"
              :data-testid="`workflow-row-${wf.workflowId}`"
              @click="goToWorkflowDetail(wf.workflowId)"
            >
              <td class="sticky-col">
                <div class="wf-cell">
                  <strong>{{ wf.displayName }}</strong>
                  <small>{{ wf.workflowId }}</small>
                </div>
              </td>
              <td><span class="badge neutral">{{ wf.categoryId }}</span></td>
              <td><StatusBadge :status="wf.status" :label="statusLabel(wf.status)" /></td>
              <td class="tabular"><strong>{{ wf.runCount }}</strong></td>
              <td class="tabular">{{ wf.activeTerminals }}</td>
              <td class="tabular">{{ wf.runCount > 0 ? formatGroupIdentityLabel(wf.groupIdentityMode, wf.activeUsers) : '—' }}</td>
              <td class="tabular">{{ formatPercent(wf.completedRate) }}</td>
              <td class="tabular" :class="wf.failedCount > 0 ? 'text-error' : ''">{{ formatPercent(wf.failedRate) }}</td>
              <td class="tabular mono nowrap">{{ formatDuration(wf.p50DurationMs) }} / {{ formatDuration(wf.p95DurationMs) }}</td>
              <td>
                <div v-if="wf.volumeByUnit.length" class="unit-badges">
                  <span v-for="u in wf.volumeByUnit" :key="`${u.businessUnit}:${u.measurementVersion}:${u.metricId}`" class="badge ok">
                    {{ u.businessUnit }}: {{ u.verified }}
                  </span>
                </div>
                <span v-else class="muted">—</span>
              </td>
              <td><MetricTrend v-if="wf.comparisonDelta" :delta="wf.comparisonDelta" /></td>
            </tr>
          </tbody>
        </table>
      </div>
      <EmptyState v-else title="未找到匹配的工作流" description="尝试清空搜索词或筛选条件。" />
    </section>
  </div>
</template>

<style scoped>
.page-stack {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}
</style>

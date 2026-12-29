<script setup lang="ts">
import { computed, ref } from 'vue'
import type { AnalyticsOverviewResponse, AnalyticsTrendsResponse, Granularity } from '../../models/analytics'
import { CHART_COLORS } from '../../utils/chart-format'
import DistributionChart, { type DistributionSlice } from '../charts/DistributionChart.vue'
import TimeSeriesChart, { type TimeSeriesDef } from '../charts/TimeSeriesChart.vue'
import ErrorState from '../common/ErrorState.vue'
import LoadingSkeleton from '../common/LoadingSkeleton.vue'
import RefreshingBar from '../common/RefreshingBar.vue'

type TrendMetric = 'totalRuns' | 'completedRuns' | 'partialRuns' | 'failedRuns' | 'activeTerminals' | 'automationDurationMs'
type TrendStyle = 'line' | 'area' | 'bar'

const props = defineProps<{
  trends: AnalyticsTrendsResponse | null
  trendsLoading: boolean
  trendsErr: string
  granularity: Granularity
  current: AnalyticsOverviewResponse['current'] | null
}>()

const emit = defineEmits<{
  granularityChange: [g: Granularity]
  retryTrends: []
  trendPointClick: [label: string, index: number]
  distributionClick: [key: string]
}>()

const trendMetric = ref<TrendMetric>('totalRuns')
const trendStyle = ref<TrendStyle>('area')

const trendLabels = computed(() => (props.trends?.series ?? []).map(p => p.label))

const trendSeriesDefs = computed<TimeSeriesDef[]>(() => {
  const t = props.trends
  if (!t) return []
  const meta: Record<TrendMetric, { label: string; color: string }> = {
    totalRuns: { label: '有效执行次数', color: CHART_COLORS.blue },
    completedRuns: { label: '完整完成次数', color: CHART_COLORS.success },
    partialRuns: { label: '部分完成次数', color: CHART_COLORS.cyan },
    failedRuns: { label: '失败次数', color: CHART_COLORS.error },
    activeTerminals: { label: '活跃终端数', color: CHART_COLORS.purple },
    automationDurationMs: { label: '累计耗时 (s)', color: CHART_COLORS.brand },
  }
  const m = meta[trendMetric.value]
  const pick = (p: AnalyticsTrendsResponse['series'][number]) => {
    const v = p[trendMetric.value]
    if (v === null || v === undefined) return null
    return trendMetric.value === 'automationDurationMs' ? Math.round((v / 1000) * 10) / 10 : v
  }
  const mainSeries: TimeSeriesDef = {
    name: m.label,
    data: t.series.map(pick),
    color: m.color,
    type: trendStyle.value === 'bar' ? 'bar' : 'line',
    area: trendStyle.value === 'area',
  }
  const out: TimeSeriesDef[] = [mainSeries]
  if (t.comparisonSeries.length > 0 && trendStyle.value !== 'bar') {
    const compData = t.series.map((_, idx) => {
      const cp = t.comparisonSeries[idx]
      return cp ? pick(cp) : null
    })
    out.push({
      name: '上周期对比',
      data: compData,
      color: CHART_COLORS.slate,
      type: 'line',
      dashed: true,
    })
  }
  return out
})

const distributionSlices = computed<DistributionSlice[]>(() => {
  const c = props.current
  if (!c) return []
  return [
    { key: 'completed', label: '完整完成', value: c.workflowCompletedCount, color: CHART_COLORS.success },
    { key: 'partial', label: '部分完成', value: c.workflowPartialCount, color: CHART_COLORS.cyan },
    { key: 'failed', label: '失败', value: c.workflowFailedCount, color: CHART_COLORS.error },
    { key: 'cancelled', label: '已取消', value: c.workflowCancelledCount, color: CHART_COLORS.slate },
    { key: 'blocked', label: '已阻塞', value: c.workflowBlockedCount, color: CHART_COLORS.warn },
    { key: 'interrupted', label: '已中断', value: c.workflowInterruptedCount, color: '#D97706' },
    { key: 'no_op', label: '无业务操作', value: c.noOpRunCount, color: '#A3B1C6' },
    { key: 'unknown', label: '未知/其他', value: c.unknownOutcomeRunCount, color: '#7C8BA1' },
  ]
})
</script>

<template>
  <div class="grid-12">
    <section class="card col-span-8">
      <RefreshingBar :active="trendsLoading && Boolean(trends)" style="margin-bottom: 8px" />
      <div class="card-head">
        <div class="card-title-group">
          <h3 class="card-title">自动化执行趋势</h3>
          <span class="card-sub">按业务发生时间（occurredAt）聚合 · 与午间批次上传时间严格分离</span>
        </div>
        <div class="card-actions">
          <select v-model="trendMetric" class="field-select compact" aria-label="趋势指标">
            <option value="totalRuns">有效执行</option>
            <option value="completedRuns">完整完成</option>
            <option value="partialRuns">部分完成</option>
            <option value="failedRuns">失败次数</option>
            <option value="activeTerminals">活跃终端</option>
            <option value="automationDurationMs">自动化耗时</option>
          </select>
          <div class="segmented" role="group" aria-label="时间粒度">
            <button
              v-for="g in (['auto', 'hour', 'day', 'week'] as const)"
              :key="g"
              type="button"
              class="seg-btn"
              :class="{ active: granularity === g }"
              @click="emit('granularityChange', g)"
            >
              {{ g === 'auto' ? '自动' : g === 'hour' ? '时' : g === 'day' ? '天' : '周' }}
            </button>
          </div>
          <div class="segmented" role="group" aria-label="图表样式">
            <button type="button" class="seg-btn" :class="{ active: trendStyle === 'area' }" @click="trendStyle = 'area'">面积</button>
            <button type="button" class="seg-btn" :class="{ active: trendStyle === 'line' }" @click="trendStyle = 'line'">折线</button>
            <button type="button" class="seg-btn" :class="{ active: trendStyle === 'bar' }" @click="trendStyle = 'bar'">柱状</button>
          </div>
        </div>
      </div>
      <LoadingSkeleton v-if="trendsLoading && !trends" :rows="6" height="24px" />
      <ErrorState v-else-if="trendsErr && !trends" :message="trendsErr" @retry="emit('retryTrends')" />
      <TimeSeriesChart
        v-else-if="trendLabels.length"
        :labels="trendLabels"
        :series="trendSeriesDefs"
        :unit="trendMetric === 'automationDurationMs' ? 's' : ''"
        height="260px"
        show-zoom
        @point-click="(label, idx) => emit('trendPointClick', label, idx)"
      />
      <div v-else class="empty">当前筛选范围内暂无趋势数据</div>
    </section>

    <section class="card col-span-4">
      <div class="card-head">
        <div class="card-title-group">
          <h3 class="card-title">运行结果分布</h3>
          <span class="card-sub">点击任意状态直接下钻至对应运行记录</span>
        </div>
      </div>
      <DistributionChart
        v-if="current && current.totalRuns > 0"
        :slices="distributionSlices"
        center-label="有效执行"
        :center-value="current.totalRuns"
        height="190px"
        @slice-click="key => emit('distributionClick', key)"
      />
      <div v-else class="empty">当前周期暂无有效运行记录</div>
    </section>
  </div>
</template>

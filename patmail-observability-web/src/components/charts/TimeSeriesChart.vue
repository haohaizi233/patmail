<script setup lang="ts">
import { computed } from 'vue'
import type { ChartOption } from '../../composables/useChart'
import { CHART_COLORS } from '../../utils/chart-format'
import BaseChart from './BaseChart.vue'

export interface TimeSeriesDef {
  name: string
  data: ReadonlyArray<number | null>
  color?: string
  type?: 'line' | 'bar'
  area?: boolean
  dashed?: boolean
  stack?: string
}

const props = withDefaults(
  defineProps<{
    labels: readonly string[]
    series: readonly TimeSeriesDef[]
    height?: string
    unit?: string
    showZoom?: boolean
    ariaLabel?: string
  }>(),
  {
    height: '280px',
    unit: '',
    showZoom: false,
    ariaLabel: '时间序列趋势图',
  },
)

const emit = defineEmits<{ pointClick: [label: string, index: number] }>()

const option = computed<ChartOption | null>(() => {
  if (!props.labels.length || !props.series.length) return null
  return {
    color: [
      CHART_COLORS.blue,
      CHART_COLORS.success,
      CHART_COLORS.cyan,
      CHART_COLORS.error,
      CHART_COLORS.slate,
      CHART_COLORS.purple,
    ],
    tooltip: {
      trigger: 'axis',
      confine: true,
      backgroundColor: '#172033',
      borderWidth: 0,
      textStyle: { color: '#F8FAFC', fontSize: 12 },
      valueFormatter: (value: unknown) => {
        if (value === null || value === undefined) return '未知'
        return props.unit ? `${value} ${props.unit}` : String(value)
      },
    },
    legend: {
      type: 'scroll',
      top: 0,
      left: 4,
      right: 4,
      icon: 'circle',
      itemWidth: 8,
      itemHeight: 8,
      textStyle: { color: CHART_COLORS.textSecondary, fontSize: 12 },
    },
    grid: {
      left: 14,
      right: 16,
      top: 38,
      bottom: props.showZoom ? 48 : 24,
      containLabel: true,
    },
    dataZoom: props.showZoom
      ? [{ type: 'inside' }, { type: 'slider', height: 14, bottom: 4 }]
      : undefined,
    xAxis: {
      type: 'category',
      data: [...props.labels],
      boundaryGap: props.series.some(s => s.type === 'bar'),
      axisLine: { lineStyle: { color: CHART_COLORS.border } },
      axisTick: { show: false },
      axisLabel: {
        color: CHART_COLORS.textSecondary,
        fontSize: 11,
        hideOverlap: true,
        width: 88,
        overflow: 'truncate',
      },
    },
    yAxis: {
      type: 'value',
      minInterval: props.unit === 'h' ? undefined : 1,
      axisLabel: { color: CHART_COLORS.textSecondary, fontSize: 11 },
      splitLine: { lineStyle: { color: CHART_COLORS.gridLine, type: 'dashed' } },
    },
    series: props.series.map(s => ({
      name: s.name,
      type: s.type ?? 'line',
      stack: s.stack,
      data: [...s.data],
      connectNulls: false,
      smooth: (s.type ?? 'line') === 'line' ? 0.2 : false,
      showSymbol: props.labels.length <= 24,
      symbolSize: 5,
      barMaxWidth: 28,
      lineStyle: {
        width: s.dashed ? 1.5 : 2.2,
        type: s.dashed ? 'dashed' : 'solid',
        color: s.color,
      },
      itemStyle: { color: s.color },
      areaStyle: s.area
        ? {
            color: {
              type: 'linear',
              x: 0,
              y: 0,
              x2: 0,
              y2: 1,
              colorStops: [
                { offset: 0, color: `${s.color ?? CHART_COLORS.blue}2a` },
                { offset: 1, color: `${s.color ?? CHART_COLORS.blue}02` },
              ],
            },
          }
        : undefined,
    })),
  }
})

function onChartClick(params: unknown): void {
  const p = params as { name?: string; dataIndex?: number }
  if (typeof p?.dataIndex === 'number' && p.name) {
    emit('pointClick', p.name, p.dataIndex)
  }
}
</script>

<template>
  <BaseChart
    v-if="option"
    :option="option"
    :height="height"
    :aria-label="ariaLabel"
    @chart-click="onChartClick"
  />
</template>

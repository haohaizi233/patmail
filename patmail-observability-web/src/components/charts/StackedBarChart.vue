<script setup lang="ts">
import { computed } from 'vue'
import type { ChartOption } from '../../composables/useChart'
import { CHART_COLORS } from '../../utils/chart-format'
import BaseChart from './BaseChart.vue'

const props = withDefaults(
  defineProps<{
    labels: readonly string[]
    series: ReadonlyArray<{ name: string; data: readonly number[]; color?: string; stack?: string }>
    height?: string
    horizontal?: boolean
    ariaLabel?: string
  }>(),
  {
    height: '260px',
    horizontal: false,
    ariaLabel: '柱状对比图',
  },
)

const emit = defineEmits<{ barClick: [label: string, index: number] }>()

const option = computed<ChartOption | null>(() => {
  if (!props.labels.length || !props.series.length) return null
  const catAxis = {
    type: 'category' as const,
    data: [...props.labels],
    axisLine: { lineStyle: { color: CHART_COLORS.border } },
    axisTick: { show: false },
    axisLabel: props.horizontal
      ? { color: CHART_COLORS.textSecondary, fontSize: 11, width: 128, overflow: 'truncate' as const, ellipsis: '…' }
      : {
          color: CHART_COLORS.textSecondary,
          fontSize: 11,
          hideOverlap: true,
          rotate: props.labels.length > 8 ? 25 : 0,
          width: 92,
          overflow: 'truncate' as const,
        },
  }
  const valAxis = {
    type: 'value' as const,
    minInterval: 1,
    axisLabel: { color: CHART_COLORS.textSecondary, fontSize: 11 },
    splitLine: { lineStyle: { color: CHART_COLORS.gridLine, type: 'dashed' as const } },
  }
  return {
    tooltip: {
      trigger: 'axis',
      confine: true,
      axisPointer: { type: 'shadow' },
      backgroundColor: '#172033',
      borderWidth: 0,
      textStyle: { color: '#F8FAFC', fontSize: 12 },
    },
    legend:
      props.series.length > 1
        ? { type: 'scroll', top: 0, left: 4, right: 4, textStyle: { color: CHART_COLORS.textSecondary, fontSize: 12 } }
        : undefined,
    grid: {
      left: 12,
      right: 18,
      top: props.series.length > 1 ? 36 : 14,
      bottom: 20,
      containLabel: true,
    },
    xAxis: props.horizontal ? valAxis : catAxis,
    yAxis: props.horizontal ? catAxis : valAxis,
    series: props.series.map(s => ({
      name: s.name,
      type: 'bar',
      stack: s.stack,
      data: [...s.data],
      barMaxWidth: 26,
      itemStyle: {
        color: s.color ?? CHART_COLORS.blue,
        borderRadius: props.horizontal ? [0, 4, 4, 0] : [4, 4, 0, 0],
      },
    })),
  }
})

function onClick(params: unknown): void {
  const p = params as { name?: string; dataIndex?: number }
  if (typeof p?.dataIndex === 'number' && p.name) {
    emit('barClick', p.name, p.dataIndex)
  }
}
</script>

<template>
  <BaseChart
    v-if="option"
    :option="option"
    :height="height"
    :aria-label="ariaLabel"
    @chart-click="onClick"
  />
</template>

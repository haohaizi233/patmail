<script setup lang="ts">
import { computed } from 'vue'
import type { ChartOption } from '../../composables/useChart'
import type { ActivityHeatmapCell } from '../../models/analytics'
import { CHART_COLORS, WEEKDAY_LABELS_ZH } from '../../utils/chart-format'
import BaseChart from './BaseChart.vue'

const props = withDefaults(
  defineProps<{
    cells: readonly ActivityHeatmapCell[]
    maxCount?: number
    height?: string
    ariaLabel?: string
  }>(),
  {
    maxCount: 0,
    height: '250px',
    ariaLabel: '工作日与小时使用规律热力图',
  },
)

const emit = defineEmits<{ cellClick: [weekday: number, hour: number, count: number] }>()

const hours = Array.from({ length: 24 }, (_, i) => `${String(i).padStart(2, '0')}:00`)

const option = computed<ChartOption | null>(() => {
  const maxVal = Math.max(1, props.maxCount || Math.max(0, ...props.cells.map(c => c.count)))
  const data = props.cells.map(c => [c.hour, 6 - c.weekday, c.count])
  return {
    tooltip: {
      position: 'top',
      confine: true,
      backgroundColor: '#172033',
      borderWidth: 0,
      textStyle: { color: '#F8FAFC', fontSize: 12 },
      formatter: (params: unknown) => {
        const p = params as { value?: [number, number, number] }
        if (!p?.value) return ''
        const [hour, yIdx, count] = p.value
        const weekday = WEEKDAY_LABELS_ZH[6 - yIdx] ?? ''
        return `${weekday} ${String(hour).padStart(2, '0')}:00–${String(hour + 1).padStart(2, '0')}:00<br/>有效执行：<b>${count}</b> 次`
      },
    },
    grid: {
      left: 12,
      right: 16,
      top: 12,
      bottom: 48,
      containLabel: true,
    },
    xAxis: {
      type: 'category',
      data: hours,
      splitArea: { show: false },
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: {
        color: CHART_COLORS.textSecondary,
        fontSize: 10,
        hideOverlap: true,
        interval: 'auto',
      },
    },
    yAxis: {
      type: 'category',
      data: [...WEEKDAY_LABELS_ZH].reverse(),
      splitArea: { show: false },
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: { color: CHART_COLORS.textSecondary, fontSize: 11 },
    },
    visualMap: {
      min: 0,
      max: maxVal,
      calculable: false,
      orient: 'horizontal',
      left: 'center',
      bottom: 0,
      itemWidth: 10,
      itemHeight: 120,
      text: ['高', '低'],
      textStyle: { color: CHART_COLORS.textMuted, fontSize: 11 },
      inRange: {
        color: ['#F1F4F9', '#DCE7FC', '#93B4F6', '#4779ED', '#C9367B'],
      },
    },
    series: [
      {
        name: '有效执行',
        type: 'heatmap',
        data,
        itemStyle: {
          borderColor: '#FFFFFF',
          borderWidth: 2,
          borderRadius: 3,
        },
      },
    ],
  }
})

function onClick(params: unknown): void {
  const p = params as { value?: [number, number, number] }
  if (p?.value) {
    const [hour, yIdx, count] = p.value
    emit('cellClick', 6 - yIdx, hour, count)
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

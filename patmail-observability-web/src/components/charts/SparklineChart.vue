<script setup lang="ts">
import { computed } from 'vue'
import type { ChartOption } from '../../composables/useChart'
import { CHART_COLORS } from '../../utils/chart-format'
import BaseChart from './BaseChart.vue'

const props = withDefaults(
  defineProps<{
    values: ReadonlyArray<number | null>
    labels?: readonly string[]
    color?: string
    height?: string
  }>(),
  {
    labels: () => [],
    color: CHART_COLORS.blue,
    height: '36px',
  },
)

const option = computed<ChartOption | null>(() => {
  if (!props.values.length) return null
  return {
    animationDuration: 260,
    grid: { left: 2, right: 2, top: 4, bottom: 2 },
    tooltip: {
      trigger: 'axis',
      confine: true,
      formatter: (params: unknown) => {
        const arr = Array.isArray(params) ? params : [params]
        const p = arr[0] as { name?: string; value?: number | null } | undefined
        if (!p) return ''
        const val = p.value === null || p.value === undefined ? '未知' : String(p.value)
        return `${p.name || ''}：<b>${val}</b>`
      },
    },
    xAxis: {
      type: 'category',
      show: false,
      boundaryGap: false,
      data: props.labels.length ? [...props.labels] : props.values.map((_, i) => String(i + 1)),
    },
    yAxis: {
      type: 'value',
      show: false,
      min: 0,
    },
    series: [
      {
        type: 'line',
        data: [...props.values],
        showSymbol: false,
        smooth: 0.25,
        connectNulls: false,
        lineStyle: { width: 1.8, color: props.color },
        itemStyle: { color: props.color },
        areaStyle: {
          color: {
            type: 'linear',
            x: 0,
            y: 0,
            x2: 0,
            y2: 1,
            colorStops: [
              { offset: 0, color: `${props.color}2e` },
              { offset: 1, color: `${props.color}03` },
            ],
          },
        },
      },
    ],
  }
})
</script>

<template>
  <div class="sparkline-wrap" :style="{ height }">
    <BaseChart v-if="option" :option="option" :height="height" aria-label="指标迷你趋势图" />
  </div>
</template>

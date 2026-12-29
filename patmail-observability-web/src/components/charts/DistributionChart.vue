<script setup lang="ts">
import { computed } from 'vue'
import type { ChartOption } from '../../composables/useChart'
import { CHART_COLORS, STATUS_COLORS, statusLabelZh } from '../../utils/chart-format'
import BaseChart from './BaseChart.vue'

export interface DistributionSlice {
  key: string
  label?: string
  value: number
  color?: string
}

const props = withDefaults(
  defineProps<{
    slices: readonly DistributionSlice[]
    centerLabel?: string
    centerValue?: string | number
    height?: string
    ariaLabel?: string
  }>(),
  {
    centerLabel: '有效运行',
    centerValue: 0,
    height: '210px',
    ariaLabel: '运行结果分布图',
  },
)

const emit = defineEmits<{ sliceClick: [key: string] }>()

const activeSlices = computed(() => props.slices.filter(s => s.value > 0))
const total = computed(() => activeSlices.value.reduce((acc, s) => acc + s.value, 0))

const option = computed<ChartOption | null>(() => {
  if (!activeSlices.value.length) return null
  return {
    tooltip: {
      trigger: 'item',
      confine: true,
      backgroundColor: '#172033',
      borderWidth: 0,
      textStyle: { color: '#F8FAFC', fontSize: 12 },
      formatter: '{b}: {c} ({d}%)',
    },
    series: [
      {
        name: props.centerLabel,
        type: 'pie',
        radius: ['58%', '82%'],
        center: ['50%', '50%'],
        avoidLabelOverlap: true,
        itemStyle: { borderColor: '#FFFFFF', borderWidth: 2, borderRadius: 4 },
        label: { show: false },
        data: activeSlices.value.map(s => ({
          name: s.label ?? statusLabelZh(s.key),
          value: s.value,
          key: s.key,
          itemStyle: { color: s.color ?? STATUS_COLORS[s.key] ?? CHART_COLORS.slate },
        })),
      },
    ],
  }
})

function onClick(params: unknown): void {
  const p = params as { data?: { key?: string } }
  if (p?.data?.key) emit('sliceClick', p.data.key)
}
</script>

<template>
  <div class="dist-wrap">
    <div v-if="option" class="dist-ring-wrap">
      <BaseChart :option="option" :height="height" :aria-label="ariaLabel" @chart-click="onClick" />
      <div class="dist-center">
        <strong>{{ centerValue }}</strong>
        <span>{{ centerLabel }}</span>
      </div>
    </div>
    <ul class="dist-legend">
      <li
        v-for="s in slices"
        :key="s.key"
        class="dist-item"
        :class="{ muted: s.value === 0 }"
        @click="emit('sliceClick', s.key)"
      >
        <span class="dist-left">
          <span
            class="chart-legend-dot"
            :style="{ background: s.color ?? STATUS_COLORS[s.key] ?? CHART_COLORS.slate }"
          />
          <span>{{ s.label ?? statusLabelZh(s.key) }}</span>
        </span>
        <span class="dist-right tabular">
          <strong>{{ s.value }}</strong>
          <small>{{ total > 0 ? `${((s.value / total) * 100).toFixed(1)}%` : '—' }}</small>
        </span>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.dist-wrap {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.dist-ring-wrap {
  position: relative;
}

.dist-center {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  pointer-events: none;
  padding: 0 22%;
  text-align: center;
}

.dist-center strong {
  font-size: clamp(16px, 1.5vw, 22px);
  font-weight: 700;
  color: var(--text-primary);
  font-variant-numeric: tabular-nums;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dist-center span {
  font-size: 11px;
  color: var(--text-secondary);
}

.dist-legend {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.dist-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 4px 8px;
  border-radius: var(--radius-sm);
  font-size: 12px;
  cursor: pointer;
  transition: background var(--motion-fast) var(--ease-standard);
}

.dist-item:hover {
  background: var(--bg-subtle);
}

.dist-item.muted {
  opacity: 0.55;
}

.dist-left {
  display: inline-flex;
  align-items: center;
  min-width: 0;
  flex: 1;
  overflow: hidden;
}

.dist-left span:last-child {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dist-right {
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
}

.dist-right small {
  color: var(--text-muted);
  min-width: 40px;
  text-align: right;
}
</style>

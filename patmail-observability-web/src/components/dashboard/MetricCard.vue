<script setup lang="ts">
import type { ComparisonDelta } from '../../models/metrics'
import MetricDefinition from '../common/MetricDefinition.vue'
import SparklineChart from '../charts/SparklineChart.vue'
import MetricTrend from './MetricTrend.vue'

withDefaults(
  defineProps<{
    title: string
    value: string | number
    subtext?: string
    delta?: ComparisonDelta | null
    invertDelta?: boolean
    definition?: string
    denominator?: string
    note?: string
    clickable?: boolean
    sparkline?: ReadonlyArray<number | null>
    sparklineColor?: string
    loading?: boolean
    testId?: string
    accentColor?: string
  }>(),
  {
    subtext: '',
    delta: null,
    invertDelta: false,
    definition: '',
    denominator: '',
    note: '',
    clickable: false,
    sparkline: () => [],
    sparklineColor: '#4779ED',
    loading: false,
    testId: undefined,
    accentColor: '',
  },
)

const emit = defineEmits<{ click: [] }>()
</script>

<template>
  <article
    class="metric-card"
    :class="{ clickable }"
    :data-testid="testId"
    :tabindex="clickable ? 0 : undefined"
    :role="clickable ? 'button' : undefined"
    @click="clickable && emit('click')"
    @keydown.enter="clickable && emit('click')"
  >
    <div class="mc-head">
      <span class="mc-title" :title="title">
        <span v-if="accentColor" class="mc-dot" :style="{ background: accentColor }" />
        <span class="mc-title-text truncate">{{ title }}</span>
      </span>
      <MetricDefinition
        v-if="definition"
        :title="title"
        :definition="definition"
        :denominator="denominator"
        :note="note"
      />
    </div>

    <div v-if="loading" class="mc-skel">
      <div class="skeleton" style="height: 28px; width: 58%" />
      <div class="skeleton" style="height: 14px; width: 82%" />
    </div>
    <template v-else>
      <div class="mc-value-row">
        <strong class="mc-value tabular" :title="String(value)">{{ value }}</strong>
        <MetricTrend v-if="delta" :delta="delta" :invert-color="invertDelta" />
      </div>
      <div v-if="subtext" class="mc-sub line-clamp-2" :title="subtext">{{ subtext }}</div>
      <slot name="extra" />
      <div v-if="sparkline.length > 1" class="mc-spark">
        <SparklineChart :values="sparkline" :color="sparklineColor" height="32px" />
      </div>
    </template>
  </article>
</template>

<style scoped>
.metric-card {
  background: var(--bg-card);
  border: 1px solid var(--border-default);
  border-radius: var(--radius-xl);
  padding: 15px 16px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  box-shadow: var(--shadow-xs);
  transition: border-color var(--motion-fast) var(--ease-standard), box-shadow var(--motion-fast) var(--ease-standard), transform var(--motion-fast) var(--ease-standard);
}

.metric-card.clickable {
  cursor: pointer;
}

.metric-card.clickable:hover {
  border-color: var(--brand-border);
  box-shadow: var(--shadow-sm);
  transform: translateY(-1px);
}

.mc-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}

.mc-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1;
  font-size: 12px;
  font-weight: 550;
  color: var(--text-secondary);
}

.mc-title-text {
  min-width: 0;
}

.mc-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex-shrink: 0;
}

.mc-value-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}

.mc-value {
  font-size: clamp(18px, 1.45vw, 24px);
  line-height: 1.25;
  font-weight: 700;
  color: var(--text-primary);
  letter-spacing: -0.02em;
  overflow-wrap: anywhere;
  max-width: 100%;
}

.mc-sub {
  font-size: 12px;
  color: var(--text-secondary);
  line-height: 1.45;
  min-width: 0;
}

.mc-spark {
  margin-top: auto;
  padding-top: 2px;
}

.mc-skel {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
</style>

<script setup lang="ts">
import { computed } from 'vue'
import type { ComparisonDelta } from '../../models/metrics'

const props = withDefaults(
  defineProps<{
    delta: ComparisonDelta | null | undefined
    /** When true, upward delta is colored red (e.g. failure rate, errors). */
    invertColor?: boolean
  }>(),
  {
    invertColor: false,
  },
)

const toneClass = computed(() => {
  if (!props.delta || props.delta.status === 'unavailable' || props.delta.status === 'flat') return 'neutral'
  if (props.delta.status === 'new') return 'info'
  const isUp = props.delta.status === 'up'
  const isGood = props.invertColor ? !isUp : isUp
  return isGood ? 'good' : 'bad'
})

const arrow = computed(() => {
  if (!props.delta) return ''
  if (props.delta.status === 'up') return '↑ '
  if (props.delta.status === 'down') return '↓ '
  return ''
})
</script>

<template>
  <span v-if="delta" class="metric-trend tabular" :class="toneClass" :title="delta.label">
    {{ arrow }}{{ delta.label }}
  </span>
</template>

<style scoped>
.metric-trend {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: var(--radius-pill);
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
}

.metric-trend.good {
  background: var(--status-success-soft);
  color: var(--status-success-text);
}

.metric-trend.bad {
  background: var(--status-error-soft);
  color: var(--status-error-text);
}

.metric-trend.info {
  background: var(--data-blue-soft);
  color: #2451b8;
}

.metric-trend.neutral {
  background: var(--bg-subtle);
  color: var(--text-muted);
}
</style>

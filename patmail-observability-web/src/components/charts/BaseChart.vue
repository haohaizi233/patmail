<script setup lang="ts">
import { computed, ref } from 'vue'
import { useChart, type ChartOption } from '../../composables/useChart'

const props = withDefaults(
  defineProps<{
    option: ChartOption | null
    height?: string
    ariaLabel?: string
  }>(),
  {
    height: '260px',
    ariaLabel: '统计图表',
  },
)

const emit = defineEmits<{ chartClick: [params: unknown] }>()

const hostRef = ref<HTMLElement | null>(null)
const optRef = computed(() => props.option)

useChart(hostRef, optRef, {
  onClick: params => emit('chartClick', params),
})
</script>

<template>
  <div
    ref="hostRef"
    class="chart-host"
    :style="{ height }"
    role="img"
    :aria-label="ariaLabel"
  />
</template>

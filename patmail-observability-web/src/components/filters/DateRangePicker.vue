<script setup lang="ts">
import type { QuickDatePreset } from '../../utils/report-date'

defineProps<{
  from: string
  to: string
  preset: string
}>()

const emit = defineEmits<{
  preset: [value: QuickDatePreset]
  range: [from: string, to: string]
  clear: []
}>()

const PRESETS: Array<{ id: QuickDatePreset; label: string }> = [
  { id: 'today', label: '今天' },
  { id: 'yesterday', label: '昨天' },
  { id: '7d', label: '近7天' },
  { id: '14d', label: '近14天' },
  { id: '30d', label: '近30天' },
  { id: 'this_month', label: '本月' },
  { id: 'last_month', label: '上月' },
]

function onFromInput(e: Event, currentTo: string): void {
  const val = (e.target as HTMLInputElement).value
  emit('range', val, currentTo)
}

function onToInput(e: Event, currentFrom: string): void {
  const val = (e.target as HTMLInputElement).value
  emit('range', currentFrom, val)
}
</script>

<template>
  <div class="date-picker" role="group" aria-label="时间范围选择">
    <div class="segmented">
      <button
        v-for="item in PRESETS"
        :key="item.id"
        type="button"
        class="seg-btn"
        :class="{ active: preset === item.id }"
        @click="emit('preset', item.id)"
      >
        {{ item.label }}
      </button>
    </div>
    <div class="custom-dates">
      <input
        type="date"
        class="field-input compact"
        :value="from.slice(0, 10)"
        aria-label="开始日期"
        @change="onFromInput($event, to.slice(0, 10))"
      />
      <span class="muted" style="font-size: 12px">至</span>
      <input
        type="date"
        class="field-input compact"
        :value="to.slice(0, 10)"
        aria-label="截止日期"
        @change="onToInput($event, from.slice(0, 10))"
      />
      <button v-if="from || to" type="button" class="btn sm ghost" @click="emit('clear')">
        清空
      </button>
    </div>
  </div>
</template>

<style scoped>
.date-picker {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  max-width: 100%;
}

.date-picker .segmented {
  flex-wrap: wrap;
  max-width: 100%;
}

.custom-dates {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
</style>

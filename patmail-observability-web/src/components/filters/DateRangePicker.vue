<script setup lang="ts">
import type { QuickDatePreset } from '../../utils/report-date'
import DateInput from '../common/DateInput.vue'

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

function emitOrderedRange(nextFrom: string, nextTo: string): void {
  if (nextFrom && nextTo && nextFrom > nextTo) {
    emit('range', nextTo, nextFrom)
  } else {
    emit('range', nextFrom, nextTo)
  }
}

function onFromChange(val: string, currentTo: string): void {
  emitOrderedRange(val, currentTo)
}

function onToChange(val: string, currentFrom: string): void {
  emitOrderedRange(currentFrom, val)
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
      <DateInput
        :model-value="from.slice(0, 10)"
        :range-start="from.slice(0, 10)"
        :range-end="to.slice(0, 10)"
        placeholder="开始日期"
        aria-label="开始日期"
        @update:model-value="val => onFromChange(val, to.slice(0, 10))"
      />
      <span class="muted" style="font-size: 12px">至</span>
      <DateInput
        :model-value="to.slice(0, 10)"
        :range-start="from.slice(0, 10)"
        :range-end="to.slice(0, 10)"
        placeholder="截止日期"
        aria-label="截止日期"
        @update:model-value="val => onToChange(val, from.slice(0, 10))"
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

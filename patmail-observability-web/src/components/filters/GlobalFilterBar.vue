<script setup lang="ts">
import type { ComparisonMode } from '../../models/analytics'
import type { DashboardFilterState } from '../../models/filters'
import type { WorkflowCatalogEntry } from '../../services/api'
import type { QuickDatePreset } from '../../utils/report-date'
import DateRangePicker from './DateRangePicker.vue'
import WorkflowSelector from './WorkflowSelector.vue'

withDefaults(
  defineProps<{
    filters: DashboardFilterState
    catalog: readonly WorkflowCatalogEntry[]
    showComparison?: boolean
    showWorkflow?: boolean
    showRefresh?: boolean
    loading?: boolean
    reportTimezone?: string
  }>(),
  {
    showComparison: true,
    showWorkflow: false,
    showRefresh: true,
    loading: false,
    reportTimezone: 'Asia/Shanghai',
  },
)

const emit = defineEmits<{
  preset: [value: QuickDatePreset]
  range: [from: string, to: string]
  update: [patch: Partial<DashboardFilterState>]
  clear: []
  refresh: []
}>()
</script>

<template>
  <div class="global-filter-bar">
    <DateRangePicker
      :from="filters.from"
      :to="filters.to"
      :preset="filters.preset"
      @preset="emit('preset', $event)"
      @range="(f, t) => emit('range', f, t)"
      @clear="emit('update', { from: '', to: '', preset: '' })"
    />

    <select
      v-if="showComparison"
      class="field-select compact"
      :value="filters.comparison"
      aria-label="对比周期"
      @change="emit('update', { comparison: ($event.target as HTMLSelectElement).value as ComparisonMode })"
    >
      <option value="previous_period">环比上一周期</option>
      <option value="previous_month">环比上月</option>
      <option value="same_days_last_month">上月同期天数</option>
      <option value="none">不对比</option>
    </select>

    <WorkflowSelector
      v-if="showWorkflow && catalog.length"
      :model-value="filters.workflowId"
      :items="catalog"
      @update:model-value="val => emit('update', { workflowId: val })"
    />

    <span class="badge neutral" title="统计与自然日边界采用的业务时区">
      {{ reportTimezone }}
    </span>

    <button v-if="showRefresh" type="button" class="btn primary sm" :disabled="loading" @click="emit('refresh')">
      {{ loading ? '刷新中…' : '刷新' }}
    </button>
  </div>
</template>

<style scoped>
.global-filter-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
</style>

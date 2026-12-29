<script setup lang="ts">
import { workflowLabel } from '../../services/api'
import { WEEKDAY_LABELS_ZH, statusLabelZh } from '../../utils/chart-format'
import { completenessLabelZh } from '../../utils/metric-semantics'
import type { DashboardFilterState } from '../../models/filters'

defineProps<{
  filters: DashboardFilterState
}>()

const emit = defineEmits<{
  remove: [key: keyof DashboardFilterState]
  removeKeys: [keys: Array<keyof DashboardFilterState>]
  clearAll: []
}>()
</script>

<template>
  <div
    v-if="filters.workflowId || filters.departmentId || filters.extensionVersion || filters.installationId || filters.category || filters.status || filters.completeness || filters.weekday !== '' || filters.hour !== '' || filters.from.includes('T') || filters.to.includes('T')"
    class="chips-bar"
  >
    <span class="chips-label">当前筛选：</span>
    <span
      v-if="filters.from.includes('T') || filters.to.includes('T')"
      class="chip"
      :title="`${filters.from || '—'} ~ ${filters.to || '—'}`"
    >
      <span class="chip-text">精确时段：{{ filters.from || '—' }} ~ {{ filters.to || '—' }}</span>
      <button type="button" aria-label="移除精确时段筛选" @click="emit('removeKeys', ['from', 'to', 'preset'])">×</button>
    </span>
    <span v-if="filters.weekday !== ''" class="chip">
      <span class="chip-text">星期：{{ WEEKDAY_LABELS_ZH[Number(filters.weekday)] ?? filters.weekday }}</span>
      <button type="button" aria-label="移除星期筛选" @click="emit('remove', 'weekday')">×</button>
    </span>
    <span v-if="filters.hour !== ''" class="chip">
      <span class="chip-text">时段：{{ String(filters.hour).padStart(2, '0') }}:00–{{ String(Number(filters.hour) + 1).padStart(2, '0') }}:00</span>
      <button type="button" aria-label="移除小时筛选" @click="emit('remove', 'hour')">×</button>
    </span>
    <span v-if="filters.workflowId" class="chip" :title="`${workflowLabel(filters.workflowId)} (${filters.workflowId})`">
      <span class="chip-text">工作流：{{ workflowLabel(filters.workflowId) }}</span>
      <button type="button" aria-label="移除工作流筛选" @click="emit('remove', 'workflowId')">×</button>
    </span>
    <span v-if="filters.departmentId" class="chip" :title="filters.departmentId">
      <span class="chip-text">部门：{{ filters.departmentId === 'unassigned' ? '未分配部门' : filters.departmentId }}</span>
      <button type="button" aria-label="移除部门筛选" @click="emit('remove', 'departmentId')">×</button>
    </span>
    <span v-if="filters.category" class="chip" :title="filters.category">
      <span class="chip-text">分类：{{ filters.category }}</span>
      <button type="button" aria-label="移除分类筛选" @click="emit('remove', 'category')">×</button>
    </span>
    <span v-if="filters.extensionVersion" class="chip" :title="filters.extensionVersion">
      <span class="chip-text">版本：{{ filters.extensionVersion }}</span>
      <button type="button" aria-label="移除版本筛选" @click="emit('remove', 'extensionVersion')">×</button>
    </span>
    <span v-if="filters.installationId" class="chip" :title="filters.installationId">
      <span class="chip-text">终端：{{ filters.installationId }}</span>
      <button type="button" aria-label="移除终端筛选" @click="emit('remove', 'installationId')">×</button>
    </span>
    <span v-if="filters.status" class="chip" :title="filters.status">
      <span class="chip-text">状态：{{ statusLabelZh(filters.status) }}</span>
      <button type="button" aria-label="移除状态筛选" @click="emit('remove', 'status')">×</button>
    </span>
    <span v-if="filters.completeness" class="chip" :title="filters.completeness">
      <span class="chip-text">完整性：{{ completenessLabelZh(filters.completeness) }}</span>
      <button type="button" aria-label="移除完整性筛选" @click="emit('remove', 'completeness')">×</button>
    </span>
    <button type="button" class="btn ghost sm" @click="emit('clearAll')">一键清空</button>
  </div>
</template>

<style scoped>
.chips-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.chips-label {
  font-size: 12px;
  color: var(--text-muted);
}

.chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  font-size: 12px;
  border-radius: var(--radius-pill);
  background: var(--brand-soft);
  color: var(--brand-text);
  border: 1px solid var(--brand-border);
  max-width: 240px;
}

.chip-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.chip button {
  background: transparent;
  border: 0;
  color: inherit;
  cursor: pointer;
  padding: 0 2px;
  font-size: 13px;
  line-height: 1;
  flex-shrink: 0;
}
</style>

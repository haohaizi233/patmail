<script setup lang="ts">
import { workflowLabel } from '../../services/api'
import { WEEKDAY_LABELS_ZH } from '../../utils/chart-format'
import type { DashboardFilterState } from '../../models/filters'

defineProps<{
  filters: DashboardFilterState
}>()

const emit = defineEmits<{
  remove: [key: keyof DashboardFilterState]
  clearAll: []
}>()
</script>

<template>
  <div
    v-if="filters.workflowId || filters.departmentId || filters.extensionVersion || filters.installationId || filters.category || filters.status || filters.completeness || filters.weekday !== '' || filters.hour !== '' || filters.from.includes('T') || filters.to.includes('T')"
    class="chips-bar"
  >
    <span class="chips-label">当前筛选：</span>
    <span v-if="filters.from.includes('T') || filters.to.includes('T')" class="chip">
      精确时段：{{ filters.from || '—' }} ~ {{ filters.to || '—' }}
      <button type="button" aria-label="移除精确时段筛选" @click="emit('remove', 'from'); emit('remove', 'to')">×</button>
    </span>
    <span v-if="filters.weekday !== ''" class="chip">
      星期：{{ WEEKDAY_LABELS_ZH[Number(filters.weekday)] ?? filters.weekday }}
      <button type="button" aria-label="移除星期筛选" @click="emit('remove', 'weekday')">×</button>
    </span>
    <span v-if="filters.hour !== ''" class="chip">
      时段：{{ String(filters.hour).padStart(2, '0') }}:00–{{ String(Number(filters.hour) + 1).padStart(2, '0') }}:00
      <button type="button" aria-label="移除小时筛选" @click="emit('remove', 'hour')">×</button>
    </span>
    <span v-if="filters.workflowId" class="chip">
      工作流：{{ workflowLabel(filters.workflowId) }}
      <button type="button" aria-label="移除工作流筛选" @click="emit('remove', 'workflowId')">×</button>
    </span>
    <span v-if="filters.departmentId" class="chip">
      部门：{{ filters.departmentId === 'unassigned' ? '未分配部门' : filters.departmentId }}
      <button type="button" aria-label="移除部门筛选" @click="emit('remove', 'departmentId')">×</button>
    </span>
    <span v-if="filters.category" class="chip">
      分类：{{ filters.category }}
      <button type="button" aria-label="移除分类筛选" @click="emit('remove', 'category')">×</button>
    </span>
    <span v-if="filters.extensionVersion" class="chip">
      版本：{{ filters.extensionVersion }}
      <button type="button" aria-label="移除版本筛选" @click="emit('remove', 'extensionVersion')">×</button>
    </span>
    <span v-if="filters.installationId" class="chip">
      终端：{{ filters.installationId }}
      <button type="button" aria-label="移除终端筛选" @click="emit('remove', 'installationId')">×</button>
    </span>
    <span v-if="filters.status" class="chip">
      状态：{{ filters.status }}
      <button type="button" aria-label="移除状态筛选" @click="emit('remove', 'status')">×</button>
    </span>
    <span v-if="filters.completeness" class="chip">
      完整性：{{ filters.completeness }}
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
}

.chip button {
  background: transparent;
  border: 0;
  color: inherit;
  cursor: pointer;
  padding: 0 2px;
  font-size: 13px;
  line-height: 1;
}
</style>

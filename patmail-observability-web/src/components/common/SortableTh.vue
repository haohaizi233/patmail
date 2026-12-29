<script setup lang="ts">
import { computed } from 'vue'
import type { SortDirection } from '../../utils/table-sort'

const props = defineProps<{
  label: string
  sortKey: string
  activeKey: string
  activeDir: SortDirection
}>()

const emit = defineEmits<{ sort: [key: string] }>()

const isCurrent = computed(() => props.activeKey === props.sortKey && Boolean(props.activeDir))
const ariaSort = computed(() => {
  if (!isCurrent.value) return 'none'
  return props.activeDir === 'asc' ? 'ascending' : 'descending'
})
</script>

<template>
  <th :aria-sort="ariaSort">
    <button type="button" class="sort-btn" :class="{ active: isCurrent }" @click="emit('sort', sortKey)">
      <span>{{ label }}</span>
      <span class="sort-carets" aria-hidden="true">
        <span :class="{ on: isCurrent && activeDir === 'asc' }">▲</span>
        <span :class="{ on: isCurrent && activeDir === 'desc' }">▼</span>
      </span>
    </button>
  </th>
</template>

<style scoped>
.sort-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  border: 0;
  padding: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
}

.sort-btn:hover,
.sort-btn.active {
  color: var(--text-primary);
}

.sort-carets {
  display: inline-flex;
  flex-direction: column;
  font-size: 7px;
  line-height: 0.9;
  color: var(--text-muted);
}

.sort-carets .on {
  color: var(--brand-primary);
}
</style>

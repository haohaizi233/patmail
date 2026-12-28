<script setup lang="ts">
import { computed } from 'vue'
import type { WorkflowCatalogEntry } from '../../services/api'

const props = withDefaults(
  defineProps<{
    modelValue: string
    items: readonly WorkflowCatalogEntry[]
    allowAll?: boolean
    allLabel?: string
    placeholder?: string
  }>(),
  {
    allowAll: true,
    allLabel: '全部工作流',
    placeholder: '选择工作流',
  },
)

const emit = defineEmits<{ 'update:modelValue': [value: string] }>()

const sortedItems = computed(() =>
  [...props.items].sort((a, b) => (a.display_name || a.workflow_id).localeCompare(b.display_name || b.workflow_id, 'zh-CN')),
)
</script>

<template>
  <select
    class="field-select compact"
    :value="modelValue"
    :aria-label="placeholder"
    @change="emit('update:modelValue', ($event.target as HTMLSelectElement).value)"
  >
    <option v-if="allowAll" value="">{{ allLabel }}</option>
    <option v-for="wf in sortedItems" :key="wf.workflow_id" :value="wf.workflow_id">
      {{ wf.display_name || wf.workflow_id }}
    </option>
  </select>
</template>

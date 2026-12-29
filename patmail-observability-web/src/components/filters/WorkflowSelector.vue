<script setup lang="ts">
import { computed } from 'vue'
import { dedupeWorkflowCatalog, type WorkflowCatalogEntry } from '../../services/api'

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

const sortedItems = computed(() => {
  const unique = dedupeWorkflowCatalog(props.items).sort((a, b) =>
    (a.display_name || a.workflow_id).localeCompare(b.display_name || b.workflow_id, 'zh-CN'),
  )
  const nameCounts = new Map<string, number>()
  for (const item of unique) {
    const label = item.display_name || item.workflow_id
    nameCounts.set(label, (nameCounts.get(label) ?? 0) + 1)
  }
  return unique.map(item => {
    const label = item.display_name || item.workflow_id
    return {
      workflow_id: item.workflow_id,
      label: (nameCounts.get(label) ?? 0) > 1 ? `${label} (${item.workflow_id})` : label,
    }
  })
})
</script>

<template>
  <select
    class="field-select compact"
    style="max-width: 220px"
    :value="modelValue"
    :aria-label="placeholder"
    @change="emit('update:modelValue', ($event.target as HTMLSelectElement).value)"
  >
    <option v-if="allowAll" value="">{{ allLabel }}</option>
    <option v-for="wf in sortedItems" :key="wf.workflow_id" :value="wf.workflow_id">
      {{ wf.label }}
    </option>
  </select>
</template>

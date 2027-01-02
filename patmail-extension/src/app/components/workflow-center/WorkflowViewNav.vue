<script setup lang="ts">
export interface WorkflowNavItem {
  id: 'workspace' | 'classic' | 'all' | 'favorites' | 'designs'
  label: string
}

defineProps<{
  views: readonly WorkflowNavItem[]
  activeView: WorkflowNavItem['id']
  inCategory?: boolean
}>()

const emit = defineEmits<{
  select: [id: WorkflowNavItem['id']]
}>()
</script>

<template>
  <nav class="workflow-actions wfc-view-nav" aria-label="工作流视图">
    <button
      v-for="item in views"
      :key="item.id"
      type="button"
      class="workflow-button wfc-nav-btn"
      :data-nav-id="item.id"
      :aria-current="activeView === item.id && !inCategory ? 'page' : undefined"
      @click="emit('select', item.id)"
    >{{ item.label }}</button>
  </nav>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import ThemeSelect from '../../../shell/components/ThemeSelect.vue'
import type { WorkflowRegistry } from '../../../workflow/registry/types'
import type { PreferencePatch } from '../../../workflow/preferences/types'

const props = defineProps<{ registry: WorkflowRegistry; customers: readonly { id: string; name: string }[] }>()
const emit = defineEmits<{ apply: [patch: PreferencePatch] }>()
const dialog = ref<HTMLDialogElement | null>(null)
const role = ref('国内流程专员')
const customer = ref('')
const roles = ['国内流程专员', '涉外流程专员', '客户专案人员', '财务人员', '自定义工作台']
const roleOptions = roles.map(item => ({ value: item, label: item }))
const customerOptions = computed(() => [
  { value: '', label: '选择客户', disabled: true },
  ...props.customers.map(item => ({ value: item.id, label: item.name })),
])
const selected = computed(() => props.registry.workflows.filter(({ metadata }) =>
  role.value === '客户专案人员' ? metadata.customerIds.includes(customer.value) : metadata.applicableRoles.includes(role.value)))
const categoryIds = computed(() => [...new Set(selected.value.map(record => record.metadata.categoryId))])
const categoryNames = computed(() => categoryIds.value.map(id => props.registry.categories.find(category => category.id === id)?.name))

function apply(): void {
  if (role.value === '客户专案人员' && !customer.value) return
  emit('apply', {
    selectedRoleTemplate: role.value === '客户专案人员' ? `${role.value}:${customer.value}` : role.value,
    categoryOrder: categoryIds.value,
    pinnedWorkflowIds: selected.value.slice(0, 4).map(record => record.metadata.id)
  })
  dialog.value?.close()
}
defineExpose({ open: () => dialog.value?.showModal(), close: () => dialog.value?.close() })
</script>
<template>
  <dialog ref="dialog" class="workflow-template workflow-panel" aria-labelledby="workflow-template-title">
    <form @submit.prevent="apply">
      <h2 id="workflow-template-title">岗位模板</h2>
      <label class="workflow-field-stack">
        <span>岗位</span>
        <ThemeSelect v-model="role" :options="roleOptions" aria-label="岗位" />
      </label>
      <label v-if="role === '客户专案人员'" class="workflow-field-stack">
        <span>客户</span>
        <ThemeSelect v-model="customer" :options="customerOptions" aria-label="客户" placeholder="选择客户" />
      </label>
      <p>应用模板会替换分类顺序和置顶列表。</p>
      <p>优先分类 {{ categoryNames.join('、') || '默认顺序' }}</p>
      <p>置顶工具 {{ selected.slice(0, 4).map(record => record.metadata.title).join('、') || '无' }}</p>
      <div class="workflow-actions">
        <button type="button" class="workflow-button" @click="dialog?.close()">取消</button>
        <button type="submit" class="workflow-button" :disabled="role === '客户专案人员' && !customer">应用模板</button>
      </div>
    </form>
  </dialog>
</template>

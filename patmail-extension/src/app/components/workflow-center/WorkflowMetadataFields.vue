<script setup lang="ts">
import { computed } from 'vue'
import ThemeSelect from '../../../shell/components/ThemeSelect.vue'

const props = defineProps<{ categories: readonly { id: string; name: string }[]; disabled?: boolean }>()
const category = defineModel<string>('category', { required: true })
const customers = defineModel<string>('customers', { required: true })
const aliases = defineModel<string>('aliases', { required: true })

const categoryOptions = computed(() => props.categories.map(item => ({ value: item.id, label: item.name })))
</script>

<template>
  <div class="workflow-metadata-fields">
    <label>业务分类
      <ThemeSelect v-model="category" :options="categoryOptions" :disabled="disabled" aria-label="业务分类" />
    </label>
    <label>客户标签
      <input v-model="customers" maxlength="400" placeholder="用逗号分隔" :disabled="disabled" />
    </label>
    <label>检索别名
      <input v-model="aliases" maxlength="400" placeholder="用逗号分隔" :disabled="disabled" />
    </label>
  </div>
</template>

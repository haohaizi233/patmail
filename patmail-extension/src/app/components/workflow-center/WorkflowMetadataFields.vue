<script setup lang="ts">
defineProps<{ categories: readonly { id: string; name: string }[]; disabled?: boolean }>()
const category = defineModel<string>('category', { required: true })
const customers = defineModel<string>('customers', { required: true })
const aliases = defineModel<string>('aliases', { required: true })
</script>

<template>
  <div class="workflow-metadata-fields">
    <label>业务分类
      <select v-model="category" :disabled="disabled">
        <option v-for="item in categories" :key="item.id" :value="item.id">{{ item.name }}</option>
      </select>
    </label>
    <label>客户标签
      <input v-model="customers" maxlength="400" placeholder="用逗号分隔" :disabled="disabled" />
    </label>
    <label>检索别名
      <input v-model="aliases" maxlength="400" placeholder="用逗号分隔" :disabled="disabled" />
    </label>
  </div>
</template>

<script setup lang="ts">
defineProps<{
  active: boolean
}>()
</script>

<template>
  <div v-if="active" class="inline-refresh-bar" role="status" aria-label="正在后台更新数据" />
</template>

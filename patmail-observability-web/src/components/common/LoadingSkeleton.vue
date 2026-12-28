<script setup lang="ts">
withDefaults(
  defineProps<{
    rows?: number
    height?: string
  }>(),
  {
    rows: 4,
    height: '16px',
  },
)
</script>

<template>
  <div class="skel-wrap" aria-busy="true" aria-label="加载中">
    <div
      v-for="n in rows"
      :key="n"
      class="skeleton"
      :style="{ height, width: n === rows ? '62%' : '100%' }"
    />
  </div>
</template>

<style scoped>
.skel-wrap {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 8px 0;
}
</style>

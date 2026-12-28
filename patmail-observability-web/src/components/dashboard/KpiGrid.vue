<script setup lang="ts">
withDefaults(
  defineProps<{
    columns?: 5 | 6 | 'auto'
  }>(),
  {
    columns: 6,
  },
)
</script>

<template>
  <section :class="columns === 6 ? 'kpi-grid-6' : columns === 5 ? 'kpi-grid-5' : 'kpi-grid'">
    <slot />
  </section>
</template>

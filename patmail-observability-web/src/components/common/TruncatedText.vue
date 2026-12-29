<script setup lang="ts">
import CopyButton from './CopyButton.vue'

withDefaults(
  defineProps<{
    text: string
    displayText?: string
    maxWidth?: string
    lines?: 1 | 2
    mono?: boolean
    copyable?: boolean
  }>(),
  {
    displayText: '',
    maxWidth: '200px',
    lines: 1,
    mono: false,
    copyable: false,
  },
)
</script>

<template>
  <span class="trunc-wrap">
    <span
      class="trunc-text"
      :class="[lines === 2 ? 'line-clamp-2' : 'truncate', { mono }]"
      :style="{ maxWidth }"
      :title="text"
    >
      {{ displayText || text }}
    </span>
    <CopyButton v-if="copyable && text" :value="text" />
  </span>
</template>

<style scoped>
.trunc-wrap {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  max-width: 100%;
  vertical-align: middle;
}

.trunc-text {
  display: inline-block;
  min-width: 0;
}
</style>

<script setup lang="ts">
defineProps<{ label: string; first: boolean; last: boolean }>()
const emit = defineEmits<{ move: [delta: -1 | 1]; drag: [event: DragEvent]; end: [] }>()
</script>

<template>
  <div class="workflow-order" role="group" :aria-label="`调整${label}顺序`">
    <span class="workflow-grip" draggable="true" title="拖动排序" aria-hidden="true"
      @dragstart="emit('drag', $event)" @dragend="emit('end')">⠿</span>
    <button type="button" :aria-label="`上移${label}`" :disabled="first" @click="emit('move', -1)">↑</button>
    <button type="button" :aria-label="`下移${label}`" :disabled="last" @click="emit('move', 1)">↓</button>
  </div>
</template>

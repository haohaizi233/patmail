<script setup lang="ts">
defineProps<{ label: string; first: boolean; last: boolean; paginated?: boolean; sorting?: boolean }>()
const emit = defineEmits<{
  move: [delta: -1 | 1]
  edge: [target: 'start' | 'end']
  dragstart: [event: PointerEvent]
  dragkey: [event: KeyboardEvent]
}>()
</script>

<template>
  <div class="workflow-order" role="group" :aria-label="`调整${label}顺序`">
    <button
      type="button"
      class="workflow-grip"
      :class="{ 'is-sorting': sorting }"
      :aria-label="`拖动${label}排序（按空格使用方向键排序）`"
      @pointerdown="emit('dragstart', $event)"
      @keydown="emit('dragkey', $event)"
    >
      <svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true">
        <circle cx="5.2" cy="4" r="1.4" />
        <circle cx="10.8" cy="4" r="1.4" />
        <circle cx="5.2" cy="8" r="1.4" />
        <circle cx="10.8" cy="8" r="1.4" />
        <circle cx="5.2" cy="12" r="1.4" />
        <circle cx="10.8" cy="12" r="1.4" />
      </svg>
    </button>
    <button
      v-if="paginated"
      type="button"
      class="workflow-order-btn"
      :aria-label="`移至首位${label}`"
      :disabled="first"
      @click="emit('edge', 'start')"
    >
      <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M4 11l4-4 4 4M4 4h8" />
      </svg>
    </button>
    <button
      type="button"
      class="workflow-order-btn"
      :aria-label="`上移${label}`"
      :disabled="first"
      @click="emit('move', -1)"
    >
      <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M4 10l4-4 4 4" />
      </svg>
    </button>
    <button
      type="button"
      class="workflow-order-btn"
      :aria-label="`下移${label}`"
      :disabled="last"
      @click="emit('move', 1)"
    >
      <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M4 6l4 4 4-4" />
      </svg>
    </button>
    <button
      v-if="paginated"
      type="button"
      class="workflow-order-btn"
      :aria-label="`移至末位${label}`"
      :disabled="last"
      @click="emit('edge', 'end')"
    >
      <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M4 5l4 4 4-4M4 12h8" />
      </svg>
    </button>
  </div>
</template>

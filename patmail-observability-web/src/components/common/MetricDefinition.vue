<script setup lang="ts">
import { ref } from 'vue'

defineProps<{
  title: string
  definition: string
  denominator?: string
  note?: string
}>()

const open = ref(false)
</script>

<template>
  <span
    class="metric-def"
    @mouseenter="open = true"
    @mouseleave="open = false"
  >
    <button
      type="button"
      class="metric-def-btn"
      :aria-label="`${title} 指标口径说明`"
      @click.stop="open = !open"
      @blur="open = false"
    >
      ?
    </button>
    <div v-if="open" class="metric-def-pop" role="tooltip">
      <strong>{{ title }}</strong>
      <p>{{ definition }}</p>
      <p v-if="denominator" class="def-meta"><span>分母：</span>{{ denominator }}</p>
      <p v-if="note" class="def-meta"><span>说明：</span>{{ note }}</p>
    </div>
  </span>
</template>

<style scoped>
.metric-def {
  position: relative;
  display: inline-flex;
  align-items: center;
}

.metric-def-btn {
  width: 16px;
  height: 16px;
  border-radius: 50%;
  border: 1px solid var(--border-strong);
  background: var(--bg-subtle);
  color: var(--text-muted);
  font-size: 10px;
  font-weight: 700;
  line-height: 1;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
}

.metric-def-btn:hover {
  color: var(--brand-primary);
  border-color: var(--brand-border);
  background: var(--brand-soft);
}

.metric-def-pop {
  position: absolute;
  top: 22px;
  left: 50%;
  transform: translateX(-50%);
  width: 260px;
  padding: 10px 12px;
  background: var(--text-primary);
  color: #f8fafc;
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-md);
  font-size: 12px;
  line-height: 1.45;
  z-index: var(--z-popover);
  text-align: left;
  font-weight: 400;
}

.metric-def-pop strong {
  display: block;
  margin-bottom: 4px;
  color: #ffffff;
}

.metric-def-pop p {
  margin: 4px 0 0;
  color: #e2e8f0;
}

.def-meta span {
  color: #94a3b8;
}
</style>

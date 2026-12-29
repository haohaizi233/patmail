<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref } from 'vue'

defineProps<{
  title: string
  definition: string
  denominator?: string
  note?: string
}>()

const open = ref(false)
const btnRef = ref<HTMLButtonElement | null>(null)
const popRef = ref<HTMLDivElement | null>(null)
const popStyle = ref<Record<string, string>>({})

function updatePosition(): void {
  const btn = btnRef.value
  if (!btn || typeof window === 'undefined') return
  const rect = btn.getBoundingClientRect()
  const width = 264
  const pad = 12
  let left = rect.left + rect.width / 2 - width / 2
  left = Math.max(pad, Math.min(window.innerWidth - width - pad, left))
  const estimatedHeight = popRef.value?.offsetHeight || 110
  const showAbove = rect.bottom + estimatedHeight + 12 > window.innerHeight && rect.top > estimatedHeight + 12
  const top = showAbove ? rect.top - estimatedHeight - 8 : rect.bottom + 8
  popStyle.value = {
    position: 'fixed',
    top: `${Math.max(pad, top)}px`,
    left: `${left}px`,
    width: `${width}px`,
  }
}

async function show(): Promise<void> {
  open.value = true
  await nextTick()
  updatePosition()
  window.addEventListener('scroll', hide, true)
  window.addEventListener('resize', hide)
}

function hide(): void {
  if (!open.value) return
  open.value = false
  window.removeEventListener('scroll', hide, true)
  window.removeEventListener('resize', hide)
}

function toggle(): void {
  if (open.value) hide()
  else void show()
}

onBeforeUnmount(() => {
  window.removeEventListener('scroll', hide, true)
  window.removeEventListener('resize', hide)
})
</script>

<template>
  <span
    class="metric-def"
    @mouseenter="show"
    @mouseleave="hide"
  >
    <button
      ref="btnRef"
      type="button"
      class="metric-def-btn"
      :aria-label="`${title} 指标口径说明`"
      @click.stop="toggle"
      @blur="hide"
    >
      ?
    </button>
    <Teleport to="body">
      <div
        v-if="open"
        ref="popRef"
        class="metric-def-pop"
        :style="popStyle"
        role="tooltip"
      >
        <strong>{{ title }}</strong>
        <p>{{ definition }}</p>
        <p v-if="denominator" class="def-meta"><span>分母：</span>{{ denominator }}</p>
        <p v-if="note" class="def-meta"><span>说明：</span>{{ note }}</p>
      </div>
    </Teleport>
  </span>
</template>

<style scoped>
.metric-def {
  position: relative;
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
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
  padding: 10px 12px;
  background: var(--text-primary);
  color: #f8fafc;
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-md);
  font-size: 12px;
  line-height: 1.45;
  z-index: var(--z-tooltip);
  text-align: left;
  font-weight: 400;
  pointer-events: none;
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

<script setup lang="ts">
import { onBeforeUnmount, watch } from 'vue'
import { useToast, type ToastMessage } from '../../composables/useToast'

const { toasts, dismiss } = useToast()

const timers = new Map<number, ReturnType<typeof setTimeout>>()
const paused = new Set<number>()

function schedule(item: ToastMessage): void {
  if (timers.has(item.id) || paused.has(item.id) || item.durationMs <= 0) return
  const t = setTimeout(() => {
    timers.delete(item.id)
    dismiss(item.id)
  }, item.durationMs)
  timers.set(item.id, t)
}

function pause(id: number): void {
  paused.add(id)
  const t = timers.get(id)
  if (t) {
    clearTimeout(t)
    timers.delete(id)
  }
}

function resume(item: ToastMessage): void {
  paused.delete(item.id)
  schedule(item)
}

watch(
  toasts,
  list => {
    const alive = new Set(list.map(i => i.id))
    for (const [id, timer] of timers.entries()) {
      if (!alive.has(id)) {
        clearTimeout(timer)
        timers.delete(id)
      }
    }
    for (const item of list) {
      schedule(item)
    }
  },
  { immediate: true },
)

onBeforeUnmount(() => {
  for (const timer of timers.values()) clearTimeout(timer)
  timers.clear()
})
</script>

<template>
  <Teleport to="body">
    <div class="toast-host" aria-live="polite" aria-atomic="false">
      <TransitionGroup name="toast-slide">
        <div
          v-for="item in toasts"
          :key="item.id"
          class="toast-item"
          :class="item.tone"
          role="status"
          @mouseenter="pause(item.id)"
          @mouseleave="resume(item)"
        >
          <span class="toast-dot" aria-hidden="true" />
          <div class="toast-body">
            <strong v-if="item.title" class="toast-title">{{ item.title }}</strong>
            <span class="toast-msg">{{ item.message }}</span>
          </div>
          <button
            type="button"
            class="toast-close"
            aria-label="关闭通知"
            @click="dismiss(item.id)"
          >
            ×
          </button>
        </div>
      </TransitionGroup>
    </div>
  </Teleport>
</template>

<style scoped>
.toast-host {
  position: fixed;
  top: 16px;
  right: 16px;
  z-index: var(--z-toast);
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: min(360px, calc(100vw - 32px));
  pointer-events: none;
}

.toast-item {
  pointer-events: auto;
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 11px 12px;
  border-radius: var(--radius-lg);
  background: var(--bg-card);
  border: 1px solid var(--border-default);
  box-shadow: var(--shadow-md);
  font-size: 13px;
  color: var(--text-primary);
}

.toast-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  margin-top: 6px;
  flex-shrink: 0;
  background: var(--data-blue);
}

.toast-item.success { border-left: 3px solid var(--status-success); }
.toast-item.success .toast-dot { background: var(--status-success); }
.toast-item.warning { border-left: 3px solid var(--status-warn); }
.toast-item.warning .toast-dot { background: var(--status-warn); }
.toast-item.error { border-left: 3px solid var(--status-error); }
.toast-item.error .toast-dot { background: var(--status-error); }
.toast-item.info { border-left: 3px solid var(--data-blue); }

.toast-body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.toast-title {
  font-size: 12px;
  font-weight: 650;
  color: var(--text-primary);
}

.toast-msg {
  font-size: 12px;
  color: var(--text-secondary);
  line-height: 1.45;
  word-break: break-word;
}

.toast-close {
  border: 0;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  font-size: 16px;
  line-height: 1;
  padding: 0 2px;
  flex-shrink: 0;
}

.toast-close:hover {
  color: var(--text-primary);
}

.toast-slide-enter-active,
.toast-slide-leave-active {
  transition: opacity var(--motion-normal) var(--ease-standard), transform var(--motion-normal) var(--ease-standard);
}

.toast-slide-enter-from,
.toast-slide-leave-to {
  opacity: 0;
  transform: translateX(24px);
}
</style>

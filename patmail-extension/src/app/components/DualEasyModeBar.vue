<script setup lang="ts">
import type { CustomerMode } from '../../settings/customer-mode'
import type { DualSystemStatusSnapshot } from '../../shared/message'

const props = withDefaults(defineProps<{
  selectedMode: CustomerMode
  dualStatus: DualSystemStatusSnapshot | null
  checkingSystems?: boolean
  disabled?: boolean
  title?: string
  subtitle?: string
  showRefresh?: boolean
  modeStatusText: (mode: CustomerMode) => string
  isModeReady: (mode: CustomerMode) => boolean
}>(), {
  title: 'EASY 系统连接',
  subtitle: '自动静默检测大客户与中小客户登录状态，点击卡片切换工作流目标站点，不影响工作台全局账号。',
  showRefresh: true,
})

const emit = defineEmits<{
  switchMode: [mode: CustomerMode]
  openLogin: [mode: CustomerMode]
  refresh: []
}>()

function modeLabel(mode: CustomerMode): string {
  return mode === 'large' ? '大客户' : '中小客户'
}

function modeHost(mode: CustomerMode): string {
  const origin = props.dualStatus?.[mode]?.origin
  return origin ? origin.replace(/^https?:\/\//, '') : mode === 'large' ? '183.36.43.66:88' : '183.36.43.44:88'
}

function onSelect(mode: CustomerMode): void {
  if (props.disabled) return
  emit('switchMode', mode)
}
</script>

<template>
  <section class="dual-card" aria-label="EASY 站点切换">
    <div class="dual-card-head">
      <div>
        <h3>{{ title }}</h3>
        <p class="dual-muted">{{ subtitle }}</p>
      </div>
      <button
        v-if="showRefresh"
        type="button"
        class="btn btn-ghost"
        :disabled="disabled || checkingSystems"
        @click="emit('refresh')"
      >
        {{ checkingSystems ? '检测中…' : '刷新连接' }}
      </button>
    </div>

    <div class="dual-system-grid" role="radiogroup" aria-label="客户站点">
      <div
        v-for="mode in (['large', 'sme'] as const)"
        :key="mode"
        class="dual-system-item"
        :class="{ active: selectedMode === mode, ready: isModeReady(mode), disabled }"
        role="radio"
        :aria-checked="selectedMode === mode"
        :aria-disabled="disabled ? 'true' : undefined"
        :tabindex="disabled ? -1 : 0"
        @click="onSelect(mode)"
        @keydown.enter.prevent="onSelect(mode)"
        @keydown.space.prevent="onSelect(mode)"
      >
        <div class="dual-system-top">
          <span class="dual-system-name">{{ modeLabel(mode) }}</span>
          <span class="dual-dot" :class="{ ok: isModeReady(mode) }">
            {{ isModeReady(mode) ? '已连接' : '未连接' }}
          </span>
        </div>
        <div class="dual-system-host">{{ modeHost(mode) }}</div>
        <div class="dual-system-status">
          <span>{{ modeStatusText(mode) }}</span>
          <button
            v-if="!isModeReady(mode)"
            type="button"
            class="text-link"
            :disabled="disabled"
            @click.stop="emit('openLogin', mode)"
          >
            去登录
          </button>
        </div>
      </div>
    </div>

    <slot />
  </section>
</template>

<style scoped>
.dual-card {
  min-width: 0;
  max-width: 100%;
  box-sizing: border-box;
  padding: 16px;
  background: var(--surface-card, #fff);
  border: 1px solid var(--border, #ead9e2);
  border-radius: 16px;
}
.dual-card-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;
  margin-bottom: 12px;
}
h3 {
  margin: 0 0 4px;
  font-size: 16px;
}
.dual-muted {
  margin: 0;
  color: var(--text-muted, #645460);
  font-size: 13px;
}
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 6px 14px;
  min-height: 34px;
  border: 1px solid transparent;
  border-radius: 9px;
  font: inherit;
  font-size: 13px;
  white-space: nowrap;
  cursor: pointer;
}
.btn-ghost {
  background: var(--surface-card, #fff);
  border-color: var(--border, #ead9e2);
  color: inherit;
}
.btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.dual-system-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: 12px;
  min-width: 0;
  max-width: 100%;
}
.dual-system-item {
  padding: 12px 14px;
  border: 1px solid var(--border, #ead9e2);
  border-radius: 12px;
  background: var(--surface, #fff);
  cursor: pointer;
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}
.dual-system-item.active {
  border-color: var(--accent, #c52c67);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent, #c52c67) 18%, transparent);
}
.dual-system-item.disabled {
  opacity: 0.65;
  cursor: not-allowed;
}
.dual-system-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 4px;
}
.dual-system-name {
  font-weight: 700;
  font-size: 14px;
}
.dual-dot {
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 12px;
  background: #f3edf1;
  color: var(--text-muted, #645460);
}
.dual-dot.ok {
  background: #e8f7ef;
  color: #16794f;
}
.dual-system-host {
  font-size: 12px;
  color: var(--text-muted, #645460);
  margin-bottom: 6px;
}
.dual-system-status {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 13px;
}
.text-link {
  border: 0;
  padding: 0;
  background: transparent;
  color: var(--accent, #c52c67);
  font: inherit;
  cursor: pointer;
  text-decoration: underline;
}
.text-link:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
</style>

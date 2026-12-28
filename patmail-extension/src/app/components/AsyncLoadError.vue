<script setup lang="ts">
const props = withDefaults(defineProps<{
  title?: string
  message?: string
  stale?: boolean
  canRetry?: boolean
}>(), {
  title: undefined,
  message: '',
  stale: false,
  canRetry: false,
})

const emit = defineEmits<{
  reload: []
  retry: []
}>()

function handleReload(): void {
  emit('reload')
}
</script>

<template>
  <section class="async-load-error" role="alert">
    <div class="async-load-error__body">
      <h3 class="async-load-error__title">
        {{ props.title ?? (props.stale ? '插件已更新，请刷新工作台' : '页面模块加载失败') }}
      </h3>
      <p class="async-load-error__message">
        {{ props.message || (props.stale
          ? '检测到插件版本已更新或旧页面脚本已失效。刷新工作台即可恢复正常显示。'
          : '当前模块未能正常加载或渲染，可尝试重新加载或刷新整个工作台页面。') }}
      </p>
      <div class="async-load-error__actions">
        <button type="button" class="async-load-error__btn async-load-error__btn--primary" @click="handleReload">
          刷新工作台
        </button>
        <button
          v-if="props.canRetry"
          type="button"
          class="async-load-error__btn async-load-error__btn--ghost"
          @click="emit('retry')"
        >
          重试加载
        </button>
      </div>
    </div>
  </section>
</template>

<style scoped>
.async-load-error {
  padding: 24px;
  border: 1px solid var(--border, #ead9e2);
  border-radius: 16px;
  background: var(--surface-card, #fff);
}

.async-load-error__body {
  display: grid;
  gap: 10px;
  max-width: 560px;
}

.async-load-error__title {
  margin: 0;
  font-size: 16px;
  font-weight: 700;
  color: var(--text, #2f2430);
}

.async-load-error__message {
  margin: 0;
  font-size: 13px;
  line-height: 1.6;
  color: var(--text-muted, #645460);
  overflow-wrap: anywhere;
}

.async-load-error__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 4px;
}

.async-load-error__btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 34px;
  padding: 6px 14px;
  border: 1px solid transparent;
  border-radius: 9px;
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}

.async-load-error__btn--primary {
  background: var(--accent, #c52c67);
  color: #fff;
}

.async-load-error__btn--ghost {
  background: var(--surface-card, #fff);
  border-color: var(--border, #ead9e2);
  color: inherit;
}
</style>

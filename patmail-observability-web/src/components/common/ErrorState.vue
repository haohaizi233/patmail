<script setup lang="ts">
withDefaults(
  defineProps<{
    title?: string
    message?: string
    forbidden?: boolean
    retryable?: boolean
  }>(),
  {
    title: '',
    message: '请求失败，请稍后重试。',
    forbidden: false,
    retryable: true,
  },
)

const emit = defineEmits<{ retry: [] }>()
</script>

<template>
  <div class="error-state" :class="{ forbidden }" role="alert">
    <div class="error-title">{{ title || (forbidden ? '无访问权限' : '数据加载失败') }}</div>
    <p class="error-msg">{{ forbidden ? '当前账号角色无权查看该模块数据（服务端已拦截）。' : message }}</p>
    <button v-if="retryable && !forbidden" type="button" class="btn sm" @click="emit('retry')">
      重试
    </button>
  </div>
</template>

<style scoped>
.error-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 28px 20px;
  border: 1px dashed var(--status-error-border);
  border-radius: var(--radius-lg);
  background: var(--status-error-soft);
  text-align: center;
  gap: 8px;
}

.error-state.forbidden {
  border-color: var(--status-warn-border);
  background: var(--status-warn-soft);
}

.error-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--status-error-text);
}

.error-state.forbidden .error-title {
  color: var(--status-warn-text);
}

.error-msg {
  margin: 0;
  font-size: 12px;
  color: var(--text-secondary);
  max-width: 440px;
}
</style>

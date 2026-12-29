<script setup lang="ts">
import { onErrorCaptured, ref } from 'vue'
import ErrorState from './ErrorState.vue'

const errorMsg = ref('')

onErrorCaptured(err => {
  errorMsg.value = err instanceof Error ? err.message : '页面渲染发生未知异常'
  return false
})

function reset(): void {
  errorMsg.value = ''
}
</script>

<template>
  <ErrorState
    v-if="errorMsg"
    title="页面渲染异常"
    :message="errorMsg"
    @retry="reset"
  />
  <slot v-else />
</template>

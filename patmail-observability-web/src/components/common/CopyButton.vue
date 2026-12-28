<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'

const props = withDefaults(
  defineProps<{
    value: string
    label?: string
    copiedLabel?: string
  }>(),
  {
    label: '复制',
    copiedLabel: '已复制',
  },
)

const copied = ref(false)
let timer: ReturnType<typeof setTimeout> | null = null

async function doCopy(): Promise<void> {
  if (!props.value) return
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(props.value)
    } else {
      const ta = document.createElement('textarea')
      ta.value = props.value
      ta.setAttribute('readonly', '')
      ta.style.position = 'fixed'
      ta.style.left = '-9999px'
      document.body.appendChild(ta)
      ta.select()
      document.execCommand('copy')
      document.body.removeChild(ta)
    }
    copied.value = true
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      copied.value = false
      timer = null
    }, 1800)
  } catch {
    copied.value = false
  }
}

onBeforeUnmount(() => {
  if (timer) clearTimeout(timer)
})
</script>

<template>
  <button type="button" class="btn sm ghost copy-btn" :class="{ copied }" @click.stop="doCopy">
    {{ copied ? copiedLabel : label }}
  </button>
</template>

<style scoped>
.copy-btn.copied {
  color: var(--status-success-text);
  background: var(--status-success-soft);
}
</style>

<script setup lang="ts">
import { computed } from 'vue'
import type { ReleaseEffectiveState } from '../../../workflow/releases/contracts'

const props = defineProps<{
  effectiveState: 'none' | ReleaseEffectiveState | 'unknown'
  label?: string
  candidateVersion?: number
}>()

const toneClass = computed(() => {
  switch (props.effectiveState) {
    case 'qualified':
      return 'wfr-status-qualified'
    case 'stale':
      return 'wfr-status-stale'
    case 'revoked':
      return 'wfr-status-revoked'
    case 'blocked':
      return 'wfr-status-blocked'
    case 'unknown':
      return 'wfr-status-stale'
    default:
      return 'wfr-status-none'
  }
})

const displayText = computed(() => {
  if (props.label) return props.label
  switch (props.effectiveState) {
    case 'qualified':
      return '资格已通过 · 未授权执行'
    case 'stale':
      return '历史审核通过 · 当前已失效'
    case 'revoked':
      return '已撤销（不可恢复执行）'
    case 'blocked':
      return '审核阻断'
    case 'unknown':
      return '记录异常'
    default:
      return '尚无候选'
  }
})
</script>

<template>
  <span
    class="wfr-status-chip"
    :class="toneClass"
    :data-state="effectiveState"
    data-testid="design-release-status"
  >
    <span v-if="candidateVersion && candidateVersion > 0" class="wfr-status-ver">RC v{{ candidateVersion }}</span>
    <span>{{ displayText }}</span>
  </span>
</template>

<style scoped>
.wfr-status-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: 999px;
  line-height: 1.4;
}
.wfr-status-none {
  background: rgba(100, 116, 139, 0.14);
  color: #475569;
}
.wfr-status-qualified {
  background: rgba(13, 148, 136, 0.14);
  color: #0f766e;
}
.wfr-status-stale {
  background: rgba(217, 119, 6, 0.16);
  color: #b45309;
}
.wfr-status-revoked,
.wfr-status-blocked {
  background: rgba(220, 38, 38, 0.12);
  color: #b91c1c;
}
.wfr-status-ver {
  opacity: 0.85;
}
</style>

<script setup lang="ts">
import { computed } from 'vue'
import { statusLabelZh } from '../../utils/chart-format'

const props = defineProps<{
  status: string
  label?: string
}>()

const badgeClass = computed(() => {
  const s = props.status.toLowerCase()
  if (['success', 'succeeded', 'empty', 'completed', 'approved', 'resolved', 'healthy', 'complete', 'ok', 'active_used', 'improved'].includes(s)) return 'badge ok'
  if (['failed', 'sync_failed', 'error', 'critical', 'rejected', 'regressed', 'revoked', 'expired', 'unsupported'].includes(s)) return 'badge err'
  if (['partial', 'partial_success', 'paused_busy', 'retry_wait', 'cancelling', 'blocked', 'interrupted', 'open', 'investigating', 'draft', 'pending_review', 'delayed', 'stale', 'warning', 'missing_terminal', 'insufficient_sample'].includes(s)) return 'badge warn'
  if (['running', 'started', 'in_progress', 'leased', 'info'].includes(s)) return 'badge info'
  if (['queued', 'pending'].includes(s)) return 'badge brand'
  return 'badge neutral'
})

const text = computed(() => props.label || statusLabelZh(props.status))
</script>

<template>
  <span :class="badgeClass"><span class="status-dot" aria-hidden="true" />{{ text }}</span>
</template>

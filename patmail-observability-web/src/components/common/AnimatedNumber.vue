<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import { prefersReducedMotion } from '../../utils/chart-format'
import { formatTweenedValue, parseAnimatableValue } from '../../utils/number-tween'

const props = withDefaults(
  defineProps<{
    value: string | number
    durationMs?: number
  }>(),
  {
    durationMs: 380,
  },
)

const displayText = ref(String(props.value))
let lastNumeric: number | null = parseAnimatableValue(props.value)?.target ?? null
let rafId: number | null = null

function cancel(): void {
  if (rafId !== null) {
    cancelAnimationFrame(rafId)
    rafId = null
  }
}

watch(
  () => props.value,
  next => {
    cancel()
    const parsed = parseAnimatableValue(next)
    if (!parsed) {
      lastNumeric = null
      displayText.value = String(next)
      return
    }
    // Immediate first render when transitioning from placeholder/empty; animate on subsequent updates.
    if (lastNumeric === null || lastNumeric === parsed.target || prefersReducedMotion() || props.durationMs <= 0) {
      lastNumeric = parsed.target
      displayText.value = String(next)
      return
    }
    const startVal = lastNumeric
    const delta = parsed.target - startVal
    const startTime = performance.now()
    const duration = props.durationMs

    const tick = (now: number) => {
      const t = Math.min(1, (now - startTime) / duration)
      // easeOutCubic
      const eased = 1 - Math.pow(1 - t, 3)
      const current = startVal + delta * eased
      displayText.value = t >= 1 ? String(next) : formatTweenedValue(parsed, current)
      if (t < 1) {
        rafId = requestAnimationFrame(tick)
      } else {
        lastNumeric = parsed.target
        rafId = null
      }
    }
    rafId = requestAnimationFrame(tick)
  },
)

onBeforeUnmount(() => cancel())
</script>

<template>{{ displayText }}</template>

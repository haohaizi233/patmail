import { onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue'

export interface UsePollingOptions {
  intervalMs: Ref<number>
  pauseWhenHidden?: boolean
  enabled?: Ref<boolean>
}

/**
 * Reusable polling helper with visibility pause, exponential backoff on failure,
 * and automatic cleanup. Defaults to disabled when intervalMs <= 0.
 */
export function usePolling(task: () => Promise<unknown> | void, options: UsePollingOptions) {
  const { intervalMs, pauseWhenHidden = true, enabled } = options
  const consecutiveFailures = ref(0)
  const isRunning = ref(false)
  let timer: ReturnType<typeof setTimeout> | null = null
  let disposed = false

  function clearTimer(): void {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
  }

  function shouldPoll(): boolean {
    if (disposed) return false
    if (enabled && !enabled.value) return false
    if (intervalMs.value <= 0) return false
    if (pauseWhenHidden && typeof document !== 'undefined' && document.hidden) return false
    return true
  }

  function nextDelay(): number {
    const base = Math.max(1000, intervalMs.value)
    if (consecutiveFailures.value <= 0) return base
    return Math.min(base * Math.pow(2, Math.min(consecutiveFailures.value, 4)), 5 * 60_000)
  }

  function schedule(): void {
    clearTimer()
    if (!shouldPoll()) return
    timer = setTimeout(async () => {
      if (!shouldPoll()) return
      isRunning.value = true
      try {
        await task()
        consecutiveFailures.value = 0
      } catch {
        consecutiveFailures.value += 1
      } finally {
        isRunning.value = false
        schedule()
      }
    }, nextDelay())
  }

  function onVisibilityChange(): void {
    if (typeof document === 'undefined') return
    if (document.hidden) {
      clearTimer()
    } else if (shouldPoll()) {
      consecutiveFailures.value = 0
      void Promise.resolve(task())
      schedule()
    }
  }

  watch([intervalMs, ...(enabled ? [enabled] : [])], () => {
    consecutiveFailures.value = 0
    schedule()
  })

  onMounted(() => {
    if (pauseWhenHidden && typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }
    schedule()
  })

  onBeforeUnmount(() => {
    disposed = true
    clearTimer()
    if (pauseWhenHidden && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  })

  return {
    consecutiveFailures,
    isRunning,
    restart: schedule,
    stop: clearTimer,
  }
}

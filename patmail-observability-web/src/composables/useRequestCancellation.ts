import { onBeforeUnmount } from 'vue'

/**
 * Manages per-slot AbortControllers with monotonic sequence guard
 * so stale responses never overwrite newer requests.
 */
export function useRequestCancellation() {
  const controllers = new Map<string, AbortController>()
  const sequences = new Map<string, number>()

  function begin(key = 'default'): { signal: AbortSignal; isCurrent: () => boolean } {
    const prev = controllers.get(key)
    if (prev) prev.abort()
    const ctrl = new AbortController()
    controllers.set(key, ctrl)
    const seq = (sequences.get(key) ?? 0) + 1
    sequences.set(key, seq)
    return {
      signal: ctrl.signal,
      isCurrent: () => sequences.get(key) === seq && !ctrl.signal.aborted,
    }
  }

  function cancel(key?: string): void {
    if (key) {
      const prev = controllers.get(key)
      if (prev) {
        prev.abort()
        controllers.delete(key)
      }
      sequences.set(key, (sequences.get(key) ?? 0) + 1)
      return
    }
    for (const ctrl of controllers.values()) {
      ctrl.abort()
    }
    controllers.clear()
    for (const k of sequences.keys()) {
      sequences.set(k, (sequences.get(k) ?? 0) + 1)
    }
  }

  onBeforeUnmount(() => cancel())

  return { begin, cancel }
}

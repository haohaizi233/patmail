export interface TransitionBarrierTarget {
  element: HTMLElement | null
  property?: string
  durationMs: number
}

export interface TransitionBarrierOptions {
  signal?: AbortSignal
  reducedMotion?: boolean
  timeoutPaddingMs?: number
}

/**
 * Wait until every registered CSS transition target completes (`transitionend` or
 * `transitioncancel`) or its bounded fallback timeout expires. Resolving early when a
 * single faster element (e.g. a 240ms overlay) finishes while a 320ms cross-row sibling
 * is still animating is explicitly prevented via `Promise.allSettled`.
 */
export function waitForTransitionBarrier(
  targets: readonly TransitionBarrierTarget[],
  options: TransitionBarrierOptions = {}
): Promise<void> {
  if (
    options.reducedMotion ||
    options.signal?.aborted ||
    (typeof document !== 'undefined' && document.visibilityState === 'hidden')
  ) {
    return Promise.resolve()
  }

  const activeTargets = targets.filter(
    (target): target is TransitionBarrierTarget & { element: HTMLElement } =>
      Boolean(target.element && target.element.isConnected && target.durationMs > 0)
  )
  if (!activeTargets.length) return Promise.resolve()

  const paddingMs = options.timeoutPaddingMs ?? 80
  const promises = activeTargets.map(
    target =>
      new Promise<void>(resolve => {
        const el = target.element
        const property = target.property ?? 'transform'
        let done = false

        const cleanup = () => {
          if (done) return
          done = true
          clearTimeout(timer)
          el.removeEventListener('transitionend', onTransitionDone)
          el.removeEventListener('transitioncancel', onTransitionDone)
          options.signal?.removeEventListener('abort', cleanup)
          resolve()
        }

        const onTransitionDone = (event: TransitionEvent) => {
          if (event.target === el && event.propertyName === property) {
            cleanup()
          }
        }

        const timer = setTimeout(cleanup, target.durationMs + paddingMs)
        el.addEventListener('transitionend', onTransitionDone)
        el.addEventListener('transitioncancel', onTransitionDone)
        options.signal?.addEventListener('abort', cleanup, { once: true })
      })
  )

  return Promise.allSettled(promises).then(() => undefined)
}

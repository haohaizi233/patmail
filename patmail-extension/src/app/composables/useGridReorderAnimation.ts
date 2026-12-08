import { nextTick, onBeforeUnmount, ref, type Ref } from 'vue'
import { acquireHintSuppression } from '../../shell/components/hint'

export interface ReorderAnimationRequest {
  activeId: string
  previousOrder: string[]
  nextOrder: string[]
  reason: 'button' | 'keyboard' | 'edge'
}

interface ActiveAnim {
  el: HTMLElement
  animation: Animation
  prevZIndex: string
  prevWillChange: string
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true
}

export function useGridReorderAnimation(container: Ref<HTMLElement | null>) {
  const isReorderAnimating = ref(false)
  let animToken = 0
  let running: ActiveAnim[] = []
  let releaseHint: (() => void) | null = null

  function clearSuppression(): void {
    releaseHint?.()
    releaseHint = null
  }

  function clearRunningStyles(): void {
    for (const item of running) {
      item.el.style.zIndex = item.prevZIndex
      item.el.style.willChange = item.prevWillChange
      try {
        item.animation.cancel()
      } catch {
        /* ignore */
      }
    }
    running = []
  }

  function cancelReorderAnimation(): void {
    animToken += 1
    clearRunningStyles()
    clearSuppression()
    isReorderAnimating.value = false
  }

  function measureRects(root: HTMLElement): Map<string, DOMRect> {
    const map = new Map<string, DOMRect>()
    for (const el of root.querySelectorAll<HTMLElement>('[data-drag-id]')) {
      const id = el.dataset.dragId
      if (id) map.set(id, el.getBoundingClientRect())
    }
    return map
  }

  async function animateReorder(
    request: ReorderAnimationRequest,
    applyOrder: () => void | Promise<void>
  ): Promise<void> {
    const token = ++animToken
    const root = container.value
    if (!root) {
      await applyOrder()
      return
    }

    // Suppress hover hints during programmatic swap and capture live mid-flight coordinates.
    clearSuppression()
    releaseHint = acquireHintSuppression(root)
    const firstRects = measureRects(root)

    // Cancel prior animations cleanly AFTER reading live visual coordinates so redirection
    // starts smoothly from the current interpolated position.
    clearRunningStyles()

    await applyOrder()
    await nextTick()
    if (token !== animToken) return

    if (prefersReducedMotion()) {
      clearSuppression()
      isReorderAnimating.value = false
      return
    }

    const lastRects = measureRects(root)
    const nextRunning: ActiveAnim[] = []
    const settledPromises: Array<Promise<unknown>> = []

    for (const el of root.querySelectorAll<HTMLElement>('[data-drag-id]')) {
      const id = el.dataset.dragId
      if (!id || typeof el.animate !== 'function') continue
      const first = firstRects.get(id)
      const last = lastRects.get(id)
      if (!first || !last) continue
      const dx = first.left - last.left
      const dy = first.top - last.top
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue

      const isActive = id === request.activeId
      const isCrossRow =
        Math.abs(dy) > Math.max(24, last.height * 0.45) &&
        Math.abs(dx) > Math.max(24, last.width * 0.45)
      const duration = isCrossRow || request.reason === 'edge' ? 320 : 260

      const prevZIndex = el.style.zIndex
      const prevWillChange = el.style.willChange
      el.style.willChange = 'transform'
      if (isActive) el.style.zIndex = '10'

      const keyframes: Keyframe[] = isActive
        ? [
            { transform: `translate3d(${dx}px, ${dy}px, 0) scale(1)` },
            {
              transform: `translate3d(${dx * 0.45}px, ${dy * 0.45 - (isCrossRow ? 10 : 4)}px, 0) scale(1.022)`,
              offset: 0.48,
            },
            { transform: 'translate3d(0px, 0px, 0) scale(1)' },
          ]
        : isCrossRow
          ? [
              { transform: `translate3d(${dx}px, ${dy}px, 0)` },
              { transform: `translate3d(${dx * 0.5}px, ${dy * 0.5 + 8}px, 0)`, offset: 0.5 },
              { transform: 'translate3d(0px, 0px, 0)' },
            ]
          : [
              { transform: `translate3d(${dx}px, ${dy}px, 0)` },
              { transform: 'translate3d(0px, 0px, 0)' },
            ]

      const animation = el.animate(keyframes, {
        duration,
        easing: 'cubic-bezier(0.2, 0.75, 0.2, 1)',
        fill: 'none',
      })
      nextRunning.push({ el, animation, prevZIndex, prevWillChange })
      settledPromises.push(animation.finished.catch(() => undefined))
    }

    if (!nextRunning.length) {
      clearSuppression()
      isReorderAnimating.value = false
      return
    }

    running = nextRunning
    isReorderAnimating.value = true

    await Promise.all(settledPromises)
    if (token !== animToken) return

    for (const item of nextRunning) {
      item.el.style.zIndex = item.prevZIndex
      item.el.style.willChange = item.prevWillChange
    }
    running = []
    clearSuppression()
    isReorderAnimating.value = false
  }

  onBeforeUnmount(cancelReorderAnimation)

  return {
    isReorderAnimating,
    animateReorder,
    cancelReorderAnimation,
  }
}

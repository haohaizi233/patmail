import { afterEach, describe, expect, it, vi } from 'vitest'
import { waitForTransitionBarrier } from '../../../src/app/composables/dragAnimationBarrier'

function dispatchTransition(el: HTMLElement, type: 'transitionend' | 'transitioncancel', propertyName = 'transform'): void {
  const event = new Event(type, { bubbles: true }) as TransitionEvent
  Object.defineProperty(event, 'propertyName', { value: propertyName })
  el.dispatchEvent(event)
}

describe('animation completion barrier (waitForTransitionBarrier)', () => {
  afterEach(() => {
    document.body.innerHTML = ''
    vi.useRealTimers()
  })

  it('waits for the slowest target (320ms cross-row sibling) even after 240ms overlay completes', async () => {
    const overlay = document.createElement('div')
    const siblingA = document.createElement('div')
    const siblingB = document.createElement('div')
    document.body.append(overlay, siblingA, siblingB)

    let resolved = false
    const barrier = waitForTransitionBarrier([
      { element: overlay, durationMs: 240 },
      { element: siblingA, durationMs: 260 },
      { element: siblingB, durationMs: 320 },
    ]).then(() => {
      resolved = true
    })

    // Overlay finishes at 240ms -> barrier must NOT resolve yet
    dispatchTransition(overlay, 'transitionend', 'transform')
    await Promise.resolve()
    expect(resolved).toBe(false)

    // Sibling A finishes at 260ms -> barrier must still wait for sibling B (320ms)
    dispatchTransition(siblingA, 'transitionend', 'transform')
    await Promise.resolve()
    expect(resolved).toBe(false)

    // Unrelated property transition on siblingB must be ignored
    dispatchTransition(siblingB, 'transitionend', 'opacity')
    await Promise.resolve()
    expect(resolved).toBe(false)

    // Sibling B transform finishes -> barrier resolves cleanly
    dispatchTransition(siblingB, 'transitionend', 'transform')
    await barrier
    expect(resolved).toBe(true)
  })

  it('handles transitioncancel, zero-duration, reduced-motion, disconnected elements, abort signal, and timeout fallback', async () => {
    const el = document.createElement('div')
    document.body.appendChild(el)

    // Zero duration & reduced-motion resolve immediately
    await waitForTransitionBarrier([{ element: el, durationMs: 0 }])
    await waitForTransitionBarrier([{ element: el, durationMs: 320 }], { reducedMotion: true })

    // Disconnected element is skipped
    const detached = document.createElement('div')
    await waitForTransitionBarrier([{ element: detached, durationMs: 320 }])

    // transitioncancel resolves cleanly
    const cancelBarrier = waitForTransitionBarrier([{ element: el, durationMs: 260 }])
    dispatchTransition(el, 'transitioncancel', 'transform')
    await cancelBarrier

    // AbortController resolves immediately without waiting for timeout
    const controller = new AbortController()
    const abortBarrier = waitForTransitionBarrier([{ element: el, durationMs: 5000 }], { signal: controller.signal })
    controller.abort()
    await abortBarrier

    // Timeout fallback prevents permanent settling if transitionend never fires
    vi.useFakeTimers()
    let timedOut = false
    const fallbackBarrier = waitForTransitionBarrier([{ element: el, durationMs: 260 }], { timeoutPaddingMs: 60 }).then(
      () => {
        timedOut = true
      }
    )
    await vi.advanceTimersByTimeAsync(319)
    expect(timedOut).toBe(false)
    await vi.advanceTimersByTimeAsync(2)
    await fallbackBarrier
    expect(timedOut).toBe(true)
  })
})

import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, nextTick, ref } from 'vue'
import { useRealtimeGridDrag } from '../../../src/app/composables/useRealtimeGridDrag'
import type { SortTransaction } from '../../../src/workflow/drag/types'

function pointerEvent(type: string, opts: Partial<PointerEventInit> = {}): PointerEvent {
  return new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    button: 0,
    pointerId: 1,
    clientX: 0,
    clientY: 0,
    ...opts,
  })
}

describe('useRealtimeGridDrag sort transaction & barrier coupling', () => {
  afterEach(() => {
    document.body.innerHTML = ''
    vi.restoreAllMocks()
  })

  function mountGridHarness() {
    const commits: Array<{ movedId: string; order: string[] }> = []
    const transactions: SortTransaction[] = []
    const order = ref(['a', 'b', 'c'])
    const container = ref<HTMLElement | null>(null)
    let dragApi!: ReturnType<typeof useRealtimeGridDrag>

    const Comp = defineComponent({
      setup() {
        const drag = useRealtimeGridDrag({
          groupId: 'pinned',
          container,
          getOrder: () => order.value,
          isEnabled: () => true,
          onCommit: (movedId, next) => {
            commits.push({ movedId, order: next })
            order.value = next
          },
          onTransaction: tx => transactions.push(tx),
        })
        dragApi = drag
        return { container, drag, order }
      },
      template: `
        <div ref="container" class="wfc-grid-host">
          <div class="ocean-grid">
            <div v-for="id in order" :key="id" :data-drag-id="id" class="wfc-drag-slot">
              <button class="workflow-grip" @pointerdown="drag.onHandlePointerDown($event, id)" @keydown="drag.onHandleKeyDown($event, id)">{{ id }}</button>
            </div>
          </div>
        </div>
      `,
    })

    const mountPoint = document.createElement('div')
    document.body.appendChild(mountPoint)
    const app = createApp(Comp)
    app.mount(mountPoint)

    const hostEl = mountPoint.querySelector('.wfc-grid-host') as HTMLElement
    const gridEl = hostEl.querySelector('.ocean-grid') as HTMLElement
    vi.spyOn(gridEl, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 640, 140))

    const rects: Record<string, DOMRect> = {
      a: new DOMRect(0, 0, 200, 140),
      b: new DOMRect(220, 0, 200, 140),
      c: new DOMRect(440, 0, 200, 140),
    }
    for (const id of ['a', 'b', 'c']) {
      const slot = hostEl.querySelector(`[data-drag-id="${id}"]`) as HTMLElement
      vi.spyOn(slot, 'getBoundingClientRect').mockImplementation(() => rects[id])
    }

    return { unmount: () => app.unmount(), hostEl, drag: dragApi, commits, transactions, order }
  }

  it('commits synchronously once on valid pointerup before settle ends, and never commits during pointermove or flush', async () => {
    const { unmount, hostEl, drag, commits, transactions } = mountGridHarness()
    const gripA = hostEl.querySelector('[data-drag-id="a"] .workflow-grip') as HTMLElement

    // Start pointerdown on slot a center (100, 70)
    gripA.dispatchEvent(pointerEvent('pointerdown', { clientX: 100, clientY: 70 }))
    expect(drag.phase.value).toBe('armed')

    // Move past 5px threshold into slot c (540, 70)
    window.dispatchEvent(pointerEvent('pointermove', { clientX: 120, clientY: 70 }))
    await nextTick()
    expect(drag.phase.value).toBe('dragging')

    window.dispatchEvent(pointerEvent('pointermove', { clientX: 540, clientY: 70 }))
    await new Promise(resolve => requestAnimationFrame(() => resolve(undefined)))
    expect(commits.length).toBe(0)

    // Pointerup at slot c -> commits immediately BEFORE settling finishes!
    window.dispatchEvent(pointerEvent('pointerup', { clientX: 540, clientY: 70 }))
    expect(drag.phase.value).toBe('settling')
    expect(commits).toEqual([{ movedId: 'a', order: ['b', 'c', 'a'] }])
    expect(transactions).toHaveLength(1)
    expect(transactions[0].source).toBe('pointer')

    // Flushing during settling must NOT double-commit
    drag.flushPendingSort()
    expect(commits).toHaveLength(1)
    expect(drag.phase.value).toBe('idle')

    unmount()
  })

  it('cancels with zero commits when dropped outside container bounds', async () => {
    const { unmount, hostEl, commits, transactions } = mountGridHarness()
    const gripA = hostEl.querySelector('[data-drag-id="a"] .workflow-grip') as HTMLElement

    gripA.dispatchEvent(pointerEvent('pointerdown', { clientX: 100, clientY: 70 }))
    window.dispatchEvent(pointerEvent('pointermove', { clientX: 120, clientY: 70 }))
    window.dispatchEvent(pointerEvent('pointermove', { clientX: 540, clientY: 70 }))
    await new Promise(resolve => requestAnimationFrame(() => resolve(undefined)))

    // Drag outside container bounds (y = 500, well outside 0..140 + 48 tolerance) and release
    window.dispatchEvent(pointerEvent('pointermove', { clientX: 540, clientY: 500 }))
    await new Promise(resolve => requestAnimationFrame(() => resolve(undefined)))
    window.dispatchEvent(pointerEvent('pointerup', { clientX: 540, clientY: 500 }))
    await nextTick()

    expect(commits).toHaveLength(0)
    expect(transactions).toHaveLength(0)
    unmount()
  })
})

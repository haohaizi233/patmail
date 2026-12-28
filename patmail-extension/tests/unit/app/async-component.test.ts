import { createApp, defineComponent, h, nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../src/shell/components/PageHead.vue', () => ({
  default: defineComponent({
    name: 'PageHeadStub',
    props: { title: { type: String, default: '' }, desc: { type: String, default: '' }, art: { type: String, default: '' } },
    setup(props, { slots }) {
      return () => h('header', { class: 'page-head-stub' }, [h('h2', props.title), slots.default?.()])
    },
  }),
}))

vi.mock('../../../src/app/components/DocsMarkdown.vue', () => ({
  default: defineComponent({
    name: 'DocsMarkdownStub',
    props: { source: { type: String, default: '' } },
    setup(props) {
      return () => h('div', { class: 'docs-md-stub' }, props.source)
    },
  }),
}))

import WorkflowWorkspace from '../../../src/app/components/WorkflowWorkspace.vue'
import {
  defineResilientAsyncComponent,
  installStaleChunkGuard,
  isStaleChunkError,
  STALE_CHUNK_COOLDOWN_MS,
  STALE_CHUNK_RELOAD_KEY,
  tryStaleChunkReloadOnce,
} from '../../../src/app/utils/async-component'

async function flushAsync(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>()
  return {
    get length() { return map.size },
    clear() { map.clear() },
    getItem(key: string) { return map.get(key) ?? null },
    key(index: number) { return Array.from(map.keys())[index] ?? null },
    removeItem(key: string) { map.delete(key) },
    setItem(key: string, value: string) { map.set(key, String(value)) },
  }
}

describe('async-component resilience', () => {
  let host: HTMLDivElement

  beforeEach(() => {
    host = document.createElement('div')
    document.body.appendChild(host)
    window.sessionStorage.clear()
  })

  afterEach(() => {
    host.remove()
    window.sessionStorage.clear()
    vi.restoreAllMocks()
  })

  it('recognizes stale chunk errors and rejects ordinary errors', () => {
    expect(isStaleChunkError(new TypeError('Failed to fetch dynamically imported module: chrome-extension://x/chunks/Foo.js'))).toBe(true)
    expect(isStaleChunkError(new TypeError('Importing a module script failed.'))).toBe(true)
    expect(isStaleChunkError(new Error('error loading dynamically imported module'))).toBe(true)
    expect(isStaleChunkError(new SyntaxError("The requested module './message.js' does not provide an export named 'Er'"))).toBe(true)
    expect(isStaleChunkError(Object.assign(new Error('boom'), { name: 'ChunkLoadError' }))).toBe(true)
    expect(isStaleChunkError(new Error('Loading chunk 12 failed.'))).toBe(true)

    expect(isStaleChunkError(new Error('Network timeout'))).toBe(false)
    expect(isStaleChunkError(new Error('Invalid query'))).toBe(false)
    expect(isStaleChunkError(null)).toBe(false)
  })

  it('enforces cooldown in tryStaleChunkReloadOnce to prevent reload loops', () => {
    const storage = createMemoryStorage()
    const reload = vi.fn()
    let time = 100_000

    expect(tryStaleChunkReloadOnce({ storage, reload, now: () => time })).toBe(true)
    expect(reload).toHaveBeenCalledTimes(1)
    expect(storage.getItem(STALE_CHUNK_RELOAD_KEY)).toBe(String(time))

    // Within cooldown: blocked
    time += STALE_CHUNK_COOLDOWN_MS - 1
    expect(tryStaleChunkReloadOnce({ storage, reload, now: () => time })).toBe(false)
    expect(reload).toHaveBeenCalledTimes(1)

    // After cooldown: allowed again
    time += 1
    expect(tryStaleChunkReloadOnce({ storage, reload, now: () => time })).toBe(true)
    expect(reload).toHaveBeenCalledTimes(2)
  })

  it('renders AsyncLoadError instead of blank when loader rejects with non-stale error', async () => {
    const Failing = defineResilientAsyncComponent(
      () => Promise.reject(new Error('模组初始化异常')),
      { label: '法条备注' },
    )
    const app = createApp(Failing)
    app.mount(host)
    await flushAsync()

    expect(host.textContent).toContain('「法条备注」加载失败')
    expect(host.textContent).toContain('模组初始化异常')
    expect(host.querySelector('button')?.textContent?.trim()).toBe('刷新工作台')
    app.unmount()
  })

  it('attempts reload once on stale chunk error and shows error card when on cooldown', async () => {
    // Put sessionStorage on cooldown so jsdom does not try to actually navigate/reload.
    window.sessionStorage.setItem(STALE_CHUNK_RELOAD_KEY, String(Date.now()))

    const Stale = defineResilientAsyncComponent(
      () => Promise.reject(new SyntaxError("The requested module './message.js' does not provide an export named 'Er'")),
      { label: '引用法条自动备注' },
    )
    const app = createApp(Stale)
    app.mount(host)
    await flushAsync()

    expect(host.textContent).toContain('「引用法条自动备注」脚本已过期，请刷新工作台')
    expect(host.textContent).toContain('检测到插件版本已更新或旧页面脚本已失效')
    expect(host.querySelector('button')?.textContent?.trim()).toBe('刷新工作台')
    app.unmount()
  })

  it('installStaleChunkGuard attaches and cleans up vite:preloadError listener', () => {
    window.sessionStorage.setItem(STALE_CHUNK_RELOAD_KEY, String(Date.now()))
    const addSpy = vi.spyOn(window, 'addEventListener')
    const removeSpy = vi.spyOn(window, 'removeEventListener')
    const dispose = installStaleChunkGuard(window)
    expect(addSpy).toHaveBeenCalledWith('vite:preloadError', expect.any(Function))
    dispose()
    expect(removeSpy).toHaveBeenCalledWith('vite:preloadError', expect.any(Function))
  })

  it('WorkflowWorkspace catches slot setup errors and recovers on retry', async () => {
    let shouldFail = true
    const FlakyChild = defineComponent({
      name: 'FlakyChild',
      setup() {
        if (shouldFail) {
          throw new Error('子页面渲染异常')
        }
        return () => h('div', { class: 'recovered-ok' }, '恢复成功')
      },
    })

    const app = createApp(defineComponent({
      setup() {
        return () => h(WorkflowWorkspace, {
          workflowId: 'test-wf',
          title: '测试工作流',
          active: true,
          view: 'use',
          showGuide: false,
          showUse: true,
        }, {
          default: () => h(FlakyChild),
        })
      },
    }))
    app.mount(host)
    await flushAsync()

    expect(host.textContent).toContain('页面模块加载失败')
    expect(host.textContent).toContain('子页面渲染异常')

    shouldFail = false
    const buttons = Array.from(host.querySelectorAll('button'))
    const retryBtn = buttons.find(btn => btn.textContent?.trim() === '重试加载')
    expect(retryBtn).toBeTruthy()
    retryBtn?.click()
    await flushAsync()

    expect(host.querySelector('.recovered-ok')?.textContent).toBe('恢复成功')
    app.unmount()
  })
})

import { createApp, nextTick, type App } from 'vue'
import { afterEach, expect, it, vi } from 'vitest'
import MismatchCheckWorkflowPage from '../../src/app/pages/MismatchCheckWorkflowPage.vue'
import { topProgress } from '../../src/app/composables/useTopProgress'
import { MessageType, type BackgroundResponse } from '../../src/shared/message'
import { sendToBackground } from '../../src/utils/runtime'

vi.mock('../../src/utils/runtime', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/utils/runtime')>(),
  sendToBackground: vi.fn()
}))

// The runtime boundary only needs fields read by the bridge and the page.
const workspaceReply = (payload: Record<string, unknown>) => ({
  type: MessageType.WorkspaceResult, payload: { ok: true, ...payload }
}) as BackgroundResponse
const dictionaryReply = (data: unknown) => workspaceReply({
  forwarded: { type: MessageType.DictionaryResult, payload: { ok: true, data } }
})
const option = (value: string, label: string) => ({ options: [{ value, label }] })
const basic = dictionaryReply({
  kind: 'basic',
  dictionaries: {
    caseType: option('P', '专利'),
    country: option('CN', '中国'),
    ctrlProc: option('NEW', '新申请'),
    procStatus: option('FS', '完成')
  }
})
const fileType = dictionaryReply({
  kind: 'fileType', nodes: [{ id: 'DOC', name: '新申请文档(666000001)' }]
})
const searchPage = (fileId: string, fileName: string) => workspaceReply({
  forwarded: {
    type: MessageType.SearchFilesResult,
    payload: { ok: true, data: { total: 101, totalPages: 2, items: [{ fileId, fileName }] } }
  }
})
const searchFailure = (code: string, message: string) => workspaceReply({
  forwarded: { type: MessageType.SearchFilesResult, payload: { ok: false, error: { code, message } } }
})

let app: App | undefined
afterEach(() => {
  app?.unmount()
  vi.unstubAllGlobals()
})

it.each([
  { setting: undefined, expectedPages: [1, 1, 1, 1, 2], errorCode: 'REQUEST_TIMEOUT' },
  { setting: 1, expectedPages: [1, 2, 2], errorCode: 'REQUEST_TIMEOUT' },
  { setting: 0, expectedPages: [1], errorCode: 'REQUEST_TIMEOUT' },
  { setting: undefined, expectedPages: [1], errorCode: 'SESSION_EXPIRED' }
])('uses the retry setting $setting for $errorCode', async ({ setting, expectedPages, errorCode }) => {
  const storageKey = 'patmail.mismatchCheckWorkflow.params.v1'
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value)
  })
  const pages: number[] = []
  vi.mocked(sendToBackground).mockImplementation(async message => {
    if (message.type !== MessageType.Workspace) throw new Error('Unexpected request')
    if (message.payload.action === 'checkDualSystems') {
      return workspaceReply({ dualSystems: { large: { ready: true } } })
    }
    if (message.payload.action !== 'forward') throw new Error('Unexpected action')
    const request = message.payload.message
    if (request.type === MessageType.LoadDictionary) {
      return request.payload.kind === 'basic' ? basic : fileType
    }
    if (request.type !== MessageType.SearchFiles) throw new Error('Unexpected forwarded request')
    const page = request.payload.query.pageIndex
    pages.push(page)
    const attempt = pages.filter(value => value === page).length
    if (errorCode === 'SESSION_EXPIRED') return searchFailure(errorCode, '登录已失效')
    if (setting === 0 || (setting === undefined && page === 1 && attempt <= 3) ||
        (setting === 1 && page === 2 && attempt === 1)) {
      return searchFailure(errorCode, '请求超时，请重试。')
    }
    return searchPage(String(page), `PI2026-000${page}.pdf`)
  })

  const host = document.createElement('div')
  app = createApp(MismatchCheckWorkflowPage)
  app.directive('hint', {})
  app.mount(host)
  await vi.waitFor(() => expect(host.textContent).toContain('已登录'))
  if (setting !== undefined) {
    host.querySelector<HTMLButtonElement>('[aria-label="自动重试次数"]')!.click()
    await nextTick()
    const choice = [...document.querySelectorAll<HTMLElement>('[role="option"]')]
      .find(element => element.textContent?.trim() === `${setting} 次`)
    expect(choice).toBeDefined()
    choice!.click()
    await nextTick()
    const stored: unknown = JSON.parse(storage.get(storageKey) ?? '{}')
    expect(stored).toMatchObject({ retryCount: setting })
  }
  host.querySelector<HTMLButtonElement>('.action-buttons .btn-primary')!.click()
  await vi.waitFor(() => expect(pages.length).toBeGreaterThan(0))
  await vi.waitFor(() => {
    expect(host.querySelector<HTMLButtonElement>('.action-buttons .btn-primary')?.disabled).toBe(false)
  }, { timeout: 3500 })
  expect(pages).toEqual(expectedPages)
  if (expectedPages.includes(2)) {
    expect(host.querySelector('tbody')?.textContent).toContain('PI2026-0002.pdf')
    expect(host.querySelector('.notice-error')).toBeNull()
  } else {
    expect(host.querySelector('.notice-error')?.textContent)
      .toContain(setting === 0 ? '请求超时' : '登录已失效')
  }
})

it.each(['dictionary', 'page'] as const)('unlocks the workflow when stopped during a pending %s request', async stage => {
  let resolvePending!: (response: BackgroundResponse) => void
  const pending = new Promise<BackgroundResponse>(resolve => { resolvePending = resolve })
  let requestStarted = false
  vi.mocked(sendToBackground).mockImplementation(async message => {
    if (message.type !== MessageType.Workspace) throw new Error('Unexpected request')
    if (message.payload.action === 'checkDualSystems') {
      return workspaceReply({ dualSystems: { large: { ready: true } } })
    }
    if (message.payload.action !== 'forward') throw new Error('Unexpected action')
    const request = message.payload.message
    if (request.type === MessageType.LoadDictionary) {
      if (request.payload.kind === 'fileType') return fileType
      if (stage === 'dictionary') {
        requestStarted = true
        return pending
      }
      return basic
    }
    if (request.type === MessageType.SearchFiles) {
      if (stage === 'dictionary') throw new Error('A cancelled dictionary must not start a search')
      if (request.payload.query.pageIndex === 1) return searchPage('first', 'PI2026-0001.pdf')
      requestStarted = true
      return pending
    }
    throw new Error('Unexpected forwarded request')
  })

  const host = document.createElement('div')
  app = createApp(MismatchCheckWorkflowPage)
  app.directive('hint', {})
  app.mount(host)
  await vi.waitFor(() => expect(host.textContent).toContain('已登录'))
  host.querySelector<HTMLButtonElement>('.action-buttons .btn-primary')!.click()
  await vi.waitFor(() => expect(requestStarted).toBe(true))
  await nextTick()
  expect(topProgress.value.visible).toBe(true)
  if (stage === 'page') expect(host.querySelector('tbody')?.textContent).toContain('PI2026-0001.pdf')
  host.querySelector<HTMLButtonElement>('.action-buttons .btn-danger')!.click()

  await vi.waitFor(() => {
    expect(host.querySelector<HTMLButtonElement>('.action-buttons .btn-primary')?.disabled).toBe(false)
    expect(host.querySelector<HTMLButtonElement>('.preset-buttons button')?.disabled).toBe(false)
    expect(topProgress.value.visible).toBe(false)
    expect(host.querySelector('.notice-info')?.textContent).toContain(`筛查已取消，已流式输出 ${stage === 'page' ? 1 : 0} 条`)
    expect(host.querySelector('.system-box-meta')?.textContent).toContain('已取消')
  }, { timeout: 500 })

  const requestCount = vi.mocked(sendToBackground).mock.calls.length
  resolvePending(stage === 'page' ? searchPage('late', 'PI2026-0002.pdf') : basic)
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(sendToBackground).toHaveBeenCalledTimes(requestCount)
  if (stage === 'page') {
    expect(host.querySelector('tbody')?.textContent).toContain('PI2026-0001.pdf')
    expect(host.querySelector('tbody')?.textContent).not.toContain('PI2026-0002.pdf')
  }
  expect(host.querySelector('.notice-error')).toBeNull()
})

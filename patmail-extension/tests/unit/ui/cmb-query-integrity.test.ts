import { createApp, nextTick, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import CmbTransferWorkflowPage from '../../../src/app/pages/CmbTransferWorkflowPage.vue'
import { MessageType, type ContentRequest, type ContentResponse } from '../../../src/shared/message'
import type { PatentFile } from '../../../src/api/file-search-types'

const { get, put, request } = vi.hoisted(() => ({
  get: vi.fn<(slot: string, scope: string) => Promise<unknown>>(),
  put: vi.fn(async () => {}),
  request: vi.fn<(message: ContentRequest) => Promise<ContentResponse>>(),
}))

vi.mock('../../../src/recovery/client', () => ({ createRecoveryClient: () => ({ get, put }) }))
vi.mock('../../../src/app/services/full-page-bridge', () => ({
  createWorkflowBridge: () => ({ request }),
  createScopedBridge: (b: { request: typeof request }) => b,
}))
vi.mock('../../../src/app/services/cmb-automation-client', () => ({
  syncCmbWalStates: vi.fn(async () => ({ ok: true, fnReceipts: {}, sendReceipts: {} })),
}))
vi.mock('../../../src/app/composables/useWorkspace', () => ({
  useWorkspace: () => ({
    connection: ref({
      sessionStatus: 'authenticated', easyTabId: 8, easyOrigin: 'http://183.36.43.66:88',
      operatorId: 'test-account', displayName: '测试', connectionVersion: 1,
    }),
    rules: ref([]), customers: ref([]),
  }),
}))
vi.mock('../../../src/settings/use-write-switch', () => ({ useWriteSwitch: () => ({ open: ref(false) }) }))
vi.mock('../../../src/customer/mailset-load', () => ({ fetchMailSenders: vi.fn(async () => []) }))

function snapshot() {
  return {
    version: 1, savedAt: 1, customerName: '旧条件', updateStart: '2025-10-01', updateEnd: '2025-10-31',
    files: [{ fileId: 'old', fileName: '上批通知书', fileDescription: '补正通知书', caseVolume: 'PA260001CN' }],
  }
}

function reply(total: number, items: PatentFile[], pageIndex = 1): ContentResponse {
  return {
    type: MessageType.SearchFilesResult,
    payload: { ok: true, data: { total, items, pageIndex, pageSize: 100, totalPages: Math.ceil(total / 100) } },
  }
}

function mountDesk() {
  const root = document.createElement('div')
  const app = createApp(CmbTransferWorkflowPage)
  app.directive('hint', {})
  app.mount(root)
  const input = root.querySelector<HTMLInputElement>('input[placeholder="招商银行"]')!
  const scan = () => [...root.querySelectorAll('button')].find(b => b.textContent?.includes('开始检索与分类'))?.click()
  return { root, app, input, scan }
}

async function settle() {
  for (let step = 0; step < 20; step += 1) await nextTick()
}

describe('招商官文检索完整性', () => {
  beforeEach(() => {
    globalThis.localStorage?.clear()
    get.mockReset().mockResolvedValue(null)
    put.mockClear()
    request.mockReset().mockImplementation(async message => message.type === MessageType.SearchFiles
      ? reply(0, [])
      : { type: MessageType.Error, payload: { message: '测试未启用字典' } })
  })

  afterEach(() => vi.unstubAllGlobals())

  it('preserves the current query when the user edits it before WAL restoration resolves', async () => {
    let finishRestore: (value: unknown) => void = () => {}
    get.mockReturnValueOnce(new Promise(resolve => { finishRestore = resolve }))
    const { root, app, input, scan } = mountDesk()
    try {
      input.value = '最新筛选'
      input.dispatchEvent(new Event('input'))
      await settle()
      finishRestore(snapshot())
      await settle()
      expect(input.value).toBe('最新筛选')
      expect(root.textContent).toContain('已从本地 WAL 恢复 1 条记录')
      scan()
      await settle()
      const search = request.mock.calls.map(([message]) => message).find(message => message.type === MessageType.SearchFiles)
      expect(search?.payload.query.resolvedFields).toMatchObject({
        customer_name_vague: '最新筛选', update_s: '2025-07-01',
      })
      expect(root.textContent).toContain('检索完成：共 0 条')
    } finally {
      app.unmount()
    }
  })

  it('keeps the previous result when the initial page has a positive total with no rows', async () => {
    get.mockResolvedValue(snapshot())
    request.mockImplementation(async message => message.type === MessageType.SearchFiles
      ? reply(1, [])
      : { type: MessageType.Error, payload: { message: '测试未启用字典' } })
    const { root, app, scan } = mountDesk()
    try {
      await settle()
      scan()
      await settle()
      expect(root.textContent).toContain('总数与明细不一致')
      expect(root.textContent).toContain('保留上次')
      expect(root.textContent).not.toContain('检索完成：共 0 条')
      expect(put).not.toHaveBeenCalled()
    } finally {
      app.unmount()
    }
  })

  it('reports an incomplete result when different pages repeat a file ID', async () => {
    get.mockResolvedValue(snapshot())
    const files = Array.from({ length: 100 }, (_, i) => ({ fileId: `file-${i}`, fileName: `F${i}` }))
    request.mockImplementation(async message => {
      if (message.type !== MessageType.SearchFiles) return { type: MessageType.Error, payload: { message: '测试未启用字典' } }
      return message.payload.query.pageIndex === 1 ? reply(101, files) : reply(101, files.slice(0, 1), 2)
    })
    const { root, app, scan } = mountDesk()
    try {
      await settle()
      scan()
      await settle()
      expect(root.textContent).toContain('EASY 报告 101 条，实际取得 100 条')
      expect(root.textContent).toContain('保留上次的 1 条结果')
      expect(root.textContent).not.toContain('检索完成')
      expect(put).not.toHaveBeenCalled()
    } finally {
      app.unmount()
    }
  })

  it('does not restore an older desk after a new search completes while WAL is loading', async () => {
    let finishRestore: (value: unknown) => void = () => {}
    get.mockReturnValueOnce(new Promise(resolve => { finishRestore = resolve }))
    request.mockImplementation(async message => message.type === MessageType.SearchFiles
      ? reply(1, [{ fileId: 'new', fileName: '本批通知书', fileDescription: '补正通知书' }])
      : { type: MessageType.Error, payload: { message: '测试未启用字典' } })
    const { root, app, input, scan } = mountDesk()
    try {
      scan()
      await settle()
      expect(root.textContent).toContain('检索完成：共 1 条')
      expect(put).toHaveBeenCalledTimes(1)
      finishRestore(snapshot())
      await settle()
      expect(input.value).toBe('招商银行')
      expect(root.textContent).toContain('检索完成：共 1 条')
      expect(root.textContent).not.toContain('已从本地 WAL 恢复')
    } finally {
      app.unmount()
    }
  })
})

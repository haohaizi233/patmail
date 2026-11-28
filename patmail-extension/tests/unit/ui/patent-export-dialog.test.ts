import { createApp, h, nextTick } from 'vue'
import { expect, it, vi } from 'vitest'
import { PATENT_CASE_TYPE_ID } from '../../../src/api/patent-form'
import PatentSearchQuery from '../../../src/app/components/PatentSearchQuery.vue'
import { MessageType, type ContentRequest } from '../../../src/shared/message'

const { request } = vi.hoisted(() => ({ request: vi.fn<(message: ContentRequest) => unknown>() }))
vi.mock('../../../src/app/services/full-page-bridge', () => ({
  createWorkflowBridge: () => ({ request })
}))

it('opens patent export with the default case type and only submits after confirmation', async () => {
  request.mockImplementation(async (message: { type: string }) => message.type === MessageType.FeeExportConfig
    ? { type: MessageType.FeeExportConfigResult, payload: { ok: true, data: { templates: [] } } }
    : { type: MessageType.Error, payload: { message: '模拟导出响应' } })
  const host = document.body.appendChild(document.createElement('div'))
  const app = createApp({ render: () => h(PatentSearchQuery, { userId: '', canSearch: true }) })
  app.directive('hint', {})
  app.provide('bridge', { request })
  app.mount(host)
  const button = (root: ParentNode, label: string) =>
    [...root.querySelectorAll('button')].find(item => item.textContent?.trim() === label)
  try {
    button(host, '导出清单')?.click()
    await nextTick()
    const modal = document.querySelector('.fee-export-modal')
    expect(modal).not.toBeNull()
    expect(request).toHaveBeenCalledExactlyOnceWith({
      type: MessageType.FeeExportConfig,
      payload: { action: 'list', belongKey: 'ICSearch' }
    })
    await nextTick()
    button(modal!, '导出 Excel')?.click()
    expect(request.mock.lastCall?.[0]).toMatchObject({
      type: MessageType.ExportFee,
      payload: {
        mode: 'patent',
        query: { fields: { case_type: PATENT_CASE_TYPE_ID } }
      }
    })
  } finally {
    await nextTick()
    app.unmount()
    host.remove()
    request.mockReset()
  }
})

it('shows an acknowledged patent export and follows the original queue until the file can be downloaded', async () => {
  // jsdom has an HTMLDialogElement but does not implement its modal methods.
  const dialogPrototype = HTMLDialogElement.prototype
  Object.defineProperties(dialogPrototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false } }
  })
  const fileGuid = 'aaaaaaaa-1111-4111-8111-111111111111'
  const olderGuid = 'bbbbbbbb-2222-4222-8222-222222222222'
  const failedGuid = 'cccccccc-3333-4333-8333-333333333333'
  let acknowledgedGuid: string | undefined = fileGuid
  let phase: 'generating' | 'ready' = 'generating'
  request.mockImplementation(async message => {
    switch (message.type) {
      case MessageType.FeeExportConfig:
        return { type: MessageType.FeeExportConfigResult, payload: { ok: true, data: { templates: [] } } }
      case MessageType.ExportFee:
        return { type: MessageType.ExportFeeResult, payload: { ok: true, data: { async: true, status: 'server_queued', fileGuid: acknowledgedGuid, message: '原站已受理' } } }
      case MessageType.ReadPatentExportQueue:
        return { type: MessageType.ReadPatentExportQueueResult, payload: { ok: true, data: [
          { fileGuid, phase, fileName: '案件清单.xlsx', submittedAt: '2026-11-28 22:15:00', fileSize: 42 },
          { fileGuid: olderGuid, phase: 'ready', fileName: '旧案件清单.xlsx', submittedAt: '2026-11-27 22:15:00', fileSize: 42 },
          { fileGuid: failedGuid, phase: 'export_failed', fileName: '失败的案件清单', submittedAt: '2026-11-27 21:00:00', fileSize: null }
        ] } }
      case MessageType.DownloadPatentExport:
        return { type: MessageType.ExportFeeResult, payload: { ok: true, data: { async: false, status: 'download_completed', message: '已保存' } } }
      default:
        return { type: MessageType.Error, payload: { message: 'unexpected' } }
    }
  })
  const host = document.body.appendChild(document.createElement('div'))
  const app = createApp({ render: () => h(PatentSearchQuery, { userId: '', canSearch: true }) })
  app.directive('hint', {})
  app.provide('bridge', { request })
  const findButton = (root: ParentNode, label: string) =>
    [...root.querySelectorAll('button')].find(button => button.textContent?.trim() === label)
  vi.useFakeTimers()
  app.mount(host)
  try {
    findButton(host, '导出清单')?.click()
    await vi.advanceTimersByTimeAsync(0)
    findButton(document.querySelector('.fee-export-modal')!, '导出 Excel')?.click()
    await vi.advanceTimersByTimeAsync(0)
    const queue = document.querySelector<HTMLDialogElement>('dialog.patent-export-queue')
    expect(queue?.open).toBe(true)
    expect(host.querySelector('.patent-export-queue')).toBeNull()
    expect(queue?.querySelector('[aria-current="step"]')?.textContent).toContain('生成中')
    expect(queue?.textContent).toContain('原站生成中')
    expect(queue?.textContent).toContain('本次导出')
    const visibleFiles = () => [...queue!.querySelectorAll('tbody tr')].map(row => row.querySelector('td')?.textContent?.trim())
    findButton(queue!, '导出失败')?.click()
    await vi.advanceTimersByTimeAsync(0)
    expect(visibleFiles()).toEqual(['失败的案件清单'])
    expect(findButton(queue!, '下载 Excel')).toBeUndefined()
    findButton(queue!, '生成中')?.click()
    await vi.advanceTimersByTimeAsync(0)
    expect(visibleFiles()).toEqual(['案件清单.xlsx 本次导出'])
    findButton(queue!, '可下载')?.click()
    await vi.advanceTimersByTimeAsync(0)
    expect(visibleFiles()).toEqual(['旧案件清单.xlsx'])
    queue?.dispatchEvent(new Event('cancel', { cancelable: true }))
    await vi.advanceTimersByTimeAsync(0)
    expect(queue?.open).toBe(false)
    expect(document.activeElement).toBe(findButton(host, '导出进度'))
    phase = 'ready'
    await vi.advanceTimersByTimeAsync(15_000)
    expect(queue?.textContent).toContain('可下载')
    expect(request.mock.calls.filter(([message]) => message.type === MessageType.ExportFee)).toHaveLength(1)
    expect(request.mock.calls.filter(([message]) => message.type === MessageType.DownloadPatentExport).map(([message]) => message.payload)).toEqual([{ fileGuid }])
    const reads = request.mock.calls.filter(([message]) => message.type === MessageType.ReadPatentExportQueue).length
    await vi.advanceTimersByTimeAsync(15_000)
    expect(request.mock.calls.filter(([message]) => message.type === MessageType.ReadPatentExportQueue)).toHaveLength(reads)
    findButton(host, '导出进度')?.click()
    await vi.advanceTimersByTimeAsync(0)
    expect(queue?.open).toBe(true)
    findButton(queue!, '已下载')?.click()
    await vi.advanceTimersByTimeAsync(0)
    expect(visibleFiles()).toEqual(['案件清单.xlsx 本次导出'])
    findButton(queue!, '关闭')?.click()
    await vi.advanceTimersByTimeAsync(0)
    expect(queue?.open).toBe(false)
    acknowledgedGuid = undefined
    findButton(host, '导出清单')?.click()
    await vi.advanceTimersByTimeAsync(0)
    findButton(document.querySelector('.fee-export-modal')!, '导出 Excel')?.click()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(request.mock.calls.filter(([message]) => message.type === MessageType.DownloadPatentExport)).toHaveLength(1)
    const olderRow = [...queue!.querySelectorAll('tbody tr')].find(row => row.textContent?.includes('旧案件清单'))
    findButton(olderRow!, '跟踪并自动下载')?.click()
    await vi.advanceTimersByTimeAsync(0)
    expect(request.mock.calls.filter(([message]) => message.type === MessageType.DownloadPatentExport).map(([message]) => message.payload)).toEqual([{ fileGuid }, { fileGuid: olderGuid }])
    findButton(queue!, '关闭')?.click()
    await vi.advanceTimersByTimeAsync(0)
    acknowledgedGuid = failedGuid
    findButton(host, '导出清单')?.click()
    await vi.advanceTimersByTimeAsync(0)
    findButton(document.querySelector('.fee-export-modal')!, '导出 Excel')?.click()
    await vi.advanceTimersByTimeAsync(0)
    expect(queue?.querySelector('[aria-current="step"]')?.textContent).toContain('导出失败')
    findButton(queue!, '关闭')?.click()
    await vi.advanceTimersByTimeAsync(0)
    const failureReads = request.mock.calls.filter(([message]) => message.type === MessageType.ReadPatentExportQueue).length
    await vi.advanceTimersByTimeAsync(15_000)
    expect(request.mock.calls.filter(([message]) => message.type === MessageType.ReadPatentExportQueue)).toHaveLength(failureReads)
    expect(request.mock.calls.filter(([message]) => message.type === MessageType.DownloadPatentExport)).toHaveLength(2)
  } finally {
    app.unmount()
    host.remove()
    vi.useRealTimers()
    request.mockReset()
    Reflect.deleteProperty(dialogPrototype, 'showModal')
    Reflect.deleteProperty(dialogPrototype, 'close')
  }
})

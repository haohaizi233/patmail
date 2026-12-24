import { createApp, h, nextTick } from 'vue'
import { expect, it, vi } from 'vitest'
import { normalizePatentBasicDicts } from '../../../src/api/patent-search-normalizer'
import PatentSearchQuery from '../../../src/app/components/PatentSearchQuery.vue'
import { MessageType, type ContentRequest } from '../../../src/shared/message'

it('keeps a saved procedure outside the country filter without displaying its ID', async () => {
  const retained = 'aaaaaaaa-1111-4111-8111-111111111111'
  const visible = { value: 'bbbbbbbb-2222-4222-8222-222222222222', label: '可选事项' }
  const request = vi.fn(async (message: ContentRequest) => {
    switch (message.type) {
      case MessageType.LoadPatentInit:
        return { type: MessageType.LoadPatentInitResult, payload: { ok: true, data: {
          ...normalizePatentBasicDicts({ Country: [{ value: 'CN', text_zh_cn: '中国' }] }),
          ctrlProcs: [visible, { value: retained, label: '模板原事项' }],
          users: [], depts: [], businessCoops: [], zlLanguages: [], savedColumns: [], fieldColumns: {}, warnings: []
        } } }
      case MessageType.ListHistoryQueries:
        return { type: MessageType.HistoryQueriesResult, payload: { ok: true, data: [{ id: 'template', name: '测试模板', source: 'easy' }] } }
      case MessageType.GetHistoryQuery:
        return { type: MessageType.HistoryQueryResult, payload: { ok: true, data: {
          name: '测试模板', queryXml: `<xmlRoot><is_proc>1</is_proc><country>CN</country><i_ctrl_proc>${visible.value},${retained}</i_ctrl_proc></xmlRoot>`
        } } }
      case MessageType.LoadPatentCtrlProc:
        return { type: MessageType.LoadPatentCtrlProcResult, payload: { ok: true, data: message.payload.countryIds ? [visible] : [] } }
      default:
        return { type: MessageType.Error, payload: { message: 'fixture' } }
    }
  })
  const host = document.body.appendChild(document.createElement('div'))
  const app = createApp({ render: () => h(PatentSearchQuery, { userId: 'tester', canSearch: true }) })
  app.directive('hint', {})
  app.provide('bridge', { request })
  const button = (label: string) => [...host.querySelectorAll('button')].find(item => item.textContent?.trim() === label)
  const settle = async (): Promise<void> => {
    await Promise.resolve()
    await nextTick()
    await nextTick()
  }
  app.mount(host)
  try {
    await settle()
    // 模板水合与控制事项加载都经缓存 reconcile 链（多层 await），须用 waitFor 等待。
    await vi.waitFor(() => expect(button('测试模板')).toBeDefined())
    button('测试模板')?.click()
    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith({ type: MessageType.LoadPatentCtrlProc, payload: { countryIds: 'CN', procType: '' } })
    )
    const combo = host.querySelector('.proc-combo')
    expect(combo?.textContent).toContain('保留了 1 项当前不可选的原选项')
    expect(combo?.textContent).not.toContain(retained)
    button('查询')?.click()
    expect(request.mock.lastCall?.[0]).toMatchObject({
      type: MessageType.SearchPatent,
      payload: { query: { fields: { i_ctrl_proc: `${visible.value},${retained}` }, displayValues: { i_ctrl_proc: '可选事项,模板原事项' } } }
    })
    button('清除原选项')?.click()
    await settle()
    expect(combo?.textContent).not.toContain('当前不可选')
    button('查询')?.click()
    expect(request.mock.lastCall?.[0]).toMatchObject({
      type: MessageType.SearchPatent, payload: { query: { fields: { i_ctrl_proc: visible.value } } }
    })
    button('重置')?.click()
    await settle()
    host.querySelector<HTMLInputElement>('.proc-switch input')?.click()
    await settle()
    await vi.waitFor(() => expect(request).toHaveBeenCalledWith({ type: MessageType.LoadPatentCtrlProc, payload: { countryIds: '', procType: '' } }))
  } finally {
    app.unmount()
    host.remove()
  }
})

import { createApp, h, nextTick, ref } from 'vue'
import { expect, it, vi } from 'vitest'
import PatentsPage from '../../../src/app/pages/PatentsPage.vue'
import TemplatesPage from '../../../src/app/pages/TemplatesPage.vue'
import { MessageType, type ContentRequest } from '../../../src/shared/message'

vi.mock('../../../src/shell/components/Bunny.vue', () => ({ default: { render: () => null } }))
vi.mock('../../../src/floating/QueryTemplateSection.vue', () => ({ default: { render: () => null } }))
vi.mock('../../../src/app/composables/useWorkspace', () => ({
  useWorkspace: () => ({ connection: ref({ sessionStatus: 'authenticated', operatorId: 'tester', easyOrigin: 'https://easy.test' }) })
}))

it('manages the original EASY patent templates and refreshes them when returning to patent search', async () => {
  const activeRoute = ref('/patents')
  const options = [{ id: 'existing', name: '我的模板', source: 'easy' }]
  const request = vi.fn(async (message: ContentRequest) => {
    switch (message.type) {
      case MessageType.ListHistoryQueries:
        return { type: MessageType.HistoryQueriesResult, payload: { ok: true, data: [...options] } }
      case MessageType.GetHistoryQuery:
        return { type: MessageType.HistoryQueryResult, payload: { ok: true, data: {
          name: '我的模板', queryXml: '<xmlRoot><case_volume>TEST</case_volume></xmlRoot>'
        } } }
      case MessageType.SaveHistoryQuery:
        options.push({ id: 'added', name: message.payload.title, source: 'easy' })
        return { type: MessageType.HistoryQuerySaved, payload: { ok: true, data: { saved: true } } }
      case MessageType.DeleteHistoryQuery:
        options.splice(options.findIndex(item => item.id === message.payload.queryId), 1)
        return { type: MessageType.HistoryQueryDeleted, payload: { ok: true, data: { deleted: true } } }
      default:
        return { type: MessageType.Error, payload: { message: 'fixture' } }
    }
  })
  const host = document.body.appendChild(document.createElement('div'))
  const app = createApp({ render: () => h('div', [h('div', { id: 'patents' }, [h(PatentsPage)]), h('div', { id: 'templates' }, [h(TemplatesPage)])]) })
  app.directive('hint', {})
  app.provide('bridge', { request })
  app.provide('activeRoute', activeRoute)
  app.mount(host)
  function button(scope: string, label: string): HTMLButtonElement | undefined {
    return [...host.querySelectorAll<HTMLButtonElement>(`${scope} button`)].find(item => item.textContent?.trim() === label)
  }
  try {
    await vi.waitFor(() => expect(button('#patents', '我的模板')).toBeDefined())
    activeRoute.value = '/templates'
    await nextTick()
    expect(button('#templates', '专利查询')).toBeDefined()
    button('#templates', '专利查询')?.click()
    await vi.waitFor(() => expect(button('#templates', '我的模板')).toBeDefined())
    expect(button('#templates', '查询')).toBeUndefined()
    expect(button('#templates', '导出清单')).toBeUndefined()
    expect(host.querySelector('#templates [aria-label="专利查询结果"]')).toBeNull()
    button('#templates', '我的模板')?.click()
    await vi.waitFor(() => expect(host.querySelector<HTMLTextAreaElement>('#templates .quick-row textarea')?.value).toBe('TEST'))
    const title = host.querySelector<HTMLInputElement>('#templates .patent-template-save input')!
    title.value = '新专利模板'
    title.dispatchEvent(new Event('input', { bubbles: true }))
    button('#templates', '保存模板')?.click()
    await vi.waitFor(() => expect(button('#templates', '新专利模板')).toBeDefined())
    const saved = request.mock.calls.map(([message]) => message).find(message => message.type === MessageType.SaveHistoryQuery)
    expect(saved).toMatchObject({
      type: MessageType.SaveHistoryQuery,
      payload: { title: '新专利模板', queryId: '', surface: 'patent' }
    })
    expect(saved?.payload.queryXml).toContain('<case_volume>TEST</case_volume>')
    activeRoute.value = '/patents'
    await vi.waitFor(() => expect(button('#patents', '新专利模板')).toBeDefined())
    activeRoute.value = '/templates'
    await nextTick()
    button('#templates', '删除模板')?.click()
    await vi.waitFor(() => expect(button('#templates', '我的模板')).toBeUndefined())
    expect(request).toHaveBeenCalledWith({
      type: MessageType.DeleteHistoryQuery, payload: { queryId: 'existing', surface: 'patent' }
    })
    activeRoute.value = '/patents'
    await vi.waitFor(() => expect(button('#patents', '我的模板')).toBeUndefined())
  } finally {
    app.unmount()
    host.remove()
  }
})

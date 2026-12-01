import { createApp, nextTick } from 'vue'
import { expect, it, vi } from 'vitest'
import PctNoticeWorkflowPage from '../../../src/app/pages/PctNoticeWorkflowPage.vue'
import { SME_CUSTOMER_ORIGIN } from '../../../src/api/config'
import { createDefaultNoticeImportQuery } from '../../../src/api/notice-params'
import { createInitialSystemPipelineProgress } from '../../../src/workflow/pct-notice-runner'

const checkSystems = vi.hoisted(() => vi.fn())
const request = vi.hoisted(() => vi.fn())
const read = vi.hoisted(() => vi.fn())
const put = vi.hoisted(() => vi.fn())
vi.mock('../../../src/app/services/full-page-bridge', () => ({
  checkDualEasySystems: checkSystems,
  createWorkflowBridge: () => ({ request }),
  openDualEasyLogin: vi.fn()
}))
vi.mock('../../../src/recovery/client', () => ({
  createRecoveryClient: () => ({ get: read, put })
}))

it('restores the two default receipt accounts on demand and keeps a cleared selection on refresh', async () => {
  vi.stubGlobal('localStorage', { getItem: vi.fn(() => null), setItem: vi.fn() })
  const large = { origin: 'https://large.test', operatorId: 'large-user', ready: true }
  const sme = { origin: 'https://sme.test', operatorId: 'sme-user', ready: true }
  checkSystems.mockResolvedValue({ allReady: true, writeSwitchOpen: true, large, sme })
  request.mockClear()
  request.mockResolvedValue({ type: 'LOAD_NOTICE_INIT_RESULT', payload: { ok: true, data: {
    cpcAccounts: ['44287', '44542', '44287_分部'].map((label, index) => ({ label, value: String(index + 1) }))
  } } })
  read.mockResolvedValue(null)
  const root = document.body.appendChild(document.createElement('div'))
  const app = createApp(PctNoticeWorkflowPage)
  app.directive('hint', {})
  app.mount(root)
  const checkedAccounts = () => [...root.querySelectorAll('.account-chip input:checked')]
    .map(input => input.closest('label')?.querySelector('span')?.textContent)
  const button = (label: string) => [...root.querySelectorAll('button')].find(item => item.textContent?.trim() === label)
  try {
    await vi.waitFor(() => expect(root.querySelectorAll('.account-chip')).toHaveLength(3))
    expect(checkedAccounts()).toEqual(['44287', '44542'])
    button('清空')?.click()
    await nextTick()
    button('刷新账号与字典')?.click()
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(4))
    await vi.waitFor(() => expect(button('刷新账号与字典')?.disabled).toBe(false))
    expect(checkedAccounts()).toEqual([])
    button('全选')?.click()
    await nextTick()
    expect(checkedAccounts()).toHaveLength(3)
    expect(button('默认勾选')).toBeDefined()
    button('默认勾选')?.click()
    await nextTick()
    expect(checkedAccounts()).toEqual(['44287', '44542'])
    expect(root.textContent).not.toContain('默认勾选 44287 和 44542')
  } finally {
    app.unmount()
    root.remove()
    vi.unstubAllGlobals()
  }
})

it('blocks execution for different EASY accounts even when the display names match', async () => {
  checkSystems.mockResolvedValue({ allReady: true, writeSwitchOpen: true,
    large: { origin: 'https://large.test', operatorId: 'large-user', loginName: 'HC0001', displayName: '同名人员', ready: true },
    sme: { origin: 'https://sme.test', operatorId: 'sme-user', loginName: 'HC0002', displayName: '同名人员', ready: true }
  })
  request.mockResolvedValue({ type: 'LOAD_NOTICE_INIT_RESULT', payload: { ok: true, data: {
    cpcAccounts: [{ label: '44287', value: '1' }]
  } } })
  read.mockResolvedValue(null)
  const root = document.body.appendChild(document.createElement('div'))
  const app = createApp(PctNoticeWorkflowPage)
  app.directive('hint', {})
  app.mount(root)
  const button = (label: string) => [...root.querySelectorAll('button')].find(item => item.textContent?.trim() === label)
  try {
    await vi.waitFor(() => expect(button('仅导出并集清单')?.disabled).toBe(false))
    expect(button('开始执行全流程')?.disabled).toBe(true)
    expect(root.textContent).toContain('请用同一人的 EASY 账号登录两端')
  } finally {
    app.unmount()
    root.remove()
  }
})

it('shows every import criterion without expanding the form', () => {
  checkSystems.mockClear()
  const root = document.body.appendChild(document.createElement('div'))
  const app = createApp(PctNoticeWorkflowPage, { isActive: false })
  app.directive('hint', {})
  app.mount(root)
  try {
    const form = Array.from(root.querySelectorAll('section')).find(section =>
      section.querySelector('h3')?.textContent?.includes('「导入来文」查询条件'))!
    for (const label of [
      '我方文号', '模糊查询', '申请号', '第一申请人行政区划', '来文类型', '客户名称', '申请人',
      '客户代码', '客户国家(地区)', '处理状态', '排序栏位', '优先审查', '申请类型', '业务助理',
      '外部案源人', '代理机构', '案件流向', '分析人员', '所属分部', '官方发文日', '下载日期',
      '来文分析日期', '专利标签', '预审案件', '案件中是否导入', '分析时间（时分秒）', '接口接收'
    ]) expect(form.textContent).toContain(label)
    expect(form.querySelector('.import-status')?.textContent).toContain('处理状态 未处理')
    expect(form.textContent).not.toContain('展开更多条件')
  } finally {
    app.unmount()
    root.remove()
  }
})

it.each(['focus', 'tab update'])('rechecks both EASY sessions after login on %s', async trigger => {
  checkSystems.mockReset()
  request.mockClear()
  const large = { origin: 'https://large.test', operatorId: 'large-user', ready: true }
  const sme = { origin: 'https://sme.test', operatorId: 'sme-user', ready: true, message: '中小客户已在线' }
  checkSystems.mockResolvedValueOnce({ large, sme: { ...sme, ready: false, message: '中小客户未登录' }, allReady: false })
  checkSystems.mockResolvedValue({ large, sme, allReady: true })
  request.mockResolvedValue({ type: 'ERROR', payload: { message: 'Fixture: dictionary unavailable' } })
  read.mockResolvedValue(null)
  type TabUpdateListener = (id: number, change: { status: 'complete' }, tab: { url: string }) => void
  const onUpdated = {
    addListener: vi.fn<(listener: TabUpdateListener) => void>(),
    removeListener: vi.fn<(listener: TabUpdateListener) => void>()
  }
  vi.stubGlobal('chrome', { tabs: { onUpdated } })
  const root = document.body.appendChild(document.createElement('div'))
  const app = createApp(PctNoticeWorkflowPage)
  app.directive('hint', {})
  app.mount(root)
  try {
    await vi.waitFor(() => expect(root.textContent).toContain('打开中小客户系统登录'))
    expect(request).not.toHaveBeenCalled()
    const [listener] = onUpdated.addListener.mock.calls[0]
    if (trigger === 'focus') window.dispatchEvent(new Event('focus'))
    else listener(2, { status: 'complete' }, { url: `${SME_CUSTOMER_ORIGIN}/` })
    await vi.waitFor(() => expect(root.textContent).toContain('中小客户已在线'))
    expect(root.textContent).not.toContain('打开中小客户系统登录')
    expect(request).toHaveBeenCalledTimes(2)
  } finally {
    app.unmount()
    root.remove()
    vi.unstubAllGlobals()
  }
  expect(onUpdated.removeListener).toHaveBeenCalledWith(onUpdated.addListener.mock.calls[0][0])
})

it.each([false, true])('restores PCT stage checkpoints without sending requests (finished=%s)', async finished => {
  const large = { origin: 'https://large.test', operatorId: 'large-user', ready: true }
  const sme = { origin: 'https://sme.test', operatorId: 'sme-user', ready: true }
  checkSystems.mockResolvedValue({ allReady: true, writeSwitchOpen: true, large, sme })
  request.mockResolvedValue({ type: 'ERROR', payload: { message: 'Fixture: dictionary unavailable' } })
  read.mockResolvedValue({
    id: '11111111-1111-4111-8111-111111111111', exportDispatched: true, finished,
    accounts: [{ key: 'a', label: '测试收文账号', largeId: 'a' }],
    replay: { applyType: '2', applyNo: '', caseName: '', noticeName: '', xlh: '', startTime: '', endTime: '' },
    download: { casename: '', appno: '', startTime: '', endTime: '', status: 'unprocess' },
    importNotice: createDefaultNoticeImportQuery(), smeImportNotice: createDefaultNoticeImportQuery(),
    largeRules: { closeCaseRule: '1', closeCaseImportNotice: '0' },
    smeRules: { closeCaseRule: '1', closeCaseImportNotice: '0' },
    progress: {
      step1Status: 'done', step1Detail: '并集 7 条',
      large: { ...createInitialSystemPipelineProgress('large'), step4Status: 'done', step5Status: 'done', step6Status: finished ? 'done' : 'running',
        step6Detail: '第 1 轮已导入 50 条', importRound1Count: 50 },
      sme: { ...createInitialSystemPipelineProgress('sme'), step4Status: 'done', step5Status: 'done', step6Status: 'done' }
    }
  })
  const root = document.body.appendChild(document.createElement('div'))
  const app = createApp(PctNoticeWorkflowPage)
  app.directive('hint', {})
  app.mount(root)
  try {
    await new Promise(resolve => setTimeout(resolve, 0))
    await nextTick()
    expect(read).toHaveBeenCalledWith('workflow-desk',
      JSON.stringify(['pct-notice-batch', large.origin, large.operatorId, sme.origin, sme.operatorId]))
    expect(root.textContent).toContain('并集 7 条')
    expect(root.textContent).toContain('第 1 轮已导入 50 条')
    expect(Array.from(root.querySelectorAll('h3'), heading => heading.textContent?.trim())
      .filter(title => title?.startsWith('步骤'))).toEqual([
      '步骤 1 · 双系统预检', '步骤 2 · 导出未导入并集清单', '步骤 3 · 双系统并行处理'
    ])
    const parallelSection = root.querySelector('[aria-labelledby="pct-parallel-heading"]')
    expect(parallelSection?.querySelector('[role="status"]')?.textContent).toBe(finished ? '已完成' : '已暂停')
    expect(parallelSection?.querySelectorAll('.step-row')).toHaveLength(6)
    if (finished) {
      expect(root.textContent).not.toContain('续办上次全流程')
      expect(root.textContent).not.toContain('页面刷新时中断')
    } else {
      expect(root.textContent).toContain('已暂停')
      expect(root.textContent).toContain('页面刷新时中断')
      expect(root.textContent).toContain('续办上次全流程')
    }
    for (const [message] of request.mock.calls) expect(message).toMatchObject({ type: 'LOAD_NOTICE_INIT' })
    expect(put).not.toHaveBeenCalled()
  } finally {
    app.unmount()
    root.remove()
  }
})

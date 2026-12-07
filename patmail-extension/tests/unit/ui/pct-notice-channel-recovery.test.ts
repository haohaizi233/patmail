import { createApp } from 'vue'
import { expect, it, vi } from 'vitest'
import { normalizeNoticeSearchResponse } from '../../../src/api/notice-normalizer'
import PctNoticeWorkflowPage from '../../../src/app/pages/PctNoticeWorkflowPage.vue'
import { xlsxBytes } from '../../../src/customer/xlsx-table'
import { MessageType, type ContentRequest, type ContentResponse } from '../../../src/shared/message'
import { createInitialSystemPipelineProgress, runSystemParallelPipeline } from '../../../src/workflow/pct-notice-runner'

const { requests, check, read, put, download } = vi.hoisted(() => ({
  requests: { large: vi.fn<(message: ContentRequest) => Promise<ContentResponse>>(), sme: vi.fn<(message: ContentRequest) => Promise<ContentResponse>>() },
  check: vi.fn(), read: vi.fn(), put: vi.fn(), download: vi.fn()
}))
vi.mock('../../../src/app/services/full-page-bridge', () => ({
  checkDualEasySystems: check,
  createWorkflowBridge: (_id: string, mode: 'large' | 'sme') => ({ request: requests[mode] }),
  openDualEasyLogin: vi.fn()
}))
vi.mock('../../../src/recovery/client', () => ({ createRecoveryClient: () => ({ get: read, put }) }))
vi.mock('../../../src/app/dialog', () => ({ confirmDialog: vi.fn().mockResolvedValue(true), infoDialog: vi.fn() }))
vi.mock('../../../src/customer/xlsx-table', async importOriginal => ({
  ...await importOriginal<typeof import('../../../src/customer/xlsx-table')>(), downloadXlsxSheets: download
}))
vi.mock('../../../src/workflow/pct-notice-runner', async importOriginal => {
  const original = await importOriginal<typeof import('../../../src/workflow/pct-notice-runner')>()
  return { ...original, runSystemParallelPipeline: vi.fn<typeof original.runSystemParallelPipeline>() }
})

it.each(['probe timeout', 'write switch closed'])('rechecks import safety after restoring the healthy export (%s)', async incident => {
  vi.clearAllMocks()
  const ready = { allReady: true, writeSwitchOpen: true,
    large: { origin: 'https://large.test', operatorId: 'large-user', loginName: 'HC0001', displayName: '当前操作员', ready: true },
    sme: { origin: 'https://sme.test', operatorId: 'sme-user', loginName: 'hc0001', displayName: '当前操作员', ready: true }
  }
  check.mockResolvedValue(ready)
  let checkpoint: unknown = null
  read.mockImplementation(() => Promise.resolve(structuredClone(checkpoint)))
  put.mockImplementation((_slot: string, _scope: string, value: unknown) => {
    checkpoint = structuredClone(value)
    return Promise.resolve()
  })
  const fileBase64 = btoa(String.fromCharCode(...new Uint8Array(xlsxBytes([
    ['来文名称', '发文序列号', '是否导入系统'], ['测试来文', 'XLH001', '未导入']
  ]))))
  const exportOk: ContentResponse = { type: MessageType.ExportNoticeResult, payload: { ok: true, data: {
    status: 'download_completed', async: false, fileBase64, message: '已返回原站清单'
  } } }
  let failSme!: (result: ContentResponse) => void
  const pendingSme = new Promise<ContentResponse>(resolve => { failSme = resolve })
  let smeAttempts = 0
  let injectIncident = true
  for (const mode of ['large', 'sme'] as const) {
    requests[mode].mockImplementation(async message => {
      if (message.type === MessageType.LoadNoticeInit) return {
        type: MessageType.LoadNoticeInitResult, payload: { ok: true, data: {
          applyTypes: [], agencies: [], directions: [], branches: [], users: [], countries: [], applyTags: [], fileTypes: [],
          cpcAccounts: [{ label: '44287', value: mode }], defaultTzsStartDate: '', handCount: 0, nolaiutoCount: 0,
          warnings: [], closeCaseRule: '1', closeCaseImportNotice: '0'
        } }
      }
      if (message.type === MessageType.ExportNotice) return mode === 'sme' && ++smeAttempts === 1 ? pendingSme : exportOk
      if (message.type === MessageType.SearchNotice) {
        if (mode === 'sme' && injectIncident) {
          injectIncident = false
          check.mockResolvedValueOnce(incident === 'probe timeout'
            ? { ...ready, allReady: false, large: { ...ready.large, ready: false, operatorId: '', reason: 'unreachable' } }
            : { ...ready, writeSwitchOpen: false })
        }
        return {
          type: MessageType.SearchNoticeResult, payload: { ok: true, data: {
            tab: 'import', rows: [], total: 0, pageIndex: 1, pageSize: 200
          } }
        }
      }
      throw new Error(`Unexpected ${message.type}`)
    })
  }
  const pipeline = vi.mocked(runSystemParallelPipeline)
  pipeline.mockImplementation(async ({ mode, onProgress, prepareOnly, importRound }) => {
    const state: ReturnType<typeof createInitialSystemPipelineProgress> = {
      ...createInitialSystemPipelineProgress(mode), step4Status: 'done', step5Status: 'done',
      step6Status: prepareOnly ? 'idle' : importRound === 1 ? 'paused' : 'done',
      logs: ['步骤 4 完成', '步骤 5 完成', ...(!prepareOnly ? ['步骤 6 已复核'] : [])]
    }
    onProgress(state)
    return state
  })
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => key === 'patmail.pctNoticeWorkflow.params.v1'
      ? JSON.stringify({ replayQuery: { startTime: '2026-11-03', endTime: '2026-11-30' },
        importQuery: { assayer: 'old-manual-selection' }, replayQueueWaitMinutes: 20, replayRetryLimit: 0 }) : null,
    setItem: () => undefined
  })
  const host = document.body.appendChild(document.createElement('div'))
  const logHeight = vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: Element) {
    return this.classList.contains('log-box') ? this.childElementCount * 25 : 0
  })
  function mountPage() {
    const app = createApp(PctNoticeWorkflowPage)
    app.directive('hint', {})
    app.mount(host)
    return app
  }
  let app = mountPage()
  const button = (label: string) => [...host.querySelectorAll('button')].find(item => item.textContent?.trim() === label)
  const parallelButton = (label: string) =>
    [...host.querySelectorAll<HTMLButtonElement>('section[aria-labelledby="pct-parallel-heading"] button')]
      .find(item => item.textContent?.trim() === label)
  try {
    expect(host.querySelector('[aria-label="队列空闲等待"]')?.textContent).toContain('20 分钟')
    expect(host.querySelector('[aria-label="失败后新窗口补跑"]')?.textContent).toContain('关闭')
    await vi.waitFor(() => expect(button('开始执行全流程')?.disabled).toBe(false))
    button('开始执行全流程')?.click()
    await vi.waitFor(() => expect(host.textContent).toContain('已保存大客户清单'))
    expect(pipeline).not.toHaveBeenCalled()
    expect(download).not.toHaveBeenCalled()
    const exportLog = host.querySelector<HTMLElement>('[aria-label="清单导出记录"]')!
    exportLog.scrollTop = 0
    failSme({ type: MessageType.Error, payload: { message: '接口地址http://127.0.0.1:18383/login/isLogin:无法连接到远程服务器' } })
    await vi.waitFor(() => expect(button('续办上次全流程')?.disabled).toBe(false))
    expect(button('续办上次全流程')?.closest('section')?.classList.contains('action-bar')).toBe(true)
    expect(button('重新办')?.closest('section')?.classList.contains('action-bar')).toBe(true)
    expect(parallelButton('续办上次全流程')?.disabled).toBe(false)
    expect(parallelButton('重新办')?.disabled).toBe(false)
    expect(exportLog.scrollTop).toBe(exportLog.scrollHeight)
    expect(pipeline).not.toHaveBeenCalled()
    expect(host.textContent).toContain('等待双系统核对清单')
    const analyst = [...host.querySelectorAll('label.field')].find(label => label.firstElementChild?.textContent === '分析人员')
    expect(analyst?.querySelector('button[aria-haspopup="tree"]')?.textContent).toContain('不限')
    expect(checkpoint).toMatchObject({
      download: { startTime: '2026-11-03', endTime: '2026-11-30' },
      importNotice: { assayer: '', post_date_s: '2026-11-03', post_date_e: '2026-11-30' },
      smeImportNotice: { assayer: '', post_date_s: '2026-11-03', post_date_e: '2026-11-30' }
    })
    // A same-account legacy batch can have stale analyst filters in its recovery checkpoint.
    const saved = checkpoint as { progress: { large: ReturnType<typeof createInitialSystemPipelineProgress> } }
    Object.assign(saved.progress.large, {
      step4Status: 'paused', step5Status: 'done', step6Status: 'paused',
      step6Detail: '正在复核第 1 轮的双系统导入状态与案件归属。'
    })
    Object.assign(checkpoint as object, {
      importNotice: { ...(checkpoint as { importNotice: object }).importNotice, assayer: 'legacy-large' },
      smeImportNotice: { ...(checkpoint as { smeImportNotice: object }).smeImportNotice, assayer: 'legacy-sme' }
    })
    app.unmount()
    app = mountPage()
    await vi.waitFor(() => expect(button('续办上次全流程')?.disabled).toBe(false))
    expect(host.textContent).toContain('已保存大客户清单')
    expect(host.textContent).toContain('18383')
    const restoredLog = host.querySelector<HTMLElement>('[aria-label="清单导出记录"]')!
    expect(restoredLog.scrollTop).toBe(restoredLog.scrollHeight)
    parallelButton('续办上次全流程')?.click()
    if (incident === 'write switch closed') {
      await vi.waitFor(() => expect(host.textContent).toContain('EASY 写开关已关闭，导入已暂停。'))
      expect(pipeline.mock.calls.every(([args]) => args.importRound === undefined)).toBe(true)
      return
    }
    await vi.waitFor(() => expect(button('开始执行全流程')?.disabled).toBe(false))
    expect(pipeline.mock.calls.map(([args]) => [args.mode, args.importRound])).toEqual([
      ['large', undefined], ['sme', undefined], ['large', 1], ['sme', 1], ['large', 2], ['sme', 2]
    ])
    expect(pipeline.mock.calls[0][0].resumeProgress).toMatchObject({
      step4Status: 'paused', step5Status: 'done', step6Status: 'idle',
      step6Detail: '等待双系统完成步骤 4、5。'
    })
    expect(requests.large.mock.calls.filter(([message]) => message.type === MessageType.ExportNotice)).toHaveLength(3)
    for (const mode of ['large', 'sme'] as const) {
      const searches = requests[mode].mock.calls.flatMap(([message]) =>
        message.type === MessageType.SearchNotice && message.payload.tab === 'import' ? [message.payload.query] : [])
      expect(searches).toHaveLength(2)
      expect(searches.every(query => query.assayer === '')).toBe(true)
    }
    const largeLog = host.querySelector<HTMLElement>('[aria-label="大客户运行记录"]')!
    expect(largeLog.scrollTop).toBe(largeLog.scrollHeight)
    expect(download).toHaveBeenCalledTimes(1)
    app.unmount()
    app = mountPage()
    await vi.waitFor(() => expect(button('重新下载并集 Excel')).toBeDefined())
    expect(host.textContent).toContain('测试来文')
    expect(download).toHaveBeenCalledTimes(1)
  } finally {
    app.unmount()
    host.remove()
    logHeight.mockRestore()
    vi.unstubAllGlobals()
  }
})

it.each(['confirmed catalog', 'unverified catalog', 'completed on peer', 'unknown export with completed receipt', 'manual assayer',
  'empty peer completed list', 'unverified peer completed list'])(
  'checks dual-site import eligibility (%s)', async scenario => {
  vi.clearAllMocks()
  const confirmedCatalog = scenario !== 'unverified catalog'
  const manualAssayer = scenario === 'manual assayer'
  const emptyPeer = scenario === 'empty peer completed list'
  const unverifiedPeer = scenario === 'unverified peer completed list'
  const candidateMode = emptyPeer || unverifiedPeer ? 'large' : 'sme'
  const completedOnPeer = scenario === 'completed on peer' || scenario === 'unknown export with completed receipt' || manualAssayer
  const manualIds = { large: '11111111-1111-4111-8111-111111111111', sme: '22222222-2222-4222-8222-222222222222' }
  const notice = { ShenQingH: 'PCT/CN2026/134767', oa_name: '收到检索本的通知书', FaWenRQ: '2026-11-17' }
  check.mockResolvedValue({
    allReady: true,
    writeSwitchOpen: true,
    large: { origin: 'https://large.test', operatorId: 'large-user', loginName: 'HC0001', displayName: '当前操作员', ready: true },
    sme: { origin: 'https://sme.test', operatorId: 'sme-user', loginName: 'hc0001', displayName: '当前操作员', ready: true }
  })
  let checkpoint: Record<string, unknown> | undefined
  read.mockImplementation(() => Promise.resolve(structuredClone(checkpoint ?? null)))
  put.mockImplementation((_slot: string, _scope: string, value: unknown) => {
    checkpoint = structuredClone(value) as Record<string, unknown>
    return Promise.resolve()
  })
  const fileBase64 = btoa(String.fromCharCode(...new Uint8Array(xlsxBytes([
    ['来文名称', '发文序列号', '官方发文日', '申请号', '是否导入系统'],
    ['收到检索本的通知书', 'XLH_XSITE', '2026-11-17', 'PCT/CN2026/134767',
      scenario === 'unknown export with completed receipt' ? '原站其他状态' : '未导入']
  ]))))
  const exportOk: ContentResponse = {
    type: MessageType.ExportNoticeResult,
    payload: { ok: true, data: { status: 'download_completed', async: false, fileBase64, message: '已返回原站清单' } }
  }
  const rematchCalls: string[] = []
  for (const mode of ['large', 'sme'] as const) {
    requests[mode].mockImplementation(async message => {
      if (message.type === MessageType.LoadNoticeInit) {
        return {
          type: MessageType.LoadNoticeInitResult,
          payload: {
            ok: true,
            data: {
              applyTypes: [], agencies: [], directions: [], branches: [],
              users: [{ id: manualIds[mode], name: '指定分析人员', parentId: '' }], countries: [], applyTags: [], fileTypes: [],
              cpcAccounts: [{ label: '44287', value: mode }], defaultTzsStartDate: '', handCount: 0, nolaiutoCount: 0,
              warnings: [], closeCaseRule: '1', closeCaseImportNotice: '0'
            }
          }
        }
      }
      if (message.type === MessageType.ExportNotice) return exportOk
      if (message.type === MessageType.SearchNotice) {
        const completed = message.payload.tab === 'import' && message.payload.query.status === '1'
        const rows = completed
          ? completedOnPeer && mode === 'large' ? [{ ...notice, oa_id: 'large-completed', case_volume: 'P001' }] : []
          : mode === candidateMode ? [{ ...notice, oa_id: 'candidate', case_volume: completedOnPeer || emptyPeer || unverifiedPeer ? 'P001' : '', case_id: '' }] : []
        if (completed && !rows.length) return {
          type: MessageType.SearchNoticeResult,
          payload: normalizeNoticeSearchResponse('import', {
            ClientInfo: { Status: true, Result: true, IsLogin: true },
            TableRows: null,
            ...(unverifiedPeer && mode === 'sme' ? {} : { TableRowsCount: '0' })
          }, 1, 200, true)
        }
        return {
          type: MessageType.SearchNoticeResult,
          payload: {
            ok: true,
            data: {
              tab: 'import',
              rows,
              total: rows.length,
              ...(completed ? { confirmedCompletedImportPage: true as const } : {}),
              pageIndex: 1,
              pageSize: 200
            }
          }
        }
      }
      if (message.type === MessageType.SearchPatent) {
        return {
          type: MessageType.SearchPatentResult,
          payload: { ok: true, data: { total: 0, totalPages: 0, pageIndex: 1, pageSize: 100, rows: [],
            ...(confirmedCatalog ? { confirmedCatalogPage: true as const } : {}) } }
        }
      }
      if (message.type === MessageType.NoticeAction && message.payload.action === 'reMatchNotice') {
        rematchCalls.push(mode)
        return { type: MessageType.NoticeActionResult, payload: { ok: true, data: { ok: true, message: 'ok' } } }
      }
      throw new Error(`Unexpected ${message.type}`)
    })
  }
  const pipeline = vi.mocked(runSystemParallelPipeline)
  pipeline.mockImplementation(async ({ mode, onProgress, prepareOnly, importRound }) => {
    const state: ReturnType<typeof createInitialSystemPipelineProgress> = {
      ...createInitialSystemPipelineProgress(mode),
      step4Status: 'done',
      step5Status: 'done',
      step6Status: prepareOnly ? 'idle' : importRound === 1 ? 'paused' : 'done'
    }
    onProgress(state)
    return state
  })
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined })
  const host = document.body.appendChild(document.createElement('div'))
  const app = createApp(PctNoticeWorkflowPage)
  app.directive('hint', {})
  app.mount(host)
  const button = (label: string) => [...host.querySelectorAll('button')].find(item => item.textContent?.trim() === label)
  try {
    await vi.waitFor(() => expect(button('开始执行全流程')?.disabled).toBe(false))
    if (completedOnPeer) {
      const assayerLabel = [...host.querySelectorAll('label')].find(label => label.textContent?.includes('仅查当前分析人'))
      const toggle = assayerLabel?.querySelector('input')
      expect(toggle?.checked).toBe(false)
      toggle?.click()
      if (manualAssayer) {
        const field = [...host.querySelectorAll('label.field')].find(label => label.firstElementChild?.textContent === '分析人员')
        const trigger = field?.querySelector<HTMLButtonElement>('button[aria-haspopup="tree"]')
        expect(trigger).toBeDefined()
        await vi.waitFor(() => expect(trigger?.textContent).toContain('当前操作员'))
        trigger?.click()
        const pick = () => [...document.querySelectorAll('label.theme-tree-check')]
          .find(label => label.textContent?.includes('指定分析人员'))?.querySelector('input')
        await vi.waitFor(() => expect(pick()).toBeDefined())
        pick()?.click()
        document.querySelector<HTMLButtonElement>('.theme-tree-confirm')?.click()
        await vi.waitFor(() => expect(toggle?.checked).toBe(false))
      }
    }
    button('开始执行全流程')?.click()
    if (emptyPeer || unverifiedPeer) {
      await vi.waitFor(() => expect(checkpoint?.deferredImports).toEqual({ large: 1, sme: 0 }))
      const entries = pipeline.mock.calls.flatMap(([args]) => args.importPlan?.entries ?? [])
      expect(entries.some(entry => entry.systems[0] === 'large')).toBe(emptyPeer)
    } else if (confirmedCatalog) await vi.waitFor(() => expect(checkpoint?.finished).toBe(true))
    else await vi.waitFor(() => expect(checkpoint?.deferredImports).toEqual({ large: 0, sme: 1 }))
    expect(rematchCalls).toEqual([])
    expect(checkpoint?.importReviewBlocked).toBe(!confirmedCatalog || emptyPeer || unverifiedPeer)
    if (completedOnPeer) {
      expect(checkpoint?.completedReceiptKeys).toEqual(['s:XLH_XSITE'])
      expect(pipeline.mock.calls.every(([args]) => !args.importPlan?.entries.length)).toBe(true)
      expect(checkpoint).toMatchObject(manualAssayer
        ? { importNotice: { assayer: manualIds.large }, smeImportNotice: { assayer: manualIds.sme } }
        : { importNotice: { assayer: 'large-user' }, smeImportNotice: { assayer: 'sme-user' } })
    }
  } finally {
    app.unmount()
    host.remove()
    vi.unstubAllGlobals()
  }
})

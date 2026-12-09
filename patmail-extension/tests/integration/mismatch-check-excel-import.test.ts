import { createApp, nextTick, type App } from 'vue'
import { afterEach, expect, it, vi } from 'vitest'
import MismatchCheckWorkflowPage from '../../src/app/pages/MismatchCheckWorkflowPage.vue'
import { xlsxBookBytes } from '../../src/customer/xlsx-table'
import { MessageType, type BackgroundResponse } from '../../src/shared/message'
import { sendToBackground } from '../../src/utils/runtime'
import { buildMismatchWorkbookSheets, evaluateMismatchRow } from '../../src/workflow/mismatch-check'

vi.mock('../../src/utils/runtime', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/utils/runtime')>(),
  sendToBackground: vi.fn()
}))

let app: App | undefined
afterEach(() => {
  app?.unmount()
  vi.unstubAllGlobals()
})

it('imports local xlsx without EASY login, switches sheets, and clears offline data', async () => {
  vi.mocked(sendToBackground).mockResolvedValue({
    type: MessageType.WorkspaceResult,
    payload: { ok: true, dualSystems: { large: { ready: false }, sme: { ready: false } } }
  } as BackgroundResponse)

  const host = document.createElement('div')
  app = createApp(MismatchCheckWorkflowPage)
  app.directive('hint', {})
  app.mount(host)

  await vi.waitFor(() => expect(host.textContent).toContain('导入本地 Excel'))

  const r1 = evaluateMismatchRow({
    fileId: '1',
    fileName: 'PI2026-0859_新申请.pdf',
    caseVolume: 'PA260001CN',
    customerVolume: 'PI2026-0859'
  }, 'large')
  const r2 = evaluateMismatchRow({
    fileId: '2',
    fileName: 'PA999999CN_说明书.pdf',
    caseVolume: 'PA260002CN',
    customerVolume: 'CUS-002'
  }, 'sme')
  const buffer = xlsxBookBytes(buildMismatchWorkbookSheets([r1, r2], true))
  const file = new File([buffer], 'history-export.xlsx', {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  })

  const input = host.querySelector<HTMLInputElement>('input[type="file"]')!
  Object.defineProperty(input, 'files', { value: [file], configurable: true })
  input.dispatchEvent(new Event('change'))

  await vi.waitFor(() => {
    expect(host.querySelector('.offline-banner')?.textContent).toContain('history-export.xlsx')
    expect(host.querySelector('.notice-info')?.textContent).toContain('共 2 条，货不对板异常 1 条')
  })

  expect(host.querySelector('tbody')?.textContent).toContain('PA999999CN_说明书.pdf')

  const select = host.querySelector<HTMLSelectElement>('.sheet-select')!
  expect(select.value).toBe('全部筛查结果')
  select.value = '货不对板排查清单'
  select.dispatchEvent(new Event('change'))

  await vi.waitFor(() => {
    expect(host.querySelector('.notice-info')?.textContent).toContain('共 1 条，货不对板异常 1 条')
  })

  const clearBtn = [...host.querySelectorAll<HTMLButtonElement>('.offline-banner button')]
    .find(btn => btn.textContent?.includes('清除离线数据'))!
  clearBtn.click()
  await nextTick()

  expect(host.querySelector('.offline-banner')).toBeNull()
  expect(host.querySelector('tbody')).toBeNull()
})

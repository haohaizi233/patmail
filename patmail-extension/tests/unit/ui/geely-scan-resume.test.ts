import { createApp, nextTick } from 'vue'
import { expect, it, vi } from 'vitest'
import GeelyProposalWorkflowPage from '../../../src/app/pages/GeelyProposalWorkflowPage.vue'
import { listGeelyExmailDomesticBatch, readGeelyExmailBodies } from '../../../src/app/services/geely-automation-client'
import type { GeelyDeskSnapshot } from '../../../src/workflow/geely-proposal-recovery'
import { parseGeelyFilingMail } from '../../../src/workflow/geely-business'

const recovery = vi.hoisted(() => ({
  get: vi.fn<(slot: string, scope: string) => Promise<unknown>>(async () => null),
  put: vi.fn<(slot: string, scope: string, snapshot: GeelyDeskSnapshot) => Promise<void>>(async () => undefined),
}))
vi.mock('../../../src/recovery/client', () => ({ createRecoveryClient: () => recovery }))
vi.mock('../../../src/app/services/geely-automation-client', () => ({
  listGeelyExmailTabs: async () => ({ ok: true, tabs: [{ id: 1, title: '企业邮', authenticated: true }] }),
  listGeelyExmailDomesticBatch: vi.fn(),
  readGeelyExmailBodies: vi.fn(),
  fetchGeelyExmailMails: vi.fn(),
  executeGeelyProposal: vi.fn(),
  syncGeelyWalStates: vi.fn(async () => ({ ok: true, receipts: {} })),
  syncGeelyFilingWalStates: vi.fn(async () => ({ ok: true, receipts: {} })),
  listGeelyWalHistory: vi.fn(async () => ({ ok: true, easyOrigin: 'http://183.36.43.44:88', items: [] })),
  openGeelyEasyProposal: vi.fn(async () => ({ ok: true })),
  verifyGeelyProposal: vi.fn(),
  resumeGeelyProposal: vi.fn(),
}))

async function settle() {
  for (let step = 0; step < 24; step += 1) await nextTick()
}

function mountFilingDesk() {
  const key = 'patmail.geelyProposalWorkflow.params.v1'
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (name: string) => storage.get(name) ?? null,
    setItem: (name: string, value: string) => storage.set(name, value),
    removeItem: (name: string) => storage.delete(name),
  })
  localStorage.setItem(key, JSON.stringify({
    selectedBusinessPresetId: 'filing-sync',
    mailKeyword: '代理机构确认收到委托',
    startDate: '2026-12-17',
    endDate: '2026-12-17',
    senderFilter: 'geelyip@geely.com',
  }))
  const root = document.createElement('div')
  const app = createApp(GeelyProposalWorkflowPage)
  app.directive('hint', {})
  app.mount(root)
  return {
    root,
    scan: () => root.querySelector<HTMLButtonElement>('.geely-fetch-row button.solid')!.click(),
    unmount: () => {
      app.unmount()
      vi.unstubAllGlobals()
      recovery.get.mockReset().mockResolvedValue(null)
    },
  }
}

const oldFilingRow = {
  mail: parseGeelyFilingMail('JL267001_代理机构递交', '案卷编号：JL267001'),
  easy: null, diff: null, receipt: null, error: '', selected: false,
}

it('uses the filing preset and saved date instead of a legacy keyword or proposal WAL parameters', async () => {
  recovery.get.mockImplementation(async (_, scope) => scope.includes('|geely-proposal:') ? {
    version: 1, savedAt: 1, startDate: '2026-12-01', endDate: '2026-12-03',
    mailKeyword: '代理机构确认收到委托', senderFilter: 'other@example.com',
    caseNumbersInput: 'JL267111', items: [], selectedIds: [], receipts: {}, statusMessage: '',
    scanCursor: {
      version: 1, nextPage: 0, totalPages: 1, scannedEmails: 0, skippedForeign: 0,
      startDate: '2026-12-01', endDate: '2026-12-03', keyword: '代理机构确认收到委托', sender: 'other@example.com',
    },
  } : {
    version: 1, presetId: 'filing-sync', savedAt: 1, filingRows: [oldFilingRow], statusMessage: '',
  })
  const list = vi.mocked(listGeelyExmailDomesticBatch).mockReset().mockResolvedValue({
    ok: true, candidates: [], totalPages: 1, hasMore: false, scannedEmails: 2, skippedForeign: 0,
  })
  const desk = mountFilingDesk()
  try {
    await settle()
    expect(desk.root.querySelector<HTMLTextAreaElement>('.geely-case-box')?.value).toBe('')
    desk.scan()
    await settle()
    expect(list).toHaveBeenCalledWith(expect.objectContaining({
      keyword: '代理机构递交', dateStart: '2026-12-17', dateEnd: '2026-12-17', senderFilter: 'geelyip@geely.com',
    }))
    expect(desk.root.querySelector('.geely-biz-panel .geely-msg')?.textContent).toContain('下方保留上次结果')
    expect(desk.root.querySelector('.geely-biz-panel tbody')?.textContent).toContain('JL267001')
  } finally {
    desk.unmount()
  }
})

it('keeps the prior filing rows and saves the complete status when every candidate body fails', async () => {
  recovery.get.mockImplementation(async (_, scope) => scope.includes('geely-biz:') ? {
    version: 1, presetId: 'filing-sync', savedAt: 1, filingRows: [oldFilingRow], statusMessage: '',
  } : null)
  vi.mocked(listGeelyExmailDomesticBatch).mockReset().mockResolvedValue({
    ok: true, candidates: [{ caseNumber: 'JL266832', mailid: 'test-mail', subject: 'JL266832_代理机构递交' }],
    totalPages: 1, hasMore: false, scannedEmails: 1, skippedForeign: 0,
  })
  const read = vi.mocked(readGeelyExmailBodies).mockReset().mockResolvedValue({ ok: false, error: '正文请求超时' })
  recovery.put.mockClear()
  const desk = mountFilingDesk()
  try {
    await settle()
    desk.scan()
    await vi.waitFor(() => {
      expect(desk.root.querySelector('.geely-biz-panel .geely-msg')?.textContent).toContain('正文读取失败 1 封')
    })
    expect(read).toHaveBeenCalledTimes(2)
    expect(desk.root.querySelector('.geely-biz-panel tbody')?.textContent).toContain('JL267001')
    expect(recovery.put.mock.lastCall?.[2].statusMessage).toContain('正文请求超时')
    expect(recovery.put.mock.lastCall?.[2].statusMessage).toContain('下方保留上次结果')
  } finally {
    desk.unmount()
  }
})

it('shows the newly parsed filing batch and blocks another scan until the result is saved', async () => {
  recovery.get.mockImplementation(async (_, scope) => scope.includes('geely-biz:') ? {
    version: 1, presetId: 'filing-sync', savedAt: 1, filingRows: [oldFilingRow], statusMessage: '',
  } : null)
  const candidate = { caseNumber: 'JL266832', mailid: 'test-mail', subject: 'JL266832_代理机构递交' }
  const list = vi.mocked(listGeelyExmailDomesticBatch).mockReset().mockResolvedValue({
    ok: true, candidates: [candidate], totalPages: 1, hasMore: false, scannedEmails: 1, skippedForeign: 0,
  })
  vi.mocked(readGeelyExmailBodies).mockReset().mockResolvedValue({
    ok: true, skippedForeign: 0,
    results: [{ ok: true, caseNumber: candidate.caseNumber, subject: candidate.subject, bodyText: '案卷编号：JL266832' }],
  })
  let finishSave = () => {}
  const save = new Promise<void>(resolve => { finishSave = resolve })
  recovery.put.mockClear().mockImplementationOnce(() => save)
  const desk = mountFilingDesk()
  try {
    await settle()
    desk.scan()
    await vi.waitFor(() => expect(recovery.put).toHaveBeenCalled())
    expect(desk.root.querySelector('.geely-biz-panel tbody')?.textContent).toContain('JL266832')
    expect(desk.root.querySelector('.geely-biz-panel tbody')?.textContent).not.toContain('JL267001')
    expect(recovery.put.mock.lastCall?.[2].statusMessage).toContain('列表命中 1 封，解析 1 条')
    expect(desk.root.querySelector<HTMLButtonElement>('.geely-fetch-row button.solid')?.disabled).toBe(true)
    desk.scan()
    expect(list).toHaveBeenCalledTimes(1)
    finishSave()
    await settle()
    expect(desk.root.querySelector<HTMLButtonElement>('.geely-fetch-row button.solid')?.disabled).toBe(false)
  } finally {
    finishSave()
    desk.unmount()
  }
})

it('reopens the same page batch after a partial body failure and appends only unread cases', async () => {
  const candidates = Array.from({ length: 7 }, (_, index) => ({
    caseNumber: `JL26736${index}`, mailid: `mail-${index}`, subject: `JL26736${index}_委托`,
  }))
  const list = vi.mocked(listGeelyExmailDomesticBatch).mockReset().mockResolvedValue({
    ok: true, candidates, totalPages: 2, hasMore: false, scannedEmails: 7, skippedForeign: 0,
  })
  const resultFor = (candidate: (typeof candidates)[number]) => ({
    ok: true, caseNumber: candidate.caseNumber, subject: candidate.subject,
    bodyText: `案卷编号：${candidate.caseNumber}\n专利名称：设计\n专利类型：外观设计`,
  })
  const read = vi.mocked(readGeelyExmailBodies)
    .mockReset()
    .mockResolvedValueOnce({ ok: true, results: candidates.slice(0, 6).map(resultFor), skippedForeign: 0 })
    .mockResolvedValueOnce({ ok: false, error: '正文读取暂时失败' })
    .mockResolvedValueOnce({ ok: true, results: [resultFor(candidates[6])], skippedForeign: 0 })

  const root = document.createElement('div')
  const app = createApp(GeelyProposalWorkflowPage)
  app.directive('hint', {})
  app.mount(root)
  const findButton = (name: string) => Array.from(root.querySelectorAll('button')).find(b => b.textContent?.includes(name))
  try {
    await settle()
    findButton('一键扫描国内待立案')?.click()
    await settle()
    expect(root.textContent).toContain('正文读取暂时失败')
    expect(recovery.put.mock.lastCall?.[2].scanCursor).toMatchObject({ nextPage: 0, scannedEmails: 0 })

    findButton('继续扫描')?.click()
    await settle()
    expect(list.mock.calls.map(([query]) => query.startPage)).toEqual([0, 0])
    expect(read).toHaveBeenLastCalledWith({ tabId: 1, candidates: candidates.slice(6) })
    expect(root.querySelector<HTMLTextAreaElement>('.geely-case-box')?.value.split('\n')).toEqual(candidates.map(c => c.caseNumber))
    expect(root.textContent).toContain('已扫描 7 封邮件')
    expect(findButton('继续扫描')).toBeUndefined()
  } finally {
    app.unmount()
  }
})

it('persists the first page cursor before a failed list batch so it can be retried', async () => {
  vi.mocked(listGeelyExmailDomesticBatch).mockClear()
  recovery.put.mockClear()
  const list = vi.mocked(listGeelyExmailDomesticBatch)
    .mockResolvedValueOnce({ ok: false, error: 'HTTP 404' })
    .mockResolvedValueOnce({
      ok: true, candidates: [], totalPages: 1, hasMore: false, scannedEmails: 0, skippedForeign: 0,
    })
  const root = document.createElement('div')
  const app = createApp(GeelyProposalWorkflowPage)
  app.directive('hint', {})
  app.mount(root)
  const findButton = (name: string) => Array.from(root.querySelectorAll('button')).find(b => b.textContent?.includes(name))
  try {
    await settle()
    findButton('一键扫描国内待立案')?.click()
    await settle()
    expect(root.textContent).toContain('HTTP 404')
    expect(recovery.put.mock.lastCall?.[2].scanCursor).toMatchObject({ nextPage: 0, totalPages: 1 })

    findButton('继续扫描')?.click()
    await settle()
    expect(list.mock.calls.map(([query]) => query.startPage)).toEqual([0, 0])
    expect(findButton('继续扫描')).toBeUndefined()
  } finally {
    app.unmount()
  }
})

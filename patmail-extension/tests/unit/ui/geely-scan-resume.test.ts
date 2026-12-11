import { createApp, nextTick } from 'vue'
import { expect, it, vi } from 'vitest'
import GeelyProposalWorkflowPage from '../../../src/app/pages/GeelyProposalWorkflowPage.vue'
import { listGeelyExmailDomesticBatch, readGeelyExmailBodies } from '../../../src/app/services/geely-automation-client'
import type { GeelyDeskSnapshot } from '../../../src/workflow/geely-proposal-recovery'

const recovery = vi.hoisted(() => ({
  get: vi.fn(async () => null),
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
  listGeelyWalHistory: vi.fn(async () => ({ ok: true, easyOrigin: 'http://183.36.43.44:88', items: [] })),
  openGeelyEasyProposal: vi.fn(async () => ({ ok: true })),
  verifyGeelyProposal: vi.fn(),
  resumeGeelyProposal: vi.fn(),
}))

async function settle() {
  for (let step = 0; step < 24; step += 1) await nextTick()
}

it('reopens the same page batch after a partial body failure and appends only unread cases', async () => {
  const candidates = Array.from({ length: 7 }, (_, index) => ({
    caseNumber: `JL26736${index}`, mailid: `mail-${index}`, subject: `JL26736${index}_委托`,
  }))
  const list = vi.mocked(listGeelyExmailDomesticBatch).mockResolvedValue({
    ok: true, candidates, totalPages: 2, hasMore: false, scannedEmails: 7, skippedForeign: 0,
  })
  const resultFor = (candidate: (typeof candidates)[number]) => ({
    ok: true, caseNumber: candidate.caseNumber, subject: candidate.subject,
    bodyText: `案卷编号：${candidate.caseNumber}\n专利名称：设计\n专利类型：外观设计`,
  })
  const read = vi.mocked(readGeelyExmailBodies)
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

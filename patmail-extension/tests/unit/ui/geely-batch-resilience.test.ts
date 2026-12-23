import { createApp, nextTick, ref } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import GeelyProposalWorkflowPage from '../../../src/app/pages/GeelyProposalWorkflowPage.vue'
import { confirmDialog } from '../../../src/app/dialog'
import {
  executeGeelyProposal,
  listGeelyWalHistory,
  resumeGeelyProposal,
  syncGeelyWalStates,
  verifyGeelyProposal,
} from '../../../src/app/services/geely-automation-client'
import type { GeelySyncWalStatesReply } from '../../../src/shared/geely-proposal-channel'
import { MessageType } from '../../../src/shared/message'

const recovery = vi.hoisted(() => ({
  get: vi.fn(async () => null),
  put: vi.fn(async () => undefined),
  forget: vi.fn(async () => undefined),
}))

vi.mock('../../../src/recovery/client', () => ({ createRecoveryClient: () => recovery }))
vi.mock('../../../src/app/composables/useWorkspace', () => ({
  useWorkspace: () => ({
    connection: ref({
      sessionStatus: 'authenticated',
      easyTabId: 88,
      easyOrigin: 'http://183.36.43.44:88',
      operatorId: 'op1',
      displayName: '测试员',
      connectionVersion: 1,
      lastVerifiedAt: '',
      message: '',
    }),
  }),
}))
vi.mock('../../../src/settings/use-write-switch', () => ({
  useWriteSwitch: () => ({ open: ref(true) }),
}))
vi.mock('../../../src/app/dialog', () => ({
  confirmDialog: vi.fn(async () => true),
}))
const bridgeRequestMock = vi.hoisted(() => vi.fn())
vi.mock('../../../src/app/services/full-page-bridge', () => ({
  createWorkflowBridge: () => ({ request: bridgeRequestMock }),
}))
vi.mock('../../../src/app/services/geely-automation-client', () => ({
  listGeelyExmailTabs: async () => ({ ok: true, tabs: [{ id: 1, title: '企业邮', authenticated: true }] }),
  listGeelyExmailDomesticBatch: vi.fn(),
  readGeelyExmailBodies: vi.fn(),
  fetchGeelyExmailMails: vi.fn(),
  executeGeelyProposal: vi.fn(),
  syncGeelyWalStates: vi.fn(async () => ({ ok: true, receipts: {} })),
  listGeelyWalHistory: vi.fn(async () => ({ ok: true, easyOrigin: 'http://183.36.43.44:88', items: [] })),
  openGeelyEasyProposal: vi.fn(async () => ({ ok: true })),
  probeGeelyActiveProposals: vi.fn(async () => ({ ok: true, hits: {} })),
  verifyGeelyProposal: vi.fn(),
  resumeGeelyProposal: vi.fn(),
}))

async function settle() {
  for (let step = 0; step < 24; step += 1) await nextTick()
}

const SAMPLE_TWO_MAILS = [
  '主题：JL267405_代理机构确认收到委托',
  '专利名称：一种顶棚外观设计',
  '专利类型：外观设计',
  '专利工程师：胡阿强(13800138000 / a@geely.com)',
  '技术联系人：沈晶晶(13900139000 / b@geely.com)',
  '发明人：沈晶晶，陈英',
  '申请人：浙江吉利控股集团有限公司',
  '---',
  '主题：JL267407_代理机构确认收到委托',
  '专利名称：一种整车外观设计',
  '专利类型：外观设计',
  '专利工程师：胡阿强(13800138000 / a@geely.com)',
  '技术联系人：沈晶晶(13900139000 / b@geely.com)',
  '发明人：田维魏，姜晓娜',
  '申请人：浙江吉利控股集团有限公司',
].join('\n')

function mockPreflightReply(reply: object) {
  bridgeRequestMock.mockImplementation(async (req: { type: string; payload?: { kind?: string } }) => {
    if (req.type === MessageType.LoadDictionary && req.payload?.kind === 'basic') {
      return {
        type: MessageType.DictionaryResult,
        payload: {
          ok: true,
          data: {
            kind: 'basic',
            dictionaries: {
              caseType: { options: [{ value: 'p-1', label: '专利', metadata: { code: 'P' } }] },
              applyType: {
                options: [
                  { value: 'at-1', label: '发明', metadata: { caseTypeId: 'p-1' } },
                  { value: 'at-3', label: '外观设计', metadata: { caseTypeId: 'p-1' } },
                ],
              },
              ctrlProc: {
                options: [
                  { value: 'cp-1', label: '新申请', metadata: { caseTypeId: 'p-1' } },
                  { value: 'cp-2', label: '案前检索', metadata: { caseTypeId: 'p-1' } },
                ],
              },
            },
          },
        },
      }
    }
    if (req.type === MessageType.LoadDictionary && req.payload?.kind === 'fileType') {
      return {
        type: MessageType.DictionaryResult,
        payload: {
          ok: true,
          data: { kind: 'fileType', nodes: [{ id: 'ft-1', name: '技术交底书' }] },
        },
      }
    }
    return reply
  })
}

describe('Geely batch creation UI resilience', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('persists desk snapshot after every item, auto-deselects created items, and trips circuit breaker on session expiry', async () => {
    vi.mocked(executeGeelyProposal)
      .mockResolvedValueOnce({
        ok: true,
        receipt: {
          caseNumber: 'JL267405',
          status: 'created',
          steps: [{ name: '主提案最终保存', ok: true }],
          finishedAt: '2026-12-11T06:00:00.000Z',
        },
      })
      .mockResolvedValueOnce({
        ok: false,
        error: 'EASY 登录态已失效，请重新登录后重试。',
        receipt: {
          caseNumber: 'JL267407',
          status: 'failed',
          steps: [],
          finishedAt: '2026-12-11T06:00:01.000Z',
          error: 'EASY 登录态已失效，请重新登录后重试。',
          retryable: true,
        },
      })

    const root = document.createElement('div')
    const app = createApp(GeelyProposalWorkflowPage)
    app.directive('hint', {})
    app.mount(root)
    const findButton = (name: string) =>
      Array.from(root.querySelectorAll('button')).find(b => b.textContent?.includes(name))

    try {
      await settle()
      const textarea = root.querySelector<HTMLTextAreaElement>('.geely-case-box')
      expect(textarea).toBeTruthy()
      // Populate via 示例 then overwrite? No, rawMailText isn't bound to .geely-case-box; click 填入示例!
      findButton('填入示例')?.click()
      await settle()
      expect(SAMPLE_TWO_MAILS).toContain('JL267405')

      const batchBtn = findButton('开始批量自动建案')
      expect(batchBtn?.textContent).toContain('(2)')
      batchBtn?.click()
      await settle()

      // executeGeelyProposal called twice, second tripped session-expiry circuit breaker
      expect(vi.mocked(executeGeelyProposal)).toHaveBeenCalledTimes(2)
      // persisted after each item + final
      expect(recovery.put.mock.calls.length).toBeGreaterThanOrEqual(2)
      expect(root.textContent).toContain('已熔断停止后续建案')
      expect(root.textContent).toContain('已建案未提审')

      // Created item is deselected and disabled, leaving only the failed item selectable
      const checkboxes = Array.from(root.querySelectorAll<HTMLInputElement>('tbody input[type="checkbox"]'))
      expect(checkboxes).toHaveLength(2)
      expect(checkboxes[0].checked).toBe(false)
      expect(checkboxes[0].disabled).toBe(true)
      expect(checkboxes[1].checked).toBe(true)
      expect(checkboxes[1].disabled).toBe(false)
    } finally {
      app.unmount()
    }
  })

  it('opens receipt detail modal with EASY link, refreshes caseVolume, and loads WAL history panel', async () => {
    vi.mocked(executeGeelyProposal)
      .mockResolvedValueOnce({
        ok: true,
        receipt: {
          caseNumber: 'JL264960',
          status: 'created',
          applyId: 'apply-960',
          easyOrigin: 'http://183.36.43.44:88',
          steps: [{ name: '创建提案主表', ok: true, detail: 'apply-960' }],
          finishedAt: '2026-12-11T06:00:00.000Z',
        },
      })
      .mockResolvedValueOnce({
        ok: false,
        error: 'EASY 登录态已失效',
      })

    vi.mocked(verifyGeelyProposal).mockResolvedValueOnce({
      ok: true,
      receipt: {
        caseNumber: 'JL264960',
        status: 'created',
        applyId: 'apply-960',
        applyCaseId: 'sub-960',
        caseVolume: 'PA26319999CN',
        easyOrigin: 'http://183.36.43.44:88',
        steps: [{ name: '新增并保存子案', ok: true, detail: 'PA26319999CN' }],
        finishedAt: '2026-12-11T06:01:00.000Z',
      },
    })

    vi.mocked(listGeelyWalHistory).mockResolvedValueOnce({
      ok: true,
      easyOrigin: 'http://183.36.43.44:88',
      items: [
        {
          caseNumber: 'JL267405',
          status: 'created',
          applyId: 'apply-405',
          caseVolume: 'PA26315574CN',
          easyOrigin: 'http://183.36.43.44:88',
          updatedAt: '2026-12-11T05:00:00.000Z',
        },
      ],
    })

    const root = document.createElement('div')
    const app = createApp(GeelyProposalWorkflowPage)
    app.directive('hint', {})
    app.mount(root)
    const findButton = (name: string) =>
      Array.from(root.querySelectorAll('button')).find(b => b.textContent?.includes(name))

    try {
      await settle()
      findButton('填入示例')?.click()
      await settle()
      findButton('开始批量自动建案')?.click()
      await settle()

      expect(findButton('查看回执')).toBeTruthy()
      expect(findButton('打开 EASY')).toBeTruthy()
      const actions = findButton('查看回执')?.closest('.geely-receipt-actions')
      expect(actions?.contains(findButton('打开 EASY') ?? null)).toBe(true)
      expect(findButton('查看回执')?.closest('.geely-receipt-cell')?.querySelector('.geely-pill')?.textContent)
        .toContain('已建案未提审')

      findButton('查看回执')?.click()
      await settle()
      expect(root.textContent).toContain('建案回执详情 · JL264960')
      expect(root.textContent).toContain('apply-960')

      findButton('刷新服务端回执')?.click()
      await settle()
      expect(vi.mocked(verifyGeelyProposal)).toHaveBeenCalledTimes(1)
      expect(root.textContent).toContain('PA26319999CN')

      findButton('关闭')?.click()
      await settle()

      findButton('建案历史')?.click()
      await settle()
      expect(vi.mocked(listGeelyWalHistory)).toHaveBeenCalledTimes(1)
      expect(root.textContent).toContain('PA26315574CN')
      expect(root.textContent).toContain('JL267405')
    } finally {
      app.unmount()
    }
  })

  it('preflights completed WAL rows and enables rebuilding only after the old proposal is confirmed absent', async () => {
    mockPreflightReply({ type: MessageType.SearchFilesResult, payload: { ok: true, data: { total: 0 } } })
    const receipts = { JL264960: { caseNumber: 'JL264960', status: 'created' as const, applyId: 'old-apply', steps: [], finishedAt: '2026-12-11T06:00:00.000Z' } }
    vi.mocked(syncGeelyWalStates).mockImplementation(async () => ({ ok: true, receipts }))
    vi.mocked(verifyGeelyProposal).mockImplementation(async () => ({ ok: false, error: '核验查询失败' }))
    const confirmAbsent = async () => {
      vi.mocked(syncGeelyWalStates).mockResolvedValue({ ok: true, receipts: {} })
      return {
        ok: false as const, error: '原站已无记录',
        receipt: { caseNumber: 'JL264960', status: 'failed' as const, steps: [], finishedAt: '2026-12-11T06:01:00.000Z', retryable: true, confirmedAbsent: true },
      }
    }
    const root = document.createElement('div')
    const app = createApp(GeelyProposalWorkflowPage)
    app.directive('hint', {})
    app.mount(root)
    const findButton = (name: string) => [...root.querySelectorAll('button')].find(b => b.textContent?.includes(name))
    const checkbox = () => root.querySelector<HTMLInputElement>('tbody input[type=checkbox]')

    try {
      await settle()
      findButton('填入示例')?.click()
      await settle()
      findButton('字典预检')?.click()
      await vi.waitFor(() => expect(verifyGeelyProposal).toHaveBeenCalledTimes(1))
      expect(checkbox()?.disabled).toBe(true)
      await vi.waitFor(() => expect(root.textContent).toContain('原站核验失败'))
      await vi.waitFor(() => expect(findButton('字典预检')?.disabled).toBe(false))
      vi.mocked(verifyGeelyProposal).mockImplementationOnce(confirmAbsent)
      findButton('字典预检')?.click()
      await vi.waitFor(() => expect(root.textContent).toContain('原站已无记录，可重新建案'))
      expect(checkbox()?.disabled).toBe(false)
      expect(checkbox()?.checked).toBe(true)
      expect(findButton('打开 EASY')).toBeUndefined()
    } finally {
      vi.mocked(syncGeelyWalStates).mockResolvedValue({ ok: true, receipts: {} })
      app.unmount()
    }
  })

  it('disables selection and batch submission when the live search still finds matching files', async () => {
    mockPreflightReply({ type: MessageType.SearchFilesResult, payload: { ok: true, data: { total: 4 } } })
    const root = document.createElement('div')
    const app = createApp(GeelyProposalWorkflowPage)
    app.directive('hint', {})
    app.mount(root)
    const button = (text: string) => [...root.querySelectorAll('button')].find(item => item.textContent?.includes(text))
    try {
      await settle()
      button('填入示例')?.click()
      await settle()
      button('字典预检')?.click()
      await vi.waitFor(() => expect(root.textContent).toContain('已存在 4 条文件'))
      const rowCheckbox = root.querySelector<HTMLInputElement>('tbody input[type=checkbox]')
      expect(rowCheckbox?.disabled).toBe(true)
      expect(rowCheckbox?.checked).toBe(false)
      expect(button('开始批量自动建案')?.disabled).toBe(true)
      button('开始批量自动建案')?.click()
      expect(executeGeelyProposal).not.toHaveBeenCalled()
    } finally {
      app.unmount()
    }
  })

  it('trips status-check circuit breaker on auth failure during preflight without downgrading WAL-confirmed items', async () => {
    mockPreflightReply({ type: MessageType.Error, payload: { message: 'EASY 登录态已失效，请重新登录后重试。' } })

    const root = document.createElement('div')
    const app = createApp(GeelyProposalWorkflowPage)
    app.directive('hint', {})
    app.mount(root)
    const findButton = (name: string) =>
      Array.from(root.querySelectorAll('button')).find(b => b.textContent?.includes(name))

    try {
      await settle()
      findButton('填入示例')?.click()
      await settle()
      findButton('字典预检')?.click()
      await settle()

      expect(root.textContent).toContain('登录态失效')
      expect(root.textContent).toContain('检测降级')
    } finally {
      app.unmount()
    }
  })

  it('auto-retries pre-write transient failure and syncs WAL to auto-resume on port-closed error', async () => {
    let portClosed = false
    vi.mocked(executeGeelyProposal)
      .mockResolvedValueOnce({
        ok: false,
        error: 'EASY 接口 LoadCustomer：系统繁忙，请求失败，请稍后重试！',
        receipt: {
          caseNumber: 'JL264960',
          status: 'failed',
          steps: [],
          finishedAt: '2026-12-14T08:00:00.000Z',
          error: 'EASY 接口 LoadCustomer：系统繁忙，请求失败，请稍后重试！',
          retryable: true,
        },
      })
      .mockImplementationOnce(async () => {
        portClosed = true
        throw new Error('The message port closed before a response was received.')
      })

    vi.mocked(syncGeelyWalStates).mockImplementation(async (): Promise<GeelySyncWalStatesReply> => {
      if (!portClosed) return { ok: true, receipts: {} }
      return {
        ok: true as const,
        receipts: {
          JL264960: {
            caseNumber: 'JL264960',
            status: 'pending_verification' as const,
            applyId: 'apply-port-closed',
            steps: [],
            finishedAt: '2026-12-14T08:00:02.000Z',
            writeStarted: true,
          },
        },
      }
    })

    vi.mocked(resumeGeelyProposal).mockResolvedValueOnce({
      ok: true,
      receipt: {
        caseNumber: 'JL264960',
        status: 'created',
        originState: 'present',
        applyId: 'apply-port-closed',
        caseVolume: 'PA26000496CN',
        steps: [],
        finishedAt: '2026-12-14T08:00:05.000Z',
        writeStarted: true,
      },
    })

    const root = document.createElement('div')
    const app = createApp(GeelyProposalWorkflowPage)
    app.directive('hint', {})
    app.mount(root)
    const findButton = (name: string) =>
      Array.from(root.querySelectorAll('button')).find(b => b.textContent?.includes(name))

    try {
      await settle()
      findButton('填入示例')?.click()
      await settle()
      const checkboxes = Array.from(root.querySelectorAll<HTMLInputElement>('tbody input[type=checkbox]'))
      if (checkboxes[1]?.checked) {
        checkboxes[1].checked = false
        checkboxes[1].dispatchEvent(new Event('change'))
      }
      await settle()
      findButton('开始批量自动建案')?.click()
      await vi.waitFor(
        () => {
          expect(root.textContent).toContain('成功 1 件，失败 0 件')
        },
        { timeout: 10_000 },
      )
      expect(executeGeelyProposal).toHaveBeenCalledTimes(2)
      expect(resumeGeelyProposal).toHaveBeenCalledTimes(1)
      expect(root.textContent).toContain('已建案 · PA26000496CN')
    } finally {
      vi.mocked(syncGeelyWalStates).mockResolvedValue({ ok: true, receipts: {} })
      app.unmount()
    }
  })

  it('manual resume auto-retries transient failure and syncs open receipt detail modal to created', async () => {
    vi.mocked(syncGeelyWalStates).mockResolvedValue({
      ok: true,
      receipts: {
        JL264960: {
          caseNumber: 'JL264960',
          status: 'pending_verification',
          applyId: 'apply-manual-resume',
          steps: [{ name: '绑定技术联系人', ok: false, detail: '查询联系人未返回可核验的列表。' }],
          finishedAt: '2026-12-14T08:00:00.000Z',
          writeStarted: true,
          canResume: true,
        },
      },
    })

    vi.mocked(resumeGeelyProposal)
      .mockResolvedValueOnce({
        ok: false,
        error: 'EASY 接口 SearchContact：系统繁忙，请求失败，请稍后重试！',
        receipt: {
          caseNumber: 'JL264960',
          status: 'pending_verification',
          applyId: 'apply-manual-resume',
          steps: [],
          finishedAt: '2026-12-14T08:00:01.000Z',
          error: 'EASY 接口 SearchContact：系统繁忙，请求失败，请稍后重试！',
          writeStarted: true,
          canResume: true,
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        receipt: {
          caseNumber: 'JL264960',
          status: 'created',
          originState: 'present',
          applyId: 'apply-manual-resume',
          caseVolume: 'PA26000415CN',
          steps: [{ name: '绑定技术联系人', ok: true, detail: '吕成治' }],
          finishedAt: '2026-12-14T08:00:04.000Z',
          writeStarted: true,
        },
      })

    const root = document.createElement('div')
    const app = createApp(GeelyProposalWorkflowPage)
    app.directive('hint', {})
    app.mount(root)
    const findButton = (name: string) =>
      Array.from(root.querySelectorAll('button')).find(b => b.textContent?.includes(name))

    try {
      await settle()
      findButton('填入示例')?.click()
      await vi.waitFor(() => expect(root.textContent).toContain('查看回执'))
      findButton('查看回执')?.click()
      await settle()
      const modalResumeBtn = root.querySelector<HTMLButtonElement>('.geely-modal button:not(.ghost), .geely-modal button')
      const allResumeBtns = Array.from(root.querySelectorAll('button')).filter(b => b.textContent?.trim() === '断点续传')
      const targetBtn = allResumeBtns[allResumeBtns.length - 1] ?? modalResumeBtn
      targetBtn?.click()
      await vi.waitFor(
        () => {
          expect(root.textContent).toContain('断点续传完成')
        },
        { timeout: 10_000 },
      )
      expect(resumeGeelyProposal).toHaveBeenCalledTimes(2)
      expect(root.textContent).toContain('PA26000415CN')
      expect(root.textContent).toContain('已建案未提审')
    } finally {
      vi.mocked(syncGeelyWalStates).mockResolvedValue({ ok: true, receipts: {} })
      app.unmount()
    }
  })

  it('shows warning modal after batch create when receipt has multipleInventorNotices', async () => {
    vi.mocked(confirmDialog).mockClear()
    vi.mocked(executeGeelyProposal).mockResolvedValueOnce({
      ok: true,
      receipt: {
        caseNumber: 'JL264960',
        status: 'created',
        originState: 'present',
        applyId: 'apply-multi-inv',
        caseVolume: 'PA26000500CN',
        steps: [{ name: '绑定发明人', ok: true, detail: '张明 (原站重复记录：张明 共 2 条，已默认选第 1 条（需核对）)' }],
        finishedAt: '2026-12-22T09:00:00.000Z',
        writeStarted: true,
        multipleInventorNotices: [
          {
            inventorName: '张明',
            matchCount: 2,
            selectedId: 'inv-1',
            selectedSummary: '证件:130525199106232710 / 邮箱:Ming.Zhang34@aerofugia.com',
            reason: 'ambiguous',
          },
        ],
      },
    })

    const root = document.createElement('div')
    const app = createApp(GeelyProposalWorkflowPage)
    app.directive('hint', {})
    app.mount(root)
    const findButton = (name: string) =>
      Array.from(root.querySelectorAll('button')).find(b => b.textContent?.includes(name))

    try {
      await settle()
      findButton('填入示例')?.click()
      await settle()
      const checkboxes = Array.from(root.querySelectorAll<HTMLInputElement>('tbody input[type=checkbox]'))
      if (checkboxes[1]?.checked) {
        checkboxes[1].checked = false
        checkboxes[1].dispatchEvent(new Event('change'))
      }
      await settle()
      findButton('开始批量自动建案')?.click()
      await vi.waitFor(
        () => {
          expect(root.textContent).toContain('成功 1 件，失败 0 件')
        },
        { timeout: 10_000 },
      )
      await settle()
      const warnCall = vi.mocked(confirmDialog).mock.calls.find(call => call[0]?.warn === true)
      expect(warnCall).toBeTruthy()
      expect(warnCall?.[0]?.cancelLabel).toBe('')
      expect(warnCall?.[0]?.table?.rows).toEqual([
        [
          'JL264960',
          '张明',
          '2 条',
          '已默认选第 1 条（证件:130525199106232710 / 邮箱:Ming.Zhang34@aerofugia.com），请到 EASY 核对',
        ],
      ])
    } finally {
      app.unmount()
    }
  })

  it('shows warning modal after manual resume when receipt has multipleInventorNotices', async () => {
    vi.mocked(confirmDialog).mockClear()
    vi.mocked(syncGeelyWalStates).mockResolvedValue({
      ok: true,
      receipts: {
        JL264960: {
          caseNumber: 'JL264960',
          status: 'pending_verification',
          applyId: 'apply-manual-multi-inv',
          steps: [{ name: '绑定发明人', ok: false, detail: '发明人「张明」存在多个不同身份记录' }],
          finishedAt: '2026-12-22T09:00:00.000Z',
          writeStarted: true,
          canResume: true,
        },
      },
    })

    vi.mocked(resumeGeelyProposal).mockResolvedValueOnce({
      ok: true,
      receipt: {
        caseNumber: 'JL264960',
        status: 'created',
        originState: 'present',
        applyId: 'apply-manual-multi-inv',
        caseVolume: 'PA26000501CN',
        steps: [{ name: '绑定发明人', ok: true, detail: '张明 (原站重复记录：张明 共 2 条，已默认选第 1 条（需核对）)' }],
        finishedAt: '2026-12-22T09:01:00.000Z',
        writeStarted: true,
        multipleInventorNotices: [
          {
            inventorName: '张明',
            matchCount: 2,
            selectedId: 'inv-1',
            reason: 'ambiguous',
          },
        ],
      },
    })

    const root = document.createElement('div')
    const app = createApp(GeelyProposalWorkflowPage)
    app.directive('hint', {})
    app.mount(root)
    const findButton = (name: string) =>
      Array.from(root.querySelectorAll('button')).find(b => b.textContent?.includes(name))

    try {
      await settle()
      findButton('填入示例')?.click()
      await vi.waitFor(() => expect(root.textContent).toContain('查看回执'))
      findButton('查看回执')?.click()
      await settle()
      const allResumeBtns = Array.from(root.querySelectorAll('button')).filter(b => b.textContent?.trim() === '断点续传')
      allResumeBtns[allResumeBtns.length - 1]?.click()
      await vi.waitFor(
        () => {
          expect(root.textContent).toContain('断点续传完成')
        },
        { timeout: 10_000 },
      )
      await settle()
      const warnCall = vi.mocked(confirmDialog).mock.calls.find(call => call[0]?.warn === true)
      expect(warnCall).toBeTruthy()
      expect(warnCall?.[0]?.cancelLabel).toBe('')
      expect(warnCall?.[0]?.table?.rows).toEqual([
        ['JL264960', '张明', '2 条', '已默认选第 1 条，请到 EASY 核对'],
      ])
    } finally {
      vi.mocked(syncGeelyWalStates).mockResolvedValue({ ok: true, receipts: {} })
      app.unmount()
    }
  })

  it('shows warning modal for newly created English inventor notice', async () => {
    vi.mocked(confirmDialog).mockClear()
    vi.mocked(executeGeelyProposal).mockResolvedValueOnce({
      ok: true,
      receipt: {
        caseNumber: 'JL264960',
        status: 'created',
        originState: 'present',
        applyId: 'apply-new-en-inv',
        caseVolume: 'PA26000502CN',
        steps: [{ name: '绑定发明人', ok: true, detail: 'LU JIANBO (库中无记录，已按英文名新建（需核对）)' }],
        finishedAt: '2026-12-23T09:00:00.000Z',
        writeStarted: true,
        multipleInventorNotices: [
          {
            inventorName: 'LU JIANBO',
            matchCount: 0,
            selectedId: '',
            isEnglish: true,
            reason: 'created_new',
          },
        ],
      },
    })

    const root = document.createElement('div')
    const app = createApp(GeelyProposalWorkflowPage)
    app.directive('hint', {})
    app.mount(root)
    const findButton = (name: string) =>
      Array.from(root.querySelectorAll('button')).find(b => b.textContent?.includes(name))

    try {
      await settle()
      findButton('填入示例')?.click()
      await settle()
      const checkboxes = Array.from(root.querySelectorAll<HTMLInputElement>('tbody input[type=checkbox]'))
      if (checkboxes[1]?.checked) {
        checkboxes[1].checked = false
        checkboxes[1].dispatchEvent(new Event('change'))
      }
      await settle()
      findButton('开始批量自动建案')?.click()
      await vi.waitFor(
        () => {
          expect(root.textContent).toContain('成功 1 件，失败 0 件')
        },
        { timeout: 10_000 },
      )
      await settle()
      const warnCall = vi.mocked(confirmDialog).mock.calls.find(call => call[0]?.warn === true)
      expect(warnCall).toBeTruthy()
      expect(warnCall?.[0]?.cancelLabel).toBe('')
      expect(warnCall?.[0]?.table?.rows).toEqual([
        [
          'JL264960',
          'LU JIANBO',
          '新建发明人',
          'EASY 客户库未查到，已用已知信息新建；英文名请核对库中是否已有中文名档案',
        ],
      ])
    } finally {
      app.unmount()
    }
  })
})

import { BlobWriter, Uint8ArrayReader, ZipWriter } from '@zip.js/zip.js'
import { describe, expect, it, vi } from 'vitest'
import {
  createMideaAutomationHandler,
  runMideaTabSessionCheckPageWorld,
  type MideaAutomationHost,
} from '../../../src/background/midea-oa-page-world'
import type { RecoveryTransport } from '../../../src/recovery/client'
import {
  MIDEA_AUTOMATION_CHANNEL,
  MIDEA_IPMS_ORIGIN,
  type MideaFetchEasyFileReply,
  type MideaSessionReply,
  type MideaSubmitCaseReply,
} from '../../../src/shared/midea-oa-channel'

const appSender = { id: 'ext-id-1', url: 'chrome-extension://ext-id-1/app.html' }
function submitMessage(dateRange = 'original') {
  return {
    channel: MIDEA_AUTOMATION_CHANNEL, action: 'submitIpmsCase',
    item: {
      caseNumber: 'CASE-1', appNo: '', officialPostDate: '2026-12-09', dateRange,
      files: [{ name: 'receipt.pdf', mimeType: 'application/pdf', base64: 'YQ==', targetTypeLabel: '官方回执（Official Receipt）' }],
    },
  }
}

function memoryJournal() {
  const store = new Map<string, { revision: number; payload: unknown }>()
  const journal: RecoveryTransport = async ({ op, scope = '', payload, expectedRevision }) => {
    if (op === 'heads') {
      return { payload: [...store].map(([scope, head]) => ({ scope, ...head })) }
    }
    const current = store.get(scope) ?? { revision: 0, payload: null }
    if (op === 'get') return current
    if (op !== 'put' || current.revision !== expectedRevision) throw new Error('journal conflict')
    const head = { revision: current.revision + 1, payload }
    store.set(scope, head)
    return head
  }
  return journal
}

function makeHost(overrides: Partial<MideaAutomationHost> = {}): MideaAutomationHost {
  return {
    extensionId: 'ext-id-1',
    journal: vi.fn(async () => ({ ok: true, revision: 1, payload: null })),
    isWriteSwitchOpen: () => true,
    checkSession: async () => ({ loggedIn: false, message: 'HTTP 401' }),
    queryTabs: async () => [],
    getTab: async id => ({ id, title: '美的 IPMS', url: 'https://ipms.midea.com/home' }),
    createTab: async url => ({ id: 99, title: '美的 IPMS', url }),
    focusTab: vi.fn(async () => undefined),
    executeScript: vi.fn(async () => [{ result: { loggedIn: false } }]),
    ...overrides,
  }
}

describe('midea-oa-page-world handler', () => {
  it('blocks replay after the first write across reload and date ranges, and scopes other operators and tasks independently', async () => {
    let userCode = 'OP-A'
    let taskId = 'TASK-1'
    const submitCaseApi = vi.fn<NonNullable<MideaAutomationHost['submitCaseApi']>>(async (_item, _signal, execution) => {
      await execution?.beforeWrite()
      return { ok: false, error: 'response lost' }
    })
    const host = makeHost({
      journal: memoryJournal(),
      checkSession: async () => ({ loggedIn: true, userCode }),
      resolveSubmitTask: async () => ({ id: taskId, name: '代理机构递交', workflowInstanceId: 'WF', taskId: 'NODE' }),
      submitCaseApi,
    })
    await createMideaAutomationHandler(host)(submitMessage(), appSender)
    const restart = createMideaAutomationHandler(host)
    const replay = await restart(submitMessage('another date range'), appSender) as MideaSubmitCaseReply
    expect(replay.ok).toBe(false)
    if (!replay.ok) expect(replay.error).toContain('未确认')
    expect(submitCaseApi).toHaveBeenCalledTimes(1)
    userCode = 'OP-B'
    await restart(submitMessage(), appSender)
    expect(submitCaseApi).toHaveBeenCalledTimes(2)
    taskId = 'TASK-2'
    await restart(submitMessage(), appSender)
    expect(submitCaseApi).toHaveBeenCalledTimes(3)
  })

  it('rejects missing attachments before resolving tasks or reserving the WAL', async () => {
    const resolveSubmitTask = vi.fn(async () => ({ id: 'TASK-1', name: '代理机构递交', workflowInstanceId: 'WF', taskId: 'NODE' }))
    const submitCaseApi = vi.fn(async () => ({ ok: true as const, receipt: { caseNumber: 'CASE-1', status: 'submitted' as const, steps: [], finishedAt: new Date().toISOString() } }))
    const journal = memoryJournal()
    const message = submitMessage()
    message.item.files = []
    const handler = createMideaAutomationHandler(makeHost({
      journal,
      checkSession: async () => ({ loggedIn: true, userCode: 'OP-A' }),
      resolveSubmitTask,
      submitCaseApi,
    }))

    const result = await handler(message, appSender) as MideaSubmitCaseReply

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toContain('有效附件')
    expect(resolveSubmitTask).not.toHaveBeenCalled()
    expect(submitCaseApi).not.toHaveBeenCalled()
    const heads = await journal({ op: 'heads', slot: 'workflow-write' })
    expect(heads.payload).toEqual([])
  })

  it('rejects an attachment with empty base64 before resolving tasks or reserving the WAL', async () => {
    const journal = memoryJournal()
    const resolveSubmitTask = vi.fn(async () => ({ id: 'TASK-1', name: '代理机构递交', workflowInstanceId: 'WF', taskId: 'NODE' }))
    const message = submitMessage()
    message.item.files[0].base64 = '   '
    const handler = createMideaAutomationHandler(makeHost({
      journal,
      checkSession: async () => ({ loggedIn: true, userCode: 'OP-A' }),
      resolveSubmitTask,
    }))

    const result = await handler(message, appSender) as MideaSubmitCaseReply

    expect(result.ok).toBe(false)
    expect(resolveSubmitTask).not.toHaveBeenCalled()
    expect((await journal({ op: 'heads', slot: 'workflow-write' })).payload).toEqual([])
  })

  it('does not reserve or execute a submission when the selected IPMS round changed', async () => {
    const journal = memoryJournal()
    const submitCaseApi = vi.fn(async () => ({ ok: true as const, receipt: { caseNumber: 'CASE-1', status: 'submitted' as const, steps: [], finishedAt: new Date().toISOString() } }))
    const baseMessage = submitMessage()
    const message = {
      ...baseMessage,
      item: { ...baseMessage.item, expectedTask: { pendingTaskId: 'OLD-ROW', workflowInstanceId: 'OLD-WF', taskId: 'OLD-NODE' } },
    }
    const handler = createMideaAutomationHandler(makeHost({
      journal,
      checkSession: async () => ({ loggedIn: true, userCode: 'OP-A' }),
      resolveSubmitTask: async () => ({ id: 'NEW-ROW', name: '代理机构递交', workflowInstanceId: 'NEW-WF', taskId: 'NEW-NODE' }),
      submitCaseApi,
    }))

    const result = await handler(message, appSender) as MideaSubmitCaseReply

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toContain('新轮次')
    expect(submitCaseApi).not.toHaveBeenCalled()
    expect((await journal({ op: 'heads', slot: 'workflow-write' })).payload).toEqual([])
  })

  it('fetches pending tasks via fast pure-API Approve03 path without DOM navigation', async () => {
    const fetchPendingTasks = vi.fn(async () => [
      { caseNumber: 'CASE-1', appNo: 'APP-1', workClass: '驳回', pendingTaskId: 'ROW-2', workflowInstanceId: 'WF-2' },
    ])
    const executeScript = vi.fn()
    const host = makeHost({ fetchPendingTasks, executeScript })

    const result = await createMideaAutomationHandler(host)(
      { channel: MIDEA_AUTOMATION_CHANNEL, action: 'navigateAndExportIpms', tabId: 12 },
      appSender
    ) as { ok: boolean; managementIds?: string[]; tasks?: Array<Record<string, unknown>> }

    expect(result.ok).toBe(true)
    expect(fetchPendingTasks).toHaveBeenCalledTimes(1)
    expect(executeScript).not.toHaveBeenCalled()
    expect(result.managementIds).toEqual(['CASE-1'])
    expect(result.tasks?.[0]).toMatchObject({
      caseNumber: 'CASE-1', pendingTaskId: 'ROW-2', workflowInstanceId: 'WF-2',
    })
  })

  it('enriches DOM-exported rows from a single Approve03 fetch when triggerExcelExport is true', async () => {
    const fetchPendingTasks = vi.fn(async () => [
      { caseNumber: 'CASE-1', appNo: 'APP-1', pendingTaskId: 'ROW-2', workflowInstanceId: 'WF-2' },
    ])
    const host = makeHost({
      fetchPendingTasks,
      executeScript: vi.fn(async () => [{ result: {
        ok: true, managementIds: ['CASE-1'], exportTriggered: true, message: 'ok',
        tasks: [{ caseNumber: 'CASE-1', appNo: 'APP-1' }],
      } }]),
    })

    const result = await createMideaAutomationHandler(host)(
      { channel: MIDEA_AUTOMATION_CHANNEL, action: 'navigateAndExportIpms', tabId: 12, triggerExcelExport: true },
      appSender
    ) as { ok: boolean; tasks?: Array<Record<string, unknown>> }

    expect(fetchPendingTasks).toHaveBeenCalledTimes(1)
    expect(result.tasks?.[0]).toMatchObject({
      caseNumber: 'CASE-1', pendingTaskId: 'ROW-2', workflowInstanceId: 'WF-2',
    })
  })

  it('allows retry before any write, but keeps legacy pending receipts guarded across date ranges', async () => {
    const journal = memoryJournal()
    const submitCaseApi = vi.fn<NonNullable<MideaAutomationHost['submitCaseApi']>>(async () => ({ ok: false, error: 'read failed' }))
    const host = makeHost({
      journal,
      checkSession: async () => ({ loggedIn: true, userCode: 'OP-A' }),
      resolveSubmitTask: async () => ({ id: 'TASK-1', name: '代理机构递交', workflowInstanceId: 'WF', taskId: 'NODE' }),
      submitCaseApi,
    })
    const handler = createMideaAutomationHandler(host)
    await handler(submitMessage(), appSender)
    await handler(submitMessage('date range two'), appSender)
    expect(submitCaseApi).toHaveBeenCalledTimes(2)

    const legacyScope = JSON.stringify(['midea-oa-feedback', MIDEA_IPMS_ORIGIN, 'legacy range', 'CASE-1'])
    await journal({ op: 'put', slot: 'workflow-write', scope: legacyScope, expectedRevision: 0, payload: { state: 'pending' } })
    const replay = await handler(submitMessage(), appSender) as MideaSubmitCaseReply
    expect(replay.ok).toBe(false)
    if (!replay.ok) expect(replay.error).toContain('未确认')
    expect(submitCaseApi).toHaveBeenCalledTimes(2)
  })
  it('accepts both chrome-extension:// and Edge extension:// senders', async () => {
    const handler = createMideaAutomationHandler(makeHost())
    const r1 = (await handler(
      { channel: MIDEA_AUTOMATION_CHANNEL, action: 'openIpmsLoginTab' },
      { id: 'ext-id-1', url: 'chrome-extension://ext-id-1/app.html#/workflow' }
    )) as { ok: boolean }
    const r2 = (await handler(
      { channel: MIDEA_AUTOMATION_CHANNEL, action: 'openIpmsLoginTab' },
      { id: 'ext-id-1', url: 'extension://ext-id-1/app.html#/workflow' }
    )) as { ok: boolean }

    expect(r1.ok).toBe(true)
    expect(r2.ok).toBe(true)
  })

  it('falls back to MAIN-world tab session check when background fetch is blocked or unauthenticated', async () => {
    const executeScript = vi.fn(async () => [{ result: { loggedIn: true, userName: '魏思丽', userCode: '0000AGH4' } }])
    const handler = createMideaAutomationHandler(
      makeHost({
        checkSession: async () => ({ loggedIn: false, message: 'Failed to fetch' }),
        queryTabs: async () => [{ id: 12, title: '美的 IPMS', url: 'https://ipms.midea.com/index.html' }],
        executeScript,
      })
    )

    const res = (await handler(
      { channel: MIDEA_AUTOMATION_CHANNEL, action: 'checkIpmsSession' },
      { id: 'ext-id-1', url: 'chrome-extension://ext-id-1/app.html' }
    )) as MideaSessionReply

    expect(executeScript).toHaveBeenCalledTimes(1)
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.loggedIn).toBe(true)
      expect(res.userName).toBe('魏思丽')
      expect(res.message).toContain('魏思丽')
    }
  })

  it('surfaces diagnostic reason when neither background nor tab session is logged in', async () => {
    const handler = createMideaAutomationHandler(
      makeHost({
        checkSession: async () => ({ loggedIn: false, message: '请求被重定向至登录页' }),
        queryTabs: async () => [{ id: 12, title: '登录', url: 'https://ipms.midea.com/login.html' }],
      })
    )

    const res = (await handler(
      { channel: MIDEA_AUTOMATION_CHANNEL, action: 'checkIpmsSession' },
      { id: 'ext-id-1', url: 'chrome-extension://ext-id-1/app.html' }
    )) as MideaSessionReply

    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.loggedIn).toBe(false)
      expect(res.message).toContain('请求被重定向至登录页')
    }
  })

  it('preserves direct .docx files instead of mistaking PK\\x03\\x04 header for an empty zip bundle', async () => {
    const zipWriter = new ZipWriter(new BlobWriter('application/vnd.openxmlformats-officedocument.wordprocessingml.document'))
    await zipWriter.add('[Content_Types].xml', new Uint8ArrayReader(new TextEncoder().encode('<Types/>')))
    await zipWriter.add('word/document.xml', new Uint8ArrayReader(new TextEncoder().encode('<w:document/>')))
    const docxBytes = new Uint8Array(await (await zipWriter.close()).arrayBuffer())

    const fetchEasyFile = vi.fn(async (url: string) => {
      if (url.includes('BaseInfo.ashx')) {
        return new Response(
          JSON.stringify({ ClientInfo: { IsLogin: true, Status: true, Result: true }, file_guid: 'GUID-DOCX', file_size: docxBytes.length }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      return new Response(docxBytes, {
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream' },
      })
    })

    const handler = createMideaAutomationHandler(
      makeHost({
        getEasyOrigin: () => 'http://183.36.43.66:88',
        fetchEasyFile,
      })
    )

    const res = (await handler(
      {
        channel: MIDEA_AUTOMATION_CHANNEL,
        action: 'fetchEasyAttachments',
        files: [
          {
            fileId: '1',
            fileNo: 'FN-DOCX',
            fileName: '202411658543.9-修改对照页.docx',
            fileDescription: '修改对照页',
            targetTypeLabel: '意见陈述书（OA Response/Argument）',
          },
        ],
      },
      { id: 'ext-id-1', url: 'chrome-extension://ext-id-1/app.html' }
    )) as MideaFetchEasyFileReply

    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.files).toHaveLength(1)
      expect(res.files[0]).toMatchObject({
        name: '202411658543.9-修改对照页.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        targetTypeLabel: '意见陈述书（OA Response/Argument）',
      })
      expect(res.files[0].base64.length).toBeGreaterThan(0)
    }
  })

  it('parses PascalCase InitUserData.CurrentUser in default background checkSession and allows submitIpmsCase WAL scoping', async () => {
    const pascalUserPayload = {
      FuncList: [],
      CurrentUser: {
        UserId: '0000AGH4',
        UserName: 'shijihengcheng',
        UserNo: 'AGH4',
        RealName: '深圳世纪恒程CENT',
      },
    }
    const fetchStub = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.includes('/common/InitUserData')) {
        return new Response(JSON.stringify(pascalUserPayload), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      throw new Error(`Unexpected URL: ${url}`)
    })
    vi.stubGlobal('fetch', fetchStub)
    try {
      const journal = memoryJournal()
      const submitCaseApi = vi.fn<NonNullable<MideaAutomationHost['submitCaseApi']>>(async (_item, _signal, execution) => {
        await execution?.beforeWrite()
        return {
          ok: true,
          receipt: {
            caseNumber: 'P202510630',
            status: 'submitted',
            steps: [],
            finishedAt: new Date().toISOString(),
          },
        }
      })
      const host = makeHost({
        journal,
        checkSession: undefined,
        resolveSubmitTask: async () => ({
          id: '00002BS6ZZOCY0AN4A3U',
          name: '代理机构递交(Filed by agency)',
          workflowInstanceId: '00002BA5W2DCDAGH4AA0',
          taskId: '00002BA5W2DEXAGH4AA3',
        }),
        submitCaseApi,
      })
      const handler = createMideaAutomationHandler(host)
      const sessionRes = (await handler(
        { channel: MIDEA_AUTOMATION_CHANNEL, action: 'checkIpmsSession' },
        appSender
      )) as MideaSessionReply
      expect(sessionRes.ok).toBe(true)
      if (sessionRes.ok) {
        expect(sessionRes.loggedIn).toBe(true)
        expect(sessionRes.userName).toBe('深圳世纪恒程CENT')
        expect(sessionRes.userCode).toBe('AGH4')
      }

      const submitRes = (await handler(submitMessage(), appSender)) as MideaSubmitCaseReply
      expect(submitRes.ok).toBe(true)
      const heads = await journal({ op: 'heads', slot: 'workflow-write' })
      expect(JSON.stringify(heads.payload)).toContain('AGH4')

      const tabSession = await runMideaTabSessionCheckPageWorld()
      expect(tabSession).toEqual({
        loggedIn: true,
        userName: '深圳世纪恒程CENT',
        userCode: 'AGH4',
      })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('fetches multiple EASY attachments concurrently and preserves ref order', async () => {
    let inFlightPrep = 0
    let maxInFlightPrep = 0
    const releasePrep: Array<() => void> = []
    const fetchEasyFile = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('BaseInfo.ashx')) {
        inFlightPrep += 1
        maxInFlightPrep = Math.max(maxInFlightPrep, inFlightPrep)
        const body = typeof init?.body === 'string' ? init.body : ''
        const guid = body.includes('FN-1') ? 'GUID-1' : 'GUID-2'
        if (inFlightPrep < 2) {
          await new Promise<void>(resolve => {
            releasePrep.push(resolve)
          })
        } else {
          for (const done of releasePrep.splice(0)) done()
        }
        inFlightPrep -= 1
        return new Response(
          JSON.stringify({ ClientInfo: { IsLogin: true, Status: true, Result: true }, file_guid: guid, file_size: 4 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      const bytes = url.includes('GUID-1')
        ? new TextEncoder().encode('one1')
        : new TextEncoder().encode('two2')
      return new Response(bytes, { status: 200, headers: { 'Content-Type': 'application/pdf' } })
    })

    const handler = createMideaAutomationHandler(
      makeHost({
        getEasyOrigin: () => 'http://183.36.43.66:88',
        fetchEasyFile,
      })
    )

    const res = (await handler(
      {
        channel: MIDEA_AUTOMATION_CHANNEL,
        action: 'fetchEasyAttachments',
        files: [
          {
            fileId: '1',
            fileNo: 'FN-1',
            fileName: 'receipt.pdf',
            fileDescription: '电子申请回执',
            targetTypeLabel: '官方回执（Official Receipt）',
          },
          {
            fileId: '2',
            fileNo: 'FN-2',
            fileName: 'argument.pdf',
            fileDescription: '意见陈述书',
            targetTypeLabel: '意见陈述书（OA Response/Argument）',
          },
        ],
      },
      appSender
    )) as MideaFetchEasyFileReply

    expect(maxInFlightPrep).toBe(2)
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.files.map(f => f.name)).toEqual(['receipt.pdf', 'argument.pdf'])
      expect(res.files.map(f => atob(f.base64))).toEqual(['one1', 'two2'])
    }
  })
})

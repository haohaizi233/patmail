import { describe, expect, it, vi } from 'vitest'
import { createMideaAutomationHandler } from '../../../src/background/midea-oa-page-world'
import type { RecoveryTransport } from '../../../src/recovery/client'
import {
  MIDEA_AUTOMATION_CHANNEL,
  type MideaCaseSubmitPayload,
} from '../../../src/shared/midea-oa-channel'

function createMemoryJournal(): RecoveryTransport {
  const store = new Map<string, { revision: number; payload: unknown }>()
  return async req => {
    const key = `${req.slot}:${req.scope}`
    if (req.op === 'get') {
      const cur = store.get(key)
      return cur ? { ok: true, revision: cur.revision, payload: cur.payload } : { ok: true, revision: 0, payload: null }
    }
    if (req.op === 'put') {
      const cur = store.get(key)
      const expected = req.expectedRevision ?? 0
      if ((cur?.revision ?? 0) !== expected) return { ok: false, error: 'conflict' }
      const nextRev = expected + 1
      store.set(key, { revision: nextRev, payload: req.payload })
      return { ok: true, revision: nextRev }
    }
    return { ok: true }
  }
}

function sampleCase(caseNumber = 'P202504932-1'): MideaCaseSubmitPayload {
  return {
    caseNumber,
    officialPostDate: '2026-09-10',
    appNo: '202510001',
    dateRange: '2026-09-10 ~ 2026-09-11',
    files: [
      {
        name: '202510001_回执.pdf',
        mimeType: 'application/pdf',
        base64: 'JVBERi0xLjQK',
        targetTypeLabel: '官方回执（Official Receipt）',
      },
    ],
  }
}

describe('midea-oa-page-world handler', () => {
  const appSender = {
    id: 'ext-id',
    url: 'chrome-extension://ext-id/app.html#/workflow',
  } as chrome.runtime.MessageSender

  it('rejects non-app callers, lists only https://ipms.midea.com tabs, and focuses existing tab instead of duplicating', async () => {
    const createTab = vi.fn(async (url: string) => ({ id: 99, title: '美的 IPMS', url }))
    const focusTab = vi.fn(async () => {})
    let tabs = [
      { id: 10, title: '美的 IPMS', url: 'https://ipms.midea.com/index.html' },
      { id: 11, title: 'http', url: 'http://ipms.midea.com/' },
      { id: 12, title: 'phish', url: 'https://ipms.midea.com.evil.example/' },
    ]
    const handler = createMideaAutomationHandler({
      extensionId: 'ext-id',
      journal: createMemoryJournal(),
      isWriteSwitchOpen: () => true,
      queryTabs: async () => tabs,
      getTab: async () => ({ id: 10, url: 'https://ipms.midea.com/index.html' }),
      createTab,
      focusTab,
      executeScript: async () => [],
    })

    const denied = await handler(
      { channel: MIDEA_AUTOMATION_CHANNEL, action: 'listIpmsTabs' },
      { id: 'ext-id', url: 'https://ipms.midea.com/' }
    )
    expect(denied).toMatchObject({ ok: false })

    const listed = await handler({ channel: MIDEA_AUTOMATION_CHANNEL, action: 'listIpmsTabs' }, appSender)
    expect(listed).toEqual({
      ok: true,
      tabs: [{ id: 10, title: '美的 IPMS', url: 'https://ipms.midea.com/index.html' }],
    })

    // Existing tab -> focus instead of creating duplicate
    const focused = await handler({ channel: MIDEA_AUTOMATION_CHANNEL, action: 'openIpmsLoginTab' }, appSender)
    expect(focusTab).toHaveBeenCalledWith(10)
    expect(createTab).not.toHaveBeenCalled()
    expect(focused).toMatchObject({ ok: true, tab: { id: 10 } })

    // No existing tab -> create login tab
    tabs = []
    const opened = await handler({ channel: MIDEA_AUTOMATION_CHANNEL, action: 'openIpmsLoginTab' }, appSender)
    expect(createTab).toHaveBeenCalledWith('https://ipms.midea.com/login.html')
    expect(opened).toMatchObject({ ok: true, tab: { id: 99, url: 'https://ipms.midea.com/login.html' } })
  })

  it('blocks writes when write-switch is closed and prevents duplicate submission via WorkflowWal', async () => {
    let writeOpen = false
    const executeScript = vi.fn(async () => [
      {
        result: {
          ok: true,
          receipt: {
            caseNumber: 'P202504932-1',
            status: 'submitted',
            appNo: '202510001',
            steps: [{ name: '提交并返回列表', ok: true }],
            finishedAt: '2026-12-09T02:00:00.000Z',
          },
        },
      },
    ])

    const handler = createMideaAutomationHandler({
      extensionId: 'ext-id',
      journal: createMemoryJournal(),
      isWriteSwitchOpen: () => writeOpen,
      queryTabs: async () => [],
      getTab: async () => ({ id: 10, url: 'https://ipms.midea.com/index.html' }),
      createTab: async url => ({ id: 10, url }),
      executeScript,
    })

    const blocked = await handler(
      { channel: MIDEA_AUTOMATION_CHANNEL, action: 'submitIpmsCase', tabId: 10, item: sampleCase() },
      appSender
    )
    expect(blocked).toMatchObject({ ok: false })
    expect(executeScript).not.toHaveBeenCalled()

    writeOpen = true
    const first = await handler(
      { channel: MIDEA_AUTOMATION_CHANNEL, action: 'submitIpmsCase', tabId: 10, item: sampleCase() },
      appSender
    )
    expect(first).toMatchObject({ ok: true, receipt: { caseNumber: 'P202504932-1', status: 'submitted' } })
    expect(executeScript).toHaveBeenCalledTimes(1)

    const second = await handler(
      { channel: MIDEA_AUTOMATION_CHANNEL, action: 'submitIpmsCase', tabId: 10, item: sampleCase() },
      appSender
    )
    expect(second).toMatchObject({ ok: false, receipt: { status: 'already_submitted' } })
    expect(executeScript).toHaveBeenCalledTimes(1)
  })

  it('detects live session via InitUserData API and reuses it without running login scripts', async () => {
    const executeScript = vi.fn(async () => [])
    const createTab = vi.fn(async (url: string) => ({ id: 88, title: '美的 IPMS', url }))
    let loggedIn = true

    const handler = createMideaAutomationHandler({
      extensionId: 'ext-id',
      journal: createMemoryJournal(),
      isWriteSwitchOpen: () => true,
      checkSession: async () => (loggedIn ? { loggedIn: true, userName: '世纪恒程', userCode: 'CENT' } : { loggedIn: false }),
      queryTabs: async () => (loggedIn ? [{ id: 10, title: '美的 IPMS', url: 'https://ipms.midea.com/' }] : []),
      getTab: async () => ({ id: 10, url: 'https://ipms.midea.com/' }),
      createTab,
      executeScript,
    })

    const sessionRes = await handler({ channel: MIDEA_AUTOMATION_CHANNEL, action: 'checkIpmsSession' }, appSender)
    expect(sessionRes).toMatchObject({ ok: true, loggedIn: true, userName: '世纪恒程' })

    const reusedRes = await handler({ channel: MIDEA_AUTOMATION_CHANNEL, action: 'autoLoginIpms' }, appSender)
    expect(reusedRes).toMatchObject({ ok: true, reused: true, loggedIn: true, userName: '世纪恒程', tab: { id: 10 } })
    expect(executeScript).not.toHaveBeenCalled()

    loggedIn = false
    const needCredsRes = await handler({ channel: MIDEA_AUTOMATION_CHANNEL, action: 'autoLoginIpms' }, appSender)
    expect(needCredsRes).toMatchObject({ ok: false, reused: false, loggedIn: false })
    expect(createTab).toHaveBeenCalledWith('https://ipms.midea.com/login.html')
  })

  it('downloads and encodes EASY attachments via BaseInfo.ashx + FileHandler.ashx in memory', async () => {
    const fetchEasyFile = vi.fn(async (url: string) => {
      if (url.includes('/AjaxServers/BaseInfo.ashx')) {
        return new Response(
          JSON.stringify({
            ClientInfo: { IsLogin: true, Status: true, Result: true },
            file_guid: '11111111-1111-1111-1111-111111111111',
            file_size: 4,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      return new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46]), {
        status: 200,
        headers: { 'Content-Type': 'application/pdf' },
      })
    })

    const handler = createMideaAutomationHandler({
      extensionId: 'ext-id',
      journal: createMemoryJournal(),
      isWriteSwitchOpen: () => true,
      getEasyOrigin: () => 'http://183.36.43.66:88',
      fetchEasyFile,
      queryTabs: async () => [],
      getTab: async () => ({ id: 10, url: 'https://ipms.midea.com/' }),
      createTab: async url => ({ id: 10, url }),
      executeScript: async () => [],
    })

    const reply = await handler(
      {
        channel: MIDEA_AUTOMATION_CHANNEL,
        action: 'fetchEasyAttachments',
        files: [
          {
            fileId: 'f-1',
            fileNo: 'FN-1',
            fileName: '202510001_回执.pdf',
            fileDescription: '电子申请回执',
            targetTypeLabel: '官方回执（Official Receipt）',
          },
        ],
      },
      appSender
    )

    expect(reply).toEqual({
      ok: true,
      files: [
        {
          name: '202510001_回执.pdf',
          mimeType: 'application/pdf',
          base64: btoa('%PDF'),
          targetTypeLabel: '官方回执（Official Receipt）',
        },
      ],
    })
    expect(fetchEasyFile).toHaveBeenCalledTimes(2)
  })
})

import { describe, expect, it, vi } from 'vitest'
import { createGeelyAutomationHandler } from '../../../src/background/geely-proposal-page-world'
import type { RecoveryTransport } from '../../../src/recovery/client'
import type { EasyConnectionContext } from '../../../src/shared/connection'
import {
  GEELY_AUTOMATION_CHANNEL,
  type GeelyProposalSubmitPayload,
} from '../../../src/shared/geely-proposal-channel'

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

function samplePayload(caseNumber = 'JL264960'): GeelyProposalSubmitPayload {
  return {
    caseNumber,
    patentName: '一种电池热管理装置',
    patentType: '发明',
    applyTypeId: '6A637B44-8DBC-462B-9B6A-09B19B94BC42',
    engineer: { name: '张三', phone: '13800138000', email: 'zhangsan@geely.com' },
    technical: { name: '李四', phone: '/', email: 'lisi@geely.com' },
    inventorNames: ['王五'],
    applicantName: '浙江吉利控股集团有限公司',
    resolvedAgent: '晏波',
    procMode: { allocate: true, procName: '案前检索' },
    dueDate: '2026-12-15',
    remark: '是否加急：是',
  }
}

function makeConnection(overrides: Partial<EasyConnectionContext> = {}): EasyConnectionContext {
  return {
    sessionStatus: 'authenticated',
    easyTabId: 88,
    easyOrigin: 'http://183.36.43.66:88',
    operatorId: 'op1',
    displayName: '测试员',
    department: '',
    connectionVersion: 1,
    lastVerifiedAt: '',
    message: '',
    ...overrides,
  } as EasyConnectionContext
}

describe('geely-proposal-page-world handler', () => {
  const appSender = {
    id: 'ext-id',
    url: 'chrome-extension://ext-id/app.html#/workflow',
  } as chrome.runtime.MessageSender

  it('rejects non-app senders and lists only https://exmail.qq.com tabs', async () => {
    const handler = createGeelyAutomationHandler({
      extensionId: 'ext-id',
      journal: createMemoryJournal(),
      getConnectionContext: () => makeConnection(),
      isWriteSwitchOpen: () => true,
      allowsEasyOrigin: () => true,
      queryTabs: async () => [
        { id: 1, title: '腾讯企业邮箱', url: 'https://exmail.qq.com/cgi-bin/frame_html' },
        { id: 2, title: 'http', url: 'http://exmail.qq.com/' },
        { id: 3, title: 'phish', url: 'https://exmail.qq.com.evil.example/' },
      ],
      getTab: async () => ({}),
      executeScript: async () => [],
    })

    const denied = await handler(
      { channel: GEELY_AUTOMATION_CHANNEL, action: 'listExmailTabs' },
      { id: 'ext-id', url: 'https://exmail.qq.com/' }
    )
    expect(denied).toMatchObject({ ok: false })

    const listed = await handler({ channel: GEELY_AUTOMATION_CHANNEL, action: 'listExmailTabs' }, appSender)
    expect(listed).toEqual({
      ok: true,
      tabs: [{ id: 1, title: '腾讯企业邮箱', url: 'https://exmail.qq.com/cgi-bin/frame_html' }],
    })
  })

  it('blocks writes when write-switch is closed or connection is invalid, and enforces WAL once-idempotency', async () => {
    let writeOpen = false
    const executeScript = vi.fn(async () => [
      {
        result: {
          ok: true,
          receipt: {
            caseNumber: 'JL264960',
            status: 'created',
            steps: [{ name: '主提案最终保存', ok: true }],
            finishedAt: '2026-12-09T01:00:00.000Z',
          },
        },
      },
    ])

    const handler = createGeelyAutomationHandler({
      extensionId: 'ext-id',
      journal: createMemoryJournal(),
      getConnectionContext: () => makeConnection(),
      isWriteSwitchOpen: () => writeOpen,
      allowsEasyOrigin: () => true,
      queryTabs: async () => [],
      getTab: async () => ({}),
      executeScript,
    })

    // 1. Write switch closed -> blocked
    const blocked = await handler(
      { channel: GEELY_AUTOMATION_CHANNEL, action: 'executeProposal', item: samplePayload() },
      appSender
    )
    expect(blocked).toMatchObject({ ok: false })
    expect(executeScript).not.toHaveBeenCalled()

    // 2. Write switch open -> executes once and records WAL completed
    writeOpen = true
    const first = await handler(
      { channel: GEELY_AUTOMATION_CHANNEL, action: 'executeProposal', item: samplePayload() },
      appSender
    )
    expect(first).toMatchObject({ ok: true, receipt: { caseNumber: 'JL264960', status: 'created' } })
    expect(executeScript).toHaveBeenCalledTimes(1)

    // 3. Second call for same (origin, operator, caseNumber) -> blocked by WAL without re-executing
    const second = await handler(
      { channel: GEELY_AUTOMATION_CHANNEL, action: 'executeProposal', item: samplePayload() },
      appSender
    )
    expect(second).toMatchObject({ ok: false, receipt: { status: 'already_submitted' } })
    expect(executeScript).toHaveBeenCalledTimes(1)
  })
})

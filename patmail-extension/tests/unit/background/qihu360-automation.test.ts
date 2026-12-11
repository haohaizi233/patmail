import { describe, expect, it, vi } from 'vitest'
import type { Qihu360ExecRequest } from '../../../src/api/qihu360-ipms-executor'
import { createQihu360AutomationHandler } from '../../../src/background/qihu360-automation'
import type { RecoveryTransport } from '../../../src/recovery/client'
import { QIHU360_AUTOMATION_CHANNEL } from '../../../src/shared/qihu360-channel'

function createMemoryJournal(): RecoveryTransport {
  const store = new Map<string, { revision: number; payload: unknown }>()
  return async req => {
    const key = `${req.slot}:${req.scope}`
    if (req.op === 'get') {
      const cur = store.get(key)
      return cur ? { revision: cur.revision, payload: cur.payload } : { revision: 0, payload: null }
    }
    if (req.op === 'put') {
      const cur = store.get(key)
      const expected = req.expectedRevision ?? 0
      if ((cur?.revision ?? 0) !== expected) throw new Error('conflict')
      const nextRev = expected + 1
      store.set(key, { revision: nextRev, payload: req.payload })
      return { revision: nextRev }
    }
    return {}
  }
}

function sampleRequest(dryRun = false): Qihu360ExecRequest {
  return {
    branch: 'examination',
    managerNo: 'P20260001',
    workClass: '第一次审查',
    targetNoticeType: '第一次审查意见通知书',
    reviewRound: 1,
    isDesignCase: false,
    fieldValues: { 发文号: '20261209001' },
    abstractText: '',
    pdfBase64: 'JVBERi0xLjQK',
    pdfFileName: 'test.pdf',
    dryRun,
  }
}

const APP_SENDER = {
  id: 'ext-1',
  url: 'chrome-extension://ext-1/app.html#/workflow',
} as chrome.runtime.MessageSender

describe('qihu360-automation background handler', () => {
  it('rejects unauthorized sender', async () => {
    const handler = createQihu360AutomationHandler({
      extensionId: 'ext-1',
      journal: createMemoryJournal(),
      getOperatorId: () => 'alice',
      isWriteSwitchOpen: () => true,
      executeTask: vi.fn(),
    })

    const res = await handler(
      {
        channel: QIHU360_AUTOMATION_CHANNEL,
        action: 'executeTask',
        taskBusinessKey: 'file-1',
        request: sampleRequest(false),
      },
      { id: 'ext-2', url: 'https://evil.example/' },
    )
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error).toContain('未授权')
  })

  it('names the invalid fields when the exec request is incomplete', async () => {
    const executeSpy = vi.fn()
    const handler = createQihu360AutomationHandler({
      extensionId: 'ext-1',
      journal: createMemoryJournal(),
      getOperatorId: () => 'alice',
      isWriteSwitchOpen: () => true,
      executeTask: executeSpy,
    })
    const message = (request: Record<string, unknown>) => ({
      channel: QIHU360_AUTOMATION_CHANNEL,
      action: 'executeTask',
      taskBusinessKey: 'file-1',
      request,
    })

    const emptyPdf = await handler(message({ ...sampleRequest(), pdfBase64: '' }), APP_SENDER)
    expect(emptyPdf.ok).toBe(false)
    if (!emptyPdf.ok) expect(emptyPdf.error).toContain('pdfBase64=string(0)')

    const missingPdf = await handler(message({ ...sampleRequest(), pdfBase64: undefined }), APP_SENDER)
    expect(missingPdf.ok).toBe(false)
    if (!missingPdf.ok) expect(missingPdf.error).toContain('pdfBase64=undefined')
    expect(executeSpy).not.toHaveBeenCalled()
  })

  it('allows dryRun without write switch or WAL', async () => {
    const journalSpy = vi.fn(createMemoryJournal())
    const executeSpy = vi.fn(async () => ({ status: 'success' as const, message: '干跑完成', steps: ['ok'] }))
    const handler = createQihu360AutomationHandler({
      extensionId: 'ext-1',
      journal: journalSpy,
      getOperatorId: () => 'alice',
      isWriteSwitchOpen: () => false,
      executeTask: executeSpy,
    })

    const res = await handler(
      {
        channel: QIHU360_AUTOMATION_CHANNEL,
        action: 'executeTask',
        taskBusinessKey: 'file-1',
        request: sampleRequest(true),
      },
      APP_SENDER,
    )
    expect(res.ok).toBe(true)
    expect(executeSpy).toHaveBeenCalledTimes(1)
    expect(journalSpy).not.toHaveBeenCalled()
  })

  it('blocks real write when write switch is closed', async () => {
    const executeSpy = vi.fn()
    const handler = createQihu360AutomationHandler({
      extensionId: 'ext-1',
      journal: createMemoryJournal(),
      getOperatorId: () => 'alice',
      isWriteSwitchOpen: () => false,
      executeTask: executeSpy,
    })

    const res = await handler(
      {
        channel: QIHU360_AUTOMATION_CHANNEL,
        action: 'executeTask',
        taskBusinessKey: 'file-1',
        request: sampleRequest(false),
      },
      APP_SENDER,
    )
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error).toContain('写开关已关闭')
    expect(executeSpy).not.toHaveBeenCalled()
  })

  it('commits workflow-write WAL on success and blocks duplicate submission', async () => {
    const executeSpy = vi.fn(async () => ({ status: 'success' as const, message: '已保存', steps: ['ok'] }))
    const handler = createQihu360AutomationHandler({
      extensionId: 'ext-1',
      journal: createMemoryJournal(),
      getOperatorId: () => 'Alice',
      isWriteSwitchOpen: () => true,
      executeTask: executeSpy,
    })

    const first = await handler(
      {
        channel: QIHU360_AUTOMATION_CHANNEL,
        action: 'executeTask',
        taskBusinessKey: 'file-100',
        request: sampleRequest(false),
      },
      APP_SENDER,
    )
    expect(first.ok).toBe(true)
    expect(executeSpy).toHaveBeenCalledTimes(1)

    const second = await handler(
      {
        channel: QIHU360_AUTOMATION_CHANNEL,
        action: 'executeTask',
        taskBusinessKey: 'file-100',
        request: sampleRequest(false),
      },
      APP_SENDER,
    )
    expect(second.ok).toBe(false)
    expect(second.result?.status).toBe('skipped')
    expect(executeSpy).toHaveBeenCalledTimes(1)
  })

  it('leaves WAL pending when execution returns error so duplicate blind retry is blocked', async () => {
    const executeSpy = vi.fn(async () => ({ status: 'error' as const, message: '网络超时', steps: [] }))
    const handler = createQihu360AutomationHandler({
      extensionId: 'ext-1',
      journal: createMemoryJournal(),
      getOperatorId: () => 'Alice',
      isWriteSwitchOpen: () => true,
      executeTask: executeSpy,
    })

    const first = await handler(
      {
        channel: QIHU360_AUTOMATION_CHANNEL,
        action: 'executeTask',
        taskBusinessKey: 'file-200',
        request: sampleRequest(false),
      },
      APP_SENDER,
    )
    expect(first.ok).toBe(false)
    if (!first.ok) expect(first.error).toContain('网络超时')

    const second = await handler(
      {
        channel: QIHU360_AUTOMATION_CHANNEL,
        action: 'executeTask',
        taskBusinessKey: 'file-200',
        request: sampleRequest(false),
      },
      APP_SENDER,
    )
    expect(second.ok).toBe(false)
    if (!second.ok) expect(second.error).toContain('未确认')
    expect(executeSpy).toHaveBeenCalledTimes(1)
  })
})

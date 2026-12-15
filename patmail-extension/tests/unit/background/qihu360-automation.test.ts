import { describe, expect, it, vi } from 'vitest'
import type { Qihu360Execution, Qihu360ExecRequest } from '../../../src/api/qihu360-ipms-executor'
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
    const executeSpy = vi.fn(async (_request: Qihu360ExecRequest, execution?: Qihu360Execution) => {
      await execution?.beforeWrite('write')
      return { status: 'error' as const, message: '网络超时', steps: [] }
    })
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

  it('allows retry after a failure before any remote write boundary', async () => {
    const executeTask = vi.fn()
      .mockResolvedValueOnce({ status: 'error', message: '案件联查失败', steps: [] })
      .mockResolvedValueOnce({ status: 'success', message: '成功', steps: [] })
    const handler = createQihu360AutomationHandler({
      extensionId: 'ext-1', journal: createMemoryJournal(), getOperatorId: () => 'Alice',
      isWriteSwitchOpen: () => true, executeTask,
    })
    const message = {
      channel: QIHU360_AUTOMATION_CHANNEL, action: 'executeTask', taskBusinessKey: 'before-write', request: sampleRequest(),
    }
    expect((await handler(message, APP_SENDER)).ok).toBe(false)
    expect((await handler(message, APP_SENDER)).ok).toBe(true)
    expect(executeTask).toHaveBeenCalledTimes(2)
  })

  it('runs an IPMS readback immediately after an ambiguous upload without repeating the upload', async () => {
    let uploads = 0
    const executeTask = vi.fn(async (_request: Qihu360ExecRequest, execution?: Qihu360Execution) => {
      if (execution?.resume === 'upload') return { status: 'success' as const, message: '原站附件已核验', steps: [] }
      await execution?.beforeWrite('upload')
      uploads += 1
      return { status: 'error' as const, message: '响应丢失', steps: [] }
    })
    const handler = createQihu360AutomationHandler({
      extensionId: 'ext-1', journal: createMemoryJournal(), getOperatorId: () => 'Alice',
      isWriteSwitchOpen: () => true, executeTask,
    })
    const reply = await handler({
      channel: QIHU360_AUTOMATION_CHANNEL, action: 'executeTask', taskBusinessKey: 'response-lost',
      request: { ...sampleRequest(), branch: 'general' },
    }, APP_SENDER)
    expect(reply.ok).toBe(true)
    expect(executeTask).toHaveBeenCalledTimes(2)
    expect(uploads).toBe(1)
  })

  it('passes an old general notice WAL to the reconciler before permitting any replay', async () => {
    const journal = createMemoryJournal()
    await journal({
      op: 'put', slot: 'workflow-write', scope: JSON.stringify(['qihu360-transfer', 'https://11.139.66.114:8080', 'alice', 'legacy']),
      payload: { state: 'pending', at: Date.now() - 180_000 },
    })
    const executeTask = vi.fn(async (_request: Qihu360ExecRequest, execution?: Qihu360Execution) => {
      expect(execution?.resume).toBe('legacy')
      return { status: 'success' as const, message: '已核验', steps: [] }
    })
    const handler = createQihu360AutomationHandler({
      extensionId: 'ext-1', journal, getOperatorId: () => 'Alice', isWriteSwitchOpen: () => true, executeTask,
    })
    const reply = await handler({
      channel: QIHU360_AUTOMATION_CHANNEL, action: 'executeTask', taskBusinessKey: 'legacy',
      request: { ...sampleRequest(), branch: 'general' },
    }, APP_SENDER)
    expect(reply.ok).toBe(true)
    expect(executeTask).toHaveBeenCalledOnce()
  })

  it('restores the exact reply checkpoint after a restart without allocating a new reply', async () => {
    const target = { kind: 'action', caseId: 'CASE1', actionId: 'ACTION1', workClassId: 'WORK1', fileTypeId: 'TYPE1' } as const
    const journal = createMemoryJournal()
    const host = { extensionId: 'ext-1', journal, getOperatorId: () => 'Alice', isWriteSwitchOpen: () => true }
    const beforeRestart = createQihu360AutomationHandler({
      ...host,
      executeTask: async (_request, execution) => {
        if (!execution?.resume) await execution?.beforeWrite('action-save', target)
        return { status: 'error', message: '网络中断', steps: [] }
      },
    })
    const message = { channel: QIHU360_AUTOMATION_CHANNEL, action: 'executeTask', taskBusinessKey: 'reply-1', request: sampleRequest() }
    expect((await beforeRestart(message, APP_SENDER)).result?.status).toBe('pending')
    const executeTask = vi.fn(async (_request: Qihu360ExecRequest, execution?: Qihu360Execution) => {
      expect(execution).toMatchObject({ resume: 'action-save', resumeTarget: target })
      return { status: 'success' as const, message: '已核验原答复', steps: [] }
    })
    const afterRestart = createQihu360AutomationHandler({ ...host, executeTask })
    expect((await afterRestart(message, APP_SENDER)).ok).toBe(true)
    expect(executeTask).toHaveBeenCalledOnce()
  })

  it('passes settled=true only after the pending checkpoint ages past the settle window', async () => {
    const req = { ...sampleRequest(), branch: 'general' as const }
    const subject = JSON.stringify([req.branch, req.managerNo, req.targetNoticeType, req.pdfFileName])
    const scopeOld = JSON.stringify(['qihu360-transfer', 'https://11.139.66.114:8080', 'alice', 'settled-case'])
    const scopeFresh = JSON.stringify(['qihu360-transfer', 'https://11.139.66.114:8080', 'alice', 'fresh-case'])
    const journal = createMemoryJournal()

    await journal({
      op: 'put', slot: 'workflow-write', scope: scopeOld,
      payload: { state: 'pending', at: Date.now() - 180_000, progress: { phase: 'fields', subject } },
    })
    await journal({
      op: 'put', slot: 'workflow-write', scope: scopeFresh,
      payload: { state: 'pending', at: Date.now(), progress: { phase: 'fields', subject } },
    })

    const seenSettled: boolean[] = []
    const executeTask = vi.fn(async (_r: Qihu360ExecRequest, execution?: Qihu360Execution) => {
      seenSettled.push(Boolean(execution?.settled))
      return execution?.settled
        ? { status: 'success' as const, message: '已安全续传', steps: [] }
        : { status: 'error' as const, message: '尚未过静默期', steps: [] }
    })
    const handler = createQihu360AutomationHandler({
      extensionId: 'ext-1', journal, getOperatorId: () => 'Alice', isWriteSwitchOpen: () => true, executeTask,
    })

    const freshReply = await handler({
      channel: QIHU360_AUTOMATION_CHANNEL, action: 'executeTask', taskBusinessKey: 'fresh-case', request: req,
    }, APP_SENDER)
    expect(freshReply.ok).toBe(false)
    expect(freshReply.result?.status).toBe('pending')
    expect(freshReply.result?.message).toContain('2 分钟后重试')

    const settledReply = await handler({
      channel: QIHU360_AUTOMATION_CHANNEL, action: 'executeTask', taskBusinessKey: 'settled-case', request: req,
    }, APP_SENDER)
    expect(settledReply.ok).toBe(true)
    expect(seenSettled).toEqual([false, true])
  })
})

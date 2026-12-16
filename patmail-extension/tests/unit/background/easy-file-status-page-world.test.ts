import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createEasyFileStatusHandler,
  runEasyBatchFileStatusPageWorld,
  runEasyCheckFileStatusPageWorld,
} from '../../../src/background/easy-file-status-page-world'
import type { RecoveryTransport } from '../../../src/recovery/client'
import type { EasyConnectionContext } from '../../../src/shared/connection'
import { EASY_FILE_STATUS_CHANNEL } from '../../../src/shared/easy-file-status-channel'

const GUID_1 = '11111111-1111-4111-8111-111111111111'
const GUID_2 = '22222222-2222-4222-8222-222222222222'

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

function makeConnection(): EasyConnectionContext {
  return {
    sessionStatus: 'authenticated',
    easyTabId: 66,
    easyOrigin: 'http://183.36.43.66:88',
    operatorId: 'op-1',
    displayName: '测试员',
    lastOperatorId: 'op-1',
    lastCheckedAt: '',
    lastDisplayName: '测试员',
    accountOffer: null,
    connectionVersion: 1,
    message: '',
  }
}

function makeGuid(index: number): string {
  const hex = String(index).padStart(12, '0')
  return `11111111-1111-4111-8111-${hex}`
}

describe('easy-file-status-page-world', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it('sends SaveFileReceiveInfo batch SN payload with FileReceiveInfo.aspx and verifies via GetFileReceiveInfo readback', async () => {
    const calls: URLSearchParams[] = []
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = new URLSearchParams(typeof init?.body === 'string' ? init.body : '')
      calls.push(params)
      if (params.get('Call') === 'SaveFileReceiveInfo') {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
      }
      if (params.get('Call') === 'GetFileReceiveInfo') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          FileReceiveInfo: [{ file_status_id: 'SN' }],
        })
      }
      return Response.json({})
    })

    const res = await runEasyBatchFileStatusPageWorld([GUID_1, GUID_2], 'SN', '已完成')
    expect(res).toEqual({ ok: true, verifiedByReadback: true })
    const saveParams = calls.find(p => p.get('Call') === 'SaveFileReceiveInfo')!
    expect(saveParams.get('file_id')).toBe(`${GUID_1};${GUID_2}`)
    expect(saveParams.get('file_status_id')).toBe('SN')
    expect(saveParams.get('file_status')).toBe('已完成')
    expect(saveParams.get('isbatch')).toBe('true')
    expect(saveParams.get('log_pagename')).toBe('FileReceiveInfo.aspx')
    const readbackCalls = calls.filter(p => p.get('Call') === 'GetFileReceiveInfo')
    expect(readbackCalls).toHaveLength(2)
    expect(readbackCalls.every(p => p.get('log_pagename') === 'FileReceiveInfo.aspx')).toBe(true)
  })

  it('falls back to single-item SaveFileReceiveInfo preserving existing fields when batch silently no-ops', async () => {
    const saveCalls: URLSearchParams[] = []
    let singleSaved = false
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = new URLSearchParams(typeof init?.body === 'string' ? init.body : '')
      if (params.get('Call') === 'SaveFileReceiveInfo') {
        saveCalls.push(params)
        if (!params.has('isbatch')) singleSaved = true
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
      }
      if (params.get('Call') === 'GetFileReceiveInfo') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          FileReceiveInfo: [
            {
              file_status_id: singleSaved ? 'SN' : 'UN',
              sales_date: '2026-12-01',
              forward_date: '2026-12-02',
              cus_receive_date: '2026-12-03',
              cus_receipt_date: '2026-12-04',
              receive_name: '张三',
              remark: '原备注',
              fileids: 'att-1;att-2',
            },
          ],
        })
      }
      return Response.json({})
    })

    const res = await runEasyBatchFileStatusPageWorld([GUID_1], 'SN', '已完成')
    expect(res).toEqual({ ok: true, verifiedByReadback: true })
    expect(saveCalls).toHaveLength(2)
    expect(saveCalls[0].get('isbatch')).toBe('true')
    expect(saveCalls[1].has('isbatch')).toBe(false)
    expect(saveCalls[1].get('file_id')).toBe(GUID_1)
    expect(saveCalls[1].get('sales_date')).toBe('2026-12-01')
    expect(saveCalls[1].get('forward_date')).toBe('2026-12-02')
    expect(saveCalls[1].get('cus_receive_date')).toBe('2026-12-03')
    expect(saveCalls[1].get('cus_receipt_date')).toBe('2026-12-04')
    expect(saveCalls[1].get('receive_name')).toBe('张三')
    expect(saveCalls[1].get('remark')).toBe('原备注')
    expect(saveCalls[1].get('fileids')).toBe('att-1;att-2')
  })

  it('returns failure instead of ok when EASY keeps file_status_id as UN after fallback', async () => {
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = new URLSearchParams(typeof init?.body === 'string' ? init.body : '')
      if (params.get('Call') === 'SaveFileReceiveInfo') {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
      }
      if (params.get('Call') === 'GetFileReceiveInfo') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          FileReceiveInfo: [{ file_status_id: 'UN' }],
        })
      }
      return Response.json({})
    })

    const res = await runEasyBatchFileStatusPageWorld([GUID_1], 'SN', '已完成')
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.writeStarted).toBe(true)
      expect(res.error).toContain('UN')
    }
  })

  it('retries on 系统繁忙 and recovers ambiguous 502 via GetFileReceiveInfo sample readback', async () => {
    let saveCalls = 0
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = new URLSearchParams(typeof init?.body === 'string' ? init.body : '')
      if (params.get('Call') === 'SaveFileReceiveInfo') {
        saveCalls += 1
        if (saveCalls === 1) {
          return Response.json({ ClientInfo: { IsLogin: true, Status: false, Result: false, Message: '系统繁忙，请稍后重试' } })
        }
        return new Response('Bad Gateway', { status: 502 })
      }
      if (params.get('Call') === 'GetFileReceiveInfo') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          FileReceiveInfo: [{ file_status_id: saveCalls >= 2 ? 'SN' : 'UN' }],
        })
      }
      return Response.json({})
    })

    const res = await runEasyBatchFileStatusPageWorld([GUID_1, GUID_2], 'SN', '已完成')
    expect(saveCalls).toBe(2)
    expect(res).toEqual({ ok: true, verifiedByReadback: true })
  })

  it('enforces write-switch gate, chunks into batches of 40, and skips live-verified completed chunks via WAL', async () => {
    let writeOpen = false
    const chunkSizes: number[] = []
    const checkCalls: string[][] = []
    const executeScript = vi.fn(async (injection: { func: unknown; args: unknown[] }) => {
      const ids = injection.args[0] as string[]
      if (injection.func === runEasyCheckFileStatusPageWorld) {
        checkCalls.push(ids)
        return [{ result: { ok: true, matchedIds: ids, unmatchedIds: [], statusById: {} } }]
      }
      chunkSizes.push(ids.length)
      return [{ result: { ok: true, verifiedByReadback: true } }]
    })
    const handler = createEasyFileStatusHandler({
      extensionId: 'ext-1',
      journal: createMemoryJournal(),
      getConnectionContext: () => makeConnection(),
      isWriteSwitchOpen: () => writeOpen,
      allowsEasyOrigin: () => true,
      executeScript,
    })
    const sender = { id: 'ext-1', url: 'chrome-extension://ext-1/app.html#/workflow' } as chrome.runtime.MessageSender
    const ids = [...Array.from({ length: 45 }, (_, i) => makeGuid(i + 1)), makeGuid(1).toUpperCase()]

    const blocked = await handler({
      channel: EASY_FILE_STATUS_CHANNEL,
      action: 'batchUpdateStatus',
      workflowId: 'tcl-ipms-transfer',
      fileIds: ids,
      statusCode: 'SN',
    }, sender)
    expect(blocked).toMatchObject({ ok: false, updatedCount: 0 })
    expect(executeScript).not.toHaveBeenCalled()

    writeOpen = true
    const first = await handler({
      channel: EASY_FILE_STATUS_CHANNEL,
      action: 'batchUpdateStatus',
      workflowId: 'tcl-ipms-transfer',
      fileIds: ids,
      statusCode: 'SN',
    }, sender)
    expect(first).toEqual({
      ok: true,
      statusCode: 'SN',
      statusLabel: '已完成',
      updatedCount: 45,
      skippedCount: 0,
      batchCount: 2,
    })
    expect(chunkSizes).toEqual([40, 5])

    const second = await handler({
      channel: EASY_FILE_STATUS_CHANNEL,
      action: 'batchUpdateStatus',
      workflowId: 'tcl-ipms-transfer',
      fileIds: ids,
      statusCode: 'SN',
    }, sender)
    expect(second).toEqual({
      ok: true,
      statusCode: 'SN',
      statusLabel: '已完成',
      updatedCount: 0,
      skippedCount: 45,
      batchCount: 2,
    })
    expect(chunkSizes).toEqual([40, 5])
    expect(checkCalls.map(c => c.length)).toEqual([40, 5])
  })

  it('re-runs SaveFileReceiveInfo instead of skipping when WAL says completed but live EASY is still UN', async () => {
    let writeCount = 0
    const executeScript = vi.fn(async (injection: { func: unknown; args: unknown[] }) => {
      const ids = injection.args[0] as string[]
      if (injection.func === runEasyCheckFileStatusPageWorld) {
        return [{
          result: {
            ok: true,
            matchedIds: [],
            unmatchedIds: ids,
            statusById: { [ids[0]]: 'UN' },
          },
        }]
      }
      writeCount += 1
      return [{ result: { ok: true, verifiedByReadback: true } }]
    })
    const handler = createEasyFileStatusHandler({
      extensionId: 'ext-1',
      journal: createMemoryJournal(),
      getConnectionContext: () => makeConnection(),
      isWriteSwitchOpen: () => true,
      allowsEasyOrigin: () => true,
      executeScript,
    })
    const sender = { id: 'ext-1', url: 'chrome-extension://ext-1/app.html#/workflow' } as chrome.runtime.MessageSender

    const first = await handler({
      channel: EASY_FILE_STATUS_CHANNEL,
      action: 'batchUpdateStatus',
      workflowId: 'tcl-ipms-transfer',
      fileIds: [GUID_1],
      statusCode: 'SN',
    }, sender)
    expect(first).toMatchObject({ ok: true, updatedCount: 1, skippedCount: 0 })
    expect(writeCount).toBe(1)

    const second = await handler({
      channel: EASY_FILE_STATUS_CHANNEL,
      action: 'batchUpdateStatus',
      workflowId: 'tcl-ipms-transfer',
      fileIds: [GUID_1],
      statusCode: 'SN',
    }, sender)
    expect(second).toEqual({
      ok: true,
      statusCode: 'SN',
      statusLabel: '已完成',
      updatedCount: 1,
      skippedCount: 0,
      batchCount: 1,
    })
    expect(writeCount).toBe(2)
  })

  it('does not swallow unrelated errors containing 已完成 as skippedCount', async () => {
    const executeScript = vi.fn(async () => {
      throw new Error('远端服务提示：目标任务已完成迁移但无写入权限')
    })
    const handler = createEasyFileStatusHandler({
      extensionId: 'ext-1',
      journal: createMemoryJournal(),
      getConnectionContext: () => makeConnection(),
      isWriteSwitchOpen: () => true,
      allowsEasyOrigin: () => true,
      executeScript,
    })
    const sender = { id: 'ext-1', url: 'chrome-extension://ext-1/app.html#/workflow' } as chrome.runtime.MessageSender

    const res = await handler({
      channel: EASY_FILE_STATUS_CHANNEL,
      action: 'batchUpdateStatus',
      workflowId: 'tcl-ipms-transfer',
      fileIds: [GUID_1],
      statusCode: 'SN',
    }, sender)
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.error).toContain('目标任务已完成迁移但无写入权限')
      expect(res.updatedCount).toBe(0)
    }
  })
})

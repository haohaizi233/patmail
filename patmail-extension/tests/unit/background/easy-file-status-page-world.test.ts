import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createEasyFileStatusHandler,
  runEasyBatchFileStatusPageWorld,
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

  it('sends SaveFileReceiveInfo batch SN payload and succeeds on ClientInfo.Result=true', async () => {
    let capturedBody = ''
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedBody = typeof init?.body === 'string' ? init.body : ''
      return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
    })

    const res = await runEasyBatchFileStatusPageWorld([GUID_1, GUID_2], 'SN', '已完成')
    expect(res).toEqual({ ok: true })
    const params = new URLSearchParams(capturedBody)
    expect(params.get('Call')).toBe('SaveFileReceiveInfo')
    expect(params.get('file_id')).toBe(`${GUID_1};${GUID_2}`)
    expect(params.get('file_status_id')).toBe('SN')
    expect(params.get('file_status')).toBe('已完成')
    expect(params.get('isbatch')).toBe('true')
    expect(params.get('log_pagename')).toBe('FileSearch.aspx')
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

  it('enforces write-switch gate, chunks into batches of 40, and skips completed chunks via WAL', async () => {
    let writeOpen = false
    const chunkSizes: number[] = []
    const executeScript = vi.fn(async (injection: { args: unknown[] }) => {
      const ids = injection.args[0] as string[]
      chunkSizes.push(ids.length)
      return [{ result: { ok: true } }]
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
    expect(executeScript).toHaveBeenCalledTimes(2)
  })
})

import { BlobWriter, Uint8ArrayReader, ZipWriter } from '@zip.js/zip.js'
import { describe, expect, it, vi } from 'vitest'
import { createMideaAutomationHandler, type MideaAutomationHost } from '../../../src/background/midea-oa-page-world'
import {
  MIDEA_AUTOMATION_CHANNEL,
  type MideaFetchEasyFileReply,
  type MideaSessionReply,
} from '../../../src/shared/midea-oa-channel'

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
})

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createTclAutomationHandler,
  runTclEasyListTemplatesPageWorld,
  runTclEasyPackZipPageWorld,
  runTclIpmsCheckSessionPageWorld,
  runTclIpmsConfirmUploadPageWorld,
  runTclIpmsPrepareUploadPageWorld,
  runTclIpmsStageChunkPageWorld,
  runTclIpmsUploadStagedZipPageWorld,
  runTclIpmsVerifyArchivePageWorld,
} from '../../../src/background/tcl-transfer-page-world'
import type { RecoveryTransport } from '../../../src/recovery/client'
import type { EasyConnectionContext } from '../../../src/shared/connection'
import { TCL_AUTOMATION_CHANNEL } from '../../../src/shared/tcl-transfer-channel'
import {
  classifyTclUploadRecovery,
  extractTclPreSignFiles,
  formatTclIpmsArchiveSummary,
  formatTclIpmsBatchSummary,
  formatTclIpmsDocBadge,
  inspectTclZipContent,
  isTclBusyOrTransient,
  isTclZipMagic,
  matchTclFileToIpmsDoc,
  normalizeTclAppNo,
  validateTclDownloadInputs,
} from '../../../src/workflow/tcl-status-resilience'

function buildStoredZip(entryNames: string[]): Uint8Array {
  const enc = new TextEncoder()
  const localParts: Uint8Array[] = []
  const cdParts: Uint8Array[] = []
  let localOffset = 0

  for (const name of entryNames) {
    const nameBytes = enc.encode(name)
    const lfh = new Uint8Array(30 + nameBytes.length)
    const lv = new DataView(lfh.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true)
    lv.setUint16(26, nameBytes.length, true)
    lfh.set(nameBytes, 30)
    localParts.push(lfh)

    const cdh = new Uint8Array(46 + nameBytes.length)
    const cv = new DataView(cdh.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, 20, true)
    cv.setUint16(6, 20, true)
    cv.setUint16(28, nameBytes.length, true)
    cv.setUint32(42, localOffset, true)
    cdh.set(nameBytes, 46)
    cdParts.push(cdh)

    localOffset += lfh.byteLength
  }

  const cdSize = cdParts.reduce((s, p) => s + p.byteLength, 0)
  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(8, entryNames.length, true)
  ev.setUint16(10, entryNames.length, true)
  ev.setUint32(12, cdSize, true)
  ev.setUint32(16, localOffset, true)

  const total = localOffset + cdSize + eocd.byteLength
  const out = new Uint8Array(total)
  let off = 0
  for (const p of [...localParts, ...cdParts, eocd]) {
    out.set(p, off)
    off += p.byteLength
  }
  return out
}

function bytesToB64(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.byteLength; i += 1) bin += String.fromCharCode(bytes[i])
  return btoa(bin)
}

const FILE_1 = '11111111-1111-4111-8111-111111111111'
const TPL_ID = '22222222-2222-4222-8222-222222222222'

function urlText(input: RequestInfo | URL): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
}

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
    if (req.op === 'heads') {
      const payload = Array.from(store.entries()).map(([k, v]) => ({
        scope: k.replace(`${req.slot}:`, ''),
        revision: v.revision,
        payload: v.payload,
      }))
      return { ok: true, payload }
    }
    return { ok: true }
  }
}

function makeConnection(overrides: Partial<EasyConnectionContext> = {}): EasyConnectionContext {
  return {
    sessionStatus: 'authenticated',
    easyTabId: 66,
    easyOrigin: 'http://183.36.43.44:88',
    operatorId: 'op-tcl',
    displayName: '测试员',
    lastOperatorId: 'op-tcl',
    lastCheckedAt: '',
    lastDisplayName: '测试员',
    accountOffer: null,
    connectionVersion: 1,
    message: '',
    ...overrides,
  }
}

describe('tcl-transfer-page-world', () => {
  const originalFetch = globalThis.fetch
  const originalLocalStorage = globalThis.localStorage
  const lsMap = new Map<string, string>()

  const mockLocalStorage = {
    getItem: (k: string) => lsMap.get(k) ?? null,
    setItem: (k: string, v: string) => { lsMap.set(k, v) },
    removeItem: (k: string) => { lsMap.delete(k) },
    clear: () => { lsMap.clear() },
    key: (i: number) => Array.from(lsMap.keys())[i] ?? null,
    get length() { return lsMap.size },
  } as Storage

  afterEach(() => {
    globalThis.fetch = originalFetch
    lsMap.clear()
    Object.defineProperty(globalThis, 'localStorage', { value: originalLocalStorage, configurable: true })
  })

  it('lists templates and retries EASY 系统繁忙 once', async () => {
    let calls = 0
    globalThis.fetch = vi.fn(async () => {
      calls += 1
      if (calls === 1) {
        return Response.json({ ClientInfo: { IsLogin: true, Status: false, Message: '系统繁忙，请稍后重试！' } })
      }
      return Response.json({
        ClientInfo: { IsLogin: true, Status: true, Result: false },
        TempNameList: [{ id: TPL_ID, temp_name: '中石油官文', new_filename: 'app_no', file_name_type: 'colname' }],
      })
    })
    const res = await runTclEasyListTemplatesPageWorld()
    expect(calls).toBe(2)
    expect(res).toMatchObject({ ok: true, templates: [{ id: TPL_ID, tempName: '中石油官文' }] })
  })

  it('resolves template names via file_names (plural), retries FileHandler 502, and fails closed on mismatch', async () => {
    const zipBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4])
    let fileHandlerCalls = 0
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = urlText(input)
      if (url.includes('FileHandler.ashx')) {
        fileHandlerCalls += 1
        if (fileHandlerCalls === 1) return new Response('Bad Gateway', { status: 502 })
        return new Response(zipBytes, { status: 200 })
      }
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'GetFileTempNameList') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          TempNameList: [{ id: TPL_ID, temp_name: '中石油官文', new_filename: 'app_no', file_name_type: 'colname' }],
        })
      }
      if (params.Call === 'GetFileName') {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true }, file_names: '20261001.pdf' })
      }
      if (params.Call === 'DownLoad') {
        expect(url).toContain('/AjaxServers/BaseInfo.ashx')
        expect(params.file_name).toBe('20261001.pdf')
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: false }, file_guid: 'guid-123' })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true } })
    })

    const res = await runTclEasyPackZipPageWorld([{ fileId: FILE_1, fileNo: 'F001', fileName: 'orig.pdf' }], TPL_ID)
    expect(res.ok).toBe(true)
    expect(fileHandlerCalls).toBe(2)
    if (res.ok) {
      expect(res.fileGuid).toBe('guid-123')
      expect(res.byteLength).toBe(8)
      expect(res.resolvedCount).toBe(1)
      expect(res.chunksBase64.length).toBe(1)
    }

    // Fail-closed when GetFileName returns mismatched/empty file_names
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'GetFileTempNameList') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          TempNameList: [{ id: TPL_ID, temp_name: '中石油官文', new_filename: 'app_no', file_name_type: 'colname' }],
        })
      }
      if (params.Call === 'GetFileName') {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true }, file_names: '' })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true } })
    })
    const bad = await runTclEasyPackZipPageWorld([{ fileId: FILE_1, fileNo: 'F001', fileName: 'orig.pdf' }], TPL_ID)
    expect(bad.ok).toBe(false)
  })

  it('checks TCL IPMS session and runs 3-step batchPreSign -> upload -> uploadPreSign', async () => {
    Object.defineProperty(globalThis, 'localStorage', { value: mockLocalStorage, configurable: true })
    mockLocalStorage.setItem('authorization', 'Bearer fake-test')
    mockLocalStorage.setItem('company_id', '1000000000000001')

    const calls: string[] = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = urlText(input)
      calls.push(`${init?.method || 'GET'} ${url}`)
      if (url.includes('user_info/do/my')) {
        return Response.json({ error_code: 0, data: { display_name: '吕林林', sid: 'u-1' } })
      }
      if (url.includes('batchPreSign')) {
        return Response.json({
          error_code: 0,
          data: {
            pre_sign_files: [{ pre_url: 'https://s3.local/upload', uri: 's3://bucket/a.zip', file_name: 'a.zip' }],
          },
        })
      }
      if (url.startsWith('https://s3.local/upload')) {
        return new Response('', { status: 200 })
      }
      if (url.includes('uploadPreSign')) {
        expect(url).toContain('/innoe-webapi/archive/patent_archive/do/uploadPreSign')
        expect(url).not.toContain('/innoe-webapi/upload/patent_archive/do/uploadPreSign')
        const bodyText = typeof init?.body === 'string' ? init.body : '{}'
        const body = JSON.parse(bodyText) as { data: { naming_rule: string; archive_type: string } }
        expect(body.data.naming_rule).toBe('cpc')
        expect(body.data.archive_type).toBe('cpc')
        return Response.json({ error_code: 0 })
      }
      return Response.json({})
    })

    const sessionRes = await runTclIpmsCheckSessionPageWorld(99)
    expect(sessionRes).toMatchObject({ ok: true, session: { authenticated: true, userName: '吕林林', tabId: 99 } })

    runTclIpmsStageChunkPageWorld('stg-1', 0, btoa('PK\x03\x04'), 1)
    const uploadRes = await runTclIpmsUploadStagedZipPageWorld('stg-1', 'b-1', [FILE_1], 'a.zip', 'cpc', 'guid-123')
    expect(uploadRes).toMatchObject({ ok: true, receipt: { status: 'uploaded', archiveName: 'a.zip' } })
    expect(calls.some(c => c.includes('batchPreSign'))).toBe(true)
    expect(calls.some(c => c.includes('https://s3.local/upload'))).toBe(true)
    expect(calls.some(c => c.includes('uploadPreSign'))).toBe(true)
  })

  it('enforces write-switch gate and cross-batch per-fileId WAL deduplication', async () => {
    let writeOpen = false
    const executeScript = vi.fn(async (injection: { func: unknown }) => {
      if (injection.func === runTclEasyPackZipPageWorld) {
        return [{ result: { ok: true, fileGuid: 'g1', byteLength: 4, chunksBase64: [btoa('test')], resolvedCount: 1, notice: '' } }]
      }
      if (injection.func === runTclIpmsStageChunkPageWorld) {
        return [{ result: { ok: true } }]
      }
      if (injection.func === runTclIpmsPrepareUploadPageWorld) {
        return [{
          result: {
            ok: true,
            preUrl: 'https://s3.local/a.zip',
            uri: 's3://bucket/a.zip',
            remoteFileName: 'a.zip',
            totalBytes: 4,
            steps: [
              { name: '获取上传签名(batchPreSign)', ok: true, detail: 'a.zip' },
              { name: '上传 ZIP 文件流', ok: true, detail: '0 KB (POST)' },
            ],
          },
        }]
      }
      if (injection.func === runTclIpmsConfirmUploadPageWorld) {
        return [{
          result: {
            ok: true,
            receipt: {
              batchKey: 'b1',
              fileIds: [FILE_1],
              archiveName: 'a.zip',
              byteLength: 4,
              parseType: 'cpc',
              status: 'uploaded',
              steps: [{ name: '提交归档解析(uploadPreSign)', ok: true }],
              finishedAt: new Date().toISOString(),
              writeStarted: true,
            },
          },
        }]
      }
      return [{ result: { ok: true } }]
    })

    const handler = createTclAutomationHandler({
      extensionId: 'ext-id',
      journal: createMemoryJournal(),
      getConnectionContext: () => makeConnection(),
      isWriteSwitchOpen: () => writeOpen,
      allowsEasyOrigin: () => true,
      queryTabs: async () => [{ id: 99, url: 'https://ipms.tcl.com/innoe-web/archiving/patent_archive/upload' } as chrome.tabs.Tab],
      createTab: async () => ({ id: 99 } as chrome.tabs.Tab),
      executeScript,
    })
    const sender = { id: 'ext-id', url: 'chrome-extension://ext-id/app.html#/workflow' } as chrome.runtime.MessageSender
    const req = {
      channel: TCL_AUTOMATION_CHANNEL,
      action: 'transferFromEasy',
      batchKey: 'b1',
      items: [{ fileId: FILE_1, fileNo: 'F1', fileName: 'f.pdf' }],
      tempId: TPL_ID,
      archiveName: 'a.zip',
      parseType: 'cpc',
    }

    const blocked = await handler(req, sender)
    expect(blocked).toMatchObject({ ok: false })
    expect(executeScript).not.toHaveBeenCalled()

    writeOpen = true
    const first = await handler(req, sender)
    expect(first).toMatchObject({ ok: true, receipt: { status: 'uploaded' } })
    const callsAfterFirst = executeScript.mock.calls.length

    // Second call with different batchKey containing the same fileId must skip duplicate upload
    const second = await handler({ ...req, batchKey: 'b2' }, sender)
    expect(second).toMatchObject({ ok: true, receipt: { status: 'uploaded' } })
    expect(executeScript.mock.calls.length).toBe(callsAfterFirst)
  })

  it('verifies IPMS archive status and recovers uploadPreSign 504 via RUNNING readback', async () => {
    Object.defineProperty(globalThis, 'localStorage', { value: mockLocalStorage, configurable: true })
    mockLocalStorage.setItem('authorization', 'Bearer fake-test')
    mockLocalStorage.setItem('company_id', '1000000000000001')

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = urlText(input)
      if (url.includes('upload-result')) {
        return Response.json({ error_code: 0, data: { status: 'MATCHED', result: [{ id: '1' }] } })
      }
      return Response.json({})
    })
    const verified = await runTclIpmsVerifyArchivePageWorld()
    expect(verified).toMatchObject({ ok: true, archive: { status: 'MATCHED', resultCount: 1 } })

    let confirmCalls = 0
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = urlText(input)
      if (url.includes('batchPreSign')) {
        return Response.json({ error_code: 0, data: { pre_sign_files: [{ pre_url: 'https://s3.local/up', uri: 's3://b/a.zip', file_name: 'a.zip' }] } })
      }
      if (url.startsWith('https://s3.local/up')) {
        return new Response('', { status: 200 })
      }
      if (url.includes('uploadPreSign')) {
        confirmCalls += 1
        return new Response('Gateway Timeout', { status: 504 })
      }
      if (url.includes('upload-result')) {
        return Response.json({ error_code: 0, data: { status: 'RUNNING', result: [] } })
      }
      return Response.json({})
    })
    runTclIpmsStageChunkPageWorld('stg-504', 0, btoa('PK\x03\x04'), 1)
    const recovered = await runTclIpmsUploadStagedZipPageWorld('stg-504', 'b-504', [FILE_1], 'a.zip', 'cpc')
    expect(confirmCalls).toBe(1)
    expect(recovered).toMatchObject({ ok: true, receipt: { status: 'uploaded' } })
  })

  it('uses overrideRecipe directly and falls back to built-in recipe when account lacks template', async () => {
    const zipBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2])
    let tempListCalled = false
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = urlText(input)
      if (url.includes('FileHandler.ashx')) return new Response(zipBytes, { status: 200 })
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'GetFileTempNameList') {
        tempListCalled = true
        return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TempNameList: [] })
      }
      if (params.Call === 'GetFileName') {
        expect(params.new_filename).toBe('case_volume_customer;-;case_volume;-;file_desc')
        expect(params.file_name_type).toBe('colname;txt;colname;txt;colname')
        return Response.json({ ClientInfo: { IsLogin: true, Status: true }, file_names: 'A1-PA1-缴费通知书.pdf' })
      }
      if (params.Call === 'DownLoad') {
        expect(params.file_name).toBe('A1-PA1-缴费通知书.pdf')
        return Response.json({ ClientInfo: { IsLogin: true, Status: true }, file_guid: 'g-builtin' })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true } })
    })

    const withOverride = await runTclEasyPackZipPageWorld(
      [{ fileId: FILE_1, fileNo: 'F001', fileName: 'orig.pdf' }],
      'builtin-download-name-tcl-ipms',
      { newFilename: 'case_volume_customer;-;case_volume;-;file_desc', fileNameType: 'colname;txt;colname;txt;colname' }
    )
    expect(withOverride.ok).toBe(true)
    expect(tempListCalled).toBe(false)

    const withFallback = await runTclEasyPackZipPageWorld(
      [{ fileId: FILE_1, fileNo: 'F001', fileName: 'orig.pdf' }],
      'missing-account-tpl-id'
    )
    expect(withFallback.ok).toBe(true)
    expect(tempListCalled).toBe(true)
    if (withFallback.ok) {
      expect(withFallback.steps.map(s => s.name)).toEqual([
        '解析命名模板(GetFileName)',
        'EASY 打包官文(DownLoad)',
        '拉取 ZIP 文件流(FileHandler)',
      ])
    }
  })

  it('rejects non-ZIP HTML payload from FileHandler via magic-byte check', async () => {
    const htmlBytes = new TextEncoder().encode('<html>login page</html>')
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = urlText(input)
      if (url.includes('FileHandler.ashx')) return new Response(htmlBytes, { status: 200 })
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'DownLoad') {
        expect(url).toContain('/AjaxServers/BaseInfo.ashx')
        return Response.json({ ClientInfo: { IsLogin: true, Status: true }, file_guid: 'g-html' })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true } })
    })
    const res = await runTclEasyPackZipPageWorld([{ fileId: FILE_1, fileNo: 'F001', fileName: 'orig.pdf' }], '')
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.error).toContain('不是有效 ZIP 文件')
      expect(res.steps.at(-1)).toMatchObject({ name: '拉取 ZIP 文件流(FileHandler)', ok: false })
    }
  })

  it('falls back from POST to PUT when S3 returns 405 during prepare', async () => {
    Object.defineProperty(globalThis, 'localStorage', { value: mockLocalStorage, configurable: true })
    mockLocalStorage.setItem('authorization', 'Bearer fake-test')
    const methods: string[] = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = urlText(input)
      if (url.includes('batchPreSign')) {
        return Response.json({
          error_code: 0,
          data: { pre_sign_files: [{ pre_url: 'https://s3.local/put-only', uri: 's3://b/a.zip', file_name: 'a.zip' }] },
        })
      }
      if (url.startsWith('https://s3.local/put-only')) {
        methods.push(init?.method || 'GET')
        if (init?.method === 'POST') return new Response('Method Not Allowed', { status: 405 })
        return new Response('', { status: 200 })
      }
      return Response.json({})
    })
    runTclIpmsStageChunkPageWorld('stg-405', 0, btoa('PK\x03\x04'), 1)
    const prep = await runTclIpmsPrepareUploadPageWorld('stg-405', 'a.zip')
    expect(prep.ok).toBe(true)
    expect(methods).toEqual(['POST', 'PUT'])
  })

  it('keeps writeStarted=false on prepare failure so immediate retry succeeds', async () => {
    let prepareCalls = 0
    const executeScript = vi.fn(async (injection: { func: unknown }) => {
      if (injection.func === runTclEasyPackZipPageWorld) {
        return [{
          result: {
            ok: true,
            fileGuid: 'g1',
            byteLength: 4,
            chunksBase64: [btoa('PK\x03\x04')],
            resolvedCount: 1,
            notice: '',
            steps: [{ name: 'EASY 打包官文(DownLoad)', ok: true }],
          },
        }]
      }
      if (injection.func === runTclIpmsStageChunkPageWorld) return [{ result: { ok: true } }]
      if (injection.func === runTclIpmsPrepareUploadPageWorld) {
        prepareCalls += 1
        if (prepareCalls === 1) {
          return [{
            result: {
              ok: false,
              error: 'batchPreSign HTTP 502',
              totalBytes: 4,
              steps: [{ name: '获取上传签名(batchPreSign)', ok: false, detail: 'batchPreSign HTTP 502' }],
            },
          }]
        }
        return [{
          result: {
            ok: true,
            preUrl: 'https://s3.local/ok',
            uri: 's3://b/a.zip',
            remoteFileName: 'a.zip',
            totalBytes: 4,
            steps: [{ name: '获取上传签名(batchPreSign)', ok: true }, { name: '上传 ZIP 文件流', ok: true }],
          },
        }]
      }
      if (injection.func === runTclIpmsConfirmUploadPageWorld) {
        return [{
          result: {
            ok: true,
            receipt: {
              batchKey: 'b-retry',
              fileIds: [FILE_1],
              archiveName: 'a.zip',
              byteLength: 4,
              parseType: 'cpc',
              status: 'uploaded',
              steps: [{ name: '提交归档解析(uploadPreSign)', ok: true }],
              finishedAt: new Date().toISOString(),
              writeStarted: true,
            },
          },
        }]
      }
      return [{ result: { ok: true } }]
    })

    const handler = createTclAutomationHandler({
      extensionId: 'ext-id',
      journal: createMemoryJournal(),
      getConnectionContext: () => makeConnection(),
      isWriteSwitchOpen: () => true,
      allowsEasyOrigin: () => true,
      queryTabs: async () => [{ id: 99, url: 'https://ipms.tcl.com/innoe-web/archiving/patent_archive/upload' } as chrome.tabs.Tab],
      createTab: async () => ({ id: 99 } as chrome.tabs.Tab),
      executeScript,
    })
    const sender = { id: 'ext-id', url: 'chrome-extension://ext-id/app.html#/workflow' } as chrome.runtime.MessageSender
    const req = {
      channel: TCL_AUTOMATION_CHANNEL,
      action: 'transferFromEasy',
      batchKey: 'b-retry',
      items: [{ fileId: FILE_1, fileNo: 'F1', fileName: 'f.pdf' }],
      tempId: TPL_ID,
      archiveName: 'a.zip',
      parseType: 'cpc',
    }

    const first = await handler(req, sender)
    expect(first).toMatchObject({ ok: false, receipt: { status: 'failed', writeStarted: false, retryable: true } })

    const second = await handler(req, sender)
    expect(second).toMatchObject({ ok: true, receipt: { status: 'uploaded' } })
    expect(prepareCalls).toBe(2)
  })

  it('recovers uploadPreSign 504 via resultCount delta when baseline was idle', async () => {
    Object.defineProperty(globalThis, 'localStorage', { value: mockLocalStorage, configurable: true })
    mockLocalStorage.setItem('authorization', 'Bearer fake-test')
    let resultFetches = 0
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = urlText(input)
      if (url.includes('upload-result')) {
        resultFetches += 1
        return Response.json({
          error_code: 0,
          data: { status: 'MATCHED', result: resultFetches === 1 ? [{ id: '1' }] : [{ id: '1' }, { id: '2' }] },
        })
      }
      if (url.includes('uploadPreSign')) {
        return new Response('Gateway Timeout', { status: 504 })
      }
      return Response.json({})
    })
    const res = await runTclIpmsConfirmUploadPageWorld(
      'b-delta',
      [FILE_1],
      'a.zip',
      'https://s3.local/ok',
      's3://b/a.zip',
      4,
      'cpc'
    )
    expect(res).toMatchObject({ ok: true, receipt: { status: 'uploaded' } })
  })

  it('queries upload-result plus UPLOAD/APPROVE/ARCHIVED documents and formats summary', async () => {
    Object.defineProperty(globalThis, 'localStorage', { value: mockLocalStorage, configurable: true })
    mockLocalStorage.setItem('authorization', 'Bearer fake-test')
    mockLocalStorage.setItem('company_id', '1000000000000001')

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = urlText(input)
      if (url.includes('upload-result')) {
        return Response.json({ error_code: 0, data: { status: 'MATCHED', result: [] } })
      }
      if (url.includes('/archive/patent_archive/documents')) {
        const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown> & { page_code?: string; file_name?: string }
        // Live IPMS strips file_name/parse_file_name/match_sn when `fl` is sent
        expect('fl' in body).toBe(false)
        if (body.file_name === '中石油官文_20261215.zip') {
          if (body.page_code === 'UPLOAD') {
            return Response.json({
              error_code: 0,
              data: {
                total: 2,
                un_match_count: 1,
                repeated_count: 0,
                record: [
                  {
                    sid: 1783905009009315,
                    file_name: '中石油官文_20261215.zip',
                    parse_file_name: '200702_专利权终止通知书.pdf',
                    match_sn: '2017103233100/-',
                    match_status: 'SUCCESS',
                    archive_status: 'UNFINISHED',
                  },
                  {
                    sid: 1783905009009316,
                    file_name: '中石油官文_20261215.zip',
                  },
                ],
              },
            })
          }
          return Response.json({ error_code: 0, data: { total: 0, record: [] } })
        }
        if (body.page_code === 'UPLOAD') {
          return Response.json({
            error_code: 0,
            data: {
              total: 21,
              un_match_count: 2,
              repeated_count: 1,
              record: [
                { file_name: '中石油官文_20261215.zip' },
                { file_name: '中石油官文_20261215.zip' },
              ],
            },
          })
        }
        if (body.page_code === 'APPROVE') {
          return Response.json({
            error_code: 0,
            data: { total: 3, pending_count: 2, backed_count: 1, record: [] },
          })
        }
        if (body.page_code === 'ARCHIVED') {
          return Response.json({ error_code: 0, data: { total: 1624, record: [] } })
        }
      }
      return Response.json({})
    })

    const res = await runTclIpmsVerifyArchivePageWorld('中石油官文_20261215.zip')
    expect(res).toMatchObject({
      ok: true,
      archive: {
        status: 'MATCHED',
        resultCount: 21,
        uploadedTotal: 21,
        unmatchedCount: 2,
        repeatedCount: 1,
        approveTotal: 3,
        pendingApproveCount: 2,
        backedApproveCount: 1,
        archivedTotal: 1624,
        matchedArchiveCount: 2,
      },
    })
    if (res.ok) {
      expect(res.archive.batch?.items[0]?.sid).toBe('1783905009009315')
      expect(
        matchTclFileToIpmsDoc(
          { applicationNo: '201710323310.0', caseVolume: 'PA1711644CN', fileName: 'orig.pdf' },
          res.archive.batch?.items ?? []
        )
      ).toMatchObject({ sid: '1783905009009315', matchSn: '2017103233100/-' })
      expect(formatTclIpmsArchiveSummary(res.archive)).toBe(
        'IPMS 回传核验：已上传 21（未匹配 2 / 重复 1） · 待审核 3 · 已归档 1624 · 本批命中 2 条'
      )
    }
    expect(formatTclIpmsArchiveSummary({ status: 'RUNNING', resultCount: 0, checkedAt: '' })).toBe('IPMS 正在解析中（RUNNING）')
    expect(normalizeTclAppNo('201710323310.0')).toBe('2017103233100')
    expect(
      matchTclFileToIpmsDoc(
        { applicationNo: '201710323310.0', caseVolume: 'PA1711644CN', fileName: 'orig.pdf' },
        [
          {
            fileName: '中石油官文_20261215.zip',
            parseFileName: '200701.pdf',
            matchSn: '2017103233100',
            matchStatus: 'SUCCESS',
            archiveStatus: 'FINISHED',
            approveStatus: 'PENDING',
            stage: 'ARCHIVED',
          },
        ]
      )
    ).toMatchObject({ stage: 'ARCHIVED', matchSn: '2017103233100' })
    expect(
      formatTclIpmsDocBadge({
        fileName: 'a.zip',
        parseFileName: 'a.pdf',
        matchSn: '',
        matchStatus: 'UN_MATCHED',
        archiveStatus: 'INIT',
        approveStatus: '',
        stage: 'UPLOAD',
      })
    ).toEqual({ label: 'IPMS 未匹配', tone: 'rose' })
    expect(
      formatTclIpmsBatchSummary({
        archiveName: 'x.zip',
        parserStatus: 'MATCHED',
        uploadedCount: 0,
        unmatchedCount: 0,
        repeatedCount: 0,
        approveCount: 0,
        archivedCount: 0,
        totalCount: 0,
        items: [],
        checkedAt: '',
      })
    ).toContain('未在 IPMS 查到本批')
  })

  it('waits for idle parser state and filters documents by exact file_name when verifying batch', async () => {
    Object.defineProperty(globalThis, 'localStorage', { value: mockLocalStorage, configurable: true })
    mockLocalStorage.setItem('authorization', 'Bearer fake-test')
    mockLocalStorage.setItem('company_id', '1000000000000001')

    let statusCalls = 0
    const seenFileNameFilters: string[] = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = urlText(input)
      if (url.includes('upload-result')) {
        statusCalls += 1
        return Response.json({
          error_code: 0,
          data: { status: statusCalls === 1 ? 'RUNNING' : 'MATCHED', result: [] },
        })
      }
      if (url.includes('/archive/patent_archive/documents')) {
        const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { page_code?: string; file_name?: string }
        if (body.file_name) {
          seenFileNameFilters.push(`${body.page_code}:${body.file_name}`)
          if (body.page_code === 'UPLOAD') {
            return Response.json({
              error_code: 0,
              data: {
                total: 2,
                un_match_count: 1,
                repeated_count: 0,
                record: [
                  {
                    sid: '1',
                    file_name: body.file_name,
                    parse_file_name: 'PA1711644CN-终止通知书.pdf',
                    match_sn: '201710323310.0',
                    match_status: 'SUCCESS',
                    archive_status: 'INIT',
                    approve_status: '',
                    is_repeated: false,
                  },
                ],
              },
            })
          }
          return Response.json({ error_code: 0, data: { total: 0, record: [] } })
        }
        return Response.json({ error_code: 0, data: { total: 0, record: [] } })
      }
      return Response.json({})
    })

    const res = await runTclIpmsVerifyArchivePageWorld('batch_test.zip', true)
    expect(statusCalls).toBe(2)
    expect(seenFileNameFilters.sort()).toEqual([
      'APPROVE:batch_test.zip',
      'ARCHIVED:batch_test.zip',
      'UPLOAD:batch_test.zip',
    ])
    expect(res).toMatchObject({
      ok: true,
      archive: {
        status: 'MATCHED',
        batch: {
          archiveName: 'batch_test.zip',
          uploadedCount: 2,
          unmatchedCount: 1,
          totalCount: 2,
        },
      },
    })
  })

  it('exposes pure tcl-status-resilience helpers', () => {
    expect(isTclBusyOrTransient('系统繁忙，请稍后重试！')).toBe(true)
    expect(isTclBusyOrTransient('ok', 502)).toBe(true)
    expect(isTclBusyOrTransient('参数错误', 400)).toBe(false)
    expect(isTclZipMagic(new Uint8Array([0x50, 0x4b, 0x03, 0x04]))).toBe(true)
    expect(isTclZipMagic(new TextEncoder().encode('<html>'))).toBe(false)
    expect(validateTclDownloadInputs(['F1'], ['a.pdf'])).toBeNull()
    expect(validateTclDownloadInputs(['F1;F2'], ['a.pdf'])).toBeTruthy()
    expect(classifyTclUploadRecovery({ status: 'MATCHED', resultCount: 1 }, { status: 'MATCHED', resultCount: 2 }).recovered).toBe(true)
    expect(classifyTclUploadRecovery(null, { status: 'RUNNING', resultCount: 0 }).recovered).toBe(true)
    expect(classifyTclUploadRecovery({ status: 'MATCHED', resultCount: 1 }, { status: 'MATCHED', resultCount: 1 }).recovered).toBe(false)
    expect(
      extractTclPreSignFiles({
        error_code: 0,
        error_message: 'SUCCESS',
        data: { record: { model: 'patent_archive', pre_sign_files: [{ file_name: 'a.zip', pre_url: 'https://x/y' }] } },
      })
    ).toEqual([{ file_name: 'a.zip', pre_url: 'https://x/y' }])
  })

  it('parses live batchPreSign data.record.pre_sign_files schema and never shows SUCCESS as error', async () => {
    Object.defineProperty(globalThis, 'localStorage', { value: mockLocalStorage, configurable: true })
    mockLocalStorage.setItem('authorization', 'Bearer fake-test')
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = urlText(input)
      if (url.includes('batchPreSign')) {
        return Response.json({
          error_code: 0,
          error_message: 'SUCCESS',
          data: {
            record: {
              model: 'patent_archive',
              pre_sign_files: [{ file_name: 'live.zip', uri: 's3://inno/live.zip', pre_url: 'https://s3.local/live-put' }],
            },
          },
        })
      }
      if (url.startsWith('https://s3.local/live-put')) return new Response('', { status: 200 })
      return Response.json({})
    })
    runTclIpmsStageChunkPageWorld('stg-live', 0, btoa('PK\x03\x04'), 1)
    const okPrep = await runTclIpmsPrepareUploadPageWorld('stg-live', 'live.zip')
    expect(okPrep).toMatchObject({ ok: true, remoteFileName: 'live.zip', uri: 's3://inno/live.zip' })

    // Missing pre_url with error_message: "SUCCESS" must produce a diagnostic message, not "SUCCESS"
    globalThis.fetch = vi.fn(async () => Response.json({ error_code: 0, error_message: 'SUCCESS', data: { record: { pre_sign_files: [] } } }))
    runTclIpmsStageChunkPageWorld('stg-empty', 0, btoa('PK\x03\x04'), 1)
    const badPrep = await runTclIpmsPrepareUploadPageWorld('stg-empty', 'empty.zip')
    expect(badPrep.ok).toBe(false)
    if (!badPrep.ok) {
      expect(badPrep.error).not.toBe('SUCCESS')
      expect(badPrep.error).toContain('pre_url')
    }
  })

  it('resumes EASY pack directly from resumeFileGuid and falls back cleanly on cache miss', async () => {
    const zipBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 9, 8, 7])
    let downLoadCalls = 0
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = urlText(input)
      if (url.includes('FileHandler.ashx?guid=cached-guid')) {
        return new Response(zipBytes, { status: 200 })
      }
      if (url.includes('FileHandler.ashx?guid=expired-guid')) {
        return new Response('Not Found', { status: 404 })
      }
      if (url.includes('FileHandler.ashx?guid=fresh-guid')) {
        return new Response(zipBytes, { status: 200 })
      }
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'DownLoad') {
        downLoadCalls += 1
        return Response.json({ ClientInfo: { IsLogin: true, Status: true }, file_guid: 'fresh-guid' })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true } })
    })

    const hit = await runTclEasyPackZipPageWorld([{ fileId: FILE_1, fileNo: 'F1', fileName: 'orig.pdf' }], '', null, 'cached-guid')
    expect(hit.ok).toBe(true)
    expect(downLoadCalls).toBe(0)
    if (hit.ok) {
      expect(hit.fileGuid).toBe('cached-guid')
      expect(hit.steps.some(s => s.name.includes('复用 EASY 打包缓存'))).toBe(true)
    }

    const miss = await runTclEasyPackZipPageWorld([{ fileId: FILE_1, fileNo: 'F1', fileName: 'orig.pdf' }], '', null, 'expired-guid')
    expect(miss.ok).toBe(true)
    expect(downLoadCalls).toBe(1)
    if (miss.ok) {
      expect(miss.fileGuid).toBe('fresh-guid')
      expect(miss.steps.some(s => s.name.includes('缓存已失效'))).toBe(true)
    }
  })

  it('reuses in-memory S3 cache on retry without re-packing or leaking preUrl', async () => {
    let packCalls = 0
    let prepareCalls = 0
    let confirmCalls = 0
    const executeScript = vi.fn(async (injection: { func: unknown }) => {
      if (injection.func === runTclEasyPackZipPageWorld) {
        packCalls += 1
        return [{
          result: {
            ok: true,
            fileGuid: 'g-s3',
            byteLength: 8,
            chunksBase64: [btoa('PK\x03\x04')],
            resolvedCount: 1,
            notice: '',
            steps: [{ name: 'EASY 打包官文(DownLoad)', ok: true }],
          },
        }]
      }
      if (injection.func === runTclIpmsStageChunkPageWorld) return [{ result: { ok: true } }]
      if (injection.func === runTclIpmsPrepareUploadPageWorld) {
        prepareCalls += 1
        return [{
          result: {
            ok: true,
            preUrl: 'https://s3.local/secret?token=should-never-leak',
            uri: 's3://b/a.zip',
            remoteFileName: 'a.zip',
            totalBytes: 8,
            steps: [{ name: '获取上传签名(batchPreSign)', ok: true }, { name: '上传 ZIP 文件流', ok: true }],
          },
        }]
      }
      if (injection.func === runTclIpmsConfirmUploadPageWorld) {
        confirmCalls += 1
        if (confirmCalls === 1) {
          return [{
            result: {
              ok: false,
              error: 'TCL IPMS 未登录或登录态已失效，请重新登录后重试。',
              receipt: {
                batchKey: 'b-s3',
                fileIds: [FILE_1],
                archiveName: 'a.zip',
                byteLength: 8,
                fileGuid: 'g-s3',
                parseType: 'cpc',
                status: 'failed',
                steps: [{ name: '校验 IPMS 登录态', ok: false }],
                finishedAt: new Date().toISOString(),
                error: 'TCL IPMS 未登录或登录态已失效，请重新登录后重试。',
                writeStarted: false,
                retryable: true,
              },
            },
          }]
        }
        return [{
          result: {
            ok: true,
            receipt: {
              batchKey: 'b-s3',
              fileIds: [FILE_1],
              archiveName: 'a.zip',
              byteLength: 8,
              fileGuid: 'g-s3',
              parseType: 'cpc',
              status: 'uploaded',
              steps: [{ name: '提交归档解析(archive/uploadPreSign)', ok: true }],
              finishedAt: new Date().toISOString(),
              writeStarted: true,
            },
          },
        }]
      }
      return [{ result: { ok: true } }]
    })

    const handler = createTclAutomationHandler({
      extensionId: 'ext-id',
      journal: createMemoryJournal(),
      getConnectionContext: () => makeConnection(),
      isWriteSwitchOpen: () => true,
      allowsEasyOrigin: () => true,
      queryTabs: async () => [{ id: 99, url: 'https://ipms.tcl.com/innoe-web/archiving/patent_archive/upload' } as chrome.tabs.Tab],
      createTab: async () => ({ id: 99 } as chrome.tabs.Tab),
      executeScript,
    })
    const sender = { id: 'ext-id', url: 'chrome-extension://ext-id/app.html#/workflow' } as chrome.runtime.MessageSender
    const req = {
      channel: TCL_AUTOMATION_CHANNEL,
      action: 'transferFromEasy',
      batchKey: 'b-s3',
      items: [{ fileId: FILE_1, fileNo: 'F1', fileName: 'f.pdf' }],
      tempId: TPL_ID,
      archiveName: 'a.zip',
      parseType: 'cpc',
    }

    const first = await handler(req, sender)
    expect(first).toMatchObject({ ok: false, receipt: { status: 'failed', writeStarted: false, resumeStage: 's3_uploaded' } })
    expect(JSON.stringify(first)).not.toContain('should-never-leak')

    const second = await handler(req, sender)
    expect(second).toMatchObject({ ok: true, receipt: { status: 'uploaded', resumedFrom: 's3_uploaded' } })
    expect(packCalls).toBe(1)
    expect(prepareCalls).toBe(1)
    expect(confirmCalls).toBe(2)
    expect(JSON.stringify(second)).not.toContain('should-never-leak')
  })

  it('inspects ZIP central directory to distinguish pure-PDF vs CPC XML vs nested archives', () => {
    expect(inspectTclZipContent(buildStoredZip(['a.pdf', 'dir/', 'b.PDF']))).toEqual({
      entryCount: 2,
      pdfCount: 2,
      xmlCount: 0,
      nestedZipCount: 0,
      isPurePdfZip: true,
    })
    expect(inspectTclZipContent(buildStoredZip(['list.xml', '200702.pdf']))).toEqual({
      entryCount: 2,
      pdfCount: 1,
      xmlCount: 1,
      nestedZipCount: 0,
      isPurePdfZip: false,
    })
    expect(inspectTclZipContent(buildStoredZip(['1797316695.zip']))).toEqual({
      entryCount: 1,
      pdfCount: 0,
      xmlCount: 0,
      nestedZipCount: 1,
      isPurePdfZip: false,
    })
    expect(inspectTclZipContent(new Uint8Array([0x50, 0x4b, 0x03, 0x04]))).toEqual({
      entryCount: 0,
      pdfCount: 0,
      xmlCount: 0,
      nestedZipCount: 0,
      isPurePdfZip: false,
    })
  })

  it('auto-switches pure-PDF ZIP from cpc to ocr while preserving cpc for XML archives', async () => {
    const confirmCalls: Array<{ parseType: unknown; steps: Array<{ name: string }> }> = []
    const executeScript = vi.fn(async (injection: { func: unknown; args: unknown[] }) => {
      if (injection.func === runTclIpmsStageChunkPageWorld) return [{ result: { ok: true } }]
      if (injection.func === runTclIpmsPrepareUploadPageWorld) {
        return [{
          result: {
            ok: true,
            preUrl: 'https://s3.local/ok',
            uri: 's3://b/test.zip',
            remoteFileName: typeof injection.args[1] === 'string' ? injection.args[1] : 'test.zip',
            totalBytes: 128,
            steps: [{ name: '获取上传签名(batchPreSign)', ok: true }, { name: '上传 ZIP 文件流', ok: true }],
          },
        }]
      }
      if (injection.func === runTclIpmsConfirmUploadPageWorld) {
        const pt = injection.args[6]
        const steps = (injection.args[9] as Array<{ name: string; ok: boolean }>) ?? []
        confirmCalls.push({ parseType: pt, steps })
        return [{
          result: {
            ok: true,
            receipt: {
              batchKey: String(injection.args[0]),
              fileIds: [],
              archiveName: String(injection.args[2]),
              byteLength: 128,
              parseType: pt,
              status: 'uploaded',
              steps,
              finishedAt: new Date().toISOString(),
              writeStarted: true,
            },
          },
        }]
      }
      return [{ result: { ok: true } }]
    })

    const handler = createTclAutomationHandler({
      extensionId: 'ext-id',
      journal: createMemoryJournal(),
      getConnectionContext: () => makeConnection(),
      isWriteSwitchOpen: () => true,
      allowsEasyOrigin: () => true,
      queryTabs: async () => [{ id: 99, url: 'https://ipms.tcl.com/innoe-web/archiving/patent_archive/upload' } as chrome.tabs.Tab],
      createTab: async () => ({ id: 99 } as chrome.tabs.Tab),
      executeScript,
    })
    const sender = { id: 'ext-id', url: 'chrome-extension://ext-id/app.html#/workflow' } as chrome.runtime.MessageSender

    const purePdfZip = buildStoredZip(['PA1-通知书.pdf', 'PA2-通知书.pdf'])
    const pdfRes = await handler({
      channel: TCL_AUTOMATION_CHANNEL,
      action: 'uploadLocalZip',
      batchKey: 'local-pure-pdf',
      archiveName: 'pure.zip',
      chunksBase64: [bytesToB64(purePdfZip)],
      byteLength: purePdfZip.byteLength,
      parseType: 'cpc',
    }, sender)
    expect(pdfRes).toMatchObject({ ok: true, receipt: { status: 'uploaded', parseType: 'ocr' } })
    expect(confirmCalls[0]?.parseType).toBe('ocr')
    expect(confirmCalls[0]?.steps.some(s => s.name === '解析方式自动纠正')).toBe(true)

    const cpcXmlZip = buildStoredZip(['list.xml', '200702.pdf'])
    const xmlRes = await handler({
      channel: TCL_AUTOMATION_CHANNEL,
      action: 'uploadLocalZip',
      batchKey: 'local-cpc-xml',
      archiveName: 'cpc.zip',
      chunksBase64: [bytesToB64(cpcXmlZip)],
      byteLength: cpcXmlZip.byteLength,
      parseType: 'cpc',
    }, sender)
    expect(xmlRes).toMatchObject({ ok: true, receipt: { status: 'uploaded', parseType: 'cpc' } })
    expect(confirmCalls[1]?.parseType).toBe('cpc')
    expect(confirmCalls[1]?.steps.some(s => s.name === '解析方式自动纠正')).toBe(false)
  })
})

import { afterEach, expect, it, vi } from 'vitest'
import {
  DEFAULT_HAGUE_REQUEST_TIMEOUT_MS,
  HAGUE_REQUEST_TIMEOUT_MS,
  HAGUE_TIMEOUT_OPTIONS,
  hagueRequestTimeoutMs,
} from '../../../src/hague/request-timeout'
import { HagueHttpContext } from '../../../src/hague/http-context'
import { handleHagueHttp } from '../../../src/background/hague-http'
import { callDraftPage } from '../../../src/hague/draft-runner'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('uses the same four timeout tiers as query tables and defaults invalid values to 1 minute', () => {
  expect(HAGUE_REQUEST_TIMEOUT_MS).toEqual([60_000, 120_000, 300_000, 600_000])
  expect(HAGUE_TIMEOUT_OPTIONS.map(option => option.label)).toEqual(['1 分钟', '2 分钟', '5 分钟', '10 分钟'])
  expect(hagueRequestTimeoutMs(120_000)).toBe(120_000)
  expect(hagueRequestTimeoutMs('300000')).toBe(300_000)
  expect(hagueRequestTimeoutMs(999)).toBe(DEFAULT_HAGUE_REQUEST_TIMEOUT_MS)
  expect(hagueRequestTimeoutMs(undefined)).toBe(60_000)
})

it('honors the selected request timeout in HagueHttpContext', async () => {
  vi.useFakeTimers()
  const context = new HagueHttpContext(
    'timeout-check',
    (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
      }),
    120_000,
  )
  context.load('<form id="form"><button id="form:save">Save</button></form>', '/HagueEFilingWeb/protected/page/application.xhtml')
  let settled = false
  const work = context.post({ source: 'form:save' }).catch(error => {
    settled = true
    throw error
  })
  const assertion = expect(work).rejects.toMatchObject({ diagnostic: { errorCode: 'NETWORK_TIMEOUT' } })
  await vi.advanceTimersByTimeAsync(60_000)
  expect(settled).toBe(false)
  await vi.advanceTimersByTimeAsync(60_000)
  await assertion
  expect(settled).toBe(true)
})

it('normalizes timeoutMs in handleHagueHttp before injecting fetchHague', async () => {
  const executeScript = vi.fn(async (_injection: { args: unknown[] }) => [
    { result: { status: 200, url: 'https://hague.wipo.int/HagueEFilingWeb/protected/page/application.xhtml', mime: 'text/html', base64: '' } },
  ])
  vi.stubGlobal('chrome', {
    runtime: { id: 'ext' },
    tabs: { get: vi.fn(async () => ({ url: 'https://hague.wipo.int/' })) },
    webNavigation: { getFrame: vi.fn(async () => ({ documentId: 'doc' })) },
    scripting: { executeScript },
  })
  const sender = { id: 'ext', url: 'chrome-extension://ext/app.html' }
  const request = { url: 'https://hague.wipo.int/HagueEFilingWeb/protected/page/application.xhtml', method: 'GET' as const }
  expect(await handleHagueHttp({ tabId: 7, request: { ...request, timeoutMs: 300_000 } }, sender)).toMatchObject({ ok: true })
  const firstBusiness = executeScript.mock.calls.filter(c => Array.isArray(c[0]?.args))
  expect(firstBusiness[0]?.[0]).toMatchObject({ args: [{ ...request, timeoutMs: 300_000 }] })
  expect(await handleHagueHttp({ tabId: 7, request: { ...request, timeoutMs: 5_000 } }, sender)).toMatchObject({ ok: true })
  const allBusiness = executeScript.mock.calls.filter(c => Array.isArray(c[0]?.args))
  expect(allBusiness[1]?.[0]).toMatchObject({ args: [{ ...request, timeoutMs: 60_000 }] })
})

it('keeps callDraftPage RPC timeout above the configured request timeout', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('chrome', { runtime: { sendMessage: vi.fn(() => {}) } })
  let rejected = false
  const assertion = expect(
    callDraftPage(7, { op: 'inspect' }, 'doc', '123', undefined, 120_000).catch(error => {
      rejected = true
      throw error
    }),
  ).rejects.toMatchObject({ diagnostic: { errorCode: 'NETWORK_TIMEOUT', errorStage: 'rpc' } })
  await vi.advanceTimersByTimeAsync(120_000)
  expect(rejected).toBe(false)
  await vi.advanceTimersByTimeAsync(15_000)
  await assertion
  expect(rejected).toBe(true)
})

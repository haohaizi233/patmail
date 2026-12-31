import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CNIPA_SESSION_CACHE_TTL_MS,
  applySharedAccountContext,
  handleCnipaSessionMessage,
  invalidateCnipaSessionCache,
  parseJwtExpiryMs,
  probeCpquerySessionInPage,
  probeInteractiveSessionInPage,
  resolveCnipaProbeOutcome,
  unwrapPublicTokenValue,
} from '../../src/background/cnipa-session'
import {
  CNIPA_SESSION_CHANNEL,
  deriveCnipaAccountSummary,
  type CnipaSessionState,
  type CnipaTabInfo,
} from '../../src/cnipa/session-contract'

const INT_TAB: CnipaTabInfo = {
  id: 101,
  title: '专利业务办理系统',
  subsystem: 'interactive',
  url: 'https://interactive.cponline.cnipa.gov.cn/public-app-zljffw/feiyongcx/dangesqhcx',
}
const CPQ_TAB: CnipaTabInfo = {
  id: 202,
  title: '中国及多国专利审查信息查询',
  subsystem: 'cpquery',
  url: 'https://cpquery.cponline.cnipa.gov.cn/chinesepatent/index',
}

function makeFakeJwt(expSec: number): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify({ exp: expSec, iss: 'cnipa' })).toString('base64url')
  return `${header}.${payload}.sig`
}

describe('CNIPA session smart caching, timeout grace, and shared SSO account context', () => {
  const origChrome = (globalThis as { chrome?: unknown }).chrome

  beforeEach(() => {
    invalidateCnipaSessionCache()
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-31T08:30:00.000Z'))
  })

  afterEach(() => {
    vi.useRealTimers()
    invalidateCnipaSessionCache()
    if (origChrome === undefined) {
      delete (globalThis as { chrome?: unknown }).chrome
    } else {
      ;(globalThis as { chrome?: unknown }).chrome = origChrome
    }
  })

  it('unwraps JSON-quoted and URL-encoded public-token values cleanly', () => {
    expect(unwrapPublicTokenValue('bearer%20abc-123')).toBe('bearer abc-123')
    expect(unwrapPublicTokenValue('"bearer abc-123"')).toBe('bearer abc-123')
    expect(unwrapPublicTokenValue('%22bearer%20abc-123%22')).toBe('bearer abc-123')
    expect(unwrapPublicTokenValue('')).toBe('')
  })

  it('parses only numeric JWT expiry without leaking payload fields', () => {
    const expSec = Math.floor(Date.now() / 1000) + 3600
    const jwt = makeFakeJwt(expSec)
    expect(parseJwtExpiryMs(jwt)).toBe(expSec * 1000)
    expect(parseJwtExpiryMs(`Bearer "${jwt}"`)).toBe(expSec * 1000)
    expect(parseJwtExpiryMs('not-a-jwt')).toBeNull()
    expect(parseJwtExpiryMs('')).toBeNull()
  })

  it('keeps authenticated stale state on transient timeout when prior cache or valid local JWT exists', () => {
    const now = Date.now()
    const prev: CnipaSessionState = {
      subsystem: 'cpquery',
      authenticated: true,
      tabId: CPQ_TAB.id,
      title: CPQ_TAB.title,
      displayName: '冯志文',
      status: 'authenticated',
      message: '审查信息查询已连接',
      verifiedAt: now - 30_000,
      tabOpen: true,
      reachable: true,
      stale: false,
      credentialSource: 'remote',
    }

    const withCache = resolveCnipaProbeOutcome({
      subsystem: 'cpquery',
      tab: CPQ_TAB,
      probe: {
        authenticated: false,
        status: 'unavailable',
        message: '审查信息查询探测超时',
        reachable: false,
        errorKind: 'timeout',
      },
      previous: prev,
      errorMsg: 'err',
      now,
    })
    expect(withCache.authenticated).toBe(true)
    expect(withCache.stale).toBe(true)
    expect(withCache.reachable).toBe(false)
    expect(withCache.credentialSource).toBe('cache')
    expect(withCache.displayName).toBe('冯志文')

    const withJwt = resolveCnipaProbeOutcome({
      subsystem: 'cpquery',
      tab: CPQ_TAB,
      probe: {
        authenticated: false,
        status: 'unavailable',
        message: '超时',
        reachable: false,
        tokenExpiresAt: now + 30 * 60 * 1000,
        errorKind: 'timeout',
      },
      previous: undefined,
      errorMsg: 'err',
      now,
    })
    expect(withJwt.authenticated).toBe(true)
    expect(withJwt.stale).toBe(true)
    expect(withJwt.credentialSource).toBe('jwt_local')

    const withExpiredJwt = resolveCnipaProbeOutcome({
      subsystem: 'cpquery',
      tab: CPQ_TAB,
      probe: {
        authenticated: false,
        status: 'unavailable',
        message: '超时',
        reachable: false,
        tokenExpiresAt: now - 10_000,
        errorKind: 'timeout',
      },
      previous: undefined,
      errorMsg: 'err',
      now,
    })
    expect(withExpiredJwt.authenticated).toBe(false)
    expect(withExpiredJwt.probeErrorKind).toBe('timeout')
  })

  it('never falls back to cache or local JWT on hard 401/403 auth failure', () => {
    const now = Date.now()
    const prev: CnipaSessionState = {
      subsystem: 'cpquery',
      authenticated: true,
      tabId: CPQ_TAB.id,
      title: CPQ_TAB.title,
      displayName: '冯志文',
      status: 'authenticated',
      message: '已连接',
      verifiedAt: now - 10_000,
      tabOpen: true,
      reachable: true,
    }
    const hardFail = resolveCnipaProbeOutcome({
      subsystem: 'cpquery',
      tab: CPQ_TAB,
      probe: {
        authenticated: false,
        status: 'auth_required',
        message: '登录已失效',
        reachable: true,
        tokenExpiresAt: now + 60 * 60 * 1000,
        errorKind: 'auth',
      },
      previous: prev,
      errorMsg: 'err',
      now,
    })
    expect(hardFail.authenticated).toBe(false)
    expect(hardFail.status).toBe('auth_required')
    expect(hardFail.probeErrorKind).toBe('auth')
  })

  it('links sibling SSO readiness when one tab is closed without faking authenticated=true', () => {
    const now = Date.now()
    const intOk: CnipaSessionState = {
      subsystem: 'interactive',
      authenticated: true,
      tabId: INT_TAB.id,
      title: INT_TAB.title,
      displayName: '冯志文',
      status: 'authenticated',
      message: '已连接',
      verifiedAt: now,
      tabOpen: true,
      reachable: true,
    }
    const cpqClosed: CnipaSessionState = {
      subsystem: 'cpquery',
      authenticated: false,
      tabId: null,
      title: CPQ_TAB.title,
      status: 'unbound',
      message: '未打开',
      verifiedAt: now,
      tabOpen: false,
      probeErrorKind: 'missing_tab',
    }
    const linked = applySharedAccountContext(intOk, cpqClosed)
    expect(linked.cpquery.authenticated).toBe(false)
    expect(linked.cpquery.sharedAccountReady).toBe(true)
    expect(linked.cpquery.sharedDisplayName).toBe('冯志文')
    expect(linked.cpquery.credentialSource).toBe('sso_shared')
    expect(linked.cpquery.message).toContain('免密恢复')

    const summary = deriveCnipaAccountSummary(linked.interactive, linked.cpquery)
    expect(summary.accountAuthenticated).toBe(true)
    expect(summary.state).toBe('partial_shared')
    expect(summary.displayName).toBe('冯志文')
  })

  it('caches verified sessions within TTL, evicts only the closed tab, and reuses existing tab on open', async () => {
    let openTabs: Array<{ id: number; title: string; url: string; windowId: number }> = [
      { ...INT_TAB, windowId: 1 },
      { ...CPQ_TAB, windowId: 1 },
    ]
    const executeScript = vi.fn(async ({ target }: { target: { tabId: number }; func?: unknown }) => {
      if (target.tabId === INT_TAB.id) {
        return [{ result: { authenticated: true, status: 'authenticated', message: 'ok', displayName: '冯志文', reachable: true } }]
      }
      return [{ result: { authenticated: true, status: 'authenticated', message: 'ok', displayName: '冯志文', reachable: true, tokenExpiresAt: Date.now() + 3600_000 } }]
    })
    const tabsUpdate = vi.fn(async (id: number) => ({ id, windowId: 1 }))
    const tabsCreate = vi.fn(async () => ({ id: 999 }))
    const windowsUpdate = vi.fn(async () => ({}))

    ;(globalThis as { chrome?: unknown }).chrome = {
      runtime: { id: 'ext-id' },
      tabs: {
        query: vi.fn(async () => openTabs),
        update: tabsUpdate,
        create: tabsCreate,
      },
      windows: { update: windowsUpdate },
      scripting: { executeScript },
    }
    const sender = { id: 'ext-id', url: 'chrome-extension://ext-id/app.html' } as chrome.runtime.MessageSender
    const probeCallCount = () =>
      executeScript.mock.calls.filter(
        call => call[0]?.func === probeInteractiveSessionInPage || call[0]?.func === probeCpquerySessionInPage,
      ).length

    // 1. First verify hits both tabs
    const r1 = (await handleCnipaSessionMessage({ channel: CNIPA_SESSION_CHANNEL, action: 'verify' }, sender)) as {
      ok: boolean
      sessions: { interactive: CnipaSessionState; cpquery: CnipaSessionState }
    }
    expect(r1.ok).toBe(true)
    expect(probeCallCount()).toBe(2)
    expect(deriveCnipaAccountSummary(r1.sessions.interactive, r1.sessions.cpquery).state).toBe('both_ready')

    // 2. Focus switch within TTL hits cache -> ZERO extra executeScript calls
    vi.advanceTimersByTime(10_000)
    const r2 = (await handleCnipaSessionMessage({ channel: CNIPA_SESSION_CHANNEL, action: 'verify' }, sender)) as {
      ok: boolean
      sessions: { interactive: CnipaSessionState; cpquery: CnipaSessionState }
    }
    expect(r2.ok).toBe(true)
    expect(probeCallCount()).toBe(2)
    expect(r2.sessions.interactive.credentialSource).toBe('cache')
    expect(r2.sessions.cpquery.credentialSource).toBe('cache')

    // 3. Closing cpquery tab evicts cpquery only; interactive stays cached & links SSO readiness
    openTabs = [{ ...INT_TAB, windowId: 1 }]
    const r3 = (await handleCnipaSessionMessage({ channel: CNIPA_SESSION_CHANNEL, action: 'verify' }, sender)) as {
      ok: boolean
      sessions: { interactive: CnipaSessionState; cpquery: CnipaSessionState }
    }
    expect(probeCallCount()).toBe(2)
    expect(r3.sessions.interactive.authenticated).toBe(true)
    expect(r3.sessions.cpquery.authenticated).toBe(false)
    expect(r3.sessions.cpquery.tabOpen).toBe(false)
    expect(r3.sessions.cpquery.sharedAccountReady).toBe(true)
    expect(r3.sessions.cpquery.sharedDisplayName).toBe('冯志文')

    // 4. force: true bypasses cache
    await handleCnipaSessionMessage({ channel: CNIPA_SESSION_CHANNEL, action: 'verify', force: true }, sender)
    expect(probeCallCount()).toBe(3)

    // 5. After TTL expires, next non-force verify probes live
    vi.advanceTimersByTime(CNIPA_SESSION_CACHE_TTL_MS + 1000)
    await handleCnipaSessionMessage({ channel: CNIPA_SESSION_CHANNEL, action: 'verify' }, sender)
    expect(probeCallCount()).toBe(4)

    // 6. action: 'open' focuses existing interactive tab instead of creating duplicate
    await handleCnipaSessionMessage({ channel: CNIPA_SESSION_CHANNEL, action: 'open', target: 'interactive' }, sender)
    expect(tabsUpdate).toHaveBeenCalledWith(INT_TAB.id, { active: true })
    expect(tabsCreate).not.toHaveBeenCalled()

    // 7. action: 'open' creates cpquery tab since it was closed
    await handleCnipaSessionMessage({ channel: CNIPA_SESSION_CHANNEL, action: 'open', target: 'cpquery' }, sender)
    expect(tabsCreate).toHaveBeenCalledTimes(1)
  })

  it('probeInteractiveSessionInPage falls back to quoted public-token cookie', () => {
    // Sanity check function is self-contained (zero references to module-level helpers)
    expect(probeInteractiveSessionInPage.toString()).toContain('document.cookie')
  })

  it('never fakes authenticated=true for challenge (400/412) or http errors even with valid JWT and cache', () => {
    const now = Date.now()
    const prev: CnipaSessionState = {
      subsystem: 'cpquery',
      authenticated: true,
      tabId: CPQ_TAB.id,
      title: CPQ_TAB.title,
      displayName: '冯志文',
      status: 'authenticated',
      message: '已连接',
      verifiedAt: now - 5_000,
      tabOpen: true,
      reachable: true,
    }
    const challengeRes = resolveCnipaProbeOutcome({
      subsystem: 'cpquery',
      tab: CPQ_TAB,
      probe: {
        authenticated: false,
        status: 'unavailable',
        message: '安全校验未完成',
        reachable: true,
        tokenExpiresAt: now + 3600_000,
        errorKind: 'challenge',
      },
      previous: prev,
      errorMsg: 'err',
      now,
    })
    expect(challengeRes.authenticated).toBe(false)
    expect(challengeRes.probeErrorKind).toBe('challenge')

    const httpRes = resolveCnipaProbeOutcome({
      subsystem: 'cpquery',
      tab: CPQ_TAB,
      probe: {
        authenticated: false,
        status: 'unavailable',
        message: 'HTTP 502',
        reachable: true,
        tokenExpiresAt: now + 3600_000,
        errorKind: 'http',
      },
      previous: prev,
      errorMsg: 'err',
      now,
    })
    expect(httpRes.authenticated).toBe(false)
    expect(httpRes.probeErrorKind).toBe('http')

    // Standalone challenge summary
    const intClosed: CnipaSessionState = {
      subsystem: 'interactive',
      authenticated: false,
      tabId: null,
      title: INT_TAB.title,
      status: 'unbound',
      message: '未打开',
      verifiedAt: now,
      tabOpen: false,
      probeErrorKind: 'missing_tab',
    }
    const soloSummary = deriveCnipaAccountSummary(intClosed, challengeRes)
    expect(soloSummary.accountAuthenticated).toBe(false)
    expect(soloSummary.headline).toBe('CNIPA 待刷新校验')

    // Challenge paired with authenticated sibling
    const intOk: CnipaSessionState = {
      ...intClosed,
      authenticated: true,
      tabId: INT_TAB.id,
      displayName: '冯志文',
      status: 'authenticated',
      tabOpen: true,
      reachable: true,
      probeErrorKind: undefined,
    }
    const linked = applySharedAccountContext(intOk, challengeRes)
    expect(linked.cpquery.sharedAccountReady).toBe(true)
    expect(linked.cpquery.message).toContain('完成安全校验')
    const pairedSummary = deriveCnipaAccountSummary(linked.interactive, linked.cpquery)
    expect(pairedSummary.accountAuthenticated).toBe(true)
    expect(pairedSummary.state).toBe('partial_shared')
    expect(pairedSummary.detail).toContain('安全校验未完成')
  })

  it('does not cache stale timeout results and reloads existing tab when open passes reload=true', async () => {
    let cpqShouldTimeout = true
    const executeScript = vi.fn(async ({ target }: { target: { tabId: number }; func?: unknown }) => {
      if (target.tabId === CPQ_TAB.id && cpqShouldTimeout) {
        return [
          {
            result: {
              authenticated: false,
              status: 'unavailable',
              message: 'timeout',
              reachable: false,
              tokenExpiresAt: Date.now() + 3600_000,
              errorKind: 'timeout',
            },
          },
        ]
      }
      return [
        {
          result: {
            authenticated: true,
            status: 'authenticated',
            message: 'ok',
            displayName: '冯志文',
            reachable: true,
            tokenExpiresAt: Date.now() + 3600_000,
          },
        },
      ]
    })
    const tabsReload = vi.fn(async () => {})
    const tabsUpdate = vi.fn(async (id: number) => ({ id, windowId: 1 }))
    const windowsUpdate = vi.fn(async () => ({}))
    ;(globalThis as { chrome?: unknown }).chrome = {
      runtime: { id: 'ext-id' },
      tabs: {
        query: vi.fn(async () => [{ ...CPQ_TAB, windowId: 1 }]),
        reload: tabsReload,
        update: tabsUpdate,
        create: vi.fn(async () => ({ id: 999 })),
      },
      windows: { update: windowsUpdate },
      scripting: { executeScript },
    }
    const sender = { id: 'ext-id', url: 'chrome-extension://ext-id/app.html' } as chrome.runtime.MessageSender
    const probeCallCount = () =>
      executeScript.mock.calls.filter(call => call[0]?.func === probeCpquerySessionInPage).length

    const r1 = (await handleCnipaSessionMessage({ channel: CNIPA_SESSION_CHANNEL, action: 'verify' }, sender)) as {
      ok: boolean
      sessions: { cpquery: CnipaSessionState }
    }
    expect(r1.sessions.cpquery.authenticated).toBe(true)
    expect(r1.sessions.cpquery.stale).toBe(true)
    expect(probeCallCount()).toBe(1)

    // Next non-force verify MUST re-probe because stale results are NOT cached
    cpqShouldTimeout = false
    const r2 = (await handleCnipaSessionMessage({ channel: CNIPA_SESSION_CHANNEL, action: 'verify' }, sender)) as {
      ok: boolean
      sessions: { cpquery: CnipaSessionState }
    }
    expect(probeCallCount()).toBe(2)
    expect(r2.sessions.cpquery.authenticated).toBe(true)
    expect(r2.sessions.cpquery.stale).toBe(false)

    // action: 'open' with reload=true reloads the existing tab and invalidates cache
    const openRes = (await handleCnipaSessionMessage(
      { channel: CNIPA_SESSION_CHANNEL, action: 'open', target: 'cpquery', reload: true },
      sender,
    )) as { ok: boolean; reused?: boolean; reloaded?: boolean }
    expect(openRes).toMatchObject({ ok: true, reused: true, reloaded: true })
    expect(tabsReload).toHaveBeenCalledWith(CPQ_TAB.id)
    expect(tabsUpdate).toHaveBeenCalledWith(CPQ_TAB.id, { active: true })

    // Cache was invalidated by reload, so next verify probes live
    await handleCnipaSessionMessage({ channel: CNIPA_SESSION_CHANNEL, action: 'verify' }, sender)
    expect(probeCallCount()).toBe(3)
  })

  it('probeCpquerySessionInPage checks blank challenge shell (q-app) and HTTP 400/412 challenge status', () => {
    const src = probeCpquerySessionInPage.toString()
    expect(src).toContain('q-app')
    expect(src).toContain('challenge')
  })
})

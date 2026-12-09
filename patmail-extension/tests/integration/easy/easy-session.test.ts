import { describe, expect, it } from 'vitest'
import { EasyTransport } from '../../../src/api/transport'
import { SessionService } from '../../../src/api/session'

function sessionWith(body: string, status = 200, url = ''): SessionService {
  const fetcher: typeof fetch = async () => {
    const response = new Response(body, { status, headers: { 'content-type': 'text/plain' } })
    if (url) Object.defineProperty(response, 'url', { value: url })
    return response
  }
  return new SessionService(new EasyTransport('http://183.36.43.66:88', { fetcher }))
}

describe('GetUserModel 会话判断', () => {
  it('accepts explicit ClientInfo.IsLogin=true without inventing user fields', async () => {
    const session = sessionWith(JSON.stringify({ ClientInfo: { IsLogin: true, Status: true, Result: true }, Model: { unknown_name: '不应展示' } }))
    const result = await session.check()
    expect(result).toMatchObject({ ok: true, data: { status: 'authenticated' } })
    if (!result.ok) return
    expect(result.data.displayName).toBeUndefined()
    expect(result.data.userId).toBeUndefined()
    expect(Number.isNaN(Date.parse(result.data.checkedAt))).toBe(false)
    expect(session.status).toBe('authenticated')
  })

  it('separates first-time unauthenticated from expiration after authentication', async () => {
    let current = { ClientInfo: { IsLogin: false } }
    const fetcher: typeof fetch = async () => new Response(JSON.stringify(current))
    const session = new SessionService(new EasyTransport('http://183.36.43.66:88', { fetcher }))
    expect(await session.check()).toMatchObject({ ok: true, data: { status: 'unauthenticated' } })
    current = { ClientInfo: { IsLogin: true } }
    expect(await session.check()).toMatchObject({ ok: true, data: { status: 'authenticated' } })
    current = { ClientInfo: { IsLogin: false } }
    expect(await session.check()).toMatchObject({ ok: true, data: { status: 'expired' } })
  })

  it('accepts the confirmed GetUserModel shape when Result is false', async () => {
    const session = sessionWith(JSON.stringify({
      UserModel: {
        user_id: '11111111-1111-1111-1111-111111111111',
        user_name: 'tester',
        Name: '测试员',
        SessionId: 'must-not-leak'
      },
      UserMenu: [{ hidden: 'menu' }],
      ClientInfo: { IsLogin: true, Status: true, Result: false, Message: null }
    }))
    const result = await session.check()
    expect(result).toMatchObject({
      ok: true,
      data: {
        status: 'authenticated',
        displayName: '测试员',
        loginName: 'tester',
        userId: '11111111-1111-1111-1111-111111111111'
      }
    })
    expect(JSON.stringify(result)).not.toContain('must-not-leak')
    expect(JSON.stringify(result)).not.toContain('UserMenu')
    expect(session.status).toBe('authenticated')
  })

  it('extracts deptName, deptFullName and roleNames from GetUserModel without leaking SessionId', async () => {
    const session = sessionWith(JSON.stringify({
      UserModel: {
        user_id: '11111111-1111-1111-1111-111111111111',
        user_name: 'HC2998',
        Name: '魏思丽',
        dept_name: '国际欧亚区域',
        dept_full_name: '世纪恒程(恒程创新), 流程管理中心, 国际流程部, 国际欧亚区域',
        UserRole: [
          { role_id: '1', role_name: '流程人员', role_code: 'ic' },
          { role_id: '2', role_name: '付款INVOICE', role_code: 'ic4' },
          { role_id: '3', role_name: '流程人员', role_code: 'ic' },
        ],
        SessionId: 'secret-session-id',
      },
      ClientInfo: { IsLogin: true, Status: true, Result: false },
    }))
    const result = await session.check()
    expect(result).toMatchObject({
      ok: true,
      data: {
        status: 'authenticated',
        displayName: '魏思丽',
        deptName: '国际欧亚区域',
        deptFullName: '世纪恒程(恒程创新), 流程管理中心, 国际流程部, 国际欧亚区域',
        roleNames: ['流程人员', '付款INVOICE'],
      },
    })
    expect(JSON.stringify(result)).not.toContain('secret-session-id')
  })

  it('uses the account name only when the confirmed display name is empty', async () => {
    const session = sessionWith(JSON.stringify({
      UserModel: { user_name: 'tester', Name: '  ', user_id: 'not-a-guid' },
      ClientInfo: { IsLogin: true, Status: true, Result: false }
    }))
    const result = await session.check()
    expect(result).toMatchObject({ ok: true, data: { displayName: 'tester' } })
    if (!result.ok) return
    expect(result.data.userId).toBeUndefined()
  })

  it('reports unknown structure and safe key-only diagnostics', async () => {
    const session = sessionWith(JSON.stringify({ model: { secret_value: 'must-not-leak' }, marker: 'x' }))
    const result = await session.check()
    expect(result).toMatchObject({ ok: false, error: { code: 'AUTH_UNKNOWN', responseKeys: ['model', 'marker'] } })
    expect(JSON.stringify(result)).not.toContain('must-not-leak')
    expect(session.status).toBe('error')
  })

  it('does not turn business failure, HTTP 502 or malformed ClientInfo into a logged-out claim', async () => {
    const business = await sessionWith(JSON.stringify({ ClientInfo: { IsLogin: true, Status: false, Message: '失败' } })).check()
    expect(business).toMatchObject({ ok: false, error: { code: 'BUSINESS_ERROR' } })
    const gateway = sessionWith('gateway down', 502)
    expect(await gateway.check()).toMatchObject({ ok: false, error: { code: 'HTTP_ERROR', status: 502 } })
    expect(gateway.status).toBe('error')
    const malformed = await sessionWith(JSON.stringify({ ClientInfo: { IsLogin: 'yes' } })).check()
    expect(malformed).toMatchObject({ ok: false, error: { code: 'INVALID_RESPONSE' } })
  })

  it('treats the confirmed logged-out HTML fragment as unauthenticated', async () => {
    const session = sessionWith('<div style="width:100%;text-align: center;font-size:40px;">出错了!</div>')
    const result = await session.check()
    expect(result).toMatchObject({ ok: true, data: { status: 'unauthenticated' } })
    expect(session.status).toBe('unauthenticated')
  })

  it('classifies login-page redirect as session loss', async () => {
    const session = sessionWith('<html><form action="/Login.aspx"></form></html>', 200, 'http://183.36.43.66:88/Login.aspx')
    const result = await session.check()
    expect(result).toMatchObject({ ok: true, data: { status: 'unauthenticated' } })
    expect(session.status).toBe('unauthenticated')
  })

  it('shows first-time HTTP 401 as unauthenticated, but a later 401 as expired', async () => {
    let failed = true
    const fetcher: typeof fetch = async () => failed
      ? new Response('unauthorized', { status: 401 })
      : new Response(JSON.stringify({ ClientInfo: { IsLogin: true } }))
    const session = new SessionService(new EasyTransport('http://183.36.43.66:88', { fetcher }))
    expect(await session.check()).toMatchObject({ ok: true, data: { status: 'unauthenticated' } })
    failed = false
    expect(await session.check()).toMatchObject({ ok: true, data: { status: 'authenticated' } })
    failed = true
    expect(await session.check()).toMatchObject({ ok: false, error: { code: 'SESSION_EXPIRED' } })
    expect(session.status).toBe('expired')
  })

  it('已登录后超时、网关和畸形响应都不改登录态，只有明确没登录才判失效', async () => {
    let mode: 'ok' | 'timeout' | 'gateway' | 'malformed' | 'logout' = 'ok'
    const fetcher: typeof fetch = async (_url, init) => {
      if (mode === 'timeout') {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
        })
      }
      if (mode === 'gateway') return new Response('gateway down', { status: 502 })
      if (mode === 'malformed') return new Response(JSON.stringify({ ClientInfo: { IsLogin: 'yes' } }))
      return new Response(JSON.stringify({ ClientInfo: { IsLogin: mode !== 'logout' } }))
    }
    const session = new SessionService(new EasyTransport('http://183.36.43.66:88', { fetcher, timeoutMs: 5 }))
    expect(await session.check()).toMatchObject({ ok: true, data: { status: 'authenticated' } })
    for (const transient of ['timeout', 'gateway', 'malformed'] as const) {
      mode = transient
      const result = await session.check()
      expect(result.ok, `${transient} 只是这次检测失败`).toBe(false)
      expect(session.status, `${transient} 不能把已登录改成掉登录`).toBe('authenticated')
    }
    mode = 'logout'
    expect(await session.check()).toMatchObject({ ok: true, data: { status: 'expired' } })
    expect(session.status).toBe('expired')
  })
})

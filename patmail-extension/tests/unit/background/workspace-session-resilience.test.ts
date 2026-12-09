import { describe, expect, it, vi } from 'vitest'
import { EASY_ORIGIN } from '../../../src/api/config'
import { createDefaultNoticeCertQuery } from '../../../src/api/notice-params'
import type { EvidenceRepository } from '../../../src/automation/evidence-store'
import type { LocalArea } from '../../../src/background/account-data'
import {
  handleWorkspaceMessage,
  hasActiveForwards,
  recheckBoundSession,
  type WorkspaceHost
} from '../../../src/background/workspace'
import { EasyConnectionController } from '../../../src/shared/connection'
import { MessageType, type AppMessage } from '../../../src/shared/message'

const OPERATOR_A = '11111111-1111-4111-8111-111111111111'
const OPERATOR_B = '22222222-2222-4222-8222-222222222222'
const TAB_ID = 42

function authenticatedResult(userId = OPERATOR_A, displayName = '张三'): AppMessage {
  return {
    type: MessageType.SessionResult,
    payload: {
      ok: true,
      data: {
        status: 'authenticated',
        userId,
        displayName,
        checkedAt: '2026-11-26T02:30:00.000Z'
      }
    }
  }
}

function expiredErrorResult(): AppMessage {
  return {
    type: MessageType.SessionResult,
    payload: {
      ok: false,
      error: {
        code: 'SESSION_EXPIRED',
        message: 'EASY 登录状态已失效，请在原网站重新登录。'
      }
    }
  }
}

function createHost(sendToTab: WorkspaceHost['sendToTab']): WorkspaceHost {
  const connection = new EasyConnectionController()
  connection.beginBind({ id: TAB_ID, url: `${EASY_ORIGIN}/Index.aspx` })
  connection.applySession(
    {
      ok: true,
      status: 'authenticated',
      userId: OPERATOR_A,
      displayName: '张三',
      checkedAt: '2026-11-26T02:29:00.000Z'
    },
    connection.context.connectionVersion
  )

  const area: LocalArea = {
    get: () => Promise.resolve({}),
    set: () => Promise.resolve()
  }

  return {
    connection,
    area,
    tasks: null,
    evidence: {} as unknown as EvidenceRepository,
    queryTabs: () => Promise.resolve([{ id: TAB_ID, url: `${EASY_ORIGIN}/Index.aspx`, title: 'EASY' }]),
    getTab: tabId => Promise.resolve({ id: tabId, url: `${EASY_ORIGIN}/Index.aspx`, title: 'EASY' }),
    createTab: () => Promise.resolve(),
    focusTab: () => Promise.resolve(),
    openApp: () => Promise.resolve({ tabId: 1, created: false }),
    sendToTab
  }
}

function certSearchMessage(): AppMessage {
  return {
    type: MessageType.Workspace,
    payload: {
      action: 'forward',
      message: {
        type: MessageType.SearchNotice,
        payload: {
          tab: 'cert',
          query: createDefaultNoticeCertQuery()
        }
      }
    }
  }
}

describe('workspace session resilience during slow queries', () => {
  it('double-confirms a single transient SESSION_EXPIRED glitch without dropping authenticated session', async () => {
    let probes = 0
    const host = createHost((_tabId, message) => {
      if (message.type === MessageType.CheckSession) {
        probes += 1
        return Promise.resolve(probes === 1 ? expiredErrorResult() : authenticatedResult())
      }
      return Promise.reject(new Error(`unexpected ${message.type}`))
    })

    const gate = await recheckBoundSession(host)
    expect(gate).toBe('same')
    expect(probes).toBe(2)
    expect(host.connection.context.sessionStatus).toBe('authenticated')
    expect(host.connection.context.operatorId).toBe(OPERATOR_A)
  })

  it('transitions to expired after two consecutive SESSION_EXPIRED responses', async () => {
    let probes = 0
    const host = createHost((_tabId, message) => {
      if (message.type === MessageType.CheckSession) {
        probes += 1
        return Promise.resolve(expiredErrorResult())
      }
      return Promise.reject(new Error(`unexpected ${message.type}`))
    })

    const gate = await recheckBoundSession(host)
    expect(gate).toBe('changed')
    expect(probes).toBe(2)
    expect(host.connection.context.sessionStatus).toBe('expired')
    expect(host.connection.context.operatorId).toBe('')
  })

  it('recovers valid read-only SearchNotice results if session transiently dipped mid-flight on same tab', async () => {
    let checkCalls = 0
    const host = createHost((_tabId, message) => {
      if (message.type === MessageType.CheckSession) {
        checkCalls += 1
        return Promise.resolve(authenticatedResult())
      }
      if (message.type === MessageType.SearchNotice) {
        // 模拟慢查询在途期间后台状态曾被瞬时置为 expired（同标签页、同 connectionVersion、无他人登录）
        host.connection.applySession(
          { ok: false, status: 'expired', message: '瞬时假掉线' },
          host.connection.context.connectionVersion
        )
        return Promise.resolve({
          type: MessageType.SearchNoticeResult,
          payload: {
            ok: true,
            data: {
              tab: 'cert',
              rows: [{ fid: 'cert-1', zhuanlisqh: '2026304262666' }],
              total: 1,
              pageIndex: 1,
              pageSize: 50
            }
          }
        })
      }
      return Promise.reject(new Error(`unexpected ${message.type}`))
    })

    const resp = await handleWorkspaceMessage(certSearchMessage(), host)
    expect(checkCalls).toBe(2)
    expect(resp.type).toBe(MessageType.WorkspaceResult)
    if (resp.type === MessageType.WorkspaceResult) {
      expect(resp.payload.ok).toBe(true)
      expect(resp.payload.forwarded?.type).toBe(MessageType.SearchNoticeResult)
    }
    expect(host.connection.context.sessionStatus).toBe('authenticated')
    expect(host.connection.context.operatorId).toBe(OPERATOR_A)
  })

  it('still discards results when EASY operator genuinely switched mid-flight', async () => {
    let checkCalls = 0
    const host = createHost((_tabId, message) => {
      if (message.type === MessageType.CheckSession) {
        checkCalls += 1
        return Promise.resolve(checkCalls === 1 ? authenticatedResult(OPERATOR_A) : authenticatedResult(OPERATOR_B, '李四'))
      }
      if (message.type === MessageType.SearchNotice) {
        host.connection.applySession(
          { ok: false, status: 'expired', message: '瞬时掉线' },
          host.connection.context.connectionVersion
        )
        return Promise.resolve({
          type: MessageType.SearchNoticeResult,
          payload: {
            ok: true,
            data: {
              tab: 'cert',
              rows: [{ fid: 'cert-1' }],
              total: 1,
              pageIndex: 1,
              pageSize: 50
            }
          }
        })
      }
      return Promise.reject(new Error(`unexpected ${message.type}`))
    })

    const resp = await handleWorkspaceMessage(certSearchMessage(), host)
    expect(resp.type).toBe(MessageType.WorkspaceResult)
    if (resp.type === MessageType.WorkspaceResult) {
      expect(resp.payload.ok).toBe(false)
      expect(resp.payload.message).toBe('账号已经变化，这次查询结果已丢弃。')
    }
  })

  it('tracks hasActiveForwards while a forward is pending and clears when settled', async () => {
    let releaseSearch!: () => void
    const searchGate = new Promise<void>(resolve => {
      releaseSearch = resolve
    })
    const onPendingCheck = vi.fn()

    const host = createHost(async (_tabId, message) => {
      if (message.type === MessageType.CheckSession) {
        return authenticatedResult()
      }
      if (message.type === MessageType.SearchNotice) {
        onPendingCheck(hasActiveForwards(host))
        await searchGate
        return {
          type: MessageType.SearchNoticeResult,
          payload: {
            ok: true,
            data: { tab: 'cert', rows: [], total: 0, pageIndex: 1, pageSize: 50 }
          }
        }
      }
      throw new Error(`unexpected ${message.type}`)
    })

    expect(hasActiveForwards(host)).toBe(false)
    const pending = handleWorkspaceMessage(certSearchMessage(), host)
    await vi.waitFor(() => expect(onPendingCheck).toHaveBeenCalledWith(true))
    expect(hasActiveForwards(host)).toBe(true)
    releaseSearch()
    await pending
    expect(hasActiveForwards(host)).toBe(false)
  })

  it('preserves deptName, deptFullName and roleNames when readBoundSession refreshes a bound tab', async () => {
    const host = createHost(async (_tabId, message) => {
      if (message.type === MessageType.CheckSession) {
        return {
          type: MessageType.SessionResult,
          payload: {
            ok: true,
            data: {
              status: 'authenticated',
              userId: OPERATOR_A,
              loginName: 'HC2998',
              displayName: '魏思丽',
              deptName: '国际欧亚区域',
              deptFullName: '世纪恒程(恒程创新), 流程管理中心, 国际流程部, 国际欧亚区域',
              roleNames: ['流程人员', '付款INVOICE'],
              checkedAt: '2026-12-09T04:00:00.000Z'
            }
          }
        }
      }
      throw new Error(`unexpected ${message.type}`)
    })

    await handleWorkspaceMessage({
      type: MessageType.Workspace,
      payload: { action: 'refreshSession' }
    }, host)

    expect(host.connection.context.sessionStatus).toBe('authenticated')
    expect(host.connection.context.deptName).toBe('国际欧亚区域')
    expect(host.connection.context.deptFullName).toBe('世纪恒程(恒程创新), 流程管理中心, 国际流程部, 国际欧亚区域')
    expect(host.connection.context.roleNames).toEqual(['流程人员', '付款INVOICE'])
  })

  it('reuses freshly authenticated bound session on load without duplicate CheckSession, while refreshSession still forces a live check', async () => {
    let checkCalls = 0
    const host = createHost(async (_tabId, message) => {
      if (message.type === MessageType.CheckSession) {
        checkCalls += 1
        return {
          type: MessageType.SessionResult,
          payload: {
            ok: true,
            data: {
              status: 'authenticated',
              userId: OPERATOR_A,
              displayName: '张三',
              checkedAt: new Date().toISOString()
            }
          }
        }
      }
      throw new Error(`unexpected ${message.type}`)
    })

    // Initial bound session in createHost has an old checkedAt ('2026-11-26T02:29:00.000Z'), so first load checks live.
    await handleWorkspaceMessage({ type: MessageType.Workspace, payload: { action: 'load' } }, host)
    expect(checkCalls).toBe(1)

    // Subsequent load within 15s reuses the freshly verified session without re-querying CheckSession.
    await handleWorkspaceMessage({ type: MessageType.Workspace, payload: { action: 'load' } }, host)
    expect(checkCalls).toBe(1)

    // Explicit refreshSession always forces a live CheckSession.
    await handleWorkspaceMessage({ type: MessageType.Workspace, payload: { action: 'refreshSession' } }, host)
    expect(checkCalls).toBe(2)
  })

  it('probes multiple unbound EASY tabs concurrently in ensureEasySession', async () => {
    const started: number[] = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>(resolve => {
      releaseFirst = resolve
    })

    const host = createHost(async (tabId, message) => {
      if (message.type === MessageType.CheckSession) {
        started.push(tabId)
        if (tabId === 101) await firstGate
        return {
          type: MessageType.SessionResult,
          payload: {
            ok: true,
            data: {
              status: 'authenticated',
              userId: OPERATOR_A,
              displayName: '张三',
              checkedAt: new Date().toISOString()
            }
          }
        }
      }
      throw new Error(`unexpected ${message.type}`)
    })
    host.connection.detach(TAB_ID)
    host.queryTabs = () => Promise.resolve([
      { id: 101, url: `${EASY_ORIGIN}/a.aspx`, title: 'EASY A' },
      { id: 102, url: `${EASY_ORIGIN}/b.aspx`, title: 'EASY B' }
    ])

    const pending = handleWorkspaceMessage({ type: MessageType.Workspace, payload: { action: 'load' } }, host)
    await vi.waitFor(() => expect(started).toEqual([101, 102]))
    releaseFirst()
    await pending

    expect(host.connection.context.sessionStatus).toBe('authenticated')
    expect(host.connection.context.easyTabId).toBe(101)
  })
})

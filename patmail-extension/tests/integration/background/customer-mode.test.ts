import { afterEach, describe, expect, it } from 'vitest'
import { isEasyOrigin, LARGE_CUSTOMER_DOMAIN_ORIGIN, SME_CUSTOMER_DOMAIN_ORIGIN, SME_CUSTOMER_ORIGIN } from '../../../src/api/config'
import { handleWorkspaceMessage, type WorkspaceHost } from '../../../src/background/workspace'
import { MemoryEvidenceStore } from '../../../src/automation/evidence-store'
import { SerialTaskStore } from '../../../src/automation/indexed-store'
import { memoryArea } from '../../factories/memory-area'
import { EasyConnectionController } from '../../../src/shared/connection'
import { isMessage, MessageType } from '../../../src/shared/message'
import { expectedWorkspaceOrigin } from '../../../src/app/composables/useWorkspace'
import { customerMode, modeOrigin, originMatchesMode, originsForMode, setCustomerMode } from '../../../src/settings/customer-mode'

const large = 'http://183.36.43.66:88'
const sme = SME_CUSTOMER_ORIGIN
const userA = 'aaaaaaaa-1111-4111-8111-111111111111'

function session(userId: string, displayName = '测试员') {
  return {
    type: MessageType.SessionResult,
    payload: { ok: true as const, data: { status: 'authenticated', userId, displayName, checkedAt: '2026-10-10T00:00:00.000Z' } }
  }
}

afterEach(async () => {
  await setCustomerMode('large')
})

describe('客户系统切换', () => {
  it('把中小客户站点登记成可信任的 EASY，业务地址和大客户分开', () => {
    expect(isEasyOrigin(sme)).toBe(true)
    expect(isEasyOrigin(LARGE_CUSTOMER_DOMAIN_ORIGIN)).toBe(true)
    expect(isEasyOrigin(SME_CUSTOMER_DOMAIN_ORIGIN)).toBe(true)
    expect(modeOrigin('large')).toBe(large)
    expect(modeOrigin('sme')).toBe(sme)
    expect(originsForMode('sme')).toEqual([sme, SME_CUSTOMER_DOMAIN_ORIGIN])
    expect(originsForMode('large')).toContain(large)
    expect(originsForMode('large')).toContain(LARGE_CUSTOMER_DOMAIN_ORIGIN)
    expect(originMatchesMode(LARGE_CUSTOMER_DOMAIN_ORIGIN, 'large')).toBe(true)
    expect(originMatchesMode(LARGE_CUSTOMER_DOMAIN_ORIGIN, 'sme')).toBe(false)
    expect(originMatchesMode(SME_CUSTOMER_DOMAIN_ORIGIN, 'sme')).toBe(true)
    expect(originMatchesMode(SME_CUSTOMER_DOMAIN_ORIGIN, 'large')).toBe(false)
    expect(originMatchesMode(sme, 'large')).toBe(false)
    expect(expectedWorkspaceOrigin({
      switchesSystem: false, sessionStatus: 'disconnected', easyOrigin: large, modeOrigin: sme
    })).toBe(sme)
    expect(expectedWorkspaceOrigin({
      switchesSystem: false, sessionStatus: 'authenticated', easyOrigin: sme, modeOrigin: sme
    })).toBe(sme)
    expect(isMessage({ type: MessageType.Workspace, payload: { action: 'setCustomerMode', mode: 'sme' } })).toBe(true)
    expect(isMessage({ type: MessageType.Workspace, payload: { action: 'setCustomerMode', mode: 'vip' } })).toBe(false)
  })

  it('中小客户模式只绑定 44，不把大客户页面当成当前系统', async () => {
    const seen: number[] = []
    const tabs = [
      { id: 3, url: `${large}/inbox`, title: '大客户' },
      { id: 8, url: `${sme}/inbox`, title: '中小客户' }
    ]
    const connection = new EasyConnectionController()
    connection.beginBind({ id: 3, url: `${large}/inbox` })
    connection.applySession({ ok: true, status: 'authenticated', userId: userA, displayName: '测试员' }, connection.context.connectionVersion)
    const host: WorkspaceHost = {
      connection,
      area: memoryArea(),
      tasks: new SerialTaskStore(null),
      evidence: new MemoryEvidenceStore(),
      queryTabs: async () => tabs,
      getTab: async (tabId) => {
        const tab = tabs.find(item => item.id === tabId)
        if (!tab) throw new Error('closed')
        return tab
      },
      createTab: async () => undefined,
      focusTab: async () => undefined,
      openApp: async () => ({ tabId: 7, created: true }),
      sendToTab: async (tabId) => {
        seen.push(tabId)
        return session(userA)
      }
    }
    const response = await handleWorkspaceMessage({ type: MessageType.Workspace, payload: { action: 'setCustomerMode', mode: 'sme' } }, host)
    expect(response.type).toBe(MessageType.WorkspaceResult)
    if (response.type !== MessageType.WorkspaceResult) return
    expect(customerMode()).toBe('sme')
    expect(response.payload.connection.easyOrigin).toBe(sme)
    expect(response.payload.connection.sessionStatus).toBe('authenticated')
    expect(response.payload.connection.easyTabId).toBe(8)
    expect(response.payload.tabs.map(tab => tab.origin)).toEqual([sme])
    expect(seen).toEqual([8])
    expect(connection.homeOrigin).toBe(sme)
  })

  it('切回大客户后不再停留在中小客户站点', async () => {
    await setCustomerMode('sme')
    const tabs = [{ id: 8, url: `${sme}/inbox`, title: '中小客户' }]
    const connection = new EasyConnectionController()
    connection.retarget(sme)
    connection.beginBind({ id: 8, url: `${sme}/inbox` })
    connection.applySession({ ok: true, status: 'authenticated', userId: userA, displayName: '测试员' }, connection.context.connectionVersion)
    const host: WorkspaceHost = {
      connection,
      area: memoryArea(),
      tasks: new SerialTaskStore(null),
      evidence: new MemoryEvidenceStore(),
      queryTabs: async () => tabs,
      getTab: async (tabId) => tabs.find(item => item.id === tabId) ?? (() => { throw new Error('closed') })(),
      createTab: async () => undefined,
      focusTab: async () => undefined,
      openApp: async () => ({ tabId: 7, created: false }),
      sendToTab: async () => session(userA)
    }
    const response = await handleWorkspaceMessage({ type: MessageType.Workspace, payload: { action: 'setCustomerMode', mode: 'large' } }, host)
    expect(response.type).toBe(MessageType.WorkspaceResult)
    if (response.type !== MessageType.WorkspaceResult) return
    expect(response.payload.connection.easyOrigin).toBe(large)
    expect(response.payload.connection.sessionStatus).not.toBe('authenticated')
    expect(response.payload.connection.message).toContain('大客户')
    expect(response.payload.tabs).toEqual([])
  })

  it('大小系统切换时同一个人即使 GUID 不同也不误弹登录人变了', async () => {
    const userLargeA = 'aaaaaaaa-1111-4111-8111-111111111111'
    const userSmeA = 'bbbbbbbb-2222-4222-8222-222222222222'
    const tabs = [
      { id: 3, url: `${large}/inbox`, title: '大客户' },
      { id: 8, url: `${sme}/inbox`, title: '中小客户' }
    ]
    const connection = new EasyConnectionController()
    connection.beginBind({ id: 3, url: `${large}/inbox` })
    connection.applySession({ ok: true, status: 'authenticated', userId: userLargeA, displayName: '蔡思斯' }, connection.context.connectionVersion)
    const host: WorkspaceHost = {
      connection,
      area: memoryArea(),
      tasks: new SerialTaskStore(null),
      evidence: new MemoryEvidenceStore(),
      queryTabs: async () => tabs,
      getTab: async (tabId) => tabs.find(item => item.id === tabId) ?? (() => { throw new Error('closed') })(),
      createTab: async () => undefined,
      focusTab: async () => undefined,
      openApp: async () => ({ tabId: 7, created: false }),
      sendToTab: async (tabId) => tabId === 8 ? session(userSmeA, '蔡思斯') : session(userLargeA, '蔡思斯')
    }

    const toSme = await handleWorkspaceMessage({ type: MessageType.Workspace, payload: { action: 'setCustomerMode', mode: 'sme' } }, host)
    expect(toSme.type).toBe(MessageType.WorkspaceResult)
    if (toSme.type !== MessageType.WorkspaceResult) return
    expect(toSme.payload.connection.sessionStatus).toBe('authenticated')
    expect(toSme.payload.connection.operatorId).toBe(userSmeA)
    expect(toSme.payload.connection.accountOffer).toBeNull()

    const backLarge = await handleWorkspaceMessage({ type: MessageType.Workspace, payload: { action: 'setCustomerMode', mode: 'large' } }, host)
    expect(backLarge.type).toBe(MessageType.WorkspaceResult)
    if (backLarge.type !== MessageType.WorkspaceResult) return
    expect(backLarge.payload.connection.sessionStatus).toBe('authenticated')
    expect(backLarge.payload.connection.operatorId).toBe(userLargeA)
    expect(backLarge.payload.connection.accountOffer).toBeNull()
  })

  it('切回大客户后若该系统真的换了账号仍弹出切换确认', async () => {
    const userLargeA = 'aaaaaaaa-1111-4111-8111-111111111111'
    const userLargeB = 'cccccccc-3333-4333-8333-333333333333'
    const userSmeA = 'bbbbbbbb-2222-4222-8222-222222222222'
    const tabs = [
      { id: 3, url: `${large}/inbox`, title: '大客户' },
      { id: 8, url: `${sme}/inbox`, title: '中小客户' }
    ]
    let largeUser = userLargeA
    let largeName = '蔡思斯'
    const connection = new EasyConnectionController()
    connection.beginBind({ id: 3, url: `${large}/inbox` })
    connection.applySession({ ok: true, status: 'authenticated', userId: userLargeA, displayName: '蔡思斯' }, connection.context.connectionVersion)
    const host: WorkspaceHost = {
      connection,
      area: memoryArea(),
      tasks: new SerialTaskStore(null),
      evidence: new MemoryEvidenceStore(),
      queryTabs: async () => tabs,
      getTab: async (tabId) => tabs.find(item => item.id === tabId) ?? (() => { throw new Error('closed') })(),
      createTab: async () => undefined,
      focusTab: async () => undefined,
      openApp: async () => ({ tabId: 7, created: false }),
      sendToTab: async (tabId) => tabId === 8 ? session(userSmeA, '蔡思斯') : session(largeUser, largeName)
    }

    await handleWorkspaceMessage({ type: MessageType.Workspace, payload: { action: 'setCustomerMode', mode: 'sme' } }, host)
    largeUser = userLargeB
    largeName = '张三'
    const backLarge = await handleWorkspaceMessage({ type: MessageType.Workspace, payload: { action: 'setCustomerMode', mode: 'large' } }, host)
    expect(backLarge.type).toBe(MessageType.WorkspaceResult)
    if (backLarge.type !== MessageType.WorkspaceResult) return
    expect(backLarge.payload.connection.sessionStatus).not.toBe('authenticated')
    expect(backLarge.payload.connection.lastOperatorId).toBe(userLargeA)
    expect(backLarge.payload.connection.lastDisplayName).toBe('蔡思斯')
    expect(backLarge.payload.connection.accountOffer).toMatchObject({ operatorId: userLargeB, displayName: '张三', tabId: 3 })
  })

  it('快照恢复后仍保留大小客户各自的上次登录人记忆', () => {
    const userLargeA = 'aaaaaaaa-1111-4111-8111-111111111111'
    const userSmeA = 'bbbbbbbb-2222-4222-8222-222222222222'
    const original = new EasyConnectionController()
    original.beginBind({ id: 3, url: `${large}/inbox` })
    original.applySession({ ok: true, status: 'authenticated', userId: userLargeA, displayName: '蔡思斯' }, original.context.connectionVersion)
    original.detach(3)
    original.beginBind({ id: 8, url: `${sme}/inbox` })
    original.applySession({ ok: true, status: 'authenticated', userId: userSmeA, displayName: '蔡思斯' }, original.context.connectionVersion)

    const snapshot = original.snapshot()
    const restored = new EasyConnectionController()
    restored.restoreCandidate(snapshot)
    expect(restored.lastOperatorFor(large)).toEqual({ operatorId: userLargeA, displayName: '蔡思斯' })
    expect(restored.lastOperatorFor(sme)).toEqual({ operatorId: userSmeA, displayName: '蔡思斯' })
    expect(restored.lastOperatorFor(LARGE_CUSTOMER_DOMAIN_ORIGIN)).toEqual({ operatorId: userLargeA, displayName: '蔡思斯' })
    expect(restored.lastOperatorFor(SME_CUSTOMER_DOMAIN_ORIGIN)).toEqual({ operatorId: userSmeA, displayName: '蔡思斯' })
  })

  it('拒绝大客户切换后不影响切到中小客户，切回大客户仍尊重该拒绝', async () => {
    const userLargeA = 'aaaaaaaa-1111-4111-8111-111111111111'
    const userLargeB = 'cccccccc-3333-4333-8333-333333333333'
    const userSmeA = 'bbbbbbbb-2222-4222-8222-222222222222'
    const tabs = [
      { id: 3, url: `${large}/inbox`, title: '大客户' },
      { id: 8, url: `${sme}/inbox`, title: '中小客户' }
    ]
    const connection = new EasyConnectionController()
    connection.beginBind({ id: 3, url: `${large}/inbox` })
    connection.applySession({ ok: true, status: 'authenticated', userId: userLargeA, displayName: '蔡思斯' }, connection.context.connectionVersion)
    const host: WorkspaceHost = {
      connection,
      area: memoryArea(),
      tasks: new SerialTaskStore(null),
      evidence: new MemoryEvidenceStore(),
      queryTabs: async () => tabs,
      getTab: async (tabId) => tabs.find(item => item.id === tabId) ?? (() => { throw new Error('closed') })(),
      createTab: async () => undefined,
      focusTab: async () => undefined,
      openApp: async () => ({ tabId: 7, created: false }),
      sendToTab: async (tabId) => tabId === 8 ? session(userSmeA, '蔡思斯') : session(userLargeB, '张三')
    }

    const offered = await handleWorkspaceMessage({ type: MessageType.Workspace, payload: { action: 'refreshSession' } }, host)
    expect(offered.type).toBe(MessageType.WorkspaceResult)
    if (offered.type !== MessageType.WorkspaceResult) return
    expect(offered.payload.connection.accountOffer?.operatorId).toBe(userLargeB)

    const declined = await handleWorkspaceMessage({ type: MessageType.Workspace, payload: { action: 'declineAccountSwitch' } }, host)
    expect(declined.type).toBe(MessageType.WorkspaceResult)
    if (declined.type !== MessageType.WorkspaceResult) return
    expect(connection.declinedOperatorFor(large)).toBe(userLargeB)

    const toSme = await handleWorkspaceMessage({ type: MessageType.Workspace, payload: { action: 'setCustomerMode', mode: 'sme' } }, host)
    expect(toSme.type).toBe(MessageType.WorkspaceResult)
    if (toSme.type !== MessageType.WorkspaceResult) return
    expect(toSme.payload.connection.sessionStatus).toBe('authenticated')
    expect(toSme.payload.connection.operatorId).toBe(userSmeA)

    const backLarge = await handleWorkspaceMessage({ type: MessageType.Workspace, payload: { action: 'setCustomerMode', mode: 'large' } }, host)
    expect(backLarge.type).toBe(MessageType.WorkspaceResult)
    if (backLarge.type !== MessageType.WorkspaceResult) return
    expect(backLarge.payload.connection.sessionStatus).not.toBe('authenticated')
    expect(backLarge.payload.connection.accountOffer).toBeNull()
    expect(backLarge.payload.connection.lastOperatorId).toBe(userLargeA)
  })
})

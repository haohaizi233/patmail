import { describe, expect, it, vi } from 'vitest'
import { LARGE_CUSTOMER_ORIGIN, SME_CUSTOMER_ORIGIN } from '../../../src/api/config'
import type { EvidenceRepository } from '../../../src/automation/evidence-store'
import type { LocalArea } from '../../../src/background/account-data'
import { dispatchRecoveryRequest } from '../../../src/background/recovery'
import { handleWorkspaceMessage, type WorkspaceHost } from '../../../src/background/workspace'
import { setWriteSwitchOpen } from '../../../src/settings/write-switch'
import { EasyConnectionController, type BrowserTabRef, type ExpectedAccountScope } from '../../../src/shared/connection'
import { LAW_REMARKS_WORKFLOW_ID } from '../../../src/shared/law-remarks'
import { MessageType, type AppMessage } from '../../../src/shared/message'

const OP_LARGE = '11111111-1111-4111-8111-111111111111'
const OP_SME = '22222222-2222-4222-8222-222222222222'
const CASE_ID = '33333333-3333-4333-8333-333333333333'
const PROC_ID = '44444444-4444-4444-8444-444444444444'
const DIGEST = 'a'.repeat(64)

vi.mock('../../../src/background/recovery', () => ({ dispatchRecoveryRequest: vi.fn() }))

function makeHost(tabs: BrowserTabRef[], sendToTab: WorkspaceHost['sendToTab']): WorkspaceHost {
  const connection = new EasyConnectionController()
  const data = new Map<string, unknown>()
  const area: LocalArea = {
    get: async key => (data.has(key) ? { [key]: data.get(key) } : {}),
    set: async items => {
      for (const [k, v] of Object.entries(items)) data.set(k, v)
    },
  }
  const evidence = {
    saveAcceptance: vi.fn(async () => undefined),
  } as unknown as EvidenceRepository

  return {
    connection,
    area,
    tasks: null,
    evidence,
    queryTabs: async () => tabs,
    getTab: async tabId => {
      const found = tabs.find(t => t.id === tabId)
      if (!found) throw new Error('no tab with id')
      return found
    },
    createTab: vi.fn(async () => undefined),
    focusTab: vi.fn(async () => undefined),
    openApp: async () => ({ tabId: 999, created: false }),
    sendToTab,
  }
}

describe('dual-system targetMode routing for law-remarks workflow', () => {
  it('routes ReadLawRemark and WriteLawRemark to targetMode without altering global workspace connection', async () => {
    const journal = vi.mocked(dispatchRecoveryRequest)
    journal.mockReset()
    let head: { payload: unknown; revision: number } = { payload: null, revision: 0 }
    journal.mockImplementation(req => {
      if (req.op === 'get') return Promise.resolve(head)
      head = { payload: req.payload, revision: (req.expectedRevision ?? head.revision) + 1 }
      return Promise.resolve(head)
    })

    const largeTab = { id: 101, url: `${LARGE_CUSTOMER_ORIGIN}/Index.aspx` }
    const smeTab = { id: 202, url: `${SME_CUSTOMER_ORIGIN}/Index.aspx` }
    const smeScope: ExpectedAccountScope = {
      easyOrigin: SME_CUSTOMER_ORIGIN,
      operatorId: OP_SME,
      easyTabId: 202,
      connectionVersion: 1,
    }

    const send = vi.fn(async (tabId: number, message: AppMessage) => {
      if (message.type === MessageType.CheckSession) {
        return {
          type: MessageType.SessionResult,
          payload: {
            ok: true,
            data: {
              status: 'authenticated',
              userId: tabId === 202 ? OP_SME : OP_LARGE,
              displayName: tabId === 202 ? '中小账号' : '大客户账号',
              checkedAt: '2026-12-14T07:00:00.000Z',
            },
          },
        }
      }
      if (message.type === MessageType.ReadLawRemark) {
        return {
          type: MessageType.ReadLawRemarkResult,
          payload: { ok: true, data: [{ volume: 'SME-001', status: 'ready', message: '可写入' }] },
        }
      }
      if (message.type === MessageType.ExecuteLawRemark) {
        return {
          type: MessageType.WriteLawRemarkResult,
          payload: { ok: true, data: { volume: 'SME-001', status: 'saved', message: '写入成功' } },
        }
      }
      throw new Error(`Unexpected message ${message.type}`)
    })

    const host = makeHost([largeTab, smeTab], send)
    host.connection.beginBind(largeTab)
    host.connection.applySession({
      ok: true,
      status: 'authenticated',
      userId: OP_LARGE,
      displayName: '大客户账号',
      checkedAt: '2026-12-14T07:00:00.000Z',
    }, host.connection.context.connectionVersion)

    const readRes = await handleWorkspaceMessage({
      type: MessageType.Workspace,
      payload: {
        action: 'forward',
        targetMode: 'sme',
        workflowId: LAW_REMARKS_WORKFLOW_ID,
        message: {
          type: MessageType.ReadLawRemark,
          payload: { volume: 'SME-001', expectedScope: smeScope },
        },
      },
    }, host)

    expect(readRes).toMatchObject({
      payload: {
        ok: true,
        forwarded: { type: MessageType.ReadLawRemarkResult, payload: { ok: true } },
      },
    })
    expect(host.connection.context.easyOrigin).toBe(LARGE_CUSTOMER_ORIGIN)
    expect(host.connection.context.operatorId).toBe(OP_LARGE)

    await setWriteSwitchOpen(true)
    try {
      const writeRes = await handleWorkspaceMessage({
        type: MessageType.Workspace,
        payload: {
          action: 'forward',
          targetMode: 'sme',
          workflowId: LAW_REMARKS_WORKFLOW_ID,
          message: {
            type: MessageType.WriteLawRemark,
            payload: {
              volume: 'SME-001',
              caseId: CASE_ID,
              procId: PROC_ID,
              snapshot: DIGEST,
              receipt: DIGEST,
              expectedScope: smeScope,
            },
          },
        },
      }, host)

      expect(writeRes).toMatchObject({
        payload: {
          ok: true,
          forwarded: { type: MessageType.WriteLawRemarkResult, payload: { ok: true, data: { status: 'saved' } } },
        },
      })
      expect(journal).toHaveBeenCalled()
      expect(send).toHaveBeenCalledWith(202, expect.objectContaining({ type: MessageType.ExecuteLawRemark }))
    } finally {
      await setWriteSwitchOpen(false)
    }
  })

  it('rejects ReadLawRemark via targetMode when expectedScope does not match target tab operator', async () => {
    const smeTab = { id: 202, url: `${SME_CUSTOMER_ORIGIN}/Index.aspx` }
    const send = vi.fn(async (_tabId: number, message: AppMessage) => {
      if (message.type === MessageType.CheckSession) {
        return {
          type: MessageType.SessionResult,
          payload: { ok: true, data: { status: 'authenticated', userId: OP_SME, checkedAt: '2026-12-14T07:00:00.000Z' } },
        }
      }
      throw new Error('Should not forward mismatched scope')
    })

    const host = makeHost([smeTab], send)
    const stale = await handleWorkspaceMessage({
      type: MessageType.Workspace,
      payload: {
        action: 'forward',
        targetMode: 'sme',
        workflowId: LAW_REMARKS_WORKFLOW_ID,
        message: {
          type: MessageType.ReadLawRemark,
          payload: {
            volume: 'SME-001',
            expectedScope: {
              easyOrigin: SME_CUSTOMER_ORIGIN,
              operatorId: OP_LARGE,
              easyTabId: 202,
              connectionVersion: 1,
            },
          },
        },
      },
    }, host)

    expect(stale).toMatchObject({ payload: { ok: false, contextError: 'STALE_CONTEXT' } })
    expect(send.mock.calls.every(([, m]) => m.type === MessageType.CheckSession)).toBe(true)
  })
})

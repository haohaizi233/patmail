import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildGeelyEasyDuplicateSearchParams,
  createGeelyAutomationHandler,
  runGeelyEasyCheckFlowStatesPageWorld,
  runGeelyEasyDuplicateProbePageWorld,
  runGeelyEasyInspectProposalPageWorld,
  runGeelyEasyOpenProposalTabPageWorld,
  runGeelyEasyPreflightPageWorld,
  runGeelyEasyProbeActiveProposalsPageWorld,
  runGeelyEasyProposalPageWorld,
  runGeelyEasySubmitProposalFlowPageWorld,
  runGeelyExmailAutoScanPageWorld,
  runGeelyExmailListBatchPageWorld,
  runGeelyExmailPageWorld,
  runGeelyExmailReadBodiesPageWorld,
} from '../../../src/background/geely-proposal-page-world'
import type { RecoveryTransport } from '../../../src/recovery/client'
import type { EasyConnectionContext } from '../../../src/shared/connection'
import {
  GEELY_AUTOMATION_CHANNEL,
  type GeelyProposalSubmitPayload,
} from '../../../src/shared/geely-proposal-channel'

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
    return { ok: true }
  }
}

function samplePayload(caseNumber = 'JL264960'): GeelyProposalSubmitPayload {
  return {
    caseNumber,
    patentName: '一种电池热管理装置',
    patentType: '发明',
    applyTypeId: '6A637B44-8DBC-462B-9B6A-09B19B94BC42',
    engineer: { name: '张三', phone: '13800138000', email: 'zhangsan@geely.com' },
    technical: { name: '李四', phone: '/', email: 'lisi@geely.com' },
    inventorNames: ['王五'],
    applicantName: '浙江吉利控股集团有限公司',
    resolvedAgent: '晏波',
    procMode: { allocate: true, procName: '案前检索' },
    dueDate: '2026-12-15',
    remark: '是否加急：是',
  }
}

function makeConnection(overrides: Partial<EasyConnectionContext> = {}): EasyConnectionContext {
  return {
    sessionStatus: 'authenticated',
    easyTabId: 88,
    easyOrigin: 'http://183.36.43.66:88',
    operatorId: 'op1',
    displayName: '测试员',
    department: '',
    connectionVersion: 1,
    lastVerifiedAt: '',
    message: '',
    ...overrides,
  } as EasyConnectionContext
}

describe('geely-proposal-page-world handler', () => {
  const appSender = {
    id: 'ext-id',
    url: 'chrome-extension://ext-id/app.html#/workflow',
  } as chrome.runtime.MessageSender

  it('rejects non-app senders and lists only https://exmail.qq.com tabs', async () => {
    const handler = createGeelyAutomationHandler({
      extensionId: 'ext-id',
      journal: createMemoryJournal(),
      getConnectionContext: () => makeConnection(),
      isWriteSwitchOpen: () => true,
      allowsEasyOrigin: () => true,
      queryTabs: async () => [
        { id: 1, title: '腾讯企业邮箱', url: 'https://exmail.qq.com/cgi-bin/frame_html' },
        { id: 2, title: 'http', url: 'http://exmail.qq.com/' },
        { id: 3, title: 'phish', url: 'https://exmail.qq.com.evil.example/' },
      ],
      getTab: async () => ({}),
      executeScript: async () => [{ result: { authenticated: true } }],
    })

    const denied = await handler(
      { channel: GEELY_AUTOMATION_CHANNEL, action: 'listExmailTabs' },
      { id: 'ext-id', url: 'https://exmail.qq.com/' }
    )
    expect(denied).toMatchObject({ ok: false })

    const listed = await handler({ channel: GEELY_AUTOMATION_CHANNEL, action: 'listExmailTabs' }, appSender)
    expect(listed).toEqual({
      ok: true,
      tabs: [{ id: 1, title: '腾讯企业邮箱', url: 'https://exmail.qq.com/cgi-bin/frame_html', authenticated: true }],
    })
  })

  it('blocks writes when write-switch is closed or connection is invalid, and enforces WAL once-idempotency', async () => {
    let writeOpen = false
    const executeScript = vi.fn(async (injection: { func: unknown }) => {
      if (injection.func === runGeelyEasyPreflightPageWorld) {
        return [
          {
            result: {
              ok: true,
              alreadyExists: false,
              context: {
                applyId: 'apply-guid-1',
                patentCaseTypeId: 'case-type-patent',
                customerId: 'cust-1',
                businessTypeId: 'buss-1',
                resolvedApplyTypeId: 'apply-type-1',
                ctrlProcId: 'proc-1',
                jdsFileTypeId: '',
                agentId: 'agent-1',
                agentDeptId: 'dept-1',
              },
            },
          },
        ]
      }
      return [
        {
          result: {
            ok: true,
            receipt: {
              caseNumber: 'JL264960',
              status: 'created',
              steps: [{ name: '主提案最终保存', ok: true }],
              finishedAt: '2026-12-09T01:00:00.000Z',
              applyId: 'apply-guid-1',
              writeStarted: true,
            },
          },
        },
      ]
    })

    const handler = createGeelyAutomationHandler({
      extensionId: 'ext-id',
      journal: createMemoryJournal(),
      getConnectionContext: () => makeConnection(),
      isWriteSwitchOpen: () => writeOpen,
      allowsEasyOrigin: () => true,
      queryTabs: async () => [],
      getTab: async () => ({}),
      executeScript,
    })

    // 1. Write switch closed -> blocked
    const blocked = await handler(
      { channel: GEELY_AUTOMATION_CHANNEL, action: 'executeProposal', item: samplePayload() },
      appSender
    )
    expect(blocked).toMatchObject({ ok: false })
    expect(executeScript).not.toHaveBeenCalled()

    // 2. Write switch open -> preflight + write executes once and records WAL completed
    writeOpen = true
    const first = await handler(
      { channel: GEELY_AUTOMATION_CHANNEL, action: 'executeProposal', item: samplePayload() },
      appSender
    )
    expect(first).toMatchObject({ ok: true, receipt: { caseNumber: 'JL264960', status: 'created' } })
    expect(executeScript).toHaveBeenCalledTimes(2)

    // 3. Second call for same (origin, operator, caseNumber) -> blocked by WAL without re-executing
    const second = await handler(
      { channel: GEELY_AUTOMATION_CHANNEL, action: 'executeProposal', item: samplePayload() },
      appSender
    )
    expect(second).toMatchObject({ ok: false, receipt: { status: 'already_submitted' } })
    expect(executeScript).toHaveBeenCalledTimes(2)
  })

  it('allows clean retry after Stage A preflight failure and blocks duplicate after mid-write failure via verifyPending', async () => {
    let stageAFails = true
    let midWriteFails = true
    const executeScript = vi.fn(async (injection: { func: unknown }) => {
      if (injection.func === runGeelyEasyPreflightPageWorld) {
        if (stageAFails) {
          return [{ result: { ok: false, error: '当前 EASY 系统基础字典中未找到案件类型「专利」。' } }]
        }
        return [
          {
            result: {
              ok: true,
              alreadyExists: false,
              context: {
                applyId: 'apply-guid-retry',
                patentCaseTypeId: 'case-type-patent',
                customerId: 'cust-1',
                businessTypeId: 'buss-1',
                resolvedApplyTypeId: 'apply-type-1',
                ctrlProcId: 'proc-1',
                jdsFileTypeId: '',
                agentId: 'agent-1',
                agentDeptId: 'dept-1',
              },
            },
          },
        ]
      }
      if (injection.func === runGeelyEasyInspectProposalPageWorld) {
        return [
          {
            result: {
              ok: true,
              state: {
                applyId: 'apply-guid-retry',
                proposalExists: true,
                patentName: '一种电池热管理装置',
                contactNames: ['张三'],
                inventorNames: ['王五'],
                applicantNames: [],
                subcase: { applyCaseId: 'ac-1', caseVolume: 'PA260001CN', customerVolume: 'JL264960' },
                fileNames: [],
              },
            },
          },
        ]
      }
      if (injection.func === runGeelyEasyDuplicateProbePageWorld) {
        return [{ result: { ok: true, total: 1 } }]
      }
      if (midWriteFails) {
        return [
          {
            result: {
              ok: false,
              error: '保存子案信息失败：服务端返回失败',
              receipt: {
                caseNumber: 'JL264960',
                status: 'pending_verification',
                steps: [{ name: '创建提案主表', ok: true }],
                finishedAt: '2026-12-11T01:00:00.000Z',
                error: '保存子案信息失败：服务端返回失败',
                applyId: 'apply-guid-retry',
                writeStarted: true,
                retryable: false,
                failedStep: '新增并保存子案',
              },
            },
          },
        ]
      }
      return [{ result: { ok: true, receipt: { caseNumber: 'JL264960', status: 'created', steps: [], finishedAt: '' } } }]
    })

    const handler = createGeelyAutomationHandler({
      extensionId: 'ext-id',
      journal: createMemoryJournal(),
      getConnectionContext: () => makeConnection(),
      isWriteSwitchOpen: () => true,
      allowsEasyOrigin: () => true,
      queryTabs: async () => [],
      getTab: async () => ({}),
      executeScript,
    })

    // 1. Stage A fails -> writeStarted is false, so retry is allowed cleanly
    const attempt1 = await handler(
      { channel: GEELY_AUTOMATION_CHANNEL, action: 'executeProposal', item: samplePayload() },
      appSender
    )
    expect(attempt1).toMatchObject({ ok: false, receipt: { status: 'failed', retryable: true } })

    // 2. Retry succeeds Stage A, then fails mid-write -> WAL stays pending with writeStarted=true
    stageAFails = false
    const attempt2 = await handler(
      { channel: GEELY_AUTOMATION_CHANNEL, action: 'executeProposal', item: samplePayload() },
      appSender
    )
    expect(attempt2).toMatchObject({
      ok: false,
      receipt: { status: 'pending_verification', applyId: 'apply-guid-retry', failedStep: '新增并保存子案' },
    })

    // 3. Third attempt -> intercepted by verifyPending (runs duplicate probe, blocks duplicate write)
    midWriteFails = false
    const attempt3 = await handler(
      { channel: GEELY_AUTOMATION_CHANNEL, action: 'executeProposal', item: samplePayload() },
      appSender
    )
    expect(attempt3).toMatchObject({ ok: false, receipt: { status: 'pending_verification' } })
    expect((attempt3 as { error: string }).error).toContain('apply_id=apply-guid-retry')
    expect((attempt3 as { error: string }).error).toContain('EASY 已建主提案与子案（PA260001CN）')
  })

  it('intercepts TOCTOU duplicate during Stage A preflight without writing to EASY', async () => {
    const executeScript = vi.fn(async (injection: { func: unknown }) => {
      if (injection.func === runGeelyEasyPreflightPageWorld) {
        return [{ result: { ok: true, alreadyExists: true, existingCount: 2 } }]
      }
      throw new Error('Stage B should not run when alreadyExists is true')
    })

    const handler = createGeelyAutomationHandler({
      extensionId: 'ext-id',
      journal: createMemoryJournal(),
      getConnectionContext: () => makeConnection(),
      isWriteSwitchOpen: () => true,
      allowsEasyOrigin: () => true,
      queryTabs: async () => [],
      getTab: async () => ({}),
      executeScript,
    })

    const res = await handler(
      { channel: GEELY_AUTOMATION_CHANNEL, action: 'executeProposal', item: samplePayload() },
      appSender
    )
    expect(res).toMatchObject({ ok: false, receipt: { status: 'already_submitted', writeStarted: false, retryable: false } })
    expect(executeScript).toHaveBeenCalledTimes(1)
  })

  it('verifyProposal reconciles complete proposal+subcase into created and unlocks missing proposals', async () => {
    const memory = createMemoryJournal()
    let refuseReset = false
    const journal: RecoveryTransport = request => refuseReset && request.op === 'put' ? Promise.resolve({}) : memory(request)
    const scope = JSON.stringify(['geely-proposal', 'http://183.36.43.66:88', 'op1', 'JL264960'])
    await journal({
      slot: 'workflow-write',
      scope,
      op: 'put',
      expectedRevision: 0,
      payload: {
        step: 'create-proposal',
        at: Date.now(),
        state: 'pending',
        progress: { phase: 'writing', writeStarted: true, applyId: 'apply-v1', disclosureFileName: 'jds.xlsx' },
      },
    })

    let serverHasProposal = true
    let duplicateTotal: number | undefined = 0
    let inventorNames: string[] = []
    let fileNames = ['other.xlsx']
    const executeScript = vi.fn(async (injection: { func: unknown }) => {
      if (injection.func === runGeelyEasyInspectProposalPageWorld) {
        return [
          {
            result: {
              ok: true,
              state: serverHasProposal
                ? {
                    applyId: 'apply-v1',
                    proposalExists: true,
                    patentName: '一种电池热管理装置',
                    contactNames: ['张三', '李四'],
                    inventorNames,
                    applicantNames: ['浙江吉利控股集团有限公司'],
                    subcase: { applyCaseId: 'ac-1', caseVolume: 'PA260001CN', customerVolume: 'JL264960' },
                    fileNames,
                  }
                : {
                    applyId: 'apply-v1',
                    proposalExists: false,
                    patentName: '',
                    contactNames: [],
                    inventorNames: [],
                    applicantNames: [],
                    subcase: null,
                    fileNames: [],
                  },
            },
          },
        ]
      }
      if (injection.func === runGeelyEasyDuplicateProbePageWorld) {
        return [{ result: { ok: true, total: duplicateTotal } }]
      }
      throw new Error('Unexpected executeScript')
    })

    const handler = createGeelyAutomationHandler({
      extensionId: 'ext-id',
      journal,
      getConnectionContext: () => makeConnection(),
      isWriteSwitchOpen: () => false, // verifyProposal works even with write switch closed!
      allowsEasyOrigin: () => true,
      queryTabs: async () => [],
      getTab: async () => ({}),
      executeScript,
    })

    const verifyRequest = { channel: GEELY_AUTOMATION_CHANNEL, action: 'verifyProposal', item: samplePayload(), expectUpload: true }
    const partial = await handler(verifyRequest, appSender)
    expect(partial).toMatchObject({
      ok: false,
      receipt: { status: 'pending_verification', missingSteps: ['绑定发明人', '上传技术交底书'] },
    })
    expect((await journal({ slot: 'workflow-write', scope, op: 'get' })).payload).toMatchObject({ state: 'pending' })
    inventorNames = ['王五']
    fileNames = ['jds.xlsx']
    const verified = await handler(
      { channel: GEELY_AUTOMATION_CHANNEL, action: 'verifyProposal', item: samplePayload(), expectUpload: true },
      appSender
    )
    expect(verified).toMatchObject({ ok: true, receipt: { status: 'created', caseVolume: 'PA260001CN', applyId: 'apply-v1' } })

    const headAfter = await journal({ slot: 'workflow-write', scope, op: 'get' })
    expect((headAfter.payload as { state: string }).state).toBe('completed')

    // When server has no proposal and probe total === 0, verifyProposal unlocks WAL
    serverHasProposal = false
    const scope2 = JSON.stringify(['geely-proposal', 'http://183.36.43.66:88', 'op1', 'JL264961'])
    await journal({
      slot: 'workflow-write',
      scope: scope2,
      op: 'put',
      expectedRevision: 0,
      payload: { step: 'create-proposal', at: Date.now(), state: 'completed', progress: { phase: 'completed', writeStarted: true, applyId: 'apply-v2' } },
    })
    const request = { channel: GEELY_AUTOMATION_CHANNEL, action: 'verifyProposal', item: samplePayload('JL264961'), expectUpload: true }
    for (const unconfirmed of [undefined, 1]) {
      duplicateTotal = unconfirmed
      const blocked = await handler(request, appSender)
      expect(blocked).toMatchObject({ ok: false })
      expect(blocked).not.toMatchObject({ receipt: { confirmedAbsent: true } })
      if (unconfirmed === 1) expect(blocked).toMatchObject({ receipt: { originState: 'conflict', canResume: false } })
      expect((await journal({ slot: 'workflow-write', scope: scope2, op: 'get' })).payload).toMatchObject({ state: 'completed' })
    }
    duplicateTotal = 0
    refuseReset = true
    const conflicted = await handler(request, appSender)
    expect(conflicted).not.toMatchObject({ receipt: { confirmedAbsent: true } })
    expect((await journal({ slot: 'workflow-write', scope: scope2, op: 'get' })).payload).toMatchObject({ state: 'completed' })
    refuseReset = false
    const unlocked = await handler(request, appSender)
    expect(unlocked).toMatchObject({ ok: false, receipt: { status: 'failed', retryable: true, confirmedAbsent: true, originState: 'removed' } })
    const head2 = await journal({ slot: 'workflow-write', scope: scope2, op: 'get' })
    expect(head2.payload).toMatchObject({ state: 'not-sent', progress: { originState: 'removed' } })
    const restored = await handler({ channel: GEELY_AUTOMATION_CHANNEL, action: 'syncWalStates', caseNumbers: ['JL264961'] }, appSender)
    expect(restored).toMatchObject({ ok: true, receipts: { JL264961: { originState: 'removed', confirmedAbsent: true } } })
  })

  it('verifyProposal detects partial completion and resumeProposal executes only missing steps without duplicate creation', async () => {
    const journal = createMemoryJournal()
    const scope = JSON.stringify(['geely-proposal', 'http://183.36.43.66:88', 'op1', 'JL267405'])
    await journal({
      slot: 'workflow-write',
      scope,
      op: 'put',
      expectedRevision: 0,
      payload: { step: 'create-proposal', at: Date.now(), state: 'pending', progress: { phase: 'writing', writeStarted: true, applyId: 'apply-resume-1' } },
    })

    const executeScript = vi.fn(async (injection: { func: unknown; args: unknown[] }) => {
      if (injection.func === runGeelyEasyInspectProposalPageWorld) {
        return [
          {
            result: {
              ok: true,
              state: {
                applyId: 'apply-resume-1',
                proposalExists: true,
                patentName: '一种顶棚外观设计',
                contactNames: ['张三', '李四'],
                inventorNames: ['王五'],
                applicantNames: ['浙江吉利控股集团有限公司'],
                subcase: { applyCaseId: 'ac-resume-1', caseVolume: 'PA26315574CN', customerVolume: 'JL267405' },
                fileNames: [],
              },
            },
          },
        ]
      }
      if (injection.func === runGeelyEasyPreflightPageWorld) {
        expect(injection.args[2]).toMatchObject({
          Call: 'GetSearchFiles',
          case_volume_customer: 'JL267405',
          fileclass: 'general',
        })
        expect(injection.args[3]).toBe('apply-resume-1')
        return [
          {
            result: {
              ok: true,
              alreadyExists: false,
              context: {
                applyId: 'apply-resume-1',
                patentCaseTypeId: 'p-1',
                customerId: 'c-1',
                businessTypeId: 'b-1',
                resolvedApplyTypeId: 'at-1',
                ctrlProcId: 'cp-1',
                jdsFileTypeId: 'jds-1',
                agentId: 'ag-1',
                agentDeptId: 'd-1',
              },
            },
          },
        ]
      }
      if (injection.func === runGeelyEasyProposalPageWorld) {
        // existingState passed as 4th arg
        expect((injection.args[3] as { applyId: string }).applyId).toBe('apply-resume-1')
        return [
          {
            result: {
              ok: true,
              receipt: {
                caseNumber: 'JL267405',
                status: 'created',
                applyId: 'apply-resume-1',
                applyCaseId: 'ac-resume-1',
                caseVolume: 'PA26315574CN',
                steps: [{ name: '上传技术交底书', ok: true }],
                finishedAt: '2026-12-11T06:45:00.000Z',
              },
            },
          },
        ]
      }
      throw new Error('Unexpected executeScript')
    })

    const handler = createGeelyAutomationHandler({
      extensionId: 'ext-id',
      journal,
      getConnectionContext: () => makeConnection(),
      isWriteSwitchOpen: () => true,
      allowsEasyOrigin: () => true,
      queryTabs: async () => [],
      getTab: async () => ({}),
      executeScript,
    })

    const partial = await handler(
      { channel: GEELY_AUTOMATION_CHANNEL, action: 'verifyProposal', item: samplePayload('JL267405'), expectUpload: true },
      appSender
    )
    expect(partial).toMatchObject({
      ok: false,
      receipt: { status: 'pending_verification', canResume: true, missingSteps: ['上传技术交底书'], caseVolume: 'PA26315574CN' },
    })

    const resumed = await handler(
      {
        channel: GEELY_AUTOMATION_CHANNEL,
        action: 'resumeProposal',
        item: samplePayload('JL267405'),
        uploadFile: { name: 'jds.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', base64: 'UEsDBA==' },
      },
      appSender
    )
    expect(resumed).toMatchObject({ ok: true, receipt: { status: 'created', applyId: 'apply-resume-1', caseVolume: 'PA26315574CN' } })
    const headDone = await journal({ slot: 'workflow-write', scope, op: 'get' })
    expect((headDone.payload as { state: string }).state).toBe('completed')
  })

  it('syncWalStates hydrates completed and pending WAL states in read-only mode', async () => {
    const journal = createMemoryJournal()
    await journal({
      slot: 'workflow-write',
      scope: JSON.stringify(['geely-proposal', 'http://183.36.43.66:88', 'op1', 'JL267405']),
      op: 'put',
      expectedRevision: 0,
      payload: {
        step: 'create-proposal',
        at: 1700000000000,
        state: 'completed',
        progress: { phase: 'completed', writeStarted: true, applyId: 'a-1', applyCaseId: 'ac-1', caseVolume: 'PA26315574CN' },
      },
    })
    await journal({
      slot: 'workflow-write',
      scope: JSON.stringify(['geely-proposal', 'http://183.36.43.66:88', 'op1', 'JL267407']),
      op: 'put',
      expectedRevision: 0,
      payload: {
        step: 'create-proposal',
        at: 1700000000000,
        state: 'pending',
        progress: { phase: 'writing', writeStarted: true, applyId: 'a-2' },
      },
    })

    const handler = createGeelyAutomationHandler({
      extensionId: 'ext-id',
      journal,
      getConnectionContext: () => makeConnection(),
      isWriteSwitchOpen: () => false,
      allowsEasyOrigin: () => true,
      queryTabs: async () => [],
      getTab: async () => ({}),
      executeScript: async () => [],
    })

    const res = await handler(
      { channel: GEELY_AUTOMATION_CHANNEL, action: 'syncWalStates', caseNumbers: ['JL267405', 'JL267407', 'JL267400'] },
      appSender
    )
    expect(res).toMatchObject({
      ok: true,
      receipts: {
        JL267405: { status: 'created', caseVolume: 'PA26315574CN', applyId: 'a-1' },
        JL267407: { status: 'pending_verification', applyId: 'a-2', canResume: true },
      },
    })
  })
})

describe('runGeelyEasyProposalPageWorld pure-HTTP execution', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
  })

  it('executes full proposal creation via pure HTTP APIs with zero setTimeout calls and zero hardcoded GUIDs', async () => {
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    const recordedCalls: Array<{ url: string; call?: string; params?: Record<string, string>; formKeys?: string[] }> = []

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = urlText(input)
      if (url.includes('UploadFile.ashx')) {
        const fd = init?.body as FormData
        const formKeys: string[] = []
        fd.forEach((_v, k) => formKeys.push(k))
        recordedCalls.push({ url, call: 'MUpload', formKeys })
        expect(fd.get('objid')).toBe('apply-guid-1')
        expect(fd.get('file_type_jds.xlsx')).toBe('jds-type-dyn-1')
        expect(fd.get('Files[]')).toBeTruthy()
        return new Response('True|1', { status: 200 })
      }

      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      const call = params.Call ?? ''
      recordedCalls.push({ url, call, params })

      if (call === 'GetGUID') return Response.json({ NEWGUID: 'apply-guid-1' })
      if (call === 'IPGetBasicData') {
        return Response.json({
          CaseType: [{ id: 'case-type-patent-dyn', code: 'P', text_zh_cn: '专利' }],
          ApplyType: [{ id: 'apply-type-inv-dyn', text_zh_cn: '发明', case_type_id: 'case-type-patent-dyn' }],
          CtrlProc: [],
        })
      }
      if (call === 'LoadCustomer') return Response.json({ customer: [{ id: 'cust-geely-1', name: '浙江吉利控股集团' }] })
      if (call === 'Initalization') {
        return Response.json({
          CtrlProc: [
            { id: 'proc-search-dyn', text_zh_cn: '案前检索', case_type_id: 'case-type-patent-dyn' },
          ],
        })
      }
      if (call === 'LoadBusinessType') return Response.json({ businesstype: [{ id: 'buss-cp-dyn', code: 'CP', name: '普通新申请' }] })
      if (call === 'GetUserInfo') return Response.json({ UserList: [{ id: 'agent-1', name: '晏波', dept_id: 'dept-1' }] })
      if (call === 'LoadFileTypeByCaseType') return Response.json({ FileType: [{ id: 'jds-type-dyn-1', name: '技术交底书' }] })
      if (call === 'SearchContact') {
        return Response.json({
          TableRows: [
            { contact_id: 'c-eng-1', contact_name: '张三', mobile: '13800138000' },
            { contact_id: 'c-tech-1', contact_name: '李四', mobile: '' },
          ],
        })
      }
      if (call === 'SearchInevntor') return Response.json({ TableRows: [{ inventor_id: 'inv-1', inventor_name_cn: '王五' }] })
      if (call === 'Selectapplicant') return Response.json({ TableRows: [{ applicant_id: 'app-1', applicant_name_cn: '浙江吉利控股集团有限公司' }] })
      if (call === 'InitNewApplyCase') return Response.json({ NEWGUID: 'apply-case-1', GUIDTWO: 'case-1', dept_id: 'dept-0' })
      if (call === 'GetUserDeptInfo') return Response.json({ DeptInfo: { dept_id: 'dept-agent-1' } })

      return Response.json({ ClientInfo: { IsLogin: true, Result: true, Status: true } })
    })

    const payloadNoApplyId = { ...samplePayload(), applyTypeId: '' }
    const res = await runGeelyEasyProposalPageWorld(payloadNoApplyId, {
      name: 'jds.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      base64: Buffer.from('hello').toString('base64'),
    })

    expect(res.ok).toBe(true)
    expect(res.receipt?.status).toBe('created')
    expect(res.receipt?.steps.every(s => s.ok)).toBe(true)
    expect(timeoutSpy.mock.calls.filter(([, ms]) => typeof ms === 'number' && ms < 10_000)).toHaveLength(0)

    const saveCaseCall = recordedCalls.find(c => c.call === 'SaveApplyCase')
    expect(saveCaseCall?.params?.agency_fee_rule).toBe('AX')
    expect(saveCaseCall?.params?.is_new).toBe('1')
    expect(saveCaseCall?.params?.case_id).toBe('case-1')
    expect(saveCaseCall?.params?.Element).toContain('&lt;customer_volume&gt;JL264960&lt;/customer_volume&gt;')
    expect(saveCaseCall?.params?.Element).toContain('&lt;is_request_das&gt;true&lt;/is_request_das&gt;')
    expect(saveCaseCall?.params?.Element).toContain('&lt;charge_dept_id&gt;dept-agent-1&lt;/charge_dept_id&gt;')
    expect(saveCaseCall?.params?.Element).toContain('&lt;apply_type_id&gt;apply-type-inv-dyn&lt;/apply_type_id&gt;')
    expect(saveCaseCall?.params?.Element).toContain('&lt;ctrl_proc_id&gt;proc-search-dyn&lt;/ctrl_proc_id&gt;')

    const saveInfoCalls = recordedCalls.filter(c => c.call === 'SaveApplyInfo')
    expect(saveInfoCalls).toHaveLength(2)
    expect(saveInfoCalls[0].params?.isNew).toBe('true')
    expect(saveInfoCalls[0].params?.case_type_id).toBe('case-type-patent-dyn')
    expect(recordedCalls.some(c => c.call === 'MUpload')).toBe(true)
  })

  it('creates missing contact and inventor on Customer.ashx using dynamically resolved ContactInit types', async () => {
    const calls: Array<{ call: string; params: Record<string, string> }> = []
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      const call = params.Call ?? ''
      calls.push({ call, params })

      if (call === 'GetGUID') return Response.json({ NEWGUID: 'apply-guid-2' })
      if (call === 'IPGetBasicData') {
        return Response.json({
          CaseType: [{ id: 'case-type-p-2', code: 'P', text_zh_cn: '专利' }],
          ApplyType: [{ id: 'apply-type-inv-2', text_zh_cn: '发明', case_type_id: 'case-type-p-2' }],
        })
      }
      if (call === 'LoadCustomer') return Response.json({ customer: [{ id: 'cust-1', name: '浙江吉利控股集团' }] })
      if (call === 'Initalization') {
        return Response.json({ CtrlProc: [{ id: 'proc-search-2', text_zh_cn: '案前检索', case_type_id: 'case-type-p-2' }] })
      }
      if (call === 'LoadBusinessType') return Response.json({ businesstype: [{ id: 'buss-cp-2', code: 'CP', name: '普通新申请' }] })
      if (call === 'GetUserInfo') return Response.json({ UserList: [] })
      if (call === 'ContactInit') {
        return Response.json({
          contacttype: [
            { value: 'ct-ipr-dyn', text_zh_cn: 'IPR经办人' },
            { value: 'ct-tech-dyn', text_zh_cn: '技术联系人' },
          ],
        })
      }
      if (call === 'SearchContact') return Response.json({ TableRows: [] })
      if (call === 'SaveContactInfo') return Response.json({ ClientInfo: { Result: true }, contact_id: `new-c-${params.contact_name}` })
      if (call === 'SearchInevntor') return Response.json({ TableRows: [] })
      if (call === 'InsertInventor') return Response.json({ ClientInfo: { Result: true } })
      if (call === 'Selectapplicant') return Response.json({ TableRows: [{ applicant_id: 'app-1', applicant_name_cn: '浙江吉利控股集团有限公司' }] })
      if (call === 'InitNewApplyCase') return Response.json({ NEWGUID: 'apply-case-2', GUIDTWO: 'case-2', dept_id: 'dept-1' })

      return Response.json({ ClientInfo: { IsLogin: true, Result: true, Status: true } })
    })

    const res = await runGeelyEasyProposalPageWorld(samplePayload(), null)
    expect(res.ok).toBe(true)
    const saveContacts = calls.filter(c => c.call === 'SaveContactInfo')
    expect(saveContacts).toHaveLength(2)
    expect(saveContacts[0].params.contact_type).toBe('ct-ipr-dyn')
    expect(saveContacts[1].params.contact_type).toBe('ct-tech-dyn')
    expect(calls.filter(c => c.call === 'AddContact')).toHaveLength(2)
    expect(calls.some(c => c.call === 'InsertInventor')).toBe(true)
    const insert = calls.find(c => c.call === 'InsertInventor')!
    expect(insert.params).toMatchObject({ inventor_name: '王五', apply_id: 'apply-guid-2', customer_id: 'cust-1', first_country_id: 'CN' })
    expect(calls.some(c => c.call === 'AddInventor')).toBe(false)
  })

  it('reconciles interrupted writes and completes the rest of the proposal without replaying creates or uploads', async () => {
    const calls: string[] = []
    const states: Record<string, boolean> = {}
    let finalSaveAttempts = 0
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const params = new URLSearchParams(typeof init?.body === 'string' ? init.body : '')
      const call = params.get('Call') || (urlText(input).includes('MUpload') ? 'MUpload' : '')
      calls.push(call)
      if (call === 'SaveApplyInfo' && params.get('isNew') === 'true') {
        states.proposal = true
        return new Response('gateway reset', { status: 502 })
      }
      if (call === 'SaveApplyInfo' && ++finalSaveAttempts === 1) {
        return new Response('gateway reset', { status: 502 })
      }
      if (call === 'GetPatentData') {
        return Response.json({
          a_apply_info: states.proposal ? [{ apply_id: 'apply-recovery', apply_name: samplePayload().patentName }] : [],
        })
      }
      if (call === 'SearchInevntor') {
        return Response.json({
          TableRows: states.inventor ? [{ inventor_id: 'inv-1', inventor_name_cn: '王五' }] : [],
        })
      }
      if (call === 'InsertInventor') {
        states.binding = true
        return Response.json({ ClientInfo: { Result: false } })
      }
      if (call === 'GetCaseInventor') {
        return Response.json({ TableRows: states.binding ? [{ inventor_id: 'inv-1', inventor_name_cn: '王五' }] : [] })
      }
      if (call === 'InitNewApplyCase') return Response.json({ NEWGUID: 'apply-case-recovery', GUIDTWO: 'case-recovery' })
      if (call === 'SaveApplyCase') {
        states.subcase = true
        return new Response('gateway reset', { status: 502 })
      }
      if (call === 'GetCaseList') {
        return Response.json({
          TableRows: states.subcase
            ? [{ apply_case_id: 'apply-case-recovery', case_volume: 'PA26000001CN', customer_volume: 'JL264960' }]
            : [],
        })
      }
      if (call === 'MUpload') {
        states.attachment = true
        throw new TypeError('connection reset')
      }
      if (call === 'GetFileList') {
        return Response.json({ TableRows: states.attachment ? [{ file_name: 'jds.xlsx' }] : [] })
      }
      return Response.json({ ClientInfo: { Result: true } })
    })

    const sample = samplePayload()
    const item = { ...sample, engineer: { ...sample.engineer, name: '' }, technical: { ...sample.technical, name: '' }, applicantName: '' }
    const reply = await runGeelyEasyProposalPageWorld(
      item,
      { name: 'jds.xlsx', mimeType: 'application/octet-stream', base64: 'aGVsbG8=' },
      {
        applyId: 'apply-recovery',
        patentCaseTypeId: 'type',
        customerId: 'customer',
        businessTypeId: 'business',
        resolvedApplyTypeId: 'apply-type',
        ctrlProcId: 'proc',
        jdsFileTypeId: 'file-type',
        agentId: '',
        agentDeptId: '',
      }
    )

    expect(reply).toMatchObject({
      ok: true,
      receipt: { status: 'created', applyId: 'apply-recovery', caseVolume: 'PA26000001CN' },
    })
    expect(calls.filter(call => call === 'SaveApplyInfo')).toHaveLength(3)
    expect(finalSaveAttempts).toBe(2)
    for (const call of ['InsertInventor', 'InitNewApplyCase', 'SaveApplyCase', 'MUpload']) {
      expect(calls.filter(entry => entry === call)).toHaveLength(1)
    }
  })

  const inventorPreflight = {
    applyId: 'apply-recovery',
    patentCaseTypeId: 'type',
    customerId: 'customer',
    businessTypeId: 'business',
    resolvedApplyTypeId: 'apply-type',
    ctrlProcId: 'proc',
    jdsFileTypeId: '',
    agentId: '',
    agentDeptId: '',
  }

  it('does not resend InsertInventor after a transient failure and absent readback', async () => {
    vi.useFakeTimers()
    try {
      let inserts = 0
      globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const call = new URLSearchParams(typeof init?.body === 'string' ? init.body : '').get('Call') || ''
        if (call === 'SearchInevntor') return Response.json({ TableRows: [] })
        if (call === 'InsertInventor') {
          inserts += 1
          return Response.json({ ClientInfo: { Result: false, Message: '系统繁忙，请求失败，请稍后重试！' } })
        }
        if (call === 'GetCaseInventor') {
          return Response.json({ TableRows: [] })
        }
        return Response.json({ ClientInfo: { Result: true } })
      })
      const sample = samplePayload()
      const item = { ...sample, engineer: { ...sample.engineer, name: '' }, technical: { ...sample.technical, name: '' }, applicantName: '' }
      const pending = runGeelyEasyProposalPageWorld(item, null, inventorPreflight)
      await vi.runAllTimersAsync()
      const reply = await pending
      expect(inserts).toBe(1)
      expect(reply).toMatchObject({ ok: false, receipt: { status: 'pending_verification', failedStep: '绑定发明人' } })
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([{}, { ClientInfo: { Status: true } }])('keeps the proposal pending without an explicit InsertInventor business success (%j)', async response => {
    vi.useFakeTimers()
    try {
      const calls: string[] = []
      globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const call = new URLSearchParams(typeof init?.body === 'string' ? init.body : '').get('Call') || ''
        calls.push(call)
        if (call === 'SearchInevntor' || call === 'GetCaseInventor') return Response.json({ TableRows: [] })
        if (call === 'InsertInventor') return Response.json(response)
        return Response.json({ ClientInfo: { Result: true } })
      })
      const sample = samplePayload()
      const item = { ...sample, engineer: { ...sample.engineer, name: '' }, technical: { ...sample.technical, name: '' }, applicantName: '' }
      const pending = runGeelyEasyProposalPageWorld(item, null, inventorPreflight)
      await vi.runAllTimersAsync()
      const reply = await pending
      expect(calls.filter(c => c === 'InsertInventor')).toHaveLength(1)
      expect(reply).toMatchObject({ ok: false, receipt: { status: 'pending_verification', failedStep: '绑定发明人' } })
    } finally {
      vi.useRealTimers()
    }
  })

  it('fails immediately when EASY session is expired or returns Result=false', async () => {
    const calls: string[] = []
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      const call = params.Call ?? ''
      calls.push(call)
      if (call === 'GetGUID') {
        return Response.json({ ClientInfo: { IsLogin: false } })
      }
      return Response.json({})
    })

    const expired = await runGeelyEasyProposalPageWorld(samplePayload(), null)
    expect(expired.ok).toBe(false)
    expect(expired.receipt?.status).toBe('failed')
    expect(expired.receipt?.error).toContain('登录态已失效')
    expect(calls).not.toContain('SaveApplyInfo')

    calls.length = 0
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      const call = params.Call ?? ''
      calls.push(call)
      if (call === 'GetGUID') return Response.json({ NEWGUID: 'apply-guid-3' })
      if (call === 'IPGetBasicData') {
        return Response.json({
          CaseType: [{ id: 'case-type-p-3', code: 'P', text_zh_cn: '专利' }],
          ApplyType: [{ id: 'apply-type-inv-3', text_zh_cn: '发明', case_type_id: 'case-type-p-3' }],
        })
      }
      if (call === 'LoadCustomer') return Response.json({ customer: [{ id: 'cust-1', name: '浙江吉利控股集团' }] })
      if (call === 'Initalization') return Response.json({ CtrlProc: [{ id: 'proc-3', text_zh_cn: '案前检索' }] })
      if (call === 'LoadBusinessType') return Response.json({ businesstype: [{ id: 'buss-3', code: 'CP' }] })
      if (call === 'GetUserInfo') return Response.json({ UserList: [] })
      if (call === 'SaveApplyInfo') return Response.json({ ClientInfo: { IsLogin: true, Result: false, Message: '主表校验失败' } })
      return Response.json({})
    })

    const failedSave = await runGeelyEasyProposalPageWorld(samplePayload(), null)
    expect(failedSave.ok).toBe(false)
    expect(failedSave.receipt?.status).toBe('pending_verification')
    expect(failedSave.receipt?.error).toContain('主表校验失败')
    expect(calls).not.toContain('SearchContact')
  })
})

describe('runGeelyExmailPageWorld pure-HTTP CGI execution', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
    window.history.replaceState({}, '', 'https://example.test/forms?stage=1')
    vi.restoreAllMocks()
  })

  it('fetches JL267361 via mail_list & readmail CGI with zero setTimeout calls and cleans HTML newlines', async () => {
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    window.history.replaceState({}, '', '/cgi-bin/frame_html?sid=test-sid-123')

    const mailListHtml = `
      <table>
        <tr><td><input type="checkbox" name="mailid" value=""></td><td>全选</td></tr>
        <tr>
          <td><input type="checkbox" name="mailid" value="ZC0009-GficlbOx" fa="geelyip@geely.com"></td>
          <td class="gt"><u>JL267361_代理机构确认收到委托</u></td>
        </tr>
      </table>
    `
    const readMailHtml = `
      <div id="subject">JL267361_代理机构确认收到委托</div>
      <div id="mailContentContainer">
        <p>案卷编号： JL267361</p>
        <p>专利名称： 21寸轮毂</p>
        <p>专利类型：\n<span>外观设计</span></p>
        <p>发&nbsp;明&nbsp;\n人： 王现强,郑晓楠,阮喆一,万艳娟,王少忠</p>
        <p>技术联系人： 徐要刚(Yaogang.Xu@geely.com,在职)</p>
        <p>专利工程师： 刘帅(18946771108,Shuai.Liu10@geely.com,在职)</p>
      </div>
    `

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = urlText(input)
      if (url.includes('/cgi-bin/mail_list')) {
        expect(url).toContain('sid=test-sid-123')
        expect(url).toContain('subject=JL267361')
        return new Response(mailListHtml, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
      }
      if (url.includes('/cgi-bin/readmail')) {
        expect(url).toContain('mailid=ZC0009-GficlbOx')
        return new Response(readMailHtml, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
      }
      return new Response('', { status: 404 })
    })

    const res = await runGeelyExmailPageWorld(['JL267361'], '代理机构确认收到委托', '')
    expect(timeoutSpy.mock.calls.filter(([, ms]) => typeof ms === 'number' && ms < 10_000)).toHaveLength(0)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.results).toHaveLength(1)
    expect(res.results[0].ok).toBe(true)
    expect(res.results[0].subject).toBe('JL267361_代理机构确认收到委托')
    expect(res.results[0].bodyText).toContain('专利类型： 外观设计')
    expect(res.results[0].bodyText).toContain('发 明 人： 王现强,郑晓楠,阮喆一,万艳娟,王少忠')
  })

  it.each([true, false])('reads only the latest exact filing mail across pages (readable %s)', async readable => {
    window.history.replaceState({}, '', '/cgi-bin/frame_html?sid=test-sid-filing')
    const readIds: string[] = []
    const row = (id: string, when: number, suffix: string) =>
      `<tr><td><input name="mailid" value="${id}" fa="geelyip@geely.com" totime="${when}"></td><td class="gt"><u>JL267361_${suffix}</u></td></tr>`
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(urlText(input), location.origin)
      const headers = { 'Content-Type': 'text/html; charset=utf-8' }
      if (url.pathname.endsWith('mail_list')) {
        const page = url.searchParams.get('page')
        return new Response(page === '0'
          ? `<div>1/2 页</div><table>${row('wrong-subject', 3000, '确认收到委托')}${row('old', 1000, '代理机构递交')}</table>`
          : `<div>2/2 页</div><table>${row('latest', 2000, '代理机构递交')}</table>`, { headers })
      }
      readIds.push(url.searchParams.get('mailid') ?? '')
      return readable ? new Response('<div id="subject">JL267361_代理机构递交</div><div id="mailContentContainer">申请人：甲公司</div>', { headers })
        : new Response('', { status: 404 })
    })
    const res = await runGeelyExmailPageWorld(['JL267361'], '代理机构递交', 'geelyip@geely.com')
    expect(readIds).toEqual(['latest'])
    expect(res).toMatchObject({ ok: true, results: [readable ? { ok: true, mailId: 'latest', sentAt: 2000 } : { ok: false }] })
  })

  it('falls back to Tier 2 when keyword is missing from subject', async () => {
    window.history.replaceState({}, '', '/cgi-bin/frame_html?sid=test-sid-456')

    const mailListHtml = `
      <table>
        <tr>
          <td><input type="checkbox" name="mailid" value="MAIL-ALT-1" fa="geelyip@geely.com"></td>
          <td class="gt"><u>JL267361 委案通知</u></td>
        </tr>
      </table>
    `
    const readMailHtml = `
      <div id="subject">JL267361 委案通知</div>
      <div id="mailContentContainer"><p>专利名称： 测试轮毂</p></div>
    `

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = urlText(input)
      if (url.includes('/cgi-bin/mail_list')) {
        return new Response(mailListHtml, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
      }
      return new Response(readMailHtml, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    })

    const res = await runGeelyExmailPageWorld(['JL267361'], '代理机构确认收到委托', '')
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.results[0].ok).toBe(true)
    expect(res.results[0].subject).toBe('JL267361 委案通知')
  })

  it('auto-scans only domestic JLxxxxxx entrustments and filters out Fw: and foreign suffixes', async () => {
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    window.history.replaceState({}, '', '/cgi-bin/frame_html?sid=scan-sid-1')

    const mailListHtml = `
      <table>
        <tr><td><input type="checkbox" name="mailid" value="M1" fa="geelyip@geely.com"></td><td class="gt"><u>JL267361_代理机构确认收到委托</u></td></tr>
        <tr><td><input type="checkbox" name="mailid" value="M2" fa="geelyip@geely.com"></td><td class="gt"><u>Fw: JL267360_代理机构确认收到委托</u></td></tr>
        <tr><td><input type="checkbox" name="mailid" value="M3" fa="geelyip@geely.com"></td><td class="gt"><u>JL264677P1US_代理机构确认收到委托</u></td></tr>
        <tr><td><input type="checkbox" name="mailid" value="M4" fa="geelyip@geely.com"></td><td class="gt"><u>JL254421HSMX_代理机构确认收到委托</u></td></tr>
      </table>
    `
    const readMailHtml = `
      <div id="subject">JL267361_代理机构确认收到委托</div>
      <div id="mailContentContainer"><p>案卷编号： JL267361</p><p>专利名称： 21寸轮毂</p><p>专利类型： 外观设计</p></div>
    `

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = urlText(input)
      if (url.includes('/cgi-bin/mail_list')) {
        if (url.includes('page=0')) {
          return new Response(mailListHtml, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
        }
        return new Response('<table></table>', { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
      }
      return new Response(readMailHtml, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    })

    const res = await runGeelyExmailAutoScanPageWorld('代理机构确认收到委托', 'geelyip@geely.com', 4)
    expect(timeoutSpy.mock.calls.filter(([, ms]) => typeof ms === 'number' && ms < 10_000)).toHaveLength(0)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.scannedEmails).toBe(4)
    expect(res.skippedForeign).toBe(2)
    expect(res.results).toHaveLength(1)
    expect(res.results[0].caseNumber).toBe('JL267361')
  })

  it('filters Exmail auto-scan results by totime date range and stops when older than dateStart', async () => {
    window.history.replaceState({}, '', '/cgi-bin/frame_html?sid=scan-sid-date')

    const inRangeTime = new Date('2026-12-09T10:30:00').getTime()
    const tooNewTime = new Date('2026-12-10T09:00:00').getTime()
    const tooOldTime = new Date('2026-12-08T18:00:00').getTime()

    const page0Html = `
      <table>
        <tr><td><input type="checkbox" name="mailid" value="M_NEW" fa="geelyip@geely.com" totime="${tooNewTime}"></td><td class="gt"><u>JL267399_代理机构确认收到委托</u></td></tr>
        <tr><td><input type="checkbox" name="mailid" value="M_OK" fa="geelyip@geely.com" totime="${inRangeTime}"></td><td class="gt"><u>JL267361_代理机构确认收到委托</u></td></tr>
        <tr><td><input type="checkbox" name="mailid" value="M_OLD" fa="geelyip@geely.com" totime="${tooOldTime}"></td><td class="gt"><u>JL267300_代理机构确认收到委托</u></td></tr>
      </table>
    `
    const readMailHtml = `
      <div id="subject">JL267361_代理机构确认收到委托</div>
      <div id="mailContentContainer"><p>案卷编号： JL267361</p><p>专利名称： 21寸轮毂</p><p>专利类型： 外观设计</p></div>
    `

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = urlText(input)
      if (url.includes('/cgi-bin/mail_list')) {
        if (url.includes('page=0')) {
          return new Response(page0Html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
        }
        return new Response('<table></table>', { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
      }
      return new Response(readMailHtml, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    })

    const res = await runGeelyExmailAutoScanPageWorld('代理机构确认收到委托', 'geelyip@geely.com', 4, '2026-12-09', '2026-12-09')
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.results).toHaveLength(1)
    expect(res.results[0].caseNumber).toBe('JL267361')
  })

  it('supports chunked list batching and body reading for incremental progress', async () => {
    window.history.replaceState({}, '', '/cgi-bin/frame_html?sid=chunk-sid-1')

    const page0Html = `
      <table>
        <tr><td><input type="checkbox" name="mailid" value="M1" fa="geelyip@geely.com"></td><td class="gt"><u>JL267361_代理机构确认收到委托</u></td></tr>
        <tr><td><input type="checkbox" name="mailid" value="M2" fa="geelyip@geely.com"></td><td class="gt"><u>JL264677P1US_代理机构确认收到委托</u></td></tr>
      </table>
    `
    const readMailHtml = `
      <div id="subject">JL267361_代理机构确认收到委托</div>
      <div id="mailContentContainer"><p>案卷编号： JL267361</p><p>专利名称： 21寸轮毂</p><p>专利类型： 外观设计</p></div>
    `

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = urlText(input)
      if (url.includes('/cgi-bin/mail_list')) {
        if (url.includes('page=0')) {
          return new Response(page0Html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
        }
        return new Response('<table></table>', { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
      }
      return new Response(readMailHtml, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    })

    const listRes = await runGeelyExmailListBatchPageWorld('代理机构确认收到委托', 'geelyip@geely.com', 0, 2)
    expect(listRes.ok).toBe(true)
    if (!listRes.ok) return
    expect(listRes.candidates).toEqual([
      { caseNumber: 'JL267361', mailid: 'M1', subject: 'JL267361_代理机构确认收到委托' },
    ])
    expect(listRes.skippedForeign).toBe(1)
    expect(listRes.hasMore).toBe(false)

    const bodyRes = await runGeelyExmailReadBodiesPageWorld(listRes.candidates)
    expect(bodyRes.ok).toBe(true)
    if (!bodyRes.ok) return
    expect(bodyRes.results).toHaveLength(1)
    expect(bodyRes.results[0].caseNumber).toBe('JL267361')
    expect(bodyRes.results[0].bodyText).toContain('21寸轮毂')
  })

  it('reports an HTTP error when a scan candidate body cannot be read', async () => {
    window.history.replaceState({}, '', '/cgi-bin/frame_html?sid=body-sid')
    globalThis.fetch = vi.fn(async () => new Response('unavailable', { status: 404 }))
    const reply = await runGeelyExmailReadBodiesPageWorld([{ caseNumber: 'JL267361', mailid: 'M1', subject: 'JL267361_委托' }])
    expect(reply.ok).toBe(false)
    if (!reply.ok) expect(reply.error).toContain('404')
  })

  it('surfaces a login-expired error when Exmail returns session_timeout redirect HTML', async () => {
    window.history.replaceState({}, '', '/cgi-bin/frame_html?sid=expired-sid')
    const timeoutHtml =
      '<script>top.location.replace("https://exmail.qq.com/cgi-bin/loginpage?t=dm_loginpage&dmtype=bizmail&s=session_timeout");</script>'
    globalThis.fetch = vi.fn(async () => new Response(timeoutHtml, { status: 200, headers: { 'Content-Type': 'text/html; charset=gb18030' } }))

    const res = await runGeelyExmailListBatchPageWorld('代理机构确认收到委托', 'geelyip@geely.com', 0, 2)
    expect(res.ok).toBe(false)
    if (res.ok) return
    expect(res.error).toContain('登录态已过期')
  })

  it('uses Exmail server daterange parameter and parses real totalPages without truncation', async () => {
    window.history.replaceState({}, '', '/cgi-bin/frame_html?sid=dr-sid')
    const page0Html = `
      <div>1/7 页</div>
      <table>
        <tr><td><input type="checkbox" name="mailid" value="M1" fa="geelyip@geely.com" totime="${Date.now()}"></td><td class="gt"><u>JL267361_代理机构确认收到委托</u></td></tr>
      </table>
    `
    const capturedUrls: string[] = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      capturedUrls.push(urlText(input))
      return new Response(page0Html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    })

    const todayStr = new Date().toISOString().slice(0, 10)
    const listRes = await runGeelyExmailListBatchPageWorld('代理机构确认收到委托', 'geelyip@geely.com', 0, 2, todayStr, todayStr)
    expect(listRes.ok).toBe(true)
    if (!listRes.ok) return
    expect(capturedUrls.some(u => u.includes('&daterange=2') || u.includes('&daterange=1'))).toBe(true)
    expect(listRes.totalPages).toBe(7)
    expect(listRes.hasMore).toBe(true)
  })

  it('fails a list batch closed when any page in the batch fails', async () => {
    window.history.replaceState({}, '', '/cgi-bin/frame_html?sid=mixed-sid')
    const pageHtml = '<div>1/3 页</div><table><tr><td><input name="mailid" value="M1" fa="geelyip@geely.com"></td><td class="gt"><u>JL267361_代理机构确认收到委托</u></td></tr></table>'
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) =>
      urlText(input).includes('page=1')
        ? new Response('unavailable', { status: 404 })
        : new Response(pageHtml, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }),
    )

    const reply = await runGeelyExmailListBatchPageWorld('代理机构确认收到委托', 'geelyip@geely.com', 0, 3)
    expect(reply.ok).toBe(false)
    if (!reply.ok) expect(reply.error).toContain('HTTP 404')
  })

  it('fails an auto-scan batch closed when a later page fails', async () => {
    window.history.replaceState({}, '', '/cgi-bin/frame_html?sid=mixed-scan-sid')
    const pageHtml = '<table><tr><td><input name="mailid" value="M1" fa="geelyip@geely.com"></td><td class="gt"><u>JL267361_代理机构确认收到委托</u></td></tr></table>'
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) =>
      urlText(input).includes('page=1')
        ? new Response('unavailable', { status: 503 })
        : new Response(pageHtml, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }),
    )

    const reply = await runGeelyExmailAutoScanPageWorld('代理机构确认收到委托', 'geelyip@geely.com', 2)
    expect(reply.ok).toBe(false)
    if (!reply.ok) expect(reply.error).toContain('503')
  })

  it('does not infer the end of pagination when total pages are absent and no empty page was observed', async () => {
    window.history.replaceState({}, '', '/cgi-bin/frame_html?sid=unknown-pages-sid')
    const nonEmptyPage = '<table><tr><td><input name="mailid" value="M1" fa="geelyip@geely.com"></td><td class="gt"><u>JL267361_代理机构确认收到委托</u></td></tr></table>'
    globalThis.fetch = vi.fn(async () => new Response(nonEmptyPage, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }))

    const reply = await runGeelyExmailListBatchPageWorld('代理机构确认收到委托', 'geelyip@geely.com', 0, 1)
    expect(reply.ok).toBe(false)
    if (!reply.ok) expect(reply.error).toContain('未提供总页数')
  })
})

describe('Geely Stage A preflight & Stage B resilience', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
  })

  it('resolves live EASY IPGetBasicData field names (case_type/case_type_id/apply_type/ctrl_proc) and retries transient 502 on read-only calls', async () => {
    let basicAttempts = 0
    let duplicateAttempts = 0
    let duplicateParams: Record<string, string> | undefined
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      const call = params.Call ?? ''
      if (call === 'GetGUID') return Response.json({ NEWGUID: 'apply-live-1' })
      if (call === 'IPGetBasicData') {
        basicAttempts += 1
        if (basicAttempts === 1) return new Response('Bad Gateway', { status: 502 })
        return Response.json({
          CaseType: [{ case_type: '专利', case_type_id: '31D1A147-2931-43B5-94AE-B72B1525BA8A', case_type_code: 'P' }],
          ApplyType: [{ apply_type: '外观设计', apply_type_id: '11774E41-C916-4DEA-8CC9-B8DE31BEA41A', case_type_id: '31D1A147-2931-43B5-94AE-B72B1525BA8A' }],
          CtrlProc: [{ ctrl_proc: '新申请', ctrl_proc_id: '6DD56B2B-1E1A-4E8B-9AC0-760CD305506A', case_type_id: '31D1A147-2931-43B5-94AE-B72B1525BA8A' }],
        })
      }
      if (call === 'GetUserInfo') return Response.json({ UserList: [{ id: 'agent-luo', name: '罗炜墙', dept_id: 'dept-luo' }] })
      if (call === 'LoadCustomer') return Response.json({ customer: [{ id: 'cust-geely', name: '浙江吉利控股集团' }] })
      if (call === 'Initalization') return Response.json({ CtrlProc: [], ApplyType: [] })
      if (call === 'LoadBusinessType') return Response.json({ businesstype: [{ id: 'buss-cp', code: 'CP', name: '普通新申请' }] })
      if (call === 'LoadFileTypeByCaseType') return Response.json({ FileType: [{ id: 'jds-id', name: '技术交底书' }] })
      if (call === 'ApplyDraftList' || call === 'GetProcessByTypeAP' || call === 'GetProcessByType_AP') {
        return Response.json({
          TableRows: null,
          TableRowsCount: '0',
          ClientInfo: { IsLogin: true, Status: true, Result: false, Message: null },
        })
      }
      if (call === 'GetSearchFiles') {
        duplicateAttempts += 1
        if (duplicateAttempts === 1) return Response.json({
          ClientInfo: { IsLogin: true, Status: false, Result: false, Message: '系统繁忙，请求失败，请稍后重试！' },
        })
        duplicateParams = params
        return Response.json({
          TableRows: null,
          TableRowsCount: '0',
          ClientInfo: { IsLogin: true, Status: true, Result: true, Message: null },
        })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Result: true } })
    })

    const payload: GeelyProposalSubmitPayload = {
      ...samplePayload('JL267405'),
      patentType: '外观设计',
      applyTypeId: '',
      resolvedAgent: '罗炜墙',
      procMode: { allocate: false, procName: '不分配' },
    }
    const pre = await runGeelyEasyPreflightPageWorld(
      payload,
      true,
      buildGeelyEasyDuplicateSearchParams(payload.caseNumber)
    )
    expect(basicAttempts).toBe(2)
    expect(duplicateAttempts).toBe(2)
    expect(duplicateParams).toMatchObject({
      Call: 'GetSearchFiles',
      case_type: '31D1A147-2931-43B5-94AE-B72B1525BA8A',
      case_volume_customer: 'JL267405',
      pageIndex: '1',
      pageSize: '10',
      fileclass: 'general',
      IsFirst: 'false',
      is_pat: '0',
      log_pagename: 'FileSearch.aspx',
    })
    expect(Object.keys(duplicateParams ?? {})).toHaveLength(118)
    expect(duplicateParams?.colsel).toContain('case_volume_customer;')
    expect(duplicateParams?._t).toMatch(/^\d+$/)
    expect(pre).toEqual({
      ok: true,
      alreadyExists: false,
      context: {
        applyId: 'apply-live-1',
        patentCaseTypeId: '31D1A147-2931-43B5-94AE-B72B1525BA8A',
        customerId: 'cust-geely',
        businessTypeId: 'buss-cp',
        resolvedApplyTypeId: '11774E41-C916-4DEA-8CC9-B8DE31BEA41A',
        ctrlProcId: '6DD56B2B-1E1A-4E8B-9AC0-760CD305506A',
        jdsFileTypeId: 'jds-id',
        agentId: 'agent-luo',
        agentDeptId: 'dept-luo',
      },
    })
  })

  it.each(['existing', 'empty', 'invalid'])('checks the %s case-list reply when the file lookup omits its count', async outcome => {
    const calls: string[] = []
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      calls.push(params.Call)
      if (params.Call === 'GetGUID') return Response.json({ NEWGUID: 'apply-preflight' })
      if (params.Call === 'IPGetBasicData') return Response.json({
        CaseType: [{ case_type_code: 'P', case_type_id: 'patent-live' }],
        CtrlProc: [{ ctrl_proc: '案前检索', ctrl_proc_id: 'proc-live' }],
      })
      if (params.Call === 'LoadCustomer') return Response.json({ customer: [{ id: 'cust-geely', name: '浙江吉利控股集团' }] })
      if (params.Call === 'LoadBusinessType') return Response.json({ businesstype: [{ id: 'buss-cp', code: 'CP' }] })
      if (params.Call === 'ApplyDraftList' || params.Call === 'GetProcessByTypeAP' || params.Call === 'GetProcessByType_AP') {
        return Response.json({
          TableRows: null,
          TableRowsCount: '0',
          ClientInfo: { IsLogin: true, Status: true, Result: false, Message: null },
        })
      }
      if (params.Call === 'GetSearchFiles') return Response.json({ ClientInfo: { IsLogin: true } })
      if (params.Call === 'ICSearchList') {
        expect(params.Element).toContain('&lt;case_type&gt;patent-live&lt;/case_type&gt;')
        if (outcome === 'existing') return Response.json({
          TableRowsCount: '1', TableRows: [{ case_volume_customer: 'JL267405' }], ClientInfo: { IsLogin: true, Status: true, Result: true },
        })
        return Response.json({
          TableRowsCount: '0', TableRows: null,
          ClientInfo: { IsLogin: true, Status: outcome === 'empty', Result: false, Message: outcome === 'empty' ? null : '回执异常' },
        })
      }
      return Response.json({})
    })
    const result = await runGeelyEasyPreflightPageWorld(
      samplePayload('JL267405'), false, buildGeelyEasyDuplicateSearchParams('JL267405'), undefined,
      { Call: 'ICSearchList', Element: '&lt;case_type&gt;static&lt;/case_type&gt;' },
    )
    expect(calls).toContain('ICSearchList')
    expect(calls).not.toContain('SaveApplyInfo')
    if (outcome === 'existing') expect(result).toMatchObject({ ok: true, alreadyExists: true, existingCount: 1 })
    if (outcome === 'empty') expect(result).toMatchObject({ ok: true, alreadyExists: false })
    if (outcome === 'invalid') expect(result).toMatchObject({ ok: false, failedStep: '建案前客户文号查重' })
  })

  it('detects HTML login redirect as session expired and does not retry mutating SaveApplyInfo on 502', async () => {
    globalThis.fetch = vi.fn(async () => new Response('<html><body>Login</body></html>', { status: 200 }))
    const expired = await runGeelyEasyPreflightPageWorld(
      samplePayload('JL267405'),
      false,
      buildGeelyEasyDuplicateSearchParams('JL267405')
    )
    expect(expired).toEqual({ ok: false, error: 'EASY 登录态已失效，请重新登录后重试。' })

    let saveAttempts = 0
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'SaveApplyInfo') {
        saveAttempts += 1
        return new Response('Bad Gateway', { status: 502 })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Result: true } })
    })

    const writeRes = await runGeelyEasyProposalPageWorld(samplePayload('JL267405'), null, {
      applyId: 'apply-live-1',
      patentCaseTypeId: 'p-1',
      customerId: 'c-1',
      businessTypeId: 'b-1',
      resolvedApplyTypeId: 'at-1',
      ctrlProcId: 'cp-1',
      jdsFileTypeId: '',
      agentId: 'ag-1',
      agentDeptId: 'd-1',
    })
    expect(saveAttempts).toBe(1)
    expect(writeRes.ok).toBe(false)
    expect(writeRes.receipt?.status).toBe('pending_verification')
    expect(writeRes.receipt?.failedStep).toBe('创建提案主表')
  })

  it('listWalHistory filters by easyOrigin and operatorId, excludes not-sent, and sorts descending', async () => {
    const ledger = new Map<string, { payload: unknown; revision: number }>()
    ledger.set(
      JSON.stringify(['geely-proposal', 'http://183.36.43.44:88', 'op1', 'JL267405']),
      {
        revision: 1,
        payload: {
          step: 'create-proposal',
          at: Date.parse('2026-12-11T08:00:00.000Z'),
          state: 'completed',
          progress: {
            phase: 'completed',
            writeStarted: true,
            applyId: 'apply-405',
            applyCaseId: 'sub-405',
            caseVolume: 'PA26315574CN',
            lastStep: '主提案最终保存',
          },
        },
      }
    )
    ledger.set(
      JSON.stringify(['geely-proposal', 'http://183.36.43.44:88', 'OP1', 'JL267407']),
      {
        revision: 1,
        payload: {
          step: 'create-proposal',
          at: Date.parse('2026-12-11T09:00:00.000Z'),
          state: 'pending',
          progress: {
            phase: 'writing',
            writeStarted: true,
            applyId: 'apply-407',
          },
        },
      }
    )
    ledger.set(
      JSON.stringify(['geely-proposal', 'http://183.36.43.44:88', 'op1', 'JL267408']),
      {
        revision: 1,
        payload: {
          step: 'create-proposal',
          at: Date.parse('2026-12-11T10:00:00.000Z'),
          state: 'not-sent',
          progress: { phase: 'init', writeStarted: false },
        },
      }
    )
    ledger.set(
      JSON.stringify(['geely-proposal', 'http://183.36.43.66:88', 'op1', 'JL267409']),
      {
        revision: 1,
        payload: {
          step: 'create-proposal',
          at: Date.parse('2026-12-11T10:30:00.000Z'),
          state: 'completed',
          progress: { phase: 'completed', writeStarted: true, applyId: 'apply-other-site' },
        },
      }
    )

    const handler = createGeelyAutomationHandler({
      extensionId: 'ext-id',
      journal: async req => {
        if (req.op === 'heads') {
          return {
            payload: Array.from(ledger.entries()).map(([scope, entry]) => ({
              scope,
              payload: entry.payload,
              at: '2026-12-11T00:00:00.000Z',
              revision: entry.revision,
            })),
          }
        }
        return {}
      },
      getConnectionContext: () => ({
        sessionStatus: 'authenticated',
        easyTabId: 88,
        easyOrigin: 'http://183.36.43.44:88',
        operatorId: 'op1',
        displayName: '测试员',
        lastOperatorId: 'op1',
        lastCheckedAt: '',
        lastDisplayName: '测试员',
        accountOffer: null,
        connectionVersion: 1,
        lastVerifiedAt: '',
        message: '',
      }),
      isWriteSwitchOpen: () => true,
      allowsEasyOrigin: () => true,
      queryTabs: async () => [],
      getTab: async () => ({}),
      executeScript: async () => [],
    })

    const reply = await handler(
      { channel: GEELY_AUTOMATION_CHANNEL, action: 'listWalHistory' },
      { id: 'ext-id', url: 'chrome-extension://ext-id/app.html#/workflow' }
    )

    expect(reply).toEqual({
      ok: true,
      easyOrigin: 'http://183.36.43.44:88',
      items: [
        {
          caseNumber: 'JL267407',
          status: 'pending_verification',
          applyId: 'apply-407',
          applyCaseId: undefined,
          caseVolume: undefined,
          easyOrigin: 'http://183.36.43.44:88',
          updatedAt: '2026-12-11T09:00:00.000Z',
          lastStep: undefined,
        },
        {
          caseNumber: 'JL267405',
          status: 'created',
          applyId: 'apply-405',
          applyCaseId: 'sub-405',
          caseVolume: 'PA26315574CN',
          easyOrigin: 'http://183.36.43.44:88',
          updatedAt: '2026-12-11T08:00:00.000Z',
          lastStep: '主提案最终保存',
        },
      ],
    })
  })

  it('sends the full duplicate query and rejects the live EASY busy response as absence evidence', async () => {
    let response: Record<string, unknown> = { TableRowsCount: '3', TableRows: [] }
    const searchRequests: Array<Record<string, string>> = []
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'GetSearchFiles') searchRequests.push(params)
      return Response.json(params.Call === 'IPGetBasicData' ? { CaseType: [{ code: 'P', id: 'patent' }] } : response)
    })
    const duplicateParams = buildGeelyEasyDuplicateSearchParams('JL267405')
    await expect(runGeelyEasyDuplicateProbePageWorld('JL267405', duplicateParams)).resolves.toEqual({ ok: true, total: 3 })
    expect(searchRequests[0]).toMatchObject({
      Call: 'GetSearchFiles',
      case_type: 'patent',
      case_volume_customer: 'JL267405',
      fileclass: 'general',
      IsFirst: 'false',
      is_pat: '0',
      log_pagename: 'FileSearch.aspx',
    })
    expect(Object.keys(searchRequests[0])).toHaveLength(118)
    expect(searchRequests[0].colsel).toContain('case_volume_customer;')
    expect(searchRequests[0]._t).toMatch(/^\d+$/)

    response = { TableRows: null, TableRowsCount: '0', ClientInfo: { IsLogin: true, Status: true, Result: false, Message: null } }
    await expect(runGeelyEasyDuplicateProbePageWorld('JL267405', duplicateParams)).resolves.toEqual({ ok: true, total: 0 })
    response = {
      ClientInfo: { IsLogin: true, Status: false, Result: false, Message: '系统繁忙，请求失败，请稍后重试！', ErrorCode: false },
    }
    await expect(runGeelyEasyDuplicateProbePageWorld('JL267405', duplicateParams)).resolves.toMatchObject({ ok: false })
    response = { ClientInfo: { IsLogin: true } }
    await expect(runGeelyEasyDuplicateProbePageWorld('JL267405', duplicateParams)).resolves.toMatchObject({ ok: false })
  })

  it('confirms missing proposal state without querying associated data for a deleted record', async () => {
    const calls: string[] = []
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const call = new URLSearchParams(typeof init?.body === 'string' ? init.body : '').get('Call') || ''
      calls.push(call)
      const ClientInfo = { IsLogin: true, Status: true, Result: false, Message: null }
      if (call === 'GetPatentData') return Response.json({ a_apply_info: null, ClientInfo })
      if (call === 'GetCaseList') return Response.json({ TableRows: null, CaseListCount: '0', ClientInfo })
      return new Response('Deleted', { status: 404 })
    })
    await expect(runGeelyEasyInspectProposalPageWorld('old-apply', 'JL267405')).resolves.toMatchObject({
      ok: true, state: { proposalExists: false, subcase: null },
    })
    expect(calls).toEqual(['GetPatentData', 'GetCaseList'])
  })

  it('runGeelyEasyInspectProposalPageWorld sends apply_id on GetCaseInventor and returns inventorNames', async () => {
    const inventorCalls: Array<Record<string, string>> = []
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'GetPatentData') {
        return Response.json({ a_apply_info: [{ apply_id: 'apply-405', apply_name: '一种顶棚外观设计' }] })
      }
      if (params.Call === 'GetCaseInventor') {
        inventorCalls.push(params)
        return Response.json({
          TableRows: params.apply_id === 'apply-405'
            ? [{ inventor_name_cn: '沈晶晶' }, { inventor_name_cn: '陈英' }]
            : null,
        })
      }
      return Response.json({ TableRows: [] })
    })

    const res = await runGeelyEasyInspectProposalPageWorld('apply-405', 'JL267405')
    expect(inventorCalls).toHaveLength(1)
    expect(inventorCalls[0].apply_id).toBe('apply-405')
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.state.inventorNames).toEqual(['沈晶晶', '陈英'])
  })

  it('openEasyProposal runs AddBusinessTab in EASY shell tab and focuses the tab', async () => {
    const focusTab = vi.fn(async () => undefined)
    let proposalExists = true
    const executeScript = vi.fn(async (injection: { func: unknown }) =>
      injection.func === runGeelyEasyInspectProposalPageWorld
        ? [{ result: { ok: true, state: { proposalExists } } }]
        : [{ result: { ok: true } }])

    const handler = createGeelyAutomationHandler({
      extensionId: 'ext-id',
      journal: createMemoryJournal(),
      getConnectionContext: () => ({
        sessionStatus: 'authenticated',
        easyTabId: 88,
        easyOrigin: 'http://183.36.43.44:88',
        operatorId: 'op1',
        displayName: '测试员',
        lastOperatorId: 'op1',
        lastCheckedAt: '',
        lastDisplayName: '测试员',
        accountOffer: null,
        connectionVersion: 1,
        lastVerifiedAt: '',
        message: '',
      }),
      isWriteSwitchOpen: () => false,
      allowsEasyOrigin: () => true,
      queryTabs: async () => [],
      getTab: async () => ({}),
      focusTab,
      executeScript,
    })

    const reply = await handler(
      { channel: GEELY_AUTOMATION_CHANNEL, action: 'openEasyProposal', applyId: 'apply-405', title: 'JL267405' },
      { id: 'ext-id', url: 'chrome-extension://ext-id/app.html#/workflow' }
    )
    expect(reply).toEqual({ ok: true })
    expect(executeScript).toHaveBeenCalledWith(
      expect.objectContaining({
        target: { tabId: 88, frameIds: [0] },
        world: 'MAIN',
        func: runGeelyEasyOpenProposalTabPageWorld,
        args: ['apply-405', 'JL267405', ''],
      })
    )
    expect(focusTab).toHaveBeenCalledWith(88)

    proposalExists = false
    executeScript.mockClear()
    focusTab.mockClear()
    const missing = await handler(
      { channel: GEELY_AUTOMATION_CHANNEL, action: 'openEasyProposal', applyId: 'apply-405', title: 'JL267405' },
      { id: 'ext-id', url: 'chrome-extension://ext-id/app.html#/workflow' }
    )
    expect(missing).toMatchObject({ ok: false, needsVerification: true })
    expect(executeScript).toHaveBeenCalledTimes(1)
    expect(focusTab).not.toHaveBeenCalled()
  })

  it('retries busy responses on read calls and fails closed if inspect sub-endpoints stay busy', async () => {
    let contactCalls = 0
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'GetPatentData') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: true },
          a_apply_info: [{ apply_id: 'apply-busy', apply_name: '测试提案' }],
        })
      }
      if (params.Call === 'GetCaseList') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: true },
          TableRows: [],
          CaseListCount: 0,
        })
      }
      if (params.Call === 'GetCaseContact') {
        contactCalls += 1
        if (contactCalls === 1) {
          return Response.json({
            ClientInfo: { IsLogin: true, Status: false, Result: false, Message: '系统繁忙，请求失败，请稍后重试！' },
          })
        }
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: true },
          TableRows: [{ contact_name: '张三' }],
        })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true }, TableRows: [] })
    })

    const recovered = await runGeelyEasyInspectProposalPageWorld('apply-busy', 'JL267405')
    expect(recovered.ok).toBe(true)
    if (recovered.ok) {
      expect(recovered.state.contactNames).toEqual(['张三'])
    }
    expect(contactCalls).toBe(2)

    // Persistent busy failure on GetCaseContact must fail closed instead of returning empty contactNames
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'GetPatentData') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: true },
          a_apply_info: [{ apply_id: 'apply-busy', apply_name: '测试提案' }],
        })
      }
      if (params.Call === 'GetCaseList') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: true },
          TableRows: [],
          CaseListCount: 0,
        })
      }
      if (params.Call === 'GetCaseContact') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: false, Result: false, Message: '系统繁忙，请求失败，请稍后重试！' },
        })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true }, TableRows: [] })
    })
    const failedClosed = await runGeelyEasyInspectProposalPageWorld('apply-busy', 'JL267405')
    expect(failedClosed.ok).toBe(false)
    if (!failedClosed.ok) {
      expect(failedClosed.error).toContain('系统繁忙')
    }
  })

  it('retries SaveApplyCase and UploadFile on explicit busy rejections after confirming absent via readback, and skips duplicate contact', async () => {
    let saveCaseAttempts = 0
    let uploadAttempts = 0
    let addContactCalls = 0
    let subcaseSaved = false
    let uploaded = false
    const samePersonPayload: GeelyProposalSubmitPayload = {
      ...samplePayload('JL267499'),
      engineer: { name: '同人', phone: '13800138000', email: 'same@geely.com' },
      technical: { name: '同人', phone: '13800138000', email: 'same@geely.com' },
      inventorNames: [],
      applicantName: '',
    }

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = urlText(input)
      if (url.includes('UploadFile.ashx')) {
        uploadAttempts += 1
        if (uploadAttempts === 1) {
          return new Response('<Message>系统繁忙，请求失败，请稍后重试！</Message>', { status: 200 })
        }
        uploaded = true
        return new Response('True|ok', { status: 200 })
      }
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'SearchContact') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: true },
          TableRows: [{ contact_id: 'c-same', contact_name: '同人', mobile: '13800138000' }],
        })
      }
      if (params.Call === 'AddContact') {
        addContactCalls += 1
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
      }
      if (params.Call === 'InitNewApplyCase') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: true },
          NEWGUID: 'sub-99',
          GUIDTWO: 'case-99',
        })
      }
      if (params.Call === 'SaveUndertaker') {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
      }
      if (params.Call === 'GetUserDeptInfo') {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true }, DeptInfo: { dept_id: 'd-1' } })
      }
      if (params.Call === 'SaveApplyCase') {
        saveCaseAttempts += 1
        if (saveCaseAttempts === 1) {
          return Response.json({
            ClientInfo: { IsLogin: true, Status: false, Result: false, Message: '系统繁忙，请求失败，请稍后重试！' },
          })
        }
        subcaseSaved = true
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
      }
      if (params.Call === 'GetCaseList') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: true },
          TableRows: subcaseSaved ? [{ apply_case_id: 'sub-99', customer_volume: 'JL267499', case_volume: 'PA26000099CN' }] : [],
        })
      }
      if (params.Call === 'GetFileList') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: true },
          TableRows: uploaded ? [{ file_name: '交底书.xlsx' }] : [],
        })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true }, TableRows: [] })
    })

    const res = await runGeelyEasyProposalPageWorld(
      samePersonPayload,
      { name: '交底书.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', base64: btoa('ok') },
      {
        applyId: 'apply-99',
        patentCaseTypeId: 'p-1',
        customerId: 'c-1',
        businessTypeId: 'b-1',
        resolvedApplyTypeId: 'at-1',
        ctrlProcId: 'cp-1',
        jdsFileTypeId: 'ft-1',
        agentId: 'ag-1',
        agentDeptId: 'd-1',
      },
      {
        applyId: 'apply-99',
        proposalExists: true,
        patentName: samePersonPayload.patentName,
        contactNames: [],
        inventorNames: [],
        applicantNames: [],
        subcase: null,
        fileNames: [],
      },
    )
    expect(res.ok).toBe(true)
    expect(addContactCalls).toBe(1)
    expect(saveCaseAttempts).toBe(2)
    expect(uploadAttempts).toBe(2)
  })

  it('treats verified empty TableRows: null as not-found for SearchContact and SearchInevntor, and fails closed when TableRowsCount > 0', async () => {
    let contactCreated = false
    let inventorInserted = false
    let addContactCalls = 0
    const newPersonPayload: GeelyProposalSubmitPayload = {
      ...samplePayload('JL267415'),
      engineer: { name: '陈伊南', phone: '13800138001', email: 'chen@geely.com' },
      technical: { name: '吕成治', phone: '13800138002', email: 'lv@geely.com' },
      inventorNames: ['新发明人'],
      applicantName: '',
    }

    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'SearchContact') {
        if (!contactCreated) {
          return Response.json({
            ClientInfo: { IsLogin: true, Status: true, Result: false, Message: '' },
            TableRows: null,
            TableRowsCount: 0,
          })
        }
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: true },
          TableRows: [{ contact_id: 'c-new-lv', contact_name: '吕成治', mobile: '13800138002' }],
        })
      }
      if (params.Call === 'ContactInit') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: true },
          contacttype: [{ value: 'ct-tech', text_zh_cn: '技术联系人' }],
        })
      }
      if (params.Call === 'SaveContactInfo') {
        contactCreated = true
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: true },
          contact_id: 'c-new-lv',
        })
      }
      if (params.Call === 'AddContact') {
        addContactCalls += 1
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
      }
      if (params.Call === 'SearchInevntor') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: false, Message: '' },
          TableRows: null,
          TableRowsCount: 0,
        })
      }
      if (params.Call === 'InsertInventor') {
        inventorInserted = true
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true }, TableRows: [] })
    })

    const res = await runGeelyEasyProposalPageWorld(
      newPersonPayload,
      null,
      {
        applyId: 'apply-415',
        patentCaseTypeId: 'p-1',
        customerId: 'c-1',
        businessTypeId: 'b-1',
        resolvedApplyTypeId: 'at-1',
        ctrlProcId: 'cp-1',
        jdsFileTypeId: '',
        agentId: 'ag-1',
        agentDeptId: 'd-1',
      },
      {
        applyId: 'apply-415',
        proposalExists: true,
        patentName: newPersonPayload.patentName,
        contactNames: ['陈伊南'],
        inventorNames: [],
        applicantNames: [],
        subcase: { applyCaseId: 'sub-415', caseVolume: 'PA26000415CN', customerVolume: 'JL267415' },
        fileNames: [],
      },
    )
    expect(res.ok).toBe(true)
    expect(contactCreated).toBe(true)
    expect(addContactCalls).toBe(1)
    expect(inventorInserted).toBe(true)

    // Non-zero TableRowsCount with TableRows: null must still fail closed
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'SearchContact') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: true, Message: '' },
          TableRows: null,
          TableRowsCount: 2,
        })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true }, TableRows: [] })
    })
    const badNull = await runGeelyEasyProposalPageWorld(
      newPersonPayload,
      null,
      {
        applyId: 'apply-415',
        patentCaseTypeId: 'p-1',
        customerId: 'c-1',
        businessTypeId: 'b-1',
        resolvedApplyTypeId: 'at-1',
        ctrlProcId: 'cp-1',
        jdsFileTypeId: '',
        agentId: 'ag-1',
        agentDeptId: 'd-1',
      },
      {
        applyId: 'apply-415',
        proposalExists: true,
        patentName: newPersonPayload.patentName,
        contactNames: ['陈伊南'],
        inventorNames: [],
        applicantNames: [],
        subcase: { applyCaseId: 'sub-415', caseVolume: 'PA26000415CN', customerVolume: 'JL267415' },
        fileNames: [],
      },
    )
    expect(badNull.ok).toBe(false)
    expect(badNull.receipt?.error).toContain('查询联系人未返回可核验的列表')
  })

  it('accepts InitNewApplyCase live envelope with Result=false when Status=true and populates caseVolume on receipt', async () => {
    let subcaseSaved = false
    let uploaded = false
    const seenUploadForms: FormData[] = []

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = urlText(input)
      if (url.includes('UploadFile.ashx')) {
        if (init?.body instanceof FormData) seenUploadForms.push(init.body)
        if (seenUploadForms.length === 1) {
          return new Response('<Message>系统繁忙，请求失败，请稍后重试！</Message>', { status: 200 })
        }
        uploaded = true
        return new Response('True|ok', { status: 200 })
      }
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'InitNewApplyCase') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: false, Message: null },
          NEWGUID: 'sub-415-live',
          GUIDTWO: 'case-415-live',
          dept_id: 'd-live',
        })
      }
      if (params.Call === 'SaveUndertaker') {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
      }
      if (params.Call === 'GetUserDeptInfo') {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true }, DeptInfo: { dept_id: 'd-live' } })
      }
      if (params.Call === 'SaveApplyCase') {
        subcaseSaved = true
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
      }
      if (params.Call === 'GetCaseList') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: true },
          TableRows: subcaseSaved ? [{ apply_case_id: 'sub-415-live', customer_volume: 'JL267415', case_volume: 'PA26000415CN' }] : [],
        })
      }
      if (params.Call === 'GetFileList') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: true },
          TableRows: uploaded ? [{ file_name: '交底书.xlsx' }] : [],
        })
      }
      if (params.Call === 'SaveApplyInfo') {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true }, TableRows: [] })
    })

    const res = await runGeelyEasyProposalPageWorld(
      {
        ...samplePayload('JL267415'),
        engineer: { name: '陈伊南', phone: '', email: '' },
        technical: { name: '吕成治', phone: '', email: '' },
        inventorNames: ['薛松柏'],
        applicantName: '',
      },
      { name: '交底书.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', base64: btoa('ok') },
      {
        applyId: 'apply-415-live',
        patentCaseTypeId: 'p-1',
        customerId: 'c-1',
        businessTypeId: 'b-1',
        resolvedApplyTypeId: 'at-1',
        ctrlProcId: 'cp-1',
        jdsFileTypeId: 'ft-1',
        agentId: 'ag-1',
        agentDeptId: 'd-live',
      },
      {
        applyId: 'apply-415-live',
        proposalExists: true,
        patentName: samplePayload('JL267415').patentName,
        contactNames: ['陈伊南', '吕成治'],
        inventorNames: ['薛松柏'],
        applicantNames: [],
        subcase: null,
        fileNames: [],
      },
    )

    expect(res.ok).toBe(true)
    expect(res.receipt?.applyCaseId).toBe('sub-415-live')
    expect(res.receipt?.caseVolume).toBe('PA26000415CN')
    expect(seenUploadForms).toHaveLength(2)
    expect(seenUploadForms[0]).not.toBe(seenUploadForms[1])
  })

  it('deduplicates identical clone contacts and prefers lower seq (LiuShuai case)', async () => {
    const boundContactIds: string[] = []
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'SearchContact') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: true },
          TableRows: [
            {
              contact_id: '566288ee-dc2b-4f58-b712-b932e203fdf4',
              contact_name: '刘帅',
              mobile: '18946771108',
              email: 'Shuai.Liu10@geely.com',
              contact_type: 'IPR经办人',
              seq: 2,
              sn: 2,
            },
            {
              contact_id: '7bccdf06-fe39-47f4-bef4-79395ba41ed3',
              contact_name: '刘帅',
              mobile: '18946771108',
              email: 'Shuai.Liu10@geely.com',
              contact_type: 'IPR经办人',
              seq: 0,
              sn: 1,
            },
          ],
        })
      }
      if (params.Call === 'AddContact') {
        boundContactIds.push(params.contactid)
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
      }
      if (params.Call === 'GetCaseContact') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: true },
          TableRows: boundContactIds.map(id => ({ contact_id: id, contact_name: '刘帅' })),
        })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true }, TableRows: [] })
    })

    const res = await runGeelyEasyProposalPageWorld(
      {
        ...samplePayload('JL267490'),
        engineer: { name: '刘帅', phone: '18946771108', email: 'Shuai.Liu10@geely.com' },
        technical: { name: '', phone: '', email: '' },
        inventorNames: [],
        applicantName: '',
      },
      null,
      {
        applyId: 'apply-490',
        patentCaseTypeId: 'p-1',
        customerId: 'c-1',
        businessTypeId: 'b-1',
        resolvedApplyTypeId: 'at-1',
        ctrlProcId: 'cp-1',
        jdsFileTypeId: '',
        agentId: 'ag-1',
        agentDeptId: 'd-1',
      },
      {
        applyId: 'apply-490',
        proposalExists: true,
        patentName: samplePayload('JL267490').patentName,
        contactNames: [],
        inventorNames: [],
        applicantNames: [],
        subcase: { applyCaseId: 'sub-490', caseVolume: 'PA26000490CN', customerVolume: 'JL267490' },
        fileNames: [],
      },
    )

    expect(res.ok).toBe(true)
    expect(boundContactIds).toEqual(['7bccdf06-fe39-47f4-bef4-79395ba41ed3'])
    const engStep = res.receipt?.steps.find(s => s.name === '绑定 IPR 经办人')
    expect(engStep?.ok).toBe(true)
    expect(engStep?.detail).toContain('原站 2 条同人记录已自动去重')
  })

  it('drops empty placeholder contact rows and folds same-email records, while failing closed on ambiguous homonyms', async () => {
    const basePreflight = {
      applyId: 'apply-dup',
      patentCaseTypeId: 'p-1',
      customerId: 'c-1',
      businessTypeId: 'b-1',
      resolvedApplyTypeId: 'at-1',
      ctrlProcId: 'cp-1',
      jdsFileTypeId: '',
      agentId: 'ag-1',
      agentDeptId: 'd-1',
    }
    const baseState = {
      applyId: 'apply-dup',
      proposalExists: true,
      patentName: samplePayload('JL267491').patentName,
      contactNames: [],
      inventorNames: [],
      applicantNames: [],
      subcase: { applyCaseId: 'sub-491', caseVolume: 'PA26000491CN', customerVolume: 'JL267491' },
      fileNames: [],
    }

    // 1. Populated rows + blank placeholder rows (seq: 9999)
    let boundIds: string[] = []
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'SearchContact') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: true },
          TableRows: [
            { contact_id: 'blank-1', contact_name: '马雪松', mobile: '', email: '', contact_type: '', seq: 9999, sn: 1 },
            { contact_id: 'blank-2', contact_name: '马雪松', mobile: '', email: '', contact_type: '', seq: 9999, sn: 2 },
            { contact_id: 'real-2', contact_name: '马雪松', mobile: '/', email: 'Xuesong.Ma@zeekrlife.com', contact_type: '技术联系人', seq: 9999, sn: 4 },
            { contact_id: 'real-1', contact_name: '马雪松', mobile: '/', email: 'Xuesong.Ma@zeekrlife.com', contact_type: '技术联系人', seq: 9999, sn: 3 },
          ],
        })
      }
      if (params.Call === 'AddContact') {
        boundIds.push(params.contactid)
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
      }
      if (params.Call === 'GetCaseContact') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: true },
          TableRows: boundIds.map(id => ({ contact_id: id, contact_name: '马雪松' })),
        })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true }, TableRows: [] })
    })
    const placeholderRes = await runGeelyEasyProposalPageWorld(
      {
        ...samplePayload('JL267491'),
        engineer: { name: '', phone: '', email: '' },
        technical: { name: '马雪松', phone: '/', email: '' },
        inventorNames: [],
        applicantName: '',
      },
      null,
      basePreflight,
      baseState,
    )
    expect(placeholderRes.ok).toBe(true)
    expect(boundIds).toEqual(['real-1'])

    // 2. Same email + same contact_type with different mobile (phone change)
    boundIds = []
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'SearchContact') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: true },
          TableRows: [
            { contact_id: 'z-old', contact_name: '周云干', mobile: '18626880016', email: 'Yungan.Zhou@geely.com', contact_type: 'IPR经办人', seq: 10260, sn: 2 },
            { contact_id: 'z-new', contact_name: '周云干', mobile: '15690218316', email: 'Yungan.Zhou@geely.com', contact_type: 'IPR经办人', seq: 5, sn: 1 },
          ],
        })
      }
      if (params.Call === 'AddContact') {
        boundIds.push(params.contactid)
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
      }
      if (params.Call === 'GetCaseContact') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: true },
          TableRows: boundIds.map(id => ({ contact_id: id, contact_name: '周云干' })),
        })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true }, TableRows: [] })
    })
    const sameEmailRes = await runGeelyEasyProposalPageWorld(
      {
        ...samplePayload('JL267491'),
        engineer: { name: '周云干', phone: '', email: '' },
        technical: { name: '', phone: '', email: '' },
        inventorNames: [],
        applicantName: '',
      },
      null,
      basePreflight,
      baseState,
    )
    expect(sameEmailRes.ok).toBe(true)
    expect(boundIds).toEqual(['z-new'])

    // 3. True homonym conflict (different email and different mobile) -> fail closed
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'SearchContact') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: true },
          TableRows: [
            { contact_id: 'h-1', contact_name: '王伟', mobile: '13800001111', email: 'wei.wang1@geely.com', contact_type: 'IPR经办人', seq: 0, sn: 1 },
            { contact_id: 'h-2', contact_name: '王伟', mobile: '13900002222', email: 'wei.wang2@geely.com', contact_type: 'IPR经办人', seq: 1, sn: 2 },
          ],
        })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true }, TableRows: [] })
    })
    const homonymRes = await runGeelyEasyProposalPageWorld(
      {
        ...samplePayload('JL267491'),
        engineer: { name: '王伟', phone: '', email: '' },
        technical: { name: '', phone: '', email: '' },
        inventorNames: [],
        applicantName: '',
      },
      null,
      basePreflight,
      baseState,
    )
    expect(homonymRes.ok).toBe(false)
    expect(homonymRes.receipt?.error).toContain('不完全一致的同名记录')
  })

  it('deduplicates identical-identity inventors and fails closed on conflicting or empty homonyms', async () => {
    const basePreflight = {
      applyId: 'apply-inv',
      patentCaseTypeId: 'p-1',
      customerId: 'c-1',
      businessTypeId: 'b-1',
      resolvedApplyTypeId: 'at-1',
      ctrlProcId: 'cp-1',
      jdsFileTypeId: '',
      agentId: 'ag-1',
      agentDeptId: 'd-1',
    }
    const baseState = {
      applyId: 'apply-inv',
      proposalExists: true,
      patentName: samplePayload('JL267492').patentName,
      contactNames: [],
      inventorNames: [],
      applicantNames: [],
      subcase: { applyCaseId: 'sub-492', caseVolume: 'PA26000492CN', customerVolume: 'JL267492' },
      fileNames: [],
    }

    // 1. Same id_number -> auto deduplicate
    const boundInvIds: string[] = []
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'SearchInevntor') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: true },
          TableRows: [
            { inventor_id: 'inv-b', inventor_name_cn: '程磊磊', id_number: '610502199407172010', code: '', email: '', mobile: '', sn: 2 },
            { inventor_id: 'inv-a', inventor_name_cn: '程磊磊', id_number: '610502199407172010', code: '0304600', email: 'leilei@geely.com', mobile: '18532244948', sn: 1 },
          ],
        })
      }
      if (params.Call === 'AddInventor') {
        boundInvIds.push(params.inventor_id)
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
      }
      if (params.Call === 'GetCaseInventor') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: true },
          TableRows: boundInvIds.map(id => ({ inventor_id: id, inventor_name_cn: '程磊磊' })),
        })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true }, TableRows: [] })
    })
    const dedupRes = await runGeelyEasyProposalPageWorld(
      {
        ...samplePayload('JL267492'),
        engineer: { name: '', phone: '', email: '' },
        technical: { name: '', phone: '', email: '' },
        inventorNames: ['程磊磊'],
        applicantName: '',
      },
      null,
      basePreflight,
      baseState,
    )
    expect(dedupRes.ok).toBe(true)
    expect(boundInvIds).toEqual(['inv-a'])
    expect(dedupRes.receipt?.steps.find(s => s.name === '绑定发明人')?.detail).toContain('2 条已去重')
    expect(dedupRes.receipt?.multipleInventorNotices).toEqual([
      expect.objectContaining({
        inventorName: '程磊磊',
        matchCount: 2,
        selectedId: 'inv-a',
        reason: 'deduplicated',
      }),
    ])

    // 2. Different id_number -> pick first row and emit ambiguous notice
    const boundConflictIds: string[] = []
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'SearchInevntor') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: true },
          TableRows: [
            { inventor_id: 'inv-1', inventor_name_cn: '张伟', id_number: '110101199001010001', sn: 1 },
            { inventor_id: 'inv-2', inventor_name_cn: '张伟', id_number: '110101199001010002', sn: 2 },
          ],
        })
      }
      if (params.Call === 'AddInventor') {
        boundConflictIds.push(params.inventor_id)
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
      }
      if (params.Call === 'GetCaseInventor') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: true },
          TableRows: boundConflictIds.map(id => ({ inventor_id: id, inventor_name_cn: '张伟' })),
        })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true }, TableRows: [] })
    })
    const conflictRes = await runGeelyEasyProposalPageWorld(
      {
        ...samplePayload('JL267492'),
        engineer: { name: '', phone: '', email: '' },
        technical: { name: '', phone: '', email: '' },
        inventorNames: ['张伟'],
        applicantName: '',
      },
      null,
      basePreflight,
      baseState,
    )
    expect(conflictRes.ok).toBe(true)
    expect(boundConflictIds).toEqual(['inv-1'])
    expect(conflictRes.receipt?.steps.find(s => s.name === '绑定发明人')?.detail).toContain('已默认选第 1 条')
    expect(conflictRes.receipt?.multipleInventorNotices).toEqual([
      expect.objectContaining({
        inventorName: '张伟',
        matchCount: 2,
        selectedId: 'inv-1',
        reason: 'ambiguous',
      }),
    ])

    // 3. All empty anchors -> pick first row and emit ambiguous notice
    const boundEmptyAnchorIds: string[] = []
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'SearchInevntor') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: true },
          TableRows: [
            { inventor_id: 'inv-e1', inventor_name_cn: '李明', id_number: '', code: '', email: '', mobile: '', sn: 1 },
            { inventor_id: 'inv-e2', inventor_name_cn: '李明', id_number: '', code: '', email: '', mobile: '', sn: 2 },
          ],
        })
      }
      if (params.Call === 'AddInventor') {
        boundEmptyAnchorIds.push(params.inventor_id)
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
      }
      if (params.Call === 'GetCaseInventor') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: true },
          TableRows: boundEmptyAnchorIds.map(id => ({ inventor_id: id, inventor_name_cn: '李明' })),
        })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true }, TableRows: [] })
    })
    const emptyAnchorRes = await runGeelyEasyProposalPageWorld(
      {
        ...samplePayload('JL267492'),
        engineer: { name: '', phone: '', email: '' },
        technical: { name: '', phone: '', email: '' },
        inventorNames: ['李明'],
        applicantName: '',
      },
      null,
      basePreflight,
      baseState,
    )
    expect(emptyAnchorRes.ok).toBe(true)
    expect(boundEmptyAnchorIds).toEqual(['inv-e1'])
    expect(emptyAnchorRes.receipt?.multipleInventorNotices).toEqual([
      expect.objectContaining({
        inventorName: '李明',
        matchCount: 2,
        selectedId: 'inv-e1',
        reason: 'ambiguous',
      }),
    ])
  })

  it('deduplicates exact-clone applicants and fails closed with accurate message for distinct applicant_codes', async () => {
    const basePreflight = {
      applyId: 'apply-app',
      patentCaseTypeId: 'p-1',
      customerId: 'c-1',
      businessTypeId: 'b-1',
      resolvedApplyTypeId: 'at-1',
      ctrlProcId: 'cp-1',
      jdsFileTypeId: '',
      agentId: 'ag-1',
      agentDeptId: 'd-1',
    }
    const baseState = {
      applyId: 'apply-app',
      proposalExists: true,
      patentName: samplePayload('JL267493').patentName,
      contactNames: [],
      inventorNames: [],
      applicantNames: [],
      subcase: { applyCaseId: 'sub-493', caseVolume: 'PA26000493CN', customerVolume: 'JL267493' },
      fileNames: [],
    }

    // 1. Exact clone applicants -> auto deduplicate
    const boundAppIds: string[] = []
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'Selectapplicant') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: true },
          TableRows: [
            { applicant_id: 'app-2', applicant_name_cn: '吉利长兴自动变速器有限公司', applicant_code: 'A1001', country_zh_cn: '中国', contact_address_cn: '长兴', remark: '', sn: 2 },
            { applicant_id: 'app-1', applicant_name_cn: '吉利长兴自动变速器有限公司', applicant_code: 'A1001', country_zh_cn: '中国', contact_address_cn: '长兴', remark: '', sn: 1 },
          ],
        })
      }
      if (params.Call === 'AddApplicant') {
        boundAppIds.push(params.applicantid)
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
      }
      if (params.Call === 'GetCaseApplicant') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: true },
          TableRows: boundAppIds.map(id => ({ applicant_id: id, applicant_name_cn: '吉利长兴自动变速器有限公司' })),
        })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true }, TableRows: [] })
    })
    const cloneRes = await runGeelyEasyProposalPageWorld(
      {
        ...samplePayload('JL267493'),
        engineer: { name: '', phone: '', email: '' },
        technical: { name: '', phone: '', email: '' },
        inventorNames: [],
        applicantName: '吉利长兴自动变速器有限公司',
      },
      null,
      basePreflight,
      baseState,
    )
    expect(cloneRes.ok).toBe(true)
    expect(boundAppIds).toEqual(['app-1'])
    expect(cloneRes.receipt?.steps.find(s => s.name === '绑定申请人')?.detail).toContain('原站 2 条重复记录已自动去重')

    // 2. Distinct applicant_code (e.g. A6857 vs A14900（预审专用）) -> fail closed with accurate error
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'Selectapplicant') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: true },
          TableRows: [
            { applicant_id: '04df7b89', applicant_name_cn: '吉利汽车研究院（宁波）有限公司', applicant_code: 'A6857', country_zh_cn: '中国', contact_address_cn: '杭州湾新区滨海二路818号', remark: '', sn: 1 },
            { applicant_id: '16258a0e', applicant_name_cn: '吉利汽车研究院（宁波）有限公司', applicant_code: 'A14900（预审专用）', country_zh_cn: '中国', contact_address_cn: '杭州湾新区滨海二路818号', remark: '预审专用', sn: 2 },
          ],
        })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true }, TableRows: [] })
    })
    const distinctRes = await runGeelyEasyProposalPageWorld(
      {
        ...samplePayload('JL267493'),
        engineer: { name: '', phone: '', email: '' },
        technical: { name: '', phone: '', email: '' },
        inventorNames: [],
        applicantName: '吉利汽车研究院（宁波）有限公司',
      },
      null,
      basePreflight,
      baseState,
    )
    expect(distinctRes.ok).toBe(false)
    expect(distinctRes.receipt?.error).toContain('多个不同档案')
    expect(distinctRes.receipt?.error).toContain('A6857')
    expect(distinctRes.receipt?.error).toContain('A14900（预审专用）')
    expect(distinctRes.receipt?.error).not.toContain('未在 EASY 查询到申请人')
  })

  it('submits proposal flow via ApplySubmit with selectable reviewer/urgency/remark, handles idempotency, and gates WAL', async () => {
    const applyId = '11111111-2222-4333-8444-555555555555'
    let submittedParams: Record<string, string> | null = null
    let currentNode = 'FIRST'
    let currentStatus = 0
    const nextNodeCode: string = ''

    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'GetFlowInfo') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          Result: {
            flow_id: 'flow-ap-1',
            flow_type: 'AP',
            flow_sub_type: 'P',
            is_enabled: true,
            status: currentStatus,
            node_code: currentNode,
            node_name_zh_cn: currentNode === 'FIRST' ? '启动流程' : currentNode === '' ? '程序审核' : '审核',
          },
        })
      }
      if (params.Call === 'GetFlowSubmit') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          Result: [
            { node_id: 'n-first', node_code: 'FIRST', node_name_zh_cn: '启动流程', seq: 1, next: 2 },
            { node_id: 'n-next', node_code: nextNodeCode, node_name_zh_cn: nextNodeCode === 'END' ? '结束' : '程序审核', seq: 2, allow_edit: true, is_parallel: 0, list_id: 'l-next' },
          ],
        })
      }
      if (params.Call === 'GetUrgencyList') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          UrgencyList: [{ urgency_id: '0FA8EF3F-8A5A-4E1F-BF75-DEA23292E77F', urgency_name: '一般', seq: 1 }],
        })
      }
      if (params.Call === 'GetFlowLastStatus') {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true }, last_status: { status: String(currentStatus) } })
      }
      if (params.Call === 'ApplySubmit') {
        submittedParams = params
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true } })
    })

    // 1. Missing reviewer when next node is not END fails pre-submit (pendingVerification: false)
    const missingRev = await runGeelyEasySubmitProposalFlowPageWorld(applyId, {
      reviewerId: '',
      reviewerName: '',
      urgencyId: '20C0ABE7-EE1D-4679-BA7E-6EC5FBAA45BD',
      remark: '加急提审',
    })
    expect(missingRev.ok).toBe(false)
    expect(missingRev.pendingVerification).toBe(false)
    expect(submittedParams).toBeNull()

    // 2. Submitting with reviewer sends exact HAR-aligned ApplySubmit payload
    const okRes = await runGeelyEasySubmitProposalFlowPageWorld(applyId, {
      reviewerId: 'rev-1',
      reviewerName: '张志梅',
      urgencyId: '20C0ABE7-EE1D-4679-BA7E-6EC5FBAA45BD',
      remark: '',
    })
    expect(okRes).toMatchObject({ ok: true, submitted: true, nodeLabel: '已提审至「张志梅」' })
    expect(submittedParams).toMatchObject({
      Call: 'ApplySubmit',
      case_type_code: 'P',
      f_audit_type_id: 'submit',
      f_obj_id: applyId,
      f_cur_status: '0',
      f_status: '1000',
      f_allow_edit: '1',
      f_next_node_code: '',
      f_next_user_id: 'rev-1',
      f_next_user_name: '张志梅',
      f_urgency_id: '20C0ABE7-EE1D-4679-BA7E-6EC5FBAA45BD',
      f_remark: '同意',
      f_flow_type: 'AP',
      f_flow_sub_type: 'P',
    })

    // 3. Idempotent when already in review (status: 1000, node_code: '') or past FIRST
    currentNode = ''
    currentStatus = 1000
    const alreadyReviewing = await runGeelyEasySubmitProposalFlowPageWorld(applyId, {
      reviewerId: 'rev-1',
      reviewerName: '张志梅',
      urgencyId: '',
      remark: '',
    })
    expect(alreadyReviewing).toMatchObject({ ok: true, submitted: true, nodeLabel: '已提审(程序审核)' })

    currentNode = 'END'
    currentStatus = 5000
    const alreadyDone = await runGeelyEasySubmitProposalFlowPageWorld(applyId, {
      reviewerId: 'rev-1',
      reviewerName: '张志梅',
      urgencyId: '',
      remark: '',
    })
    expect(alreadyDone).toMatchObject({ ok: true, submitted: true, nodeLabel: '已办结(END)' })

    // 3b. Blocks cross-site reviewerId not in next node's candidate user_list without calling ApplySubmit
    currentNode = 'FIRST'
    currentStatus = 0
    submittedParams = null
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'GetFlowInfo') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          Result: { flow_id: 'flow-ap-1', flow_type: 'AP', flow_sub_type: 'P', is_enabled: true, status: 0, node_code: 'FIRST', node_name_zh_cn: '启动流程' },
        })
      }
      if (params.Call === 'GetFlowSubmit') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          Result: [
            { node_id: 'n-first', node_code: 'FIRST', node_name_zh_cn: '启动流程', seq: 1, next: 2 },
            {
              node_id: 'n-next',
              node_code: '',
              node_name_zh_cn: '程序审核',
              seq: 2,
              allow_edit: true,
              is_parallel: 0,
              list_id: 'l-next',
              user_list_id: 'ab1832b0-cc45-4feb-b9b4-13b98ca3b583',
              user_list_name: '胡翼',
            },
          ],
        })
      }
      if (params.Call === 'GetUrgencyList') {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true }, UrgencyList: [{ urgency_id: '0FA8EF3F-8A5A-4E1F-BF75-DEA23292E77F', urgency_name: '一般', seq: 1 }] })
      }
      if (params.Call === 'GetFlowLastStatus') {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true }, last_status: { status: '0' } })
      }
      if (params.Call === 'ApplySubmit') {
        submittedParams = params
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true } })
    })

    const blockedCrossSite = await runGeelyEasySubmitProposalFlowPageWorld(applyId, {
      reviewerId: 'aeb00ecf-eee2-4147-b54a-b8ae881748d0',
      reviewerName: '胡翼',
      urgencyId: '',
      remark: '',
    })
    expect(blockedCrossSite.ok).toBe(false)
    expect(blockedCrossSite.pendingVerification).toBe(false)
    expect(blockedCrossSite.error).toContain('不在当前站点下一节点候选列表中')
    expect(submittedParams).toBeNull()

    const validCandidate = await runGeelyEasySubmitProposalFlowPageWorld(applyId, {
      reviewerId: 'ab1832b0-cc45-4feb-b9b4-13b98ca3b583',
      reviewerName: '胡翼',
      urgencyId: '',
      remark: '',
    })
    expect(validCandidate).toMatchObject({ ok: true, submitted: true, nodeLabel: '已提审至「胡翼」' })
    expect(submittedParams).not.toBeNull()

    // 4. Handler enforces write switch and WAL idempotency
    let writeOpen = false
    const executeScript = vi.fn(async () => [{ result: { ok: true, applyId, submitted: true, nodeLabel: '已提审至「张志梅」' } }])
    const handler = createGeelyAutomationHandler({
      extensionId: 'ext-id',
      journal: createMemoryJournal(),
      getConnectionContext: () => ({
        sessionStatus: 'authenticated',
        easyTabId: 88,
        easyOrigin: 'http://183.36.43.66:88',
        operatorId: 'op1',
        displayName: '测试员',
        lastOperatorId: 'op1',
        lastCheckedAt: '',
        lastDisplayName: '测试员',
        accountOffer: null,
        connectionVersion: 1,
        lastVerifiedAt: '',
        message: '',
      }),
      isWriteSwitchOpen: () => writeOpen,
      allowsEasyOrigin: () => true,
      queryTabs: async () => [],
      getTab: async () => ({}),
      executeScript,
    })
    const sender = { id: 'ext-id', url: 'chrome-extension://ext-id/app.html#/workflow' } as chrome.runtime.MessageSender
    const blocked = await handler(
      { channel: GEELY_AUTOMATION_CHANNEL, action: 'submitProposalFlow', caseNumber: 'JL267493', applyId, options: { reviewerId: 'rev-1', reviewerName: '张志梅', urgencyId: '', remark: '' } },
      sender
    )
    expect(blocked).toMatchObject({ ok: false, pendingVerification: false })
    expect(executeScript).not.toHaveBeenCalled()

    writeOpen = true
    const firstRun = await handler(
      { channel: GEELY_AUTOMATION_CHANNEL, action: 'submitProposalFlow', caseNumber: 'JL267493', applyId, options: { reviewerId: 'rev-1', reviewerName: '张志梅', urgencyId: '', remark: '' } },
      sender
    )
    expect(firstRun).toMatchObject({ ok: true, submitted: true })
    const dupRun = await handler(
      { channel: GEELY_AUTOMATION_CHANNEL, action: 'submitProposalFlow', caseNumber: 'JL267493', applyId, options: { reviewerId: 'rev-1', reviewerName: '张志梅', urgencyId: '', remark: '' } },
      sender
    ) as { ok?: boolean; error?: string }
    expect(dupRun.ok).toBe(false)
    expect(dupRun.error).toContain('已完成')
    expect(executeScript).toHaveBeenCalledTimes(1)
  })

  it('distinguishes submitted vs unsubmitted created proposals in syncWalStates via GetFlowInfo', async () => {
    const applyDraft = '22222222-2222-4222-8222-222222222222'
    const applyReview = '44444444-4444-4444-8444-444444444444'
    const applySent = '33333333-3333-4333-8333-333333333333'
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'GetFlowInfo' && params.obj_id === applyDraft) {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true }, Result: { is_enabled: true, status: 0, node_code: 'FIRST', node_name_zh_cn: '启动流程' } })
      }
      if (params.Call === 'GetFlowInfo' && params.obj_id === applyReview) {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true }, Result: { is_enabled: true, status: 1000, node_code: '', node_name_zh_cn: '程序审核' } })
      }
      if (params.Call === 'GetFlowInfo' && params.obj_id === applySent) {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true }, Result: { is_enabled: true, status: 5000, node_code: 'END', node_name_zh_cn: '结束' } })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true } })
    })

    const flowStates = await runGeelyEasyCheckFlowStatesPageWorld([applyDraft, applyReview, applySent])
    expect(flowStates[applyDraft]).toEqual({ submitted: false, nodeLabel: '待提审' })
    expect(flowStates[applyReview]).toEqual({ submitted: true, nodeLabel: '已提审(程序审核)' })
    expect(flowStates[applySent]).toEqual({ submitted: true, nodeLabel: '已办结(END)' })

    const journal = createMemoryJournal()
    for (const [cn, aid] of [['JL267501', applyDraft], ['JL267502', applySent]] as const) {
      await journal({
        slot: 'workflow-write',
        scope: JSON.stringify(['geely-proposal', 'http://183.36.43.66:88', 'op1', cn]),
        op: 'put',
        expectedRevision: 0,
        payload: {
          step: 'create-proposal',
          at: Date.now(),
          state: 'completed',
          progress: { phase: 'completed', writeStarted: true, applyId: aid, caseVolume: `PA-${cn}` },
        },
      })
    }

    const handler = createGeelyAutomationHandler({
      extensionId: 'ext-id',
      journal,
      getConnectionContext: () => ({
        sessionStatus: 'authenticated',
        easyTabId: 88,
        easyOrigin: 'http://183.36.43.66:88',
        operatorId: 'op1',
        displayName: '测试员',
        lastOperatorId: 'op1',
        lastCheckedAt: '',
        lastDisplayName: '测试员',
        accountOffer: null,
        connectionVersion: 1,
        lastVerifiedAt: '',
        message: '',
      }),
      isWriteSwitchOpen: () => true,
      allowsEasyOrigin: () => true,
      queryTabs: async () => [],
      getTab: async () => ({}),
      executeScript: vi.fn(async () => [{ result: flowStates }]),
    })
    const sender = { id: 'ext-id', url: 'chrome-extension://ext-id/app.html#/workflow' } as chrome.runtime.MessageSender
    const synced = await handler(
      { channel: GEELY_AUTOMATION_CHANNEL, action: 'syncWalStates', caseNumbers: ['JL267501', 'JL267502'] },
      sender
    ) as { ok: boolean; receipts: Record<string, { flowSubmitted?: boolean; flowSubmitLabel?: string }> }
    expect(synced.ok).toBe(true)
    expect(synced.receipts['JL267501']).toMatchObject({ flowSubmitted: false, flowSubmitLabel: '待提审' })
    expect(synced.receipts['JL267502']).toMatchObject({ flowSubmitted: true, flowSubmitLabel: '已办结(END)' })

    const backfilled = await journal({
      slot: 'workflow-write',
      scope: JSON.stringify(['geely-proposal-submit', 'http://183.36.43.66:88', 'op1', applySent.toLowerCase()]),
      op: 'get',
    })
    expect((backfilled.payload as { state?: string })?.state).toBe('completed')
  })

  it('prefers bilingual inventor (cn + en) over bare English record, inspects inventor_name_en, and notifies on new English inventor', async () => {
    const basePreflight = {
      applyId: 'apply-en-inv',
      patentCaseTypeId: 'p-1',
      customerId: 'c-1',
      businessTypeId: 'b-1',
      resolvedApplyTypeId: 'at-1',
      ctrlProcId: 'cp-1',
      jdsFileTypeId: '',
      agentId: 'ag-1',
      agentDeptId: 'd-1',
    }
    const baseState = {
      applyId: 'apply-en-inv',
      proposalExists: true,
      patentName: samplePayload('JL266606').patentName,
      contactNames: [],
      inventorNames: [],
      applicantNames: [],
      subcase: { applyCaseId: 'sub-606', caseVolume: 'PA26113481CN', customerVolume: 'JL266606' },
      fileNames: [],
    }

    // 1. Bare English row first, bilingual row second -> picks bilingual row
    const boundIds: string[] = []
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'SearchInevntor') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: true },
          TableRows: [
            { inventor_id: 'en-only', inventor_name_cn: 'LU JIANBO', inventor_name_en: '', id_number: '', sn: 1 },
            { inventor_id: 'bilingual', inventor_name_cn: '吕健波', inventor_name_en: 'LU JIANBO', id_number: 'A23337679', sn: 2 },
          ],
        })
      }
      if (params.Call === 'AddInventor') {
        boundIds.push(params.inventor_id)
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
      }
      if (params.Call === 'GetCaseInventor') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: true },
          TableRows: boundIds.map(id => ({
            inventor_id: id,
            inventor_name_cn: id === 'bilingual' ? '吕健波' : 'LU JIANBO',
            inventor_name_en: 'LU JIANBO',
          })),
        })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true }, TableRows: [] })
    })
    const pickRes = await runGeelyEasyProposalPageWorld(
      {
        ...samplePayload('JL266606'),
        engineer: { name: '', phone: '', email: '' },
        technical: { name: '', phone: '', email: '' },
        inventorNames: ['LU JIANBO'],
        applicantName: '',
      },
      null,
      basePreflight,
      baseState,
    )
    expect(pickRes.ok).toBe(true)
    expect(boundIds).toEqual(['bilingual'])
    expect(pickRes.receipt?.multipleInventorNotices).toEqual([
      expect.objectContaining({
        inventorName: 'LU JIANBO',
        matchCount: 2,
        selectedId: 'bilingual',
        selectedNameCn: '吕健波',
        isEnglish: true,
        reason: 'deduplicated',
      }),
    ])

    // 2. Inspect includes inventor_name_en
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'GetPatentData') {
        return Response.json({
          a_apply_info: [{ apply_id: 'apply-en-inv', apply_name: '一种拖车专属的自动泊车功能、系统及车辆' }],
        })
      }
      if (params.Call === 'GetCaseInventor') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: true },
          TableRows: [{ inventor_id: 'bilingual', inventor_name_cn: '吕健波', inventor_name_en: 'LU JIANBO' }],
        })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true }, TableRows: [] })
    })
    const inspected = await runGeelyEasyInspectProposalPageWorld('apply-en-inv', 'JL266606')
    expect(inspected.ok).toBe(true)
    if (inspected.ok) {
      expect(inspected.state.inventorNames).toContain('吕健波')
      expect(inspected.state.inventorNames).toContain('LU JIANBO')
    }

    // 3. Unknown English inventor -> InsertInventor fills inventor_name_en and emits created_new notice
    let insertBody: Record<string, string> | null = null
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'SearchInevntor') {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true }, TableRows: [] })
      }
      if (params.Call === 'InsertInventor') {
        insertBody = params
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
      }
      if (params.Call === 'GetCaseInventor') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: true },
          TableRows: insertBody ? [{ inventor_id: 'new-en', inventor_name_cn: 'LU JIANBO', inventor_name_en: 'LU JIANBO' }] : [],
        })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true }, TableRows: [] })
    })
    const createRes = await runGeelyEasyProposalPageWorld(
      {
        ...samplePayload('JL266606'),
        engineer: { name: '', phone: '', email: '' },
        technical: { name: '', phone: '', email: '' },
        inventorNames: ['LU JIANBO'],
        applicantName: '',
      },
      null,
      basePreflight,
      baseState,
    )
    expect(createRes.ok).toBe(true)
    expect(insertBody).toMatchObject({ inventor_name: 'LU JIANBO', inventor_name_en: 'LU JIANBO' })
    expect(createRes.receipt?.multipleInventorNotices).toEqual([
      expect.objectContaining({
        inventorName: 'LU JIANBO',
        matchCount: 0,
        isEnglish: true,
        reason: 'created_new',
      }),
    ])
  })

  it('blocks preflight and executeProposal when an in-review proposal matches customer_volume and marks WAL not-sent', async () => {
    const calls: string[] = []
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      calls.push(params.Call)
      if (params.Call === 'GetGUID') return Response.json({ NEWGUID: 'apply-new' })
      if (params.Call === 'IPGetBasicData') {
        return Response.json({
          CaseType: [{ case_type_code: 'P', case_type_id: 'patent-live' }],
          CtrlProc: [{ ctrl_proc: '案前检索', ctrl_proc_id: 'proc-live' }],
        })
      }
      if (params.Call === 'LoadCustomer') return Response.json({ customer: [{ id: 'cust-geely', name: '浙江吉利控股集团' }] })
      if (params.Call === 'LoadBusinessType') return Response.json({ businesstype: [{ id: 'buss-cp', code: 'CP' }] })
      if (params.Call === 'GetSearchFiles') {
        return Response.json({ TableRows: null, TableRowsCount: '0', ClientInfo: { IsLogin: true, Status: true, Result: true } })
      }
      if (params.Call === 'GetProcessByTypeAP') {
        return Response.json({
          TableRowsCount: '1',
          TableRows: [{
            obj_id: 'apply-in-review-1',
            apply_name: '一种拖车专属的自动泊车功能、系统及车辆',
            customer_name: '浙江吉利控股集团',
            node_name_zh_cn: '程序审核',
            tcase_volume: 'PA26217388',
          }],
          ClientInfo: { IsLogin: true, Status: true, Result: true },
        })
      }
      if (params.Call === 'ApplyDraftList' || params.Call === 'GetProcessByType_AP') {
        return Response.json({ TableRows: null, TableRowsCount: '0', ClientInfo: { IsLogin: true, Status: true, Result: false } })
      }
      if (params.Call === 'GetCaseList') {
        return Response.json({
          TableRows: [{ apply_case_id: 'sub-1', case_volume: 'PA26217388', customer_volume: 'JL267542' }],
          ClientInfo: { IsLogin: true, Status: true, Result: true },
        })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
    })

    const payload: GeelyProposalSubmitPayload = {
      ...samplePayload('JL267542'),
      patentName: '一种拖车专属的自动泊车功能、系统及车辆',
    }
    const pre = await runGeelyEasyPreflightPageWorld(
      payload,
      false,
      buildGeelyEasyDuplicateSearchParams(payload.caseNumber),
    )
    expect(calls).not.toContain('SaveApplyInfo')
    expect(pre).toEqual({
      ok: true,
      alreadyExists: true,
      existingCount: 1,
      activeHit: {
        caseNumber: 'JL267542',
        applyId: 'apply-in-review-1',
        stage: 'in_review',
        stageLabel: '提案流程·程序审核',
        caseVolume: 'PA26217388',
        patentName: '一种拖车专属的自动泊车功能、系统及车辆',
        matchedBy: 'customer_volume',
      },
    })

    const journal = createMemoryJournal()
    const handler = createGeelyAutomationHandler({
      extensionId: 'ext-1',
      journal,
      getConnectionContext: () => ({
        sessionStatus: 'authenticated',
        easyOrigin: 'http://183.36.43.66:88',
        easyTabId: 11,
        operatorId: 'user-1',
      } as EasyConnectionContext),
      isWriteSwitchOpen: () => true,
      allowsEasyOrigin: () => true,
      queryTabs: async () => [],
      getTab: async () => ({ id: 11 }),
      executeScript: async injection => {
        if (injection.func === runGeelyEasyPreflightPageWorld) return [{ result: pre }]
        throw new Error('Stage B must not run when activeHit blocks creation')
      },
    })
    const execReply = await handler(
      { channel: GEELY_AUTOMATION_CHANNEL, action: 'executeProposal', item: payload },
      { id: 'ext-1', url: 'chrome-extension://ext-1/app.html' },
    )
    expect(execReply).toMatchObject({
      ok: false,
      receipt: {
        status: 'already_submitted',
        applyId: 'apply-in-review-1',
        caseVolume: 'PA26217388',
        activeStage: 'in_review',
        activeStageLabel: '提案流程·程序审核',
        flowSubmitted: true,
        flowSubmitLabel: '提案流程·程序审核',
        writeStarted: false,
      },
    })
    const scope = JSON.stringify(['geely-proposal', 'http://183.36.43.66:88', 'user-1', 'JL267542'])
    const walHead = await journal({ slot: 'workflow-write', scope, op: 'get' })
    expect(walHead.payload).toMatchObject({ state: 'not-sent' })
  })

  it('blocks orphan draft without subcase, avoids false positive on same title with different JL, and fails closed on query error', async () => {
    const payload: GeelyProposalSubmitPayload = {
      ...samplePayload('JL267542'),
      patentName: '一种拖车专属的自动泊车功能、系统及车辆',
    }
    const baseHandler = (mode: 'orphan-draft' | 'different-jl' | 'api-error') =>
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
        if (params.Call === 'GetGUID') return Response.json({ NEWGUID: 'apply-new' })
        if (params.Call === 'IPGetBasicData') {
          return Response.json({
            CaseType: [{ case_type_code: 'P', case_type_id: 'patent-live' }],
            CtrlProc: [{ ctrl_proc: '案前检索', ctrl_proc_id: 'proc-live' }],
          })
        }
        if (params.Call === 'LoadCustomer') return Response.json({ customer: [{ id: 'cust-geely', name: '浙江吉利控股集团' }] })
        if (params.Call === 'LoadBusinessType') return Response.json({ businesstype: [{ id: 'buss-cp', code: 'CP' }] })
        if (params.Call === 'GetSearchFiles') {
          return Response.json({ TableRows: null, TableRowsCount: '0', ClientInfo: { IsLogin: true, Status: true, Result: true } })
        }
        if (params.Call === 'ApplyDraftList') {
          if (mode === 'api-error') {
            return Response.json({ ClientInfo: { IsLogin: true, Status: false, Result: false, Message: '查询异常' } })
          }
          return Response.json({
            TableRowsCount: '1',
            TableRows: [{ apply_id: 'draft-1', apply_name: payload.patentName, customer_name: '浙江吉利控股集团' }],
            ClientInfo: { IsLogin: true, Status: true, Result: true },
          })
        }
        if (params.Call === 'GetProcessByTypeAP' || params.Call === 'GetProcessByType_AP') {
          return Response.json({ TableRows: null, TableRowsCount: '0', ClientInfo: { IsLogin: true, Status: true, Result: false } })
        }
        if (params.Call === 'GetCaseList') {
          return Response.json({
            TableRows: mode === 'orphan-draft' ? null : [{ apply_case_id: 'sub-other', customer_volume: 'JL999999' }],
            ClientInfo: { IsLogin: true, Status: true, Result: true },
          })
        }
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
      })

    globalThis.fetch = baseHandler('orphan-draft')
    const orphanRes = await runGeelyEasyPreflightPageWorld(payload, false, buildGeelyEasyDuplicateSearchParams(payload.caseNumber))
    expect(orphanRes).toMatchObject({
      ok: true,
      alreadyExists: true,
      activeHit: { applyId: 'draft-1', stage: 'draft', stageLabel: '草稿箱', matchedBy: 'title_without_subcase' },
    })

    globalThis.fetch = baseHandler('different-jl')
    const diffRes = await runGeelyEasyPreflightPageWorld(payload, false, buildGeelyEasyDuplicateSearchParams(payload.caseNumber))
    expect(diffRes).toMatchObject({ ok: true, alreadyExists: false })

    globalThis.fetch = baseHandler('api-error')
    const errRes = await runGeelyEasyPreflightPageWorld(payload, false, buildGeelyEasyDuplicateSearchParams(payload.caseNumber))
    expect(errRes).toMatchObject({ ok: false, failedStep: '建案前客户文号查重' })
  })

  it('batch probes active proposals across draft and in-review sources and blocks duplicate unlock probe', async () => {
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'IPGetBasicData') {
        return Response.json({ CaseType: [{ case_type_code: 'P', case_type_id: 'patent-live' }] })
      }
      if (params.Call === 'GetSearchFiles') {
        return Response.json({ TableRows: null, TableRowsCount: '0', ClientInfo: { IsLogin: true, Status: true, Result: true } })
      }
      if (params.Call === 'ApplyDraftList') {
        return Response.json({
          TableRowsCount: '1',
          TableRows: [{ apply_id: 'draft-2', apply_name: '一种多功能方向盘', customer_name: '浙江吉利控股集团' }],
          ClientInfo: { IsLogin: true, Status: true, Result: true },
        })
      }
      if (params.Call === 'GetProcessByTypeAP') {
        return Response.json({
          TableRowsCount: '1',
          TableRows: [{ obj_id: 'rev-2', apply_name: '一种疲劳检测装置', customer_name: '浙江吉利控股集团', node_name_zh_cn: '程序审核', tcase_volume: 'PA26217389' }],
          ClientInfo: { IsLogin: true, Status: true, Result: true },
        })
      }
      if (params.Call === 'GetProcessByType_AP') {
        return Response.json({ TableRows: null, TableRowsCount: '0', ClientInfo: { IsLogin: true, Status: true, Result: false } })
      }
      if (params.Call === 'GetCaseList') {
        if (params.apply_id === 'draft-2') {
          return Response.json({ TableRows: [], ClientInfo: { IsLogin: true, Status: true, Result: true } })
        }
        return Response.json({
          TableRows: [{ apply_case_id: 'sub-2', case_volume: 'PA26217389', customer_volume: 'JL267543' }],
          ClientInfo: { IsLogin: true, Status: true, Result: true },
        })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
    })

    const batch = await runGeelyEasyProbeActiveProposalsPageWorld([
      { caseNumber: 'JL267542', patentName: '一种多功能方向盘' },
      { caseNumber: 'JL267543', patentName: '一种疲劳检测装置' },
      { caseNumber: 'JL267544', patentName: '不存在的提案' },
    ])
    expect(batch.ok).toBe(true)
    expect(batch.hits).toEqual({
      JL267542: {
        caseNumber: 'JL267542',
        applyId: 'draft-2',
        stage: 'draft',
        stageLabel: '草稿箱',
        patentName: '一种多功能方向盘',
        matchedBy: 'title_without_subcase',
      },
      JL267543: {
        caseNumber: 'JL267543',
        applyId: 'rev-2',
        stage: 'in_review',
        stageLabel: '提案流程·程序审核',
        caseVolume: 'PA26217389',
        patentName: '一种疲劳检测装置',
        matchedBy: 'customer_volume',
      },
    })

    const unlockProbe = await runGeelyEasyDuplicateProbePageWorld(
      'JL267543',
      buildGeelyEasyDuplicateSearchParams('JL267543'),
      '一种疲劳检测装置',
    )
    expect(unlockProbe).toEqual({
      ok: true,
      total: 1,
      activeHit: {
        caseNumber: 'JL267543',
        applyId: 'rev-2',
        stage: 'in_review',
        stageLabel: '提案流程·程序审核',
        caseVolume: 'PA26217389',
        patentName: '一种疲劳检测装置',
        matchedBy: 'customer_volume',
      },
    })
  })
})

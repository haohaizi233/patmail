import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildQihu360EasyDuplicateSearchParams,
  createQihu360ProposalAutomationHandler,
  runQihu360EasyCreateProposalPageWorld,
} from '../../../src/background/qihu360-proposal-page-world'
import type { RecoveryReply, RecoveryRequest } from '../../../src/recovery/client'
import { QIHU360_PROPOSAL_CHANNEL } from '../../../src/shared/qihu360-proposal-channel'

function createMemoryJournal() {
  const store = new Map<string, { revision: number; payload: unknown }>()
  return async (req: RecoveryRequest): Promise<RecoveryReply> => {
    if (req.op === 'get') {
      const hit = store.get(`${req.slot}::${req.scope ?? ''}`)
      return { revision: hit?.revision ?? 0, payload: hit?.payload ?? null }
    }
    if (req.op === 'put') {
      const key = `${req.slot}::${req.scope ?? ''}`
      const cur = store.get(key)
      const nextRev = (cur?.revision ?? 0) + 1
      store.set(key, { revision: nextRev, payload: req.payload })
      return { revision: nextRev, payload: req.payload }
    }
    return { revision: 0, payload: [] }
  }
}

const samplePayload = {
  managerNo: 'P20260411',
  patentTitle: '一种大模型强化学习训练方法',
  patentType: '发明',
  applyTypeId: '',
  countryCode: 'CN',
  customerName: '360-奇虎',
  contactName: '张行素',
  contactEmail: 'zhangxingsu@360.cn',
  contactPhone: '13810880521',
  applicantNames: ['北京奇虎科技有限公司'],
  inventorNames: ['童嘉'],
  attorneyName: '王艳飞',
  dueDate: '2027-01-08',
  remark: '指定代理人：王艳飞\n要求递交期限：2027-01-29',
  disclosureFile: { fileId: 'att-1', fileName: '交底书.docx' },
}

describe('qihu360-proposal-page-world', () => {
  const origFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = origFetch
    vi.restoreAllMocks()
  })

  it('creates a 360 proposal with dynamic dicts, subcase, upload, and final UpdatePatentInfo', async () => {
    const calls: string[] = []
    let savedCaseElement = ''
    let savedCaseParams: Record<string, string> = {}
    const uploadedFields: Record<string, string> = {}

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.includes('UploadFile.ashx')) {
        calls.push('MUpload')
        if (init?.body instanceof FormData) {
          init.body.forEach((v, k) => {
            if (typeof v === 'string') uploadedFields[k] = v
          })
        }
        return new Response('True')
      }
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      calls.push(params.Call || url)
      switch (params.Call) {
        case 'GetSearchFiles':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRowsCount: 0, TableRows: [] })
        case 'GetGUID':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, NEWGUID: '74D91DCB-0D37-46F6-A5A0-9B826C5D9A55' })
        case 'LoadCustomer':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, customer: [{ id: 'cust-360', name: '360-奇虎' }] })
        case 'IPGetBasicData':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, case_type: [{ id: '31D1A147-2931-43B5-94AE-B72B1525BA8A', text: '专利' }] })
        case 'Initalization':
          return Response.json({
            ClientInfo: { IsLogin: true, Status: true },
            CtrlProc: [{ value: '6DD56B2B-1E1A-4E8B-9AC0-760CD305506A', text_zh_cn: '新申请' }],
            ApplyType: [{ value: '6A637B44-8DBC-462B-9B6A-09B19B94BC42', text_zh_cn: '发明' }],
          })
        case 'LoadBusinessType':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, BusinessType: [{ value: '05E75F37-60F5-44E1-8B57-456AC8B4CFF7', text_zh_cn: '普通新申请' }] })
        case 'GetUserInfo':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, UserInfo: [{ user_id: 'u-wyf', cn_name: '王艳飞' }] })
        case 'LoadFileTypeByCaseType':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, Result: [{ id: 'ft-jds', text: '技术交底书' }] })
        case 'SaveApplyInfo':
        case 'AddContact':
        case 'AddApplicant':
        case 'AddInventor':
        case 'SaveAgent':
        case 'SaveUndertaker':
        case 'SaveRelation':
        case 'UpdatePatentInfo':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
        case 'GetCaseContact':
        case 'GetCaseApplicant':
        case 'GetCaseInventor':
        case 'SearchContact':
        case 'SearchInevntor':
        case 'GetFileList':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
        case 'SaveContactInfo':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, ContactInfo: [{ contact_id: 'ct-1' }] })
        case 'Selectapplicant':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [{ applicant_id: 'app-1', applicant_name_cn: '北京奇虎科技有限公司' }] })
        case 'GetApplyCaseApplicant':
          return Response.json({
            ClientInfo: { IsLogin: true, Status: true },
            TableRows: [{
              applicant_id: 'app-1',
              applicant_name_cn: '北京奇虎科技有限公司',
              is_fee_reduce_record: true,
              record_start_date: '2026-01-01',
              record_end_date: '2099-12-31',
            }],
          })
        case 'SaveInventorInfo':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: false }, InventorInfo: [{ inventor_id: 'inv-1' }] })
        case 'GetCaseList':
          return calls.filter(c => c === 'SaveApplyCase').length > 0
            ? Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [{ apply_case_id: 'ac-1', case_volume: 'PA26319999CN', customer_volume: 'P20260411' }] })
            : Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
        case 'InitNewApplyCase':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, NEWGUID: 'ac-1', GUIDTWO: 'c-1' })
        case 'GetUserDeptInfo':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, dept_id: 'dept-1' })
        case 'SaveApplyCase':
          savedCaseElement = params.Element || ''
          savedCaseParams = params
          return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
        default:
          return Response.json({ ClientInfo: { IsLogin: true, Status: true } })
      }
    })

    const receipt = await runQihu360EasyCreateProposalPageWorld(
      samplePayload,
      { name: '交底书.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', base64: btoa('doc-content') }
    )
    expect(receipt.status).toBe('created')
    expect(receipt.applyId).toBe('74D91DCB-0D37-46F6-A5A0-9B826C5D9A55')
    expect(receipt.caseVolume).toBe('PA26319999CN')
    expect(savedCaseParams.agency_fee_rule).toBe('AX')
    expect(savedCaseElement).toContain('<is_allocate>true</is_allocate>')
    expect(savedCaseElement).toContain('<is_fee_reduce>true</is_fee_reduce>')
    expect(savedCaseElement).toContain('<fee_reduce_stage>a</fee_reduce_stage>')
    expect(savedCaseElement).toContain('<customer_volume>P20260411</customer_volume>')
    expect(calls).toContain('MUpload')
    expect(uploadedFields.case_type_id).toBe('31D1A147-2931-43B5-94AE-B72B1525BA8A')
    expect(uploadedFields.case_volume).toBe('PA26319999CN')
    expect(uploadedFields.case_volume_customer).toBe('P20260411')
    expect(uploadedFields.log_pagename).toBe('ApplyPatent.aspx')
    expect(uploadedFields['file_type_交底书.docx']).toBe('ft-jds')
    expect(calls).toContain('UpdatePatentInfo')
  })

  it('disables fee reduction when any bound applicant lacks an active fee-reduce record', async () => {
    let savedCaseElement = ''

    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      switch (params.Call) {
        case 'GetSearchFiles':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRowsCount: 0, TableRows: [] })
        case 'GetGUID':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, NEWGUID: '74D91DCB-0D37-46F6-A5A0-9B826C5D9A55' })
        case 'LoadCustomer':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, customer: [{ id: 'cust-360', name: '360-奇虎' }] })
        case 'IPGetBasicData':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, case_type: [{ id: '31D1A147-2931-43B5-94AE-B72B1525BA8A', text: '专利' }] })
        case 'Initalization':
          return Response.json({
            ClientInfo: { IsLogin: true, Status: true },
            CtrlProc: [{ value: '6DD56B2B-1E1A-4E8B-9AC0-760CD305506A', text_zh_cn: '新申请' }],
            ApplyType: [{ value: '6A637B44-8DBC-462B-9B6A-09B19B94BC42', text_zh_cn: '发明' }],
          })
        case 'LoadBusinessType':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, BusinessType: [{ value: '05E75F37-60F5-44E1-8B57-456AC8B4CFF7', text_zh_cn: '普通新申请' }] })
        case 'GetUserInfo':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, UserInfo: [] })
        case 'SaveApplyInfo':
        case 'AddContact':
        case 'AddApplicant':
        case 'AddInventor':
        case 'SaveAgent':
        case 'SaveRelation':
        case 'UpdatePatentInfo':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
        case 'GetCaseContact':
        case 'GetCaseApplicant':
        case 'GetCaseInventor':
        case 'SearchContact':
        case 'SearchInevntor':
        case 'GetFileList':
        case 'GetCaseList':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
        case 'SaveContactInfo':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, ContactInfo: [{ contact_id: 'ct-1' }] })
        case 'Selectapplicant':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [{ applicant_id: 'app-1', applicant_name_cn: '北京奇虎科技有限公司' }] })
        case 'GetApplyCaseApplicant':
          return Response.json({
            ClientInfo: { IsLogin: true, Status: true },
            TableRows: [{
              applicant_id: 'app-1',
              applicant_name_cn: '北京奇虎科技有限公司',
              is_fee_reduce_record: true,
              record_start_date: '2020-01-01',
              record_end_date: '2021-12-31',
            }],
          })
        case 'SaveInventorInfo':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: false }, InventorInfo: [{ inventor_id: 'inv-1' }] })
        case 'InitNewApplyCase':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, NEWGUID: 'ac-1', GUIDTWO: 'c-1' })
        case 'SaveApplyCase':
          savedCaseElement = params.Element || ''
          return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
        default:
          return Response.json({ ClientInfo: { IsLogin: true, Status: true } })
      }
    })

    const receipt = await runQihu360EasyCreateProposalPageWorld(samplePayload, null)
    expect(receipt.status).toBe('created')
    expect(savedCaseElement).toContain('<is_fee_reduce>false</is_fee_reduce>')
    expect(savedCaseElement).toContain('<fee_reduce_stage></fee_reduce_stage>')
  })

  it('builds registered EASY GetSearchFiles params and recovers from transient write busy errors via readback', async () => {
    const searchParams = buildQihu360EasyDuplicateSearchParams('P20260411', '360-奇虎')
    expect(searchParams.Call).toBe('GetSearchFiles')
    expect(searchParams.log_pagename).toBe('FileSearch.aspx')
    expect(searchParams.colsel).toBeTruthy()
    expect(searchParams.customer_name_vague).toBe('360')
    expect(searchParams.case_volume_customer).toBe('P20260411')

    let saveCaseAttempts = 0
    let uploadAttempts = 0
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.includes('UploadFile.ashx')) {
        uploadAttempts += 1
        return new Response('系统繁忙，请稍后重试！', { status: 503 })
      }
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      switch (params.Call) {
        case 'GetSearchFiles':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRowsCount: 0, TableRows: [] })
        case 'GetGUID':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, NEWGUID: '74D91DCB-0D37-46F6-A5A0-9B826C5D9A55' })
        case 'LoadCustomer':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, customer: [{ id: 'cust-360', name: '360-奇虎' }] })
        case 'IPGetBasicData':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, case_type: [{ id: '31D1A147-2931-43B5-94AE-B72B1525BA8A', text: '专利' }] })
        case 'Initalization':
          return Response.json({
            ClientInfo: { IsLogin: true, Status: true },
            CtrlProc: [{ value: '6DD56B2B-1E1A-4E8B-9AC0-760CD305506A', text_zh_cn: '新申请' }],
            ApplyType: [{ value: '6A637B44-8DBC-462B-9B6A-09B19B94BC42', text_zh_cn: '发明' }],
          })
        case 'LoadBusinessType':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, BusinessType: [{ value: '05E75F37-60F5-44E1-8B57-456AC8B4CFF7', text_zh_cn: '普通新申请' }] })
        case 'GetUserInfo':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, UserInfo: [] })
        case 'LoadFileTypeByCaseType':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, Result: [{ id: 'ft-jds', text: '技术交底书' }] })
        case 'SaveApplyInfo':
        case 'AddContact':
        case 'AddApplicant':
        case 'AddInventor':
        case 'SaveAgent':
        case 'SaveRelation':
        case 'UpdatePatentInfo':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
        case 'GetCaseContact':
        case 'GetCaseApplicant':
        case 'GetCaseInventor':
        case 'SearchContact':
        case 'SearchInevntor':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
        case 'SaveContactInfo':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, ContactInfo: [{ contact_id: 'ct-1' }] })
        case 'Selectapplicant':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [{ applicant_id: 'app-1', applicant_name_cn: '北京奇虎科技有限公司' }] })
        case 'GetApplyCaseApplicant':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
        case 'SaveInventorInfo':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: false }, InventorInfo: [{ inventor_id: 'inv-1' }] })
        case 'InitNewApplyCase':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, NEWGUID: 'ac-1', GUIDTWO: 'c-1' })
        case 'SaveApplyCase':
          saveCaseAttempts += 1
          return Response.json({ ClientInfo: { IsLogin: true, Status: false, Message: '系统繁忙，请求失败，请稍后重试！' } })
        case 'GetCaseList':
          return saveCaseAttempts > 0
            ? Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [{ apply_case_id: 'ac-1', case_volume: 'PA26318888CN', customer_volume: 'P20260411' }] })
            : Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
        case 'GetFileList':
          return uploadAttempts > 0
            ? Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [{ file_name: '交底书.docx' }] })
            : Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
        default:
          return Response.json({ ClientInfo: { IsLogin: true, Status: true } })
      }
    })

    const recovered = await runQihu360EasyCreateProposalPageWorld(
      samplePayload,
      { name: '交底书.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', base64: btoa('doc-content') },
      null,
      searchParams
    )
    expect(recovered.status).toBe('created')
    expect(recovered.caseVolume).toBe('PA26318888CN')
    expect(saveCaseAttempts).toBe(1)
    expect(uploadAttempts).toBe(1)
    expect(recovered.steps.some(s => s.name === '保存子案回查' && s.ok)).toBe(true)
    expect(recovered.steps.some(s => s.name === '上传技术交底书回查' && s.ok)).toBe(true)

    // Handler retries transient attachment download failure before writing to EASY
    let dlCalls = 0
    const handler = createQihu360ProposalAutomationHandler({
      extensionId: 'ext-id',
      journal: createMemoryJournal(),
      getConnectionContext: () => ({
        sessionStatus: 'authenticated',
        easyTabId: 10,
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
      executeScript: vi.fn(async () => [{
        result: {
          managerNo: 'P20260411',
          status: 'created',
          steps: [],
          finishedAt: new Date().toISOString(),
          applyId: '22222222-2222-4222-8222-222222222222',
          caseVolume: 'PA26318888CN',
          writeStarted: true,
          retryable: false,
        },
      }]),
      downloadAttachment: async (_id, name) => {
        dlCalls += 1
        if (dlCalls === 1) throw new Error('network timeout')
        return { name, mimeType: 'application/octet-stream', base64: btoa('ok') }
      },
    })
    const sender = { id: 'ext-id', url: 'chrome-extension://ext-id/app.html#/workflow' } as chrome.runtime.MessageSender
    const res = await handler({ channel: QIHU360_PROPOSAL_CHANNEL, action: 'executeProposal', payload: samplePayload }, sender)
    expect(res).toMatchObject({ ok: true })
    expect(dlCalls).toBe(2)
  })

  it('reuses existing subcase via HAR-aligned GetCaseList colsel on resume without calling SaveApplyCase', async () => {
    const calls: string[] = []
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.includes('UploadFile.ashx')) {
        calls.push('MUpload')
        return new Response('True')
      }
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      calls.push(params.Call || url)
      switch (params.Call) {
        case 'LoadCustomer':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, customer: [{ id: 'cust-360', name: '360-奇虎' }] })
        case 'IPGetBasicData':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, case_type: [{ id: '31D1A147-2931-43B5-94AE-B72B1525BA8A', text: '专利' }] })
        case 'Initalization':
          return Response.json({
            ClientInfo: { IsLogin: true, Status: true },
            CtrlProc: [{ value: '6DD56B2B-1E1A-4E8B-9AC0-760CD305506A', text_zh_cn: '新申请' }],
            ApplyType: [{ value: '6A637B44-8DBC-462B-9B6A-09B19B94BC42', text_zh_cn: '发明' }],
          })
        case 'LoadBusinessType':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, BusinessType: [{ value: '05E75F37-60F5-44E1-8B57-456AC8B4CFF7', text_zh_cn: '普通新申请' }] })
        case 'GetUserInfo':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, UserInfo: [] })
        case 'LoadFileTypeByCaseType':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, Result: [{ id: 'ft-jds', text: '技术交底书' }] })
        case 'GetCaseContact':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [{ contact_name: '张行素' }] })
        case 'GetCaseApplicant':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [{ applicant_name_cn: '北京奇虎科技有限公司' }] })
        case 'GetCaseInventor':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [{ inventor_name_cn: '童嘉' }] })
        case 'GetCaseList':
          // Simulate EASY requiring HAR colsel & no searchKey
          if (!params.colsel || 'searchKey' in params) {
            return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
          }
          return Response.json({
            ClientInfo: { IsLogin: true, Status: true },
            TableRows: [{ apply_case_id: 'ac-existing', case_volume: 'PA26117112CND', customer_volume: 'P20260411' }],
          })
        case 'GetFileList':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
        case 'UpdatePatentInfo':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
        default:
          return Response.json({ ClientInfo: { IsLogin: true, Status: true } })
      }
    })

    const receipt = await runQihu360EasyCreateProposalPageWorld(
      samplePayload,
      { name: '交底书.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', base64: btoa('doc-content') },
      { applyId: 'BE94F72F-BF7E-4F60-A996-F37F9E25C977' }
    )
    expect(receipt.status).toBe('created')
    expect(receipt.caseVolume).toBe('PA26117112CND')
    expect(calls).not.toContain('InitNewApplyCase')
    expect(calls).not.toContain('SaveApplyCase')
    expect(calls).toContain('MUpload')
    expect(calls).toContain('UpdatePatentInfo')
  })

  it('enforces exact duplicate check, write switch gate, and WAL idempotency', async () => {
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'GetSearchFiles') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          TableRowsCount: 2,
          TableRows: [
            { case_volume_customer: 'P20260411-OTHER' },
            { case_volume_customer: 'P20260411' },
          ],
        })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true } })
    })
    const dup = await runQihu360EasyCreateProposalPageWorld(samplePayload, null)
    expect(dup.status).toBe('already_submitted')

    // Non-exact rows from other customers/prefixes must NOT trigger false duplicate hit
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'GetSearchFiles') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          TableRowsCount: 1,
          TableRows: [{ case_volume_customer: 'P20260411-OTHER' }],
        })
      }
      if (params.Call === 'GetGUID') {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true }, NEWGUID: '' })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true } })
    })
    const notDup = await runQihu360EasyCreateProposalPageWorld(samplePayload, null)
    expect(notDup.status).not.toBe('already_submitted')
    expect(notDup.failedStep).toBe('生成提案GUID')

    let writeOpen = false
    const executeScript = vi.fn(async () => [{
      result: {
        managerNo: 'P20260411',
        status: 'created',
        steps: [],
        finishedAt: new Date().toISOString(),
        applyId: '11111111-1111-4111-8111-111111111111',
        caseVolume: 'PA26319999CN',
        writeStarted: true,
        retryable: false,
      },
    }])
    const handler = createQihu360ProposalAutomationHandler({
      extensionId: 'ext-id',
      journal: createMemoryJournal(),
      getConnectionContext: () => ({
        sessionStatus: 'authenticated',
        easyTabId: 10,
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
      executeScript,
      downloadAttachment: async (_id, name) => ({ name, mimeType: 'application/octet-stream', base64: btoa('x') }),
    })
    const sender = { id: 'ext-id', url: 'chrome-extension://ext-id/app.html#/workflow' } as chrome.runtime.MessageSender

    const blocked = await handler({ channel: QIHU360_PROPOSAL_CHANNEL, action: 'executeProposal', payload: samplePayload }, sender)
    expect(blocked).toMatchObject({ ok: false })
    expect(executeScript).not.toHaveBeenCalled()

    writeOpen = true
    const first = await handler({ channel: QIHU360_PROPOSAL_CHANNEL, action: 'executeProposal', payload: samplePayload }, sender)
    expect(first).toMatchObject({ ok: true })
    const second = await handler({ channel: QIHU360_PROPOSAL_CHANNEL, action: 'executeProposal', payload: samplePayload }, sender)
    expect(second).toMatchObject({ ok: false })
    expect(executeScript).toHaveBeenCalledTimes(1)
  })
})

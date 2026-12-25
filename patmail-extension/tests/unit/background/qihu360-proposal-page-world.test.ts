import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  confirm360OaDelegation,
  formatDotNetDateTimeShanghai,
  normalize360PersonName,
} from '../../../src/api/qihu360-proposal-oa'
import {
  buildQihu360EasyDuplicateSearchParams,
  createQihu360ProposalAutomationHandler,
  runQihu360EasyCreateProposalPageWorld,
  runQihu360EasyDiscoverProposalPageWorld,
  runQihu360EasyListUndertakersPageWorld,
  runQihu360EasyLookupHandlerPageWorld,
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

  it('creates a 360 proposal with dynamic dicts (许峰 / 新申请), encoded XML, subcase, upload, and final UpdatePatentInfo', async () => {
    const calls: string[] = []
    let savedCaseElement = ''
    let savedCaseParams: Record<string, string> = {}
    let savedUndertakerParams: Record<string, string> = {}
    let initParams: Record<string, string> = {}
    let searchContactParams: Record<string, string> = {}
    let searchInventorParams: Record<string, string> = {}
    let selectApplicantParams: Record<string, string> = {}
    let saveContactParams: Record<string, string> = {}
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
        case 'GetProcessByTypeAP':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRowsCount: 0, TableRows: [] })
        case 'GetGUID':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, NEWGUID: '74D91DCB-0D37-46F6-A5A0-9B826C5D9A55' })
        case 'LoadCustomer':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, customer: [{ id: 'cust-360', name: '360-奇虎' }] })
        case 'IPGetBasicData':
          return Response.json({
            ClientInfo: { IsLogin: true, Status: true },
            CaseType: [{ case_type_id: '31D1A147-2931-43B5-94AE-B72B1525BA8A', case_type_code: 'P', case_type: '专利' }],
          })
        case 'Initalization':
          initParams = params
          return Response.json({
            ClientInfo: { IsLogin: true, Status: true },
            CtrlProc: [{ ctrl_proc_id: 'cp-new-app', ctrl_proc: '新申请', case_type_id: '31D1A147-2931-43B5-94AE-B72B1525BA8A' }],
            ApplyType: [{ apply_type_id: '6A637B44-8DBC-462B-9B6A-09B19B94BC42', apply_type: '发明', case_type_id: '31D1A147-2931-43B5-94AE-B72B1525BA8A' }],
          })
        case 'LoadBusinessType':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, businesstype: [{ id: '05E75F37-60F5-44E1-8B57-456AC8B4CFF7', code: 'CP', name: '普通新申请' }] })
        case 'GetUserInfo':
          return Response.json({
            ClientInfo: { IsLogin: true, Status: true },
            UserList: [
              { id: 'u-xf', name: '许峰', dept_id: 'dept-xf' },
              { id: 'u-wyf', name: '王艳飞', dept_id: 'dept-wyf' },
            ],
          })
        case 'LoadFileTypeByCaseType':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, FileType: [{ id: 'ft-jds', name: '技术交底书' }] })
        case 'ContactInit':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, contacttype: [{ value: 'ct-ipr', text_zh_cn: 'IPR经办人' }] })
        case 'SaveApplyInfo':
        case 'AddContact':
        case 'AddApplicant':
        case 'AddInventor':
        case 'SaveAgent':
        case 'SaveRelation':
        case 'UpdatePatentInfo':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
        case 'SaveUndertaker':
          savedUndertakerParams = params
          return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
        case 'GetPatentData':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, a_apply_info: [{ apply_id: '74D91DCB-0D37-46F6-A5A0-9B826C5D9A55' }] })
        case 'GetCaseContact':
        case 'GetCaseApplicant':
        case 'GetCaseInventor':
        case 'GetFileList':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
        case 'SearchContact':
          searchContactParams = params
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
        case 'SearchInevntor':
          searchInventorParams = params
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
        case 'SaveContactInfo':
          saveContactParams = params
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, ContactInfo: [{ contact_id: 'ct-1' }] })
        case 'Selectapplicant':
          selectApplicantParams = params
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
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, DeptInfo: { dept_id: 'dept-1' } })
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
    expect(initParams.case_type_id).toBe('31D1A147-2931-43B5-94AE-B72B1525BA8A')
    expect(savedUndertakerParams.Undertaker).toBe('u-xf')
    expect(searchContactParams.cust_id).toBe('cust-360')
    expect(searchContactParams.SearchKey).toBe('张行素')
    expect(saveContactParams.contact_type).toBe('ct-ipr')
    expect(saveContactParams.contact_address_cn).toBe('/')
    expect(selectApplicantParams.cust_id).toBe('cust-360')
    expect(selectApplicantParams.SearchKey).toBe('北京奇虎科技有限公司')
    expect(searchInventorParams.cust_id).toBe('cust-360')
    expect(searchInventorParams.SearchKey).toBe('童嘉')
    expect(savedCaseParams.agency_fee_rule).toBe('AX')
    expect(savedCaseParams.flow_user).toBe('')
    expect(savedCaseParams.agency_dept_head_id).toBe('')
    expect(savedCaseElement).toContain('&lt;charge_dept_id&gt;dept-1&lt;/charge_dept_id&gt;')
    expect(savedCaseElement).toContain('&lt;ctrl_proc_id&gt;cp-new-app&lt;/ctrl_proc_id&gt;')
    expect(savedCaseElement).toContain('&lt;is_allocate&gt;true&lt;/is_allocate&gt;')
    expect(savedCaseElement).toContain('&lt;is_fee_reduce&gt;true&lt;/is_fee_reduce&gt;')
    expect(savedCaseElement).toContain('&lt;fee_reduce_stage&gt;a&lt;/fee_reduce_stage&gt;')
    expect(savedCaseElement).toContain('&lt;customer_volume&gt;P20260411&lt;/customer_volume&gt;')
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
        case 'GetProcessByTypeAP':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRowsCount: 0, TableRows: [] })
        case 'GetGUID':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, NEWGUID: '74D91DCB-0D37-46F6-A5A0-9B826C5D9A55' })
        case 'LoadCustomer':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, customer: [{ id: 'cust-360', name: '360-奇虎' }] })
        case 'IPGetBasicData':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, CaseType: [{ case_type_id: '31D1A147-2931-43B5-94AE-B72B1525BA8A', case_type_code: 'P', case_type: '专利' }] })
        case 'Initalization':
          return Response.json({
            ClientInfo: { IsLogin: true, Status: true },
            CtrlProc: [{ ctrl_proc_id: '6DD56B2B-1E1A-4E8B-9AC0-760CD305506A', ctrl_proc: '新申请' }],
            ApplyType: [{ apply_type_id: '6A637B44-8DBC-462B-9B6A-09B19B94BC42', apply_type: '发明' }],
          })
        case 'LoadBusinessType':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, businesstype: [{ id: '05E75F37-60F5-44E1-8B57-456AC8B4CFF7', code: 'CP', name: '普通新申请' }] })
        case 'GetUserInfo':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, UserList: [{ id: 'u-xf', name: '许峰', dept_id: 'dept-xf' }] })
        case 'GetUserDeptInfo':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, DeptInfo: { dept_id: 'dept-xf' } })
        case 'GetPatentData':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, a_apply_info: [{ apply_id: '74D91DCB-0D37-46F6-A5A0-9B826C5D9A55' }] })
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
    expect(savedCaseElement).toContain('&lt;is_fee_reduce&gt;false&lt;/is_fee_reduce&gt;')
    expect(savedCaseElement).toContain('&lt;fee_reduce_stage&gt;&lt;/fee_reduce_stage&gt;')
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
        case 'GetProcessByTypeAP':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRowsCount: 0, TableRows: [] })
        case 'GetGUID':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, NEWGUID: '74D91DCB-0D37-46F6-A5A0-9B826C5D9A55' })
        case 'LoadCustomer':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, customer: [{ id: 'cust-360', name: '360-奇虎' }] })
        case 'IPGetBasicData':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, CaseType: [{ case_type_id: '31D1A147-2931-43B5-94AE-B72B1525BA8A', case_type_code: 'P', case_type: '专利' }] })
        case 'Initalization':
          return Response.json({
            ClientInfo: { IsLogin: true, Status: true },
            CtrlProc: [{ ctrl_proc_id: '6DD56B2B-1E1A-4E8B-9AC0-760CD305506A', ctrl_proc: '新申请' }],
            ApplyType: [{ apply_type_id: '6A637B44-8DBC-462B-9B6A-09B19B94BC42', apply_type: '发明' }],
          })
        case 'LoadBusinessType':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, businesstype: [{ id: '05E75F37-60F5-44E1-8B57-456AC8B4CFF7', code: 'CP', name: '普通新申请' }] })
        case 'GetUserInfo':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, UserList: [{ id: 'u-xf', name: '许峰', dept_id: 'dept-xf' }] })
        case 'GetUserDeptInfo':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, DeptInfo: { dept_id: 'dept-xf' } })
        case 'GetPatentData':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, a_apply_info: [{ apply_id: '74D91DCB-0D37-46F6-A5A0-9B826C5D9A55' }] })
        case 'LoadFileTypeByCaseType':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, FileType: [{ id: 'ft-jds', name: '技术交底书' }] })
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
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, CaseType: [{ case_type_id: '31D1A147-2931-43B5-94AE-B72B1525BA8A', case_type_code: 'P', case_type: '专利' }] })
        case 'Initalization':
          return Response.json({
            ClientInfo: { IsLogin: true, Status: true },
            CtrlProc: [{ ctrl_proc_id: '6DD56B2B-1E1A-4E8B-9AC0-760CD305506A', ctrl_proc: '新申请' }],
            ApplyType: [{ apply_type_id: '6A637B44-8DBC-462B-9B6A-09B19B94BC42', apply_type: '发明' }],
          })
        case 'LoadBusinessType':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, businesstype: [{ id: '05E75F37-60F5-44E1-8B57-456AC8B4CFF7', code: 'CP', name: '普通新申请' }] })
        case 'GetUserInfo':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, UserList: [{ id: 'u-xf', name: '许峰', dept_id: 'dept-xf' }] })
        case 'GetPatentData':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, a_apply_info: [{ apply_id: 'BE94F72F-BF7E-4F60-A996-F37F9E25C977' }] })
        case 'LoadFileTypeByCaseType':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, FileType: [{ id: 'ft-jds', name: '技术交底书' }] })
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

  it('normalizes 360 person names and converts /Date(...)/ to UTC+8 datetime string', () => {
    expect(normalize360PersonName('王艳飞(wangyanfei)')).toBe('王艳飞')
    expect(normalize360PersonName(' 王 艳飞 （wyf） ')).toBe('王艳飞')
    // 1801152000000 ms = 2027-01-28T16:00:00.000Z = 2027-01-29 00:00:00.000 in UTC+8
    expect(formatDotNetDateTimeShanghai('/Date(1801152000000)/')).toBe('2027-01-29 00:00:00.000')
    expect(formatDotNetDateTimeShanghai('plain')).toBe('plain')
  })

  it('confirms 360 delegation when handler matches attorney and blocks on mismatch', async () => {
    let submittedOfficeNo = ''
    let submittedDate = ''
    let submittedCmdId = ''
    let submitCount = 0
    let currentOfficeNo: string | null = null

    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const p = new URLSearchParams(typeof init?.body === 'string' ? init.body : '')
      const funcCode = p.get('funcCode')
      const parms = JSON.parse(p.get('parms') || '[]') as string[]
      if (funcCode === '010501:000005K17DGJR0000A00') {
        return Response.json({
          currentTask: { NAME: '代理机构确认撰写委托' },
          currentCmds: [{ ID: 'CMD-OK', CMDTYPE: '2', CMDDIS: '确认委托' }],
        })
      }
      if (funcCode === '010501:000005OMRX5WV0000A00') {
        return Response.json({
          data: {
            Data: [{
              State: 0,
              ID: 'DATA-1',
              MANAGERNO: 'P20260412',
              ATTORNEYNAME: '王艳飞',
              OFFICEMNGNO: currentOfficeNo,
              DELIVERDATE: '/Date(1801152000000)/',
            }],
          },
        })
      }
      if (funcCode === '010501:000005PL6C70I0000A00') {
        return Response.json({ Data: [] })
      }
      if (funcCode === '010501:000005OWWN1ID0000A00') {
        submitCount += 1
        const tableObj = JSON.parse(parms[0]) as { TableName: string; Data: Array<Record<string, unknown>> }
        const row = tableObj.Data[0]
        submittedOfficeNo = typeof row.OFFICEMNGNO === 'string' ? row.OFFICEMNGNO : ''
        submittedDate = typeof row.DELIVERDATE === 'string' ? row.DELIVERDATE : ''
        const cmdObj = JSON.parse(parms[2]) as { CmdId?: unknown }
        submittedCmdId = typeof cmdObj.CmdId === 'string' ? cmdObj.CmdId : ''
        currentOfficeNo = submittedOfficeNo
        return Response.json('代理人撰写初稿')
      }
      return Response.json({})
    })

    const mismatch = await confirm360OaDelegation({
      dataId: 'DATA-1',
      wfOInsId: 'WF-1',
      managerNo: 'P20260412',
      caseVolume: 'PA26117111CND',
      easyHandler: '张三',
    })
    expect(mismatch.ok).toBe(false)
    expect(mismatch.mismatch).toBe(true)
    expect(submitCount).toBe(0)

    const okRes = await confirm360OaDelegation({
      dataId: 'DATA-1',
      wfOInsId: 'WF-1',
      managerNo: 'P20260412',
      caseVolume: 'PA26117111CND',
      easyHandler: '王艳飞',
    })
    expect(okRes.ok).toBe(true)
    expect(okRes.confirmed).toBe(true)
    expect(okRes.nextNode).toBe('代理人撰写初稿')
    expect(submitCount).toBe(1)
    expect(submittedOfficeNo).toBe('PA26117111CND')
    expect(submittedDate).toBe('2027-01-29 00:00:00.000')
    expect(submittedCmdId).toBe('CMD-OK')
  })

  it('looks up EASY handler from GetProcList (skipping 开卷) and falls back to GetCaseList', async () => {
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const p = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (p.Call === 'GetSearchFiles') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          TableRows: [{ case_id: 'CID-1', case_volume: 'PA26117111CND', case_volume_customer: 'P20260412' }],
        })
      }
      if (p.Call === 'GetProcList') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          TableRows: [
            { ctrl_proc: '开卷', proc_type: '', pics: '陶玲' },
            { ctrl_proc: '新申请', proc_type: 'OM', pics: '王艳飞', market_case_volume: 'PA26117111CND' },
          ],
        })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
    })

    const res1 = await runQihu360EasyLookupHandlerPageWorld('P20260412', '')
    expect(res1).toEqual({
      ok: true,
      caseVolume: 'PA26117111CND',
      easyHandler: '王艳飞',
      source: 'case_proc',
    })

    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const p = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (p.Call === 'GetSearchFiles') {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
      }
      if (p.Call === 'GetCaseList') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          TableRows: [{ case_volume: 'PA26117111CND', customer_volume: 'P20260412', pic: '王艳飞' }],
        })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
    })

    const res2 = await runQihu360EasyLookupHandlerPageWorld('P20260412', 'APPLY-1')
    expect(res2).toEqual({
      ok: true,
      caseVolume: 'PA26117111CND',
      easyHandler: '王艳飞',
      source: 'proposal_case',
    })
  })

  it('protects confirmDelegate with write switch and WAL, releasing lock on mismatch', async () => {
    let writeOpen = false
    let easyHandler = '张三'
    const confirmOaDelegation = vi.fn(async (params: { managerNo: string; caseVolume: string; easyHandler: string }) => {
      if (params.easyHandler !== '王艳飞') {
        return {
          ok: false,
          mismatch: true,
          pendingVerification: false,
          managerNo: params.managerNo,
          caseVolume: params.caseVolume,
          easyHandler: params.easyHandler,
          attorneyName: '王艳飞',
          error: '处理人不一致',
        }
      }
      return {
        ok: true,
        confirmed: true,
        managerNo: params.managerNo,
        caseVolume: params.caseVolume,
        easyHandler: params.easyHandler,
        attorneyName: '王艳飞',
        nextNode: '代理人撰写初稿',
      }
    })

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
      executeScript: async () => [{ result: { ok: true, caseVolume: 'PA26117111CND', easyHandler, source: 'case_proc' } }],
      confirmOaDelegation,
    })
    const sender = { id: 'ext-id', url: 'chrome-extension://ext-id/app.html#/workflow' } as chrome.runtime.MessageSender
    const msg = {
      channel: QIHU360_PROPOSAL_CHANNEL,
      action: 'confirmDelegate',
      dataId: 'DATA-1',
      wfOInsId: 'WF-1',
      managerNo: 'P20260412',
      attorneyName: '王艳飞',
    }

    // Blocked when write switch is closed
    const closedRes = await handler(msg, sender)
    expect(closedRes).toMatchObject({ ok: false })
    expect(confirmOaDelegation).not.toHaveBeenCalled()

    // Mismatch releases WAL (not-sent) so retry is allowed after correction
    writeOpen = true
    const mismatchRes = await handler(msg, sender)
    expect(mismatchRes).toMatchObject({ ok: false, mismatch: true })

    // Retry after handler matches completes WAL and syncWalStates exposes delegateConfirmed
    easyHandler = '王艳飞'
    const okRes = await handler(msg, sender)
    expect(okRes).toMatchObject({ ok: true, confirmed: true, nextNode: '代理人撰写初稿' })

    const synced = await handler({
      channel: QIHU360_PROPOSAL_CHANNEL,
      action: 'syncWalStates',
      managerNos: ['P20260412'],
    }, sender) as { ok: boolean; receipts: Record<string, { delegateConfirmed?: boolean; caseVolume?: string }> }
    expect(synced.ok).toBe(true)
    expect(synced.receipts.P20260412?.delegateConfirmed).toBe(true)
    expect(synced.receipts.P20260412?.caseVolume).toBe('PA26117111CND')
  })

  it('recovers pending confirmDelegate WAL when remote is still unwritten at confirm node', async () => {
    let attempts = 0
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
      executeScript: async () => [{ result: { ok: true, caseVolume: 'PA26117111CND', easyHandler: '王艳飞', source: 'case_proc' } }],
      readOaDetail: async () => ({ detailRow: { OFFICEMNGNO: '' }, attachments: [] }),
      readOaWorkflowInfo: async () => ({ currentTask: { NAME: '代理机构确认撰写委托' } }),
      confirmOaDelegation: async params => {
        attempts += 1
        if (attempts === 1) {
          return {
            ok: false,
            pendingVerification: true,
            managerNo: params.managerNo,
            caseVolume: params.caseVolume,
            easyHandler: params.easyHandler,
            attorneyName: '王艳飞',
            error: '网络超时',
          }
        }
        return {
          ok: true,
          confirmed: true,
          managerNo: params.managerNo,
          caseVolume: params.caseVolume,
          easyHandler: params.easyHandler,
          attorneyName: '王艳飞',
          nextNode: '代理人撰写初稿',
        }
      },
    })
    const sender = { id: 'ext-id', url: 'chrome-extension://ext-id/app.html#/workflow' } as chrome.runtime.MessageSender
    const msg = {
      channel: QIHU360_PROPOSAL_CHANNEL,
      action: 'confirmDelegate',
      dataId: 'DATA-2',
      wfOInsId: 'WF-2',
      managerNo: 'P20260413',
      attorneyName: '王艳飞',
    }

    const first = await handler(msg, sender)
    expect(first).toMatchObject({ ok: false, pendingVerification: true })

    const second = await handler(msg, sender)
    expect(second).toMatchObject({ ok: true, confirmed: true, nextNode: '代理人撰写初稿' })
    expect(attempts).toBe(2)
  })

  it('settles pending confirmDelegate WAL idempotently when remote OFFICEMNGNO already matches', async () => {
    let attempts = 0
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
      executeScript: async () => [{ result: { ok: true, caseVolume: 'PA26117119CND', easyHandler: '王艳飞', source: 'case_proc' } }],
      readOaDetail: async () => ({ detailRow: { OFFICEMNGNO: 'PA26117119CND' }, attachments: [] }),
      readOaWorkflowInfo: async () => ({ currentTask: { NAME: '代理人撰写初稿' } }),
      confirmOaDelegation: async params => {
        attempts += 1
        if (attempts === 1) {
          return {
            ok: false,
            pendingVerification: true,
            managerNo: params.managerNo,
            caseVolume: params.caseVolume,
            easyHandler: params.easyHandler,
            attorneyName: '王艳飞',
            error: '响应中断',
          }
        }
        return {
          ok: true,
          confirmed: true,
          alreadyConfirmed: true,
          managerNo: params.managerNo,
          caseVolume: params.caseVolume,
          easyHandler: params.easyHandler,
          attorneyName: '王艳飞',
          nextNode: '代理人撰写初稿',
        }
      },
    })
    const sender = { id: 'ext-id', url: 'chrome-extension://ext-id/app.html#/workflow' } as chrome.runtime.MessageSender
    const msg = {
      channel: QIHU360_PROPOSAL_CHANNEL,
      action: 'confirmDelegate',
      dataId: 'DATA-3',
      wfOInsId: 'WF-3',
      managerNo: 'P20260414',
      attorneyName: '王艳飞',
    }

    const first = await handler(msg, sender)
    expect(first).toMatchObject({ ok: false, pendingVerification: true })

    const second = await handler(msg, sender)
    expect(second).toMatchObject({ ok: true, confirmed: true, alreadyConfirmed: true, nextNode: '代理人撰写初稿' })

    const synced = await handler({
      channel: QIHU360_PROPOSAL_CHANNEL,
      action: 'syncWalStates',
      managerNos: ['P20260414'],
    }, sender) as { ok: boolean; receipts: Record<string, { delegateConfirmed?: boolean; caseVolume?: string }> }
    expect(synced.ok).toBe(true)
    expect(synced.receipts.P20260414?.delegateConfirmed).toBe(true)
    expect(synced.receipts.P20260414?.caseVolume).toBe('PA26117119CND')
  })

  it('cancels an in-flight listOaDelegations request via cancelListOaDelegations', async () => {
    let listSignal: AbortSignal | undefined
    const handler = createQihu360ProposalAutomationHandler({
      extensionId: 'ext-id',
      journal: createMemoryJournal(),
      getConnectionContext: () => ({
        sessionStatus: 'authenticated',
        easyTabId: 1,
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
      executeScript: vi.fn(async () => []),
      listOaTasks: async (_scope, _pageSize, signal) => {
        listSignal = signal
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('已停止执行')), { once: true })
        })
      },
    })
    const sender = { id: 'ext-id', url: 'chrome-extension://ext-id/app.html#/workflow' } as chrome.runtime.MessageSender
    const pending = handler({ channel: QIHU360_PROPOSAL_CHANNEL, action: 'listOaDelegations', scope: 'confirm_delegate' }, sender)
    await Promise.resolve()
    const cancelRes = await handler({ channel: QIHU360_PROPOSAL_CHANNEL, action: 'cancelListOaDelegations' }, sender)
    expect(cancelRes).toEqual({ ok: true })
    expect(listSignal?.aborted).toBe(true)
    const res = await pending
    expect(res).toMatchObject({ ok: false, error: '已取消拉取 360 OA 委托。' })
  })

  it('supersedes an earlier listOaDelegations call when a new one starts', async () => {
    let callCount = 0
    let firstSignal: AbortSignal | undefined
    const handler = createQihu360ProposalAutomationHandler({
      extensionId: 'ext-id',
      journal: createMemoryJournal(),
      getConnectionContext: () => ({
        sessionStatus: 'authenticated',
        easyTabId: 1,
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
      executeScript: vi.fn(async () => []),
      listOaTasks: async (_scope, _pageSize, signal) => {
        callCount += 1
        if (callCount === 1) {
          firstSignal = signal
          return new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(new Error('已停止执行')), { once: true })
          })
        }
        return []
      },
    })
    const sender = { id: 'ext-id', url: 'chrome-extension://ext-id/app.html#/workflow' } as chrome.runtime.MessageSender
    const first = handler({ channel: QIHU360_PROPOSAL_CHANNEL, action: 'listOaDelegations', scope: 'confirm_delegate' }, sender)
    await Promise.resolve()
    const second = await handler({ channel: QIHU360_PROPOSAL_CHANNEL, action: 'listOaDelegations', scope: 'confirm_delegate' }, sender)
    expect(firstSignal?.aborted).toBe(true)
    expect(second).toMatchObject({ ok: true, items: [] })
    expect(await first).toMatchObject({ ok: false, error: '已取消拉取 360 OA 委托。' })
  })

  it('caps listOaDelegations detail reads at concurrency 2', async () => {
    let active = 0
    let peak = 0
    const handler = createQihu360ProposalAutomationHandler({
      extensionId: 'ext-id',
      journal: createMemoryJournal(),
      getConnectionContext: () => ({
        sessionStatus: 'authenticated',
        easyTabId: 1,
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
      executeScript: vi.fn(async () => []),
      listOaTasks: async () => [
        { DATAID: 'd1', 'DATAID.MANAGERNO': 'P1' },
        { DATAID: 'd2', 'DATAID.MANAGERNO': 'P2' },
        { DATAID: 'd3', 'DATAID.MANAGERNO': 'P3' },
        { DATAID: 'd4', 'DATAID.MANAGERNO': 'P4' },
        { DATAID: 'd5', 'DATAID.MANAGERNO': 'P5' },
      ],
      readOaDetail: async () => {
        active += 1
        peak = Math.max(peak, active)
        await new Promise(r => setTimeout(r, 20))
        active -= 1
        return { detailRow: null, attachments: [] }
      },
    })
    const sender = { id: 'ext-id', url: 'chrome-extension://ext-id/app.html#/workflow' } as chrome.runtime.MessageSender
    const res = await handler({ channel: QIHU360_PROPOSAL_CHANNEL, action: 'listOaDelegations', scope: 'confirm_delegate' }, sender)
    expect(res).toMatchObject({ ok: true, totalTasks: 5 })
    expect(peak).toBeLessThanOrEqual(2)
  })

  it('blocks before writing when undertaker or ctrl_proc 新申请 is missing from EASY dicts', async () => {
    const calls: string[] = []
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      calls.push(params.Call || '')
      switch (params.Call) {
        case 'GetSearchFiles':
        case 'GetProcessByTypeAP':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
        case 'GetGUID':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, NEWGUID: '74D91DCB-0D37-46F6-A5A0-9B826C5D9A55' })
        case 'IPGetBasicData':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, CaseType: [{ case_type_id: 'ct-p', case_type_code: 'P', case_type: '专利' }] })
        case 'LoadCustomer':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, customer: [{ id: 'cust-360', name: '360-奇虎' }] })
        case 'Initalization':
          return Response.json({
            ClientInfo: { IsLogin: true, Status: true },
            CtrlProc: [{ ctrl_proc_id: 'cp-other', ctrl_proc: '案前检索' }],
            ApplyType: [{ apply_type_id: 'at-inv', apply_type: '发明' }],
          })
        case 'LoadBusinessType':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, businesstype: [{ id: 'bt-cp', code: 'CP', name: '普通新申请' }] })
        case 'GetUserInfo':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, UserList: [{ id: 'u-xf', name: '许峰' }] })
        default:
          return Response.json({ ClientInfo: { IsLogin: true, Status: true } })
      }
    })
    const missingProc = await runQihu360EasyCreateProposalPageWorld(samplePayload, null)
    expect(missingProc.status).toBe('failed')
    expect(missingProc.writeStarted).toBe(false)
    expect(missingProc.failedStep).toBe('加载处理事项字典')
    expect(calls).not.toContain('SaveApplyInfo')

    // Missing undertaker 许峰
    calls.length = 0
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      calls.push(params.Call || '')
      switch (params.Call) {
        case 'GetSearchFiles':
        case 'GetProcessByTypeAP':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
        case 'GetGUID':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, NEWGUID: '74D91DCB-0D37-46F6-A5A0-9B826C5D9A55' })
        case 'IPGetBasicData':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, CaseType: [{ case_type_id: 'ct-p', case_type_code: 'P', case_type: '专利' }] })
        case 'LoadCustomer':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, customer: [{ id: 'cust-360', name: '360-奇虎' }] })
        case 'Initalization':
          return Response.json({
            ClientInfo: { IsLogin: true, Status: true },
            CtrlProc: [{ ctrl_proc_id: 'cp-new', ctrl_proc: '新申请' }],
            ApplyType: [{ apply_type_id: 'at-inv', apply_type: '发明' }],
          })
        case 'LoadBusinessType':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, businesstype: [{ id: 'bt-cp', code: 'CP', name: '普通新申请' }] })
        case 'GetUserInfo':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, UserList: [{ id: 'u-other', name: '张三' }] })
        default:
          return Response.json({ ClientInfo: { IsLogin: true, Status: true } })
      }
    })
    const missingUser = await runQihu360EasyCreateProposalPageWorld(samplePayload, null)
    expect(missingUser.status).toBe('failed')
    expect(missingUser.writeStarted).toBe(false)
    expect(missingUser.failedStep).toBe('加载处理人字典')
    expect(calls).not.toContain('SaveApplyInfo')
  })

  it('blocks duplicate creation when draft box GetProcessByTypeAP matches title', async () => {
    const calls: string[] = []
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      calls.push(params.Call || '')
      if (params.Call === 'GetSearchFiles') {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
      }
      if (params.Call === 'GetProcessByTypeAP') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          TableRows: [{ obj_id: 'draft-apply-1', apply_name: '一种大模型强化学习训练方法' }],
        })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true } })
    })
    const res = await runQihu360EasyCreateProposalPageWorld(samplePayload, null)
    expect(res.status).toBe('pending_verification')
    expect(res.applyId).toBe('draft-apply-1')
    expect(res.canResume).toBe(true)
    expect(calls).not.toContain('SaveApplyInfo')
  })

  it('retries transient busy errors on SaveUndertaker and SaveRelation', async () => {
    let undertakerAttempts = 0
    let relationAttempts = 0
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      switch (params.Call) {
        case 'GetSearchFiles':
        case 'GetProcessByTypeAP':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
        case 'GetGUID':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, NEWGUID: '74D91DCB-0D37-46F6-A5A0-9B826C5D9A55' })
        case 'IPGetBasicData':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, CaseType: [{ case_type_id: 'ct-p', case_type_code: 'P', case_type: '专利' }] })
        case 'LoadCustomer':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, customer: [{ id: 'cust-360', name: '360-奇虎' }] })
        case 'Initalization':
          return Response.json({
            ClientInfo: { IsLogin: true, Status: true },
            CtrlProc: [{ ctrl_proc_id: 'cp-new', ctrl_proc: '新申请' }],
            ApplyType: [{ apply_type_id: 'at-inv', apply_type: '发明' }],
          })
        case 'LoadBusinessType':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, businesstype: [{ id: 'bt-cp', code: 'CP', name: '普通新申请' }] })
        case 'GetUserInfo':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, UserList: [{ id: 'u-xf', name: '许峰', dept_id: 'dept-xf' }] })
        case 'GetUserDeptInfo':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, DeptInfo: { dept_id: 'dept-xf' } })
        case 'GetPatentData':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, a_apply_info: [{ apply_id: '74D91DCB-0D37-46F6-A5A0-9B826C5D9A55' }] })
        case 'SaveUndertaker':
          undertakerAttempts += 1
          if (undertakerAttempts === 1) {
            return Response.json({ ClientInfo: { IsLogin: true, Status: false, Message: '系统繁忙，请稍后重试' } })
          }
          return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
        case 'SaveRelation':
          relationAttempts += 1
          if (relationAttempts === 1) {
            return Response.json({ ClientInfo: { IsLogin: true, Status: false, Message: '系统繁忙，请稍后重试' } })
          }
          return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
        case 'InitNewApplyCase':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, NEWGUID: 'ac-1', GUIDTWO: 'c-1' })
        case 'GetCaseList':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
        case 'GetCaseContact':
        case 'GetCaseApplicant':
        case 'GetCaseInventor':
        case 'SearchContact':
        case 'SearchInevntor':
        case 'GetApplyCaseApplicant':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
        case 'Selectapplicant':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [{ applicant_id: 'app-1', applicant_name_cn: '北京奇虎科技有限公司' }] })
        case 'SaveContactInfo':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, ContactInfo: [{ contact_id: 'ct-1' }] })
        case 'SaveInventorInfo':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, InventorInfo: [{ inventor_id: 'inv-1' }] })
        default:
          return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
      }
    })
    const res = await runQihu360EasyCreateProposalPageWorld(samplePayload, null)
    expect(res.status).toBe('created')
    expect(undertakerAttempts).toBe(2)
    expect(relationAttempts).toBe(2)
  })

  it('lists undertakers from UserList and repairs WAL in verifyProposal for complete and partial states', async () => {
    globalThis.fetch = vi.fn(async () =>
      Response.json({
        ClientInfo: { IsLogin: true, Status: true },
        UserList: [
          { id: 'u-1', name: '晏波', dept_id: 'd-1', dept_name: '综合管理部' },
          { id: 'u-2', name: '晏波', dept_id: 'd-1' },
          { id: 'u-3', name: '王艳飞', dept_id: 'd-2' },
        ],
      })
    )
    const usersReply = await runQihu360EasyListUndertakersPageWorld()
    expect(usersReply).toEqual({
      ok: true,
      users: [
        { id: 'u-1', name: '晏波', deptId: 'd-1', deptName: '综合管理部' },
        { id: 'u-3', name: '王艳飞', deptId: 'd-2' },
      ],
    })

    const journal = createMemoryJournal()
    let mode: 'complete' | 'partial' = 'partial'
    const handler = createQihu360ProposalAutomationHandler({
      extensionId: 'ext-id',
      journal,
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
        result: mode === 'complete'
          ? {
              ok: true,
              state: {
                applyId: 'apply-1',
                proposalExists: true,
                subcase: { applyCaseId: 'ac-1', caseVolume: 'PA26310001CN', customerVolume: 'P20260411' },
                fileNames: ['交底书.docx'],
              },
            }
          : {
              ok: true,
              state: {
                applyId: 'apply-1',
                proposalExists: true,
                subcase: null,
                fileNames: [],
              },
            },
      }]),
    })
    const sender = { id: 'ext-id', url: 'chrome-extension://ext-id/app.html#/workflow' } as chrome.runtime.MessageSender
    const scope = JSON.stringify(['qihu360-proposal', 'http://183.36.43.66:88', 'op1', 'P20260411'])

    const partialRes = await handler(
      { channel: QIHU360_PROPOSAL_CHANNEL, action: 'verifyProposal', managerNo: 'P20260411', applyId: 'apply-1', disclosureFileName: '交底书.docx' },
      sender
    )
    expect(partialRes).toMatchObject({ ok: false, receipt: { originState: 'partial', canResume: true } })
    const partialWal = await journal({ slot: 'workflow-write', scope, op: 'get' })
    expect(partialWal.payload).toMatchObject({
      state: 'pending',
      progress: { writeStarted: true, applyId: 'apply-1', disclosureFileName: '交底书.docx' },
    })

    mode = 'complete'
    const completeRes = await handler(
      { channel: QIHU360_PROPOSAL_CHANNEL, action: 'verifyProposal', managerNo: 'P20260411', applyId: 'apply-1', disclosureFileName: '交底书.docx' },
      sender
    )
    expect(completeRes).toMatchObject({ ok: true, receipt: { status: 'created', originState: 'present' } })
    const completeWal = await journal({ slot: 'workflow-write', scope, op: 'get' })
    expect(completeWal.payload).toMatchObject({
      state: 'completed',
      progress: { phase: 'completed', applyId: 'apply-1', applyCaseId: 'ac-1', caseVolume: 'PA26310001CN' },
    })
  })

  it('recovers verifyProposal without applyId via GetSearchFiles, draft box, or safe WAL unlock', async () => {
    const journal = createMemoryJournal()
    const scope = JSON.stringify(['qihu360-proposal', 'http://183.36.43.66:88', 'op1', 'P20260411'])
    const sender = { id: 'ext-id', url: 'chrome-extension://ext-id/app.html#/workflow' } as chrome.runtime.MessageSender
    const seedPending = () => journal({
      slot: 'workflow-write',
      scope,
      op: 'put',
      expectedRevision: 0,
      payload: { step: 'create-360-proposal', at: Date.now(), state: 'pending', progress: { phase: 'writing', writeStarted: true } },
    })

    // 1) Existing in GetSearchFiles
    await seedPending()
    const handlerExisting = createQihu360ProposalAutomationHandler({
      extensionId: 'ext-id',
      journal,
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
      executeScript: vi.fn(async () => [{ result: { ok: true, kind: 'existing', caseVolume: 'PA26310099CN' } }]),
    })
    const existingRes = await handlerExisting(
      { channel: QIHU360_PROPOSAL_CHANNEL, action: 'verifyProposal', managerNo: 'P20260411', payload: { patentTitle: '测试案' } },
      sender
    )
    expect(existingRes).toMatchObject({ ok: true, receipt: { status: 'already_submitted', caseVolume: 'PA26310099CN' } })
    expect((await journal({ slot: 'workflow-write', scope, op: 'get' })).payload).toMatchObject({ state: 'completed' })

    // 2) Draft hit -> chains into inspect
    const journalDraft = createMemoryJournal()
    let step = 0
    const handlerDraft = createQihu360ProposalAutomationHandler({
      extensionId: 'ext-id',
      journal: journalDraft,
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
      executeScript: vi.fn(async () => {
        step += 1
        if (step === 1) return [{ result: { ok: true, kind: 'draft', applyId: 'draft-123' } }]
        return [{
          result: {
            ok: true,
            state: { applyId: 'draft-123', proposalExists: true, subcase: { applyCaseId: 'ac-9', caseVolume: 'PA26310088CN', customerVolume: 'P20260411' }, fileNames: [] },
          },
        }]
      }),
    })
    const draftRes = await handlerDraft(
      { channel: QIHU360_PROPOSAL_CHANNEL, action: 'verifyProposal', managerNo: 'P20260411', payload: { patentTitle: '测试案' } },
      sender
    )
    expect(step).toBe(2)
    expect(draftRes).toMatchObject({ ok: true, receipt: { status: 'created', applyId: 'draft-123', caseVolume: 'PA26310088CN' } })

    // 3) Absent everywhere -> safely unlocks WAL
    const journalAbsent = createMemoryJournal()
    const handlerAbsent = createQihu360ProposalAutomationHandler({
      extensionId: 'ext-id',
      journal: journalAbsent,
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
      executeScript: vi.fn(async () => [{ result: { ok: true, kind: 'absent' } }]),
    })
    const absentRes = await handlerAbsent(
      { channel: QIHU360_PROPOSAL_CHANNEL, action: 'verifyProposal', managerNo: 'P20260411', payload: { patentTitle: '测试案' } },
      sender
    )
    expect(absentRes).toMatchObject({ ok: true, receipt: { originState: 'removed', confirmedAbsent: true, retryable: true } })
    expect((await journalAbsent({ slot: 'workflow-write', scope, op: 'get' })).payload).toMatchObject({ state: 'not-sent' })

    // Direct discover helper smoke check
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'GetSearchFiles') {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [{ case_volume_customer: 'P20260411', case_volume: 'PA26310077CN' }] })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
    })
    expect(await runQihu360EasyDiscoverProposalPageWorld('P20260411', '测试案')).toEqual({
      ok: true,
      kind: 'existing',
      caseVolume: 'PA26310077CN',
    })
  })

  it('recovers missing contact_id and inventor_id via readback when SaveContactInfo/SaveInventorInfo return Status true without ID', async () => {
    let contactSaved = false
    let inventorSaved = false
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      switch (params.Call) {
        case 'GetSearchFiles':
        case 'GetProcessByTypeAP':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
        case 'GetGUID':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, NEWGUID: '74D91DCB-0D37-46F6-A5A0-9B826C5D9A55' })
        case 'IPGetBasicData':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, CaseType: [{ case_type_id: 'ct-p', case_type_code: 'P', case_type: '专利' }] })
        case 'LoadCustomer':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, customer: [{ id: 'cust-360', name: '360-奇虎' }] })
        case 'Initalization':
          return Response.json({
            ClientInfo: { IsLogin: true, Status: true },
            CtrlProc: [{ ctrl_proc_id: 'cp-new', ctrl_proc: '新申请' }],
            ApplyType: [{ apply_type_id: 'at-inv', apply_type: '发明' }],
          })
        case 'LoadBusinessType':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, businesstype: [{ id: 'bt-cp', code: 'CP', name: '普通新申请' }] })
        case 'GetUserInfo':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, UserList: [{ id: 'u-xf', name: '许峰', dept_id: 'dept-xf' }] })
        case 'GetUserDeptInfo':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, DeptInfo: { dept_id: 'dept-xf' } })
        case 'GetPatentData':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, a_apply_info: [{ apply_id: '74D91DCB-0D37-46F6-A5A0-9B826C5D9A55' }] })
        case 'SaveContactInfo':
          contactSaved = true
          return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
        case 'SearchContact':
          return Response.json({
            ClientInfo: { IsLogin: true, Status: true },
            TableRows: contactSaved ? [{ contact_id: 'ct-readback', contact_name: '张行素' }] : [],
          })
        case 'SaveInventorInfo':
          inventorSaved = true
          return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
        case 'SearchInevntor':
          return Response.json({
            ClientInfo: { IsLogin: true, Status: true },
            TableRows: inventorSaved ? [{ inventor_id: 'inv-readback', inventor_name_cn: '童嘉' }] : [],
          })
        case 'Selectapplicant':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [{ applicant_id: 'app-1', applicant_name_cn: '北京奇虎科技有限公司' }] })
        case 'InitNewApplyCase':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, NEWGUID: 'ac-1', GUIDTWO: 'c-1' })
        case 'GetCaseContact':
        case 'GetCaseApplicant':
        case 'GetCaseInventor':
        case 'GetCaseList':
        case 'GetApplyCaseApplicant':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
        default:
          return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
      }
    })
    const res = await runQihu360EasyCreateProposalPageWorld(samplePayload, null)
    expect(res.status).toBe('created')
    expect(contactSaved).toBe(true)
    expect(inventorSaved).toBe(true)
  })

  it('aborts instead of treating ClientInfo.Status false on GetCaseContact as empty and returns caseVolume on duplicate hit', async () => {
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'GetSearchFiles') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          TableRows: [{ case_volume_customer: 'P20260411', case_volume: 'PA26315555CN' }],
        })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true } })
    })
    const dupRes = await runQihu360EasyCreateProposalPageWorld(samplePayload, null)
    expect(dupRes).toMatchObject({ status: 'already_submitted', caseVolume: 'PA26315555CN' })

    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      switch (params.Call) {
        case 'GetSearchFiles':
        case 'GetProcessByTypeAP':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
        case 'GetGUID':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, NEWGUID: '74D91DCB-0D37-46F6-A5A0-9B826C5D9A55' })
        case 'IPGetBasicData':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, CaseType: [{ case_type_id: 'ct-p', case_type_code: 'P', case_type: '专利' }] })
        case 'LoadCustomer':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, customer: [{ id: 'cust-360', name: '360-奇虎' }] })
        case 'Initalization':
          return Response.json({
            ClientInfo: { IsLogin: true, Status: true },
            CtrlProc: [{ ctrl_proc_id: 'cp-new', ctrl_proc: '新申请' }],
            ApplyType: [{ apply_type_id: 'at-inv', apply_type: '发明' }],
          })
        case 'LoadBusinessType':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, businesstype: [{ id: 'bt-cp', code: 'CP', name: '普通新申请' }] })
        case 'GetUserInfo':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, UserList: [{ id: 'u-xf', name: '许峰', dept_id: 'dept-xf' }] })
        case 'GetPatentData':
          return Response.json({ ClientInfo: { IsLogin: true, Status: true }, a_apply_info: [{ apply_id: '74D91DCB-0D37-46F6-A5A0-9B826C5D9A55' }] })
        case 'GetCaseContact':
          return Response.json({ ClientInfo: { IsLogin: true, Status: false, Message: '权限不足' }, TableRows: null })
        default:
          return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
      }
    })
    const errRes = await runQihu360EasyCreateProposalPageWorld(samplePayload, null)
    expect(errRes.status).toBe('pending_verification')
    expect(errRes.error).toContain('权限不足')
  })
})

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
})

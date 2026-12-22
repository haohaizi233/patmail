import { afterEach, describe, expect, it, vi } from 'vitest'
import { EasyTransport } from '../../../src/api/transport'
import {
  addCaseContactParams,
  FallbackContactCoordinator,
  isMissingContactFailure,
  readAddCaseContact,
  readExistingCaseContactIds,
  recoverMissingMailContacts
} from '../../../src/customer/limit-mail-contact-fallback'
import { limitMailItems, submitLimitMailBatch, type LimitMailSubmitItem } from '../../../src/customer/limit-mail-submit'
import { isMessage, MessageType } from '../../../src/shared/message'
import { PermitPool } from '../../../src/utils/permit-pool'

const PROC_ID = '11111111-1111-4111-8111-111111111111'
const CASE_ID = '22222222-2222-4222-8222-222222222222'
const MAIL_ID = '33333333-3333-4333-8333-333333333333'
const CUSTOMER_ID = '44444444-4444-4444-8444-444444444444'
const MAIL_TYPE_ID = '55555555-5555-4555-8555-555555555555'
const MAILSET_ID = '66666666-6666-4666-8666-666666666666'
const REVIEWER_ID = '77777777-7777-4777-8777-777777777777'
const USER_ID = '88888888-8888-4888-8888-888888888888'
const FLOW_ID = '99999999-9999-4999-8999-999999999999'
const NODE_FIRST = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const NODE_NEXT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const LIST_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const URGENCY_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const CONTACT_MISSING_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const CONTACT_DISABLED_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff'

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' }
  })
}

function okClient(extra: Record<string, unknown> = {}) {
  return {
    ClientInfo: { IsLogin: true, Status: true, Result: true, Message: null },
    ...extra
  }
}

interface RecordedCall {
  path: string
  call: string
  params: URLSearchParams
}

function createMockTransport(options: {
  caseContacts?: Array<{ contact_id: string; contact_name: string; contact_type: string; email: string }>
  customerDirectory?: Array<{ contact_id: string; contact_name: string; contact_type: string; email: string; is_enabled?: string }>
  existingCaseContactIds?: string[]
  mailCustomerContacts?: Array<{ contact_name: string; contact_type_zh_cn: string; email: string }>
  addContactResponse?: unknown
  saveFail?: boolean
}) {
  const calls: RecordedCall[] = []
  const fetcher: typeof fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    const body = typeof init?.body === 'string' ? init.body : ''
    const params = new URLSearchParams(body)
    const call = params.get('Call') ?? ''
    calls.push({ path: url.pathname, call, params })

    if (url.pathname === '/AjaxServers/Notice.ashx' && call === 'LimitMailCustomer') {
      return jsonResponse({ ClientInfo: { IsLogin: true, Status: true, Result: true }, objid: MAIL_ID })
    }
    if (url.pathname === '/AjaxServers/Mail.ashx' && call === 'GetMailInfo') {
      return jsonResponse(okClient({
        MailInfo: [{
          mail_id: MAIL_ID,
          mail_type_id: MAIL_TYPE_ID,
          mail_type: '提醒申请PCT',
          customer_id: CUSTOMER_ID,
          mailset_id: MAILSET_ID,
          mail_to: '',
          mail_cc: '',
          mail_bcc: '',
          mail_subject: '测试主题',
          mail_body: '测试正文',
          is_zip: false,
          zip_pwd: '',
          rename_zip: '',
          reply_date: '',
          proc_ids: PROC_ID,
          express_id: '',
          message_id: '',
          subject_desc: '',
          mail_tags: '',
          finish_ctrl_proc: ''
        }]
      }))
    }
    if (url.pathname === '/AjaxServers/Mail.ashx' && call === 'GetRecentContact') {
      return jsonResponse(okClient({ RecentContact: null }))
    }
    if (url.pathname === '/AjaxServers/Mail.ashx' && call === 'GetCustomerContact') {
      return jsonResponse(okClient({ CustomerContact: options.mailCustomerContacts ?? [] }))
    }
    if (url.pathname === '/AjaxServers/Mail.ashx' && call === 'GetCaseContact') {
      return jsonResponse(okClient({ CaseContact: [] }))
    }
    if (url.pathname === '/AjaxServers/Mail.ashx' && call === 'GetSalesContact') {
      return jsonResponse(okClient({ SalesContact: [{ cn_name: '商务甲', email: 'sales@example.com' }] }))
    }
    if (url.pathname === '/AjaxServers/Mail.ashx' && call === 'GetPicsContact') {
      return jsonResponse(okClient({ PicsContact: [] }))
    }
    if (url.pathname === '/AjaxServers/Mail.ashx' && call === 'GetCaseAgentContact') {
      return jsonResponse(okClient({ CaseAgentContact: [] }))
    }
    if (url.pathname === '/AjaxServers/Mail.ashx' && call === 'GetMailCase') {
      return jsonResponse(okClient({
        TableRows: [{ case_id: CASE_ID, case_volume: 'PA250001CN', ctrl_proc_id: PROC_ID }],
        TableRowsCount: '1'
      }))
    }
    if (url.pathname === '/AjaxServers/Mail.ashx' && call === 'SaveMailInfo') {
      return jsonResponse(okClient({ Result: !options.saveFail }))
    }
    if (url.pathname === '/AjaxServers/Customer.ashx' && call === 'GetCustomerContact') {
      const rows = options.customerDirectory ?? []
      return jsonResponse(okClient({
        TableRows: rows,
        TableRowsCount: String(rows.length)
      }))
    }
    if (url.pathname === '/AjaxServers/PatentAction.ashx' && call === 'GetCaseContact') {
      const ids = options.existingCaseContactIds ?? []
      return jsonResponse(okClient({
        TableRows: ids.map(id => ({ contact_id: id }))
      }))
    }
    if (url.pathname === '/AjaxServers/PatentAction.ashx' && call === 'AddContact') {
      return jsonResponse(options.addContactResponse ?? okClient())
    }
    if (url.pathname === '/AjaxServers/Common.ashx' && call === 'GetFlowInfo') {
      return jsonResponse(okClient({
        Result: {
          obj_id: MAIL_ID,
          flow_id: FLOW_ID,
          flow_type: 'CO',
          flow_sub_type: '',
          dept_id: LIST_ID,
          dept_full_name: '部门',
          status: -1,
          cur_node_id: '',
          cur_user_id: '',
          node_code: '',
          cn_name: '',
          is_skip: false,
          is_enabled: true,
          urgency_id: '',
          update_time: '2026-12-22',
          update_time_dd: '2026-12-22',
          update_time_mm: '2026-12-22 09:00',
          update_time_ss: '2026-12-22 09:00:00'
        }
      }))
    }
    if (url.pathname === '/AjaxServers/Common.ashx' && call === 'GetFlowSubmit') {
      return jsonResponse(okClient({
        flow_type_name: '发文',
        Result: [
          { seq: 1, next: '2', node_code: 'FIRST', node_id: NODE_FIRST, list_id: LIST_ID, node_name_zh_cn: '发起', allow_edit: true, allow_skip: '', is_parallel: 0, need_all_audit: 0, user_list_id: '', user_list_name: '', user_list: '' },
          { seq: 2, next: '3', node_code: '', node_id: NODE_NEXT, list_id: LIST_ID, node_name_zh_cn: '审核', allow_edit: true, allow_skip: '', is_parallel: 0, need_all_audit: 0, user_type: '用户', user_list_id: REVIEWER_ID, user_list_name: '审核人', user_list: '' },
          { seq: 3, next: '0', node_code: 'END', node_id: CONTACT_DISABLED_ID, list_id: LIST_ID, node_name_zh_cn: '结束', allow_edit: false, allow_skip: '', is_parallel: 0, need_all_audit: 0, user_list_id: '', user_list_name: '' }
        ]
      }))
    }
    if (url.pathname === '/AjaxServers/Common.ashx' && call === 'GetUrgencyList') {
      return jsonResponse(okClient({
        UrgencyList: [{ urgency_id: URGENCY_ID, urgency_code: 'CM', urgency_name: '普通', seq: 1 }]
      }))
    }
    if (url.pathname === '/AjaxServers/Common.ashx' && call === 'GetFlowLastStatus') {
      return jsonResponse(okClient({ last_status: null }))
    }
    if (url.pathname === '/AjaxServers/Mail.ashx' && call === 'MailSubmit') {
      return jsonResponse(okClient({ Result: true }))
    }
    return jsonResponse(okClient())
  })
  return {
    calls,
    transport: new EasyTransport('http://183.36.43.44:88', { fetcher })
  }
}

function baseItem(overrides: Partial<LimitMailSubmitItem> = {}): LimitMailSubmitItem {
  return {
    procId: PROC_ID,
    procIds: [PROC_ID],
    caseIdsByProc: { [PROC_ID.toLowerCase()]: CASE_ID },
    mailTypeId: MAIL_TYPE_ID,
    mailStyle: '1',
    mode: 'ipr',
    customerName: '测试客户',
    contactName: '',
    iprName: '王缺失',
    leadName: '',
    reviewerId: REVIEWER_ID,
    senderId: MAILSET_ID,
    ...overrides
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('PCT 联系人兜底与案件补录', () => {
  it('正确识别缺失类失败，多邮箱冲突不走兜底', () => {
    expect(isMissingContactFailure({
      to: '',
      cc: '',
      notes: ['表格里的客户联系人(IPR)「王缺失」没有在发文联系人里对上邮箱。']
    })).toBe(true)
    expect(isMissingContactFailure({
      to: '',
      cc: '',
      notes: ['「王重名」对上了多个邮箱，没有追加到收件人。']
    })).toBe(false)
    expect(isMissingContactFailure({
      to: '',
      cc: '',
      notes: ['这几行里有的按仲裁、有的按原表，没有改。请拆开。']
    })).toBe(false)
  })

  it('校验 AddContact 与 GetCaseContact 辅助函数', () => {
    expect(addCaseContactParams('bad', CASE_ID)).toBeNull()
    const params = addCaseContactParams(CONTACT_MISSING_ID, CASE_ID)
    expect(params?.get('Call')).toBe('AddContact')
    expect(params?.get('contactid')).toBe(CONTACT_MISSING_ID)
    expect(params?.get('applyid')).toBe(CASE_ID)
    expect(params?.get('log_pagename')).toBe('CaseManage.aspx')
    expect(readAddCaseContact(okClient())).toEqual({ ok: true })
    expect(readAddCaseContact({ ClientInfo: { IsLogin: false, Status: false, Result: false } })).toMatchObject({ ok: false, loginExpired: true })
    expect(readExistingCaseContactIds(okClient({ TableRows: [{ contact_id: CONTACT_MISSING_ID }] }))).toMatchObject({ ok: true })
  })

  it('关闭兜底开关时，找不到联系人直接报错且不请求客户联系人与 AddContact', async () => {
    const mock = createMockTransport({
      customerDirectory: [
        { contact_id: CONTACT_MISSING_ID, contact_name: '王缺失', contact_type: 'IPR经办人', email: 'wang@example.com', is_enabled: '是' }
      ]
    })
    const outcome = await submitLimitMailBatch(mock.transport, USER_ID, [baseItem()])
    expect(outcome.results[0]?.state).toBe('created')
    expect(outcome.results[0]?.message).toContain('没有在发文联系人里对上邮箱')
    expect(mock.calls.some(c => c.path === '/AjaxServers/Customer.ashx' && c.call === 'GetCustomerContact')).toBe(false)
    expect(mock.calls.some(c => c.call === 'AddContact')).toBe(false)
  })

  it('开启兜底开关且发文页已有该联系人时，不触发额外兜底请求', async () => {
    const mock = createMockTransport({
      mailCustomerContacts: [{ contact_name: '王缺失', contact_type_zh_cn: 'IPR经办人', email: 'wang@example.com' }]
    })
    const outcome = await submitLimitMailBatch(mock.transport, USER_ID, [baseItem({ fallbackCustomerContacts: true })])
    expect(outcome.results[0]?.state).toBe('submitted')
    expect(mock.calls.some(c => c.path === '/AjaxServers/Customer.ashx' && c.call === 'GetCustomerContact')).toBe(false)
    expect(mock.calls.some(c => c.call === 'AddContact')).toBe(false)
  })

  it('开启兜底开关且联系人缺失时，从客户联系人补全邮箱并补录到案件', async () => {
    const mock = createMockTransport({
      customerDirectory: [
        { contact_id: CONTACT_DISABLED_ID, contact_name: '王缺失', contact_type: 'IPR经办人', email: 'old@example.com', is_enabled: '否' },
        { contact_id: CONTACT_MISSING_ID, contact_name: '王缺失', contact_type: 'IPR经办人', email: 'wang@example.com', is_enabled: '是' }
      ],
      existingCaseContactIds: []
    })
    const outcome = await submitLimitMailBatch(mock.transport, USER_ID, [baseItem({ fallbackCustomerContacts: true })])
    expect(outcome.results[0]?.state).toBe('submitted')
    expect(outcome.results[0]?.to).toBe('王缺失(wang@example.com);')
    expect(outcome.results[0]?.message).toContain('已从客户联系人兜底补全「王缺失」并补录到案件联系人。')
    const addCall = mock.calls.find(c => c.call === 'AddContact')
    expect(addCall?.params.get('contactid')).toBe(CONTACT_MISSING_ID)
    expect(addCall?.params.get('applyid')).toBe(CASE_ID)
    expect(mock.calls.filter(c => c.call === 'GetMailCase')).toHaveLength(1)
  })

  it('案件中已存在该联系人时跳过 AddContact（幂等）', async () => {
    const mock = createMockTransport({
      customerDirectory: [
        { contact_id: CONTACT_MISSING_ID, contact_name: '王缺失', contact_type: 'IPR经办人', email: 'wang@example.com', is_enabled: '是' }
      ],
      existingCaseContactIds: [CONTACT_MISSING_ID]
    })
    const outcome = await submitLimitMailBatch(mock.transport, USER_ID, [baseItem({ fallbackCustomerContacts: true })])
    expect(outcome.results[0]?.state).toBe('submitted')
    expect(mock.calls.some(c => c.call === 'AddContact')).toBe(false)
    expect(outcome.results[0]?.message).toContain('已从客户联系人兜底补全「王缺失」邮箱。')
  })

  it('AddContact 返回登录失效时中止提交；非登录类拒绝时保留已校验邮箱并提示告警', async () => {
    const loginMock = createMockTransport({
      customerDirectory: [
        { contact_id: CONTACT_MISSING_ID, contact_name: '王缺失', contact_type: 'IPR经办人', email: 'wang@example.com', is_enabled: '是' }
      ],
      addContactResponse: { ClientInfo: { IsLogin: false, Status: false, Result: false } }
    })
    const loginOutcome = await submitLimitMailBatch(loginMock.transport, USER_ID, [baseItem({ fallbackCustomerContacts: true })])
    expect(loginOutcome.results[0]?.state).toBe('created')
    expect(loginOutcome.results[0]?.message).toContain('登录已失效')

    const rejectMock = createMockTransport({
      customerDirectory: [
        { contact_id: CONTACT_MISSING_ID, contact_name: '王缺失', contact_type: 'IPR经办人', email: 'wang@example.com', is_enabled: '是' }
      ],
      addContactResponse: { ClientInfo: { IsLogin: true, Status: true, Result: false, Message: '无权限编辑案件联系人' } }
    })
    const rejectOutcome = await submitLimitMailBatch(rejectMock.transport, USER_ID, [baseItem({ fallbackCustomerContacts: true })])
    expect(rejectOutcome.results[0]?.state).toBe('submitted')
    expect(rejectOutcome.results[0]?.message).toContain('案件补录联系人未成功')
    expect(rejectOutcome.results[0]?.message).toContain('无权限编辑案件联系人')
  })

  it('limitMailItems 透传开关，isMessage 校验 fallbackCustomerContacts 字段', () => {
    const planned = limitMailItems({
      procIds: [PROC_ID],
      rows: [{ procId: PROC_ID, caseId: CASE_ID, caseVolume: 'PA250001CN', ctrlProc: '提醒申请PCT' }],
      sheetRows: [{ ourVolume: 'PA250001CN', procLabel: '提醒申请PCT', mailTypeId: MAIL_TYPE_ID, customerName: '测试客户', iprName: '王缺失' }],
      mode: 'ipr',
      reviewerId: REVIEWER_ID,
      fallbackCustomerContacts: true
    })
    expect(planned.ok).toBe(true)
    if (!planned.ok) return
    expect(planned.items[0]?.fallbackCustomerContacts).toBe(true)
    expect(isMessage({ type: MessageType.SubmitLimitMail, payload: { userId: USER_ID, items: planned.items } })).toBe(true)
    expect(isMessage({
      type: MessageType.SubmitLimitMail,
      payload: { userId: USER_ID, items: [{ ...planned.items[0], fallbackCustomerContacts: false }] }
    })).toBe(false)
  })

  it('同源并发信号量 PermitPool(5) 将多封并发峰值控制在 5 以内（不突破浏览器 6 连接上限）', async () => {
    let inFlight = 0
    let maxInFlight = 0
    const pool = new PermitPool(5)
    const fetcher: typeof fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise(resolve => setTimeout(resolve, 15))
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
      const body = typeof init?.body === 'string' ? init.body : ''
      const params = new URLSearchParams(body)
      const call = params.get('Call') ?? ''
      inFlight -= 1
      if (url.pathname === '/AjaxServers/Notice.ashx' && call === 'LimitMailCustomer') {
        return jsonResponse({ ClientInfo: { IsLogin: true, Status: true, Result: true }, objid: MAIL_ID })
      }
      if (url.pathname === '/AjaxServers/Mail.ashx' && call === 'GetMailInfo') {
        return jsonResponse(okClient({
          MailInfo: [{
            mail_id: MAIL_ID, mail_type_id: MAIL_TYPE_ID, mail_type: '提醒申请PCT', customer_id: CUSTOMER_ID,
            mailset_id: MAILSET_ID, mail_to: '', mail_cc: '', mail_bcc: '', mail_subject: '主题', mail_body: '正文',
            is_zip: false, zip_pwd: '', rename_zip: '', reply_date: '', proc_ids: PROC_ID, express_id: '',
            message_id: '', subject_desc: '', mail_tags: '', finish_ctrl_proc: ''
          }]
        }))
      }
      if (url.pathname === '/AjaxServers/Mail.ashx' && call === 'GetRecentContact') return jsonResponse(okClient({ RecentContact: null }))
      if (url.pathname === '/AjaxServers/Mail.ashx' && call === 'GetCustomerContact') return jsonResponse(okClient({ CustomerContact: [] }))
      if (url.pathname === '/AjaxServers/Mail.ashx' && call === 'GetCaseContact') return jsonResponse(okClient({ CaseContact: [] }))
      if (url.pathname === '/AjaxServers/Mail.ashx' && call === 'GetSalesContact') return jsonResponse(okClient({ SalesContact: [{ cn_name: '商务甲', email: 'sales@example.com' }] }))
      if (url.pathname === '/AjaxServers/Mail.ashx' && call === 'GetPicsContact') return jsonResponse(okClient({ PicsContact: [] }))
      if (url.pathname === '/AjaxServers/Mail.ashx' && call === 'GetCaseAgentContact') return jsonResponse(okClient({ CaseAgentContact: [] }))
      if (url.pathname === '/AjaxServers/Mail.ashx' && call === 'GetMailCase') return jsonResponse(okClient({ TableRows: [{ case_id: CASE_ID, case_volume: 'PA250001CN', ctrl_proc_id: PROC_ID }], TableRowsCount: '1' }))
      if (url.pathname === '/AjaxServers/Customer.ashx' && call === 'GetCustomerContact') {
        return jsonResponse(okClient({
          TableRows: [{ contact_id: CONTACT_MISSING_ID, contact_name: '王缺失', contact_type: 'IPR经办人', email: 'wang@example.com', is_enabled: '是' }],
          TableRowsCount: '1'
        }))
      }
      if (url.pathname === '/AjaxServers/PatentAction.ashx' && call === 'GetCaseContact') return jsonResponse(okClient({ TableRows: [] }))
      if (url.pathname === '/AjaxServers/Common.ashx' && call === 'GetFlowInfo') {
        return jsonResponse(okClient({
          Result: {
            obj_id: MAIL_ID, flow_id: FLOW_ID, flow_type: 'CO', flow_sub_type: '', dept_id: LIST_ID,
            dept_full_name: '部门', status: -1, cur_node_id: '', cur_user_id: '', node_code: '', cn_name: '',
            is_skip: false, is_enabled: true, urgency_id: '', update_time: '2026-12-22', update_time_dd: '2026-12-22',
            update_time_mm: '2026-12-22 09:00', update_time_ss: '2026-12-22 09:00:00'
          }
        }))
      }
      if (url.pathname === '/AjaxServers/Common.ashx' && call === 'GetFlowSubmit') {
        return jsonResponse(okClient({
          flow_type_name: '发文',
          Result: [
            { seq: 1, next: '2', node_code: 'FIRST', node_id: NODE_FIRST, list_id: LIST_ID, node_name_zh_cn: '发起', allow_edit: true, allow_skip: '', is_parallel: 0, need_all_audit: 0, user_list_id: '', user_list_name: '', user_list: '' },
            { seq: 2, next: '3', node_code: '', node_id: NODE_NEXT, list_id: LIST_ID, node_name_zh_cn: '审核', allow_edit: true, allow_skip: '', is_parallel: 0, need_all_audit: 0, user_type: '用户', user_list_id: REVIEWER_ID, user_list_name: '审核人', user_list: '' },
            { seq: 3, next: '0', node_code: 'END', node_id: CONTACT_DISABLED_ID, list_id: LIST_ID, node_name_zh_cn: '结束', allow_edit: false, allow_skip: '', is_parallel: 0, need_all_audit: 0, user_list_id: '', user_list_name: '' }
          ]
        }))
      }
      if (url.pathname === '/AjaxServers/Common.ashx' && call === 'GetUrgencyList') {
        return jsonResponse(okClient({ UrgencyList: [{ urgency_id: URGENCY_ID, urgency_code: 'CM', urgency_name: '普通', seq: 1 }] }))
      }
      if (url.pathname === '/AjaxServers/Common.ashx' && call === 'GetFlowLastStatus') return jsonResponse(okClient({ last_status: null }))
      return jsonResponse(okClient({ Result: true }))
    })
    const transport = new EasyTransport('http://183.36.43.44:88', { fetcher })
    const coordinator = new FallbackContactCoordinator()
    const batch = Array.from({ length: 4 }, (_, idx) =>
      submitLimitMailBatch(
        transport,
        USER_ID,
        [baseItem({ procId: `11111111-1111-4111-8111-11111111111${idx}`, procIds: [`11111111-1111-4111-8111-11111111111${idx}`], fallbackCustomerContacts: true })],
        { networkPool: pool, fallbackCoordinator: coordinator }
      )
    )
    const outcomes = await Promise.all(batch)
    expect(outcomes.every(item => item.results[0]?.state === 'submitted')).toBe(true)
    expect(maxInFlight).toBeLessThanOrEqual(5)
  })

  it('Singleflight 合并同客户并发兜底请求，TTL 缓存命中 0 请求，切换账号自动隔离', async () => {
    let dirCalls = 0
    const fetcher: typeof fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
      const params = new URLSearchParams(typeof init?.body === 'string' ? init.body : '')
      if (url.pathname === '/AjaxServers/Customer.ashx' && params.get('Call') === 'GetCustomerContact') {
        dirCalls += 1
        await new Promise(resolve => setTimeout(resolve, 25))
        return jsonResponse(okClient({
          TableRows: [{ contact_id: CONTACT_MISSING_ID, contact_name: '王缺失', contact_type: 'IPR经办人', email: 'wang@example.com', is_enabled: '是' }],
          TableRowsCount: '1'
        }))
      }
      return jsonResponse(okClient({ TableRows: [] }))
    })
    const transport = new EasyTransport('http://183.36.43.44:88', { fetcher })
    const coordinator = new FallbackContactCoordinator(60_000)

    // 两路并发共享同一次目录拉取
    const [r1, r2] = await Promise.all([
      coordinator.loadDirectory({ userId: USER_ID, customerId: CUSTOMER_ID, transport, budgetMs: 5_000, pageTimeoutMs: 5_000 }),
      coordinator.loadDirectory({ userId: USER_ID, customerId: CUSTOMER_ID, transport, budgetMs: 5_000, pageTimeoutMs: 5_000 })
    ])
    expect(r1.ok && r2.ok).toBe(true)
    expect(dirCalls).toBe(1)

    // 第三次同账号命中缓存，不再请求
    const r3 = await coordinator.loadDirectory({ userId: USER_ID, customerId: CUSTOMER_ID, transport, budgetMs: 5_000, pageTimeoutMs: 5_000 })
    expect(r3.ok).toBe(true)
    expect(dirCalls).toBe(1)

    // 切换账号后缓存自动清空重新请求
    const r4 = await coordinator.loadDirectory({ userId: REVIEWER_ID, customerId: CUSTOMER_ID, transport, budgetMs: 5_000, pageTimeoutMs: 5_000 })
    expect(r4.ok).toBe(true)
    expect(dirCalls).toBe(2)
  })

  it('目录兜底超时立即中止且不留僵尸翻页；剩余预算不足时快速失败', async () => {
    const fetcher: typeof fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal
        if (signal?.aborted) {
          reject(new DOMException('aborted', 'AbortError'))
          return
        }
        signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
      })
    })
    const transport = new EasyTransport('http://183.36.43.44:88', { fetcher })
    const fastFail = await recoverMissingMailContacts({
      transport,
      userId: USER_ID,
      deadlineAt: Date.now() + 10_000,
      budgets: { reserveMs: 35_000 },
      customerId: CUSTOMER_ID,
      caseIds: [CASE_ID],
      hintRow: { ourVolume: '', customerVolume: '', customerName: '测试客户', contactName: '', iprName: '王缺失', leadName: '', procLabel: '', mailTypeLabel: '' },
      mailContacts: [{ group: 'sales', name: '商务甲', email: 'sales@example.com', role: '' }],
      sales: [{ group: 'sales', name: '商务甲', email: 'sales@example.com', role: '' }],
      specials: new Set(),
      mode: 'ipr',
      sanitizeField: v => v
    })
    expect(fastFail.ok).toBe(false)
    if (!fastFail.ok) expect(fastFail.message).toContain('剩余时间不足')
    expect(fetcher).not.toHaveBeenCalled()

    const timeoutRes = await recoverMissingMailContacts({
      transport,
      userId: USER_ID,
      deadlineAt: Date.now() + 60_000,
      budgets: { reserveMs: 1_000, directoryMs: 80, pageTimeoutMs: 60 },
      customerId: CUSTOMER_ID,
      caseIds: [CASE_ID],
      hintRow: { ourVolume: '', customerVolume: '', customerName: '测试客户', contactName: '', iprName: '王缺失', leadName: '', procLabel: '', mailTypeLabel: '' },
      mailContacts: [{ group: 'sales', name: '商务甲', email: 'sales@example.com', role: '' }],
      sales: [{ group: 'sales', name: '商务甲', email: 'sales@example.com', role: '' }],
      specials: new Set(),
      mode: 'ipr',
      sanitizeField: v => v
    })
    expect(timeoutRes.ok).toBe(false)
    if (!timeoutRes.ok) expect(timeoutRes.message).toContain('兜底读取客户联系人失败')
  })

  it('案件补录超出 backfillMs 预算时优雅降级，保留邮箱并提示跳过剩余案件', async () => {
    const addCalls: string[] = []
    const fetcher: typeof fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
      const params = new URLSearchParams(typeof init?.body === 'string' ? init.body : '')
      const call = params.get('Call') ?? ''
      if (url.pathname === '/AjaxServers/Customer.ashx' && call === 'GetCustomerContact') {
        return jsonResponse(okClient({
          TableRows: [{ contact_id: CONTACT_MISSING_ID, contact_name: '王缺失', contact_type: 'IPR经办人', email: 'wang@example.com', is_enabled: '是' }],
          TableRowsCount: '1'
        }))
      }
      if (url.pathname === '/AjaxServers/PatentAction.ashx' && call === 'GetCaseContact') {
        await new Promise(resolve => setTimeout(resolve, 60))
        return jsonResponse(okClient({ TableRows: [] }))
      }
      if (url.pathname === '/AjaxServers/PatentAction.ashx' && call === 'AddContact') {
        addCalls.push(params.get('applyid') ?? '')
        return jsonResponse(okClient())
      }
      return jsonResponse(okClient())
    })
    const transport = new EasyTransport('http://183.36.43.44:88', { fetcher })
    const res = await recoverMissingMailContacts({
      transport,
      userId: USER_ID,
      deadlineAt: Date.now() + 60_000,
      budgets: { reserveMs: 1_000, directoryMs: 5_000, backfillMs: 0 },
      customerId: CUSTOMER_ID,
      caseIds: [CASE_ID, '22222222-2222-4222-8222-222222222223'],
      hintRow: { ourVolume: '', customerVolume: '', customerName: '测试客户', contactName: '', iprName: '王缺失', leadName: '', procLabel: '', mailTypeLabel: '' },
      mailContacts: [{ group: 'sales', name: '商务甲', email: 'sales@example.com', role: '' }],
      sales: [{ group: 'sales', name: '商务甲', email: 'sales@example.com', role: '' }],
      specials: new Set(),
      mode: 'ipr',
      sanitizeField: v => v
    })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.plan.to).toBe('王缺失(wang@example.com);')
      expect(res.note).toContain('耗时保护跳过案件联系人补录')
    }
    expect(addCalls).toHaveLength(0)
  })
})

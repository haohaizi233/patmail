import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { EasyOperation, EasyTransport } from '../../../src/api/transport'
import type { ApiResult } from '../../../src/api/types'
import {
  clearFileManageMarks,
  fileManageSubmitShouldHalt,
  isTransientFileManageFailure,
  readFileManageLedger,
  runFileManageResume,
  runFileManageSubmitDetailed,
  runFileManageSubmitWithRecovery,
  runFileManageVerify,
  submitFileManageBatch,
  verifyFileManageMail,
  writeFileManageMark,
  type FileManageSubmitItem,
} from '../../../src/customer/file-manage-submit'
import { setWriteSwitchOpen } from '../../../src/settings/write-switch'
import { MessageType, type MessageBridge } from '../../../src/shared/message'

const FILE_ID_1 = '11111111-1111-4111-8111-111111111111'
const FILE_ID_2 = '22222222-2222-4222-8222-222222222222'
const MAIL_ID_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const MAIL_ID_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const CUST_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const MAIL_TYPE_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const SENDER_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const REVIEWER_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
const NODE_FIRST_ID = '12121212-1212-4212-8212-121212121212'
const NODE_REVIEW_ID = '34343434-3434-4434-8434-343434343434'
const URGENCY_ID = '56565656-5656-4656-8656-565656565656'
const LIST_ID = '78787878-7878-4878-8878-787878787878'
const FLOW_ID = '90909090-9090-4090-8090-909090909090'

function sampleItem(overrides: Partial<FileManageSubmitItem> = {}): FileManageSubmitItem {
  return {
    fileId: FILE_ID_1,
    fileIds: [FILE_ID_1],
    fileNames: ['办理登记手续通知书.pdf'],
    mailTypeId: MAIL_TYPE_ID,
    mailStyle: '1',
    subject: '关于PA25210181CND办登通知',
    senderId: SENDER_ID,
    senderName: '张三',
    senderEmail: 'zhangsan@centips.com',
    reviewerId: REVIEWER_ID,
    reviewerName: '审核人甲',
    signature: '张三 / 世纪恒程',
    ...overrides,
  }
}

function baseMailInfoResponse(mailId: string) {
  return {
    ClientInfo: { IsLogin: true, Status: true, Result: true },
    MailInfo: [{
      mail_id: mailId,
      mail_type_id: MAIL_TYPE_ID,
      customer_id: CUST_ID,
      mailset_id: SENDER_ID,
      mail_subject: '关于PA25210181CND办登通知',
      mail_body: '<p>正文</p>',
      is_zip: false,
      mail_bcc: '',
    }],
  }
}

function flowFirstResponse(mailId: string) {
  return {
    ClientInfo: { IsLogin: true, Status: true, Result: true },
    Result: {
      obj_id: mailId,
      flow_id: FLOW_ID,
      flow_type: 'CO',
      flow_sub_type: '',
      dept_id: '',
      dept_full_name: '',
      status: 0,
      cur_node_id: NODE_FIRST_ID,
      cur_user_id: SENDER_ID,
      node_code: 'FIRST',
      node_name_zh_cn: '启动流程',
      cn_name: '张三',
      urgency_id: URGENCY_ID,
      is_skip: false,
      is_enabled: true,
      update_time: '2026-12-23 16:00:00',
      update_time_dd: '2026-12-23',
      update_time_mm: '2026-12-23 16:00',
      update_time_ss: '2026-12-23 16:00:00',
    },
  }
}

function flowPendingResponse(mailId: string) {
  return {
    ClientInfo: { IsLogin: true, Status: true, Result: true },
    Result: {
      obj_id: mailId,
      flow_id: FLOW_ID,
      flow_type: 'CO',
      flow_sub_type: '',
      status: 1000,
      node_code: '',
      cur_node_id: NODE_REVIEW_ID,
      is_enabled: true,
      update_time_ss: '2026-12-23 16:01:00',
    },
  }
}

function makeTransport(
  handler: (op: EasyOperation, params: URLSearchParams) => ApiResult<unknown> | Promise<ApiResult<unknown>>
): EasyTransport {
  return {
    post: (op: EasyOperation, params: URLSearchParams) => Promise.resolve(handler(op, params)),
  } as unknown as EasyTransport
}

function standardHappyHandler(
  overrides?: Partial<Record<EasyOperation, (params: URLSearchParams) => ApiResult<unknown> | Promise<ApiResult<unknown>>>>
) {
  return async (op: EasyOperation, params: URLSearchParams): Promise<ApiResult<unknown>> => {
    if (overrides?.[op]) return overrides[op](params)
    switch (op) {
      case 'mailCustomer':
        return { ok: true, data: { ClientInfo: { IsLogin: true, Status: true, Result: true }, objid: MAIL_ID_1 } }
      case 'getMailInfo':
        return { ok: true, data: baseMailInfoResponse(params.get('mail_id') || MAIL_ID_1) }
      case 'getCaseContact':
        return {
          ok: true,
          data: {
            ClientInfo: { IsLogin: true, Status: true, Result: true },
            CaseContact: [{ contact_name: '客户甲', email: 'client@example.com' }],
          },
        }
      case 'getSalesContact':
        return { ok: true, data: { ClientInfo: { IsLogin: true, Status: true, Result: true }, SalesContact: [] } }
      case 'getCustomerContact':
        return { ok: true, data: { ClientInfo: { IsLogin: true, Status: true, Result: true }, CustomerContact: [] } }
      case 'getRecentContact':
        return { ok: true, data: { ClientInfo: { IsLogin: true, Status: true, Result: true }, RecentContact: [] } }
      case 'getPicsContact':
        return { ok: true, data: { ClientInfo: { IsLogin: true, Status: true, Result: true }, PicsContact: [] } }
      case 'getCaseAgentContact':
        return { ok: true, data: { ClientInfo: { IsLogin: true, Status: true, Result: true }, CaseAgentContact: [] } }
      case 'getMailRule':
      case 'getMailCase':
        return { ok: true, data: { ClientInfo: { IsLogin: true, Status: true, Result: true }, TableRows: [], TableRowsCount: '0' } }
      case 'saveMailInfo':
        return { ok: true, data: { ClientInfo: { IsLogin: true, Status: true, Result: true } } }
      case 'getFlowInfo':
        return { ok: true, data: flowFirstResponse(params.get('obj_id') || MAIL_ID_1) }
      case 'getFlowSubmit':
        return {
          ok: true,
          data: {
            ClientInfo: { IsLogin: true, Status: true, Result: true },
            Result: [
              { seq: 1, node_code: 'FIRST', node_name_zh_cn: '启动流程', next: '2', node_id: NODE_FIRST_ID },
              {
                list_id: LIST_ID,
                seq: 2,
                node_code: '',
                node_name_zh_cn: '程序审核',
                allow_edit: true,
                is_parallel: 0,
                need_all_audit: 0,
                node_id: NODE_REVIEW_ID,
                user_list_id: REVIEWER_ID,
                user_list_name: '审核人甲',
              },
            ],
          },
        }
      case 'getUrgencyList':
        return {
          ok: true,
          data: {
            ClientInfo: { IsLogin: true, Status: true, Result: true },
            UrgencyList: [{ urgency_id: URGENCY_ID, urgency_code: 'CM', urgency_name: '一般', seq: 1 }],
          },
        }
      case 'getFlowLastStatus':
        return {
          ok: true,
          data: {
            ClientInfo: { IsLogin: true, Status: true, Result: true },
            last_status: { status: 0, update_time_ss: '2026-12-23 16:00:00' },
          },
        }
      case 'mailSubmit':
        return { ok: true, data: { ClientInfo: { IsLogin: true, Status: true, Result: true } } }
      default:
        return { ok: true, data: { ClientInfo: { IsLogin: true, Status: true, Result: true }, TableRows: [], TableRowsCount: '0' } }
    }
  }
}

beforeEach(async () => {
  await setWriteSwitchOpen(true)
  await clearFileManageMarks([FILE_ID_1, FILE_ID_2])
})

describe('file-manage-submit resilience & step logs', () => {
  it('records full step-by-step logs on happy path and retries transient GetFlowInfo failures', async () => {
    let flowAttempts = 0
    const transport = makeTransport(standardHappyHandler({
      getFlowInfo: async params => {
        flowAttempts += 1
        if (flowAttempts === 1) {
          return { ok: false, error: { code: 'NETWORK_ERROR', message: '请求超时，请稍后重试', retryable: true } }
        }
        return { ok: true, data: flowFirstResponse(params.get('obj_id') || MAIL_ID_1) }
      },
    }))

    const outcome = await submitFileManageBatch(transport, [sampleItem()], { readbackDelayMs: 0 })
    expect(outcome.stopped).toBe(false)
    expect(flowAttempts).toBe(2)
    expect(outcome.results[0]).toMatchObject({
      fileId: FILE_ID_1,
      mailId: MAIL_ID_1,
      state: 'submitted',
    })
    const stepNames = outcome.results[0].steps?.map(s => s.name) ?? []
    expect(stepNames).toEqual([
      '创建发文草稿',
      '读取草稿与联系人',
      '读取签名与正文',
      '保存收件人、抄送与正文',
      '读取审批流程与审核人',
      '校验缓急与流程版本',
      '提交审核',
    ])
    expect(outcome.results[0].steps?.every(s => s.ok)).toBe(true)
  })

  it('auto-reads back flow status after ambiguous MailSubmit failure (submitted / created / unknown)', async () => {
    // 1. Readback shows pending -> converges to submitted
    const tSubmitted = makeTransport(standardHappyHandler({
      mailSubmit: async () => ({ ok: false, error: { code: 'NETWORK_ERROR', message: '请求超时', retryable: true } }),
      getFlowInfo: (() => {
        let calls = 0
        return async params => {
          calls += 1
          return {
            ok: true as const,
            data: calls === 1 ? flowFirstResponse(params.get('obj_id') || MAIL_ID_1) : flowPendingResponse(params.get('obj_id') || MAIL_ID_1),
          }
        }
      })(),
    }))
    const rSubmitted = await submitFileManageBatch(tSubmitted, [sampleItem()], { readbackDelayMs: 0 })
    expect(rSubmitted.stopped).toBe(false)
    expect(rSubmitted.results[0].state).toBe('submitted')
    expect(rSubmitted.results[0].steps?.at(-1)).toMatchObject({ name: '提交审核', ok: true })

    await clearFileManageMarks([FILE_ID_1])

    // 2. Readback shows open (no node) -> converges to created (can resume)
    const tCreated = makeTransport(standardHappyHandler({
      mailSubmit: async () => ({ ok: false, error: { code: 'NETWORK_ERROR', message: '请求超时', retryable: true } }),
      getFlowInfo: (() => {
        let calls = 0
        return async params => {
          calls += 1
          if (calls === 1) return { ok: true as const, data: flowFirstResponse(params.get('obj_id') || MAIL_ID_1) }
          return {
            ok: true as const,
            data: { ClientInfo: { IsLogin: true, Status: true, Result: true }, Result: { obj_id: MAIL_ID_1, flow_type: 'CO', status: 0, node_code: '', cur_node_id: '' } },
          }
        }
      })(),
    }))
    const rCreated = await submitFileManageBatch(tCreated, [sampleItem()], { readbackDelayMs: 0 })
    expect(rCreated.stopped).toBe(true)
    expect(rCreated.results[0].state).toBe('created')
    expect(rCreated.results[0].steps?.at(-1)).toMatchObject({ name: '提交审核', ok: false })

    await clearFileManageMarks([FILE_ID_1])

    // 3. Readback fails -> locks as unknown
    const tUnknown = makeTransport(standardHappyHandler({
      mailSubmit: async () => ({ ok: false, error: { code: 'NETWORK_ERROR', message: '请求超时', retryable: true } }),
      getFlowInfo: (() => {
        let calls = 0
        return async params => {
          calls += 1
          if (calls === 1) return { ok: true as const, data: flowFirstResponse(params.get('obj_id') || MAIL_ID_1) }
          return { ok: false as const, error: { code: 'NETWORK_ERROR', message: 'EASY 离线', retryable: true } }
        }
      })(),
    }))
    const rUnknown = await submitFileManageBatch(tUnknown, [sampleItem()], { readbackDelayMs: 0 })
    expect(rUnknown.stopped).toBe(true)
    expect(rUnknown.results[0].state).toBe('unknown')
    expect(rUnknown.results[0].steps?.at(-1)).toMatchObject({ name: '提交审核', ok: false })
  })

  it('isolates pre-existing unknown locks in batches while still halting live unconfirmed errors', async () => {
    const preMsg = '有一封发文的创建或提交结果还没确认，没有再次创建，也没有再次提交。'
    expect(fileManageSubmitShouldHalt(preMsg)).toBe(false)
    expect(fileManageSubmitShouldHalt('创建发文的响应无法确认，没有再次创建。')).toBe(true)
    expect(fileManageSubmitShouldHalt('提交响应无法确认，没有再次提交。')).toBe(true)
    expect(fileManageSubmitShouldHalt('写开关已关闭，没有提交到 EASY。')).toBe(true)
    expect(fileManageSubmitShouldHalt('EASY 登录已失效，请重新登录。')).toBe(true)

    writeFileManageMark({ fileId: FILE_ID_1, mailId: '', state: 'unknown' })
    const bridgeRequest = vi.fn()
    const bridge = { request: bridgeRequest } as unknown as MessageBridge
    const detailed = await runFileManageSubmitDetailed(bridge, SENDER_ID, [sampleItem()])
    expect(bridgeRequest).not.toHaveBeenCalled()
    expect(detailed.text).toBe(preMsg)
    expect(detailed.results[0]).toMatchObject({
      fileId: FILE_ID_1,
      state: 'unknown',
      steps: [expect.objectContaining({ name: '核对本地账本', ok: false })],
    })
  })

  it('verifies by mailId across submitted / created / absent / unresolved and unlocks ledger on absent', async () => {
    writeFileManageMark({ fileId: FILE_ID_1, mailId: MAIL_ID_1, state: 'unknown' })

    const submittedRes = await verifyFileManageMail(
      makeTransport(op => op === 'getFlowInfo'
        ? { ok: true, data: flowPendingResponse(MAIL_ID_1) }
        : { ok: true, data: baseMailInfoResponse(MAIL_ID_1) }),
      { fileIds: [FILE_ID_1], mailId: MAIL_ID_1 }
    )
    expect(submittedRes).toMatchObject({ ok: true, resolution: 'submitted', mailId: MAIL_ID_1 })

    const createdRes = await verifyFileManageMail(
      makeTransport(op => op === 'getFlowInfo'
        ? { ok: true, data: { ClientInfo: { IsLogin: true, Status: true, Result: true }, Result: { obj_id: MAIL_ID_1, flow_type: 'CO', status: 0, node_code: '', cur_node_id: '' } } }
        : { ok: true, data: baseMailInfoResponse(MAIL_ID_1) }),
      { fileIds: [FILE_ID_1], mailId: MAIL_ID_1 }
    )
    expect(createdRes).toMatchObject({ ok: true, resolution: 'created', mailId: MAIL_ID_1 })

    const absentBridge = {
      request: vi.fn(async () => ({
        type: MessageType.VerifyFileManageResult,
        payload: await verifyFileManageMail(
          makeTransport(op => op === 'getFlowInfo'
            ? { ok: true, data: { ClientInfo: { IsLogin: true, Status: true, Result: false }, Result: { obj_id: MAIL_ID_1, flow_type: 'CO', status: 0, node_code: '', cur_node_id: '' } } }
            : { ok: true, data: { ClientInfo: { IsLogin: true, Status: true, Result: false }, mail_info: null } }),
          { fileIds: [FILE_ID_1], mailId: MAIL_ID_1 }
        ),
      })),
    } as unknown as MessageBridge

    const verifiedAbsent = await runFileManageVerify(absentBridge, { fileIds: [FILE_ID_1], mailId: MAIL_ID_1 })
    expect(verifiedAbsent).toMatchObject({ ok: true, resolution: 'absent', unlocked: true })
    expect(readFileManageLedger().find(m => m.fileId === FILE_ID_1)).toBeUndefined()

    const unresolvedRes = await verifyFileManageMail(
      makeTransport(() => ({ ok: false, error: { code: 'NETWORK_ERROR', message: 'timeout', retryable: true } })),
      { fileIds: [FILE_ID_1], mailId: MAIL_ID_1 }
    )
    expect(unresolvedRes).toMatchObject({ ok: false, resolution: 'unresolved' })
  })

  it('verifies without mailId by scanning Getmaildraft + GetProcessByTypeCO + GetMailFile and fails closed on errors', async () => {
    const foundDraft = await verifyFileManageMail(
      makeTransport((op, params) => {
        if (op === 'getMailDraft') {
          return {
            ok: true,
            data: {
              ClientInfo: { IsLogin: true, Status: true, Result: true },
              TableRowsCount: '1',
              TableRows: [{ mail_id: MAIL_ID_2, mail_subject: '关于PA25210181CND办登通知' }],
            },
          }
        }
        if (op === 'mailProcess') {
          return { ok: true, data: { ClientInfo: { IsLogin: true, Status: true, Result: false }, TableRowsCount: '0', TableRows: null } }
        }
        if (op === 'getMailFile') {
          return {
            ok: true,
            data: {
              ClientInfo: { IsLogin: true, Status: true, Result: true },
              TableRowsCount: '1',
              TableRows: [{ file_id: params.get('mail_id') === MAIL_ID_2 ? FILE_ID_1 : FILE_ID_2, file_name: 'a.pdf' }],
            },
          }
        }
        return { ok: true, data: { ClientInfo: { IsLogin: true, Status: true, Result: true } } }
      }),
      { fileIds: [FILE_ID_1], subject: '关于PA25210181CND办登通知' }
    )
    expect(foundDraft).toMatchObject({ ok: true, resolution: 'created', mailId: MAIL_ID_2 })

    const absentScan = await verifyFileManageMail(
      makeTransport(op => {
        if (op === 'getMailDraft' || op === 'mailProcess') {
          return { ok: true, data: { ClientInfo: { IsLogin: true, Status: true, Result: false }, TableRowsCount: '0', TableRows: null } }
        }
        return { ok: true, data: { ClientInfo: { IsLogin: true, Status: true, Result: true }, TableRows: [], TableRowsCount: '0' } }
      }),
      { fileIds: [FILE_ID_1], subject: '不存在的主题' }
    )
    expect(absentScan).toMatchObject({ ok: true, resolution: 'absent', mailId: '' })

    const errorScan = await verifyFileManageMail(
      makeTransport(op => op === 'getMailDraft'
        ? { ok: true, data: { ClientInfo: { IsLogin: true, Status: false, Result: false, Message: '系统繁忙' } } }
        : { ok: true, data: { ClientInfo: { IsLogin: true, Status: true, Result: false }, TableRowsCount: '0', TableRows: null } }),
      { fileIds: [FILE_ID_1], subject: '关于PA25210181CND办登通知' }
    )
    expect(errorScan).toMatchObject({ ok: false, resolution: 'unresolved' })
  })

  it('auto-heals pre-existing unknown locks during runFileManageSubmitWithRecovery (submitted / created / absent / unresolved)', async () => {
    // 1. Pre-existing unknown -> verified submitted -> 0 SubmitFileManage calls
    writeFileManageMark({ fileId: FILE_ID_1, mailId: MAIL_ID_1, state: 'unknown' })
    const bSubmittedRequest = vi.fn(async (msg: { type: string }) => {
        if (msg.type === MessageType.VerifyFileManage) {
          return {
            type: MessageType.VerifyFileManageResult,
            payload: { ok: true, resolution: 'submitted', mailId: MAIL_ID_1, message: '原站已提审', steps: [{ name: '核验发文流程', ok: true }] },
          }
        }
      throw new Error('SubmitFileManage must not be called when already submitted')
    })
    const bSubmitted = { request: bSubmittedRequest } as unknown as MessageBridge
    const r1 = await runFileManageSubmitWithRecovery(bSubmitted, SENDER_ID, sampleItem(), { resumeDelaysMs: [0] })
    expect(r1.results[0].state).toBe('submitted')
    expect(bSubmittedRequest).toHaveBeenCalledTimes(1)

    // 2. Pre-existing unknown -> verified created -> resumes using recovered mailId
    await clearFileManageMarks([FILE_ID_1])
    writeFileManageMark({ fileId: FILE_ID_1, mailId: '', state: 'unknown' })
    const submitPayloads: Array<{ items?: FileManageSubmitItem[] }> = []
    const bCreated = {
      request: vi.fn(async (msg: { type: string; payload?: { items?: FileManageSubmitItem[] } }) => {
        if (msg.type === MessageType.VerifyFileManage) {
          return {
            type: MessageType.VerifyFileManageResult,
            payload: { ok: true, resolution: 'created', mailId: MAIL_ID_2, message: '找到草稿', steps: [{ name: '核对候选发文附件', ok: true }] },
          }
        }
        submitPayloads.push(msg.payload ?? {})
        return {
          type: MessageType.SubmitFileManageResult,
          payload: {
            stopped: false,
            results: [{ fileId: FILE_ID_1, mailId: MAIL_ID_2, state: 'submitted', message: '已提交给默认审核人。', steps: [{ name: '提交审核', ok: true }] }],
          },
        }
      }),
    } as unknown as MessageBridge
    const r2 = await runFileManageSubmitWithRecovery(bCreated, SENDER_ID, sampleItem(), { resumeDelaysMs: [0] })
    expect(r2.results[0].state).toBe('submitted')
    expect(submitPayloads[0]?.items?.[0]?.mailId).toBe(MAIL_ID_2)

    // 3. Pre-existing unknown -> verified absent -> unlocks and creates + submits
    await clearFileManageMarks([FILE_ID_1])
    writeFileManageMark({ fileId: FILE_ID_1, mailId: '', state: 'unknown' })
    const bAbsent = {
      request: vi.fn(async (msg: { type: string }) => {
        if (msg.type === MessageType.VerifyFileManage) {
          return {
            type: MessageType.VerifyFileManageResult,
            payload: { ok: true, resolution: 'absent', mailId: '', message: '原站无记录', steps: [{ name: '核对候选发文附件', ok: true }] },
          }
        }
        return {
          type: MessageType.SubmitFileManageResult,
          payload: {
            stopped: false,
            results: [{ fileId: FILE_ID_1, mailId: MAIL_ID_1, state: 'submitted', message: '已提交给默认审核人。', steps: [{ name: '提交审核', ok: true }] }],
          },
        }
      }),
    } as unknown as MessageBridge
    const r3 = await runFileManageSubmitWithRecovery(bAbsent, SENDER_ID, sampleItem(), { resumeDelaysMs: [0] })
    expect(r3.results[0].state).toBe('submitted')

    // 4. Pre-existing unknown -> unresolved -> fails closed, never sends SubmitFileManage
    await clearFileManageMarks([FILE_ID_1])
    writeFileManageMark({ fileId: FILE_ID_1, mailId: MAIL_ID_1, state: 'unknown' })
    const bUnresolvedRequest = vi.fn(async (msg: { type: string }) => {
        if (msg.type === MessageType.VerifyFileManage) {
          return {
            type: MessageType.VerifyFileManageResult,
            payload: { ok: false, resolution: 'unresolved', mailId: MAIL_ID_1, message: '网络异常', steps: [{ name: '核验原站存在性', ok: false }] },
          }
        }
      throw new Error('SubmitFileManage must not be called when verify is unresolved')
    })
    const bUnresolved = { request: bUnresolvedRequest } as unknown as MessageBridge
    const r4 = await runFileManageSubmitWithRecovery(bUnresolved, SENDER_ID, sampleItem(), { resumeDelaysMs: [0] })
    expect(r4.results[0].state).toBe('unknown')
    expect(bUnresolvedRequest).toHaveBeenCalledTimes(1)
  })

  it('auto-resumes transient created failure, heals live unknown via verify, does not retry fatal errors, and supports manual resume', async () => {
    expect(isTransientFileManageFailure('保存收件人的响应无法确认，没有提交。')).toBe(true)
    expect(isTransientFileManageFailure('发文已创建。默认审核人不在下一节点的候选人里，没有提交。')).toBe(false)
    expect(isTransientFileManageFailure('EASY 登录已失效，请重新登录。')).toBe(false)

    // Mid-run created transient -> auto-resumes reusing mailId
    await clearFileManageMarks([FILE_ID_1])
    let subCalls = 0
    const bRetryCreated = {
      request: vi.fn(async () => {
        subCalls += 1
        if (subCalls === 1) {
          return {
            type: MessageType.SubmitFileManageResult,
            payload: {
              stopped: true,
              results: [{ fileId: FILE_ID_1, mailId: MAIL_ID_1, state: 'created', message: '保存收件人的响应无法确认，没有提交。', steps: [{ name: '保存收件人、抄送与正文', ok: false }] }],
            },
          }
        }
        return {
          type: MessageType.SubmitFileManageResult,
          payload: {
            stopped: false,
            results: [{ fileId: FILE_ID_1, mailId: MAIL_ID_1, state: 'submitted', message: '已提交给默认审核人。', steps: [{ name: '提交审核', ok: true }] }],
          },
        }
      }),
    } as unknown as MessageBridge
    const rCreated = await runFileManageSubmitWithRecovery(bRetryCreated, SENDER_ID, sampleItem(), { resumeDelaysMs: [0, 0] })
    expect(subCalls).toBe(2)
    expect(rCreated.results[0].state).toBe('submitted')
    expect(rCreated.results[0].steps?.some(s => s.name === '自动续传第 1 次')).toBe(true)

    // Live unknown -> verify recovers created -> resumes to submitted
    await clearFileManageMarks([FILE_ID_1])
    let liveSub = 0
    const bLiveUnknown = {
      request: vi.fn(async (msg: { type: string }) => {
        if (msg.type === MessageType.VerifyFileManage) {
          return {
            type: MessageType.VerifyFileManageResult,
            payload: { ok: true, resolution: 'created', mailId: MAIL_ID_2, message: '草稿已存在', steps: [{ name: '核对候选发文附件', ok: true }] },
          }
        }
        liveSub += 1
        if (liveSub === 1) {
          return {
            type: MessageType.SubmitFileManageResult,
            payload: {
              stopped: true,
              results: [{ fileId: FILE_ID_1, mailId: '', state: 'unknown', message: '创建发文的响应无法确认，没有再次创建。', steps: [{ name: '创建发文草稿', ok: false }] }],
            },
          }
        }
        return {
          type: MessageType.SubmitFileManageResult,
          payload: {
            stopped: false,
            results: [{ fileId: FILE_ID_1, mailId: MAIL_ID_2, state: 'submitted', message: '已提交给默认审核人。', steps: [{ name: '提交审核', ok: true }] }],
          },
        }
      }),
    } as unknown as MessageBridge
    const rLive = await runFileManageSubmitWithRecovery(bLiveUnknown, SENDER_ID, sampleItem(), { resumeDelaysMs: [0, 0] })
    expect(rLive.results[0].state).toBe('submitted')
    expect(liveSub).toBe(2)

    // Non-transient business error -> no retries
    await clearFileManageMarks([FILE_ID_1])
    let fatalSub = 0
    const bFatal = {
      request: vi.fn(async () => {
        fatalSub += 1
        return {
          type: MessageType.SubmitFileManageResult,
          payload: {
            stopped: true,
            results: [{ fileId: FILE_ID_1, mailId: MAIL_ID_1, state: 'created', message: '发文已创建。默认审核人不在下一节点的候选人里，没有提交。', steps: [{ name: '读取审批流程与审核人', ok: false }] }],
          },
        }
      }),
    } as unknown as MessageBridge
    const rFatal = await runFileManageSubmitWithRecovery(bFatal, SENDER_ID, sampleItem(), { resumeDelaysMs: [0, 0] })
    expect(fatalSub).toBe(1)
    expect(rFatal.results[0].state).toBe('created')

    // Manual resume completes verify + submit with merged steps
    await clearFileManageMarks([FILE_ID_1])
    writeFileManageMark({ fileId: FILE_ID_1, mailId: '', state: 'unknown' })
    const bManual = {
      request: vi.fn(async (msg: { type: string }) => {
        if (msg.type === MessageType.VerifyFileManage) {
          return {
            type: MessageType.VerifyFileManageResult,
            payload: { ok: true, resolution: 'absent', mailId: '', message: '原站无记录', steps: [{ name: '扫描发文草稿箱', ok: true }] },
          }
        }
        return {
          type: MessageType.SubmitFileManageResult,
          payload: {
            stopped: false,
            results: [{ fileId: FILE_ID_1, mailId: MAIL_ID_1, state: 'submitted', message: '已提交给默认审核人。', steps: [{ name: '提交审核', ok: true }] }],
          },
        }
      }),
    } as unknown as MessageBridge
    const rManual = await runFileManageResume(bManual, SENDER_ID, sampleItem(), { resumeDelaysMs: [0] })
    expect(rManual.results[0].state).toBe('submitted')
    expect(rManual.results[0].steps?.map(s => s.name)).toContain('启动自动核验')
    expect(rManual.results[0].steps?.map(s => s.name)).toContain('提交审核')
  })
})

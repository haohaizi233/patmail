import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildCmbCaseSearchParams,
  createCmbAutomationHandler,
  runCmbEasyCheckMailIdsExistPageWorld,
  runCmbEasyCrossVerifyMailsPageWorld,
  runCmbEasyMarkFnPageWorld,
  runCmbEasyOpenMailTabPageWorld,
  runCmbEasySendTaskPageWorld,
  runCmbEasyVerifySendPageWorld,
} from '../../../src/background/cmb-transfer-page-world'
import type { RecoveryTransport } from '../../../src/recovery/client'
import type { EasyConnectionContext } from '../../../src/shared/connection'
import { CMB_AUTOMATION_CHANNEL, type CmbSendTaskPayload } from '../../../src/shared/cmb-transfer-channel'
import { CMB_MAIL_DEFAULTS } from '../../../src/workflow/cmb-transfer'

const FILE_1 = '11111111-1111-4111-8111-111111111111'
const FILE_EXTRA = '22222222-2222-4222-8222-222222222222'
const MAIL_TYPE_1 = 'd805399d-005d-45c1-ba67-ccad04cd9b1f'
const MAIL_ID = '33333333-3333-4333-8333-333333333333'
const CUST_ID = '44444444-4444-4444-8444-444444444444'
const MAILSET_ID = '55555555-5555-4555-8555-555555555555'
const FLOW_ID = '66666666-6666-4666-8666-666666666666'
const NODE_FIRST = '77777777-7777-4777-8777-777777777777'
const NODE_END = '88888888-8888-4888-8888-888888888888'
const LIST_END = '99999999-9999-4999-8999-999999999999'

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
    if (req.op === 'heads') {
      const payload = Array.from(store.entries()).map(([k, v]) => ({
        scope: k.replace(`${req.slot}:`, ''),
        revision: v.revision,
        payload: v.payload,
      }))
      return { ok: true, payload }
    }
    return { ok: true }
  }
}

function makeConnection(overrides: Partial<EasyConnectionContext> = {}): EasyConnectionContext {
  return {
    sessionStatus: 'authenticated',
    easyTabId: 88,
    easyOrigin: 'http://183.36.43.66:88',
    operatorId: 'op-cmb',
    displayName: '测试员',
    lastOperatorId: 'op-cmb',
    lastCheckedAt: '',
    lastDisplayName: '测试员',
    accountOffer: null,
    connectionVersion: 1,
    message: '',
    ...overrides,
  }
}

function sampleTask(overrides: Partial<CmbSendTaskPayload> = {}): CmbSendTaskPayload {
  return {
    taskKey: `branch-1-acceptance:${FILE_1}`,
    branchIndex: 1,
    branchLabel: '专利申请受理通知书',
    caseVolume: 'PA260001CN',
    mailTypeId: MAIL_TYPE_1,
    mailTypeName: '递交报告',
    paired: false,
    needAttachments: true,
    attachmentKeyword: '递交文件合并档',
    replaceReplyText: true,
    files: [{ fileId: FILE_1, fileName: '受理通知书.pdf', fileDescription: '专利申请受理通知书' }],
    mailConfig: { ...CMB_MAIL_DEFAULTS, fixedBcc: [...CMB_MAIL_DEFAULTS.fixedBcc] },
    submitFlow: true,
    ...overrides,
  }
}

describe('cmb-transfer-page-world', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it('marks FN via SaveFileReceiveInfo and confirms via GetFileReceiveInfo readback on ambiguous reply', async () => {
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'SaveFileReceiveInfo') {
        expect(params.file_status_id).toBe('FN')
        expect(params.isbatch).toBe('true')
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: false, Message: '' } })
      }
      if (params.Call === 'GetFileReceiveInfo') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: true },
          FileReceiveInfo: [{ file_id: FILE_1, file_status_id: 'FN' }],
        })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
    })

    const res = await runCmbEasyMarkFnPageWorld('batch-1', [FILE_1])
    expect(res.ok).toBe(true)
    expect(res.receipt?.status).toBe('marked')
  })

  it('runs end-to-end send task: create draft, attach 递交文件合并档, transform body, save, and submit END flow', async () => {
    let savedBody = ''
    let savedTo = ''
    let savedCc = ''
    let savedBcc = ''
    let boundFileIds = ''
    let boundFileNames = ''
    let boundLogPage = ''
    let mailFileCalls = 0
    let submittedNextCode = ''
    const REBOUND_NEW_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'MailCustomer') {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: false }, objid: MAIL_ID })
      }
      if (params.Call === 'MailinfoInit') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          mailsettinglist: [{ mailset_id: MAILSET_ID, SMTPFromEmail: 'sjhcip23@centips.com', is_default: true }],
        })
      }
      if (params.Call === 'GetMailInfo') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          MailInfo: [{
            mail_id: MAIL_ID,
            customer_id: CUST_ID,
            mail_type_id: MAIL_TYPE_1,
            mailset_id: MAILSET_ID,
            mail_subject: '递交报告',
            mail_body: '<p>敬启者：</p><table><tr><td>文号</td><td></td><td>备注</td></tr><tr><td>PA01</td><td> </td><td>无</td></tr></table><p>请于规定期限前回复我所。</p>',
            is_zip: '0',
          }],
        })
      }
      if (params.Call === 'GetMailFile') {
        mailFileCalls += 1
        // Simulate real EASY .66 behavior: InsSelectFiles creates a brand new mail-attachment file_id.
        const rows = mailFileCalls >= 2
          ? [
              { file_id: FILE_1, file_name: 'PA260001CN-专利申请受理通知书.pdf', file_type: '专利申请受理通知书' },
              { file_id: REBOUND_NEW_ID, file_name: 'PA260001CN-递交文件合并档.pdf', file_type: '递交文件合并档' },
            ]
          : [{ file_id: FILE_1, file_name: 'PA260001CN-专利申请受理通知书.pdf', file_type: '专利申请受理通知书' }]
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          TableRows: rows,
        })
      }
      if (params.Call === 'GetCaseContact') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          CaseContact: [
            { contact_name: '苗洋', email: 'miaoyang_sz@cmbchina.com' },
            { contact_name: '严有强', email: 'yanyouqiang@cmbchina.com' },
          ],
        })
      }
      if (params.Call === 'GetSignature') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          Signature: [{ signature_name: '张志梅', signature_content: '<p>张志梅</p>' }],
        })
      }
      if (params.Call === 'GetAllFiles') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          TableRows: [
            { file_id: FILE_EXTRA, case_volume: 'PA260001CN', file_name: '递交文件合并档.pdf', file_desc: '递交文件合并档' },
          ],
        })
      }
      if (params.Call === 'InsSelectFiles') {
        boundFileIds = params.file_ids
        boundFileNames = params.file_names
        boundLogPage = params.log_pagename
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
      }
      if (params.Call === 'SaveMailRalteCaseFile') {
        throw new Error('SaveMailRalteCaseFile must not be used to attach new case files')
      }
      if (params.Call === 'SaveMailInfo') {
        savedBody = params.mail_body
        savedTo = params.mail_to
        savedCc = params.mail_cc
        savedBcc = params.mail_bcc
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: false } })
      }
      if (params.Call === 'GetFlowInfo') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          Result: { flow_id: FLOW_ID, flow_type: 'CO', status: '-1', cur_node_id: NODE_FIRST, node_code: 'FIRST' },
        })
      }
      if (params.Call === 'GetFlowSubmit') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          Result: [
            { seq: 1, next: 2, node_id: NODE_FIRST, node_code: 'FIRST', node_name_zh_cn: '发起' },
            { seq: 2, next: 0, node_id: NODE_END, list_id: LIST_END, node_code: 'END', node_name_zh_cn: '结束' },
          ],
        })
      }
      if (params.Call === 'GetUrgencyList') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          UrgencyList: [{ urgency_id: 'u-1', seq: 1 }],
        })
      }
      if (params.Call === 'GetFlowLastStatus') {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true }, last_status: null })
      }
      if (params.Call === 'MailSubmit') {
        submittedNextCode = params.f_next_node_code
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
    })

    const res = await runCmbEasySendTaskPageWorld(sampleTask(), '', { Call: 'GetSearchFiles' })
    expect(res.ok).toBe(true)
    expect(res.receipt?.status).toBe('submitted')
    expect(res.receipt?.mailId).toBe(MAIL_ID)
    expect(boundFileIds).toBe(FILE_EXTRA)
    expect(boundFileNames).toBe('PA260001CN-递交文件合并档.pdf')
    expect(boundLogPage).toBe('SelectAllFiles.aspx')
    expect(res.receipt?.attachmentNames).toEqual([
      'PA260001CN-专利申请受理通知书.pdf',
      'PA260001CN-递交文件合并档.pdf',
    ])
    expect(savedTo).toBe('zhangmihao2@cmbchina.com(zhangmihao2@cmbchina.com);')
    expect(savedCc).toBe('miaoyang_sz@cmbchina.com(miaoyang_sz@cmbchina.com);严有强(yanyouqiang@cmbchina.com);')
    expect(savedBcc).toBe('csm24@centips.com(csm24@centips.com);sjhcip23@centips.com(sjhcip23@centips.com);')
    expect(savedBody).toContain('张老师：')
    expect(savedBody).not.toContain('敬启者')
    expect(savedBody).toContain('<tr><td>文号</td><td>备注</td></tr>')
    expect(savedBody).toContain(CMB_MAIL_DEFAULTS.replyReplacement)
    expect(savedBody).toContain('张志梅')
    expect(submittedNextCode).toBe('END')
  })

  it('enforces write-switch gate and reuses WAL mailId on resumeSendTask without recreating draft', async () => {
    let writeOpen = false
    const executeScript = vi.fn(async (injection: { func: unknown; args: unknown[] }) => {
      if (injection.func === runCmbEasySendTaskPageWorld) {
        const passedMailId = injection.args[1] as string
        if (!passedMailId) {
          return [{
            result: {
              ok: false,
              error: 'SaveMailInfo 超时',
              receipt: {
                taskKey: sampleTask().taskKey,
                caseVolume: 'PA260001CN',
                status: 'pending_verification',
                mailId: MAIL_ID,
                steps: [],
                finishedAt: new Date().toISOString(),
                writeStarted: true,
                canResume: true,
              },
            },
          }]
        }
        return [{
          result: {
            ok: true,
            receipt: {
              taskKey: sampleTask().taskKey,
              caseVolume: 'PA260001CN',
              status: 'draft_saved',
              mailId: passedMailId,
              steps: [{ name: '保存邮件草稿', ok: true }],
              finishedAt: new Date().toISOString(),
              writeStarted: true,
            },
          },
        }]
      }
      if (injection.func === runCmbEasyVerifySendPageWorld) {
        return [{ result: { ok: true, receipt: { taskKey: sampleTask().taskKey, caseVolume: '', status: 'submitted', mailId: MAIL_ID, steps: [], finishedAt: new Date().toISOString() } } }]
      }
      if (injection.func === runCmbEasyOpenMailTabPageWorld) {
        return [{ result: { ok: true } }]
      }
      return [{ result: { ok: true } }]
    })

    const handler = createCmbAutomationHandler({
      extensionId: 'ext-id',
      journal: createMemoryJournal(),
      getConnectionContext: () => makeConnection(),
      isWriteSwitchOpen: () => writeOpen,
      allowsEasyOrigin: () => true,
      executeScript,
    })
    const sender = { id: 'ext-id', url: 'chrome-extension://ext-id/app.html#/workflow' } as chrome.runtime.MessageSender

    const blocked = await handler({ channel: CMB_AUTOMATION_CHANNEL, action: 'executeSendTask', task: sampleTask() }, sender)
    expect(blocked).toMatchObject({ ok: false })
    expect(executeScript).not.toHaveBeenCalled()

    writeOpen = true
    const first = await handler({ channel: CMB_AUTOMATION_CHANNEL, action: 'executeSendTask', task: sampleTask() }, sender)
    expect(first).toMatchObject({ ok: false, receipt: { status: 'pending_verification', mailId: MAIL_ID } })

    const resumed = await handler({ channel: CMB_AUTOMATION_CHANNEL, action: 'resumeSendTask', task: sampleTask() }, sender)
    expect(resumed).toMatchObject({ ok: true, receipt: { status: 'draft_saved', mailId: MAIL_ID } })
    const sendCalls = executeScript.mock.calls.filter(([inj]) => inj.func === runCmbEasySendTaskPageWorld)
    expect(sendCalls[1]?.[0].args[1]).toBe(MAIL_ID)

    const opened = await handler({ channel: CMB_AUTOMATION_CHANNEL, action: 'openEasyMail', mailId: MAIL_ID, title: 'PA260001CN' }, sender)
    expect(opened).toEqual({ ok: true })
  })

  it('clears default fileclass in buildCmbCaseSearchParams so 递交文件合并档 is searchable', () => {
    const params = buildCmbCaseSearchParams('PA260001CN')
    expect(params.case_volume).toBe('PA260001CN')
    expect(params.fileclass).toBe('')
  })

  it('falls back to GetSearchFiles when GetAllFiles is empty and filters to PDF when onlyPdf is true', async () => {
    const FILE_ZIP = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const FILE_PDF_NEW = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    let boundFileIds = ''
    let boundFileNames = ''
    let searchFallbackCalls = 0
    let mailFileCalls = 0

    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'MailinfoInit') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          mailsettinglist: [{ mailset_id: MAILSET_ID, SMTPFromEmail: 'sjhcip23@centips.com', is_default: true }],
        })
      }
      if (params.Call === 'GetMailInfo') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          MailInfo: [{
            mail_id: MAIL_ID,
            customer_id: CUST_ID,
            mail_type_id: MAIL_TYPE_1,
            mailset_id: MAILSET_ID,
            mail_subject: '递交报告',
            mail_body: '<p>正文</p>',
            is_zip: '0',
          }],
        })
      }
      if (params.Call === 'GetMailFile') {
        mailFileCalls += 1
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          TableRows: mailFileCalls >= 2
            ? [
                { file_id: FILE_1, file_name: 'PA260001CN-专利申请受理通知书.pdf', file_type: '专利申请受理通知书' },
                { file_id: FILE_PDF_NEW, file_name: 'PA260001CN-递交文件合并档.pdf', file_type: '递交文件合并档' },
              ]
            : [{ file_id: FILE_1, file_name: 'PA260001CN-专利申请受理通知书.pdf', file_type: '专利申请受理通知书' }],
        })
      }
      if (params.Call === 'GetCaseContact') {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true }, CaseContact: [] })
      }
      if (params.Call === 'GetAllFiles') {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
      }
      if (params.Call === 'GetSearchFiles') {
        searchFallbackCalls += 1
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          TableRows: [
            { file_id: FILE_ZIP, case_volume: 'PA260001CN', file_name: '递交文件合并档.zip', file_desc: '递交文件合并档' },
            { file_id: FILE_EXTRA, case_volume: 'PA260001CN', file_name: '递交文件合并档.pdf', file_desc: '递交文件合并档' },
          ],
        })
      }
      if (params.Call === 'InsSelectFiles') {
        boundFileIds = params.file_ids
        boundFileNames = params.file_names
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
      }
      if (params.Call === 'SaveMailInfo') {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: false } })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
    })

    const res = await runCmbEasySendTaskPageWorld(
      sampleTask({ submitFlow: false, mailConfig: { ...CMB_MAIL_DEFAULTS, fixedBcc: [...CMB_MAIL_DEFAULTS.fixedBcc], onlyPdf: true } }),
      MAIL_ID,
      { Call: 'GetSearchFiles', fileclass: '' }
    )
    expect(res.ok).toBe(true)
    expect(searchFallbackCalls).toBe(1)
    expect(boundFileIds).toBe(FILE_EXTRA)
    expect(boundFileNames).toBe('PA260001CN-递交文件合并档.pdf')
  })

  it('fails closed into pending_verification when InsSelectFiles succeeds but GetMailFile readback lacks the attachment', async () => {
    let insCalls = 0
    let saveCalled = false
    let submitCalled = false

    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'MailinfoInit') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          mailsettinglist: [{ mailset_id: MAILSET_ID, SMTPFromEmail: 'sjhcip23@centips.com', is_default: true }],
        })
      }
      if (params.Call === 'GetMailInfo') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          MailInfo: [{
            mail_id: MAIL_ID,
            customer_id: CUST_ID,
            mail_type_id: MAIL_TYPE_1,
            mailset_id: MAILSET_ID,
            mail_subject: '递交报告',
            mail_body: '<p>正文</p>',
            is_zip: '0',
          }],
        })
      }
      if (params.Call === 'GetMailFile') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          TableRows: [{ file_id: FILE_1, file_name: 'PA260001CN-专利申请受理通知书.pdf', file_type: '专利申请受理通知书' }],
        })
      }
      if (params.Call === 'GetCaseContact') {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true }, CaseContact: [] })
      }
      if (params.Call === 'GetAllFiles') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          TableRows: [{ file_id: FILE_EXTRA, case_volume: 'PA260001CN', file_name: '递交文件合并档.pdf', file_desc: '递交文件合并档' }],
        })
      }
      if (params.Call === 'InsSelectFiles') {
        insCalls += 1
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
      }
      if (params.Call === 'SaveMailInfo') {
        saveCalled = true
        return Response.json({ ClientInfo: { IsLogin: true, Status: true } })
      }
      if (params.Call === 'MailSubmit') {
        submitCalled = true
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
    })

    const res = await runCmbEasySendTaskPageWorld(sampleTask(), MAIL_ID, { Call: 'GetSearchFiles', fileclass: '' })
    expect(res.ok).toBe(false)
    expect(res.receipt?.status).toBe('pending_verification')
    if (!res.ok) expect(res.error).toContain('GetMailFile')
    expect(insCalls).toBe(1)
    expect(saveCalled).toBe(false)
    expect(submitCalled).toBe(false)
  })

  it('skips InsSelectFiles when resumed draft already contains the target attachment', async () => {
    let allFilesCalled = false
    let insCalled = false

    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'MailinfoInit') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          mailsettinglist: [{ mailset_id: MAILSET_ID, SMTPFromEmail: 'sjhcip23@centips.com', is_default: true }],
        })
      }
      if (params.Call === 'GetMailInfo') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          MailInfo: [{
            mail_id: MAIL_ID,
            customer_id: CUST_ID,
            mail_type_id: MAIL_TYPE_1,
            mailset_id: MAILSET_ID,
            mail_subject: '递交报告',
            mail_body: '<p>正文</p>',
            is_zip: '0',
          }],
        })
      }
      if (params.Call === 'GetMailFile') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          TableRows: [
            { file_id: FILE_1, file_name: 'PA260001CN-专利申请受理通知书.pdf', file_type: '专利申请受理通知书' },
            { file_id: FILE_EXTRA, file_name: 'PA260001CN-递交文件合并档.pdf', file_type: '递交文件合并档' },
          ],
        })
      }
      if (params.Call === 'GetCaseContact') {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true }, CaseContact: [] })
      }
      if (params.Call === 'GetAllFiles') {
        allFilesCalled = true
        return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
      }
      if (params.Call === 'InsSelectFiles') {
        insCalled = true
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
      }
      if (params.Call === 'SaveMailInfo') {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: false } })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
    })

    const res = await runCmbEasySendTaskPageWorld(sampleTask({ submitFlow: false }), MAIL_ID, { Call: 'GetSearchFiles', fileclass: '' })
    expect(res.ok).toBe(true)
    expect(allFilesCalled).toBe(false)
    expect(insCalled).toBe(false)
    expect(res.receipt?.steps.some(s => (s.detail ?? '').includes('跳过重复补挂'))).toBe(true)
  })

  it('retries EASY 系统繁忙 on SaveFileReceiveInfo and confirms via GetFileReceiveInfo (Result=false, Status=true)', async () => {
    let saveCalls = 0
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'SaveFileReceiveInfo') {
        saveCalls += 1
        if (saveCalls === 1) {
          return Response.json({ ClientInfo: { IsLogin: true, Status: false, Result: false, Message: '系统繁忙，请求失败，请稍后重试！' } })
        }
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
      }
      if (params.Call === 'GetFileReceiveInfo') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: false },
          FileReceiveInfo: [{ file_id: FILE_1, file_status_id: 'UN' }],
        })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: false } })
    })

    const res = await runCmbEasyMarkFnPageWorld('batch-busy', [FILE_1])
    expect(res.ok).toBe(true)
    expect(res.receipt?.status).toBe('marked')
    expect(saveCalls).toBe(2)
  })

  it('keeps strict single-attempt invariant on MailCustomer HTTP 502', async () => {
    let createCalls = 0
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'MailCustomer') {
        createCalls += 1
        return new Response('Bad Gateway', { status: 502 })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true } })
    })

    const res = await runCmbEasySendTaskPageWorld(sampleTask(), '', { Call: 'GetSearchFiles', fileclass: '' })
    expect(res.ok).toBe(false)
    expect(res.receipt?.status).toBe('pending_verification')
    expect(createCalls).toBe(1)
  })

  it('retries busy reads, applies GetMailRule subject fallback, mailset Signature fallback, verifies attachments and SaveMailInfo, and recovers MailSubmit timeout via END readback', async () => {
    let mailInfoCalls = 0
    let contactCalls = 0
    let saveCalls = 0
    let flowCalls = 0
    let submitCalls = 0
    let savedSubject = ''
    let savedBody = ''
    let mailFileCalls = 0

    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'MailCustomer') {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: false }, objid: MAIL_ID })
      }
      if (params.Call === 'MailinfoInit') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: false },
          mailsettinglist: [{
            mailset_id: MAILSET_ID,
            SMTPFromEmail: '',
            exchange_email: 'sjhcip23@centips.com',
            cn_name: '招商专员',
            Signature: '&lt;p&gt;张志梅&lt;/p&gt;',
            is_default: false,
          }],
        })
      }
      if (params.Call === 'GetMailInfo') {
        mailInfoCalls += 1
        if (mailInfoCalls === 1) {
          return Response.json({ ClientInfo: { IsLogin: true, Status: false, Message: '系统繁忙，请求失败，请稍后重试！' } })
        }
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: false },
          MailInfo: [{
            mail_id: MAIL_ID,
            customer_id: CUST_ID,
            mail_type_id: MAIL_TYPE_1,
            mailset_id: MAILSET_ID,
            mail_subject: '',
            mail_body: '<p>敬启者：正文</p>',
            is_zip: '0',
          }],
        })
      }
      if (params.Call === 'GetMailRule') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: false },
          subject: { subject: '【规则主题】递交报告' },
        })
      }
      if (params.Call === 'GetMailFile') {
        mailFileCalls += 1
        const rows = mailFileCalls >= 2
          ? [{ file_id: FILE_1, file_name: '受理通知书.pdf' }, { file_id: FILE_EXTRA, file_name: '递交文件合并档.pdf' }]
          : [{ file_id: FILE_1, file_name: '受理通知书.pdf' }]
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: false }, TableRows: rows })
      }
      if (params.Call === 'GetCaseContact') {
        contactCalls += 1
        expect(params.customer_id).toBeUndefined()
        if (contactCalls === 1) {
          return Response.json({ ClientInfo: { IsLogin: true, Status: false, Message: '系统繁忙，请稍后重试！' } })
        }
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: false },
          CaseContact: [{ contact_name: '苗洋', email: 'miaoyang_sz@cmbchina.com' }],
        })
      }
      if (params.Call === 'GetSignature') {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: false }, Signature: [] })
      }
      if (params.Call === 'GetMailSignatureSettingList') {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: false }, TableRows: [] })
      }
      if (params.Call === 'GetAllFiles') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: false },
          TableRows: [{ file_id: FILE_EXTRA, case_volume: 'PA260001CN', file_name: '递交文件合并档.pdf', file_desc: '递交文件合并档' }],
        })
      }
      if (params.Call === 'InsSelectFiles') {
        return Response.json({ ClientInfo: { IsLogin: true, Status: false, Message: '系统繁忙，请求失败，请稍后重试！' } })
      }
      if (params.Call === 'SaveMailRalteCaseFile') {
        throw new Error('SaveMailRalteCaseFile must not be used to attach new case files')
      }
      if (params.Call === 'SaveMailInfo') {
        saveCalls += 1
        savedSubject = params.mail_subject
        savedBody = params.mail_body
        if (saveCalls === 1) {
          return Response.json({ ClientInfo: { IsLogin: true, Status: false, Message: '系统繁忙，请求失败，请稍后重试！' } })
        }
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
      }
      if (params.Call === 'GetFlowInfo') {
        flowCalls += 1
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: false },
          Result: {
            flow_id: FLOW_ID,
            flow_type: 'CO',
            status: flowCalls >= 2 ? '5000' : '-1',
            cur_node_id: flowCalls >= 2 ? NODE_END : NODE_FIRST,
            node_code: flowCalls >= 2 ? 'END' : 'FIRST',
          },
        })
      }
      if (params.Call === 'GetFlowSubmit') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: false },
          Result: [
            { seq: 1, next: 2, node_id: NODE_FIRST, node_code: 'FIRST', node_name_zh_cn: '发起' },
            { seq: 2, next: 0, node_id: NODE_END, list_id: LIST_END, node_code: 'END', node_name_zh_cn: '结束' },
          ],
        })
      }
      if (params.Call === 'GetUrgencyList') {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: false }, UrgencyList: [{ urgency_id: 'u-1', seq: 1 }] })
      }
      if (params.Call === 'GetFlowLastStatus') {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: false }, last_status: null })
      }
      if (params.Call === 'MailSubmit') {
        submitCalls += 1
        return new Response('Gateway Timeout', { status: 504 })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: false } })
    })

    const res = await runCmbEasySendTaskPageWorld(sampleTask(), '', { Call: 'GetSearchFiles', fileclass: '' })
    expect(res.ok).toBe(true)
    expect(res.receipt?.status).toBe('submitted')
    expect(mailInfoCalls).toBeGreaterThanOrEqual(2)
    expect(contactCalls).toBe(2)
    expect(saveCalls).toBe(2)
    expect(submitCalls).toBe(1)
    expect(savedSubject).toBe('【规则主题】递交报告')
    expect(savedBody).toContain('张志梅')
  })

  it('fails closed into pending_verification when GetCaseContact fails persistently', async () => {
    let saveCalled = false
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'MailCustomer') {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: false }, objid: MAIL_ID })
      }
      if (params.Call === 'MailinfoInit') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: false },
          mailsettinglist: [{ mailset_id: MAILSET_ID, SMTPFromEmail: 'sjhcip23@centips.com', is_default: true }],
        })
      }
      if (params.Call === 'GetMailInfo') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: false },
          MailInfo: [{ mail_id: MAIL_ID, customer_id: CUST_ID, mail_type_id: MAIL_TYPE_1, mailset_id: MAILSET_ID, mail_subject: '测试', mail_body: '<p>正文</p>' }],
        })
      }
      if (params.Call === 'GetMailFile') {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: false }, TableRows: [{ file_id: FILE_1, file_name: '受理通知书.pdf' }] })
      }
      if (params.Call === 'GetCaseContact') {
        return Response.json({ ClientInfo: { IsLogin: true, Status: false, Message: '联系人服务异常' } })
      }
      if (params.Call === 'SaveMailInfo') {
        saveCalled = true
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: false } })
    })

    const res = await runCmbEasySendTaskPageWorld(sampleTask({ needAttachments: false, submitFlow: false }), '', {})
    expect(res.ok).toBe(false)
    expect(res.receipt?.status).toBe('pending_verification')
    expect(res.receipt?.canResume).toBe(true)
    expect(res.receipt?.mailId).toBe(MAIL_ID)
    expect(saveCalled).toBe(false)
  })

  it('protects markFnBatch per fileId across overlapping batches and blocks pending files', async () => {
    const journal = createMemoryJournal()
    const executeScript = vi.fn(async (injection: { func: unknown; args: unknown[] }) => {
      if (injection.func === runCmbEasyMarkFnPageWorld) {
        const [bKey, fIds] = injection.args as [string, string[]]
        return [{
          result: {
            ok: true,
            receipt: {
              batchKey: bKey,
              fileIds: fIds,
              status: 'marked',
              steps: [{ name: '批量标记已登回执(FN)', ok: true }],
              finishedAt: new Date().toISOString(),
            },
          },
        }]
      }
      return [{ result: { ok: true } }]
    })
    const handler = createCmbAutomationHandler({
      extensionId: 'ext-id',
      journal,
      getConnectionContext: () => makeConnection(),
      isWriteSwitchOpen: () => true,
      allowsEasyOrigin: () => true,
      executeScript,
    })
    const sender = { id: 'ext-id', url: 'chrome-extension://ext-id/app.html#/workflow' } as chrome.runtime.MessageSender

    const first = await handler({ channel: CMB_AUTOMATION_CHANNEL, action: 'markFnBatch', batchKey: 'batch-a', fileIds: [FILE_1, FILE_EXTRA] }, sender)
    expect(first).toMatchObject({ ok: true, receipt: { status: 'marked' } })
    expect(executeScript).toHaveBeenCalledTimes(1)

    const subset = await handler({ channel: CMB_AUTOMATION_CHANNEL, action: 'markFnBatch', batchKey: 'batch-b', fileIds: [FILE_1] }, sender)
    expect(subset).toMatchObject({ ok: true, receipt: { status: 'marked' } })
    expect(executeScript).toHaveBeenCalledTimes(1)

    // Seed a pending WAL record for FILE_EXTRA2 and verify it blocks overlapping writes
    const pendingFile = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const pendingScope = JSON.stringify(['cmb-transfer-fn', 'http://183.36.43.66:88', 'op-cmb', 'batch-pending'])
    await journal({
      slot: 'workflow-write',
      scope: pendingScope,
      op: 'put',
      expectedRevision: 0,
      payload: {
        step: 'mark-fn',
        at: Date.now(),
        state: 'pending',
        progress: { phase: 'writing', writeStarted: true, fileIds: [pendingFile] },
      },
    })
    const blocked = await handler({ channel: CMB_AUTOMATION_CHANNEL, action: 'markFnBatch', batchKey: 'batch-c', fileIds: [pendingFile] }, sender)
    expect(blocked).toMatchObject({ ok: false })
    expect(executeScript).toHaveBeenCalledTimes(1)
  })

  it('restores submitted status accurately in syncWalStates from checkpointed resultStatus', async () => {
    const journal = createMemoryJournal()
    const taskKey = sampleTask().taskKey
    const scope = JSON.stringify(['cmb-transfer-send', 'http://183.36.43.66:88', 'op-cmb', taskKey])
    await journal({
      slot: 'workflow-write',
      scope,
      op: 'put',
      expectedRevision: 0,
      payload: {
        step: 'send-mail',
        at: Date.now(),
        state: 'completed',
        progress: {
          phase: 'completed',
          writeStarted: true,
          mailId: MAIL_ID,
          resultStatus: 'submitted',
          lastStep: '核验流程节点',
        },
      },
    })
    const handler = createCmbAutomationHandler({
      extensionId: 'ext-id',
      journal,
      getConnectionContext: () => makeConnection(),
      isWriteSwitchOpen: () => true,
      allowsEasyOrigin: () => true,
      executeScript: vi.fn(),
    })
    const sender = { id: 'ext-id', url: 'chrome-extension://ext-id/app.html#/workflow' } as chrome.runtime.MessageSender
    const synced = await handler({ channel: CMB_AUTOMATION_CHANNEL, action: 'syncWalStates', taskKeys: [taskKey], fnFileIds: [] }, sender)
    expect(synced).toMatchObject({
      ok: true,
      sendReceipts: {
        [taskKey]: { status: 'submitted', mailId: MAIL_ID },
      },
    })
  })

  it('formats _file_names, falls back to first inventor email, and submits to reviewer 张志梅', async () => {
    const CASE_ID = '99999999-9999-4999-8999-999999999999'
    const CUSTOMER_ID = '88888888-8888-4888-8888-888888888888'
    const REVIEWER_ID = '822f9419-8b93-4026-86a7-34ddbf007f63'
    let createdNames = ''
    let savedCc = ''
    let submittedNextUserId = ''
    let submittedNextUserName = ''
    let submittedNextCode = ''

    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'MailCustomer') {
        createdNames = params._file_names
        return Response.json({ ClientInfo: { IsLogin: true, Status: true }, objid: MAIL_ID })
      }
      if (params.Call === 'MailinfoInit') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          mailsettinglist: [{ mailset_id: MAILSET_ID, SMTPFromEmail: 'sjhcip23@centips.com', is_default: true }],
        })
      }
      if (params.Call === 'GetMailInfo') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          MailInfo: [{ mail_id: MAIL_ID, customer_id: CUSTOMER_ID, mailset_id: MAILSET_ID, mail_subject: 's', mail_body: '敬启者：' }],
        })
      }
      if (params.Call === 'GetMailFile') {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [{ file_id: FILE_1, file_name: 'a.pdf' }] })
      }
      if (params.Call === 'GetCaseContact') {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true }, CaseContact: [] })
      }
      if (params.Call === 'GetPatentData') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          Inventors: [{ cn_name: '李发明', email: 'li.inv@cmbchina.com' }],
        })
      }
      if (params.Call === 'SaveMailInfo') {
        savedCc = params.mail_cc
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
      }
      if (params.Call === 'GetFlowInfo') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          Result: { flow_id: FLOW_ID, flow_type: 'CO', status: '-1', node_code: 'FIRST' },
        })
      }
      if (params.Call === 'GetFlowSubmit') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          Result: [
            { seq: 1, next: 2, node_id: NODE_FIRST, node_code: 'FIRST', node_name_zh_cn: '发起' },
            { seq: 2, next: 3, node_id: '77777777-7777-4777-8777-777777777777', list_id: LIST_END, node_code: 'AUDIT', status: '2000', node_name_zh_cn: '复核' },
          ],
        })
      }
      if (params.Call === 'GetUrgencyList') {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true }, UrgencyList: [{ urgency_id: 'u-1', seq: 1 }] })
      }
      if (params.Call === 'GetFlowLastStatus') {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true }, last_status: null })
      }
      if (params.Call === 'MailSubmit') {
        submittedNextUserId = params.f_next_user_id
        submittedNextUserName = params.f_next_user_name
        submittedNextCode = params.f_next_node_code
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
    })

    const task = sampleTask({
      needAttachments: false,
      files: [{ fileId: FILE_1, fileName: '100001.pdf', fileDescription: '办理登记手续通知书', caseId: CASE_ID }],
      mailConfig: {
        ...CMB_MAIL_DEFAULTS,
        reviewerId: REVIEWER_ID,
        reviewerName: '张志梅',
        autoAppendCaseContact: true,
        fallbackFirstInventor: true,
      },
    })

    const res = await runCmbEasySendTaskPageWorld(task, '', { Call: 'GetSearchFiles' })
    expect(res).toMatchObject({ ok: true, receipt: { status: 'in_review' } })
    expect(createdNames).toBe('PA260001CN-办理登记手续通知书.pdf')
    expect(savedCc).toContain('李发明(li.inv@cmbchina.com);')
    expect(submittedNextCode).toBe('AUDIT')
    expect(submittedNextUserId).toBe(REVIEWER_ID)
    expect(submittedNextUserName).toBe('张志梅')
  })

  it('uses built-in signatureFallbackHtml when EASY signature endpoints and mailset Signature are empty', async () => {
    let savedBody = ''
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const body = typeof init?.body === 'string' ? init.body : ''
      const params = Object.fromEntries(new URLSearchParams(body))
      if (params.Call === 'MailCustomer') {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true }, objid: MAIL_ID })
      }
      if (params.Call === 'MailinfoInit') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          mailsettinglist: [{
            mailset_id: MAILSET_ID,
            SMTPFromEmail: 'sjhcip23@centips.com',
            Signature: '',
            is_default: true,
          }],
        })
      }
      if (params.Call === 'GetMailInfo') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: false },
          MailInfo: [{
            mail_id: MAIL_ID,
            customer_id: CUST_ID,
            mail_type_id: MAIL_TYPE_1,
            mailset_id: MAILSET_ID,
            mail_subject: '测试主题',
            mail_body: savedBody || '<p>敬启者：正文</p>',
            is_zip: '0',
          }],
        })
      }
      if (params.Call === 'GetMailFile') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: false },
          TableRows: [{ file_id: FILE_1, file_name: 'PA260001CN-初步审查合格通知书.pdf' }],
        })
      }
      if (params.Call === 'GetCaseContact') {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: false }, CaseContact: [] })
      }
      if (params.Call === 'GetSignature') {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: false }, Signature: [] })
      }
      if (params.Call === 'GetMailSignatureSettingList') {
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: false }, TableRows: [] })
      }
      if (params.Call === 'SaveMailInfo') {
        savedBody = params.mail_body ?? ''
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
    })

    const task = sampleTask({
      needAttachments: false,
      submitFlow: false,
      mailConfig: {
        ...CMB_MAIL_DEFAULTS,
        autoAppendCaseContact: false,
      },
    })

    const res = await runCmbEasySendTaskPageWorld(task, '', { Call: 'GetSearchFiles' })
    fetchMock.mockRestore()
    expect(res).toMatchObject({ ok: true, receipt: { status: 'draft_saved' } })
    expect(savedBody).toContain('张志梅（流程管理中心）')
    expect(savedBody).toContain('patmail-cmb-sig')
    expect(res.receipt?.steps.some(s => s.detail?.includes('签名：张志梅（内置兜底）'))).toBe(true)
  })

  it('prunes empty data column 贵方案号 (ignoring header text) during page-world send transform', async () => {
    let savedBody = ''
    const originalHtml =
      '<p>敬启者：</p><table><colgroup><col class="a"><col class="b"><col class="c"></colgroup>' +
      '<tr><th>序号</th><th>贵方案号</th><th>我方案号</th></tr>' +
      '<tr><td>1</td><td>&#160;</td><td>PA26111250CND</td></tr></table>'
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const body = typeof init?.body === 'string' ? init.body : ''
      const params = Object.fromEntries(new URLSearchParams(body))
      if (params.Call === 'MailCustomer') return Response.json({ ClientInfo: { IsLogin: true, Status: true }, objid: MAIL_ID })
      if (params.Call === 'MailinfoInit') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          mailsettinglist: [{ mailset_id: MAILSET_ID, SMTPFromEmail: 'sjhcip23@centips.com', Signature: '', is_default: true }],
        })
      }
      if (params.Call === 'GetMailInfo') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: false },
          MailInfo: [{ mail_id: MAIL_ID, customer_id: CUST_ID, mail_type_id: MAIL_TYPE_1, mailset_id: MAILSET_ID, mail_subject: '测试主题', mail_body: originalHtml, is_zip: '0' }],
        })
      }
      if (params.Call === 'GetMailFile') return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: false }, TableRows: [{ file_id: FILE_1, file_name: 'a.pdf' }] })
      if (params.Call === 'GetCaseContact') return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: false }, CaseContact: [] })
      if (params.Call === 'GetSignature') return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: false }, Signature: [] })
      if (params.Call === 'GetMailSignatureSettingList') return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: false }, TableRows: [] })
      if (params.Call === 'SaveMailInfo') {
        savedBody = params.mail_body ?? ''
        return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true, Result: true } })
    })
    const res = await runCmbEasySendTaskPageWorld(sampleTask({ needAttachments: false, submitFlow: false }), '', { Call: 'GetSearchFiles' })
    fetchMock.mockRestore()
    expect(res.ok).toBe(true)
    expect(savedBody).not.toContain('贵方案号')
    expect(savedBody).not.toContain('class="b"')
    expect(savedBody).toContain('我方案号')
    expect(savedBody).toContain('PA26111250CND')
  })

  it('resets WAL when draft is explicitly deleted on EASY across executeSendTask, verifySendTask, and syncWalStates', async () => {
    const journal = createMemoryJournal()
    const task = sampleTask({ submitFlow: false, needAttachments: false })
    const scope = JSON.stringify(['cmb-transfer-send', 'http://183.36.43.66:88', 'op-cmb', task.taskKey])
    const sender = { id: 'ext-id', url: 'chrome-extension://ext-id/app.html' } as chrome.runtime.MessageSender
    const mailIdNew = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

    await journal({
      slot: 'workflow-write',
      scope,
      op: 'put',
      expectedRevision: 0,
      payload: {
        step: 'send-mail',
        at: Date.now(),
        state: 'completed',
        progress: { phase: 'completed', writeStarted: true, mailId: MAIL_ID, submitFlow: false, resultStatus: 'draft_saved', lastStep: '保存发文草稿' },
      },
    })

    const existStatus = { value: 'deleted' as 'exists' | 'deleted' | 'unknown' }
    const executeScript = vi.fn(async (inj: { func: (...args: never[]) => unknown }) => {
      if (inj.func === runCmbEasyCheckMailIdsExistPageWorld) {
        return [{ result: { [MAIL_ID]: existStatus.value } }]
      }
      if (inj.func === runCmbEasyVerifySendPageWorld) {
        return [{
          result: {
            ok: false,
            error: '原站未查到该发文草稿，可能已删除。',
            receipt: { taskKey: task.taskKey, caseVolume: '', status: 'failed', mailId: MAIL_ID, steps: [], finishedAt: new Date().toISOString(), writeStarted: false, retryable: true },
          },
        }]
      }
      return [{
        result: {
          ok: true,
          receipt: { taskKey: task.taskKey, caseVolume: task.caseVolume, status: 'draft_saved', mailId: mailIdNew, steps: [{ name: '创建发文草稿', ok: true }], finishedAt: new Date().toISOString(), writeStarted: true, retryable: false },
        },
      }]
    })

    const handler = createCmbAutomationHandler({
      extensionId: 'ext-id',
      journal,
      getConnectionContext: () => makeConnection(),
      isWriteSwitchOpen: () => true,
      allowsEasyOrigin: () => true,
      executeScript,
    })

    // 1. Unknown status must NOT reset WAL (preserve duplicate-write protection)
    existStatus.value = 'unknown'
    const blocked = await handler({ channel: CMB_AUTOMATION_CHANNEL, action: 'executeSendTask', task }, sender) as { ok: boolean; error?: string }
    expect(blocked.ok).toBe(false)
    expect(blocked.error).toContain('已完成')

    // 2. Confirmed deleted in syncWalStates clears WAL and returns clearedSendTaskKeys
    existStatus.value = 'deleted'
    const synced = await handler({ channel: CMB_AUTOMATION_CHANNEL, action: 'syncWalStates', taskKeys: [task.taskKey], fnFileIds: [] }, sender) as {
      ok: boolean; sendReceipts: Record<string, unknown>; clearedSendTaskKeys?: string[]
    }
    expect(synced.ok).toBe(true)
    expect(synced.sendReceipts[task.taskKey]).toBeUndefined()
    expect(synced.clearedSendTaskKeys).toEqual([task.taskKey])

    // 3. Re-executing now succeeds and writes a fresh draft
    const rerun = await handler({ channel: CMB_AUTOMATION_CHANNEL, action: 'executeSendTask', task }, sender) as { ok: boolean; receipt?: { mailId?: string } }
    expect(rerun.ok).toBe(true)
    expect(rerun.receipt?.mailId).toBe(mailIdNew)

    // 4. verifySendTask resets WAL when draft is explicitly deleted
    const verified = await handler({ channel: CMB_AUTOMATION_CHANNEL, action: 'verifySendTask', taskKey: task.taskKey, mailId: mailIdNew }, sender) as { ok: boolean; receipt?: { writeStarted?: boolean } }
    expect(verified.ok).toBe(false)
    expect(verified.receipt?.writeStarted).toBe(false)
    const afterVerify = await journal({ slot: 'workflow-write', scope, op: 'get' })
    expect((afterVerify.payload as { state?: string })?.state).toBe('not-sent')

    // 5. Submitted record must NEVER be reset even if check says deleted
    await journal({
      slot: 'workflow-write',
      scope,
      op: 'put',
      expectedRevision: afterVerify.revision ?? 0,
      payload: {
        step: 'send-mail',
        at: Date.now(),
        state: 'completed',
        progress: { phase: 'completed', writeStarted: true, mailId: MAIL_ID, submitFlow: true, resultStatus: 'submitted', lastStep: '免审发文已提交至 END' },
      },
    })
    const syncedSubmitted = await handler({ channel: CMB_AUTOMATION_CHANNEL, action: 'syncWalStates', taskKeys: [task.taskKey], fnFileIds: [] }, sender) as {
      ok: boolean; sendReceipts: Record<string, { status?: string }>; clearedSendTaskKeys?: string[]
    }
    expect(syncedSubmitted.sendReceipts[task.taskKey]?.status).toBe('submitted')
    expect(syncedSubmitted.clearedSendTaskKeys).toBeUndefined()
  })

  it('cross-verifies drafts and submitted mails on EASY and backfills empty local WAL', async () => {
    const draftMailId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const sentMailId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const body = typeof init?.body === 'string' ? init.body : ''
      const params = Object.fromEntries(new URLSearchParams(body))
      if (params.Call === 'Getmaildraft') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          TableRowsCount: '2',
          TableRows: [
            {
              mail_id: draftMailId,
              mail_subject: '关于转达--PA26111250CND-发明专利申请初步审查合格通知书',
              mail_type: '发明专利申请初步审查合格通知书转达',
              create_time: '2026-12-21 09:00:00',
            },
            {
              mail_id: MAIL_ID,
              mail_subject: '关于转达--PA26112259CND-发明专利申请初步审查合格通知书',
              mail_type: '发明专利申请初步审查合格通知书转达',
              create_time: '2026-12-21 09:01:00',
            },
          ],
        })
      }
      if (params.Call === 'Getmaillist') {
        const element = params.Element ?? ''
        if (element.includes('招商银行') && element.includes('2026-12-01')) {
          return Response.json({
            ClientInfo: { IsLogin: true, Status: true },
            TableRowsCount: '1',
            TableRows: [
              {
                mail_id: sentMailId,
                case_volume: 'PA26112259CND',
                mail_subject: '关于转达--PA26112259CND-发明专利申请初步审查合格通知书',
                mail_type: '发明专利申请初步审查合格通知书转达',
                node_name: '结束',
                send_time: '2026-12-21 09:10:00',
              },
            ],
          })
        }
        return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRowsCount: '0', TableRows: [] })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
    })

    const hits = await runCmbEasyCrossVerifyMailsPageWorld({
      customerName: '招商银行',
      createStartDate: '2026-12-01',
      tasks: [
        {
          taskKey: 'b2:1',
          caseVolume: 'PA26111250CND',
          mailTypeName: '发明专利申请初步审查合格通知书转达',
          fileDescriptions: ['发明专利申请初步审查合格通知书'],
        },
        {
          taskKey: 'b2:2',
          caseVolume: 'PA26112259CND',
          mailTypeName: '发明专利申请初步审查合格通知书转达',
          fileDescriptions: ['发明专利申请初步审查合格通知书'],
        },
        {
          taskKey: 'b2:3',
          caseVolume: 'PA26999999CND',
          mailTypeName: '发明专利申请初步审查合格通知书转达',
          fileDescriptions: ['发明专利申请初步审查合格通知书'],
        },
      ],
    })
    fetchMock.mockRestore()

    expect(hits['b2:1']?.status).toBe('draft_saved')
    expect(hits['b2:1']?.mailId).toBe(draftMailId)
    // Submitted in Getmaillist takes precedence over draft in Getmaildraft
    expect(hits['b2:2']?.status).toBe('submitted')
    expect(hits['b2:2']?.mailId).toBe(sentMailId)
    expect(hits['b2:3']).toBeUndefined()

    const journal = createMemoryJournal()
    const sender = { id: 'ext-id', url: 'chrome-extension://ext-id/app.html' } as chrome.runtime.MessageSender
    const handler = createCmbAutomationHandler({
      extensionId: 'ext-id',
      journal,
      getConnectionContext: () => makeConnection(),
      isWriteSwitchOpen: () => true,
      allowsEasyOrigin: () => true,
      executeScript: vi.fn(async () => [{ result: hits }]),
    })
    const synced = await handler(
      {
        channel: CMB_AUTOMATION_CHANNEL,
        action: 'syncWalStates',
        taskKeys: ['b2:1', 'b2:2', 'b2:3'],
        fnFileIds: [],
        customerName: '招商银行',
        createStartDate: '2026-12-01',
        sendTasks: [
          { taskKey: 'b2:1', caseVolume: 'PA26111250CND', mailTypeName: '发明专利申请初步审查合格通知书转达', fileDescriptions: [] },
          { taskKey: 'b2:2', caseVolume: 'PA26112259CND', mailTypeName: '发明专利申请初步审查合格通知书转达', fileDescriptions: [] },
        ],
      },
      sender
    ) as { ok: boolean; crossVerifiedCount?: number; sendReceipts: Record<string, { status: string; mailId?: string }> }
    expect(synced.ok).toBe(true)
    expect(synced.crossVerifiedCount).toBe(2)
    expect(synced.sendReceipts['b2:1']).toMatchObject({ status: 'draft_saved', mailId: draftMailId })
    expect(synced.sendReceipts['b2:2']).toMatchObject({ status: 'submitted', mailId: sentMailId })

    const walScope = JSON.stringify(['cmb-transfer-send', 'http://183.36.43.66:88', 'op-cmb', 'b2:2'])
    const backfilled = await journal({ slot: 'workflow-write', scope: walScope, op: 'get' })
    expect(backfilled.payload).toMatchObject({
      state: 'completed',
      progress: { mailId: sentMailId, resultStatus: 'submitted' },
    })
  })

  it('flags unformatted drafts with empty 贵方案号 column as pending_verification on verify', async () => {
    const rawTableHtml =
      '<table><tr><td>序号</td><td>贵方案号</td><td>我方案号</td></tr><tr><td>1</td><td></td><td>PA26111250CND</td></tr></table>'
    const prunedTableHtml =
      '<table><tr><td>序号</td><td>我方案号</td></tr><tr><td>1</td><td>PA26111250CND</td></tr></table>'

    let currentBody = rawTableHtml
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'GetMailInfo') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: false },
          MailInfo: [{ mail_id: MAIL_ID, mail_body: currentBody }],
        })
      }
      if (params.Call === 'GetFlowInfo') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: false },
          Result: { node_code: 'FIRST' },
        })
      }
      if (params.Call === 'GetMailFile') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: false },
          TableRows: [{ file_name: '受理通知书.pdf' }],
        })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true } })
    })

    const rawVerify = await runCmbEasyVerifySendPageWorld('b1:1', MAIL_ID)
    expect(rawVerify.ok).toBe(false)
    expect(rawVerify.receipt?.status).toBe('pending_verification')
    expect(rawVerify.receipt?.canResume).toBe(true)

    currentBody = prunedTableHtml
    const prunedVerify = await runCmbEasyVerifySendPageWorld('b1:1', MAIL_ID)
    expect(prunedVerify.ok).toBe(true)
    expect(prunedVerify.receipt?.status).toBe('draft_saved')
  })

  it('distinguishes draft (empty node_name / 启动流程), in_review (流程复核 status=1000), and ended (流程复核 status=5000 / 结束) in cross-verify and heals polluted WAL', async () => {
    const emptyNodeDraftId = '11111111-1111-4111-8111-111111111111'
    const firstNodeDraftId = '22222222-2222-4222-8222-222222222222'
    const reviewMailId = '33333333-3333-4333-8333-333333333333'
    const reviewEndedMailId = '55555555-5555-4555-8555-555555555555'
    const endedMailId = '44444444-4444-4444-8444-444444444444'

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'Getmaildraft') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          TableRowsCount: '1',
          TableRows: [
            {
              mail_id: emptyNodeDraftId,
              mail_subject: '关于转达--PA26111250CND-发明专利申请初步审查合格通知书',
              mail_type: '发明专利申请初步审查合格通知书转达',
              create_time: '2026-12-21',
            },
          ],
        })
      }
      if (params.Call === 'Getmaillist') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          TableRowsCount: '5',
          TableRows: [
            {
              mail_id: emptyNodeDraftId,
              case_volume: 'PA26111250CND',
              mail_subject: '关于转达--PA26111250CND-发明专利申请初步审查合格通知书',
              mail_type: '发明专利申请初步审查合格通知书转达',
              node_name: '',
              send_time: '',
              create_time: '2026-12-21',
            },
            {
              mail_id: firstNodeDraftId,
              case_volume: 'PA26115969CND',
              mail_subject: '关于转达--PA26115969CND-发明专利申请初步审查合格通知书',
              mail_type: '发明专利申请初步审查合格通知书转达',
              node_name: '启动流程',
              send_time: '',
              create_time: '2026-12-21',
            },
            {
              mail_id: reviewMailId,
              case_volume: 'PA2313814CND',
              mail_subject: '关于转达--PA2313814CND-发明专利证书(签章)',
              mail_type: '专利电子证书',
              node_name: '流程复核',
              send_time: '',
              create_time: '2026-12-21',
            },
            {
              mail_id: reviewEndedMailId,
              case_volume: 'PA26112299CND',
              mail_subject: '关于转达--PA26112299CND-发明专利申请初步审查合格通知书',
              mail_type: '发明专利申请初步审查合格通知书转达',
              node_name: '流程复核',
              send_time: '',
              create_time: '2026-12-21',
            },
            {
              mail_id: endedMailId,
              case_volume: 'PA2310427CND',
              mail_subject: '关于转达--PA2310427CND-专利证书',
              mail_type: '专利电子证书',
              node_name: '结束',
              send_time: '2026-12-22',
              create_time: '2026-12-21',
            },
          ],
        })
      }
      if (params.Call === 'GetFlowInfo') {
        if (params.obj_id === reviewEndedMailId) {
          return Response.json({
            ClientInfo: { IsLogin: true, Status: true },
            Result: { status: 5000, node_code: '', node_name_zh_cn: '流程复核' },
          })
        }
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true },
          Result: { status: 1000, node_code: '', node_name_zh_cn: '流程复核' },
        })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true }, TableRows: [] })
    })

    const hits = await runCmbEasyCrossVerifyMailsPageWorld({
      customerName: '招商银行',
      createStartDate: '2026-12-17',
      tasks: [
        { taskKey: 't:empty', caseVolume: 'PA26111250CND', mailTypeName: '发明专利申请初步审查合格通知书转达', fileDescriptions: [] },
        { taskKey: 't:first', caseVolume: 'PA26115969CND', mailTypeName: '发明专利申请初步审查合格通知书转达', fileDescriptions: [] },
        { taskKey: 't:review', caseVolume: 'PA2313814CND', mailTypeName: '专利电子证书', fileDescriptions: [] },
        { taskKey: 't:reviewEnded', caseVolume: 'PA26112299CND', mailTypeName: '发明专利申请初步审查合格通知书转达', fileDescriptions: [] },
        { taskKey: 't:ended', caseVolume: 'PA2310427CND', mailTypeName: '专利电子证书', fileDescriptions: [] },
      ],
    })
    fetchMock.mockRestore()

    expect(hits['t:empty']).toMatchObject({ status: 'draft_saved', mailId: emptyNodeDraftId })
    expect(hits['t:first']).toMatchObject({ status: 'draft_saved', mailId: firstNodeDraftId, flowNodeName: '启动流程' })
    expect(hits['t:review']).toMatchObject({ status: 'in_review', mailId: reviewMailId, flowNodeName: '流程复核' })
    expect(hits['t:reviewEnded']).toMatchObject({ status: 'submitted', mailId: reviewEndedMailId, flowNodeName: '结束' })
    expect(hits['t:ended']).toMatchObject({ status: 'submitted', mailId: endedMailId, flowNodeName: '结束', sendTime: '2026-12-22' })

    // Verify syncWalStates heals historically polluted WAL records marked as 'submitted'
    const journal = createMemoryJournal()
    const origin = 'http://183.36.43.66:88'
    const operator = 'op-cmb'
    for (const [tk, mid] of [['t:empty', emptyNodeDraftId], ['t:review', reviewMailId]] as const) {
      const scope = JSON.stringify(['cmb-transfer-send', origin, operator, tk])
      await journal({
        slot: 'workflow-write',
        scope,
        op: 'put',
        expectedRevision: 0,
        payload: {
          step: 'send-mail',
          at: Date.now(),
          state: 'completed',
          progress: { phase: 'completed', writeStarted: true, mailId: mid, resultStatus: 'submitted', lastStep: '旧误判记录' },
        },
      })
    }

    const sender = { id: 'ext-id', url: 'chrome-extension://ext-id/app.html' } as chrome.runtime.MessageSender
    const handler = createCmbAutomationHandler({
      extensionId: 'ext-id',
      journal,
      getConnectionContext: () => makeConnection(),
      isWriteSwitchOpen: () => true,
      allowsEasyOrigin: () => true,
      executeScript: vi.fn(async () => [{ result: hits }]),
    })
    const synced = await handler(
      {
        channel: CMB_AUTOMATION_CHANNEL,
        action: 'syncWalStates',
        taskKeys: ['t:empty', 't:review', 't:reviewEnded', 't:ended'],
        fnFileIds: [],
        customerName: '招商银行',
        createStartDate: '2026-12-17',
        sendTasks: [
          { taskKey: 't:empty', caseVolume: 'PA26111250CND', mailTypeName: '发明专利申请初步审查合格通知书转达', fileDescriptions: [] },
          { taskKey: 't:review', caseVolume: 'PA2313814CND', mailTypeName: '专利电子证书', fileDescriptions: [] },
          { taskKey: 't:reviewEnded', caseVolume: 'PA26112299CND', mailTypeName: '发明专利申请初步审查合格通知书转达', fileDescriptions: [] },
          { taskKey: 't:ended', caseVolume: 'PA2310427CND', mailTypeName: '专利电子证书', fileDescriptions: [] },
        ],
      },
      sender
    ) as { ok: boolean; crossVerifiedCount?: number; sendReceipts: Record<string, { status: string; flowNodeName?: string; sendTime?: string }> }

    expect(synced.ok).toBe(true)
    expect(synced.crossVerifiedCount).toBe(5)
    expect(synced.sendReceipts['t:empty']?.status).toBe('draft_saved')
    expect(synced.sendReceipts['t:review']).toMatchObject({ status: 'in_review', flowNodeName: '流程复核' })
    expect(synced.sendReceipts['t:reviewEnded']).toMatchObject({ status: 'submitted', flowNodeName: '结束' })
    expect(synced.sendReceipts['t:ended']).toMatchObject({ status: 'submitted', flowNodeName: '结束', sendTime: '2026-12-22' })

    const healedEmpty = await journal({
      slot: 'workflow-write',
      scope: JSON.stringify(['cmb-transfer-send', origin, operator, 't:empty']),
      op: 'get',
    })
    expect(healedEmpty.payload).toMatchObject({ state: 'completed', progress: { resultStatus: 'draft_saved' } })

    const healedReview = await journal({
      slot: 'workflow-write',
      scope: JSON.stringify(['cmb-transfer-send', origin, operator, 't:review']),
      op: 'get',
    })
    expect(healedReview.payload).toMatchObject({ state: 'completed', progress: { resultStatus: 'in_review', flowNodeName: '流程复核' } })
  })

  it('classifies 流程复核 (status=1000) as in_review, status=5000 as ended (submitted), and status=99999 as submitted', async () => {
    const rawTableHtml =
      '<table><tr><td>序号</td><td>贵方案号</td><td>我方案号</td></tr><tr><td>1</td><td></td><td>PA2313814CND</td></tr></table>'
    let flowPayload: Record<string, unknown> = {
      status: 1000,
      node_code: '',
      node_name_zh_cn: '流程复核',
      cur_node_id: '77bc608b-d83f-4fd5-a7bd-b3cd345d3ea6',
    }
    let sendTime = ''

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const params = Object.fromEntries(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
      if (params.Call === 'GetMailInfo') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: false },
          MailInfo: [{ mail_id: MAIL_ID, mail_body: rawTableHtml, send_time: sendTime }],
        })
      }
      if (params.Call === 'GetFlowInfo') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: false },
          Result: flowPayload,
        })
      }
      if (params.Call === 'GetMailFile') {
        return Response.json({
          ClientInfo: { IsLogin: true, Status: true, Result: false },
          TableRows: [{ file_name: '发明专利证书.pdf' }],
        })
      }
      return Response.json({ ClientInfo: { IsLogin: true, Status: true } })
    })

    const inReviewRes = await runCmbEasyVerifySendPageWorld('b4:1', MAIL_ID)
    expect(inReviewRes.ok).toBe(true)
    expect(inReviewRes.receipt).toMatchObject({ status: 'in_review', flowNodeName: '流程复核', canResume: false })

    // Per EASY mail.js: rowflow.node_code == "END" || rowflow.status == "5000" => isFlowEnded = true
    flowPayload = {
      status: 5000,
      node_code: '',
      node_name_zh_cn: '流程复核',
      cur_node_id: '77bc608b-d83f-4fd5-a7bd-b3cd345d3ea6',
    }
    const flowDone5000Res = await runCmbEasyVerifySendPageWorld('b4:1', MAIL_ID)
    expect(flowDone5000Res.ok).toBe(true)
    expect(flowDone5000Res.receipt).toMatchObject({ status: 'submitted', flowNodeName: '结束', canResume: false })

    flowPayload = {
      status: 99999,
      node_code: 'END',
      node_name_zh_cn: '结束',
      cur_node_id: '5A0F9ABF-0816-4FBB-A682-212FDDBE5224',
    }
    sendTime = '2026-12-22'
    const endedRes = await runCmbEasyVerifySendPageWorld('b4:1', MAIL_ID)
    fetchMock.mockRestore()
    expect(endedRes.ok).toBe(true)
    expect(endedRes.receipt).toMatchObject({ status: 'submitted', flowNodeName: '结束', sendTime: '2026-12-22', canResume: false })
  })

  it('marks WAL as completed when executeSendTask returns in_review and syncWalStates preserves in_review', async () => {
    const journal = createMemoryJournal()
    const task = sampleTask()
    const handler = createCmbAutomationHandler({
      extensionId: 'ext-id',
      journal,
      getConnectionContext: () => makeConnection(),
      isWriteSwitchOpen: () => true,
      allowsEasyOrigin: () => true,
      executeScript: vi.fn(async (injection: { func: unknown }) => {
        if (injection.func === runCmbEasyCheckMailIdsExistPageWorld) {
          return [{ result: { [MAIL_ID]: 'exists' } }]
        }
        return [
          {
            result: {
              ok: true,
              receipt: {
                taskKey: task.taskKey,
                caseVolume: task.caseVolume,
                status: 'in_review',
                mailId: MAIL_ID,
                flowNodeName: '流程复核',
                steps: [{ name: '提交发文流程', ok: true, detail: '已提交至复核人「张志梅」' }],
                finishedAt: new Date().toISOString(),
                writeStarted: true,
                retryable: false,
              },
            },
          },
        ]
      }),
    })
    const sender = { id: 'ext-id', url: 'chrome-extension://ext-id/app.html#/workflow' } as chrome.runtime.MessageSender

    const execRes = await handler({ channel: CMB_AUTOMATION_CHANNEL, action: 'executeSendTask', task }, sender)
    expect(execRes).toMatchObject({ ok: true, receipt: { status: 'in_review', mailId: MAIL_ID } })

    const scope = JSON.stringify(['cmb-transfer-send', 'http://183.36.43.66:88', 'op-cmb', task.taskKey])
    const walHead = await journal({ slot: 'workflow-write', scope, op: 'get' })
    expect((walHead.payload as { state?: string })?.state).toBe('completed')

    const syncRes = (await handler(
      { channel: CMB_AUTOMATION_CHANNEL, action: 'syncWalStates', taskKeys: [task.taskKey], fnFileIds: [] },
      sender,
    )) as { ok: boolean; sendReceipts: Record<string, { status: string }> }
    expect(syncRes.ok).toBe(true)
    expect(syncRes.sendReceipts[task.taskKey]?.status).toBe('in_review')
  })

  it('rejects 4th concurrent executeSendTask (concurrency cap 3) and duplicate taskKey re-entry', async () => {
    const journal = createMemoryJournal()
    let release!: () => void
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    let active = 0
    let peak = 0
    const handler = createCmbAutomationHandler({
      extensionId: 'ext-id',
      journal,
      getConnectionContext: () => makeConnection(),
      isWriteSwitchOpen: () => true,
      allowsEasyOrigin: () => true,
      executeScript: vi.fn(async (injection: { func: unknown; args: unknown[] }) => {
        if (injection.func === runCmbEasyCheckMailIdsExistPageWorld) return [{ result: {} }]
        active += 1
        peak = Math.max(peak, active)
        await gate
        active -= 1
        const t = injection.args[0] as CmbSendTaskPayload
        return [
          {
            result: {
              ok: true,
              receipt: {
                taskKey: t.taskKey,
                caseVolume: t.caseVolume,
                status: 'draft_saved',
                mailId: MAIL_ID,
                steps: [],
                finishedAt: new Date().toISOString(),
                writeStarted: true,
                retryable: false,
              },
            },
          },
        ]
      }),
    })
    const sender = { id: 'ext-id', url: 'chrome-extension://ext-id/app.html#/workflow' } as chrome.runtime.MessageSender
    const makeTask = (n: number) =>
      sampleTask({
        taskKey: `branch-2-preliminary:0000000${n}-1111-4111-8111-00000000000${n}`,
        files: [{ fileId: `0000000${n}-1111-4111-8111-00000000000${n}`, fileName: `f${n}.pdf`, fileDescription: '初审' }],
      })

    const t1 = makeTask(1)
    const p1 = handler({ channel: CMB_AUTOMATION_CHANNEL, action: 'executeSendTask', task: t1 }, sender)
    const p2 = handler({ channel: CMB_AUTOMATION_CHANNEL, action: 'executeSendTask', task: makeTask(2) }, sender)
    const p3 = handler({ channel: CMB_AUTOMATION_CHANNEL, action: 'executeSendTask', task: makeTask(3) }, sender)
    const pDup = handler({ channel: CMB_AUTOMATION_CHANNEL, action: 'executeSendTask', task: t1 }, sender)
    const p4 = handler({ channel: CMB_AUTOMATION_CHANNEL, action: 'executeSendTask', task: makeTask(4) }, sender)

    const dupRes = (await pDup) as { ok: boolean; error?: string }
    const overRes = (await p4) as { ok: boolean; error?: string }
    expect(dupRes.ok).toBe(false)
    expect(dupRes.error).toContain('正在后台执行中')
    expect(overRes.ok).toBe(false)
    expect(overRes.error).toContain('并发槽位已满')

    release()
    const [r1, r2, r3] = (await Promise.all([p1, p2, p3])) as Array<{ ok: boolean }>
    expect(r1.ok && r2.ok && r3.ok).toBe(true)
    expect(peak).toBe(3)
  })
})

import { afterEach, describe, expect, it, vi } from 'vitest'
import { PUBLICATION_INTAKE_CHANNEL, type PublicationUploadEasyFileReply } from '../../src/shared/publication-intake-channel'
import {
  createPublicationEasyHandler,
  runCreateEasyDispatchDraftPageWorld,
  runUpdateEasyCaseFieldsPageWorld,
  runUploadEasyCaseFilePageWorld,
} from '../../src/background/publication-easy-page-world'

const CASE_ID = '11111111-1111-4111-8111-111111111111'
const PROC_ID = '22222222-2222-4222-8222-222222222222'
const CTRL_PROC_ID = '33333333-3333-4333-8333-333333333333'
const FILE_ID = '44444444-4444-4444-8444-444444444444'
const FILE_DESC_ID = '55555555-5555-4555-8555-555555555555'
const MAIL_TYPE_ID = '66666666-6666-4666-8666-666666666666'
const MAIL_ID = '77777777-7777-4777-8777-777777777777'
const STATUS_ID = '88888888-8888-4888-8888-888888888888'

describe('publication-easy page-world handlers', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('blocks writes when write switch is closed', async () => {
    const handler = createPublicationEasyHandler({
      extensionId: 'ext-1',
      journal: vi.fn(async () => ({ ok: true })) as never,
      isWriteSwitchOpen: () => false,
      allowsEasyOrigin: () => true,
      queryTabs: async () => [{ id: 1, url: 'http://183.36.43.44:88/index.aspx' }],
      executeScript: async () => [],
    })
    const sender = { id: 'ext-1', url: 'chrome-extension://ext-1/app.html' } as chrome.runtime.MessageSender
    const res = (await handler(
      {
        channel: PUBLICATION_INTAKE_CHANNEL,
        action: 'upload-easy-case-file',
        systemMode: 'sme',
        caseId: CASE_ID,
        procId: PROC_ID,
        fileName: 'notice.pdf',
        fileBase64: btoa('pdf'),
        contentType: 'application/pdf',
        fileDescId: FILE_DESC_ID,
      },
      sender
    )) as PublicationUploadEasyFileReply

    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.writeStarted).toBe(false)
      expect(res.error).toContain('写开关')
    }
  })

  it('skips duplicate file upload when same file name already exists in EASY process file list', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        TableRows: [{ file_id: FILE_ID, file_name: 'P-26HC1983US-Notice of Publication.PDF', case_id: CASE_ID }],
      }),
    }))
    vi.stubGlobal('fetch', fetchMock)

    const res = await runUploadEasyCaseFilePageWorld({
      caseId: CASE_ID,
      procId: PROC_ID,
      fileName: 'P-26HC1983US-Notice of Publication.PDF',
      fileBase64: btoa('%PDF-1.4'),
      contentType: 'application/pdf',
      fileDescId: FILE_DESC_ID,
      postDate: '2026-12-10',
      receiptDate: '2026-12-25',
      remark: '',
    })

    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.skipped).toBe(true)
      expect(res.fileId).toBe(FILE_ID)
    }
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('updates case fields via UpdatePatentInfo and verifies via GetCaseInfo readback', async () => {
    let getCount = 0
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const body = typeof init?.body === 'string' ? init.body : ''
      if (url.includes('CaseInfo.ashx') && body.includes('GetCaseInfo')) {
        getCount += 1
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            CaseInfo: [{
              case_id: CASE_ID,
              case_status_id: getCount === 1 ? '00000000-0000-0000-0000-000000000001' : STATUS_ID,
              case_status: getCount === 1 ? '受理' : '公开',
              pub_no: getCount === 1 ? '' : 'US-2026-0397539-A1',
              pub_date_dd: getCount === 1 ? '' : '2026-12-10',
              issue_no: '',
              issue_date_dd: '',
              certificate_no: '',
              expire_date_dd: '',
            }],
          }),
        }
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ ClientInfo: { IsLogin: true, Status: true, Result: true } }),
      }
    })
    vi.stubGlobal('fetch', fetchMock)

    const res = await runUpdateEasyCaseFieldsPageWorld({
      caseId: CASE_ID,
      elementXml: '&lt;p_case_info&gt;&lt;/p_case_info&gt;',
      patch: { case_status_id: STATUS_ID, pub_no: 'US-2026-0397539-A1', pub_date: '2026-12-10' },
    })

    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.verifiedByReadback).toBe(true)
      expect(res.updatedFields).toEqual(['case_status_id', 'pub_no', 'pub_date'])
      expect(res.currentFields.pubNo).toBe('US-2026-0397539-A1')
    }
  })

  it('creates dispatch draft and binds finish_ctrl_proc + proc_ids via SaveMailInfo and SaveMailProcIds', async () => {
    const calls: string[] = []
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const body = typeof init?.body === 'string' ? init.body : ''
      calls.push(`${url}?${body}`)
      if (url.includes('Notice.ashx') && body.includes('MailCustomer')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ ClientInfo: { IsLogin: true, Status: true }, objid: MAIL_ID }) }
      }
      if (body.includes('GetMailInfo')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            MailInfo: [{
              mail_id: MAIL_ID,
              mail_type_id: MAIL_TYPE_ID,
              finish_ctrl_proc: calls.some(c => c.includes('SaveMailInfo')) ? CTRL_PROC_ID : '',
              proc_ids: calls.some(c => c.includes('SaveMailInfo')) ? PROC_ID : '',
            }],
          }),
        }
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ ClientInfo: { IsLogin: true, Status: true, Result: true } }) }
    })
    vi.stubGlobal('fetch', fetchMock)

    const res = await runCreateEasyDispatchDraftPageWorld({
      fileId: FILE_ID,
      fileName: 'notice.pdf',
      mailTypeId: MAIL_TYPE_ID,
      mailStyle: '2',
      finishCtrlProcId: CTRL_PROC_ID,
      procId: PROC_ID,
    })

    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.mailId).toBe(MAIL_ID)
      expect(res.finishCtrlProcId).toBe(CTRL_PROC_ID)
      expect(res.procIds).toEqual([PROC_ID])
      expect(res.verifiedByReadback).toBe(true)
    }
    expect(calls.some(c => c.includes('SaveMailInfo') && c.includes(`finish_ctrl_proc=${CTRL_PROC_ID}`))).toBe(true)
    expect(calls.some(c => c.includes('SaveMailProcIds') && c.includes(`proc_ids=${PROC_ID}`))).toBe(true)
  })
})

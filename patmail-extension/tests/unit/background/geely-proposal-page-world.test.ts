import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createGeelyAutomationHandler,
  runGeelyEasyProposalPageWorld,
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
    const executeScript = vi.fn(async () => [
      {
        result: {
          ok: true,
          receipt: {
            caseNumber: 'JL264960',
            status: 'created',
            steps: [{ name: '主提案最终保存', ok: true }],
            finishedAt: '2026-12-09T01:00:00.000Z',
          },
        },
      },
    ])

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

    // 2. Write switch open -> executes once and records WAL completed
    writeOpen = true
    const first = await handler(
      { channel: GEELY_AUTOMATION_CHANNEL, action: 'executeProposal', item: samplePayload() },
      appSender
    )
    expect(first).toMatchObject({ ok: true, receipt: { caseNumber: 'JL264960', status: 'created' } })
    expect(executeScript).toHaveBeenCalledTimes(1)

    // 3. Second call for same (origin, operator, caseNumber) -> blocked by WAL without re-executing
    const second = await handler(
      { channel: GEELY_AUTOMATION_CHANNEL, action: 'executeProposal', item: samplePayload() },
      appSender
    )
    expect(second).toMatchObject({ ok: false, receipt: { status: 'already_submitted' } })
    expect(executeScript).toHaveBeenCalledTimes(1)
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
    expect(timeoutSpy).not.toHaveBeenCalled()

    const saveCaseCall = recordedCalls.find(c => c.call === 'SaveApplyCase')
    expect(saveCaseCall?.params?.agency_fee_rule).toBe('AX')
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
      if (call === 'SaveInventorInfo') return Response.json({ ClientInfo: { Result: true }, inventor_id: 'new-inv-1' })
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
    expect(calls.some(c => c.call === 'SaveInventorInfo')).toBe(true)
    expect(calls.some(c => c.call === 'AddInventor')).toBe(true)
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
    expect(failedSave.receipt?.status).toBe('failed')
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
    expect(timeoutSpy).not.toHaveBeenCalled()
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.results).toHaveLength(1)
    expect(res.results[0].ok).toBe(true)
    expect(res.results[0].subject).toBe('JL267361_代理机构确认收到委托')
    expect(res.results[0].bodyText).toContain('专利类型： 外观设计')
    expect(res.results[0].bodyText).toContain('发 明 人： 王现强,郑晓楠,阮喆一,万艳娟,王少忠')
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
    expect(timeoutSpy).not.toHaveBeenCalled()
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

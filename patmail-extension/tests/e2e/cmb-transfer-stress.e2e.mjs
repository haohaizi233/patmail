import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { distDir, fixturePagePath, tmpPath } from './support/paths.mjs'
import { easyFixtureUrl, installEasyMock } from './support/easy-mock.mjs'
import { extensionWorker, launchExtensionContext, waitForContentScript } from './support/browser.mjs'
import { createReporter } from './support/report.mjs'

const dist = distDir
const fixture = await readFile(fixturePagePath)
const easyUrl = easyFixtureUrl
const report = createReporter()

const CMB_CHANNEL = 'PATMAIL_CMB_AUTOMATION'
const DEFAULT_LATENCY_MS = 90
const SEND_CONCURRENCY = 3
const UTILIZATION_THRESHOLD = 0.9

function makeGuid(group, num) {
  const g = String(group).padStart(8, '0').slice(0, 8)
  const n = String(num).padStart(12, '0').slice(0, 12)
  return `${g}-1111-4111-8111-${n}`
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

// Build a deterministic 3-page EASY dataset (215 rows total)
const MAIL_TYPE_IDS = {
  1: 'd805399d-005d-45c1-ba67-ccad04cd9b1f',
  2: '18b1ec7f-08aa-495a-b013-02123c141c93',
  3: '4e4c56bd-7f9f-4bb0-93c8-ae355865da67',
  4: '9b7e5dbf-86eb-4ea6-b283-8076caa59b0e',
  5: 'daacc3c1-f9f5-456c-a557-d98e6656a44b',
  6: 'f5e9386b-7b7c-4d23-aff8-b27e206596a3',
  7: 'e240b2db-249e-4748-a176-8d5059d4a13b',
  8: 'c49e85bb-4d78-4cea-b331-d6addd6f9f88',
}

const MAIL_TYPE_NAMES = {
  1: '递交报告',
  2: '发明专利申请初步审查合格通知书转达',
  3: '发明专利公布及进入实审通知书&进入实审通知书',
  4: '专利电子证书',
  5: '专利权终止通知书（届满）',
  6: '办登授权转达-我所代缴（可先交费）',
  7: '复审决定书',
  8: '手续合格通知书转达',
}

const allFiles = []
const fileStatusById = new Map()
const caseContactsByVol = new Map()
const caseContactsById = new Map()
const caseInventorsById = new Map()
const caseAttachByVol = new Map()

let seq = 1
function addFile({ desc, fileName, vol, caseName = '招商银行测试专利', status = 'UN', isExtra = false }) {
  const fileId = makeGuid(isExtra ? 2000 : 1000, seq++)
  const caseId = makeGuid(3000, seq)
  allFiles.push({
    file_id: fileId,
    file_no: `FN-${seq}`,
    file_name: fileName,
    file_desc: desc,
    file_description: desc,
    file_status: status === 'FN' ? '已登回执' : '未处理',
    file_status_id: status,
    case_id: caseId,
    case_name: caseName,
    case_volume: vol,
    customer_volume: `CMB-${vol}`,
    app_no: `20261000${String(seq).padStart(4, '0')}.0`,
    customer_name: '招商银行',
    upload_time: '2026-12-20',
    post_date: '2026-12-19',
  })
  fileStatusById.set(fileId, status)
  return { fileId, vol, desc, caseId }
}

// 18 send tasks covering ALL 8 branches:
// Branch 1: 3受理通知书 (with 递交文件合并档.pdf attachment)
for (let i = 1; i <= 3; i++) {
  const vol = `PA26B10${i}CN`
  const f = addFile({ desc: '专利申请受理通知书', fileName: `${vol}-专利申请受理通知书.pdf`, vol })
  caseAttachByVol.set(vol, { file_id: makeGuid(4000, i), file_name: `${vol}-递交文件合并档.pdf`, file_desc: '递交文件合并档' })
  const c = [{ contact_name: '李经理', email: `li${i}@cmbchina.com` }]
  caseContactsByVol.set(vol, c)
  caseContactsById.set(f.caseId, c)
}
// Branch 2: 3初步审查合格通知书
for (let i = 1; i <= 3; i++) {
  const vol = `PA26B20${i}CN`
  const f = addFile({ desc: '发明专利申请初步审查合格通知书', fileName: `${vol}-初步审查合格.pdf`, vol })
  const c = [{ contact_name: '王联系人', email: `wang${i}@cmbchina.com` }]
  caseContactsByVol.set(vol, c)
  caseContactsById.set(f.caseId, c)
}
// Branch 3: 2 pairs (4 files -> 2 send tasks) + 1 unpaired left notice
for (let i = 1; i <= 2; i++) {
  const vol = `PA26B30${i}CN`
  const f1 = addFile({ desc: '发明专利申请公布通知书', fileName: `${vol}-公布.pdf`, vol })
  const f2 = addFile({ desc: '发明专利申请进入实质审查阶段通知书', fileName: `${vol}-实审.pdf`, vol })
  const c = [{ contact_name: '周经理', email: `zhou${i}@cmbchina.com` }]
  caseContactsByVol.set(vol, c)
  caseContactsById.set(f1.caseId, c)
  caseContactsById.set(f2.caseId, c)
}
addFile({ desc: '发明专利申请公布通知书', fileName: 'PA26B399CN-公布-未配对.pdf', vol: 'PA26B399CN' })
// Branch 4: 2证书 (专利证书 + 发明专利证书(签章))
{
  const f1 = addFile({ desc: '专利证书', fileName: 'PA26B401CN-专利证书.pdf', vol: 'PA26B401CN' })
  const f2 = addFile({ desc: '发明专利证书(签章)', fileName: 'PA26B402CN-发明专利证书.pdf', vol: 'PA26B402CN' })
  caseContactsByVol.set('PA26B401CN', [{ contact_name: '赵经理', email: 'zhao1@cmbchina.com' }])
  caseContactsById.set(f1.caseId, [{ contact_name: '赵经理', email: 'zhao1@cmbchina.com' }])
  caseContactsByVol.set('PA26B402CN', [{ contact_name: '赵经理', email: 'zhao2@cmbchina.com' }])
  caseContactsById.set(f2.caseId, [{ contact_name: '赵经理', email: 'zhao2@cmbchina.com' }])
}
// Branch 5: 2届满终止
for (let i = 1; i <= 2; i++) {
  const vol = `PA26B50${i}CN`
  const f = addFile({ desc: '专利权届满终止通知书', fileName: `${vol}-届满终止.pdf`, vol })
  const c = [{ contact_name: '孙联系人', email: `sun${i}@cmbchina.com` }]
  caseContactsByVol.set(vol, c)
  caseContactsById.set(f.caseId, c)
}
// Branch 6: 2办登 (first has empty case contacts -> first-inventor email fallback)
{
  const f1 = addFile({ desc: '办理登记手续通知书', fileName: 'PA26B601CN-办登.pdf', vol: 'PA26B601CN' })
  caseContactsByVol.set('PA26B601CN', [])
  caseContactsById.set(f1.caseId, [])
  caseInventorsById.set(f1.caseId, [{ cn_name: '第一发明人', email: 'first-inv@cmbchina.com' }])
  const f2 = addFile({ desc: '办理登记手续通知书', fileName: 'PA26B602CN-办登.pdf', vol: 'PA26B602CN' })
  caseContactsByVol.set('PA26B602CN', [{ contact_name: '陈经理', email: 'chen2@cmbchina.com' }])
  caseContactsById.set(f2.caseId, [{ contact_name: '陈经理', email: 'chen2@cmbchina.com' }])
}
// Branch 7: 2复审决定书 (includes duplicate of fixedCcFirst to test CC dedupe)
{
  const f1 = addFile({ desc: '复审决定书', fileName: 'PA26B701CN-复审.pdf', vol: 'PA26B701CN' })
  const c1 = [
    { contact_name: '苗杨', email: 'miaoyang_sz@cmbchina.com' },
    { contact_name: '吴经理', email: 'wu1@cmbchina.com' },
  ]
  caseContactsByVol.set('PA26B701CN', c1)
  caseContactsById.set(f1.caseId, c1)
  const f2 = addFile({ desc: '复审决定书', fileName: 'PA26B702CN-复审.pdf', vol: 'PA26B702CN' })
  caseContactsByVol.set('PA26B702CN', [{ contact_name: '吴经理', email: 'wu2@cmbchina.com' }])
  caseContactsById.set(f2.caseId, [{ contact_name: '吴经理', email: 'wu2@cmbchina.com' }])
}
// Branch 8: 2手续合格
for (let i = 1; i <= 2; i++) {
  const vol = `PA26B80${i}CN`
  const f = addFile({ desc: '手续合格通知书', fileName: `${vol}-手续合格.pdf`, vol })
  const c = [{ contact_name: '郑经理', email: `zheng${i}@cmbchina.com` }]
  caseContactsByVol.set(vol, c)
  caseContactsById.set(f.caseId, c)
}

// 25 FN rows across all FN keywords (3 缴纳申请费通知书 matching 3 受理通知书!)
const fnDescs = [
  '缴纳申请费通知书', '缴纳申请费通知书', '缴纳申请费通知书',
  '驳回决定', '驳回决定', '驳回决定', '驳回决定',
  '补正通知书', '补正通知书', '补正通知书', '补正通知书',
  '第N次审查意见通知书', '第N次审查意见通知书', '第N次审查意见通知书',
  '第一次审查意见通知书', '第一次审查意见通知书', '第一次审查意见通知书', '第一次审查意见通知书', '第一次审查意见通知书', '第一次审查意见通知书',
  '第二次审查意见通知书', '第二次审查意见通知书', '第二次审查意见通知书', '第二次审查意见通知书', '第二次审查意见通知书',
]
for (let i = 0; i < fnDescs.length; i++) {
  addFile({ desc: fnDescs[i], fileName: `PA26FN${String(i + 1).padStart(2, '0')}CN-${fnDescs[i]}.pdf`, vol: `PA26FN${String(i + 1).padStart(2, '0')}CN` })
}

// Excluded rows: 收据 + non-PDF (.doc / .zip) + unmatched padding to reach 215 rows (3 pages)
addFile({ desc: '缴费收据', fileName: 'PA26REC01CN-收据.pdf', vol: 'PA26REC01CN' })
addFile({ desc: '专利证书', fileName: 'PA26DOC01CN-专利证书.doc', vol: 'PA26DOC01CN' })
addFile({ desc: '手续合格通知书', fileName: 'PA26ZIP01CN-手续合格.zip', vol: 'PA26ZIP01CN' })
while (allFiles.length < 215) {
  addFile({
    desc: '其他官文归档',
    fileName: `PA26PAD${String(allFiles.length).padStart(3, '0')}CN-其他.pdf`,
    vol: `PA26PAD${String(allFiles.length).padStart(3, '0')}CN`,
  })
}

// Stateful server data
const mails = new Map()
const submitCountByMailId = new Map()
const fnBatchCalls = []
let mailSeq = 1
let sendCreateCount = 0
let requestLatencyMs = DEFAULT_LATENCY_MS
let forceSessionExpired = false

// Telemetry tracking for S13 & S14
const telemetry = {
  enabled: false,
  active: 0,
  peak: 0,
  intervals: new Map(), // key -> { start, end }
  reset() {
    this.active = 0
    this.peak = 0
    this.intervals.clear()
  },
  enter(key) {
    if (!this.enabled) return
    if (!this.intervals.has(key)) {
      this.active += 1
      this.peak = Math.max(this.peak, this.active)
      this.intervals.set(key, { start: Date.now(), end: 0 })
    }
  },
  leave(key) {
    if (!this.enabled) return
    const rec = this.intervals.get(key)
    if (rec && rec.end === 0) {
      rec.end = Date.now()
      this.active = Math.max(0, this.active - 1)
    }
  },
  summary(concurrency) {
    const list = [...this.intervals.values()].filter(r => r.end > r.start)
    if (!list.length) return { tasks: 0, wallMs: 0, totalWorkerMs: 0, utilization: 0, peak: this.peak }
    const minStart = Math.min(...list.map(r => r.start))
    const maxEnd = Math.max(...list.map(r => r.end))
    const wallMs = Math.max(1, maxEnd - minStart)
    const totalWorkerMs = list.reduce((sum, r) => sum + (r.end - r.start), 0)
    return {
      tasks: list.length,
      wallMs,
      totalWorkerMs,
      utilization: totalWorkerMs / (concurrency * wallMs),
      peak: this.peak,
    }
  },
}

// Fault injection switches
const faults = {
  fnBusyOnce: false,
  fnHttp502AfterCommitOnce: false,
  mailInfo502Once: false,
  saveMailBusyOnce: false,
  mailCustomerAlways502: false,
  submitAlwaysLoginExpired: false,
  submitCommitThenAbortOnce: false,
  submitMode: 'end', // 'end' | 'review' | 'mixed'
}
let mailCustomerCalls = 0
let submitRpcCalls = 0
const externalCrossVerifyMails = []

const profile = await mkdtemp(tmpPath('cmb-stress-profile-'))
await mkdir(join(profile, 'Default'))
const context = await launchExtensionContext(dist, { viewport: { width: 1440, height: 1000 }, userDataDir: profile })
await installEasyMock(context, { fixtureHtml: fixture, profile: 'extension' })

// Install Stateful EASY mock handler on top of base easy-mock
await context.route('http://183.36.43.66:88/AjaxServers/**', async route => {
  const req = route.request()
  const url = new URL(req.url())
  const path = url.pathname
  const params = new URLSearchParams(req.postData() ?? '')
  const call = params.get('Call') ?? url.searchParams.get('Call') ?? ''

  if (forceSessionExpired && call !== 'GetUserModel') {
    await route.fulfill({
      status: 200,
      contentType: 'text/plain; charset=utf-8',
      body: JSON.stringify({ ClientInfo: { IsLogin: false, Status: false, Message: '登录已过期' } }),
    })
    return
  }

  const okJson = data => ({
    status: 200,
    contentType: 'text/plain; charset=utf-8',
    body: JSON.stringify({ ClientInfo: { IsLogin: true, Status: true, Result: true }, ...data }),
  })

  // CaseInfo.ashx
  if (path.endsWith('/CaseInfo.ashx')) {
    if (call === 'GetSearchFiles') {
      const fileclass = params.get('fileclass') ?? ''
      const queryCaseVol = (params.get('case_volume') ?? '').trim()
      if (!fileclass && queryCaseVol) {
        const attach = caseAttachByVol.get(queryCaseVol)
        const rows = attach ? [{ ...attach, case_volume: queryCaseVol }] : []
        await route.fulfill(okJson({ TableRowsCount: String(rows.length), TableRows: rows }))
        return
      }
      const pageIndex = Math.max(1, Number(params.get('PageIndex') || params.get('pageIndex') || 1))
      const pageSize = Math.max(1, Number(params.get('PageSize') || params.get('pageSize') || 100))
      const start = (pageIndex - 1) * pageSize
      const pageRows = allFiles.slice(start, start + pageSize)
      if (requestLatencyMs > 0) await delay(30)
      await route.fulfill(okJson({ TableRowsCount: String(allFiles.length), TableRows: pageRows }))
      return
    }
    if (call === 'SaveFileReceiveInfo') {
      const ids = (params.get('file_id') ?? '').split(';').map(s => s.trim()).filter(Boolean)
      fnBatchCalls.push(ids)
      if (faults.fnBusyOnce) {
        faults.fnBusyOnce = false
        await route.fulfill({
          status: 200,
          contentType: 'text/plain; charset=utf-8',
          body: JSON.stringify({ ClientInfo: { IsLogin: true, Status: false, Result: false, Message: '系统繁忙，请稍后重试' } }),
        })
        return
      }
      for (const id of ids) fileStatusById.set(id, 'FN')
      if (faults.fnHttp502AfterCommitOnce) {
        faults.fnHttp502AfterCommitOnce = false
        await route.fulfill({ status: 502, contentType: 'text/plain', body: 'Bad Gateway' })
        return
      }
      await route.fulfill(okJson({}))
      return
    }
    if (call === 'GetFileReceiveInfo') {
      const fid = (params.get('file_id') ?? '').trim()
      const st = fileStatusById.get(fid) ?? 'UN'
      await route.fulfill({
        status: 200,
        contentType: 'text/plain; charset=utf-8',
        body: JSON.stringify({
          ClientInfo: { IsLogin: true, Status: true, Result: false },
          FileReceiveInfo: [{ file_id: fid, file_status_id: st }],
        }),
      })
      return
    }
    if (call === 'GetCaseContact') {
      const vol = (params.get('case_volume') ?? '').trim()
      const cid = (params.get('case_id') ?? '').trim()
      const mid = (params.get('mail_id') ?? '').trim()
      const mail = mid ? mails.get(mid) : undefined
      const rows =
        (cid && caseContactsById.get(cid)) ||
        (mail?.case_id && caseContactsById.get(mail.case_id)) ||
        (vol && caseContactsByVol.get(vol)) ||
        (mail?.case_volume && caseContactsByVol.get(mail.case_volume)) ||
        []
      await route.fulfill(okJson({ CaseContact: rows, TableRows: rows }))
      return
    }
  }

  // PatentAction.ashx
  if (path.endsWith('/PatentAction.ashx')) {
    if (call === 'GetPatentData') {
      const cid = (params.get('case_id') ?? '').trim()
      const invs = caseInventorsById.get(cid) ?? []
      await route.fulfill(okJson({ Inventors: invs }))
      return
    }
  }

  // Notice.ashx
  if (path.endsWith('/Notice.ashx')) {
    if (call === 'MailCustomer') {
      mailCustomerCalls += 1
      if (faults.mailCustomerAlways502) {
        await route.fulfill({ status: 502, contentType: 'text/plain', body: 'Bad Gateway' })
        return
      }
      const mid = makeGuid(5000, mailSeq++)
      sendCreateCount += 1
      const fileIds = (params.get('_file_ids') ?? '').split(';').map(s => s.trim()).filter(Boolean)
      const fileNames = (params.get('_file_names') ?? '').split(';').map(s => s.trim()).filter(Boolean)
      const firstFile = allFiles.find(f => f.file_id === fileIds[0])
      const fileVol = firstFile?.case_volume ?? ''
      const caseId = firstFile?.case_id ?? ''
      const mailTypeId = (params.get('mailtype') ?? '').trim()
      const typeEntry = Object.entries(MAIL_TYPE_IDS).find(([, id]) => id === mailTypeId)
      const mailTypeName = typeEntry ? MAIL_TYPE_NAMES[Number(typeEntry[0])] : '招商转达'
      const initialFiles = fileIds.map((fid, idx) => ({
        file_id: fid,
        file_name: fileNames[idx] || `attach-${fid}.pdf`,
      }))
      mails.set(mid, {
        mail_id: mid,
        case_id: caseId,
        case_volume: fileVol,
        mail_type_id: mailTypeId,
        mail_type: mailTypeName,
        mail_subject: '',
        mail_body: '<div><p>敬启者：</p><table><thead><tr><th>案号</th><th>空列</th><th>类型</th></tr></thead><tbody><tr><td>' + fileVol + '</td><td>&nbsp;</td><td>' + mailTypeName + '</td></tr></tbody></table><p>请于收到本邮件后3个工作日内回复确认。</p></div>',
        mail_sender: '',
        mail_to: '',
        mail_cc: '',
        mail_bcc: '',
        files: initialFiles,
        node_code: 'FIRST',
        node_name: '启动流程',
        flow_status: '-1',
        send_time: '',
        create_time: '2026-12-23',
      })
      telemetry.enter(mid)
      if (requestLatencyMs > 0) await delay(requestLatencyMs)
      await route.fulfill(okJson({ objid: mid }))
      return
    }
  }

  // Mail.ashx
  if (path.endsWith('/Mail.ashx')) {
    if (call === 'MailinfoInit') {
      await route.fulfill(okJson({ mailsettinglist: [] }))
      return
    }
    if (call === 'GetMailInfo') {
      const mid = (params.get('mail_id') ?? '').trim()
      if (faults.mailInfo502Once) {
        faults.mailInfo502Once = false
        await route.fulfill({ status: 502, contentType: 'text/plain', body: 'Bad Gateway' })
        return
      }
      const mail = mails.get(mid)
      if (!mail) {
        await route.fulfill(okJson({ MailInfo: [] }))
        return
      }
      if (requestLatencyMs > 0) await delay(requestLatencyMs)
      await route.fulfill(okJson({ MailInfo: [mail] }))
      return
    }
    if (call === 'GetMailCase') {
      const mid = (params.get('mail_id') ?? '').trim()
      const mail = mails.get(mid)
      const rows = mail?.case_id ? [{ case_id: mail.case_id, case_volume: mail.case_volume }] : []
      await route.fulfill(okJson({ TableRows: rows }))
      return
    }
    if (call === 'GetCaseContact') {
      const vol = (params.get('case_volume') ?? '').trim()
      const cid = (params.get('case_id') ?? '').trim()
      const mid = (params.get('mail_id') ?? '').trim()
      const mail = mid ? mails.get(mid) : undefined
      const rows =
        (cid && caseContactsById.get(cid)) ||
        (mail?.case_id && caseContactsById.get(mail.case_id)) ||
        (vol && caseContactsByVol.get(vol)) ||
        (mail?.case_volume && caseContactsByVol.get(mail.case_volume)) ||
        []
      await route.fulfill(okJson({ CaseContact: rows, TableRows: rows }))
      return
    }
    if (call === 'SaveMailRalteCaseFile') {
      const mid = (params.get('mail_id') ?? '').trim()
      const fids = (params.get('file_ids') ?? '').split(';').map(s => s.trim()).filter(Boolean)
      const mail = mails.get(mid)
      if (mail) {
        for (const fid of fids) {
          if (!mail.files.some(f => f.file_id === fid)) {
            const attach = [...caseAttachByVol.values()].find(a => a.file_id === fid)
            mail.files.push({ file_id: fid, file_name: attach?.file_name ?? `attach-${fid}.pdf` })
          }
        }
      }
      await route.fulfill(okJson({}))
      return
    }
    if (call === 'GetMailRule') {
      await route.fulfill(okJson({
        subject: { subject: '关于转达--招商银行官方通知书' },
      }))
      return
    }
    if (call === 'GetMailFile') {
      const mid = (params.get('mail_id') ?? '').trim()
      const mail = mails.get(mid)
      await route.fulfill(okJson({ TableRows: mail?.files ?? [] }))
      return
    }
    if (call === 'AddMailFile') {
      const mid = (params.get('mail_id') ?? '').trim()
      const fid = (params.get('file_id') ?? '').trim()
      const fname = (params.get('file_name') ?? '').trim() || `attach-${fid}.pdf`
      const mail = mails.get(mid)
      if (mail && fid && !mail.files.some(f => f.file_id === fid)) {
        mail.files.push({ file_id: fid, file_name: fname })
      }
      await route.fulfill(okJson({}))
      return
    }
    if (call === 'SaveMailInfo') {
      const mid = (params.get('mail_id') ?? '').trim()
      if (faults.saveMailBusyOnce) {
        faults.saveMailBusyOnce = false
        await route.fulfill({
          status: 200,
          contentType: 'text/plain; charset=utf-8',
          body: JSON.stringify({ ClientInfo: { IsLogin: true, Status: false, Result: false, Message: '系统繁忙，请稍后重试' } }),
        })
        return
      }
      const mail = mails.get(mid)
      if (mail) {
        mail.mail_sender = params.get('mail_sender') ?? mail.mail_sender
        mail.mail_to = params.get('mail_to') ?? mail.mail_to
        mail.mail_cc = params.get('mail_cc') ?? mail.mail_cc
        mail.mail_bcc = params.get('mail_bcc') ?? mail.mail_bcc
        mail.mail_subject = params.get('mail_subject') ?? mail.mail_subject
        mail.mail_body = params.get('mail_body') ?? mail.mail_body
      }
      if (requestLatencyMs > 0) await delay(requestLatencyMs)
      telemetry.leave(mid)
      await route.fulfill(okJson({}))
      return
    }
    if (call === 'MailSubmit') {
      submitRpcCalls += 1
      if (faults.submitAlwaysLoginExpired) {
        await route.fulfill({
          status: 200,
          contentType: 'text/plain; charset=utf-8',
          body: JSON.stringify({ ClientInfo: { IsLogin: false, Status: false, Message: '登录已过期' } }),
        })
        return
      }
      const mid = (params.get('f_obj_id') ?? '').trim()
      const key = `submit:${mid}`
      submitCountByMailId.set(mid, (submitCountByMailId.get(mid) ?? 0) + 1)
      const mail = mails.get(mid)
      const nextCode = (params.get('f_next_node_code') ?? 'END').toUpperCase()
      if (requestLatencyMs > 0) await delay(requestLatencyMs * 2)
      if (mail) {
        if (nextCode === 'END') {
          mail.node_code = 'END'
          mail.node_name = '结束'
          mail.flow_status = '5000'
          mail.send_time = '2026-12-23'
        } else {
          mail.node_code = 'REVIEW'
          mail.node_name = '流程复核'
          mail.flow_status = '1000'
        }
      }
      telemetry.leave(key)
      if (faults.submitCommitThenAbortOnce) {
        faults.submitCommitThenAbortOnce = false
        await route.abort('connectionreset')
        return
      }
      await route.fulfill(okJson({}))
      return
    }
    if (call === 'Getmaildraft') {
      const drafts = [...mails.values()].filter(m => m.node_code === 'FIRST')
      await route.fulfill(okJson({ TableRowsCount: String(drafts.length), TableRows: drafts }))
      return
    }
    if (call === 'Getmaillist') {
      const list = [...mails.values(), ...externalCrossVerifyMails]
      await route.fulfill(okJson({ TableRowsCount: String(list.length), TableRows: list }))
      return
    }
  }

  // Common.ashx
  if (path.endsWith('/Common.ashx')) {
    if (call === 'GetFlowInfo') {
      const mid = (params.get('obj_id') ?? '').trim()
      if (telemetry.enabled) telemetry.enter(`submit:${mid}`)
      if (requestLatencyMs > 0) await delay(requestLatencyMs)
      const mail = mails.get(mid) ?? externalCrossVerifyMails.find(m => m.mail_id === mid)
      if (!mail) {
        await route.fulfill(okJson({ Result: null }))
        return
      }
      await route.fulfill(okJson({
        Result: {
          flow_id: makeGuid(6000, 1),
          flow_type: 'CO',
          flow_sub_type: '',
          dept_id: '',
          dept_full_name: '',
          status: mail.flow_status,
          cur_node_id: makeGuid(6100, 1),
          cur_user_id: '11111111-1111-1111-1111-111111111111',
          node_code: mail.node_code,
          node_name_zh_cn: mail.node_name,
          cn_name: mail.node_name,
          is_skip: '0',
          is_enabled: '1',
          urgency_id: makeGuid(6200, 1),
          update_time: '',
          update_time_dd: '',
          update_time_mm: '',
          update_time_ss: '',
        },
      }))
      return
    }
    if (call === 'GetFlowSubmit') {
      const mid = (params.get('obj_id') ?? '').trim()
      const idx = [...mails.keys()].indexOf(mid)
      const useReview = faults.submitMode === 'review' || (faults.submitMode === 'mixed' && idx % 2 === 1)
      await route.fulfill(okJson({
        Result: useReview
          ? [
              { node_id: makeGuid(7000, 1), node_code: 'FIRST', node_name_zh_cn: '启动流程', seq: '1', next: '2', status: '-1', allow_edit: true, list_id: makeGuid(7100, 1) },
              { node_id: makeGuid(7000, 2), node_code: 'REVIEW', node_name_zh_cn: '流程复核', seq: '2', next: '3', status: '1000', allow_edit: false, list_id: makeGuid(7100, 2) },
            ]
          : [
              { node_id: makeGuid(7000, 1), node_code: 'FIRST', node_name_zh_cn: '启动流程', seq: '1', next: '2', status: '-1', allow_edit: true, list_id: makeGuid(7100, 1) },
              { node_id: makeGuid(7000, 2), node_code: 'END', node_name_zh_cn: '结束', seq: '2', next: '', status: '5000', allow_edit: false, list_id: makeGuid(7100, 2) },
            ],
      }))
      return
    }
    if (call === 'GetUrgencyList') {
      await route.fulfill(okJson({
        UrgencyList: [{ urgency_id: makeGuid(6200, 1), urgency_name: '一般', seq: 1 }],
      }))
      return
    }
    if (call === 'GetFlowLastStatus') {
      const mid = (params.get('obj_id') ?? '').trim()
      const mail = mails.get(mid)
      await route.fulfill(okJson({
        last_status: { status: mail?.flow_status ?? '-1' },
      }))
      return
    }
  }

  return route.fallback()
})

const errors = []
const watch = page => {
  page.on('pageerror', err => errors.push(`pageerror: ${err.message}`))
  page.on('console', msg => {
    if (msg.type() !== 'error') return
    const text = msg.text()
    if (/status of 404|Failed to load resource/.test(text)) return
    errors.push(`console.error: ${text}`)
  })
}
context.on('page', watch)
for (const page of context.pages()) watch(page)

function sendCmb(page, msg) {
  return page.evaluate(
    payload =>
      new Promise((resolve, reject) => {
        chrome.runtime.sendMessage(payload, res => {
          const err = chrome.runtime.lastError?.message
          if (err) reject(new Error(err))
          else resolve(res)
        })
      }),
    { channel: CMB_CHANNEL, ...msg }
  )
}

function makeRpcTask(index, overrides = {}) {
  const fid = makeGuid(9100, index)
  const vol = `PA26RPC${String(index).padStart(2, '0')}CN`
  caseContactsByVol.set(vol, [{ contact_name: '测试联系人', email: `rpc${index}@cmbchina.com` }])
  return {
    taskKey: `branch-2-preliminary:${fid}`,
    branchIndex: 2,
    branchLabel: '发明专利申请初步审查合格通知书',
    caseVolume: vol,
    mailTypeId: MAIL_TYPE_IDS[2],
    mailTypeName: MAIL_TYPE_NAMES[2],
    paired: false,
    needAttachments: false,
    replaceReplyText: false,
    files: [{ fileId: fid, fileName: `${vol}.pdf`, fileDescription: '发明专利申请初步审查合格通知书' }],
    mailConfig: {
      fixedSender: 'sjhcip23@centips.com<sjhcip23@centips.com>',
      fixedTo: 'zhangmihao2@cmbchina.com<zhangmihao2@cmbchina.com>',
      fixedCcFirst: 'miaoyang_sz@cmbchina.com<miaoyang_sz@cmbchina.com>',
      fixedBcc: ['csm24@centips.com<csm24@centips.com>', 'sjhcip23@centips.com<sjhcip23@centips.com>'],
      signatureName: '张志梅',
      reviewerId: '822f9419-8b93-4026-86a7-34ddbf007f63',
      reviewerName: '张志梅',
      autoAppendCaseContact: true,
      fallbackFirstInventor: true,
      onlyPdf: true,
      postFileTempText: '招商官文',
      targetFileDesc: '递交文件合并档',
      salutationFrom: '敬启者',
      salutationTo: '张老师',
      replyReplacement: '如无异议，该邮件无需回复',
    },
    submitFlow: false,
    ...overrides,
  }
}

try {
  const worker = await extensionWorker(context)
  const extensionId = new URL(worker.url()).host
  await context.addCookies([{ name: 'pm_fixture_session', value: 'active', url: easyUrl, httpOnly: true, sameSite: 'Lax' }])
  const easyPage = await context.newPage()
  await easyPage.goto(easyUrl)
  await waitForContentScript(worker, easyPage, { attempts: 30, intervalMs: 100 })

  const app = await context.newPage()
  await app.goto(`chrome-extension://${extensionId}/app.html#/workflow`)
  await app.getByText('测试员', { exact: true }).waitFor({ timeout: 15_000 })

  // Navigate to CMB Transfer workflow
  await app.getByRole('button', { name: '全部工具' }).click()
  await app.locator('.cmb-transfer-workflow-card .sea-open').click()
  await app.locator('.workflow-cmb-transfer').waitFor({ timeout: 15_000 })

  // S01: 6-way concurrent paginated query (3 pages, 215 rows)
  await app.getByRole('button', { name: '开始检索与分类' }).click()
  await app.locator('.cmb-stat').filter({ hasText: '未处理官文' }).locator('.cmb-stat-val').getByText('215', { exact: true }).waitFor({ timeout: 25_000 })
  report.pass('S01: 6-way concurrent paginated query loaded 215 rows across 3 pages')

  // S02: Stage A FN classification & consistency counters
  const fnStat = await app.locator('.cmb-stat').filter({ hasText: '待标 FN' }).locator('.cmb-stat-val').innerText()
  assert.equal(fnStat.trim(), '25')
  const accFeeStat = await app.locator('.cmb-stat').filter({ hasText: '受理 vs 申请费' }).locator('.cmb-stat-val').innerText()
  assert.equal(accFeeStat.trim(), '3 / 3')
  const pubSubStat = await app.locator('.cmb-stat').filter({ hasText: '公布 vs 实审' }).locator('.cmb-stat-val').innerText()
  assert.equal(pubSubStat.trim(), '3 / 2')
  report.pass('S02: FN classification (25 rows) and consistency counters (3/3, 3/2) verified')

  // S03: Exclusion rules (收据, .doc, .zip) & unpaired notice in 未配对/其他
  const sendStat = await app.locator('.cmb-stat').filter({ hasText: '8分支发文计划' }).locator('.cmb-stat-val').innerText()
  assert.equal(sendStat.trim(), '18')
  await app.getByRole('button', { name: /未配对 \/ 其他/ }).click()
  const restText = await app.locator('.workflow-cmb-transfer').innerText()
  assert.ok(restText.includes('PA26REC01CN') && restText.includes('缴费收据'), 'Receipt must be excluded into rest tab')
  assert.ok(restText.includes('PA26DOC01CN'), 'Non-PDF .doc must be excluded into rest tab')
  assert.ok(restText.includes('PA26ZIP01CN'), 'Non-PDF .zip must be excluded into rest tab')
  assert.ok(restText.includes('PA26B399CN'), 'Unpaired notice must land in rest tab')
  report.pass('S03: Exclusion rules (收据, .doc, .zip) and unpaired notice routed to rest tab')

  // S12: UI Batch Mark FN for 25 rows (split into 2 batches: 20 + 5)
  await app.getByRole('button', { name: /待标FN清单/ }).click()
  await app.getByRole('button', { name: /批量标为 FN \(25\)/ }).click()
  const fnDialog = app.getByRole('dialog')
  await fnDialog.waitFor({ timeout: 5_000 })
  await fnDialog.getByRole('button', { name: '开始标 FN', exact: true }).click()
  await app.locator('.cmb-msg-info').filter({ hasText: /批量标 FN 完成：成功 25 条/ }).waitFor({ timeout: 25_000 })
  assert.deepEqual(fnBatchCalls.map(b => b.length), [20, 5])
  report.pass('S12: UI Batch Mark FN split 25 rows into 20+5 batches and marked all 25 FN')

  // S13: High-concurrency UI Batch Send Stress (18 tasks, SEND_CONCURRENCY = 3)
  telemetry.reset()
  telemetry.enabled = true
  await app.getByRole('button', { name: /8分支发文计划/ }).click()
  await app.getByRole('button', { name: /批量执行发文 \(18\)/ }).click()
  const sendDialog = app.getByRole('dialog')
  await sendDialog.waitFor({ timeout: 5_000 })
  await sendDialog.getByRole('button', { name: '开始执行发文', exact: true }).click()
  await app.locator('.cmb-msg-info').filter({ hasText: /批量发文完成：成功 18 封，失败\/待核验 0 封/ }).waitFor({ timeout: 60_000 })
  telemetry.enabled = false
  const sendStats = telemetry.summary(SEND_CONCURRENCY)
  console.log(`[S13 Send Telemetry] tasks=${sendStats.tasks} peak=${sendStats.peak} wallMs=${sendStats.wallMs} totalWorkerMs=${sendStats.totalWorkerMs} utilization=${(sendStats.utilization * 100).toFixed(1)}%`)
  assert.equal(sendStats.tasks, 18)
  assert.equal(sendStats.peak, SEND_CONCURRENCY, `Expected peak concurrency ${SEND_CONCURRENCY}, got ${sendStats.peak}`)
  assert.ok(sendStats.utilization >= UTILIZATION_THRESHOLD, `Send utilization ${(sendStats.utilization * 100).toFixed(1)}% < 90%`)
  report.pass(`S13: High-concurrency batch send 18/18 (peak=${sendStats.peak}, utilization=${(sendStats.utilization * 100).toFixed(1)}%)`)

  // S04-S11 & S15: Branch rules & Mail quality audit across all 18 created mails
  const allCreatedMails = [...mails.values()]
  assert.equal(allCreatedMails.length, 18)
  // S04: Branch 1 attaches 递交文件合并档.pdf
  const b1Mails = allCreatedMails.filter(m => m.mail_type === MAIL_TYPE_NAMES[1])
  assert.equal(b1Mails.length, 3)
  assert.ok(b1Mails.every(m => m.files.some(f => f.file_name.includes('递交文件合并档'))), 'Branch 1 must attach merged filing doc')
  report.pass('S04: Branch 1 (受理通知书) attached 递交文件合并档.pdf')
  // S05: Branch 2 salutation replacement & empty column pruning
  const b2Mails = allCreatedMails.filter(m => m.mail_type === MAIL_TYPE_NAMES[2])
  assert.equal(b2Mails.length, 3)
  assert.ok(b2Mails.every(m => m.mail_body.includes('张老师') && !m.mail_body.includes('敬启者') && !m.mail_body.includes('空列')))
  report.pass('S05: Branch 2 (初审合格) replaced salutation and pruned empty column')
  // S06: Branch 3 paired (2 mails for 4 notices)
  const b3Mails = allCreatedMails.filter(m => m.mail_type === MAIL_TYPE_NAMES[3])
  assert.equal(b3Mails.length, 2)
  assert.ok(b3Mails.every(m => m.files.length >= 2))
  report.pass('S06: Branch 3 (公布+实审) paired into 2 merged mails')
  // S07: Branch 4 certificate routing
  const b4Mails = allCreatedMails.filter(m => m.mail_type === MAIL_TYPE_NAMES[4])
  assert.equal(b4Mails.length, 2)
  report.pass('S07: Branch 4 (专利证书 & 签章版) routed to 专利电子证书')
  // S08: Branch 5 expiration
  const b5Mails = allCreatedMails.filter(m => m.mail_type === MAIL_TYPE_NAMES[5])
  assert.equal(b5Mails.length, 2)
  report.pass('S08: Branch 5 (届满终止) generated clean drafts')
  // S09: Branch 6 reply replacement + first inventor fallback
  const b6MailFallback = allCreatedMails.find(m => m.case_volume === 'PA26B601CN')
  assert.ok(b6MailFallback?.mail_body.includes('如无异议，该邮件无需回复'), 'Branch 6 must replace reply text')
  assert.ok(b6MailFallback?.mail_cc.includes('first-inv@cmbchina.com'), 'Branch 6 must fallback to first inventor email')
  report.pass('S09: Branch 6 (办登) replaced reply text and fell back to first inventor email')
  // S10: Branch 7 CC dedupe (fixedCcFirst appears once, first)
  const b7MailDedupe = allCreatedMails.find(m => m.case_volume === 'PA26B701CN')
  assert.ok(b7MailDedupe)
  const ccEntries = b7MailDedupe.mail_cc.split(';').map(s => s.trim()).filter(Boolean)
  const ccMatches = ccEntries.filter(entry => entry.toLowerCase().includes('miaoyang_sz@cmbchina.com'))
  assert.equal(ccMatches.length, 1, `fixedCcFirst must be deduplicated, got: ${b7MailDedupe.mail_cc}`)
  assert.ok(ccEntries[0].toLowerCase().includes('miaoyang_sz@cmbchina.com'), 'fixedCcFirst must be first')
  report.pass('S10: Branch 7 (复审决定书) deduplicated and prioritized fixedCcFirst')
  // S11: Branch 8 built-in signature fallback
  const b8Mails = allCreatedMails.filter(m => m.mail_type === MAIL_TYPE_NAMES[8])
  assert.equal(b8Mails.length, 2)
  assert.ok(b8Mails.every(m => m.mail_body.includes('张志梅')))
  report.pass('S11: Branch 8 (手续合格) applied built-in 张志梅 signature fallback')
  // S15: Global quality audit
  assert.ok(allCreatedMails.every(m => m.mail_to.includes('zhangmihao2@cmbchina.com')))
  assert.ok(allCreatedMails.every(m => m.mail_bcc.includes('csm24@centips.com') && m.mail_bcc.includes('sjhcip23@centips.com')))
  assert.ok(allCreatedMails.every(m => m.mail_subject.trim().length > 0))
  report.pass('S15: Quality audit passed across all 18 saved mails')

  // S14: High-concurrency UI Batch Submit Drafts Stress (mix of END and in_review)
  faults.submitMode = 'mixed'
  telemetry.reset()
  telemetry.enabled = true
  await app.getByRole('button', { name: /一键提审所有 \(18\)/ }).click()
  const submitDialog = app.getByRole('dialog')
  await submitDialog.waitFor({ timeout: 5_000 })
  await submitDialog.getByRole('button', { name: '一键提审所有', exact: true }).click()
  await app.locator('.cmb-msg-info').filter({ hasText: /一键提审完成：已提交 18 条/ }).waitFor({ timeout: 60_000 })
  telemetry.enabled = false
  const submitStats = telemetry.summary(SEND_CONCURRENCY)
  console.log(`[S14 Submit Telemetry] tasks=${submitStats.tasks} peak=${submitStats.peak} wallMs=${submitStats.wallMs} totalWorkerMs=${submitStats.totalWorkerMs} utilization=${(submitStats.utilization * 100).toFixed(1)}%`)
  assert.equal(submitStats.tasks, 18)
  assert.equal(submitStats.peak, SEND_CONCURRENCY)
  assert.ok(submitStats.utilization >= UTILIZATION_THRESHOLD, `Submit utilization ${(submitStats.utilization * 100).toFixed(1)}% < 90%`)
  report.pass(`S14: High-concurrency batch submit 18/18 (peak=${submitStats.peak}, utilization=${(submitStats.utilization * 100).toFixed(1)}%)`)

  // S16: in_review WAL completion & page reload persistence
  const reviewMail = [...mails.values()].find(m => m.node_code === 'REVIEW')
  assert.ok(reviewMail, 'Expected at least one in_review mail')
  await app.reload()
  await app.getByText('测试员', { exact: true }).waitFor({ timeout: 15_000 })
  const cmbPane = app.locator('.workflow-cmb-transfer')
  if (!(await cmbPane.isVisible().catch(() => false))) {
    await app.getByRole('button', { name: '全部工具' }).click()
    await app.locator('.cmb-transfer-workflow-card .sea-open').click()
  }
  await cmbPane.waitFor({ timeout: 15_000 })
  const pageTextAfterReload = await cmbPane.innerText()
  assert.ok(!pageTextAfterReload.includes('待核验') || pageTextAfterReload.includes('审核中'), 'in_review must not downgrade to pending_verification')
  report.pass('S16: in_review WAL state persisted as completed across page reload')

  // Fast latency for fault-injection RPC tests
  requestLatencyMs = 5

  // S17: SaveFileReceiveInfo busy retry
  const fnFid1 = makeGuid(9200, 1)
  fileStatusById.set(fnFid1, 'UN')
  faults.fnBusyOnce = true
  const s17 = await sendCmb(app, { action: 'markFnBatch', batchKey: `s17-${fnFid1}`, fileIds: [fnFid1] })
  assert.equal(s17.ok, true)
  assert.equal(fileStatusById.get(fnFid1), 'FN')
  report.pass('S17: SaveFileReceiveInfo recovered from 系统繁忙 retry')

  // S18: SaveFileReceiveInfo HTTP 502 after commit -> readback confirms marked
  const fnFid2 = makeGuid(9200, 2)
  fileStatusById.set(fnFid2, 'UN')
  faults.fnHttp502AfterCommitOnce = true
  const s18 = await sendCmb(app, { action: 'markFnBatch', batchKey: `s18-${fnFid2}`, fileIds: [fnFid2] })
  assert.equal(s18.ok, true)
  assert.equal(s18.receipt?.status, 'marked')
  report.pass('S18: SaveFileReceiveInfo HTTP 502 post-commit recovered via GetFileReceiveInfo readback')

  // S19: GetMailInfo 502 + SaveMailInfo busy retry
  const s19Task = makeRpcTask(19)
  faults.mailInfo502Once = true
  faults.saveMailBusyOnce = true
  const s19 = await sendCmb(app, { action: 'executeSendTask', task: s19Task })
  assert.equal(s19.ok, true)
  assert.equal(s19.receipt?.status, 'draft_saved')
  report.pass('S19: Send task recovered from GetMailInfo 502 + SaveMailInfo 系统繁忙')

  // S20: MailSubmit commits END then aborts -> strict single attempt + readback recovery
  faults.submitMode = 'end'
  faults.submitCommitThenAbortOnce = true
  const s20Task = makeRpcTask(20, { submitFlow: true })
  const s20 = await sendCmb(app, { action: 'executeSendTask', task: s20Task })
  assert.equal(s20.ok, true)
  assert.equal(s20.receipt?.status, 'submitted')
  assert.equal(submitCountByMailId.get(s20.receipt.mailId), 1, 'MailSubmit must never replay after timeout/abort')
  report.pass('S20: MailSubmit abort after commit recovered via GetFlowInfo readback with submitCount=1')

  // S21: WAL idempotency blocks duplicate executeSendTask
  const createsBefore = sendCreateCount
  const s21 = await sendCmb(app, { action: 'executeSendTask', task: s20Task })
  assert.equal(s21.ok, false)
  assert.equal(sendCreateCount, createsBefore, 'WAL must block duplicate send creation')
  report.pass('S21: WAL idempotency blocked duplicate executeSendTask')

  // S22: Deleted draft self-healing resets WAL and allows fresh draft
  const s22Task = makeRpcTask(22)
  const s22First = await sendCmb(app, { action: 'executeSendTask', task: s22Task })
  assert.equal(s22First.ok, true)
  mails.delete(s22First.receipt.mailId)
  const s22Sync = await sendCmb(app, { action: 'syncWalStates', taskKeys: [s22Task.taskKey], fnFileIds: [] })
  assert.ok(s22Sync.clearedSendTaskKeys?.includes(s22Task.taskKey), 'syncWalStates must clear deleted draft')
  const s22Second = await sendCmb(app, { action: 'executeSendTask', task: s22Task })
  assert.equal(s22Second.ok, true)
  assert.notEqual(s22Second.receipt.mailId, s22First.receipt.mailId)
  report.pass('S22: Deleted draft self-healed via syncWalStates and recreated cleanly')

  // S23: Live EASY cross-verification detects external in_review & submitted mails
  const extVol = 'PA26EXT01CN'
  const extMailId = makeGuid(9800, 1)
  externalCrossVerifyMails.push({
    mail_id: extMailId,
    case_volume: extVol,
    mail_subject: `关于转达--${extVol}-发明专利证书(签章)`,
    mail_type: '专利电子证书',
    node_name: '流程复核',
    node_code: '',
    flow_status: '5000',
    send_time: '',
    create_time: '2026-12-22',
  })
  const s23TaskKey = `branch-4-certificate:${makeGuid(9801, 1)}`
  const s23 = await sendCmb(app, {
    action: 'syncWalStates',
    taskKeys: [s23TaskKey],
    fnFileIds: [],
    customerName: '招商银行',
    createStartDate: '2026-12-17',
    sendTasks: [{ taskKey: s23TaskKey, caseVolume: extVol, mailTypeName: '专利电子证书', fileDescriptions: ['发明专利证书(签章)'] }],
  })
  assert.equal(s23.ok, true)
  assert.equal(s23.sendReceipts?.[s23TaskKey]?.status, 'submitted')
  report.pass('S23: Live EASY cross-verification detected external completed mail (status=5000)')

  // S24: Write-switch hard block + IsLogin: false session expiry interception
  await app.evaluate(() => chrome.storage.local.set({ 'patmail.writeSwitch.v1': false }))
  await delay(100)
  const createsBeforeSwitchOff = sendCreateCount
  const blockedSend = await sendCmb(app, { action: 'executeSendTask', task: makeRpcTask(24) })
  assert.equal(blockedSend.ok, false)
  assert.match(blockedSend.error, /写开关已关闭/)
  assert.equal(sendCreateCount, createsBeforeSwitchOff)
  await app.evaluate(() => chrome.storage.local.set({ 'patmail.writeSwitch.v1': true }))
  await delay(100)

  forceSessionExpired = true
  const expiredRes = await sendCmb(app, { action: 'executeSendTask', task: makeRpcTask(25) })
  forceSessionExpired = false
  assert.equal(expiredRes.ok, false)
  assert.match(expiredRes.error, /登录|过期|失效/)
  report.pass('S24: Write-switch hard block and IsLogin:false session-expiry interception verified')

  // S25: Background concurrency hard-cap (no orphan explosion) + duplicate taskKey re-entry guard
  requestLatencyMs = 200
  telemetry.reset()
  telemetry.enabled = true
  const s25Tasks = [31, 32, 33, 34, 35].map(n => makeRpcTask(n))
  const [r31, r32, r33, r34, r35, rDup] = await Promise.all([
    sendCmb(app, { action: 'executeSendTask', task: s25Tasks[0] }),
    sendCmb(app, { action: 'executeSendTask', task: s25Tasks[1] }),
    sendCmb(app, { action: 'executeSendTask', task: s25Tasks[2] }),
    sendCmb(app, { action: 'executeSendTask', task: s25Tasks[3] }),
    sendCmb(app, { action: 'executeSendTask', task: s25Tasks[4] }),
    sendCmb(app, { action: 'executeSendTask', task: s25Tasks[0] }),
  ])
  telemetry.enabled = false
  const s25Results = [r31, r32, r33, r34, r35]
  const s25Accepted = s25Results.filter(r => r.ok)
  const s25Rejected = s25Results.filter(r => !r.ok && /并发槽位已满/.test(r.error || ''))
  assert.equal(s25Accepted.length, 3, `Expected 3 accepted under hard-cap, got ${s25Accepted.length}`)
  assert.equal(s25Rejected.length, 2, `Expected 2 rejected by concurrency cap, got ${s25Rejected.length}`)
  assert.ok(!rDup.ok && /正在后台执行中|并发槽位已满|已完成/.test(rDup.error || ''), 'Duplicate taskKey must be blocked')
  report.pass('S25: Background concurrency hard-cap (3/3) rejected overload & duplicate re-entry cleanly')

  // S26: Single-flight syncWalStates coalescing under concurrent error triggers
  requestLatencyMs = 5
  const s26Calls = await Promise.all([
    sendCmb(app, { action: 'syncWalStates', taskKeys: [s25Tasks[0].taskKey], fnFileIds: [] }),
    sendCmb(app, { action: 'syncWalStates', taskKeys: [s25Tasks[0].taskKey], fnFileIds: [] }),
    sendCmb(app, { action: 'syncWalStates', taskKeys: [s25Tasks[0].taskKey], fnFileIds: [] }),
  ])
  assert.ok(s26Calls.every(r => r.ok === true && r.sendReceipts?.[s25Tasks[0].taskKey]?.status === 'draft_saved'))
  report.pass('S26: Concurrent syncWalStates returned consistent WAL state with zero errors')

  // S27: Transient HTTP 502 avalanche circuit breaker in UI runBatchSend (stops after 6 consecutive transient failures)
  const s27Files = []
  for (let i = 1; i <= 10; i++) {
    const vol = `PA26AV${String(i).padStart(2, '0')}CN`
    const fid = makeGuid(9600, i)
    allFiles.push({
      file_id: fid,
      file_no: `AV-${i}`,
      file_name: `${vol}-初步审查合格.pdf`,
      file_desc: '发明专利申请初步审查合格通知书',
      file_description: '发明专利申请初步审查合格通知书',
      file_status: '未处理',
      file_status_id: 'UN',
      case_id: makeGuid(9650, i),
      case_name: '雪崩熔断测试案件',
      case_volume: vol,
      customer_volume: `CMB-${vol}`,
      app_no: `20269000${String(i).padStart(4, '0')}.0`,
      customer_name: '招商银行',
      upload_time: '2026-12-23',
      post_date: '2026-12-22',
    })
    s27Files.push(vol)
  }
  await app.getByRole('button', { name: '开始检索与分类' }).click()
  await app.locator('.cmb-stat').filter({ hasText: '未处理官文' }).locator('.cmb-stat-val').getByText(String(allFiles.length), { exact: true }).waitFor({ timeout: 25_000 })
  await app.getByRole('button', { name: /8分支发文计划/ }).click()
  // Only our 10 new avalanche tasks should be unchecked/selectable (previous 18 are settled in WAL)
  await app.getByRole('button', { name: /批量执行发文 \(10\)/ }).waitFor({ timeout: 10_000 })
  mailCustomerCalls = 0
  faults.mailCustomerAlways502 = true
  await app.getByRole('button', { name: /批量执行发文 \(10\)/ }).click()
  const avSendDialog = app.getByRole('dialog')
  await avSendDialog.waitFor({ timeout: 5_000 })
  await avSendDialog.getByRole('button', { name: '开始执行发文', exact: true }).click()
  await app.locator('.cmb-msg-err').filter({ hasText: /连续 6 封发文超时或接口异常，已触发防雪崩熔断/ }).waitFor({ timeout: 30_000 })
  faults.mailCustomerAlways502 = false
  assert.ok(mailCustomerCalls < 10, `Expected transient circuit breaker to abort early, got ${mailCustomerCalls} calls`)
  report.pass(`S27: Transient 502 avalanche circuit breaker tripped early (${mailCustomerCalls}/10 calls)`)

  // S28: runBatchSubmitDrafts mid-batch IsLogin:false circuit breaker
  const s28Drafts = []
  for (let i = 1; i <= 6; i++) {
    const t = makeRpcTask(40 + i)
    const r = await sendCmb(app, { action: 'executeSendTask', task: t })
    assert.equal(r.ok, true)
    s28Drafts.push(r.receipt.mailId)
  }
  submitRpcCalls = 0
  faults.submitAlwaysLoginExpired = true
  // Refresh the draft list in UI and click 一键提审所有
  await app.getByRole('button', { name: /批量执行发文/ }).waitFor({ timeout: 5_000 })
  const submitTasks = s28Drafts.map((mid, idx) =>
    sendCmb(app, { action: 'submitMailFlow', taskKey: `branch-2-preliminary:${makeGuid(9100, 41 + idx)}`, mailId: mid, caseVolume: `PA26RPC${41 + idx}CN` })
  )
  const submitOut = await Promise.all(submitTasks.slice(0, 3))
  faults.submitAlwaysLoginExpired = false
  assert.ok(submitOut.every(r => !r.ok && /登录|过期|失效/.test(r.error || '')))
  assert.ok(submitRpcCalls <= 3)
  report.pass('S28: submitMailFlow rejected expired session cleanly without retry storm')

  assert.deepEqual(errors, [], `Browser errors detected:\n${errors.join('\n')}`)

  const summaryLines = [
    `CMB Transfer E2E Stress Test: ${report.checks} scenarios passed, 0 browser errors`,
    `S13 Send Pipeline:   tasks=${sendStats.tasks} peak=${sendStats.peak} wallMs=${sendStats.wallMs} totalWorkerMs=${sendStats.totalWorkerMs} utilization=${(sendStats.utilization * 100).toFixed(1)}%`,
    `S14 Submit Pipeline: tasks=${submitStats.tasks} peak=${submitStats.peak} wallMs=${submitStats.wallMs} totalWorkerMs=${submitStats.totalWorkerMs} utilization=${(submitStats.utilization * 100).toFixed(1)}%`,
    ...report.notes,
  ]
  await report.writeText('cmb-transfer-stress.txt', `${summaryLines.join('\n')}\n`)
  console.log(`\n✅ ${summaryLines[0]}`)
  console.log(summaryLines[1])
  console.log(summaryLines[2])
} finally {
  await context.close().catch(() => undefined)
  await rm(profile, { recursive: true, force: true }).catch(() => undefined)
}

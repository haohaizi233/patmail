import type { RecoveryTransport } from '../recovery/client'
import { originMatchesMode } from '../settings/customer-mode'
import {
  PUBLICATION_INTAKE_CHANNEL,
  type PublicationCaseFieldKey,
  type PublicationCreateEasyDispatchReply,
  type PublicationEasyCaseFields,
  type PublicationEasyCaseSnapshot,
  type PublicationEasyCaseStatusOption,
  type PublicationEasyDictionaries,
  type PublicationEasyFileDescOption,
  type PublicationEasyMailTypeOption,
  type PublicationEasyProcRow,
  type PublicationLookupEasyReply,
  type PublicationSystemMode,
  type PublicationUpdateEasyCaseReply,
  type PublicationUploadEasyFileReply,
} from '../shared/publication-intake-channel'
import {
  buildCaseInfoUpdateElement,
  buildPublicationWalScope,
  computeSyncKey,
  normalizeSyncDate,
} from '../workflow/publication-sync'
import { WorkflowWal } from '../workflow/wal'

const APP_PATH = '/app.html'
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PATENT_CASE_TYPE_ID = '31D1A147-2931-43B5-94AE-B72B1525BA8A'

const ALLOWED_PATCH_KEYS = new Set<PublicationCaseFieldKey>([
  'case_status_id',
  'pub_no',
  'pub_date',
  'issue_no',
  'issue_date',
  'certificate_no',
  'expire_date',
])

const EASY_WRITE_ACTIONS = new Set([
  'lookup-easy-case',
  'upload-easy-case-file',
  'update-easy-case-fields',
  'create-easy-dispatch-draft',
])

export function isPublicationEasyAction(action: string): boolean {
  return EASY_WRITE_ACTIONS.has(action)
}

export interface PublicationEasyHost {
  extensionId: string
  journal: RecoveryTransport
  isWriteSwitchOpen(): boolean
  allowsEasyOrigin(origin: string): boolean
  queryTabs(): Promise<Array<{ id?: number; title?: string; url?: string }>>
  executeScript(injection: {
    target: chrome.scripting.InjectionTarget
    world: 'MAIN'
    func: (...args: never[]) => unknown
    args: unknown[]
  }): Promise<Array<{ result?: unknown }>>
}

type WalProgress = { phase: 'init' | 'writing' | 'completed'; writeStarted: boolean }

class PublicationEasyWal<T extends { ok: boolean; writeStarted?: boolean }> extends WorkflowWal<T, WalProgress> {
  protected completed(res: T): boolean {
    return res.ok === true
  }
  protected notSent(res: T): boolean {
    return !res.ok && res.writeStarted === false
  }
}

function isAppSender(sender: chrome.runtime.MessageSender, extensionId: string): boolean {
  if (sender.id !== extensionId || typeof sender.url !== 'string') return false
  try {
    const url = new URL(sender.url)
    return url.protocol === 'chrome-extension:' && url.hostname === extensionId && url.pathname === APP_PATH
  } catch {
    return false
  }
}

function tabOrigin(rawUrl: string | undefined): string {
  if (!rawUrl) return ''
  try {
    return new URL(rawUrl).origin
  } catch {
    return ''
  }
}

interface EasyProbeResult {
  loggedIn: boolean
  operatorId: string
  origin: string
}

/** Self-contained MAIN world probe for live EASY operator ID. */
export async function runProbeEasyOperatorPageWorld(): Promise<EasyProbeResult> {
  const origin = location.origin
  const win = window as unknown as { _UserModel?: { user_id?: unknown; user_name?: unknown } }
  const modelId = typeof win._UserModel?.user_id === 'string' ? win._UserModel.user_id.trim() : ''
  const modelName = typeof win._UserModel?.user_name === 'string' ? win._UserModel.user_name.trim() : ''
  try {
    const resp = await fetch('/AjaxServers/CaseInfo.ashx', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: new URLSearchParams({ Call: 'ApplyCaseSearchBaseData', log_pagename: 'APSearch.aspx' }).toString(),
    })
    const text = await resp.text()
    const parsed = JSON.parse(text) as { ClientInfo?: { IsLogin?: boolean } }
    if (parsed?.ClientInfo?.IsLogin !== true) {
      return { loggedIn: false, operatorId: '', origin }
    }
    return { loggedIn: true, operatorId: modelId || modelName || 'authenticated', origin }
  } catch {
    return { loggedIn: false, operatorId: '', origin }
  }
}

/**
 * Self-contained MAIN world read-only lookup for case info, processes, and tenant dictionaries.
 */
export async function runLookupEasyPublicationCasePageWorld(
  docketNo: string,
  applicationNo: string
): Promise<{
  ok: true
  operatorId: string
  cases: PublicationEasyCaseSnapshot[]
  dictionaries: PublicationEasyDictionaries
} | { ok: false; error: string }> {
  const TIMEOUT_MS = 25_000
  const asRec = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  const asText = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
  const esc = (v: string): string => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

  const post = async (path: string, params: Record<string, string>): Promise<Record<string, unknown>> => {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
    try {
      const resp = await fetch(path, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: new URLSearchParams(params).toString(),
        signal: ctrl.signal,
      })
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
      const text = await resp.text()
      try {
        return asRec(JSON.parse(text))
      } catch {
        throw new Error('EASY 登录态已失效，请先重新登录知易通。')
      }
    } finally {
      clearTimeout(timer)
    }
  }

  try {
    const win = window as unknown as { _UserModel?: { user_id?: unknown; user_name?: unknown } }
    const operatorId =
      (typeof win._UserModel?.user_id === 'string' && win._UserModel.user_id.trim()) ||
      (typeof win._UserModel?.user_name === 'string' && win._UserModel.user_name.trim()) ||
      'authenticated'

    const base = await post('/AjaxServers/CaseInfo.ashx', {
      Call: 'ApplyCaseSearchBaseData',
      log_pagename: 'APSearch.aspx',
    })
    const baseCi = asRec(base.ClientInfo)
    if (baseCi.IsLogin === false) {
      return { ok: false, error: 'EASY 登录态已失效，请先重新登录知易通。' }
    }

    const caseStatuses: PublicationEasyCaseStatusOption[] = (Array.isArray(base.CaseStatus) ? base.CaseStatus : [])
      .map(asRec)
      .map(item => ({
        id: asText(item.case_status_id),
        label: asText(item.case_status),
        caseTypeId: asText(item.case_type_id),
        statusClass: asText(item.status_class),
      }))
      .filter(s => Boolean(s.id && s.label))

    const statusLabelById = new Map<string, string>()
    for (const s of caseStatuses) statusLabelById.set(s.id.toLowerCase(), s.label)

    const [ftRes, mtRes, ctrlRes] = await Promise.all([
      post('/AjaxServers/Common.ashx', {
        Call: 'GetFileTypeAndDesc',
        case_type_id: '31D1A147-2931-43B5-94AE-B72B1525BA8A',
        log_pagename: 'UploadFile.aspx',
      }).catch((): Record<string, unknown> => ({})),
      post('/AjaxServers/Common.ashx', {
        Call: 'LoadMailType',
        log_pagename: 'FileSearchMail.aspx',
      }).catch((): Record<string, unknown> => ({})),
      post('/AjaxServers/Report.ashx', {
        Call: 'LimitMonitorGetCtrlprocNew',
        log_pagename: 'mail.aspx',
      }).catch((): Record<string, unknown> => ({})),
    ])

    const ctrlProcIdByName = new Map<string, string>()
    for (const raw of Array.isArray(ctrlRes.CtrlProc) ? ctrlRes.CtrlProc : []) {
      const c = asRec(raw)
      const id = asText(c.id)
      const name = asText(c.name)
      if (id && name && !ctrlProcIdByName.has(name)) {
        ctrlProcIdByName.set(name, id)
      }
    }

    const fileDescs: PublicationEasyFileDescOption[] = (Array.isArray(ftRes.FileDesc) ? ftRes.FileDesc : [])
      .map(asRec)
      .map(item => ({
        id: asText(item.file_desc_id),
        typeId: asText(item.file_type_id),
        countryId: asText(item.country_id),
        code: asText(item.file_desc_code),
        label: asText(item.file_desc),
        enLabel: asText(item.file_desc_en_us),
      }))
      .filter(d => Boolean(d.id && d.label))

    const mailTypes: PublicationEasyMailTypeOption[] = (Array.isArray(mtRes.MailType) ? mtRes.MailType : [])
      .map(asRec)
      .map(item => ({
        id: asText(item.id),
        pid: asText(item.pid),
        name: asText(item.name),
      }))
      .filter(m => Boolean(m.id && m.name))

    const runSearch = async (elementXml: string, fuzzyVol: boolean, fuzzyApp: boolean): Promise<Record<string, unknown>[]> => {
      const res = await post('/AjaxServers/CaseInfo.ashx', {
        Call: 'ICSearchList',
        pageIndex: '1',
        pageSize: '20',
        Element: elementXml,
        is_proc: 'false',
        is_fuzzy_query_case_volume: fuzzyVol ? 'true' : 'false',
        is_fuzzy_query_app_no: fuzzyApp ? 'true' : 'false',
        is_remove_symbol: fuzzyApp ? 'true' : 'false',
        is_point_app_no: 'false',
        is_first: 'true',
        is_fuzzy_query_pct_app_no: 'false',
        select_and: 'false',
        is_top_volume_search: '',
        colsel: ';undefined;case_id;case_volume;case_volume_customer;case_name;customer_name;app_no;case_status;pub_no;pub_date;issue_no;issue_date;certificate_no;expire_date;case_type_id;',
        _t: String(Date.now()),
        log_pagename: 'ICSearch.aspx',
      })
      const ci = asRec(res.ClientInfo)
      if (ci.IsLogin === false) throw new Error('EASY 登录态已失效，请先重新登录知易通。')
      return Array.isArray(res.TableRows) ? res.TableRows.map(asRec) : []
    }

    const cleanDocket = docketNo.trim()
    const cleanAppNo = applicationNo.trim()
    let rows: Record<string, unknown>[] = []
    if (cleanDocket) {
      rows = await runSearch(`<case_volume>${esc(cleanDocket)}</case_volume>`, false, false)
      if (rows.length === 0) {
        rows = await runSearch(`<case_volume>${esc(cleanDocket)}</case_volume>`, true, false)
      }
    }
    if (rows.length === 0 && cleanAppNo) {
      const digits = cleanAppNo.replace(/\D+/g, '')
      if (digits) {
        rows = await runSearch(`<app_no>${esc(digits)}</app_no>`, false, true)
      }
      if (rows.length === 0) {
        rows = await runSearch(`<app_no>${esc(cleanAppNo)}</app_no>`, false, false)
      }
    }

    const seenIds = new Set<string>()
    const matchedIds: string[] = []
    for (const r of rows) {
      const id = asText(r.case_id)
      if (!id || seenIds.has(id.toLowerCase())) continue
      seenIds.add(id.toLowerCase())
      matchedIds.push(id)
      if (matchedIds.length >= 5) break
    }

    const cases: PublicationEasyCaseSnapshot[] = []
    for (const caseId of matchedIds) {
      const [infoRes, procRes] = await Promise.all([
        post('/AjaxServers/CaseInfo.ashx', {
          Call: 'GetCaseInfo',
          case_id: caseId,
          log_pagename: 'CaseManage.aspx',
        }),
        post('/AjaxServers/CaseInfo.ashx', {
          Call: 'GetProcList',
          case_id: caseId,
          Recent: 'true',
          tag: 'true',
          nofinish: '',
          proc_stage_pat: '',
          ctrlproc_class: '',
          search_no_key_fd: '',
          create_date_start: '',
          create_date_end: '',
          _PK: 'proc_id',
          pageIndex: '1',
          pageSize: '200',
          log_pagename: 'CaseManage.aspx',
        }).catch((): Record<string, unknown> => ({})),
      ])

      const infoList = Array.isArray(infoRes.CaseInfo) ? infoRes.CaseInfo : []
      const info = asRec(infoList[0])
      if (!asText(info.case_id)) continue

      const caseStatusId = asText(info.case_status_id)
      const fields: PublicationEasyCaseFields = {
        caseStatusId,
        caseStatus: asText(info.case_status) || statusLabelById.get(caseStatusId.toLowerCase()) || '',
        pubNo: asText(info.pub_no),
        pubDate: asText(info.pub_date_dd) || asText(info.pub_date),
        issueNo: asText(info.issue_no),
        issueDate: asText(info.issue_date_dd) || asText(info.issue_date),
        certificateNo: asText(info.certificate_no),
        expireDate: asText(info.expire_date_dd) || asText(info.expire_date),
      }

      const procs: PublicationEasyProcRow[] = (Array.isArray(procRes.TableRows) ? procRes.TableRows : [])
        .map(asRec)
        .map(p => {
          const ctrlProc = asText(p.ctrl_proc)
          return {
            procId: asText(p.proc_id),
            ctrlProcId: asText(p.ctrl_proc_id) || ctrlProcIdByName.get(ctrlProc) || '',
            ctrlProc,
            procStatus: asText(p.proc_status),
            finishDate: asText(p.finish_date_dd) || asText(p.finish_date),
            legalDueDate: asText(p.legal_due_date_dd) || asText(p.legal_due_date),
            intDueDate: asText(p.int_due_date_dd) || asText(p.int_due_date),
            cusDueDate: asText(p.cus_due_date_dd) || asText(p.cus_due_date),
          }
        })
        .filter(p => Boolean(p.procId))

      // Exact fallback for any publication/grant proc missing ctrlProcId in the dictionary map
      for (const proc of procs) {
        if (!proc.ctrlProcId && /公开|公布|授权|证书|办登/.test(proc.ctrlProc)) {
          const pd = await post('/AjaxServers/PatentAction.ashx', {
            Call: 'GetPatentData',
            KeyColumn: 'proc_id',
            Element: `<p_proc_info><proc_id>${esc(proc.procId)}</proc_id><case_id></case_id><ctrl_proc_id></ctrl_proc_id></p_proc_info>`,
            log_pagename: 'CaseProcInfo.aspx',
          }).catch((): Record<string, unknown> => ({}))
          const pdRow = asRec((Array.isArray(pd.p_proc_info) ? pd.p_proc_info : [])[0])
          if (asText(pdRow.ctrl_proc_id)) {
            proc.ctrlProcId = asText(pdRow.ctrl_proc_id)
          }
        }
      }

      cases.push({
        caseId: asText(info.case_id),
        caseVolume: asText(info.case_volume),
        caseVolumeCustomer: asText(info.case_volume_customer),
        caseName: asText(info.case_name),
        customerId: asText(info.customer_id),
        customerName: asText(info.customer_name) || asText(info.apply_name),
        appNo: asText(info.app_no) || asText(info.apply_no),
        caseTypeId: asText(info.case_type_id),
        applyTypeId: asText(info.apply_type_id),
        countryId: asText(info.country_id),
        flowDirection: asText(info.flow_direction),
        fields,
        procs,
      })
    }

    return {
      ok: true,
      operatorId,
      cases,
      dictionaries: {
        caseStatuses,
        fileDescs,
        mailTypes,
      },
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * Self-contained MAIN world script to upload an official document PDF to EASY and verify via readback.
 */
export async function runUploadEasyCaseFilePageWorld(input: {
  caseId: string
  customerId?: string
  caseVolume?: string
  procId: string
  fileName: string
  fileBase64: string
  contentType: string
  fileDescId: string
  postDate: string
  receiptDate: string
  remark: string
}): Promise<PublicationUploadEasyFileReply> {
  const asRec = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  const asText = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
  const cleanName = input.fileName.trim().replace(/[\\/:*?"<>|]/g, '_') || 'publication.pdf'
  const fieldSuffix = cleanName.replace(/&amp;/g, '')

  const findUploadedFile = async (): Promise<{ fileId: string; fileName: string } | null> => {
    try {
      const resp = await fetch('/AjaxServers/Common.ashx', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: new URLSearchParams({
          Call: 'GetProc_FileList',
          case_id: input.caseId,
          customer_id: input.customerId ?? '',
          case_mail_date_s: '',
          case_mail_date_e: '',
          filedes: '',
          searchkey: '',
          proc_id: '',
          log_pagename: 'CaseManage.aspx',
        }).toString(),
      })
      if (!resp.ok) return null
      const json = asRec(JSON.parse(await resp.text()))
      const rows = Array.isArray(json.TableRows)
        ? json.TableRows.map(asRec)
        : Array.isArray(json.FileList)
          ? json.FileList.map(asRec)
          : []
      const hit = rows.find(r => {
        if (asText(r.file_name).toLowerCase() !== cleanName.toLowerCase()) return false
        const rowCaseId = asText(r.case_id)
        return !rowCaseId || rowCaseId.toLowerCase() === input.caseId.toLowerCase()
      })
      if (hit && asText(hit.file_id)) {
        return { fileId: asText(hit.file_id), fileName: asText(hit.file_name) }
      }
      return null
    } catch {
      return null
    }
  }

  try {
    // Idempotent check before sending upload
    const existing = await findUploadedFile()
    if (existing) {
      return {
        ok: true,
        fileId: existing.fileId,
        fileName: existing.fileName,
        verifiedByReadback: true,
        skipped: true,
        message: `知易通已存在同名文件（${existing.fileName}），已跳过重复上传。`,
      }
    }

    const binary = atob(input.fileBase64)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i)
    }
    const blob = new Blob([bytes], { type: input.contentType || 'application/pdf' })
    const file = new File([blob], cleanName, { type: input.contentType || 'application/pdf' })

    const form = new FormData()
    form.append('Files[]', file, cleanName)
    form.append('Call', 'IPFileUpload2')
    form.append('objid', input.procId || input.caseId)
    form.append('uploadtype', '1')
    form.append(`file_type_${fieldSuffix}`, input.fileDescId)
    if (input.postDate) form.append(`post_date_${fieldSuffix}`, input.postDate)
    if (input.receiptDate) form.append(`receipt_date_${fieldSuffix}`, input.receiptDate)
    if (input.remark) form.append(`remark_${fieldSuffix}`, input.remark)
    form.append('val_type', 'false')
    form.append('log_model', 'CaseManage.aspx')

    const resp = await fetch('/AjaxServers/UploadFile.ashx?Call=IPFileUpload2', {
      method: 'POST',
      credentials: 'include',
      body: form,
    })
    const text = await resp.text()
    if (!resp.ok) {
      return { ok: false, error: `上传接口 HTTP ${resp.status}：${text.slice(0, 120)}`, writeStarted: true }
    }
    const succeeded = /true/i.test(text) && !/IsLogin.{0,20}False/i.test(text)
    if (!succeeded) {
      return { ok: false, error: `EASY 未确认上传成功：${text.slice(0, 180)}`, writeStarted: true }
    }

    const verified = await findUploadedFile()
    if (verified) {
      return {
        ok: true,
        fileId: verified.fileId,
        fileName: verified.fileName,
        verifiedByReadback: true,
        message: `官文已上传并回读确认：${verified.fileName}`,
      }
    }

    const fileIdMatch = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.exec(text)
    return {
      ok: true,
      fileId: fileIdMatch?.[0] ?? '',
      fileName: cleanName,
      verifiedByReadback: false,
      message: '上传接口已返回成功，尚未回读到 file_id，请核对案件文件列表。',
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), writeStarted: true }
  }
}

/**
 * Self-contained MAIN world script to update EASY case fields and read back GetCaseInfo to verify.
 */
export async function runUpdateEasyCaseFieldsPageWorld(input: {
  caseId: string
  elementXml: string
  patch: Partial<Record<PublicationCaseFieldKey, string>>
}): Promise<PublicationUpdateEasyCaseReply> {
  const asRec = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  const asText = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
  const normDate = (v: string): string => {
    const m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(v.trim())
    if (!m) return v.trim()
    return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`
  }

  const readCase = async (): Promise<PublicationEasyCaseFields | null> => {
    const resp = await fetch('/AjaxServers/CaseInfo.ashx', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: new URLSearchParams({
        Call: 'GetCaseInfo',
        case_id: input.caseId,
        log_pagename: 'CaseManage.aspx',
      }).toString(),
    })
    if (!resp.ok) return null
    const json = asRec(JSON.parse(await resp.text()))
    const info = asRec((Array.isArray(json.CaseInfo) ? json.CaseInfo : [])[0])
    if (!asText(info.case_id)) return null
    return {
      caseStatusId: asText(info.case_status_id),
      caseStatus: asText(info.case_status),
      pubNo: asText(info.pub_no),
      pubDate: asText(info.pub_date_dd) || asText(info.pub_date),
      issueNo: asText(info.issue_no),
      issueDate: asText(info.issue_date_dd) || asText(info.issue_date),
      certificateNo: asText(info.certificate_no),
      expireDate: asText(info.expire_date_dd) || asText(info.expire_date),
    }
  }

  const matchesPatch = (fields: PublicationEasyCaseFields): boolean => {
    const check = (key: PublicationCaseFieldKey, actual: string, isDate = false) => {
      const expected = input.patch[key]
      if (!expected) return true
      if (key === 'case_status_id') return actual.toLowerCase() === expected.toLowerCase()
      return isDate ? normDate(actual) === normDate(expected) : actual.trim() === expected.trim()
    }
    return (
      check('case_status_id', fields.caseStatusId) &&
      check('pub_no', fields.pubNo) &&
      check('pub_date', fields.pubDate, true) &&
      check('issue_no', fields.issueNo) &&
      check('issue_date', fields.issueDate, true) &&
      check('certificate_no', fields.certificateNo) &&
      check('expire_date', fields.expireDate, true)
    )
  }

  const updatedFields = Object.keys(input.patch).filter(Boolean) as PublicationCaseFieldKey[]
  try {
    const before = await readCase()
    if (!before) {
      return { ok: false, error: '无法读取知易通案件当前信息，已中止更新。', writeStarted: false }
    }
    if (matchesPatch(before)) {
      return {
        ok: true,
        verifiedByReadback: true,
        skipped: true,
        updatedFields: [],
        currentFields: before,
        message: '案件字段已与目标值一致，无需重复更新。',
      }
    }

    const resp = await fetch('/AjaxServers/PatentAction.ashx', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: new URLSearchParams({
        Call: 'UpdatePatentInfo',
        KeyColumn: 'case_id',
        Element: input.elementXml,
        log_pagename: 'CaseManage.aspx',
      }).toString(),
    })
    const resJson = asRec(JSON.parse(await resp.text()))
    const ci = asRec(resJson.ClientInfo)
    if (ci.IsLogin === false) {
      return { ok: false, error: 'EASY 登录态已失效，请重新登录。', writeStarted: true }
    }
    if (ci.Status === false) {
      return { ok: false, error: asText(ci.Message) || 'EASY 拒绝了案件著录更新。', writeStarted: true }
    }

    const after = await readCase()
    if (after && matchesPatch(after)) {
      return {
        ok: true,
        verifiedByReadback: true,
        updatedFields,
        currentFields: after,
        message: `已更新并回读确认 ${updatedFields.length} 个案件字段。`,
      }
    }
    return {
      ok: false,
      error: '保存请求已发送，但回读 GetCaseInfo 后目标字段未生效，请检查字段权限或在 EASY 中核对。',
      writeStarted: true,
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), writeStarted: true }
  }
}

/**
 * Self-contained MAIN world script to create a dispatch draft via MailCustomer
 * and bind finish_ctrl_proc + proc_ids so process completion date is controlled.
 */
export async function runCreateEasyDispatchDraftPageWorld(input: {
  fileId: string
  fileName: string
  mailTypeId: string
  mailStyle: '1' | '2'
  finishCtrlProcId: string
  procId: string
}): Promise<PublicationCreateEasyDispatchReply> {
  const asRec = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  const asText = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
  const post = async (path: string, params: Record<string, string>): Promise<Record<string, unknown>> => {
    const resp = await fetch(path, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: new URLSearchParams(params).toString(),
    })
    return asRec(JSON.parse(await resp.text()))
  }

  try {
    const created = await post('/AjaxServers/Notice.ashx', {
      Call: 'MailCustomer',
      _file_ids: input.fileId,
      _file_names: input.fileName,
      mailtype: input.mailTypeId,
      mailstyle: input.mailStyle,
      log_pagename: 'FileSearchMail.aspx',
    })
    const createdCi = asRec(created.ClientInfo)
    if (createdCi.IsLogin === false) {
      return { ok: false, error: 'EASY 登录态已失效，请重新登录。', writeStarted: false }
    }
    const mailId = asText(created.objid)
    if (!mailId) {
      return {
        ok: false,
        error: asText(createdCi.Message) || 'EASY 未返回新创建的发文草稿 objid。',
        writeStarted: true,
      }
    }

    const infoRes = await post('/AjaxServers/Mail.ashx', {
      Call: 'GetMailInfo',
      mail_id: mailId,
      log_pagename: 'mail.aspx',
    })
    const row = asRec((Array.isArray(infoRes.MailInfo) ? infoRes.MailInfo : [])[0])
    const targetFinishCtrlProc = input.finishCtrlProcId.trim()
    const targetProcIds = input.procId.trim() || asText(row.proc_ids)

    await post('/AjaxServers/Mail.ashx', {
      Call: 'SaveMailInfo',
      mail_id: mailId,
      mail_type: asText(row.mail_type_id) || input.mailTypeId,
      customer_id: asText(row.customer_id),
      mailset_id: asText(row.mailset_id),
      mail_to: asText(row.mail_to),
      mail_cc: asText(row.mail_cc),
      mail_bcc: asText(row.mail_bcc),
      mail_subject: asText(row.mail_subject),
      mail_body: asText(row.mail_body),
      is_zip: asText(row.is_zip) || '0',
      zip_pwd: asText(row.zip_pwd),
      renamezip: asText(row.rename_zip),
      reply_date: asText(row.reply_date),
      proc_ids: targetProcIds,
      express_id: asText(row.express_id),
      message_id: asText(row.message_id),
      subject_desc: asText(row.subject_desc),
      mail_tags: asText(row.mail_tags),
      finish_ctrl_proc: targetFinishCtrlProc,
      log_pagename: 'mail.aspx',
    })

    if (targetFinishCtrlProc || targetProcIds) {
      await post('/AjaxServers/Mail.ashx', {
        Call: 'SaveMailProcIds',
        mail_id: mailId,
        proc_ids: targetProcIds,
        finish_ctrl_proc: targetFinishCtrlProc,
        log_pagename: 'mail.aspx',
      }).catch(() => ({}))
    }

    const readback = await post('/AjaxServers/Mail.ashx', {
      Call: 'GetMailInfo',
      mail_id: mailId,
      log_pagename: 'mail.aspx',
    })
    const rbRow = asRec((Array.isArray(readback.MailInfo) ? readback.MailInfo : [])[0])
    const savedFinish = asText(rbRow.finish_ctrl_proc)
    const savedProcs = asText(rbRow.proc_ids).split(/[;,]/).map(s => s.trim()).filter(Boolean)
    const verified = !targetFinishCtrlProc || savedFinish.toLowerCase() === targetFinishCtrlProc.toLowerCase()

    return {
      ok: true,
      mailId,
      finishCtrlProcId: savedFinish || targetFinishCtrlProc,
      procIds: savedProcs.length ? savedProcs : (targetProcIds ? [targetProcIds] : []),
      verifiedByReadback: verified,
      message: verified
        ? `已创建发文草稿（${mailId}）并绑定管制完成事项。`
        : `已创建发文草稿（${mailId}），但 finish_ctrl_proc 尚未回读确认，请在发文页核对。`,
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), writeStarted: true }
  }
}

export function createPublicationEasyHandler(host: PublicationEasyHost) {
  const uploadWal = new PublicationEasyWal<PublicationUploadEasyFileReply>(host.journal)
  const updateWal = new PublicationEasyWal<PublicationUpdateEasyCaseReply>(host.journal)
  const dispatchWal = new PublicationEasyWal<PublicationCreateEasyDispatchReply>(host.journal)

  const resolveEasyTab = async (
    mode: PublicationSystemMode
  ): Promise<{ ok: true; tabId: number; origin: string; operatorId: string } | { ok: false; error: string }> => {
    const tabs = await host.queryTabs()
    const candidates = tabs.filter((t): t is { id: number; url: string } => {
      if (typeof t.id !== 'number' || typeof t.url !== 'string') return false
      const origin = tabOrigin(t.url)
      return Boolean(origin) && originMatchesMode(origin, mode) && host.allowsEasyOrigin(origin)
    })
    if (candidates.length === 0) {
      const label = mode === 'sme' ? '中小客户系统 (44)' : '大客户系统 (66)'
      return { ok: false, error: `未检测到已打开的${label}知易通标签页，请先登录。` }
    }
    for (const tab of candidates) {
      const probed = await host.executeScript({
        target: { tabId: tab.id, frameIds: [0] },
        world: 'MAIN',
        func: runProbeEasyOperatorPageWorld,
        args: [],
      })
      const result = probed[0]?.result as EasyProbeResult | undefined
      if (result?.loggedIn) {
        return { ok: true, tabId: tab.id, origin: result.origin, operatorId: result.operatorId }
      }
    }
    const label = mode === 'sme' ? '中小客户系统 (44)' : '大客户系统 (66)'
    return { ok: false, error: `${label}标签页尚未登录或会话已过期，请先登录后重试。` }
  }

  return async (
    message: Record<string, unknown>,
    sender: chrome.runtime.MessageSender
  ): Promise<unknown> => {
    if (message.channel !== PUBLICATION_INTAKE_CHANNEL) {
      return { ok: false, error: '无效的收文公布消息通道。' }
    }
    if (!isAppSender(sender, host.extensionId)) {
      return { ok: false, error: '仅允许 PatMail 扩展主页面调用知易通同步服务。' }
    }

    const action = typeof message.action === 'string' ? message.action : ''
    const systemMode: PublicationSystemMode = message.systemMode === 'large' ? 'large' : 'sme'

    if (action === 'lookup-easy-case') {
      const docketNo = typeof message.docketNo === 'string' ? message.docketNo.trim() : ''
      const applicationNo = typeof message.applicationNo === 'string' ? message.applicationNo.trim() : ''
      if (!docketNo && !applicationNo) {
        return { ok: false, systemMode, error: '缺少案号或申请号，无法检索知易通案件。' } satisfies PublicationLookupEasyReply
      }
      const target = await resolveEasyTab(systemMode)
      if (!target.ok) {
        return { ok: false, systemMode, error: target.error } satisfies PublicationLookupEasyReply
      }
      const injected = await host.executeScript({
        target: { tabId: target.tabId, frameIds: [0] },
        world: 'MAIN',
        func: runLookupEasyPublicationCasePageWorld,
        args: [docketNo, applicationNo],
      })
      const raw = injected[0]?.result as
        | { ok: true; operatorId: string; cases: PublicationEasyCaseSnapshot[]; dictionaries: PublicationEasyDictionaries }
        | { ok: false; error: string }
        | undefined
      if (!raw) {
        return { ok: false, systemMode, error: '知易通查询未返回结果。' } satisfies PublicationLookupEasyReply
      }
      if (!raw.ok) {
        return { ok: false, systemMode, error: raw.error } satisfies PublicationLookupEasyReply
      }
      return {
        ok: true,
        systemMode,
        easyOrigin: target.origin,
        operatorId: raw.operatorId || target.operatorId,
        tabId: target.tabId,
        cases: raw.cases,
        dictionaries: raw.dictionaries,
      } satisfies PublicationLookupEasyReply
    }

    if (!host.isWriteSwitchOpen()) {
      return { ok: false, writeStarted: false, error: '写开关已关闭，已拦截知易通写操作。请先开启右上角写开关。' }
    }

    const expectedOrigin = typeof message.expectedOrigin === 'string' ? message.expectedOrigin.trim() : ''
    const expectedOperator = typeof message.operatorId === 'string' ? message.operatorId.trim() : ''
    const caseId = typeof message.caseId === 'string' ? message.caseId.trim() : ''
    if (!GUID_RE.test(caseId)) {
      return { ok: false, writeStarted: false, error: '案件 ID 无效。' }
    }
    const target = await resolveEasyTab(systemMode)
    if (!target.ok) {
      return { ok: false, writeStarted: false, error: target.error }
    }
    if (expectedOrigin && target.origin !== expectedOrigin) {
      return { ok: false, writeStarted: false, error: '知易通站点已变化，请重新执行预检。' }
    }
    if (expectedOperator && target.operatorId.toLowerCase() !== expectedOperator.toLowerCase()) {
      return { ok: false, writeStarted: false, error: '知易通登录账号已变化，请重新执行预检。' }
    }

    const canDispatch = () => host.isWriteSwitchOpen()

    if (action === 'upload-easy-case-file') {
      const customerId = typeof message.customerId === 'string' ? message.customerId.trim() : ''
      const caseVolume = typeof message.caseVolume === 'string' ? message.caseVolume.trim() : ''
      const procId = typeof message.procId === 'string' ? message.procId.trim() : ''
      const fileName = typeof message.fileName === 'string' ? message.fileName.trim() : ''
      const fileBase64 = typeof message.fileBase64 === 'string' ? message.fileBase64 : ''
      const contentType = typeof message.contentType === 'string' ? message.contentType : 'application/pdf'
      const fileDescId = typeof message.fileDescId === 'string' ? message.fileDescId.trim() : ''
      const postDate = normalizeSyncDate(typeof message.postDate === 'string' ? message.postDate : '')
      const receiptDate = normalizeSyncDate(typeof message.receiptDate === 'string' ? message.receiptDate : '')
      const remark = typeof message.remark === 'string' ? message.remark.trim() : ''
      const mailid = typeof message.mailid === 'string' ? message.mailid.trim() : ''

      if (!fileName || !fileBase64 || !GUID_RE.test(fileDescId)) {
        return { ok: false, writeStarted: false, error: '上传参数不完整（缺少官文文件或文件描述）。' } satisfies PublicationUploadEasyFileReply
      }
      const businessKey = computeSyncKey([mailid, fileName, fileDescId, procId])
      const scope = buildPublicationWalScope({
        easyOrigin: target.origin,
        operatorId: target.operatorId,
        step: 'upload-file',
        caseId,
        businessKey,
      })

      return uploadWal.run(
        scope,
        true,
        'upload-file',
        canDispatch,
        async checkpoint => {
          await checkpoint({ phase: 'writing', writeStarted: true })
          const injected = await host.executeScript({
            target: { tabId: target.tabId, frameIds: [0] },
            world: 'MAIN',
            func: runUploadEasyCaseFilePageWorld,
            args: [{ caseId, customerId, caseVolume, procId, fileName, fileBase64, contentType, fileDescId, postDate, receiptDate, remark }],
          })
          const reply = (injected[0]?.result as PublicationUploadEasyFileReply | undefined) ?? {
            ok: false,
            writeStarted: true,
            error: '知易通未返回上传结果。',
          }
          if (reply.ok) await checkpoint({ phase: 'completed', writeStarted: true })
          return reply
        },
        {
          initial: { phase: 'init', writeStarted: false },
          canResume: (v): v is WalProgress => Boolean(v && typeof v === 'object' && (v as WalProgress).phase === 'init'),
        }
      )
    }

    if (action === 'update-easy-case-fields') {
      const rawPatch = (message.patch && typeof message.patch === 'object' ? message.patch : {}) as Record<string, unknown>
      const patch: Partial<Record<PublicationCaseFieldKey, string>> = {}
      for (const [k, v] of Object.entries(rawPatch)) {
        if (!ALLOWED_PATCH_KEYS.has(k as PublicationCaseFieldKey) || typeof v !== 'string') continue
        const trimmed = v.trim()
        if (!trimmed) continue
        if (k === 'case_status_id' && !GUID_RE.test(trimmed)) continue
        patch[k as PublicationCaseFieldKey] = trimmed
      }
      if (Object.keys(patch).length === 0) {
        return { ok: false, writeStarted: false, error: '没有可更新的非空案件字段。' } satisfies PublicationUpdateEasyCaseReply
      }
      const elementXml = buildCaseInfoUpdateElement(caseId, patch)
      const businessKey = computeSyncKey([JSON.stringify(patch)])
      const scope = buildPublicationWalScope({
        easyOrigin: target.origin,
        operatorId: target.operatorId,
        step: 'update-case',
        caseId,
        businessKey,
      })

      return updateWal.run(
        scope,
        true,
        'update-case',
        canDispatch,
        async checkpoint => {
          await checkpoint({ phase: 'writing', writeStarted: true })
          const injected = await host.executeScript({
            target: { tabId: target.tabId, frameIds: [0] },
            world: 'MAIN',
            func: runUpdateEasyCaseFieldsPageWorld,
            args: [{ caseId, elementXml, patch }],
          })
          const reply = (injected[0]?.result as PublicationUpdateEasyCaseReply | undefined) ?? {
            ok: false,
            writeStarted: true,
            error: '知易通未返回案件更新结果。',
          }
          if (reply.ok) await checkpoint({ phase: 'completed', writeStarted: true })
          return reply
        },
        {
          initial: { phase: 'init', writeStarted: false },
          canResume: (v): v is WalProgress => Boolean(v && typeof v === 'object' && (v as WalProgress).phase === 'init'),
        }
      )
    }

    if (action === 'create-easy-dispatch-draft') {
      const fileId = typeof message.fileId === 'string' ? message.fileId.trim() : ''
      const fileName = typeof message.fileName === 'string' ? message.fileName.trim() : ''
      const mailTypeId = typeof message.mailTypeId === 'string' ? message.mailTypeId.trim() : ''
      const mailStyle: '1' | '2' = message.mailStyle === '1' ? '1' : '2'
      const finishCtrlProcId = typeof message.finishCtrlProcId === 'string' ? message.finishCtrlProcId.trim() : ''
      const procId = typeof message.procId === 'string' ? message.procId.trim() : ''

      if (!GUID_RE.test(fileId) || !fileName || !GUID_RE.test(mailTypeId)) {
        return {
          ok: false,
          writeStarted: false,
          error: '创建发文草稿参数不完整（缺少已上传文件 file_id 或发文类型）。',
        } satisfies PublicationCreateEasyDispatchReply
      }
      if (finishCtrlProcId && !GUID_RE.test(finishCtrlProcId)) {
        return { ok: false, writeStarted: false, error: '管制完成事项 ctrl_proc_id 无效。' } satisfies PublicationCreateEasyDispatchReply
      }
      if (procId && !GUID_RE.test(procId)) {
        return { ok: false, writeStarted: false, error: '关联处理事项 proc_id 无效。' } satisfies PublicationCreateEasyDispatchReply
      }

      const businessKey = computeSyncKey([fileId, mailTypeId, finishCtrlProcId, procId, mailStyle])
      const scope = buildPublicationWalScope({
        easyOrigin: target.origin,
        operatorId: target.operatorId,
        step: 'create-dispatch',
        caseId,
        businessKey,
      })

      return dispatchWal.run(
        scope,
        true,
        'create-dispatch',
        canDispatch,
        async checkpoint => {
          await checkpoint({ phase: 'writing', writeStarted: true })
          const injected = await host.executeScript({
            target: { tabId: target.tabId, frameIds: [0] },
            world: 'MAIN',
            func: runCreateEasyDispatchDraftPageWorld,
            args: [{ fileId, fileName, mailTypeId, mailStyle, finishCtrlProcId, procId }],
          })
          const reply = (injected[0]?.result as PublicationCreateEasyDispatchReply | undefined) ?? {
            ok: false,
            writeStarted: true,
            error: '知易通未返回发文草稿创建结果。',
          }
          if (reply.ok) await checkpoint({ phase: 'completed', writeStarted: true })
          return reply
        },
        {
          initial: { phase: 'init', writeStarted: false },
          canResume: (v): v is WalProgress => Boolean(v && typeof v === 'object' && (v as WalProgress).phase === 'init'),
        }
      )
    }

    return { ok: false, error: `未知的知易通同步操作: ${action}` }
  }
}

export { PATENT_CASE_TYPE_ID }

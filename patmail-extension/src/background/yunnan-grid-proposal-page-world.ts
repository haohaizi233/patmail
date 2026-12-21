import { buildGetSearchFilesFromFields } from '../api/file-search-params'
import type { RecoveryTransport } from '../recovery/client'
import type { EasyConnectionContext } from '../shared/connection'
import type {
  GeelyExecutionStep,
  GeelyProposalFlowSubmitOptions,
  GeelyProposalFlowSubmitReply,
  GeelyUploadFilePayload,
} from '../shared/geely-proposal-channel'
import { isRecord } from '../shared/guards'
import {
  YUNNAN_GRID_PROPOSAL_CHANNEL,
  type YunnanGridExecuteProposalReply,
  type YunnanGridListUndertakersReply,
  type YunnanGridOpenEasyProposalReply,
  type YunnanGridProposalReceipt,
  type YunnanGridProposalSubmitPayload,
  type YunnanGridProposalWalProgress,
  type YunnanGridSyncWalStatesReply,
  type YunnanGridUndertakerOption,
  type YunnanGridVerifyProposalReply,
} from '../shared/yunnan-grid-proposal-channel'
import { YUNNAN_GRID_DEFAULT_CUSTOMER_NAME } from '../workflow/yunnan-grid-proposal'
import { WorkflowWal } from '../workflow/wal'
import {
  runGeelyEasyCheckFlowStatesPageWorld,
  runGeelyEasyInspectProposalPageWorld,
  runGeelyEasyOpenProposalTabPageWorld,
  runGeelyEasySubmitProposalFlowPageWorld,
} from './geely-proposal-page-world'

const APP_PATH = '/app.html'
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

class YunnanGridProposalWal extends WorkflowWal<{ receipt: YunnanGridProposalReceipt }, YunnanGridProposalWalProgress> {
  protected completed({ receipt }: { receipt: YunnanGridProposalReceipt }): boolean {
    return receipt.status === 'created' || receipt.status === 'already_submitted'
  }
  protected notSent({ receipt }: { receipt: YunnanGridProposalReceipt }): boolean {
    return receipt.status === 'failed' && receipt.writeStarted === false
  }
}

class YunnanGridSubmitFlowWal extends WorkflowWal<
  { reply: GeelyProposalFlowSubmitReply },
  { phase: 'init' | 'submitting' | 'completed'; writeStarted: boolean; applyId: string; businessKey: string }
> {
  protected completed({ reply }: { reply: GeelyProposalFlowSubmitReply }): boolean {
    return reply.ok === true && reply.submitted === true
  }
  protected notSent({ reply }: { reply: GeelyProposalFlowSubmitReply }): boolean {
    return !reply.ok && reply.pendingVerification === false
  }
}

export interface YunnanGridProposalHost {
  extensionId: string
  journal: RecoveryTransport
  getConnectionContext(): EasyConnectionContext
  isWriteSwitchOpen(): boolean
  allowsEasyOrigin(origin: string): boolean
  warmEasySession?(): Promise<void>
  focusTab?(tabId: number): Promise<void>
  executeScript(injection: {
    target: chrome.scripting.InjectionTarget
    world: 'MAIN'
    func: (...args: never[]) => unknown
    args: unknown[]
  }): Promise<Array<{ result?: unknown }>>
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

function isValidUploadFile(value: unknown): value is GeelyUploadFilePayload {
  if (!isRecord(value)) return false
  return (
    typeof value.name === 'string' &&
    value.name.trim().length > 0 &&
    typeof value.mimeType === 'string' &&
    typeof value.base64 === 'string' &&
    value.base64.length > 0
  )
}

function isValidPayload(value: unknown): value is YunnanGridProposalSubmitPayload {
  if (!isRecord(value)) return false
  return (
    typeof value.businessKey === 'string' &&
    value.businessKey.trim().length > 0 &&
    typeof value.patentTitle === 'string' &&
    value.patentTitle.trim().length > 0 &&
    typeof value.patentType === 'string' &&
    typeof value.customerName === 'string' &&
    Array.isArray(value.applicantNames)
  )
}

export interface YunnanGridEasyCreateResume {
  applyId?: string
  applyCaseId?: string
  caseVolume?: string
}

/** Build outside the injected page world so every duplicate check uses registered EASY fields. */
export function buildYunnanGridEasyDuplicateSearchParams(
  patentTitle: string,
  customerName = YUNNAN_GRID_DEFAULT_CUSTOMER_NAME
): Record<string, string> {
  const cleanCustomer = (customerName || YUNNAN_GRID_DEFAULT_CUSTOMER_NAME).trim()
  const customerFilter = cleanCustomer.includes('云南电网') ? '云南电网' : cleanCustomer
  const built = buildGetSearchFilesFromFields(
    {
      customer_name_vague: customerFilter,
      case_name: patentTitle.trim(),
    },
    { pageIndex: 1, pageSize: 50 }
  )
  if (!built.ok) throw new Error(built.error.message)
  return Object.fromEntries(built.data.entries())
}

/**
 * Injected into EASY tab MAIN world to create a Yunnan Power Grid proposal:
 * - Basic info: 普通新申请
 * - Undertaking info: payload.procName (default 案前检索)
 * - Default agent/undertaker: payload.agentName (default 晏波)
 * - Inventors: intentionally NOT bound/created
 * - Uploads: ALL files (technical disclosure + built-in search report) under file type 「技术交底书」
 * - Flags: is_essence_exam / is_ahead_pub (default true for 发明), is_fee_reduce (default false)
 *
 * Must stay completely self-contained (zero module-scope closures).
 */
export async function runYunnanGridEasyCreateProposalPageWorld(
  payload: YunnanGridProposalSubmitPayload,
  uploadFiles: GeelyUploadFilePayload[],
  resumeState?: YunnanGridEasyCreateResume | null,
  duplicateSearchParams?: Record<string, string> | null
): Promise<YunnanGridProposalReceipt> {
  const TIMEOUT_MS = 30_000
  const UPLOAD_TIMEOUT_MS = 60_000
  const READ_RETRY_DELAYS = [600, 1500, 3000]
  const BUSY_RETRY_DELAYS_MS = [800, 1800]
  const VERIFY_RETRY_DELAYS_MS = [600, 1500, 3000]
  const steps: GeelyExecutionStep[] = []
  let writeStarted = Boolean(resumeState?.applyId)
  let applyId = (resumeState?.applyId || '').trim()
  let applyCaseId = (resumeState?.applyCaseId || '').trim()
  let caseVolume = (resumeState?.caseVolume || '').trim()
  const finishedNow = () => new Date().toISOString()

  const normText = (s: string): string =>
    s.normalize('NFKC').toLowerCase().replace(/[\s\-_—·.,，。；;、：:()（）【】[\]「」『』《》"'“”‘’]+/g, '').trim()

  const getCaseListParams = (id: string): Record<string, string> => ({
    Call: 'GetCaseList',
    id,
    apply_id: id,
    pageSize: '10',
    pageIndex: '1',
    _PK: 'apply_case_id',
    colsel: ';is_relate_case;case_name;case_volume;customer_volume;contract_code;apply_type;ctrl_proc;technical_field;country;charge_dept;pic;sle_agent;oper;',
    log_pagename: 'ApplyPatent.aspx',
  })
  const getCaseContactParams = (id: string): Record<string, string> => ({
    Call: 'GetCaseContact',
    id,
    pageSize: '20',
    pageIndex: '1',
    _PK: 'contact_id',
    colsel: ';contact_name;contact_type;tel;mobile;email;contact_address_cn;contact_id;',
    log_pagename: 'ApplyPatent.aspx',
  })
  const getCaseApplicantParams = (id: string): Record<string, string> => ({
    Call: 'GetCaseApplicant',
    id,
    pageSize: '20',
    pageIndex: '1',
    _PK: 'applicant_id',
    colsel: ';case_type;applicant_name_cn;applicant_name_en;id_number;country_zh_cn;province;city;contact_address_cn;contact_address_en;create_time;create_name;is_fee_reduce_record;proxy_no;postcode;applicant_id;',
    log_pagename: 'ApplyPatent.aspx',
  })

  const asRec = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  const asArr = (v: unknown): Record<string, unknown>[] =>
    Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object')) : []
  const asText = (v: unknown): string =>
    typeof v === 'string' ? v.trim() : typeof v === 'number' || typeof v === 'boolean' ? String(v).trim() : ''
  const xmlEsc = (s: string): string =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')
  const isBusyMsg = (msg: string): boolean => /系统繁忙|稍后重试|请稍候|busy/i.test(msg)
  const isBusyErr = (err: unknown): boolean => Boolean(err && typeof err === 'object' && 'busy' in err)
  const isNonRetryableErr = (err: unknown): boolean => Boolean(err && typeof err === 'object' && 'nonRetryable' in err)
  const waitMs = (ms: number) => new Promise<void>(r => setTimeout(r, ms))
  const todayYmd = (): string => {
    const d = new Date()
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  }

  const postForm = async (
    ashx: string,
    params: Record<string, string>,
    isRead = false
  ): Promise<Record<string, unknown>> => {
    const maxAttempts = isRead ? READ_RETRY_DELAYS.length + 1 : 1
    let lastErr: unknown = null
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const controller = new AbortController()
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, TIMEOUT_MS)
      try {
        const resp = await fetch(`/AjaxServers/${ashx}`, {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            'X-Requested-With': 'XMLHttpRequest',
          },
          body: new URLSearchParams(params).toString(),
          signal: controller.signal,
        })
        if (!resp.ok) {
          const httpErr = new Error(`EASY ${ashx} (${params.Call ?? ''}) HTTP ${resp.status}`)
          lastErr = httpErr
          const transient = resp.status === 408 || resp.status === 429 || resp.status >= 500
          if (isRead && transient && attempt < maxAttempts) {
            await waitMs(READ_RETRY_DELAYS[attempt - 1])
            continue
          }
          if (transient) throw Object.assign(httpErr, { busy: true })
          throw Object.assign(httpErr, { nonRetryable: true })
        }
        const text = await resp.text()
        let json: Record<string, unknown>
        try {
          json = asRec(JSON.parse(text))
        } catch {
          throw Object.assign(new Error('EASY 登录态已失效，请重新登录后重试。'), { nonRetryable: true })
        }
        const ci = asRec(json.ClientInfo)
        if (ci.IsLogin === false) {
          throw Object.assign(new Error('EASY 登录态已失效，请重新登录后重试。'), { nonRetryable: true })
        }
        if (isRead && ci.Status === false && isBusyMsg(asText(ci.Message))) {
          lastErr = Object.assign(new Error(asText(ci.Message) || 'EASY 系统繁忙'), { busy: true })
          if (attempt < maxAttempts) {
            await waitMs(READ_RETRY_DELAYS[attempt - 1])
            continue
          }
          throw lastErr
        }
        return json
      } catch (err) {
        if (isNonRetryableErr(err) || (err instanceof Error && err.message.includes('登录态已失效'))) throw err
        const wrapped = timedOut
          ? Object.assign(new Error(`EASY ${ashx} (${params.Call ?? ''}) 请求超时`), { busy: true })
          : err
        lastErr = wrapped
        if (isRead && attempt < maxAttempts) {
          await waitMs(READ_RETRY_DELAYS[attempt - 1])
          continue
        }
        throw wrapped
      } finally {
        clearTimeout(timer)
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('EASY 请求失败')
  }

  const assertWriteOk = (res: Record<string, unknown>, label: string): void => {
    const ci = asRec(res.ClientInfo)
    if (ci.Status === false) {
      const msg = asText(ci.Message) || `${label} 返回失败`
      throw Object.assign(new Error(msg), isBusyMsg(msg) ? { busy: true } : { nonRetryable: true })
    }
  }

  const recoverWrite = async <T>(
    label: string,
    doWrite: () => Promise<T>,
    verify: () => Promise<T | undefined>
  ): Promise<T> => {
    let lastErr: unknown = null
    for (let attempt = 0; attempt <= BUSY_RETRY_DELAYS_MS.length; attempt += 1) {
      try {
        return await doWrite()
      } catch (err) {
        lastErr = err
        if (isNonRetryableErr(err) && !isBusyErr(err)) throw err
        for (let v = 0; v < VERIFY_RETRY_DELAYS_MS.length; v += 1) {
          try {
            const seen = await verify()
            if (seen !== undefined) return seen
          } catch {
            // continue readback polling
          }
          await waitMs(VERIFY_RETRY_DELAYS_MS[v])
        }
        if (isBusyErr(err) && attempt < BUSY_RETRY_DELAYS_MS.length) {
          await waitMs(BUSY_RETRY_DELAYS_MS[attempt])
          continue
        }
        throw lastErr instanceof Error ? lastErr : new Error(`${label} 未确认成功`)
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(`${label} 未确认成功`)
  }

  const base64ToBlob = (base64: string, mimeType: string): Blob => {
    const bin = atob(base64)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i)
    return new Blob([bytes], { type: mimeType || 'application/octet-stream' })
  }

  const findFileTypeId = (raw: unknown, targetName: string): string => {
    if (!raw || typeof raw !== 'object') return ''
    const stack: unknown[] = Array.isArray(raw) ? [...(raw as unknown[])] : [raw]
    while (stack.length > 0) {
      const node = asRec(stack.pop())
      const id = asText(node.id || node.file_type_id || node.value)
      const text = asText(node.text || node.name || node.file_type_name || node.label)
      if (id && text && text.includes(targetName)) return id
      const children = node.children || node.nodes || node.items
      if (Array.isArray(children)) stack.push(...(children as unknown[]))
    }
    return ''
  }

  const fail = (
    stepName: string,
    error: string,
    status: 'failed' | 'pending_verification',
    retryable: boolean
  ): YunnanGridProposalReceipt => {
    steps.push({ name: stepName, ok: false, detail: error })
    return {
      businessKey: payload.businessKey,
      patentTitle: payload.patentTitle,
      status,
      steps,
      finishedAt: finishedNow(),
      error,
      ...(applyId ? { applyId } : {}),
      ...(applyCaseId ? { applyCaseId } : {}),
      ...(caseVolume ? { caseVolume } : {}),
      writeStarted,
      retryable,
      failedStep: stepName,
      canResume: Boolean(applyId),
    }
  }

  try {
    const patentTitle = payload.patentTitle.trim()
    const customerKey = (payload.customerName || '云南电网有限责任公司').trim()
    if (!patentTitle) {
      return fail('参数校验', '缺少案件名称', 'failed', true)
    }

    // 1. Pre-create duplicate check by customer + case_name
    if (!applyId) {
      const searchParams = duplicateSearchParams ?? {
        Call: 'GetSearchFiles',
        customer_name_vague: customerKey.includes('云南电网') ? '云南电网' : customerKey,
        case_name: patentTitle,
        pageIndex: '1',
        pageSize: '50',
        log_pagename: 'FileSearch.aspx',
      }
      const dupRes = await postForm('CaseInfo.ashx', searchParams, true)
      const dupCi = asRec(dupRes.ClientInfo)
      if (dupCi.Status === false) {
        return fail('建案前查重', asText(dupCi.Message) || 'EASY 查重接口繁忙，已拦截写入。', 'failed', true)
      }
      const dupRows = asArr(dupRes.TableRows)
      const targetNorm = normText(patentTitle)
      const exactMatches = dupRows.filter(
        r => normText(asText(r.case_name || r.apply_name)) === targetNorm
      )
      if (exactMatches.length > 0) {
        const firstHit = exactMatches[0]
        const hitCaseId = asText(firstHit.case_id)
        const hitVolume = asText(firstHit.case_volume)
        steps.push({ name: '建案前查重', ok: true, detail: `库中已存在 ${exactMatches.length} 条同名记录${hitVolume ? `（${hitVolume}）` : ''}，跳过新建。` })
        return {
          businessKey: payload.businessKey,
          patentTitle,
          status: 'already_submitted',
          steps,
          finishedAt: finishedNow(),
          ...(hitCaseId ? { existingCaseId: hitCaseId } : {}),
          ...(hitVolume ? { caseVolume: hitVolume } : {}),
          writeStarted: false,
          retryable: false,
        }
      }
      steps.push({ name: '建案前查重', ok: true, detail: '未发现同名案件' })
    }

    // 2. Dynamic dictionary lookup
    const [guidRes, custRes, bizRes, userRes, caseTypeRes] = await Promise.all([
      applyId ? Promise.resolve({} as Record<string, unknown>) : postForm('PatentAction.ashx', { Call: 'GetGUID', log_pagename: 'ApplyPatent.aspx' }, true),
      postForm('PatentAction.ashx', { Call: 'LoadCustomer', Key: customerKey, en_name: '1', case_type_id: '', log_pagename: 'ApplyPatent.aspx' }, true),
      postForm('Common.ashx', { Call: 'LoadBusinessType', log_pagename: 'UncoilPatent.aspx' }, true),
      postForm('Common.ashx', { Call: 'GetUserInfo', log_pagename: 'UncoilPatent.aspx' }, true),
      postForm('CaseInfo.ashx', { Call: 'IPGetBasicData', log_pagename: 'ApplyPatent.aspx' }, true),
    ])

    if (!applyId) {
      applyId = asText(guidRes.NEWGUID || guidRes.Result || guidRes.guid)
      if (!applyId) return fail('生成提案GUID', 'GetGUID 未返回有效的 apply_id', 'failed', true)
    }

    const customers = asArr(custRes.customer)
    const customer = customers.find(c => asText(c.name) === customerKey) ?? customers[0]
    const customerId = asText(customer?.id)
    if (!customerId) return fail('加载客户字典', `未在 EASY 找到客户「${customerKey}」`, 'failed', true)

    const caseTypes = asArr(caseTypeRes.case_type || caseTypeRes.CaseType)
    const patentCaseType = caseTypes.find(c => asText(c.text || c.name || c.case_type_name).includes('专利'))
    const caseTypeId = asText(patentCaseType?.id || patentCaseType?.value || patentCaseType?.case_type_id) || '31D1A147-2931-43B5-94AE-B72B1525BA8A'

    const initRes = await postForm('PatentAction.ashx', { Call: 'Initalization', type_id: caseTypeId, log_pagename: 'UncoilPatent.aspx' }, true)
    const ctrlProcs = asArr(initRes.CtrlProc || initRes.ctrl_proc)
    const targetProcName = (payload.procName || '案前检索').trim()
    const matchedProc =
      ctrlProcs.find(p => asText(p.ctrl_proc || p.text_zh_cn || p.text || p.name).trim() === targetProcName) ??
      ctrlProcs.find(p => asText(p.ctrl_proc || p.text_zh_cn || p.text || p.name).includes(targetProcName)) ??
      ctrlProcs.find(p => asText(p.ctrl_proc || p.text_zh_cn || p.text || p.name).includes('案前检索')) ??
      ctrlProcs.find(p => asText(p.ctrl_proc || p.text_zh_cn || p.text || p.name).includes('新申请'))
    const ctrlProcId = asText(matchedProc?.ctrl_proc_id || matchedProc?.value || matchedProc?.id)
    if (!ctrlProcId) return fail('加载承办事项字典', `未匹配到承办事项「${targetProcName}」`, 'failed', true)

    const applyTypes = asArr(initRes.ApplyType || caseTypeRes.apply_type || caseTypeRes.ApplyType)
    let applyTypeId = (payload.applyTypeId || '').trim()
    if (!applyTypeId) {
      const hitType = applyTypes.find(t => asText(t.text_zh_cn || t.text || t.name || t.apply_type_name).includes(payload.patentType))
      applyTypeId = asText(hitType?.value || hitType?.id || hitType?.apply_type_id)
    }
    if (!applyTypeId) return fail('加载申请类型字典', `未匹配到申请类型「${payload.patentType}」`, 'failed', true)

    const bizTypes = asArr(bizRes.BusinessType || bizRes.business_type || bizRes.Result)
    const normalBiz =
      bizTypes.find(b => asText(b.text_zh_cn || b.text || b.name).includes('普通新申请')) ??
      bizTypes.find(b => asText(b.text_zh_cn || b.text || b.name).includes('新申请'))
    const businessTypeId = asText(normalBiz?.value || normalBiz?.id) || '05E75F37-60F5-44E1-8B57-456AC8B4CFF7'

    const users = asArr(userRes.UserList || userRes.UserInfo || userRes.Result || userRes.users)
    const cleanAgent = (payload.agentName || '晏波').replace(/[（(][^）)]*[）)]\s*$/, '').trim()
    const matchedAgent = cleanAgent
      ? users.find(u => asText(u.name || u.cn_name || u.Name || u.text) === cleanAgent)
        ?? users.find(u => asText(u.name || u.cn_name || u.Name || u.text).includes(cleanAgent))
      : undefined
    const undertakerId = asText(matchedAgent?.id || matchedAgent?.user_id || matchedAgent?.value)

    let jdsFileTypeId = ''
    if (uploadFiles.length > 0) {
      const ftRes = await postForm('Common.ashx', { Call: 'LoadFileTypeByCaseType', case_type_id: caseTypeId, log_pagename: 'ApplyPatent.aspx' }, true)
      jdsFileTypeId = findFileTypeId(ftRes.Result || ftRes.FileType || ftRes.nodes || ftRes, '技术交底书') || 'f0ba0138-610b-4c2b-9380-2b629fd3e8b4'
    }
    steps.push({
      name: '读取动态字典与客户',
      ok: true,
      detail: `${customerKey} · ${payload.patentType} · 承办：${targetProcName} · 配案：${cleanAgent || '未指定'}${cleanAgent && !undertakerId ? '（未匹配到用户ID）' : ''}`,
    })

    // 3. Create/save proposal main table
    const proposalExists = Boolean(resumeState?.applyId)
    if (!proposalExists) {
      writeStarted = true
      const applyXml =
        `<a_apply_info><apply_id>${xmlEsc(applyId)}</apply_id>` +
        `<case_type_id>${xmlEsc(caseTypeId)}</case_type_id>` +
        `<apply_name>${xmlEsc(patentTitle)}</apply_name>` +
        `<customer_id>${xmlEsc(customerId)}</customer_id>` +
        `</a_apply_info>`
      try {
        await recoverWrite(
          '创建提案主表',
          async () => {
            const saveMainRes = await postForm('PatentAction.ashx', {
              Call: 'SaveApplyInfo',
              KeyColumn: 'apply_id',
              isNew: 'true',
              case_type_id: caseTypeId,
              Element: applyXml,
              log_pagename: 'ApplyPatent.aspx',
            })
            assertWriteOk(saveMainRes, 'SaveApplyInfo')
            return true
          },
          async () => {
            const checkRes = await postForm('PatentAction.ashx', {
              Call: 'GetApplyInfo',
              id: applyId,
              log_pagename: 'ApplyPatent.aspx',
            }, true)
            const rows = asArr(checkRes.TableRows || checkRes.ApplyInfo)
            return rows.length > 0 || asText(asRec(checkRes.data).apply_id) === applyId ? true : undefined
          }
        )
      } catch (err) {
        return fail('创建提案主表', err instanceof Error ? err.message : 'SaveApplyInfo 未返回成功', 'pending_verification', false)
      }
      steps.push({ name: '创建提案主表', ok: true, detail: applyId })
    } else {
      steps.push({ name: '复用已有提案主表', ok: true, detail: applyId })
    }

    // 4. Optional contact bind/create (only when bindContact is enabled)
    if (payload.bindContact && payload.contactName.trim()) {
      const boundContacts = asArr((await postForm('PatentAction.ashx', getCaseContactParams(applyId), true)).TableRows)
      const alreadyBound = boundContacts.some(c => asText(c.contact_name) === payload.contactName.trim())
      if (!alreadyBound) {
        const searchContactRes = await postForm('PatentAction.ashx', {
          Call: 'SearchContact',
          customer_id: customerId,
          searchKey: payload.contactName.trim(),
          pageIndex: '1',
          pageSize: '20',
          log_pagename: 'ApplyPatent.aspx',
        }, true)
        const hit = asArr(searchContactRes.TableRows).find(c => asText(c.contact_name) === payload.contactName.trim())
        let contactId = asText(hit?.contact_id)
        if (!contactId) {
          const createContactRes = await postForm('Customer.ashx', {
            Call: 'SaveContactInfo',
            customer_id: customerId,
            contact_id: '',
            contact_name: payload.contactName.trim(),
            contact_type: '技术联系人',
            mobile: payload.contactPhone.trim(),
            email: payload.contactEmail.trim(),
            log_pagename: 'Contact.aspx',
          })
          contactId = asText(asArr(createContactRes.ContactInfo)[0]?.contact_id || createContactRes.contact_id)
        }
        if (contactId) {
          try {
            await recoverWrite(
              '绑定联系人',
              async () => {
                const addRes = await postForm('PatentAction.ashx', {
                  Call: 'AddContact',
                  contactid: contactId,
                  applyid: applyId,
                  log_pagename: 'ApplyPatent.aspx',
                })
                assertWriteOk(addRes, 'AddContact')
                return true
              },
              async () => {
                const rows = asArr((await postForm('PatentAction.ashx', getCaseContactParams(applyId), true)).TableRows)
                return rows.some(c => asText(c.contact_name) === payload.contactName.trim()) ? true : undefined
              }
            )
          } catch (err) {
            return fail('绑定联系人', err instanceof Error ? err.message : 'AddContact 失败', 'pending_verification', false)
          }
          steps.push({ name: '绑定联系人', ok: true, detail: payload.contactName.trim() })
        }
      } else {
        steps.push({ name: '联系人已存在', ok: true, detail: payload.contactName.trim() })
      }
    } else {
      steps.push({ name: '跳过绑定联系人', ok: true, detail: '按配置仅写入案件备注' })
    }

    // 5. Applicant(s) bind
    if (payload.applicantNames.length > 0) {
      const boundApps = asArr((await postForm('PatentAction.ashx', getCaseApplicantParams(applyId), true)).TableRows)
      for (const appName of payload.applicantNames) {
        const clean = appName.trim()
        if (!clean) continue
        if (boundApps.some(a => asText(a.applicant_name_cn) === clean)) continue
        const selRes = await postForm('PatentAction.ashx', {
          Call: 'Selectapplicant',
          cust_id: customerId,
          case_type_id: caseTypeId,
          pageSize: '20',
          pageIndex: '1',
          _PK: 'applicant_id',
          searchKey: clean,
          colsel: ';button;applicant_name_cn;applicant_name_en;applicant_code;country_zh_cn;tel;email;contact;',
          log_pagename: 'Selectapplicant.aspx',
        }, true)
        const appRows = asArr(selRes.TableRows)
        const matched = appRows.find(a => asText(a.applicant_name_cn) === clean) ?? appRows[0]
        const applicantId = asText(matched?.applicant_id)
        if (!applicantId) {
          return fail('绑定申请人', `客户申请人库中未找到「${clean}」`, 'pending_verification', false)
        }
        try {
          await recoverWrite(
            '绑定申请人',
            async () => {
              const addAppRes = await postForm('PatentAction.ashx', {
                Call: 'AddApplicant',
                applicantid: applicantId,
                applyid: applyId,
                log_pagename: 'Selectapplicant.aspx',
              })
              assertWriteOk(addAppRes, 'AddApplicant')
              return true
            },
            async () => {
              const rows = asArr((await postForm('PatentAction.ashx', getCaseApplicantParams(applyId), true)).TableRows)
              return rows.some(a => asText(a.applicant_name_cn) === clean) ? true : undefined
            }
          )
        } catch (err) {
          return fail('绑定申请人', err instanceof Error ? err.message : 'AddApplicant 失败', 'pending_verification', false)
        }
      }
      steps.push({ name: '绑定申请人', ok: true, detail: payload.applicantNames.join('；') })
    }

    // 6. Inventors intentionally NOT filled per user requirement
    steps.push({ name: '跳过发明人', ok: true, detail: '云南电网立案规则：不填写发明人信息' })

    // 7. Subcase create & save
    const existingSubcases = asArr((await postForm('PatentAction.ashx', getCaseListParams(applyId), true)).TableRows)
    const matchedSub = existingSubcases.find(s => normText(asText(s.case_name)) === normText(patentTitle)) ?? existingSubcases[0]
    if (matchedSub) {
      applyCaseId = asText(matchedSub.apply_case_id)
      caseVolume = asText(matchedSub.case_volume)
      steps.push({ name: '复用已有子案', ok: true, detail: caseVolume || applyCaseId })
    } else {
      const initCaseRes = await postForm('PatentAction.ashx', {
        Call: 'InitNewApplyCase',
        apply_id: applyId,
        log_pagename: 'UncoilPatent.aspx',
      })
      const initCaseCi = asRec(initCaseRes.ClientInfo)
      if (initCaseCi.Status === false) {
        return fail('初始化子案', asText(initCaseCi.Message) || 'InitNewApplyCase 失败', 'pending_verification', false)
      }
      applyCaseId = asText(initCaseRes.NEWGUID)
      const caseId = asText(initCaseRes.GUIDTWO)
      if (!applyCaseId || !caseId) {
        return fail('初始化子案', 'InitNewApplyCase 未返回子案 ID', 'pending_verification', false)
      }

      await postForm('PatentAction.ashx', {
        Call: 'SaveAgent',
        objid: applyCaseId,
        AgentList: '',
        log_pagename: 'UncoilPatent.aspx',
      })

      let chargeDeptId = asText(initCaseRes.dept_id)
      if (undertakerId) {
        await postForm('PatentAction.ashx', {
          Call: 'SaveUndertaker',
          objid: applyCaseId,
          Undertaker: undertakerId,
          log_pagename: 'UncoilPatent.aspx',
        })
        const deptRes = await postForm('PatentAction.ashx', {
          Call: 'GetUserDeptInfo',
          user_id: undertakerId,
          log_pagename: 'UncoilPatent.aspx',
        }, true)
        const resolvedDept = asText(deptRes.dept_id || asRec(deptRes.DeptInfo).dept_id || asArr(deptRes.UserDeptInfo)[0]?.dept_id)
        if (resolvedDept) chargeDeptId = resolvedDept
      }

      const today = todayYmd()
      const isAllocate = targetProcName !== '不分配'
      const subXml =
        `<a_apply_case_list>` +
        `<apply_case_id>${xmlEsc(applyCaseId)}</apply_case_id>` +
        `<apply_id>${xmlEsc(applyId)}</apply_id>` +
        `<case_volume></case_volume>` +
        `<customer_volume></customer_volume>` +
        `<case_name>${xmlEsc(patentTitle)}</case_name>` +
        `<country_id>CN</country_id>` +
        `<from_country_id>CN</from_country_id>` +
        `<business_type_id>${xmlEsc(businessTypeId)}</business_type_id>` +
        `<apply_type_id>${xmlEsc(applyTypeId)}</apply_type_id>` +
        `<from_stage>AP</from_stage>` +
        `<flow_direction>II</flow_direction>` +
        `<filing_type>e</filing_type>` +
        `<charge_dept_id>${xmlEsc(chargeDeptId)}</charge_dept_id>` +
        `<charge_date>${today}</charge_date>` +
        `<ctrl_proc_id>${xmlEsc(ctrlProcId)}</ctrl_proc_id>` +
        `<int_due_date>${xmlEsc(payload.dueDate)}</int_due_date>` +
        `<cus_due_date>${xmlEsc(payload.dueDate)}</cus_due_date>` +
        `<legal_due_date>_date_null</legal_due_date>` +
        `<remark>${xmlEsc(payload.remark)}</remark>` +
        `<case_id>${xmlEsc(caseId)}</case_id>` +
        `<is_allocate>${isAllocate ? 'true' : 'false'}</is_allocate>` +
        `<is_first_apply>true</is_first_apply>` +
        `<is_fee_reduce>${payload.isFeeReduce ? 'true' : 'false'}</is_fee_reduce>` +
        `<fee_reduce_stage>${payload.isFeeReduce ? 'a' : ''}</fee_reduce_stage>` +
        `<is_essence_exam>${payload.isEssenceExam ? 'true' : 'false'}</is_essence_exam>` +
        `<is_ahead_pub>${payload.isAheadPub ? 'true' : 'false'}</is_ahead_pub>` +
        `</a_apply_case_list>`

      try {
        const verifiedVolume = await recoverWrite(
          '保存子案',
          async () => {
            const saveCaseRes = await postForm('PatentAction.ashx', {
              Call: 'SaveApplyCase',
              KeyColumn: 'apply_case_id',
              is_new: '1',
              agency_fee_rule: 'AX',
              third_fee_rule: '',
              technical_field_name: '',
              Hague_country: '',
              is_multiples_type: 'false',
              agency_fee_sum: '',
              agency_currency_id: '',
              case_id: caseId,
              is_copy_demand: '0',
              Element: subXml,
              log_pagename: 'UncoilPatent.aspx',
            })
            assertWriteOk(saveCaseRes, 'SaveApplyCase')
            return ''
          },
          async () => {
            const rows = asArr((await postForm('PatentAction.ashx', getCaseListParams(applyId), true)).TableRows)
            const hit = rows.find(s => asText(s.apply_case_id) === applyCaseId)
            return hit ? asText(hit.case_volume) : undefined
          }
        )
        if (verifiedVolume) caseVolume = verifiedVolume
      } catch (err) {
        return fail('保存子案', err instanceof Error ? err.message : 'SaveApplyCase 未返回成功', 'pending_verification', false)
      }

      await postForm('PatentAction.ashx', {
        Call: 'SaveRelation',
        apply_case_id: applyCaseId,
        relation_agent: caseId,
        log_pagename: 'UncoilPatent.aspx',
      })

      const readbackCases = asArr((await postForm('PatentAction.ashx', getCaseListParams(applyId), true)).TableRows)
      const createdSub = readbackCases.find(s => asText(s.apply_case_id) === applyCaseId) ?? readbackCases[0]
      if (createdSub) caseVolume = asText(createdSub.case_volume)
      steps.push({
        name: '创建并保存子案',
        ok: true,
        detail: `${caseVolume || applyCaseId} · 实审：${payload.isEssenceExam ? '是' : '否'} · 公布：${payload.isAheadPub ? '是' : '否'} · 费减：${payload.isFeeReduce ? '是' : '否'}`,
      })
    }

    // 8. Upload ALL files (technical disclosure + built-in search report), both as 「技术交底书」
    if (uploadFiles.length > 0 && jdsFileTypeId) {
      const existingFiles = asArr((await postForm('PatentAction.ashx', {
        Call: 'GetFileList',
        id: applyId,
        pageSize: '50',
        pageIndex: '1',
        _PK: 'file_id',
        colsel: ';file_name;file_type;file_desc;cn_name;upload_time;remark;contact_id;',
        log_pagename: 'ApplyPatent.aspx',
      }, true)).TableRows)
      const existingNameSet = new Set(existingFiles.map(f => asText(f.file_name).trim()))

      for (const uploadFile of uploadFiles) {
        if (existingNameSet.has(uploadFile.name.trim())) {
          steps.push({ name: '附件已存在', ok: true, detail: `${uploadFile.name}（技术交底书）` })
          continue
        }
        const cleanFileName = uploadFile.name.replaceAll('&amp;', '')
        const blob = base64ToBlob(uploadFile.base64, uploadFile.mimeType)
        const fileObj = new File([blob], uploadFile.name, { type: uploadFile.mimeType || 'application/octet-stream' })
        try {
          await recoverWrite(
            `上传附件 ${uploadFile.name}`,
            async () => {
              const fd = new FormData()
              fd.append('Files[]', fileObj)
              fd.append('Call', 'MUpload')
              fd.append('objid', applyId)
              fd.append(`file_type_${cleanFileName}`, jdsFileTypeId)
              fd.append(`post_date_${cleanFileName}`, '')
              fd.append(`receipt_date_${cleanFileName}`, '')
              fd.append(`priority_${cleanFileName}`, '')
              fd.append(`remark_${cleanFileName}`, '')
              fd.append(`secret_level_${cleanFileName}`, '')
              fd.append('case_type_id', caseTypeId)
              fd.append('log_model', 'APPLY')
              fd.append('log_pagename', 'ApplyPatent.aspx')
              fd.append('apply_name', patentTitle)
              fd.append('case_name', patentTitle)
              fd.append('case_volume', caseVolume)
              fd.append('case_volume_customer', '')
              fd.append('val_type', '')
              fd.append('flow_node_id', '')
              const controller = new AbortController()
              let timedOut = false
              const timer = setTimeout(() => {
                timedOut = true
                controller.abort()
              }, UPLOAD_TIMEOUT_MS)
              try {
                const upResp = await fetch('/AjaxServers/UploadFile.ashx?Call=MUpload', {
                  method: 'POST',
                  credentials: 'include',
                  body: fd,
                  signal: controller.signal,
                })
                const uploadText = await upResp.text()
                if (!upResp.ok || !/^\s*True(?:[|あ]|\s*$)/i.test(uploadText)) {
                  const msgMatch = /<Message>([^<]+)<\/Message>/i.exec(uploadText)
                  const serverMsg = msgMatch?.[1]?.trim() ?? ''
                  const err = new Error(serverMsg ? `UploadFile 返回异常：${serverMsg}` : `UploadFile 返回异常：${uploadText.slice(0, 120)}`)
                  if (upResp.status === 408 || upResp.status === 429 || upResp.status >= 500 || isBusyMsg(serverMsg || uploadText)) {
                    throw Object.assign(err, { busy: true })
                  }
                  throw err
                }
                return true
              } catch (err) {
                if (timedOut) throw Object.assign(new Error(`上传附件 ${uploadFile.name} 超时`), { busy: true })
                throw err
              } finally {
                clearTimeout(timer)
              }
            },
            async () => {
              const files = asArr((await postForm('PatentAction.ashx', {
                Call: 'GetFileList',
                id: applyId,
                pageSize: '50',
                pageIndex: '1',
                _PK: 'file_id',
                colsel: ';file_name;file_type;file_desc;cn_name;upload_time;remark;contact_id;',
                log_pagename: 'ApplyPatent.aspx',
              }, true)).TableRows)
              return files.some(f => asText(f.file_name).trim() === uploadFile.name.trim()) ? true : undefined
            }
          )
        } catch (err) {
          return fail(`上传附件 ${uploadFile.name}`, err instanceof Error ? err.message : 'UploadFile 上传失败', 'pending_verification', false)
        }
        existingNameSet.add(uploadFile.name.trim())
        steps.push({ name: '上传技术交底书', ok: true, detail: `${uploadFile.name}（技术交底书）` })
      }
    }

    // 9. Final save UpdatePatentInfo
    const finalXml =
      `<a_apply_info><apply_id>${xmlEsc(applyId)}</apply_id>` +
      `<apply_name>${xmlEsc(patentTitle)}</apply_name>` +
      `<customer_id>${xmlEsc(customerId)}</customer_id>` +
      `</a_apply_info>`
    try {
      await recoverWrite(
        '最终保存主提案',
        async () => {
          const finalRes = await postForm('PatentAction.ashx', {
            Call: 'UpdatePatentInfo',
            KeyColumn: 'apply_id',
            Element: finalXml,
            log_pagename: 'ApplyPatent.aspx',
          })
          assertWriteOk(finalRes, 'UpdatePatentInfo')
          return true
        },
        () => Promise.resolve(undefined)
      )
    } catch (err) {
      return fail('最终保存主提案', err instanceof Error ? err.message : 'UpdatePatentInfo 失败', 'pending_verification', false)
    }
    steps.push({ name: '最终保存主提案', ok: true, detail: caseVolume || applyId })

    return {
      businessKey: payload.businessKey,
      patentTitle,
      status: 'created',
      steps,
      finishedAt: finishedNow(),
      applyId,
      ...(applyCaseId ? { applyCaseId } : {}),
      ...(caseVolume ? { caseVolume } : {}),
      writeStarted: true,
      retryable: false,
      originState: 'present',
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return fail('执行立案', msg, writeStarted ? 'pending_verification' : 'failed', !writeStarted)
  }
}

/**
 * Injected into EASY tab MAIN world to read assignable personnel (undertakers/agents)
 * via Common.ashx?Call=GetUserInfo. Must stay completely self-contained.
 */
export async function runYunnanGridEasyListUndertakersPageWorld(): Promise<YunnanGridListUndertakersReply> {
  const asRec = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  const asArr = (v: unknown): Record<string, unknown>[] =>
    Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object')) : []
  const asText = (v: unknown): string =>
    typeof v === 'string' ? v.trim() : typeof v === 'number' || typeof v === 'boolean' ? String(v).trim() : ''

  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 15_000)
    let json: Record<string, unknown>
    try {
      const resp = await fetch('/AjaxServers/Common.ashx', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: new URLSearchParams({ Call: 'GetUserInfo', log_pagename: 'UncoilPatent.aspx' }).toString(),
        signal: controller.signal,
      })
      if (!resp.ok) return { ok: false, error: `EASY GetUserInfo HTTP ${resp.status}` }
      json = asRec(JSON.parse(await resp.text()))
    } finally {
      clearTimeout(timer)
    }

    const ci = asRec(json.ClientInfo)
    if (ci.IsLogin === false) {
      return { ok: false, error: 'EASY 登录态已失效，请重新登录。' }
    }

    const rawUsers = asArr(json.UserList || json.UserInfo || json.Result || json.users)
    const seen = new Set<string>()
    const users: YunnanGridUndertakerOption[] = []
    for (const u of rawUsers) {
      const id = asText(u.id || u.user_id || u.value)
      const name = asText(u.name || u.cn_name || u.Name || u.text)
      if (!name || seen.has(name)) continue
      seen.add(name)
      const deptId = asText(u.dept_id)
      const deptName = asText(u.dept_name || u.DeptName || u.department)
      users.push({
        id,
        name,
        ...(deptId ? { deptId } : {}),
        ...(deptName ? { deptName } : {}),
      })
    }
    return { ok: true, users }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '加载 EASY 人员列表失败。' }
  }
}

/**
 * Injected into EASY tab MAIN world to open an existing case inside AddBusinessTab
 * (matching EASY's own FileManager.OpenCase). Must stay completely self-contained.
 */
export async function runYunnanGridEasyOpenCaseTabPageWorld(
  params: { caseId?: string; caseVolume?: string; patentTitle: string; customerName?: string },
  duplicateSearchParams?: Record<string, string> | null
): Promise<{ ok: true } | { ok: false; error: string }> {
  const asRec = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  const asArr = (v: unknown): Record<string, unknown>[] =>
    Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object')) : []
  const asText = (v: unknown): string =>
    typeof v === 'string' ? v.trim() : typeof v === 'number' || typeof v === 'boolean' ? String(v).trim() : ''
  const normText = (s: string): string =>
    s.normalize('NFKC').toLowerCase().replace(/[\s\-_—·.,，。；;、：:()（）【】[\]「」『』《》"'“”‘’]+/g, '').trim()

  try {
    const topRec = (window.top ?? window) as unknown as Record<string, unknown>
    const curRec = window as unknown as Record<string, unknown>
    const win = typeof topRec.AddBusinessTab === 'function' ? topRec : curRec
    if (typeof win.AddBusinessTab !== 'function') {
      return { ok: false, error: '当前 EASY 页面不是主工作台框架，无法打开内部案件标签页。' }
    }

    let caseId = asText(params.caseId)
    let caseVolume = asText(params.caseVolume)
    let caseTypeId = ''
    let procId = ''

    if (!caseId || !caseTypeId) {
      const searchParams = duplicateSearchParams ?? {
        Call: 'GetSearchFiles',
        customer_name_vague: asText(params.customerName).includes('云南电网') ? '云南电网' : asText(params.customerName),
        case_name: asText(params.patentTitle),
        pageIndex: '1',
        pageSize: '50',
        log_pagename: 'FileSearch.aspx',
      }
      const resp = await fetch('/AjaxServers/CaseInfo.ashx', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: new URLSearchParams(searchParams).toString(),
      })
      if (resp.ok) {
        const json = asRec(await resp.json())
        const rows = asArr(json.TableRows)
        const targetNorm = normText(asText(params.patentTitle))
        const hit =
          (caseId ? rows.find(r => asText(r.case_id) === caseId) : undefined) ??
          rows.find(r => normText(asText(r.case_name || r.apply_name)) === targetNorm) ??
          rows[0]
        if (hit) {
          if (!caseId) caseId = asText(hit.case_id)
          if (!caseVolume) caseVolume = asText(hit.case_volume)
          caseTypeId = asText(hit.case_type_id)
          procId = asText(hit.proc_id)
        }
      }
    }

    if (!caseId) {
      return { ok: false, error: '未在 EASY 查询到该案件的 case_id，无法跳转。' }
    }

    if (!caseTypeId) {
      try {
        const basicResp = await fetch('/AjaxServers/CaseInfo.ashx', {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            'X-Requested-With': 'XMLHttpRequest',
          },
          body: new URLSearchParams({ Call: 'IPGetBasicData' }).toString(),
        })
        if (basicResp.ok) {
          const basic = asRec(await basicResp.json())
          const types = asArr(basic.CaseType || basic.caseType || basic.case_type)
          const patent = types.find(t => asText(t.text || t.name || t.case_type_name).includes('专利'))
          caseTypeId = asText(patent?.id || patent?.value || patent?.case_type_id)
        }
      } catch {
        // fallback below
      }
    }
    if (!caseTypeId) caseTypeId = '31D1A147-2931-43B5-94AE-B72B1525BA8A'

    const userModel = asRec(topRec._UserModel || curRec._UserModel)
    const roleCode = asText(userModel.RoleCode).toUpperCase()
    const isIcOrAdmin = roleCode.includes('IC') || roleCode.includes('ADMIN')
    const caseTypeUrlMap = asRec(topRec.CaseTypeURL || curRec.CaseTypeURL)
    const typeEntry = asRec(caseTypeUrlMap[caseTypeId])

    const displayLabel = caseVolume || asText(params.patentTitle).slice(0, 20) || caseId
    let tabId = ''
    let tabTitle = ''
    let url = ''
    if (isIcOrAdmin) {
      const icPage = asText(typeEntry.ICURL) || 'CaseInfo.aspx'
      tabId = `IC${caseId}`
      tabTitle = `案件-${displayLabel}`
      url = `Forms/Patent/${icPage}?Type=IC&objid=${encodeURIComponent(caseId)}&caseType_id=${encodeURIComponent(caseTypeId)}`
    } else {
      const ipPage = asText(typeEntry.IPURL) || 'IPPatent.aspx'
      tabId = `IP${procId || caseId}`
      tabTitle = `${asText(typeEntry.Default) || '专利'}-${displayLabel}`
      url = `Forms/Patent/${ipPage}?Type=IP&objid=${encodeURIComponent(caseId)}&proc_id=${encodeURIComponent(procId)}&caseType_id=${encodeURIComponent(caseTypeId)}`
    }

    ;(win.AddBusinessTab as (id: string, title: string, path: string) => void)(tabId, tabTitle, url)
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '打开 EASY 案件页失败。' }
  }
}

export function createYunnanGridProposalAutomationHandler(host: YunnanGridProposalHost) {
  const proposalWal = new YunnanGridProposalWal(host.journal)
  const submitFlowWal = new YunnanGridSubmitFlowWal(host.journal)

  const getFreshContext = async (): Promise<EasyConnectionContext> => {
    const ctx = host.getConnectionContext()
    if (ctx.sessionStatus === 'authenticated' && ctx.easyTabId != null && ctx.operatorId) return ctx
    if (host.warmEasySession) {
      await host.warmEasySession().catch(() => undefined)
      return host.getConnectionContext()
    }
    return ctx
  }

  return async function handleYunnanGridProposalAutomation(
    message: Record<string, unknown>,
    sender: chrome.runtime.MessageSender
  ): Promise<unknown> {
    if (!isAppSender(sender, host.extensionId)) {
      return { ok: false, error: '未授权的扩展页面请求。' }
    }
    if (message.channel !== YUNNAN_GRID_PROPOSAL_CHANNEL) {
      return { ok: false, error: '未知的云南电网立案通道。' }
    }

    if (message.action === 'listUndertakers') {
      const ctx = await getFreshContext()
      if (ctx.sessionStatus !== 'authenticated' || ctx.easyTabId == null) {
        return { ok: false, error: '未连接已登录的 EASY 账号，无法加载人员列表。' } satisfies YunnanGridListUndertakersReply
      }
      if (!host.allowsEasyOrigin(ctx.easyOrigin)) {
        return { ok: false, error: '当前 EASY 站点不在允许范围内。' } satisfies YunnanGridListUndertakersReply
      }
      try {
        const res = await host.executeScript({
          target: { tabId: ctx.easyTabId, frameIds: [0] },
          world: 'MAIN',
          func: runYunnanGridEasyListUndertakersPageWorld,
          args: [],
        })
        return (
          (res[0]?.result as YunnanGridListUndertakersReply | undefined) ?? {
            ok: false,
            error: 'EASY 页面未返回人员列表。',
          }
        )
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : '加载 EASY 人员列表失败。',
        } satisfies YunnanGridListUndertakersReply
      }
    }

    if (message.action === 'executeProposal') {
      if (!host.isWriteSwitchOpen()) {
        return { ok: false, error: '写开关已关闭，已拦截云南电网建案写入。' } satisfies YunnanGridExecuteProposalReply
      }
      if (!isValidPayload(message.payload)) {
        return { ok: false, error: '建案参数不完整，请核对案件名称与申请人。' } satisfies YunnanGridExecuteProposalReply
      }
      const rawFiles = Array.isArray(message.uploadFiles) ? message.uploadFiles : []
      const uploadFiles: GeelyUploadFilePayload[] = []
      for (const f of rawFiles) {
        if (!isValidUploadFile(f)) {
          return { ok: false, error: '上传附件格式无效。' } satisfies YunnanGridExecuteProposalReply
        }
        uploadFiles.push(f)
      }
      const ctx = await getFreshContext()
      if (ctx.sessionStatus !== 'authenticated' || ctx.easyTabId == null || !ctx.operatorId) {
        return { ok: false, error: '未连接已登录的 EASY 账号，无法建案。' } satisfies YunnanGridExecuteProposalReply
      }
      if (!host.allowsEasyOrigin(ctx.easyOrigin)) {
        return { ok: false, error: '当前 EASY 站点不在允许范围内。' } satisfies YunnanGridExecuteProposalReply
      }

      const payload = message.payload
      const resumeApplyId = typeof message.resumeApplyId === 'string' && GUID_RE.test(message.resumeApplyId.trim())
        ? message.resumeApplyId.trim()
        : undefined
      const expectedOrigin = ctx.easyOrigin
      const expectedOperator = ctx.operatorId.toLowerCase()
      const easyTabId = ctx.easyTabId
      const businessKey = payload.businessKey.trim()
      const scope = JSON.stringify(['yunnan-grid-proposal', expectedOrigin, expectedOperator, businessKey])
      const duplicateSearchParams = buildYunnanGridEasyDuplicateSearchParams(payload.patentTitle, payload.customerName)
      const uploadedFileNames = uploadFiles.map(f => f.name)

      const canDispatch = () => {
        const latest = host.getConnectionContext()
        return (
          host.isWriteSwitchOpen() &&
          latest.sessionStatus === 'authenticated' &&
          latest.easyOrigin === expectedOrigin &&
          latest.operatorId.toLowerCase() === expectedOperator &&
          latest.easyTabId === easyTabId
        )
      }

      try {
        const { receipt } = await proposalWal.run(
          scope,
          true,
          'execute-proposal',
          canDispatch,
          async (checkpoint, prevProgress) => {
            const effectiveApplyId = resumeApplyId || prevProgress?.applyId
            await checkpoint({
              phase: 'writing',
              writeStarted: true,
              ...(effectiveApplyId ? { applyId: effectiveApplyId } : {}),
              uploadedFileNames,
              lastStep: '执行立案',
            })
            const res = await host.executeScript({
              target: { tabId: easyTabId, frameIds: [0] },
              world: 'MAIN',
              func: runYunnanGridEasyCreateProposalPageWorld,
              args: [
                payload,
                uploadFiles,
                effectiveApplyId ? { applyId: effectiveApplyId } : null,
                duplicateSearchParams,
              ],
            })
            const rawReceipt = res[0]?.result as YunnanGridProposalReceipt | undefined
            if (!rawReceipt) {
              return {
                receipt: {
                  businessKey,
                  patentTitle: payload.patentTitle,
                  status: 'pending_verification',
                  steps: [{ name: '执行立案', ok: false, detail: 'EASY 页面未返回回执，请先核验。' }],
                  finishedAt: new Date().toISOString(),
                  error: 'EASY 页面未返回回执，请先核验。',
                  easyOrigin: expectedOrigin,
                  writeStarted: true,
                },
              }
            }
            const enriched: YunnanGridProposalReceipt = { ...rawReceipt, easyOrigin: expectedOrigin }
            await checkpoint({
              phase: enriched.status === 'created' || enriched.status === 'already_submitted' ? 'completed' : 'writing',
              writeStarted: Boolean(enriched.writeStarted ?? true),
              ...(enriched.applyId ? { applyId: enriched.applyId } : {}),
              ...(enriched.applyCaseId ? { applyCaseId: enriched.applyCaseId } : {}),
              ...(enriched.caseVolume ? { caseVolume: enriched.caseVolume } : {}),
              uploadedFileNames,
              lastStep: enriched.failedStep || enriched.steps.at(-1)?.name,
            })
            return { receipt: enriched }
          },
          {
            initial: { phase: 'init', writeStarted: false, uploadedFileNames },
            canResume: (v): v is YunnanGridProposalWalProgress =>
              isRecord(v) && (v.originState === 'removed' || v.writeStarted === false || Boolean(resumeApplyId)),
          }
        )
        return { ok: receipt.status === 'created' || receipt.status === 'already_submitted', receipt, ...(receipt.error ? { error: receipt.error } : {}) } satisfies YunnanGridExecuteProposalReply
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : '建案执行异常，请点击核验。',
        } satisfies YunnanGridExecuteProposalReply
      }
    }

    if (message.action === 'verifyProposal') {
      const ctx = await getFreshContext()
      if (ctx.sessionStatus !== 'authenticated' || ctx.easyTabId == null || !ctx.operatorId) {
        return { ok: false, error: '未连接已登录的 EASY 账号，无法核验。' } satisfies YunnanGridVerifyProposalReply
      }
      if (!host.allowsEasyOrigin(ctx.easyOrigin)) {
        return { ok: false, error: '当前 EASY 站点不在允许范围内。' } satisfies YunnanGridVerifyProposalReply
      }
      const businessKey = typeof message.businessKey === 'string' ? message.businessKey.trim() : ''
      const patentTitle = typeof message.patentTitle === 'string' ? message.patentTitle.trim() : ''
      const applyId = typeof message.applyId === 'string' ? message.applyId.trim() : ''
      const expectedOrigin = ctx.easyOrigin
      const expectedOperator = ctx.operatorId.toLowerCase()
      const scope = JSON.stringify(['yunnan-grid-proposal', expectedOrigin, expectedOperator, businessKey])

      if (!GUID_RE.test(applyId)) {
        return {
          ok: false,
          error: '暂无可核验的 apply_id，请先在 EASY 按案件名称搜索确认。',
        } satisfies YunnanGridVerifyProposalReply
      }

      const inspectRes = await host.executeScript({
        target: { tabId: ctx.easyTabId, frameIds: [0] },
        world: 'MAIN',
        func: runGeelyEasyInspectProposalPageWorld,
        args: [applyId],
      })
      const inspected = inspectRes[0]?.result as {
        ok?: boolean
        state?: {
          applyId: string
          proposalExists: boolean
          patentName: string
          contactNames: string[]
          inventorNames: string[]
          applicantNames: string[]
          subcase: { applyCaseId: string; caseVolume: string; customerVolume: string } | null
          fileNames: string[]
        }
        error?: string
      } | undefined

      if (!inspected?.ok || !inspected.state) {
        return { ok: false, error: inspected?.error || '核验 EASY 提案状态失败。' } satisfies YunnanGridVerifyProposalReply
      }

      const state = inspected.state
      const entry = await host.journal({ slot: 'workflow-write', scope, op: 'get' }).catch(() => null)
      const rev = entry && isRecord(entry) && typeof entry.revision === 'number' ? entry.revision : undefined

      if (!state.proposalExists) {
        if (rev != null) {
          await host.journal({
            slot: 'workflow-write',
            scope,
            op: 'put',
            expectedRevision: rev,
            payload: {
              step: 'execute-proposal',
              at: Date.now(),
              state: 'not-sent',
              progress: { phase: 'init', originState: 'removed', writeStarted: false },
            },
          }).catch(() => undefined)
        }
        const receipt: YunnanGridProposalReceipt = {
          businessKey,
          patentTitle,
          status: 'failed',
          steps: [{ name: '核验 EASY 原站', ok: true, detail: '原站提案已不存在，已释放锁允许重新建案。' }],
          finishedAt: new Date().toISOString(),
          easyOrigin: expectedOrigin,
          writeStarted: false,
          retryable: true,
          confirmedAbsent: true,
          originState: 'removed',
        }
        return { ok: true, receipt } satisfies YunnanGridVerifyProposalReply
      }

      const expectedFileNames = Array.isArray(message.expectedFileNames)
        ? message.expectedFileNames.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        : []
      const missingSteps: string[] = []
      if (!state.subcase) missingSteps.push('子案')
      const presentFiles = new Set(state.fileNames.map(n => n.trim()))
      for (const fn of expectedFileNames) {
        if (!presentFiles.has(fn.trim())) missingSteps.push(`附件：${fn}`)
      }
      const isComplete = missingSteps.length === 0
      const receipt: YunnanGridProposalReceipt = {
        businessKey,
        patentTitle: state.patentName || patentTitle,
        status: isComplete ? 'created' : 'pending_verification',
        steps: [
          {
            name: '核验 EASY 原站',
            ok: isComplete,
            detail: isComplete
              ? `完整（${state.subcase?.caseVolume || state.applyId}，附件 ${state.fileNames.length} 个）`
              : `缺少：${missingSteps.join('、')}`,
          },
        ],
        finishedAt: new Date().toISOString(),
        applyId: state.applyId,
        ...(state.subcase?.applyCaseId ? { applyCaseId: state.subcase.applyCaseId } : {}),
        ...(state.subcase?.caseVolume ? { caseVolume: state.subcase.caseVolume } : {}),
        easyOrigin: expectedOrigin,
        writeStarted: true,
        originState: isComplete ? 'present' : 'partial',
        ...(missingSteps.length ? { missingSteps } : {}),
        canResume: !isComplete,
        serverState: state,
      }
      if (isComplete && rev != null) {
        await host.journal({
          slot: 'workflow-write',
          scope,
          op: 'put',
          expectedRevision: rev,
          payload: {
            step: 'execute-proposal',
            at: Date.now(),
            state: 'completed',
            progress: {
              phase: 'completed',
              writeStarted: true,
              applyId: state.applyId,
              ...(state.subcase?.applyCaseId ? { applyCaseId: state.subcase.applyCaseId } : {}),
              ...(state.subcase?.caseVolume ? { caseVolume: state.subcase.caseVolume } : {}),
            },
          },
        }).catch(() => undefined)
      }
      return { ok: true, receipt } satisfies YunnanGridVerifyProposalReply
    }

    if (message.action === 'syncWalStates') {
      const ctx = await getFreshContext()
      if (ctx.sessionStatus !== 'authenticated' || !ctx.operatorId) {
        return { ok: false, error: '未连接已登录的 EASY 账号。' } satisfies YunnanGridSyncWalStatesReply
      }
      const expectedOrigin = ctx.easyOrigin
      const expectedOperator = ctx.operatorId.toLowerCase()
      const keys = Array.isArray(message.businessKeys)
        ? message.businessKeys.filter((k): k is string => typeof k === 'string' && k.trim().length > 0).slice(0, 200)
        : []
      const receipts: Record<string, YunnanGridProposalReceipt> = {}
      const createdList: Array<{ businessKey: string; applyId: string; wasCompleted: boolean; hadWal: boolean; rev?: number }> = []

      for (const businessKey of keys) {
        const scope = JSON.stringify(['yunnan-grid-proposal', expectedOrigin, expectedOperator, businessKey])
        const rec = await host.journal({ slot: 'workflow-write', scope, op: 'get' }).catch(() => null)
        if (!rec || !isRecord(rec) || !isRecord(rec.payload)) continue
        const p = rec.payload
        const progress = isRecord(p.progress) ? p.progress : {}
        const applyId = typeof progress.applyId === 'string' ? progress.applyId : ''
        const caseVolume = typeof progress.caseVolume === 'string' ? progress.caseVolume : ''
        const applyCaseId = typeof progress.applyCaseId === 'string' ? progress.applyCaseId : ''
        const state = typeof p.state === 'string' ? p.state : ''
        if (state === 'completed' || (state === 'pending' && applyId)) {
          receipts[businessKey] = {
            businessKey,
            patentTitle: '',
            status: state === 'completed' ? 'created' : 'pending_verification',
            steps: [],
            finishedAt: new Date(typeof p.at === 'number' ? p.at : Date.now()).toISOString(),
            easyOrigin: expectedOrigin,
            ...(applyId ? { applyId } : {}),
            ...(applyCaseId ? { applyCaseId } : {}),
            ...(caseVolume ? { caseVolume } : {}),
            writeStarted: Boolean(progress.writeStarted),
          }
          if (applyId && GUID_RE.test(applyId)) {
            const subScope = JSON.stringify(['yunnan-grid-proposal-submit', expectedOrigin, expectedOperator, applyId.toLowerCase()])
            const subRec = await host.journal({ slot: 'workflow-write', scope: subScope, op: 'get' }).catch(() => null)
            const subPayload = subRec && isRecord(subRec) && isRecord(subRec.payload) ? subRec.payload : null
            createdList.push({
              businessKey,
              applyId,
              wasCompleted: subPayload?.state === 'completed',
              hadWal: Boolean(subPayload),
              rev: subRec && isRecord(subRec) && typeof subRec.revision === 'number' ? subRec.revision : undefined,
            })
          }
        }
      }

      const flowMap: Record<string, { submitted: boolean; nodeLabel: string }> = {}
      if (createdList.length > 0 && ctx.easyTabId != null && host.allowsEasyOrigin(expectedOrigin)) {
        try {
          const checkRes = await host.executeScript({
            target: { tabId: ctx.easyTabId, frameIds: [0] },
            world: 'MAIN',
            func: runGeelyEasyCheckFlowStatesPageWorld,
            args: [createdList.map(x => x.applyId)],
          })
          if (isRecord(checkRes[0]?.result)) {
            Object.assign(flowMap, checkRes[0].result as Record<string, { submitted: boolean; nodeLabel: string }>)
          }
        } catch {
          // ignore flow check failure
        }
      }

      for (const entry of createdList) {
        const receipt = receipts[entry.businessKey]
        if (!receipt) continue
        const hit = flowMap[entry.applyId]
        const subScope = JSON.stringify(['yunnan-grid-proposal-submit', expectedOrigin, expectedOperator, entry.applyId.toLowerCase()])
        if (hit) {
          receipt.flowSubmitted = hit.submitted
          receipt.flowSubmitLabel = hit.nodeLabel
          if (hit.submitted && !entry.wasCompleted && entry.rev != null) {
            await host.journal({
              slot: 'workflow-write',
              scope: subScope,
              op: 'put',
              expectedRevision: entry.rev,
              payload: {
                step: 'submit-flow',
                at: Date.now(),
                state: 'completed',
                progress: { phase: 'completed', writeStarted: true, applyId: entry.applyId, businessKey: entry.businessKey },
              },
            }).catch(() => undefined)
          }
        } else if (entry.wasCompleted) {
          receipt.flowSubmitted = true
          receipt.flowSubmitLabel = receipt.flowSubmitLabel || '已提审'
        }
      }

      return { ok: true, easyOrigin: expectedOrigin, receipts } satisfies YunnanGridSyncWalStatesReply
    }

    if (message.action === 'submitProposalFlow') {
      if (!host.isWriteSwitchOpen()) {
        return { ok: false, error: '写开关已关闭，已拦截云南电网提案提审。', pendingVerification: false } satisfies GeelyProposalFlowSubmitReply
      }
      const ctx = await getFreshContext()
      if (ctx.sessionStatus !== 'authenticated' || ctx.easyTabId == null || !ctx.operatorId) {
        return { ok: false, error: '未连接已登录的 EASY 账号，无法提审。', pendingVerification: false } satisfies GeelyProposalFlowSubmitReply
      }
      if (!host.allowsEasyOrigin(ctx.easyOrigin)) {
        return { ok: false, error: '当前 EASY 站点不在允许范围内。', pendingVerification: false } satisfies GeelyProposalFlowSubmitReply
      }
      const applyId = typeof message.applyId === 'string' ? message.applyId.trim() : ''
      const businessKey = typeof message.businessKey === 'string' ? message.businessKey.trim() : ''
      if (!GUID_RE.test(applyId)) {
        return { ok: false, error: 'apply_id 无效，无法提审。', pendingVerification: false } satisfies GeelyProposalFlowSubmitReply
      }
      const rawOpts = isRecord(message.options) ? message.options : {}
      const options: GeelyProposalFlowSubmitOptions = {
        reviewerId: typeof rawOpts.reviewerId === 'string' ? rawOpts.reviewerId.trim() : '',
        reviewerName: typeof rawOpts.reviewerName === 'string' ? rawOpts.reviewerName.trim() : '',
        urgencyId: typeof rawOpts.urgencyId === 'string' ? rawOpts.urgencyId.trim() : '',
        remark: typeof rawOpts.remark === 'string' ? rawOpts.remark.trim() : '',
      }
      const expectedOrigin = ctx.easyOrigin
      const expectedOperator = ctx.operatorId.toLowerCase()
      const easyTabId = ctx.easyTabId
      const scope = JSON.stringify(['yunnan-grid-proposal-submit', expectedOrigin, expectedOperator, applyId.toLowerCase()])
      const canDispatch = () => {
        const latest = host.getConnectionContext()
        return (
          host.isWriteSwitchOpen() &&
          latest.sessionStatus === 'authenticated' &&
          latest.easyOrigin === expectedOrigin &&
          latest.operatorId.toLowerCase() === expectedOperator &&
          latest.easyTabId === easyTabId
        )
      }
      try {
        const { reply } = await submitFlowWal.run(
          scope,
          true,
          'submit-flow',
          canDispatch,
          async checkpoint => {
            await checkpoint({ phase: 'submitting', writeStarted: true, applyId, businessKey })
            const res = await host.executeScript({
              target: { tabId: easyTabId, frameIds: [0] },
              world: 'MAIN',
              func: runGeelyEasySubmitProposalFlowPageWorld,
              args: [applyId, options],
            })
            const raw = res[0]?.result as GeelyProposalFlowSubmitReply | undefined
            if (raw) {
              if (raw.ok && raw.submitted) {
                await checkpoint({ phase: 'completed', writeStarted: true, applyId, businessKey })
              }
              return { reply: raw }
            }
            return {
              reply: {
                ok: false,
                applyId,
                submitted: false,
                pendingVerification: true,
                error: 'EASY 页面未返回提审结果，请到 EASY 核对流程状态。',
              },
            }
          },
          {
            initial: { phase: 'init', writeStarted: false, applyId, businessKey },
            canResume: (v): v is { phase: 'init' | 'submitting' | 'completed'; writeStarted: boolean; applyId: string; businessKey: string } =>
              isRecord(v) && v.writeStarted === false,
          }
        )
        return reply
      } catch (err) {
        return {
          ok: false,
          applyId,
          submitted: false,
          pendingVerification: true,
          error: err instanceof Error ? err.message : '提审异常。',
        } satisfies GeelyProposalFlowSubmitReply
      }
    }

    if (message.action === 'openEasyProposal') {
      const ctx = await getFreshContext()
      if (ctx.sessionStatus !== 'authenticated' || ctx.easyTabId == null) {
        return { ok: false, error: '未连接已登录的 EASY 账号，无法打开 EASY 提案页。' } satisfies YunnanGridOpenEasyProposalReply
      }
      if (!host.allowsEasyOrigin(ctx.easyOrigin)) {
        return { ok: false, error: '当前 EASY 站点不在允许范围内。' } satisfies YunnanGridOpenEasyProposalReply
      }
      const applyId = typeof message.applyId === 'string' ? message.applyId.trim() : ''
      const title = typeof message.title === 'string' ? message.title.trim() : ''
      const caseTypeId = typeof message.caseTypeId === 'string' ? message.caseTypeId.trim() : ''
      const res = await host.executeScript({
        target: { tabId: ctx.easyTabId, frameIds: [0] },
        world: 'MAIN',
        func: runGeelyEasyOpenProposalTabPageWorld,
        args: [applyId, title, caseTypeId],
      })
      if (host.focusTab) await host.focusTab(ctx.easyTabId).catch(() => undefined)
      return (res[0]?.result as YunnanGridOpenEasyProposalReply | undefined) ?? { ok: true }
    }

    if (message.action === 'openEasyCase') {
      const ctx = await getFreshContext()
      if (ctx.sessionStatus !== 'authenticated' || ctx.easyTabId == null) {
        return { ok: false, error: '未连接已登录的 EASY 账号，无法打开 EASY 案件页。' } satisfies YunnanGridOpenEasyProposalReply
      }
      if (!host.allowsEasyOrigin(ctx.easyOrigin)) {
        return { ok: false, error: '当前 EASY 站点不在允许范围内。' } satisfies YunnanGridOpenEasyProposalReply
      }
      const caseId = typeof message.caseId === 'string' ? message.caseId.trim() : ''
      const caseVolume = typeof message.caseVolume === 'string' ? message.caseVolume.trim() : ''
      const patentTitle = typeof message.patentTitle === 'string' ? message.patentTitle.trim() : ''
      const customerName = typeof message.customerName === 'string' ? message.customerName.trim() : YUNNAN_GRID_DEFAULT_CUSTOMER_NAME
      const duplicateSearchParams = patentTitle
        ? buildYunnanGridEasyDuplicateSearchParams(patentTitle, customerName)
        : null
      const res = await host.executeScript({
        target: { tabId: ctx.easyTabId, frameIds: [0] },
        world: 'MAIN',
        func: runYunnanGridEasyOpenCaseTabPageWorld,
        args: [{ caseId, caseVolume, patentTitle, customerName }, duplicateSearchParams],
      })
      if (host.focusTab) await host.focusTab(ctx.easyTabId).catch(() => undefined)
      return (res[0]?.result as YunnanGridOpenEasyProposalReply | undefined) ?? { ok: true }
    }

    return { ok: false, error: `未知操作：${String(message.action)}` }
  }
}

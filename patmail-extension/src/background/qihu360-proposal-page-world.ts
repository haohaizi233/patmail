import {
  confirm360OaDelegation,
  download360OaAttachmentBase64,
  list360OaNewApplicationTasks,
  read360OaProposalDetail,
  read360OaWorkflowInfo,
} from '../api/qihu360-proposal-oa'
import { createQihu360Requester } from '../api/qihu360-ipms-transport'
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
  QIHU360_PROPOSAL_CHANNEL,
  type Qihu360ConfirmDelegateReply,
  type Qihu360ExecuteProposalReply,
  type Qihu360ListOaDelegationsReply,
  type Qihu360ListUndertakersReply,
  type Qihu360OaTaskScope,
  type Qihu360OpenEasyProposalReply,
  type Qihu360ProposalReceipt,
  type Qihu360ProposalSubmitPayload,
  type Qihu360ProposalWalProgress,
  type Qihu360SyncWalStatesReply,
  type Qihu360UndertakerOption,
  type Qihu360VerifyProposalReply,
} from '../shared/qihu360-proposal-channel'
import { PermitPool } from '../utils/permit-pool'
import { normalizeOaDelegation, QIHU360_DEFAULT_CUSTOMER_NAME } from '../workflow/qihu360-proposal'
import { WorkflowWal } from '../workflow/wal'
import {
  runGeelyEasyCheckFlowStatesPageWorld,
  runGeelyEasyInspectProposalPageWorld,
  runGeelyEasyOpenProposalTabPageWorld,
  runGeelyEasySubmitProposalFlowPageWorld,
} from './geely-proposal-page-world'

const APP_PATH = '/app.html'
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

class Qihu360ProposalWal extends WorkflowWal<{ receipt: Qihu360ProposalReceipt }, Qihu360ProposalWalProgress> {
  protected completed({ receipt }: { receipt: Qihu360ProposalReceipt }): boolean {
    return receipt.status === 'created' || receipt.status === 'already_submitted'
  }
  protected notSent({ receipt }: { receipt: Qihu360ProposalReceipt }): boolean {
    return receipt.status === 'failed' && receipt.writeStarted === false
  }
}

class Qihu360SubmitFlowWal extends WorkflowWal<
  { reply: GeelyProposalFlowSubmitReply },
  { phase: 'init' | 'submitting' | 'completed'; writeStarted: boolean; applyId: string; managerNo: string }
> {
  protected completed({ reply }: { reply: GeelyProposalFlowSubmitReply }): boolean {
    return reply.ok === true && reply.submitted === true
  }
  protected notSent({ reply }: { reply: GeelyProposalFlowSubmitReply }): boolean {
    return !reply.ok && reply.pendingVerification === false
  }
}

class Qihu360ConfirmDelegateWal extends WorkflowWal<
  { reply: Qihu360ConfirmDelegateReply },
  { phase: 'init' | 'confirming' | 'completed'; writeStarted: boolean; managerNo: string; caseVolume: string; easyHandler: string; attorneyName: string; nextNode?: string }
> {
  protected completed({ reply }: { reply: Qihu360ConfirmDelegateReply }): boolean {
    return reply.ok === true && reply.confirmed === true
  }
  protected notSent({ reply }: { reply: Qihu360ConfirmDelegateReply }): boolean {
    return !reply.ok && reply.pendingVerification !== true
  }
}

export interface Qihu360ProposalHost {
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
  /** Optional dependency injection overrides for unit tests. */
  listOaTasks?: typeof list360OaNewApplicationTasks
  readOaDetail?: typeof read360OaProposalDetail
  readOaWorkflowInfo?: typeof read360OaWorkflowInfo
  downloadAttachment?: typeof download360OaAttachmentBase64
  confirmOaDelegation?: typeof confirm360OaDelegation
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

export interface Qihu360EasyCreateResume {
  applyId?: string
  applyCaseId?: string
  caseVolume?: string
  disclosureFileName?: string
}

/** Build outside the injected page world so every duplicate check uses registered EASY fields. */
export function buildQihu360EasyDuplicateSearchParams(
  managerNo: string,
  customerName = QIHU360_DEFAULT_CUSTOMER_NAME
): Record<string, string> {
  const cleanKey = (customerName || QIHU360_DEFAULT_CUSTOMER_NAME).trim()
  const customerFilter = cleanKey.startsWith('360') ? '360' : cleanKey
  const built = buildGetSearchFilesFromFields(
    {
      customer_name_vague: customerFilter,
      case_volume_customer: managerNo.trim(),
    },
    { pageIndex: 1, pageSize: 50 }
  )
  if (!built.ok) throw new Error(built.error.message)
  return Object.fromEntries(built.data.entries())
}

/**
 * Injected into EASY tab MAIN world to create a 360 proposal, bind contact/applicants/inventors,
 * create and save subcase, upload technical disclosure, and perform final UpdatePatentInfo.
 * Aligned with 2026-12-21 EASY `.66` HAR. Must stay completely self-contained.
 */
export async function runQihu360EasyCreateProposalPageWorld(
  payload: Qihu360ProposalSubmitPayload,
  uploadFile: GeelyUploadFilePayload | null,
  resumeState?: Qihu360EasyCreateResume | null,
  duplicateSearchParams?: Record<string, string> | null
): Promise<Qihu360ProposalReceipt> {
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
  const getCaseInventorParams = (id: string): Record<string, string> => ({
    Call: 'GetCaseInventor',
    apply_id: id,
    id,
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
  const buildElementXml = (
    table: string,
    keyCol: string,
    keyVal: string,
    fields: Record<string, string>
  ): string => {
    let inner = `&lt;${keyCol}&gt;${xmlEsc(keyVal)}&lt;/${keyCol}&gt;`
    for (const [k, v] of Object.entries(fields)) {
      inner += `&lt;${k}&gt;${xmlEsc(v)}&lt;/${k}&gt;`
    }
    return `&lt;${table}&gt;${inner}&lt;/${table}&gt;`
  }
  const normText = (s: string): string => s.trim().replace(/\s+/g, '').toLowerCase()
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
          : err instanceof Error
            ? err
            : new Error(String(err))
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

  const assertReadOk = (res: Record<string, unknown>, label: string): Record<string, unknown> => {
    const ci = asRec(res.ClientInfo)
    if (ci.Status === false) {
      const msg = asText(ci.Message) || `${label} 查询失败`
      const err = new Error(msg)
      if (isBusyMsg(msg)) throw Object.assign(err, { busy: true })
      throw err
    }
    return res
  }

  const assertWriteOk = (res: Record<string, unknown>, label: string): void => {
    const ci = asRec(res.ClientInfo)
    if (ci.Status === false || ci.Result === false) {
      const msg = asText(ci.Message) || `${label} 未返回成功`
      const err = new Error(msg)
      if (isBusyMsg(msg)) throw Object.assign(err, { busy: true })
      throw err
    }
  }

  const runBusyRetry = async (label: string, fn: () => Promise<Record<string, unknown>>): Promise<void> => {
    let lastErr: unknown = null
    for (let attempt = 0; attempt <= BUSY_RETRY_DELAYS_MS.length; attempt += 1) {
      try {
        const res = await fn()
        assertWriteOk(res, label)
        return
      } catch (err) {
        lastErr = err
        if (isNonRetryableErr(err) && !isBusyErr(err)) throw err
        if (isBusyErr(err) && attempt < BUSY_RETRY_DELAYS_MS.length) {
          await waitMs(BUSY_RETRY_DELAYS_MS[attempt])
          continue
        }
        throw err
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(`${label} 失败`)
  }

  const verifyMainProposal = async (id: string): Promise<boolean> => {
    const checkRes = await postForm('PatentAction.ashx', {
      Call: 'GetPatentData',
      TableList: 'a_apply_info;',
      KeyColumn: 'apply_id',
      Element: buildElementXml('a_apply_info', 'apply_id', id, {
        apply_name: '',
        customer_id: '',
      }),
      log_pagename: 'ApplyPatent.aspx',
    }, true)
    const rows = asArr(checkRes.a_apply_info)
    return rows.some(r => asText(r.apply_id) === id)
  }

  const recoverWrite = async <T>(
    label: string,
    writeFn: () => Promise<T>,
    verifyFn: () => Promise<T | undefined>
  ): Promise<T> => {
    let lastErr: unknown = null
    for (let attempt = 0; attempt <= BUSY_RETRY_DELAYS_MS.length; attempt += 1) {
      try {
        return await writeFn()
      } catch (err) {
        if (isNonRetryableErr(err)) throw err
        lastErr = err
        if (!isBusyErr(err)) break
        try {
          const verifiedBeforeRetry = await verifyFn()
          if (verifiedBeforeRetry !== undefined) {
            steps.push({ name: `${label}回查`, ok: true, detail: '已确认原写入成功，自动继续' })
            return verifiedBeforeRetry
          }
        } catch {
          // keep retrying within budget
        }
        if (attempt >= BUSY_RETRY_DELAYS_MS.length) break
        await waitMs(BUSY_RETRY_DELAYS_MS[attempt])
      }
    }
    for (const delay of [0, ...VERIFY_RETRY_DELAYS_MS]) {
      if (delay > 0) await waitMs(delay)
      try {
        const verified = await verifyFn()
        if (verified !== undefined) {
          steps.push({ name: `${label}回查`, ok: true, detail: '已确认原写入成功，自动继续' })
          return verified
        }
      } catch {
        // continue polling verifyFn
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(`${label} 失败`)
  }

  const fail = (
    stepName: string,
    error: string,
    status: 'failed' | 'pending_verification',
    retryable: boolean
  ): Qihu360ProposalReceipt => {
    steps.push({ name: stepName, ok: false, detail: error })
    return {
      managerNo: payload.managerNo,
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
      canResume: writeStarted && Boolean(applyId),
    }
  }

  const base64ToBlob = (b64: string, mime: string): Blob => {
    const binary = atob(b64)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
    return new Blob([bytes], { type: mime || 'application/octet-stream' })
  }

  const findFileTypeId = (raw: unknown, targetName: string): string => {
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

  try {
    const managerNo = payload.managerNo.trim()
    const patentTitle = payload.patentTitle.trim()
    const customerKey = (payload.customerName || '360-奇虎').trim()
    if (!managerNo || !patentTitle) {
      return fail('参数校验', '缺少客户文号或专利名称', 'failed', true)
    }

    // 1. Dynamic dictionary lookup (+ pre-create duplicate check when not resuming)
    if (!applyId) {
      const searchParams = duplicateSearchParams ?? {
        Call: 'GetSearchFiles',
        customer_name_vague: customerKey.startsWith('360') ? '360' : customerKey,
        case_volume_customer: managerNo,
        pageIndex: '1',
        pageSize: '50',
        log_pagename: 'FileSearch.aspx',
      }
      const dupRes = await postForm('CaseInfo.ashx', searchParams, true)
      const dupCi = asRec(dupRes.ClientInfo)
      if (dupCi.Status === false) {
        return fail('建案前客户文号查重', asText(dupCi.Message) || 'EASY 查重接口繁忙，已拦截写入。', 'failed', true)
      }
      const dupRows = asArr(dupRes.TableRows)
      const managerNoUpper = managerNo.toUpperCase()
      const exactMatches = dupRows.filter(
        r => asText(r.case_volume_customer || r.customer_volume).toUpperCase() === managerNoUpper
      )
      if (exactMatches.length > 0) {
        const hitVolume = asText(exactMatches[0]?.case_volume)
        steps.push({ name: '建案前客户文号查重', ok: true, detail: `库中已存在 ${exactMatches.length} 条精确匹配记录${hitVolume ? `（${hitVolume}）` : ''}，跳过新建。` })
        return {
          managerNo,
          status: 'already_submitted',
          steps,
          finishedAt: finishedNow(),
          ...(hitVolume ? { caseVolume: hitVolume } : {}),
          writeStarted: false,
          retryable: false,
        }
      }
      const draftRes = await postForm('Common.ashx', {
        Call: 'GetProcessByTypeAP',
        pageIndex: '1',
        pageSize: '50',
      }, true).catch((): Record<string, unknown> => ({}))
      const targetNorm = normText(patentTitle)
      const draftHit = asArr(draftRes.TableRows).find(
        r => targetNorm && normText(asText(r.apply_name || r.case_name)) === targetNorm
      )
      const draftApplyId = asText(draftHit?.obj_id || draftHit?.objid || draftHit?.apply_id)
      if (draftApplyId) {
        return {
          managerNo,
          status: 'pending_verification',
          steps: [{ name: '建案前草稿箱查重', ok: false, detail: `草稿箱已存在同名提案（${draftApplyId}），已拦截重复新建，请点击「核验」确认状态。` }],
          finishedAt: finishedNow(),
          error: '草稿箱已存在同名提案，已拦截重复新建，请点击「核验」确认状态。',
          applyId: draftApplyId,
          writeStarted: true,
          retryable: false,
          failedStep: '建案前草稿箱查重',
          canResume: true,
        }
      }
      steps.push({ name: '建案前客户文号查重', ok: true, detail: '未发现重复文号' })
    }

    // Phase 1: GUID, basic case types, user list
    const [guidRes, caseTypeRes, userRes] = await Promise.all([
      applyId ? Promise.resolve({} as Record<string, unknown>) : postForm('PatentAction.ashx', { Call: 'GetGUID', log_pagename: 'ApplyPatent.aspx' }, true),
      postForm('CaseInfo.ashx', { Call: 'IPGetBasicData', log_pagename: 'ApplyPatent.aspx' }, true),
      postForm('Common.ashx', { Call: 'GetUserInfo', log_pagename: 'UncoilPatent.aspx' }, true),
    ])

    if (!applyId) {
      applyId = asText(guidRes.NEWGUID || guidRes.Result || guidRes.guid)
      if (!applyId) return fail('生成提案GUID', 'GetGUID 未返回有效的 apply_id', 'failed', true)
    }

    const caseTypes = asArr(caseTypeRes.CaseType ?? caseTypeRes.caseType ?? caseTypeRes.case_type)
    const patentCaseType =
      caseTypes.find(c => asText(c.case_type_code ?? c.code) === 'P') ??
      caseTypes.find(c => asText(c.case_type ?? c.text_zh_cn ?? c.name) === '专利') ??
      caseTypes.find(c => asText(c.case_type ?? c.text_zh_cn ?? c.name ?? c.case_type_name).includes('专利'))
    const caseTypeId = asText(patentCaseType?.case_type_id || patentCaseType?.id || patentCaseType?.value) || '31D1A147-2931-43B5-94AE-B72B1525BA8A'

    // Phase 2: case-type-scoped customer, init dict, business types, file types
    const [custRes, initRes, bizRes, ftRes] = await Promise.all([
      postForm('PatentAction.ashx', { Call: 'LoadCustomer', Key: customerKey, en_name: '1', case_type_id: caseTypeId, log_pagename: 'ApplyPatent.aspx' }, true),
      postForm('PatentAction.ashx', { Call: 'Initalization', case_type_id: caseTypeId, log_pagename: 'UncoilPatent.aspx' }, true),
      postForm('Common.ashx', { Call: 'LoadBusinessType', Key: '', Case_type: caseTypeId, log_pagename: 'UncoilPatent.aspx' }, true),
      uploadFile
        ? postForm('Common.ashx', { Call: 'LoadFileTypeByCaseType', official: '1', case_type: caseTypeId, file_type: '', log_pagename: 'ApplyPatent.aspx' }, true)
        : Promise.resolve({} as Record<string, unknown>),
    ])

    const customers = asArr(custRes.customer)
    const customer = customers.find(c => asText(c.name ?? c.cn_name) === customerKey) ?? customers[0]
    const customerId = asText(customer?.id)
    if (!customerId) return fail('加载客户字典', `未在 EASY 找到客户「${customerKey}」`, 'failed', true)

    const ctrlProcs = [...asArr(initRes.CtrlProc), ...asArr(caseTypeRes.CtrlProc)].filter(
      p => !p.case_type_id || asText(p.case_type_id) === caseTypeId
    )
    const targetProcName = asText(payload.procName) || '新申请'
    const matchedProc =
      ctrlProcs.find(p => asText(p.ctrl_proc ?? p.text_zh_cn ?? p.text ?? p.name) === targetProcName) ??
      ctrlProcs.find(p => asText(p.ctrl_proc ?? p.text_zh_cn ?? p.text ?? p.name).includes(targetProcName))
    const ctrlProcId = asText(matchedProc?.ctrl_proc_id || matchedProc?.value || matchedProc?.id)
    if (!ctrlProcId) {
      return fail('加载处理事项字典', `未在 EASY 处理事项字典中找到「${targetProcName}」`, 'failed', true)
    }

    const applyTypes = [...asArr(caseTypeRes.ApplyType), ...asArr(initRes.ApplyType)].filter(
      a => !a.case_type_id || asText(a.case_type_id) === caseTypeId
    )
    let applyTypeId = payload.applyTypeId.trim()
    if (!applyTypeId) {
      const hitType =
        applyTypes.find(t => asText(t.apply_type ?? t.text_zh_cn ?? t.text ?? t.name ?? t.apply_type_name) === payload.patentType) ??
        applyTypes.find(t => asText(t.apply_type ?? t.text_zh_cn ?? t.text ?? t.name ?? t.apply_type_name).includes(payload.patentType))
      applyTypeId = asText(hitType?.apply_type_id || hitType?.value || hitType?.id)
    }
    if (!applyTypeId) return fail('加载申请类型字典', `未匹配到申请类型「${payload.patentType}」`, 'failed', true)

    const bizTypes = asArr(bizRes.businesstype ?? bizRes.BusinessType ?? bizRes.business_type ?? bizRes.Result)
    const normalBiz =
      bizTypes.find(b => asText(b.code) === 'CP' || asText(b.text_zh_cn ?? b.text ?? b.name) === '普通新申请') ??
      bizTypes.find(b => asText(b.text_zh_cn ?? b.text ?? b.name).includes('普通新申请')) ??
      bizTypes[0]
    const businessTypeId = asText(normalBiz?.value || normalBiz?.id) || '05E75F37-60F5-44E1-8B57-456AC8B4CFF7'

    const users = asArr(userRes.UserList || userRes.UserInfo || userRes.Result || userRes.users)
    const targetUndertaker = (asText(payload.undertakerName) || '许峰').replace(/[（(][^）)]*[）)]\s*$/, '').trim()
    const matchedUser = targetUndertaker
      ? users.find(u => asText(u.name || u.cn_name || u.Name || u.text) === targetUndertaker)
        ?? users.find(u => asText(u.name || u.cn_name || u.Name || u.text).includes(targetUndertaker))
      : undefined
    const undertakerId = asText(matchedUser?.id || matchedUser?.user_id || matchedUser?.value)
    const matchedUserDeptId = asText(matchedUser?.dept_id)
    if (targetUndertaker && !undertakerId) {
      return fail('加载处理人字典', `未在 EASY 人员列表中找到处理人「${targetUndertaker}」`, 'failed', true)
    }

    let jdsFileTypeId = ''
    if (uploadFile) {
      const types = asArr(ftRes.FileType ?? ftRes.Types ?? ftRes.TableRows)
      const jds =
        types.find(t => asText(t.name ?? t.default_name ?? t.text_zh_cn) === '技术交底书') ??
        types.find(t => asText(t.name ?? t.default_name ?? t.text_zh_cn).includes('技术交底书'))
      jdsFileTypeId =
        asText(jds?.id ?? jds?.value) ||
        findFileTypeId(ftRes.Result || ftRes.FileType || ftRes.nodes || ftRes, '技术交底书') ||
        'f0ba0138-610b-4c2b-9380-2b629fd3e8b4'
    }
    steps.push({ name: '读取动态字典与客户', ok: true, detail: `${customerKey} · ${payload.patentType} · 处理事项：${targetProcName} · 处理人：${targetUndertaker}` })

    // 2. Create/save proposal main table
    let proposalExists = false
    if (resumeState?.applyId) {
      try {
        proposalExists = await verifyMainProposal(applyId)
      } catch {
        proposalExists = false
      }
    }
    if (!proposalExists) {
      writeStarted = true
      const applyXml = buildElementXml('a_apply_info', 'apply_id', applyId, {
        case_type_id: caseTypeId,
        apply_name: patentTitle,
        customer_id: customerId,
        exist_technical_submission: 'true',
      })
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
          async () => ((await verifyMainProposal(applyId)) ? true : undefined)
        )
      } catch (err) {
        return fail('创建提案主表', err instanceof Error ? err.message : 'SaveApplyInfo 未返回成功', 'pending_verification', false)
      }
      steps.push({ name: '创建提案主表', ok: true, detail: applyId })
    } else {
      steps.push({ name: '复用已有提案主表', ok: true, detail: applyId })
    }

    // 3. Contact bind/create
    if (payload.contactName.trim()) {
      const cleanContactName = payload.contactName.trim()
      const boundContacts = asArr(assertReadOk(await postForm('PatentAction.ashx', getCaseContactParams(applyId), true), 'GetCaseContact').TableRows)
      const alreadyBound = boundContacts.some(c => asText(c.contact_name) === cleanContactName)
      if (!alreadyBound) {
        const searchContact = async (): Promise<string | undefined> => {
          const searchContactRes = assertReadOk(await postForm('PatentAction.ashx', {
            Call: 'SearchContact',
            cust_id: customerId,
            SearchKey: cleanContactName,
            PageIndex: '1',
            PageSize: '50',
            log_pagename: 'ApplyPatent.aspx',
          }, true), 'SearchContact')
          const hit = asArr(searchContactRes.TableRows).find(c => asText(c.contact_name) === cleanContactName)
          return asText(hit?.contact_id) || undefined
        }
        let contactId = await searchContact()
        if (!contactId) {
          let contactTypeId = 'IPR经办人'
          try {
            const initContactRes = await postForm('Customer.ashx', { Call: 'ContactInit' }, true)
            const contactTypes = asArr(initContactRes.contacttype ?? initContactRes.ContactType)
            const matchedType =
              contactTypes.find(t => asText(t.text_zh_cn ?? t.name) === 'IPR经办人') ??
              contactTypes.find(t => asText(t.text_zh_cn ?? t.name).includes('IPR经办人'))
            contactTypeId = asText(matchedType?.value ?? matchedType?.id) || contactTypeId
          } catch {
            // fallback to label string
          }
          try {
            contactId = await recoverWrite(
              '创建联系人',
              async () => {
                const createContactRes = await postForm('Customer.ashx', {
                  Call: 'SaveContactInfo',
                  customer_id: customerId,
                  contact_id: '',
                  contact_name: cleanContactName,
                  contact_type: contactTypeId,
                  mobile: payload.contactPhone.trim() || '/',
                  email: payload.contactEmail.trim() || '/',
                  contact_address_cn: '/',
                  is_enabled: '1',
                  is_filecontact: '0',
                  is_feecontact: '0',
                  log_pagename: 'Contact.aspx',
                })
                assertWriteOk(createContactRes, 'SaveContactInfo')
                const directId = asText(
                  asArr(createContactRes.ContactInfo)[0]?.contact_id ||
                  createContactRes.contact_id ||
                  createContactRes.NEWGUID
                )
                if (directId) return directId
                const lookedUp = await searchContact()
                if (lookedUp) return lookedUp
                throw new Error(`SaveContactInfo 未返回联系人「${cleanContactName}」ID`)
              },
              searchContact
            )
          } catch (err) {
            return fail('创建联系人', err instanceof Error ? err.message : 'SaveContactInfo 失败', 'pending_verification', false)
          }
        }
        if (!contactId) {
          return fail('创建/绑定联系人', `未能获取联系人「${cleanContactName}」的 ID，请回查后继续`, 'pending_verification', false)
        }
        const idToBind = contactId
        try {
          await recoverWrite(
            '绑定联系人',
            async () => {
              const addRes = await postForm('PatentAction.ashx', {
                Call: 'AddContact',
                contactid: idToBind,
                applyid: applyId,
                log_pagename: 'ApplyPatent.aspx',
              })
              assertWriteOk(addRes, 'AddContact')
              return true
            },
            async () => {
              const rows = asArr(assertReadOk(await postForm('PatentAction.ashx', getCaseContactParams(applyId), true), 'GetCaseContact').TableRows)
              return rows.some(c => asText(c.contact_name) === cleanContactName) ? true : undefined
            }
          )
        } catch (err) {
          return fail('绑定联系人', err instanceof Error ? err.message : 'AddContact 失败', 'pending_verification', false)
        }
        steps.push({ name: '绑定联系人', ok: true, detail: cleanContactName })
      } else {
        steps.push({ name: '联系人已存在', ok: true, detail: cleanContactName })
      }
    }

    // 4. Applicant(s) bind
    if (payload.applicantNames.length > 0) {
      const boundApps = asArr(assertReadOk(await postForm('PatentAction.ashx', getCaseApplicantParams(applyId), true), 'GetCaseApplicant').TableRows)
      for (const appName of payload.applicantNames) {
        const clean = appName.trim()
        if (!clean) continue
        if (boundApps.some(a => asText(a.applicant_name_cn) === clean)) continue
        const selRes = assertReadOk(await postForm('PatentAction.ashx', {
          Call: 'Selectapplicant',
          cust_id: customerId,
          case_type_id: caseTypeId,
          PageSize: '50',
          PageIndex: '1',
          SearchKey: clean,
          log_pagename: 'Selectapplicant.aspx',
        }, true), 'Selectapplicant')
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
              const rows = asArr(assertReadOk(await postForm('PatentAction.ashx', getCaseApplicantParams(applyId), true), 'GetCaseApplicant').TableRows)
              return rows.some(a => asText(a.applicant_name_cn) === clean) ? true : undefined
            }
          )
        } catch (err) {
          return fail('绑定申请人', err instanceof Error ? err.message : 'AddApplicant 失败', 'pending_verification', false)
        }
      }
      steps.push({ name: '绑定申请人', ok: true, detail: payload.applicantNames.join('；') })
    }

    // 5. Inventor(s) bind/create
    if (payload.inventorNames.length > 0) {
      const boundInvs = asArr(assertReadOk(await postForm('PatentAction.ashx', getCaseInventorParams(applyId), true), 'GetCaseInventor').TableRows)
      for (const invName of payload.inventorNames) {
        const clean = invName.trim()
        if (!clean) continue
        if (boundInvs.some(i => asText(i.inventor_name_cn) === clean)) continue
        const searchInventor = async (): Promise<string | undefined> => {
          const searchInvRes = assertReadOk(await postForm('PatentAction.ashx', {
            Call: 'SearchInevntor',
            cust_id: customerId,
            SearchKey: clean,
            PageIndex: '1',
            PageSize: '50',
            log_pagename: 'SelectInventors.aspx',
          }, true), 'SearchInevntor')
          const hitInv = asArr(searchInvRes.TableRows).find(i => asText(i.inventor_name_cn) === clean)
          return asText(hitInv?.inventor_id) || undefined
        }
        let invId = await searchInventor()
        if (!invId) {
          try {
            invId = await recoverWrite(
              '创建发明人',
              async () => {
                const saveInvRes = await postForm('Customer.ashx', {
                  Call: 'SaveInventorInfo',
                  customer_id: customerId,
                  inventor_id: '',
                  inventor_name_cn: clean,
                  inventor_name_en: '',
                  contact_address_cn: '',
                  contact_address_en: '',
                  country_id: 'CN',
                  country_district: 'CN',
                  id_number: '',
                  id_type: '',
                  tel: '',
                  mobile: '',
                  email: '',
                  qq: '',
                  inventor_employer: '',
                  remark: '',
                  code: '',
                  postcode: '',
                  is_techContact: '0',
                  log_pagename: 'Inventor.aspx',
                })
                const directId = asText(asArr(saveInvRes.InventorInfo)[0]?.inventor_id || saveInvRes.inventor_id || saveInvRes.NEWGUID)
                if (directId) return directId
                const lookedUp = await searchInventor()
                if (lookedUp) return lookedUp
                throw new Error(`SaveInventorInfo 未返回发明人「${clean}」ID`)
              },
              searchInventor
            )
          } catch (err) {
            return fail('创建/绑定发明人', err instanceof Error ? err.message : `创建发明人「${clean}」失败`, 'pending_verification', false)
          }
        }
        if (!invId) {
          return fail('创建/绑定发明人', `未能获取发明人「${clean}」的 ID，请回查后继续`, 'pending_verification', false)
        }
        const boundInvId = invId
        try {
          await recoverWrite(
            '绑定发明人',
            async () => {
              const addInvRes = await postForm('PatentAction.ashx', {
                Call: 'AddInventor',
                inventor_id: boundInvId,
                apply_id: applyId,
                log_pagename: 'SelectInventors.aspx',
              })
              assertWriteOk(addInvRes, 'AddInventor')
              return true
            },
            async () => {
              const rows = asArr(assertReadOk(await postForm('PatentAction.ashx', getCaseInventorParams(applyId), true), 'GetCaseInventor').TableRows)
              return rows.some(i => asText(i.inventor_name_cn) === clean) ? true : undefined
            }
          )
        } catch (err) {
          return fail('绑定发明人', err instanceof Error ? err.message : `绑定发明人「${clean}」失败`, 'pending_verification', false)
        }
      }
      steps.push({ name: '绑定发明人', ok: true, detail: payload.inventorNames.join('；') })
    }

    // 6. Subcase create & save
    const existingSubcases = asArr(assertReadOk(await postForm('PatentAction.ashx', getCaseListParams(applyId), true), 'GetCaseList').TableRows)
    const matchedSub = existingSubcases.find(s => asText(s.customer_volume) === managerNo) ?? existingSubcases[0]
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

      try {
        await runBusyRetry('SaveAgent', () =>
          postForm('PatentAction.ashx', {
            Call: 'SaveAgent',
            objid: applyCaseId,
            AgentList: '',
            log_pagename: 'UncoilPatent.aspx',
          })
        )
      } catch (err) {
        return fail('保存代理人', err instanceof Error ? err.message : 'SaveAgent 失败', 'pending_verification', false)
      }

      let chargeDeptId = asText(initCaseRes.dept_id)
      if (undertakerId) {
        try {
          await runBusyRetry('SaveUndertaker', () =>
            postForm('PatentAction.ashx', {
              Call: 'SaveUndertaker',
              objid: applyCaseId,
              Undertaker: undertakerId,
              log_pagename: 'UncoilPatent.aspx',
            })
          )
        } catch (err) {
          return fail('设置处理人', err instanceof Error ? err.message : 'SaveUndertaker 失败', 'pending_verification', false)
        }
        const deptRes = assertReadOk(await postForm('PatentAction.ashx', {
          Call: 'GetUserDeptInfo',
          user_id: undertakerId,
          log_pagename: 'UncoilPatent.aspx',
        }, true), 'GetUserDeptInfo')
        const resolvedDept = asText(
          deptRes.dept_id ||
          asRec(deptRes.DeptInfo).dept_id ||
          asArr(deptRes.UserDeptInfo)[0]?.dept_id ||
          matchedUserDeptId
        )
        if (resolvedDept) chargeDeptId = resolvedDept
      }
      if (!chargeDeptId) {
        return fail('获取承办部门', `未能获取处理人「${targetUndertaker || '默认'}」的承办部门`, 'pending_verification', false)
      }

      const flowDirection = payload.countryCode.toUpperCase() === 'CN' ? 'II' : 'OI'
      const today = todayYmd()
      const isCn = (payload.countryCode.toUpperCase() || 'CN') === 'CN'
      let isFeeReduce = false
      if (isCn) {
        const feeAppRes = assertReadOk(await postForm('PatentAction.ashx', {
          Call: 'GetApplyCaseApplicant',
          id: applyId,
          log_pagename: 'UncoilPatent.aspx',
        }, true), 'GetApplyCaseApplicant')
        const feeAppRows = asArr(feeAppRes.TableRows)
        isFeeReduce = feeAppRows.length > 0 && feeAppRows.every(row => {
          const rec = row.is_fee_reduce_record
          const recorded = rec === true || rec === 1 || rec === '1' || String(rec).toLowerCase() === 'true'
          if (!recorded) return false
          const start = asText(row.record_start_date_dd || row.record_start_date)
          const end = asText(row.record_end_date_dd || row.record_end_date)
          return Boolean(start && end && today >= start && today <= end)
        })
      }
      const subXml = buildElementXml('a_apply_case_list', 'apply_case_id', applyCaseId, {
        apply_id: applyId,
        case_volume: '',
        customer_volume: managerNo,
        case_name: patentTitle,
        country_id: payload.countryCode.toUpperCase() || 'CN',
        from_country_id: 'CN',
        business_type_id: businessTypeId,
        apply_type_id: applyTypeId,
        from_stage: 'AP',
        flow_direction: flowDirection,
        filing_type: 'e',
        charge_dept_id: chargeDeptId,
        charge_date: today,
        ctrl_proc_id: ctrlProcId,
        int_due_date: payload.dueDate,
        cus_due_date: payload.dueDate,
        legal_due_date: '_date_null',
        remark: payload.remark,
        case_id: caseId,
        is_allocate: 'true',
        is_first_apply: 'true',
        is_fee_reduce: isFeeReduce ? 'true' : 'false',
        fee_reduce_stage: isFeeReduce ? 'a' : '',
      })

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
              flow_user: '',
              mentor: '',
              fa_user_id: '',
              quality_user_id: '',
              annual_user_id: '',
              agency_dept_head_id: '',
              ids_admin_id: '',
              ep_admin_id: '',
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

      try {
        await runBusyRetry('SaveRelation', () =>
          postForm('PatentAction.ashx', {
            Call: 'SaveRelation',
            apply_case_id: applyCaseId,
            relation_agent: caseId,
            log_pagename: 'UncoilPatent.aspx',
          })
        )
      } catch (err) {
        return fail('保存子案关联', err instanceof Error ? err.message : 'SaveRelation 失败', 'pending_verification', false)
      }

      // Readback to confirm caseVolume
      const readbackCases = asArr(assertReadOk(await postForm('PatentAction.ashx', getCaseListParams(applyId), true), 'GetCaseList').TableRows)
      const createdSub = readbackCases.find(s => asText(s.apply_case_id) === applyCaseId) ?? readbackCases[0]
      if (createdSub) {
        caseVolume = asText(createdSub.case_volume)
      }
      steps.push({
        name: '创建并保存子案',
        ok: true,
        detail: `${caseVolume || applyCaseId} · 处理事项：${targetProcName} · 处理人：${targetUndertaker} · 费减：${isFeeReduce ? '是（申请人备案有效）' : '否'}`,
      })
    }

    // 7. Upload disclosure file if provided and not yet uploaded
    if (uploadFile && jdsFileTypeId) {
      const existingFiles = asArr(assertReadOk(await postForm('PatentAction.ashx', {
        Call: 'GetFileList',
        id: applyId,
        pageSize: '20',
        pageIndex: '1',
        _PK: 'file_id',
        colsel: ';file_name;file_type;file_desc;cn_name;upload_time;remark;contact_id;',
        log_pagename: 'ApplyPatent.aspx',
      }, true), 'GetFileList').TableRows)
      const hasFile = existingFiles.some(f => asText(f.file_name) === uploadFile.name)
      if (hasFile) {
        steps.push({ name: '交底书附件已存在', ok: true, detail: uploadFile.name })
      } else {
        const cleanFileName = uploadFile.name.replaceAll('&amp;', '')
        const blob = base64ToBlob(uploadFile.base64, uploadFile.mimeType)
        const fileObj = new File([blob], uploadFile.name, { type: uploadFile.mimeType || 'application/octet-stream' })
        try {
          await recoverWrite(
            '上传技术交底书',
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
              fd.append('case_volume_customer', managerNo)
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
                if (timedOut) throw Object.assign(new Error('上传技术交底书请求超时'), { busy: true })
                throw err
              } finally {
                clearTimeout(timer)
              }
            },
            async () => {
              const files = asArr((await postForm('PatentAction.ashx', {
                Call: 'GetFileList',
                id: applyId,
                pageSize: '20',
                pageIndex: '1',
                _PK: 'file_id',
                colsel: ';file_name;file_type;file_desc;cn_name;upload_time;remark;contact_id;',
                log_pagename: 'ApplyPatent.aspx',
              }, true)).TableRows)
              return files.some(f => asText(f.file_name) === uploadFile.name) ? true : undefined
            }
          )
        } catch (err) {
          return fail('上传技术交底书', err instanceof Error ? err.message : 'UploadFile 上传失败', 'pending_verification', false)
        }
        steps.push({ name: '上传技术交底书', ok: true, detail: uploadFile.name })
      }
    }

    // 8. Final save UpdatePatentInfo
    const finalXml = buildElementXml('a_apply_info', 'apply_id', applyId, {
      apply_name: patentTitle,
      customer_id: customerId,
    })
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
        async () => ((await verifyMainProposal(applyId)) ? true : undefined)
      )
    } catch (err) {
      return fail('最终保存主提案', err instanceof Error ? err.message : 'UpdatePatentInfo 失败', 'pending_verification', false)
    }
    steps.push({ name: '最终保存主提案', ok: true, detail: caseVolume || applyId })

    return {
      managerNo,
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

export async function runQihu360EasyLookupHandlerPageWorld(
  managerNo: string,
  applyId: string,
  duplicateSearchParams?: Record<string, string> | null
): Promise<
  | { ok: true; caseVolume: string; easyHandler: string; source: 'case_proc' | 'proposal_case' | 'none' }
  | { ok: false; error: string }
> {
  const TIMEOUT_MS = 20_000
  const asRec = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  const asArr = (v: unknown): Record<string, unknown>[] =>
    Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object')) : []
  const asText = (v: unknown): string =>
    typeof v === 'string' ? v.trim() : typeof v === 'number' || typeof v === 'boolean' ? String(v).trim() : ''

  const postForm = async (ashx: string, params: Record<string, string>): Promise<Record<string, unknown>> => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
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
      if (!resp.ok) throw new Error(`EASY ${ashx} (${params.Call ?? ''}) HTTP ${resp.status}`)
      const json = asRec(JSON.parse(await resp.text()))
      const ci = asRec(json.ClientInfo)
      if (ci.IsLogin === false) throw new Error('EASY 登录态已失效，请重新登录。')
      return json
    } finally {
      clearTimeout(timer)
    }
  }

  try {
    const cleanManagerNo = asText(managerNo).toUpperCase()
    const cleanApplyId = asText(applyId)
    let caseVolume = ''
    let easyHandler = ''
    let source: 'case_proc' | 'proposal_case' | 'none' = 'none'

    if (cleanManagerNo) {
      const searchParams = duplicateSearchParams ?? {
        Call: 'GetSearchFiles',
        customer_name_vague: '360',
        case_volume_customer: asText(managerNo),
        pageIndex: '1',
        pageSize: '50',
        log_pagename: 'FileSearch.aspx',
      }
      const searchRes = await postForm('CaseInfo.ashx', searchParams)
      const rows = asArr(searchRes.TableRows)
      const hit =
        rows.find(r => asText(r.case_volume_customer).toUpperCase() === cleanManagerNo) ??
        rows[0]
      if (hit) {
        caseVolume = asText(hit.case_volume)
        const caseId = asText(hit.case_id)
        if (caseId) {
          const procRes = await postForm('CaseInfo.ashx', {
            Call: 'GetProcList',
            case_id: caseId,
            Recent: 'true',
            tag: 'true',
            nofinish: 'false',
            proc_stage_pat: '',
            ctrlproc_class: '',
            search_no_key_fd: '',
            create_date_start: '',
            create_date_end: '',
            pageSize: '50',
            pageIndex: '1',
            _PK: 'proc_id',
            searchKey: '',
            colsel: ';ctrl_proc;review_stage;proc_status;int_due_date;cus_due_date;legal_due_date;finish_date;pics;foreign_pics;revise_user;proc_note;contact_id;market_pk_id;pics_id;',
            log_pagename: 'CaseManage.aspx',
          })
          const procs = asArr(procRes.TableRows)
          const targetProc =
            procs.find(p => asText(p.ctrl_proc) === '新申请' && asText(p.pics)) ??
            procs.find(p => asText(p.proc_type) === 'OM' && asText(p.pics)) ??
            procs.find(p => asText(p.ctrl_proc) !== '开卷' && asText(p.pics))
          if (targetProc) {
            easyHandler = asText(targetProc.pics)
            if (!caseVolume) caseVolume = asText(targetProc.market_case_volume)
            source = 'case_proc'
          }
        }
      }
    }

    if ((!caseVolume || !easyHandler) && cleanApplyId) {
      const caseListRes = await postForm('PatentAction.ashx', {
        Call: 'GetCaseList',
        id: cleanApplyId,
        apply_id: cleanApplyId,
        pageSize: '10',
        pageIndex: '1',
        _PK: 'apply_case_id',
        colsel: ';is_relate_case;case_name;case_volume;customer_volume;contract_code;apply_type;ctrl_proc;technical_field;country;charge_dept;pic;sle_agent;oper;',
        log_pagename: 'ApplyPatent.aspx',
      })
      const subcases = asArr(caseListRes.TableRows)
      const sub =
        (cleanManagerNo ? subcases.find(s => asText(s.customer_volume).toUpperCase() === cleanManagerNo) : undefined) ??
        subcases[0]
      if (sub) {
        if (!caseVolume) caseVolume = asText(sub.case_volume)
        if (!easyHandler) easyHandler = asText(sub.pic || sub.pics)
        if (source === 'none' && (caseVolume || easyHandler)) source = 'proposal_case'
      }
    }

    return { ok: true, caseVolume, easyHandler, source }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '查询知易通处理人失败。' }
  }
}

export async function runQihu360EasyDiscoverProposalPageWorld(
  managerNo: string,
  patentTitle: string,
  duplicateSearchParams?: Record<string, string> | null
): Promise<
  | { ok: true; kind: 'existing'; caseVolume: string }
  | { ok: true; kind: 'draft'; applyId: string }
  | { ok: true; kind: 'absent' }
  | { ok: false; error: string }
> {
  const TIMEOUT_MS = 20_000
  const asRec = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  const asArr = (v: unknown): Record<string, unknown>[] =>
    Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object')) : []
  const asText = (v: unknown): string =>
    typeof v === 'string' ? v.trim() : typeof v === 'number' || typeof v === 'boolean' ? String(v).trim() : ''
  const normText = (s: string): string => s.trim().replace(/\s+/g, '').toLowerCase()

  const postForm = async (ashx: string, params: Record<string, string>): Promise<Record<string, unknown>> => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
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
      if (!resp.ok) throw new Error(`EASY ${ashx} (${params.Call ?? ''}) HTTP ${resp.status}`)
      const json = asRec(JSON.parse(await resp.text()))
      const ci = asRec(json.ClientInfo)
      if (ci.IsLogin === false) throw new Error('EASY 登录态已失效，请重新登录。')
      if (ci.Status === false) throw new Error(asText(ci.Message) || `EASY ${params.Call ?? ''} 查询失败`)
      return json
    } finally {
      clearTimeout(timer)
    }
  }

  try {
    const cleanNo = asText(managerNo).toUpperCase()
    const searchParams = duplicateSearchParams ?? {
      Call: 'GetSearchFiles',
      customer_name_vague: '360',
      case_volume_customer: asText(managerNo),
      pageIndex: '1',
      pageSize: '50',
      log_pagename: 'FileSearch.aspx',
    }
    const searchRes = await postForm('CaseInfo.ashx', searchParams)
    const hit = asArr(searchRes.TableRows).find(
      r => asText(r.case_volume_customer || r.customer_volume).toUpperCase() === cleanNo
    )
    if (hit) {
      return { ok: true, kind: 'existing', caseVolume: asText(hit.case_volume) }
    }

    const targetNorm = normText(asText(patentTitle))
    if (targetNorm) {
      const draftRes = await postForm('Common.ashx', {
        Call: 'GetProcessByTypeAP',
        pageIndex: '1',
        pageSize: '50',
      })
      const draftHit = asArr(draftRes.TableRows).find(
        r => normText(asText(r.apply_name || r.case_name)) === targetNorm
      )
      const draftApplyId = asText(draftHit?.obj_id || draftHit?.objid || draftHit?.apply_id)
      if (draftApplyId) {
        return { ok: true, kind: 'draft', applyId: draftApplyId }
      }
    }

    return { ok: true, kind: 'absent' }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '反查 EASY 提案状态失败。' }
  }
}

export async function runQihu360EasyListUndertakersPageWorld(): Promise<Qihu360ListUndertakersReply> {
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
    const users: Qihu360UndertakerOption[] = []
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

export function createQihu360ProposalAutomationHandler(host: Qihu360ProposalHost) {
  const proposalWal = new Qihu360ProposalWal(host.journal)
  const submitFlowWal = new Qihu360SubmitFlowWal(host.journal)
  const confirmDelegateWal = new Qihu360ConfirmDelegateWal(host.journal)
  const listTasksFn = host.listOaTasks ?? list360OaNewApplicationTasks
  const readDetailFn = host.readOaDetail ?? read360OaProposalDetail
  const readWfInfoFn = host.readOaWorkflowInfo ?? read360OaWorkflowInfo
  const downloadFn = host.downloadAttachment ?? download360OaAttachmentBase64
  const confirmFn = host.confirmOaDelegation ?? confirm360OaDelegation
  let activeListController: AbortController | null = null

  const abortAwareSleep = (ms: number, signal: AbortSignal): Promise<void> =>
    new Promise(resolve => {
      if (signal.aborted) {
        resolve()
        return
      }
      const onAbort = () => {
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      }, ms)
      signal.addEventListener('abort', onAbort, { once: true })
    })

  const getFreshContext = async (): Promise<EasyConnectionContext> => {
    const ctx = host.getConnectionContext()
    if (ctx.sessionStatus === 'authenticated' && ctx.easyTabId != null && ctx.operatorId) return ctx
    if (host.warmEasySession) {
      await host.warmEasySession().catch(() => undefined)
      return host.getConnectionContext()
    }
    return ctx
  }

  return async function handleQihu360ProposalAutomation(
    message: Record<string, unknown>,
    sender: chrome.runtime.MessageSender
  ): Promise<unknown> {
    if (!isAppSender(sender, host.extensionId)) {
      return { ok: false, error: '未授权的扩展页面请求。' }
    }
    if (message.channel !== QIHU360_PROPOSAL_CHANNEL) {
      return { ok: false, error: '不支持的 360 立案消息通道。' }
    }

    if (message.action === 'listUndertakers') {
      const ctx = await getFreshContext()
      if (ctx.sessionStatus !== 'authenticated' || ctx.easyTabId == null) {
        return { ok: false, error: '未连接已登录的 EASY 账号，无法加载人员列表。' } satisfies Qihu360ListUndertakersReply
      }
      if (!host.allowsEasyOrigin(ctx.easyOrigin)) {
        return { ok: false, error: '当前 EASY 站点不在允许范围内。' } satisfies Qihu360ListUndertakersReply
      }
      try {
        const res = await host.executeScript({
          target: { tabId: ctx.easyTabId, frameIds: [0] },
          world: 'MAIN',
          func: runQihu360EasyListUndertakersPageWorld,
          args: [],
        })
        const reply = res[0]?.result as Qihu360ListUndertakersReply | undefined
        return (
          reply ?? {
            ok: false,
            error: 'EASY 页面未返回人员列表。',
          }
        ) satisfies Qihu360ListUndertakersReply
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : '加载 EASY 人员列表失败。',
        } satisfies Qihu360ListUndertakersReply
      }
    }

    if (message.action === 'cancelListOaDelegations') {
      if (activeListController) {
        activeListController.abort()
        activeListController = null
      }
      return { ok: true }
    }

    if (message.action === 'listOaDelegations') {
      const scope: Qihu360OaTaskScope = message.scope === 'all_new_app' ? 'all_new_app' : 'confirm_delegate'
      if (activeListController) {
        activeListController.abort()
      }
      const controller = new AbortController()
      activeListController = controller
      let timedOut = false
      const deadlineTimer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, 120_000)
      const sharedRequester = createQihu360Requester(() => undefined)
      try {
        const taskRows = host.listOaTasks
          ? await listTasksFn(scope, 100, controller.signal)
          : await list360OaNewApplicationTasks(scope, 100, controller.signal, sharedRequester)
        if (controller.signal.aborted) {
          return {
            ok: false,
            error: timedOut
              ? '拉取 360 OA 委托超时，请检查 360 OA 登录态或网络后重试。'
              : '已取消拉取 360 OA 委托。',
          } satisfies Qihu360ListOaDelegationsReply
        }
        const pool = new PermitPool(2)
        const warnings: string[] = []
        const items = await Promise.all(
          taskRows.map(taskRow =>
            pool.run(async () => {
              if (controller.signal.aborted) return null
              const dataId = typeof taskRow.DATAID === 'string' ? taskRow.DATAID.trim() : ''
              let detailRow: Record<string, unknown> | null = null
              let attachments: Array<Record<string, unknown>> = []
              if (dataId) {
                let lastErr: unknown = null
                for (let attempt = 0; attempt <= 1; attempt += 1) {
                  if (controller.signal.aborted) break
                  try {
                    const detail = host.readOaDetail
                      ? await readDetailFn(dataId, controller.signal)
                      : await read360OaProposalDetail(dataId, controller.signal, sharedRequester)
                    detailRow = detail.detailRow
                    attachments = detail.attachments
                    lastErr = null
                    break
                  } catch (err) {
                    lastErr = err
                    const errMsg = err instanceof Error ? err.message : String(err)
                    if (controller.signal.aborted || /登录|会话|已停止/.test(errMsg)) break
                    if (attempt === 0) await abortAwareSleep(600, controller.signal)
                  }
                }
                if (lastErr && !controller.signal.aborted) {
                  const rawLabel = taskRow['DATAID.MANAGERNO']
                  const label = typeof rawLabel === 'string' && rawLabel.trim() ? rawLabel.trim() : dataId
                  warnings.push(`${label}: ${lastErr instanceof Error ? lastErr.message : '详情读取失败'}`)
                }
              }
              return normalizeOaDelegation(taskRow, detailRow, attachments)
            })
          )
        )
        if (controller.signal.aborted) {
          return {
            ok: false,
            error: timedOut
              ? '拉取 360 OA 委托超时，请检查 360 OA 登录态或网络后重试。'
              : '已取消拉取 360 OA 委托。',
          } satisfies Qihu360ListOaDelegationsReply
        }
        return {
          ok: true,
          items: items.filter((item): item is NonNullable<typeof item> => item !== null),
          totalTasks: taskRows.length,
          warnings,
        } satisfies Qihu360ListOaDelegationsReply
      } catch (err) {
        if (controller.signal.aborted) {
          return {
            ok: false,
            error: timedOut
              ? '拉取 360 OA 委托超时，请检查 360 OA 登录态或网络后重试。'
              : '已取消拉取 360 OA 委托。',
          } satisfies Qihu360ListOaDelegationsReply
        }
        return {
          ok: false,
          error: err instanceof Error ? err.message : '读取 360 OA 新申请委托失败。',
        } satisfies Qihu360ListOaDelegationsReply
      } finally {
        clearTimeout(deadlineTimer)
        if (activeListController === controller) {
          activeListController = null
        }
      }
    }

    if (message.action === 'executeProposal') {
      if (!host.isWriteSwitchOpen()) {
        return { ok: false, error: '写开关已关闭，已拦截 360 自动立案。' } satisfies Qihu360ExecuteProposalReply
      }
      const ctx = await getFreshContext()
      if (ctx.sessionStatus !== 'authenticated' || ctx.easyTabId == null || !ctx.operatorId) {
        return { ok: false, error: '未连接已登录的 EASY 账号，无法立案。' } satisfies Qihu360ExecuteProposalReply
      }
      if (!host.allowsEasyOrigin(ctx.easyOrigin)) {
        return { ok: false, error: '当前 EASY 站点不在允许范围内。' } satisfies Qihu360ExecuteProposalReply
      }
      const rawPayload = isRecord(message.payload) ? message.payload : null
      if (!rawPayload || typeof rawPayload.managerNo !== 'string' || !rawPayload.managerNo.trim()) {
        return { ok: false, error: '缺少客户文号(MANAGERNO)，已拦截写入。' } satisfies Qihu360ExecuteProposalReply
      }
      const payload = {
        ...(rawPayload as unknown as Qihu360ProposalSubmitPayload),
        customerName: (typeof rawPayload.customerName === 'string' && rawPayload.customerName.trim()) || QIHU360_DEFAULT_CUSTOMER_NAME,
      }
      const managerNo = payload.managerNo.trim().toUpperCase()
      const expectedOrigin = ctx.easyOrigin
      const expectedOperator = ctx.operatorId.toLowerCase()
      const easyTabId = ctx.easyTabId
      const resumeApplyId = typeof message.resumeApplyId === 'string' ? message.resumeApplyId.trim() : ''
      const scope = JSON.stringify(['qihu360-proposal', expectedOrigin, expectedOperator, managerNo])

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
          'create-360-proposal',
          canDispatch,
          async (checkpoint, prevProgress) => {
            const effectiveApplyId = resumeApplyId || prevProgress?.applyId || ''
            let uploadFile: GeelyUploadFilePayload | null = null
            if (payload.disclosureFile?.fileId && payload.disclosureFile?.fileName) {
              const dlDelays = [800, 1800]
              let dlErr: unknown = null
              for (let attempt = 0; attempt <= dlDelays.length; attempt += 1) {
                try {
                  uploadFile = await downloadFn(payload.disclosureFile.fileId, payload.disclosureFile.fileName)
                  dlErr = null
                  break
                } catch (err) {
                  dlErr = err
                  const msg = err instanceof Error ? err.message : String(err)
                  if (/登录态|已过期|未登录/.test(msg) || attempt >= dlDelays.length) break
                  await new Promise(r => setTimeout(r, dlDelays[attempt]))
                }
              }
              if (dlErr) {
                const msg = dlErr instanceof Error ? dlErr.message : '下载 360 技术交底书失败'
                return {
                  receipt: {
                    managerNo,
                    status: 'failed',
                    steps: [{ name: '下载360技术交底书', ok: false, detail: msg }],
                    finishedAt: new Date().toISOString(),
                    error: msg,
                    easyOrigin: expectedOrigin,
                    writeStarted: false,
                    retryable: true,
                    failedStep: '下载360技术交底书',
                  },
                }
              }
            }
            const dupSearchParams = buildQihu360EasyDuplicateSearchParams(managerNo, payload.customerName)
            await checkpoint({
              phase: 'writing',
              writeStarted: true,
              ...(effectiveApplyId ? { applyId: effectiveApplyId } : {}),
              ...(payload.disclosureFile?.fileName ? { disclosureFileName: payload.disclosureFile.fileName } : {}),
            })
            const execRes = await host.executeScript({
              target: { tabId: easyTabId, frameIds: [0] },
              world: 'MAIN',
              func: runQihu360EasyCreateProposalPageWorld,
              args: [
                payload,
                uploadFile,
                effectiveApplyId ? { applyId: effectiveApplyId, applyCaseId: prevProgress?.applyCaseId, caseVolume: prevProgress?.caseVolume } : null,
                dupSearchParams,
              ],
            })
            const rawReceipt = execRes[0]?.result as Qihu360ProposalReceipt | undefined
            if (!rawReceipt) {
              return {
                receipt: {
                  managerNo,
                  status: 'pending_verification',
                  steps: [{ name: '执行立案', ok: false, detail: 'EASY 页面未返回回执' }],
                  finishedAt: new Date().toISOString(),
                  error: 'EASY 页面未返回回执，请点击「核验」确认。',
                  easyOrigin: expectedOrigin,
                  writeStarted: true,
                  retryable: false,
                  canResume: Boolean(effectiveApplyId),
                },
              }
            }
            await checkpoint({
              phase: rawReceipt.status === 'created' || rawReceipt.status === 'already_submitted' ? 'completed' : 'writing',
              writeStarted: rawReceipt.writeStarted !== false,
              applyId: rawReceipt.applyId || effectiveApplyId || undefined,
              applyCaseId: rawReceipt.applyCaseId,
              caseVolume: rawReceipt.caseVolume,
              disclosureFileName: payload.disclosureFile?.fileName,
              lastStep: rawReceipt.failedStep ?? rawReceipt.steps.at(-1)?.name,
            })
            return { receipt: { ...rawReceipt, easyOrigin: expectedOrigin } }
          },
          {
            initial: { phase: 'init', writeStarted: false, disclosureFileName: payload.disclosureFile?.fileName },
            canResume: (v): v is Qihu360ProposalWalProgress =>
              isRecord(v) && (v.writeStarted === false || Boolean(resumeApplyId && v.applyId === resumeApplyId)),
          }
        )
        return {
          ok: receipt.status === 'created' || receipt.status === 'already_submitted',
          error: receipt.error,
          receipt,
        } satisfies Qihu360ExecuteProposalReply
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : '执行 360 立案异常。',
        } satisfies Qihu360ExecuteProposalReply
      }
    }

    if (message.action === 'verifyProposal') {
      const ctx = await getFreshContext()
      if (ctx.sessionStatus !== 'authenticated' || ctx.easyTabId == null || !ctx.operatorId) {
        return { ok: false, error: '未连接已登录的 EASY 账号，无法核验。' } satisfies Qihu360VerifyProposalReply
      }
      if (!host.allowsEasyOrigin(ctx.easyOrigin)) {
        return { ok: false, error: '当前 EASY 站点不在允许范围内。' } satisfies Qihu360VerifyProposalReply
      }
      const managerNo = typeof message.managerNo === 'string' ? message.managerNo.trim().toUpperCase() : ''
      let applyId = typeof message.applyId === 'string' ? message.applyId.trim() : ''
      if (!managerNo) return { ok: false, error: '缺少客户文号。' } satisfies Qihu360VerifyProposalReply
      const expectedOrigin = ctx.easyOrigin
      const expectedOperator = ctx.operatorId.toLowerCase()
      const scope = JSON.stringify(['qihu360-proposal', expectedOrigin, expectedOperator, managerNo])
      const msgDisclosureFileName = typeof message.disclosureFileName === 'string' ? message.disclosureFileName.trim() : ''
      const msgPayload = isRecord(message.payload) ? message.payload : null
      const patentTitle = typeof msgPayload?.patentTitle === 'string' ? msgPayload.patentTitle.trim() : ''

      let walRev = 0
      let walExpectedFile = ''
      try {
        const curWal = await host.journal({ slot: 'workflow-write', scope, op: 'get' })
        walRev = curWal.revision ?? 0
        const walRec = isRecord(curWal.payload) ? curWal.payload : null
        const walProg = walRec && isRecord(walRec.progress) ? walRec.progress : null
        if (!applyId && typeof walProg?.applyId === 'string') applyId = walProg.applyId.trim()
        if (typeof walProg?.disclosureFileName === 'string') walExpectedFile = walProg.disclosureFileName.trim()
      } catch {
        // non-fatal
      }

      if (!applyId) {
        let dupParams: Record<string, string> | null = null
        try {
          dupParams = buildQihu360EasyDuplicateSearchParams(managerNo)
        } catch {
          dupParams = null
        }
        const discoverRes = await host.executeScript({
          target: { tabId: ctx.easyTabId, frameIds: [0] },
          world: 'MAIN',
          func: runQihu360EasyDiscoverProposalPageWorld,
          args: [managerNo, patentTitle, dupParams],
        })
        const discovered = discoverRes[0]?.result as Awaited<ReturnType<typeof runQihu360EasyDiscoverProposalPageWorld>> | undefined
        if (!discovered?.ok) {
          return { ok: false, error: discovered?.error || '缺少 apply_id 且反查 EASY 失败。' } satisfies Qihu360VerifyProposalReply
        }
        if (discovered.kind === 'existing') {
          try {
            await host.journal({
              slot: 'workflow-write',
              scope,
              op: 'put',
              expectedRevision: walRev,
              payload: {
                step: 'create-360-proposal',
                at: Date.now(),
                state: 'completed',
                progress: {
                  phase: 'completed',
                  writeStarted: true,
                  ...(discovered.caseVolume ? { caseVolume: discovered.caseVolume } : {}),
                  ...(walExpectedFile || msgDisclosureFileName ? { disclosureFileName: walExpectedFile || msgDisclosureFileName } : {}),
                  lastStep: '原站核验（已入库）',
                } satisfies Qihu360ProposalWalProgress,
              },
            })
          } catch {
            // ignore revision race
          }
          return {
            ok: true,
            receipt: {
              managerNo,
              status: 'already_submitted',
              originState: 'present',
              steps: [{ name: '原站核验', ok: true, detail: discovered.caseVolume || 'EASY 库中已存在该客户文号' }],
              finishedAt: new Date().toISOString(),
              ...(discovered.caseVolume ? { caseVolume: discovered.caseVolume } : {}),
              easyOrigin: expectedOrigin,
              writeStarted: false,
              retryable: false,
            },
          } satisfies Qihu360VerifyProposalReply
        }
        if (discovered.kind === 'draft') {
          applyId = discovered.applyId
        } else {
          try {
            await host.journal({
              slot: 'workflow-write',
              scope,
              op: 'put',
              expectedRevision: walRev,
              payload: {
                step: 'create-360-proposal',
                at: Date.now(),
                state: 'not-sent',
                progress: { phase: 'init', originState: 'removed', writeStarted: false } satisfies Qihu360ProposalWalProgress,
              },
            })
          } catch {
            // ignore revision race
          }
          return {
            ok: true,
            receipt: {
              managerNo,
              status: 'failed',
              originState: 'removed',
              confirmedAbsent: true,
              steps: [{ name: '原站核验', ok: true, detail: '原站与草稿箱均无该提案，已解除 WAL 锁允许重建。' }],
              finishedAt: new Date().toISOString(),
              easyOrigin: expectedOrigin,
              writeStarted: false,
              retryable: true,
            },
          } satisfies Qihu360VerifyProposalReply
        }
      }

      const inspectRes = await host.executeScript({
        target: { tabId: ctx.easyTabId, frameIds: [0] },
        world: 'MAIN',
        func: runGeelyEasyInspectProposalPageWorld,
        args: [applyId, managerNo],
      })
      const report = inspectRes[0]?.result as Awaited<ReturnType<typeof runGeelyEasyInspectProposalPageWorld>> | undefined
      if (!report?.ok) {
        return { ok: false, error: report?.error || '核验 EASY 提案失败。' } satisfies Qihu360VerifyProposalReply
      }

      const st = report.state
      if (st.proposalExists && st.subcase) {
        const expectedFile = walExpectedFile || msgDisclosureFileName
        const missingDisclosure = Boolean(expectedFile) &&
          !(st.fileNames ?? []).some(name => name.trim() === expectedFile)
        if (missingDisclosure) {
          try {
            await host.journal({
              slot: 'workflow-write',
              scope,
              op: 'put',
              expectedRevision: walRev,
              payload: {
                step: 'create-360-proposal',
                at: Date.now(),
                state: 'pending',
                progress: {
                  phase: 'writing',
                  writeStarted: true,
                  applyId: st.applyId,
                  applyCaseId: st.subcase.applyCaseId,
                  caseVolume: st.subcase.caseVolume,
                  ...(expectedFile ? { disclosureFileName: expectedFile } : {}),
                  lastStep: '原站核验（待补传交底书）',
                } satisfies Qihu360ProposalWalProgress,
              },
            })
          } catch {
            // ignore revision race
          }
          return {
            ok: false,
            receipt: {
              managerNo,
              status: 'pending_verification',
              originState: 'partial',
              steps: [{ name: '原站核验', ok: false, detail: '主提案与子案已存在，但技术交底书尚未上传，可断点续传补传。' }],
              finishedAt: new Date().toISOString(),
              applyId: st.applyId,
              applyCaseId: st.subcase.applyCaseId,
              caseVolume: st.subcase.caseVolume,
              easyOrigin: expectedOrigin,
              writeStarted: true,
              retryable: false,
              canResume: true,
              serverState: st,
            },
          } satisfies Qihu360VerifyProposalReply
        }
        try {
          await host.journal({
            slot: 'workflow-write',
            scope,
            op: 'put',
            expectedRevision: walRev,
            payload: {
              step: 'create-360-proposal',
              at: Date.now(),
              state: 'completed',
              progress: {
                phase: 'completed',
                writeStarted: true,
                applyId: st.applyId,
                applyCaseId: st.subcase.applyCaseId,
                caseVolume: st.subcase.caseVolume,
                ...(expectedFile ? { disclosureFileName: expectedFile } : {}),
                lastStep: '原站核验',
              } satisfies Qihu360ProposalWalProgress,
            },
          })
        } catch {
          // ignore revision race
        }
        const receipt: Qihu360ProposalReceipt = {
          managerNo,
          status: 'created',
          originState: 'present',
          steps: [{ name: '原站核验', ok: true, detail: st.subcase.caseVolume || st.applyId }],
          finishedAt: new Date().toISOString(),
          applyId: st.applyId,
          applyCaseId: st.subcase.applyCaseId,
          caseVolume: st.subcase.caseVolume,
          easyOrigin: expectedOrigin,
          writeStarted: true,
          retryable: false,
          serverState: st,
        }
        return { ok: true, receipt } satisfies Qihu360VerifyProposalReply
      }
      if (st.proposalExists && !st.subcase) {
        try {
          const curWal = await host.journal({ slot: 'workflow-write', scope, op: 'get' })
          await host.journal({
            slot: 'workflow-write',
            scope,
            op: 'put',
            expectedRevision: curWal.revision ?? 0,
            payload: {
              step: 'create-360-proposal',
              at: Date.now(),
              state: 'pending',
              progress: {
                phase: 'writing',
                writeStarted: true,
                applyId: st.applyId,
                ...(msgDisclosureFileName ? { disclosureFileName: msgDisclosureFileName } : {}),
                lastStep: '原站核验（待补建子案）',
              } satisfies Qihu360ProposalWalProgress,
            },
          })
        } catch {
          // ignore revision race
        }
        return {
          ok: false,
          receipt: {
            managerNo,
            status: 'pending_verification',
            originState: 'partial',
            steps: [{ name: '原站核验', ok: false, detail: '主提案存在但缺少子案，可断点续传。' }],
            finishedAt: new Date().toISOString(),
            applyId: st.applyId,
            easyOrigin: expectedOrigin,
            writeStarted: true,
            retryable: false,
            canResume: true,
            serverState: st,
          },
        } satisfies Qihu360VerifyProposalReply
      }

      // Proposal absent: unlock WAL only when confirmed removed.
      try {
        const cur = await host.journal({ slot: 'workflow-write', scope, op: 'get' })
        await host.journal({
          slot: 'workflow-write',
          scope,
          op: 'put',
          expectedRevision: cur.revision ?? 0,
          payload: {
            step: 'create-360-proposal',
            at: Date.now(),
            state: 'not-sent',
            progress: { phase: 'init', originState: 'removed', writeStarted: false } satisfies Qihu360ProposalWalProgress,
          },
        })
      } catch {
        // ignore revision race
      }
      return {
        ok: true,
        receipt: {
          managerNo,
          status: 'failed',
          originState: 'removed',
          confirmedAbsent: true,
          steps: [{ name: '原站核验', ok: true, detail: '原站已无该提案，已解除 WAL 锁允许重建。' }],
          finishedAt: new Date().toISOString(),
          easyOrigin: expectedOrigin,
          writeStarted: false,
          retryable: true,
        },
      } satisfies Qihu360VerifyProposalReply
    }

    if (message.action === 'syncWalStates') {
      const ctx = await getFreshContext()
      if (ctx.sessionStatus !== 'authenticated' || !ctx.operatorId || !ctx.easyOrigin) {
        return { ok: true, receipts: {} } satisfies Qihu360SyncWalStatesReply
      }
      const rawNos = Array.isArray(message.managerNos) ? message.managerNos : []
      const managerNos = Array.from(new Set(rawNos.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map(v => v.trim().toUpperCase())))
      if (!managerNos.length) return { ok: true, receipts: {} } satisfies Qihu360SyncWalStatesReply
      const expectedOrigin = ctx.easyOrigin
      const expectedOperator = ctx.operatorId.toLowerCase()
      const receipts: Record<string, Qihu360ProposalReceipt> = {}

      await Promise.all(
        managerNos.map(async managerNo => {
          const scope = JSON.stringify(['qihu360-proposal', expectedOrigin, expectedOperator, managerNo])
          try {
            const head = await host.journal({ slot: 'workflow-write', scope, op: 'get' })
            const rec = isRecord(head.payload) ? head.payload : null
            if (!rec) return
            const state = typeof rec.state === 'string' ? rec.state : ''
            const progress = isRecord(rec.progress) ? rec.progress : null
            const applyId = typeof progress?.applyId === 'string' ? progress.applyId : undefined
            const applyCaseId = typeof progress?.applyCaseId === 'string' ? progress.applyCaseId : undefined
            const caseVolume = typeof progress?.caseVolume === 'string' ? progress.caseVolume : undefined
            const finishedAt = new Date(typeof rec.at === 'number' ? rec.at : Date.now()).toISOString()

            if (state === 'completed') {
              receipts[managerNo] = {
                managerNo,
                status: 'created',
                originState: 'unverified',
                steps: [{ name: 'WAL 状态同步', ok: true, detail: caseVolume || applyId || '已完成' }],
                finishedAt,
                applyId,
                applyCaseId,
                caseVolume,
                easyOrigin: expectedOrigin,
                writeStarted: true,
                retryable: false,
              }
            } else if (state === 'not-sent' && progress?.originState === 'removed') {
              receipts[managerNo] = {
                managerNo,
                status: 'failed',
                originState: 'removed',
                confirmedAbsent: true,
                steps: [],
                finishedAt,
                easyOrigin: expectedOrigin,
                writeStarted: false,
                retryable: true,
              }
            } else if (state === 'pending' && progress?.writeStarted !== false) {
              receipts[managerNo] = {
                managerNo,
                status: 'pending_verification',
                originState: 'unverified',
                steps: [],
                finishedAt,
                error: '上次立案写入未确认，请点击「核验」或「续传」。',
                applyId,
                applyCaseId,
                caseVolume,
                easyOrigin: expectedOrigin,
                writeStarted: true,
                retryable: false,
                canResume: Boolean(applyId),
              }
            }
          } catch {
            // ignore single read failure
          }
        })
      )

      const createdList: Array<{ managerNo: string; applyId: string; wasCompleted: boolean; hadWal: boolean; rev: number }> = []
      await Promise.all(
        Object.entries(receipts).map(async ([mn, r]) => {
          if (r.status !== 'created' || !r.applyId || !GUID_RE.test(r.applyId.trim())) return
          const aid = r.applyId.trim()
          let wasCompleted = false
          let hadWal = false
          let rev = 0
          try {
            const subScope = JSON.stringify(['qihu360-proposal-submit', expectedOrigin, expectedOperator, aid.toLowerCase()])
            const subHead = await host.journal({ slot: 'workflow-write', scope: subScope, op: 'get' })
            const subRec = isRecord(subHead.payload) ? subHead.payload : null
            rev = subHead.revision ?? 0
            if (subRec) {
              hadWal = true
              wasCompleted = subRec.state === 'completed'
            }
          } catch {
            // ignore
          }
          createdList.push({ managerNo: mn, applyId: aid, wasCompleted, hadWal, rev })
        })
      )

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
          // fall back to local submit WAL
        }
      }
      for (const entry of createdList) {
        const receipt = receipts[entry.managerNo]
        if (!receipt) continue
        const hit = flowMap[entry.applyId]
        const subScope = JSON.stringify(['qihu360-proposal-submit', expectedOrigin, expectedOperator, entry.applyId.toLowerCase()])
        if (hit) {
          receipt.flowSubmitted = hit.submitted
          receipt.flowSubmitLabel = hit.nodeLabel
          if (hit.submitted && !entry.wasCompleted) {
            await host.journal({
              slot: 'workflow-write',
              scope: subScope,
              op: 'put',
              expectedRevision: entry.rev,
              payload: {
                step: 'submit-flow',
                at: Date.now(),
                state: 'completed',
                progress: { phase: 'completed', writeStarted: true, applyId: entry.applyId, managerNo: entry.managerNo },
              },
            }).catch(() => undefined)
          } else if (!hit.submitted && entry.hadWal) {
            await host.journal({
              slot: 'workflow-write',
              scope: subScope,
              op: 'put',
              expectedRevision: entry.rev,
              payload: {
                step: 'submit-flow',
                at: Date.now(),
                state: 'not-sent',
                progress: { phase: 'init', writeStarted: false, applyId: entry.applyId, managerNo: entry.managerNo },
              },
            }).catch(() => undefined)
          }
        } else if (entry.wasCompleted) {
          receipt.flowSubmitted = true
          receipt.flowSubmitLabel = receipt.flowSubmitLabel || '已提审'
        }
      }

      // Sync 360 confirm-delegate WAL states (also covers pre-existing cases without proposal WAL)
      await Promise.all(
        managerNos.map(async managerNo => {
          try {
            const cScope = JSON.stringify(['qihu360-confirm-delegate', expectedOrigin, expectedOperator, managerNo])
            const cHead = await host.journal({ slot: 'workflow-write', scope: cScope, op: 'get' })
            const cRec = isRecord(cHead.payload) ? cHead.payload : null
            if (!cRec || cRec.state !== 'completed') return
            const prog = isRecord(cRec.progress) ? cRec.progress : {}
            const nextNode = typeof prog.nextNode === 'string' && prog.nextNode ? prog.nextNode : '已确认委托'
            const cv = typeof prog.caseVolume === 'string' ? prog.caseVolume : undefined
            const eh = typeof prog.easyHandler === 'string' ? prog.easyHandler : undefined
            const an = typeof prog.attorneyName === 'string' ? prog.attorneyName : undefined
            if (receipts[managerNo]) {
              receipts[managerNo].delegateConfirmed = true
              receipts[managerNo].delegateConfirmedLabel = nextNode
              if (cv && !receipts[managerNo].caseVolume) receipts[managerNo].caseVolume = cv
              if (eh) receipts[managerNo].delegateEasyHandler = eh
              if (an) receipts[managerNo].delegateAttorneyName = an
            } else {
              receipts[managerNo] = {
                managerNo,
                status: 'already_submitted',
                steps: [],
                finishedAt: new Date(typeof cRec.at === 'number' ? cRec.at : Date.now()).toISOString(),
                ...(cv ? { caseVolume: cv } : {}),
                easyOrigin: expectedOrigin,
                writeStarted: false,
                delegateConfirmed: true,
                delegateConfirmedLabel: nextNode,
                ...(eh ? { delegateEasyHandler: eh } : {}),
                ...(an ? { delegateAttorneyName: an } : {}),
              }
            }
          } catch {
            // ignore single read failure
          }
        })
      )

      return { ok: true, easyOrigin: expectedOrigin, receipts } satisfies Qihu360SyncWalStatesReply
    }

    if (message.action === 'submitProposalFlow') {
      if (!host.isWriteSwitchOpen()) {
        return { ok: false, error: '写开关已关闭，已拦截 360 提案提审。', pendingVerification: false } satisfies GeelyProposalFlowSubmitReply
      }
      const ctx = await getFreshContext()
      if (ctx.sessionStatus !== 'authenticated' || ctx.easyTabId == null || !ctx.operatorId) {
        return { ok: false, error: '未连接已登录的 EASY 账号，无法提审。', pendingVerification: false } satisfies GeelyProposalFlowSubmitReply
      }
      if (!host.allowsEasyOrigin(ctx.easyOrigin)) {
        return { ok: false, error: '当前 EASY 站点不在允许范围内。', pendingVerification: false } satisfies GeelyProposalFlowSubmitReply
      }
      const applyId = typeof message.applyId === 'string' ? message.applyId.trim() : ''
      const managerNo = typeof message.managerNo === 'string' ? message.managerNo.trim().toUpperCase() : ''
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
      const scope = JSON.stringify(['qihu360-proposal-submit', expectedOrigin, expectedOperator, applyId.toLowerCase()])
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
            await checkpoint({ phase: 'submitting', writeStarted: true, applyId, managerNo })
            const res = await host.executeScript({
              target: { tabId: easyTabId, frameIds: [0] },
              world: 'MAIN',
              func: runGeelyEasySubmitProposalFlowPageWorld,
              args: [applyId, options],
            })
            const raw = res[0]?.result as GeelyProposalFlowSubmitReply | undefined
            if (raw) {
              if (raw.ok && raw.submitted) {
                await checkpoint({ phase: 'completed', writeStarted: true, applyId, managerNo })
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
            initial: { phase: 'init', writeStarted: false, applyId, managerNo },
            canResume: (v): v is { phase: 'init' | 'submitting' | 'completed'; writeStarted: boolean; applyId: string; managerNo: string } =>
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

    if (message.action === 'confirmDelegate') {
      const managerNo = typeof message.managerNo === 'string' ? message.managerNo.trim().toUpperCase() : ''
      const dataId = typeof message.dataId === 'string' ? message.dataId.trim() : ''
      const wfOInsId = typeof message.wfOInsId === 'string' ? message.wfOInsId.trim() : ''
      const applyId = typeof message.applyId === 'string' ? message.applyId.trim() : ''
      const msgCaseVolume = typeof message.caseVolume === 'string' ? message.caseVolume.trim() : ''
      const fallbackAttorneyName = typeof message.attorneyName === 'string' ? message.attorneyName.trim() : ''

      if (!host.isWriteSwitchOpen()) {
        return {
          ok: false,
          pendingVerification: false,
          managerNo,
          error: '写开关已关闭，已拦截 360 确认委托。',
        } satisfies Qihu360ConfirmDelegateReply
      }
      if (!dataId || !wfOInsId || !managerNo) {
        return {
          ok: false,
          pendingVerification: false,
          managerNo,
          error: '缺少 360 确认委托必要参数（dataId / wfOInsId / managerNo）。',
        } satisfies Qihu360ConfirmDelegateReply
      }
      const ctx = await getFreshContext()
      if (ctx.sessionStatus !== 'authenticated' || ctx.easyTabId == null || !ctx.operatorId) {
        return {
          ok: false,
          pendingVerification: false,
          managerNo,
          error: '未连接已登录的 EASY 账号，无法比对处理人。',
        } satisfies Qihu360ConfirmDelegateReply
      }
      if (!host.allowsEasyOrigin(ctx.easyOrigin)) {
        return {
          ok: false,
          pendingVerification: false,
          managerNo,
          error: '当前 EASY 站点不在允许范围内。',
        } satisfies Qihu360ConfirmDelegateReply
      }

      const expectedOrigin = ctx.easyOrigin
      const expectedOperator = ctx.operatorId.toLowerCase()
      const easyTabId = ctx.easyTabId
      let dupParams: Record<string, string> | null = null
      try {
        dupParams = buildQihu360EasyDuplicateSearchParams(managerNo)
      } catch {
        dupParams = null
      }

      let lookup: { ok: true; caseVolume: string; easyHandler: string; source: string } | { ok: false; error: string } | undefined
      try {
        const lookupRes = await host.executeScript({
          target: { tabId: easyTabId, frameIds: [0] },
          world: 'MAIN',
          func: runQihu360EasyLookupHandlerPageWorld,
          args: [managerNo, applyId, dupParams],
        })
        lookup = lookupRes[0]?.result as typeof lookup
      } catch (err) {
        return {
          ok: false,
          pendingVerification: false,
          managerNo,
          error: err instanceof Error ? err.message : '读取知易通处理人失败。',
        } satisfies Qihu360ConfirmDelegateReply
      }

      if (!lookup?.ok) {
        return {
          ok: false,
          pendingVerification: false,
          managerNo,
          error: lookup?.error || '未能从知易通获取案件处理人。',
        } satisfies Qihu360ConfirmDelegateReply
      }

      const effectiveCaseVolume = lookup.caseVolume || msgCaseVolume
      const easyHandler = lookup.easyHandler
      if (!effectiveCaseVolume) {
        return {
          ok: false,
          pendingVerification: false,
          managerNo,
          easyHandler,
          error: '未获取到知易通我方文号，无法填写 360 代理机构文号。',
        } satisfies Qihu360ConfirmDelegateReply
      }
      if (!easyHandler) {
        return {
          ok: false,
          pendingVerification: false,
          managerNo,
          caseVolume: effectiveCaseVolume,
          error: '未获取到知易通处理人，请确认案件是否已分配代理人。',
        } satisfies Qihu360ConfirmDelegateReply
      }

      const scope = JSON.stringify(['qihu360-confirm-delegate', expectedOrigin, expectedOperator, managerNo])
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
        const { reply } = await confirmDelegateWal.run(
          scope,
          true,
          'confirm-delegate',
          canDispatch,
          async checkpoint => {
            await checkpoint({
              phase: 'confirming',
              writeStarted: true,
              managerNo,
              caseVolume: effectiveCaseVolume,
              easyHandler,
              attorneyName: fallbackAttorneyName,
            })
            const res = await confirmFn({
              dataId,
              wfOInsId,
              managerNo,
              caseVolume: effectiveCaseVolume,
              easyHandler,
              fallbackAttorneyName,
            })
            if (res.ok && res.confirmed) {
              await checkpoint({
                phase: 'completed',
                writeStarted: true,
                managerNo,
                caseVolume: res.caseVolume || effectiveCaseVolume,
                easyHandler: res.easyHandler || easyHandler,
                attorneyName: res.attorneyName || fallbackAttorneyName,
                ...(res.nextNode ? { nextNode: res.nextNode } : {}),
              })
            }
            return { reply: res }
          },
          {
            initial: {
              phase: 'init',
              writeStarted: false,
              managerNo,
              caseVolume: effectiveCaseVolume,
              easyHandler,
              attorneyName: fallbackAttorneyName,
            },
            canResume: (v): v is { phase: 'init' | 'confirming' | 'completed'; writeStarted: boolean; managerNo: string; caseVolume: string; easyHandler: string; attorneyName: string; nextNode?: string } =>
              isRecord(v) && v.writeStarted === false,
            verifyPending: async () => {
              try {
                const [detailRes, wfRes] = await Promise.all([
                  readDetailFn(dataId),
                  readWfInfoFn(wfOInsId),
                ])
                const row = detailRes.detailRow
                const remoteOfficeNo = typeof row?.OFFICEMNGNO === 'string' ? row.OFFICEMNGNO.trim() : ''
                if (row && remoteOfficeNo === effectiveCaseVolume) {
                  return {
                    phase: 'init' as const,
                    writeStarted: false,
                    managerNo,
                    caseVolume: effectiveCaseVolume,
                    easyHandler,
                    attorneyName: fallbackAttorneyName,
                  }
                }
                const currentTask = isRecord(wfRes.currentTask) ? wfRes.currentTask : {}
                const currentTaskName = typeof currentTask.NAME === 'string' ? currentTask.NAME.trim() : ''
                if (currentTaskName === '代理机构确认撰写委托' && !remoteOfficeNo) {
                  return {
                    phase: 'init' as const,
                    writeStarted: false,
                    managerNo,
                    caseVolume: effectiveCaseVolume,
                    easyHandler,
                    attorneyName: fallbackAttorneyName,
                  }
                }
              } catch {
                // Keep pending lock when remote verification fails.
              }
              return undefined
            },
          }
        )
        return reply
      } catch (err) {
        return {
          ok: false,
          pendingVerification: true,
          managerNo,
          caseVolume: effectiveCaseVolume,
          easyHandler,
          error: err instanceof Error ? err.message : '确认委托执行异常。',
        } satisfies Qihu360ConfirmDelegateReply
      }
    }

    if (message.action === 'openEasyProposal') {
      const ctx = await getFreshContext()
      if (ctx.sessionStatus !== 'authenticated' || ctx.easyTabId == null) {
        return { ok: false, error: '未连接已登录的 EASY 账号，无法打开 EASY 提案页。' } satisfies Qihu360OpenEasyProposalReply
      }
      if (!host.allowsEasyOrigin(ctx.easyOrigin)) {
        return { ok: false, error: '当前 EASY 站点不在允许范围内。' } satisfies Qihu360OpenEasyProposalReply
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
      const reply = res[0]?.result as { ok: true } | { ok: false; error: string } | undefined
      if (!reply?.ok) return { ok: false, error: reply?.error || '打开 EASY 提案页失败。' } satisfies Qihu360OpenEasyProposalReply
      await host.focusTab?.(ctx.easyTabId)
      return { ok: true } satisfies Qihu360OpenEasyProposalReply
    }

    return { ok: false, error: '不支持的 360 立案操作。' }
  }
}

import { QIHU360_IPMS_ORIGIN } from './qihu360-ipms-client'
import { createQihu360Requester, type Qihu360Requester } from './qihu360-ipms-transport'
import { QIHU360_PROPOSAL_CHANNEL, type Qihu360ConfirmDelegateReply, type Qihu360OaTaskScope } from '../shared/qihu360-proposal-channel'
import { createSwObservedExecuteScript } from '../telemetry/network/sw-observer'

const qihu360ProposalOaExec = createSwObservedExecuteScript(QIHU360_PROPOSAL_CHANNEL)

const TASK_LIST_FUNC = '0603:000005J9WPJAP0000A63'
const FORM_READ_FUNC = '010501:000005OMRX5WV0000A00'
const ATTACHMENT_LIST_FUNC = '010501:000005PL6C70I0000A00'
const WORKFLOW_INFO_FUNC = '010501:000005K17DGJR0000A00'
const WORKFLOW_SUBMIT_FUNC = '010501:000005OWWN1ID0000A00'
const PATENT_FORM_ID = '000005OYKNNA50000A00'
const CONFIRM_DELEGATE_WORK_ID = '000019QAMOL3H0000A00'

function asText(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' || typeof value === 'boolean') return String(value).trim()
  return ''
}

export function normalize360PersonName(raw: unknown): string {
  return asText(raw)
    .replace(/[（(][^）)]*[）)]\s*$/, '')
    .replace(/\s+/g, '')
}

export function formatDotNetDateTimeShanghai(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw
  const m = /^\/Date\((-?\d+)(?:[+-]\d+)?\)\/$/.exec(raw.trim())
  if (!m) return raw
  const ms = Number(m[1])
  if (!Number.isFinite(ms)) return raw
  const shanghai = new Date(ms + 8 * 3600_000)
  const y = shanghai.getUTCFullYear()
  const mo = String(shanghai.getUTCMonth() + 1).padStart(2, '0')
  const d = String(shanghai.getUTCDate()).padStart(2, '0')
  const hh = String(shanghai.getUTCHours()).padStart(2, '0')
  const mm = String(shanghai.getUTCMinutes()).padStart(2, '0')
  const ss = String(shanghai.getUTCSeconds()).padStart(2, '0')
  const sss = String(shanghai.getUTCMilliseconds()).padStart(3, '0')
  return `${y}-${mo}-${d} ${hh}:${mm}:${ss}.${sss}`
}

function isRec(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function asArray(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value.filter(isRec) : []
}

function guessMimeType(fileName: string, headerType: string): string {
  const cleanHeader = headerType.split(';')[0]?.trim().toLowerCase()
  if (cleanHeader && cleanHeader !== 'application/octet-stream' && !cleanHeader.includes('text/html')) {
    return cleanHeader
  }
  const lower = fileName.toLowerCase()
  if (lower.endsWith('.docx')) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  if (lower.endsWith('.doc')) return 'application/msword'
  if (lower.endsWith('.pdf')) return 'application/pdf'
  if (lower.endsWith('.zip')) return 'application/zip'
  if (lower.endsWith('.pptx')) return 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
  if (lower.endsWith('.xlsx')) return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  return 'application/octet-stream'
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const stride = 0x8000
  for (let off = 0; off < bytes.length; off += stride) {
    binary += String.fromCharCode(...bytes.subarray(off, Math.min(off + stride, bytes.length)))
  }
  return btoa(binary)
}

function looksLikeHtmlLogin(bytes: Uint8Array, contentType: string): boolean {
  if (/text\/html/i.test(contentType)) return true
  const head = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, 128)).trimStart().toLowerCase()
  return head.startsWith('<!doctype html') || head.startsWith('<html')
}

export async function list360OaNewApplicationTasks(
  scope: Qihu360OaTaskScope,
  pageSize = 100,
  signal?: AbortSignal,
  requester?: Qihu360Requester
): Promise<Array<Record<string, unknown>>> {
  const request = requester ?? createQihu360Requester(() => undefined)
  const queryOpt = {
    Mode: 3,
    TableName: '',
    PageIndex: 1,
    PageSize: Math.max(10, Math.min(200, Math.floor(pageSize) || 100)),
    UseProjectField: true,
    FuncCode: null,
    QueryType: '1',
    FixField: null,
    GroupField: null,
    RefFields: null,
    Sort: '',
    SqlMode: 1,
    TableFilter: null,
    ProjectParam: 'Approve02',
  }
  const extraOpt = scope === 'confirm_delegate'
    ? {
        ModuleId: null,
        WorkClass: '02',
        WorkId: CONFIRM_DELEGATE_WORK_ID,
        FlowId: null,
        ApproveState: null,
        SUFixFieldParam: `Approve02_${CONFIRM_DELEGATE_WORK_ID}`,
      }
    : {
        ModuleId: null,
        WorkClass: '02',
        WorkId: null,
        FlowId: null,
        ApproveState: null,
        SUFixFieldParam: 'Approve02',
      }

  const body = new URLSearchParams({
    funcCode: TASK_LIST_FUNC,
    parms: JSON.stringify([JSON.stringify(queryOpt), JSON.stringify(extraOpt)]),
  }).toString()
  const json = await request('/Common/invoke', body, signal, true)
  const rec = isRec(json) ? json : {}
  const rows = asArray(rec.Data)
  if (scope === 'confirm_delegate') return rows
  return rows.filter(r => {
    const wc = typeof r['WORKID.WORKCLASS'] === 'string' ? r['WORKID.WORKCLASS'] : ''
    const memo = typeof r['FINSID.CTASKMEMO'] === 'string' ? r['FINSID.CTASKMEMO'] : ''
    return wc === '02' || /委托|初稿|撰写|修改/.test(memo)
  })
}

export async function read360OaProposalDetail(
  dataId: string,
  signal?: AbortSignal,
  requester?: Qihu360Requester
): Promise<{ detailRow: Record<string, unknown> | null; attachments: Array<Record<string, unknown>> }> {
  const cleanId = dataId.trim()
  if (!cleanId) return { detailRow: null, attachments: [] }
  const request = requester ?? createQihu360Requester(() => undefined)
  const formBody = new URLSearchParams({
    funcCode: FORM_READ_FUNC,
    parms: JSON.stringify([PATENT_FORM_ID, cleanId, '', 'WKFLOW']),
  }).toString()
  const attBody = new URLSearchParams({
    funcCode: ATTACHMENT_LIST_FUNC,
    parms: JSON.stringify(['Patent', cleanId, '', '', false, '', 1]),
  }).toString()

  const [formJson, attJson] = await Promise.all([
    request('/Common/invoke', formBody, signal, true),
    request('/Common/invoke', attBody, signal, true),
  ])
  const formRec = isRec(formJson) ? formJson : {}
  const formData = isRec(formRec.data) ? formRec.data : {}
  const detailRows = asArray(formData.Data)
  const attRec = isRec(attJson) ? attJson : {}
  return {
    detailRow: detailRows[0] ?? null,
    attachments: asArray(attRec.Data),
  }
}

// Self-contained tab-world binary fetch fallback (runs in ISOLATED world inside 360 OA tab).
async function fetch360BinaryInTab(
  url: string,
  origin: string,
  timeoutMs: number
): Promise<{ ok: true; base64: string; contentType: string; size: number } | { ok: false; error: string }> {
  if (location.origin !== origin) return { ok: false, error: '360 OA 标签页已变化。' }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const resp = await fetch(url, { method: 'GET', credentials: 'include', signal: controller.signal })
    if (!resp.ok) return { ok: false, error: `下载 360 附件失败（HTTP ${resp.status}）` }
    const contentType = resp.headers.get('content-type') || ''
    const buf = new Uint8Array(await resp.arrayBuffer())
    if (buf.byteLength === 0) return { ok: false, error: '360 附件内容为空。' }
    if (/text\/html/i.test(contentType)) {
      return { ok: false, error: '360 OA 会话已过期，请重新登录后重试。' }
    }
    const head = new TextDecoder('utf-8', { fatal: false }).decode(buf.subarray(0, 128)).trimStart().toLowerCase()
    if (head.startsWith('<!doctype html') || head.startsWith('<html')) {
      return { ok: false, error: '360 OA 会话已过期，请重新登录后重试。' }
    }
    let binary = ''
    const stride = 0x8000
    for (let off = 0; off < buf.length; off += stride) {
      binary += String.fromCharCode(...buf.subarray(off, Math.min(off + stride, buf.length)))
    }
    return { ok: true, base64: btoa(binary), contentType, size: buf.byteLength }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '下载 360 附件失败。' }
  } finally {
    clearTimeout(timer)
  }
}

export async function download360OaAttachmentBase64(
  fileId: string,
  fileName: string,
  signal?: AbortSignal
): Promise<{ name: string; mimeType: string; base64: string }> {
  const cleanId = fileId.trim()
  if (!cleanId) throw new Error('附件 ID 为空，无法下载。')
  const url = `${QIHU360_IPMS_ORIGIN}/Common/DownloadFile?id=${encodeURIComponent(cleanId)}`
  const TIMEOUT_MS = 60_000

  // 1. Primary path: background fetch with credentials.
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const resp = await fetch(url, { method: 'GET', credentials: 'include', signal: controller.signal })
    if (resp.ok) {
      const contentType = resp.headers.get('content-type') || ''
      const buf = new Uint8Array(await resp.arrayBuffer())
      if (buf.byteLength === 0) throw new Error('360 附件内容为空。')
      if (looksLikeHtmlLogin(buf, contentType)) {
        throw new Error('360 OA 登录态已过期，请先登录 360 OA 后再试。')
      }
      return {
        name: fileName,
        mimeType: guessMimeType(fileName, contentType),
        base64: bytesToBase64(buf),
      }
    }
  } catch (err) {
    if (signal?.aborted) throw new Error('已停止执行')
    if (err instanceof Error && /登录态已过期|附件内容为空/.test(err.message)) throw err
    // Fall through to in-tab ISOLATED world fetch below.
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }

  // 2. Fallback path: open 360 OA tab ISOLATED world same-origin fetch.
  const tabs = await chrome.tabs.query({ url: `${QIHU360_IPMS_ORIGIN}/*` }).catch(() => [])
  const targetTab = tabs.find(t => t.id !== undefined)
  if (!targetTab || targetTab.id === undefined) {
    throw new Error('下载 360 OA 附件失败，且未检测到已打开的 360 OA 标签页。')
  }
  const [injected] = await qihu360ProposalOaExec({
    target: { tabId: targetTab.id, frameIds: [0] },
    world: 'ISOLATED',
    func: fetch360BinaryInTab,
    args: [url, QIHU360_IPMS_ORIGIN, TIMEOUT_MS],
  })
  const res = injected?.result
  if (!res || !res.ok) {
    throw new Error(res?.error || '从 360 OA 标签页下载附件失败。')
  }
  return {
    name: fileName,
    mimeType: guessMimeType(fileName, res.contentType),
    base64: res.base64,
  }
}

export async function read360OaWorkflowInfo(
  wfOInsId: string,
  signal?: AbortSignal
): Promise<Record<string, unknown>> {
  const cleanId = wfOInsId.trim()
  if (!cleanId) return {}
  const request = createQihu360Requester(() => undefined)
  const body = new URLSearchParams({
    funcCode: WORKFLOW_INFO_FUNC,
    parms: JSON.stringify([JSON.stringify({ mode: 3, wfOInsId: cleanId })]),
  }).toString()
  const json = await request('/Common/invoke', body, signal, true)
  return isRec(json) ? json : {}
}

export async function confirm360OaDelegation(params: {
  dataId: string
  wfOInsId: string
  managerNo: string
  caseVolume: string
  easyHandler: string
  fallbackAttorneyName?: string
  signal?: AbortSignal
}): Promise<Qihu360ConfirmDelegateReply> {
  const dataId = params.dataId.trim()
  const wfOInsId = params.wfOInsId.trim()
  const managerNo = params.managerNo.trim()
  const caseVolume = params.caseVolume.trim()
  const easyHandler = params.easyHandler.trim()

  if (!dataId || !wfOInsId || !managerNo) {
    return {
      ok: false,
      pendingVerification: false,
      managerNo,
      caseVolume,
      easyHandler,
      error: '缺少 360 流程参数（dataId / wfOInsId / managerNo），无法确认委托。',
    }
  }
  if (!caseVolume) {
    return {
      ok: false,
      pendingVerification: false,
      managerNo,
      easyHandler,
      error: '未获取到知易通我方文号，无法填写 360 代理机构文号。',
    }
  }
  if (!easyHandler) {
    return {
      ok: false,
      pendingVerification: false,
      managerNo,
      caseVolume,
      error: '未获取到知易通处理人，已拦截确认委托。',
    }
  }

  let wfInfo: Record<string, unknown>
  let detailRow: Record<string, unknown> | null
  try {
    const [wfRes, detailRes] = await Promise.all([
      read360OaWorkflowInfo(wfOInsId, params.signal),
      read360OaProposalDetail(dataId, params.signal),
    ])
    wfInfo = wfRes
    detailRow = detailRes.detailRow
  } catch (err) {
    return {
      ok: false,
      pendingVerification: false,
      managerNo,
      caseVolume,
      easyHandler,
      error: err instanceof Error ? err.message : '读取 360 委托单或流程节点失败。',
    }
  }

  const attorneyName = asText(detailRow?.ATTORNEYNAME) || asText(params.fallbackAttorneyName)
  if (!attorneyName) {
    return {
      ok: false,
      mismatch: true,
      pendingVerification: false,
      managerNo,
      caseVolume,
      easyHandler,
      attorneyName: '',
      error: '360 委托单未填写代理人，已拦截确认委托。',
    }
  }
  if (normalize360PersonName(easyHandler) !== normalize360PersonName(attorneyName)) {
    return {
      ok: false,
      mismatch: true,
      pendingVerification: false,
      managerNo,
      caseVolume,
      easyHandler,
      attorneyName,
      error: `知易通处理人「${easyHandler}」与 360 代理人「${attorneyName}」不一致，已拦截确认委托。`,
    }
  }

  const currentTask = isRec(wfInfo.currentTask) ? wfInfo.currentTask : {}
  const currentTaskName = asText(currentTask.NAME)
  if (currentTaskName !== '代理机构确认撰写委托') {
    if (detailRow && asText(detailRow.OFFICEMNGNO) === caseVolume) {
      return {
        ok: true,
        confirmed: true,
        alreadyConfirmed: true,
        managerNo,
        caseVolume,
        easyHandler,
        attorneyName,
        nextNode: currentTaskName,
      }
    }
    return {
      ok: false,
      pendingVerification: false,
      managerNo,
      caseVolume,
      easyHandler,
      attorneyName,
      error: `360 当前节点为「${currentTaskName || '未知'}」，不是「代理机构确认撰写委托」，无法确认委托。`,
    }
  }

  const currentCmds = asArray(wfInfo.currentCmds)
  const confirmCmd =
    currentCmds.find(c => asText(c.CMDDIS) === '确认委托') ??
    currentCmds.find(c => asText(c.CMDTYPE) === '2' && asText(c.CMDDIS).includes('确认委托'))
  const cmdId = asText(confirmCmd?.ID)
  if (!cmdId) {
    return {
      ok: false,
      pendingVerification: false,
      managerNo,
      caseVolume,
      easyHandler,
      attorneyName,
      error: '360 当前节点未找到「确认委托」提交指令。',
    }
  }

  if (!detailRow) {
    return {
      ok: false,
      pendingVerification: false,
      managerNo,
      caseVolume,
      easyHandler,
      attorneyName,
      error: '未读取到 360 委托单表单数据，已拦截确认委托。',
    }
  }

  const convertedRow: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(detailRow)) {
    convertedRow[k] = formatDotNetDateTimeShanghai(v)
  }
  const workflowName = asText(detailRow.WORKFLOWNAME) || '发明/实用新型申请流程'
  convertedRow.State = 2
  convertedRow.InputModule = 'WkflowTrigger'
  convertedRow.ModifyMemo = `流程当前流程：【${workflowName}】当前节点：【${currentTaskName}】   处理人：世纪恒程(shijihengcheng)`
  convertedRow.TableTrigger = true
  convertedRow.OFFICEMNGNO = caseVolume

  const request = createQihu360Requester(() => undefined)
  const body = new URLSearchParams({
    funcCode: WORKFLOW_SUBMIT_FUNC,
    parms: JSON.stringify([
      JSON.stringify({ TableName: 'PMPATENTMAIN', Data: [convertedRow] }),
      wfOInsId,
      JSON.stringify({ ApprovalState: 2, ApprovalComments: '', CmdId: cmdId, InputTime: '' }),
      null,
    ]),
  }).toString()

  let nextNode = ''
  try {
    const resp = await request('/Common/invoke', body, params.signal, false)
    if (typeof resp === 'string') {
      nextNode = resp.trim()
    } else if (isRec(resp)) {
      const hasError =
        (resp.Error != null && resp.Error !== false && resp.Error !== 0 && resp.Error !== '') ||
        (resp.error != null && resp.error !== false && resp.error !== 0 && resp.error !== '') ||
        resp.success === false ||
        resp.Success === false ||
        resp.isSuccess === false
      if (hasError) {
        return {
          ok: false,
          pendingVerification: true,
          managerNo,
          caseVolume,
          easyHandler,
          attorneyName,
          error: asText(resp.Error || resp.error || resp.Message || resp.msg) || '360 确认委托返回异常。',
        }
      }
      if (typeof resp.data === 'string') nextNode = resp.data.trim()
    }
  } catch (err) {
    return {
      ok: false,
      pendingVerification: true,
      managerNo,
      caseVolume,
      easyHandler,
      attorneyName,
      error: err instanceof Error ? err.message : '360 确认委托请求异常，请先核验。',
    }
  }

  try {
    const afterDetail = await read360OaProposalDetail(dataId, params.signal)
    if (afterDetail.detailRow && asText(afterDetail.detailRow.OFFICEMNGNO) !== caseVolume) {
      return {
        ok: false,
        pendingVerification: true,
        managerNo,
        caseVolume,
        easyHandler,
        attorneyName,
        error: `确认委托后回读 360 代理机构文号不一致（当前：${asText(afterDetail.detailRow.OFFICEMNGNO) || '空'}，预期：${caseVolume}）。`,
      }
    }
  } catch {
    // Best-effort readback; primary submit returned successfully.
  }

  return {
    ok: true,
    confirmed: true,
    managerNo,
    caseVolume,
    easyHandler,
    attorneyName,
    nextNode: nextNode || '代理人撰写初稿',
  }
}

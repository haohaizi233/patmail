import { QIHU360_IPMS_ORIGIN } from './qihu360-ipms-client'
import { createQihu360Requester } from './qihu360-ipms-transport'
import type { Qihu360OaTaskScope } from '../shared/qihu360-proposal-channel'

const TASK_LIST_FUNC = '0603:000005J9WPJAP0000A63'
const FORM_READ_FUNC = '010501:000005OMRX5WV0000A00'
const ATTACHMENT_LIST_FUNC = '010501:000005PL6C70I0000A00'
const PATENT_FORM_ID = '000005OYKNNA50000A00'
const CONFIRM_DELEGATE_WORK_ID = '000019QAMOL3H0000A00'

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
  signal?: AbortSignal
): Promise<Array<Record<string, unknown>>> {
  const request = createQihu360Requester(() => undefined)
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
  signal?: AbortSignal
): Promise<{ detailRow: Record<string, unknown> | null; attachments: Array<Record<string, unknown>> }> {
  const cleanId = dataId.trim()
  if (!cleanId) return { detailRow: null, attachments: [] }
  const request = createQihu360Requester(() => undefined)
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
  const [injected] = await chrome.scripting.executeScript({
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

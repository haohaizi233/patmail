import { buildGetSearchFilesFromFields } from '../api/file-search-params'
import type { RecoveryTransport } from '../recovery/client'
import type { EasyConnectionContext } from '../shared/connection'
import {
  CMB_AUTOMATION_CHANNEL,
  type CmbActiveMailSummary,
  type CmbCrossVerifyTaskInput,
  type CmbExecuteSendReply,
  type CmbExecutionStep,
  type CmbFnReceipt,
  type CmbFnWalProgress,
  type CmbMarkFnReply,
  type CmbOpenEasyMailReply,
  type CmbSendReceipt,
  type CmbSendTaskPayload,
  type CmbSendWalProgress,
  type CmbSubmitFlowWalProgress,
  type CmbSyncWalStatesReply,
} from '../shared/cmb-transfer-channel'
import { isRecord } from '../shared/guards'
import { WorkflowWal } from '../workflow/wal'

const APP_PATH = '/app.html'
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

class CmbFnWal extends WorkflowWal<{ receipt: CmbFnReceipt }, CmbFnWalProgress> {
  protected completed({ receipt }: { receipt: CmbFnReceipt }): boolean {
    return receipt.status === 'marked'
  }
  protected notSent({ receipt }: { receipt: CmbFnReceipt }): boolean {
    return receipt.status === 'failed' && receipt.retryable === true
  }
}

function isCompletedCmbSendStatus(status: CmbSendReceipt['status']): boolean {
  return status === 'submitted' || status === 'in_review' || status === 'draft_saved'
}

class CmbSendWal extends WorkflowWal<{ receipt: CmbSendReceipt }, CmbSendWalProgress> {
  protected completed({ receipt }: { receipt: CmbSendReceipt }): boolean {
    return isCompletedCmbSendStatus(receipt.status)
  }
  protected notSent({ receipt }: { receipt: CmbSendReceipt }): boolean {
    return receipt.status === 'failed' && receipt.writeStarted === false
  }
}

class CmbSubmitFlowWal extends WorkflowWal<{ receipt: CmbSendReceipt }, CmbSubmitFlowWalProgress> {
  protected completed({ receipt }: { receipt: CmbSendReceipt }): boolean {
    return receipt.status === 'submitted' || receipt.status === 'in_review'
  }
  protected notSent({ receipt }: { receipt: CmbSendReceipt }): boolean {
    return receipt.status === 'failed' && receipt.writeStarted === false
  }
}

export interface CmbAutomationHost {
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

function isValidSendTask(value: unknown): value is CmbSendTaskPayload {
  if (!isRecord(value)) return false
  return (
    typeof value.taskKey === 'string' &&
    value.taskKey.trim().length > 0 &&
    typeof value.mailTypeId === 'string' &&
    GUID_RE.test(value.mailTypeId.trim()) &&
    Array.isArray(value.files) &&
    value.files.length > 0 &&
    value.files.every(f => isRecord(f) && typeof f.fileId === 'string' && GUID_RE.test(f.fileId.trim())) &&
    isRecord(value.mailConfig)
  )
}

export function buildCmbCaseSearchParams(caseVolume: string): Record<string, string> {
  const built = buildGetSearchFilesFromFields({ case_volume: caseVolume }, { pageIndex: 1, pageSize: 100 })
  if (!built.ok) return {}
  const params = Object.fromEntries(built.data.entries())
  // Clear default CPC-only filter so Branch 1 can locate 递交文件合并档 across all file classes.
  params.fileclass = ''
  return params
}

/**
 * Injected into EASY tab MAIN world: batch mark files as `FN` (已登回执) via `SaveFileReceiveInfo`.
 * Pure API, zero sleep, readback verification on ambiguous failure. Must stay self-contained.
 */
export async function runCmbEasyMarkFnPageWorld(
  batchKey: string,
  fileIds: string[]
): Promise<CmbMarkFnReply> {
  const WRITE_TIMEOUT_MS = 90_000
  const READ_TIMEOUT_MS = 60_000
  const TOTAL_DEADLINE_MS = 95_000
  const deadlineAt = Date.now() + TOTAL_DEADLINE_MS
  const remainingMs = () => deadlineAt - Date.now()
  const deadlineError = () =>
    Object.assign(new Error('单封招商提审超过 95 秒总时限，已主动中止以防雪崩。'), { nonRetryable: true })
  const steps: CmbExecutionStep[] = []
  const nowIso = () => new Date().toISOString()
  const asRec = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  const asArr = (v: unknown): Record<string, unknown>[] =>
    Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object')) : []
  const asText = (v: unknown): string =>
    typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : ''

  const isBusyText = (msg: string): boolean => /系统繁忙|稍后重试|请稍候|busy/i.test(msg)
  const isRetryableHttp = (status: number): boolean => status === 408 || status === 429 || status >= 500
  const waitMs = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

  const postFormOnce = async (
    ashx: string,
    params: Record<string, string>,
    timeoutMs = WRITE_TIMEOUT_MS
  ): Promise<Record<string, unknown>> => {
    const effectiveTimeout = Math.min(timeoutMs, remainingMs())
    if (effectiveTimeout <= 0) throw deadlineError()
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, effectiveTimeout)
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
      const text = await resp.text()
      if (!resp.ok) {
        throw Object.assign(
          new Error(`EASY 接口 ${ashx} (${params.Call ?? ''}) HTTP ${resp.status}`),
          { retryable: isRetryableHttp(resp.status) }
        )
      }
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
      return json
    } catch (err) {
      if (timedOut) {
        throw Object.assign(new Error(`EASY 接口 ${ashx} (${params.Call ?? ''}) 请求超时`), { retryable: true })
      }
      if (err && typeof err === 'object' && ('nonRetryable' in err || 'retryable' in err)) throw err
      throw Object.assign(err instanceof Error ? err : new Error(String(err)), { retryable: true })
    } finally {
      clearTimeout(timer)
    }
  }

  const postReadForm = async (ashx: string, params: Record<string, string>): Promise<Record<string, unknown>> => {
    let lastErr: unknown
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const json = await postFormOnce(ashx, params, READ_TIMEOUT_MS)
        const ci = asRec(json.ClientInfo)
        if (ci.Status === false) {
          const msg = asText(ci.Message).trim() || `EASY 读取失败 (${params.Call ?? ''})`
          if (isBusyText(msg) && attempt < 3 && remainingMs() > 500) {
            lastErr = new Error(msg)
            await waitMs(250 * attempt)
            continue
          }
          throw Object.assign(new Error(msg), { retryable: isBusyText(msg) })
        }
        return json
      } catch (err) {
        lastErr = err
        const e = err && typeof err === 'object' ? (err as { nonRetryable?: boolean; retryable?: boolean }) : {}
        if (e.nonRetryable || !e.retryable || attempt >= 3 || remainingMs() <= 500) throw err
        await waitMs(250 * attempt)
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(`EASY 读取失败 (${params.Call ?? ''})`)
  }

  const verifySamples = async (): Promise<boolean> => {
    const sample = fileIds.slice(0, 5)
    for (const fid of sample) {
      try {
        const res = await postReadForm('CaseInfo.ashx', {
          Call: 'GetFileReceiveInfo',
          file_id: fid,
          log_pagename: 'FileSearch.aspx',
        })
        const info = asArr(res.FileReceiveInfo)[0]
        if (!info || asText(info.file_status_id).trim().toUpperCase() !== 'FN') return false
      } catch {
        return false
      }
    }
    return sample.length > 0
  }

  let lastMsg = '服务端未返回明确成功回执'
  let lastRejected = false
  let lastNonRetryable = false
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const saveRes = await postFormOnce('CaseInfo.ashx', {
        Call: 'SaveFileReceiveInfo',
        file_id: fileIds.join(';'),
        file_status_id: 'FN',
        file_status: '已登回执',
        sales_date: '',
        forward_date: '',
        cus_receive_date: '',
        cus_receipt_date: '',
        receive_name: '',
        remark: '',
        fileids: '',
        isbatch: 'true',
        log_pagename: 'FileSearch.aspx',
      })
      const ci = asRec(saveRes.ClientInfo)
      if (ci.Result === true && ci.Status !== false) {
        steps.push({ name: '批量标记已登回执(FN)', ok: true, detail: attempt > 1 ? `重试第 ${attempt} 次成功，共 ${fileIds.length} 条` : `共 ${fileIds.length} 条` })
        return {
          ok: true,
          receipt: {
            batchKey,
            fileIds,
            status: 'marked',
            steps,
            finishedAt: nowIso(),
            retryable: false,
          },
        }
      }
      lastMsg = asText(ci.Message).trim() || '服务端未返回明确成功回执'
      if (await verifySamples()) {
        steps.push({ name: '批量标记已登回执(FN)回查', ok: true, detail: `已确认 ${fileIds.length} 条为 FN` })
        return {
          ok: true,
          receipt: {
            batchKey,
            fileIds,
            status: 'marked',
            steps,
            finishedAt: nowIso(),
            retryable: false,
          },
        }
      }
      const isBusy = isBusyText(lastMsg)
      lastRejected = ci.Result === false && ci.Status === false && !isBusy
      if (isBusy && attempt < 3) {
        await waitMs(300 * attempt)
        continue
      }
      break
    } catch (err) {
      lastMsg = err instanceof Error ? err.message : '批量标记 FN 失败'
      const e = err && typeof err === 'object' ? (err as { nonRetryable?: boolean; retryable?: boolean }) : {}
      lastNonRetryable = Boolean(e.nonRetryable)
      if (!lastNonRetryable && (await verifySamples())) {
        steps.push({ name: '批量标记已登回执(FN)回查', ok: true, detail: `已确认 ${fileIds.length} 条为 FN` })
        return {
          ok: true,
          receipt: {
            batchKey,
            fileIds,
            status: 'marked',
            steps,
            finishedAt: nowIso(),
            retryable: false,
          },
        }
      }
      if (!lastNonRetryable && e.retryable && attempt < 3) {
        await waitMs(300 * attempt)
        continue
      }
      break
    }
  }

  steps.push({ name: '批量标记已登回执(FN)', ok: false, detail: lastMsg })
  return {
    ok: false,
    error: lastMsg,
    receipt: {
      batchKey,
      fileIds,
      status: lastNonRetryable || lastRejected ? 'failed' : 'pending_verification',
      steps,
      finishedAt: nowIso(),
      error: lastMsg,
      retryable: lastRejected,
    },
  }
}

/**
 * Injected into EASY tab MAIN world: read-only verify `file_status_id === 'FN'` via `GetFileReceiveInfo`.
 * Pure API, zero sleep. Must stay self-contained.
 */
export async function runCmbEasyVerifyFnPageWorld(
  batchKey: string,
  fileIds: string[]
): Promise<CmbMarkFnReply> {
  const TIMEOUT_MS = 25_000
  const asRec = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  const asArr = (v: unknown): Record<string, unknown>[] =>
    Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object')) : []
  const asText = (v: unknown): string =>
    typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : ''

  const isBusyText = (msg: string): boolean => /系统繁忙|稍后重试|请稍候|busy/i.test(msg)
  const isRetryableHttp = (status: number): boolean => status === 408 || status === 429 || status >= 500
  const waitMs = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

  const postReadForm = async (ashx: string, params: Record<string, string>): Promise<Record<string, unknown>> => {
    let lastErr: unknown
    for (let attempt = 1; attempt <= 3; attempt += 1) {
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
        const text = await resp.text()
        if (!resp.ok) {
          throw Object.assign(new Error(`HTTP ${resp.status}`), { retryable: isRetryableHttp(resp.status) })
        }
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
        // Read endpoints legitimately return ClientInfo.Result=false with Status=true on .66.
        if (ci.Status === false) {
          const msg = asText(ci.Message).trim() || `EASY 读取失败 (${params.Call ?? ''})`
          if (isBusyText(msg) && attempt < 3) {
            lastErr = new Error(msg)
            await waitMs(250 * attempt)
            continue
          }
          throw Object.assign(new Error(msg), { retryable: isBusyText(msg) })
        }
        return json
      } catch (err) {
        lastErr = timedOut ? new Error(`EASY 接口 ${ashx} (${params.Call ?? ''}) 请求超时`) : err
        const e = err && typeof err === 'object' ? (err as { nonRetryable?: boolean; retryable?: boolean }) : {}
        if (e.nonRetryable || (!timedOut && 'retryable' in e && !e.retryable) || attempt >= 3) {
          throw lastErr
        }
        await waitMs(250 * attempt)
      } finally {
        clearTimeout(timer)
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('核验 FN 状态失败。')
  }

  const sample = fileIds.slice(0, 5)
  let markedCount = 0
  try {
    for (const fid of sample) {
      const json = await postReadForm('CaseInfo.ashx', {
        Call: 'GetFileReceiveInfo',
        file_id: fid,
        log_pagename: 'FileSearch.aspx',
      })
      const info = asArr(json.FileReceiveInfo)[0]
      if (info && asText(info.file_status_id).trim().toUpperCase() === 'FN') {
        markedCount += 1
      }
    }
    const allMarked = sample.length > 0 && markedCount === sample.length
    const receipt: CmbFnReceipt = {
      batchKey,
      fileIds,
      status: allMarked ? 'marked' : 'pending_verification',
      steps: [{ name: '核验 FN 状态', ok: allMarked, detail: `${markedCount}/${sample.length} 条为 FN` }],
      finishedAt: new Date().toISOString(),
      retryable: !allMarked && markedCount === 0,
    }
    if (allMarked) return { ok: true, receipt }
    return { ok: false, error: `抽检 ${sample.length} 条中仅 ${markedCount} 条为 FN，请核对原站状态。`, receipt }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '核验 FN 状态失败。' }
  }
}

/**
 * Injected into EASY tab MAIN world: executes one CMB transfer send task end-to-end via pure EASY APIs.
 * Zero DOM automation, zero sleep. Must stay completely self-contained.
 */
export async function runCmbEasySendTaskPageWorld(
  task: CmbSendTaskPayload,
  existingMailId: string,
  caseSearchParams: Record<string, string>
): Promise<CmbExecuteSendReply> {
  const WRITE_TIMEOUT_MS = 90_000
  const READ_TIMEOUT_MS = 60_000
  const TOTAL_DEADLINE_MS = 150_000
  const deadlineAt = Date.now() + TOTAL_DEADLINE_MS
  const remainingMs = () => deadlineAt - Date.now()
  const deadlineError = () =>
    Object.assign(new Error('单封招商发文超过 150 秒总时限，已主动中止以防雪崩。'), { nonRetryable: true })
  const GUID_RE_LOCAL = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  const steps: CmbExecutionStep[] = []
  const nowIso = () => new Date().toISOString()
  let mailId = (existingMailId || '').trim()
  let writeStarted = Boolean(mailId)
  let currentStep = mailId ? '复用已有草稿' : '创建发文草稿'
  let attachmentNames: string[] = []

  const asRec = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  const asArr = (v: unknown): Record<string, unknown>[] =>
    Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object')) : []
  const asText = (v: unknown): string =>
    typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : ''

  const fail = (error: string, status: CmbSendReceipt['status'] = writeStarted ? 'pending_verification' : 'failed'): CmbExecuteSendReply => ({
    ok: false,
    error,
    receipt: {
      taskKey: task.taskKey,
      caseVolume: task.caseVolume,
      status,
      mailId: mailId || undefined,
      steps,
      finishedAt: nowIso(),
      error,
      writeStarted,
      retryable: !writeStarted,
      canResume: Boolean(mailId),
      failedStep: currentStep,
      attachmentNames: attachmentNames.length ? attachmentNames : undefined,
    },
  })

  const isBusyText = (msg: string): boolean => /系统繁忙|稍后重试|请稍候|busy/i.test(msg)
  const isRetryableHttp = (status: number): boolean => status === 408 || status === 429 || status >= 500
  const waitMs = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

  const postFormOnce = async (
    ashx: string,
    params: Record<string, string>,
    timeoutMs = WRITE_TIMEOUT_MS
  ): Promise<Record<string, unknown>> => {
    const effectiveTimeout = Math.min(timeoutMs, remainingMs())
    if (effectiveTimeout <= 0) throw deadlineError()
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, effectiveTimeout)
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
      const text = await resp.text()
      if (!resp.ok) {
        throw Object.assign(
          new Error(`EASY 接口 ${ashx} (${params.Call ?? ''}) HTTP ${resp.status}`),
          { retryable: isRetryableHttp(resp.status) }
        )
      }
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
      return json
    } catch (err) {
      if (timedOut) {
        throw Object.assign(new Error(`EASY 接口 ${ashx} (${params.Call ?? ''}) 请求超时`), { retryable: true })
      }
      if (err && typeof err === 'object' && ('nonRetryable' in err || 'retryable' in err)) throw err
      throw Object.assign(err instanceof Error ? err : new Error(String(err)), { retryable: true })
    } finally {
      clearTimeout(timer)
    }
  }

  const postReadForm = async (ashx: string, params: Record<string, string>): Promise<Record<string, unknown>> => {
    let lastErr: unknown
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const json = await postFormOnce(ashx, params, READ_TIMEOUT_MS)
        const ci = asRec(json.ClientInfo)
        // Read endpoints legitimately return ClientInfo.Result=false with Status=true on .66.
        if (ci.Status === false) {
          const msg = asText(ci.Message).trim() || `EASY 读取失败 (${params.Call ?? ''})`
          if (isBusyText(msg) && attempt < 3 && remainingMs() > 500) {
            lastErr = new Error(msg)
            await waitMs(250 * attempt)
            continue
          }
          throw Object.assign(new Error(msg), { retryable: isBusyText(msg) })
        }
        return json
      } catch (err) {
        lastErr = err
        const e = err && typeof err === 'object' ? (err as { nonRetryable?: boolean; retryable?: boolean }) : {}
        if (e.nonRetryable || !e.retryable || attempt >= 3 || remainingMs() <= 500) throw err
        await waitMs(250 * attempt)
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(`EASY 读取失败 (${params.Call ?? ''})`)
  }

  const extractEmail = (entry: string): string => {
    const m = /<([^<>]+)>/.exec(entry)
    if (m?.[1]?.includes('@')) return m[1].trim().toLowerCase()
    const p = /\(([^()]*)\)/.exec(entry)
    if (p?.[1]?.includes('@')) return p[1].trim().toLowerCase()
    return entry.includes('@') ? entry.replace(/[;；]/g, '').trim().toLowerCase() : ''
  }

  const formatEasyList = (entries: string[]): string => {
    const seen = new Set<string>()
    const out: string[] = []
    for (const raw of entries) {
      const text = raw.trim()
      if (!text) continue
      let name = ''
      let email = ''
      const angle = /^(.*)<([^<>]+)>$/.exec(text)
      if (angle?.[2]?.includes('@')) {
        name = angle[1].trim()
        email = angle[2].trim()
      } else {
        const paren = /^(.*)\(([^()]*)\)$/.exec(text)
        if (paren?.[2]?.includes('@')) {
          name = paren[1].trim()
          email = paren[2].trim()
        } else if (text.includes('@')) {
          email = text.replace(/[;；]/g, '').trim()
        }
      }
      if (!email) continue
      const key = email.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      const displayName = (name || email).replace(/[();；]/g, '').trim()
      const cleanEmail = email.replace(/[();；]/g, '').trim()
      out.push(`${displayName}(${cleanEmail});`)
    }
    return out.join('')
  }

  const decodeHtmlEntities = (raw: string): string => {
    const txt = document.createElement('textarea')
    txt.innerHTML = raw
    return txt.value
  }

  const transformBody = (html: string): string => {
    let next = html
    if (!/<table\b/i.test(next) && /&lt;table\b/i.test(next)) {
      next = decodeHtmlEntities(next)
    }
    const cfg = task.mailConfig
    if (cfg.salutationFrom && cfg.salutationTo) {
      next = next.split(cfg.salutationFrom).join(cfg.salutationTo)
    }
    // Prune HTML table columns whose data rows are completely empty (ignoring the header row).
    const stripCell = (cellHtml: string): string =>
      cellHtml
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;|&#160;|&#x0*a0;/gi, ' ')
        .replace(/[\u00a0\u200b\ufeff]/g, ' ')
        .trim()
    next = next.replace(/<table\b([^>]*)>([\s\S]*?)<\/table>/gi, (fullTable, attrs: string, inner: string) => {
      const rowMatches = [...inner.matchAll(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi)]
      if (rowMatches.length === 0) return fullTable
      const parsedRows = rowMatches.map(m => ({
        raw: m[0],
        cells: [...m[0].matchAll(/<(td|th)\b[^>]*>[\s\S]*?<\/(?:td|th)>/gi)].map(c => c[0]),
      }))
      const colCount = parsedRows[0]?.cells.length ?? 0
      if (colCount <= 1 || parsedRows.some(r => r.cells.length !== colCount)) return fullTable
      const dataRows = parsedRows.length > 1 ? parsedRows.slice(1) : parsedRows
      const keepCol = new Array<boolean>(colCount).fill(false)
      for (let c = 0; c < colCount; c += 1) {
        keepCol[c] = dataRows.some(r => stripCell(r.cells[c]) !== '')
      }
      if (keepCol.every(Boolean) || keepCol.every(k => !k)) return fullTable
      let rebuilt = inner.replace(/<colgroup\b([^>]*)>([\s\S]*?)<\/colgroup>/gi, (fullCg, cgAttrs: string, cgInner: string) => {
        const cols = [...cgInner.matchAll(/<col\b[^>]*\/?>/gi)].map(c => c[0])
        if (cols.length !== colCount) return fullCg
        const keptCols = cols.filter((_, idx) => keepCol[idx]).join('')
        return `<colgroup${cgAttrs}>${keptCols}</colgroup>`
      })
      let rowIdx = 0
      rebuilt = rebuilt.replace(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi, fullRow => {
        const row = parsedRows[rowIdx++]
        if (!row) return fullRow
        const keptCells = row.cells.filter((_, idx) => keepCol[idx]).join('')
        const openTag = /^<tr\b[^>]*>/i.exec(fullRow)?.[0] ?? '<tr>'
        return `${openTag}${keptCells}</tr>`
      })
      return `<table${attrs}>${rebuilt}</table>`
    })
    if (task.replaceReplyText && cfg.replyReplacement) {
      next = next.replace(/请[在按于][^。<\n]*回复[^。<\n]*[。]?/g, cfg.replyReplacement)
    }
    return next
  }

  const formatAttachmentName = (vol: string, desc: string, orig: string): string => {
    const v = vol.trim()
    const d = desc.trim()
    const o = orig.trim()
    if (!v || !d) return o.replace(/;/g, ' ')
    const extMatch = o.match(/(\.[a-z0-9]{1,8})$/i)
    const ext = extMatch ? extMatch[1].toLowerCase() : '.pdf'
    const raw = `${v}-${d}`
      .replace(/;/g, ' ')
      .split('')
      .map(ch => (/[<>:"/\\|?*]/.test(ch) || ch.charCodeAt(0) < 0x20 ? '_' : ch))
      .join('')
      .replace(/^[. ]+|[. ]+$/g, '')
    return `${raw.slice(0, Math.max(10, 180 - ext.length))}${ext}`
  }

  try {
    // 1. Create or reuse draft
    if (mailId) {
      steps.push({ name: '复用已有草稿', ok: true, detail: mailId })
    } else {
      currentStep = '创建发文草稿'
      writeStarted = true
      let createErr = ''
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        // Strict single-attempt invariant on HTTP 502 / timeout / network errors (postFormOnce throws).
        const createRes = await postFormOnce('Notice.ashx', {
          Call: 'MailCustomer',
          _file_ids: task.files.map(f => f.fileId).join(';'),
          _file_names: task.files.map(f => formatAttachmentName(task.caseVolume, f.fileDescription, f.fileName)).join(';'),
          mailstyle: task.files.length > 1 ? '1' : '2',
          mailtype: task.mailTypeId,
          log_pagename: 'FileSearchMail.aspx',
        })
        const objid = asText(createRes.objid).trim()
        if (GUID_RE_LOCAL.test(objid)) {
          mailId = objid
          steps.push({ name: '创建发文草稿', ok: true, detail: attempt > 1 ? `${mailId}（繁忙重试第 ${attempt} 次）` : mailId })
          break
        }
        const ci = asRec(createRes.ClientInfo)
        createErr = asText(ci.Message).trim() || '创建发文草稿未返回有效 objid'
        // Only retry MailCustomer when server explicitly rejected as busy before creating a draft.
        if (ci.Status === false && isBusyText(createErr) && attempt < 3) {
          await waitMs(300 * attempt)
          continue
        }
        steps.push({ name: currentStep, ok: false, detail: createErr })
        return fail(createErr, 'pending_verification')
      }
      if (!mailId) {
        steps.push({ name: currentStep, ok: false, detail: createErr || '创建发文草稿未返回有效 objid' })
        return fail(createErr || '创建发文草稿未返回有效 objid', 'pending_verification')
      }
    }

    // 2. Read draft metadata, mailsets, and current files in parallel
    currentStep = '读取草稿与发件配置'
    const [initRes, infoRes, existingFilesRes] = await Promise.all([
      postReadForm('Mail.ashx', {
        Call: 'MailinfoInit',
        mail_id: mailId,
        case_id: '',
        proc_id: '',
        file_ids: '',
        customer_id: '',
        log_pagename: 'mail.aspx',
      }),
      postReadForm('Mail.ashx', { Call: 'GetMailInfo', mail_id: mailId, log_pagename: 'mail.aspx' }),
      postReadForm('Mail.ashx', {
        Call: 'GetMailFile',
        mail_id: mailId,
        pageIndex: '1',
        pageSize: '100',
        searchKey: '',
        _PK: 'file_id',
        colsel: ';is_ralte_mail;file_name;file_type;upload_user;undefined;upload_time;customer_id;',
        log_pagename: 'mail.aspx',
      }),
    ])
    const infoRow = asArr(infoRes.MailInfo)[0]
    if (!infoRow) {
      steps.push({ name: currentStep, ok: false, detail: 'GetMailInfo 未返回邮件行' })
      return fail('GetMailInfo 未返回邮件行，请核对草稿是否存在。')
    }
    const customerId = asText(infoRow.customer_id).trim()
    const mailsetList = asArr(initRes.mailsettinglist)
    const wantedSender = extractEmail(task.mailConfig.fixedSender)
    const matchedMailset =
      (wantedSender
        ? mailsetList.find(m =>
            asText(m.SMTPFromEmail).toLowerCase() === wantedSender ||
            asText(m.exchange_email).toLowerCase() === wantedSender ||
            asText(m.cn_name).toLowerCase().includes(wantedSender) ||
            asText(m.mail_name).toLowerCase().includes(wantedSender)
          )
        : undefined) ??
      mailsetList.find(m => m.is_default === true || m.is_default === 1 || m.is_default === '1') ??
      mailsetList[0]
    const mailsetId = asText(matchedMailset?.mailset_id).trim() || asText(infoRow.mailset_id).trim()

    let mailSubject = asText(infoRow.mail_subject).trim()
    const emptyResponse = (): Record<string, unknown> => ({})
    // Cap intra-task fan-out to 2 concurrent reads to avoid saturating Chrome's 6-connection origin limit.
    const [caseContactRes, ruleRes] = await Promise.all([
      postReadForm('Mail.ashx', {
        Call: 'GetCaseContact',
        mail_id: mailId,
        log_pagename: 'mail.aspx',
      }),
      !mailSubject
        ? postReadForm('Mail.ashx', { Call: 'GetMailRule', mail_id: mailId, log_pagename: 'mail.aspx' }).catch(emptyResponse)
        : Promise.resolve(emptyResponse()),
    ])
    const [sigRes, sigListRes] = await Promise.all([
      mailsetId
        ? postReadForm('Mail.ashx', { Call: 'GetSignature', mailset_id: mailsetId, log_pagename: 'mail.aspx' }).catch(emptyResponse)
        : Promise.resolve(emptyResponse()),
      task.mailConfig.signatureName.trim()
        ? postReadForm('Login.ashx', {
            Call: 'GetMailSignatureSettingList',
            pageSize: '50',
            pageIndex: '1',
            _PK: 'signature_id',
            searchKey: '',
            colsel: ';sn;signature_name;update_time;is_enabled;',
            log_pagename: 'SignatureInfo.aspx',
          }).catch(emptyResponse)
        : Promise.resolve(emptyResponse()),
    ])
    if (!mailSubject) {
      const ruleSubj = asRec(ruleRes.subject)
      mailSubject = asText(ruleSubj.subject ?? ruleRes.mail_subject).trim()
    }

    let signatureHtml = ''
    let signatureSource = ''
    const wantedSig = task.mailConfig.signatureName.trim()
    if (wantedSig) {
      const sigRows = asArr(sigRes.Signature)
      const hitMailSig =
        sigRows.find(s => asText(s.signature_name).trim() === wantedSig) ??
        sigRows.find(s => asText(s.signature_name).includes(wantedSig))
      if (hitMailSig && asText(hitMailSig.signature_content).trim()) {
        signatureHtml = decodeHtmlEntities(asText(hitMailSig.signature_content))
        signatureSource = 'EASY'
      } else {
        const settingRows = asArr(sigListRes.TableRows)
        const hitSetting =
          settingRows.find(s => asText(s.signature_name).trim() === wantedSig) ??
          settingRows.find(s => asText(s.signature_name).includes(wantedSig))
        const sigId = asText(hitSetting?.signature_id).trim()
        if (sigId) {
          const detailRes = await postReadForm('Login.ashx', {
            Call: 'GetSignatureset',
            signature_id: sigId,
            log_pagename: 'SignatureInfo.aspx',
          }).catch(emptyResponse)
          const content = asText(asArr(detailRes.SignatureInfo)[0]?.signature_content)
          if (content.trim()) {
            const once = decodeHtmlEntities(content)
            signatureHtml = once.includes('&nbsp;') || once.includes('&lt;') ? decodeHtmlEntities(once) : once
            signatureSource = 'EASY'
          }
        }
      }
      if (!signatureHtml) {
        const builtinSig = asText(task.mailConfig.signatureFallbackHtml).trim()
        if (builtinSig) {
          signatureHtml = builtinSig
          signatureSource = '内置兜底'
        }
      }
      if (!signatureHtml) {
        const fallbackMailsetSig = asText(matchedMailset?.Signature).trim()
        if (fallbackMailsetSig) {
          signatureHtml = decodeHtmlEntities(fallbackMailsetSig)
          signatureSource = '发件箱默认'
        }
      }
    }
    steps.push({
      name: '读取草稿与发件配置',
      ok: true,
      detail: wantedSig
        ? `签名：${signatureHtml ? `${wantedSig}${signatureSource && signatureSource !== 'EASY' ? `（${signatureSource}）` : ''}` : '未匹配(保留原正文)'}`
        : '已加载',
    })

    // 3. Branch 1 extra attachment: 递交文件合并档
    const existingMailFiles = asArr(existingFilesRes.TableRows)
    attachmentNames = existingMailFiles.map(f => asText(f.file_name).trim()).filter(Boolean)

    if (task.needAttachments && task.attachmentKeyword && task.caseVolume) {
      const keyword = task.attachmentKeyword.trim()
      const keywordLower = keyword.toLowerCase()
      currentStep = `补挂附件(${keyword})`
      const alreadyAttached = existingMailFiles.some(f => {
        const fn = asText(f.file_name).trim().toLowerCase()
        const ft = asText(f.file_type).trim().toLowerCase()
        return fn.includes(keywordLower) || ft.includes(keywordLower)
      })
      if (alreadyAttached) {
        steps.push({ name: currentStep, ok: true, detail: `草稿已包含「${keyword}」，跳过重复补挂` })
      } else {
        const matchCandidates = (rows: Record<string, unknown>[]): Record<string, unknown>[] => {
          const matched = rows.filter(r => {
            const desc = asText(r.file_desc ?? r.fileDescription).toLowerCase()
            const fname = asText(r.file_name ?? r.fileName).toLowerCase()
            const fid = asText(r.file_id ?? r.fileId).trim()
            return GUID_RE_LOCAL.test(fid) && (desc.includes(keywordLower) || fname.includes(keywordLower))
          })
          const dedup = new Map<string, Record<string, unknown>>()
          for (const row of matched) {
            const fidKey = asText(row.file_id ?? row.fileId).trim().toLowerCase()
            if (!dedup.has(fidKey)) dedup.set(fidKey, row)
          }
          const unique = Array.from(dedup.values())
          if (task.mailConfig.onlyPdf !== false) {
            const pdfOnly = unique.filter(r => asText(r.file_name ?? r.fileName).trim().toLowerCase().endsWith('.pdf'))
            if (pdfOnly.length > 0) return pdfOnly
          }
          return unique
        }

        const allFilesRes = await postReadForm('Mail.ashx', {
          Call: 'GetAllFiles',
          mail_id: mailId,
          pageIndex: '1',
          pageSize: '200',
          _PK: 'file_id',
          colsel: ';case_volume;file_desc;file_name;file_type;upload_time;',
          log_pagename: 'SelectAllFiles.aspx',
        }).catch(emptyResponse)
        let candidates = matchCandidates(asArr(allFilesRes.TableRows ?? allFilesRes.rows))

        if (candidates.length === 0 && caseSearchParams.Call === 'GetSearchFiles') {
          const searchRes = await postReadForm('CaseInfo.ashx', {
            ...caseSearchParams,
            case_volume: task.caseVolume,
          })
          candidates = matchCandidates(asArr(searchRes.rows ?? searchRes.TableRows))
        }

        const extraIds = candidates.map(r => asText(r.file_id ?? r.fileId).trim())
        if (extraIds.length > 0) {
          const extraFormattedNames = candidates.map(r =>
            formatAttachmentName(
              asText(r.case_volume ?? r.caseVolume).trim() || task.caseVolume,
              asText(r.file_desc ?? r.fileDescription).trim() || keyword,
              asText(r.file_name ?? r.fileName).trim()
            )
          )
          const extraFormattedLower = extraFormattedNames.map(n => n.toLowerCase())
          const verifyAttached = async (): Promise<{ confirmed: boolean; latestNames: string[] }> => {
            try {
              const filesCheck = await postReadForm('Mail.ashx', {
                Call: 'GetMailFile',
                mail_id: mailId,
                pageIndex: '1',
                pageSize: '100',
                searchKey: '',
                _PK: 'file_id',
                colsel: ';is_ralte_mail;file_name;file_type;upload_user;undefined;upload_time;customer_id;',
                log_pagename: 'mail.aspx',
              })
              const rows = asArr(filesCheck.TableRows)
              const latestNames = rows.map(f => asText(f.file_name).trim()).filter(Boolean)
              const namesLower = new Set(latestNames.map(n => n.toLowerCase()))
              const idsNow = new Set(rows.map(f => asText(f.file_id).trim().toLowerCase()))
              const matchedByName = extraFormattedLower.every(n => namesLower.has(n))
              const keywordRowCount = rows.filter(f => {
                const fn = asText(f.file_name).trim().toLowerCase()
                const ft = asText(f.file_type).trim().toLowerCase()
                return fn.includes(keywordLower) || ft.includes(keywordLower)
              }).length
              const matchedByCountAndKeyword =
                rows.length >= existingMailFiles.length + extraIds.length && keywordRowCount >= extraIds.length
              const matchedById = extraIds.every(id => idsNow.has(id.toLowerCase()))
              return { confirmed: matchedByName || matchedByCountAndKeyword || matchedById, latestNames }
            } catch {
              return { confirmed: false, latestNames: [] }
            }
          }
          let bindConfirmed = false
          let confirmedNames: string[] = []
          let bindErr = '补挂附件未确认'
          for (let attempt = 1; attempt <= 3; attempt += 1) {
            try {
              const bindRes = await postFormOnce('Mail.ashx', {
                Call: 'InsSelectFiles',
                file_ids: extraIds.join(';'),
                mail_id: mailId,
                file_names: extraFormattedNames.join(';'),
                log_pagename: 'SelectAllFiles.aspx',
              })
              const bindCi = asRec(bindRes.ClientInfo)
              const check = await verifyAttached()
              if (check.confirmed) {
                bindConfirmed = true
                confirmedNames = check.latestNames
                break
              }
              if (bindCi.Status !== false && bindCi.Result === true) {
                // Avoid replaying InsSelectFiles to prevent duplicate inserts; re-read GetMailFile once.
                await waitMs(300)
                const secondCheck = await verifyAttached()
                if (secondCheck.confirmed) {
                  bindConfirmed = true
                  confirmedNames = secondCheck.latestNames
                } else {
                  bindErr = 'InsSelectFiles 返回成功但 GetMailFile 回读未确认目标附件已挂载'
                }
                break
              }
              bindErr = asText(bindCi.Message).trim() || 'InsSelectFiles 补挂附件失败'
              if (isBusyText(bindErr) && attempt < 3) {
                await waitMs(300 * attempt)
                continue
              }
              break
            } catch (err) {
              bindErr = err instanceof Error ? err.message : 'InsSelectFiles 补挂附件失败'
              const e = err && typeof err === 'object' ? (err as { nonRetryable?: boolean; retryable?: boolean }) : {}
              if (e.nonRetryable) break
              const check = await verifyAttached()
              if (check.confirmed) {
                bindConfirmed = true
                confirmedNames = check.latestNames
                break
              }
              if (e.retryable && attempt < 3) {
                await waitMs(300 * attempt)
                continue
              }
              break
            }
          }
          if (!bindConfirmed) {
            steps.push({ name: currentStep, ok: false, detail: bindErr })
            return fail(bindErr)
          }
          attachmentNames = confirmedNames.length
            ? confirmedNames
            : Array.from(new Set([...attachmentNames, ...extraFormattedNames]))
          steps.push({ name: currentStep, ok: true, detail: extraFormattedNames.join('、') || `已追加 ${extraIds.length} 个` })
        } else {
          steps.push({ name: currentStep, ok: true, detail: `案件下暂未查到「${keyword}」，保留原附件` })
        }
      }
    }

    // 4. Build recipients & transform body, then SaveMailInfo
    currentStep = '保存邮件草稿'
    const autoAppendContact = task.mailConfig.autoAppendCaseContact !== false
    const caseContacts = autoAppendContact
      ? asArr(caseContactRes.CaseContact ?? caseContactRes.TableRows ?? caseContactRes.rows)
          .map(r => {
            const name = asText(r.contact_name ?? r.name).trim()
            const email = asText(r.email).trim()
            return email ? `${name}<${email}>` : ''
          })
          .filter(Boolean)
      : []

    if (autoAppendContact && caseContacts.length === 0 && task.mailConfig.fallbackFirstInventor !== false) {
      try {
        let caseId = asText(task.files[0]?.caseId).trim()
        if (!GUID_RE_LOCAL.test(caseId)) {
          const mailCaseRes = await postReadForm('Mail.ashx', {
            Call: 'GetMailCase',
            mail_id: mailId,
            pageIndex: '1',
            pageSize: '10',
            searchKey: '',
            _PK: 'case_id',
            colsel: ';case_volume;case_name;',
            log_pagename: 'mail.aspx',
          }).catch(emptyResponse)
          caseId = asText(asArr(mailCaseRes.TableRows)[0]?.case_id).trim()
        }
        if (GUID_RE_LOCAL.test(caseId)) {
          const patentDataRes = await postReadForm('PatentAction.ashx', {
            Call: 'GetPatentData',
            case_id: caseId,
            log_pagename: 'PatentEdit.aspx',
          }).catch(emptyResponse)
          const firstInv = asRec(asArr(patentDataRes.Inventors)[0])
          const invEmail = asText(firstInv.email).trim()
          const invName = asText(firstInv.cn_name ?? firstInv.inventor_name ?? firstInv.name).trim()
          if (invEmail) {
            caseContacts.push(invName ? `${invName}<${invEmail}>` : invEmail)
            steps.push({ name: '兜底第一发明人邮箱', ok: true, detail: invName ? `${invName}<${invEmail}>` : invEmail })
          }
        }
      } catch {
        // non-fatal fallback
      }
    }

    const mailTo = formatEasyList([task.mailConfig.fixedTo])
    const mailCc = formatEasyList([task.mailConfig.fixedCcFirst, ...caseContacts])
    const mailBcc = formatEasyList([...task.mailConfig.fixedBcc])

    const rawBody = asText(infoRow.mail_body)
    let nextBody = transformBody(rawBody)
    if (signatureHtml && wantedSig && !nextBody.includes(wantedSig)) {
      nextBody = `${nextBody}<div class="patmail-cmb-sig">${signatureHtml}</div>`
    }

    const isZipVal = infoRow.is_zip === true || infoRow.is_zip === 1 || infoRow.is_zip === '1' ? '1' : '0'
    const verifySavedMail = async (): Promise<boolean> => {
      try {
        const check = await postReadForm('Mail.ashx', { Call: 'GetMailInfo', mail_id: mailId, log_pagename: 'mail.aspx' })
        const latest = asArr(check.MailInfo)[0]
        if (!latest) return false
        return asText(latest.mail_to).trim() === mailTo.trim() && asText(latest.mail_cc).trim() === mailCc.trim()
      } catch {
        return false
      }
    }
    let saveConfirmed = false
    let saveErr = 'SaveMailInfo 未返回 Status=true'
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const saveRes = await postFormOnce('Mail.ashx', {
          Call: 'SaveMailInfo',
          mail_id: mailId,
          mail_type: asText(infoRow.mail_type_id).trim() || task.mailTypeId,
          customer_id: customerId,
          mailset_id: mailsetId,
          mail_to: mailTo,
          mail_cc: mailCc,
          mail_bcc: mailBcc,
          mail_subject: mailSubject,
          mail_body: nextBody,
          is_zip: isZipVal,
          zip_pwd: asText(infoRow.zip_pwd),
          renamezip: asText(infoRow.rename_zip),
          reply_date: asText(infoRow.reply_date),
          proc_ids: asText(infoRow.proc_ids),
          express_id: asText(infoRow.express_id),
          message_id: asText(infoRow.message_id),
          subject_desc: asText(infoRow.subject_desc),
          mail_tags: asText(infoRow.mail_tags),
          finish_ctrl_proc: asText(infoRow.finish_ctrl_proc),
          log_pagename: 'mail.aspx',
        })
        const saveCi = asRec(saveRes.ClientInfo)
        if (saveCi.Status === true) {
          saveConfirmed = true
          break
        }
        saveErr = asText(saveCi.Message).trim() || 'SaveMailInfo 未返回 Status=true'
        if (await verifySavedMail()) {
          saveConfirmed = true
          break
        }
        if (isBusyText(saveErr) && attempt < 3) {
          await waitMs(300 * attempt)
          continue
        }
        break
      } catch (err) {
        saveErr = err instanceof Error ? err.message : 'SaveMailInfo 失败'
        const e = err && typeof err === 'object' ? (err as { nonRetryable?: boolean; retryable?: boolean }) : {}
        if (e.nonRetryable) break
        if (await verifySavedMail()) {
          saveConfirmed = true
          break
        }
        if (e.retryable && attempt < 3) {
          await waitMs(300 * attempt)
          continue
        }
        break
      }
    }
    if (!saveConfirmed) {
      steps.push({ name: currentStep, ok: false, detail: saveErr })
      return fail(saveErr)
    }
    steps.push({ name: '保存邮件草稿', ok: true, detail: `To/CC/BCC 已按招商规则写入` })

    // 5. Optional no-approval flow submit (only when FIRST.next === END)
    if (task.submitFlow) {
      currentStep = '提交免审发文流程'
      const flowRes = await postReadForm('Common.ashx', {
        Call: 'GetFlowInfo',
        obj_id: mailId,
        flow_type: 'CO',
        flow_sub_type: '',
        log_pagename: 'IhgFlow.aspx',
      })
      const f = asRec(flowRes.Result)
      if (!asText(f.flow_id).trim()) {
        steps.push({ name: currentStep, ok: true, detail: '未返回流程信息，已保留草稿待人工确认' })
        return {
          ok: true,
          receipt: {
            taskKey: task.taskKey,
            caseVolume: task.caseVolume,
            status: 'draft_saved',
            mailId,
            steps,
            finishedAt: nowIso(),
            writeStarted: true,
            retryable: false,
            attachmentNames: attachmentNames.length ? attachmentNames : undefined,
          },
        }
      }
      const [submitNodesRes, urgencyRes, lastRes] = await Promise.all([
        postReadForm('Common.ashx', {
          Call: 'GetFlowSubmit',
          obj_id: mailId,
          flow_id: asText(f.flow_id),
          flow_type: asText(f.flow_type) || 'CO',
          flow_sub_type: asText(f.flow_sub_type),
          dept_id: asText(f.dept_id),
          dept_full_name: asText(f.dept_full_name),
          status: asText(f.status),
          cur_node_id: asText(f.cur_node_id),
          cur_user_id: asText(f.cur_user_id),
          node_code: asText(f.node_code),
          cn_name: asText(f.cn_name),
          is_skip: asText(f.is_skip),
          is_enabled: asText(f.is_enabled),
          urgency_id: asText(f.urgency_id),
          update_time: asText(f.update_time),
          update_time_dd: asText(f.update_time_dd),
          update_time_mm: asText(f.update_time_mm),
          update_time_ss: asText(f.update_time_ss),
          log_pagename: 'IhgFlow.aspx',
        }),
        postReadForm('Common.ashx', { Call: 'GetUrgencyList', log_pagename: 'IhgFlow.aspx' }),
        postReadForm('Common.ashx', {
          Call: 'GetFlowLastStatus',
          obj_id: mailId,
          flow_type: asText(f.flow_type) || 'CO',
          log_pagename: 'IhgFlow.aspx',
        }),
      ])
      const nodes = asArr(submitNodesRes.Result)
      const current = nodes.find(n => asText(n.node_code).trim().toUpperCase() === 'FIRST')
      const next = current ? nodes.find(n => asText(n.seq).trim() === asText(current.next).trim()) : undefined
      const nextNodeCode = asText(next?.node_code).trim().toUpperCase()
      const isDirectEnd = nextNodeCode === 'END'
      const reviewerId = asText(task.mailConfig.reviewerId).trim()
      const reviewerName = asText(task.mailConfig.reviewerName).trim()
      const canSubmitToReviewer = Boolean(!isDirectEnd && next && reviewerId && reviewerName)

      if (!current || !next || (!isDirectEnd && !canSubmitToReviewer)) {
        steps.push({ name: currentStep, ok: true, detail: '下一节点非免审(END)且未指定复核人，已安全保存为草稿待审核' })
        return {
          ok: true,
          receipt: {
            taskKey: task.taskKey,
            caseVolume: task.caseVolume,
            status: 'draft_saved',
            mailId,
            steps,
            finishedAt: nowIso(),
            writeStarted: true,
            retryable: false,
            attachmentNames: attachmentNames.length ? attachmentNames : undefined,
          },
        }
      }
      const urgencies = asArr(urgencyRes.UrgencyList)
      const defaultUrgency = urgencies.sort((a, b) => (Number(a.seq) || 99) - (Number(b.seq) || 99))[0]
      const effectiveUrgencyId = asText(task.submitUrgencyId).trim() || asText(defaultUrgency?.urgency_id)
      const effectiveRemark = asText(task.submitRemark).trim()
      const lastStatus = asRec(lastRes.last_status)
      if (asText(lastStatus.status).trim() && asText(f.status).trim() && asText(lastStatus.status).trim() !== asText(f.status).trim()) {
        steps.push({ name: currentStep, ok: false, detail: '流程状态已变化，已保留草稿' })
        return fail('流程状态已变化，请打开 EASY 核对后再提交。', 'pending_verification')
      }
      const verifyFlowAdvanced = async (): Promise<boolean> => {
        try {
          const check = await postReadForm('Common.ashx', {
            Call: 'GetFlowInfo',
            obj_id: mailId,
            flow_type: asText(f.flow_type) || 'CO',
            flow_sub_type: '',
            log_pagename: 'IhgFlow.aspx',
          })
          const resNode = asRec(check.Result)
          const code = asText(resNode.node_code).trim().toUpperCase()
          if (isDirectEnd) return code === 'END'
          return (code !== '' && code !== 'FIRST') || asText(resNode.cur_user_id).trim().toLowerCase() === reviewerId.toLowerCase()
        } catch {
          return false
        }
      }
      const submitLabel = isDirectEnd ? '免审发文已提交至 END' : `已提交至复核人「${reviewerName}」`
      // Strict single-attempt on MailSubmit: never blindly replay submit on timeout/502.
      let submitOk = false
      let submitErr = ''
      try {
        const submitRes = await postFormOnce('Mail.ashx', {
          handler: 'Mail.ashx',
          Call: 'MailSubmit',
          f_audit_type_id: 'submit',
          f_next_user_id: isDirectEnd ? '' : reviewerId,
          f_next_user_name: isDirectEnd ? '' : reviewerName,
          f_remark: effectiveRemark,
          f_ep_proc: '',
          f_obj_id: mailId,
          f_cur_status: asText(f.status) || '-1',
          f_status: isDirectEnd ? '5000' : asText(next.status) || '1000',
          f_allow_edit: next.allow_edit ? '1' : '0',
          f_flow_id: asText(f.flow_id),
          f_flow_type: asText(f.flow_type) || 'CO',
          f_flow_sub_type: asText(f.flow_sub_type),
          f_cur_node_id: asText(current.node_id),
          f_cur_node_code: 'FIRST',
          f_next_node_id: asText(next.node_id),
          f_next_node_code: isDirectEnd ? 'END' : nextNodeCode,
          f_list_id: asText(next.list_id),
          f_cur_node: asText(current.node_name_zh_cn),
          pic_user: '',
          int_due_date: '',
          cus_due_date: '',
          leg_due_date: '',
          f_score: '',
          f_is_parallel: '0',
          f_urgency_id: effectiveUrgencyId,
          finishdate: 'false',
          f_cur_proc_status_fd: '',
          f_cur_remark_fd: '',
          f_cur_proc_note_fd: '',
          log_pagename: 'IhgFlow.aspx',
        })
        const subCi = asRec(submitRes.ClientInfo)
        if (subCi.Status === true && subCi.Result === true) {
          submitOk = true
        } else {
          submitErr = asText(subCi.Message).trim() || 'MailSubmit 未返回明确成功回执'
        }
      } catch (err) {
        submitErr = err instanceof Error ? err.message : 'MailSubmit 异常'
      }
      if (!submitOk && (await verifyFlowAdvanced())) {
        steps.push({ name: currentStep, ok: true, detail: `回查确认${submitLabel}` })
        submitOk = true
      } else if (submitOk) {
        steps.push({ name: currentStep, ok: true, detail: submitLabel })
      }
      if (!submitOk) {
        steps.push({ name: currentStep, ok: false, detail: submitErr })
        return fail(submitErr, 'pending_verification')
      }
      const reviewNodeName = asText(next.node_name_zh_cn).trim() || '流程复核'
      return {
        ok: true,
        receipt: {
          taskKey: task.taskKey,
          caseVolume: task.caseVolume,
          status: isDirectEnd ? 'submitted' : 'in_review',
          mailId,
          flowNodeName: isDirectEnd ? '结束' : reviewNodeName,
          steps,
          finishedAt: nowIso(),
          writeStarted: true,
          retryable: false,
          attachmentNames: attachmentNames.length ? attachmentNames : undefined,
        },
      }
    }

    return {
      ok: true,
      receipt: {
        taskKey: task.taskKey,
        caseVolume: task.caseVolume,
        status: 'draft_saved',
        mailId,
        steps,
        finishedAt: nowIso(),
        writeStarted: true,
        retryable: false,
        attachmentNames: attachmentNames.length ? attachmentNames : undefined,
      },
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : '执行招商发文失败。'
    steps.push({ name: currentStep, ok: false, detail: msg })
    return fail(msg)
  }
}

/**
 * Injected into EASY tab MAIN world: read-only verify mail draft & flow status.
 * Pure API, zero sleep. Must stay self-contained.
 */
export async function runCmbEasyVerifySendPageWorld(
  taskKey: string,
  mailId: string
): Promise<CmbExecuteSendReply> {
  const TIMEOUT_MS = 60_000
  const asRec = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  const asArr = (v: unknown): Record<string, unknown>[] =>
    Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object')) : []
  const asText = (v: unknown): string =>
    typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : ''

  const isBusyText = (msg: string): boolean => /系统繁忙|稍后重试|请稍候|busy/i.test(msg)
  const isRetryableHttp = (status: number): boolean => status === 408 || status === 429 || status >= 500
  const waitMs = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

  const postRead = async (ashx: string, params: Record<string, string>): Promise<Record<string, unknown>> => {
    let lastErr: unknown
    for (let attempt = 1; attempt <= 3; attempt += 1) {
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
        const text = await resp.text()
        if (!resp.ok) {
          throw Object.assign(new Error(`HTTP ${resp.status}`), { retryable: isRetryableHttp(resp.status) })
        }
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
        if (ci.Status === false) {
          const msg = asText(ci.Message).trim() || `EASY 读取失败 (${params.Call ?? ''})`
          if (isBusyText(msg) && attempt < 3) {
            lastErr = new Error(msg)
            await waitMs(250 * attempt)
            continue
          }
          throw Object.assign(new Error(msg), { retryable: isBusyText(msg) })
        }
        return json
      } catch (err) {
        lastErr = timedOut ? new Error(`EASY 接口 ${ashx} (${params.Call ?? ''}) 请求超时`) : err
        const e = err && typeof err === 'object' ? (err as { nonRetryable?: boolean; retryable?: boolean }) : {}
        if (e.nonRetryable || (!timedOut && 'retryable' in e && !e.retryable) || attempt >= 3) {
          throw lastErr
        }
        await waitMs(250 * attempt)
      } finally {
        clearTimeout(timer)
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('核验发文状态失败。')
  }

  try {
    const [infoRes, flowRes, filesRes] = await Promise.all([
      postRead('Mail.ashx', { Call: 'GetMailInfo', mail_id: mailId, log_pagename: 'mail.aspx' }),
      postRead('Common.ashx', { Call: 'GetFlowInfo', obj_id: mailId, flow_type: 'CO', flow_sub_type: '', log_pagename: 'IhgFlow.aspx' }),
      postRead('Mail.ashx', {
        Call: 'GetMailFile',
        mail_id: mailId,
        pageIndex: '1',
        pageSize: '100',
        searchKey: '',
        _PK: 'file_id',
        colsel: ';is_ralte_mail;file_name;file_type;upload_user;undefined;upload_time;customer_id;',
        log_pagename: 'mail.aspx',
      }),
    ])
    const row = asArr(infoRes.MailInfo)[0]
    if (!row) {
      return {
        ok: false,
        error: '原站未查到该发文草稿，可能已删除。',
        receipt: {
          taskKey,
          caseVolume: '',
          status: 'failed',
          mailId,
          steps: [{ name: '核验草稿', ok: false, detail: '原站无记录' }],
          finishedAt: new Date().toISOString(),
          retryable: true,
          writeStarted: false,
        },
      }
    }
    const flow = asRec(flowRes.Result)
    const nodeCode = asText(flow.node_code).trim().toUpperCase()
    const flowNodeName = asText(flow.node_name_zh_cn).trim()
    const flowStatus = Number(flow.status)
    const sendTime = asText(row.send_time).trim()
    const files = asArr(filesRes.TableRows).map(f => asText(f.file_name).trim()).filter(Boolean)
    const isEnded =
      nodeCode === 'END' || flowStatus === 5000 || flowStatus === 99999 || flowNodeName === '结束' || Boolean(sendTime)
    const isInReview =
      !isEnded &&
      ((Number.isFinite(flowStatus) && flowStatus > 0) ||
        (Boolean(asText(flow.cur_node_id).trim()) &&
          nodeCode !== 'FIRST' &&
          !/^(启动流程|拟稿|草稿)$/.test(flowNodeName)))
    const hasEmptyTableColumn = (rawHtml: string): boolean => {
      let html = rawHtml
      if (!/<table\b/i.test(html) && /&lt;table\b/i.test(html)) {
        const txt = document.createElement('textarea')
        txt.innerHTML = html
        html = txt.value
      }
      const stripCell = (cellHtml: string): string =>
        cellHtml
          .replace(/<[^>]+>/g, '')
          .replace(/&nbsp;|&#160;|&#x0*a0;/gi, ' ')
          .replace(/[\u00a0\u200b\ufeff]/g, ' ')
          .trim()
      const tables = [...html.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi)]
      for (const tbl of tables) {
        const rowMatches = [...tbl[1].matchAll(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi)]
        if (rowMatches.length === 0) continue
        const parsedRows = rowMatches.map(m =>
          [...m[0].matchAll(/<(td|th)\b[^>]*>[\s\S]*?<\/(?:td|th)>/gi)].map(c => c[0])
        )
        const colCount = parsedRows[0]?.length ?? 0
        if (colCount <= 1 || parsedRows.some(r => r.length !== colCount)) continue
        const dataRows = parsedRows.length > 1 ? parsedRows.slice(1) : parsedRows
        let anyFilled = false
        let anyEmpty = false
        for (let c = 0; c < colCount; c += 1) {
          if (dataRows.some(r => stripCell(r[c]) !== '')) anyFilled = true
          else anyEmpty = true
        }
        if (anyFilled && anyEmpty) return true
      }
      return false
    }
    if (!isEnded && !isInReview && hasEmptyTableColumn(asText(row.mail_body))) {
      return {
        ok: false,
        error: '草稿已创建但尚未应用招商正文/收件人规则（仍含空列），请点击「续传」补全。',
        receipt: {
          taskKey,
          caseVolume: '',
          status: 'pending_verification',
          mailId,
          flowNodeName: flowNodeName || '草稿',
          steps: [
            { name: '核验草稿', ok: false, detail: '检测到未删空的表格列（草稿尚未完成招商模板保存）' },
            { name: '核验流程节点', ok: true, detail: `当前节点：${flowNodeName || nodeCode || '草稿'}` },
          ],
          finishedAt: new Date().toISOString(),
          writeStarted: true,
          retryable: false,
          canResume: true,
          attachmentNames: files.length ? files : undefined,
        },
      }
    }
    const verifiedStatus: CmbSendReceipt['status'] = isEnded ? 'submitted' : isInReview ? 'in_review' : 'draft_saved'
    const resolvedNodeName = isEnded ? '结束' : isInReview ? flowNodeName || '流程复核' : flowNodeName || '草稿'
    return {
      ok: true,
      receipt: {
        taskKey,
        caseVolume: '',
        status: verifiedStatus,
        mailId,
        flowNodeName: resolvedNodeName,
        ...(sendTime ? { sendTime } : {}),
        steps: [
          { name: '核验草稿', ok: true, detail: `附件 ${files.length} 个` },
          {
            name: '核验流程节点',
            ok: true,
            detail: isEnded
              ? `已办结(${resolvedNodeName})${sendTime ? ` · ${sendTime}` : ''}`
              : isInReview
                ? `审核中(${resolvedNodeName})`
                : `当前节点：${resolvedNodeName}`,
          },
        ],
        finishedAt: new Date().toISOString(),
        writeStarted: true,
        retryable: false,
        canResume: !isEnded && !isInReview,
        attachmentNames: files.length ? files : undefined,
      },
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '核验发文状态失败。' }
  }
}

/**
 * Injected into EASY tab MAIN world: read-only check whether mail_id drafts still exist.
 * Returns 'deleted' ONLY on explicit HTTP 200 + IsLogin!==false + Status!==false + empty MailInfo.
 * Any network/timeout/login/server error safely returns 'unknown'. Must stay self-contained.
 */
export async function runCmbEasyCheckMailIdsExistPageWorld(
  mailIds: string[]
): Promise<Record<string, 'exists' | 'deleted' | 'unknown'>> {
  const TIMEOUT_MS = 15_000
  const GUID_RE_LOCAL = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  const asRec = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  const uniqueIds = Array.from(new Set(mailIds.map(id => id.trim()).filter(id => GUID_RE_LOCAL.test(id))))
  const results: Record<string, 'exists' | 'deleted' | 'unknown'> = {}
  const checkOne = async (mailId: string): Promise<'exists' | 'deleted' | 'unknown'> => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
    try {
      const resp = await fetch('/AjaxServers/Mail.ashx', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: new URLSearchParams({ Call: 'GetMailInfo', mail_id: mailId, log_pagename: 'mail.aspx' }).toString(),
        signal: controller.signal,
      })
      if (!resp.ok) return 'unknown'
      const text = await resp.text()
      let json: Record<string, unknown>
      try {
        json = asRec(JSON.parse(text))
      } catch {
        return 'unknown'
      }
      const ci = asRec(json.ClientInfo)
      if (ci.IsLogin === false || ci.Status === false) return 'unknown'
      const rows = Array.isArray(json.MailInfo) ? json.MailInfo : null
      if (rows && rows.length > 0) return 'exists'
      return 'deleted'
    } catch {
      return 'unknown'
    } finally {
      clearTimeout(timer)
    }
  }
  await Promise.all(
    uniqueIds.map(async mailId => {
      results[mailId] = await checkOne(mailId)
    })
  )
  return results
}

/**
 * Injected into EASY tab MAIN world: read-only cross-verification against EASY `Getmaildraft`
 * and `Getmaillist` so a new machine/operator never duplicates an existing draft or submitted mail.
 * Must stay completely self-contained.
 */
export async function runCmbEasyCrossVerifyMailsPageWorld(input: {
  customerName: string
  createStartDate: string
  tasks: CmbCrossVerifyTaskInput[]
}): Promise<
  Record<
    string,
    {
      status: 'submitted' | 'in_review' | 'draft_saved'
      mailId: string
      flowNodeName?: string
      sendTime?: string
      detail: string
      finishedAt: string
    }
  >
> {
  const TIMEOUT_MS = 20_000
  const CONCURRENCY = 6
  const GUID_RE_LOCAL = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  const asRec = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  const asArr = (v: unknown): Record<string, unknown>[] =>
    Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object')) : []
  const asText = (v: unknown): string =>
    typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : ''
  const norm = (s: string): string => s.trim().toLowerCase()
  const escXml = (s: string): string =>
    s.replace(/&/g, '&amp;amp;').replace(/</g, '').replace(/>/g, '')

  const postMailList = async (params: Record<string, string>): Promise<Record<string, unknown> | null> => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
    try {
      const resp = await fetch('/AjaxServers/Mail.ashx', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: new URLSearchParams(params).toString(),
        signal: controller.signal,
      })
      if (!resp.ok) return null
      const json = asRec(JSON.parse(await resp.text()))
      const ci = asRec(json.ClientInfo)
      if (ci.IsLogin === false || ci.Status === false) return null
      return json
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  const buildMailListElement = (fields: { customerName?: string; caseVolume?: string; createStart?: string }): string => {
    const tags: Array<[string, string]> = [
      ['customer_name', escXml(fields.customerName ?? '')],
      ['case_volume', escXml(fields.caseVolume ?? '')],
      ['mail_type', ''],
      ['mail_type_text', ''],
      ['mail_subject', ''],
      ['mail_to', ''],
      ['subject_desc', ''],
      ['mail_cc', ''],
      ['mail_bcc', ''],
      ['audit_user_id', ''],
      ['audit_user_id_text', ''],
      ['txtstartday', ''],
      ['txtendday', ''],
      ['activity', ''],
      ['auditstartday', ''],
      ['auditendday', ''],
      ['create_starttime', escXml(fields.createStart ?? '')],
      ['create_endtime', ''],
      ['is_conclude', ''],
      ['create_user', ''],
      ['send_mail', ''],
    ]
    return tags.map(([k, v]) => `&lt;${k}&gt;${v}&lt;/${k}&gt;`).join('')
  }

  const tasks = Array.isArray(input.tasks) ? input.tasks : []
  if (!tasks.length) return {}

  const fetchDrafts = async (): Promise<Record<string, unknown>[]> => {
    const rows: Record<string, unknown>[] = []
    for (let page = 1; page <= 3; page += 1) {
      const json = await postMailList({
        Call: 'Getmaildraft',
        searchKey: '',
        pageIndex: String(page),
        pageSize: '200',
        _PK: 'mail_id',
        colsel: ';mail_id;case_volume;mail_subject;mail_type;customer_name;create_time;',
        log_pagename: 'maildraft.aspx',
      })
      const batch = asArr(json?.TableRows)
      if (!batch.length) break
      rows.push(...batch)
      const total = Number(json?.TableRowsCount ?? 0)
      if ((Number.isFinite(total) && total > 0 && rows.length >= total) || batch.length < 200) break
    }
    return rows
  }

  const fetchMailListRows = async (): Promise<Record<string, unknown>[]> => {
    const customer = input.customerName.trim()
    if (customer) {
      const fallbackStart = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10)
      const startDate = input.createStartDate.trim() || fallbackStart
      const pageSize = 200
      const first = await postMailList({
        Call: 'Getmaillist',
        Element: buildMailListElement({ customerName: customer, createStart: startDate }),
        pageIndex: '1',
        pageSize: String(pageSize),
        _PK: 'mail_id',
        colsel: ';mail_id;case_volume;mail_subject;mail_type;customer_name;node_name;create_time;send_time;',
        log_pagename: 'maillist.aspx',
      })
      const collected = asArr(first?.TableRows)
      const total = Number(first?.TableRowsCount ?? 0)
      const totalPages = Number.isFinite(total) && total > 0 ? Math.min(5, Math.ceil(total / pageSize)) : 1
      if (totalPages > 1) {
        const extra = await Promise.all(
          Array.from({ length: totalPages - 1 }, (_, i) =>
            postMailList({
              Call: 'Getmaillist',
              Element: buildMailListElement({ customerName: customer, createStart: startDate }),
              pageIndex: String(i + 2),
              pageSize: String(pageSize),
              _PK: 'mail_id',
              colsel: ';mail_id;case_volume;mail_subject;mail_type;customer_name;node_name;create_time;send_time;',
              log_pagename: 'maillist.aspx',
            })
          )
        )
        for (const res of extra) {
          const batch = asArr(res?.TableRows)
          if (batch.length) collected.push(...batch)
        }
      }
      return collected
    }
    const uniqueVolumes = Array.from(new Set(tasks.map(t => t.caseVolume.trim()).filter(Boolean)))
    const collected: Record<string, unknown>[] = []
    let idx = 0
    const workers = new Array(Math.min(CONCURRENCY, uniqueVolumes.length)).fill(0).map(async () => {
      while (idx < uniqueVolumes.length) {
        const cur = uniqueVolumes[idx++]
        const json = await postMailList({
          Call: 'Getmaillist',
          Element: buildMailListElement({ caseVolume: cur }),
          pageIndex: '1',
          pageSize: '50',
          _PK: 'mail_id',
          colsel: ';mail_id;case_volume;mail_subject;mail_type;customer_name;node_name;create_time;send_time;',
          log_pagename: 'maillist.aspx',
        })
        const batch = asArr(json?.TableRows)
        if (batch.length) collected.push(...batch)
      }
    })
    await Promise.all(workers)
    return collected
  }

  const [draftRows, listRows] = await Promise.all([fetchDrafts(), fetchMailListRows()])

  const escapedRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const matchesTask = (row: Record<string, unknown>, task: CmbCrossVerifyTaskInput): boolean => {
    const vol = norm(task.caseVolume)
    if (!vol) return false
    const rowVol = norm(asText(row.case_volume))
    const subject = norm(asText(row.mail_subject))
    const volMatched =
      rowVol === vol ||
      rowVol.includes(vol) ||
      new RegExp(`(^|[^a-z0-9])${escapedRe(vol)}([^a-z0-9]|$)`, 'i').test(subject)
    if (!volMatched) return false
    const rowType = norm(asText(row.mail_type))
    const taskType = norm(task.mailTypeName)
    if (taskType && rowType && (rowType === taskType || rowType.includes(taskType) || taskType.includes(rowType))) {
      return true
    }
    const descs = Array.isArray(task.fileDescriptions) ? task.fileDescriptions.map(norm).filter(d => d.length >= 4) : []
    if (descs.length > 0 && descs.some(d => subject.includes(d))) {
      return true
    }
    return false
  }

  const statusRank = (s: 'submitted' | 'in_review' | 'draft_saved'): number =>
    s === 'submitted' ? 3 : s === 'in_review' ? 2 : 1
  const draftIdSet = new Set(draftRows.map(r => norm(asText(r.mail_id))).filter(Boolean))

  type CandidateHit = {
    status: 'submitted' | 'in_review' | 'draft_saved'
    mailId: string
    flowNodeName?: string
    sendTime?: string
    createTime?: string
    detail: string
    finishedAt: string
  }
  type ResolvedHit = CandidateHit & {
    activeMail?: CmbActiveMailSummary
  }

  const candidatesByTask = new Map<string, Map<string, CandidateHit>>()
  const recordHit = (
    taskKey: string,
    status: 'submitted' | 'in_review' | 'draft_saved',
    mailId: string,
    detail: string,
    rawTime: string,
    flowNodeName?: string,
    sendTime?: string,
    createTime?: string
  ) => {
    if (!GUID_RE_LOCAL.test(mailId)) return
    const normId = norm(mailId)
    let taskMap = candidatesByTask.get(taskKey)
    if (!taskMap) {
      taskMap = new Map<string, CandidateHit>()
      candidatesByTask.set(taskKey, taskMap)
    }
    const prev = taskMap.get(normId)
    const finishedAt = rawTime ? rawTime : new Date().toISOString()
    if (prev && statusRank(prev.status) > statusRank(status)) return
    if (prev && statusRank(prev.status) === statusRank(status) && prev.finishedAt.localeCompare(finishedAt) >= 0) return
    taskMap.set(normId, {
      status,
      mailId,
      ...(flowNodeName ? { flowNodeName } : {}),
      ...(sendTime ? { sendTime } : {}),
      ...(createTime ? { createTime } : {}),
      detail,
      finishedAt,
    })
  }

  for (const row of listRows) {
    const mailId = asText(row.mail_id).trim()
    if (!GUID_RE_LOCAL.test(mailId)) continue
    const isInDraftBox = draftIdSet.has(norm(mailId))
    const nodeName = asText(row.node_name).trim()
    const sendTime = asText(row.send_time).trim()
    const createTime = asText(row.create_time).trim()
    let status: 'submitted' | 'in_review' | 'draft_saved'
    let flowNodeName: string
    let detail: string
    if (isInDraftBox || !nodeName || /^(启动流程|拟稿|草稿)$|草稿|拟稿/i.test(nodeName)) {
      status = 'draft_saved'
      flowNodeName = nodeName || '草稿'
      detail = isInDraftBox ? '原站发文草稿箱命中' : `原站发文列表命中（${flowNodeName}）`
    } else if (nodeName === '结束' || /^end$/i.test(nodeName) || Boolean(sendTime)) {
      status = 'submitted'
      flowNodeName = nodeName || '结束'
      detail = `原站发文列表命中（${flowNodeName}${sendTime ? ` · ${sendTime}` : ''}）`
    } else {
      status = 'in_review'
      flowNodeName = nodeName
      detail = `原站发文列表命中（审核中：${flowNodeName}）`
    }
    const rawTime = sendTime || createTime
    for (const task of tasks) {
      if (matchesTask(row, task)) {
        recordHit(task.taskKey, status, mailId, detail, rawTime, flowNodeName, sendTime || undefined, createTime || undefined)
      }
    }
  }

  for (const row of draftRows) {
    const mailId = asText(row.mail_id).trim()
    if (!GUID_RE_LOCAL.test(mailId)) continue
    const createTime = asText(row.create_time).trim()
    const detail = '原站发文草稿箱命中'
    for (const task of tasks) {
      if (matchesTask(row, task)) {
        recordHit(task.taskKey, 'draft_saved', mailId, detail, createTime, '草稿', undefined, createTime || undefined)
      }
    }
  }

  // Secondary check: EASY Getmaillist may show node_name="流程复核" with send_time=""
  // even when GetFlowInfo.status === 5000 (flow already ended per mail.js / IhgFlow.js).
  const reviewMailIdSet = new Set<string>()
  for (const taskMap of candidatesByTask.values()) {
    for (const hit of taskMap.values()) {
      if (hit.status === 'in_review') reviewMailIdSet.add(hit.mailId)
    }
  }
  const reviewMailIds = Array.from(reviewMailIdSet)
  if (reviewMailIds.length > 0) {
    const postFlowInfo = async (mailId: string): Promise<Record<string, unknown> | null> => {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
      try {
        const resp = await fetch('/AjaxServers/Common.ashx', {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            'X-Requested-With': 'XMLHttpRequest',
          },
          body: new URLSearchParams({
            Call: 'GetFlowInfo',
            obj_id: mailId,
            flow_type: 'CO',
            flow_sub_type: '',
            log_pagename: 'IhgFlow.aspx',
          }).toString(),
          signal: controller.signal,
        })
        if (!resp.ok) return null
        const json = asRec(JSON.parse(await resp.text()))
        const ci = asRec(json.ClientInfo)
        if (ci.IsLogin === false || ci.Status === false) return null
        return asRec(json.Result)
      } catch {
        return null
      } finally {
        clearTimeout(timer)
      }
    }

    const flowByMailId = new Map<string, Record<string, unknown>>()
    let fIdx = 0
    const flowWorkers = new Array(Math.min(CONCURRENCY, reviewMailIds.length)).fill(0).map(async () => {
      while (fIdx < reviewMailIds.length) {
        const mid = reviewMailIds[fIdx++]
        const res = await postFlowInfo(mid)
        if (res) flowByMailId.set(mid, res)
      }
    })
    await Promise.all(flowWorkers)

    for (const taskMap of candidatesByTask.values()) {
      for (const [normId, hit] of taskMap.entries()) {
        if (hit.status !== 'in_review') continue
        const f = flowByMailId.get(hit.mailId)
        if (!f) continue
        const fStatus = Number(f.status)
        const fCode = asText(f.node_code).trim().toUpperCase()
        const fName = asText(f.node_name_zh_cn).trim()
        if (fCode === 'END' || fStatus === 5000 || fStatus === 99999 || fName === '结束') {
          taskMap.set(normId, {
            ...hit,
            status: 'submitted',
            flowNodeName: '结束',
            detail: '原站核验命中（流程已完成）',
          })
        } else if ((Number.isFinite(fStatus) && fStatus <= 0) || fCode === 'FIRST') {
          taskMap.set(normId, {
            ...hit,
            status: 'draft_saved',
            flowNodeName: fName || '草稿',
            detail: `原站核验命中（${fName || '草稿'}）`,
          })
        }
      }
    }
  }

  const matches: Record<string, ResolvedHit> = {}
  for (const [taskKey, taskMap] of candidatesByTask.entries()) {
    const unique = [...taskMap.values()]
    if (!unique.length) continue
    const primary = unique
      .slice()
      .sort((a, b) => statusRank(b.status) - statusRank(a.status) || b.finishedAt.localeCompare(a.finishedAt))[0]
    if (primary.status !== 'submitted') {
      matches[taskKey] = { ...primary }
      continue
    }
    const primaryId = norm(primary.mailId)
    const unended = unique
      .filter(c => norm(c.mailId) !== primaryId && c.status !== 'submitted')
      .sort((a, b) => {
        const aTime = a.createTime || a.finishedAt || ''
        const bTime = b.createTime || b.finishedAt || ''
        return bTime.localeCompare(aTime) || statusRank(b.status) - statusRank(a.status)
      })
    const latest = unended[0]
    if (latest) {
      matches[taskKey] = {
        ...primary,
        activeMail: {
          mailId: latest.mailId,
          status: latest.status === 'draft_saved' ? 'draft_saved' : 'in_review',
          ...(latest.flowNodeName ? { flowNodeName: latest.flowNodeName } : {}),
          ...(latest.createTime ? { createTime: latest.createTime } : {}),
          ...(latest.detail ? { detail: latest.detail } : {}),
        },
      }
    } else {
      matches[taskKey] = { ...primary }
    }
  }

  return matches
}

/**
 * Injected into EASY shell tab MAIN world to open a mail draft inside `AddBusinessTab`.
 * Must stay self-contained.
 */
export function runCmbEasyOpenMailTabPageWorld(
  mailId: string,
  title: string
): { ok: true } | { ok: false; error: string } {
  try {
    const cleanId = mailId.trim()
    if (!cleanId) return { ok: false, error: '缺少 mail_id，无法打开发文页。' }
    const topRec = (window.top ?? window) as unknown as Record<string, unknown>
    const curRec = window as unknown as Record<string, unknown>
    const win = typeof topRec.AddBusinessTab === 'function' ? topRec : curRec
    if (typeof win.AddBusinessTab !== 'function') {
      return { ok: false, error: '当前 EASY 页面不是主工作台框架，无法打开内部发文标签页。' }
    }
    const url = `Forms/mail/mail.aspx?objid=${encodeURIComponent(cleanId)}`
    const tabTitle = title.trim() ? `招商发文 · ${title.trim()}` : '招商发文草稿'
    ;(win.AddBusinessTab as (id: string, tabTitle: string, targetUrl: string) => void)(`mail_${cleanId}`, tabTitle, url)
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '打开 EASY 发文页失败。' }
  }
}

/**
 * Injected into EASY tab MAIN world: submits an already-saved mail draft's flow.
 * Pure API, zero sleep, single-attempt MailSubmit with readback verification. Must stay self-contained.
 */
export async function runCmbEasySubmitFlowPageWorld(params: {
  taskKey: string
  mailId: string
  caseVolume: string
  reviewerId: string
  reviewerName: string
  urgencyId: string
  remark: string
}): Promise<CmbExecuteSendReply> {
  const WRITE_TIMEOUT_MS = 90_000
  const READ_TIMEOUT_MS = 60_000
  const TOTAL_DEADLINE_MS = 95_000
  const deadlineAt = Date.now() + TOTAL_DEADLINE_MS
  const remainingMs = () => deadlineAt - Date.now()
  const deadlineError = () =>
    Object.assign(new Error('单封招商提审超过 95 秒总时限，已主动中止以防雪崩。'), { nonRetryable: true })
  const steps: CmbExecutionStep[] = []
  const nowIso = () => new Date().toISOString()
  const mailId = (params.mailId || '').trim()
  const reviewerId = (params.reviewerId || '').trim()
  const reviewerName = (params.reviewerName || '').trim()
  const requestedUrgencyId = (params.urgencyId || '').trim()
  const remark = (params.remark || '').trim()
  let writeStarted = false

  const asRec = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  const asArr = (v: unknown): Record<string, unknown>[] =>
    Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object')) : []
  const asText = (v: unknown): string =>
    typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : ''

  const isBusyText = (msg: string): boolean => /系统繁忙|稍后重试|请稍候|busy/i.test(msg)
  const isRetryableHttp = (status: number): boolean => status === 408 || status === 429 || status >= 500
  const waitMs = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

  const fail = (error: string, status: CmbSendReceipt['status'] = writeStarted ? 'pending_verification' : 'failed'): CmbExecuteSendReply => ({
    ok: false,
    error,
    receipt: {
      taskKey: params.taskKey,
      caseVolume: params.caseVolume,
      status,
      mailId: mailId || undefined,
      steps,
      finishedAt: nowIso(),
      error,
      writeStarted,
      retryable: !writeStarted,
      canResume: Boolean(mailId),
      failedStep: '提交发文流程',
    },
  })

  const postFormOnce = async (
    ashx: string,
    bodyParams: Record<string, string>,
    timeoutMs = WRITE_TIMEOUT_MS
  ): Promise<Record<string, unknown>> => {
    const effectiveTimeout = Math.min(timeoutMs, remainingMs())
    if (effectiveTimeout <= 0) throw deadlineError()
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, effectiveTimeout)
    try {
      const resp = await fetch(`/AjaxServers/${ashx}`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: new URLSearchParams(bodyParams).toString(),
        signal: controller.signal,
      })
      const text = await resp.text()
      if (!resp.ok) {
        throw Object.assign(
          new Error(`EASY 接口 ${ashx} (${bodyParams.Call ?? ''}) HTTP ${resp.status}`),
          { retryable: isRetryableHttp(resp.status) }
        )
      }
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
      return json
    } catch (err) {
      if (timedOut) {
        throw Object.assign(new Error(`EASY 接口 ${ashx} (${bodyParams.Call ?? ''}) 请求超时`), { retryable: true })
      }
      if (err && typeof err === 'object' && ('nonRetryable' in err || 'retryable' in err)) throw err
      throw Object.assign(err instanceof Error ? err : new Error(String(err)), { retryable: true })
    } finally {
      clearTimeout(timer)
    }
  }

  const postReadForm = async (ashx: string, bodyParams: Record<string, string>): Promise<Record<string, unknown>> => {
    let lastErr: unknown
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const json = await postFormOnce(ashx, bodyParams, READ_TIMEOUT_MS)
        const ci = asRec(json.ClientInfo)
        if (ci.Status === false) {
          const msg = asText(ci.Message).trim() || `EASY 读取失败 (${bodyParams.Call ?? ''})`
          if (isBusyText(msg) && attempt < 3 && remainingMs() > 500) {
            lastErr = new Error(msg)
            await waitMs(250 * attempt)
            continue
          }
          throw Object.assign(new Error(msg), { retryable: isBusyText(msg) })
        }
        return json
      } catch (err) {
        lastErr = err
        const e = err && typeof err === 'object' ? (err as { nonRetryable?: boolean; retryable?: boolean }) : {}
        if (e.nonRetryable || !e.retryable || attempt >= 3 || remainingMs() <= 500) throw err
        await waitMs(250 * attempt)
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(`EASY 读取失败 (${bodyParams.Call ?? ''})`)
  }

  try {
    const flowRes = await postReadForm('Common.ashx', {
      Call: 'GetFlowInfo',
      obj_id: mailId,
      flow_type: 'CO',
      flow_sub_type: '',
      log_pagename: 'IhgFlow.aspx',
    })
    const f = asRec(flowRes.Result)
    if (!asText(f.flow_id).trim()) {
      steps.push({ name: '提交发文流程', ok: true, detail: '未返回流程信息，已保留草稿待人工确认' })
      return {
        ok: true,
        receipt: {
          taskKey: params.taskKey,
          caseVolume: params.caseVolume,
          status: 'draft_saved',
          mailId,
          steps,
          finishedAt: nowIso(),
          writeStarted: false,
          retryable: false,
        },
      }
    }

    const curNodeCode = asText(f.node_code).trim().toUpperCase()
    const curNodeName = asText(f.node_name_zh_cn).trim()
    const curStatusNum = Number(f.status)
    if (curNodeCode === 'END' || curStatusNum === 5000 || curStatusNum === 99999 || curNodeName === '结束') {
      steps.push({ name: '提交发文流程', ok: true, detail: '原站已处于结束节点' })
      return {
        ok: true,
        receipt: {
          taskKey: params.taskKey,
          caseVolume: params.caseVolume,
          status: 'submitted',
          mailId,
          flowNodeName: '结束',
          steps,
          finishedAt: nowIso(),
          writeStarted: true,
          retryable: false,
        },
      }
    }
    if (
      (Number.isFinite(curStatusNum) && curStatusNum > 0) ||
      (Boolean(asText(f.cur_node_id).trim()) && curNodeCode !== 'FIRST' && !/^(启动流程|拟稿|草稿)$/.test(curNodeName))
    ) {
      steps.push({ name: '提交发文流程', ok: true, detail: `原站已在审核节点（${curNodeName || curNodeCode || '审核中'}）` })
      return {
        ok: true,
        receipt: {
          taskKey: params.taskKey,
          caseVolume: params.caseVolume,
          status: 'in_review',
          mailId,
          flowNodeName: curNodeName || '流程复核',
          steps,
          finishedAt: nowIso(),
          writeStarted: true,
          retryable: false,
        },
      }
    }

    const [submitNodesRes, urgencyRes, lastRes] = await Promise.all([
      postReadForm('Common.ashx', {
        Call: 'GetFlowSubmit',
        obj_id: mailId,
        flow_id: asText(f.flow_id),
        flow_type: asText(f.flow_type) || 'CO',
        flow_sub_type: asText(f.flow_sub_type),
        dept_id: asText(f.dept_id),
        dept_full_name: asText(f.dept_full_name),
        status: asText(f.status),
        cur_node_id: asText(f.cur_node_id),
        cur_user_id: asText(f.cur_user_id),
        node_code: asText(f.node_code),
        cn_name: asText(f.cn_name),
        is_skip: asText(f.is_skip),
        is_enabled: asText(f.is_enabled),
        urgency_id: asText(f.urgency_id),
        update_time: asText(f.update_time),
        update_time_dd: asText(f.update_time_dd),
        update_time_mm: asText(f.update_time_mm),
        update_time_ss: asText(f.update_time_ss),
        log_pagename: 'IhgFlow.aspx',
      }),
      postReadForm('Common.ashx', { Call: 'GetUrgencyList', log_pagename: 'IhgFlow.aspx' }),
      postReadForm('Common.ashx', {
        Call: 'GetFlowLastStatus',
        obj_id: mailId,
        flow_type: asText(f.flow_type) || 'CO',
        log_pagename: 'IhgFlow.aspx',
      }),
    ])
    const nodes = asArr(submitNodesRes.Result)
    const current = nodes.find(n => asText(n.node_code).trim().toUpperCase() === 'FIRST')
    const next = current ? nodes.find(n => asText(n.seq).trim() === asText(current.next).trim()) : undefined
    const nextNodeCode = asText(next?.node_code).trim().toUpperCase()
    const isDirectEnd = nextNodeCode === 'END'
    const canSubmitToReviewer = Boolean(!isDirectEnd && next && reviewerId && reviewerName)

    if (!current || !next || (!isDirectEnd && !canSubmitToReviewer)) {
      steps.push({ name: '提交发文流程', ok: true, detail: '下一节点非免审(END)且未指定审核人，未提交' })
      return {
        ok: true,
        receipt: {
          taskKey: params.taskKey,
          caseVolume: params.caseVolume,
          status: 'draft_saved',
          mailId,
          steps,
          finishedAt: nowIso(),
          writeStarted: false,
          retryable: false,
        },
      }
    }

    const urgencies = asArr(urgencyRes.UrgencyList)
    const defaultUrgency = urgencies.sort((a, b) => (Number(a.seq) || 99) - (Number(b.seq) || 99))[0]
    const effectiveUrgencyId = requestedUrgencyId || asText(defaultUrgency?.urgency_id)
    const lastStatus = asRec(lastRes.last_status)
    if (asText(lastStatus.status).trim() && asText(f.status).trim() && asText(lastStatus.status).trim() !== asText(f.status).trim()) {
      steps.push({ name: '提交发文流程', ok: false, detail: '流程状态已变化，已保留草稿' })
      return fail('流程状态已变化，请打开 EASY 核对后再提交。', 'pending_verification')
    }

    const verifyFlowAdvanced = async (): Promise<boolean> => {
      try {
        const check = await postReadForm('Common.ashx', {
          Call: 'GetFlowInfo',
          obj_id: mailId,
          flow_type: asText(f.flow_type) || 'CO',
          flow_sub_type: '',
          log_pagename: 'IhgFlow.aspx',
        })
        const resNode = asRec(check.Result)
        const code = asText(resNode.node_code).trim().toUpperCase()
        if (isDirectEnd) return code === 'END'
        return (code !== '' && code !== 'FIRST') || asText(resNode.cur_user_id).trim().toLowerCase() === reviewerId.toLowerCase()
      } catch {
        return false
      }
    }

    const submitLabel = isDirectEnd ? '免审发文已提交至 END' : `已提交至复核人「${reviewerName}」`
    writeStarted = true
    let submitOk = false
    let submitErr = ''
    try {
      const submitRes = await postFormOnce('Mail.ashx', {
        handler: 'Mail.ashx',
        Call: 'MailSubmit',
        f_audit_type_id: 'submit',
        f_next_user_id: isDirectEnd ? '' : reviewerId,
        f_next_user_name: isDirectEnd ? '' : reviewerName,
        f_remark: remark,
        f_ep_proc: '',
        f_obj_id: mailId,
        f_cur_status: asText(f.status) || '-1',
        f_status: isDirectEnd ? '5000' : asText(next.status) || '1000',
        f_allow_edit: next.allow_edit ? '1' : '0',
        f_flow_id: asText(f.flow_id),
        f_flow_type: asText(f.flow_type) || 'CO',
        f_flow_sub_type: asText(f.flow_sub_type),
        f_cur_node_id: asText(current.node_id),
        f_cur_node_code: 'FIRST',
        f_next_node_id: asText(next.node_id),
        f_next_node_code: isDirectEnd ? 'END' : nextNodeCode,
        f_list_id: asText(next.list_id),
        f_cur_node: asText(current.node_name_zh_cn),
        pic_user: '',
        int_due_date: '',
        cus_due_date: '',
        leg_due_date: '',
        f_score: '',
        f_is_parallel: '0',
        f_urgency_id: effectiveUrgencyId,
        finishdate: 'false',
        f_cur_proc_status_fd: '',
        f_cur_remark_fd: '',
        f_cur_proc_note_fd: '',
        log_pagename: 'IhgFlow.aspx',
      })
      const subCi = asRec(submitRes.ClientInfo)
      if (subCi.Status === true && subCi.Result === true) {
        submitOk = true
      } else {
        submitErr = asText(subCi.Message).trim() || 'MailSubmit 未返回明确成功回执'
      }
    } catch (err) {
      submitErr = err instanceof Error ? err.message : 'MailSubmit 异常'
    }

    if (!submitOk && (await verifyFlowAdvanced())) {
      steps.push({ name: '提交发文流程', ok: true, detail: `回查确认${submitLabel}` })
      submitOk = true
    } else if (submitOk) {
      steps.push({ name: '提交发文流程', ok: true, detail: submitLabel })
    }
    if (!submitOk) {
      steps.push({ name: '提交发文流程', ok: false, detail: submitErr })
      return fail(submitErr, 'pending_verification')
    }
    const reviewNodeName = asText(next.node_name_zh_cn).trim() || '流程复核'
    return {
      ok: true,
      receipt: {
        taskKey: params.taskKey,
        caseVolume: params.caseVolume,
        status: isDirectEnd ? 'submitted' : 'in_review',
        mailId,
        flowNodeName: isDirectEnd ? '结束' : reviewNodeName,
        steps,
        finishedAt: nowIso(),
        writeStarted: true,
        retryable: false,
      },
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : '提交发文流程失败。'
    steps.push({ name: '提交发文流程', ok: false, detail: msg })
    return fail(msg)
  }
}

export function createCmbAutomationHandler(host: CmbAutomationHost) {
  const fnWal = new CmbFnWal(host.journal)
  const sendWal = new CmbSendWal(host.journal)
  const submitFlowWal = new CmbSubmitFlowWal(host.journal)
  const MAX_ACTIVE_SEND_EXECUTIONS = 3
  const MAX_ACTIVE_SUBMIT_EXECUTIONS = 3
  const inflightSendTasks = new Set<string>()
  const inflightSubmitMails = new Set<string>()
  let activeSendExecutions = 0
  let activeSubmitExecutions = 0

  const getFreshContext = async (): Promise<EasyConnectionContext> => {
    const cur = host.getConnectionContext()
    if (cur.sessionStatus !== 'authenticated' && host.warmEasySession) {
      try {
        await host.warmEasySession()
      } catch {
        /* ignore warm-up failure */
      }
      return host.getConnectionContext()
    }
    return cur
  }

  const resetDeletedDraftWal = async (scope: string, revision: number, submitFlow?: boolean): Promise<boolean> => {
    try {
      const putRes = await host.journal({
        slot: 'workflow-write',
        scope,
        op: 'put',
        expectedRevision: revision,
        payload: {
          step: 'send-mail',
          at: Date.now(),
          state: 'not-sent',
          progress: {
            phase: 'init',
            writeStarted: false,
            ...(submitFlow === undefined ? {} : { submitFlow }),
            lastStep: '原站草稿已删除，已重置 WAL',
          } satisfies CmbSendWalProgress,
        },
      })
      return putRes.revision !== undefined
    } catch {
      return false
    }
  }

  const checkMailIdsExist = async (
    tabId: number,
    mailIds: string[]
  ): Promise<Record<string, 'exists' | 'deleted' | 'unknown'>> => {
    const clean = Array.from(new Set(mailIds.map(id => id.trim()).filter(id => GUID_RE.test(id))))
    if (!clean.length) return {}
    try {
      const res = await host.executeScript({
        target: { tabId, frameIds: [0] },
        world: 'MAIN',
        func: runCmbEasyCheckMailIdsExistPageWorld,
        args: [clean],
      })
      const raw = res[0]?.result
      return isRecord(raw) ? (raw as Record<string, 'exists' | 'deleted' | 'unknown'>) : {}
    } catch {
      return {}
    }
  }

  const isSubmittedRecord = (rec: Record<string, unknown> | null): boolean => {
    if (!rec || rec.state !== 'completed') return false
    const progress = isRecord(rec.progress) ? rec.progress : null
    return (
      progress?.resultStatus === 'submitted' ||
      progress?.resultStatus === 'in_review' ||
      progress?.lastStep === '免审发文已提交至 END'
    )
  }

  return async (message: unknown, sender: chrome.runtime.MessageSender): Promise<unknown> => {
    if (!isAppSender(sender, host.extensionId) || !isRecord(message) || message.channel !== CMB_AUTOMATION_CHANNEL) {
      return { ok: false, error: '招商自动化调用方无效。' }
    }

    if (message.action === 'markFnBatch') {
      if (!host.isWriteSwitchOpen()) {
        return { ok: false, error: '写开关已关闭，已拦截批量标 FN。' } satisfies CmbMarkFnReply
      }
      const ctx = await getFreshContext()
      if (ctx.sessionStatus !== 'authenticated' || ctx.easyTabId == null || !ctx.operatorId) {
        return { ok: false, error: '未连接已登录的 EASY 账号，无法执行标 FN。' } satisfies CmbMarkFnReply
      }
      if (!host.allowsEasyOrigin(ctx.easyOrigin)) {
        return { ok: false, error: '当前 EASY 站点不在允许范围内。' } satisfies CmbMarkFnReply
      }
      const fileIds = Array.isArray(message.fileIds)
        ? message.fileIds.filter((id): id is string => typeof id === 'string' && GUID_RE.test(id.trim())).map(id => id.trim())
        : []
      const batchKey = typeof message.batchKey === 'string' && message.batchKey.trim() ? message.batchKey.trim() : fileIds.join(',')
      if (!fileIds.length) {
        return { ok: false, error: '没有可标记的文件 ID。' } satisfies CmbMarkFnReply
      }
      const expectedOrigin = ctx.easyOrigin
      const expectedOperator = ctx.operatorId.toLowerCase()
      const easyTabId = ctx.easyTabId
      const alreadyMarked = new Set<string>()
      const alreadyPending = new Set<string>()
      try {
        const headsRes = await host.journal({ slot: 'workflow-write', op: 'heads' })
        const heads = Array.isArray(headsRes.payload) ? headsRes.payload : []
        for (const h of heads) {
          if (!isRecord(h) || typeof h.scope !== 'string') continue
          let parsed: unknown
          try {
            parsed = JSON.parse(h.scope)
          } catch {
            continue
          }
          if (
            !Array.isArray(parsed) ||
            parsed.length !== 4 ||
            parsed[0] !== 'cmb-transfer-fn' ||
            parsed[1] !== expectedOrigin ||
            String(parsed[2]).toLowerCase() !== expectedOperator
          ) {
            continue
          }
          const rec = isRecord(h.payload) ? h.payload : null
          const progress = rec && isRecord(rec.progress) ? rec.progress : null
          const fids = Array.isArray(progress?.fileIds)
            ? progress.fileIds.filter((v): v is string => typeof v === 'string').map(v => v.trim().toLowerCase())
            : []
          if (rec?.state === 'completed') fids.forEach(id => alreadyMarked.add(id))
          else if (rec?.state === 'pending' && progress?.writeStarted !== false) fids.forEach(id => alreadyPending.add(id))
        }
      } catch {
        // fail through to batch-level fnWal.run if heads scan fails
      }
      if (fileIds.some(id => alreadyPending.has(id.toLowerCase()))) {
        return { ok: false, error: '部分文件存在未确认的标 FN 记录，请先核验原站状态。' } satisfies CmbMarkFnReply
      }
      const remainingIds = fileIds.filter(id => !alreadyMarked.has(id.toLowerCase()))
      if (!remainingIds.length) {
        return {
          ok: true,
          receipt: {
            batchKey,
            fileIds,
            status: 'marked',
            steps: [{ name: 'WAL 幂等拦截', ok: true, detail: '所选文件均已标记为 FN，跳过重复写入' }],
            finishedAt: new Date().toISOString(),
            easyOrigin: expectedOrigin,
            retryable: false,
          },
        } satisfies CmbMarkFnReply
      }
      const effectiveBatchKey =
        remainingIds.length === fileIds.length ? batchKey : remainingIds.slice().sort().join(',').slice(0, 120)
      const scope = JSON.stringify(['cmb-transfer-fn', expectedOrigin, expectedOperator, effectiveBatchKey])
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
        const { receipt } = await fnWal.run(
          scope,
          true,
          'mark-fn',
          canDispatch,
          async checkpoint => {
            await checkpoint({ phase: 'writing', writeStarted: true, fileIds: remainingIds, lastStep: '批量标记已登回执(FN)' })
            const res = await host.executeScript({
              target: { tabId: easyTabId, frameIds: [0] },
              world: 'MAIN',
              func: runCmbEasyMarkFnPageWorld,
              args: [effectiveBatchKey, remainingIds],
            })
            const raw = res[0]?.result as CmbMarkFnReply | undefined
            if (raw?.receipt) {
              await checkpoint({
                phase: raw.receipt.status === 'marked' ? 'completed' : 'writing',
                writeStarted: true,
                fileIds: remainingIds,
                lastStep: raw.receipt.steps.at(-1)?.name,
              })
              return { receipt: raw.receipt }
            }
            return {
              receipt: {
                batchKey: effectiveBatchKey,
                fileIds: remainingIds,
                status: 'pending_verification',
                steps: [],
                finishedAt: new Date().toISOString(),
                error: raw && !raw.ok ? raw.error : 'EASY 页面未返回标 FN 回执。',
                retryable: false,
              },
            }
          },
          {
            initial: { phase: 'init', writeStarted: false, fileIds: remainingIds },
            canResume: (v): v is CmbFnWalProgress => isRecord(v) && v.writeStarted === false,
          }
        )
        if (receipt.status === 'marked') {
          return { ok: true, receipt: { ...receipt, fileIds, easyOrigin: expectedOrigin } } satisfies CmbMarkFnReply
        }
        return {
          ok: false,
          error: receipt.error || '批量标 FN 未完成。',
          receipt: { ...receipt, easyOrigin: expectedOrigin },
        } satisfies CmbMarkFnReply
      } catch (err) {
        const msg = err instanceof Error ? err.message : '批量标 FN 异常。'
        return { ok: false, error: msg } satisfies CmbMarkFnReply
      }
    }

    if (message.action === 'verifyFnBatch') {
      const ctx = await getFreshContext()
      if (ctx.sessionStatus !== 'authenticated' || ctx.easyTabId == null) {
        return { ok: false, error: '未连接已登录的 EASY 账号。' } satisfies CmbMarkFnReply
      }
      const fileIds = Array.isArray(message.fileIds)
        ? message.fileIds.filter((id): id is string => typeof id === 'string' && GUID_RE.test(id.trim())).map(id => id.trim())
        : []
      const batchKey = typeof message.batchKey === 'string' ? message.batchKey.trim() : fileIds.join(',')
      if (!fileIds.length) return { ok: false, error: '缺少待核验文件 ID。' } satisfies CmbMarkFnReply
      const res = await host.executeScript({
        target: { tabId: ctx.easyTabId, frameIds: [0] },
        world: 'MAIN',
        func: runCmbEasyVerifyFnPageWorld,
        args: [batchKey, fileIds],
      })
      const raw = res[0]?.result as CmbMarkFnReply | undefined
      if (raw?.receipt?.status === 'marked' && ctx.operatorId) {
        const scope = JSON.stringify(['cmb-transfer-fn', ctx.easyOrigin, ctx.operatorId.toLowerCase(), batchKey])
        const head = await host.journal({ slot: 'workflow-write', scope, op: 'get' })
        if (head.revision !== undefined) {
          await host.journal({
            slot: 'workflow-write',
            scope,
            op: 'put',
            expectedRevision: head.revision,
            payload: {
              step: 'mark-fn',
              at: Date.now(),
              state: 'completed',
              progress: { phase: 'completed', writeStarted: true, fileIds, lastStep: '核验 FN 完成' } satisfies CmbFnWalProgress,
            },
          }).catch(() => undefined)
        }
      }
      return raw ?? { ok: false, error: 'EASY 页面未返回核验结果。' }
    }

    if (message.action === 'executeSendTask' || message.action === 'resumeSendTask') {
      const isResume = message.action === 'resumeSendTask'
      if (!host.isWriteSwitchOpen()) {
        return { ok: false, error: '写开关已关闭，已拦截招商发文写入。' } satisfies CmbExecuteSendReply
      }
      const ctx = await getFreshContext()
      if (ctx.sessionStatus !== 'authenticated' || ctx.easyTabId == null || !ctx.operatorId) {
        return { ok: false, error: '未连接已登录的 EASY 账号，无法执行发文。' } satisfies CmbExecuteSendReply
      }
      if (!host.allowsEasyOrigin(ctx.easyOrigin)) {
        return { ok: false, error: '当前 EASY 站点不在允许范围内。' } satisfies CmbExecuteSendReply
      }
      if (!isValidSendTask(message.task)) {
        return { ok: false, error: '发文任务参数不完整或 GUID 无效。' } satisfies CmbExecuteSendReply
      }
      const task = message.task
      if (inflightSendTasks.has(task.taskKey)) {
        return { ok: false, error: '该发文任务正在后台执行中，已拦截并发重入。' } satisfies CmbExecuteSendReply
      }
      if (activeSendExecutions >= MAX_ACTIVE_SEND_EXECUTIONS) {
        return { ok: false, error: '后台发文并发槽位已满（3/3），已拒绝过载请求以防连接雪崩。' } satisfies CmbExecuteSendReply
      }
      inflightSendTasks.add(task.taskKey)
      activeSendExecutions += 1
      try {
      const expectedOrigin = ctx.easyOrigin
      const expectedOperator = ctx.operatorId.toLowerCase()
      const easyTabId = ctx.easyTabId
      const scope = JSON.stringify(['cmb-transfer-send', expectedOrigin, expectedOperator, task.taskKey])
      const caseSearchParams = task.needAttachments && task.caseVolume ? buildCmbCaseSearchParams(task.caseVolume) : {}

      if (isResume) {
        const head = await host.journal({ slot: 'workflow-write', scope, op: 'get' })
        const rec = isRecord(head.payload) ? head.payload : null
        const prevProgress = rec && isRecord(rec.progress) ? rec.progress : null
        const walMailId = typeof prevProgress?.mailId === 'string' ? prevProgress.mailId.trim() : ''
        const reqMailId = typeof message.mailId === 'string' ? message.mailId.trim() : ''
        const mailId = walMailId || reqMailId
        let effectiveMailId = mailId
        if (mailId && GUID_RE.test(mailId) && !isSubmittedRecord(rec)) {
          const existsMap = await checkMailIdsExist(easyTabId, [mailId])
          if (existsMap[mailId] === 'deleted') {
            effectiveMailId = ''
          }
        }
        const res = await host.executeScript({
          target: { tabId: easyTabId, frameIds: [0] },
          world: 'MAIN',
          func: runCmbEasySendTaskPageWorld,
          args: [task, effectiveMailId, caseSearchParams],
        })
        const raw = res[0]?.result as CmbExecuteSendReply | undefined
        const receipt = raw?.receipt
        if (receipt && head.revision !== undefined) {
          const completed = isCompletedCmbSendStatus(receipt.status)
          await host.journal({
            slot: 'workflow-write',
            scope,
            op: 'put',
            expectedRevision: head.revision,
            payload: {
              step: 'send-mail',
              at: Date.now(),
              state: completed ? 'completed' : 'pending',
              progress: {
                phase: completed ? 'completed' : 'writing',
                writeStarted: true,
                mailId: receipt.mailId ?? (effectiveMailId || undefined),
                submitFlow: task.submitFlow,
                resultStatus:
                  receipt.status === 'submitted' || receipt.status === 'in_review' || receipt.status === 'draft_saved'
                    ? receipt.status
                    : undefined,
                ...(receipt.flowNodeName ? { flowNodeName: receipt.flowNodeName } : {}),
                ...(receipt.sendTime ? { sendTime: receipt.sendTime } : {}),
                lastStep: receipt.failedStep ?? receipt.steps.at(-1)?.name,
                attachmentNames: receipt.attachmentNames,
              } satisfies CmbSendWalProgress,
            },
          }).catch(() => undefined)
        }
        if (raw?.ok && receipt) {
          return { ok: true, receipt: { ...receipt, easyOrigin: expectedOrigin } } satisfies CmbExecuteSendReply
        }
        return {
          ok: false,
          error: (raw && !raw.ok ? raw.error : '') || receipt?.error || '续传发文未完成。',
          receipt: receipt ? { ...receipt, easyOrigin: expectedOrigin } : undefined,
        } satisfies CmbExecuteSendReply
      }

      // If a draft/pending WAL record points to a mail_id that was explicitly deleted on EASY, reset WAL so a fresh draft can be created.
      try {
        const preHead = await host.journal({ slot: 'workflow-write', scope, op: 'get' })
        const preRec = isRecord(preHead.payload) ? preHead.payload : null
        const preProgress = preRec && isRecord(preRec.progress) ? preRec.progress : null
        const preState = typeof preRec?.state === 'string' ? preRec.state : ''
        const walMailId = typeof preProgress?.mailId === 'string' ? preProgress.mailId.trim() : ''
        if (
          preHead.revision !== undefined &&
          (preState === 'pending' || (preState === 'completed' && !isSubmittedRecord(preRec))) &&
          GUID_RE.test(walMailId)
        ) {
          const existsMap = await checkMailIdsExist(easyTabId, [walMailId])
          if (existsMap[walMailId] === 'deleted') {
            await resetDeletedDraftWal(scope, preHead.revision, task.submitFlow)
          }
        }
      } catch {
        // fail safe: keep existing WAL protection
      }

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
        const { receipt } = await sendWal.run(
          scope,
          true,
          'send-mail',
          canDispatch,
          async checkpoint => {
            await checkpoint({ phase: 'writing', writeStarted: true, submitFlow: task.submitFlow, lastStep: '创建发文草稿' })
            const res = await host.executeScript({
              target: { tabId: easyTabId, frameIds: [0] },
              world: 'MAIN',
              func: runCmbEasySendTaskPageWorld,
              args: [task, '', caseSearchParams],
            })
            const raw = res[0]?.result as CmbExecuteSendReply | undefined
            if (raw?.receipt) {
              const completed = isCompletedCmbSendStatus(raw.receipt.status)
              await checkpoint({
                phase: completed ? 'completed' : 'writing',
                writeStarted: true,
                mailId: raw.receipt.mailId,
                submitFlow: task.submitFlow,
                resultStatus:
                  raw.receipt.status === 'submitted' ||
                  raw.receipt.status === 'in_review' ||
                  raw.receipt.status === 'draft_saved'
                    ? raw.receipt.status
                    : undefined,
                ...(raw.receipt.flowNodeName ? { flowNodeName: raw.receipt.flowNodeName } : {}),
                ...(raw.receipt.sendTime ? { sendTime: raw.receipt.sendTime } : {}),
                lastStep: raw.receipt.failedStep ?? raw.receipt.steps.at(-1)?.name,
                attachmentNames: raw.receipt.attachmentNames,
              })
              return { receipt: raw.receipt }
            }
            return {
              receipt: {
                taskKey: task.taskKey,
                caseVolume: task.caseVolume,
                status: 'pending_verification',
                steps: [],
                finishedAt: new Date().toISOString(),
                error: raw && !raw.ok ? raw.error : 'EASY 页面未返回发文回执，请先核验。',
                writeStarted: true,
                retryable: false,
                canResume: true,
              },
            }
          },
          {
            initial: { phase: 'init', writeStarted: false, submitFlow: task.submitFlow },
            canResume: (v): v is CmbSendWalProgress => isRecord(v) && v.writeStarted === false,
          }
        )
        const ok = isCompletedCmbSendStatus(receipt.status)
        const enriched = { ...receipt, easyOrigin: expectedOrigin }
        return ok
          ? ({ ok: true, receipt: enriched } satisfies CmbExecuteSendReply)
          : ({ ok: false, error: receipt.error || '发文未完成。', receipt: enriched } satisfies CmbExecuteSendReply)
      } catch (err) {
        const msg = err instanceof Error ? err.message : '执行招商发文异常。'
        return { ok: false, error: msg } satisfies CmbExecuteSendReply
      }
      } finally {
        inflightSendTasks.delete(task.taskKey)
        activeSendExecutions = Math.max(0, activeSendExecutions - 1)
      }
    }

    if (message.action === 'verifySendTask') {
      const ctx = await getFreshContext()
      if (ctx.sessionStatus !== 'authenticated' || ctx.easyTabId == null || !ctx.operatorId) {
        return { ok: false, error: '未连接已登录的 EASY 账号。' } satisfies CmbExecuteSendReply
      }
      const taskKey = typeof message.taskKey === 'string' ? message.taskKey.trim() : ''
      const scope = JSON.stringify(['cmb-transfer-send', ctx.easyOrigin, ctx.operatorId.toLowerCase(), taskKey])
      const head = await host.journal({ slot: 'workflow-write', scope, op: 'get' })
      const rec = isRecord(head.payload) ? head.payload : null
      const progress = rec && isRecord(rec.progress) ? rec.progress : null
      const mailId = (typeof progress?.mailId === 'string' && progress.mailId.trim()) ||
        (typeof message.mailId === 'string' ? message.mailId.trim() : '')
      if (!mailId) {
        return { ok: false, error: '未记录 mail_id，无法回查原站发文状态。' } satisfies CmbExecuteSendReply
      }
      const res = await host.executeScript({
        target: { tabId: ctx.easyTabId, frameIds: [0] },
        world: 'MAIN',
        func: runCmbEasyVerifySendPageWorld,
        args: [taskKey, mailId],
      })
      const raw = res[0]?.result as CmbExecuteSendReply | undefined
      if (raw?.ok && raw.receipt && head.revision !== undefined) {
        await host.journal({
          slot: 'workflow-write',
          scope,
          op: 'put',
          expectedRevision: head.revision,
          payload: {
            step: 'send-mail',
            at: Date.now(),
            state: 'completed',
            progress: {
              phase: 'completed',
              writeStarted: true,
              mailId,
              resultStatus:
                raw.receipt.status === 'submitted' || raw.receipt.status === 'in_review'
                  ? raw.receipt.status
                  : 'draft_saved',
              ...(raw.receipt.flowNodeName ? { flowNodeName: raw.receipt.flowNodeName } : {}),
              ...(raw.receipt.sendTime ? { sendTime: raw.receipt.sendTime } : {}),
              lastStep: raw.receipt.steps.at(-1)?.name,
              attachmentNames: raw.receipt.attachmentNames,
            } satisfies CmbSendWalProgress,
          },
        }).catch(() => undefined)
      } else if (raw && !raw.ok && raw.receipt?.writeStarted === false && head.revision !== undefined && !isSubmittedRecord(rec)) {
        await resetDeletedDraftWal(scope, head.revision)
      }
      return raw ?? { ok: false, error: 'EASY 页面未返回核验结果。' }
    }

    if (message.action === 'submitMailFlow') {
      if (!host.isWriteSwitchOpen()) {
        return { ok: false, error: '写开关已关闭，已拦截招商发文提审。' } satisfies CmbExecuteSendReply
      }
      const ctx = await getFreshContext()
      if (ctx.sessionStatus !== 'authenticated' || ctx.easyTabId == null || !ctx.operatorId) {
        return { ok: false, error: '未连接已登录的 EASY 账号，无法执行提审。' } satisfies CmbExecuteSendReply
      }
      if (!host.allowsEasyOrigin(ctx.easyOrigin)) {
        return { ok: false, error: '当前 EASY 站点不在允许范围内。' } satisfies CmbExecuteSendReply
      }
      const taskKey = typeof message.taskKey === 'string' ? message.taskKey.trim() : ''
      const linkedTaskKeys = Array.from(
        new Set([
          taskKey,
          ...(Array.isArray(message.linkedTaskKeys)
            ? message.linkedTaskKeys.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map(v => v.trim())
            : []),
        ].filter(Boolean))
      )
      const mailId = typeof message.mailId === 'string' ? message.mailId.trim() : ''
      if (!taskKey || !GUID_RE.test(mailId)) {
        return { ok: false, error: '提审参数不完整或 mail_id 无效。' } satisfies CmbExecuteSendReply
      }
      if (inflightSubmitMails.has(mailId)) {
        return { ok: false, error: '该邮件提审正在后台执行中，已拦截并发重入。' } satisfies CmbExecuteSendReply
      }
      if (activeSubmitExecutions >= MAX_ACTIVE_SUBMIT_EXECUTIONS) {
        return { ok: false, error: '后台提审并发槽位已满（3/3），已拒绝过载请求以防连接雪崩。' } satisfies CmbExecuteSendReply
      }
      inflightSubmitMails.add(mailId)
      activeSubmitExecutions += 1
      const caseVolume = typeof message.caseVolume === 'string' ? message.caseVolume.trim() : ''
      const reviewerId = typeof message.reviewerId === 'string' ? message.reviewerId.trim() : ''
      const reviewerName = typeof message.reviewerName === 'string' ? message.reviewerName.trim() : ''
      const urgencyId = typeof message.urgencyId === 'string' ? message.urgencyId.trim() : ''
      const remark = typeof message.remark === 'string' ? message.remark.trim() : ''
      const expectedOrigin = ctx.easyOrigin
      const expectedOperator = ctx.operatorId.toLowerCase()
      const easyTabId = ctx.easyTabId
      const scope = JSON.stringify(['cmb-transfer-submit-flow', expectedOrigin, expectedOperator, mailId])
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
        const { receipt } = await submitFlowWal.run(
          scope,
          true,
          'submit-mail-flow',
          canDispatch,
          async checkpoint => {
            await checkpoint({ phase: 'writing', writeStarted: true, mailId, lastStep: '提交发文流程' })
            const res = await host.executeScript({
              target: { tabId: easyTabId, frameIds: [0] },
              world: 'MAIN',
              func: runCmbEasySubmitFlowPageWorld,
              args: [{ taskKey, mailId, caseVolume, reviewerId, reviewerName, urgencyId, remark }],
            })
            const raw = res[0]?.result as CmbExecuteSendReply | undefined
            if (raw?.receipt) {
              const completed = raw.receipt.status === 'submitted' || raw.receipt.status === 'in_review'
              await checkpoint({
                phase: completed ? 'completed' : 'writing',
                writeStarted: raw.receipt.writeStarted !== false,
                mailId,
                resultStatus:
                  raw.receipt.status === 'submitted' ||
                  raw.receipt.status === 'in_review' ||
                  raw.receipt.status === 'draft_saved'
                    ? raw.receipt.status
                    : undefined,
                ...(raw.receipt.flowNodeName ? { flowNodeName: raw.receipt.flowNodeName } : {}),
                lastStep: raw.receipt.steps.at(-1)?.detail || raw.receipt.steps.at(-1)?.name,
              })
              return { receipt: raw.receipt }
            }
            return {
              receipt: {
                taskKey,
                caseVolume,
                status: 'pending_verification',
                mailId,
                steps: [],
                finishedAt: new Date().toISOString(),
                error: raw && !raw.ok ? raw.error : 'EASY 页面未返回提审回执，请先核验。',
                writeStarted: true,
                retryable: false,
                canResume: true,
              },
            }
          },
          {
            initial: { phase: 'init', writeStarted: false, mailId },
            canResume: (v): v is CmbSubmitFlowWalProgress => isRecord(v) && v.writeStarted === false,
          }
        )
        if (receipt.status === 'submitted' || receipt.status === 'in_review') {
          for (const targetTaskKey of linkedTaskKeys) {
            const sendScope = JSON.stringify(['cmb-transfer-send', expectedOrigin, expectedOperator, targetTaskKey])
            try {
              const sendHead = await host.journal({ slot: 'workflow-write', scope: sendScope, op: 'get' })
              const prevRec = isRecord(sendHead.payload) ? sendHead.payload : null
              const prevProgress = prevRec && isRecord(prevRec.progress) ? prevRec.progress : null
              await host.journal({
                slot: 'workflow-write',
                scope: sendScope,
                op: 'put',
                expectedRevision: sendHead.revision ?? 0,
                payload: {
                  step: 'send-mail',
                  at: Date.now(),
                  state: 'completed',
                  progress: {
                    phase: 'completed',
                    writeStarted: true,
                    mailId,
                    submitFlow: true,
                    resultStatus: receipt.status,
                    ...(receipt.flowNodeName ? { flowNodeName: receipt.flowNodeName } : {}),
                    ...(Array.isArray(prevProgress?.attachmentNames) ? { attachmentNames: prevProgress.attachmentNames } : {}),
                    lastStep: receipt.steps.at(-1)?.detail || (receipt.status === 'submitted' ? '免审发文已提交至 END' : '已提交审核'),
                  } satisfies CmbSendWalProgress,
                },
              })
            } catch {
              // non-fatal send WAL sync error
            }
          }
        }
        const enriched = { ...receipt, easyOrigin: expectedOrigin }
        const ok = receipt.status === 'submitted' || receipt.status === 'in_review' || receipt.status === 'draft_saved'
        return ok
          ? ({ ok: true, receipt: enriched } satisfies CmbExecuteSendReply)
          : ({ ok: false, error: receipt.error || '提审未完成。', receipt: enriched } satisfies CmbExecuteSendReply)
      } catch (err) {
        const msg = err instanceof Error ? err.message : '执行招商发文提审异常。'
        return { ok: false, error: msg } satisfies CmbExecuteSendReply
      } finally {
        inflightSubmitMails.delete(mailId)
        activeSubmitExecutions = Math.max(0, activeSubmitExecutions - 1)
      }
    }

    if (message.action === 'syncWalStates') {
      const ctx = await getFreshContext()
      if (ctx.sessionStatus !== 'authenticated' || !ctx.operatorId || !ctx.easyOrigin) {
        return { ok: true, sendReceipts: {}, fnMarkedFileIds: [], fnPendingFileIds: [] } satisfies CmbSyncWalStatesReply
      }
      const expectedOrigin = ctx.easyOrigin
      const expectedOperator = ctx.operatorId.toLowerCase()
      const taskKeys = Array.isArray(message.taskKeys)
        ? message.taskKeys.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        : []
      const sendReceipts: Record<string, CmbSendReceipt> = {}
      const clearedSet = new Set<string>()
      let crossVerifiedCount = 0
      const candidatesToVerify: Array<{ taskKey: string; scope: string; revision: number; mailId: string }> = []
      const fnMarkedFileIds = new Set<string>()
      const fnPendingFileIds = new Set<string>()
      await Promise.all(
        taskKeys.map(async taskKey => {
          const scope = JSON.stringify(['cmb-transfer-send', expectedOrigin, expectedOperator, taskKey])
          try {
            const head = await host.journal({ slot: 'workflow-write', scope, op: 'get' })
            const rec = isRecord(head.payload) ? head.payload : null
            if (!rec) return
            const state = typeof rec.state === 'string' ? rec.state : ''
            const progress = isRecord(rec.progress) ? rec.progress : null
            const mailId = typeof progress?.mailId === 'string' ? progress.mailId.trim() : undefined
            const finishedAt = new Date(typeof rec.at === 'number' ? rec.at : Date.now()).toISOString()
            const status: CmbSendReceipt['status'] | null =
              state === 'completed'
                ? progress?.resultStatus === 'submitted' || progress?.lastStep === '免审发文已提交至 END'
                  ? 'submitted'
                  : progress?.resultStatus === 'in_review'
                    ? 'in_review'
                    : 'draft_saved'
                : state === 'pending' && progress?.writeStarted !== false
                  ? 'pending_verification'
                  : null
            if (!status) return
            if (status !== 'submitted' && status !== 'in_review' && mailId && GUID_RE.test(mailId) && head.revision !== undefined) {
              candidatesToVerify.push({ taskKey, scope, revision: head.revision, mailId })
            }
            const flowNodeName = typeof progress?.flowNodeName === 'string' && progress.flowNodeName.trim()
              ? progress.flowNodeName.trim()
              : undefined
            const sendTime = typeof progress?.sendTime === 'string' && progress.sendTime.trim()
              ? progress.sendTime.trim()
              : undefined
            const rawActive = progress && isRecord(progress.activeMail) ? progress.activeMail : null
            const activeMail: CmbActiveMailSummary | undefined =
              rawActive &&
              typeof rawActive.mailId === 'string' &&
              GUID_RE.test(rawActive.mailId.trim()) &&
              (rawActive.status === 'in_review' || rawActive.status === 'draft_saved')
                ? {
                    mailId: rawActive.mailId.trim(),
                    status: rawActive.status,
                    ...(typeof rawActive.flowNodeName === 'string' && rawActive.flowNodeName.trim()
                      ? { flowNodeName: rawActive.flowNodeName.trim() }
                      : {}),
                    ...(typeof rawActive.createTime === 'string' && rawActive.createTime.trim()
                      ? { createTime: rawActive.createTime.trim() }
                      : {}),
                    ...(typeof rawActive.detail === 'string' && rawActive.detail.trim()
                      ? { detail: rawActive.detail.trim() }
                      : {}),
                  }
                : undefined
            sendReceipts[taskKey] = {
              taskKey,
              caseVolume: '',
              status,
              mailId,
              ...(flowNodeName ? { flowNodeName } : {}),
              ...(sendTime ? { sendTime } : {}),
              ...(activeMail ? { activeMail } : {}),
              steps: typeof progress?.lastStep === 'string' && progress.lastStep
                ? [{ name: progress.lastStep, ok: status !== 'pending_verification' }]
                : [],
              finishedAt,
              easyOrigin: expectedOrigin,
              writeStarted: true,
              retryable: false,
              canResume: Boolean(mailId) && status !== 'submitted' && status !== 'in_review',
              attachmentNames: Array.isArray(progress?.attachmentNames) ? progress.attachmentNames.map(String) : undefined,
            }
          } catch {
            // ignore individual WAL read errors
          }
        })
      )
      if (candidatesToVerify.length > 0 && ctx.easyTabId != null && host.allowsEasyOrigin(expectedOrigin)) {
        const existsMap = await checkMailIdsExist(
          ctx.easyTabId,
          candidatesToVerify.map(item => item.mailId)
        )
        for (const item of candidatesToVerify) {
          if (existsMap[item.mailId] === 'deleted') {
            await resetDeletedDraftWal(item.scope, item.revision)
            delete sendReceipts[item.taskKey]
            clearedSet.add(item.taskKey)
          }
        }
      }
      const sendTasks = Array.isArray(message.sendTasks)
        ? message.sendTasks.filter(
            (t): t is CmbCrossVerifyTaskInput =>
              isRecord(t) && typeof t.taskKey === 'string' && t.taskKey.trim().length > 0 && typeof t.caseVolume === 'string'
          )
        : []
      if (sendTasks.length > 0 && ctx.easyTabId != null && host.allowsEasyOrigin(expectedOrigin)) {
        try {
          const crossRes = await host.executeScript({
            target: { tabId: ctx.easyTabId, frameIds: [0] },
            world: 'MAIN',
            func: runCmbEasyCrossVerifyMailsPageWorld,
            args: [
              {
                customerName: typeof message.customerName === 'string' ? message.customerName.trim() : '',
                createStartDate: typeof message.createStartDate === 'string' ? message.createStartDate.trim() : '',
                tasks: sendTasks,
              },
            ],
          })
          const hits = isRecord(crossRes[0]?.result)
            ? (crossRes[0].result as Record<
                string,
                {
                  status: 'submitted' | 'in_review' | 'draft_saved'
                  mailId: string
                  flowNodeName?: string
                  sendTime?: string
                  detail: string
                  finishedAt: string
                  activeMail?: CmbActiveMailSummary
                }
              >)
            : {}
          for (const [taskKey, hit] of Object.entries(hits)) {
            if (!hit || !GUID_RE.test(hit.mailId)) continue
            const existing = sendReceipts[taskKey]
            const existingFlowNode = existing?.flowNodeName ?? ''
            const existingSendTime = existing?.sendTime ?? ''
            const existingActive = existing?.activeMail
            const nextActive = hit.activeMail
            const activeSame =
              (existingActive?.mailId ?? '') === (nextActive?.mailId ?? '') &&
              (existingActive?.status ?? '') === (nextActive?.status ?? '') &&
              (existingActive?.flowNodeName ?? '') === (nextActive?.flowNodeName ?? '')
            if (
              existing &&
              existing.status === hit.status &&
              existing.mailId === hit.mailId &&
              existingFlowNode === (hit.flowNodeName ?? '') &&
              existingSendTime === (hit.sendTime ?? '') &&
              activeSame
            ) {
              continue
            }
            sendReceipts[taskKey] = {
              taskKey,
              caseVolume: sendTasks.find(t => t.taskKey === taskKey)?.caseVolume ?? '',
              status: hit.status,
              mailId: hit.mailId,
              ...(hit.flowNodeName ? { flowNodeName: hit.flowNodeName } : {}),
              ...(hit.sendTime ? { sendTime: hit.sendTime } : {}),
              ...(nextActive ? { activeMail: nextActive } : {}),
              steps: [{ name: '原站交叉核验命中', ok: true, detail: hit.detail }],
              finishedAt: hit.finishedAt || new Date().toISOString(),
              easyOrigin: expectedOrigin,
              writeStarted: true,
              retryable: false,
              canResume: hit.status === 'draft_saved',
            }
            clearedSet.delete(taskKey)
            crossVerifiedCount += 1
            const scope = JSON.stringify(['cmb-transfer-send', expectedOrigin, expectedOperator, taskKey])
            try {
              const cur = await host.journal({ slot: 'workflow-write', scope, op: 'get' })
              await host.journal({
                slot: 'workflow-write',
                scope,
                op: 'put',
                expectedRevision: cur.revision ?? 0,
                payload: {
                  step: 'send-mail',
                  at: Date.now(),
                  state: 'completed',
                  progress: {
                    phase: 'completed',
                    writeStarted: true,
                    mailId: hit.mailId,
                    resultStatus: hit.status,
                    ...(hit.flowNodeName ? { flowNodeName: hit.flowNodeName } : {}),
                    ...(hit.sendTime ? { sendTime: hit.sendTime } : {}),
                    ...(nextActive ? { activeMail: nextActive } : {}),
                    lastStep: hit.detail,
                  } satisfies CmbSendWalProgress,
                },
              })
            } catch {
              // ignore individual WAL backfill errors
            }
          }
        } catch {
          // fail safe: keep local WAL results if cross-verify script fails
        }
      }
      const clearedSendTaskKeys = [...clearedSet]
      try {
        const headsRes = await host.journal({ slot: 'workflow-write', op: 'heads' })
        const heads = Array.isArray(headsRes.payload) ? headsRes.payload : []
        for (const h of heads) {
          if (!isRecord(h) || typeof h.scope !== 'string') continue
          let parsed: unknown
          try {
            parsed = JSON.parse(h.scope)
          } catch {
            continue
          }
          if (
            !Array.isArray(parsed) ||
            parsed.length !== 4 ||
            parsed[0] !== 'cmb-transfer-fn' ||
            parsed[1] !== expectedOrigin ||
            String(parsed[2]).toLowerCase() !== expectedOperator
          ) {
            continue
          }
          const rec = isRecord(h.payload) ? h.payload : null
          const progress = rec && isRecord(rec.progress) ? rec.progress : null
          const fids = Array.isArray(progress?.fileIds) ? progress.fileIds.filter((v): v is string => typeof v === 'string') : []
          if (rec?.state === 'completed') fids.forEach(id => fnMarkedFileIds.add(id))
          else if (rec?.state === 'pending') fids.forEach(id => fnPendingFileIds.add(id))
        }
      } catch {
        // ignore heads error
      }
      return {
        ok: true,
        easyOrigin: expectedOrigin,
        sendReceipts,
        clearedSendTaskKeys: clearedSendTaskKeys.length ? clearedSendTaskKeys : undefined,
        crossVerifiedCount: crossVerifiedCount > 0 ? crossVerifiedCount : undefined,
        fnMarkedFileIds: [...fnMarkedFileIds],
        fnPendingFileIds: [...fnPendingFileIds],
      } satisfies CmbSyncWalStatesReply
    }

    if (message.action === 'openEasyMail') {
      const ctx = await getFreshContext()
      if (ctx.sessionStatus !== 'authenticated' || ctx.easyTabId == null) {
        return { ok: false, error: '未连接已登录的 EASY 账号，无法打开 EASY 发文页。' } satisfies CmbOpenEasyMailReply
      }
      if (!host.allowsEasyOrigin(ctx.easyOrigin)) {
        return { ok: false, error: '当前 EASY 站点不在允许范围内。' } satisfies CmbOpenEasyMailReply
      }
      const mailId = typeof message.mailId === 'string' ? message.mailId.trim() : ''
      if (!GUID_RE.test(mailId)) {
        return { ok: false, error: 'mail_id 无效，无法打开 EASY 发文页。' } satisfies CmbOpenEasyMailReply
      }
      const title = typeof message.title === 'string' ? message.title.trim() : ''
      const res = await host.executeScript({
        target: { tabId: ctx.easyTabId, frameIds: [0] },
        world: 'MAIN',
        func: runCmbEasyOpenMailTabPageWorld,
        args: [mailId, title],
      })
      const reply = res[0]?.result as CmbOpenEasyMailReply | undefined
      if (!reply?.ok) return reply ?? { ok: false, error: '打开 EASY 发文页失败。' }
      await host.focusTab?.(ctx.easyTabId)
      return { ok: true } satisfies CmbOpenEasyMailReply
    }

    return { ok: false, error: '不支持的招商自动化操作。' }
  }
}

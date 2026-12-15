import type { RecoveryTransport } from '../recovery/client'
import type { EasyConnectionContext } from '../shared/connection'
import {
  EASY_FILE_STATUS_CHANNEL,
  EASY_FILE_STATUS_LABELS,
  type EasyBatchUpdateFileStatusReply,
  type EasyFileStatusCode,
} from '../shared/easy-file-status-channel'
import { isRecord } from '../shared/guards'
import { WorkflowWal } from '../workflow/wal'

const APP_PATH = '/app.html'
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const VALID_STATUS_CODES = new Set<string>(['UN', 'IN', 'FN', 'SN'])
const BATCH_SIZE = 40

class EasyFileStatusWal extends WorkflowWal<
  { ok: boolean; error?: string; writeStarted?: boolean },
  { phase: 'init' | 'writing' | 'completed'; writeStarted: boolean; count: number }
> {
  protected completed(res: { ok: boolean }): boolean {
    return res.ok === true
  }
  protected notSent(res: { ok: boolean; writeStarted?: boolean }): boolean {
    return !res.ok && res.writeStarted === false
  }
}

export interface EasyFileStatusHost {
  extensionId: string
  journal: RecoveryTransport
  getConnectionContext(): EasyConnectionContext
  isWriteSwitchOpen(): boolean
  allowsEasyOrigin(origin: string): boolean
  warmEasySession?(): Promise<void>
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

export type EasyBatchFileStatusPageWorldResult =
  | { ok: true; verifiedByReadback?: boolean }
  | { ok: false; error: string; writeStarted: boolean }

/**
 * Injected into the connected EASY tab MAIN world:
 * Batch updates file status via CaseInfo.ashx?Call=SaveFileReceiveInfo (isbatch=true),
 * with bounded busy retry and GetFileReceiveInfo sample readback on ambiguous responses.
 * Must stay completely self-contained (zero outer references).
 */
export async function runEasyBatchFileStatusPageWorld(
  fileIds: string[],
  statusCode: EasyFileStatusCode,
  statusLabel: string,
  remark = ''
): Promise<EasyBatchFileStatusPageWorldResult> {
  const TIMEOUT_MS = 25_000
  const asRec = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  const asText = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
  const isBusyText = (msg: string): boolean => /系统繁忙|稍后重试|请稍候|busy/i.test(msg)
  const waitMs = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

  const postForm = async (params: Record<string, string>): Promise<Record<string, unknown>> => {
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, TIMEOUT_MS)
    try {
      const resp = await fetch('/AjaxServers/CaseInfo.ashx', {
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
        throw Object.assign(new Error(`HTTP ${resp.status}`), { httpStatus: resp.status })
      }
      const text = await resp.text()
      try {
        return asRec(JSON.parse(text))
      } catch {
        throw Object.assign(new Error('EASY 登录态已失效，请重新登录后重试。'), { nonRetryable: true })
      }
    } catch (err) {
      if (timedOut) throw new Error('请求超时')
      throw err
    } finally {
      clearTimeout(timer)
    }
  }

  const verifySamples = async (): Promise<boolean> => {
    if (!fileIds.length) return false
    const idxs = new Set<number>([0, Math.floor((fileIds.length - 1) / 2), fileIds.length - 1])
    const samples = [...idxs].map(i => fileIds[i]).filter(Boolean)
    const wanted = statusCode.toUpperCase()
    for (const id of samples) {
      try {
        const res = await postForm({
          Call: 'GetFileReceiveInfo',
          file_id: id,
          log_pagename: 'FileSearch.aspx',
        })
        const list = Array.isArray(res.FileReceiveInfo) ? res.FileReceiveInfo : []
        const info = asRec(list[0])
        if (asText(info.file_status_id).toUpperCase() !== wanted) return false
      } catch {
        return false
      }
    }
    return samples.length > 0
  }

  let lastMsg = '服务端未返回明确成功回执'
  let writeStarted = false
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      writeStarted = true
      const saveRes = await postForm({
        Call: 'SaveFileReceiveInfo',
        file_id: fileIds.join(';'),
        file_status_id: statusCode,
        file_status: statusLabel,
        sales_date: '',
        forward_date: '',
        cus_receive_date: '',
        cus_receipt_date: '',
        receive_name: '',
        remark,
        fileids: '',
        isbatch: 'true',
        log_pagename: 'FileSearch.aspx',
      })
      const ci = asRec(saveRes.ClientInfo)
      if (ci.IsLogin === false) {
        return { ok: false, error: 'EASY 登录态已失效，请重新登录后重试。', writeStarted: false }
      }
      if (ci.Result === true && ci.Status !== false) {
        return { ok: true }
      }
      lastMsg = asText(ci.Message) || lastMsg
      if (await verifySamples()) {
        return { ok: true, verifiedByReadback: true }
      }
      if (isBusyText(lastMsg) && attempt < 3) {
        await waitMs(300 * attempt)
        continue
      }
      break
    } catch (err) {
      lastMsg = err instanceof Error ? err.message : String(err)
      if (await verifySamples()) {
        return { ok: true, verifiedByReadback: true }
      }
      if (err && typeof err === 'object' && 'nonRetryable' in err) {
        return { ok: false, error: lastMsg, writeStarted: false }
      }
      if (attempt < 3 && /超时|HTTP\s*(?:408|429|5\d\d)|Failed to fetch|NetworkError/i.test(lastMsg)) {
        await waitMs(300 * attempt)
        continue
      }
      break
    }
  }
  return { ok: false, error: lastMsg, writeStarted }
}

export function createEasyFileStatusHandler(host: EasyFileStatusHost) {
  const wal = new EasyFileStatusWal(host.journal)

  const getFreshContext = async (): Promise<EasyConnectionContext> => {
    const cur = host.getConnectionContext()
    if (cur.sessionStatus !== 'authenticated' && host.warmEasySession) {
      try {
        await host.warmEasySession()
      } catch {
        // ignore warm-up failure
      }
      return host.getConnectionContext()
    }
    return cur
  }

  return async (
    message: Record<string, unknown>,
    sender: chrome.runtime.MessageSender
  ): Promise<EasyBatchUpdateFileStatusReply> => {
    if (!isAppSender(sender, host.extensionId)) {
      return { ok: false, error: '未授权的扩展页面请求。', updatedCount: 0 }
    }
    if (message.channel !== EASY_FILE_STATUS_CHANNEL || message.action !== 'batchUpdateStatus') {
      return { ok: false, error: '不支持的 EASY 文件状态操作。', updatedCount: 0 }
    }
    if (!host.isWriteSwitchOpen()) {
      return { ok: false, error: '写开关已关闭，已拦截批量修改文件状态。', updatedCount: 0 }
    }
    const statusCodeRaw = typeof message.statusCode === 'string' ? message.statusCode.trim().toUpperCase() : ''
    if (!VALID_STATUS_CODES.has(statusCodeRaw)) {
      return { ok: false, error: `不支持的文件状态编码：${statusCodeRaw || '(空)'}`, updatedCount: 0 }
    }
    const statusCode = statusCodeRaw as EasyFileStatusCode
    const statusLabel = EASY_FILE_STATUS_LABELS[statusCode]
    const workflowId = typeof message.workflowId === 'string' && message.workflowId.trim()
      ? message.workflowId.trim()
      : 'default'
    const remark = typeof message.remark === 'string' ? message.remark.trim() : ''

    const seen = new Set<string>()
    const fileIds: string[] = []
    if (Array.isArray(message.fileIds)) {
      for (const raw of message.fileIds) {
        if (typeof raw !== 'string') continue
        const trimmed = raw.trim()
        const lower = trimmed.toLowerCase()
        if (!GUID_RE.test(trimmed) || seen.has(lower)) continue
        seen.add(lower)
        fileIds.push(trimmed)
      }
    }
    if (!fileIds.length) {
      return { ok: false, error: '没有可修改状态的有效文件 ID（file_id）。', updatedCount: 0 }
    }

    const ctx = await getFreshContext()
    if (ctx.sessionStatus !== 'authenticated' || ctx.easyTabId == null || !ctx.operatorId) {
      return { ok: false, error: '未连接已登录的 EASY 账号。', updatedCount: 0 }
    }
    if (!host.allowsEasyOrigin(ctx.easyOrigin)) {
      return { ok: false, error: '当前 EASY 站点不在允许范围内。', updatedCount: 0 }
    }

    const expectedOrigin = ctx.easyOrigin
    const expectedOperator = ctx.operatorId.toLowerCase()
    const easyTabId = ctx.easyTabId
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

    const chunks: string[][] = []
    for (let i = 0; i < fileIds.length; i += BATCH_SIZE) {
      chunks.push(fileIds.slice(i, i + BATCH_SIZE))
    }

    let updatedCount = 0
    let skippedCount = 0

    for (const chunkIds of chunks) {
      const chunkKey = chunkIds.map(id => id.toLowerCase()).sort().join(',')
      const scope = JSON.stringify([
        'easy-file-status',
        expectedOrigin,
        expectedOperator,
        workflowId,
        statusCode,
        chunkKey,
      ])
      try {
        const res = await wal.run(
          scope,
          true,
          'easy-file-status',
          canDispatch,
          async checkpoint => {
            await checkpoint({ phase: 'writing', writeStarted: true, count: chunkIds.length })
            const injected = await host.executeScript({
              target: { tabId: easyTabId, frameIds: [0] },
              world: 'MAIN',
              func: runEasyBatchFileStatusPageWorld,
              args: [chunkIds, statusCode, statusLabel, remark],
            })
            const reply = (injected[0]?.result as EasyBatchFileStatusPageWorldResult | undefined) ?? {
              ok: false,
              error: 'EASY 页面未返回批量修改状态回执。',
              writeStarted: true,
            }
            if (reply.ok) {
              await checkpoint({ phase: 'completed', writeStarted: true, count: chunkIds.length })
            }
            return reply
          },
          {
            initial: { phase: 'init', writeStarted: false, count: chunkIds.length },
            canResume: (v): v is { phase: 'init' | 'writing' | 'completed'; writeStarted: boolean; count: number } =>
              isRecord(v) && v.writeStarted === false,
          }
        )
        if (!res.ok) {
          return {
            ok: false,
            error: res.error || `批量标记为「${statusLabel}」失败。`,
            updatedCount,
            failedFileIds: chunkIds,
          }
        }
        updatedCount += chunkIds.length
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (/已完成/.test(msg)) {
          skippedCount += chunkIds.length
          continue
        }
        return {
          ok: false,
          error: msg,
          updatedCount,
          failedFileIds: chunkIds,
        }
      }
    }

    return {
      ok: true,
      statusCode,
      statusLabel,
      updatedCount,
      skippedCount,
      batchCount: chunks.length,
    }
  }
}

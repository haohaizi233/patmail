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

export type EasyCheckFileStatusPageWorldResult =
  | {
      ok: true
      matchedIds: string[]
      unmatchedIds: string[]
      statusById: Record<string, string>
    }
  | {
      ok: false
      error: string
      matchedIds: string[]
      unmatchedIds: string[]
      statusById: Record<string, string>
    }

/**
 * Injected into the connected EASY tab MAIN world (read-only):
 * Queries GetFileReceiveInfo for each file_id with bounded concurrency to verify live file_status_id.
 * Must stay completely self-contained (zero outer references).
 */
export async function runEasyCheckFileStatusPageWorld(
  fileIds: string[],
  expectedStatusCode: EasyFileStatusCode
): Promise<EasyCheckFileStatusPageWorldResult> {
  const TIMEOUT_MS = 20_000
  const CONCURRENCY = 6
  const wanted = expectedStatusCode.toUpperCase()
  const asRec = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  const asText = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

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
        throw Object.assign(new Error('EASY 登录态已失效，请重新登录后重试。'), { loginExpired: true })
      }
    } catch (err) {
      if (timedOut) throw new Error('请求超时')
      throw err
    } finally {
      clearTimeout(timer)
    }
  }

  const matchedIds: string[] = []
  const unmatchedIds: string[] = []
  const statusById: Record<string, string> = {}
  let loginExpiredError: string | null = null
  let cursor = 0

  const worker = async (): Promise<void> => {
    while (!loginExpiredError) {
      const index = cursor
      cursor += 1
      if (index >= fileIds.length) return
      const id = fileIds[index]
      try {
        const res = await postForm({
          Call: 'GetFileReceiveInfo',
          file_id: id,
          log_pagename: 'FileReceiveInfo.aspx',
        })
        const ci = asRec(res.ClientInfo)
        if (ci.IsLogin === false) {
          loginExpiredError = 'EASY 登录态已失效，请重新登录后重试。'
          return
        }
        const list = Array.isArray(res.FileReceiveInfo) ? res.FileReceiveInfo : []
        const info = asRec(list[0])
        const actual = asText(info.file_status_id).toUpperCase()
        statusById[id] = actual || '(空)'
        if (actual === wanted) matchedIds.push(id)
        else unmatchedIds.push(id)
      } catch (err) {
        if (err && typeof err === 'object' && 'loginExpired' in err) {
          loginExpiredError = err instanceof Error ? err.message : 'EASY 登录态已失效，请重新登录后重试。'
          return
        }
        statusById[id] = '(查询失败)'
        unmatchedIds.push(id)
      }
    }
  }

  const poolSize = Math.min(CONCURRENCY, Math.max(1, fileIds.length))
  await Promise.all(Array.from({ length: poolSize }, () => worker()))

  if (loginExpiredError) {
    return { ok: false, error: loginExpiredError, matchedIds: [], unmatchedIds: fileIds, statusById: {} }
  }
  return { ok: true, matchedIds, unmatchedIds, statusById }
}

/**
 * Injected into the connected EASY tab MAIN world:
 * Batch updates file status via CaseInfo.ashx?Call=SaveFileReceiveInfo (isbatch=true),
 * always verifies live status via GetFileReceiveInfo readback, and falls back to
 * single-item SaveFileReceiveInfo (without isbatch) when batch update silently no-ops.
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

  const pickReadbackTargets = (ids: string[]): string[] => {
    if (ids.length <= 10) return ids.filter(Boolean)
    const idxs = new Set<number>([0, Math.floor((ids.length - 1) / 2), ids.length - 1])
    for (let i = 1; i < 9; i += 1) {
      idxs.add(Math.floor((i * (ids.length - 1)) / 9))
    }
    return [...idxs].sort((a, b) => a - b).map(i => ids[i]).filter(Boolean)
  }

  const readbackCheck = async (ids: string[]): Promise<{
    allMatched: boolean
    unmatchedIds: string[]
    statusById: Record<string, string>
    rowById: Record<string, Record<string, unknown>>
  }> => {
    const targets = pickReadbackTargets(ids)
    const wanted = statusCode.toUpperCase()
    const unmatchedIds: string[] = []
    const statusById: Record<string, string> = {}
    const rowById: Record<string, Record<string, unknown>> = {}
    if (!targets.length) {
      return { allMatched: false, unmatchedIds: [], statusById, rowById }
    }
    for (const id of targets) {
      try {
        const res = await postForm({
          Call: 'GetFileReceiveInfo',
          file_id: id,
          log_pagename: 'FileReceiveInfo.aspx',
        })
        const list = Array.isArray(res.FileReceiveInfo) ? res.FileReceiveInfo : []
        const info = asRec(list[0])
        rowById[id] = info
        const actual = asText(info.file_status_id).toUpperCase()
        statusById[id] = actual || '(空)'
        if (actual !== wanted) unmatchedIds.push(id)
      } catch {
        statusById[id] = '(查询失败)'
        unmatchedIds.push(id)
      }
    }
    return {
      allMatched: unmatchedIds.length === 0,
      unmatchedIds,
      statusById,
      rowById,
    }
  }

  const formatStatuses = (statusById: Record<string, string>, ids: string[]): string => {
    const uniq = [...new Set(ids.map(id => statusById[id] || '(空)'))]
    return uniq.join('、') || '(空)'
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
        log_pagename: 'FileReceiveInfo.aspx',
      })
      const ci = asRec(saveRes.ClientInfo)
      if (ci.IsLogin === false) {
        return { ok: false, error: 'EASY 登录态已失效，请重新登录后重试。', writeStarted: false }
      }
      if (ci.Result === true && ci.Status !== false) {
        const check = await readbackCheck(fileIds)
        if (check.allMatched) {
          return { ok: true, verifiedByReadback: true }
        }
        if (check.unmatchedIds.length <= 10) {
          for (const id of check.unmatchedIds) {
            const row = check.rowById[id] || {}
            const singleRes = await postForm({
              Call: 'SaveFileReceiveInfo',
              file_id: id,
              file_status_id: statusCode,
              file_status: statusLabel,
              sales_date: asText(row.sales_date),
              forward_date: asText(row.forward_date),
              cus_receive_date: asText(row.cus_receive_date),
              cus_receipt_date: asText(row.cus_receipt_date),
              receive_name: asText(row.receive_name),
              remark: remark || asText(row.remark),
              fileids: asText(row.fileids),
              log_pagename: 'FileReceiveInfo.aspx',
            })
            const sci = asRec(singleRes.ClientInfo)
            if (sci.IsLogin === false) {
              return { ok: false, error: 'EASY 登录态已失效，请重新登录后重试。', writeStarted: false }
            }
          }
          const recheck = await readbackCheck(check.unmatchedIds)
          if (recheck.allMatched) {
            return { ok: true, verifiedByReadback: true }
          }
          const actualStatuses = formatStatuses(recheck.statusById, recheck.unmatchedIds)
          return {
            ok: false,
            error: `EASY 返回保存成功，但回查状态未变更为「${statusLabel}」（当前：${actualStatuses}），已阻止写入完成标记。`,
            writeStarted: true,
          }
        }
        const actualStatuses = formatStatuses(check.statusById, check.unmatchedIds)
        return {
          ok: false,
          error: `EASY 返回保存成功，但回查状态未变更为「${statusLabel}」（当前：${actualStatuses}），已阻止写入完成标记。`,
          writeStarted: true,
        }
      }
      lastMsg = asText(ci.Message) || lastMsg
      if ((await readbackCheck(fileIds)).allMatched) {
        return { ok: true, verifiedByReadback: true }
      }
      if (isBusyText(lastMsg) && attempt < 3) {
        await waitMs(300 * attempt)
        continue
      }
      break
    } catch (err) {
      lastMsg = err instanceof Error ? err.message : String(err)
      if ((await readbackCheck(fileIds)).allMatched) {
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

    const checkLiveStatus = async (targetIds: string[]): Promise<EasyCheckFileStatusPageWorldResult> => {
      const injected = await host.executeScript({
        target: { tabId: easyTabId, frameIds: [0] },
        world: 'MAIN',
        func: runEasyCheckFileStatusPageWorld,
        args: [targetIds, statusCode],
      })
      return (injected[0]?.result as EasyCheckFileStatusPageWorldResult | undefined) ?? {
        ok: false,
        error: 'EASY 页面未返回文件状态核验结果。',
        matchedIds: [],
        unmatchedIds: targetIds,
        statusById: {},
      }
    }

    const executeBatchWrite = async (targetIds: string[]): Promise<EasyBatchFileStatusPageWorldResult> => {
      const injected = await host.executeScript({
        target: { tabId: easyTabId, frameIds: [0] },
        world: 'MAIN',
        func: runEasyBatchFileStatusPageWorld,
        args: [targetIds, statusCode, statusLabel, remark],
      })
      return (injected[0]?.result as EasyBatchFileStatusPageWorldResult | undefined) ?? {
        ok: false,
        error: 'EASY 页面未返回批量修改状态回执。',
        writeStarted: true,
      }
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
            const reply = await executeBatchWrite(chunkIds)
            if (reply.ok) {
              await checkpoint({ phase: 'completed', writeStarted: true, count: chunkIds.length })
            }
            return reply
          },
          {
            initial: { phase: 'init', writeStarted: false, count: chunkIds.length },
            canResume: (v): v is { phase: 'init' | 'writing' | 'completed'; writeStarted: boolean; count: number } =>
              isRecord(v) && v.writeStarted === false,
            verifyPending: async () => {
              const check = await checkLiveStatus(chunkIds)
              if (check.ok && check.unmatchedIds.length > 0) {
                return { phase: 'init', writeStarted: false, count: chunkIds.length }
              }
              return undefined
            },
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
        const isWalCompleted = msg.includes('该工作流写入已完成')
        const isWalPending = msg.includes('上次工作流写入结果未确认')
        if (isWalCompleted || isWalPending) {
          const live = await checkLiveStatus(chunkIds)
          if (!live.ok) {
            return {
              ok: false,
              error: live.error,
              updatedCount,
              failedFileIds: chunkIds,
            }
          }
          skippedCount += live.matchedIds.length
          if (live.unmatchedIds.length === 0) {
            continue
          }
          const unmatchedIds = live.unmatchedIds
          const reverifyScope = JSON.stringify([
            'easy-file-status',
            expectedOrigin,
            expectedOperator,
            workflowId,
            statusCode,
            unmatchedIds.map(id => id.toLowerCase()).sort().join(','),
          ])
          try {
            const retryRes = await wal.run(
              reverifyScope,
              false,
              'easy-file-status-reverify',
              canDispatch,
              async checkpoint => {
                await checkpoint({ phase: 'writing', writeStarted: true, count: unmatchedIds.length })
                const reply = await executeBatchWrite(unmatchedIds)
                if (reply.ok) {
                  await checkpoint({ phase: 'completed', writeStarted: true, count: unmatchedIds.length })
                }
                return reply
              },
              {
                initial: { phase: 'init', writeStarted: false, count: unmatchedIds.length },
                canResume: (v): v is { phase: 'init' | 'writing' | 'completed'; writeStarted: boolean; count: number } =>
                  isRecord(v) && v.writeStarted === false,
                verifyPending: async () => {
                  const recheck = await checkLiveStatus(unmatchedIds)
                  if (recheck.ok && recheck.unmatchedIds.length > 0) {
                    return { phase: 'init', writeStarted: false, count: unmatchedIds.length }
                  }
                  return undefined
                },
              }
            )
            if (!retryRes.ok) {
              return {
                ok: false,
                error: retryRes.error || `批量标记为「${statusLabel}」失败。`,
                updatedCount,
                failedFileIds: unmatchedIds,
              }
            }
            updatedCount += unmatchedIds.length
            continue
          } catch (retryErr) {
            return {
              ok: false,
              error: retryErr instanceof Error ? retryErr.message : String(retryErr),
              updatedCount,
              failedFileIds: unmatchedIds,
            }
          }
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

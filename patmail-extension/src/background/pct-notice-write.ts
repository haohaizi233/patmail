import type { NoticeActionRequest, NoticeSearchRequest } from '../api/notice-types'
import type { RecoveryTransport } from '../recovery/client'
import { isWriteSwitchOpen } from '../settings/write-switch'
import { isRecord } from '../shared/guards'
import { isMessage, MessageType } from '../shared/message'
import type { PctNoticeWriteTag } from '../shared/pct-notice-run'
import type { CustomerMode } from '../settings/customer-mode'
import { WorkflowWal } from '../workflow/wal'
import { dispatchRecoveryRequest } from './recovery'

interface PctWriteProgress {
  runId: string
  confirmed: Record<string, string[]>
  pending: { step: string; ids: string[] } | null
}

function hasWriteReceipt(result: unknown): boolean {
  return isMessage(result) && result.type === MessageType.NoticeActionResult && result.payload.ok === true &&
    isRecord(result.payload.data) && result.payload.data.ok === true && !result.payload.data.needCpcLogin &&
    result.payload.data.isErrorFee !== true && result.payload.data.replayAnalysis !== 'pending'
}

function hasResumableProgress(value: unknown): value is PctWriteProgress {
  return isRecord(value) && typeof value.runId === 'string' && value.pending === null && isRecord(value.confirmed) &&
    Object.values(value.confirmed).every(ids => Array.isArray(ids) && ids.every((id: unknown) => typeof id === 'string'))
}

type VerifyDeletion = (ids: readonly string[]) => Promise<boolean>

function withConfirmedTargets(progress: PctWriteProgress, step: string, ids: readonly string[]): PctWriteProgress {
  return { ...progress, pending: null, confirmed: { ...progress.confirmed,
    [step]: [...new Set([...(progress.confirmed[step] ?? []), ...ids])] } }
}

/** Recheck only the original saved PCT scope, using the current bound tab. */
export async function verifyPctNoticeDeletion(
  tag: PctNoticeWriteTag,
  mode: CustomerMode,
  ids: readonly string[],
  sameAccount: () => Promise<boolean>,
  search: (request: NoticeSearchRequest) => Promise<unknown>,
  journal: RecoveryTransport = dispatchRecoveryRequest
): Promise<boolean> {
  if (!ids.length || !await sameAccount()) return false
  const { payload } = await journal({ op: 'heads', slot: 'workflow-desk' })
  if (!Array.isArray(payload)) return false
  const originIndex = mode === 'large' ? 1 : 3
  let saved: Record<string, unknown> | undefined
  for (const head of payload as unknown[]) {
    if (!isRecord(head) || !isRecord(head.payload) || head.payload.id !== tag.runId || typeof head.scope !== 'string') continue
    const scope: unknown = JSON.parse(head.scope)
    if (Array.isArray(scope) && scope[0] === 'pct-notice-batch' && scope[originIndex] === tag.origin &&
      scope[originIndex + 1] === tag.operatorId.toLowerCase()) { saved = head.payload; break }
  }
  if (!saved || !isRecord(saved.download) || !Array.isArray(saved.accounts)) return false
  const { casename, appno, startTime, endTime, status } = saved.download
  if (typeof casename !== 'string' || typeof appno !== 'string' || typeof startTime !== 'string' ||
      typeof endTime !== 'string' || (status !== '' && status !== 'unprocess' && status !== 'process')) return false
  const accountKey = mode === 'large' ? 'largeId' : 'smeId'
  const accounts = new Set((saved.accounts as unknown[]).flatMap(item => isRecord(item) &&
    typeof item[accountKey] === 'string' && item[accountKey] ? [item[accountKey]] : []))
  if (!accounts.size) return false
  const targets = new Set(ids)
  for (const account of accounts) {
    const seen = new Set<string>()
    let total: number | undefined
    for (let pageIndex = 1; total === undefined || seen.size < total; pageIndex += 1) {
      if (pageIndex > 50) return false
      const response = await search({ tab: 'download', query: {
        account, casename, appno, startTime, endTime, status, pageIndex, pageSize: 200
      } })
      if (!isMessage(response) || response.type !== MessageType.SearchNoticeResult || !response.payload.ok) return false
      const data = response.payload.data
      if (data.tab !== 'download' || data.needCpcLogin || data.confirmedDownloadPage !== true || data.pageIndex !== pageIndex ||
          !Number.isSafeInteger(data.total) || data.total < 0 || (total !== undefined && data.total !== total)) return false
      total = data.total
      for (const row of data.rows) {
        if (typeof row.fid !== 'string' || !row.fid.trim()) return false
        const id = row.fid.trim()
        if (targets.has(id) || seen.has(id)) return false
        seen.add(id)
      }
      if (seen.size > total || (!data.rows.length && seen.size < total)) return false
    }
  }
  return sameAccount()
}

function selectTargets(request: NoticeActionRequest, run: PctNoticeWriteTag) {
  if ((request.action === 'importNotice' || request.action === 'importCloseCase') && run.importRound) {
    return {
      key: JSON.stringify([request.action, run.importRound]),
      ids: request.oaIds,
      pick: (indices: number[]): NoticeActionRequest => ({ ...request, oaIds: indices.map(index => request.oaIds[index]) })
    }
  }
  if (request.action === 'deleteDownloadOa' && !run.importRound) {
    return {
      key: request.action, ids: request.fids,
      pick: (indices: number[]): NoticeActionRequest => ({ ...request, fids: indices.map(index => request.fids[index]) })
    }
  }
  if (request.action === 'downloadTzsList' && request.isReplay && !run.importRound && request.fids?.length &&
      request.xlh?.length === request.fids.length) {
    const { fids, xlh } = request
    return {
      key: JSON.stringify([request.action, request.account]), ids: fids,
      pick: (indices: number[]): NoticeActionRequest => ({
        ...request, fids: indices.map(index => fids[index]), xlh: indices.map(index => xlh[index])
      })
    }
  }
  throw new Error('PCT 写操作的批次或目标不明确，已停止派发。')
}

export class PctNoticeWal extends WorkflowWal<unknown, PctWriteProgress> {
  constructor(journal: RecoveryTransport) { super(journal) }

  protected completed(result: unknown): boolean { return hasWriteReceipt(result) }

  runAction(
    request: NoticeActionRequest,
    tag: PctNoticeWriteTag,
    sameAccount: () => Promise<boolean>,
    send: (request: NoticeActionRequest) => Promise<unknown>,
    verifyDeletion?: VerifyDeletion,
    verifyReplay?: (ids: readonly string[]) => Promise<boolean>
  ): Promise<unknown> {
    const targets = selectTargets(request, tag)
    if (!Array.isArray(targets.ids) || !targets.ids.length ||
        targets.ids.some(id => typeof id !== 'string' || !id.trim())) {
      throw new Error('PCT 写操作没有有效目标。')
    }
    // Share the legacy account scope so older uncertain writes remain fenced.
    const scope = JSON.stringify(['pct-notice', tag.origin, tag.operatorId.toLowerCase(), ''])
    const initial: PctWriteProgress = { runId: tag.runId, confirmed: {}, pending: null }
    return this.run(scope, false, targets.key, () => true, async (save, previous) => {
      const progress = previous?.runId === tag.runId ? previous : initial
      const known = new Set(progress.confirmed[targets.key] ?? [])
      const confirmedImports = new Set(tag.importRound
        ? Object.entries(progress.confirmed).flatMap(([step, ids]) =>
          /^\["import(?:Notice|CloseCase)",[12]\]$/.test(step) ? ids : [])
        : [])
      const selected = new Set(known)
      const indices = targets.ids.flatMap((id, index) => {
        const key = id.trim()
        if (selected.has(key) || confirmedImports.has(key)) return []
        selected.add(key)
        return [index]
      })
      if (!indices.length) return {
        type: MessageType.NoticeActionResult,
        payload: { ok: true, data: { ok: true, message: '本批次已确认完成这些目标。' } }
      }
      const ids = indices.map(index => targets.ids[index].trim())
      await save({ ...progress, pending: { step: targets.key, ids } })
      if (!isWriteSwitchOpen() || !await sameAccount().catch(() => false) || !isWriteSwitchOpen()) {
        await save(progress)
        throw new Error('PCT 写开关或原 EASY 账号已变化，本批请求没有发送。')
      }
      const result = await send(targets.pick(indices))
      if (hasWriteReceipt(result)) {
        await save({ ...progress, confirmed: { ...progress.confirmed, [targets.key]: [...selected] } })
      } else if (request.action === 'downloadTzsList' && isMessage(result) && result.type === MessageType.NoticeActionResult &&
          result.payload.ok && isRecord(result.payload.data) && result.payload.data.ok === false && result.payload.data.replayAnalysis === 'busy') {
        await save(progress)
      } else if (request.action === 'deleteDownloadOa' && isMessage(result) && result.type === MessageType.NoticeActionResult &&
          !result.payload.ok && result.payload.error.code === 'INVALID_RESPONSE' && await verifyDeletion?.(ids).catch(() => false)) {
        await save(withConfirmedTargets(progress, targets.key, ids))
        return { type: MessageType.NoticeActionResult, payload: { ok: true, data: { ok: true, message: '已回查 EASY：目标已不在来文下载列表。' } } }
      } else if (isMessage(result) && result.type === MessageType.NoticeActionResult && result.payload.ok &&
          isRecord(result.payload.data) && result.payload.data.ok === true && result.payload.data.isErrorFee === true) {
        throw new Error('PCT 导入回执包含费用异常，请到 EASY 核对这批目标。')
      }
      return result
    }, {
      initial, canResume: hasResumableProgress,
      verifyPending: async value => {
        if (!isRecord(value) || value.runId !== tag.runId || !isRecord(value.pending) ||
            typeof value.pending.step !== 'string' || !Array.isArray(value.pending.ids)) return undefined
        const step = value.pending.step
        const verify = step === 'deleteDownloadOa' ? verifyDeletion : step.startsWith('["downloadTzsList",') ? verifyReplay : undefined
        if (!verify) return undefined
        const cleared: unknown = { ...value, pending: null }
        const ids = value.pending.ids.filter((id: unknown): id is string => typeof id === 'string' && Boolean(id.trim()))
        if (!ids.length || ids.length !== value.pending.ids.length || !hasResumableProgress(cleared) ||
            !await verify(ids).catch(() => false)) return undefined
        return withConfirmedTargets(cleared, step, ids)
      }
    })
  }
}

export const pctNoticeWal = new PctNoticeWal(dispatchRecoveryRequest)

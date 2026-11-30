import type { NoticeActionRequest, NoticeActionResult, NoticeSearchRequest } from '../api/notice-types'
import { FILE_SEARCH_TIMEOUT_MS } from '../api/file-search-params'
import type { RecoveryTransport } from '../recovery/client'
import { isWriteSwitchOpen } from '../settings/write-switch'
import { isRecord } from '../shared/guards'
import { isMessage, MessageType } from '../shared/message'
import { successfulReplayIds } from '../shared/notice-status'
import { isPctReplayHold, PCT_NOTICE_WRITE_TIMEOUT_MS, type PctNoticeWriteTag, type PctReplayHold } from '../shared/pct-notice-run'
import type { CustomerMode } from '../settings/customer-mode'
import { WorkflowWal } from '../workflow/wal'
import { filterPctEntriesForReplayHolds, type PctImportEntry } from '../workflow/pct-notice-import-plan'
import { dispatchRecoveryRequest } from './recovery'

interface PctWriteProgress {
  runId: string
  confirmed: Record<string, string[]>
  pending: { step: string; ids: string[]; baselineCaptured?: true } | null
  // A settled queue may have partial receipts. Keep the unresolved targets fenced while other replay batches proceed.
  heldReplay?: Record<string, string[]>
  replayBaselineBlocked?: string[]
  replayIdentities?: PctReplayHold[]
}

function hasWriteReceipt(result: unknown): boolean {
  return isMessage(result) && result.type === MessageType.NoticeActionResult && result.payload.ok === true &&
    isRecord(result.payload.data) && result.payload.data.ok === true && !result.payload.data.needCpcLogin &&
    result.payload.data.isErrorFee !== true && result.payload.data.replayAnalysis !== 'pending' &&
    !result.payload.data.pendingReplayCount
}

function validTargets(value: unknown): value is Record<string, string[]> {
  return isRecord(value) && Object.values(value).every(ids =>
    Array.isArray(ids) && ids.every((id: unknown) => typeof id === 'string' && Boolean(id.trim())))
}

function hasResumableProgress(value: unknown): value is PctWriteProgress {
  return isRecord(value) && typeof value.runId === 'string' && value.pending === null &&
    validTargets(value.confirmed) && (value.heldReplay === undefined || validTargets(value.heldReplay)) &&
    (value.replayBaselineBlocked === undefined || Array.isArray(value.replayBaselineBlocked) &&
      value.replayBaselineBlocked.every(id => typeof id === 'string')) &&
    (value.replayIdentities === undefined || Array.isArray(value.replayIdentities) && value.replayIdentities.every(isPctReplayHold))
}

type VerifyDeletion = (ids: readonly string[]) => Promise<boolean>

function withConfirmedTargets(progress: PctWriteProgress, step: string, ids: readonly string[]): PctWriteProgress {
  return { ...progress, pending: null, confirmed: { ...progress.confirmed,
    [step]: [...new Set([...(progress.confirmed[step] ?? []), ...ids])] } }
}

function reconcileReplay(progress: PctWriteProgress, step: string, ids: readonly string[], confirmed: readonly string[]): PctWriteProgress {
  const success = new Set(confirmed)
  const heldReplay = { ...progress.heldReplay }
  const stillHeld = ids.filter(id => !success.has(id))
  if (stillHeld.length) heldReplay[step] = stillHeld
  else delete heldReplay[step]
  return withConfirmedTargets({ ...progress, heldReplay }, step, ids.filter(id => success.has(id)))
}

function replayHoldCounts(progress: PctWriteProgress, requested: readonly string[]): Partial<NoticeActionResult> {
  const held = new Set(Object.values(progress.heldReplay ?? {}).flat())
  return held.size ? {
    pendingReplayCount: held.size,
    pendingReplayIds: [...held],
    pendingReplayIdentities: progress.replayIdentities?.filter(identity => held.has(identity.fid)),
    skippedReplayCount: requested.filter(id => held.has(id.trim())).length
  } : {}
}

type ReplayReadback = readonly string[] | { successes: readonly string[] }

function countNewReplayReceipts(progress: PctWriteProgress, successfulIds: readonly string[]): string[] {
  const older = new Set(progress.replayBaselineBlocked)
  return successfulIds.filter(id => !older.has(id))
}

/** An array accompanies a verified idle queue. The object carries receipts while the queue is still busy or unknown. */
export async function readPctReplayReceipts(
  ids: readonly string[],
  sameAccount: () => Promise<boolean>,
  read: (request: NoticeActionRequest) => Promise<unknown>,
  pause: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms))
): Promise<ReplayReadback | undefined> {
  let observed: readonly string[] | undefined
  for (const delay of [0, 2_000, 6_000, 15_000, 30_000]) {
    if (delay) await pause(delay)
    if (!await sameAccount()) return undefined
    const receipt = await read({ action: 'checkReplayAnalysis', fids: [...ids] }).catch(() => undefined)
    if (!isMessage(receipt) || receipt.type !== MessageType.NoticeActionResult) continue
    if (!receipt.payload.ok) {
      if (['SESSION_EXPIRED', 'AUTH_UNKNOWN', 'INVALID_QUERY'].includes(receipt.payload.error.code)) return undefined
      continue
    }
    const data = receipt.payload.data
    if (data.needCpcLogin) return undefined
    if (data.ok && Array.isArray(data.statusRows)) {
      const successes = successfulReplayIds(ids, data.statusRows)
      if (data.replayAnalysis === 'idle') return await sameAccount() ? successes : undefined
      observed = successes
    }
  }
  return observed?.length && await sameAccount() ? { successes: observed } : undefined
}

export async function readPctReplayBaseline(
  ids: readonly string[], read: (request: NoticeActionRequest) => Promise<unknown>
): Promise<readonly string[] | undefined> {
  const response = await read({ action: 'checkReplayAnalysis', fids: [...ids], receiptsOnly: true })
  if (!isMessage(response) || response.type !== MessageType.NoticeActionResult || !response.payload.ok ||
      !response.payload.data.ok || response.payload.data.needCpcLogin || !Array.isArray(response.payload.data.statusRows)) return undefined
  return successfulReplayIds(ids, response.payload.data.statusRows)
}

async function readPctDesk(
  tag: PctNoticeWriteTag,
  mode: CustomerMode,
  journal: RecoveryTransport
): Promise<Record<string, unknown> | undefined> {
  const { payload } = await journal({ op: 'heads', slot: 'workflow-desk' })
  if (!Array.isArray(payload)) return undefined
  const originIndex = mode === 'large' ? 1 : 3
  for (const head of payload as unknown[]) {
    if (!isRecord(head) || !isRecord(head.payload) || head.payload.id !== tag.runId || typeof head.scope !== 'string') continue
    const scope: unknown = JSON.parse(head.scope)
    if (Array.isArray(scope) && scope[0] === 'pct-notice-batch' && scope[originIndex] === tag.origin &&
      scope[originIndex + 1] === tag.operatorId.toLowerCase()) return head.payload
  }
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
  const deadline = Date.now() + PCT_NOTICE_WRITE_TIMEOUT_MS - 180_000
  const saved = await readPctDesk(tag, mode, journal)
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
      const timeLeft = deadline - Date.now()
      if (pageIndex > 50 || timeLeft < FILE_SEARCH_TIMEOUT_MS[0]) return false
      const timeoutMs = mode === 'sme' ? FILE_SEARCH_TIMEOUT_MS.filter(limit => limit <= timeLeft).at(-1) : undefined
      const response = await search({ tab: 'download', ...(timeoutMs ? { timeoutMs } : {}), query: {
        account, casename, appno, startTime, endTime, status: '', pageIndex, pageSize: 200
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

async function approvedPartialImport(
  journal: RecoveryTransport, tag: PctNoticeWriteTag, request: NoticeActionRequest, held: ReadonlySet<string>
): Promise<boolean> {
  if (!tag.importRound || (request.action !== 'importNotice' && request.action !== 'importCloseCase')) return false
  for (const mode of ['large', 'sme'] as const) {
    const saved = await readPctDesk(tag, mode, journal)
    const plan = saved?.partialReplayHolds
    if (!saved || !isRecord(plan) || !Array.isArray(plan.large) || !Array.isArray(plan.sme) || !Array.isArray(saved.importClaims) ||
        !Array.isArray(saved.importEntries)) continue
    if (!plan.large.every(isPctReplayHold) || !plan.sme.every(isPctReplayHold)) continue
    const ownHolds = mode === 'large' ? plan.large : plan.sme
    if ([...held].some(id => !ownHolds.some(hold => hold.fid === id))) continue
    const allHolds = [...plan.large, ...plan.sme]
    const entries = (saved.importEntries as PctImportEntry[]).filter(entry => entry.systems?.[0] === mode)
    const eligibleKeys = new Set(filterPctEntriesForReplayHolds(entries, allHolds).map(entry => entry.key))
    const claimed = new Set((saved.importClaims as unknown[]).flatMap(claim => isRecord(claim) &&
      typeof claim.key === 'string' && typeof claim.oaId === 'string' && eligibleKeys.has(claim.key) &&
      claim.mode === mode && claim.round === tag.importRound && claim.action === request.action ? [claim.oaId] : []))
    return request.oaIds.every(id => claimed.has(id))
  }
  return false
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
  constructor(private readonly recoveryJournal: RecoveryTransport) { super(recoveryJournal) }

  protected completed(result: unknown): boolean { return hasWriteReceipt(result) }

  runAction(
    request: NoticeActionRequest,
    tag: PctNoticeWriteTag,
    sameAccount: () => Promise<boolean>,
    send: (request: NoticeActionRequest) => Promise<unknown>,
    verifyDeletion?: VerifyDeletion,
    verifyReplay?: (ids: readonly string[]) => Promise<ReplayReadback | undefined>,
    readBaseline?: (ids: readonly string[]) => Promise<readonly string[] | undefined>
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
      let progress = previous?.runId === tag.runId ? previous : initial
      if (progress.pending) throw new Error('上次工作流写入结果未确认，已保存逐条回执，等待原站队列复核。')
      if (previous?.runId !== tag.runId && Object.values(previous?.heldReplay ?? {}).some(ids => ids.length)) {
        throw new Error('上个 PCT 批次仍有二次分析回执待核验，请续办原批次。')
      }
      const isReplay = request.action === 'downloadTzsList'
      if (verifyReplay) {
        const requested = new Set(targets.ids.map(id => id.trim()))
        for (const [step, ids] of Object.entries(progress.heldReplay ?? {})) {
          if (isReplay && !ids.some(id => requested.has(id))) continue
          const receipt = await verifyReplay(ids).catch(() => undefined)
          const confirmed = receipt && !('successes' in receipt) ? countNewReplayReceipts(progress, receipt) : []
          if (ids.some(id => confirmed.includes(id))) {
            progress = reconcileReplay(progress, step, ids, confirmed)
            await save(progress)
          }
        }
      }
      const held = new Set(Object.values(progress.heldReplay ?? {}).flat())
      if (held.size && !isReplay && !await approvedPartialImport(this.recoveryJournal, tag, request, held)) {
        throw new Error(`还有 ${held.size} 条二次分析回执待核验，未通过本批隔离后的导入复核。`)
      }
      const replayCounts = isReplay ? replayHoldCounts(progress, targets.ids) : held.size ? { pendingReplayCount: held.size } : {}
      const known = new Set(progress.confirmed[targets.key] ?? [])
      const confirmedImports = new Set(tag.importRound
        ? Object.entries(progress.confirmed).flatMap(([step, ids]) =>
          /^\["import(?:Notice|CloseCase)",[12]\]$/.test(step) ? ids : [])
        : [])
      const selected = new Set(known)
      const indices = targets.ids.flatMap((id, index) => {
        const key = id.trim()
        if (held.has(key) || selected.has(key) || confirmedImports.has(key)) return []
        selected.add(key)
        return [index]
      })
      if (!indices.length) return {
        type: MessageType.NoticeActionResult,
        payload: { ok: true, data: { ok: true,
          message: held.size ? '缺少回执的目标已保留待核验。' : '本批次已确认完成这些目标。', ...replayCounts } }
      }
      const ids = indices.map(index => targets.ids[index].trim())
      const baseline = isReplay ? await readBaseline?.(ids).catch(() => undefined) : undefined
      const identities = isReplay ? tag.replayIdentities?.filter(identity => ids.includes(identity.fid)) : undefined
      const prepared = {
        ...progress,
        ...(readBaseline && isReplay ? { replayBaselineBlocked: [...new Set([...(progress.replayBaselineBlocked ?? []), ...(baseline ?? ids)])] } : {}),
        ...(identities?.length ? { replayIdentities: [...(progress.replayIdentities ?? []), ...identities] } : {})
      }
      await save({ ...prepared, pending: { step: targets.key, ids, ...(baseline ? { baselineCaptured: true } : {}) } })
      if (!isWriteSwitchOpen() || !await sameAccount().catch(() => false) || !isWriteSwitchOpen()) {
        await save(progress)
        throw new Error('PCT 写开关或原 EASY 账号已变化，本批请求没有发送。')
      }
      const result = await send(targets.pick(indices))
      if (isReplay && isMessage(result) && result.type === MessageType.NoticeActionResult && result.payload.ok &&
          result.payload.data.ok && !result.payload.data.needCpcLogin &&
          result.payload.data.replayQueueIdle === true && Array.isArray(result.payload.data.statusRows) &&
          await sameAccount().catch(() => false)) {
        const successes = countNewReplayReceipts(prepared, successfulReplayIds(ids, result.payload.data.statusRows))
        const allHeld = [...new Set([...(progress.heldReplay?.[targets.key] ?? []), ...ids])]
        const reconciled = reconcileReplay(prepared, targets.key, allHeld, successes)
        await save(reconciled)
        return { ...result, payload: { ...result.payload, data: {
          ...result.payload.data, replayAnalysis: 'idle', ...replayHoldCounts(reconciled, targets.ids)
        } } }
      }
      if (hasWriteReceipt(result)) {
        await save({ ...prepared, confirmed: { ...progress.confirmed, [targets.key]: [...selected] } })
        if (held.size && isMessage(result) && result.type === MessageType.NoticeActionResult && result.payload.ok) {
          return { ...result, payload: { ...result.payload, data: { ...result.payload.data, ...replayCounts } } }
        }
      } else if (request.action === 'downloadTzsList' && isMessage(result) && result.type === MessageType.NoticeActionResult &&
          result.payload.ok && isRecord(result.payload.data) && result.payload.data.ok === false && result.payload.data.replayAnalysis === 'busy') {
        await save(progress)
      } else if (request.action === 'deleteDownloadOa' && isMessage(result) && result.type === MessageType.NoticeActionResult &&
          !result.payload.ok && ['INVALID_RESPONSE', 'UNEXPECTED_HTML', 'NETWORK_ERROR', 'REQUEST_TIMEOUT', 'HTTP_ERROR'].includes(result.payload.error.code)) {
        if (await verifyDeletion?.(ids).catch(() => false)) {
          await save(withConfirmedTargets(progress, targets.key, ids))
          return { type: MessageType.NoticeActionResult, payload: { ok: true, data: { ok: true, message: '已回查 EASY：目标已不在来文下载列表。' } } }
        }
        return { type: MessageType.NoticeActionResult, payload: { ok: false, error: {
          code: 'FLOW_STATUS_UNVERIFIED', message: '删除回执待核验。续办时将先回查原批次目标。'
        } } }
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
        const cleared: unknown = { ...value, pending: null }
        const ids = value.pending.ids.filter((id: unknown): id is string => typeof id === 'string' && Boolean(id.trim()))
        if (!ids.length || ids.length !== value.pending.ids.length || !hasResumableProgress(cleared)) return undefined
        if (step === 'deleteDownloadOa' && await verifyDeletion?.(ids).catch(() => false)) {
          return withConfirmedTargets(cleared, step, ids)
        }
        if (step.startsWith('["downloadTzsList",') && verifyReplay) {
          const receipt = await verifyReplay(ids).catch(() => undefined)
          if (!receipt) return undefined
          if ('successes' in receipt) {
            if (value.pending.baselineCaptured !== true) return undefined
            const confirmed = countNewReplayReceipts(cleared, receipt.successes).filter(id => ids.includes(id))
            if (!confirmed.length) return undefined
            return { ...withConfirmedTargets(cleared, step, confirmed), pending: { step, ids, baselineCaptured: true } }
          }
          const confirmed = countNewReplayReceipts(cleared, [...receipt, ...(cleared.confirmed[step] ?? [])])
          const allHeld = [...new Set([...(cleared.heldReplay?.[step] ?? []), ...ids])]
          return reconcileReplay(cleared, step, allHeld, confirmed)
        }
        return undefined
      }
    })
  }
}

export const pctNoticeWal = new PctNoticeWal(dispatchRecoveryRequest)

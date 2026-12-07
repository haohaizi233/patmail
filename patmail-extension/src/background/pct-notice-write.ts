import type { NoticeActionRequest, NoticeActionResult, NoticeSearchRequest } from '../api/notice-types'
import { FILE_SEARCH_TIMEOUT_MS } from '../api/file-search-params'
import type { RecoveryTransport } from '../recovery/client'
import { isWriteSwitchOpen } from '../settings/write-switch'
import { isRecord } from '../shared/guards'
import { isQueryGuid } from '../query/query-validator'
import { isMessage, MessageType } from '../shared/message'
import { failedReplayIds, successfulReplayIds } from '../shared/notice-status'
import { isPctReplayHold, isPctReplayRetryLimit, PCT_NOTICE_WRITE_TIMEOUT_MS, PCT_REPLAY_RECEIPT_BATCH_SIZE, PCT_REPLAY_RETRY_LIMIT, PCT_REPLAY_RETRY_MAX, type PctDeletionReadbackProgress, type PctNoticeWriteTag, type PctReplayHold } from '../shared/pct-notice-run'
import type { CustomerMode } from '../settings/customer-mode'
import { WorkflowWal } from '../workflow/wal'
import { filterPctEntriesForReplayHolds, replayHoldIdentity, type PctImportEntry } from '../workflow/pct-notice-import-plan'
import { dispatchRecoveryRequest } from './recovery'

interface PctWriteProgress {
  runId: string
  confirmed: Record<string, string[]>
  pending: { step: string; ids: string[]; baselineCaptured?: true; replayAccepted?: true; deleteAccounts?: string[]; replayCleanup?: string[] } | null
  // A settled queue may have partial receipts. Keep the unresolved targets fenced while other replay batches proceed.
  heldReplay?: Record<string, string[]>
  failedReplay?: Record<string, string[]>
  historicalReplay?: Record<string, string[]>
  isolatedReplayRetries?: Record<string, string[]>
  replayRetryCounts?: Record<string, Record<string, number>>
  replayBaselineBlocked?: string[]
  replayCleanupConfirmed?: string[]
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
    (value.failedReplay === undefined || validTargets(value.failedReplay)) &&
    (value.historicalReplay === undefined || validTargets(value.historicalReplay)) &&
    (value.isolatedReplayRetries === undefined || validTargets(value.isolatedReplayRetries)) &&
    (value.replayRetryCounts === undefined || isRecord(value.replayRetryCounts) &&
      Object.values(value.replayRetryCounts).every(counts => isRecord(counts) &&
        Object.values(counts).every(count => typeof count === 'number' && Number.isInteger(count) && count >= 1 && count <= PCT_REPLAY_RETRY_MAX))) &&
    (value.replayBaselineBlocked === undefined || Array.isArray(value.replayBaselineBlocked) &&
      value.replayBaselineBlocked.every(id => typeof id === 'string')) &&
    (value.replayCleanupConfirmed === undefined || Array.isArray(value.replayCleanupConfirmed) &&
      value.replayCleanupConfirmed.every(id => typeof id === 'string' && Boolean(id.trim()))) &&
    (value.replayIdentities === undefined || Array.isArray(value.replayIdentities) && value.replayIdentities.every(isPctReplayHold))
}

type VerifyDeletion = (ids: readonly string[], targetAccounts?: readonly string[]) => Promise<boolean>
type VerifyPendingDownloads = (account: string, identities: readonly PctReplayHold[]) => Promise<readonly string[]>

function withConfirmedTargets(progress: PctWriteProgress, step: string, ids: readonly string[]): PctWriteProgress {
  return { ...progress, pending: null, confirmed: { ...progress.confirmed,
    [step]: [...new Set([...(progress.confirmed[step] ?? []), ...ids])] } }
}

function withConfirmedDeletion(progress: PctWriteProgress, ids: readonly string[], cleanup: readonly string[]): PctWriteProgress {
  return withConfirmedTargets(cleanup.length ? { ...progress,
    replayCleanupConfirmed: [...new Set([...(progress.replayCleanupConfirmed ?? []), ...cleanup])]
  } : progress, 'deleteDownloadOa', ids)
}

function reconcileReplay(progress: PctWriteProgress, step: string, ids: readonly string[], confirmed: readonly string[],
  failures: readonly string[] = [], listSuccesses: readonly string[] = []): PctWriteProgress {
  const success = new Set([...confirmed, ...(progress.confirmed[step] ?? [])])
  const baseline = new Set(progress.replayBaselineBlocked)
  const historical = new Set(progress.historicalReplay?.[step])
  for (const id of listSuccesses) historical.add(id)
  const terminalFailures = new Set([...(progress.failedReplay?.[step] ?? []), ...failures])
  for (const id of success) terminalFailures.delete(id)
  const fresh: string[] = []
  for (const id of ids) {
    if (!success.has(id)) continue
    if (baseline.has(id)) historical.add(id)
    else fresh.push(id)
  }
  const heldReplay = { ...progress.heldReplay }
  const stillHeld = ids.filter(id => !success.has(id) && !historical.has(id))
  if (stillHeld.length) heldReplay[step] = stillHeld
  else delete heldReplay[step]
  const failedReplay = { ...progress.failedReplay }
  const failedForStep = ids.filter(id => terminalFailures.has(id) && !success.has(id) && !historical.has(id))
  if (failedForStep.length) failedReplay[step] = failedForStep
  else delete failedReplay[step]
  const historicalReplay = historical.size ? { ...progress.historicalReplay, [step]: [...historical] } : progress.historicalReplay
  return withConfirmedTargets({ ...progress, heldReplay, failedReplay, historicalReplay }, step, fresh)
}

function failedHeldReplayIds(progress: PctWriteProgress): string[] {
  const held = new Set(Object.values(progress.heldReplay ?? {}).flat())
  return [...new Set(Object.values(progress.failedReplay ?? {}).flat().filter(id => held.has(id)))]
}

function missingHeldReplayIds(progress: PctWriteProgress): string[] {
  const failed = new Set(failedHeldReplayIds(progress))
  return [...new Set(Object.values(progress.heldReplay ?? {}).flat().filter(id => !failed.has(id)))]
}

function replayRetryCount(progress: PctWriteProgress, step: string, id: string): number {
  const counts = progress.replayRetryCounts?.[step]
  return counts && Object.hasOwn(counts, id) ? counts[id] : Number(progress.isolatedReplayRetries?.[step]?.includes(id) ?? false)
}

function replayHoldCounts(progress: PctWriteProgress, requested: readonly string[], step: string,
  retryLimit = PCT_REPLAY_RETRY_LIMIT): Partial<NoticeActionResult> {
  const held = new Set(Object.values(progress.heldReplay ?? {}).flat())
  const failed = new Set(failedHeldReplayIds(progress))
  const historical = new Set(Object.values(progress.historicalReplay ?? {}).flat())
  const historicalReplayCount = requested.filter(id => historical.has(id.trim())).length
  return { ...(historicalReplayCount ? { historicalReplayCount } : {}), ...(failed.size ? {
    failedReplayCount: failed.size, failedReplayIds: [...failed]
  } : {}), ...(held.size ? {
    retryableReplayIds: (progress.heldReplay?.[step] ?? []).filter(id =>
      replayRetryCount(progress, step, id) < retryLimit),
    pendingReplayCount: held.size,
    pendingReplayIds: [...held],
    pendingReplayIdentities: progress.replayIdentities?.filter(identity => held.has(identity.fid)),
    skippedReplayCount: requested.filter(id => held.has(id.trim())).length
  } : {}) }
}

/** An array is a settled readback with no failures. An object carries partial evidence until queueSettled is true. */
type ReplayReadback = readonly string[] | {
  successes: readonly string[]
  failures?: readonly string[]
  downloadedWithoutAnalysis?: readonly string[]
  unreportedIds?: readonly string[]
  queueSettled?: boolean
}

interface ReplayRetryContext {
  sameAccount(): Promise<boolean>
  verify(ids: readonly string[]): Promise<ReplayReadback | undefined>
  baseline(ids: readonly string[]): Promise<readonly string[] | undefined>
  send(request: NoticeActionRequest): Promise<unknown>
  close(): Promise<void>
}

function isSettledReplayIds(receipt: ReplayReadback | undefined): receipt is readonly string[] {
  return Array.isArray(receipt)
}

function readbackSuccesses(receipt: ReplayReadback | undefined): readonly string[] {
  return isSettledReplayIds(receipt) ? receipt : receipt?.successes ?? []
}

function readbackFailures(receipt: ReplayReadback | undefined): readonly string[] {
  return isSettledReplayIds(receipt) ? [] : receipt?.failures ?? []
}

function readbackSettled(receipt: ReplayReadback | undefined): boolean {
  return isSettledReplayIds(receipt) || receipt?.queueSettled === true
}

function downloadedWithoutAnalysis(receipt: ReplayReadback | undefined): readonly string[] {
  return !isSettledReplayIds(receipt) && receipt?.queueSettled === true ? receipt.downloadedWithoutAnalysis ?? [] : []
}

function noticeKey(value: string): string {
  return value.normalize('NFKC').toUpperCase().replace(/\s+/g, '')
}

function isSamePctNotice(left: PctReplayHold, right: PctReplayHold): boolean {
  return left.fid === right.fid && noticeKey(left.serial) === noticeKey(right.serial) &&
    left.applications.some(app => noticeKey(app).startsWith('PCT/') &&
      right.applications.some(other => noticeKey(other) === noticeKey(app)))
}

function countNewReplayReceipts(progress: PctWriteProgress, successfulIds: readonly string[]): string[] {
  const older = new Set(progress.replayBaselineBlocked)
  return successfulIds.filter(id => !older.has(id))
}

function fencedDeletionTargets(ids: readonly string[], held: ReadonlySet<string>, progress: PctWriteProgress,
  identities: readonly PctReplayHold[] | undefined): Set<string> {
  if (!held.size) return new Set()
  const unresolved = (progress.replayIdentities ?? []).filter(identity => held.has(identity.fid))
  const identified = new Set(unresolved.map(identity => identity.fid))
  if (identified.size !== held.size) return new Set(ids.map(id => id.trim()))
  const serials = new Set(unresolved.map(identity => noticeKey(identity.serial)))
  const applications = new Set(unresolved.flatMap(identity => identity.applications.map(noticeKey)))
  const byId = new Map(identities?.map(identity => [identity.fid, identity]))
  return new Set(ids.map(id => id.trim()).filter(id => {
    const identity = byId.get(id)
    return held.has(id) || !identity || serials.has(noticeKey(identity.serial)) ||
      identity.applications.some(app => applications.has(noticeKey(app)))
  }))
}

/** Read explicit success and failure rows from the same verified queue. Missing or unknown rows keep the intent pending. */
export async function readPctReplayReceipts(
  ids: readonly string[],
  sameAccount: () => Promise<boolean>,
  read: (request: NoticeActionRequest) => Promise<unknown>,
  pause: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms)),
  waitForRows = false
): Promise<ReplayReadback | undefined> {
  let observed = false
  let queueSettled = false
  let failures: string[] = []
  let downloaded: string[] = []
  let unreported: string[] = []
  const confirmed = new Set<string>()
  const delays = [0, 2_000, 6_000, 15_000, 30_000]
  // The queue can report idle while a large account batch still has unpublished row receipts.
  if (waitForRows) delays.push(...Array<number>(18).fill(30_000))
  for (const delay of delays) {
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
      observed = true
      queueSettled = data.replayAnalysis === 'idle'
      for (const id of successfulReplayIds(ids, data.statusRows)) confirmed.add(id)
      failures = failedReplayIds(ids, data.statusRows).filter(id => !confirmed.has(id))
      // This is a download receipt for the stale row, not a successful replay analysis.
      if (queueSettled) {
        const rowsById = new Map<string, boolean>()
        for (const row of data.statusRows) {
          if (typeof row.fid !== 'string') continue
          const id = row.fid.trim()
          rowsById.set(id, !rowsById.has(id) && row.status === null &&
            typeof row.remark === 'string' && row.remark.trim() === '通知书下载成功')
        }
        downloaded = ids.filter(id => rowsById.get(id) && !confirmed.has(id))
        // A multi-page receipt can contain only successful pages. Absence is evidence only for a single status request.
        unreported = ids.length <= PCT_REPLAY_RECEIPT_BATCH_SIZE
          ? ids.filter(id => !rowsById.has(id) && !confirmed.has(id)) : []
      }
      if (queueSettled && (!waitForRows || confirmed.size + new Set(failures).size === ids.length)) {
        if (!await sameAccount()) return undefined
        const successes = ids.filter(id => confirmed.has(id))
        return failures.length || downloaded.length || unreported.length
          ? { successes, failures, ...(downloaded.length ? { downloadedWithoutAnalysis: downloaded } : {}),
            ...(unreported.length ? { unreportedIds: unreported } : {}), queueSettled: true } : successes
      }
      if (confirmed.size === ids.length) {
        return await sameAccount() ? { successes: ids.filter(id => confirmed.has(id)) } : undefined
      }
    }
  }
  if (!observed || !await sameAccount()) return undefined
  const successes = ids.filter(id => confirmed.has(id))
  if (queueSettled && !failures.length && !downloaded.length && !unreported.length) return successes
  return { successes, ...(queueSettled ? { queueSettled: true, failures,
    ...(downloaded.length ? { downloadedWithoutAnalysis: downloaded } : {}),
    ...(unreported.length ? { unreportedIds: unreported } : {}) } : {}) }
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

export async function readPctReplayListSuccesses(
  tag: PctNoticeWriteTag,
  mode: CustomerMode,
  account: string,
  identities: readonly PctReplayHold[],
  sameAccount: () => Promise<boolean>,
  search: (request: NoticeSearchRequest) => Promise<unknown>,
  journal: RecoveryTransport = dispatchRecoveryRequest
): Promise<string[]> {
  if (!identities.length || !await sameAccount()) return []
  const saved = await readPctDesk(tag, mode, journal)
  const accountKey = mode === 'large' ? 'largeId' : 'smeId'
  if (!saved || !isRecord(saved.replay) || !Array.isArray(saved.accounts) ||
      !saved.accounts.some(value => isRecord(value) && value[accountKey] === account)) return []
  const { applyType, applyNo, caseName, noticeName, xlh, startTime, endTime } = saved.replay
  if ((applyType !== '' && applyType !== '1' && applyType !== '2' && applyType !== '3') ||
      typeof applyNo !== 'string' || typeof caseName !== 'string' || typeof noticeName !== 'string' ||
      typeof xlh !== 'string' || typeof startTime !== 'string' || typeof endTime !== 'string') return []
  const targets = new Map(identities.map(identity => [identity.fid, identity.serial.trim()]))
  const seen = new Set<string>()
  const matches: string[] = []
  let total: number | undefined
  for (let pageIndex = 1; total === undefined || seen.size < total; pageIndex += 1) {
    if (pageIndex > 15) return []
    const response = await search({ tab: 'replay', query: {
      account, applyType, applyNo, caseName, noticeName, xlh, startTime, endTime, pageIndex, pageSize: 200
    } })
    if (!isMessage(response) || response.type !== MessageType.SearchNoticeResult || !response.payload.ok) return []
    const data = response.payload.data
    if (data.needCpcLogin || data.tab !== 'replay' || data.pageIndex !== pageIndex ||
        !Number.isSafeInteger(data.total) || (total !== undefined && total !== data.total)) return []
    total = data.total
    for (const row of data.rows) {
      if (typeof row.fid !== 'string' || !row.fid.trim()) return []
      const id = row.fid.trim()
      if (seen.has(id)) return []
      seen.add(id)
      if (typeof row.fawenxlh === 'string' && targets.get(id) === row.fawenxlh.trim()) {
        matches.push(...successfulReplayIds([id], [row]))
      }
    }
    if (seen.size > total || (!data.rows.length && seen.size < total)) return []
  }
  return await sameAccount() ? matches : []
}

async function readPctDownloadScope(tag: PctNoticeWriteTag, mode: CustomerMode, journal: RecoveryTransport) {
  const saved = await readPctDesk(tag, mode, journal)
  if (!saved || !isRecord(saved.download) || !Array.isArray(saved.accounts)) return
  const { casename, appno, startTime, endTime, status } = saved.download
  if (typeof casename !== 'string' || typeof appno !== 'string' || typeof startTime !== 'string' ||
      typeof endTime !== 'string' || (status !== '' && status !== 'unprocess' && status !== 'process')) return
  const accountKey = mode === 'large' ? 'largeId' : 'smeId'
  const savedAccounts = new Set((saved.accounts as unknown[]).flatMap(item => isRecord(item) &&
    typeof item[accountKey] === 'string' && item[accountKey] ? [item[accountKey]] : []))
  return { savedFilters: { casename, appno, startTime, endTime, status } as const, savedAccounts }
}

/** Verify that the very same old object is currently pending download in its saved CPC account. */
export async function readPctPendingDownloadIds(
  tag: PctNoticeWriteTag,
  mode: CustomerMode,
  account: string,
  identities: readonly PctReplayHold[],
  sameAccount: () => Promise<boolean>,
  search: (request: NoticeSearchRequest) => Promise<unknown>,
  journal: RecoveryTransport = dispatchRecoveryRequest
): Promise<string[]> {
  if (!identities.length || !await sameAccount()) return []
  const scope = await readPctDownloadScope(tag, mode, journal)
  if (!scope?.savedAccounts.has(account)) return []
  const expected = new Map(identities.map(identity => [identity.fid, identity]))
  const matched: string[] = []
  const seen = new Set<string>()
  let total: number | undefined
  for (let pageIndex = 1; pageIndex <= 15 && (total === undefined || seen.size < total); pageIndex += 1) {
    const result = await search({ tab: 'download', query: {
      ...scope.savedFilters, status: 'unprocess', account, pageIndex, pageSize: 200
    } }).catch(() => undefined)
    if (!isMessage(result) || result.type !== MessageType.SearchNoticeResult || !result.payload.ok) break
    const data = result.payload.data
    if (data.tab !== 'download' || data.needCpcLogin || data.confirmedDownloadPage !== true || data.pageIndex !== pageIndex ||
        !Number.isSafeInteger(data.total) || data.total < 0 || (total !== undefined && total !== data.total)) break
    total = data.total
    for (const row of data.rows) {
      if (typeof row.fid !== 'string' || !row.fid.trim() || seen.has(row.fid.trim())) return []
      const id = row.fid.trim()
      seen.add(id)
      const target = expected.get(id)
      const visible = target && replayHoldIdentity(row)
      if (target && visible && isSamePctNotice(target, visible)) matched.push(id)
    }
    if (seen.size > total) return []
    if (!data.rows.length || matched.length === expected.size) break
  }
  return matched.length && await sameAccount() ? matched : []
}

/** Recheck only the original saved PCT scope, using the current bound tab. */
export async function verifyPctNoticeDeletion(
  tag: PctNoticeWriteTag,
  mode: CustomerMode,
  ids: readonly string[],
  sameAccount: () => Promise<boolean>,
  search: (request: NoticeSearchRequest) => Promise<unknown>,
  journal: RecoveryTransport = dispatchRecoveryRequest,
  targetAccounts?: readonly string[],
  report?: (event: PctDeletionReadbackProgress) => void
): Promise<boolean> {
  if (!ids.length || !await sameAccount()) return false
  const deadline = Date.now() + PCT_NOTICE_WRITE_TIMEOUT_MS - 180_000
  const scope = await readPctDownloadScope(tag, mode, journal)
  if (!scope) return false
  const { savedFilters, savedAccounts } = scope
  const accounts = targetAccounts ? new Set(targetAccounts) : savedAccounts
  if (!accounts.size || [...accounts].some(account => !savedAccounts.has(account))) return false
  const targets = new Set(ids)
  let accountIndex = 0
  async function readAccount(account: string): Promise<'absent' | 'present' | 'incomplete'> {
    const seen = new Set<string>()
    let total: number | undefined
    for (let pageIndex = 1; total === undefined || seen.size < total; pageIndex += 1) {
      const timeLeft = deadline - Date.now()
      if (pageIndex > 50 || timeLeft < FILE_SEARCH_TIMEOUT_MS[0]) return 'incomplete'
      const timeoutMs = mode === 'sme' ? FILE_SEARCH_TIMEOUT_MS.filter(limit => limit <= timeLeft).at(-1) : undefined
      const startedAt = Date.now()
      const reportPage = (phase: PctDeletionReadbackProgress['phase']) => report?.({
        phase, query: 'original', accountIndex, accountCount: accounts.size, pageIndex, elapsedMs: Math.max(0, Date.now() - startedAt)
      })
      reportPage('reading')
      const heartbeat = report && setInterval(() => reportPage('waiting'), 15_000)
      const response = await search({ tab: 'download', ...(timeoutMs ? { timeoutMs } : {}), query: {
        ...savedFilters, account, pageIndex, pageSize: 200
      } }).catch(() => undefined).finally(() => clearInterval(heartbeat))
      if (!isMessage(response) || response.type !== MessageType.SearchNoticeResult || !response.payload.ok) {
        reportPage('failed')
        return 'incomplete'
      }
      const data = response.payload.data
      if (data.tab !== 'download' || data.needCpcLogin || data.confirmedDownloadPage !== true || data.pageIndex !== pageIndex ||
          !Number.isSafeInteger(data.total) || data.total < 0 || (total !== undefined && data.total !== total)) {
        reportPage('failed')
        return 'incomplete'
      }
      reportPage('received')
      total = data.total
      for (const row of data.rows) {
        if (typeof row.fid !== 'string' || !row.fid.trim()) return 'incomplete'
        const id = row.fid.trim()
        if (targets.has(id)) return 'present'
        if (seen.has(id)) return 'incomplete'
        seen.add(id)
      }
      if (seen.size > total || (!data.rows.length && seen.size < total)) return 'incomplete'
    }
    return 'absent'
  }
  for (const account of accounts) {
    accountIndex += 1
    if (await readAccount(account) !== 'absent') return false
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

async function confirmedImportTargets(
  journal: RecoveryTransport, tag: PctNoticeWriteTag, step: string, ids: readonly string[]
): Promise<string[]> {
  const match = /^\["(importNotice|importCloseCase)",([12])\]$/.exec(step)
  if (!match) return []
  for (const mode of ['large', 'sme'] as const) {
    const saved = await readPctDesk(tag, mode, journal)
    if (!saved || !Array.isArray(saved.importClaims)) continue
    const confirmed = new Set((saved.importClaims as unknown[]).flatMap(claim =>
      isRecord(claim) && claim.confirmed === true && claim.confirmedFromReadback === true &&
      claim.mode === mode && claim.action === match[1] &&
      claim.round === Number(match[2]) && typeof claim.oaId === 'string' ? [claim.oaId] : []))
    return ids.filter(id => confirmed.has(id))
  }
  return []
}

function selectTargets(request: NoticeActionRequest, run: PctNoticeWriteTag) {
  if (request.action === 'reMatchNotice' && !run.importRound && request.oaIds.length === 1) {
    return { key: request.action, ids: request.oaIds, pick: () => request }
  }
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
      Array.isArray(request.fids) && request.fids.every(id => typeof id === 'string' && !id.includes(';')) &&
      Array.isArray(request.xlh) && request.xlh.length === request.fids.length &&
      request.xlh.every(serial => typeof serial === 'string' && !serial.includes(';'))) {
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
    verifyReplay?: (ids: readonly string[], waitForRows?: true) => Promise<ReplayReadback | undefined>,
    readBaseline?: (ids: readonly string[]) => Promise<readonly string[] | undefined>,
    readRematch?: (id: string) => Promise<unknown>,
    readReplayList?: (account: string, identities: readonly PctReplayHold[]) => Promise<string[]>,
    openReplayRetryContext?: () => Promise<ReplayRetryContext>,
    verifyPendingDownloads?: VerifyPendingDownloads
  ): Promise<unknown> {
    const targets = selectTargets(request, tag)
    const retryLimit = isPctReplayRetryLimit(tag.replayRetryLimit) ? tag.replayRetryLimit : PCT_REPLAY_RETRY_LIMIT
    const reconcileDelete = request.action === 'deleteDownloadOa' && tag.reconcileDeleteOnly === true
    if (!Array.isArray(targets.ids) || (!reconcileDelete && !targets.ids.length) ||
        targets.ids.some(id => typeof id !== 'string' || !id.trim())) {
      throw new Error('PCT 写操作没有有效目标。')
    }
    // An uncertain match is isolated to its notice while the original account fence protects import and replay.
    const specificTarget = request.action === 'reMatchNotice' ? [request.action, tag.runId, targets.ids[0]] : ''
    const scope = JSON.stringify(['pct-notice', tag.origin, tag.operatorId.toLowerCase(), specificTarget])
    const initial: PctWriteProgress = { runId: tag.runId, confirmed: {}, pending: null }
    let recoveredReplayStep: string | undefined
    const listProof = async (progress: PctWriteProgress, step: string, ids: readonly string[],
      successes: readonly string[], failures: readonly string[], deleteReadback = false): Promise<string[]> => {
      const account = /^\["downloadTzsList","([^"\\]+)"\]$/.exec(step)?.[1]
      if (!readReplayList || !account) return []
      const decided = new Set([...successes, ...failures, ...(deleteReadback ? [] : progress.failedReplay?.[step] ?? [])])
      const missing = new Set(ids.filter(id => !decided.has(id)))
      const candidates = new Map<string, PctReplayHold>()
      for (const identity of progress.replayIdentities ?? []) {
        if (missing.has(identity.fid)) candidates.set(identity.fid, identity)
      }
      if (step === targets.key || deleteReadback) {
        const current = new Set(targets.ids.map(id => id.trim()))
        for (const identity of (deleteReadback ? tag.deleteIdentities : tag.replayIdentities) ?? []) {
          if (current.has(identity.fid) && missing.has(identity.fid) && !candidates.has(identity.fid)) {
            candidates.set(identity.fid, identity)
          }
        }
      }
      if (!candidates.size) return []
      return (await readReplayList(account, [...candidates.values()]).catch(() => [])).filter(id => candidates.has(id))
    }
    return this.run(scope, false, targets.key, () => true, async (save, previous) => {
      let progress = previous?.runId === tag.runId ? previous : initial
      if (progress.pending) throw new Error('上次工作流写入结果未确认，已保存逐条回执，等待原站队列复核。')
      if (reconcileDelete) {
        const held = new Set(Object.values(progress.heldReplay ?? {}).flat())
        const blocked = fencedDeletionTargets(targets.ids, held, progress, tag.deleteIdentities)
        if (targets.ids.some(id => !blocked.has(id.trim()) && !progress.confirmed[targets.key]?.includes(id.trim())) ||
            !await sameAccount().catch(() => false)) {
          throw new Error('上次工作流写入结果未确认，删除回执仍待核验。')
        }
        return { type: MessageType.NoticeActionResult, payload: { ok: true, data: {
          ok: true, message: '原删除批次账本已核验。', skippedDeleteCount: blocked.size
        } } }
      }
      // An explicit restart may retry terminal failures, but never a row whose outcome is still unknown.
      if (previous?.runId !== tag.runId && missingHeldReplayIds(previous ?? initial).length) {
        throw new Error('上个 PCT 批次仍有二次分析回执待核验，请续办原批次。')
      }
      const isReplay = request.action === 'downloadTzsList'
      const isRematch = request.action === 'reMatchNotice'
      const isDelete = request.action === 'deleteDownloadOa'
      const isolatedRetry = isReplay && tag.retryFailedReplay === true
      if (isRematch) {
        const desks = await Promise.all((['large', 'sme'] as const).map(async mode => {
          const saved = await readPctDesk(tag, mode, this.recoveryJournal)
          const plan = saved?.rematchTargets
          return isRecord(plan) && Array.isArray(plan[mode]) && plan[mode].includes(targets.ids[0])
        }))
        if (!desks.some(Boolean)) throw new Error('来文未通过本批重新匹配复核。')
      }
      if (tag.reconcileImportOnly) {
        if (isReplay || !tag.importRound || !await sameAccount() ||
            targets.ids.some(id => !progress.confirmed[targets.key]?.includes(id.trim()))) {
          throw new Error('上次工作流写入结果未确认，导入回执仍待核验。')
        }
        const counts = replayHoldCounts(progress, [], targets.key)
        return { type: MessageType.NoticeActionResult,
          payload: { ok: true, data: { ok: true, message: '原导入批次已核验。', ...counts } } }
      }
      if (verifyReplay && !isDelete && !isolatedRetry) {
        const requested = new Set(targets.ids.map(id => id.trim()))
        for (const [step, ids] of Object.entries(progress.heldReplay ?? {})) {
          if (step === recoveredReplayStep || isReplay && !ids.some(id => requested.has(id))) continue
          const receipt = await (isReplay && ids.length > PCT_REPLAY_RECEIPT_BATCH_SIZE
            ? verifyReplay(ids, true) : verifyReplay(ids)).catch(() => undefined)
          if (!receipt) continue
          const confirmed = readbackSuccesses(receipt)
          const failures = readbackSettled(receipt) ? readbackFailures(receipt) : []
          const listSuccesses = await listProof(progress, step, ids, confirmed, failures)
          if (listSuccesses.length || confirmed.some(id => ids.includes(id)) || failures.some(id => ids.includes(id))) {
            progress = reconcileReplay(progress, step, ids, confirmed, failures, listSuccesses)
            await save(progress)
          }
        }
      }
      const previouslyCleaned = new Set(progress.replayCleanupConfirmed)
      const replayCleanup = new Set<string>()
      if (isDelete && (readBaseline || readReplayList || verifyPendingDownloads)) {
        const before = new Set(Object.values(progress.heldReplay ?? {}).flat())
        const fenced = fencedDeletionTargets(targets.ids, before, progress, tag.deleteIdentities)
        if (fenced.size) {
          for (const [step, ids] of Object.entries(progress.heldReplay ?? {})) {
            const account = /^\["downloadTzsList","([^"\\]+)"\]$/.exec(step)?.[1]
            const deleted = new Map(tag.deleteIdentities?.map(identity => [identity.fid, identity]))
            const stepIds = new Set(ids)
            const candidates = new Map<string, PctReplayHold>()
            if (verifyPendingDownloads && verifyReplay && account && tag.deleteAccounts?.includes(account)) {
              for (const identity of progress.replayIdentities ?? []) {
                const current = deleted.get(identity.fid)
                if (current && fenced.has(identity.fid) && stepIds.has(identity.fid) && !previouslyCleaned.has(identity.fid) &&
                    isSamePctNotice(identity, current)) {
                  candidates.set(identity.fid, current)
                }
              }
            }
            const receipt = candidates.size ? await verifyReplay?.([...candidates.keys()]).catch(() => undefined) : undefined
            const observed = new Set(receipt ? readbackSuccesses(receipt) : await readBaseline?.(ids).catch(() => undefined))
            const detail = ids.filter(id => observed.has(id))
            const list = await listProof(progress, step, ids, detail, [], true)
            if (detail.length || list.length) {
              if (!await sameAccount().catch(() => false)) throw new Error('核验期间 EASY 账号已变化，本批删除没有发送。')
              progress = reconcileReplay(progress, step, ids, detail, [], list)
              await save(progress)
            }
            if (account && candidates.size) {
              const allowed = new Set(downloadedWithoutAnalysis(receipt))
              const currentHolds = new Set(progress.heldReplay?.[step])
              const targetsInList = [...candidates.values()].filter(identity =>
                allowed.has(identity.fid) && currentHolds.has(identity.fid))
              if (targetsInList.length) {
                const verified = new Set(await verifyPendingDownloads?.(account, targetsInList).catch(() => []))
                for (const identity of targetsInList) if (verified.has(identity.fid)) replayCleanup.add(identity.fid)
              }
            }
          }
        }
      }
      const held = new Set(Object.values(progress.heldReplay ?? {}).flat())
      if (held.size && !isReplay && !isRematch && !isDelete && !await approvedPartialImport(this.recoveryJournal, tag, request, held)) {
        throw new Error(`还有 ${held.size} 条二次分析回执待核验，未通过本批隔离后的导入复核。`)
      }
      const blockedDeletes = isDelete ? fencedDeletionTargets(targets.ids, held, progress, tag.deleteIdentities) : new Set<string>()
      for (const id of replayCleanup) blockedDeletes.delete(id)
      const failedHeld = failedHeldReplayIds(progress)
      const receiptCounts: Partial<NoticeActionResult> = isDelete ? { skippedDeleteCount: blockedDeletes.size }
        : isReplay ? replayHoldCounts(progress, targets.ids, targets.key, retryLimit) : held.size && !isRematch ? {
          pendingReplayCount: held.size,
          ...(failedHeld.length ? { failedReplayCount: failedHeld.length, failedReplayIds: failedHeld } : {})
        } : {}
      const known = new Set([...(progress.confirmed[targets.key] ?? []), ...(progress.historicalReplay?.[targets.key] ?? [])])
      const confirmedImports = new Set(tag.importRound
        ? Object.entries(progress.confirmed).flatMap(([step, ids]) =>
          /^\["import(?:Notice|CloseCase)",[12]\]$/.test(step) ? ids : [])
        : [])
      const selected = new Set(known)
      const retryable = new Set(isolatedRetry && openReplayRetryContext
        ? receiptCounts.retryableReplayIds
        : [])
      const sentIds = new Set<string>()
      let indices = targets.ids.flatMap((id, index) => {
        const key = id.trim()
        if (isolatedRetry && !retryable.has(key)) return []
        if (sentIds.has(key) || blockedDeletes.has(key) || confirmedImports.has(key)) return []
        if (!replayCleanup.has(key) && (known.has(key) || held.has(key) && !retryable.has(key))) return []
        sentIds.add(key)
        selected.add(key)
        return [index]
      })
      const heldResult = () => ({
        type: MessageType.NoticeActionResult,
        payload: { ok: true, data: { ok: true,
          message: failedHeld.length === held.size && held.size ? '原站明确失败的目标已保留，本批不会自动重发。'
            : held.size ? '未成功的目标已保留待核验，本批没有重发。' : '本批次已确认完成这些目标。',
          ...(isReplay ? replayHoldCounts(progress, targets.ids, targets.key, retryLimit) : receiptCounts) } }
      })
      if (!indices.length) return heldResult()
      let ids = indices.map(index => targets.ids[index].trim())
      const retryContext = isolatedRetry ? await openReplayRetryContext?.().catch(() => undefined) : undefined
      if (isolatedRetry && !retryContext) return heldResult()
      if (retryContext) {
        const receipt = await retryContext.verify(ids).catch(() => undefined)
        const observedSuccesses = new Set(readbackSuccesses(receipt))
        const successes = ids.filter(id => observedSuccesses.has(id))
        const settled = readbackSettled(receipt)
        const observedFailures = new Set(settled ? readbackFailures(receipt) : [])
        const failures = ids.filter(id => !observedSuccesses.has(id) && observedFailures.has(id))
        if (successes.length || failures.length) {
          progress = reconcileReplay(progress, targets.key, progress.heldReplay?.[targets.key] ?? ids, [], failures, successes)
          try { await save(progress) } catch (error) { await retryContext.close(); throw error }
        }
        const cleared = !isSettledReplayIds(receipt) && receipt?.queueSettled === true ? receipt.unreportedIds ?? [] : []
        const canRetry = new Set([...failures, ...cleared.filter(id => previouslyCleaned.has(id))])
        indices = indices.filter(index => canRetry.has(targets.ids[index].trim()))
        ids = indices.map(index => targets.ids[index].trim())
        if (!ids.length) { await retryContext.close(); return heldResult() }
      }
      const baseline = isReplay ? await (retryContext?.baseline ?? readBaseline)?.(ids).catch(() => undefined) : undefined
      if (retryContext && !baseline) {
        await retryContext.close()
        return heldResult()
      }
      if (isReplay && readBaseline && !baseline) {
        return { type: MessageType.NoticeActionResult, payload: { ok: false, error: {
          code: 'FLOW_STATUS_UNVERIFIED', message: '原站逐条回执基线暂不可用，本批尚未提交。'
        } } }
      }
      if (baseline?.length) {
        const baselineIds = new Set(baseline)
        const historical = ids.filter(id => baselineIds.has(id))
        if (historical.length) {
          if (!await sameAccount().catch(() => false)) {
            await retryContext?.close()
            throw new Error('核验期间 EASY 账号已变化，本批请求没有发送。')
          }
          progress = reconcileReplay(progress, targets.key, progress.heldReplay?.[targets.key] ?? [], [], [], historical)
          try { await save(progress) } catch (error) { await retryContext?.close(); throw error }
          indices = indices.filter(index => !baselineIds.has(targets.ids[index].trim()))
          ids = indices.map(index => targets.ids[index].trim())
          if (!ids.length) { await retryContext?.close(); return heldResult() }
        }
      }
      const retried = ids.filter(id => retryable.has(id))
      const cleanup = ids.filter(id => replayCleanup.has(id))
      const identities = isReplay ? tag.replayIdentities?.filter(identity => ids.includes(identity.fid)) : undefined
      const prepared = {
        ...progress,
        ...(retried.length && progress.replayBaselineBlocked ? {
          replayBaselineBlocked: progress.replayBaselineBlocked.filter(id => !retried.includes(id))
        } : {}),
        ...(retried.length ? {
          ...(previouslyCleaned.size ? { replayCleanupConfirmed: [...previouslyCleaned].filter(id => !retried.includes(id)) } : {}),
          replayRetryCounts: { ...progress.replayRetryCounts, [targets.key]: {
            ...progress.replayRetryCounts?.[targets.key],
            ...Object.fromEntries(retried.map(id => [id, replayRetryCount(progress, targets.key, id) + 1]))
          } },
          failedReplay: { ...progress.failedReplay,
            [targets.key]: (progress.failedReplay?.[targets.key] ?? []).filter(id => !retried.includes(id)) }
        } : {}),
        ...(identities?.length ? { replayIdentities: [...(progress.replayIdentities ?? []), ...identities] } : {})
      }
      const deleteAccounts = isDelete ? tag.deleteAccounts : undefined
      let result: unknown
      try {
        await save({ ...prepared, pending: { step: targets.key, ids, ...(baseline ? { baselineCaptured: true } : {}),
          ...(deleteAccounts ? { deleteAccounts } : {}), ...(cleanup.length ? { replayCleanup: cleanup } : {}) } })
        if (!isWriteSwitchOpen() || !await sameAccount().catch(() => false) ||
            retryContext && !await retryContext.sameAccount().catch(() => false) || !isWriteSwitchOpen()) {
          await save(progress)
          if (retryContext) return heldResult()
          throw new Error('PCT 写开关或原 EASY 账号已变化，本批请求没有发送。')
        }
        const dispatch = (retryContext?.send ?? send)(targets.pick(indices))
        result = retryContext ? await dispatch.catch(() => undefined) : await dispatch
      } finally {
        await retryContext?.close()
      }
      if (isReplay && isMessage(result) && result.type === MessageType.NoticeActionResult && result.payload.ok &&
          result.payload.data.ok && !result.payload.data.needCpcLogin &&
          result.payload.data.replayQueueIdle === true && Array.isArray(result.payload.data.statusRows) &&
          await sameAccount().catch(() => false)) {
        const successes = successfulReplayIds(ids, result.payload.data.statusRows)
        const failures = failedReplayIds(ids, result.payload.data.statusRows)
        const allHeld = [...new Set([...(progress.heldReplay?.[targets.key] ?? []), ...ids])]
        const reconciled = reconcileReplay(prepared, targets.key, allHeld, successes, failures)
        if (ids.length > PCT_REPLAY_RECEIPT_BATCH_SIZE && successes.length + failures.length < ids.length) {
          await save({ ...reconciled, pending: { step: targets.key, ids, replayAccepted: true,
            ...(baseline ? { baselineCaptured: true } : {}) } })
          return { ...result, payload: { ...result.payload, data: { ...result.payload.data, replayAnalysis: 'pending' } } }
        }
        await save(reconciled)
        return { ...result, payload: { ...result.payload, data: {
          ...result.payload.data, replayAnalysis: 'idle', ...replayHoldCounts(reconciled, targets.ids, targets.key, retryLimit)
        } } }
      }
      if (isReplay && isMessage(result) && result.type === MessageType.NoticeActionResult && result.payload.ok &&
          result.payload.data.ok && !result.payload.data.needCpcLogin &&
          (result.payload.data.replayAnalysis === 'pending' || baseline && hasWriteReceipt(result))) {
        await save({ ...prepared, pending: { step: targets.key, ids, replayAccepted: true,
          ...(baseline ? { baselineCaptured: true } : {}) } })
        if (result.payload.data.replayAnalysis === 'pending') return result
        return { type: MessageType.NoticeActionResult, payload: { ok: true, data: {
          ok: true, replayAnalysis: 'pending', message: '已收到批次回执，正在复核逐条状态。'
        } } }
      }
      if (hasWriteReceipt(result)) {
        await save(isDelete ? withConfirmedDeletion(prepared, ids, cleanup) :
          { ...prepared, confirmed: { ...progress.confirmed, [targets.key]: [...selected] } })
        if (held.size && isMessage(result) && result.type === MessageType.NoticeActionResult && result.payload.ok) {
          return { ...result, payload: { ...result.payload, data: { ...result.payload.data, ...receiptCounts } } }
        }
      } else if (request.action === 'reMatchNotice' && isMessage(result) && result.type === MessageType.NoticeActionResult &&
          result.payload.ok && isRecord(result.payload.data) && result.payload.data.ok === false && !result.payload.data.needCpcLogin) {
        await save(progress)
      } else if (request.action === 'downloadTzsList' && isMessage(result) && result.type === MessageType.NoticeActionResult &&
          result.payload.ok && isRecord(result.payload.data) && result.payload.data.ok === false && result.payload.data.replayAnalysis === 'busy') {
        await save(progress)
        return result
      } else if (request.action === 'deleteDownloadOa' && isMessage(result) && result.type === MessageType.NoticeActionResult &&
          !result.payload.ok && ['INVALID_RESPONSE', 'UNEXPECTED_HTML', 'NETWORK_ERROR', 'REQUEST_TIMEOUT', 'HTTP_ERROR'].includes(result.payload.error.code)) {
        const verified = deleteAccounts?.length
          ? await verifyDeletion?.(ids, deleteAccounts).catch(() => false)
          : await verifyDeletion?.(ids).catch(() => false)
        if (verified) {
          await save(withConfirmedDeletion(progress, ids, cleanup))
          return { type: MessageType.NoticeActionResult, payload: { ok: true, data: { ok: true,
            message: '已回查 EASY：目标已不在本批来文下载查询结果中。', ...receiptCounts } } }
        }
        return { type: MessageType.NoticeActionResult, payload: { ok: false, error: {
          code: 'FLOW_STATUS_UNVERIFIED', message: '删除回执待核验。续办时将先回查原批次目标。'
        } } }
      } else if (isMessage(result) && result.type === MessageType.NoticeActionResult && result.payload.ok &&
          isRecord(result.payload.data) && result.payload.data.ok === true && result.payload.data.isErrorFee === true) {
        throw new Error('PCT 导入回执包含费用异常，请到 EASY 核对这批目标。')
      }
      if (retryContext) {
        return { type: MessageType.NoticeActionResult, payload: { ok: true, data: {
          ok: true, replayAnalysis: 'pending', message: '单条补跑回执待核验，已保留原站目标。'
        } } }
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
        if (step === 'deleteDownloadOa') {
          const savedAccounts = value.pending.deleteAccounts
          if (savedAccounts !== undefined && (!Array.isArray(savedAccounts) || !savedAccounts.length ||
              !savedAccounts.every((account: unknown) => typeof account === 'string' && Boolean(account.trim())))) return undefined
          const verified = savedAccounts
            ? await verifyDeletion?.(ids, savedAccounts).catch(() => false)
            : await verifyDeletion?.(ids).catch(() => false)
          const cleanup = value.pending.replayCleanup
          if (cleanup !== undefined && (!Array.isArray(cleanup) || !cleanup.every(id => typeof id === 'string' && ids.includes(id)))) {
            return undefined
          }
          return verified ? withConfirmedDeletion(cleared, ids, cleanup ?? []) : undefined
        }
        if (reconcileDelete) return undefined
        if (step === 'reMatchNotice' && ids.length === 1 && readRematch && await sameAccount().catch(() => false)) {
          const result = await readRematch(ids[0]).catch(() => undefined)
          if (isMessage(result) && result.type === MessageType.NoticeActionResult && result.payload.ok && result.payload.data.ok) {
            const detail = result.payload.data.detail
            if (isRecord(detail) && detail.oa_id === ids[0] && typeof detail.case_id === 'string' &&
                isQueryGuid(detail.case_id) && typeof detail.case_volume === 'string' && detail.case_volume.trim() &&
                await sameAccount().catch(() => false)) return withConfirmedTargets(cleared, step, ids)
          }
        }
        if (step.startsWith('["import') && await sameAccount().catch(() => false)) {
          const confirmed = await confirmedImportTargets(this.recoveryJournal, tag, step, ids)
          if (!confirmed.length) return undefined
          const verified = withConfirmedTargets(cleared, step, confirmed)
          const remaining = ids.filter(id => !verified.confirmed[step].includes(id))
          return remaining.length ? { ...verified, pending: { step, ids: remaining } } : verified
        }
        if (step.startsWith('["downloadTzsList",') && verifyReplay) {
          const receipt = await (ids.length > PCT_REPLAY_RECEIPT_BATCH_SIZE
            ? verifyReplay(ids, true) : verifyReplay(ids)).catch(() => undefined)
          const successes = readbackSuccesses(receipt)
          const settled = readbackSettled(receipt)
          const failures = settled ? readbackFailures(receipt).filter(id => ids.includes(id)) : []
          const allHeld = [...new Set([...(cleared.heldReplay?.[step] ?? []), ...ids])]
          // An upgraded WAL can prove the current state of these targets, but cannot
          // attribute a success to an older submission that did not capture a baseline.
          const withBaseline = value.pending.baselineCaptured === true ? cleared : {
            ...cleared, replayBaselineBlocked: [...new Set([...(cleared.replayBaselineBlocked ?? []), ...ids])]
          }
          const listSuccesses = await listProof(withBaseline, step, allHeld, successes, failures)
          if (!settled) {
            const proven = new Set([...successes, ...listSuccesses, ...(cleared.confirmed[step] ?? []),
              ...(cleared.historicalReplay?.[step] ?? [])])
            const allProven = ids.every(id => proven.has(id))
            const acceptedWithReadback = value.pending.replayAccepted === true && receipt !== undefined
            const freshProgress = value.pending.baselineCaptured === true &&
              countNewReplayReceipts(cleared, successes).some(id => ids.includes(id))
            if ((!allProven && !acceptedWithReadback && !freshProgress) || !await sameAccount().catch(() => false)) return undefined
          }
          recoveredReplayStep = step
          return reconcileReplay(withBaseline, step, allHeld, successes, failures, listSuccesses)
        }
        return undefined
      }
    })
  }
}

export const pctNoticeWal = new PctNoticeWal(dispatchRecoveryRequest)

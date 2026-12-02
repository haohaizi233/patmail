import type { NoticeActionRequest, NoticeActionResult, NoticeSearchRequest } from '../api/notice-types'
import { FILE_SEARCH_TIMEOUT_MS } from '../api/file-search-params'
import type { RecoveryTransport } from '../recovery/client'
import { isWriteSwitchOpen } from '../settings/write-switch'
import { isRecord } from '../shared/guards'
import { isQueryGuid } from '../query/query-validator'
import { isMessage, MessageType } from '../shared/message'
import { failedReplayIds, successfulReplayIds } from '../shared/notice-status'
import { isPctReplayHold, PCT_NOTICE_WRITE_TIMEOUT_MS, type PctDeletionReadbackProgress, type PctNoticeWriteTag, type PctReplayHold } from '../shared/pct-notice-run'
import type { CustomerMode } from '../settings/customer-mode'
import { WorkflowWal } from '../workflow/wal'
import { filterPctEntriesForReplayHolds, type PctImportEntry } from '../workflow/pct-notice-import-plan'
import { dispatchRecoveryRequest } from './recovery'

interface PctWriteProgress {
  runId: string
  confirmed: Record<string, string[]>
  pending: { step: string; ids: string[]; baselineCaptured?: true; deleteApps?: string[] } | null
  // A settled queue may have partial receipts. Keep the unresolved targets fenced while other replay batches proceed.
  heldReplay?: Record<string, string[]>
  failedReplay?: Record<string, string[]>
  historicalReplay?: Record<string, string[]>
  retriedReplay?: Record<string, string[]>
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
    (value.failedReplay === undefined || validTargets(value.failedReplay)) &&
    (value.historicalReplay === undefined || validTargets(value.historicalReplay)) &&
    (value.retriedReplay === undefined || validTargets(value.retriedReplay)) &&
    (value.replayBaselineBlocked === undefined || Array.isArray(value.replayBaselineBlocked) &&
      value.replayBaselineBlocked.every(id => typeof id === 'string')) &&
    (value.replayIdentities === undefined || Array.isArray(value.replayIdentities) && value.replayIdentities.every(isPctReplayHold))
}

type VerifyDeletion = (ids: readonly string[], targetApps?: readonly string[]) => Promise<boolean>

function extractDeleteApps(ids: readonly string[], identities?: readonly PctReplayHold[]): string[] | undefined {
  if (!identities?.length) return undefined
  const byId = new Map(identities.map(identity => [identity.fid.trim(), identity.applications]))
  const apps = new Set<string>()
  for (const rawId of ids) {
    const idApps = byId.get(rawId.trim())?.map(app => app.trim()).filter(Boolean) ?? []
    if (!idApps.length) return undefined
    for (const app of idApps) apps.add(app)
  }
  return apps.size ? [...apps] : undefined
}

function withConfirmedTargets(progress: PctWriteProgress, step: string, ids: readonly string[]): PctWriteProgress {
  return { ...progress, pending: null, confirmed: { ...progress.confirmed,
    [step]: [...new Set([...(progress.confirmed[step] ?? []), ...ids])] } }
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

function replayHoldCounts(progress: PctWriteProgress, requested: readonly string[]): Partial<NoticeActionResult> {
  const held = new Set(Object.values(progress.heldReplay ?? {}).flat())
  const failed = new Set(failedHeldReplayIds(progress))
  const historical = new Set(Object.values(progress.historicalReplay ?? {}).flat())
  const historicalReplayCount = requested.filter(id => historical.has(id.trim())).length
  return { ...(historicalReplayCount ? { historicalReplayCount } : {}), ...(failed.size ? {
    failedReplayCount: failed.size, failedReplayIds: [...failed]
  } : {}), ...(held.size ? {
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
  queueSettled?: boolean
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

function recordBusyReplayFailures(progress: PctWriteProgress, step: string, ids: readonly string[],
  failures: readonly string[]): PctWriteProgress {
  if (!failures.length) return progress
  const known = new Set([...(progress.failedReplay?.[step] ?? []), ...failures.filter(id => ids.includes(id))])
  for (const id of progress.confirmed[step] ?? []) known.delete(id)
  for (const id of progress.historicalReplay?.[step] ?? []) known.delete(id)
  const failedReplay = { ...progress.failedReplay }
  if (known.size) failedReplay[step] = [...known]
  else delete failedReplay[step]
  return { ...progress, failedReplay }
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
  const clean = (value: string) => value.normalize('NFKC').toUpperCase().replace(/\s+/g, '')
  const serials = new Set(unresolved.map(identity => clean(identity.serial)))
  const applications = new Set(unresolved.flatMap(identity => identity.applications.map(clean)))
  const byId = new Map(identities?.map(identity => [identity.fid, identity]))
  return new Set(ids.map(id => id.trim()).filter(id => {
    const identity = byId.get(id)
    return held.has(id) || !identity || serials.has(clean(identity.serial)) ||
      identity.applications.some(app => applications.has(clean(app)))
  }))
}

/** Read explicit success and failure rows from the same verified queue. Missing or unknown rows keep the intent pending. */
export async function readPctReplayReceipts(
  ids: readonly string[],
  sameAccount: () => Promise<boolean>,
  read: (request: NoticeActionRequest) => Promise<unknown>,
  pause: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms))
): Promise<ReplayReadback | undefined> {
  if (ids.length > 50) {
    const groups: string[][] = []
    for (let offset = 0; offset < ids.length; offset += 50) groups.push(ids.slice(offset, offset + 50))
    const receipts = await Promise.all(groups.map(group => readPctReplayReceipts(group, sameAccount, read, pause)))
    if (!await sameAccount()) return undefined
    const successes = [...new Set(receipts.flatMap(readbackSuccesses))]
    const failures = [...new Set(receipts.flatMap(readbackFailures))]
    if (receipts.every(readbackSettled)) {
      return failures.length ? { successes, failures, queueSettled: true } : successes
    }
    return successes.length || failures.length ? { successes, ...(failures.length ? { failures } : {}) } : undefined
  }
  let observed: { successes: readonly string[]; failures: readonly string[] } | undefined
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
      const failures = failedReplayIds(ids, data.statusRows)
      if (data.replayAnalysis === 'idle') {
        if (!await sameAccount()) return undefined
        return failures.length ? { successes, failures, queueSettled: true } : successes
      }
      observed = { successes, failures }
    }
  }
  if (!observed || !(observed.successes.length || observed.failures.length) || !await sameAccount()) return undefined
  return { successes: observed.successes, ...(observed.failures.length ? { failures: observed.failures } : {}) }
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

/** Recheck only the original saved PCT scope, using the current bound tab. */
export async function verifyPctNoticeDeletion(
  tag: PctNoticeWriteTag,
  mode: CustomerMode,
  ids: readonly string[],
  sameAccount: () => Promise<boolean>,
  search: (request: NoticeSearchRequest) => Promise<unknown>,
  journal: RecoveryTransport = dispatchRecoveryRequest,
  targetApps?: readonly string[],
  report?: (event: PctDeletionReadbackProgress) => void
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
  const normalizedTargetApps = [...new Set((targetApps ?? []).map(app => app.trim()).filter(Boolean))]
  const narrowedApps = appno.trim() ? [] : normalizedTargetApps
  const savedFilters = { casename, startTime, endTime }
  const targets = new Set(ids)
  let accountIndex = 0
  async function readAccount(account: string, queryAppNo: string, query: PctDeletionReadbackProgress['query']): Promise<'absent' | 'present' | 'incomplete'> {
    const seen = new Set<string>()
    let total: number | undefined
    for (let pageIndex = 1; total === undefined || seen.size < total; pageIndex += 1) {
      const timeLeft = deadline - Date.now()
      if (pageIndex > 50 || timeLeft < FILE_SEARCH_TIMEOUT_MS[0]) return 'incomplete'
      const timeoutMs = mode === 'sme' ? FILE_SEARCH_TIMEOUT_MS.filter(limit => limit <= timeLeft).at(-1) : undefined
      const startedAt = Date.now()
      const reportPage = (phase: PctDeletionReadbackProgress['phase']) => report?.({
        phase, query, accountIndex, accountCount: accounts.size, pageIndex, elapsedMs: Math.max(0, Date.now() - startedAt)
      })
      reportPage('reading')
      const heartbeat = report && setInterval(() => reportPage('waiting'), 15_000)
      const response = await search({ tab: 'download', ...(timeoutMs ? { timeoutMs } : {}), query: {
        ...savedFilters, account, appno: queryAppNo, status: '', pageIndex, pageSize: 200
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
    let needsOriginalQuery = !narrowedApps.length
    for (const application of narrowedApps) {
      const outcome = await readAccount(account, application, 'application')
      if (outcome === 'present') return false
      if (outcome === 'incomplete') {
        needsOriginalQuery = true
        break
      }
    }
    if (needsOriginalQuery && await readAccount(account, appno, 'original') !== 'absent') return false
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
    readBaseline?: (ids: readonly string[]) => Promise<readonly string[] | undefined>,
    readRematch?: (id: string) => Promise<unknown>,
    readReplayList?: (account: string, identities: readonly PctReplayHold[]) => Promise<string[]>
  ): Promise<unknown> {
    const targets = selectTargets(request, tag)
    const reconcileDelete = request.action === 'deleteDownloadOa' && tag.reconcileDeleteOnly === true
    if (!Array.isArray(targets.ids) || (!reconcileDelete && !targets.ids.length) ||
        targets.ids.some(id => typeof id !== 'string' || !id.trim())) {
      throw new Error('PCT 写操作没有有效目标。')
    }
    // An uncertain match is isolated to its notice while the original account fence protects import and replay.
    const specificTarget = request.action === 'reMatchNotice' ? [request.action, tag.runId, targets.ids[0]] : ''
    const scope = JSON.stringify(['pct-notice', tag.origin, tag.operatorId.toLowerCase(), specificTarget])
    const initial: PctWriteProgress = { runId: tag.runId, confirmed: {}, pending: null }
    const listProof = async (progress: PctWriteProgress, step: string, ids: readonly string[],
      successes: readonly string[], failures: readonly string[]): Promise<string[]> => {
      const account = /^\["downloadTzsList","([^"\\]+)"\]$/.exec(step)?.[1]
      if (!readReplayList || !account) return []
      const decided = new Set([...successes, ...failures, ...(progress.failedReplay?.[step] ?? [])])
      const missing = new Set(ids.filter(id => !decided.has(id)))
      const candidates = new Map<string, PctReplayHold>()
      for (const identity of progress.replayIdentities ?? []) {
        if (missing.has(identity.fid)) candidates.set(identity.fid, identity)
      }
      if (step === targets.key) {
        const current = new Set(targets.ids.map(id => id.trim()))
        for (const identity of tag.replayIdentities ?? []) {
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
        const counts = replayHoldCounts(progress, [])
        return { type: MessageType.NoticeActionResult,
          payload: { ok: true, data: { ok: true, message: '原导入批次已核验。', ...counts } } }
      }
      const retryable = new Set<string>()
      if (verifyReplay && !isDelete) {
        const requested = new Set(targets.ids.map(id => id.trim()))
        for (const [step, ids] of Object.entries(progress.heldReplay ?? {})) {
          if (isReplay && !ids.some(id => requested.has(id))) continue
          const receipt = await verifyReplay(ids).catch(() => undefined)
          if (!readbackSettled(receipt)) continue
          const confirmed = readbackSuccesses(receipt)
          const failures = readbackFailures(receipt)
          const listSuccesses = await listProof(progress, step, ids, confirmed, failures)
          if (isReplay && tag.retryFailedReplay && step === targets.key && readBaseline) {
            for (const id of failures) {
              if (ids.includes(id) && !progress.retriedReplay?.[step]?.includes(id)) retryable.add(id)
            }
          }
          if (listSuccesses.length || confirmed.some(id => ids.includes(id)) || failures.some(id => ids.includes(id))) {
            progress = reconcileReplay(progress, step, ids, confirmed, failures, listSuccesses)
            await save(progress)
          }
        }
      }
      const held = new Set(Object.values(progress.heldReplay ?? {}).flat())
      if (held.size && !isReplay && !isRematch && !isDelete && !await approvedPartialImport(this.recoveryJournal, tag, request, held)) {
        throw new Error(`还有 ${held.size} 条二次分析回执待核验，未通过本批隔离后的导入复核。`)
      }
      const blockedDeletes = isDelete ? fencedDeletionTargets(targets.ids, held, progress, tag.deleteIdentities) : new Set<string>()
      const failedHeld = failedHeldReplayIds(progress)
      const receiptCounts = isDelete ? { skippedDeleteCount: blockedDeletes.size }
        : isReplay ? replayHoldCounts(progress, targets.ids) : held.size && !isRematch ? {
          pendingReplayCount: held.size,
          ...(failedHeld.length ? { failedReplayCount: failedHeld.length, failedReplayIds: failedHeld } : {})
        } : {}
      const known = new Set([...(progress.confirmed[targets.key] ?? []), ...(progress.historicalReplay?.[targets.key] ?? [])])
      const confirmedImports = new Set(tag.importRound
        ? Object.entries(progress.confirmed).flatMap(([step, ids]) =>
          /^\["import(?:Notice|CloseCase)",[12]\]$/.test(step) ? ids : [])
        : [])
      const selected = new Set(known)
      const indices = targets.ids.flatMap((id, index) => {
        const key = id.trim()
        if ((held.has(key) && !retryable.has(key)) || blockedDeletes.has(key) || selected.has(key) || confirmedImports.has(key)) return []
        selected.add(key)
        return [index]
      })
      if (!indices.length) return {
        type: MessageType.NoticeActionResult,
        payload: { ok: true, data: { ok: true,
          message: failedHeld.length === held.size && held.size ? '原站明确失败的目标已保留，本批不会自动重发。'
            : held.size ? '未成功的目标已保留待核验，本批没有重发。' : '本批次已确认完成这些目标。', ...receiptCounts } }
      }
      const ids = indices.map(index => targets.ids[index].trim())
      const baseline = isReplay ? await readBaseline?.(ids).catch(() => undefined) : undefined
      if (isReplay && readBaseline && !baseline) {
        return { type: MessageType.NoticeActionResult, payload: { ok: false, error: {
          code: 'FLOW_STATUS_UNVERIFIED', message: '原站逐条回执基线暂不可用，本批尚未提交。'
        } } }
      }
      const retried = ids.filter(id => retryable.has(id))
      if (baseline?.some(id => retried.includes(id))) {
        return { type: MessageType.NoticeActionResult, payload: { ok: false, error: {
          code: 'FLOW_STATUS_UNVERIFIED', message: '原站回查状态已变化，二次分析没有重发。'
        } } }
      }
      const identities = isReplay ? tag.replayIdentities?.filter(identity => ids.includes(identity.fid)) : undefined
      const prepared = {
        ...progress,
        ...(baseline ? { replayBaselineBlocked: [...new Set([
          ...(progress.replayBaselineBlocked ?? []).filter(id => !retried.includes(id)), ...baseline
        ])] } : {}),
        ...(retried.length ? { retriedReplay: { ...progress.retriedReplay,
          [targets.key]: [...(progress.retriedReplay?.[targets.key] ?? []), ...retried] } } : {}),
        ...(identities?.length ? { replayIdentities: [...(progress.replayIdentities ?? []), ...identities] } : {})
      }
      const deleteApps = isDelete ? extractDeleteApps(ids, tag.deleteIdentities) : undefined
      await save({ ...prepared, pending: { step: targets.key, ids, ...(baseline ? { baselineCaptured: true } : {}), ...(deleteApps ? { deleteApps } : {}) } })
      if (!isWriteSwitchOpen() || !await sameAccount().catch(() => false) || !isWriteSwitchOpen()) {
        await save(progress)
        throw new Error('PCT 写开关或原 EASY 账号已变化，本批请求没有发送。')
      }
      const result = await send(targets.pick(indices))
      if (isReplay && isMessage(result) && result.type === MessageType.NoticeActionResult && result.payload.ok &&
          result.payload.data.ok && !result.payload.data.needCpcLogin &&
          result.payload.data.replayQueueIdle === true && Array.isArray(result.payload.data.statusRows) &&
          await sameAccount().catch(() => false)) {
        const successes = successfulReplayIds(ids, result.payload.data.statusRows)
        const failures = failedReplayIds(ids, result.payload.data.statusRows)
        const allHeld = [...new Set([...(progress.heldReplay?.[targets.key] ?? []), ...ids])]
        const reconciled = reconcileReplay(prepared, targets.key, allHeld, successes, failures)
        await save(reconciled)
        return { ...result, payload: { ...result.payload, data: {
          ...result.payload.data, replayAnalysis: 'idle', ...replayHoldCounts(reconciled, targets.ids)
        } } }
      }
      if (isReplay && baseline && hasWriteReceipt(result)) {
        return { type: MessageType.NoticeActionResult, payload: { ok: true, data: {
          ok: true, replayAnalysis: 'pending', message: '已收到批次回执，正在复核逐条状态。'
        } } }
      }
      if (hasWriteReceipt(result)) {
        await save({ ...prepared, confirmed: { ...progress.confirmed, [targets.key]: [...selected] } })
        if (held.size && isMessage(result) && result.type === MessageType.NoticeActionResult && result.payload.ok) {
          return { ...result, payload: { ...result.payload, data: { ...result.payload.data, ...receiptCounts } } }
        }
      } else if (request.action === 'reMatchNotice' && isMessage(result) && result.type === MessageType.NoticeActionResult &&
          result.payload.ok && isRecord(result.payload.data) && result.payload.data.ok === false && !result.payload.data.needCpcLogin) {
        await save(progress)
      } else if (request.action === 'downloadTzsList' && isMessage(result) && result.type === MessageType.NoticeActionResult &&
          result.payload.ok && isRecord(result.payload.data) && result.payload.data.ok === false && result.payload.data.replayAnalysis === 'busy') {
        await save(progress)
      } else if (request.action === 'deleteDownloadOa' && isMessage(result) && result.type === MessageType.NoticeActionResult &&
          !result.payload.ok && ['INVALID_RESPONSE', 'UNEXPECTED_HTML', 'NETWORK_ERROR', 'REQUEST_TIMEOUT', 'HTTP_ERROR'].includes(result.payload.error.code)) {
        const verified = deleteApps?.length
          ? await verifyDeletion?.(ids, deleteApps).catch(() => false)
          : await verifyDeletion?.(ids).catch(() => false)
        if (verified) {
          await save(withConfirmedTargets(progress, targets.key, ids))
          return { type: MessageType.NoticeActionResult, payload: { ok: true, data: { ok: true,
            message: '已回查 EASY：目标已不在来文下载列表。', ...receiptCounts } } }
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
        if (step === 'deleteDownloadOa') {
          const pendingApps = Array.isArray(value.pending.deleteApps)
            ? value.pending.deleteApps.filter((app: unknown): app is string => typeof app === 'string' && Boolean(app.trim()))
            : undefined
          const resolvedApps = pendingApps?.length ? pendingApps : extractDeleteApps(ids, tag.deleteIdentities)
          const verified = resolvedApps?.length
            ? await verifyDeletion?.(ids, resolvedApps).catch(() => false)
            : await verifyDeletion?.(ids).catch(() => false)
          return verified ? withConfirmedTargets(cleared, step, ids) : undefined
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
          const receipt = await verifyReplay(ids).catch(() => undefined)
          if (!receipt) return undefined
          const successes = readbackSuccesses(receipt)
          const failures = readbackFailures(receipt).filter(id => ids.includes(id))
          if (!readbackSettled(receipt)) {
            if (value.pending.baselineCaptured !== true) {
              if (!failures.length) return undefined
              return { ...recordBusyReplayFailures(cleared, step, ids, failures),
                pending: { step, ids } }
            }
            const confirmed = countNewReplayReceipts(cleared, successes).filter(id => ids.includes(id))
            if (!confirmed.length && !failures.length) return undefined
            const verified = withConfirmedTargets(cleared, step, confirmed)
            return { ...recordBusyReplayFailures(verified, step, ids, failures),
              pending: { step, ids, baselineCaptured: true } }
          }
          const allHeld = [...new Set([...(cleared.heldReplay?.[step] ?? []), ...ids])]
          // An upgraded WAL can prove the current state of these targets, but cannot
          // attribute a success to an older submission that did not capture a baseline.
          const withBaseline = value.pending.baselineCaptured === true ? cleared : {
            ...cleared, replayBaselineBlocked: [...new Set([...(cleared.replayBaselineBlocked ?? []), ...ids])]
          }
          const listSuccesses = await listProof(withBaseline, step, allHeld, successes, failures)
          return reconcileReplay(withBaseline, step, allHeld, successes, failures, listSuccesses)
        }
        return undefined
      }
    })
  }
}

export const pctNoticeWal = new PctNoticeWal(dispatchRecoveryRequest)

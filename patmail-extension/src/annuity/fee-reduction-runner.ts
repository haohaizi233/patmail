import { AdaptiveTokenBucket, type TokenBucketConfig } from '../cnipa/rate-limiter'
import { getSharedCnipaScheduler, persistCnipaCooldown } from '../cnipa/scheduler'
import type { CnipaFeeReductionQueryOutcome, CnipaFeeReductionRecord } from '../cnipa/types'
import {
  feeReductionKey,
  type FeeReductionCaseResult,
  type FeeReductionTask,
} from './fee-reduction-filing'
import { isCoverageComplete, type SourceCoverageRecord, type SourceCoverageStatus } from './fee-model'
import type { SaveTaskResult } from './store'

export interface FeeReductionClientLike {
  queryFeeReductionFiling(
    filerName: string,
    idNumber: string,
    options?: { tabId?: number; size?: number; current?: number },
  ): Promise<CnipaFeeReductionQueryOutcome>
}

export interface FeeReductionRunCallbacks {
  currentOwnerScope?: string
  pageSize?: number
  maxPages?: number
  maxRateLimitAttempts?: number
  longCooldownPauseMs?: number
  scheduler?: AdaptiveTokenBucket
  bucketConfig?: Partial<TokenBucketConfig>
  shouldPause?: () => boolean
  shouldCancel?: () => boolean
  onProgress?: (task: FeeReductionTask, completedCount: number, totalCount: number) => void
  onRateLimitWait?: (info: { key: string; waitMs: number; attempt: number; maxAttempts: number }) => void
  onPausedForCooldown?: (nextEligibleAt: string, waitMs: number) => void
  onCheckpoint?: (task: FeeReductionTask) => void | Promise<void>
}

const STORAGE_KEY_PREFIX = 'patmail.fee_reduction.tasks.v1:'
const TASK_TTL_MS = 24 * 60 * 60 * 1000
const MAX_STORED_TASKS = 5

export function createFeeReductionTask(
  ownerScope: string,
  items: ReadonlyArray<{ filerName: string; idNumber: string }>,
): FeeReductionTask {
  const now = new Date().toISOString()
  const deduped = new Map<string, { filerName: string; idNumber: string }>()
  for (const item of items) {
    const key = feeReductionKey(item.filerName, item.idNumber)
    if (!deduped.has(key)) {
      deduped.set(key, { filerName: item.filerName.trim(), idNumber: item.idNumber.trim().toUpperCase() })
    }
  }
  return {
    taskId: `fjba_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    schemaVersion: 1,
    ownerScope,
    createdAt: now,
    updatedAt: now,
    status: 'QUEUED',
    items: [...deduped.values()],
    resultsByKey: {},
    completedKeys: [],
    pendingKeys: [...deduped.keys()],
    nextEligibleAt: null,
    storageWarning: null,
    telemetry: {
      requestCount: 0,
      retryCount: 0,
      authExpiredCount: 0,
    },
  }
}

/**
 * 仅把 FAILED / UNKNOWN / AUTH_REQUIRED / PARTIAL 记录移回 pendingKeys；
 * 绝不清空已完成的成功项，也绝不丢弃原本尚未执行的 pendingKeys（S04）。
 */
export function requeueFailedFeeReductionItems(task: FeeReductionTask): FeeReductionTask {
  const completedSet = new Set(task.completedKeys)
  const pendingSet = new Set(task.pendingKeys)
  for (const [key, res] of Object.entries(task.resultsByKey)) {
    const isComplete =
      res.executionStatus === 'SUCCEEDED' &&
      (!res.coverage || isCoverageComplete(res.coverage.status))
    if (!isComplete) {
      completedSet.delete(key)
      pendingSet.add(key)
    }
  }
  return {
    ...task,
    completedKeys: [...completedSet],
    pendingKeys: [...pendingSet],
    updatedAt: new Date().toISOString(),
  }
}

export function listFeeReductionTasks(ownerScope: string, storage: Storage = localStorage): FeeReductionTask[] {
  try {
    if (!ownerScope) return []
    const raw = storage.getItem(`${STORAGE_KEY_PREFIX}${ownerScope}`)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    const now = Date.now()
    const valid = parsed.filter((item): item is FeeReductionTask => {
      if (!item || typeof item !== 'object') return false
      const t = item as FeeReductionTask
      if (t.ownerScope !== ownerScope) return false
      const updated = Date.parse(t.updatedAt || t.createdAt || '')
      if (Number.isFinite(updated) && now - updated > TASK_TTL_MS) return false
      return true
    })
    return valid
  } catch {
    return []
  }
}

function isQuotaExceededError(err: unknown): boolean {
  return (
    (err instanceof Error && (err.name === 'QuotaExceededError' || /quota/i.test(err.message))) ||
    (typeof err === 'object' && err !== null && (err as { code?: number }).code === 22)
  )
}

export function saveFeeReductionTask(task: FeeReductionTask, storage: Storage = localStorage): SaveTaskResult {
  const storageKey = `${STORAGE_KEY_PREFIX}${task.ownerScope}`
  try {
    const list = listFeeReductionTasks(task.ownerScope, storage)
    const next = [task, ...list.filter(t => t.taskId !== task.taskId)].slice(0, MAX_STORED_TASKS)
    try {
      storage.setItem(storageKey, JSON.stringify(next))
      return { ok: true }
    } catch (err) {
      if (!isQuotaExceededError(err)) throw err
      for (let keep = next.length - 1; keep >= 1; keep -= 1) {
        try {
          storage.setItem(storageKey, JSON.stringify(next.slice(0, keep)))
          return { ok: true }
        } catch (retryErr) {
          if (!isQuotaExceededError(retryErr)) throw retryErr
        }
      }
      return {
        ok: false,
        code: 'QUOTA_EXCEEDED',
        message: '费减备案检查点未保存：本地存储配额不足，刷新后可能无法恢复。',
      }
    }
  } catch (err) {
    const isQuota = isQuotaExceededError(err)
    return {
      ok: false,
      code: isQuota ? 'QUOTA_EXCEEDED' : 'STORAGE_ERROR',
      message: isQuota
        ? '费减备案检查点未保存：本地存储配额不足，刷新后可能无法恢复。'
        : '费减备案检查点未保存：本地存储写入失败。',
    }
  }
}

export function clearFeeReductionTasks(ownerScope: string, storage: Storage = localStorage): void {
  try {
    storage.removeItem(`${STORAGE_KEY_PREFIX}${ownerScope}`)
  } catch {
    // ignore
  }
}

function recordSignature(rec: CnipaFeeReductionRecord): string {
  return [
    rec.filerName,
    rec.idNumber,
    rec.filingDate ?? '',
    rec.filingYear ?? '',
    rec.businessType ?? '',
    rec.filingStatusCode ?? '',
    rec.filingStatus ?? '',
    rec.validUntil ?? '',
  ].join('|')
}

/**
 * 可恢复、支持全分页与统一频控调度的费减备案查询执行器（S04 / S05 / S06）。
 * - 校验账号归属 ownerScope，账号变更立即阻断续跑；
 * - 对每个备案人循环翻页直到 total 或安全结束条件，检测坏行/循环/总页上限；
 * - 所有请求与重试统一经过共享 interactive 令牌桶。
 */
export async function runFeeReductionTask(
  task: FeeReductionTask,
  client: FeeReductionClientLike,
  callbacks: FeeReductionRunCallbacks = {},
): Promise<FeeReductionTask> {
  if (callbacks.currentOwnerScope && callbacks.currentOwnerScope !== task.ownerScope) {
    throw new Error('账号范围已变更，已禁止续跑上一账号的费减备案任务。')
  }

  const pageSize = Math.min(Math.max(callbacks.pageSize ?? 50, 1), 100)
  const maxPages = Math.min(Math.max(callbacks.maxPages ?? 20, 1), 50)
  const maxRateLimitAttempts = callbacks.maxRateLimitAttempts ?? 4
  const longCooldownPauseMs = callbacks.longCooldownPauseMs ?? 60_000
  const useCustomBucket = Boolean(callbacks.scheduler || callbacks.bucketConfig)
  const bucket =
    callbacks.scheduler ??
    (callbacks.bucketConfig
      ? new AdaptiveTokenBucket(callbacks.bucketConfig)
      : getSharedCnipaScheduler('cnipa:interactive'))

  const shouldStop = () => Boolean(callbacks.shouldCancel?.() || callbacks.shouldPause?.())

  const itemByKey = new Map<string, { filerName: string; idNumber: string }>()
  for (const item of task.items) {
    itemByKey.set(feeReductionKey(item.filerName, item.idNumber), item)
  }

  const completedSet = new Set(task.completedKeys)
  const pendingQueue = task.pendingKeys.filter(key => !completedSet.has(key) && itemByKey.has(key))

  task.status = 'RUNNING'
  task.updatedAt = new Date().toISOString()

  let authPaused = false
  let rateLimitPaused = false
  let cancelled = false
  let paused = false

  for (const key of pendingQueue) {
    if (callbacks.shouldCancel?.()) {
      cancelled = true
      break
    }
    if (callbacks.shouldPause?.()) {
      paused = true
      break
    }
    const item = itemByKey.get(key)
    if (!item) continue

    const recordsBySig = new Map<string, CnipaFeeReductionRecord>()
    const seenPageSigs = new Set<string>()
    let reportedTotal: number | null = null
    let requestedPages = 0
    let retrievedPages = 0
    let invalidRows = 0
    let deduplicatedRows = 0
    let status: SourceCoverageStatus = 'COMPLETE'
    let completionReason = 'COMPLETE'
    let lastOutcome: CnipaFeeReductionQueryOutcome | null = null
    let itemStoppedByControl = false

    for (let current = 1; current <= maxPages; current += 1) {
      const gotToken = await bucket.acquire(shouldStop)
      if (!gotToken) {
        if (callbacks.shouldCancel?.()) cancelled = true
        else paused = true
        itemStoppedByControl = true
        break
      }

      requestedPages += 1
      task.telemetry.requestCount += 1
      let outcome = await client.queryFeeReductionFiling(item.filerName, item.idNumber, {
        size: pageSize,
        current,
      })

      let rlAttempt = 0
      while (outcome.outcome === 'rate_limited' && rlAttempt < maxRateLimitAttempts) {
        rlAttempt += 1
        task.telemetry.retryCount += 1
        const info = bucket.onRateLimit(outcome.retryAfterMs)
        if (!useCustomBucket) {
          persistCnipaCooldown('cnipa:interactive', info.nextEligibleAt)
        }
        const nextIso = new Date(info.nextEligibleAt).toISOString()
        if (info.waitMs > longCooldownPauseMs && !callbacks.bucketConfig?.sleep) {
          task.nextEligibleAt = nextIso
          rateLimitPaused = true
          paused = true
          callbacks.onPausedForCooldown?.(nextIso, info.waitMs)
          break
        }
        callbacks.onRateLimitWait?.({ key, waitMs: info.waitMs, attempt: rlAttempt, maxAttempts: maxRateLimitAttempts })
        const okRetryToken = await bucket.acquire(shouldStop)
        if (!okRetryToken) {
          if (callbacks.shouldCancel?.()) cancelled = true
          else paused = true
          break
        }
        task.telemetry.requestCount += 1
        outcome = await client.queryFeeReductionFiling(item.filerName, item.idNumber, {
          size: pageSize,
          current,
        })
      }

      lastOutcome = outcome
      if (cancelled || paused) {
        itemStoppedByControl = true
        break
      }

      if (outcome.outcome === 'auth_required') {
        task.telemetry.authExpiredCount += 1
        status = 'AUTH_REQUIRED'
        completionReason = 'AUTH_REQUIRED'
        authPaused = true
        break
      }
      if (outcome.outcome === 'rate_limited') {
        status = 'RATE_LIMITED'
        completionReason = 'RATE_LIMITED'
        rateLimitPaused = true
        paused = true
        break
      }

      if (outcome.outcome === 'error') {
        status = current === 1 ? 'ERROR' : 'PARTIAL'
        completionReason = current === 1 ? 'FIRST_PAGE_FAILED' : 'NEXT_PAGE_FAILED'
        break
      }

      retrievedPages += 1
      invalidRows += outcome.invalidRowCount ?? 0
      const pageTotal = typeof outcome.total === 'number' && Number.isSafeInteger(outcome.total) && outcome.total >= 0
        ? outcome.total
        : null
      if (pageTotal !== null) {
        if (reportedTotal === null) reportedTotal = pageTotal
        else if (reportedTotal !== pageTotal) {
          status = 'PARTIAL'
          completionReason = 'TOTAL_CHANGED'
        }
      }

      const sigs = outcome.records.map(recordSignature)
      const pageSig = `${outcome.records.length}:${sigs.join('||')}`
      if (outcome.records.length > 0 && seenPageSigs.has(pageSig)) {
        status = 'PARTIAL'
        completionReason = 'LOOP_DETECTED'
        break
      }
      seenPageSigs.add(pageSig)

      for (let i = 0; i < outcome.records.length; i += 1) {
        const rec = outcome.records[i]
        const sig = sigs[i]
        if (recordsBySig.has(sig)) {
          deduplicatedRows += 1
        } else {
          recordsBySig.set(sig, rec)
        }
      }

      if (outcome.outcome === 'has_records' || outcome.outcome === 'no_record') {
        bucket.onSuccess()
      }
      if (outcome.outcome === 'parse_error' || (outcome.invalidRowCount ?? 0) > 0) {
        status = 'PARTIAL'
        completionReason = 'PARSE_ERROR_OR_INVALID_ROW'
        break
      }
      if (outcome.records.length === 0) {
        if (reportedTotal !== null && recordsBySig.size < reportedTotal) {
          status = 'PARTIAL'
          completionReason = 'SHORT_PAGE_BEFORE_TOTAL'
        }
        break
      }
      if (reportedTotal !== null && recordsBySig.size >= reportedTotal) break
      if (reportedTotal === null && outcome.records.length < pageSize) break
      if (current === maxPages) {
        status = 'PARTIAL'
        completionReason = 'MAX_PAGES_REACHED'
      }
    }

    if (itemStoppedByControl && !rateLimitPaused) break

    const allRecords = [...recordsBySig.values()]
    if (invalidRows > 0 && status === 'COMPLETE') {
      status = 'PARTIAL'
      completionReason = 'INVALID_ROWS'
    } else if (status === 'COMPLETE' && allRecords.length === 0) {
      status = reportedTotal === 0 || reportedTotal === null ? 'EXPLICIT_EMPTY' : 'PARTIAL'
      completionReason = status === 'EXPLICIT_EMPTY' ? 'EXPLICIT_EMPTY' : 'EMPTY_WITH_NONZERO_TOTAL'
    }

    const complete = isCoverageComplete(status)
    const coverage: SourceCoverageRecord = {
      source: 'CNIPA',
      system: 'interactive',
      subquery: 'cnipa_fjba',
      status,
      requestedPages,
      retrievedPages,
      reportedTotal,
      uniqueRows: allRecords.length,
      invalidRows,
      deduplicatedRows,
      completionReason,
      ...(complete ? {} : { errorCode: status, errorMessage: lastOutcome?.message }),
      observedAt: lastOutcome?.observedAt ?? new Date().toISOString(),
      evidenceRefs: lastOutcome?.evidenceRef ? [lastOutcome.evidenceRef] : [],
    }

    const result: FeeReductionCaseResult = {
      key,
      filerName: item.filerName,
      idNumber: item.idNumber,
      executionStatus:
        status === 'AUTH_REQUIRED'
          ? 'AUTH_REQUIRED'
          : complete
            ? 'SUCCEEDED'
            : status === 'PARTIAL'
              ? 'UNKNOWN'
              : 'FAILED',
      outcome:
        status === 'AUTH_REQUIRED'
          ? 'auth_required'
          : status === 'RATE_LIMITED'
            ? 'rate_limited'
            : status === 'EXPLICIT_EMPTY'
              ? 'no_record'
              : status === 'COMPLETE'
                ? 'has_records'
                : status === 'PARTIAL'
                  ? 'parse_error'
                  : 'error',
      records: allRecords,
      ...(!complete && lastOutcome?.message ? { errorMessage: lastOutcome.message } : {}),
      observedAt: coverage.observedAt,
      coverage,
      pagesFetched: retrievedPages,
      reportedTotal,
    }
    task.resultsByKey[key] = result
    if (complete) {
      completedSet.add(key)
    }

    task.completedKeys = [...completedSet]
    task.pendingKeys = task.items
      .map(i => feeReductionKey(i.filerName, i.idNumber))
      .filter(k => !completedSet.has(k))
    task.updatedAt = new Date().toISOString()
    callbacks.onProgress?.(task, completedSet.size, task.items.length)
    await callbacks.onCheckpoint?.(task)

    if (authPaused || rateLimitPaused) break
  }

  task.completedKeys = [...completedSet]
  task.pendingKeys = task.items
    .map(i => feeReductionKey(i.filerName, i.idNumber))
    .filter(k => !completedSet.has(k))
  task.updatedAt = new Date().toISOString()

  if (authPaused) task.status = 'AUTH_REQUIRED'
  else if (cancelled) task.status = 'CANCELLED'
  else if (paused || rateLimitPaused) task.status = 'PAUSED'
  else {
    const hasIncomplete = Object.values(task.resultsByKey).some(r => r.executionStatus !== 'SUCCEEDED')
    task.status = hasIncomplete ? 'PARTIAL' : 'SUCCEEDED'
  }

  await callbacks.onCheckpoint?.(task)
  return task
}

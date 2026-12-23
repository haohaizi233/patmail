import type { GeelyActiveProposalHit, GeelyProposalExecutionReceipt } from '../shared/geely-proposal-channel'
import type { GeelyCheckStatus, GeelyProposalItem } from './geely-proposal'

export type GeelyStatusErrorKind = 'auth' | 'transient' | 'fatal'

export interface GeelyStatusBackoffOptions {
  maxRetries?: number
  scheduleMs?: readonly number[]
  jitterRatio?: number
  randomFn?: () => number
  signal?: AbortSignal
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  onRetry?: (attempt: number, delayMs: number, error: unknown) => void
}

export interface GeelyStatusCircuitBreakerOptions {
  maxConsecutiveFailures?: number
  pacingMs?: readonly number[]
}

export interface GeelyStatusCircuitBreaker {
  recordSuccess(): void
  recordFailure(error: unknown): void
  isTripped(): boolean
  getReason(): string
  getConsecutiveFailures(): number
  nextDelayMs(): number
}

export type GeelyLiveProbeResult =
  | { ok: true; total: number; activeHit?: GeelyActiveProposalHit }
  | { ok: false; error: string }

export interface GeelyReconciledStatus {
  checkStatus: GeelyCheckStatus
  checkMessage: string
  existingCount: number
  degraded: boolean
}

const DEFAULT_BACKOFF_SCHEDULE_MS = [600, 1500, 3000] as const
const DEFAULT_PACING_MS = [0, 400, 1200] as const

export function extractStatusErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  if (error && typeof error === 'object' && 'message' in error && typeof (error as { message?: unknown }).message === 'string') {
    return (error as { message: string }).message
  }
  if (typeof error === 'number' || typeof error === 'boolean') return String(error)
  return '未知错误'
}

export function classifyStatusError(error: unknown): GeelyStatusErrorKind {
  const msg = extractStatusErrorMessage(error)
  if (/登录态已失效|未登录|未连接|会话已失效|session|401|403/i.test(msg)) {
    return 'auth'
  }
  if (/超时|timeout|aborted|network|failed to fetch|HTTP 5\d\d|HTTP 408|HTTP 429|50[0-4]|系统繁忙|稍后重试|请稍候|未返回明确成功回执|未返回建案回执|未返回续传回执|message port closed|receiving end does not exist|页面未返回|temporarily|ECONNRESET|连接中断/i.test(msg)) {
    return 'transient'
  }
  return 'fatal'
}

export function computeBackoffDelayMs(
  attempt: number,
  scheduleMs: readonly number[] = DEFAULT_BACKOFF_SCHEDULE_MS,
  jitterRatio = 0.15,
  randomFn: () => number = Math.random
): number {
  if (scheduleMs.length === 0) return 0
  const safeIndex = Math.min(Math.max(0, attempt), scheduleMs.length - 1)
  const base = Math.max(0, scheduleMs[safeIndex] ?? 0)
  const rand = Math.min(1, Math.max(0, randomFn()))
  const jitter = Math.round(base * Math.max(0, jitterRatio) * rand)
  return base + jitter
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return signal?.aborted ? Promise.reject(new DOMException('Aborted', 'AbortError')) : Promise.resolve()
  }
  if (signal?.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'))
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      reject(new DOMException('Aborted', 'AbortError'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export async function runWithStatusBackoff<T>(
  fn: () => Promise<T>,
  options: GeelyStatusBackoffOptions = {}
): Promise<T> {
  const maxRetries = options.maxRetries ?? 2
  const scheduleMs = options.scheduleMs ?? DEFAULT_BACKOFF_SCHEDULE_MS
  const jitterRatio = options.jitterRatio ?? 0.15
  const randomFn = options.randomFn ?? Math.random
  const sleep = options.sleep ?? abortableSleep
  const signal = options.signal

  let lastError: unknown
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError')
    }
    try {
      return await fn()
    } catch (error) {
      lastError = error
      if (signal?.aborted) throw error
      const kind = classifyStatusError(error)
      if (kind !== 'transient' || attempt >= maxRetries) {
        throw error
      }
      const delayMs = computeBackoffDelayMs(attempt, scheduleMs, jitterRatio, randomFn)
      options.onRetry?.(attempt + 1, delayMs, error)
      await sleep(delayMs, signal)
    }
  }
  throw lastError instanceof Error ? lastError : new Error(extractStatusErrorMessage(lastError))
}

export function createStatusCircuitBreaker(
  options: GeelyStatusCircuitBreakerOptions = {}
): GeelyStatusCircuitBreaker {
  const maxConsecutiveFailures = Math.max(1, options.maxConsecutiveFailures ?? 3)
  const pacingMs = options.pacingMs?.length ? options.pacingMs : DEFAULT_PACING_MS
  let consecutiveFailures = 0
  let tripped = false
  let reason = ''

  return {
    recordSuccess(): void {
      consecutiveFailures = 0
    },
    recordFailure(error: unknown): void {
      const kind = classifyStatusError(error)
      if (kind === 'auth') {
        tripped = true
        consecutiveFailures += 1
        reason = '检测到 EASY 登录态失效或断开连接，已熔断停止后续状态检测。'
        return
      }
      consecutiveFailures += 1
      if (consecutiveFailures >= maxConsecutiveFailures) {
        tripped = true
        reason = `连续 ${maxConsecutiveFailures} 次状态检测失败，已触发避退熔断，请检查 EASY 连接后重试。`
      }
    },
    isTripped(): boolean {
      return tripped
    },
    getReason(): string {
      return reason
    },
    getConsecutiveFailures(): number {
      return consecutiveFailures
    },
    nextDelayMs(): number {
      const idx = Math.min(consecutiveFailures, pacingMs.length - 1)
      return Math.max(0, pacingMs[idx] ?? 0)
    },
  }
}

function formatActiveHitMessage(hit: GeelyActiveProposalHit): string {
  return `已存在（${hit.stageLabel}${hit.caseVolume ? ` · ${hit.caseVolume}` : ''}）`
}

export function reconcileItemStatus(params: {
  item: Pick<GeelyProposalItem, 'checkStatus' | 'checkMessage' | 'existingCount'>
  walReceipt?: GeelyProposalExecutionReceipt
  liveProbe?: GeelyLiveProbeResult
}): GeelyReconciledStatus {
  const { item, walReceipt, liveProbe } = params

  if (walReceipt?.confirmedAbsent && (!liveProbe || (liveProbe.ok && liveProbe.total === 0))) {
    return { checkStatus: 'available', checkMessage: '原站已无记录，可重新建案', existingCount: 0, degraded: false }
  }

  if (walReceipt?.originState === 'conflict' || walReceipt?.originState === 'unavailable') {
    return {
      checkStatus: 'exists',
      checkMessage: walReceipt.originState === 'conflict' ? '原提案缺失，同文号仍存在' : '原站核验失败，保留锁定',
      existingCount: Math.max(1, item.existingCount || 0),
      degraded: walReceipt.originState === 'unavailable',
    }
  }

  // Retain a completed WAL unless current server evidence has released it.
  if (walReceipt?.status === 'created') {
    return {
      checkStatus: 'exists',
      checkMessage: walReceipt.originState === 'unverified' ? 'WAL 已完成，待原站核验' : walReceipt.caseVolume
        ? `已建案 · ${walReceipt.caseVolume}`
        : '已建案（WAL 已确认）',
      existingCount: Math.max(1, item.existingCount || 0),
      degraded: false,
    }
  }

  if (walReceipt?.status === 'already_submitted') {
    return {
      checkStatus: 'exists',
      checkMessage: walReceipt.activeStageLabel
        ? `已存在（${walReceipt.activeStageLabel}${walReceipt.caseVolume ? ` · ${walReceipt.caseVolume}` : ''}）`
        : walReceipt.caseVolume
          ? `已存在 · ${walReceipt.caseVolume}`
          : '已存在/已提交',
      existingCount: Math.max(1, item.existingCount || 0),
      degraded: false,
    }
  }

  // Tier 2: WAL pending_verification — preserve pending lock; degrade cleanly on probe error.
  if (walReceipt?.status === 'pending_verification') {
    if (liveProbe && !liveProbe.ok) {
      return {
        checkStatus: 'error',
        checkMessage: '待核验（EASY 状态查询降级）',
        existingCount: item.existingCount,
        degraded: true,
      }
    }
    if (liveProbe?.ok && liveProbe.activeHit) {
      return {
        checkStatus: 'exists',
        checkMessage: formatActiveHitMessage(liveProbe.activeHit),
        existingCount: Math.max(1, liveProbe.total),
        degraded: false,
      }
    }
    if (liveProbe?.ok && liveProbe.total > 0) {
      return {
        checkStatus: 'exists',
        checkMessage: `已存在 ${liveProbe.total} 条文件`,
        existingCount: liveProbe.total,
        degraded: false,
      }
    }
    return {
      checkStatus: item.checkStatus === 'exists' ? 'exists' : 'unchecked',
      checkMessage: item.checkStatus === 'exists' ? item.checkMessage : '待核验（本地已发起写入）',
      existingCount: item.existingCount,
      degraded: false,
    }
  }

  // Tier 3: Authoritative live probe succeeded.
  if (liveProbe?.ok) {
    if (liveProbe.activeHit) {
      return {
        checkStatus: 'exists',
        checkMessage: formatActiveHitMessage(liveProbe.activeHit),
        existingCount: Math.max(1, liveProbe.total),
        degraded: false,
      }
    }
    if (liveProbe.total > 0) {
      return {
        checkStatus: 'exists',
        checkMessage: `已存在 ${liveProbe.total} 条文件`,
        existingCount: liveProbe.total,
        degraded: false,
      }
    }
    return {
      checkStatus: 'available',
      checkMessage: '未建案，可新建',
      existingCount: 0,
      degraded: false,
    }
  }

  // Tier 4: Live probe failed — preserve prior 'exists' or mark degraded error, never false 'available'.
  if (liveProbe && !liveProbe.ok) {
    if (item.checkStatus === 'exists') {
      const baseMsg = item.checkMessage.replace(/（本次刷新降级）$/, '')
      return {
        checkStatus: 'exists',
        checkMessage: `${baseMsg}（本次刷新降级）`,
        existingCount: item.existingCount,
        degraded: true,
      }
    }
    return {
      checkStatus: 'error',
      checkMessage: `检测降级：${liveProbe.error}`,
      existingCount: item.existingCount,
      degraded: true,
    }
  }

  return {
    checkStatus: item.checkStatus,
    checkMessage: item.checkMessage,
    existingCount: item.existingCount,
    degraded: false,
  }
}

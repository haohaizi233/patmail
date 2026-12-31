export interface TokenBucketConfig {
  /** 最大令牌容量（CNIPA 严格保守默认为 1，禁止突发并发） */
  capacity: number
  /** 初始最小请求间隔（ms） */
  initialIntervalMs: number
  /** 自适应加速下限间隔（ms） */
  minIntervalMs: number
  /** 自适应降速上限间隔（ms） */
  maxIntervalMs: number
  /** 触发限流后的基础退避时长（ms） */
  backoffBaseMs: number
  /** 连续触发限流时的指数退避倍率 */
  backoffFactor: number
  /** 单次退避等待上限（ms） */
  maxBackoffMs: number
  /** 连续成功后每次加性缩短间隔步长（ms） */
  additiveStepMs: number
  /** 连续成功多少次后尝试缩短间隔 */
  successesToSpeedUp: number
  /** 退避抖动比例（0–0.5） */
  jitterRatio: number
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  random?: () => number
}

export interface RateLimitBackoffInfo {
  waitMs: number
  streak: number
  currentIntervalMs: number
  nextEligibleAt: number
  serverEnforced: boolean
}

export interface TokenBucketSnapshot {
  currentIntervalMs: number
  rateLimitStreak: number
  successStreak: number
  tokens: number
  cooldownRemainingMs: number
  nextEligibleAt: number
}

/**
 * 解析 HTTP `Retry-After` 头（同时支持 delta-seconds 与 HTTP-date）。
 * 无效、空或已过期的值返回 null。
 */
export function parseRetryAfterHeader(
  raw: string | null | undefined,
  nowMs: number = Date.now(),
): number | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const sec = Number(trimmed)
    if (Number.isFinite(sec) && sec > 0) return Math.ceil(sec * 1000)
    return null
  }
  const dateMs = Date.parse(trimmed)
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - nowMs
    return delta > 0 ? Math.ceil(delta) : null
  }
  return null
}

const DEFAULT_CONFIG: Omit<TokenBucketConfig, 'sleep' | 'now' | 'random'> = {
  capacity: 1,
  initialIntervalMs: 2800,
  minIntervalMs: 2000,
  maxIntervalMs: 15_000,
  backoffBaseMs: 3500,
  backoffFactor: 1.65,
  maxBackoffMs: 30_000,
  additiveStepMs: 250,
  successesToSpeedUp: 4,
  jitterRatio: 0.15,
}

const SLICE_MS = 250

export async function interruptibleSleep(
  ms: number,
  sleepFn: (durationMs: number) => Promise<void>,
  shouldStop?: () => boolean,
  isCustomSleep = false,
): Promise<boolean> {
  if (ms <= 0) return !shouldStop?.()
  if (isCustomSleep || ms <= SLICE_MS) {
    if (shouldStop?.()) return false
    await sleepFn(ms)
    return !shouldStop?.()
  }
  let remaining = ms
  while (remaining > 0) {
    if (shouldStop?.()) return false
    const chunk = Math.min(remaining, SLICE_MS)
    await sleepFn(chunk)
    remaining -= chunk
  }
  return !shouldStop?.()
}

/**
 * AIMD 自适应令牌桶限速器：
 * - FIFO 互斥序列化 acquire()，同一时刻绝不允许多个 waiter 并发消费同一令牌（A17）；
 * - 服务端 Retry-After 正值作为绝对下限，绝不被本地 maxBackoffMs 截断（A16）；
 * - 重复 cooldown 取较晚者，支持跨任务/页面恢复冷却时间戳；
 * - 平时按 `currentIntervalMs` 平滑补充令牌，严格避免突发请求；
 * - 全程支持 250ms 切片中断，暂停或取消时立即响应。
 */
export class AdaptiveTokenBucket {
  private readonly cfg: Omit<TokenBucketConfig, 'sleep' | 'now' | 'random'>
  private readonly sleepFn: (ms: number) => Promise<void>
  private readonly nowFn: () => number
  private readonly randomFn: () => number
  private readonly hasCustomSleep: boolean

  private tokens: number
  private lastRefillAt: number
  private currentIntervalMs: number
  private rateLimitStreak = 0
  private successStreak = 0
  private cooldownUntil = 0
  private acquireQueue: Promise<void> = Promise.resolve()

  constructor(config: Partial<TokenBucketConfig> = {}) {
    this.cfg = {
      capacity: Math.max(1, config.capacity ?? DEFAULT_CONFIG.capacity),
      initialIntervalMs: Math.max(0, config.initialIntervalMs ?? DEFAULT_CONFIG.initialIntervalMs),
      minIntervalMs: Math.max(0, config.minIntervalMs ?? DEFAULT_CONFIG.minIntervalMs),
      maxIntervalMs: Math.max(0, config.maxIntervalMs ?? DEFAULT_CONFIG.maxIntervalMs),
      backoffBaseMs: Math.max(0, config.backoffBaseMs ?? DEFAULT_CONFIG.backoffBaseMs),
      backoffFactor: Math.max(1, config.backoffFactor ?? DEFAULT_CONFIG.backoffFactor),
      maxBackoffMs: Math.max(0, config.maxBackoffMs ?? DEFAULT_CONFIG.maxBackoffMs),
      additiveStepMs: Math.max(0, config.additiveStepMs ?? DEFAULT_CONFIG.additiveStepMs),
      successesToSpeedUp: Math.max(1, config.successesToSpeedUp ?? DEFAULT_CONFIG.successesToSpeedUp),
      jitterRatio: Math.min(Math.max(0, config.jitterRatio ?? DEFAULT_CONFIG.jitterRatio), 0.5),
    }
    this.hasCustomSleep = typeof config.sleep === 'function'
    this.sleepFn = config.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)))
    this.nowFn = config.now ?? (() => Date.now())
    this.randomFn = config.random ?? (() => Math.random())

    this.currentIntervalMs = this.cfg.initialIntervalMs
    this.tokens = this.cfg.capacity
    this.lastRefillAt = this.nowFn()
  }

  private refill(): void {
    const now = this.nowFn()
    if (this.currentIntervalMs <= 0) {
      this.tokens = this.cfg.capacity
      this.lastRefillAt = now
      return
    }
    const elapsed = Math.max(0, now - this.lastRefillAt)
    if (elapsed > 0) {
      this.tokens = Math.min(this.cfg.capacity, this.tokens + elapsed / this.currentIntervalMs)
      this.lastRefillAt = now
    }
  }

  async acquire(shouldStop?: () => boolean): Promise<boolean> {
    if (shouldStop?.()) return false
    const prev = this.acquireQueue
    let release!: () => void
    const current = new Promise<void>(resolve => {
      release = resolve
    })
    this.acquireQueue = prev.then(() => current, () => current)

    await prev
    try {
      if (shouldStop?.()) return false
      while (true) {
        if (shouldStop?.()) return false
        const now = this.nowFn()
        if (this.cooldownUntil > now) {
          const ok = await interruptibleSleep(
            this.cooldownUntil - now,
            this.sleepFn,
            shouldStop,
            this.hasCustomSleep,
          )
          if (!ok) return false
          continue
        }
        this.refill()
        if (this.tokens < 1 && this.currentIntervalMs > 0) {
          const needed = 1 - this.tokens
          const waitMs = Math.ceil(needed * this.currentIntervalMs)
          const ok = await interruptibleSleep(waitMs, this.sleepFn, shouldStop, this.hasCustomSleep)
          if (!ok) return false
          continue
        }
        this.tokens = Math.max(0, this.tokens - 1)
        this.lastRefillAt = this.nowFn()
        return true
      }
    } finally {
      release()
    }
  }

  onSuccess(): void {
    this.rateLimitStreak = 0
    this.successStreak += 1
    if (this.successStreak >= this.cfg.successesToSpeedUp) {
      this.successStreak = 0
      this.currentIntervalMs = Math.max(this.cfg.minIntervalMs, this.currentIntervalMs - this.cfg.additiveStepMs)
    }
  }

  onRateLimit(retryAfterMs?: number | null): RateLimitBackoffInfo {
    const now = this.nowFn()
    this.rateLimitStreak += 1
    this.successStreak = 0
    this.tokens = 0
    this.lastRefillAt = now
    if (this.currentIntervalMs > 0) {
      this.currentIntervalMs = Math.min(this.cfg.maxIntervalMs, Math.round(this.currentIntervalMs * 1.6))
    }

    const serverFloor =
      typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0
        ? Math.ceil(retryAfterMs)
        : 0

    let waitMs: number
    if (serverFloor > 0) {
      // A16: 服务器明确要求的 Retry-After 是绝对下限，绝不被本地 maxBackoffMs 截断
      const jitter = Math.round(Math.min(serverFloor, 30_000) * this.cfg.jitterRatio * this.randomFn())
      waitMs = serverFloor + jitter
    } else if (this.cfg.backoffBaseMs <= 0) {
      waitMs = 0
    } else {
      const rawWait = Math.min(
        this.cfg.maxBackoffMs,
        Math.round(this.cfg.backoffBaseMs * Math.pow(this.cfg.backoffFactor, this.rateLimitStreak - 1)),
      )
      const jitter = rawWait > 0 ? Math.round(rawWait * this.cfg.jitterRatio * this.randomFn()) : 0
      waitMs = Math.min(this.cfg.maxBackoffMs, rawWait + jitter)
    }

    // 重复冷却取较晚时刻，绝不提前缩短既有冷却
    this.cooldownUntil = Math.max(this.cooldownUntil, now + waitMs)
    return {
      waitMs: Math.max(waitMs, this.cooldownUntil - now),
      streak: this.rateLimitStreak,
      currentIntervalMs: this.currentIntervalMs,
      nextEligibleAt: this.cooldownUntil,
      serverEnforced: serverFloor > 0,
    }
  }

  restoreCooldownUntil(untilMs: number): void {
    if (Number.isFinite(untilMs) && untilMs > this.cooldownUntil) {
      this.cooldownUntil = untilMs
      this.tokens = 0
    }
  }

  getNextEligibleAt(): number {
    return this.cooldownUntil
  }

  getSnapshot(): TokenBucketSnapshot {
    this.refill()
    return {
      currentIntervalMs: this.currentIntervalMs,
      rateLimitStreak: this.rateLimitStreak,
      successStreak: this.successStreak,
      tokens: this.tokens,
      cooldownRemainingMs: Math.max(0, this.cooldownUntil - this.nowFn()),
      nextEligibleAt: this.cooldownUntil,
    }
  }
}

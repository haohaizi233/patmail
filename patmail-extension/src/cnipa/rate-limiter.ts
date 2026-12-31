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
}

export interface TokenBucketSnapshot {
  currentIntervalMs: number
  rateLimitStreak: number
  successStreak: number
  tokens: number
  cooldownRemainingMs: number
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
 * - 平时按 `currentIntervalMs` 平滑补充令牌，严格避免突发请求；
 * - 遇到 429 / HTTP 400 空体频控时，乘性降速 + 指数退避（带随机抖动），并清空令牌桶；
 * - 连续成功后加性微调加速，逐步逼近稳态最优吞吐；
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
    const now = this.nowFn()
    if (this.cooldownUntil > now) {
      const ok = await interruptibleSleep(this.cooldownUntil - now, this.sleepFn, shouldStop, this.hasCustomSleep)
      if (!ok) return false
    }
    this.refill()
    if (this.tokens < 1 && this.currentIntervalMs > 0) {
      const needed = 1 - this.tokens
      const waitMs = Math.ceil(needed * this.currentIntervalMs)
      const ok = await interruptibleSleep(waitMs, this.sleepFn, shouldStop, this.hasCustomSleep)
      if (!ok) return false
      this.refill()
    }
    this.tokens = Math.max(0, this.tokens - 1)
    this.lastRefillAt = this.nowFn()
    return true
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
    this.rateLimitStreak += 1
    this.successStreak = 0
    this.tokens = 0
    this.lastRefillAt = this.nowFn()
    if (this.currentIntervalMs > 0) {
      this.currentIntervalMs = Math.min(this.cfg.maxIntervalMs, Math.round(this.currentIntervalMs * 1.6))
    }

    let rawWait: number
    if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
      rawWait = Math.min(this.cfg.maxBackoffMs, Math.round(retryAfterMs))
    } else if (this.cfg.backoffBaseMs <= 0) {
      rawWait = 0
    } else {
      rawWait = Math.min(
        this.cfg.maxBackoffMs,
        Math.round(this.cfg.backoffBaseMs * Math.pow(this.cfg.backoffFactor, this.rateLimitStreak - 1)),
      )
    }
    const jitter = rawWait > 0 ? Math.round(rawWait * this.cfg.jitterRatio * this.randomFn()) : 0
    const waitMs = Math.min(this.cfg.maxBackoffMs, rawWait + jitter)
    this.cooldownUntil = this.nowFn() + waitMs
    return {
      waitMs,
      streak: this.rateLimitStreak,
      currentIntervalMs: this.currentIntervalMs,
    }
  }

  getSnapshot(): TokenBucketSnapshot {
    this.refill()
    return {
      currentIntervalMs: this.currentIntervalMs,
      rateLimitStreak: this.rateLimitStreak,
      successStreak: this.successStreak,
      tokens: this.tokens,
      cooldownRemainingMs: Math.max(0, this.cooldownUntil - this.nowFn()),
    }
  }
}

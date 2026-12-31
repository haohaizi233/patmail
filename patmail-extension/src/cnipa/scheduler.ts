import { AdaptiveTokenBucket, type TokenBucketConfig } from './rate-limiter'

export type CnipaRateLimitDomain = 'cnipa:cpquery' | 'cnipa:interactive'

const COOLDOWN_KEY_PREFIX = 'patmail.cnipa.cooldown.v1:'
const sharedBuckets = new Map<CnipaRateLimitDomain, AdaptiveTokenBucket>()

function readPersistedCooldown(domain: CnipaRateLimitDomain): number {
  try {
    if (typeof localStorage === 'undefined') return 0
    const raw = localStorage.getItem(`${COOLDOWN_KEY_PREFIX}${domain}`)
    const val = raw ? Number(raw) : 0
    return Number.isFinite(val) && val > 0 ? val : 0
  } catch {
    return 0
  }
}

export function persistCnipaCooldown(domain: CnipaRateLimitDomain, untilMs: number): void {
  try {
    if (typeof localStorage === 'undefined') return
    if (!Number.isFinite(untilMs) || untilMs <= Date.now()) return
    const prev = readPersistedCooldown(domain)
    if (untilMs > prev) {
      localStorage.setItem(`${COOLDOWN_KEY_PREFIX}${domain}`, String(untilMs))
    }
  } catch {
    // 忽略配额错误
  }
}

function defaultConfigForDomain(domain: CnipaRateLimitDomain): Partial<TokenBucketConfig> {
  if (domain === 'cnipa:cpquery') {
    return {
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
  }
  return {
    capacity: 1,
    initialIntervalMs: 800,
    minIntervalMs: 500,
    maxIntervalMs: 10_000,
    backoffBaseMs: 2500,
    backoffFactor: 1.6,
    maxBackoffMs: 30_000,
    additiveStepMs: 100,
    successesToSpeedUp: 5,
    jitterRatio: 0.15,
  }
}

/**
 * 获取按频控域共享的 CNIPA 令牌桶调度器（S05）。
 * 页面刷新、切换任务或并行任务共享同一个冷却状态，不绕过服务端限流。
 */
export function getSharedCnipaScheduler(domain: CnipaRateLimitDomain): AdaptiveTokenBucket {
  let bucket = sharedBuckets.get(domain)
  if (!bucket) {
    bucket = new AdaptiveTokenBucket(defaultConfigForDomain(domain))
    sharedBuckets.set(domain, bucket)
  }
  const persisted = readPersistedCooldown(domain)
  if (persisted > 0) bucket.restoreCooldownUntil(persisted)
  return bucket
}

export function resetSharedCnipaSchedulersForTest(): void {
  sharedBuckets.clear()
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(`${COOLDOWN_KEY_PREFIX}cnipa:cpquery`)
      localStorage.removeItem(`${COOLDOWN_KEY_PREFIX}cnipa:interactive`)
    }
  } catch {
    // ignore
  }
}

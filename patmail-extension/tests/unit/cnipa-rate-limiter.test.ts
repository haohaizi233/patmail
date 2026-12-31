import { describe, expect, it } from 'vitest'
import { AdaptiveTokenBucket, interruptibleSleep } from '../../src/cnipa/rate-limiter'

describe('AdaptiveTokenBucket rate limiter', () => {
  it('refills smoothly at currentIntervalMs without bursting past capacity', async () => {
    let fakeNow = 1000
    const sleeps: number[] = []
    const bucket = new AdaptiveTokenBucket({
      capacity: 1,
      initialIntervalMs: 2800,
      minIntervalMs: 2000,
      maxIntervalMs: 15_000,
      now: () => fakeNow,
      sleep: async ms => {
        sleeps.push(ms)
        fakeNow += ms
      },
      random: () => 0,
    })

    // First token available immediately
    expect(await bucket.acquire()).toBe(true)
    expect(sleeps).toEqual([])

    // Second acquire waits full 2800ms
    expect(await bucket.acquire()).toBe(true)
    expect(sleeps).toEqual([2800])
  })

  it('applies multiplicative slowdown + exponential backoff on 429 and honors Retry-After', () => {
    const fakeNow = 1000
    const bucket = new AdaptiveTokenBucket({
      capacity: 1,
      initialIntervalMs: 2800,
      minIntervalMs: 2000,
      maxIntervalMs: 15_000,
      backoffBaseMs: 3500,
      backoffFactor: 1.65,
      maxBackoffMs: 30_000,
      jitterRatio: 0,
      now: () => fakeNow,
      random: () => 0,
    })

    const r1 = bucket.onRateLimit()
    expect(r1.streak).toBe(1)
    expect(r1.waitMs).toBe(3500)
    expect(r1.currentIntervalMs).toBe(4480)

    const r2 = bucket.onRateLimit()
    expect(r2.streak).toBe(2)
    expect(r2.waitMs).toBe(5775)
    expect(r2.currentIntervalMs).toBe(7168)

    const r3 = bucket.onRateLimit(9000)
    expect(r3.streak).toBe(3)
    expect(r3.waitMs).toBe(9000)
  })

  it('speeds up additively after consecutive successes and never drops below minIntervalMs', () => {
    const bucket = new AdaptiveTokenBucket({
      capacity: 1,
      initialIntervalMs: 2400,
      minIntervalMs: 2000,
      additiveStepMs: 250,
      successesToSpeedUp: 2,
    })

    bucket.onSuccess()
    expect(bucket.getSnapshot().currentIntervalMs).toBe(2400)
    bucket.onSuccess()
    expect(bucket.getSnapshot().currentIntervalMs).toBe(2150)
    bucket.onSuccess()
    bucket.onSuccess()
    expect(bucket.getSnapshot().currentIntervalMs).toBe(2000)
  })

  it('interrupts sleep immediately when pause/cancel is requested', async () => {
    let stop = false
    let slept = 0
    const ok = await interruptibleSleep(
      5000,
      async ms => {
        slept += ms
        stop = true
      },
      () => stop,
      false,
    )
    expect(ok).toBe(false)
    expect(slept).toBe(250)
  })
})

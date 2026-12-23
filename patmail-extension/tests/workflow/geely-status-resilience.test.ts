import { describe, expect, it } from 'vitest'
import {
  classifyStatusError,
  computeBackoffDelayMs,
  createStatusCircuitBreaker,
  reconcileItemStatus,
  runWithStatusBackoff,
} from '../../src/workflow/geely-status-resilience'
import type { GeelyProposalExecutionReceipt } from '../../src/shared/geely-proposal-channel'

describe('geely-status-resilience', () => {
  it('classifies auth, transient, and fatal status errors', () => {
    expect(classifyStatusError(new Error('EASY 登录态已失效，请重新登录后重试。'))).toBe('auth')
    expect(classifyStatusError(new Error('HTTP 401 Unauthorized'))).toBe('auth')
    expect(classifyStatusError(new Error('EASY 接口 CaseInfo.ashx 请求超时'))).toBe('transient')
    expect(classifyStatusError(new Error('HTTP 502 Bad Gateway'))).toBe('transient')
    expect(classifyStatusError(new Error('HTTP 429 Too Many Requests'))).toBe('transient')
    expect(classifyStatusError(new Error('EASY 接口 SaveApplyCase：系统繁忙，请求失败，请稍后重试！'))).toBe('transient')
    expect(classifyStatusError(new Error('上传技术交底书未返回明确成功回执。'))).toBe('transient')
    expect(classifyStatusError(new Error('The message port closed before a response was received.'))).toBe('transient')
    expect(classifyStatusError(new Error('Could not establish connection. Receiving end does not exist.'))).toBe('transient')
    expect(classifyStatusError(new Error('TypeError: Failed to fetch'))).toBe('transient')
    expect(classifyStatusError(new Error('参数格式无效'))).toBe('fatal')
  })

  it('computes bounded backoff delays with deterministic jitter', () => {
    expect(computeBackoffDelayMs(0, [600, 1500, 3000], 0.15, () => 0)).toBe(600)
    expect(computeBackoffDelayMs(1, [600, 1500, 3000], 0.15, () => 1)).toBe(1725)
    expect(computeBackoffDelayMs(10, [600, 1500, 3000], 0.15, () => 0)).toBe(3000)
  })

  it('retries transient errors with backoff and short-circuits auth/fatal errors', async () => {
    const sleepCalls: number[] = []
    let attempts = 0
    const res = await runWithStatusBackoff(
      async () => {
        attempts += 1
        if (attempts < 3) throw new Error('HTTP 503 Service Unavailable')
        return 'ok'
      },
      {
        maxRetries: 2,
        scheduleMs: [100, 250],
        jitterRatio: 0,
        sleep: async ms => {
          sleepCalls.push(ms)
        },
      }
    )
    expect(res).toBe('ok')
    expect(attempts).toBe(3)
    expect(sleepCalls).toEqual([100, 250])

    let authAttempts = 0
    await expect(
      runWithStatusBackoff(
        async () => {
          authAttempts += 1
          throw new Error('EASY 登录态已失效')
        },
        { maxRetries: 2, sleep: async () => {} }
      )
    ).rejects.toThrow('登录态已失效')
    expect(authAttempts).toBe(1)

    const controller = new AbortController()
    controller.abort()
    await expect(
      runWithStatusBackoff(async () => 'never', { signal: controller.signal })
    ).rejects.toThrow()
  })

  it('trips circuit breaker immediately on auth error or after 3 consecutive transient failures, and resets on success', () => {
    const breaker = createStatusCircuitBreaker({ maxConsecutiveFailures: 3, pacingMs: [0, 400, 1200] })
    expect(breaker.nextDelayMs()).toBe(0)

    breaker.recordFailure(new Error('HTTP 502'))
    expect(breaker.isTripped()).toBe(false)
    expect(breaker.nextDelayMs()).toBe(400)

    breaker.recordFailure(new Error('请求超时'))
    expect(breaker.isTripped()).toBe(false)
    expect(breaker.nextDelayMs()).toBe(1200)

    breaker.recordSuccess()
    expect(breaker.getConsecutiveFailures()).toBe(0)
    expect(breaker.nextDelayMs()).toBe(0)

    breaker.recordFailure(new Error('HTTP 502'))
    breaker.recordFailure(new Error('HTTP 503'))
    breaker.recordFailure(new Error('HTTP 504'))
    expect(breaker.isTripped()).toBe(true)
    expect(breaker.getReason()).toContain('连续 3 次状态检测失败')

    const authBreaker = createStatusCircuitBreaker()
    authBreaker.recordFailure(new Error('EASY 登录态已失效'))
    expect(authBreaker.isTripped()).toBe(true)
    expect(authBreaker.getReason()).toContain('登录态失效')
  })

  it('reconciles multi-tier status: WAL created never downgrades; probe errors degrade cleanly', () => {
    const walCreated: GeelyProposalExecutionReceipt = {
      caseNumber: 'JL267405',
      status: 'created',
      steps: [],
      finishedAt: '2026-12-11T06:00:00.000Z',
      caseVolume: 'PA26315574CN',
    }

    // Tier 1 overrides 0-result GetSearchFiles and probe errors
    expect(
      reconcileItemStatus({
        item: { checkStatus: 'available', checkMessage: '未建案，可新建', existingCount: 0 },
        walReceipt: walCreated,
        liveProbe: { ok: true, total: 0 },
      })
    ).toEqual({
      checkStatus: 'exists',
      checkMessage: '已建案 · PA26315574CN',
      existingCount: 1,
      degraded: false,
    })

    expect(
      reconcileItemStatus({
        item: { checkStatus: 'available', checkMessage: '未建案，可新建', existingCount: 0 },
        walReceipt: walCreated,
        liveProbe: { ok: false, error: 'HTTP 502' },
      })
    ).toEqual({
      checkStatus: 'exists',
      checkMessage: '已建案 · PA26315574CN',
      existingCount: 1,
      degraded: false,
    })

    // Tier 4 preserves prior exists on probe error
    expect(
      reconcileItemStatus({
        item: { checkStatus: 'exists', checkMessage: '已存在 2 条文件', existingCount: 2 },
        liveProbe: { ok: false, error: '请求超时' },
      })
    ).toEqual({
      checkStatus: 'exists',
      checkMessage: '已存在 2 条文件（本次刷新降级）',
      existingCount: 2,
      degraded: true,
    })

    // Tier 4 never marks errored probe as available
    const errored = reconcileItemStatus({
      item: { checkStatus: 'unchecked', checkMessage: '待查重', existingCount: 0 },
      liveProbe: { ok: false, error: '请求超时' },
    })
    expect(errored.checkStatus).toBe('error')
    expect(errored.degraded).toBe(true)
    expect(errored.checkMessage).toContain('检测降级：请求超时')
  })

  it('reconciles already_submitted receipts and activeHit draft/in_review probes as exists', () => {
    expect(
      reconcileItemStatus({
        item: { checkStatus: 'available', checkMessage: '未建案，可新建', existingCount: 0 },
        walReceipt: {
          caseNumber: 'JL267542',
          status: 'already_submitted',
          steps: [],
          finishedAt: '2026-12-23T00:00:00Z',
          activeStage: 'in_review',
          activeStageLabel: '提案流程·程序审核',
          caseVolume: 'PA26217388',
        },
      })
    ).toEqual({
      checkStatus: 'exists',
      checkMessage: '已存在（提案流程·程序审核 · PA26217388）',
      existingCount: 1,
      degraded: false,
    })

    expect(
      reconcileItemStatus({
        item: { checkStatus: 'available', checkMessage: '未建案，可新建', existingCount: 0 },
        walReceipt: {
          caseNumber: 'JL267542',
          status: 'already_submitted',
          steps: [],
          finishedAt: '2026-12-23T00:00:00Z',
        },
      })
    ).toEqual({
      checkStatus: 'exists',
      checkMessage: '已存在/已提交',
      existingCount: 1,
      degraded: false,
    })

    expect(
      reconcileItemStatus({
        item: { checkStatus: 'unchecked', checkMessage: '待查重', existingCount: 0 },
        liveProbe: {
          ok: true,
          total: 1,
          activeHit: {
            caseNumber: 'JL267542',
            applyId: 'apply-draft-1',
            stage: 'draft',
            stageLabel: '草稿箱',
            matchedBy: 'title_without_subcase',
          },
        },
      })
    ).toEqual({
      checkStatus: 'exists',
      checkMessage: '已存在（草稿箱）',
      existingCount: 1,
      degraded: false,
    })
  })
})

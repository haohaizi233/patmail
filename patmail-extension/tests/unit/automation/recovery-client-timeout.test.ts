import { describe, expect, it, vi, afterEach } from 'vitest'
import { createRecoveryClient, RECOVERY_RPC_TIMEOUT_MS } from '../../../src/recovery/client'

// MV3 Service Worker 回收瞬间 chrome.runtime.sendMessage 可能永不返回。默认传输
// 必须有界等待：超时按未提交拒绝（调用方已有失败分支），且不能毒化 ordered 链。
describe('recovery client default transport timeout', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  function stubHungRuntime(sent: unknown[]): void {
    vi.stubGlobal('chrome', {
      runtime: {
        sendMessage: (message: unknown) => {
          sent.push(message)
          return new Promise(() => {})
        },
      },
    })
  }

  it('rejects a hung message as unconfirmed instead of waiting forever', async () => {
    vi.useFakeTimers()
    const sent: unknown[] = []
    stubHungRuntime(sent)
    const client = createRecoveryClient()
    const put = client.put('file-query', 'a', { n: 1 })
    const outcome = expect(put).rejects.toThrow('恢复账本响应超时，当前写入未确认。')
    await vi.advanceTimersByTimeAsync(RECOVERY_RPC_TIMEOUT_MS + 1)
    await outcome
    expect(sent).toHaveLength(1)
  })

  it('keeps the ordered chain usable after a timeout', async () => {
    vi.useFakeTimers()
    const sent: unknown[] = []
    stubHungRuntime(sent)
    const client = createRecoveryClient()
    const first = client.put('file-query', 'a', { n: 1 })
    const firstOutcome = expect(first).rejects.toThrow('恢复账本响应超时')
    await vi.advanceTimersByTimeAsync(RECOVERY_RPC_TIMEOUT_MS + 1)
    await firstOutcome
    const second = client.get('file-query', 'a')
    const secondOutcome = expect(second).rejects.toThrow('恢复账本响应超时')
    await vi.advanceTimersByTimeAsync(RECOVERY_RPC_TIMEOUT_MS + 1)
    await secondOutcome
    expect(sent).toHaveLength(2)
  })

  it('clears the timeout when the worker responds in time', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('chrome', {
      runtime: { sendMessage: () => Promise.resolve({ ok: true, value: { payload: { n: 2 }, revision: 3 } }) },
    })
    const client = createRecoveryClient()
    await expect(client.get('file-query', 'a')).resolves.toEqual({ n: 2 })
    await vi.advanceTimersByTimeAsync(RECOVERY_RPC_TIMEOUT_MS * 2)
  })
})

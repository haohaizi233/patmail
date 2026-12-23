import { afterEach, describe, expect, it, vi } from 'vitest'
import { verifyCmbSendTask } from '../../../src/app/services/cmb-automation-client'

describe('cmb-automation-client timeout guard', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('rejects on timeout without retrying when runtime.sendMessage never responds', async () => {
    vi.useFakeTimers()
    const sendMessage = vi.fn(() => undefined)
    vi.stubGlobal('chrome', {
      runtime: { sendMessage, lastError: undefined },
    })

    const assertion = expect(verifyCmbSendTask({ taskKey: 'b1:1', mailId: 'm-1' })).rejects.toThrow(
      '招商转文后台请求超时',
    )
    await vi.advanceTimersByTimeAsync(60_000)
    await assertion
    expect(sendMessage).toHaveBeenCalledTimes(1)
  })
})

import { afterEach, describe, expect, it, vi } from 'vitest'
import { createQihu360Requester } from '../../../src/api/qihu360-ipms-transport'
import { QIHU360_IPMS_ORIGIN } from '../../../src/api/qihu360-ipms-client'

describe('qihu360-ipms-transport abort & timeout guards', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('aborts cleanly when in-tab executeScript hangs and caller signal aborts', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('network down')
    }))
    vi.stubGlobal('chrome', {
      tabs: {
        query: vi.fn(async () => [{ id: 10, active: true, url: `${QIHU360_IPMS_ORIGIN}/home` }]),
      },
      scripting: {
        executeScript: vi.fn(() => new Promise(() => {})),
      },
    })

    const requester = createQihu360Requester(() => undefined)
    const controller = new AbortController()
    const pending = requester('/Common/invoke', 'funcCode=TEST', controller.signal, true)

    setTimeout(() => controller.abort(), 30)

    await expect(pending).rejects.toThrow('已停止执行')
  })
})

import { expect, it, vi } from 'vitest'
import { createDefaultNoticeImportQuery } from '../../../src/api/notice-params'
import { searchFees, searchFilings, searchNotices, searchPatents } from '../../../src/query/query-requests'
import { MessageType } from '../../../src/shared/message'

it('routes typed query payloads through the caller’s bridge and forwards cancellation and errors', async () => {
  const error = { type: MessageType.Error, payload: { message: '会话已失效' } } as const
  const bridge = { request: vi.fn().mockResolvedValue(error) }
  const { signal } = new AbortController()
  const page = { pageIndex: 2, pageSize: 20 }
  const filing = { query: { ...page, fields: { case_volume: 'TEST' } }, timeoutMs: 30_000, batch: true as const }
  const fee = { query: page }
  const patent = { query: { ...page, fields: {} } }
  const notice = { tab: 'import' as const, query: { ...createDefaultNoticeImportQuery(), ...page } }

  await expect(searchFilings(bridge, filing, signal)).resolves.toBe(error)
  await expect(searchFees(bridge, fee, signal)).resolves.toBe(error)
  await expect(searchPatents(bridge, patent, signal)).resolves.toBe(error)
  await expect(searchNotices(bridge, notice, signal)).resolves.toBe(error)
  expect(bridge.request.mock.calls).toEqual([
    [{ type: MessageType.SearchFiling, payload: filing }, signal],
    [{ type: MessageType.SearchFee, payload: fee }, signal],
    [{ type: MessageType.SearchPatent, payload: patent }, signal],
    [{ type: MessageType.SearchNotice, payload: notice }, signal],
  ])
})

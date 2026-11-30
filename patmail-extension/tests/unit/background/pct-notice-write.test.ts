import { describe, expect, it, vi } from 'vitest'
import type { NoticeSearchRequest } from '../../../src/api/notice-types'
import { PctNoticeWal, readPctReplayReceipts, verifyPctNoticeDeletion } from '../../../src/background/pct-notice-write'
import type { RecoveryReply, RecoveryTransport } from '../../../src/recovery/client'
import { MessageType } from '../../../src/shared/message'

const owner = {
  origin: 'http://183.36.43.66:88',
  operatorId: '11111111-1111-4111-8111-111111111111',
  runId: '22222222-2222-4222-8222-222222222222'
}

const confirmed = {
  type: MessageType.NoticeActionResult,
  payload: { ok: true, data: { ok: true, message: '完成' } }
}
const stillBound = () => Promise.resolve(true)

function makeJournal(): RecoveryTransport {
  let head: RecoveryReply = { revision: 0 }
  return request => {
    if (request.op === 'put') {
      expect(request.expectedRevision).toBe(head.revision)
      head = { revision: (head.revision ?? 0) + 1, payload: request.payload }
    }
    return Promise.resolve(head)
  }
}

describe('PCT notice write recovery', () => {
  it('saves fresh receipts while the queue is busy and keeps historical successes out of this run', async () => {
    const journal = makeJournal()
    const wal = new PctNoticeWal(journal)
    const request = { action: 'downloadTzsList' as const, isReplay: true, account: 'cpc', fids: ['old', 'new'], xlh: ['1', '2'] }
    const savedIdentity = { fid: 'old', serial: '1', applications: ['PCT/CN2026/1'] }
    const tag = { ...owner, replayIdentities: [savedIdentity] }
    const send = vi.fn(() => Promise.resolve({
      type: MessageType.NoticeActionResult, payload: { ok: true, data: { ok: true, message: '', replayAnalysis: 'pending' } }
    }))
    await wal.runAction(request, tag, stillBound, send, undefined, undefined, () => Promise.resolve(['old']))
    await expect(wal.runAction(request, owner, stillBound, send, undefined,
      () => Promise.resolve({ successes: ['old', 'new'] }))).rejects.toThrow('已保存逐条回执')
    await expect(journal({ op: 'get' })).resolves.toMatchObject({ payload: { state: 'pending', progress: {
      pending: { ids: ['old', 'new'] }, confirmed: { '["downloadTzsList","cpc"]': ['new'] }
    } } })
    await expect(new PctNoticeWal(journal).runAction(request, owner, stillBound, send, undefined, () => Promise.resolve(['old'])))
      .resolves.toMatchObject({ payload: { data: { pendingReplayIds: ['old'], pendingReplayIdentities: [savedIdentity] } } })
    expect(send).toHaveBeenCalledOnce()
  })
  it('rechecks the same receipt IDs after a busy queue and a transient read error', async () => {
    const read = vi.fn<() => Promise<unknown>>()
      .mockResolvedValueOnce({ type: MessageType.NoticeActionResult, payload: { ok: true, data: { ok: true, message: '', replayAnalysis: 'busy' } } })
      .mockRejectedValueOnce(new Error('temporarily unavailable'))
      .mockResolvedValueOnce({ type: MessageType.NoticeActionResult, payload: { ok: true, data: {
        ok: true, message: '', replayAnalysis: 'idle', statusRows: [{ fid: 'a', status: 'finish' }, { fid: 'b', status: 'fail' }]
      } } })
    const pause = vi.fn(() => Promise.resolve())
    await expect(readPctReplayReceipts(['a', 'b'], stillBound, read, pause)).resolves.toEqual(['a'])
    expect(pause.mock.calls).toEqual([[2_000], [6_000]])
    expect(read.mock.calls).toEqual(Array.from({ length: 3 }, () => [{ action: 'checkReplayAnalysis', fids: ['a', 'b'] }]))
  })
  it('records partial receipts immediately and only sends the next disjoint batch', async () => {
    const journal = makeJournal()
    const wal = new PctNoticeWal(journal)
    const request = { action: 'downloadTzsList' as const, isReplay: true, account: 'cpc', fids: ['a', 'b'], xlh: ['1', '2'] }
    const partial = { type: MessageType.NoticeActionResult, payload: { ok: true, data: {
      ok: true, message: '', replayAnalysis: 'pending', replayQueueIdle: true,
      statusRows: [{ fid: 'a', status: 'finish' }, { fid: 'b', status: 'fail' }]
    } } }
    const send = vi.fn<(action: unknown) => Promise<unknown>>().mockResolvedValueOnce(partial).mockResolvedValue(confirmed)
    await expect(wal.runAction(request, owner, stillBound, send)).resolves.toMatchObject({
      payload: { ok: true, data: { pendingReplayIds: ['b'], skippedReplayCount: 1, replayAnalysis: 'idle' } }
    })
    const next = { ...request, fids: ['a', 'b', 'c'], xlh: ['1', '2', '3'] }
    await new PctNoticeWal(journal).runAction(next, owner, stillBound, send)
    expect(send).toHaveBeenLastCalledWith({ ...request, fids: ['c'], xlh: ['3'] })
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('isolates an idle batch with zero successful receipts without replaying its writes', async () => {
    const wal = new PctNoticeWal(makeJournal())
    const request = { action: 'downloadTzsList' as const, isReplay: true, account: 'cpc', fids: ['a'], xlh: ['1'] }
    const accepted = { type: MessageType.NoticeActionResult, payload: { ok: true, data: {
      ok: true, message: '', replayAnalysis: 'pending'
    } } }
    const send = vi.fn<(action: unknown) => Promise<unknown>>().mockResolvedValueOnce(accepted).mockResolvedValue(confirmed)
    await wal.runAction(request, owner, stillBound, send)
    const next = { ...request, fids: ['a', 'b'], xlh: ['1', '2'] }
    await expect(wal.runAction(next, owner, stillBound, send, undefined, () => Promise.resolve(undefined)))
      .rejects.toThrow('未确认')
    await expect(wal.runAction(next, owner, stillBound, send, undefined, () => Promise.resolve([])))
      .resolves.toMatchObject({ payload: { ok: true, data: { pendingReplayIds: ['a'] } } })
    expect(send).toHaveBeenLastCalledWith({ ...request, fids: ['b'], xlh: ['2'] })
    expect(send).toHaveBeenCalledTimes(2)
  })
  it('keeps missing replay receipts fenced while advancing disjoint targets in the saved batch', async () => {
    const journal = makeJournal()
    const request = { action: 'downloadTzsList' as const, isReplay: true, account: 'cpc', fids: ['a', 'b'], xlh: ['01', '02'] }
    const accepted = { type: MessageType.NoticeActionResult, payload: { ok: true, data: { ok: true, message: '', replayAnalysis: 'pending' } } }
    const send = vi.fn<(action: unknown) => Promise<unknown>>().mockResolvedValueOnce(accepted).mockResolvedValue(confirmed)
    await new PctNoticeWal(journal).runAction(request, owner, stillBound, send)
    const next = { ...request, fids: ['a', 'b', 'c'], xlh: ['01', '02', '03'] }
    const verify = vi.fn(() => Promise.resolve(['a']))
    await expect(new PctNoticeWal(journal).runAction(next, owner, stillBound, send, undefined, verify))
      .resolves.toMatchObject({ payload: { data: { pendingReplayCount: 1, skippedReplayCount: 1 } } })
    expect(send).toHaveBeenLastCalledWith({ ...request, fids: ['c'], xlh: ['03'] })
    await expect(journal({ op: 'get' })).resolves.toMatchObject({ payload: { state: 'pending',
      progress: { heldReplay: { '["downloadTzsList","cpc"]': ['b'] } } } })
    const importAction = { action: 'importNotice' as const, oaIds: ['import-one'] }
    await expect(new PctNoticeWal(journal).runAction(importAction, { ...owner, importRound: 1 },
      stillBound, send, undefined, () => Promise.resolve([]))).rejects.toThrow('待核验')
    await expect(new PctNoticeWal(journal).runAction(next, { ...owner, runId: 'other' },
      stillBound, send, undefined, () => Promise.resolve([]))).rejects.toThrow('待核验')
    expect(send).toHaveBeenCalledTimes(2)
    await expect(new PctNoticeWal(journal).runAction(next, owner, stillBound, send, undefined, () => Promise.resolve(['b'])))
      .resolves.toMatchObject({ payload: { data: { ok: true } } })
    expect(send).toHaveBeenCalledTimes(2)
    await expect(journal({ op: 'get' })).resolves.toMatchObject({ payload: { state: 'completed',
      progress: { heldReplay: {} } } })
  })

  it('permits only the saved disjoint claim to import while a replay receipt is held', async () => {
    const writeJournal = makeJournal()
    const originScope = JSON.stringify(['pct-notice-batch', owner.origin, owner.operatorId, 'https://sme.test', 'sme-user'])
    const entries = ['BLOCKED', 'CLEAR'].map((app, index) => ({
      key: `s:${index}`, serial: String(index), systems: ['large'], fallbacks: [JSON.stringify([app, 'NOTICE', '2026-11-27'])]
    }))
    const journal: RecoveryTransport = request => request.slot === 'workflow-desk'
      ? Promise.resolve({ payload: [{ scope: originScope, payload: {
        id: owner.runId, partialReplayHolds: { large: [{ fid: 'b', serial: '999', applications: ['BLOCKED'] }], sme: [] },
        importEntries: entries, importClaims: entries.map((entry, index) => ({
          key: entry.key, oaId: ['blocked-id', 'clear-id'][index], mode: 'large', round: 1, action: 'importNotice'
        }))
      } }] })
      : writeJournal(request)
    const wal = new PctNoticeWal(journal)
    const replay = { action: 'downloadTzsList' as const, isReplay: true, account: 'cpc', fids: ['a', 'b'], xlh: ['1', '2'] }
    await wal.runAction(replay, owner, stillBound, () => Promise.resolve({
      type: MessageType.NoticeActionResult, payload: { ok: true, data: { ok: true, message: '', replayAnalysis: 'pending' } }
    }))
    const send = vi.fn(() => Promise.resolve(confirmed))
    const tag = { ...owner, importRound: 1 as const }
    const verify = (ids: readonly string[]) => Promise.resolve(ids.filter(id => id === 'a'))
    await expect(wal.runAction({ action: 'importNotice', oaIds: ['blocked-id', 'clear-id'] }, tag,
      stillBound, send, undefined, verify)).rejects.toThrow('待核验')
    expect(send).not.toHaveBeenCalled()
    await expect(wal.runAction({ action: 'importNotice', oaIds: ['clear-id'] }, tag,
      stillBound, send, undefined, verify)).resolves.toMatchObject({ payload: { ok: true } })
    expect(send).toHaveBeenCalledExactlyOnceWith({ action: 'importNotice', oaIds: ['clear-id'] })
    await expect(writeJournal({ op: 'get' })).resolves.toMatchObject({ payload: { state: 'pending',
      progress: { heldReplay: { '["downloadTzsList","cpc"]': ['b'] } } } })
  })

  it('allows a queue rejection to retry and reconciles accepted analysis without dispatching again', async () => {
    const wal = new PctNoticeWal(makeJournal())
    const request = { action: 'downloadTzsList' as const, isReplay: true, account: 'cpc', fids: ['a'], xlh: ['01'] }
    const busy = { type: MessageType.NoticeActionResult, payload: { ok: true, data: { ok: false, message: '忙', replayAnalysis: 'busy' } } }
    const accepted = { type: MessageType.NoticeActionResult, payload: { ok: true, data: { ok: true, message: '仍在处理', replayAnalysis: 'pending' } } }
    const send = vi.fn<() => Promise<unknown>>().mockResolvedValueOnce(busy).mockResolvedValueOnce(accepted)
    await expect(wal.runAction(request, owner, stillBound, send)).resolves.toEqual(busy)
    await expect(wal.runAction(request, owner, stillBound, send)).resolves.toEqual(accepted)
    await expect(wal.runAction(request, owner, stillBound, send, undefined, () => Promise.resolve(undefined))).rejects.toThrow('未确认')
    const verify = vi.fn(() => Promise.resolve(['a']))
    await expect(wal.runAction(request, owner, stillBound, send, undefined, verify)).resolves.toMatchObject({
      payload: { ok: true, data: { ok: true } }
    })
    expect(verify).toHaveBeenCalledExactlyOnceWith(['a'])
    expect(send).toHaveBeenCalledTimes(2)
  })

  it.each(['INVALID_RESPONSE', 'REQUEST_TIMEOUT'] as const)('checks an ambiguous delete (%s) by readback without resending it', async code => {
    const wal = new PctNoticeWal(makeJournal())
    const action = { action: 'deleteDownloadOa' as const, fids: ['a'] }
    const send = vi.fn(() => Promise.resolve({ type: MessageType.NoticeActionResult,
      payload: { ok: false, error: { code, message: '回执不明确' } } }))
    const verify = vi.fn(() => Promise.resolve(true))
    await expect(wal.runAction(action, owner, stillBound, send, verify)).resolves.toMatchObject({
      payload: { ok: true, data: { ok: true } }
    })
    await wal.runAction(action, owner, stillBound, send, verify)
    expect(send).toHaveBeenCalledOnce()
    expect(verify).toHaveBeenCalledExactlyOnceWith(['a'])
  })

  it('reconciles only the same batch’s previously ambiguous deletes before the next write', async () => {
    const journal = makeJournal()
    const send = vi.fn(() => Promise.resolve(confirmed))
    const failed = { type: MessageType.NoticeActionResult, payload: { ok: true, data: { ok: false, message: '删除失败。' } } }
    await new PctNoticeWal(journal).runAction({ action: 'deleteDownloadOa', fids: ['a'] }, owner, stillBound, () => Promise.resolve(failed))
    const next = { action: 'importNotice' as const, oaIds: ['b'] }
    const verify = vi.fn(() => Promise.resolve(true))
    await expect(new PctNoticeWal(journal).runAction(next, { ...owner, runId: 'other', importRound: 1 }, stillBound, send, verify))
      .rejects.toThrow('未确认')
    expect(verify).not.toHaveBeenCalled()
    await expect(new PctNoticeWal(journal).runAction(next, { ...owner, importRound: 1 }, stillBound, send, () => Promise.resolve(false)))
      .rejects.toThrow('未确认')
    expect(send).not.toHaveBeenCalled()
    await new PctNoticeWal(journal).runAction(next, { ...owner, importRound: 1 }, stillBound, send, verify)
    expect(verify).toHaveBeenCalledExactlyOnceWith(['a'])
    expect(send).toHaveBeenCalledExactlyOnceWith(next)
  })

  it('requires a full readback in the original system and checks all selected accounts', async () => {
    const journal = () => Promise.resolve({ payload: [{
      scope: JSON.stringify(['pct-notice-batch', owner.origin, owner.operatorId, 'https://sme.test', 'sme-user']),
      payload: { id: owner.runId, accounts: [{ largeId: '44287' }, { largeId: '44542' }],
        download: { casename: '', appno: '', startTime: '2026-11-03', endTime: '', status: 'unprocess' } }
    }] })
    const page = (rows: Array<{ fid: string }>, total = rows.length, confirmedDownloadPage = true) => Promise.resolve({
      type: MessageType.SearchNoticeResult, payload: { ok: true, data: { tab: 'download', rows, total, pageIndex: 1, pageSize: 200, confirmedDownloadPage } }
    })
    const search = vi.fn<(request: NoticeSearchRequest) => Promise<unknown>>(() => page([{ fid: 'other' }]))
    await expect(verifyPctNoticeDeletion(owner, 'large', ['target'], stillBound, search, journal)).resolves.toBe(true)
    expect(search).toHaveBeenCalledTimes(2)
    expect(search.mock.calls[0][0]).toMatchObject({ query: { status: '' } })
    search.mockResolvedValueOnce(await page([{ fid: 'target' }]))
    await expect(verifyPctNoticeDeletion(owner, 'large', ['target'], stillBound, search, journal)).resolves.toBe(false)
    search.mockResolvedValueOnce(await page([], 1))
    await expect(verifyPctNoticeDeletion(owner, 'large', ['target'], stillBound, search, journal)).resolves.toBe(false)
    search.mockResolvedValueOnce(await page([], 0, false))
    await expect(verifyPctNoticeDeletion(owner, 'large', ['target'], stillBound, search, journal)).resolves.toBe(false)
  })

  it('resumes from receipts even if targets are regrouped and keeps replay numbers paired', async () => {
    const journal = makeJournal()
    const send = vi.fn(() => Promise.resolve(confirmed))
    await new PctNoticeWal(journal).runAction({
      action: 'downloadTzsList', isReplay: true, account: 'cpc', fids: ['a', 'b'], xlh: ['01', '02']
    }, owner, stillBound, send)
    await new PctNoticeWal(journal).runAction({
      action: 'downloadTzsList', isReplay: true, account: 'cpc', fids: ['c', 'b'], xlh: ['03', '02']
    }, owner, stillBound, send)
    expect(send).toHaveBeenLastCalledWith({
      action: 'downloadTzsList', isReplay: true, account: 'cpc', fids: ['c'], xlh: ['03']
    })
    await new PctNoticeWal(journal).runAction({
      action: 'downloadTzsList', isReplay: true, account: 'cpc', fids: ['a', 'c', 'b'], xlh: ['01', '03', '02']
    }, owner, stillBound, send)
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('skips an already imported target across rounds and fences an unknown write across runs', async () => {
    const journal = makeJournal()
    const send = vi.fn(() => Promise.resolve(confirmed))
    const action = { action: 'importNotice', oaIds: ['a'] } as const
    await new PctNoticeWal(journal).runAction({ ...action, oaIds: ['a'] }, { ...owner, importRound: 1 }, stillBound, send)
    await new PctNoticeWal(journal).runAction(
      { action: 'importCloseCase', oaIds: ['a'] }, { ...owner, importRound: 2 }, stillBound, send
    )
    expect(send).toHaveBeenCalledOnce()
    send.mockRejectedValueOnce(new Error('response lost'))
    await expect(new PctNoticeWal(journal).runAction(
      { ...action, oaIds: ['b'] }, { ...owner, importRound: 2 }, stillBound, send
    )).rejects.toThrow('response lost')
    await expect(new PctNoticeWal(journal).runAction(
      { ...action, oaIds: ['b'] }, { ...owner, runId: 'different-batch', importRound: 1 }, stillBound, send
    )).rejects.toThrow('未确认')
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('does not dispatch after an account change and can retry an unsent intent', async () => {
    const wal = new PctNoticeWal(makeJournal())
    const send = vi.fn(() => Promise.resolve(confirmed))
    const action = { action: 'deleteDownloadOa' as const, fids: ['a'] }
    await expect(wal.runAction(action, owner, () => Promise.resolve(false), send)).rejects.toThrow('没有发送')
    expect(send).not.toHaveBeenCalled()
    await wal.runAction(action, owner, stillBound, send)
    expect(send).toHaveBeenCalledOnce()
  })
})

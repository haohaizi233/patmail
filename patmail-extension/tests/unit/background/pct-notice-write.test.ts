import { describe, expect, it, vi } from 'vitest'
import { PctNoticeWal, verifyPctNoticeDeletion } from '../../../src/background/pct-notice-write'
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
  it('allows a queue rejection to retry and reconciles accepted analysis without dispatching again', async () => {
    const wal = new PctNoticeWal(makeJournal())
    const request = { action: 'downloadTzsList' as const, isReplay: true, account: 'cpc', fids: ['a'], xlh: ['01'] }
    const busy = { type: MessageType.NoticeActionResult, payload: { ok: true, data: { ok: false, message: '忙', replayAnalysis: 'busy' } } }
    const accepted = { type: MessageType.NoticeActionResult, payload: { ok: true, data: { ok: true, message: '仍在处理', replayAnalysis: 'pending' } } }
    const send = vi.fn<() => Promise<unknown>>().mockResolvedValueOnce(busy).mockResolvedValueOnce(accepted)
    await expect(wal.runAction(request, owner, stillBound, send)).resolves.toEqual(busy)
    await expect(wal.runAction(request, owner, stillBound, send)).resolves.toEqual(accepted)
    await expect(wal.runAction(request, owner, stillBound, send, undefined, () => Promise.resolve(false))).rejects.toThrow('未确认')
    const verify = vi.fn(() => Promise.resolve(true))
    await expect(wal.runAction(request, owner, stillBound, send, undefined, verify)).resolves.toMatchObject({
      payload: { ok: true, data: { ok: true } }
    })
    expect(verify).toHaveBeenCalledExactlyOnceWith(['a'])
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('confirms an ambiguous delete by readback and does not resend it', async () => {
    const wal = new PctNoticeWal(makeJournal())
    const action = { action: 'deleteDownloadOa' as const, fids: ['a'] }
    const send = vi.fn(() => Promise.resolve({ type: MessageType.NoticeActionResult,
      payload: { ok: false, error: { code: 'INVALID_RESPONSE', message: '回执不明确' } } }))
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
    const search = vi.fn(() => page([{ fid: 'other' }]))
    await expect(verifyPctNoticeDeletion(owner, 'large', ['target'], stillBound, search, journal)).resolves.toBe(true)
    expect(search).toHaveBeenCalledTimes(2)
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

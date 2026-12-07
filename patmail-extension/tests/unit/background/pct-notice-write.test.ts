import { describe, expect, it, vi } from 'vitest'
import type { NoticeActionRequest, NoticeSearchRequest } from '../../../src/api/notice-types'
import { normalizeNoticeSearchResponse } from '../../../src/api/notice-normalizer'
import { PctNoticeWal, readPctPendingDownloadIds, readPctReplayListSuccesses, readPctReplayReceipts, verifyPctNoticeDeletion } from '../../../src/background/pct-notice-write'
import type { RecoveryReply, RecoveryTransport } from '../../../src/recovery/client'
import { MessageType } from '../../../src/shared/message'
import type { PctDeletionReadbackProgress } from '../../../src/shared/pct-notice-run'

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
  it('recovers a missing detail receipt only from an exact successful row in the saved replay list', async () => {
    const scope = JSON.stringify(['pct-notice-batch', owner.origin, owner.operatorId, 'https://sme.test', 'sme-user'])
    const journal: RecoveryTransport = () => Promise.resolve({ payload: [{ scope, payload: {
      id: owner.runId, accounts: [{ largeId: 'cpc' }],
      replay: { applyType: '2', applyNo: '', caseName: '', noticeName: '', xlh: '', startTime: '2026-11-01', endTime: '' }
    } }] })
    const held = ['one', 'two', 'three'].map(fid => ({ fid, serial: `serial-${fid}`, applications: ['TEST'] }))
    const search = vi.fn(async (_request: NoticeSearchRequest) => ({
      type: MessageType.SearchNoticeResult, payload: { ok: true, data: { tab: 'replay', pageIndex: 1, total: 3, rows: [
        { fid: 'one', fawenxlh: 'serial-one', status: 'finish' },
        { fid: 'two', fawenxlh: 'wrong-serial', status: 'finish' },
        { fid: 'three', fawenxlh: 'serial-three', status: 'fail' }
      ] } }
    }))
    await expect(readPctReplayListSuccesses(owner, 'large', 'cpc', held, stillBound, search, journal))
      .resolves.toEqual(['one'])
    expect(search).toHaveBeenCalledOnce()
    expect(search.mock.calls[0]?.[0]).toMatchObject({ tab: 'replay', query: { account: 'cpc', startTime: '2026-11-01' } })
  })

  it('uses current replay identities to reconcile older holds that lacked saved identities', async () => {
    const journal = makeJournal()
    const action = { action: 'downloadTzsList' as const, isReplay: true, account: 'cpc', fids: ['held'], xlh: ['S'] }
    const send = vi.fn(async () => ({
      type: MessageType.NoticeActionResult, payload: { ok: true, data: { ok: true, replayQueueIdle: true, statusRows: [] } }
    }))
    await new PctNoticeWal(journal).runAction(action, owner, stillBound, send)
    const identity = { fid: 'held', serial: 'S', applications: ['TEST'] }
    const list = vi.fn(async () => ['held'])
    await expect(new PctNoticeWal(journal).runAction(action, { ...owner, replayIdentities: [identity] },
      stillBound, send, undefined, async () => [], undefined, undefined, list))
      .resolves.toMatchObject({ payload: { data: { historicalReplayCount: 1 } } })
    expect(list).toHaveBeenCalledExactlyOnceWith('cpc', [identity])
    expect(send).toHaveBeenCalledOnce()
  })

  it('caps freshly verified failure retries at five across restarts and fences missing receipts', async () => {
    const journal = makeJournal()
    const request = { action: 'downloadTzsList' as const, isReplay: true, account: 'cpc',
      fids: ['failed', 'missing', 'done'], xlh: ['1', '2', '3'] }
    const idle = { type: MessageType.NoticeActionResult, payload: { ok: true, data: {
      ok: true, replayQueueIdle: true, statusRows: [{ fid: 'failed', status: 'fail' }, { fid: 'done', status: 'finish' }]
    } } }
    const absent = () => Promise.resolve({ successes: [], failures: [], queueSettled: true })
    const failure = () => Promise.resolve({ successes: [], failures: ['failed'], queueSettled: true })
    const baseline = () => Promise.resolve([])
    const send = vi.fn(() => Promise.resolve(idle))
    await new PctNoticeWal(journal).runAction(request, owner, stillBound, send, undefined, undefined, baseline)
    const retry = { ...owner, retryFailedReplay: true as const }
    await new PctNoticeWal(journal).runAction(request, retry, stillBound, send, undefined, absent, baseline)
    expect(send).toHaveBeenCalledOnce()
    const close = vi.fn(async () => {})
    const isolatedSend = vi.fn((_request: NoticeActionRequest) => Promise.resolve(idle))
    const isolated = vi.fn(async () => ({
      sameAccount: stillBound, verify: failure, baseline, send: isolatedSend, close
    }))
    const single = { ...request, fids: ['failed'], xlh: ['1'] }
    const noFreshFailure = async () => ({ ...(await isolated()), verify: absent })
    await new PctNoticeWal(journal).runAction(single, retry, stillBound, send, undefined, failure, baseline,
      undefined, undefined, noFreshFailure)
    expect(isolatedSend).not.toHaveBeenCalled()
    expect(close).toHaveBeenCalledOnce()
    isolated.mockClear()
    close.mockClear()
    await new PctNoticeWal(journal).runAction(single, retry, stillBound, send, undefined, failure, baseline,
      undefined, undefined, isolated)
    expect(send).toHaveBeenCalledOnce()
    expect(isolatedSend).toHaveBeenCalledExactlyOnceWith(single)
    expect(close).toHaveBeenCalledOnce()
    for (let index = 0; index < 5; index++) {
      await new PctNoticeWal(journal).runAction(single, retry, stillBound, send, undefined, failure, baseline,
        undefined, undefined, isolated)
    }
    expect(isolated).toHaveBeenCalledTimes(5)
    expect(isolatedSend).toHaveBeenCalledTimes(5)
    expect(isolatedSend.mock.calls.every(([action]) => action.action === 'downloadTzsList' && action.fids?.length === 1)).toBe(true)
    await expect(journal({ op: 'get' })).resolves.toMatchObject({ payload: { progress: {
      heldReplay: { '["downloadTzsList","cpc"]': ['failed', 'missing'] }
    } } })
  })

  it('checks missing receipts together in a fresh context and resubmits only newly proven failures', async () => {
    const wal = new PctNoticeWal(makeJournal())
    const action = { action: 'downloadTzsList' as const, isReplay: true, account: 'cpc',
      fids: ['late', 'failed', 'unknown'], xlh: ['L', 'F', 'U'] }
    const send = vi.fn(async () => ({
      type: MessageType.NoticeActionResult, payload: { ok: true, data: { ok: true, replayQueueIdle: true, statusRows: [] } }
    }))
    await expect(wal.runAction(action, owner, stillBound, send)).resolves.toMatchObject({
      payload: { data: { retryableReplayIds: ['late', 'failed', 'unknown'] } }
    })
    const sendInContext = vi.fn(async (_request: NoticeActionRequest) => ({
      type: MessageType.NoticeActionResult, payload: { ok: true, data: {
        ok: true, replayQueueIdle: true, statusRows: [{ fid: 'failed', status: 'finish' }]
      } }
    }))
    const verify = vi.fn(async (_ids: readonly string[]) => ({
      successes: ['late'], failures: ['failed'], queueSettled: true
    }))
    const close = vi.fn(async () => {})
    const open = vi.fn(async () => ({ sameAccount: stillBound, verify,
      baseline: async () => [], send: sendInContext, close }))
    await expect(wal.runAction(action, { ...owner, retryFailedReplay: true }, stillBound, send,
      undefined, undefined, undefined, undefined, undefined, open)).resolves.toMatchObject({
      payload: { data: { pendingReplayIds: ['unknown'], retryableReplayIds: ['unknown'] } }
    })
    expect(open).toHaveBeenCalledOnce()
    expect(verify).toHaveBeenCalledExactlyOnceWith(action.fids)
    expect(sendInContext).toHaveBeenCalledExactlyOnceWith({ ...action, fids: ['failed'], xlh: ['F'] })
    expect(send).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
  })

  it('respects a configured retry limit of zero without opening a new EASY context', async () => {
    const wal = new PctNoticeWal(makeJournal())
    const action = { action: 'downloadTzsList' as const, isReplay: true, account: 'cpc', fids: ['failed'], xlh: ['1'] }
    const send = vi.fn(async () => ({ type: MessageType.NoticeActionResult, payload: { ok: true, data: {
      ok: true, replayQueueIdle: true, statusRows: [{ fid: 'failed', status: 'fail' }]
    } } }))
    await wal.runAction(action, owner, stillBound, send)
    const open = vi.fn(async () => { throw new Error('Unexpected context') })
    const disabled = { ...owner, retryFailedReplay: true as const, replayRetryLimit: 0 }
    await expect(wal.runAction(action, disabled, stillBound, send, undefined, undefined, undefined,
      undefined, undefined, open)).resolves.toMatchObject({ payload: { data: { retryableReplayIds: [] } } })
    expect(open).not.toHaveBeenCalled()
    expect(send).toHaveBeenCalledOnce()
  })

  it('continues restarted cleanup while replay holds only fence related or unidentified deletions', async () => {
    const journal = makeJournal()
    const wal = new PctNoticeWal(journal)
    const hold = { fid: 'held', serial: 'H', applications: ['PCT/CN2026/1'] }
    const replay = { action: 'downloadTzsList' as const, isReplay: true, account: 'cpc', fids: ['held'], xlh: ['H'] }
    const queued = { ...confirmed, payload: { ...confirmed.payload, data: { ...confirmed.payload.data, replayAnalysis: 'pending' } } }
    await wal.runAction(replay, { ...owner, replayIdentities: [hold] }, stillBound, () => Promise.resolve(queued))
    await wal.runAction(replay, owner, stillBound, () => Promise.resolve(confirmed), undefined, () => Promise.resolve([]))
    const action = { action: 'deleteDownloadOa' as const, fids: ['held', 'same-app', 'unknown', 'clear'] }
    const send = vi.fn(() => Promise.resolve(confirmed))
    const tag = { ...owner, deleteIdentities: [hold,
      { fid: 'same-app', serial: 'A', applications: ['PCT/CN2026/1'] },
      { fid: 'clear', serial: 'C', applications: ['PCT/CN2026/2'] }
    ] }
    await expect(wal.runAction(action, tag, stillBound, send))
      .resolves.toMatchObject({ payload: { data: { ok: true, skippedDeleteCount: 3 } } })
    expect(send).toHaveBeenCalledExactlyOnceWith({ ...action, fids: ['clear'] })
    await expect(wal.runAction({ ...action, fids: ['held'] }, tag, stillBound, send))
      .resolves.toMatchObject({ payload: { data: { ok: true, skippedDeleteCount: 1 } } })
    expect(send).toHaveBeenCalledOnce()
    await expect(journal({ op: 'get' })).resolves.toMatchObject({ payload: { progress: { heldReplay: { '["downloadTzsList","cpc"]': ['held'] } } } })
  })

  it('recovers exact replay proofs before deletion and leaves unresolved targets fenced', async () => {
    const journal = makeJournal()
    const wal = new PctNoticeWal(journal)
    const identities = ['detail', 'list', 'unknown'].map(fid => ({
      fid, serial: `S-${fid}`, applications: [`PCT/CN/TEST-${fid}`]
    }))
    const replay = { action: 'downloadTzsList' as const, isReplay: true, account: 'cpc',
      fids: identities.map(row => row.fid), xlh: identities.map(row => row.serial) }
    await wal.runAction(replay, { ...owner, replayIdentities: identities }, stillBound, async () => ({
      type: MessageType.NoticeActionResult, payload: { ok: true, data: { ok: true, replayQueueIdle: true, statusRows: [] } }
    }))
    const action = { action: 'deleteDownloadOa' as const, fids: replay.fids }
    const send = vi.fn(async (_request: NoticeActionRequest) => confirmed)
    const receipts = vi.fn(async (_ids: readonly string[]) => ['detail'])
    const list = vi.fn(async (_account: string, _ids: Readonly<typeof identities>) => ['list', 'unrelated'])
    await expect(wal.runAction(action, { ...owner, deleteIdentities: identities }, stillBound, send,
      undefined, undefined, receipts, undefined, list)).resolves.toMatchObject({ payload: { data: { skippedDeleteCount: 1 } } })
    expect(receipts).toHaveBeenCalledExactlyOnceWith(replay.fids)
    expect(list).toHaveBeenCalledExactlyOnceWith('cpc', identities.slice(1))
    expect(send).toHaveBeenCalledExactlyOnceWith({ ...action, fids: ['detail', 'list'] })
    await expect(journal({ op: 'get' })).resolves.toMatchObject({ payload: { progress: {
      heldReplay: { '["downloadTzsList","cpc"]': ['unknown'] },
      confirmed: { deleteDownloadOa: ['detail', 'list'] }
    } } })
  })

  it('deletes exact downloaded-but-unanalyzed rows only after current pending-list proof and keeps analysis unresolved', async () => {
    const journal = makeJournal()
    const wal = new PctNoticeWal(journal)
    const [ready, unknown, unproven] = ['downloaded', 'unknown', 'not-in-list'].map(fid => ({
      fid, serial: `S-${fid}`, applications: [`PCT/CN/TEST-${fid}`]
    }))
    const identities = [ready, unknown, unproven]
    const replay = { action: 'downloadTzsList' as const, isReplay: true, account: 'cpc',
      fids: identities.map(row => row.fid), xlh: identities.map(row => row.serial) }
    await wal.runAction(replay, { ...owner, replayIdentities: identities }, stillBound, async () => ({
      type: MessageType.NoticeActionResult, payload: { ok: true, data: { ok: true, replayQueueIdle: true, statusRows: [] } }
    }))
    const deletion = { action: 'deleteDownloadOa' as const, fids: replay.fids }
    const tag = { ...owner, deleteIdentities: identities, deleteAccounts: ['cpc'] }
    const send = vi.fn(async (_request: NoticeActionRequest) => confirmed)
    const verifyList = vi.fn(async (_account: string, pending: readonly typeof ready[]) =>
      pending.filter(identity => identity.fid === ready.fid).map(identity => identity.fid))
    const receipt = (queueSettled: boolean) => async () => ({
      successes: [], queueSettled, downloadedWithoutAnalysis: [ready.fid, unproven.fid]
    })
    await wal.runAction(deletion, tag, stillBound, send, undefined, receipt(false),
      undefined, undefined, undefined, undefined, verifyList)
    expect(send).not.toHaveBeenCalled()
    await expect(wal.runAction(deletion, tag, stillBound, send, undefined, receipt(true),
      undefined, undefined, undefined, undefined, verifyList))
      .resolves.toMatchObject({ payload: { data: { skippedDeleteCount: 2 } } })
    expect(send).toHaveBeenCalledExactlyOnceWith({ ...deletion, fids: [ready.fid] })
    await expect(journal({ op: 'get' })).resolves.toMatchObject({ payload: { progress: {
      heldReplay: { '["downloadTzsList","cpc"]': replay.fids },
      confirmed: { deleteDownloadOa: [ready.fid] },
      replayCleanupConfirmed: [ready.fid]
    } } })
    const sendReplay = vi.fn(async (_request: NoticeActionRequest) => ({
      type: MessageType.NoticeActionResult, payload: { ok: true, data: {
        ok: true, replayQueueIdle: true, statusRows: [{ fid: ready.fid, status: 'finish' }]
      } }
    }))
    await wal.runAction(replay, { ...owner, retryFailedReplay: true }, stillBound, send, undefined,
      undefined, undefined, undefined, undefined, async () => ({ sameAccount: stillBound,
        verify: async () => ({ successes: [], queueSettled: true, unreportedIds: [ready.fid, unproven.fid] }),
        baseline: async () => [], send: sendReplay, close: async () => {} }))
    expect(sendReplay).toHaveBeenCalledExactlyOnceWith({ ...replay, fids: [ready.fid], xlh: [ready.serial] })
    await expect(journal({ op: 'get' })).resolves.toMatchObject({ payload: { progress: {
      heldReplay: { '["downloadTzsList","cpc"]': [unknown.fid, unproven.fid] }, replayCleanupConfirmed: []
    } } })
  })

  it('uses only original-site download-only receipts from an idle queue as cleanup evidence', async () => {
    const read = vi.fn(async (_request: NoticeActionRequest) => ({
      type: MessageType.NoticeActionResult, payload: { ok: true, data: {
        ok: true, replayAnalysis: 'idle', statusRows: [
          { fid: 'downloaded', status: null, remark: '通知书下载成功' },
          { fid: 'busy', status: 'running', remark: '通知书下载成功' },
          { fid: 'empty', status: null, remark: '' },
          { fid: 'duplicate', status: null, remark: '通知书下载成功' },
          { fid: 'duplicate', status: 'running', remark: '通知书下载成功' }
        ]
      } }
    }))
    await expect(readPctReplayReceipts(['downloaded', 'busy', 'empty', 'duplicate', 'absent'], stillBound, read))
      .resolves.toEqual({ successes: [], failures: [], queueSettled: true,
        downloadedWithoutAnalysis: ['downloaded'], unreportedIds: ['absent'] })
  })

  it('requires the exact pending row in a confirmed page from the saved CPC account', async () => {
    const scope = JSON.stringify(['pct-notice-batch', owner.origin, owner.operatorId, 'https://sme.test', 'sme-user'])
    const journal: RecoveryTransport = () => Promise.resolve({ payload: [{ scope, payload: {
      id: owner.runId, accounts: [{ largeId: 'cpc' }],
      download: { casename: '', appno: '', startTime: '', endTime: '', status: '' }
    } }] })
    const identities = ['exact', 'wrong-serial'].map(fid => ({ fid, serial: fid, applications: ['PCT/CN/123'] }))
    const search = vi.fn(async (_request: NoticeSearchRequest) => ({
      type: MessageType.SearchNoticeResult, payload: { ok: true, data: { tab: 'download', pageIndex: 1, total: 2,
        confirmedDownloadPage: true, rows: [
          { fid: 'exact', fawenxlh: 'exact', ShenQingH: 'PCT/CN/123' },
          { fid: 'wrong-serial', fawenxlh: 'different', ShenQingH: 'PCT/CN/123' }
        ]
      } }
    }))
    await expect(readPctPendingDownloadIds(owner, 'large', 'cpc', identities, stillBound, search, journal)).resolves.toEqual(['exact'])
    expect(search).toHaveBeenCalledOnce()
    expect(search.mock.calls[0][0]).toMatchObject({ tab: 'download', query: { account: 'cpc', status: 'unprocess' } })
  })
  it('isolates an unknown rematch and only clears it on exact case-link readback', async () => {
    const journals = new Map<string, RecoveryTransport>()
    const scope = JSON.stringify(['pct-notice-batch', owner.origin, owner.operatorId, 'https://sme.test', 'sme-user'])
    const recovery: RecoveryTransport = req => {
      if (req.op === 'heads') return Promise.resolve({ payload: [{ scope, payload: {
        id: owner.runId, rematchTargets: { large: ['one', 'two'], sme: [] }
      } }] })
      const key = req.scope ?? ''
      if (!journals.has(key)) journals.set(key, makeJournal())
      return journals.get(key)!(req)
    }
    const action = (id: string) => ({ action: 'reMatchNotice' as const, oaIds: [id] })
    const wal = new PctNoticeWal(recovery)
    const send = vi.fn(() => Promise.resolve(confirmed))
    await expect(wal.runAction(action('foreign'), owner, stillBound, send)).rejects.toThrow('重新匹配复核')
    await expect(wal.runAction(action('one'), owner, stillBound, () => Promise.reject(new Error('lost')))).rejects.toThrow('lost')
    await expect(wal.runAction(action('two'), owner, stillBound, send)).resolves.toMatchObject({ payload: { ok: true } })
    const read = (oa_id: string) => () => Promise.resolve({ ...confirmed, payload: { ...confirmed.payload,
      data: { ...confirmed.payload.data, detail: { oa_id, case_id: owner.operatorId, case_volume: 'P-1' } }
    } })
    await expect(wal.runAction(action('one'), owner, stillBound, send, undefined, undefined, undefined, read('another'))).rejects.toThrow('未确认')
    await expect(wal.runAction(action('one'), owner, stillBound, send, undefined, undefined, undefined, read('one'))).resolves.toMatchObject({ payload: { ok: true } })
    expect(send).toHaveBeenCalledOnce()
  })
  it('reconciles a lost import receipt from saved confirmations without sending an import', async () => {
    const writeJournal = makeJournal()
    const scope = JSON.stringify(['pct-notice-batch', owner.origin, owner.operatorId, 'https://sme.test', 'sme-user'])
    const journal: RecoveryTransport = req => req.slot === 'workflow-desk'
      ? Promise.resolve({ payload: [{ scope, payload: { id: owner.runId, importClaims: [{
        mode: 'large', action: 'importNotice', round: 1, oaId: 'a', confirmed: true, confirmedFromReadback: true
      }] } }] })
      : writeJournal(req)
    const request = { action: 'importNotice' as const, oaIds: ['a'] }
    const tag = { ...owner, importRound: 1 as const }
    const send = vi.fn(() => Promise.resolve(confirmed))
    const wal = new PctNoticeWal(journal)
    await expect(wal.runAction(request, tag, stillBound, () => Promise.reject(new Error('lost receipt')))).rejects.toThrow('lost receipt')
    await expect(wal.runAction(request, { ...tag, reconcileImportOnly: true }, stillBound, send))
      .resolves.toMatchObject({ payload: { ok: true } })
    await expect(wal.runAction({ ...request, oaIds: ['b'] }, { ...tag, reconcileImportOnly: true }, stillBound, send))
      .rejects.toThrow('待核验')
    expect(send).not.toHaveBeenCalled()
  })
  it('isolates only unconfirmed targets in an accepted batch while the queue is still busy', async () => {
    const journal = makeJournal()
    const wal = new PctNoticeWal(journal)
    const request = { action: 'downloadTzsList' as const, isReplay: true, account: 'cpc', fids: ['old', 'new', 'missing'], xlh: ['1', '2', '3'] }
    const savedIdentity = { fid: 'missing', serial: '3', applications: ['PCT/CN2026/1'] }
    const tag = { ...owner, replayIdentities: [savedIdentity] }
    const send = vi.fn((_request: NoticeActionRequest) => Promise.resolve({
      type: MessageType.NoticeActionResult, payload: { ok: true, data: { ok: true, message: '', replayAnalysis: 'pending' } }
    }))
    await wal.runAction(request, tag, stillBound, send, undefined, undefined, () => Promise.resolve(['old']))
    expect(send).toHaveBeenCalledExactlyOnceWith({ ...request, fids: ['new', 'missing'], xlh: ['2', '3'] })
    await expect(journal({ op: 'get' })).resolves.toMatchObject({ payload: { progress: {
      pending: { ids: ['new', 'missing'] }, historicalReplay: { '["downloadTzsList","cpc"]': ['old'] }
    } } })
    await expect(wal.runAction(request, owner, stillBound, send, undefined,
      () => Promise.resolve({ successes: ['old', 'new'], failures: ['missing'] })))
      .resolves.toMatchObject({ payload: { data: { historicalReplayCount: 1, pendingReplayIds: ['missing'] } } })
    await expect(journal({ op: 'get' })).resolves.toMatchObject({ payload: { state: 'pending', progress: {
      pending: null, confirmed: { '["downloadTzsList","cpc"]': ['new'] }, failedReplay: {}
    } } })
    await expect(new PctNoticeWal(journal).runAction(request, owner, stillBound, send, undefined, () => Promise.resolve(['old'])))
      .resolves.toMatchObject({ payload: { data: { historicalReplayCount: 1, pendingReplayIds: ['missing'], pendingReplayIdentities: [savedIdentity] } } })
    await expect(journal({ op: 'get' })).resolves.toMatchObject({ payload: { progress: {
      confirmed: { '["downloadTzsList","cpc"]': ['new'] }, historicalReplay: { '["downloadTzsList","cpc"]': ['old'] }
    } } })
    expect(send).toHaveBeenCalledOnce()
  })

  it('records a fully historical batch without submitting or polling the queue', async () => {
    const journal = makeJournal()
    const request = { action: 'downloadTzsList' as const, isReplay: true, account: 'cpc',
      fids: ['first', 'second'], xlh: ['01', '02'] }
    const send = vi.fn(async () => confirmed)
    const baseline = vi.fn(async () => ['first', 'second', 'unrequested'])
    const verify = vi.fn(async () => { throw new Error('Unexpected queue read') })
    await expect(new PctNoticeWal(journal).runAction(request, owner, stillBound, send, undefined, verify, baseline))
      .resolves.toMatchObject({ payload: { data: { ok: true, historicalReplayCount: 2 } } })
    await expect(new PctNoticeWal(journal).runAction(request, owner, stillBound, send, undefined, verify, baseline))
      .resolves.toMatchObject({ payload: { data: { ok: true, historicalReplayCount: 2 } } })
    expect(baseline).toHaveBeenCalledExactlyOnceWith(['first', 'second'])
    expect(send).not.toHaveBeenCalled()
    expect(verify).not.toHaveBeenCalled()
    await expect(journal({ op: 'get' })).resolves.toMatchObject({ payload: { state: 'completed', progress: {
      pending: null, historicalReplay: { '["downloadTzsList","cpc"]': ['first', 'second'] }
    } } })
  })
  it('checks a large held set in one logical call without treating failure or missing rows as success', async () => {
    const ids = Array.from({ length: 101 }, (_, index) => String(index))
    const read = vi.fn((request: NoticeActionRequest) => Promise.resolve({
      type: MessageType.NoticeActionResult, payload: { ok: true, data: {
        ok: true, replayAnalysis: 'idle', statusRows: (request.action === 'checkReplayAnalysis' ? request.fids ?? [] : []).filter(fid => fid !== '100')
          .map(fid => ({ fid, status: fid === '49' ? 'fail' : 'finish' }))
      } }
    }))
    await expect(readPctReplayReceipts(ids, stillBound, read)).resolves.toEqual({
      successes: ids.filter(id => id !== '49' && id !== '100'), failures: ['49'], queueSettled: true
    })
    expect(read.mock.calls.map(([request]) => request.action === 'checkReplayAnalysis' && request.fids?.length)).toEqual([101])
  })

  it('keeps waiting for a large accepted batch when EASY reports idle before its rows are published', async () => {
    const ids = Array.from({ length: 51 }, (_, index) => String(index))
    const reply = (finished: string[]) => ({
      type: MessageType.NoticeActionResult, payload: { ok: true, data: {
        ok: true, replayAnalysis: 'idle', statusRows: finished.map(fid => ({ fid, status: 'finish' }))
      } }
    })
    const read = vi.fn(async () => reply(ids)).mockResolvedValueOnce(reply([])).mockResolvedValueOnce(reply(ids.slice(0, 20)))
    const pause = vi.fn(async () => {})
    await expect(readPctReplayReceipts(ids, stillBound, read, pause, true)).resolves.toEqual(ids)
    expect(read).toHaveBeenCalledTimes(3)
    expect(pause.mock.calls).toEqual([[2_000], [6_000]])
  })

  it('reconciles a large accepted submission with incomplete idle receipts without resending', async () => {
    const journal = makeJournal()
    const fids = Array.from({ length: 51 }, (_, index) => String(index))
    const request = { action: 'downloadTzsList' as const, isReplay: true, account: 'cpc', fids, xlh: fids }
    const baseline = async () => []
    const send = vi.fn(async () => ({
      type: MessageType.NoticeActionResult, payload: { ok: true, data: {
        ok: true, replayQueueIdle: true, statusRows: [{ fid: '0', status: 'finish' }]
      } }
    }))
    await expect(new PctNoticeWal(journal).runAction(request, owner, stillBound, send, undefined, undefined, baseline))
      .resolves.toMatchObject({ payload: { data: { replayAnalysis: 'pending' } } })
    const verify = vi.fn(async () => fids)
    await expect(new PctNoticeWal(journal).runAction(request, owner, stillBound, send, undefined, verify, baseline))
      .resolves.toMatchObject({ payload: { data: { ok: true } } })
    expect(verify).toHaveBeenCalledExactlyOnceWith(fids, true)
    expect(send).toHaveBeenCalledOnce()
    await expect(journal({ op: 'get' })).resolves.toMatchObject({ payload: { state: 'completed', progress: { pending: null } } })
  })
  it('rechecks the same receipt IDs after a busy queue and a transient read error', async () => {
    const read = vi.fn<() => Promise<unknown>>()
      .mockResolvedValueOnce({ type: MessageType.NoticeActionResult, payload: { ok: true, data: { ok: true, message: '', replayAnalysis: 'busy' } } })
      .mockRejectedValueOnce(new Error('temporarily unavailable'))
      .mockResolvedValueOnce({ type: MessageType.NoticeActionResult, payload: { ok: true, data: {
        ok: true, message: '', replayAnalysis: 'idle', statusRows: [{ fid: 'a', status: 'finish' }, { fid: 'b', status: 'fail' }]
      } } })
    const pause = vi.fn(() => Promise.resolve())
    await expect(readPctReplayReceipts(['a', 'b'], stillBound, read, pause)).resolves.toEqual({
      successes: ['a'], failures: ['b'], queueSettled: true
    })
    expect(pause.mock.calls).toEqual([[2_000], [6_000]])
    expect(read.mock.calls).toEqual(Array.from({ length: 3 }, () => [{ action: 'checkReplayAnalysis', fids: ['a', 'b'] }]))
  })

  it('uses all exact success receipts immediately even while the shared queue is busy', async () => {
    const read = vi.fn(async () => ({ type: MessageType.NoticeActionResult, payload: { ok: true, data: {
      ok: true, replayAnalysis: 'busy', statusRows: [{ fid: 'a', status: 'finish' }, { fid: 'b', status: 'finish' }]
    } } }))
    const pause = vi.fn(async () => {})
    await expect(readPctReplayReceipts(['a', 'b'], stillBound, read, pause))
      .resolves.toEqual({ successes: ['a', 'b'] })
    expect(read).toHaveBeenCalledOnce()
    expect(pause).not.toHaveBeenCalled()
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
      .resolves.toMatchObject({ payload: { data: { historicalReplayCount: 1, pendingReplayCount: 1, skippedReplayCount: 1 } } })
    expect(send).toHaveBeenLastCalledWith({ ...request, fids: ['c'], xlh: ['03'] })
    await expect(journal({ op: 'get' })).resolves.toMatchObject({ payload: { state: 'pending',
      progress: { heldReplay: { '["downloadTzsList","cpc"]': ['b'] },
        historicalReplay: { '["downloadTzsList","cpc"]': ['a'] } } } })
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
    expect(search.mock.calls[0][0]).toMatchObject({ query: { status: 'unprocess', account: '44287' } })
    expect(search.mock.calls[1][0]).toMatchObject({ query: { status: 'unprocess', account: '44542' } })
    search.mockResolvedValueOnce({ type: MessageType.SearchNoticeResult,
      payload: normalizeNoticeSearchResponse('download', {
        ClientInfo: { Status: true, IsLogin: true, Result: true }, TableRows: null, TableRowsCount: '0'
      }, 1, 200) })
    await expect(verifyPctNoticeDeletion(owner, 'large', ['target'], stillBound, search, journal)).resolves.toBe(true)
    search.mockResolvedValueOnce(await page([{ fid: 'target' }]))
    await expect(verifyPctNoticeDeletion(owner, 'large', ['target'], stillBound, search, journal)).resolves.toBe(false)
    search.mockResolvedValueOnce(await page([], 1))
    await expect(verifyPctNoticeDeletion(owner, 'large', ['target'], stillBound, search, journal)).resolves.toBe(false)
    search.mockResolvedValueOnce(await page([], 0, false))
    await expect(verifyPctNoticeDeletion(owner, 'large', ['target'], stillBound, search, journal)).resolves.toBe(false)
  })

  it('reuses the original filters and skips accounts without delete targets', async () => {
    const scope = JSON.stringify(['pct-notice-batch', owner.origin, owner.operatorId, 'https://sme.test', 'sme-user'])
    const journal: RecoveryTransport = async () => ({ payload: [{ scope, payload: {
      id: owner.runId, accounts: [{ largeId: 'empty' }, { largeId: 'cpc' }],
      download: { casename: '案例', appno: 'PCT/CN2026/001', startTime: '2026-11-03', endTime: '2026-11-30', status: 'unprocess' }
    } }] })
    let broadRows = [{ fid: 'other' }]
    const search = vi.fn(async (_request: NoticeSearchRequest) => {
      return { type: MessageType.SearchNoticeResult, payload: { ok: true, data: {
        tab: 'download', pageIndex: 1, rows: broadRows, total: broadRows.length, confirmedDownloadPage: true
      } } }
    })
    const verify = () => verifyPctNoticeDeletion(owner, 'large', ['target'], stillBound, search, journal, ['cpc'])
    await expect(verify()).resolves.toBe(true)
    expect(search.mock.calls.map(([request]) => request.query)).toEqual([
      { account: 'cpc', appno: 'PCT/CN2026/001', casename: '案例', status: 'unprocess',
        startTime: '2026-11-03', endTime: '2026-11-30', pageIndex: 1, pageSize: 200 }
    ])
    broadRows = [{ fid: 'target' }]
    await expect(verify()).resolves.toBe(false)
    await expect(verifyPctNoticeDeletion(owner, 'large', ['target'], stillBound, search, journal, ['foreign']))
      .resolves.toBe(false)
    expect(search).toHaveBeenCalledTimes(2)
  })

  it('reports a slow readback while a page is pending and stops reporting when it returns', async () => {
    vi.useFakeTimers()
    try {
      const scope = JSON.stringify(['pct-notice-batch', owner.origin, owner.operatorId, 'https://sme.test', 'sme-user'])
      const journal: RecoveryTransport = async () => ({ payload: [{ scope, payload: {
        id: owner.runId, accounts: [{ largeId: 'cpc' }],
        download: { casename: '', appno: '', startTime: '', endTime: '', status: 'unprocess' }
      } }] })
      const report = vi.fn<(event: PctDeletionReadbackProgress) => void>()
      const raw = new Promise(resolve => setTimeout(() => resolve({
        type: MessageType.SearchNoticeResult, payload: { ok: true, data: {
          tab: 'download', pageIndex: 1, rows: [], total: 0, confirmedDownloadPage: true
        } }
      }), 31_000))
      const run = verifyPctNoticeDeletion(owner, 'large', ['target'], stillBound, () => raw, journal, undefined, report)
      await vi.advanceTimersByTimeAsync(15_000)
      expect(report.mock.calls.map(([event]) => event.phase)).toEqual(['reading', 'waiting'])
      expect(report.mock.calls[1][0]).toMatchObject({ accountIndex: 1, accountCount: 1, pageIndex: 1, query: 'original', elapsedMs: 15_000 })
      await vi.advanceTimersByTimeAsync(46_000)
      await expect(run).resolves.toBe(true)
      expect(report.mock.calls.map(([event]) => event.phase)).toEqual(['reading', 'waiting', 'waiting', 'received'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('reconciles a saved delete without a new target list or another dispatch', async () => {
    const journal = makeJournal()
    const send = vi.fn(async () => ({ type: MessageType.NoticeActionResult,
      payload: { ok: false, error: { code: 'INVALID_RESPONSE', message: 'unknown' } } }))
    const verify = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    const tag = { ...owner, deleteAccounts: ['44542'] }
    await new PctNoticeWal(journal).runAction({ action: 'deleteDownloadOa', fids: ['old'] }, tag, stillBound, send, verify)
    const reconcile = () => new PctNoticeWal(journal).runAction({ action: 'deleteDownloadOa', fids: [] },
      { ...owner, reconcileDeleteOnly: true }, stillBound, send, verify)
    await expect(reconcile()).rejects.toThrow('未确认')
    await expect(reconcile()).resolves.toMatchObject({ payload: { ok: true, data: { ok: true } } })
    expect(verify).toHaveBeenLastCalledWith(['old'], ['44542'])
    expect(send).toHaveBeenCalledOnce()
    await expect(journal({ op: 'get' })).resolves.toMatchObject({ payload: { progress: {
      pending: null, confirmed: { deleteDownloadOa: ['old'] }
    } } })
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

  it('clears pending WAL intent when reMatchNotice receives an explicit business non-success response', async () => {
    const journal = makeJournal()
    const scope = JSON.stringify(['pct-notice-batch', owner.origin, owner.operatorId, 'https://sme.test', 'sme-user'])
    const deskJournal: RecoveryTransport = req => req.op === 'heads'
      ? Promise.resolve({ payload: [{ scope, payload: { id: owner.runId, rematchTargets: { large: ['oa-1'], sme: [] } } }] })
      : journal(req)
    const wal = new PctNoticeWal(deskJournal)
    const failed = { type: MessageType.NoticeActionResult, payload: { ok: true, data: { ok: false, message: '未匹配到案件' } } }
    const send = vi.fn().mockResolvedValueOnce(failed).mockResolvedValueOnce(confirmed)
    const action = { action: 'reMatchNotice' as const, oaIds: ['oa-1'] }
    await expect(wal.runAction(action, owner, stillBound, send)).resolves.toMatchObject({ payload: { data: { ok: false } } })
    await expect(journal({ op: 'get' })).resolves.toMatchObject({ payload: { progress: { pending: null } } })
    await expect(wal.runAction(action, owner, stillBound, send)).resolves.toMatchObject({ payload: { data: { ok: true } } })
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('passes the target accounts to immediate deletion verification', async () => {
    const scope = JSON.stringify(['pct-notice-batch', owner.origin, owner.operatorId, 'https://sme.test', 'sme-user'])
    const search = vi.fn<(request: NoticeSearchRequest) => Promise<unknown>>(() => Promise.resolve({
      type: MessageType.SearchNoticeResult,
      payload: { ok: true, data: { tab: 'download', rows: [], total: 0, pageIndex: 1, pageSize: 200, confirmedDownloadPage: true } }
    }))
    const deskJournal: RecoveryTransport = () => Promise.resolve({
      payload: [{
        scope,
        payload: {
          id: owner.runId,
          accounts: [{ largeId: '44542' }],
          download: { casename: '', appno: '', startTime: '2026-11-03', endTime: '', status: 'unprocess' }
        }
      }]
    })
    await expect(verifyPctNoticeDeletion(owner, 'large', ['f1', 'f2'], stillBound, search, deskJournal, ['44542'])).resolves.toBe(true)
    expect(search).toHaveBeenCalledOnce()
    expect(search.mock.calls[0][0]).toMatchObject({ query: { account: '44542', appno: '', status: 'unprocess' } })

    const journal = makeJournal()
    const wal = new PctNoticeWal(journal)
    const verify = vi.fn(async () => true)
    await expect(wal.runAction(
      { action: 'deleteDownloadOa', fids: ['f1'] },
      { ...owner, deleteAccounts: ['44542'] },
      stillBound,
      async () => ({ type: MessageType.NoticeActionResult, payload: { ok: false, error: { code: 'INVALID_RESPONSE', message: 'unconfirmed' } } }),
      verify
    )).resolves.toMatchObject({ payload: { ok: true, data: { ok: true } } })
    expect(verify).toHaveBeenCalledWith(['f1'], ['44542'])
  })
})

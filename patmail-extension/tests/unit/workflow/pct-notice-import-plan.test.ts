import { describe, expect, it } from 'vitest'
import { createDefaultNoticeDownloadQuery, createDefaultNoticeImportQuery, createDefaultNoticeReplayQuery } from '../../../src/api/notice-params'
import type { ContentRequest, MessageBridge } from '../../../src/shared/message'
import { MessageType } from '../../../src/shared/message'
import type { ReplayCheckRecord } from '../../../src/workflow/pct-notice-excel'
import {
  buildPctImportAudit,
  choosePctImportOwners,
  narrowPctImportEntries,
  type PctImportClaim
} from '../../../src/workflow/pct-notice-import-plan'
import { createInitialSystemPipelineProgress, runSystemParallelPipeline } from '../../../src/workflow/pct-notice-runner'

const record = (overrides: Partial<ReplayCheckRecord> = {}): ReplayCheckRecord => ({
  system: 'large', accountLabel: '44287', noticeName: '通知书', fawenxlh: 'XLH1',
  postDate: '2026-11-29', applyNo: 'PCT/CN2026/123', caseName: '', account: '', importStatus: '未导入', ...overrides
})
const candidate = (id: string, app = 'PCT/CN2026/123') => ({
  oa_id: id, case_volume: 'P001', ShenQingH: app, oa_name: '通知书', FaWenRQ: '2026/11/29 00:00:00'
})

describe('PCT dual-site import plan', () => {
  it('excludes an import seen on either site, including when linked by the fallback fields', () => {
    const audit = buildPctImportAudit([
      record(), record({ system: 'sme', fawenxlh: '', importStatus: '已导入：文号' }),
      record({ fawenxlh: 'XLH2', applyNo: 'other', importStatus: '没有上传文件' })
    ])
    expect(audit).toEqual({ entries: [], imported: 1, uncertain: 1 })
  })

  it('assigns only when one site has one eligible row, and drops newly imported entries during recheck', () => {
    const entries = buildPctImportAudit([record(), record({ system: 'sme' })]).entries
    const row = candidate('L')
    expect(choosePctImportOwners(entries, { large: [row], sme: [{ ...row, case_volume: '' }] })
      .map(entry => entry.systems)).toEqual([['large']])
    expect(choosePctImportOwners(entries, { large: [row], sme: [candidate('S')] })).toEqual([])
    expect(choosePctImportOwners(entries, { large: [row, candidate('L2')], sme: [] })).toEqual([])
    expect(narrowPctImportEntries(entries, buildPctImportAudit([record({ system: 'sme', importStatus: '已导入' })]).entries))
      .toEqual([])
  })

  it('holds conflicting serials and rejects a record that has no usable cross-site identity', () => {
    expect(buildPctImportAudit([record(), record({ system: 'sme', fawenxlh: 'XLH2' })]).uncertain).toBe(1)
    expect(() => buildPctImportAudit([record({ fawenxlh: '', postDate: '' })])).toThrow('无法完成双系统核对')
  })

  it('checkpoints the target before each send and skips the same notice in round two and on resume', async () => {
    const entries = buildPctImportAudit([record()]).entries
    const writes: string[][] = []
    let rows = [candidate('one'), candidate('outside', 'not-in-export')]
    let claims: PctImportClaim[] = []
    const bridge: MessageBridge = {
      async request(message: ContentRequest) {
        if (message.type === MessageType.SearchNotice) return {
          type: MessageType.SearchNoticeResult, payload: { ok: true, data: { tab: 'import', rows,
            total: rows.length, pageIndex: 1, pageSize: 200 } }
        }
        if (message.type === MessageType.NoticeAction) {
          if (message.payload.action === 'importNotice') {
            expect(claims).toContainEqual(expect.objectContaining({ oaId: 'one', confirmed: false, round: 1 }))
            writes.push(message.payload.oaIds)
          }
          return { type: MessageType.NoticeActionResult, payload: { ok: true, data: { ok: true, message: 'ok' } } }
        }
        throw new Error('Unexpected request')
      }
    }
    const options = {
      mode: 'large' as const, bridge, accounts: [],
      replayQuery: createDefaultNoticeReplayQuery(), downloadQuery: createDefaultNoticeDownloadQuery(),
      importQuery: createDefaultNoticeImportQuery(), initData: null, onProgress: () => undefined,
      resumeProgress: { ...createInitialSystemPipelineProgress('large'), step4Status: 'done' as const, step5Status: 'done' as const },
      importPlan: { entries, claims: () => claims, saveClaims: (updated: readonly PctImportClaim[]) => {
        claims = [...claims.filter(item => !updated.some(next => next.key === item.key)), ...updated]
        return Promise.resolve()
      } }
    }
    await runSystemParallelPipeline({ ...options, importRound: 1 })
    rows = [candidate('changed-local-id')]
    const done = await runSystemParallelPipeline({ ...options, importRound: 2 })
    expect(writes).toEqual([['one']])
    expect(done).toMatchObject({ step6Status: 'done', importRound1Count: 1, importRound2Count: 0 })
  })
})

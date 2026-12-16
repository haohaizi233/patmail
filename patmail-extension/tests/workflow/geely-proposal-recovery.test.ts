import { describe, expect, it } from 'vitest'
import {
  GEELY_DESK_BATCH_THRESHOLD,
  GEELY_DESK_MIN_INTERVAL_MS,
  geelyDeskScope,
  parseGeelyDeskSnapshot,
  shouldFlushGeelyDesk,
  shouldFlushGeelyScanProgress,
} from '../../src/workflow/geely-proposal-recovery'

describe('geely-proposal-recovery', () => {
  it('builds scoped desk keys for connected account and anonymous fallback', () => {
    expect(
      geelyDeskScope({ easyOrigin: 'https://EASY.Example.com/', operatorId: ' ZhangSiLi ' }),
    ).toBe('https://easy.example.com|geely-proposal:zhangsili')
    expect(geelyDeskScope(null)).toBe('local|geely-proposal:anonymous')
  })

  it('throttles desk WAL flushes by 50 items or 8s interval', () => {
    expect(shouldFlushGeelyDesk(0, 0, 20_000)).toBe(false)
    expect(shouldFlushGeelyDesk(12, 10_000, 12_000)).toBe(false)
    expect(shouldFlushGeelyDesk(GEELY_DESK_BATCH_THRESHOLD, 10_000, 10_100)).toBe(true)
    expect(shouldFlushGeelyDesk(1, 10_000, 10_000 + GEELY_DESK_MIN_INTERVAL_MS)).toBe(true)
    expect(shouldFlushGeelyScanProgress(0, true, 10_000, 10_000 + GEELY_DESK_MIN_INTERVAL_MS - 1)).toBe(false)
    expect(shouldFlushGeelyScanProgress(0, true, 10_000, 10_000 + GEELY_DESK_MIN_INTERVAL_MS)).toBe(true)
  })

  it('parses resumable scanCursor and drops completed/invalid cursors', () => {
    const withCursor = parseGeelyDeskSnapshot({
      version: 1,
      savedAt: 1733750000000,
      items: [],
      scanCursor: {
        version: 1,
        nextPage: 26,
        totalPages: 213,
        scannedEmails: 520,
        skippedForeign: 18,
        startDate: '2025-12-01',
        endDate: '2026-12-09',
        keyword: '代理机构确认收到委托',
        sender: 'geelyip@geely.com',
      },
    })
    expect(withCursor?.scanCursor).toEqual({
      version: 1,
      nextPage: 26,
      totalPages: 213,
      scannedEmails: 520,
      skippedForeign: 18,
      startDate: '2025-12-01',
      endDate: '2026-12-09',
      keyword: '代理机构确认收到委托',
      sender: 'geelyip@geely.com',
    })

    const completedCursor = parseGeelyDeskSnapshot({
      version: 1,
      items: [],
      scanCursor: { version: 1, nextPage: 213, totalPages: 213 },
    })
    expect(completedCursor?.scanCursor).toBeNull()
  })

  it('restarts legacy cursors with unconfirmed body reads, even if the saved page was at the end', () => {
    const snapshot = parseGeelyDeskSnapshot({
      version: 1,
      items: [{ id: 'JL267361-1', caseNumber: 'JL267361' }],
      scanCursor: { nextPage: 2, totalPages: 2, scannedEmails: 11, skippedForeign: 1 },
    })
    expect(snapshot?.items.map(item => item.caseNumber)).toEqual(['JL267361'])
    expect(snapshot?.scanCursor).toMatchObject({ version: 1, nextPage: 0, scannedEmails: 0, skippedForeign: 0 })
  })

  it('parses valid desk snapshots, rejects forgotten records, and resets checking status', () => {
    expect(parseGeelyDeskSnapshot(null)).toBeNull()
    expect(parseGeelyDeskSnapshot({ forgotten: true, version: 1, items: [] })).toBeNull()
    expect(parseGeelyDeskSnapshot({ version: 2, items: [] })).toBeNull()

    const parsed = parseGeelyDeskSnapshot({
      version: 1,
      savedAt: 1733750000000,
      startDate: '2025-12-01',
      endDate: '2026-12-09',
      mailKeyword: '代理机构确认收到委托',
      senderFilter: 'geelyip@geely.com',
      caseNumbersInput: 'JL267361',
      items: [
        {
          id: 'geely-0-JL267361',
          caseNumber: 'JL267361',
          patentName: '21寸轮毂',
          patentType: '外观设计',
          checkStatus: 'checking',
          checkMessage: '查重中...',
        },
        { bad: true },
      ],
      selectedIds: ['geely-0-JL267361', 123],
      receipts: {
        'geely-0-JL267361': {
          caseNumber: 'JL267361',
          status: 'created',
          steps: [],
          finishedAt: '2026-12-09T14:00:00.000Z',
        },
      },
      statusMessage: '已扫描 10 封邮件',
    })

    expect(parsed).not.toBeNull()
    expect(parsed!.items).toHaveLength(1)
    expect(parsed!.items[0].checkStatus).toBe('unchecked')
    expect(parsed!.items[0].checkMessage).toBe('待查重')
    expect(parsed!.selectedIds).toEqual(['geely-0-JL267361'])
    expect(parsed!.receipts['geely-0-JL267361']?.status).toBe('created')
  })

  it('migrates legacy design-patent procMode to 新申请（不配案） when restoring desk snapshots', () => {
    const parsed = parseGeelyDeskSnapshot({
      version: 1,
      items: [
        {
          id: 'geely-0-JL267407',
          caseNumber: 'JL267407',
          patentName: '一种VAN类车型中顶外饰整车外观设计',
          patentType: '外观设计',
          procMode: { allocate: false, procName: '不分配' },
        },
        {
          id: 'geely-1-JL267408',
          caseNumber: 'JL267408',
          patentName: '轮毂外观设计',
          patentType: '外观设计',
          procMode: { allocate: true, procName: '新申请' },
        },
        {
          id: 'geely-2-JL267416',
          caseNumber: 'JL267416',
          patentName: '发明专利',
          patentType: '发明',
          procMode: { allocate: true, procName: '案前检索' },
        },
      ],
    })
    expect(parsed?.items[0].procMode).toEqual({ allocate: false, procName: '新申请' })
    expect(parsed?.items[1].procMode).toEqual({ allocate: false, procName: '新申请' })
    expect(parsed?.items[2].procMode).toEqual({ allocate: true, procName: '案前检索' })
  })
})

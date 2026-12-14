import { describe, expect, it } from 'vitest'
import { mideaDeskScope, mideaTaskProgressKey, parseMideaDeskSnapshot } from '../../src/workflow/midea-oa-recovery'
import { parseQihu360DeskSnapshot, qihu360DeskScope } from '../../src/workflow/qihu360-recovery'

describe('recent-workflows-recovery', () => {
  it('computes scoped keys and parses valid/forgotten 360 snapshots', () => {
    expect(qihu360DeskScope({ easyOrigin: 'https://EASY.Example.com/', operatorId: ' Alice ' })).toBe(
      'https://easy.example.com|qihu360-transfer:alice',
    )
    expect(qihu360DeskScope(null)).toBe('local|qihu360-transfer:anonymous')
    expect(parseQihu360DeskSnapshot({ forgotten: true, version: 1, plan: { tasks: [] } })).toBeNull()

    const parsed = parseQihu360DeskSnapshot({
      version: 1,
      savedAt: 1733750000000,
      queryParams: {
        startDate: '2026-12-01',
        endDate: '2026-12-09',
        customerName: '奇虎',
        selectedStatuses: ['UN'],
      },
      plan: {
        tasks: [{ taskKey: 't1', fileId: 'f1' }],
        missingManagerNoRows: [{ fileId: 'f2' }],
      },
      ipmsMatches: {
        P20260001: { found: true, statusName: '实审' },
      },
      doneFileIds: ['f1'],
      execStates: {
        t1: { status: 'success', message: '完成', steps: [] },
      },
      statusMessage: '已核验',
    })
    expect(parsed).not.toBeNull()
    expect(parsed!.plan.tasks).toHaveLength(1)
    expect(parsed!.plan.missingManagerNoRows).toHaveLength(1)
    expect(parsed!.doneFileIds).toEqual(['f1'])
    expect(parsed!.execStates.t1?.status).toBe('success')
  })

  it('computes scoped keys and parses valid/forgotten Midea snapshots', () => {
    expect(mideaDeskScope({ easyOrigin: 'https://EASY.Example.com/', operatorId: ' Bob ' })).toBe(
      'https://easy.example.com|midea-oa-feedback:bob',
    )
    expect(mideaDeskScope(null)).toBe('local|midea-oa-feedback:anonymous')
    expect(parseMideaDeskSnapshot({ forgotten: true, version: 1, pendingCases: [] })).toBeNull()

    const taskKey = mideaTaskProgressKey({ caseNumber: 'WO123', pendingTaskId: 'ROW2', workflowInstanceId: 'FLOW2', taskId: 'TASK2' })
    const parsed = parseMideaDeskSnapshot({
      version: 1,
      savedAt: 1733750000000,
      startDate: '2026-12-01',
      endDate: '2026-12-09',
      managementIdsText: 'WO123',
      skippedWoIds: ['WO123-WO'],
      ipmsTaskMap: {
        WO123: { caseNumber: 'WO123', workClass: '二通' },
      },
      pendingCases: [{ id: 'c1', caseNumber: 'WO123' }, { invalid: true }],
      selectedIds: ['c1'],
      receipts: {
        WO123: { caseNumber: 'WO123', status: 'submitted', steps: [], finishedAt: '2026-12-09T14:00:00Z' },
      },
      doneIds: ['WO123', taskKey],
      statusMessage: '已匹配',
    })
    expect(parsed).not.toBeNull()
    expect(parsed!.pendingCases).toHaveLength(1)
    expect(parsed!.ipmsTaskMap.WO123?.workClass).toBe('二通')
    expect(parsed!.receipts.WO123?.status).toBe('submitted')
    expect(parsed!.doneIds).toEqual([taskKey])
  })
})

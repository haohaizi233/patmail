import { describe, expect, it } from 'vitest'
import { mideaTaskProgressKey, parseMideaDeskSnapshot } from '../../src/workflow/midea-oa-recovery'

describe('midea-oa-recovery', () => {
  it('keys done markers to a stable pending IPMS task identity, not just its case', () => {
    const firstRound = mideaTaskProgressKey({
      caseNumber: 'case-1', pendingTaskId: 'ROW-1', workflowInstanceId: 'WF-1', taskId: 'NODE-1',
    })
    const secondRound = mideaTaskProgressKey({
      caseNumber: 'CASE-1', pendingTaskId: 'ROW-2', workflowInstanceId: 'WF-2', taskId: 'NODE-2',
    })

    expect(firstRound).toContain('CASE-1')
    expect(secondRound).not.toBe(firstRound)
    expect(mideaTaskProgressKey({ caseNumber: 'CASE-1' })).toBeNull()
  })

  it('keeps legacy case-only done markers from matching a current task', () => {
    const snapshot = parseMideaDeskSnapshot({
      version: 1,
      pendingCases: [],
      doneIds: ['CASE-1'],
    })
    const currentTaskKey = mideaTaskProgressKey({
      caseNumber: 'CASE-1', pendingTaskId: 'ROW-2', workflowInstanceId: 'WF-2', taskId: 'NODE-2',
    })

    expect(snapshot?.doneIds).toEqual([])
    expect(snapshot?.doneIds).not.toContain(currentTaskKey)
  })
})

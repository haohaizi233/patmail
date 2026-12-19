import { describe, expect, it } from 'vitest'
import { ExecutionLedger, memoryTransactionStore, type LedgerState } from '../../../src/automation/ledger'
import type { ExecutionLease } from '../../../src/automation/types'

function lease(status: ExecutionLease['status'], requestSent: boolean): ExecutionLease {
  return {
    executionId: `${status}-${requestSent}`,
    taskFingerprint: 'fp',
    owner: 'operator',
    status,
    requestSent,
    easyMailId: '',
    startedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    lastCheckpoint: '',
    leaseVersion: 1,
    origin: 'local',
    operatorId: 'operator',
  }
}

function ledgerWith(leases: ExecutionLease[]): ExecutionLedger {
  const store = memoryTransactionStore()
  const initial: LedgerState = { leases }
  return new ExecutionLedger(
    {
      read<T>(work: (state: LedgerState) => T): Promise<T> {
        return Promise.resolve(work({ leases: initial.leases.map(item => ({ ...item })) }))
      },
      run<T>(work: (state: LedgerState) => T): Promise<T> {
        return store.run(state => {
          state.leases = initial.leases.map(item => ({ ...item }))
          return work(state)
        })
      },
    },
    'operator',
  )
}

describe('ExecutionLedger.unresolvedCount', () => {
  it('空账本返回 0', async () => {
    expect(await ledgerWith([]).unresolvedCount()).toBe(0)
  })

  it('在途状态均计入未结，跨站点与操作人一起统计', async () => {
    const ledger = ledgerWith([
      lease('CLAIMED', false),
      lease('PREPARED', false),
      lease('REQUEST_SENT', true),
      lease('RESPONSE_RECEIVED', true),
      lease('VERIFIED', true),
      lease('RUNNING', false),
      lease('UNKNOWN', false),
      lease('COMPLETED', true),
    ])
    expect(await ledger.unresolvedCount()).toBe(7)
  })

  it('已释放且明确未发出的请求不算未结，已发出的释放仍算', async () => {
    const ledger = ledgerWith([
      lease('RELEASED', false),
      lease('RELEASED', true),
      lease('CLAIMED', true),
    ])
    expect(await ledger.unresolvedCount()).toBe(2)
  })
})

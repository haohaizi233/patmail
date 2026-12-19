import { describe, expect, it } from 'vitest'
import { ExecutionLedger, memoryTransactionStore } from '../../../src/automation/ledger'

describe('desktop business admission execution ledger', () => {
  it('counts executions across sites and accounts until verified completion or release before send', async () => {
    const store = memoryTransactionStore()
    const a = new ExecutionLedger(store, 'a')
    const b = new ExecutionLedger(store, 'b')
    expect(await a.unresolvedCount()).toBe(0)
    const first = await a.claim('https://one.example', 'alice', 'one')
    const second = await b.claim('https://two.example', 'bob', 'two')
    if (!first.ok || !second.ok) throw new Error('claim failed')
    expect(await a.unresolvedCount()).toBe(2)
    await a.releaseBeforeSend(first.lease.executionId, first.lease.leaseVersion)
    expect(await b.unresolvedCount()).toBe(1)
    const sent = await b.markSent(second.lease.executionId, second.lease.leaseVersion, 'sent')
    expect(sent.ok).toBe(true)
    const unknown = await b.markUnknown(second.lease.executionId, sent.lease!.leaseVersion)
    expect(await a.unresolvedCount()).toBe(1)
    const verified = await b.markVerified(second.lease.executionId, unknown.lease!.leaseVersion)
    expect(await a.unresolvedCount()).toBe(1)
    await b.complete(second.lease.executionId, verified.lease!.leaseVersion)
    expect(await a.unresolvedCount()).toBe(0)
  })
})

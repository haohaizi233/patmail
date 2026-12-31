import { describe, expect, it } from 'vitest'
import { buildIdentityBatch, computeCnCheckDigit } from '../../src/annuity/identity'
import { runAnnuityVerificationTask } from '../../src/annuity/runner'
import {
  buildAnnuityOwnerScope,
  listAnnuityTasks,
  saveAnnuityTask,
  type AnnuityVerificationTask,
} from '../../src/annuity/store'
import type { CnipaPlatformCapabilities } from '../../src/cnipa/types'

function makeAppNo(index: number): string {
  const base = `209910${String(index).padStart(6, '0')}`
  const chk = computeCnCheckDigit(base) ?? '0'
  return `${base}${chk}`
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>()
  return {
    get length() { return map.size },
    clear() { map.clear() },
    getItem(k: string) { return map.get(k) ?? null },
    key(i: number) { return [...map.keys()][i] ?? null },
    removeItem(k: string) { map.delete(k) },
    setItem(k: string, v: string) { map.set(k, v) },
  }
}

describe('annuity batch execution, resume, and account isolation', () => {
  it.each([1, 10, 100, 500, 1000])('handles %i simulated patents with out-of-order responses', async count => {
    const appNos = Array.from({ length: count }, (_, i) => makeAppNo(i + 1))
    const batch = buildIdentityBatch(appNos.map((rawInput, i) => ({ rawInput, source: 'manual' as const, sourceRowIndex: i + 1 })))
    const task: AnnuityVerificationTask = {
      taskId: `batch-${count}`,
      schemaVersion: 1,
      ownerScope: 'easy::userA',
      createdAt: '2026-12-25T09:00:00.000Z',
      updatedAt: '2026-12-25T09:00:00.000Z',
      inputSummary: `${count} 件`,
      policy: { mode: 'cnipa_only', annualFeeOnly: false, watchWindowDays: 90, batchSize: 10, saveEvidence: false },
      status: 'QUEUED',
      identities: batch.items,
      resultsByAppNo: {},
      completedAppNos: [],
      pendingAppNos: [...batch.uniqueValidAppNumbers],
      telemetry: { totalQueryMs: 0, requestCount: 0, retryCount: 0, authExpiredCount: 0, exportCount: 0 },
    }

    const client: Pick<CnipaPlatformCapabilities, 'queryBatchPayableFees' | 'queryPayableFees'> = {
      async queryBatchPayableFees(numbers) {
        const reversed = [...numbers].reverse()
        return {
          ok: true,
          outcomes: reversed.map((appNo, idx) => ({
            applicationNumber: appNo,
            outcome: 'no_payable_record' as const,
            fees: [],
            message: '无应缴费',
            errorClass: 'empty_business_result' as const,
            observedAt: '2026-12-25T09:00:00.000Z',
            evidenceRef: `ev-${idx}`,
          })),
          missingApplicationNumbers: [],
          total: reversed.length,
          size: 10,
          current: 1,
          message: 'ok',
          observedAt: '2026-12-25T09:00:00.000Z',
        }
      },
      async queryPayableFees(appNo) {
        return {
          applicationNumber: appNo,
          outcome: 'no_payable_record',
          fees: [],
          message: '无应缴费',
          observedAt: '2026-12-25T09:00:00.000Z',
          evidenceRef: 'ev-single',
        }
      },
    }

    const updated = await runAnnuityVerificationTask(task, client)
    expect(updated.status).toBe('SUCCEEDED')
    expect(updated.completedAppNos).toHaveLength(count)
    expect(updated.pendingAppNos).toHaveLength(0)
  })

  it('pauses on AUTH_REQUIRED and resumes without re-querying completed cases', async () => {
    const appNos = Array.from({ length: 4 }, (_, i) => makeAppNo(i + 1))
    const batch = buildIdentityBatch(appNos.map((rawInput, i) => ({ rawInput, source: 'manual' as const, sourceRowIndex: i + 1 })))
    const task: AnnuityVerificationTask = {
      taskId: 'resume-test',
      schemaVersion: 1,
      ownerScope: 'easy::userA',
      createdAt: '2026-12-25T09:00:00.000Z',
      updatedAt: '2026-12-25T09:00:00.000Z',
      inputSummary: '4 件',
      policy: { mode: 'cnipa_only', annualFeeOnly: false, watchWindowDays: 90, batchSize: 2, saveEvidence: false },
      status: 'QUEUED',
      identities: batch.items,
      resultsByAppNo: {},
      completedAppNos: [],
      pendingAppNos: [...batch.uniqueValidAppNumbers],
      telemetry: { totalQueryMs: 0, requestCount: 0, retryCount: 0, authExpiredCount: 0, exportCount: 0 },
    }

    const seen: string[] = []
    let failSecond = true
    const client: Pick<CnipaPlatformCapabilities, 'queryBatchPayableFees' | 'queryPayableFees'> = {
      async queryBatchPayableFees(numbers) {
        seen.push(...numbers)
        if (failSecond && seen.length > 2) {
          failSecond = false
          return {
            ok: false,
            outcomes: numbers.map(n => ({
              applicationNumber: n,
              outcome: 'auth_required' as const,
              fees: [],
              message: 'Not Authenticated',
              errorClass: 'manual_intervention' as const,
              observedAt: '2026-12-25T09:00:00.000Z',
              evidenceRef: 'ev-auth',
            })),
            missingApplicationNumbers: [],
            total: null,
            size: 2,
            current: 1,
            errorClass: 'manual_intervention',
            code: 'AUTH_REQUIRED',
            message: 'Not Authenticated',
            observedAt: '2026-12-25T09:00:00.000Z',
          }
        }
        return {
          ok: true,
          outcomes: numbers.map(n => ({
            applicationNumber: n,
            outcome: 'no_payable_record' as const,
            fees: [],
            message: 'ok',
            observedAt: '2026-12-25T09:00:00.000Z',
            evidenceRef: 'ev-ok',
          })),
          missingApplicationNumbers: [],
          total: numbers.length,
          size: 2,
          current: 1,
          message: 'ok',
          observedAt: '2026-12-25T09:00:00.000Z',
        }
      },
      async queryPayableFees(appNo) {
        return { applicationNumber: appNo, outcome: 'no_payable_record', fees: [], message: 'ok', observedAt: '2026-12-25T09:00:00.000Z', evidenceRef: 'ev' }
      },
    }

    const paused = await runAnnuityVerificationTask(task, client)
    expect(paused.status).toBe('AUTH_REQUIRED')
    expect(paused.completedAppNos).toEqual(appNos.slice(0, 2))
    expect(paused.pendingAppNos).toEqual(appNos.slice(2, 4))

    seen.length = 0
    const resumed = await runAnnuityVerificationTask(paused, client)
    expect(resumed.status).toBe('SUCCEEDED')
    expect(seen).toEqual(appNos.slice(2, 4)) // 未重复请求已完成案件
  })

  it('isolates stored tasks across user accounts', () => {
    const storage = createMemoryStorage()
    const scopeA = buildAnnuityOwnerScope('http://183.36.43.44:88', 'userA')
    const scopeB = buildAnnuityOwnerScope('http://183.36.43.44:88', 'userB')
    saveAnnuityTask({
      taskId: 't-a',
      schemaVersion: 1,
      ownerScope: scopeA,
      createdAt: '',
      updatedAt: '',
      inputSummary: 'A',
      policy: { mode: 'cnipa_only', annualFeeOnly: false, watchWindowDays: 90, batchSize: 10, saveEvidence: false },
      status: 'SUCCEEDED',
      identities: [],
      resultsByAppNo: {},
      completedAppNos: [],
      pendingAppNos: [],
      telemetry: { totalQueryMs: 0, requestCount: 0, retryCount: 0, authExpiredCount: 0, exportCount: 0 },
    }, storage)

    expect(listAnnuityTasks(scopeA, storage)).toHaveLength(1)
    expect(listAnnuityTasks(scopeB, storage)).toHaveLength(0)
  })

  it('isolates poison-pill batch failures by downgrading to single-item queries', async () => {
    const appNos = [makeAppNo(1), makeAppNo(2), makeAppNo(3)]
    const batch = buildIdentityBatch(appNos.map((rawInput, i) => ({ rawInput, source: 'manual' as const, sourceRowIndex: i + 1 })))
    const task: AnnuityVerificationTask = {
      taskId: 'poison-pill',
      schemaVersion: 1,
      ownerScope: 'easy::userA',
      createdAt: '2026-12-25T09:00:00.000Z',
      updatedAt: '2026-12-25T09:00:00.000Z',
      inputSummary: '3 件',
      policy: { mode: 'cnipa_only', annualFeeOnly: false, watchWindowDays: 90, batchSize: 10, saveEvidence: false },
      status: 'QUEUED',
      identities: batch.items,
      resultsByAppNo: {},
      completedAppNos: [],
      pendingAppNos: [...batch.uniqueValidAppNumbers],
      telemetry: { totalQueryMs: 0, requestCount: 0, retryCount: 0, authExpiredCount: 0, exportCount: 0 },
    }
    const client: Pick<CnipaPlatformCapabilities, 'queryBatchPayableFees' | 'queryPayableFees'> = {
      async queryBatchPayableFees() {
        return {
          ok: false,
          outcomes: [],
          missingApplicationNumbers: [],
          total: null,
          size: 10,
          current: 1,
          errorClass: 'unknown',
          code: 'SCHEMA_CHANGED',
          message: 'mixed error',
          observedAt: '2026-12-25T09:00:00.000Z',
        }
      },
      async queryPayableFees(appNo) {
        if (appNo === appNos[1]) {
          return {
            applicationNumber: appNo,
            outcome: 'invalid_number',
            fees: [],
            message: '业务类型错误',
            errorClass: 'non_retryable',
            observedAt: '2026-12-25T09:00:00.000Z',
            evidenceRef: 'ev-bad',
          }
        }
        return {
          applicationNumber: appNo,
          outcome: 'no_payable_record',
          fees: [],
          message: '无应缴费',
          observedAt: '2026-12-25T09:00:00.000Z',
          evidenceRef: 'ev-ok',
        }
      },
    }
    const updated = await runAnnuityVerificationTask(task, client)
    expect(updated.status).toBe('PARTIAL')
    expect(updated.resultsByAppNo[appNos[0]].executionStatus).toBe('SUCCEEDED')
    expect(updated.resultsByAppNo[appNos[1]].executionStatus).toBe('FAILED')
    expect(updated.resultsByAppNo[appNos[2]].executionStatus).toBe('SUCCEEDED')
  })

  it('auto-paginates when total exceeds the first batch response length', async () => {
    const appNos = [makeAppNo(1), makeAppNo(2)]
    const batch = buildIdentityBatch(appNos.map((rawInput, i) => ({ rawInput, source: 'manual' as const, sourceRowIndex: i + 1 })))
    const task: AnnuityVerificationTask = {
      taskId: 'pagination-test',
      schemaVersion: 1,
      ownerScope: 'easy::userA',
      createdAt: '2026-12-25T09:00:00.000Z',
      updatedAt: '2026-12-25T09:00:00.000Z',
      inputSummary: '2 件',
      policy: { mode: 'cnipa_only', annualFeeOnly: false, watchWindowDays: 90, batchSize: 10, saveEvidence: false },
      status: 'QUEUED',
      identities: batch.items,
      resultsByAppNo: {},
      completedAppNos: [],
      pendingAppNos: [...batch.uniqueValidAppNumbers],
      telemetry: { totalQueryMs: 0, requestCount: 0, retryCount: 0, authExpiredCount: 0, exportCount: 0 },
    }
    const pages: number[] = []
    const client: Pick<CnipaPlatformCapabilities, 'queryBatchPayableFees' | 'queryPayableFees'> = {
      async queryBatchPayableFees(_nums, opts) {
        const current = opts?.current ?? 1
        pages.push(current)
        const appNo = appNos[current - 1]
        return {
          ok: true,
          outcomes: appNo ? [{
            applicationNumber: appNo,
            outcome: 'no_payable_record' as const,
            fees: [],
            message: 'ok',
            observedAt: '2026-12-25T09:00:00.000Z',
            evidenceRef: `ev-p${current}`,
          }] : [],
          missingApplicationNumbers: [],
          total: 2,
          size: 1,
          current,
          message: 'ok',
          observedAt: '2026-12-25T09:00:00.000Z',
        }
      },
      async queryPayableFees(appNo) {
        return { applicationNumber: appNo, outcome: 'no_payable_record', fees: [], message: 'ok', observedAt: '2026-12-25T09:00:00.000Z', evidenceRef: 'ev' }
      },
    }
    const updated = await runAnnuityVerificationTask(task, client)
    expect(pages).toEqual([1, 2])
    expect(updated.status).toBe('SUCCEEDED')
    expect(updated.completedAppNos).toHaveLength(2)
  })

  it('prefers cpquery authoritative 费足/未缴 status and excludes paid fees from payableTotal & upcoming risk', async () => {
    const appNo = '2019100111543'
    const batch = buildIdentityBatch([{ rawInput: appNo, source: 'manual', sourceRowIndex: 1 }])
    const task: AnnuityVerificationTask = {
      taskId: 'cpquery-primary',
      schemaVersion: 1,
      ownerScope: 'easy::userA',
      createdAt: '2026-12-25T12:00:00.000Z',
      updatedAt: '2026-12-25T12:00:00.000Z',
      inputSummary: '1 件',
      policy: { mode: 'cnipa_only', annualFeeOnly: true, watchWindowDays: 90, batchSize: 10, saveEvidence: false },
      status: 'QUEUED',
      identities: batch.items,
      resultsByAppNo: {},
      completedAppNos: [],
      pendingAppNos: [appNo],
      telemetry: { totalQueryMs: 0, requestCount: 0, retryCount: 0, authExpiredCount: 0, exportCount: 0 },
    }
    const client: Pick<CnipaPlatformCapabilities, 'queryBatchPayableFees' | 'queryPayableFees' | 'queryCpqueryFees'> = {
      async queryBatchPayableFees() {
        throw new Error('should not fall back to interactive')
      },
      async queryPayableFees() {
        throw new Error('should not fall back to interactive')
      },
      async queryCpqueryFees(no) {
        return {
          applicationNumber: no,
          outcome: 'has_payable',
          dataSource: 'cpquery',
          fees: [
            {
              applicationNumber: no,
              feeTypeRaw: '发明专利第9年年费',
              feeCode: '00010126',
              payableAmount: '300',
              currency: 'CNY',
              dueDate: '2027-02-15',
              remark: '费足',
              paymentStatus: 'PAID',
              paidAmount: '300',
              actualPaymentDate: '2026-12-18',
            },
            {
              applicationNumber: no,
              feeTypeRaw: '发明专利第10年年费',
              feeCode: null,
              payableAmount: '600',
              currency: 'CNY',
              dueDate: '2028-02-07',
              remark: '未缴',
              paymentStatus: 'UNPAID',
            },
          ],
          message: '审查信息查询核验：待缴 1 笔 / 已缴 1 笔',
          observedAt: '2026-12-25T12:00:00.000Z',
          evidenceRef: 'ev-cpq',
        }
      },
    }

    const updated = await runAnnuityVerificationTask(task, client, {
      asOfDate: '2026-12-25',
      cpqueryDelayMs: 0,
      sleep: async () => {},
    })
    expect(updated.status).toBe('SUCCEEDED')
    const r = updated.resultsByAppNo[appNo]
    expect(r.feeStatus).toBe('UNPAID')
    expect(r.riskStatus).toBe('NORMAL')
    expect(r.nearestDueDate).toBe('2028-02-07')
    expect(r.payableTotal).toBe('600.00')
  })

  it('pauses on cpquery rate limit after 1 retry and preserves completed items', async () => {
    const appNos = [makeAppNo(1), makeAppNo(2)]
    const batch = buildIdentityBatch(appNos.map((rawInput, i) => ({ rawInput, source: 'manual' as const, sourceRowIndex: i + 1 })))
    const task: AnnuityVerificationTask = {
      taskId: 'cpq-ratelimit',
      schemaVersion: 1,
      ownerScope: 'easy::userA',
      createdAt: '2026-12-25T12:00:00.000Z',
      updatedAt: '2026-12-25T12:00:00.000Z',
      inputSummary: '2 件',
      policy: { mode: 'cnipa_only', annualFeeOnly: true, watchWindowDays: 90, batchSize: 10, saveEvidence: false },
      status: 'QUEUED',
      identities: batch.items,
      resultsByAppNo: {},
      completedAppNos: [],
      pendingAppNos: [...batch.uniqueValidAppNumbers],
      telemetry: { totalQueryMs: 0, requestCount: 0, retryCount: 0, authExpiredCount: 0, exportCount: 0 },
    }
    let secondCalls = 0
    const client: Pick<CnipaPlatformCapabilities, 'queryBatchPayableFees' | 'queryPayableFees' | 'queryCpqueryFees'> = {
      async queryBatchPayableFees() {
        throw new Error('unused')
      },
      async queryPayableFees() {
        throw new Error('unused')
      },
      async queryCpqueryFees(no) {
        if (no === appNos[1]) {
          secondCalls += 1
          return {
            applicationNumber: no,
            outcome: 'rate_limited',
            dataSource: 'cpquery',
            fees: [],
            message: 'HTTP 400',
            errorClass: 'retryable',
            observedAt: '2026-12-25T12:00:00.000Z',
            evidenceRef: 'ev-rl',
          }
        }
        return {
          applicationNumber: no,
          outcome: 'all_paid',
          dataSource: 'cpquery',
          fees: [
            {
              applicationNumber: no,
              feeTypeRaw: '发明专利第9年年费',
              feeCode: null,
              payableAmount: '300',
              currency: 'CNY',
              dueDate: '2027-02-15',
              remark: '费足',
              paymentStatus: 'PAID',
              paidAmount: '300',
              actualPaymentDate: '2026-12-18',
            },
          ],
          message: '费足',
          observedAt: '2026-12-25T12:00:00.000Z',
          evidenceRef: 'ev-paid',
        }
      },
    }

    const paused = await runAnnuityVerificationTask(task, client, {
      asOfDate: '2026-12-25',
      cpqueryDelayMs: 0,
      sleep: async () => {},
    })
    expect(secondCalls).toBe(7)
    expect(paused.status).toBe('PAUSED')
    expect(paused.completedAppNos).toEqual([appNos[0]])
    expect(paused.resultsByAppNo[appNos[0]].feeStatus).toBe('PAID')
    expect(paused.resultsByAppNo[appNos[1]].errorCode).toBe('rate_limited')
  })

  it('auto-recovers from transient rate_limited errors using token bucket backoff without pausing', async () => {
    const appNos = [makeAppNo(20), makeAppNo(21)]
    const batch = buildIdentityBatch(appNos.map((rawInput, i) => ({ rawInput, source: 'manual' as const, sourceRowIndex: i + 1 })))
    const task: AnnuityVerificationTask = {
      taskId: 'cpquery-autorecover',
      schemaVersion: 1,
      ownerScope: 'easy::userA',
      createdAt: '2026-12-31T03:00:00.000Z',
      updatedAt: '2026-12-31T03:00:00.000Z',
      inputSummary: '2 件',
      policy: { mode: 'cnipa_only', annualFeeOnly: true, watchWindowDays: 90, batchSize: 10, saveEvidence: false },
      status: 'QUEUED',
      identities: batch.items,
      resultsByAppNo: {},
      completedAppNos: [],
      pendingAppNos: [...batch.uniqueValidAppNumbers],
      telemetry: { totalQueryMs: 0, requestCount: 0, retryCount: 0, authExpiredCount: 0, exportCount: 0 },
    }
    let secondAttempts = 0
    const waitedAttempts: number[] = []
    const client: Pick<CnipaPlatformCapabilities, 'queryBatchPayableFees' | 'queryPayableFees' | 'queryCpqueryFees'> = {
      async queryBatchPayableFees() {
        throw new Error('unused')
      },
      async queryPayableFees() {
        throw new Error('unused')
      },
      async queryCpqueryFees(no) {
        if (no === appNos[1] && secondAttempts < 2) {
          secondAttempts += 1
          return {
            applicationNumber: no,
            outcome: 'rate_limited',
            dataSource: 'cpquery',
            fees: [],
            message: 'HTTP 400',
            errorClass: 'retryable',
            observedAt: '2026-12-31T03:00:00.000Z',
            evidenceRef: `ev-rl-${secondAttempts}`,
          }
        }
        return {
          applicationNumber: no,
          outcome: 'no_payable_record',
          dataSource: 'cpquery',
          fees: [],
          message: '无应缴记录',
          observedAt: '2026-12-31T03:00:00.000Z',
          evidenceRef: 'ev-ok',
        }
      },
    }

    const done = await runAnnuityVerificationTask(task, client, {
      asOfDate: '2026-12-31',
      cpqueryDelayMs: 0,
      sleep: async () => {},
      onRateLimitWait: info => waitedAttempts.push(info.attempt),
    })
    expect(done.status).toBe('SUCCEEDED')
    expect(waitedAttempts).toEqual([1, 2])
    expect(done.completedAppNos).toEqual(appNos)
    expect(done.pendingAppNos).toEqual([])
  })
})

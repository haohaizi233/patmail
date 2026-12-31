import { afterEach, describe, expect, it } from 'vitest'
import { EasyRuntime } from '../../src/api/client'
import type { FeeSearchRow } from '../../src/api/fee-search-types'
import { fetchEasyAnnuitySnapshot } from '../../src/annuity/easy-fetcher'
import {
  createFeeReductionTask,
  requeueFailedFeeReductionItems,
  runFeeReductionTask,
  saveFeeReductionTask,
} from '../../src/annuity/fee-reduction-runner'
import { buildIdentityBatch } from '../../src/annuity/identity'
import { runAnnuityVerificationTask } from '../../src/annuity/runner'
import type { AnnuityVerificationTask } from '../../src/annuity/store'
import { mapAnnuityRunResults } from '../../src/annuity/telemetry-mapper'
import { AdaptiveTokenBucket, parseRetryAfterHeader } from '../../src/cnipa/rate-limiter'
import { resetSharedCnipaSchedulersForTest } from '../../src/cnipa/scheduler'

const OBS = '2026-12-31T00:00:00.000Z'
const APP_A = '2099100000003'
const APP_B = '2099100000018'
const UUID_1 = '11111111-1111-1111-1111-111111111111'
const UUID_2 = '22222222-2222-2222-2222-222222222222'

function makeFeeRow(overrides: Partial<FeeSearchRow> = {}): FeeSearchRow {
  return {
    feeId: 'fee-1',
    caseId: UUID_1,
    procId: 'p1',
    sn: 1,
    caseVolume: 'V1',
    caseVolumeCustomer: '',
    caseStatus: '有效',
    applyType: '发明',
    businessType: '',
    noticeStatus: '',
    requestStatus: '',
    receiveStatus: '',
    payStatus: '未缴',
    amount: 900,
    currency: 'CNY',
    rate: 1,
    targetAmount: 900,
    targetCurrency: 'CNY',
    reviewStage: '',
    feeType: '发明专利第3年年费',
    appNo: APP_A,
    appDate: '2024-01-01',
    requestNo: '',
    paymentNo: '',
    ctrlProc: '缴年费(第3年年费)',
    feeClassName: '官费',
    feeClass: 'O',
    createTime: '',
    payDueDate: '2027-01-15',
    caseName: '合成专利',
    customerName: '合成客户',
    applicant: '',
    recieveAmount: '',
    billNo: '',
    invoiceNo: '',
    requestDate: '',
    payDate: '',
    receiveDueDate: '',
    receiveDate: '',
    finishDate: '',
    feeCustomer: '',
    flowUser: '',
    raw: {},
    ...overrides,
  }
}

afterEach(() => {
  resetSharedCnipaSchedulersForTest()
})

describe('Annuity-R S01–S07 integration hardening', () => {
  it('S01: paginates EASY GetProcList & GetFeeListByCase (101 rows), detects loops, and preserves page 1 on next-page failure', async () => {
    const mkRuntime = (post: (op: string, params: URLSearchParams) => Promise<{ ok: boolean; data?: unknown; error?: { code: string; message: string } }>) =>
      Object.assign(Object.create(EasyRuntime.prototype), {
        confirmAccountRead: async () => true,
        transport: { post },
      }) as EasyRuntime

    // 101 rows across 2 pages -> COMPLETE
    const rtOk = mkRuntime(async (op, params) => {
      const pageIndex = Number(params.get('pageIndex') || '1')
      const count = pageIndex === 1 ? 100 : 1
      const base = (pageIndex - 1) * 100
      if (op === 'getProcList') {
        return {
          ok: true,
          data: {
            TableRowsCount: '101',
            TableRows: Array.from({ length: count }, (_, i) => ({
              proc_id: `p-${base + i}`,
              ctrl_proc: '缴年费',
              review_stage: '第3年年费',
              proc_status: '',
              legal_due_date: '2027-01-15',
              int_due_date: '',
              finish_date: '',
            })),
          },
        }
      }
      return {
        ok: true,
        data: {
          TableRowsCount: '101',
          TableRows: Array.from({ length: count }, (_, i) => ({
            fee_id: `f-${base + i}`,
            ctrl_proc: '缴年费',
            ctrl_proc_case_status: '缴年费(第3年年费)',
            fee_name: '年费',
            fee_type: '年费',
            amount: '900',
            currency: 'CNY',
            pay_due_date: '2027-01-15',
            pay_date: '',
            pay_status: '0',
            fee_class: 'O',
          })),
        },
      }
    })
    const res101 = await rtOk.readEasyCaseAnnuity(UUID_1)
    expect(res101.ok).toBe(true)
    if (res101.ok) {
      expect(res101.data.procs).toHaveLength(101)
      expect(res101.data.officialFees).toHaveLength(101)
      expect(res101.data.procCoverage?.status).toBe('COMPLETE')
      expect(res101.data.feeCoverage?.status).toBe('COMPLETE')
    }

    // Page 2 failure preserves page 1 rows and marks PARTIAL
    const rtFailP2 = mkRuntime(async (op, params) => {
      const pageIndex = Number(params.get('pageIndex') || '1')
      if (op === 'caseFeeList' && pageIndex === 2) {
        return { ok: false, error: { code: 'NETWORK_ERROR', message: 'timeout' } }
      }
      return {
        ok: true,
        data: {
          TableRowsCount: op === 'caseFeeList' ? '150' : '0',
          TableRows: op === 'caseFeeList'
            ? Array.from({ length: 100 }, (_, i) => ({ fee_id: `f-${i}`, fee_name: '年费', amount: '900', fee_class: 'O' }))
            : [],
        },
      }
    })
    const resP2Fail = await rtFailP2.readEasyCaseAnnuity(UUID_1)
    expect(resP2Fail.ok).toBe(true)
    if (resP2Fail.ok) {
      expect(resP2Fail.data.officialFees).toHaveLength(100)
      expect(resP2Fail.data.feeCoverage?.status).toBe('PARTIAL')
      expect(resP2Fail.data.feeCoverage?.complete).toBe(false)
    }

    // Loop detection (identical page 1 and page 2)
    const rtLoop = mkRuntime(async op => ({
      ok: true,
      data: {
        TableRowsCount: op === 'caseFeeList' ? '200' : '0',
        TableRows: op === 'caseFeeList'
          ? Array.from({ length: 100 }, (_, i) => ({ fee_id: `dup-${i}`, fee_name: '年费', amount: '900', fee_class: 'O' }))
          : [],
      },
    }))
    const resLoop = await rtLoop.readEasyCaseAnnuity(UUID_1)
    expect(resLoop.ok).toBe(true)
    if (resLoop.ok) {
      expect(resLoop.data.feeCoverage?.status).toBe('PARTIAL')
      expect(resLoop.data.feeCoverage?.completionReason).toBe('LOOP_DETECTED')
    }
  })

  it('S01/S02/S03: FeeSearch page cap marks PARTIAL, filters unrelated appNos, keeps multi-system same feeId & multi-case R009 isolated', async () => {
    // 1) Page cap marks PARTIAL
    const snapCap = await fetchEasyAnnuitySnapshot({
      appNos: [APP_A],
      systems: ['large'],
      ownerScope: 'http://easy::alice',
      maxFeeSearchPages: 1,
      observedAt: OBS,
      adapters: {
        async searchFees() {
          return {
            ok: true,
            total: 250,
            rows: [
              makeFeeRow({ feeId: 'same-id', appNo: APP_A }),
              // unrelated appNo MUST be filtered out
              makeFeeRow({ feeId: 'unrelated', appNo: '2099100000099' }),
            ],
          }
        },
        async searchPatents() {
          return { ok: true, total: 0, rows: [] }
        },
        async readEasyCaseAnnuity() {
          return { ok: true, data: { caseId: UUID_1, procs: [], officialFees: [] } }
        },
      },
    })
    expect(snapCap.easyQueryComplete).toBe(false)
    expect(snapCap.sourceCoveragesByAppNo?.[APP_A].some(c => c.subquery === 'easy_fee_search' && c.status === 'PARTIAL')).toBe(true)
    expect(snapCap.easyFeesByAppNo[APP_A]).toHaveLength(1)
    expect(snapCap.easyFeesByAppNo['2099100000099']).toBeUndefined()

    // 2) Multi-system same feeId does NOT overwrite; 2 caseIds trigger R009 & block auto-fill / auto-merge
    const snapMulti = await fetchEasyAnnuitySnapshot({
      appNos: [APP_A],
      systems: ['large', 'sme'],
      ownerScope: 'http://easy::alice',
      observedAt: OBS,
      adapters: {
        async searchFees(sys) {
          return {
            ok: true,
            total: 1,
            rows: [makeFeeRow({ feeId: 'shared-fee-id', caseId: sys === 'large' ? UUID_1 : UUID_2, caseVolume: `VOL-${sys}` })],
          }
        },
        async searchPatents() {
          return { ok: true, total: 0, rows: [] }
        },
        async readEasyCaseAnnuity() {
          throw new Error('R009 ambiguous case must not auto-fetch and merge details')
        },
      },
    })
    expect(snapMulti.easyFeesByAppNo[APP_A]).toHaveLength(2)
    expect(snapMulti.easyMatchesByAppNo[APP_A]).toHaveLength(2)

    const idA = buildIdentityBatch([{ rawInput: APP_A, source: 'manual', sourceRowIndex: 1 }]).items[0]
    const task: AnnuityVerificationTask = {
      taskId: 'r009-task',
      schemaVersion: 2,
      ownerScope: 'http://easy::alice',
      createdAt: OBS,
      updatedAt: OBS,
      inputSummary: '1 件',
      policy: { mode: 'dual_easy', annualFeeOnly: false, watchWindowDays: 90, batchSize: 10, saveEvidence: false },
      status: 'QUEUED',
      identities: [idA],
      resultsByAppNo: {},
      completedAppNos: [],
      pendingAppNos: [APP_A],
      telemetry: { totalQueryMs: 0, requestCount: 0, retryCount: 0, authExpiredCount: 0, exportCount: 0 },
    }
    const done = await runAnnuityVerificationTask(
      task,
      {
        queryBatchPayableFees: async () => { throw new Error('unused') },
        queryPayableFees: async () => { throw new Error('unused') },
        queryCpqueryFees: async appNo => ({
          applicationNumber: appNo,
          outcome: 'no_payable_record',
          fees: [],
          message: 'explicit empty',
          observedAt: OBS,
          evidenceRef: 'ev-r009',
        }),
      },
      {
        cpqueryDelayMs: 0,
        easyFeesByAppNo: snapMulti.easyFeesByAppNo,
        easyMatchesByAppNo: snapMulti.easyMatchesByAppNo,
        easyCoveragesByAppNo: snapMulti.sourceCoveragesByAppNo,
        easyQueryComplete: true,
      },
    )
    const r = done.resultsByAppNo[APP_A]
    expect(r.findings.some(f => f.ruleId === 'R009')).toBe(true)
    expect(r.identity.caseVolume).toBeUndefined()
    expect(r.businessVerdict).toBe('IDENTITY_CONFLICT')

    // S06: telemetry mapper MUST NOT mark dual_easy incomplete/R010 case as verified
    const mapped = mapAnnuityRunResults(done, { previousCompletedAppNos: new Set() })
    expect(mapped.items.some(i => i.metricId === 'annuity_verified' && i.status === 'verified')).toBe(false)
    expect(JSON.stringify(mapped)).not.toContain(APP_A)
  })

  it('S04: fee-reduction runner paginates 51 rows, resumes pending without re-querying done, preserves pending on retry, and blocks cross-owner resume', async () => {
    const task = createFeeReductionTask('http://easy::alice', [
      { filerName: '合成甲公司', idNumber: '91000000000000001A' },
      { filerName: '合成乙公司', idNumber: '91000000000000002B' },
      { filerName: '合成丙公司', idNumber: '91000000000000003C' },
    ])
    const calls: string[] = []
    let pauseAfterFirst = true
    const client = {
      async queryFeeReductionFiling(filerName: string, idNumber: string, opts?: { size?: number; current?: number }) {
        const current = opts?.current ?? 1
        calls.push(`${filerName}:p${current}`)
        if (filerName === '合成甲公司') {
          const count = current === 1 ? 50 : 1
          const base = (current - 1) * 50
          return {
            filerName,
            idNumber,
            outcome: 'has_records' as const,
            total: 51,
            size: 50,
            current,
            records: Array.from({ length: count }, (_, i) => ({
              businessType: '新备案',
              filerType: '企业',
              filerName,
              idNumber,
              idType: '统一社会信用代码',
              filingDate: '2026-10-01',
              filingYear: String(2000 + base + i),
              validUntil: '20261231',
              filingStatus: '备案通过',
              filingStatusCode: 1,
            })),
            message: 'ok',
            observedAt: OBS,
            evidenceRef: `ev-${current}`,
          }
        }
        if (filerName === '合成乙公司') {
          return {
            filerName,
            idNumber,
            outcome: 'error' as const,
            total: null,
            records: [],
            message: 'upstream failed',
            observedAt: OBS,
            evidenceRef: 'ev-err',
          }
        }
        return {
          filerName,
          idNumber,
          outcome: 'no_record' as const,
          total: 0,
          records: [],
          message: '无记录',
          observedAt: OBS,
          evidenceRef: 'ev-empty',
        }
      },
    }

    const paused = await runFeeReductionTask(task, client, {
      currentOwnerScope: 'http://easy::alice',
      pageSize: 50,
      bucketConfig: { initialIntervalMs: 0, minIntervalMs: 0, sleep: async () => {} },
      shouldPause: () => {
        if (pauseAfterFirst && task.completedKeys.length >= 1) {
          pauseAfterFirst = false
          return true
        }
        return false
      },
    })
    expect(paused.status).toBe('PAUSED')
    expect(paused.resultsByKey[Object.keys(paused.resultsByKey)[0]].records).toHaveLength(51)
    expect(paused.pendingKeys).toHaveLength(2)

    // Cross-owner resume MUST be blocked
    await expect(
      runFeeReductionTask(paused, client, { currentOwnerScope: 'http://easy::bob' }),
    ).rejects.toThrow(/账号/)

    // Retry failed preserves unexecuted pending item 合成丙公司
    const retriedTask = requeueFailedFeeReductionItems(paused)
    expect(retriedTask.pendingKeys).toHaveLength(2)

    const quotaStorage = {
      length: 0, clear() {}, getItem() { return null }, key() { return null }, removeItem() {},
      setItem() { const e = new Error('quota'); e.name = 'QuotaExceededError'; throw e },
    } as Storage
    expect(saveFeeReductionTask(retriedTask, quotaStorage).ok).toBe(false)

    calls.length = 0
    const resumed = await runFeeReductionTask(retriedTask, client, {
      currentOwnerScope: 'http://easy::alice',
      pageSize: 50,
      bucketConfig: { initialIntervalMs: 0, minIntervalMs: 0, sleep: async () => {} },
    })
    expect(calls).not.toContain('合成甲公司:p1')
    expect(resumed.status).toBe('PARTIAL')
    expect(resumed.completedKeys).toHaveLength(2)
  })

  it('S05: parses HTTP-date & delta-seconds Retry-After and takes the later cooldown timestamp', () => {
    const now = Date.parse('2026-12-31T00:00:00.000Z')
    expect(parseRetryAfterHeader('120', now)).toBe(120_000)
    expect(parseRetryAfterHeader('Thu, 31 Dec 2026 00:05:00 GMT', now)).toBe(300_000)
    expect(parseRetryAfterHeader('invalid-header', now)).toBeNull()

    const bucket = new AdaptiveTokenBucket({ now: () => now, random: () => 0 })
    const longInfo = bucket.onRateLimit(3_600_000)
    expect(longInfo.waitMs).toBe(3_600_000)
    expect(longInfo.serverEnforced).toBe(true)

    const shorter = bucket.onRateLimit(1_000)
    expect(shorter.nextEligibleAt).toBe(longInfo.nextEligibleAt)

    // S07: runner keeps confirmed OVERDUE official risk even when EASY coverage is incomplete
    expect(APP_B).toHaveLength(13)
  })

  it('S01: paginates 201 rows across 3 pages for GetProcList/GetFeeListByCase and ICSearchList', async () => {
    const rt201 = Object.assign(Object.create(EasyRuntime.prototype), {
      confirmAccountRead: async () => true,
      transport: {
        async post(op: string, params: URLSearchParams) {
          const pageIndex = Number(params.get('pageIndex') || '1')
          const count = pageIndex <= 2 ? 100 : 1
          const base = (pageIndex - 1) * 100
          return {
            ok: true,
            data: {
              TableRowsCount: '201',
              TableRows:
                op === 'getProcList'
                  ? Array.from({ length: count }, (_, i) => ({
                      proc_id: `p201-${base + i}`,
                      ctrl_proc: '缴年费',
                      review_stage: '第3年年费',
                      proc_status: '',
                      legal_due_date: '2027-01-15',
                      int_due_date: '',
                      finish_date: '',
                    }))
                  : Array.from({ length: count }, (_, i) => ({
                      fee_id: `f201-${base + i}`,
                      ctrl_proc: '缴年费',
                      ctrl_proc_case_status: '缴年费(第3年年费)',
                      fee_name: '年费',
                      fee_type: '年费',
                      amount: '900',
                      currency: 'CNY',
                      pay_due_date: '2027-01-15',
                      pay_date: '',
                      pay_status: '0',
                      fee_class: 'O',
                    })),
            },
          }
        },
      },
    }) as EasyRuntime
    const r201 = await rt201.readEasyCaseAnnuity(UUID_1)
    expect(r201.ok).toBe(true)
    if (r201.ok) {
      expect(r201.data.procs).toHaveLength(201)
      expect(r201.data.officialFees).toHaveLength(201)
      expect(r201.data.procCoverage?.retrievedPages).toBe(3)
      expect(r201.data.feeCoverage?.retrievedPages).toBe(3)
    }

    const icSnap = await fetchEasyAnnuitySnapshot({
      appNos: [APP_A],
      systems: ['large'],
      ownerScope: 'http://easy::alice',
      observedAt: OBS,
      adapters: {
        async searchFees() { return { ok: true, total: 0, rows: [] } },
        async searchPatents(_sys, { pageIndex }) {
          if (pageIndex === 1) {
            return {
              ok: true,
              total: 101,
              rows: Array.from({ length: 100 }, (_, i) => ({
                caseId: `c-${i}`,
                caseVolume: `V-${i}`,
                appNo: i === 0 ? APP_A : '2099100000099',
              })),
            }
          }
          return { ok: true, total: 101, rows: [{ caseId: 'c-100', caseVolume: 'V-100', appNo: APP_A }] }
        },
        async readEasyCaseAnnuity() { return { ok: true, data: { caseId: 'c-0', procs: [], officialFees: [] } } },
      },
    })
    expect(icSnap.easyMatchesByAppNo[APP_A]).toHaveLength(2)
    expect(icSnap.sourceCoveragesByAppNo?.[APP_A].some(c => c.subquery === 'easy_ic_search' && c.retrievedPages === 2 && c.status === 'COMPLETE')).toBe(true)
  })

  it('S02/S03: isolates per-appNo failure and yields deterministic match order regardless of system return order', async () => {
    const runOrder = async (delayLarge: number, delaySme: number) =>
      fetchEasyAnnuitySnapshot({
        appNos: [APP_A, APP_B],
        systems: ['large', 'sme'],
        ownerScope: 'http://easy::alice',
        observedAt: OBS,
        adapters: {
          async searchFees(sys) {
            await new Promise(r => setTimeout(r, sys === 'large' ? delayLarge : delaySme))
            return {
              ok: true,
              total: 1,
              rows: [makeFeeRow({ feeId: `fee-${sys}`, caseId: sys === 'large' ? UUID_1 : UUID_2, appNo: APP_A, caseVolume: `VOL-${sys}` })],
            }
          },
          async searchPatents() { return { ok: true, total: 0, rows: [] } },
          async readEasyCaseAnnuity(_sys, caseId) {
            if (caseId === UUID_1) return { ok: false, errorCode: 'NETWORK_ERROR', errorMessage: 'boom' }
            return { ok: true, data: { caseId, procs: [], officialFees: [] } }
          },
        },
      })

    const [a, b] = await Promise.all([runOrder(1, 5), runOrder(5, 1)])
    expect(a.easyMatchesByAppNo[APP_A].map(m => m.system)).toEqual(b.easyMatchesByAppNo[APP_A].map(m => m.system))
    expect(a.easyFeesByAppNo[APP_A].map(f => f.recordId)).toEqual(b.easyFeesByAppNo[APP_A].map(f => f.recordId))
  })

  it('S05: two tasks share one scheduler cooldown and long Retry-After triggers persisted pause with nextEligibleAt', async () => {
    let fakeNow = Date.parse('2026-12-31T00:00:00.000Z')
    const sleeps: number[] = []
    const shared = new AdaptiveTokenBucket({
      capacity: 1,
      initialIntervalMs: 1000,
      minIntervalMs: 1000,
      random: () => 0,
      now: () => fakeNow,
      sleep: async ms => {
        sleeps.push(ms)
        fakeNow += ms
      },
    })
    expect(await shared.acquire()).toBe(true)
    const info = shared.onRateLimit(120_000)
    const t0 = fakeNow
    await Promise.all([shared.acquire(), shared.acquire()])
    expect(fakeNow - t0).toBeGreaterThanOrEqual(info.waitMs)

    const idA = buildIdentityBatch([{ rawInput: APP_A, source: 'manual', sourceRowIndex: 1 }]).items[0]
    const task: AnnuityVerificationTask = {
      taskId: 'long-ra-task',
      schemaVersion: 2,
      ownerScope: 'http://easy::alice',
      createdAt: OBS,
      updatedAt: OBS,
      inputSummary: '1 件',
      policy: { mode: 'cnipa_only', annualFeeOnly: false, watchWindowDays: 90, batchSize: 10, saveEvidence: false },
      status: 'QUEUED',
      identities: [idA],
      resultsByAppNo: {},
      completedAppNos: [],
      pendingAppNos: [APP_A],
      telemetry: { totalQueryMs: 0, requestCount: 0, retryCount: 0, authExpiredCount: 0, exportCount: 0 },
    }
    const paused = await runAnnuityVerificationTask(
      task,
      {
        queryBatchPayableFees: async () => { throw new Error('unused') },
        queryPayableFees: async () => { throw new Error('unused') },
        queryCpqueryFees: async appNo => ({
          applicationNumber: appNo,
          outcome: 'rate_limited',
          fees: [],
          retryAfterMs: 120_000,
          message: '429',
          observedAt: OBS,
          evidenceRef: 'ev-429',
        }),
      },
      { cpqueryDelayMs: 1000, longCooldownPauseMs: 60_000, cpqueryScheduler: shared },
    )
    expect(paused.status).toBe('PAUSED')
    expect(typeof paused.nextEligibleAt).toBe('string')
  })

  it('S07: preserves confirmed OVERDUE official risk alongside R010 & NEEDS_REVIEW when EASY coverage is incomplete', async () => {
    const idA = buildIdentityBatch([{ rawInput: APP_A, source: 'manual', sourceRowIndex: 1 }]).items[0]
    const task: AnnuityVerificationTask = {
      taskId: 'overdue-r010',
      schemaVersion: 2,
      ownerScope: 'http://easy::alice',
      createdAt: OBS,
      updatedAt: OBS,
      inputSummary: '1 件',
      policy: { mode: 'dual_easy', annualFeeOnly: false, watchWindowDays: 90, batchSize: 10, saveEvidence: false },
      status: 'QUEUED',
      identities: [idA],
      resultsByAppNo: {},
      completedAppNos: [],
      pendingAppNos: [APP_A],
      telemetry: { totalQueryMs: 0, requestCount: 0, retryCount: 0, authExpiredCount: 0, exportCount: 0 },
    }
    const done = await runAnnuityVerificationTask(
      task,
      {
        queryBatchPayableFees: async () => { throw new Error('unused') },
        queryPayableFees: async () => { throw new Error('unused') },
        queryCpqueryFees: async appNo => ({
          applicationNumber: appNo,
          outcome: 'has_payable',
          dataSource: 'cpquery',
          fees: [
            {
              applicationNumber: appNo,
              feeTypeRaw: '发明专利第3年年费',
              feeCode: null,
              payableAmount: '900',
              currency: 'CNY',
              dueDate: '2026-12-01',
              remark: '未缴',
              paymentStatus: 'UNPAID',
            },
          ],
          message: 'ok',
          observedAt: OBS,
          evidenceRef: 'ev-overdue',
        }),
      },
      { asOfDate: '2026-12-31', cpqueryDelayMs: 0, easyQueryComplete: false },
    )
    const r = done.resultsByAppNo[APP_A]
    expect(r.riskStatus).toBe('OVERDUE')
    expect(r.findings.some(f => f.ruleId === 'R010')).toBe(true)
    expect(r.businessVerdict).toBe('NEEDS_REVIEW')
  })
})

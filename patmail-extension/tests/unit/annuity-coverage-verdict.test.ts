import { describe, expect, it } from 'vitest'
import {
  classifyEasyProcDisposition,
  extractEasyNearestAnnualFee,
  extractFinishedAnnualFeeYears,
  mapEasyCaseOfficialFeeRowToPatentFeeRecord,
} from '../../src/annuity/easy-source'
import { fetchEasyAnnuitySnapshot } from '../../src/annuity/easy-fetcher'
import { sanitizeSpreadsheetCell } from '../../src/annuity/export'
import type { PatentFeeRecord, SourceCoverageRecord } from '../../src/annuity/fee-model'
import { buildIdentityBatch } from '../../src/annuity/identity'
import {
  buildAnnuityOwnerScope,
  canAccessAnnuityTask,
  listAnnuityTasks,
  migrateAnnuityTask,
  saveAnnuityTask,
  type AnnuityCaseResult,
  type AnnuityVerificationTask,
} from '../../src/annuity/store'
import {
  deriveCoverage,
  deriveTaskSummary,
  deriveVerdict,
  selectLatestHistoricalPaidAnnualFee,
  selectNearestPayableAnnualFee,
} from '../../src/annuity/verdict'

const APP_NO = '2099100000003'
const OBS = '2026-12-31T00:00:00.000Z'
const IDENTITY = buildIdentityBatch([{ rawInput: APP_NO, source: 'manual', sourceRowIndex: 1 }]).items[0]

function makeFee(overrides: Partial<PatentFeeRecord> = {}): PatentFeeRecord {
  return {
    recordId: 'f-1',
    applicationNumber: APP_NO,
    source: 'CNIPA',
    feeType: '第3年年费',
    feeTypeRaw: '第3年年费',
    feeCategory: 'ANNUAL_FEE',
    patentYear: 3,
    payableAmount: '900.00',
    paidAmount: null,
    surchargeAmount: null,
    currency: 'CNY',
    normalDueDate: '2027-01-15',
    additionalPaymentDueDate: null,
    actualPaymentDate: null,
    paymentStatus: 'UNPAID',
    sourceRecordId: null,
    isAgencyFee: false,
    observedAt: OBS,
    evidenceRef: 'ev-1',
    parserVersion: 'test',
    ...overrides,
  }
}

function makeCoverage(overrides: Partial<SourceCoverageRecord> = {}): SourceCoverageRecord {
  return {
    source: 'CNIPA',
    system: 'cpquery',
    subquery: 'cnipa_cpquery_fyxx',
    status: 'COMPLETE',
    requestedPages: 1,
    retrievedPages: 1,
    reportedTotal: 1,
    uniqueRows: 1,
    invalidRows: 0,
    deduplicatedRows: 0,
    completionReason: 'COMPLETE',
    observedAt: OBS,
    evidenceRefs: ['ev-1'],
    ...overrides,
  }
}

function makeResult(overrides: Partial<AnnuityCaseResult> = {}): AnnuityCaseResult {
  return {
    applicationNumber: APP_NO,
    identity: IDENTITY,
    executionStatus: 'SUCCEEDED',
    legalStatus: 'VALID',
    feeStatus: 'UNPAID',
    riskStatus: 'NORMAL',
    cnipaFees: [makeFee()],
    easyFees: [makeFee({ source: 'EASY', recordId: 'e-1' })],
    sourceCoverages: [
      makeCoverage({ source: 'CNIPA', subquery: 'cnipa_cpquery_fyxx' }),
      makeCoverage({ source: 'EASY', system: 'large', subquery: 'easy_fee_search' }),
    ],
    nearestDueDate: '2027-01-15',
    daysToDue: 15,
    payableTotal: '900.00',
    findings: [],
    reconciliationDiffs: [],
    retryCount: 0,
    observedAt: OBS,
    evidenceRefs: ['ev-1'],
    ...overrides,
  }
}

describe('R01/R02 coverage, verdict, payment facts, and storage isolation', () => {
  it.each([
    ['完成', 'COMPLETED', true],
    ['客户自缴', 'CLIENT_SELF_PAID', true],
    ['放弃', 'ABANDONED', false],
    ['已放弃', 'ABANDONED', false],
    ['终结', 'TERMINATED', false],
    ['', 'OPEN', false],
  ] as const)('classifies EASY procStatus "%s" as %s and only includes closed non-abandoned years', (procStatus, expected, included) => {
    const proc = {
      procId: 'p1',
      ctrlProc: '缴年费',
      reviewStage: '第3年年费',
      procStatus,
      legalDueDate: '2027-01-15',
      intDueDate: '',
      finishDate: procStatus ? '2026-12-01' : '',
    }
    expect(classifyEasyProcDisposition(proc)).toBe(expected)
    expect(extractFinishedAnnualFeeYears([proc]).has(3)).toBe(included)

    // Regardless of proc disposition, explicit unpaid official fee MUST remain UNPAID
    const fee = mapEasyCaseOfficialFeeRowToPatentFeeRecord(
      APP_NO,
      {
        feeId: 'f1',
        ctrlProc: '缴年费',
        ctrlProcCaseStatus: '缴年费(第3年年费)',
        feeName: '年费',
        feeType: '年费',
        amount: '900',
        currency: 'CNY',
        payDueDate: '2027-01-15',
        payDate: '',
        payStatus: '未缴',
        feeClass: 'O',
      },
      OBS,
      'large',
      extractFinishedAnnualFeeYears([proc]),
    )
    expect(fee?.paymentStatus).toBe('UNPAID')
  })

  it('flags ambiguous same-year EASY official fees instead of blindly picking first', () => {
    const res = extractEasyNearestAnnualFee(
      [
        {
          procId: 'p1',
          ctrlProc: '缴年费',
          reviewStage: '第3年年费',
          procStatus: '',
          legalDueDate: '2027-01-15',
          intDueDate: '',
          finishDate: '',
        },
      ],
      [
        {
          feeId: 'f1',
          ctrlProc: '缴年费',
          ctrlProcCaseStatus: '缴年费(第3年年费)',
          feeName: '年费',
          feeType: '年费',
          amount: '900',
          currency: 'CNY',
          payDueDate: '2027-01-15',
          payDate: '',
          payStatus: '未缴',
          feeClass: 'O',
        },
        {
          feeId: 'f2',
          ctrlProc: '缴年费',
          ctrlProcCaseStatus: '缴年费(第3年年费)',
          feeName: '年费',
          feeType: '年费',
          amount: '150',
          currency: 'CNY',
          payDueDate: '2027-01-15',
          payDate: '',
          payStatus: '未缴',
          feeClass: 'O',
        },
      ],
    )
    expect(res?.ambiguous).toBe(true)
    expect(res?.amount).toBeNull()
  })

  it('separates payable selection, unknown statuses, surcharges, and latest historical paid fee', () => {
    const fees = [
      makeFee({ recordId: 'hist', patentYear: 2, paymentStatus: 'PAID', paidAmount: '600.00', normalDueDate: '2026-01-15' }),
      makeFee({ recordId: 'sur', feeCategory: 'SURCHARGE', feeType: '年费滞纳金', normalDueDate: '2026-12-20', payableAmount: '150.00' }),
      makeFee({ recordId: 'unk', patentYear: 4, paymentStatus: 'UNKNOWN', normalDueDate: '2028-01-15' }),
      makeFee({ recordId: 'pay3', patentYear: 3, paymentStatus: 'UNPAID', normalDueDate: '2027-01-15', payableAmount: '900.00' }),
    ]
    const sel = selectNearestPayableAnnualFee(fees)
    expect(sel.selected?.recordId).toBe('pay3')
    expect(sel.surcharges.map(s => s.recordId)).toEqual(['sur'])
    expect(sel.unknownCandidates.map(u => u.recordId)).toEqual(['unk'])
    expect(selectLatestHistoricalPaidAnnualFee(fees)?.recordId).toBe('hist')
  })

  it('parameterizes deriveCoverage and deriveVerdict across complete, partial, currency mismatch, and legacy cases', () => {
    expect(deriveVerdict(makeResult(), 'dual_easy').verdict).toBe('MATCHED')
    expect(deriveVerdict(makeResult(), 'dual_easy').label).toBe('【正常】')

    const partial = makeResult({
      sourceCoverages: [
        makeCoverage({ source: 'CNIPA', status: 'COMPLETE' }),
        makeCoverage({ source: 'EASY', system: 'large', subquery: 'easy_fee_search', status: 'PARTIAL' }),
      ],
    })
    expect(deriveCoverage(partial, 'dual_easy').complete).toBe(false)
    expect(deriveVerdict(partial, 'dual_easy').verdict).toBe('NEEDS_REVIEW')
    expect(deriveCoverage(partial, 'cnipa_only').complete).toBe(true)

    const currencyMismatch = makeResult({
      easyFees: [makeFee({ source: 'EASY', recordId: 'e-usd', currency: 'USD' })],
    })
    expect(deriveVerdict(currencyMismatch, 'dual_easy').verdict).toBe('MISMATCH')
    expect(deriveVerdict(currencyMismatch, 'dual_easy').label).toContain('币种不一致')

    const missingAmount = makeResult({
      easyFees: [makeFee({ source: 'EASY', recordId: 'e-null', payableAmount: null })],
    })
    expect(deriveVerdict(missingAmount, 'dual_easy').verdict).toBe('NEEDS_REVIEW')

    const migrated = migrateAnnuityTask({
      taskId: 'legacy-1',
      schemaVersion: 1,
      ownerScope: 'http://easy::alice',
      resultsByAppNo: {
        [APP_NO]: {
          ...makeResult(),
          sourceCoverages: undefined,
        },
      },
    })
    expect(migrated?.resultsByAppNo[APP_NO].legacySchema).toBe(true)
  })

  it('returns QUOTA_EXCEEDED error on saveAnnuityTask and enforces ownerScope isolation', () => {
    const scopeA = buildAnnuityOwnerScope('http://easy', 'alice')
    const scopeB = buildAnnuityOwnerScope('http://easy', 'bob')
    const anon = buildAnnuityOwnerScope('http://easy', undefined)
    const task: AnnuityVerificationTask = {
      taskId: 't-iso',
      schemaVersion: 2,
      ownerScope: scopeA,
      createdAt: OBS,
      updatedAt: OBS,
      inputSummary: '1 件',
      policy: { mode: 'dual_easy', annualFeeOnly: false, watchWindowDays: 90, batchSize: 10, saveEvidence: true },
      status: 'PAUSED',
      identities: [IDENTITY],
      resultsByAppNo: { [APP_NO]: makeResult() },
      completedAppNos: [],
      pendingAppNos: [APP_NO],
      telemetry: { totalQueryMs: 0, requestCount: 1, retryCount: 0, authExpiredCount: 0, exportCount: 0 },
    }
    expect(canAccessAnnuityTask(task, scopeA)).toBe(true)
    expect(canAccessAnnuityTask(task, scopeB)).toBe(false)
    expect(canAccessAnnuityTask(task, anon)).toBe(false)

    const quotaStorage = {
      length: 0,
      clear() {},
      getItem() { return null },
      key() { return null },
      removeItem() {},
      setItem() {
        const err = new Error('QuotaExceededError')
        err.name = 'QuotaExceededError'
        throw err
      },
    } as Storage
    const saved = saveAnnuityTask(task, quotaStorage)
    expect(saved.ok).toBe(false)
    if (!saved.ok) expect(saved.code).toBe('QUOTA_EXCEEDED')
    expect(listAnnuityTasks(scopeB, quotaStorage)).toEqual([])
    expect(deriveTaskSummary(task).isPartialTask).toBe(true)
  })

  it('sanitizes formula injection even with leading whitespace/control chars while preserving identifiers', () => {
    expect(sanitizeSpreadsheetCell('   =CMD|"calc"!A0')).toBe("'   =CMD|\"calc\"!A0")
    expect(sanitizeSpreadsheetCell('\t+1+1')).toBe("'\t+1+1")
    expect(sanitizeSpreadsheetCell('\r\n@SUM(A1:A2)')).toBe("'\r\n@SUM(A1:A2)")
    expect(sanitizeSpreadsheetCell('911101053182906931')).toBe('911101053182906931')
    expect(sanitizeSpreadsheetCell('13800138000')).toBe('13800138000')
  })

  it('stops fetchEasyAnnuitySnapshot cleanly when shouldStop returns true', async () => {
    let feeCalls = 0
    const snap = await fetchEasyAnnuitySnapshot({
      appNos: [APP_NO],
      systems: ['large'],
      ownerScope: 'http://easy::tester',
      shouldStop: () => true,
      adapters: {
        searchFees: async () => {
          feeCalls += 1
          return { ok: true, rows: [], total: 0 }
        },
        searchPatents: async () => ({ ok: true, rows: [], total: 0 }),
        readEasyCaseAnnuity: async () => ({ ok: false, errorMessage: 'should not run' }),
      },
    })
    expect(feeCalls).toBe(0)
    expect(snap.easyQueryComplete).toBe(false)
    expect(snap.errors).toContain('已取消或暂停 EASY 预抓取')
  })
})

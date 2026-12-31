import { describe, expect, it } from 'vitest'
import { Uint8ArrayReader, ZipReader } from '@zip.js/zip.js'
import { readXlsxSheets, xlsxBookBytes } from '../../src/customer/xlsx-table'
import {
  buildAnnuityEvidenceZipBytes,
  buildAnnuityWorkbookSheets,
  buildFeeReductionWorkbookSheets,
} from '../../src/annuity/export'
import { filterFeeReductionResultsByYearRange, type FeeReductionCaseResult } from '../../src/annuity/fee-reduction-filing'
import type { PatentFeeRecord } from '../../src/annuity/fee-model'
import { buildIdentityBatch } from '../../src/annuity/identity'
import type { AnnuityCaseResult, AnnuityVerificationTask } from '../../src/annuity/store'

const OBS = '2026-12-31T08:00:00.000Z'

function makeFee(appNo: string, overrides: Partial<PatentFeeRecord> = {}): PatentFeeRecord {
  return {
    recordId: `${appNo}-f1`,
    applicationNumber: appNo,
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

describe('R06 byte-level XLSX export and sanitized evidence ZIP verification', () => {
  it('round-trips Sheet 1/2/3/Overview/Cases/Failed rows from real XLSX bytes and preserves A09-A12 & R009 semantics', async () => {
    const appOk = '2099100000003'
    const appMissingAmt = '2099100000018'
    const appR009 = '2099100000026'
    const appPending = '2099100000034'

    const ids = buildIdentityBatch([
      { rawInput: appOk, source: 'manual', sourceRowIndex: 1, caseVolume: 'V-OK' },
      { rawInput: appMissingAmt, source: 'manual', sourceRowIndex: 2, caseVolume: 'V-MISS' },
      { rawInput: appR009, source: 'manual', sourceRowIndex: 3 },
      { rawInput: appPending, source: 'manual', sourceRowIndex: 4 },
    ]).items

    const results: Record<string, AnnuityCaseResult> = {
      [appOk]: {
        applicationNumber: appOk,
        identity: ids[0],
        executionStatus: 'SUCCEEDED',
        legalStatus: 'VALID',
        feeStatus: 'UNPAID',
        riskStatus: 'NORMAL',
        cnipaFees: [
          makeFee(appOk, { recordId: 'hist', feeType: '第2年年费', feeTypeRaw: '第2年年费', patentYear: 2, paymentStatus: 'PAID', paidAmount: '600.00', payableAmount: null, normalDueDate: '2026-01-15' }),
          makeFee(appOk, { recordId: 'sur', feeCategory: 'SURCHARGE', feeType: '年费滞纳金', feeTypeRaw: '年费滞纳金', payableAmount: '150.00', normalDueDate: '2026-12-20' }),
          makeFee(appOk, { recordId: 'cur', patentYear: 3, payableAmount: '900.00', normalDueDate: '2027-01-15' }),
        ],
        easyFees: [makeFee(appOk, { recordId: 'e-cur', source: 'EASY', patentYear: 3, payableAmount: '900.00' })],
        sourceCoverages: [
          { source: 'CNIPA', system: 'cpquery', subquery: 'cnipa_cpquery_fyxx', status: 'COMPLETE', requestedPages: 1, retrievedPages: 1, reportedTotal: 3, uniqueRows: 3, invalidRows: 0, deduplicatedRows: 0, completionReason: 'COMPLETE', observedAt: OBS, evidenceRefs: [] },
          { source: 'EASY', system: 'large', subquery: 'easy_fee_search', status: 'COMPLETE', requestedPages: 1, retrievedPages: 1, reportedTotal: 1, uniqueRows: 1, invalidRows: 0, deduplicatedRows: 0, completionReason: 'COMPLETE', observedAt: OBS, evidenceRefs: [] },
        ],
        nearestDueDate: '2027-01-15',
        daysToDue: 15,
        payableTotal: '900.00',
        findings: [],
        reconciliationDiffs: [],
        retryCount: 0,
        observedAt: OBS,
        evidenceRefs: [],
      },
      [appMissingAmt]: {
        applicationNumber: appMissingAmt,
        identity: ids[1],
        executionStatus: 'SUCCEEDED',
        legalStatus: 'VALID',
        feeStatus: 'UNPAID',
        riskStatus: 'MANUAL_REVIEW_REQUIRED',
        cnipaFees: [makeFee(appMissingAmt)],
        easyFees: [makeFee(appMissingAmt, { source: 'EASY', payableAmount: null })],
        sourceCoverages: [
          { source: 'CNIPA', system: 'cpquery', subquery: 'cnipa_cpquery_fyxx', status: 'COMPLETE', requestedPages: 1, retrievedPages: 1, reportedTotal: 1, uniqueRows: 1, invalidRows: 0, deduplicatedRows: 0, completionReason: 'COMPLETE', observedAt: OBS, evidenceRefs: [] },
          { source: 'EASY', system: 'large', subquery: 'easy_fee_search', status: 'COMPLETE', requestedPages: 1, retrievedPages: 1, reportedTotal: 1, uniqueRows: 1, invalidRows: 0, deduplicatedRows: 0, completionReason: 'COMPLETE', observedAt: OBS, evidenceRefs: [] },
        ],
        nearestDueDate: '2027-01-15',
        daysToDue: 15,
        payableTotal: '900.00',
        findings: [],
        reconciliationDiffs: [],
        retryCount: 0,
        observedAt: OBS,
        evidenceRefs: [],
      },
      [appR009]: {
        applicationNumber: appR009,
        identity: ids[2],
        executionStatus: 'SUCCEEDED',
        legalStatus: 'VALID',
        feeStatus: 'NO_PAYABLE_RECORD',
        riskStatus: 'RECONCILIATION_CONFLICT',
        cnipaFees: [],
        easyFees: [],
        easyCaseMatches: [
          { easyCaseId: 'c1', caseVolume: 'V1', system: 'large' },
          { easyCaseId: 'c2', caseVolume: 'V2', system: 'sme' },
        ],
        sourceCoverages: [
          { source: 'CNIPA', system: 'cpquery', subquery: 'cnipa_cpquery_fyxx', status: 'EXPLICIT_EMPTY', requestedPages: 1, retrievedPages: 1, reportedTotal: 0, uniqueRows: 0, invalidRows: 0, deduplicatedRows: 0, completionReason: 'EXPLICIT_EMPTY', observedAt: OBS, evidenceRefs: [] },
          { source: 'EASY', system: 'large', subquery: 'easy_fee_search', status: 'EXPLICIT_EMPTY', requestedPages: 1, retrievedPages: 1, reportedTotal: 0, uniqueRows: 0, invalidRows: 0, deduplicatedRows: 0, completionReason: 'EXPLICIT_EMPTY', observedAt: OBS, evidenceRefs: [] },
        ],
        nearestDueDate: null,
        daysToDue: null,
        payableTotal: null,
        findings: [{
          findingId: 'r009-1',
          applicationNumber: appR009,
          ruleId: 'R009',
          ruleVersion: 'v1',
          severity: 'P1',
          title: '多案卷冲突',
          description: '冲突',
          evidenceRefs: [],
          sourceFacts: {},
          confidence: 'CONFIRMED',
          recommendedAction: '人工确认',
          detectedAt: OBS,
        }],
        reconciliationDiffs: [],
        retryCount: 0,
        observedAt: OBS,
        evidenceRefs: [],
      },
    }

    const task: AnnuityVerificationTask = {
      taskId: 'export-byte-test',
      schemaVersion: 2,
      ownerScope: 'http://easy::tester',
      createdAt: OBS,
      updatedAt: OBS,
      inputSummary: '4 件',
      policy: { mode: 'dual_easy', annualFeeOnly: false, watchWindowDays: 90, batchSize: 10, saveEvidence: true },
      status: 'PAUSED',
      identities: ids,
      resultsByAppNo: results,
      completedAppNos: [appOk, appMissingAmt, appR009],
      pendingAppNos: [appPending],
      telemetry: { totalQueryMs: 50, requestCount: 4, retryCount: 0, authExpiredCount: 0, exportCount: 0 },
    }

    const bytes = xlsxBookBytes(buildAnnuityWorkbookSheets(task, undefined, { scopeLabel: '全量(3/4)', asOfDate: '2026-12-31' }))
    const parsedSheets = await readXlsxSheets(bytes)
    const listSheet = parsedSheets.find(s => s.name === '知易通年费核查清单')!
    const summarySheet = parsedSheets.find(s => s.name === '核查概览')!
    const casesSheet = parsedSheets.find(s => s.name === '案件总表')!
    const failSheet = parsedSheets.find(s => s.name === '查询失败')!

    // A10: nearest annual fee excludes earlier surcharge
    expect(listSheet.rows[1][9]).toBe('第3年年费')
    expect(listSheet.rows[1][17]).toBe('【正常】')
    // A09: missing EASY amount MUST NOT be 【正常】
    expect(listSheet.rows[2][17]).toContain('待核查')
    // S03: R009 MUST NOT be 【正常】
    expect(listSheet.rows[3][17]).toContain('多案卷冲突')
    // Appended surcharge columns exist at indices 18, 19, 20
    expect(listSheet.rows[0].slice(18, 21)).toEqual(['当前应缴滞纳金', '当前应缴总计（含滞纳金）', '应缴滞纳金明细'])
    expect(listSheet.rows[1][18]).toBe('150.00')
    expect(listSheet.rows[1][20]).toContain('年费滞纳金:150.00')

    // Partial task banner present in 核查概览
    expect(summarySheet.rows.some(r => r[0] === '完整性警告' && r[1].includes('部分核查'))).toBe(true)
    expect(summarySheet.rows.some(r => r[0] === '导出范围' && r[1] === '全量(3/4)')).toBe(true)

    // 案件总表 separates latest historical paid and surcharge
    expect(casesSheet.rows[1][15]).toContain('第2年年费')
    expect(casesSheet.rows[1][16]).toContain('年费滞纳金')

    // 查询失败 includes pending unexecuted items
    expect(failSheet.rows.some(r => r[1] === appPending && r[3].includes('未执行'))).toBe(true)

    // Evidence ZIP contains no secrets or tokens
    const zipBytes = await buildAnnuityEvidenceZipBytes(task)
    const reader = new ZipReader(new Uint8ArrayReader(zipBytes), { useWebWorkers: false })
    const entries = await reader.getEntries()
    const indexEntry = entries.find(e => e.filename === 'evidence-index.json')!
    const recordsEntry = entries.find(e => e.filename === 'sanitized-fee-records.json')!
    const TextWriterCtor = (await import('@zip.js/zip.js')).TextWriter
    const indexJson = JSON.parse(
      await (!indexEntry.directory && indexEntry.getData ? indexEntry.getData(new TextWriterCtor()) : Promise.resolve('{}')),
    ) as { isPartialTask: boolean; counts: { pending: number } }
    const recordsJsonText = await (!recordsEntry.directory && recordsEntry.getData ? recordsEntry.getData(new TextWriterCtor()) : Promise.resolve(''))
    await reader.close()

    expect(indexJson.isPartialTask).toBe(true)
    expect(indexJson.counts.pending).toBe(1)
    expect(recordsJsonText).toContain('"surchargeSchedule"')
    expect(recordsJsonText).not.toMatch(/cookie|authorization|public-token|access_token/i)
  })

  it('round-trips Table 2 fee-reduction workbook bytes keeping parse_error distinct from no_record', async () => {
    const sheets = buildFeeReductionWorkbookSheets([
      {
        key: 'k-err',
        filerName: '合成示例公司',
        idNumber: '91000000000000000X',
        executionStatus: 'UNKNOWN',
        outcome: 'parse_error',
        records: [],
        errorMessage: '响应存在畸形记录',
        observedAt: OBS,
      },
    ])
    const bytes = xlsxBookBytes(sheets)
    const parsed = await readXlsxSheets(bytes)
    expect(parsed[0].name).toBe('官网费减备案情况清单')
    expect(parsed[0].rows[1][6]).toBe('响应存在畸形记录')
    expect(parsed[0].rows[1][6]).not.toBe('未查到备案记录')
  })

  it('filters Table 2 fee-reduction results by year range without mutating source records and exports filtered XLSX', async () => {
    const baseRecord = {
      businessType: '费减备案',
      filerType: '企业',
      filerName: '合成示例公司',
      idNumber: '91000000000000000X',
      idType: '统一社会信用代码',
      validUntil: '2026-12-31',
      filingStatus: '审核通过',
      filingStatusCode: 1,
    }
    const source: FeeReductionCaseResult[] = [
      {
        key: 'k-multi',
        filerName: '合成示例公司',
        idNumber: '91000000000000000X',
        executionStatus: 'SUCCEEDED',
        outcome: 'has_records',
        observedAt: OBS,
        records: [
          { ...baseRecord, filingYear: '2027', filingDate: '2026-11-10' },
          { ...baseRecord, filingYear: '2026', filingDate: '2026-01-10' },
          { ...baseRecord, filingYear: '2024', filingDate: '2024-03-01' },
          { ...baseRecord, filingYear: null, filingDate: '2022-05-20' },
          { ...baseRecord, filingYear: '2020', filingDate: '2020-02-01' },
        ],
      },
      {
        key: 'k-hist-only',
        filerName: '历史企业',
        idNumber: '91000000000000000Y',
        executionStatus: 'SUCCEEDED',
        outcome: 'has_records',
        observedAt: OBS,
        records: [{ ...baseRecord, filerName: '历史企业', idNumber: '91000000000000000Y', filingYear: '2021', filingDate: '2021-06-01' }],
      },
    ]

    const latest = filterFeeReductionResultsByYearRange(source, 'latest', 2026)
    expect(latest[0].records.map(r => r.filingYear)).toEqual(['2027'])
    expect(latest[0].rawRecordCount).toBe(5)
    expect(latest[0].filteredOutCount).toBe(4)
    expect(latest[1].records.map(r => r.filingYear)).toEqual(['2021'])
    expect(latest[1].filteredOutCount).toBe(0)

    const sameYearTieBreak = filterFeeReductionResultsByYearRange(
      [
        {
          key: 'k-tie',
          filerName: '同年企业',
          idNumber: '91000000000000000Z',
          executionStatus: 'SUCCEEDED',
          outcome: 'has_records',
          observedAt: OBS,
          records: [
            { ...baseRecord, filingYear: '2026', filingDate: '2026-01-10', validUntil: '20261231' },
            { ...baseRecord, filingYear: '2026', filingDate: '2026-10-15', validUntil: '20261231' },
          ],
        },
      ],
      'latest',
      2026,
    )
    expect(sameYearTieBreak[0].records[0].filingDate).toBe('2026-10-15')

    const latestSheets = buildFeeReductionWorkbookSheets(source, { yearRange: 'latest', referenceYear: 2026 })
    const latestParsed = await readXlsxSheets(xlsxBookBytes(latestSheets))
    expect(latestParsed[0].rows).toHaveLength(3)
    expect(latestParsed[0].rows[1][4]).toBe('2027')
    expect(latestParsed[0].rows[2][4]).toBe('2021')

    const thisYear = filterFeeReductionResultsByYearRange(source, 'this_year', 2026)
    expect(thisYear[0].records.map(r => r.filingYear)).toEqual(['2026'])
    expect(thisYear[1].records).toHaveLength(0)
    expect(thisYear[1].rawRecordCount).toBe(1)

    const last3 = filterFeeReductionResultsByYearRange(source, 'last_3_years', 2026)
    expect(last3[0].records.map(r => r.filingYear)).toEqual(['2027', '2026', '2024'])

    const last5 = filterFeeReductionResultsByYearRange(source, 'last_5_years', 2026)
    expect(last5[0].records.map(r => r.filingYear ?? r.filingDate?.slice(0, 4))).toEqual(['2027', '2026', '2024', '2022'])

    const all = filterFeeReductionResultsByYearRange(source, 'all', 2026)
    expect(all[0].records).toHaveLength(5)
    // Original source records remain unmutated
    expect(source[0].records).toHaveLength(5)

    const filteredSheets = buildFeeReductionWorkbookSheets(source, { yearRange: 'this_year', referenceYear: 2026 })
    const parsed = await readXlsxSheets(xlsxBookBytes(filteredSheets))
    expect(parsed[0].rows).toHaveLength(3) // header + 1 matched + 1 history-only notice row
    expect(parsed[0].rows[1][4]).toBe('2026')
    expect(parsed[0].rows[2][6]).toBe('所选年度无记录（历史共 1 条）')
  })
})

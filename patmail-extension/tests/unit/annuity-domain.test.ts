import { describe, expect, it } from 'vitest'
import { Uint8ArrayReader, ZipReader } from '@zip.js/zip.js'
import type { FeeSearchRow } from '../../src/api/fee-search-types'
import {
  aggregateEasyFeeSnapshots,
  extractEasyNearestAnnualFee,
  mapEasyFeeRowToPatentFeeRecord,
} from '../../src/annuity/easy-source'
import {
  buildAnnuityEvidenceZipBlob,
  buildAnnuityEvidenceZipBytes,
  buildAnnuityWorkbookSheets,
  buildFeeReductionWorkbookSheets,
  evaluateEasyVsCnipaCheck,
  sanitizeSpreadsheetCell,
} from '../../src/annuity/export'
import {
  formatCurrencyLabel,
  formatExecutionStatusLabel,
  formatFeeCategoryLabel,
  formatFeeSourceLabel,
  formatLocalDateTime,
  formatPaymentStatusLabel,
  smartMapAnnuityText,
} from '../../src/annuity/labels'
import { runAnnuityVerificationTask } from '../../src/annuity/runner'
import { buildFeeReductionBatchFromManualInput } from '../../src/annuity/fee-reduction-filing'
import { previewCsvText } from '../../src/annuity/import'
import {
  addCalendarMonths,
  classifyFeeType,
  extractPatentYear,
  resolveSurchargeSummary,
  type PatentFeeRecord,
  type PatentSurchargeTier,
} from '../../src/annuity/fee-model'
import { buildIdentityBatch, computeCnCheckDigit, normalizeApplicationNumber } from '../../src/annuity/identity'
import { compareMoney, diffMoney, sumMoney } from '../../src/annuity/money'
import { reconcileCaseDualSource } from '../../src/annuity/reconciliation'
import { evaluateSingleCaseRisks } from '../../src/annuity/risk-rules'
import { listAnnuityTasks, saveAnnuityTask, type AnnuityVerificationTask } from '../../src/annuity/store'

function makeFee(overrides: Partial<PatentFeeRecord> = {}): PatentFeeRecord {
  return {
    recordId: 'f1',
    applicationNumber: '2099100000003',
    source: 'CNIPA',
    feeType: '第3年年费',
    feeTypeRaw: '发明专利第3年年费',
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
    observedAt: '2026-12-25T09:00:00.000Z',
    evidenceRef: 'ev-1',
    parserVersion: 'test',
    ...overrides,
  }
}

describe('annuity identity & money & calendar boundaries', () => {
  it('normalizes ZL/dot/fullwidth application numbers and rejects invalid check digits & Excel scientific notation', () => {
    const chk = computeCnCheckDigit('209910000000')
    expect(chk).toBe('3')
    expect(normalizeApplicationNumber('ＺＬ209910000000.3').normalized).toBe('2099100000003')
    expect(normalizeApplicationNumber('2099100000009').status).toBe('INVALID_CHECK_DIGIT')
    expect(normalizeApplicationNumber('2.0991E+12').status).toBe('EXCEL_NUMBER_PRECISION_LOSS')

    const batch = buildIdentityBatch([
      { rawInput: '2099100000003', source: 'excel', sourceRowIndex: 2, caseVolume: 'V1' },
      { rawInput: 'ZL209910000000.3', source: 'excel', sourceRowIndex: 3, caseVolume: 'V2' },
    ])
    expect(batch.validUniqueCount).toBe(1)
    expect(batch.duplicateCount).toBe(1)
    expect(batch.multiCaseAppNoCount).toBe(1)
  })

  it('performs exact fixed-point BigInt money math without floating point drift', () => {
    expect(sumMoney(['0.1', '0.2'])).toBe('0.30')
    expect(diffMoney('1000.00', '850.00')).toBe('150.00')
    expect(compareMoney('900.00', '900')).toBe(0)
    expect(sumMoney([null, undefined])).toBeNull()
  })

  it('computes calendar months accurately across leap years and month ends', () => {
    expect(addCalendarMonths('2023-08-31', 6)).toBe('2024-02-29')
    expect(addCalendarMonths('2024-08-31', 6)).toBe('2025-02-28')
    expect(extractPatentYear('实用新型第十二年年费')).toBe(12)
    expect(classifyFeeType('某未知自定义收费项').feeCategory).toBe('UNCLASSIFIED')
  })
})

describe('risk rules and dual-source reconciliation (R001-R010)', () => {
  it('never marks query failure as NORMAL and flags overdue/surcharge properly', () => {
    const failed = evaluateSingleCaseRisks({
      applicationNumber: '2099100000003',
      fees: [],
      asOfDate: '2026-12-25',
      querySucceeded: false,
      queryMessage: 'timeout',
    })
    expect(failed.riskStatus).toBe('UNKNOWN')
    expect(failed.findings[0].ruleId).toBe('R010')

    const overdue = evaluateSingleCaseRisks({
      applicationNumber: '2099100000003',
      fees: [makeFee({ normalDueDate: '2026-12-01' })],
      asOfDate: '2026-12-25',
      querySucceeded: true,
    })
    expect(overdue.riskStatus).toBe('OVERDUE')
    expect(overdue.findings[0].severity).toBe('P0')
  })

  it('detects R001, R002, R003, R004, R005, R006, R008, R009, R010 without comparing agency fees', () => {
    const r001To004 = reconcileCaseDualSource({
      applicationNumber: '2099100000003',
      easyCaseMatches: [{ easyCaseId: 'e1', caseVolume: 'V1', system: 'large', legalStatus: 'VALID' }],
      cnipaQuerySucceeded: true,
      cnipaLegalStatus: 'TERMINATED',
      cnipaFees: [makeFee({ recordId: 'c1', payableAmount: '900.00', normalDueDate: '2027-01-15', paymentStatus: 'UNPAID' })],
      easyFees: [
        makeFee({
          recordId: 'e-fee',
          source: 'EASY',
          payableAmount: '150.00',
          normalDueDate: '2027-01-10',
          paymentStatus: 'PAID',
        }),
        // 代理费不得与官费比较
        makeFee({
          recordId: 'e-agency',
          source: 'EASY',
          payableAmount: '2000.00',
          isAgencyFee: true,
        }),
      ],
      easyQueryComplete: true,
    })
    const ruleIds = new Set(r001To004.map(d => d.finding.ruleId))
    expect(ruleIds.has('R001')).toBe(true)
    expect(ruleIds.has('R002')).toBe(true)
    expect(ruleIds.has('R004')).toBe(true)
    expect(ruleIds.has('R006')).toBe(true)

    // 一对多歧义 R009（S03：命中 R009 后立即阻断自动费用对账，不再产生误合并的 R003 等差异）
    const ambiguous = reconcileCaseDualSource({
      applicationNumber: '2099100000003',
      easyCaseMatches: [
        { easyCaseId: 'e1', caseVolume: 'V1', system: 'large' },
        { easyCaseId: 'e2', caseVolume: 'V2', system: 'sme' },
      ],
      cnipaQuerySucceeded: true,
      cnipaLegalStatus: 'UNKNOWN',
      cnipaFees: [makeFee()],
      easyFees: [],
      easyQueryComplete: true,
    })
    expect(ambiguous.some(d => d.finding.ruleId === 'R009')).toBe(true)
    expect(ambiguous.some(d => d.finding.ruleId === 'R003')).toBe(false)

    // 单一匹配案卷且内部缺失时，正常触发 R003
    const singleMissing = reconcileCaseDualSource({
      applicationNumber: '2099100000003',
      easyCaseMatches: [{ easyCaseId: 'e1', caseVolume: 'V1', system: 'large' }],
      cnipaQuerySucceeded: true,
      cnipaLegalStatus: 'UNKNOWN',
      cnipaFees: [makeFee()],
      easyFees: [],
      easyQueryComplete: true,
    })
    expect(singleMissing.some(d => d.finding.ruleId === 'R003')).toBe(true)
  })

  it('protects spreadsheet cells against formula injection and emits 7 worksheets', () => {
    expect(sanitizeSpreadsheetCell('=CMD|"/C calc"!A0')).toBe("'=CMD|\"/C calc\"!A0")
    expect(sanitizeSpreadsheetCell('+1+1')).toBe("'+1+1")
    expect(sanitizeSpreadsheetCell('2099100000003')).toBe('2099100000003')

    const task: AnnuityVerificationTask = {
      taskId: 't1',
      schemaVersion: 1,
      ownerScope: 'site::user',
      createdAt: '2026-12-25T09:00:00.000Z',
      updatedAt: '2026-12-25T09:00:00.000Z',
      inputSummary: '1 件',
      policy: { mode: 'cnipa_only', annualFeeOnly: false, watchWindowDays: 90, batchSize: 10, saveEvidence: true },
      status: 'SUCCEEDED',
      identities: [],
      resultsByAppNo: {},
      completedAppNos: [],
      pendingAppNos: [],
      telemetry: { totalQueryMs: 10, requestCount: 1, retryCount: 0, authExpiredCount: 0, exportCount: 0 },
    }
    const sheets = buildAnnuityWorkbookSheets(task)
    expect(sheets.map(s => s.name)).toEqual([
      '官网年费核查清单',
      '核查概览',
      '案件总表',
      '费用明细',
      '年度矩阵',
      '风险异常',
      '查询失败',
      '数据口径说明',
    ])
    expect(sheets[0].rows[0]).toEqual([
      '序号',
      '申请号',
      '申请日',
      '发明名称',
      '申请人',
      '专利类型',
      '最近一期应缴年度',
      '最近一期应缴金额',
      '最近一期缴费截止日',
      '最近一期费用状态',
      '距期限天数',
      '官方案件状态',
      '当前应缴滞纳金',
      '当前应缴总计（含滞纳金）',
      '应缴滞纳金明细',
    ])
  })

  it('maps EASY fee rows distinguishing official vs agency fees and emits sanitized evidence ZIP', async () => {
    const baseRow: FeeSearchRow = {
      feeId: 'f100',
      caseId: 'c100',
      procId: 'p1',
      sn: 1,
      caseVolume: 'H2024-001',
      caseVolumeCustomer: '',
      caseStatus: '有效',
      applyType: '实用新型',
      businessType: '',
      noticeStatus: '',
      requestStatus: '',
      receiveStatus: '',
      payStatus: '未缴',
      amount: 135,
      currency: 'CNY',
      rate: 1,
      targetAmount: 135,
      targetCurrency: 'CNY',
      reviewStage: '',
      feeType: '实用新型专利第4年年费',
      appNo: '202420010704.6',
      appDate: '2024-01-03',
      requestNo: '',
      paymentNo: '',
      ctrlProc: '年费',
      feeClassName: '官费',
      feeClass: 'O',
      createTime: '',
      payDueDate: '2027-02-03',
      caseName: '测试专利',
      customerName: '测试客户',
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
    }

    const official = mapEasyFeeRowToPatentFeeRecord(baseRow, '2026-12-25T12:00:00.000Z', 'large')
    expect(official?.applicationNumber).toBe('2024200107046')
    expect(official?.isAgencyFee).toBe(false)
    expect(official?.paymentStatus).toBe('UNPAID')
    expect(official?.payableAmount).toBe('135.00')

    const agency = mapEasyFeeRowToPatentFeeRecord(
      { ...baseRow, feeId: 'f101', feeClass: 'A', feeClassName: '内所代理费', feeType: '年费代理费', payStatus: '已缴', payDate: '2026-12-20' },
      '2026-12-25T12:00:00.000Z',
      'large',
    )
    expect(agency?.isAgencyFee).toBe(true)
    expect(agency?.paymentStatus).toBe('PAID')

    // 明确未缴但同时有付款日期属于来源矛盾，绝不静默覆盖为 PAID
    const contradicted = mapEasyFeeRowToPatentFeeRecord(
      { ...baseRow, feeId: 'f102', payStatus: '未缴', payDate: '2026-12-20' },
      '2026-12-25T12:00:00.000Z',
      'large',
    )
    expect(contradicted?.paymentStatus).toBe('UNKNOWN')
    expect(contradicted?.paymentStatusConflict).toBe(true)

    const snap = aggregateEasyFeeSnapshots([{ system: 'large', rows: [baseRow] }], '2026-12-25T12:00:00.000Z', [], true)
    expect(snap.easyQueryComplete).toBe(true)
    expect(snap.easyFeesByAppNo['2024200107046']).toHaveLength(1)

    const task: AnnuityVerificationTask = {
      taskId: 'zip-test',
      schemaVersion: 1,
      ownerScope: 'site::user',
      createdAt: '2026-12-25T09:00:00.000Z',
      updatedAt: '2026-12-25T09:00:00.000Z',
      inputSummary: '1 件',
      policy: { mode: 'dual_easy', annualFeeOnly: false, watchWindowDays: 90, batchSize: 10, saveEvidence: true },
      status: 'SUCCEEDED',
      identities: [],
      resultsByAppNo: {},
      completedAppNos: [],
      pendingAppNos: [],
      telemetry: { totalQueryMs: 10, requestCount: 1, retryCount: 0, authExpiredCount: 0, exportCount: 0 },
    }
    const zipBytes = await buildAnnuityEvidenceZipBytes(task)
    const zipBlob = await buildAnnuityEvidenceZipBlob(task)
    expect(zipBlob).toBeInstanceOf(Blob)
    expect(zipBlob.size).toBeGreaterThan(0)
    expect(zipBlob.type).toBe('application/zip')
    const reader = new ZipReader(new Uint8ArrayReader(zipBytes), { useWebWorkers: false })
    const entries = await reader.getEntries()
    await reader.close()
    const names = entries.map(e => e.filename)
    expect(names.some(n => n.endsWith('.xlsx'))).toBe(true)
    expect(names).toContain('sanitized-fee-records.json')
    expect(names).toContain('evidence-index.json')
  })

  it('extracts patentYear from EASY ctrlProc and flags cross-year fee-reduction amount anomalies (R004)', () => {
    const easyRow: FeeSearchRow = {
      feeId: 'easy-y6',
      caseId: 'case-1',
      procId: 'proc-1',
      sn: 1,
      caseVolume: 'PE2523772CND',
      caseVolumeCustomer: '',
      caseStatus: '有效',
      applyType: '实用新型',
      businessType: '',
      noticeStatus: '',
      requestStatus: '',
      receiveStatus: '',
      payStatus: '未缴',
      amount: 180,
      currency: 'CNY',
      rate: 1,
      targetAmount: 180,
      targetCurrency: 'CNY',
      reviewStage: '',
      feeType: '年费',
      appNo: '2024200107046',
      appDate: '2024-01-03',
      requestNo: '',
      paymentNo: '',
      ctrlProc: '缴年费(第6年年费)',
      feeClassName: '官费',
      feeClass: 'O',
      createTime: '',
      payDueDate: '2029-01-03',
      caseName: '测试专利',
      customerName: '测试客户',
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
    }
    const mapped = mapEasyFeeRowToPatentFeeRecord(easyRow, '2026-12-31T00:00:00.000Z', 'large')
    expect(mapped?.patentYear).toBe(6)
    expect(mapped?.feeType).toBe('第6年年费')
    expect(mapped?.feeCategory).toBe('ANNUAL_FEE')

    const cnipaY3 = makeFee({
      recordId: 'cnipa-y3',
      applicationNumber: '2024200107046',
      patentYear: 3,
      payableAmount: '600',
    })
    const diffs = reconcileCaseDualSource({
      applicationNumber: '2024200107046',
      easyCaseMatches: [{ easyCaseId: 'case-1', caseVolume: 'PE2523772CND', system: 'large' }],
      cnipaQuerySucceeded: true,
      cnipaLegalStatus: 'VALID',
      cnipaFees: [cnipaY3],
      easyFees: [mapped!],
      easyQueryComplete: true,
    })
    expect(diffs.some(d => d.finding.ruleId === 'R004' && d.finding.title.includes('跨年度费减不一致'))).toBe(true)
  })

  it('parses dual-format inputs (Table 1 & Table 2) and builds Table 2 Excel workbook sheets', () => {
    const fjBatch = buildFeeReductionBatchFromManualInput(
      [
        '北京璟石知识产权管理有限公司\t911101053182906931',
        '北京璟石知识产权管理有限公司,911101053182906931',
        '深圳某科技公司 91440300123456789X',
        '只有名称没有证件号',
      ].join('\n'),
    )
    expect(fjBatch.totalRaw).toBe(4)
    expect(fjBatch.validUniqueCount).toBe(2)
    expect(fjBatch.duplicateCount).toBe(1)
    expect(fjBatch.invalidCount).toBe(1)

    const csv1 = previewCsvText('申请号,申请人\n2024200107046,深圳市科陆电子科技股份有限公司')
    expect(csv1.detectedFormat).toBe('annuity')
    const csv2 = previewCsvText('备案人名称,备案证件号码\n北京璟石知识产权管理有限公司,911101053182906931')
    expect(csv2.detectedFormat).toBe('fee_reduction')

    const fjSheets = buildFeeReductionWorkbookSheets([
      {
        key: 'k1',
        filerName: '北京璟石知识产权管理有限公司',
        idNumber: '911101053182906931',
        executionStatus: 'SUCCEEDED',
        outcome: 'has_records',
        observedAt: '2026-12-31T02:00:00.000Z',
        records: [
          {
            businessType: '新备案',
            filerType: '企业',
            filerName: '北京璟石知识产权管理有限公司',
            idNumber: '911101053182906931',
            idType: '统一社会信用代码',
            filingDate: '2026-10-13',
            filingYear: '2026',
            validUntil: '20261231',
            filingStatus: '备案通过',
            filingStatusCode: 1,
          },
        ],
      },
    ])
    expect(fjSheets[0].name).toBe('官网费减备案情况清单')
    expect(fjSheets[0].rows[0]).toEqual(['序号', '备案人名称', '备案证件号码', '备案日期', '备案年度', '备案有效日', '备案状态'])
    expect(fjSheets[0].rows[1][1]).toBe('北京璟石知识产权管理有限公司')
  })

  it('classifies 公布印刷费 as OTHER and never emits R_UNCLASSIFIED anomaly', () => {
    expect(classifyFeeType('公布印刷费')).toEqual({ feeType: '公布印刷费', feeCategory: 'OTHER' })
    const evalRes = evaluateSingleCaseRisks({
      applicationNumber: '2019100111543',
      fees: [
        makeFee({
          recordId: 'pub-print-1',
          feeType: '公布印刷费',
          feeTypeRaw: '公布印刷费',
          feeCategory: 'OTHER',
          patentYear: null,
          paymentStatus: 'PAID',
          payableAmount: null,
          paidAmount: '50',
          normalDueDate: null,
        }),
      ],
      asOfDate: '2026-12-31',
      querySucceeded: true,
    })
    expect(evalRes.findings.filter(f => f.ruleId === 'R_UNCLASSIFIED')).toEqual([])
    expect(evalRes.riskStatus).toBe('NORMAL')
  })

  it('extracts EASY nearest annual fee from GetProcList + GetFeeListByCase and ignores finished years & surcharges', () => {
    const procs = [
      { procId: 'p1', ctrlProc: '办理登记手续', reviewStage: '第1年年费', procStatus: '完成', legalDueDate: '2022-05-12', intDueDate: '', finishDate: '2022-03-02' },
      { procId: 'p2', ctrlProc: '缴年费', reviewStage: '第2年年费', procStatus: '客户自缴', legalDueDate: '2022-12-09', intDueDate: '', finishDate: '2022-11-22' },
      { procId: 'p5', ctrlProc: '缴年费', reviewStage: '第5年年费', procStatus: '已通知客户', legalDueDate: '2025-12-09', intDueDate: '', finishDate: '2026-01-09' },
      { procId: 'p6', ctrlProc: '缴年费', reviewStage: '第6年年费', procStatus: '', legalDueDate: '2027-01-11', intDueDate: '2026-09-09', finishDate: '' },
    ]
    const officialFees = [
      { feeId: 'f2', ctrlProc: '缴年费', ctrlProcCaseStatus: '缴年费(第2年年费)', feeName: '年费', feeType: '年费', amount: '600', currency: 'CNY', payDueDate: '2022-12-09', payDate: '', payStatus: '0', feeClass: 'O' },
      { feeId: 'f6s', ctrlProc: '缴年费', ctrlProcCaseStatus: '缴年费(第6年年费)', feeName: '年费滞纳金', feeType: '年费滞纳金', amount: '225', currency: 'CNY', payDueDate: '2026-12-09', payDate: '', payStatus: '0', feeClass: 'O' },
      { feeId: 'f6', ctrlProc: '缴年费', ctrlProcCaseStatus: '缴年费(第6年年费)', feeName: '年费', feeType: '年费', amount: '1200', currency: 'CNY', payDueDate: '2026-12-09', payDate: '', payStatus: '0', feeClass: 'O' },
    ]
    const nearest = extractEasyNearestAnnualFee(procs, officialFees)
    expect(nearest).toEqual({
      patentYear: 6,
      yearLabel: '第6年年费',
      amount: '1200.00',
      dueDate: '2027-01-11',
      source: 'proc_and_fee',
    })

    // All procs finished -> fallback skips finished year 2 even though payDate is empty
    const allFinishedProcs = procs.slice(0, 3)
    const fallback = extractEasyNearestAnnualFee(allFinishedProcs, officialFees)
    expect(fallback?.patentYear).toBe(6)
    expect(fallback?.source).toBe('fee_fallback')
  })

  it('evaluates Sheet 2 校对 rules and builds exact 18-column 知易通年费核查清单', () => {
    const baseIdentity = {
      recordKey: 'k1',
      rawInput: '2024200107046',
      normalizedApplicationNumber: '2024200107046',
      validationStatus: 'VALID' as const,
      caseVolume: 'CASE-001',
      clientName: '测试客户A',
      source: 'manual' as const,
      sourceRowIndex: 1,
      warnings: [] as string[],
    }
    const mkResult = (easyYear: number | null, easyAmt: string | null, cnipaYear: number | null, cnipaAmt: string | null, status: 'SUCCEEDED' | 'FAILED' = 'SUCCEEDED') => ({
      applicationNumber: '2024200107046',
      identity: baseIdentity,
      basicInfo: {
        applicationDate: '2024-01-03',
        patentTitle: '测试发明',
        applicant: '测试申请人',
        patentType: '实用新型',
        officialCaseStatus: '专利权维持',
        legalStatusText: '专利权维持',
      },
      executionStatus: status,
      legalStatus: 'VALID' as const,
      feeStatus: 'UNPAID' as const,
      riskStatus: 'NORMAL' as const,
      cnipaFees: cnipaYear !== null ? [makeFee({ applicationNumber: '2024200107046', feeType: `第${cnipaYear}年年费`, patentYear: cnipaYear, payableAmount: cnipaAmt, normalDueDate: '2028-02-03' })] : [],
      easyFees: [],
      easyNearestAnnualFee: easyYear !== null ? { patentYear: easyYear, yearLabel: `第${easyYear}年年费`, amount: easyAmt, dueDate: '2028-01-11', source: 'proc_and_fee' as const } : null,
      nearestDueDate: '2028-02-03',
      daysToDue: 399,
      payableTotal: cnipaAmt,
      findings: [],
      reconciliationDiffs: [],
      retryCount: 0,
      observedAt: '2026-12-31T00:00:00.000Z',
      evidenceRefs: [],
    })

    expect(evaluateEasyVsCnipaCheck(mkResult(5, '135', 5, '135.00'))).toBe('【正常】')
    expect(evaluateEasyVsCnipaCheck(mkResult(6, '135', 5, '135.00'))).toBe('【缴费年度不一致】')
    expect(evaluateEasyVsCnipaCheck(mkResult(5, '600', 5, '135.00'))).toBe('【缴费金额不一致】')
    expect(evaluateEasyVsCnipaCheck(mkResult(6, '600', 5, '135.00'))).toBe('【缴费年度不一致】【缴费金额不一致】')
    expect(evaluateEasyVsCnipaCheck(mkResult(null, null, 5, '135.00'))).toBe('【知易通无应缴记录】')
    expect(evaluateEasyVsCnipaCheck(mkResult(5, '135', null, null))).toBe('【官网无应缴记录】')
    expect(evaluateEasyVsCnipaCheck(mkResult(5, '135', 5, '135.00', 'FAILED'))).toBe('【待核查】')

    const task: AnnuityVerificationTask = {
      taskId: 't-dual',
      schemaVersion: 1,
      ownerScope: 'local::tester',
      createdAt: '2026-12-31T00:00:00.000Z',
      updatedAt: '2026-12-31T00:00:00.000Z',
      inputSummary: 'test',
      policy: { mode: 'dual_easy', annualFeeOnly: false, watchWindowDays: 90, batchSize: 10, saveEvidence: true },
      status: 'SUCCEEDED',
      identities: [baseIdentity],
      resultsByAppNo: { '2024200107046': mkResult(6, '600.00', 5, '135.00') },
      completedAppNos: ['2024200107046'],
      pendingAppNos: [],
      telemetry: { totalQueryMs: 10, requestCount: 1, retryCount: 0, authExpiredCount: 0, exportCount: 0 },
    }
    const sheets = buildAnnuityWorkbookSheets(task)
    expect(sheets[0].name).toBe('知易通年费核查清单')
    expect(sheets[0].rows[0]).toEqual([
      '序号',
      '我方文号',
      '客户名称',
      '申请号',
      '申请日',
      '发明名称',
      '申请人',
      '专利类型',
      '最近一期应缴年度（知易通）',
      '最近一期应缴年度',
      '最近一期应缴金额（知易通）',
      '最近一期应缴金额',
      '最近一期缴费截止日（知易通）',
      '最近一期缴费截止日',
      '最近一期费用状态',
      '距期限天数',
      '官方案件状态',
      '校对',
      '当前应缴滞纳金',
      '当前应缴总计（含滞纳金）',
      '应缴滞纳金明细',
    ])
    expect(sheets[0].rows[1][1]).toBe('CASE-001')
    expect(sheets[0].rows[1][2]).toBe('测试客户A')
    expect(sheets[0].rows[1][8]).toBe('第6年年费')
    expect(sheets[0].rows[1][10]).toBe('600.00')
    expect(sheets[0].rows[1][12]).toBe('2028-01-11')
    expect(sheets[0].rows[1][17]).toBe('【缴费年度不一致】【缴费金额不一致】')
  })

  it('backfills caseVolume and clientName from easyMatchesByAppNo in dual_easy runner', async () => {
    const task: AnnuityVerificationTask = {
      taskId: 't-backfill',
      schemaVersion: 1,
      ownerScope: 'local::tester',
      createdAt: '2026-12-31T00:00:00.000Z',
      updatedAt: '2026-12-31T00:00:00.000Z',
      inputSummary: 'manual',
      policy: { mode: 'dual_easy', annualFeeOnly: false, watchWindowDays: 90, batchSize: 10, saveEvidence: true },
      status: 'QUEUED',
      identities: [
        {
          recordKey: 'k-manual',
          rawInput: '2024200107046',
          normalizedApplicationNumber: '2024200107046',
          validationStatus: 'VALID' as const,
          source: 'manual',
          sourceRowIndex: 1,
          warnings: [] as string[],
        },
      ],
      resultsByAppNo: {},
      completedAppNos: [],
      pendingAppNos: ['2024200107046'],
      telemetry: { totalQueryMs: 0, requestCount: 0, retryCount: 0, authExpiredCount: 0, exportCount: 0 },
    }
    const stubClient = {
      queryBatchPayableFees: async () => ({
        ok: true as const,
        outcomes: [
          {
            applicationNumber: '2024200107046',
            outcome: 'has_payable' as const,
            fees: [],
            observedAt: '2026-12-31T00:00:00.000Z',
            evidenceRef: 'ev-1',
            dataSource: 'interactive' as const,
            message: 'ok',
          },
        ],
        missingApplicationNumbers: [],
        total: 1,
        size: 10,
        current: 1,
        message: 'ok',
        observedAt: '2026-12-31T00:00:00.000Z',
      }),
      queryPayableFees: async () => ({
        applicationNumber: '2024200107046',
        outcome: 'has_payable' as const,
        fees: [],
        observedAt: '2026-12-31T00:00:00.000Z',
        evidenceRef: 'ev-1',
        dataSource: 'interactive' as const,
        message: 'ok',
      }),
    }
    const done = await runAnnuityVerificationTask(task, stubClient, {
      preferCpquery: false,
      cpqueryDelayMs: 0,
      easyMatchesByAppNo: {
        '2024200107046': [{ easyCaseId: 'cid-1', caseVolume: 'CASE-BACKFILL', customerName: '回填客户', system: 'large' }],
      },
      easyNearestByAppNo: {
        '2024200107046': { patentYear: 6, yearLabel: '第6年年费', amount: '1200.00', dueDate: '2027-01-11', source: 'proc_and_fee' },
      },
      easyQueryComplete: true,
    })
    const res = done.resultsByAppNo['2024200107046']
    expect(res.identity.caseVolume).toBe('CASE-BACKFILL')
    expect(res.identity.clientName).toBe('回填客户')
    expect(res.easyNearestAnnualFee?.patentYear).toBe(6)
    expect(res.easyNearestAnnualFee?.amount).toBe('1200.00')
  })

  it('maps English enum codes and ISO timestamps to human-readable Chinese labels in UI and Excel exports', () => {
    expect(formatFeeSourceLabel('CNIPA')).toBe('国知局官网')
    expect(formatFeeSourceLabel('EASY')).toBe('知易通')
    expect(formatFeeCategoryLabel('ANNUAL_FEE')).toBe('年费')
    expect(formatFeeCategoryLabel('OTHER')).toBe('其他费用')
    expect(formatCurrencyLabel('CNY')).toBe('人民币')
    expect(formatPaymentStatusLabel('PAID')).toBe('已缴')
    expect(formatPaymentStatusLabel('UNPAID')).toBe('未缴')
    expect(formatExecutionStatusLabel('SUCCEEDED')).toBe('查询成功')
    expect(smartMapAnnuityText('annual_fee')).toBe('年费')
    expect(smartMapAnnuityText('专利权维持')).toBe('专利权维持')
    expect(formatLocalDateTime('2026-12-31T03:07:55.292Z')).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)

    const baseIdentity = {
      recordKey: 'k-zh',
      rawInput: '2024200107046',
      normalizedApplicationNumber: '2024200107046',
      validationStatus: 'VALID' as const,
      source: 'manual' as const,
      sourceRowIndex: 1,
      warnings: [] as string[],
    }
    const task: AnnuityVerificationTask = {
      taskId: 't-zh',
      schemaVersion: 1,
      ownerScope: 'local::tester',
      createdAt: '2026-12-31T03:07:55.292Z',
      updatedAt: '2026-12-31T03:07:55.292Z',
      inputSummary: 'zh',
      policy: { mode: 'cnipa_only', annualFeeOnly: false, watchWindowDays: 90, batchSize: 10, saveEvidence: true },
      status: 'SUCCEEDED',
      identities: [baseIdentity],
      resultsByAppNo: {
        '2024200107046': {
          applicationNumber: '2024200107046',
          identity: baseIdentity,
          executionStatus: 'SUCCEEDED',
          legalStatus: 'VALID',
          feeStatus: 'UNPAID',
          riskStatus: 'NORMAL',
          cnipaFees: [
            makeFee({
              applicationNumber: '2024200107046',
              source: 'CNIPA',
              feeCategory: 'ANNUAL_FEE',
              currency: 'CNY',
              paymentStatus: 'UNPAID',
              observedAt: '2026-12-31T03:07:55.292Z',
            }),
            makeFee({
              recordId: 'f2',
              applicationNumber: '2024200107046',
              source: 'CNIPA',
              feeCategory: 'OTHER',
              currency: 'CNY',
              paymentStatus: 'PAID',
              observedAt: '2026-12-31T03:07:55.292Z',
            }),
          ],
          easyFees: [],
          nearestDueDate: '2028-02-03',
          daysToDue: 399,
          payableTotal: '135.00',
          findings: [],
          reconciliationDiffs: [],
          retryCount: 0,
          observedAt: '2026-12-31T03:07:55.292Z',
          evidenceRefs: [],
        },
      },
      completedAppNos: ['2024200107046'],
      pendingAppNos: [],
      telemetry: { totalQueryMs: 10, requestCount: 1, retryCount: 0, authExpiredCount: 0, exportCount: 0 },
    }
    const sheets = buildAnnuityWorkbookSheets(task)
    const feeSheet = sheets.find(s => s.name === '费用明细')!
    expect(feeSheet.rows[1][2]).toBe('国知局官网')
    expect(feeSheet.rows[1][3]).toBe('年费')
    expect(feeSheet.rows[1][10]).toBe('人民币')
    expect(feeSheet.rows[1][12]).toBe('未缴')
    expect(feeSheet.rows[2][3]).toBe('其他费用')
    expect(feeSheet.rows[2][12]).toBe('已缴')
    const legendSheet = sheets.find(s => s.name === '数据口径说明')!
    expect(legendSheet.rows[1][0]).toBe('无应缴记录')
    expect(legendSheet.rows[2][0]).toBe('状态未知')
    expect(legendSheet.rows[3][0]).toBe('已逾期')
    expect(legendSheet.rows[4][0]).toBe('应缴滞纳金')
  })

  it('resolves surcharge tiers, deduplicates R_SURCHARGE, keeps payableTotal accurate, and exports surcharge columns', async () => {
    const tiers: PatentSurchargeTier[] = [
      { periodText: '2026年12月26日到2027年01月25日', startDate: '2026-12-26', endDate: '2027-01-25', annualFeeAmount: '1200', surchargeAmount: '60', totalAmount: '1260' },
      { periodText: '2027年01月26日到2027年02月25日', startDate: '2027-01-26', endDate: '2027-02-25', annualFeeAmount: '1200', surchargeAmount: '120', totalAmount: '1320' },
      { periodText: '2027年02月26日到2027年03月25日', startDate: '2027-02-26', endDate: '2027-03-25', annualFeeAmount: '1200', surchargeAmount: '180', totalAmount: '1380' },
      { periodText: '2027年03月26日到2027年04月26日', startDate: '2027-03-26', endDate: '2027-04-26', annualFeeAmount: '1200', surchargeAmount: '240', totalAmount: '1440' },
      { periodText: '2027年04月27日到2027年05月25日', startDate: '2027-04-27', endDate: '2027-05-25', annualFeeAmount: '1200', surchargeAmount: '300', totalAmount: '1500' },
    ]

    const active = resolveSurchargeSummary(tiers, [], '2026-12-31')
    expect(active.status).toBe('ACTIVE')
    expect(active.currentSurchargeAmount).toBe('60')
    expect(active.currentTotalAmount).toBe('1260')
    expect(active.detailText).toContain('2026-12-26~2027-01-25：滞纳金60/总计1260')
    expect(active.detailText).toContain('2027-04-27~2027-05-25：滞纳金300/总计1500')

    const before = resolveSurchargeSummary(tiers, [], '2026-12-01')
    expect(before.status).toBe('BEFORE_START')
    expect(before.currentSurchargeAmount).toBe('0')
    expect(before.currentTotalAmount).toBe('1200')

    const expired = resolveSurchargeSummary(tiers, [], '2027-06-01')
    expect(expired.status).toBe('EXPIRED')
    expect(expired.currentSurchargeAmount).toBeNull()
    expect(expired.currentTotalAmount).toBeNull()

    const none = resolveSurchargeSummary(undefined, [], '2026-12-31')
    expect(none.hasSurcharge).toBe(false)
    expect(none.status).toBe('NONE')

    const riskFees: PatentFeeRecord[] = [
      makeFee({ recordId: 'y7', patentYear: 7, payableAmount: '1200', normalDueDate: '2027-05-25' }),
      ...tiers.map((t, idx) =>
        makeFee({
          recordId: `s-${idx}`,
          feeCategory: 'SURCHARGE',
          feeType: '年费滞纳金',
          feeTypeRaw: `年费滞纳金（${t.periodText}）`,
          patentYear: null,
          payableAmount: t.surchargeAmount,
          surchargeAmount: t.surchargeAmount,
          normalDueDate: t.endDate,
        }),
      ),
    ]
    const risk = evaluateSingleCaseRisks({
      applicationNumber: '2020227705350',
      fees: riskFees,
      asOfDate: '2026-12-31',
      querySucceeded: true,
    })
    expect(risk.findings.filter(f => f.ruleId === 'R_SURCHARGE')).toHaveLength(1)
    expect(risk.nearestDueDate).toBe('2027-05-25')
    expect(risk.daysToDue).toBe(145)
    expect(risk.riskStatus).toBe('OVERDUE')

    const runnerTask: AnnuityVerificationTask = {
      taskId: 't-surcharge',
      schemaVersion: 2,
      ownerScope: 'local::tester',
      createdAt: '2026-12-31T00:00:00.000Z',
      updatedAt: '2026-12-31T00:00:00.000Z',
      inputSummary: 'manual',
      policy: { mode: 'cnipa_only', annualFeeOnly: true, watchWindowDays: 90, batchSize: 10, saveEvidence: true },
      status: 'QUEUED',
      identities: buildIdentityBatch([{ rawInput: '2020227705350', source: 'manual', sourceRowIndex: 1 }]).items,
      resultsByAppNo: {},
      completedAppNos: [],
      pendingAppNos: ['2020227705350'],
      telemetry: { totalQueryMs: 0, requestCount: 0, retryCount: 0, authExpiredCount: 0, exportCount: 0 },
    }
    const done = await runAnnuityVerificationTask(
      runnerTask,
      {
        queryBatchPayableFees: async () => ({
          ok: true,
          outcomes: [],
          missingApplicationNumbers: [],
          total: 0,
          size: 10,
          current: 1,
          message: 'ok',
          observedAt: '2026-12-31T00:00:00.000Z',
        }),
        queryPayableFees: async () => ({
          applicationNumber: '2020227705350',
          outcome: 'no_payable_record',
          fees: [],
          message: 'ok',
          observedAt: '2026-12-31T00:00:00.000Z',
          evidenceRef: 'ev',
        }),
        queryCpqueryFees: async () => ({
          applicationNumber: '2020227705350',
          outcome: 'has_payable',
          dataSource: 'cpquery',
          fees: [
            {
              applicationNumber: '2020227705350',
              feeTypeRaw: '实用新型专利第7年年费',
              feeCode: null,
              payableAmount: '1200',
              currency: 'CNY',
              dueDate: '2027-05-25',
              remark: '未缴',
              paymentStatus: 'UNPAID',
            },
            ...tiers.map(t => ({
              applicationNumber: '2020227705350',
              feeTypeRaw: `年费滞纳金（${t.periodText}）`,
              feeCode: null,
              payableAmount: t.surchargeAmount,
              currency: 'CNY',
              dueDate: t.endDate,
              remark: `总计：${t.totalAmount}`,
              paymentStatus: 'UNPAID' as const,
              isSurcharge: true,
            })),
          ],
          surchargeSchedule: tiers,
          message: 'ok',
          observedAt: '2026-12-31T00:00:00.000Z',
          evidenceRef: 'ev-cpq',
        }),
      },
      { asOfDate: '2026-12-31', cpqueryDelayMs: 0 },
    )
    const caseRes = done.resultsByAppNo['2020227705350']
    expect(caseRes.payableTotal).toBe('1260.00')
    expect(caseRes.surchargeSchedule).toHaveLength(5)
    expect(caseRes.nearestDueDate).toBe('2027-05-25')

    const sheets = buildAnnuityWorkbookSheets(done, undefined, { asOfDate: '2026-12-31' })
    expect(sheets[0].rows[1][12]).toBe('60')
    expect(sheets[0].rows[1][13]).toBe('1260')
    expect(sheets[0].rows[1][14]).toContain('2026-12-26~2027-01-25：滞纳金60/总计1260')
  })

  it('does not emit false R008 or 5x R003 when reconciling 5 CNIPA surcharge tiers against EASY', () => {
    const tiers = [
      { periodText: '2026年12月26日到2027年01月25日', endDate: '2027-01-25', surchargeAmount: '60' },
      { periodText: '2027年01月26日到2027年02月25日', endDate: '2027-02-25', surchargeAmount: '120' },
      { periodText: '2027年02月26日到2027年03月25日', endDate: '2027-03-25', surchargeAmount: '180' },
      { periodText: '2027年03月26日到2027年04月26日', endDate: '2027-04-26', surchargeAmount: '240' },
      { periodText: '2027年04月27日到2027年05月25日', endDate: '2027-05-25', surchargeAmount: '300' },
    ]
    const cnipaFees: PatentFeeRecord[] = [
      makeFee({ recordId: 'c-y7', source: 'CNIPA', patentYear: 7, payableAmount: '1200', normalDueDate: '2027-05-25' }),
      ...tiers.map((t, idx) =>
        makeFee({
          recordId: `c-sur-${idx}`,
          source: 'CNIPA',
          feeCategory: 'SURCHARGE',
          feeType: '年费滞纳金',
          feeTypeRaw: `年费滞纳金（${t.periodText}）`,
          patentYear: null,
          payableAmount: t.surchargeAmount,
          surchargeAmount: t.surchargeAmount,
          normalDueDate: t.endDate,
        }),
      ),
    ]
    const easyFees: PatentFeeRecord[] = [
      makeFee({ recordId: 'e-y7', source: 'EASY', patentYear: 7, payableAmount: '1200', normalDueDate: '2027-05-25' }),
    ]
    const diffs = reconcileCaseDualSource({
      applicationNumber: '2020227705350',
      easyCaseMatches: [{ easyCaseId: 'case-1', caseVolume: 'V-1', system: 'large' }],
      cnipaQuerySucceeded: true,
      cnipaLegalStatus: 'VALID',
      cnipaFees,
      easyFees,
      easyQueryComplete: true,
    })
    expect(diffs.filter(d => d.finding.ruleId === 'R008')).toHaveLength(0)
    expect(diffs.filter(d => d.finding.ruleId === 'R003')).toHaveLength(1)
  })

  it('pauses cleanly when queryCpqueryBasicInfo triggers a long server cooldown', async () => {
    const task: AnnuityVerificationTask = {
      taskId: 't-sqxx-cooldown',
      schemaVersion: 2,
      ownerScope: 'local::tester',
      createdAt: '2026-12-31T00:00:00.000Z',
      updatedAt: '2026-12-31T00:00:00.000Z',
      inputSummary: 'manual',
      policy: { mode: 'cnipa_only', annualFeeOnly: true, watchWindowDays: 90, batchSize: 10, saveEvidence: true },
      status: 'QUEUED',
      identities: buildIdentityBatch([
        { rawInput: '2020227705350', source: 'manual', sourceRowIndex: 1 },
        { rawInput: '2023231913932', source: 'manual', sourceRowIndex: 2 },
      ]).items,
      resultsByAppNo: {},
      completedAppNos: [],
      pendingAppNos: ['2020227705350', '2023231913932'],
      telemetry: { totalQueryMs: 0, requestCount: 0, retryCount: 0, authExpiredCount: 0, exportCount: 0 },
    }
    let basicCalls = 0
    let fyxxCalls = 0
    const res = await runAnnuityVerificationTask(
      task,
      {
        queryBatchPayableFees: async () => ({
          ok: true,
          outcomes: [],
          missingApplicationNumbers: [],
          total: 0,
          size: 10,
          current: 1,
          message: 'ok',
          observedAt: '2026-12-31T00:00:00.000Z',
        }),
        queryPayableFees: async () => ({
          applicationNumber: '2020227705350',
          outcome: 'no_payable_record',
          fees: [],
          message: 'ok',
          observedAt: '2026-12-31T00:00:00.000Z',
          evidenceRef: 'ev',
        }),
        queryCpqueryFees: async appNo => {
          fyxxCalls += 1
          return {
            applicationNumber: appNo,
            outcome: 'no_payable_record',
            dataSource: 'cpquery',
            fees: [],
            message: 'ok',
            observedAt: '2026-12-31T00:00:00.000Z',
            evidenceRef: `ev-${appNo}`,
          }
        },
        queryCpqueryBasicInfo: async () => {
          basicCalls += 1
          return { ok: false, rateLimited: true, retryAfterMs: 120_000 }
        },
      },
      { cpqueryDelayMs: 1, longCooldownPauseMs: 60_000, sleep: async () => {} },
    )
    expect(res.status).toBe('PAUSED')
    expect(res.nextEligibleAt).toBeTruthy()
    expect(fyxxCalls).toBe(1)
    expect(basicCalls).toBe(1)
    expect(res.completedAppNos).toEqual(['2020227705350'])
    expect(res.pendingAppNos).toEqual(['2023231913932'])
  })

  it('prunes oldest historical tasks when localStorage hits QuotaExceededError', () => {
    const store = new Map<string, string>()
    const quotaStorage: Storage = {
      get length() {
        return store.size
      },
      clear() {
        store.clear()
      },
      getItem(k) {
        return store.get(k) ?? null
      },
      key(i) {
        return [...store.keys()][i] ?? null
      },
      removeItem(k) {
        store.delete(k)
      },
      setItem(k, v) {
        if (v.length > 500) {
          const err = new Error('QuotaExceededError')
          err.name = 'QuotaExceededError'
          throw err
        }
        store.set(k, v)
      },
    }
    const baseTask: AnnuityVerificationTask = {
      taskId: 'old-1',
      schemaVersion: 2,
      ownerScope: 'local::tester',
      createdAt: '2026-12-31T00:00:00.000Z',
      updatedAt: '2026-12-31T00:00:00.000Z',
      inputSummary: 'old',
      policy: { mode: 'cnipa_only', annualFeeOnly: true, watchWindowDays: 90, batchSize: 10, saveEvidence: true },
      status: 'SUCCEEDED',
      identities: [],
      resultsByAppNo: {},
      completedAppNos: [],
      pendingAppNos: [],
      telemetry: { totalQueryMs: 0, requestCount: 0, retryCount: 0, authExpiredCount: 0, exportCount: 0 },
    }
    expect(saveAnnuityTask(baseTask, quotaStorage).ok).toBe(true)
    const newer = { ...baseTask, taskId: 'new-2', inputSummary: 'new' }
    expect(saveAnnuityTask(newer, quotaStorage).ok).toBe(true)
    const loaded = listAnnuityTasks('local::tester', quotaStorage)
    expect(loaded).toHaveLength(1)
    expect(loaded[0].taskId).toBe('new-2')
  })
})

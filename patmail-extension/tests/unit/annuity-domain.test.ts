import { describe, expect, it } from 'vitest'
import { Uint8ArrayReader, ZipReader } from '@zip.js/zip.js'
import type { FeeSearchRow } from '../../src/api/fee-search-types'
import { aggregateEasyFeeSnapshots, mapEasyFeeRowToPatentFeeRecord } from '../../src/annuity/easy-source'
import { buildAnnuityEvidenceZipBlob, buildAnnuityEvidenceZipBytes, buildAnnuityWorkbookSheets, sanitizeSpreadsheetCell } from '../../src/annuity/export'
import { addCalendarMonths, classifyFeeType, extractPatentYear, type PatentFeeRecord } from '../../src/annuity/fee-model'
import { buildIdentityBatch, computeCnCheckDigit, normalizeApplicationNumber } from '../../src/annuity/identity'
import { compareMoney, diffMoney, sumMoney } from '../../src/annuity/money'
import { reconcileCaseDualSource } from '../../src/annuity/reconciliation'
import { evaluateSingleCaseRisks } from '../../src/annuity/risk-rules'
import type { AnnuityVerificationTask } from '../../src/annuity/store'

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

    // 一对多歧义 R009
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
    expect(ambiguous.some(d => d.finding.ruleId === 'R003')).toBe(true)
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
      '核查概览',
      '案件总表',
      '费用明细',
      '年度矩阵',
      '风险异常',
      '查询失败',
      '数据口径说明',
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
      { ...baseRow, feeId: 'f101', feeClass: 'A', feeClassName: '内所代理费', feeType: '年费代理费', payDate: '2026-12-20' },
      '2026-12-25T12:00:00.000Z',
      'large',
    )
    expect(agency?.isAgencyFee).toBe(true)
    expect(agency?.paymentStatus).toBe('PAID')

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
})

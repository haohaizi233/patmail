import { TextReader, Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from '@zip.js/zip.js'
import { downloadXlsxSheets, xlsxBookBytes, type XlsxSheet } from '../customer/xlsx-table'
import { downloadNamedBlob } from '../utils/download-blob'
import type { EasyNearestAnnualFee } from './easy-source'
import type { FeeReductionCaseResult } from './fee-reduction-filing'
import type { PatentFeeRecord } from './fee-model'
import {
  formatConfidenceLabel,
  formatCurrencyLabel,
  formatErrorCodeLabel,
  formatExecutionStatusLabel,
  formatFeeCategoryLabel,
  formatFeeSourceLabel,
  formatLegalStatusLabel,
  formatLocalDateTime,
  formatManualReviewStatusLabel,
  formatPaymentStatusLabel,
  formatRiskStatusLabel,
  formatSeverityLabel,
} from './labels'
import { compareMoney } from './money'
import type { AnnuityCaseResult, AnnuityVerificationTask } from './store'

/**
 * CSV / Excel 公式注入防护：以 = + - @ \t \r 开头的值前加单引号。
 */
export function sanitizeSpreadsheetCell(value: unknown): string {
  if (value === null || value === undefined) return ''
  const str = typeof value === 'string'
    ? value
    : typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint'
      ? String(value)
      : JSON.stringify(value)
  if (!str) return ''
  if (/^[=+\-@\t\r]/.test(str)) {
    return `'${str}`
  }
  return str
}

function asTextCell(value: unknown): string {
  return sanitizeSpreadsheetCell(value)
}

export function pickNearestAnnualFee(result: AnnuityCaseResult): PatentFeeRecord | null {
  const unpaid = result.cnipaFees
    .filter(f => f.paymentStatus === 'UNPAID' || f.paymentStatus === 'PARTIALLY_PAID')
    .sort((a, b) => (a.normalDueDate ?? '9999-99-99').localeCompare(b.normalDueDate ?? '9999-99-99'))
  if (unpaid.length > 0) return unpaid[0]
  const paid = result.cnipaFees
    .filter(f => f.paymentStatus === 'PAID')
    .sort((a, b) => (b.patentYear ?? 0) - (a.patentYear ?? 0))
  return paid[0] ?? null
}

function formatNearestFeeStatus(result: AnnuityCaseResult, fee: PatentFeeRecord | null): string {
  if (!fee) {
    if (result.executionStatus === 'FAILED' || result.executionStatus === 'UNKNOWN') return '查询失败'
    return result.feeStatus === 'NO_PAYABLE_RECORD' ? '无应缴记录' : '未知'
  }
  if (fee.paymentStatus === 'UNPAID') return '未缴'
  if (fee.paymentStatus === 'PAID') return '已缴'
  if (fee.paymentStatus === 'PARTIALLY_PAID') return '部分已缴'
  return '未知'
}

export function pickNearestEasyAnnualFee(result: AnnuityCaseResult): EasyNearestAnnualFee | null {
  if (result.easyNearestAnnualFee) return result.easyNearestAnnualFee
  const easyOfficial = result.easyFees.filter(f => !f.isAgencyFee && f.feeCategory === 'ANNUAL_FEE')
  if (easyOfficial.length === 0) return null
  const unpaid = easyOfficial
    .filter(f => f.paymentStatus === 'UNPAID' || f.paymentStatus === 'PARTIALLY_PAID')
    .sort((a, b) => {
      const ya = a.patentYear ?? 999
      const yb = b.patentYear ?? 999
      if (ya !== yb) return ya - yb
      return (a.normalDueDate ?? '9999-99-99').localeCompare(b.normalDueDate ?? '9999-99-99')
    })
  const picked = unpaid[0]
  if (!picked) return null
  return {
    patentYear: picked.patentYear,
    yearLabel: picked.patentYear !== null ? `第${picked.patentYear}年年费` : (picked.feeType ?? picked.feeTypeRaw ?? null),
    amount: picked.payableAmount ?? picked.paidAmount ?? null,
    dueDate: picked.normalDueDate ?? null,
    source: 'fee_fallback',
  }
}

/**
 * 知易通与官网最近一期应缴年费校对（对齐导出清单 Sheet 2 C13 规则）：
 * - 一致 -> 【正常】
 * - 年度不一致 -> 【缴费年度不一致】
 * - 金额不一致 -> 【缴费金额不一致】
 * - 均不一致 -> 【缴费年度不一致】【缴费金额不一致】
 */
export function evaluateEasyVsCnipaCheck(result: AnnuityCaseResult): string {
  if (result.executionStatus !== 'SUCCEEDED') return '【待核查】'
  const cnipa = pickNearestAnnualFee(result)
  const easy = pickNearestEasyAnnualFee(result)
  if (!easy && !cnipa) return '【正常】'
  if (!easy && cnipa) return '【知易通无应缴记录】'
  if (easy && !cnipa) return '【官网无应缴记录】'
  if (!easy || !cnipa) return '【待核查】'

  const tags: string[] = []
  const yearMismatch =
    easy.patentYear !== null && cnipa.patentYear !== null
      ? easy.patentYear !== cnipa.patentYear
      : (easy.yearLabel || '') !== (cnipa.feeType || cnipa.feeTypeRaw || '')
  if (yearMismatch) tags.push('【缴费年度不一致】')

  const cmp = compareMoney(easy.amount, cnipa.payableAmount ?? cnipa.paidAmount)
  if (cmp !== null && cmp !== 0) tags.push('【缴费金额不一致】')

  return tags.length > 0 ? tags.join('') : '【正常】'
}

export function buildAnnuityWorkbookSheets(
  task: AnnuityVerificationTask,
  filteredResults?: readonly AnnuityCaseResult[],
): XlsxSheet[] {
  const results = filteredResults ? [...filteredResults] : Object.values(task.resultsByAppNo)
  const isDual = task.policy.mode === 'dual_easy'

  const officialListHeaders = [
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
  ]

  const dualListHeaders = [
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
  ]

  const officialListSheet: XlsxSheet = isDual
    ? {
        name: '知易通年费核查清单',
        rows: [
          dualListHeaders,
          ...results.map((r, idx) => {
            const nearest = pickNearestAnnualFee(r)
            const easyNearest = pickNearestEasyAnnualFee(r)
            return [
              String(idx + 1),
              asTextCell(r.identity.caseVolume ?? ''),
              asTextCell(r.identity.clientName ?? ''),
              asTextCell(r.applicationNumber),
              asTextCell(r.basicInfo?.applicationDate ?? ''),
              asTextCell(r.basicInfo?.patentTitle ?? r.identity.patentTitle ?? ''),
              asTextCell(r.basicInfo?.applicant ?? r.identity.clientName ?? ''),
              asTextCell(r.basicInfo?.patentType ?? r.identity.patentType ?? ''),
              asTextCell(easyNearest?.yearLabel ?? ''),
              asTextCell(nearest?.feeType ?? nearest?.feeTypeRaw ?? ''),
              easyNearest?.amount ?? '',
              nearest ? (nearest.payableAmount ?? nearest.paidAmount ?? '') : '',
              asTextCell(easyNearest?.dueDate ?? ''),
              asTextCell(nearest?.normalDueDate ?? ''),
              formatNearestFeeStatus(r, nearest),
              r.daysToDue === null ? '' : String(r.daysToDue),
              asTextCell(formatLegalStatusLabel(r.basicInfo?.officialCaseStatus ?? r.basicInfo?.legalStatusText ?? r.legalStatus)),
              asTextCell(evaluateEasyVsCnipaCheck(r)),
            ]
          }),
        ],
      }
    : {
        name: '官网年费核查清单',
        rows: [
          officialListHeaders,
          ...results.map((r, idx) => {
            const nearest = pickNearestAnnualFee(r)
            return [
              String(idx + 1),
              asTextCell(r.applicationNumber),
              asTextCell(r.basicInfo?.applicationDate ?? ''),
              asTextCell(r.basicInfo?.patentTitle ?? r.identity.patentTitle ?? ''),
              asTextCell(r.basicInfo?.applicant ?? r.identity.clientName ?? ''),
              asTextCell(r.basicInfo?.patentType ?? r.identity.patentType ?? ''),
              asTextCell(nearest?.feeType ?? nearest?.feeTypeRaw ?? ''),
              nearest ? (nearest.payableAmount ?? nearest.paidAmount ?? '') : '',
              asTextCell(nearest?.normalDueDate ?? ''),
              formatNearestFeeStatus(r, nearest),
              r.daysToDue === null ? '' : String(r.daysToDue),
              asTextCell(formatLegalStatusLabel(r.basicInfo?.officialCaseStatus ?? r.basicInfo?.legalStatusText ?? r.legalStatus)),
            ]
          }),
        ],
      }

  const summarySheet: XlsxSheet = {
    name: '核查概览',
    rows: [
      ['指标', '数值'],
      ['任务 ID', asTextCell(task.taskId)],
      ['核查模式', task.policy.mode === 'dual_easy' ? '知易通 × 官网双源核查' : '仅查官网年费'],
      ['关注周期（天）', String(task.policy.watchWindowDays)],
      ['任务状态', asTextCell(formatExecutionStatusLabel(task.status))],
      ['总案件数（去重）', String(results.length)],
      ['查询成功数', String(results.filter(r => r.executionStatus === 'SUCCEEDED').length)],
      ['查询失败/未知数', String(results.filter(r => r.executionStatus === 'FAILED' || r.executionStatus === 'UNKNOWN').length)],
      ['有应缴记录案件数', String(results.filter(r => r.feeStatus === 'UNPAID').length)],
      ['无应缴记录案件数', String(results.filter(r => r.feeStatus === 'NO_PAYABLE_RECORD').length)],
      ['严重风险发现数', String(results.flatMap(r => r.findings).filter(f => f.severity === 'P0').length)],
      ['高风险发现数', String(results.flatMap(r => r.findings).filter(f => f.severity === 'P1').length)],
      ['双源异常数', String(results.flatMap(r => r.reconciliationDiffs).length)],
      ['请求次数', String(task.telemetry.requestCount)],
      ['更新时间', asTextCell(formatLocalDateTime(task.updatedAt))],
    ],
  }

  const casesSheet: XlsxSheet = {
    name: '案件总表',
    rows: [
      ['序号', '我方文号', '申请号', '专利名称', '客户', '专利类型', '官方法律状态', '当前费用状态', '应缴合计', '最近正常期限', '距期限天数', '风险级别', '查询状态', '查询时间', '人工复核'],
      ...results.map((r, idx) => [
        String(idx + 1),
        asTextCell(r.identity.caseVolume ?? ''),
        asTextCell(r.applicationNumber),
        asTextCell(r.identity.patentTitle ?? ''),
        asTextCell(r.identity.clientName ?? ''),
        asTextCell(r.identity.patentType ?? ''),
        asTextCell(formatLegalStatusLabel(r.basicInfo?.officialCaseStatus ?? r.basicInfo?.legalStatusText ?? r.legalStatus)),
        asTextCell(formatPaymentStatusLabel(r.feeStatus)),
        r.payableTotal ?? '', // 未知留空，绝不导 0
        asTextCell(r.nearestDueDate ?? ''),
        r.daysToDue === null ? '' : String(r.daysToDue),
        asTextCell(formatRiskStatusLabel(r.riskStatus)),
        asTextCell(formatExecutionStatusLabel(r.executionStatus)),
        asTextCell(formatLocalDateTime(r.observedAt)),
        asTextCell(r.manualReview ? `${formatManualReviewStatusLabel(r.manualReview.status)}：${r.manualReview.note}` : ''),
      ]),
    ],
  }

  const feeDetailRows: string[][] = [
    ['申请号', '我方文号', '数据来源', '费用分类', '标准化名称', '原始名称', '专利年度', '应缴金额', '已缴金额', '滞纳金', '币种', '正常期限', '缴费状态', '查询时间', '证据引用'],
  ]
  for (const r of results) {
    for (const f of [...r.cnipaFees, ...r.easyFees]) {
      feeDetailRows.push([
        asTextCell(r.applicationNumber),
        asTextCell(r.identity.caseVolume ?? ''),
        asTextCell(formatFeeSourceLabel(f.source)),
        asTextCell(formatFeeCategoryLabel(f.feeCategory)),
        asTextCell(f.feeType ?? ''),
        asTextCell(f.feeTypeRaw ?? ''),
        f.patentYear === null ? '' : String(f.patentYear),
        f.payableAmount ?? '',
        f.paidAmount ?? '',
        f.surchargeAmount ?? '',
        asTextCell(formatCurrencyLabel(f.currency)),
        asTextCell(f.normalDueDate ?? ''),
        asTextCell(formatPaymentStatusLabel(f.paymentStatus)),
        asTextCell(formatLocalDateTime(f.observedAt)),
        asTextCell(f.evidenceRef ?? ''),
      ])
    }
  }
  const feesSheet: XlsxSheet = { name: '费用明细', rows: feeDetailRows }

  const yearColumns = Array.from({ length: 20 }, (_, i) => i + 1)
  const matrixRows: string[][] = [
    ['申请号', '我方文号', ...yearColumns.map(y => `第${y}年`)],
  ]
  for (const r of results) {
    const cells = yearColumns.map(y => {
      const hit = r.cnipaFees.find(f => f.patentYear === y)
      if (!hit) return '未知'
      if (hit.feeCategory === 'SURCHARGE') return '滞纳金'
      if (hit.paymentStatus === 'UNPAID') return `待缴(${hit.payableAmount ?? '?'})`
      if (hit.paymentStatus === 'PAID') return '已缴'
      return formatPaymentStatusLabel(hit.paymentStatus)
    })
    matrixRows.push([asTextCell(r.applicationNumber), asTextCell(r.identity.caseVolume ?? ''), ...cells])
  }
  const matrixSheet: XlsxSheet = { name: '年度矩阵', rows: matrixRows }

  const riskRows: string[][] = [
    ['申请号', '我方文号', '规则ID', '风险级别', '确认程度', '标题', '说明', '官网值', '知易通值', '差异', '建议动作', '证据引用'],
  ]
  for (const r of results) {
    const diffByFinding = new Map(r.reconciliationDiffs.map(d => [d.finding.findingId, d]))
    for (const f of r.findings) {
      const d = diffByFinding.get(f.findingId)
      riskRows.push([
        asTextCell(r.applicationNumber),
        asTextCell(r.identity.caseVolume ?? ''),
        asTextCell(f.ruleId),
        asTextCell(formatSeverityLabel(f.severity)),
        asTextCell(formatConfidenceLabel(f.confidence)),
        asTextCell(f.title),
        asTextCell(f.description),
        asTextCell(d?.cnipaValue ?? ''),
        asTextCell(d?.easyValue ?? ''),
        asTextCell(d?.diffValue ?? ''),
        asTextCell(f.recommendedAction),
        asTextCell(f.evidenceRefs.join('; ')),
      ])
    }
  }
  const risksSheet: XlsxSheet = { name: '风险异常', rows: riskRows }

  const failRows: string[][] = [
    ['原始输入', '标准化申请号', '输入行号', '失败阶段', '错误分类', '错误摘要', '重试次数', '可重试'],
    ...results
      .filter(r => r.executionStatus === 'FAILED' || r.executionStatus === 'UNKNOWN' || r.executionStatus === 'AUTH_REQUIRED')
      .map(r => [
        asTextCell(r.identity.rawInput),
        asTextCell(r.applicationNumber),
        String(r.identity.sourceRowIndex ?? ''),
        asTextCell(formatExecutionStatusLabel(r.executionStatus)),
        asTextCell(formatErrorCodeLabel(r.errorCode)),
        asTextCell(r.errorMessage ?? ''),
        String(r.retryCount),
        r.errorCode === 'invalid_number' ? '否' : '是',
      ]),
  ]
  const failsSheet: XlsxSheet = { name: '查询失败', rows: failRows }

  const legendSheet: XlsxSheet = {
    name: '数据口径说明',
    rows: [
      ['说明项', '口径'],
      ['无应缴记录', '当前应缴费列表未返回费用记录，不代表历史费用已全部缴纳。'],
      ['状态未知', '查询失败、响应结构异常或权限不足时返回，严禁解读为正常。'],
      ['已逾期', '超过正常缴费期限，不代表专利权已终止；滞纳金补缴窗口按精确日历月份计算。'],
      ['金额精度', '内部采用 BigInt 定点数运算，未知金额导出留空，绝不默认填 0。'],
      ['安全边界', '报告不包含 Cookie、SESSION、Token 等认证信息，所有文本单元格已做公式注入防护。'],
    ],
  }

  return [officialListSheet, summarySheet, casesSheet, feesSheet, matrixSheet, risksSheet, failsSheet, legendSheet]
}

export function buildFeeReductionWorkbookSheets(
  results: readonly FeeReductionCaseResult[],
): XlsxSheet[] {
  const summaryRows: string[][] = [
    ['序号', '备案人名称', '备案证件号码', '备案日期', '备案年度', '备案有效日', '备案状态'],
  ]
  const detailRows: string[][] = [
    ['序号', '业务类型', '备案人类型', '备案人名称', '备案证件号码', '备案证件类型', '备案日期', '备案年度', '备案有效日', '备案状态', '查询时间'],
  ]
  let seq = 1
  for (const item of results) {
    if (item.records.length === 0) {
      summaryRows.push([
        String(seq),
        asTextCell(item.filerName),
        asTextCell(item.idNumber),
        '',
        '',
        '',
        asTextCell(item.outcome === 'no_record' ? '未查到备案记录' : (item.errorMessage || formatExecutionStatusLabel(item.executionStatus))),
      ])
      detailRows.push([
        String(seq),
        '',
        '',
        asTextCell(item.filerName),
        asTextCell(item.idNumber),
        '',
        '',
        '',
        '',
        asTextCell(item.outcome === 'no_record' ? '未查到备案记录' : (item.errorMessage || formatExecutionStatusLabel(item.executionStatus))),
        asTextCell(formatLocalDateTime(item.observedAt)),
      ])
      seq += 1
      continue
    }
    for (const rec of item.records) {
      summaryRows.push([
        String(seq),
        asTextCell(rec.filerName),
        asTextCell(rec.idNumber),
        asTextCell(rec.filingDate ?? ''),
        asTextCell(rec.filingYear ?? ''),
        asTextCell(rec.validUntil ?? ''),
        asTextCell(rec.filingStatus ?? ''),
      ])
      detailRows.push([
        String(seq),
        asTextCell(rec.businessType ?? ''),
        asTextCell(rec.filerType ?? ''),
        asTextCell(rec.filerName),
        asTextCell(rec.idNumber),
        asTextCell(rec.idType ?? ''),
        asTextCell(rec.filingDate ?? ''),
        asTextCell(rec.filingYear ?? ''),
        asTextCell(rec.validUntil ?? ''),
        asTextCell(rec.filingStatus ?? ''),
        asTextCell(formatLocalDateTime(item.observedAt)),
      ])
      seq += 1
    }
  }
  return [
    { name: '官网费减备案情况清单', rows: summaryRows },
    { name: '完整备案明细', rows: detailRows },
  ]
}

export function exportFeeReductionReportXlsx(results: readonly FeeReductionCaseResult[]): void {
  const datePart = new Date().toISOString().slice(0, 10)
  downloadXlsxSheets(buildFeeReductionWorkbookSheets(results), `官网费减备案情况核查报告_${datePart}.xlsx`)
}

export function exportAnnuityReportXlsx(
  task: AnnuityVerificationTask,
  filteredResults?: readonly AnnuityCaseResult[],
): void {
  const datePart = new Date().toISOString().slice(0, 10)
  const sheets = buildAnnuityWorkbookSheets(task, filteredResults)
  downloadXlsxSheets(sheets, `专利年费智能核查报告_${datePart}.xlsx`)
}

export async function buildAnnuityEvidenceZipBytes(
  task: AnnuityVerificationTask,
  filteredResults?: readonly AnnuityCaseResult[],
): Promise<Uint8Array> {
  const datePart = new Date().toISOString().slice(0, 10)
  const results = filteredResults ? [...filteredResults] : Object.values(task.resultsByAppNo)
  const sheets = buildAnnuityWorkbookSheets(task, results)
  const xlsxBytes = new Uint8Array(xlsxBookBytes(sheets))

  const sanitizedRecords = results.map(r => ({
    applicationNumber: r.applicationNumber,
    caseVolume: r.identity.caseVolume ?? null,
    executionStatus: r.executionStatus,
    legalStatus: r.legalStatus,
    feeStatus: r.feeStatus,
    riskStatus: r.riskStatus,
    payableTotal: r.payableTotal,
    nearestDueDate: r.nearestDueDate,
    observedAt: r.observedAt,
    evidenceRefs: r.evidenceRefs,
    cnipaFees: r.cnipaFees.map(f => ({
      feeTypeRaw: f.feeTypeRaw,
      feeCategory: f.feeCategory,
      patentYear: f.patentYear,
      payableAmount: f.payableAmount,
      currency: f.currency,
      normalDueDate: f.normalDueDate,
      paymentStatus: f.paymentStatus,
    })),
    findings: r.findings.map(f => ({
      ruleId: f.ruleId,
      severity: f.severity,
      confidence: f.confidence,
      title: f.title,
      description: f.description,
    })),
    manualReview: r.manualReview ?? null,
  }))

  const evidenceIndex = {
    schemaVersion: 1,
    taskId: task.taskId,
    generatedAt: new Date().toISOString(),
    policy: task.policy,
    status: task.status,
    counts: {
      total: results.length,
      succeeded: results.filter(r => r.executionStatus === 'SUCCEEDED').length,
      failedOrUnknown: results.filter(r => r.executionStatus === 'FAILED' || r.executionStatus === 'UNKNOWN').length,
      unpaid: results.filter(r => r.feeStatus === 'UNPAID').length,
      noPayableRecord: results.filter(r => r.feeStatus === 'NO_PAYABLE_RECORD').length,
    },
    files: [
      `专利年费智能核查报告_${datePart}.xlsx`,
      'sanitized-fee-records.json',
      'evidence-index.json',
    ],
    securityNote: '本证据包不包含任何 Cookie、SESSION、Authorization 或令牌字段。',
  }

  const writer = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false })
  await writer.add(`专利年费智能核查报告_${datePart}.xlsx`, new Uint8ArrayReader(xlsxBytes))
  await writer.add('sanitized-fee-records.json', new TextReader(JSON.stringify(sanitizedRecords, null, 2)))
  await writer.add('evidence-index.json', new TextReader(JSON.stringify(evidenceIndex, null, 2)))
  return writer.close()
}

export async function buildAnnuityEvidenceZipBlob(
  task: AnnuityVerificationTask,
  filteredResults?: readonly AnnuityCaseResult[],
): Promise<Blob> {
  const bytes = await buildAnnuityEvidenceZipBytes(task, filteredResults)
  return new Blob([new Uint8Array(bytes)], { type: 'application/zip' })
}

export async function exportAnnuityEvidenceZip(
  task: AnnuityVerificationTask,
  filteredResults?: readonly AnnuityCaseResult[],
): Promise<void> {
  const datePart = new Date().toISOString().slice(0, 10)
  const blob = await buildAnnuityEvidenceZipBlob(task, filteredResults)
  downloadNamedBlob(blob, `专利年费智能核查证据包_${datePart}.zip`)
}

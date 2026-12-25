import { TextReader, Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from '@zip.js/zip.js'
import { downloadXlsxSheets, xlsxBookBytes, type XlsxSheet } from '../customer/xlsx-table'
import { downloadNamedBlob } from '../utils/download-blob'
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

export function buildAnnuityWorkbookSheets(
  task: AnnuityVerificationTask,
  filteredResults?: readonly AnnuityCaseResult[],
): XlsxSheet[] {
  const results = filteredResults ? [...filteredResults] : Object.values(task.resultsByAppNo)

  const summarySheet: XlsxSheet = {
    name: '核查概览',
    rows: [
      ['指标', '数值'],
      ['任务 ID', asTextCell(task.taskId)],
      ['核查模式', task.policy.mode === 'dual_easy' ? 'CNIPA × EASY 双源核查' : '仅查询 CNIPA'],
      ['关注周期（天）', String(task.policy.watchWindowDays)],
      ['任务状态', asTextCell(task.status)],
      ['总案件数（去重）', String(results.length)],
      ['查询成功数', String(results.filter(r => r.executionStatus === 'SUCCEEDED').length)],
      ['查询失败/未知数', String(results.filter(r => r.executionStatus === 'FAILED' || r.executionStatus === 'UNKNOWN').length)],
      ['有应缴记录案件数', String(results.filter(r => r.feeStatus === 'UNPAID').length)],
      ['无应缴记录案件数', String(results.filter(r => r.feeStatus === 'NO_PAYABLE_RECORD').length)],
      ['P0 风险发现数', String(results.flatMap(r => r.findings).filter(f => f.severity === 'P0').length)],
      ['P1 风险发现数', String(results.flatMap(r => r.findings).filter(f => f.severity === 'P1').length)],
      ['双源异常数', String(results.flatMap(r => r.reconciliationDiffs).length)],
      ['请求次数', String(task.telemetry.requestCount)],
      ['更新时间', asTextCell(task.updatedAt)],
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
        asTextCell(r.legalStatus),
        asTextCell(r.feeStatus),
        r.payableTotal ?? '', // 未知留空，绝不导 0
        asTextCell(r.nearestDueDate ?? ''),
        r.daysToDue === null ? '' : String(r.daysToDue),
        asTextCell(r.riskStatus),
        asTextCell(r.executionStatus),
        asTextCell(r.observedAt ?? ''),
        asTextCell(r.manualReview ? `${r.manualReview.status}: ${r.manualReview.note}` : ''),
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
        asTextCell(f.source),
        asTextCell(f.feeCategory),
        asTextCell(f.feeType ?? ''),
        asTextCell(f.feeTypeRaw ?? ''),
        f.patentYear === null ? '' : String(f.patentYear),
        f.payableAmount ?? '',
        f.paidAmount ?? '',
        f.surchargeAmount ?? '',
        asTextCell(f.currency ?? ''),
        asTextCell(f.normalDueDate ?? ''),
        asTextCell(f.paymentStatus),
        asTextCell(f.observedAt),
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
      return hit.paymentStatus
    })
    matrixRows.push([asTextCell(r.applicationNumber), asTextCell(r.identity.caseVolume ?? ''), ...cells])
  }
  const matrixSheet: XlsxSheet = { name: '年度矩阵', rows: matrixRows }

  const riskRows: string[][] = [
    ['申请号', '我方文号', '规则ID', '风险级别', '确认程度', '标题', '说明', 'CNIPA值', 'EASY值', '差异', '建议动作', '证据引用'],
  ]
  for (const r of results) {
    const diffByFinding = new Map(r.reconciliationDiffs.map(d => [d.finding.findingId, d]))
    for (const f of r.findings) {
      const d = diffByFinding.get(f.findingId)
      riskRows.push([
        asTextCell(r.applicationNumber),
        asTextCell(r.identity.caseVolume ?? ''),
        asTextCell(f.ruleId),
        asTextCell(f.severity),
        asTextCell(f.confidence),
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
        asTextCell(r.executionStatus),
        asTextCell(r.errorCode ?? ''),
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
      ['NO_PAYABLE_RECORD', '当前应缴费列表未返回费用记录，不代表历史费用已全部缴纳。'],
      ['UNKNOWN', '查询失败、响应结构异常或权限不足时返回，严禁解读为正常。'],
      ['OVERDUE', '超过正常缴费期限，不代表专利权已终止；滞纳金补缴窗口按精确日历月份计算。'],
      ['金额精度', '内部采用 BigInt 定点数运算，未知金额导出留空，绝不默认填 0。'],
      ['安全边界', '报告不包含 Cookie、SESSION、Token 等认证信息，所有文本单元格已做公式注入防护。'],
    ],
  }

  return [summarySheet, casesSheet, feesSheet, matrixSheet, risksSheet, failsSheet, legendSheet]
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

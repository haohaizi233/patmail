import { TextReader, Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from '@zip.js/zip.js'
import { downloadXlsxSheets, xlsxBookBytes, type XlsxSheet } from '../customer/xlsx-table'
import { downloadNamedBlob } from '../utils/download-blob'
import type { EasyNearestAnnualFee } from './easy-source'
import {
  filterFeeReductionResultsByYearRange,
  type FeeReductionCaseResult,
  type FeeReductionYearRange,
} from './fee-reduction-filing'
import { resolveSurchargeSummary, type PatentFeeRecord } from './fee-model'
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
import { ANNUITY_RULE_VERSION } from './risk-rules'
import type { AnnuityCaseResult, AnnuityVerificationTask } from './store'
import {
  deriveCoverage,
  deriveTaskSummary,
  deriveVerdict,
  pickEasyNearestCandidate,
  selectLatestHistoricalPaidAnnualFee,
  selectNearestPayableAnnualFee,
} from './verdict'

function hasLeadingFormulaPrefix(str: string): boolean {
  let i = 0
  while (i < str.length) {
    const code = str.charCodeAt(i)
    const ch = str[i]
    if (ch === '\t' || ch === '\r' || ch === '=' || ch === '+' || ch === '-' || ch === '@') {
      return true
    }
    if (code <= 0x1f || /\s/.test(ch)) {
      i += 1
      continue
    }
    return false
  }
  return false
}

/**
 * CSV / Excel 公式注入防护：以空白/控制字符后的 = + - @ \t \r 开头的值前加单引号。
 */
export function sanitizeSpreadsheetCell(value: unknown): string {
  if (value === null || value === undefined) return ''
  const str = typeof value === 'string'
    ? value
    : typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint'
      ? String(value)
      : JSON.stringify(value)
  if (!str) return ''
  if (hasLeadingFormulaPrefix(str)) {
    return `'${str}`
  }
  return str
}

function asTextCell(value: unknown): string {
  return sanitizeSpreadsheetCell(value)
}

/**
 * 选择最近一期应缴年费（A10/A11）：
 * 委托给领域单一事实源 selectNearestPayableAnnualFee，
 * 严禁返回滞纳金/其他费用或历史已缴记录。
 */
export function pickNearestAnnualFee(result: AnnuityCaseResult): PatentFeeRecord | null {
  return selectNearestPayableAnnualFee(result.cnipaFees).selected
}

function formatNearestFeeStatus(result: AnnuityCaseResult, fee: PatentFeeRecord | null): string {
  if (!fee) {
    if (result.executionStatus === 'FAILED' || result.executionStatus === 'UNKNOWN') return '查询失败'
    if (result.executionStatus === 'AUTH_REQUIRED') return '需重新登录'
    const sel = selectNearestPayableAnnualFee(result.cnipaFees)
    if (sel.unknownCandidates.length > 0) return '未知'
    if (result.feeStatus === 'PAID' || selectLatestHistoricalPaidAnnualFee(result.cnipaFees)) {
      return '历史已缴（无待缴）'
    }
    return result.feeStatus === 'NO_PAYABLE_RECORD' ? '无应缴记录' : '未知'
  }
  if (fee.paymentStatus === 'UNPAID') return '未缴'
  if (fee.paymentStatus === 'PAID') return '已缴'
  if (fee.paymentStatus === 'PARTIALLY_PAID') return '部分已缴'
  return '未知'
}

export function pickNearestEasyAnnualFee(result: AnnuityCaseResult): EasyNearestAnnualFee | null {
  return pickEasyNearestCandidate(result).fee
}

/**
 * 知易通与官网最近一期应缴年费校对（单一事实源 deriveVerdict）。
 * 修复 A09（金额缺失不可正常）、A12（R010 不可正常）、S03（R009 多案卷冲突）。
 */
export function evaluateEasyVsCnipaCheck(result: AnnuityCaseResult): string {
  return deriveVerdict(result, 'dual_easy').label
}

function todayLocalIsoDate(): string {
  const now = new Date()
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

export interface AnnuityExportOptions {
  scopeLabel?: string
  asOfDate?: string
}

export function buildAnnuityWorkbookSheets(
  task: AnnuityVerificationTask,
  filteredResults?: readonly AnnuityCaseResult[],
  options?: AnnuityExportOptions,
): XlsxSheet[] {
  const results = filteredResults ? [...filteredResults] : Object.values(task.resultsByAppNo)
  const isDual = task.policy.mode === 'dual_easy'
  const summary = deriveTaskSummary(task)
  const asOfDate = options?.asOfDate ?? todayLocalIsoDate()
  const scopeLabel = options?.scopeLabel ?? (filteredResults ? `筛选导出（${results.length} / ${summary.processedCount}）` : `全量导出（${results.length}）`)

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
    '当前应缴滞纳金',
    '当前应缴总计（含滞纳金）',
    '应缴滞纳金明细',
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
    '当前应缴滞纳金',
    '当前应缴总计（含滞纳金）',
    '应缴滞纳金明细',
  ]

  const officialListSheet: XlsxSheet = isDual
    ? {
        name: '知易通年费核查清单',
        rows: [
          dualListHeaders,
          ...results.map((r, idx) => {
            const nearest = pickNearestAnnualFee(r)
            const easyNearest = pickNearestEasyAnnualFee(r)
            const surchargeInfo = resolveSurchargeSummary(
              r.surchargeSchedule,
              selectNearestPayableAnnualFee(r.cnipaFees).surcharges,
              asOfDate,
            )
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
              surchargeInfo.currentSurchargeAmount ?? '',
              surchargeInfo.currentTotalAmount ?? '',
              asTextCell(surchargeInfo.detailText),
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
            const surchargeInfo = resolveSurchargeSummary(
              r.surchargeSchedule,
              selectNearestPayableAnnualFee(r.cnipaFees).surcharges,
              asOfDate,
            )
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
              surchargeInfo.currentSurchargeAmount ?? '',
              surchargeInfo.currentTotalAmount ?? '',
              asTextCell(surchargeInfo.detailText),
            ]
          }),
        ],
      }

  const summarySheet: XlsxSheet = {
    name: '核查概览',
    rows: [
      ['指标', '数值'],
      ...(summary.isPartialTask && summary.bannerLabel ? [['完整性警告', asTextCell(summary.bannerLabel)]] : []),
      ['任务 ID', asTextCell(task.taskId)],
      ['核查模式', task.policy.mode === 'dual_easy' ? '知易通 × 官网双源核查' : '仅查官网年费'],
      ['导出范围', asTextCell(scopeLabel)],
      ['规则版本', ANNUITY_RULE_VERSION],
      ...(options?.asOfDate ? [['核查基准日', asTextCell(options.asOfDate)]] : []),
      ['关注周期（天）', String(task.policy.watchWindowDays)],
      ['任务状态', asTextCell(formatExecutionStatusLabel(task.status))],
      ['总案件数（去重）', String(summary.totalCases)],
      ['已处理案件数', String(summary.processedCount)],
      ['完整核验数', String(summary.verifiedCompleteCount)],
      ['待核查/覆盖不足数', String(summary.needsReviewCount)],
      ['待处理/未执行数', String(summary.pendingCount)],
      ['查询失败/未知数', String(summary.failedCount + summary.unknownCount + summary.blockedCount)],
      ['有应缴记录案件数', String(summary.unpaidCount)],
      ['仅历史已缴案件数', String(summary.paidOnlyCount)],
      ['无应缴记录案件数', String(summary.noPayableCount)],
      ['双源一致数', String(summary.matchedCount)],
      ['双源不一致数', String(summary.mismatchCount)],
      ['多案卷冲突数', String(summary.identityConflictCount)],
      ['严重风险发现数', String(summary.p0Count)],
      ['高风险发现数', String(summary.p1Count)],
      ['双源异常数', String(summary.reconciliationDiffCount)],
      ['请求次数', String(task.telemetry.requestCount)],
      ['更新时间', asTextCell(formatLocalDateTime(task.updatedAt))],
    ],
  }

  const casesSheet: XlsxSheet = {
    name: '案件总表',
    rows: [
      [
        '序号', '我方文号', '申请号', '专利名称', '客户', '专利类型', '官方法律状态', '当前费用状态',
        '应缴合计', '最近正常期限', '距期限天数', '风险级别', '查询状态', '查询时间', '人工复核',
        '最近历史已缴', '滞纳金', '来源覆盖', '核查结论',
      ],
      ...results.map((r, idx) => {
        const latestPaid = r.latestHistoricalPaidAnnualFee ?? selectLatestHistoricalPaidAnnualFee(r.cnipaFees)
        const surcharges = selectNearestPayableAnnualFee(r.cnipaFees).surcharges
        const surchargeInfo = resolveSurchargeSummary(r.surchargeSchedule, surcharges, asOfDate)
        const cov = deriveCoverage(r, task.policy.mode, task.selectedEasySystems)
        const verdict = deriveVerdict(r, task.policy.mode)
        return [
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
          asTextCell(latestPaid ? `${latestPaid.feeType ?? latestPaid.feeTypeRaw ?? ''} ${latestPaid.paidAmount ?? ''}`.trim() : ''),
          asTextCell(surchargeInfo.compactSummary),
          asTextCell(cov.complete ? '完整' : `不完整(${cov.missingSources.join('/') || '待核查'})`),
          asTextCell(verdict.label),
        ]
      }),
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

  const failedOrAuthRows = results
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
    ])
  const alreadyListedAppNos = new Set(failedOrAuthRows.map(row => row[1]))
  const pendingRows = task.pendingAppNos
    .filter(no => !alreadyListedAppNos.has(no))
    .map(no => [
      asTextCell(no),
      asTextCell(no),
      '',
      '未执行/待续查',
      'PENDING',
      '任务暂停、取消或尚未处理到此项目',
      '0',
      '是',
    ])
  const failRows: string[][] = [
    ['原始输入', '标准化申请号', '输入行号', '失败阶段', '错误分类', '错误摘要', '重试次数', '可重试'],
    ...failedOrAuthRows,
    ...pendingRows,
  ]
  const failsSheet: XlsxSheet = { name: '查询失败', rows: failRows }

  const legendSheet: XlsxSheet = {
    name: '数据口径说明',
    rows: [
      ['说明项', '口径'],
      ['无应缴记录', '当前应缴费列表未返回费用记录，不代表历史费用已全部缴纳。'],
      ['状态未知', '查询失败、响应结构异常或权限不足时返回，严禁解读为正常。'],
      ['已逾期', '超过正常缴费期限，不代表专利权已终止；滞纳金补缴窗口按精确日历月份计算。'],
      ['应缴滞纳金', '根据核查基准日自动匹配官网滞纳金阶梯档位，呈现当前应缴滞纳金、含滞纳金总计及全部阶梯明细；免滞纳金期内当前滞纳金为 0。'],
      ['金额精度', '内部采用 BigInt 定点数运算，未知金额导出留空，绝不默认填 0。'],
      ['安全边界', '报告不包含 Cookie、SESSION、Token 等认证信息，所有文本单元格已做公式注入防护。'],
    ],
  }

  return [officialListSheet, summarySheet, casesSheet, feesSheet, matrixSheet, risksSheet, failsSheet, legendSheet]
}

export interface FeeReductionExportOptions {
  yearRange?: FeeReductionYearRange
  referenceYear?: number
}

export function buildFeeReductionWorkbookSheets(
  results: readonly FeeReductionCaseResult[],
  options?: FeeReductionExportOptions,
): XlsxSheet[] {
  const effectiveResults =
    options?.yearRange && options.yearRange !== 'all'
      ? filterFeeReductionResultsByYearRange(results, options.yearRange, options.referenceYear)
      : results.map(item => ({
          ...item,
          rawRecordCount: item.records.length,
          filteredOutCount: 0,
        }))

  const summaryRows: string[][] = [
    ['序号', '备案人名称', '备案证件号码', '备案日期', '备案年度', '备案有效日', '备案状态'],
  ]
  const detailRows: string[][] = [
    ['序号', '业务类型', '备案人类型', '备案人名称', '备案证件号码', '备案证件类型', '备案日期', '备案年度', '备案有效日', '备案状态', '查询时间'],
  ]
  let seq = 1
  for (const item of effectiveResults) {
    if (item.records.length === 0) {
      const emptyStatus =
        item.executionStatus === 'SUCCEEDED' && item.rawRecordCount > 0
          ? `所选年度无记录（历史共 ${item.rawRecordCount} 条）`
          : item.outcome === 'no_record'
            ? '未查到备案记录'
            : (item.errorMessage || formatExecutionStatusLabel(item.executionStatus))
      summaryRows.push([
        String(seq),
        asTextCell(item.filerName),
        asTextCell(item.idNumber),
        '',
        '',
        '',
        asTextCell(emptyStatus),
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
        asTextCell(emptyStatus),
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

export function exportFeeReductionReportXlsx(
  results: readonly FeeReductionCaseResult[],
  options?: FeeReductionExportOptions,
): void {
  const datePart = new Date().toISOString().slice(0, 10)
  downloadXlsxSheets(buildFeeReductionWorkbookSheets(results, options), `官网费减备案情况核查报告_${datePart}.xlsx`)
}

export function exportAnnuityReportXlsx(
  task: AnnuityVerificationTask,
  filteredResults?: readonly AnnuityCaseResult[],
  options?: AnnuityExportOptions,
): void {
  const datePart = options?.asOfDate ?? todayLocalIsoDate()
  const sheets = buildAnnuityWorkbookSheets(task, filteredResults, options)
  downloadXlsxSheets(sheets, `专利年费智能核查报告_${datePart}.xlsx`)
}

export async function buildAnnuityEvidenceZipBytes(
  task: AnnuityVerificationTask,
  filteredResults?: readonly AnnuityCaseResult[],
  options?: AnnuityExportOptions,
): Promise<Uint8Array> {
  const datePart = options?.asOfDate ?? todayLocalIsoDate()
  const results = filteredResults ? [...filteredResults] : Object.values(task.resultsByAppNo)
  const sheets = buildAnnuityWorkbookSheets(task, results, options)
  const xlsxBytes = new Uint8Array(xlsxBookBytes(sheets))

    const sanitizedRecords = results.map(r => {
    const cov = deriveCoverage(r, task.policy.mode, task.selectedEasySystems)
    const verdict = deriveVerdict(r, task.policy.mode)
    return {
      applicationNumber: r.applicationNumber,
      caseVolume: r.identity.caseVolume ?? null,
      executionStatus: r.executionStatus,
      legalStatus: r.legalStatus,
      feeStatus: r.feeStatus,
      riskStatus: r.riskStatus,
      businessVerdict: verdict.verdict,
      verdictLabel: verdict.label,
      coverageComplete: cov.complete,
      missingSources: cov.missingSources,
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
      surchargeSchedule: r.surchargeSchedule ?? [],
      findings: r.findings.map(f => ({
        ruleId: f.ruleId,
        severity: f.severity,
        confidence: f.confidence,
        title: f.title,
        description: f.description,
      })),
      manualReview: r.manualReview ?? null,
    }
  })

  const summary = deriveTaskSummary(task)
  const evidenceIndex = {
    schemaVersion: 2,
    ruleVersion: ANNUITY_RULE_VERSION,
    taskId: task.taskId,
    generatedAt: new Date().toISOString(),
    policy: task.policy,
    status: task.status,
    isPartialTask: summary.isPartialTask,
    counts: {
      total: results.length,
      verifiedComplete: summary.verifiedCompleteCount,
      needsReview: summary.needsReviewCount,
      succeeded: results.filter(r => r.executionStatus === 'SUCCEEDED').length,
      failedOrUnknown: results.filter(r => r.executionStatus === 'FAILED' || r.executionStatus === 'UNKNOWN').length,
      pending: summary.pendingCount,
      unpaid: results.filter(r => r.feeStatus === 'UNPAID').length,
      noPayableRecord: results.filter(r => r.feeStatus === 'NO_PAYABLE_RECORD').length,
    },
    files: [
      `专利年费智能核查报告_${datePart}.xlsx`,
      'sanitized-fee-records.json',
      'evidence-index.json',
    ],
    securityNote: '本证据包不包含任何 Cookie、SESSION、Authorization、证件号、付款人姓名或令牌字段。',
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
  options?: AnnuityExportOptions,
): Promise<Blob> {
  const bytes = await buildAnnuityEvidenceZipBytes(task, filteredResults, options)
  return new Blob([new Uint8Array(bytes)], { type: 'application/zip' })
}

export async function exportAnnuityEvidenceZip(
  task: AnnuityVerificationTask,
  filteredResults?: readonly AnnuityCaseResult[],
  options?: AnnuityExportOptions,
): Promise<void> {
  const datePart = options?.asOfDate ?? todayLocalIsoDate()
  const blob = await buildAnnuityEvidenceZipBlob(task, filteredResults, options)
  downloadNamedBlob(blob, `专利年费智能核查证据包_${datePart}.zip`)
}

import type { EasyNearestAnnualFee } from './easy-source'
import {
  isCoverageComplete,
  type BusinessVerdict,
  type PatentFeeRecord,
  type SourceCoverageRecord,
} from './fee-model'
import { compareMoney, sumMoney } from './money'
import type { AnnuityCaseResult, AnnuityVerificationTask } from './store'

export interface NearestPayableAnnualFeeSelection {
  selected: PatentFeeRecord | null
  candidates: PatentFeeRecord[]
  unknownCandidates: PatentFeeRecord[]
  surcharges: PatentFeeRecord[]
  ambiguous: boolean
}

export interface DerivedCaseCoverage {
  complete: boolean
  cnipaComplete: boolean
  easyComplete: boolean
  hasPartial: boolean
  missingSources: string[]
  reasons: string[]
}

export interface DerivedCaseVerdict {
  verdict: BusinessVerdict
  label: string
  reasons: string[]
}

export interface DerivedTaskSummary {
  totalRawInputs: number
  validUniqueCount: number
  duplicateCount: number
  invalidCount: number
  totalCases: number
  processedCount: number
  verifiedCompleteCount: number
  needsReviewCount: number
  failedCount: number
  pendingCount: number
  blockedCount: number
  unknownCount: number
  unpaidCount: number
  paidOnlyCount: number
  noPayableCount: number
  matchedCount: number
  mismatchCount: number
  identityConflictCount: number
  payableSum: string | null
  riskTotal: number
  p0Count: number
  p1Count: number
  reconciliationDiffCount: number
  isPartialTask: boolean
  bannerLabel: string | null
}

function compareByDueYearId(a: PatentFeeRecord, b: PatentFeeRecord): number {
  if (a.normalDueDate && b.normalDueDate && a.normalDueDate !== b.normalDueDate) {
    return a.normalDueDate.localeCompare(b.normalDueDate)
  }
  if (a.normalDueDate && !b.normalDueDate) return -1
  if (!a.normalDueDate && b.normalDueDate) return 1
  if (a.patentYear !== null && b.patentYear !== null && a.patentYear !== b.patentYear) {
    return a.patentYear - b.patentYear
  }
  if (a.patentYear !== null && b.patentYear === null) return -1
  if (a.patentYear === null && b.patentYear !== null) return 1
  return (a.recordId || '').localeCompare(b.recordId || '')
}

/**
 * 最近一期应缴年费选择器（R02.2 / A10 / A11）：
 * - 严格限定 ANNUAL_FEE 且非代理费
 * - 仅将明确 UNPAID / PARTIALLY_PAID 纳入应缴候选
 * - 绝不返回历史已缴（PAID）记录，绝不返回滞纳金（SURCHARGE）或其他费用
 * - 未知状态（UNKNOWN）与滞纳金单独列示
 */
export function selectNearestPayableAnnualFee(
  fees: readonly PatentFeeRecord[],
): NearestPayableAnnualFeeSelection {
  const official = fees.filter(f => !f.isAgencyFee)
  const surcharges = official
    .filter(f => f.feeCategory === 'SURCHARGE')
    .sort(compareByDueYearId)
  const annuals = official.filter(f => f.feeCategory === 'ANNUAL_FEE')
  const candidates = annuals
    .filter(f => f.paymentStatus === 'UNPAID' || f.paymentStatus === 'PARTIALLY_PAID')
    .sort(compareByDueYearId)
  const unknownCandidates = annuals
    .filter(f => f.paymentStatus === 'UNKNOWN')
    .sort(compareByDueYearId)

  if (candidates.length === 0) {
    return { selected: null, candidates: [], unknownCandidates, surcharges, ambiguous: false }
  }

  const head = candidates[0]
  const sameYearOrDate = candidates.filter(c => {
    if (head.patentYear !== null && c.patentYear !== null) return c.patentYear === head.patentYear
    return Boolean(head.normalDueDate && c.normalDueDate && c.normalDueDate === head.normalDueDate)
  })
  const distinctValues = new Set(sameYearOrDate.map(c => `${c.currency ?? 'CNY'}:${c.payableAmount ?? 'null'}`))
  const ambiguous = sameYearOrDate.length > 1 && distinctValues.size > 1

  return {
    selected: head,
    candidates,
    unknownCandidates,
    surcharges,
    ambiguous,
  }
}

/**
 * 最近历史已缴年费选择器（仅用于历史栏展示，严禁填充应缴列或参与应缴一致性比较）。
 */
export function selectLatestHistoricalPaidAnnualFee(
  fees: readonly PatentFeeRecord[],
): PatentFeeRecord | null {
  const paid = fees
    .filter(f => !f.isAgencyFee && f.feeCategory === 'ANNUAL_FEE' && f.paymentStatus === 'PAID')
    .sort((a, b) => {
      if (a.patentYear !== null && b.patentYear !== null && a.patentYear !== b.patentYear) {
        return b.patentYear - a.patentYear
      }
      if (a.patentYear !== null && b.patentYear === null) return -1
      if (a.patentYear === null && b.patentYear !== null) return 1
      const ad = a.actualPaymentDate ?? a.normalDueDate ?? ''
      const bd = b.actualPaymentDate ?? b.normalDueDate ?? ''
      if (ad !== bd) return bd.localeCompare(ad)
      return (a.recordId || '').localeCompare(b.recordId || '')
    })
  return paid[0] ?? null
}

function summarizeCoverageList(
  records: readonly SourceCoverageRecord[],
  label: string,
): { complete: boolean; partial: boolean; reasons: string[] } {
  if (records.length === 0) return { complete: false, partial: false, reasons: [`${label}未提供覆盖记录`] }
  let complete = true
  let partial = false
  const reasons: string[] = []
  for (const r of records) {
    if (!isCoverageComplete(r.status)) {
      complete = false
      if (r.status === 'PARTIAL') partial = true
      reasons.push(`${label}/${r.subquery}: ${r.status}${r.completionReason ? ` (${r.completionReason})` : ''}`)
    }
  }
  return { complete, partial, reasons }
}

/**
 * 领域单一事实源：派生单案来源覆盖完整性。
 */
export function deriveCoverage(
  result: Pick<AnnuityCaseResult, 'executionStatus' | 'sourceCoverages' | 'findings' | 'legacySchema'>,
  mode: 'cnipa_only' | 'dual_easy',
  selectedEasySystems?: ReadonlyArray<'large' | 'sme'>,
): DerivedCaseCoverage {
  const reasons: string[] = []
  const missingSources: string[] = []
  const hasR010 = result.findings.some(f => f.ruleId === 'R010')
  const coverages = result.sourceCoverages ?? []

  if (result.executionStatus !== 'SUCCEEDED') {
    reasons.push(`查询状态为 ${result.executionStatus}`)
    missingSources.push('CNIPA')
    if (mode === 'dual_easy') missingSources.push('EASY')
    return {
      complete: false,
      cnipaComplete: false,
      easyComplete: mode !== 'dual_easy',
      hasPartial: result.executionStatus === 'PARTIAL',
      missingSources: [...new Set(missingSources)],
      reasons,
    }
  }

  let cnipaComplete = true
  let easyComplete = mode !== 'dual_easy'
  let hasPartial = false

  if (coverages.length > 0) {
    const cnipaRecords = coverages.filter(c => c.source === 'CNIPA')
    if (cnipaRecords.length > 0) {
      const s = summarizeCoverageList(
        // sqxx 著录项目为软补充信息，仅以费用查询子查询作为主覆盖门禁；若 sqxx 明确失败仍记录原因但不抹杀主费用事实
        cnipaRecords.filter(c => c.subquery !== 'cnipa_cpquery_sqxx').length > 0
          ? cnipaRecords.filter(c => c.subquery !== 'cnipa_cpquery_sqxx')
          : cnipaRecords,
        'CNIPA',
      )
      cnipaComplete = s.complete
      if (s.partial) hasPartial = true
      if (!s.complete) {
        missingSources.push('CNIPA')
        reasons.push(...s.reasons)
      }
    }

    if (mode === 'dual_easy') {
      const easyRecords = coverages.filter(c => c.source === 'EASY')
      if (easyRecords.length === 0) {
        easyComplete = false
        missingSources.push('EASY')
        reasons.push('EASY 未完成查询覆盖')
      } else {
        const s = summarizeCoverageList(easyRecords, 'EASY')
        easyComplete = s.complete
        if (s.partial) hasPartial = true
        if (!s.complete) {
          missingSources.push('EASY')
          reasons.push(...s.reasons)
        }
        if (selectedEasySystems && selectedEasySystems.length > 0) {
          for (const sys of selectedEasySystems) {
            const hasSys = easyRecords.some(r => r.system === sys)
            if (!hasSys) {
              easyComplete = false
              missingSources.push(`EASY:${sys}`)
              reasons.push(`缺少所选 EASY 系统(${sys})的覆盖记录`)
            }
          }
        }
      }
    }
  } else if (hasR010 || result.legacySchema) {
    cnipaComplete = !result.legacySchema && (!hasR010 || mode === 'dual_easy')
    easyComplete = mode !== 'dual_easy'
    if (result.legacySchema) {
      missingSources.push('LEGACY')
      reasons.push('历史旧版任务缺少来源覆盖证明（legacySchema）')
    }
    if (hasR010) {
      missingSources.push(mode === 'dual_easy' ? 'EASY' : 'CNIPA')
      reasons.push('存在 R010 数据覆盖不足发现')
    }
  } else {
    // 兼容未填充 sourceCoverages 的纯单测直接输入（非 legacySchema 且无 R010）
    cnipaComplete = true
    easyComplete = true
  }

  if (hasR010 && mode === 'dual_easy' && easyComplete && cnipaComplete) {
    easyComplete = false
    missingSources.push('EASY')
    reasons.push('存在 R010 数据覆盖不足发现')
  }

  const complete = cnipaComplete && easyComplete && !hasR010
  return {
    complete,
    cnipaComplete,
    easyComplete,
    hasPartial,
    missingSources: [...new Set(missingSources)],
    reasons,
  }
}

export function pickEasyNearestCandidate(result: Pick<AnnuityCaseResult, 'easyNearestAnnualFee' | 'easyFees'>): {
  fee: EasyNearestAnnualFee | null
  hasUnknown: boolean
  hasConflict: boolean
  currency: string | null
  paymentStatus: PatentFeeRecord['paymentStatus'] | null
} {
  const easySelection = selectNearestPayableAnnualFee(result.easyFees)
  const hasConflict = result.easyFees.some(f => !f.isAgencyFee && f.paymentStatusConflict)
  if (result.easyNearestAnnualFee) {
    return {
      fee: result.easyNearestAnnualFee,
      hasUnknown: easySelection.unknownCandidates.length > 0,
      hasConflict,
      currency: result.easyNearestAnnualFee.currency ?? easySelection.selected?.currency ?? 'CNY',
      paymentStatus: result.easyNearestAnnualFee.paymentStatus ?? easySelection.selected?.paymentStatus ?? null,
    }
  }
  const picked = easySelection.selected
  if (!picked) {
    return {
      fee: null,
      hasUnknown: easySelection.unknownCandidates.length > 0,
      hasConflict,
      currency: null,
      paymentStatus: null,
    }
  }
  return {
    fee: {
      patentYear: picked.patentYear,
      yearLabel: picked.patentYear !== null ? `第${picked.patentYear}年年费` : (picked.feeType ?? picked.feeTypeRaw ?? null),
      amount: picked.payableAmount ?? null,
      dueDate: picked.normalDueDate ?? null,
      source: 'fee_fallback',
      ...(easySelection.ambiguous ? { ambiguous: true } : {}),
      currency: picked.currency ?? 'CNY',
      paymentStatus: picked.paymentStatus,
    },
    hasUnknown: easySelection.unknownCandidates.length > 0,
    hasConflict,
    currency: picked.currency ?? 'CNY',
    paymentStatus: picked.paymentStatus,
  }
}

/**
 * 领域单一事实源：派生单案双源核查结论（BusinessVerdict + 展示标签 + 原因）。
 * 修复 A09（金额缺失不可正常）、A12（R010 不可正常）、S03（R009 多案卷阻断）。
 */
export function deriveVerdict(
  result: AnnuityCaseResult,
  mode: 'cnipa_only' | 'dual_easy' = 'dual_easy',
): DerivedCaseVerdict {
  const reasons: string[] = []
  if (result.executionStatus !== 'SUCCEEDED') {
    reasons.push(`查询未完成（${result.executionStatus}）`)
    return { verdict: 'NEEDS_REVIEW', label: '【待核查】', reasons }
  }

  const hasR009 =
    (result.easyCaseMatches?.length ?? 0) > 1 ||
    result.findings.some(f => f.ruleId === 'R009')
  if (hasR009 && mode === 'dual_easy') {
    reasons.push('同一申请号匹配多个内部案卷或存在多笔一对多歧义（R009）')
    return { verdict: 'IDENTITY_CONFLICT', label: '【待核查：多案卷冲突】', reasons }
  }

  const coverage = deriveCoverage(result, mode)
  if (!coverage.complete) {
    return { verdict: 'NEEDS_REVIEW', label: '【待核查】', reasons: coverage.reasons }
  }

  const cnipaSelection = selectNearestPayableAnnualFee(result.cnipaFees)
  if (cnipaSelection.unknownCandidates.length > 0) {
    reasons.push('CNIPA 存在未识别支付状态的年费记录')
    return { verdict: 'NEEDS_REVIEW', label: '【待核查】', reasons }
  }
  if (cnipaSelection.ambiguous) {
    reasons.push('CNIPA 同年度存在多笔金额不一致的待缴年费记录')
    return { verdict: 'NEEDS_REVIEW', label: '【待核查】', reasons }
  }

  if (mode === 'cnipa_only') {
    return {
      verdict: 'NOT_APPLICABLE',
      label: cnipaSelection.selected ? '【官网有待缴】' : '【无应缴记录】',
      reasons: [],
    }
  }

  const easyPicked = pickEasyNearestCandidate(result)
  if (easyPicked.hasUnknown || easyPicked.hasConflict || easyPicked.fee?.ambiguous) {
    if (easyPicked.hasUnknown) reasons.push('EASY 存在未识别支付状态的年费记录')
    if (easyPicked.hasConflict) reasons.push('EASY 存在支付状态与付款日期矛盾的记录')
    if (easyPicked.fee?.ambiguous) reasons.push('EASY 同年度存在多笔金额不一致的年费记录')
    return { verdict: 'NEEDS_REVIEW', label: '【待核查】', reasons }
  }

  const cnipa = cnipaSelection.selected
  const easy = easyPicked.fee
  if (!easy && !cnipa) {
    return {
      verdict: 'MATCHED',
      label: '【正常】',
      reasons: ['双方均未查到应缴年费记录（不代表历史费用已全部缴纳）'],
    }
  }
  if (!easy && cnipa) {
    return { verdict: 'MISMATCH', label: '【知易通无应缴记录】', reasons: ['官网存在应缴年费，知易通无对应应缴记录'] }
  }
  if (easy && !cnipa) {
    return { verdict: 'MISMATCH', label: '【官网无应缴记录】', reasons: ['知易通存在应缴年费，官网无对应应缴记录'] }
  }
  if (!easy || !cnipa) {
    return { verdict: 'NEEDS_REVIEW', label: '【待核查】', reasons: ['应缴数据不完整'] }
  }

  const tags: string[] = []
  let needsReview = false

  if (cnipa.paymentStatus === 'PARTIALLY_PAID' || easyPicked.paymentStatus === 'PARTIALLY_PAID') {
    needsReview = true
    reasons.push('存在部分已缴记录，需人工确认剩余应缴金额')
    tags.push('【部分已缴待核查】')
  }

  const yearComparable = easy.patentYear !== null && cnipa.patentYear !== null
  if (yearComparable) {
    if (easy.patentYear !== cnipa.patentYear) {
      tags.push('【缴费年度不一致】')
      reasons.push(`年度不一致：知易通第${easy.patentYear}年 vs 官网第${cnipa.patentYear}年`)
    }
  } else {
    const easyLabel = (easy.yearLabel || '').trim()
    const cnipaLabel = (cnipa.feeType || cnipa.feeTypeRaw || '').trim()
    if (!easyLabel || !cnipaLabel) {
      needsReview = true
      reasons.push('缺少可比较的年费年度信息')
      tags.push('【待核查：年度缺失】')
    } else if (easyLabel !== cnipaLabel) {
      tags.push('【缴费年度不一致】')
      reasons.push(`年度标签不一致：知易通「${easyLabel}」 vs 官网「${cnipaLabel}」`)
    }
  }

  const easyCurrency = (easyPicked.currency || 'CNY').toUpperCase()
  const cnipaCurrency = (cnipa.currency || 'CNY').toUpperCase()
  if (easyCurrency !== cnipaCurrency) {
    tags.push('【币种不一致】')
    reasons.push(`币种不一致：知易通 ${easyCurrency} vs 官网 ${cnipaCurrency}`)
  } else {
    // 严格仅比较应缴金额（payableAmount），缺失时绝不回退为已付额或判正常（A09）
    const cmp = compareMoney(easy.amount, cnipa.payableAmount)
    if (cmp === null) {
      needsReview = true
      reasons.push('至少一方缺少有效应缴金额，无法完成金额一致性校验')
      tags.push('【待核查：金额缺失】')
    } else if (cmp !== 0) {
      tags.push('【缴费金额不一致】')
      reasons.push(`金额不一致：知易通 ${easy.amount} vs 官网 ${cnipa.payableAmount}`)
    }
  }

  if (tags.some(t => t.includes('不一致'))) {
    return { verdict: 'MISMATCH', label: tags.join(''), reasons }
  }
  if (needsReview) {
    return { verdict: 'NEEDS_REVIEW', label: tags.join('') || '【待核查】', reasons }
  }
  return { verdict: 'MATCHED', label: '【正常】', reasons: ['年度、币种与应缴金额一致'] }
}

/**
 * 领域单一事实源：派生任务级统一汇总（页面、导出、遥测共用）。
 */
export function deriveTaskSummary(task: AnnuityVerificationTask): DerivedTaskSummary {
  const results = Object.values(task.resultsByAppNo)
  const mode = task.policy.mode

  const validIdentities = task.identities.filter(i => i.validationStatus === 'VALID')
  const uniqueValidSet = new Set(validIdentities.map(i => i.normalizedApplicationNumber).filter((v): v is string => Boolean(v)))
  const invalidCount = task.identities.filter(i => i.validationStatus !== 'VALID').length
  const duplicateCount = Math.max(0, validIdentities.length - uniqueValidSet.size)

  let verifiedCompleteCount = 0
  let needsReviewCount = 0
  let failedCount = 0
  let blockedCount = 0
  let unknownCount = 0
  let unpaidCount = 0
  let paidOnlyCount = 0
  let noPayableCount = 0
  let matchedCount = 0
  let mismatchCount = 0
  let identityConflictCount = 0
  const unpaidTotals: Array<string | null> = []
  let riskTotal = 0
  let p0Count = 0
  let p1Count = 0
  let reconciliationDiffCount = 0

  for (const r of results) {
    if (r.executionStatus === 'AUTH_REQUIRED') blockedCount += 1
    else if (r.executionStatus === 'FAILED') failedCount += 1
    else if (r.executionStatus === 'UNKNOWN') unknownCount += 1

    const cov = deriveCoverage(r, mode, task.selectedEasySystems)
    const verdict = deriveVerdict(r, mode)

    if (r.executionStatus === 'SUCCEEDED' && cov.complete && verdict.verdict !== 'NEEDS_REVIEW' && verdict.verdict !== 'IDENTITY_CONFLICT') {
      verifiedCompleteCount += 1
    } else if (r.executionStatus === 'SUCCEEDED') {
      needsReviewCount += 1
    }

    if (verdict.verdict === 'MATCHED') matchedCount += 1
    else if (verdict.verdict === 'MISMATCH') mismatchCount += 1
    else if (verdict.verdict === 'IDENTITY_CONFLICT') identityConflictCount += 1

    if (r.feeStatus === 'UNPAID' || r.feeStatus === 'PARTIALLY_PAID') {
      unpaidCount += 1
      unpaidTotals.push(r.payableTotal)
    } else if (r.feeStatus === 'PAID') {
      paidOnlyCount += 1
    } else if (r.feeStatus === 'NO_PAYABLE_RECORD') {
      noPayableCount += 1
    }

    riskTotal += r.findings.length
    p0Count += r.findings.filter(f => f.severity === 'P0').length
    p1Count += r.findings.filter(f => f.severity === 'P1').length
    reconciliationDiffCount += r.reconciliationDiffs.length
  }

  const totalCases = Math.max(results.length, uniqueValidSet.size)
  const pendingCount = task.pendingAppNos.length
  const isPartialTask =
    task.status === 'PAUSED' ||
    task.status === 'PARTIAL' ||
    task.status === 'CANCELLED' ||
    task.status === 'AUTH_REQUIRED' ||
    pendingCount > 0 ||
    failedCount > 0 ||
    unknownCount > 0 ||
    blockedCount > 0 ||
    needsReviewCount > 0

  let bannerLabel: string | null = null
  if (task.status === 'CANCELLED') bannerLabel = '部分核查：任务已取消，未处理项不代表无风险'
  else if (task.status === 'AUTH_REQUIRED') bannerLabel = '部分核查：登录失效已阻断，请重新登录后继续'
  else if (task.status === 'PAUSED') bannerLabel = '部分核查：任务已暂停，存在待续查项目'
  else if (isPartialTask) bannerLabel = '未完整核查：存在失败、未知或待人工核查项目'

  return {
    totalRawInputs: task.identities.length,
    validUniqueCount: uniqueValidSet.size,
    duplicateCount,
    invalidCount,
    totalCases,
    processedCount: results.length,
    verifiedCompleteCount,
    needsReviewCount,
    failedCount,
    pendingCount,
    blockedCount,
    unknownCount,
    unpaidCount,
    paidOnlyCount,
    noPayableCount,
    matchedCount,
    mismatchCount,
    identityConflictCount,
    payableSum: sumMoney(unpaidTotals),
    riskTotal,
    p0Count,
    p1Count,
    reconciliationDiffCount,
    isPartialTask,
    bannerLabel,
  }
}

import { addCalendarMonths, diffDaysFromDate, type PatentFeeRecord, type VerificationRiskStatus } from './fee-model'

export type RiskSeverity = 'P0' | 'P1' | 'P2' | 'UNKNOWN'
export type RiskConfidence = 'CONFIRMED' | 'SUSPECTED' | 'UNKNOWN'

export interface AnnuityRiskFinding {
  findingId: string
  applicationNumber: string
  ruleId: string
  ruleVersion: string
  severity: RiskSeverity
  title: string
  description: string
  evidenceRefs: string[]
  sourceFacts: Record<string, unknown>
  confidence: RiskConfidence
  recommendedAction: string
  detectedAt: string
}

export const ANNUITY_RULE_VERSION = 'annuity-risk-v1.0.0'

export interface DeadlineEvaluationInput {
  applicationNumber: string
  fees: readonly PatentFeeRecord[]
  asOfDate: string // YYYY-MM-DD
  watchWindowDays?: number // 默认 90 天
  querySucceeded: boolean
  queryMessage?: string
  detectedAt?: string
}

export interface DeadlineEvaluationResult {
  riskStatus: VerificationRiskStatus
  nearestDueDate: string | null
  daysToDue: number | null
  findings: AnnuityRiskFinding[]
}

/**
 * 纯函数确定性年费期限与费用风险规则引擎。
 * 严格遵循：
 * - 查询失败 / 结构异常绝不标记为正常。
 * - 无应缴费记录（NO_PAYABLE_RECORD）绝不标记为已缴。
 * - 逾期绝不直接判定为专利权终止。
 * - 六个月滞纳补缴期限按精确日历月份计算，严禁固定 180 天。
 */
export function evaluateSingleCaseRisks(input: DeadlineEvaluationInput): DeadlineEvaluationResult {
  const watchWindowDays = input.watchWindowDays ?? 90
  const detectedAt = input.detectedAt ?? new Date().toISOString()
  const findings: AnnuityRiskFinding[] = []

  if (!input.querySucceeded) {
    findings.push({
      findingId: `${input.applicationNumber}:Q_FAIL`,
      applicationNumber: input.applicationNumber,
      ruleId: 'R010',
      ruleVersion: ANNUITY_RULE_VERSION,
      severity: 'UNKNOWN',
      title: '官方查询未完成或数据覆盖不足',
      description: input.queryMessage || '未能获取有效的官方费用数据，禁止输出无异常结论。',
      evidenceRefs: [],
      sourceFacts: { querySucceeded: false },
      confidence: 'UNKNOWN',
      recommendedAction: '请检查会话状态、权限或网络后重新查询，或前往 CNIPA 官网人工核实。',
      detectedAt,
    })
    return { riskStatus: 'UNKNOWN', nearestDueDate: null, daysToDue: null, findings }
  }

  let nearestDueDate: string | null = null
  let minDays: number | null = null
  let hasOverdue = false
  let hasUrgent = false
  let hasUpcoming = false
  let hasUnclassified = false
  const surchargeFees: PatentFeeRecord[] = []

  for (const fee of input.fees) {
    if (fee.feeCategory === 'UNCLASSIFIED') {
      hasUnclassified = true
      findings.push({
        findingId: `${input.applicationNumber}:UNCLS:${fee.recordId}`,
        applicationNumber: input.applicationNumber,
        ruleId: 'R_UNCLASSIFIED',
        ruleVersion: ANNUITY_RULE_VERSION,
        severity: 'P2',
        title: `存在未分类费用：${fee.feeTypeRaw ?? '未知名称'}`,
        description: '该费用名称未命中标准费用字典，已保留原始名称待人工确认。',
        evidenceRefs: fee.evidenceRef ? [fee.evidenceRef] : [],
        sourceFacts: { feeTypeRaw: fee.feeTypeRaw, payableAmount: fee.payableAmount },
        confidence: 'UNKNOWN',
        recommendedAction: '人工确认该费用是否属于年费或滞纳金监控范围。',
        detectedAt,
      })
    }

    if (fee.feeCategory === 'SURCHARGE') {
      hasOverdue = true
      surchargeFees.push(fee)
      continue
    }

    if (fee.paymentStatus === 'UNPAID' && fee.normalDueDate) {
      const days = diffDaysFromDate(input.asOfDate, fee.normalDueDate)
      const computedAdditionalDue = fee.additionalPaymentDueDate ?? addCalendarMonths(fee.normalDueDate, 6)
      if (days !== null) {
        if (minDays === null || days < minDays) {
          minDays = days
          nearestDueDate = fee.normalDueDate
        }
        if (days < 0) {
          hasOverdue = true
          findings.push({
            findingId: `${input.applicationNumber}:OVERDUE:${fee.recordId}`,
            applicationNumber: input.applicationNumber,
            ruleId: 'R_OVERDUE',
            ruleVersion: ANNUITY_RULE_VERSION,
            severity: 'P0',
            title: `超过正常缴费期限（逾期 ${Math.abs(days)} 天）`,
            description: `费用「${fee.feeTypeRaw ?? fee.feeType ?? '未知'}」正常缴费期限为 ${fee.normalDueDate}，参考补缴届满日为 ${computedAdditionalDue ?? '待核实'}。逾期不代表专利权已终止。`,
            evidenceRefs: fee.evidenceRef ? [fee.evidenceRef] : [],
            sourceFacts: {
              normalDueDate: fee.normalDueDate,
              additionalPaymentDueDate: computedAdditionalDue,
              daysOverdue: Math.abs(days),
              payableAmount: fee.payableAmount,
            },
            confidence: 'CONFIRMED',
            recommendedAction: '核实是否已实际缴费但官方尚未更新，或立即确认滞纳金补缴窗口。',
            detectedAt,
          })
        } else if (days <= 15) {
          hasUrgent = true
          findings.push({
            findingId: `${input.applicationNumber}:URGENT:${fee.recordId}`,
            applicationNumber: input.applicationNumber,
            ruleId: 'R_URGENT',
            ruleVersion: ANNUITY_RULE_VERSION,
            severity: 'P0',
            title: `紧急临期（剩余 ${days} 天）`,
            description: `费用「${fee.feeTypeRaw ?? fee.feeType ?? '未知'}」将于 ${fee.normalDueDate} 到期。`,
            evidenceRefs: fee.evidenceRef ? [fee.evidenceRef] : [],
            sourceFacts: { normalDueDate: fee.normalDueDate, daysRemaining: days, payableAmount: fee.payableAmount },
            confidence: 'CONFIRMED',
            recommendedAction: '优先安排内部核对与缴费确认。',
            detectedAt,
          })
        } else if (days <= watchWindowDays) {
          hasUpcoming = true
          findings.push({
            findingId: `${input.applicationNumber}:UPCOMING:${fee.recordId}`,
            applicationNumber: input.applicationNumber,
            ruleId: 'R_UPCOMING',
            ruleVersion: ANNUITY_RULE_VERSION,
            severity: 'P1',
            title: `关注期内待缴（剩余 ${days} 天）`,
            description: `费用「${fee.feeTypeRaw ?? fee.feeType ?? '未知'}」将于 ${fee.normalDueDate} 到期（关注期 ${watchWindowDays} 天）。`,
            evidenceRefs: fee.evidenceRef ? [fee.evidenceRef] : [],
            sourceFacts: { normalDueDate: fee.normalDueDate, daysRemaining: days, payableAmount: fee.payableAmount },
            confidence: 'CONFIRMED',
            recommendedAction: '纳入近期年费办理清单跟进。',
            detectedAt,
          })
        }
      }
    }
  }

  if (surchargeFees.length > 0) {
    const first = surchargeFees[0]
    const evidenceRefs = [...new Set(surchargeFees.map(f => f.evidenceRef).filter((ref): ref is string => Boolean(ref)))]
    const description =
      surchargeFees.length > 1
        ? `官方返回 ${surchargeFees.length} 档滞纳金记录（首档「${first.feeTypeRaw ?? '滞纳金'}」），提示可能已超过正常缴费期限（不代表专利权已终止）。`
        : `存在「${first.feeTypeRaw ?? '滞纳金'}」，提示可能已超过正常缴费期限（不代表专利权已终止）。`
    findings.push({
      findingId: `${input.applicationNumber}:SURCHARGE`,
      applicationNumber: input.applicationNumber,
      ruleId: 'R_SURCHARGE',
      ruleVersion: ANNUITY_RULE_VERSION,
      severity: 'P0',
      title: '官方返回待缴滞纳金记录',
      description,
      evidenceRefs,
      sourceFacts: {
        tierCount: surchargeFees.length,
        payableAmount: first.payableAmount,
        dueDate: first.normalDueDate,
      },
      confidence: 'CONFIRMED',
      recommendedAction: '立即核实对应年度年费与滞纳金补缴截止日，优先安排核查处理。',
      detectedAt,
    })
  }

  let riskStatus: VerificationRiskStatus = 'NORMAL'
  if (hasOverdue) riskStatus = 'OVERDUE'
  else if (hasUrgent) riskStatus = 'URGENT'
  else if (hasUpcoming) riskStatus = 'UPCOMING'
  else if (hasUnclassified) riskStatus = 'MANUAL_REVIEW_REQUIRED'
  else if (input.fees.length === 0) riskStatus = 'NORMAL'

  return { riskStatus, nearestDueDate, daysToDue: minDays, findings }
}

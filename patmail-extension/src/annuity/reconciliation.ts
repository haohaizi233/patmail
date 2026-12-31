import type { PatentFeeRecord, PatentLegalStatus } from './fee-model'
import { compareMoney, diffMoney } from './money'
import { ANNUITY_RULE_VERSION, type AnnuityRiskFinding } from './risk-rules'

export interface ReconciliationCaseInput {
  applicationNumber: string
  caseVolume?: string
  clientName?: string
  easyCaseMatches: ReadonlyArray<{
    easyCaseId: string
    caseVolume: string
    system: 'large' | 'sme' | 'excel' | 'csv' | 'manual'
    legalStatus?: PatentLegalStatus
    observedAt?: string
  }>
  cnipaQuerySucceeded: boolean
  cnipaObservedAt?: string
  cnipaLegalStatus: PatentLegalStatus
  cnipaFees: readonly PatentFeeRecord[]
  easyFees: readonly PatentFeeRecord[]
  easyQueryComplete: boolean
  detectedAt?: string
}

export interface ReconciliationDiffItem {
  finding: AnnuityRiskFinding
  caseVolume: string
  clientName: string
  cnipaValue: string
  easyValue: string
  diffValue: string
  cnipaObservedAt: string
  easyObservedAt: string
}

function sameFeeKey(a: PatentFeeRecord, b: PatentFeeRecord): boolean {
  if (a.feeCategory !== b.feeCategory) return false
  if (a.patentYear !== null && b.patentYear !== null && a.patentYear !== b.patentYear) return false
  if (a.feeType && b.feeType) return a.feeType === b.feeType
  return Boolean(a.feeTypeRaw && b.feeTypeRaw && a.feeTypeRaw.trim() === b.feeTypeRaw.trim())
}

/**
 * 六层双源对账引擎（CNIPA × EASY）。
 * 严禁按数组下标逐行对比；严禁拿代理费与官费直接比较；出现歧义时显式标记 R009。
 */
export function reconcileCaseDualSource(input: ReconciliationCaseInput): ReconciliationDiffItem[] {
  const detectedAt = input.detectedAt ?? new Date().toISOString()
  const caseVolume = input.caseVolume ?? input.easyCaseMatches[0]?.caseVolume ?? ''
  const clientName = input.clientName ?? ''
  const cnipaAt = input.cnipaObservedAt ?? ''
  const easyAt = input.easyCaseMatches[0]?.observedAt ?? ''
  const diffs: ReconciliationDiffItem[] = []

  const pushDiff = (
    ruleId: string,
    severity: AnnuityRiskFinding['severity'],
    confidence: AnnuityRiskFinding['confidence'],
    title: string,
    description: string,
    cnipaValue: string,
    easyValue: string,
    diffValue: string,
    evidenceRefs: string[],
    sourceFacts: Record<string, unknown>,
    recommendedAction: string,
  ) => {
    diffs.push({
      finding: {
        findingId: `${input.applicationNumber}:${ruleId}:${diffs.length + 1}`,
        applicationNumber: input.applicationNumber,
        ruleId,
        ruleVersion: ANNUITY_RULE_VERSION,
        severity,
        title,
        description,
        evidenceRefs,
        sourceFacts,
        confidence,
        recommendedAction,
        detectedAt,
      },
      caseVolume,
      clientName,
      cnipaValue,
      easyValue,
      diffValue,
      cnipaObservedAt: cnipaAt,
      easyObservedAt: easyAt,
    })
  }

  // R010：数据覆盖不足
  if (!input.cnipaQuerySucceeded || !input.easyQueryComplete) {
    pushDiff(
      'R010',
      'UNKNOWN',
      'UNKNOWN',
      '数据覆盖不足',
      'CNIPA 或 EASY 数据来源查询不完整，不能输出无异常结论。',
      input.cnipaQuerySucceeded ? '已查询' : '查询失败/未完成',
      input.easyQueryComplete ? '已查询' : '未完整覆盖',
      '来源数据不全',
      [],
      { cnipaQuerySucceeded: input.cnipaQuerySucceeded, easyQueryComplete: input.easyQueryComplete },
      '补全失败来源的查询后再执行双源对账。',
    )
    return diffs
  }

  // R009：申请号身份冲突（一对多）——立即阻断后续自动费用合并与金额对账（S03）
  if (input.easyCaseMatches.length > 1) {
    const vols = [...input.easyCaseMatches]
      .sort((a, b) => `${a.system}:${a.easyCaseId}:${a.caseVolume}`.localeCompare(`${b.system}:${b.easyCaseId}:${b.caseVolume}`))
      .map(m => `${m.system}:${m.caseVolume || m.easyCaseId}`)
      .join(' / ')
    pushDiff(
      'R009',
      'P1',
      'CONFIRMED',
      '申请号身份冲突（多内部案卷）',
      `同一申请号 ${input.applicationNumber} 关联到 ${input.easyCaseMatches.length} 个内部案卷，已拒绝自动选择第一条消歧并阻断自动费用对账。`,
      input.applicationNumber,
      vols,
      `${input.easyCaseMatches.length} 个案卷`,
      [],
      { easyCaseMatches: input.easyCaseMatches, reconciliationBlocked: true },
      '人工确认权威内部案卷后再核对费用记录。',
    )
    return diffs
  }

  // R006：法律状态冲突
  const easyLegal = input.easyCaseMatches.length === 1 ? input.easyCaseMatches[0].legalStatus ?? 'UNKNOWN' : 'UNKNOWN'
  if (input.cnipaLegalStatus !== 'UNKNOWN' && easyLegal !== 'UNKNOWN' && input.cnipaLegalStatus !== easyLegal) {
    pushDiff(
      'R006',
      'P0',
      'CONFIRMED',
      '法律状态冲突',
      `CNIPA 状态为 ${input.cnipaLegalStatus}，EASY 状态为 ${easyLegal}。`,
      input.cnipaLegalStatus,
      easyLegal,
      `${easyLegal} ≠ ${input.cnipaLegalStatus}`,
      [],
      { cnipaLegalStatus: input.cnipaLegalStatus, easyLegalStatus: easyLegal },
      '核实官方最新审查/终止公告并同步内部案件状态。',
    )
  }

  // R008：重复费用记录（同源同年度同类型出现多笔）
  // CNIPA svZnjList 返回的是互斥日期档位（5 档），不得误判为重复费用记录
  const checkDup = (records: readonly PatentFeeRecord[], srcLabel: 'CNIPA' | 'EASY') => {
    const counts = new Map<string, PatentFeeRecord[]>()
    for (const r of records) {
      if (srcLabel === 'CNIPA' && r.feeCategory === 'SURCHARGE') continue
      if (!r.feeType && !r.feeTypeRaw) continue
      const key = `${r.feeCategory}|${r.patentYear ?? 'na'}|${r.feeType ?? r.feeTypeRaw}`
      const arr = counts.get(key) ?? []
      arr.push(r)
      counts.set(key, arr)
    }
    for (const [key, arr] of counts.entries()) {
      if (arr.length > 1) {
        pushDiff(
          'R008',
          'P1',
          'SUSPECTED',
          `重复费用记录（${srcLabel}）`,
          `${srcLabel} 存在 ${arr.length} 笔同年度同类型费用记录（${key}）。`,
          srcLabel === 'CNIPA' ? `${arr.length} 笔` : '—',
          srcLabel === 'EASY' ? `${arr.length} 笔` : '—',
          `重复 ${arr.length - 1} 笔`,
          arr.map(x => x.evidenceRef).filter((x): x is string => Boolean(x)),
          { source: srcLabel, key, count: arr.length },
          '核对是否存在冲红、部分缴纳或重复登记。',
        )
      }
    }
  }
  checkDup(input.cnipaFees, 'CNIPA')
  checkDup(input.easyFees, 'EASY')

  // 逐笔匹配（仅限官费口径，绝不把代理费拿来与官费比较）
  const comparableEasy = input.easyFees.filter(fee => !fee.isAgencyFee)
  const matchedEasyIds = new Set<string>()
  const cnipaSurcharges: PatentFeeRecord[] = []

  for (const cnipaFee of input.cnipaFees) {
    if (cnipaFee.feeCategory === 'SURCHARGE') {
      cnipaSurcharges.push(cnipaFee)
      continue
    }
    const candidates = comparableEasy.filter(e => sameFeeKey(cnipaFee, e))
    if (candidates.length === 0) {
      // R003：潜在漏监控
      if (cnipaFee.paymentStatus === 'UNPAID') {
        pushDiff(
          'R003',
          'P0',
          'SUSPECTED',
          '潜在漏监控（官方待缴、内部无记录）',
          `CNIPA 显示「${cnipaFee.feeTypeRaw ?? cnipaFee.feeType ?? '未知费用'}」待缴，但当前 EASY 导入范围未找到对应官费记录。`,
          `${cnipaFee.payableAmount ?? '未知'} / 截止 ${cnipaFee.normalDueDate ?? '未知'}`,
          '未匹配到记录',
          '内部缺失',
          cnipaFee.evidenceRef ? [cnipaFee.evidenceRef] : [],
          { cnipaFee },
          '确认 EASY 查询条件是否完整，并人工核对是否遗漏年费监控事项。',
        )
      }
      continue
    }

    if (candidates.length > 1) {
      pushDiff(
        'R009',
        'P1',
        'UNKNOWN',
        '费用匹配存在一对多歧义',
        `CNIPA 费用「${cnipaFee.feeTypeRaw ?? cnipaFee.feeType}」匹配到 ${candidates.length} 条 EASY 记录，已拒绝自动选择第一条。`,
        cnipaFee.payableAmount ?? '未知',
        `${candidates.length} 条候选记录`,
        '匹配歧义',
        cnipaFee.evidenceRef ? [cnipaFee.evidenceRef] : [],
        { cnipaFeeId: cnipaFee.recordId, candidateIds: candidates.map(c => c.recordId) },
        '人工确认对应内部费用条目。',
      )
      continue
    }

    const easyFee = candidates[0]
    matchedEasyIds.add(easyFee.recordId)

    // R001：疑似漏缴（EASY 已缴，CNIPA 仍待缴）
    if (easyFee.paymentStatus === 'PAID' && cnipaFee.paymentStatus === 'UNPAID') {
      pushDiff(
        'R001',
        'P0',
        'SUSPECTED',
        '疑似漏缴或官方尚未同步入账',
        `EASY 登记「${easyFee.feeTypeRaw ?? easyFee.feeType}」已缴，但 CNIPA 仍返回应缴记录。`,
        `应缴 ${cnipaFee.payableAmount ?? '未知'}（截止 ${cnipaFee.normalDueDate ?? '未知'}）`,
        `已缴（${easyFee.actualPaymentDate ?? '日期未知'}）`,
        '状态冲突：内部已缴 / 官方待缴',
        [cnipaFee.evidenceRef, easyFee.evidenceRef].filter((x): x is string => Boolean(x)),
        { cnipaFee, easyFee },
        '核对银行/国知局缴费回执及入账时间差，排除更新延迟后立即处理。',
      )
    }

    // R005：缴费记录未同步（CNIPA 已缴，EASY 仍待缴）
    if (cnipaFee.paymentStatus === 'PAID' && easyFee.paymentStatus === 'UNPAID') {
      pushDiff(
        'R005',
        'P1',
        'CONFIRMED',
        '内部缴费记录未同步',
        `CNIPA 显示「${cnipaFee.feeTypeRaw ?? cnipaFee.feeType}」已缴，EASY 仍为待缴状态。`,
        `已缴（${cnipaFee.actualPaymentDate ?? '日期未知'}）`,
        '待缴',
        '官方已缴 / 内部待缴',
        [cnipaFee.evidenceRef, easyFee.evidenceRef].filter((x): x is string => Boolean(x)),
        { cnipaFee, easyFee },
        '核验票据后更新内部登记状态（本工作流为只读，不自动写回 EASY）。',
      )
    }

    // R002：法定期限冲突
    if (cnipaFee.normalDueDate && easyFee.normalDueDate && cnipaFee.normalDueDate !== easyFee.normalDueDate) {
      pushDiff(
        'R002',
        'P1',
        'CONFIRMED',
        '缴费期限不一致',
        `CNIPA 正常期限 ${cnipaFee.normalDueDate} 与 EASY 记录 ${easyFee.normalDueDate} 不同（如内部期限为提前办理期限，请备注确认）。`,
        cnipaFee.normalDueDate,
        easyFee.normalDueDate,
        `${easyFee.normalDueDate} ≠ ${cnipaFee.normalDueDate}`,
        [cnipaFee.evidenceRef, easyFee.evidenceRef].filter((x): x is string => Boolean(x)),
        { cnipaDue: cnipaFee.normalDueDate, easyDue: easyFee.normalDueDate },
        '区分法定绝限与内部办理期限，确认是否需要修正法定期限。',
      )
    }

    // R004：官费口径金额不一致（定点数比较）
    const cnipaAmount = cnipaFee.payableAmount ?? cnipaFee.paidAmount
    const easyAmount = easyFee.payableAmount ?? easyFee.paidAmount
    const cmp = compareMoney(cnipaAmount, easyAmount)
    if (
      cmp !== null &&
      cmp !== 0 &&
      (cnipaFee.currency ?? 'CNY') === (easyFee.currency ?? 'CNY')
    ) {
      const diff = diffMoney(cnipaAmount, easyAmount)
      const feeLabel = cnipaFee.patentYear ? `第${cnipaFee.patentYear}年年费` : (cnipaFee.feeTypeRaw ?? cnipaFee.feeType ?? '官费')
      pushDiff(
        'R004',
        'P1',
        'CONFIRMED',
        '官费金额不一致',
        `「${feeLabel}」官网金额 ${cnipaAmount} ${cnipaFee.currency ?? 'CNY'}，知易通金额 ${easyAmount} ${easyFee.currency ?? 'CNY'}（差额 ${diff ?? '未知'} ${cnipaFee.currency ?? 'CNY'}）。`,
        `${cnipaAmount} ${cnipaFee.currency ?? 'CNY'}`,
        `${easyAmount} ${easyFee.currency ?? 'CNY'}`,
        diff ?? '差异',
        [cnipaFee.evidenceRef, easyFee.evidenceRef].filter((x): x is string => Boolean(x)),
        { cnipaAmount, easyAmount, diff, patentYear: cnipaFee.patentYear },
        '核对是否存在费减比例变化、滞纳金未计入或币种差异。',
      )
    }
  }

  // CNIPA 滞纳金档位聚合对账：多档位视为互斥日期区间，最多触发 1 条 R003
  if (cnipaSurcharges.length > 0) {
    const easySurcharges = comparableEasy.filter(e => e.feeCategory === 'SURCHARGE')
    if (easySurcharges.length === 0) {
      const unpaidSurcharges = cnipaSurcharges.filter(s => s.paymentStatus === 'UNPAID')
      if (unpaidSurcharges.length > 0) {
        const first = unpaidSurcharges[0]
        const evidenceRefs = [...new Set(unpaidSurcharges.map(s => s.evidenceRef).filter((x): x is string => Boolean(x)))]
        const desc =
          unpaidSurcharges.length > 1
            ? `CNIPA 返回 ${unpaidSurcharges.length} 档年费滞纳金（首档「${first.feeTypeRaw ?? '年费滞纳金'}」），但当前 EASY 导入范围未找到对应滞纳金记录。`
            : `CNIPA 显示「${first.feeTypeRaw ?? first.feeType ?? '年费滞纳金'}」待缴，但当前 EASY 导入范围未找到对应滞纳金记录。`
        pushDiff(
          'R003',
          'P0',
          'SUSPECTED',
          '潜在漏监控（官方待缴、内部无记录）',
          desc,
          unpaidSurcharges.length > 1
            ? `${unpaidSurcharges.length} 档滞纳金（首档 ${first.payableAmount ?? '未知'}）`
            : `${first.payableAmount ?? '未知'} / 截止 ${first.normalDueDate ?? '未知'}`,
          '未匹配到记录',
          '内部缺失',
          evidenceRefs,
          { cnipaSurchargeCount: unpaidSurcharges.length, firstSurcharge: first },
          '确认 EASY 是否已登记滞纳金监控，并核对当前生效滞纳金档位。',
        )
      }
    } else if (cnipaSurcharges.length === 1 && easySurcharges.length === 1) {
      const cnipaFee = cnipaSurcharges[0]
      const easyFee = easySurcharges[0]
      matchedEasyIds.add(easyFee.recordId)
      if (easyFee.paymentStatus === 'PAID' && cnipaFee.paymentStatus === 'UNPAID') {
        pushDiff(
          'R001',
          'P0',
          'SUSPECTED',
          '疑似漏缴或官方尚未同步入账',
          `EASY 登记「${easyFee.feeTypeRaw ?? easyFee.feeType}」已缴，但 CNIPA 仍返回滞纳金记录。`,
          `应缴 ${cnipaFee.payableAmount ?? '未知'}（截止 ${cnipaFee.normalDueDate ?? '未知'}）`,
          `已缴（${easyFee.actualPaymentDate ?? '日期未知'}）`,
          '状态冲突：内部已缴 / 官方待缴',
          [cnipaFee.evidenceRef, easyFee.evidenceRef].filter((x): x is string => Boolean(x)),
          { cnipaFee, easyFee },
          '核对银行/国知局缴费回执及入账时间差，排除更新延迟后立即处理。',
        )
      }
      const cnipaAmount = cnipaFee.payableAmount ?? cnipaFee.paidAmount
      const easyAmount = easyFee.payableAmount ?? easyFee.paidAmount
      const cmp = compareMoney(cnipaAmount, easyAmount)
      if (cmp !== null && cmp !== 0 && (cnipaFee.currency ?? 'CNY') === (easyFee.currency ?? 'CNY')) {
        const diff = diffMoney(cnipaAmount, easyAmount)
        pushDiff(
          'R004',
          'P1',
          'CONFIRMED',
          '官费金额不一致',
          `「年费滞纳金」官网金额 ${cnipaAmount} ${cnipaFee.currency ?? 'CNY'}，知易通金额 ${easyAmount} ${easyFee.currency ?? 'CNY'}（差额 ${diff ?? '未知'} ${cnipaFee.currency ?? 'CNY'}）。`,
          `${cnipaAmount} ${cnipaFee.currency ?? 'CNY'}`,
          `${easyAmount} ${easyFee.currency ?? 'CNY'}`,
          diff ?? '差异',
          [cnipaFee.evidenceRef, easyFee.evidenceRef].filter((x): x is string => Boolean(x)),
          { cnipaAmount, easyAmount, diff },
          '核对滞纳金当前生效档位与内部登记金额是否一致。',
        )
      }
    } else {
      for (const es of easySurcharges) matchedEasyIds.add(es.recordId)
    }
  }

  // 跨年度费减/金额档位异常检测（R004）：
  // 专利年费法定金额随年度单调不减。若知易通后续年度金额严格低于官网更早年度金额
  // （例如官网第 3 年 600 元，而知易通第 6 年 180 元），说明费减状态不一致或金额录入错误。
  const cnipaAnnuals = input.cnipaFees.filter(
    f => f.feeCategory === 'ANNUAL_FEE' && f.patentYear !== null && (f.payableAmount || f.paidAmount),
  )
  const easyAnnuals = comparableEasy.filter(
    f => f.feeCategory === 'ANNUAL_FEE' && f.patentYear !== null && (f.payableAmount || f.paidAmount),
  )
  const reportedCrossYear = new Set<string>()
  for (const cnipaFee of cnipaAnnuals) {
    const cYear = cnipaFee.patentYear!
    const cAmt = cnipaFee.payableAmount ?? cnipaFee.paidAmount
    for (const easyFee of easyAnnuals) {
      const eYear = easyFee.patentYear!
      if (eYear <= cYear) continue
      if ((cnipaFee.currency ?? 'CNY') !== (easyFee.currency ?? 'CNY')) continue
      const eAmt = easyFee.payableAmount ?? easyFee.paidAmount
      const cmp = compareMoney(eAmt, cAmt)
      if (cmp !== null && cmp < 0) {
        const pairKey = `${cYear}->${eYear}`
        if (reportedCrossYear.has(pairKey)) continue
        reportedCrossYear.add(pairKey)
        const cur = cnipaFee.currency ?? 'CNY'
        pushDiff(
          'R004',
          'P1',
          'CONFIRMED',
          '官费金额异常（跨年度费减不一致）',
          `官网第${cYear}年年费为 ${cAmt} ${cur}，而知易通后续第${eYear}年年费仅为 ${eAmt} ${cur}（后续年度金额低于前期年度，疑似费减备案状态或金额错误）。`,
          `第${cYear}年 ${cAmt} ${cur}`,
          `第${eYear}年 ${eAmt} ${cur}`,
          '后续年度金额低于官网前期年度',
          [cnipaFee.evidenceRef, easyFee.evidenceRef].filter((x): x is string => Boolean(x)),
          { cnipaYear: cYear, cnipaAmount: cAmt, easyYear: eYear, easyAmount: eAmt, crossYearFeeReductionAnomaly: true },
          '核实该专利当前有效费减备案比例，并更正知易通中的后续年度官费金额。',
        )
      }
    }
  }

  // 未被匹配的 EASY 已缴但 CNIPA 无应缴记录：不误判为 R001；若 EASY 仍待缴且官方无应缴，标记需核实
  for (const easyFee of comparableEasy) {
    if (matchedEasyIds.has(easyFee.recordId)) continue
    if (easyFee.paymentStatus === 'UNPAID') {
      pushDiff(
        'R005',
        'P2',
        'SUSPECTED',
        '内部待缴但官方未返回对应应缴记录',
        `EASY 记录「${easyFee.feeTypeRaw ?? easyFee.feeType}」待缴，CNIPA 当前应缴费列表未包含该项（不代表已缴费，需核查历史已缴或案件状态）。`,
        '无应缴费记录',
        `待缴 ${easyFee.payableAmount ?? '未知'}`,
        '需核查历史已缴',
        easyFee.evidenceRef ? [easyFee.evidenceRef] : [],
        { easyFee },
        '建议登录官方“专利费用查询”确认该笔费用是否已缴或尚未进入缴费窗口。',
      )
    }
  }

  return diffs
}

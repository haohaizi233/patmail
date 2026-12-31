import { AdaptiveTokenBucket, interruptibleSleep, type TokenBucketConfig } from '../cnipa/rate-limiter'
import { getSharedCnipaScheduler, persistCnipaCooldown } from '../cnipa/scheduler'
import type { CnipaApplicationFeeOutcome, CnipaPlatformCapabilities } from '../cnipa/types'
import { mapOfficialCaseStatusToLegalStatus, type EasyNearestAnnualFee } from './easy-source'
import {
  ANNUITY_PARSER_VERSION,
  classifyFeeType,
  extractPatentYear,
  resolveSurchargeSummary,
  type PatentFeeRecord,
  type SourceCoverageRecord,
  type SourceCoverageStatus,
} from './fee-model'
import { sumMoney } from './money'
import { reconcileCaseDualSource } from './reconciliation'
import { evaluateSingleCaseRisks } from './risk-rules'
import type { AnnuityCaseResult, AnnuityVerificationTask } from './store'
import { deriveCoverage, deriveVerdict, selectLatestHistoricalPaidAnnualFee } from './verdict'

export interface AnnuityRunCallbacks {
  onProgress?: (task: AnnuityVerificationTask, etaMs: number | null) => void
  onCheckpoint?: (task: AnnuityVerificationTask) => void | Promise<void>
  onRateLimitWait?: (info: {
    appNo: string
    waitMs: number
    attempt: number
    maxAttempts: number
    currentIntervalMs: number
  }) => void
  shouldPause?: () => boolean
  shouldCancel?: () => boolean
  sleep?: (ms: number) => Promise<void>
  asOfDate?: string
  maxRetries?: number
  preferCpquery?: boolean
  allowInteractiveFallback?: boolean
  cpqueryDelayMs?: number
  cpqueryBucketConfig?: Partial<TokenBucketConfig>
  easyFeesByAppNo?: Record<string, PatentFeeRecord[]>
  easyNearestByAppNo?: Record<string, EasyNearestAnnualFee>
  easyMatchesByAppNo?: Record<
    string,
    Array<{
      easyCaseId: string
      caseVolume: string
      customerName?: string
      system: 'large' | 'sme' | 'excel' | 'csv' | 'manual'
      observedAt?: string
    }>
  >
  easyCoveragesByAppNo?: Record<string, SourceCoverageRecord[]>
  selectedEasySystems?: Array<'large' | 'sme'>
  cpqueryScheduler?: AdaptiveTokenBucket
  interactiveScheduler?: AdaptiveTokenBucket
  onPausedForCooldown?: (nextEligibleAt: string, waitMs: number) => void
  longCooldownPauseMs?: number
  easyQueryComplete?: boolean
}

function mapCnipaOutcomeToFees(outcome: CnipaApplicationFeeOutcome, annualFeeOnly: boolean): PatentFeeRecord[] {
  const mapped = outcome.fees.map((entry, idx): PatentFeeRecord => {
    const { feeType, feeCategory: rawCategory } = classifyFeeType(entry.feeTypeRaw)
    const feeCategory = entry.isSurcharge ? 'SURCHARGE' : rawCategory
    const patentYear = extractPatentYear(entry.feeTypeRaw)
    const paymentStatus = entry.paymentStatus ?? 'UNPAID'
    return {
      recordId: `${outcome.applicationNumber}:cnipa:${idx}`,
      applicationNumber: outcome.applicationNumber,
      source: 'CNIPA',
      feeType,
      feeTypeRaw: entry.feeTypeRaw,
      feeCategory,
      patentYear,
      payableAmount: entry.payableAmount,
      paidAmount: paymentStatus === 'PAID' ? (entry.paidAmount ?? entry.payableAmount) : (entry.paidAmount ?? null),
      surchargeAmount: feeCategory === 'SURCHARGE' ? entry.payableAmount : null,
      currency: entry.currency ?? 'CNY',
      normalDueDate: entry.dueDate,
      additionalPaymentDueDate: null,
      actualPaymentDate: entry.actualPaymentDate ?? null,
      paymentStatus,
      sourceRecordId: entry.receiptNumber ?? entry.feeCode ?? null,
      isAgencyFee: false,
      observedAt: outcome.observedAt,
      evidenceRef: outcome.evidenceRef,
      parserVersion: ANNUITY_PARSER_VERSION,
    }
  })
  return annualFeeOnly
    ? mapped.filter(f => f.feeCategory === 'ANNUAL_FEE' || f.feeCategory === 'SURCHARGE')
    : mapped
}

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

function todayIsoDate(): string {
  const now = new Date()
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/**
 * 批量查询执行引擎（Batch → Single 补查）。
 * - 按申请号关联结果，绝不依赖返回数组顺序。
 * - 默认续跑跳过 completedAppNos，不重复请求已完成案件。
 * - 遇到 AUTH_REQUIRED / RATE_LIMITED / PERMISSION_DENIED 自动暂停并要求人工介入。
 */
export async function runAnnuityVerificationTask(
  task: AnnuityVerificationTask,
  client: Pick<CnipaPlatformCapabilities, 'queryBatchPayableFees' | 'queryPayableFees' | 'queryCpqueryFees' | 'queryCpqueryBasicInfo'>,
  callbacks: AnnuityRunCallbacks = {},
): Promise<AnnuityVerificationTask> {
  const sleep = callbacks.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)))
  const asOfDate = callbacks.asOfDate ?? todayIsoDate()
  const maxRetries = callbacks.maxRetries ?? 2
  const batchSize = Math.min(Math.max(task.policy.batchSize || 10, 1), 50)
  const preferCpquery = callbacks.preferCpquery ?? typeof client.queryCpqueryFees === 'function'
  const allowInteractiveFallback = callbacks.allowInteractiveFallback ?? true
  const cpqueryDelayMs = callbacks.cpqueryDelayMs ?? 2800
  const isFastTestMode = cpqueryDelayMs === 0
  const longCooldownPauseMs = callbacks.longCooldownPauseMs ?? 60_000
  const cpqueryBucket =
    callbacks.cpqueryScheduler ??
    (callbacks.cpqueryBucketConfig || callbacks.sleep || isFastTestMode
      ? new AdaptiveTokenBucket({
          capacity: 1,
          initialIntervalMs: cpqueryDelayMs,
          minIntervalMs: isFastTestMode ? 0 : 2000,
          maxIntervalMs: 15_000,
          backoffBaseMs: isFastTestMode ? 0 : 3500,
          backoffFactor: 1.65,
          maxBackoffMs: 30_000,
          additiveStepMs: 250,
          successesToSpeedUp: 4,
          jitterRatio: isFastTestMode ? 0 : 0.15,
          sleep,
          ...callbacks.cpqueryBucketConfig,
        })
      : getSharedCnipaScheduler('cnipa:cpquery'))
  const interactiveBucket =
    callbacks.interactiveScheduler ??
    new AdaptiveTokenBucket({
      capacity: 1,
      initialIntervalMs: 0,
      minIntervalMs: 0,
      maxIntervalMs: 10_000,
      backoffBaseMs: isFastTestMode ? 0 : 2500,
      backoffFactor: 1.6,
      maxBackoffMs: 30_000,
      jitterRatio: 0,
      sleep,
    })

  task.status = 'RUNNING'
  task.updatedAt = new Date().toISOString()

  const completedSet = new Set(task.completedAppNos)
  const pending = task.pendingAppNos.filter(appNo => !completedSet.has(appNo))
  const batches = chunkArray(pending, batchSize)

  const startedAt = Date.now()
  let processedInRun = 0
  let authPaused = false
  let rateLimitPaused = false
  let cancelled = false
  let paused = false

  const identityByAppNo = new Map<string, (typeof task.identities)[number]>()
  for (const item of task.identities) {
    if (item.normalizedApplicationNumber && !identityByAppNo.has(item.normalizedApplicationNumber)) {
      identityByAppNo.set(item.normalizedApplicationNumber, item)
    }
  }

  const remainingPending = () => {
    const out: string[] = []
    for (const item of task.identities) {
      const no = item.normalizedApplicationNumber
      if (no && !completedSet.has(no)) out.push(no)
    }
    return out
  }

  const applyOutcome = (
    outcome: CnipaApplicationFeeOutcome,
    retryCount: number,
    extraCoverages: SourceCoverageRecord[] = [],
  ) => {
    const appNo = outcome.applicationNumber
    const identity = identityByAppNo.get(appNo)
    if (!identity) return

    const querySucceeded =
      outcome.outcome === 'has_payable' ||
      outcome.outcome === 'all_paid' ||
      outcome.outcome === 'no_payable_record'
    const cnipaFees = querySucceeded ? mapCnipaOutcomeToFees(outcome, task.policy.annualFeeOnly) : []
    const surchargeSchedule = querySucceeded && outcome.surchargeSchedule?.length ? outcome.surchargeSchedule : undefined
    const unpaidFees = cnipaFees.filter(f => f.paymentStatus === 'UNPAID' || f.paymentStatus === 'PARTIALLY_PAID')
    const unpaidNonSurchargeFees = unpaidFees.filter(f => f.feeCategory !== 'SURCHARGE')
    const surchargeSummary = resolveSurchargeSummary(
      surchargeSchedule,
      surchargeSchedule ? [] : unpaidFees.filter(f => f.feeCategory === 'SURCHARGE'),
      asOfDate,
    )
    const payableAmounts = unpaidNonSurchargeFees.map(f => f.payableAmount)
    if (surchargeSchedule) {
      if (surchargeSummary.status === 'ACTIVE' && surchargeSummary.currentSurchargeAmount) {
        payableAmounts.push(surchargeSummary.currentSurchargeAmount)
      }
    } else {
      for (const sf of unpaidFees) {
        if (sf.feeCategory === 'SURCHARGE') payableAmounts.push(sf.payableAmount)
      }
    }
    const paidFees = cnipaFees.filter(f => f.paymentStatus === 'PAID')
    const easyFees = callbacks.easyFeesByAppNo?.[appNo] ?? []
    const easyMatches = callbacks.easyMatchesByAppNo?.[appNo] ?? (
      identity.caseVolume || identity.easyCaseId
        ? [{
            easyCaseId: identity.easyCaseId || identity.recordKey,
            caseVolume: identity.caseVolume || '',
            system: (identity.source === 'easy_large' ? 'large' : identity.source === 'easy_sme' ? 'sme' : identity.source) as 'large' | 'sme' | 'excel' | 'csv' | 'manual',
            observedAt: outcome.observedAt,
          }]
        : []
    )

    const cnipaFeeCoverageStatus: SourceCoverageStatus = outcome.coverageStatus
      ? outcome.coverageStatus
      : outcome.outcome === 'no_payable_record'
        ? 'EXPLICIT_EMPTY'
        : outcome.outcome === 'auth_required'
          ? 'AUTH_REQUIRED'
          : outcome.outcome === 'permission_denied'
            ? 'PERMISSION_DENIED'
            : outcome.outcome === 'rate_limited'
              ? 'RATE_LIMITED'
              : querySucceeded
                ? 'COMPLETE'
                : 'ERROR'

    const cnipaCoverage: SourceCoverageRecord = {
      source: 'CNIPA',
      system: outcome.dataSource === 'interactive' ? 'interactive' : 'cpquery',
      subquery: outcome.dataSource === 'interactive' ? 'cnipa_interactive_batch' : 'cnipa_cpquery_fyxx',
      status: cnipaFeeCoverageStatus,
      requestedPages: 1,
      retrievedPages: querySucceeded ? 1 : 0,
      reportedTotal: querySucceeded ? outcome.fees.length : null,
      uniqueRows: outcome.fees.length,
      invalidRows: outcome.invalidRowCount ?? 0,
      deduplicatedRows: 0,
      completionReason: outcome.outcome,
      ...(querySucceeded ? {} : { errorCode: outcome.outcome, errorMessage: outcome.message }),
      observedAt: outcome.observedAt,
      evidenceRefs: [outcome.evidenceRef],
    }

    const perAppEasyCoverages = callbacks.easyCoveragesByAppNo?.[appNo]
    const easyCoverageCompleteForApp = perAppEasyCoverages && perAppEasyCoverages.length > 0
      ? perAppEasyCoverages.every(c => c.status === 'COMPLETE' || c.status === 'EXPLICIT_EMPTY')
      : Boolean(callbacks.easyQueryComplete)

    const synthesizedEasyCoverages: SourceCoverageRecord[] =
      task.policy.mode === 'dual_easy'
        ? perAppEasyCoverages && perAppEasyCoverages.length > 0
          ? [...perAppEasyCoverages]
          : [
              {
                source: 'EASY',
                subquery: 'easy_fee_search',
                status: callbacks.easyQueryComplete ? 'COMPLETE' : 'PARTIAL',
                requestedPages: 1,
                retrievedPages: callbacks.easyQueryComplete ? 1 : 0,
                reportedTotal: null,
                uniqueRows: easyFees.length,
                invalidRows: 0,
                deduplicatedRows: 0,
                completionReason: callbacks.easyQueryComplete ? 'COMPLETE' : 'EASY_INCOMPLETE',
                observedAt: outcome.observedAt,
                evidenceRefs: [],
              },
            ]
        : []

    const sourceCoverages: SourceCoverageRecord[] = [
      cnipaCoverage,
      ...extraCoverages,
      ...synthesizedEasyCoverages,
    ]

    const riskEval = evaluateSingleCaseRisks({
      applicationNumber: appNo,
      fees: cnipaFees,
      asOfDate,
      watchWindowDays: task.policy.watchWindowDays,
      querySucceeded,
      queryMessage: outcome.message,
      detectedAt: outcome.observedAt,
    })

    const extraFindings = [...riskEval.findings]
    if (querySucceeded && outcome.dataSource === 'interactive' && unpaidFees.length > 0) {
      extraFindings.push({
        findingId: `${appNo}:INTERACTIVE_UNVERIFIED`,
        applicationNumber: appNo,
        ruleId: 'R_INTERACTIVE_UNVERIFIED',
        ruleVersion: 'annuity-risk-v1.0.0',
        severity: 'P2',
        title: '缴费服务清单未核验「费足」状态',
        description: '当前结果仅来自缴费服务应缴清单，未连接审查信息查询核验已缴状态；如费用已缴纳可忽略，请打开并登录审查信息查询页后复核。',
        evidenceRefs: [outcome.evidenceRef],
        sourceFacts: { dataSource: 'interactive', unpaidCount: unpaidFees.length },
        confidence: 'UNKNOWN',
        recommendedAction: '登录 cpquery.cponline.cnipa.gov.cn 后重新核查以获取权威「费足 / 未缴」状态。',
        detectedAt: outcome.observedAt,
      })
    }

    const cnipaLegalStatus = mapOfficialCaseStatusToLegalStatus(
      outcome.basicInfo?.officialCaseStatus ?? outcome.basicInfo?.legalStatusText,
    )

    const reconciliationDiffs = task.policy.mode === 'dual_easy'
      ? reconcileCaseDualSource({
          applicationNumber: appNo,
          caseVolume: identity.caseVolume,
          clientName: identity.clientName,
          easyCaseMatches: easyMatches,
          cnipaQuerySucceeded: querySucceeded && cnipaFeeCoverageStatus !== 'PARTIAL',
          cnipaObservedAt: outcome.observedAt,
          cnipaLegalStatus,
          cnipaFees,
          easyFees,
          easyQueryComplete: easyCoverageCompleteForApp,
          detectedAt: outcome.observedAt,
        })
      : []

    const combinedFindings = [...extraFindings, ...reconciliationDiffs.map(d => d.finding)]
    const hasReconciliationConflict = reconciliationDiffs.some(d => d.finding.severity === 'P0' || d.finding.severity === 'P1')
    const hasR010 = combinedFindings.some(f => f.ruleId === 'R010')
    const derivedCov = deriveCoverage(
      {
        executionStatus: querySucceeded ? 'SUCCEEDED' : 'FAILED',
        sourceCoverages,
        findings: combinedFindings,
      },
      task.policy.mode,
      callbacks.selectedEasySystems ?? task.selectedEasySystems,
    )
    const hasUnknownFee =
      cnipaFees.some(f => f.paymentStatus === 'UNKNOWN') ||
      (task.policy.mode === 'dual_easy' && easyFees.some(f => !f.isAgencyFee && f.paymentStatus === 'UNKNOWN'))

    // A13: R010 或覆盖不完整绝不能落为 NORMAL；但若已证实官方高危风险（OVERDUE/URGENT/LEGAL_STATUS_RISK），保留官方明确风险
    const riskStatus = !querySucceeded
      ? 'UNKNOWN'
      : riskEval.riskStatus === 'OVERDUE' ||
          riskEval.riskStatus === 'URGENT' ||
          riskEval.riskStatus === 'LEGAL_STATUS_RISK'
        ? riskEval.riskStatus
        : hasReconciliationConflict
          ? 'RECONCILIATION_CONFLICT'
          : hasR010 || !derivedCov.complete || hasUnknownFee
            ? 'MANUAL_REVIEW_REQUIRED'
            : riskEval.riskStatus

    // S03: R009 多案卷冲突时严禁自动用第一案卷回填身份
    const singleMatch = easyMatches.length === 1 ? easyMatches[0] : null
    const enrichedIdentity =
      singleMatch && (
        (!identity.caseVolume && singleMatch.caseVolume) ||
        (!identity.clientName && singleMatch.customerName)
      )
        ? {
            ...identity,
            caseVolume: identity.caseVolume || singleMatch.caseVolume || undefined,
            clientName: identity.clientName || singleMatch.customerName || undefined,
          }
        : identity

    const result: AnnuityCaseResult = {
      applicationNumber: appNo,
      identity: enrichedIdentity,
      ...(outcome.basicInfo ? { basicInfo: outcome.basicInfo } : {}),
      executionStatus:
        outcome.outcome === 'auth_required'
          ? 'AUTH_REQUIRED'
          : querySucceeded
            ? 'SUCCEEDED'
            : outcome.outcome === 'parse_error'
              ? 'UNKNOWN'
              : 'FAILED',
      legalStatus: cnipaLegalStatus,
      feeStatus:
        !querySucceeded
          ? 'UNKNOWN'
          : unpaidFees.length > 0
            ? 'UNPAID'
            : paidFees.length > 0
              ? 'PAID'
              : 'NO_PAYABLE_RECORD',
      riskStatus,
      cnipaFees,
      ...(surchargeSchedule ? { surchargeSchedule } : {}),
      easyFees,
      easyNearestAnnualFee: easyMatches.length > 1 ? null : (callbacks.easyNearestByAppNo?.[appNo] ?? null),
      easyCaseMatches: easyMatches,
      sourceCoverages,
      latestHistoricalPaidAnnualFee: selectLatestHistoricalPaidAnnualFee(cnipaFees),
      nearestDueDate: riskEval.nearestDueDate,
      daysToDue: riskEval.daysToDue,
      payableTotal: sumMoney(payableAmounts),
      findings: combinedFindings,
      reconciliationDiffs,
      errorCode: querySucceeded ? undefined : outcome.outcome,
      errorMessage: querySucceeded ? undefined : outcome.message,
      retryCount,
      observedAt: outcome.observedAt,
      evidenceRefs: [outcome.evidenceRef],
    }

    const verdict = deriveVerdict(result, task.policy.mode)
    result.businessVerdict = verdict.verdict
    result.verdictLabel = verdict.label
    result.verdictReasons = verdict.reasons

    task.resultsByAppNo[appNo] = result
    if (querySucceeded || outcome.outcome === 'invalid_number' || outcome.outcome === 'permission_denied') {
      completedSet.add(appNo)
    }
    processedInRun += 1
  }

  let useCpqueryMode = preferCpquery && typeof client.queryCpqueryFees === 'function'
  const shouldStop = () => Boolean(callbacks.shouldCancel?.() || callbacks.shouldPause?.())
  const maxRateLimitAttempts = 6

  if (useCpqueryMode && client.queryCpqueryFees) {
    for (let i = 0; i < pending.length; i += 1) {
      if (callbacks.shouldCancel?.()) {
        cancelled = true
        break
      }
      if (callbacks.shouldPause?.()) {
        paused = true
        break
      }
      const appNo = pending[i]
      const t0 = Date.now()
      const gotToken = await cpqueryBucket.acquire(shouldStop)
      if (!gotToken) {
        if (callbacks.shouldCancel?.()) cancelled = true
        else paused = true
        break
      }

      task.telemetry.requestCount += 1
      let outcome = await client.queryCpqueryFees(appNo)
      let retryCount = 0

      if (i === 0 && outcome.outcome === 'auth_required' && allowInteractiveFallback) {
        useCpqueryMode = false
        break
      }

      // 智能令牌桶退避重试（所有重试统一经 acquire() 放行，绝不绕过冷却下限）
      let rlAttempt = 0
      while (outcome.outcome === 'rate_limited' && rlAttempt < maxRateLimitAttempts) {
        rlAttempt += 1
        retryCount += 1
        task.telemetry.retryCount += 1
        const info = cpqueryBucket.onRateLimit(outcome.retryAfterMs)
        persistCnipaCooldown('cnipa:cpquery', info.nextEligibleAt)
        const nextIso = new Date(info.nextEligibleAt).toISOString()
        if (!isFastTestMode && info.waitMs > longCooldownPauseMs) {
          task.nextEligibleAt = nextIso
          rateLimitPaused = true
          paused = true
          callbacks.onPausedForCooldown?.(nextIso, info.waitMs)
          break
        }
        callbacks.onRateLimitWait?.({
          appNo,
          waitMs: info.waitMs,
          attempt: rlAttempt,
          maxAttempts: maxRateLimitAttempts,
          currentIntervalMs: info.currentIntervalMs,
        })
        const okToken = await cpqueryBucket.acquire(shouldStop)
        if (!okToken) {
          if (callbacks.shouldCancel?.()) cancelled = true
          else paused = true
          break
        }
        task.telemetry.requestCount += 1
        outcome = await client.queryCpqueryFees(appNo)
      }
      if (cancelled || paused) {
        if (rateLimitPaused) applyOutcome(outcome, retryCount)
        break
      }

      while (outcome.outcome === 'error' && outcome.errorClass === 'retryable' && retryCount < maxRetries) {
        retryCount += 1
        task.telemetry.retryCount += 1
        const okWait = await interruptibleSleep(600 * retryCount, sleep, shouldStop, Boolean(callbacks.sleep))
        if (!okWait) {
          if (callbacks.shouldCancel?.()) cancelled = true
          else paused = true
          break
        }
        const okToken = await cpqueryBucket.acquire(shouldStop)
        if (!okToken) {
          if (callbacks.shouldCancel?.()) cancelled = true
          else paused = true
          break
        }
        task.telemetry.requestCount += 1
        outcome = await client.queryCpqueryFees(appNo)
      }
      if (cancelled || paused) break

      const fyxxOk =
        outcome.outcome === 'has_payable' ||
        outcome.outcome === 'all_paid' ||
        outcome.outcome === 'no_payable_record'
      const extraCoverages: SourceCoverageRecord[] = []
      if (fyxxOk) {
        cpqueryBucket.onSuccess()
        // 独立受令牌桶限速拉取 sqxx 著录项目（软降级：限流或失败不影响 fyxx 主结果，但记录真实覆盖）
        if (typeof client.queryCpqueryBasicInfo === 'function' && !outcome.basicInfo) {
          const gotBasicToken = await cpqueryBucket.acquire(shouldStop)
          if (!gotBasicToken) {
            if (callbacks.shouldCancel?.()) cancelled = true
            else paused = true
          } else {
            task.telemetry.requestCount += 1
            let basicRes = await client.queryCpqueryBasicInfo(appNo)
            let basicRl = 0
            while (basicRes.rateLimited && basicRl < 2) {
              basicRl += 1
              const info = cpqueryBucket.onRateLimit(basicRes.retryAfterMs)
              persistCnipaCooldown('cnipa:cpquery', info.nextEligibleAt)
              if (!isFastTestMode && info.waitMs > longCooldownPauseMs) {
                task.nextEligibleAt = new Date(info.nextEligibleAt).toISOString()
                rateLimitPaused = true
                paused = true
                callbacks.onPausedForCooldown?.(task.nextEligibleAt, info.waitMs)
                break
              }
              callbacks.onRateLimitWait?.({
                appNo,
                waitMs: info.waitMs,
                attempt: basicRl,
                maxAttempts: 2,
                currentIntervalMs: info.currentIntervalMs,
              })
              const retryToken = await cpqueryBucket.acquire(shouldStop)
              if (!retryToken) {
                if (callbacks.shouldCancel?.()) cancelled = true
                else paused = true
                break
              }
              task.telemetry.requestCount += 1
              basicRes = await client.queryCpqueryBasicInfo(appNo)
            }
            if (basicRes.ok && basicRes.basicInfo) {
              cpqueryBucket.onSuccess()
              outcome = { ...outcome, basicInfo: basicRes.basicInfo }
              extraCoverages.push({
                source: 'CNIPA',
                system: 'cpquery',
                subquery: 'cnipa_cpquery_sqxx',
                status: 'COMPLETE',
                requestedPages: 1,
                retrievedPages: 1,
                reportedTotal: 1,
                uniqueRows: 1,
                invalidRows: 0,
                deduplicatedRows: 0,
                completionReason: 'COMPLETE',
                observedAt: outcome.observedAt,
                evidenceRefs: [outcome.evidenceRef],
              })
            } else {
              extraCoverages.push({
                source: 'CNIPA',
                system: 'cpquery',
                subquery: 'cnipa_cpquery_sqxx',
                status: basicRes.authRequired
                  ? 'AUTH_REQUIRED'
                  : basicRes.permissionDenied
                    ? 'PERMISSION_DENIED'
                    : basicRes.rateLimited
                      ? 'RATE_LIMITED'
                      : 'ERROR',
                requestedPages: 1,
                retrievedPages: 0,
                reportedTotal: null,
                uniqueRows: 0,
                invalidRows: 0,
                deduplicatedRows: 0,
                completionReason: basicRes.authRequired
                  ? 'AUTH_REQUIRED'
                  : basicRes.rateLimited
                    ? 'RATE_LIMITED'
                    : 'BASIC_INFO_FAILED',
                observedAt: outcome.observedAt,
                evidenceRefs: [],
              })
            }
          }
        }
      }
      task.telemetry.totalQueryMs += Date.now() - t0

      if (outcome.outcome === 'auth_required') {
        task.telemetry.authExpiredCount += 1
        applyOutcome(outcome, retryCount, extraCoverages)
        authPaused = true
        break
      }

      if (outcome.outcome === 'rate_limited') {
        applyOutcome(outcome, retryCount, extraCoverages)
        rateLimitPaused = true
        paused = true
        break
      }

      applyOutcome(outcome, retryCount, extraCoverages)
      task.completedAppNos = [...completedSet]
      task.pendingAppNos = remainingPending()
      task.updatedAt = new Date().toISOString()

      const elapsed = Date.now() - startedAt
      const remaining = task.pendingAppNos.length
      const etaMs = processedInRun >= 2 ? Math.round((elapsed / processedInRun) * remaining) : null
      callbacks.onProgress?.(task, etaMs)
      await callbacks.onCheckpoint?.(task)
      if (cancelled || paused) break
    }
  }

  if (!useCpqueryMode && !cancelled && !paused && !authPaused) {
  for (const batch of batches) {
    if (callbacks.shouldCancel?.()) {
      cancelled = true
      break
    }
    if (callbacks.shouldPause?.()) {
      paused = true
      break
    }

    const t0 = Date.now()
    const gotBatchToken = await interactiveBucket.acquire(shouldStop)
    if (!gotBatchToken) {
      if (callbacks.shouldCancel?.()) cancelled = true
      else paused = true
      break
    }
    task.telemetry.requestCount += 1
    let batchResult = await client.queryBatchPayableFees(batch, { size: batchSize, current: 1 })
    let retryCount = 0

    while (!batchResult.ok && batchResult.errorClass === 'retryable' && retryCount < maxRetries) {
      retryCount += 1
      task.telemetry.retryCount += 1
      const okWait = await interruptibleSleep(400 * retryCount, sleep, shouldStop, Boolean(callbacks.sleep))
      if (!okWait) {
        if (callbacks.shouldCancel?.()) cancelled = true
        else paused = true
        break
      }
      const okRetryToken = await interactiveBucket.acquire(shouldStop)
      if (!okRetryToken) {
        if (callbacks.shouldCancel?.()) cancelled = true
        else paused = true
        break
      }
      task.telemetry.requestCount += 1
      batchResult = await client.queryBatchPayableFees(batch, { size: batchSize, current: 1 })
    }
    task.telemetry.totalQueryMs += Date.now() - t0
    if (cancelled || paused) break

    if (!batchResult.ok && batchResult.errorClass === 'manual_intervention') {
      if (batchResult.code === 'AUTH_REQUIRED') task.telemetry.authExpiredCount += 1
      for (const outcome of batchResult.outcomes) applyOutcome(outcome, retryCount)
      authPaused = true
      break
    }

    // 毒丸隔离：混合批量异常（例如批内某一件触发 400）时自动拆分为单件查询，避免连坐正常案件
    if (!batchResult.ok && batch.length > 1) {
      for (const appNo of batch) {
        if (callbacks.shouldCancel?.()) {
          cancelled = true
          break
        }
        if (callbacks.shouldPause?.()) {
          paused = true
          break
        }
        const okSingleToken = await interactiveBucket.acquire(shouldStop)
        if (!okSingleToken) {
          if (callbacks.shouldCancel?.()) cancelled = true
          else paused = true
          break
        }
        task.telemetry.requestCount += 1
        const single = await client.queryPayableFees(appNo)
        if (single.outcome === 'auth_required' || single.outcome === 'rate_limited' || single.outcome === 'permission_denied') {
          if (single.outcome === 'auth_required') task.telemetry.authExpiredCount += 1
          applyOutcome(single, retryCount)
          if (single.outcome === 'rate_limited') {
            rateLimitPaused = true
            paused = true
          } else {
            authPaused = true
          }
          break
        }
        applyOutcome(single, retryCount)
      }
      if (authPaused || rateLimitPaused || cancelled || paused) break
    } else {
      const collectedOutcomes = [...batchResult.outcomes]
      const returnedKeys = new Set(collectedOutcomes.map(o => o.applicationNumber))

      // 分页自动续拉：当原站 total 大于首屏返回条数时自动拉取后续页
      let page = 1
      const maxPages = 20
      while (
        batchResult.ok &&
        batchResult.total !== null &&
        collectedOutcomes.length < batchResult.total &&
        collectedOutcomes.length < batch.length &&
        page < maxPages
      ) {
        const okPageToken = await interactiveBucket.acquire(shouldStop)
        if (!okPageToken) {
          if (callbacks.shouldCancel?.()) cancelled = true
          else paused = true
          break
        }
        page += 1
        task.telemetry.requestCount += 1
        const nextPage = await client.queryBatchPayableFees(batch, { size: batchSize, current: page })
        if (!nextPage.ok || nextPage.outcomes.length === 0) break
        for (const item of nextPage.outcomes) {
          if (!returnedKeys.has(item.applicationNumber)) {
            returnedKeys.add(item.applicationNumber)
            collectedOutcomes.push(item)
          }
        }
      }
      if (cancelled || paused) break

      for (const outcome of collectedOutcomes) {
        applyOutcome(outcome, retryCount)
      }

      // Batch 缺失项拆分单件补查
      const toSingleRetry = batch.filter(appNo => !returnedKeys.has(appNo))
      for (const appNo of toSingleRetry) {
        if (callbacks.shouldCancel?.()) {
          cancelled = true
          break
        }
        if (callbacks.shouldPause?.()) {
          paused = true
          break
        }
        const okRetrySingleToken = await interactiveBucket.acquire(shouldStop)
        if (!okRetrySingleToken) {
          if (callbacks.shouldCancel?.()) cancelled = true
          else paused = true
          break
        }
        task.telemetry.requestCount += 1
        const single = await client.queryPayableFees(appNo)
        if (single.outcome === 'auth_required' || single.outcome === 'rate_limited' || single.outcome === 'permission_denied') {
          if (single.outcome === 'auth_required') task.telemetry.authExpiredCount += 1
          applyOutcome(single, retryCount)
          if (single.outcome === 'rate_limited') {
            rateLimitPaused = true
            paused = true
          } else {
            authPaused = true
          }
          break
        }
        applyOutcome(single, retryCount)
      }
      if (authPaused || rateLimitPaused || cancelled || paused) break
    }

    task.completedAppNos = [...completedSet]
    task.pendingAppNos = remainingPending()
    task.updatedAt = new Date().toISOString()

    const elapsed = Date.now() - startedAt
    const remaining = task.pendingAppNos.length
    const etaMs = processedInRun >= 2 ? Math.round((elapsed / processedInRun) * remaining) : null
    callbacks.onProgress?.(task, etaMs)
    await callbacks.onCheckpoint?.(task)
  }
  }

  task.completedAppNos = [...completedSet]
  task.pendingAppNos = remainingPending()
  task.updatedAt = new Date().toISOString()

  if (authPaused) task.status = 'AUTH_REQUIRED'
  else if (cancelled) task.status = 'CANCELLED'
  else if (paused || rateLimitPaused) task.status = 'PAUSED'
  else {
    const values = Object.values(task.resultsByAppNo)
    const hasFail = values.some(r => r.executionStatus === 'FAILED' || r.executionStatus === 'UNKNOWN')
    task.status = hasFail ? 'PARTIAL' : 'SUCCEEDED'
  }

  await callbacks.onCheckpoint?.(task)
  return task
}

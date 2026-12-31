import { AdaptiveTokenBucket, interruptibleSleep, type TokenBucketConfig } from '../cnipa/rate-limiter'
import type { CnipaApplicationFeeOutcome, CnipaPlatformCapabilities } from '../cnipa/types'
import { mapOfficialCaseStatusToLegalStatus, type EasyNearestAnnualFee } from './easy-source'
import {
  ANNUITY_PARSER_VERSION,
  classifyFeeType,
  extractPatentYear,
  type PatentFeeRecord,
} from './fee-model'
import { sumMoney } from './money'
import { reconcileCaseDualSource } from './reconciliation'
import { evaluateSingleCaseRisks } from './risk-rules'
import type { AnnuityCaseResult, AnnuityVerificationTask } from './store'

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
  const cpqueryBucket = new AdaptiveTokenBucket({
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

  const applyOutcome = (outcome: CnipaApplicationFeeOutcome, retryCount: number) => {
    const appNo = outcome.applicationNumber
    const identity = identityByAppNo.get(appNo)
    if (!identity) return

    const querySucceeded =
      outcome.outcome === 'has_payable' ||
      outcome.outcome === 'all_paid' ||
      outcome.outcome === 'no_payable_record'
    const cnipaFees = querySucceeded ? mapCnipaOutcomeToFees(outcome, task.policy.annualFeeOnly) : []
    const unpaidFees = cnipaFees.filter(f => f.paymentStatus === 'UNPAID' || f.paymentStatus === 'PARTIALLY_PAID')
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
          cnipaQuerySucceeded: querySucceeded,
          cnipaObservedAt: outcome.observedAt,
          cnipaLegalStatus,
          cnipaFees,
          easyFees,
          easyQueryComplete: callbacks.easyQueryComplete ?? false,
          detectedAt: outcome.observedAt,
        })
      : []

    const hasReconciliationConflict = reconciliationDiffs.some(d => d.finding.severity === 'P0' || d.finding.severity === 'P1')
    const riskStatus =
      !querySucceeded
        ? 'UNKNOWN'
        : hasReconciliationConflict && (riskEval.riskStatus === 'NORMAL' || riskEval.riskStatus === 'UPCOMING')
          ? 'RECONCILIATION_CONFLICT'
          : riskEval.riskStatus

    const firstMatch = easyMatches[0]
    const enrichedIdentity =
      firstMatch && (
        (!identity.caseVolume && firstMatch.caseVolume) ||
        (!identity.clientName && firstMatch.customerName)
      )
        ? {
            ...identity,
            caseVolume: identity.caseVolume || firstMatch.caseVolume || undefined,
            clientName: identity.clientName || firstMatch.customerName || undefined,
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
      easyFees,
      easyNearestAnnualFee: callbacks.easyNearestByAppNo?.[appNo] ?? null,
      nearestDueDate: riskEval.nearestDueDate,
      daysToDue: riskEval.daysToDue,
      payableTotal: sumMoney(unpaidFees.map(f => f.payableAmount)),
      findings: [...extraFindings, ...reconciliationDiffs.map(d => d.finding)],
      reconciliationDiffs,
      errorCode: querySucceeded ? undefined : outcome.outcome,
      errorMessage: querySucceeded ? undefined : outcome.message,
      retryCount,
      observedAt: outcome.observedAt,
      evidenceRefs: [outcome.evidenceRef],
    }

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

      // 智能令牌桶退避重试（遇到 429 / 空体 400 不立刻傻停，自动指数退避并乘性降速）
      let rlAttempt = 0
      while (outcome.outcome === 'rate_limited' && rlAttempt < maxRateLimitAttempts) {
        rlAttempt += 1
        retryCount += 1
        task.telemetry.retryCount += 1
        const info = cpqueryBucket.onRateLimit(outcome.retryAfterMs)
        callbacks.onRateLimitWait?.({
          appNo,
          waitMs: info.waitMs,
          attempt: rlAttempt,
          maxAttempts: maxRateLimitAttempts,
          currentIntervalMs: info.currentIntervalMs,
        })
        const okWait = await interruptibleSleep(info.waitMs, sleep, shouldStop, Boolean(callbacks.sleep))
        if (!okWait) {
          if (callbacks.shouldCancel?.()) cancelled = true
          else paused = true
          break
        }
        task.telemetry.requestCount += 1
        outcome = await client.queryCpqueryFees(appNo)
      }
      if (cancelled || paused) break

      while (outcome.outcome === 'error' && outcome.errorClass === 'retryable' && retryCount < maxRetries) {
        retryCount += 1
        task.telemetry.retryCount += 1
        const okWait = await interruptibleSleep(600 * retryCount, sleep, shouldStop, Boolean(callbacks.sleep))
        if (!okWait) {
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
      if (fyxxOk) {
        cpqueryBucket.onSuccess()
        // 独立受令牌桶限速拉取 sqxx 著录项目（软降级：限流或失败不影响 fyxx 主结果）
        if (typeof client.queryCpqueryBasicInfo === 'function' && !outcome.basicInfo) {
          const gotBasicToken = await cpqueryBucket.acquire(shouldStop)
          if (gotBasicToken) {
            task.telemetry.requestCount += 1
            let basicRes = await client.queryCpqueryBasicInfo(appNo)
            let basicRl = 0
            while (basicRes.rateLimited && basicRl < 2) {
              basicRl += 1
              const info = cpqueryBucket.onRateLimit(basicRes.retryAfterMs)
              callbacks.onRateLimitWait?.({
                appNo,
                waitMs: info.waitMs,
                attempt: basicRl,
                maxAttempts: 2,
                currentIntervalMs: info.currentIntervalMs,
              })
              const okWait = await interruptibleSleep(info.waitMs, sleep, shouldStop, Boolean(callbacks.sleep))
              if (!okWait) break
              task.telemetry.requestCount += 1
              basicRes = await client.queryCpqueryBasicInfo(appNo)
            }
            if (basicRes.ok && basicRes.basicInfo) {
              cpqueryBucket.onSuccess()
              outcome = { ...outcome, basicInfo: basicRes.basicInfo }
            }
          }
        }
      }
      task.telemetry.totalQueryMs += Date.now() - t0

      if (outcome.outcome === 'auth_required') {
        task.telemetry.authExpiredCount += 1
        applyOutcome(outcome, retryCount)
        authPaused = true
        break
      }

      if (outcome.outcome === 'rate_limited') {
        applyOutcome(outcome, retryCount)
        rateLimitPaused = true
        paused = true
        break
      }

      applyOutcome(outcome, retryCount)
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
    task.telemetry.requestCount += 1
    let batchResult = await client.queryBatchPayableFees(batch, { size: batchSize, current: 1 })
    let retryCount = 0

    while (!batchResult.ok && batchResult.errorClass === 'retryable' && retryCount < maxRetries) {
      retryCount += 1
      task.telemetry.retryCount += 1
      await sleep(400 * retryCount)
      batchResult = await client.queryBatchPayableFees(batch, { size: batchSize, current: 1 })
    }
    task.telemetry.totalQueryMs += Date.now() - t0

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
        task.telemetry.requestCount += 1
        const single = await client.queryPayableFees(appNo)
        if (single.outcome === 'auth_required' || single.outcome === 'rate_limited' || single.outcome === 'permission_denied') {
          if (single.outcome === 'auth_required') task.telemetry.authExpiredCount += 1
          applyOutcome(single, retryCount)
          authPaused = true
          break
        }
        applyOutcome(single, retryCount)
      }
      if (authPaused || cancelled || paused) break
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
        task.telemetry.requestCount += 1
        const single = await client.queryPayableFees(appNo)
        applyOutcome(single, retryCount)
      }
      if (cancelled || paused) break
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

import type { EasyCaseAnnuitySnapshot, EasyCaseSubqueryCoverage } from '../api/client'
import type { FeeSearchRow } from '../api/fee-search-types'
import {
  extractEasyNearestAnnualFee,
  mapEasyCaseOfficialFeeRowToPatentFeeRecord,
  mapEasyFeeRowToPatentFeeRecord,
  type EasyAnnuityFeeSnapshot,
  type EasyNearestAnnualFee,
  type EasySystemMode,
} from './easy-source'
import {
  isCoverageComplete,
  type PatentFeeRecord,
  type SourceCoverageRecord,
  type SourceCoverageStatus,
} from './fee-model'
import { normalizeApplicationNumber } from './identity'

export interface EasyFeeSearchPageResult {
  ok: boolean
  rows?: FeeSearchRow[]
  total?: number
  errorCode?: string
  errorMessage?: string
}

export interface EasyPatentSearchRowLike {
  caseId: string
  caseVolume?: string
  appNo?: string
  raw?: { customer_name?: string }
}

export interface EasyPatentSearchPageResult {
  ok: boolean
  rows?: EasyPatentSearchRowLike[]
  total?: number
  errorCode?: string
  errorMessage?: string
}

export interface EasyCaseAnnuityResultLike {
  ok: boolean
  data?: EasyCaseAnnuitySnapshot
  errorCode?: string
  errorMessage?: string
}

export interface EasyFetcherAdapters {
  searchFees(
    system: EasySystemMode,
    params: { pageIndex: number; pageSize: number; appNos: string[] },
  ): Promise<EasyFeeSearchPageResult>
  searchPatents(
    system: EasySystemMode,
    params: { pageIndex: number; pageSize: number; appNos: string[] },
  ): Promise<EasyPatentSearchPageResult>
  readEasyCaseAnnuity(system: EasySystemMode, caseId: string): Promise<EasyCaseAnnuityResultLike>
}

export interface FetchEasyAnnuityOptions {
  appNos: readonly string[]
  systems: readonly EasySystemMode[]
  ownerScope: string
  adapters: EasyFetcherAdapters
  observedAt?: string
  maxFeeSearchPages?: number
  maxIcSearchPages?: number
  caseConcurrency?: number
  shouldStop?: () => boolean
}

function expandAppNoVariants(appNos: readonly string[]): string[] {
  const out = new Set<string>()
  for (const raw of appNos) {
    const clean = raw.trim().toUpperCase()
    if (!clean) continue
    out.add(clean)
    const noDot = clean.replace(/\./g, '')
    out.add(noDot)
    if (/^\d{12}[0-9X]$/.test(noDot)) {
      out.add(`${noDot.slice(0, 12)}.${noDot[12]}`)
    }
  }
  return [...out]
}

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

function pushCoverage(
  map: Record<string, SourceCoverageRecord[]>,
  appNo: string,
  record: SourceCoverageRecord,
): void {
  const list = map[appNo] ?? []
  list.push(record)
  map[appNo] = list
}

function mapSubqueryCoverage(
  system: EasySystemMode,
  subquery: 'easy_case_proc' | 'easy_case_official_fee',
  caseId: string,
  cov: EasyCaseSubqueryCoverage | undefined,
  observedAt: string,
): SourceCoverageRecord {
  if (!cov) {
    return {
      source: 'EASY',
      system,
      subquery,
      caseId,
      status: 'UNKNOWN',
      requestedPages: 1,
      retrievedPages: 1,
      reportedTotal: null,
      uniqueRows: 0,
      invalidRows: 0,
      deduplicatedRows: 0,
      completionReason: 'MISSING_COVERAGE_PROOF',
      observedAt,
      evidenceRefs: [`easy-case-${system}-${caseId}-${subquery}`],
    }
  }
  return {
    source: 'EASY',
    system,
    subquery,
    caseId,
    status: cov.status,
    requestedPages: cov.requestedPages,
    retrievedPages: cov.retrievedPages,
    reportedTotal: cov.reportedTotal,
    uniqueRows: cov.uniqueRows,
    invalidRows: cov.invalidRows,
    deduplicatedRows: cov.deduplicatedRows,
    completionReason: cov.completionReason,
    ...(cov.errorCode ? { errorCode: cov.errorCode } : {}),
    ...(cov.errorMessage ? { errorMessage: cov.errorMessage } : {}),
    observedAt,
    evidenceRefs: [`easy-case-${system}-${caseId}-${subquery}`],
  }
}

/**
 * 依赖注入式 EASY 双源抓取器（S01 / S02 / S03）：
 * - 按 appNo × system × subquery 独立记录 SourceCoverageRecord
 * - FeeSearch / ICSearchList 全分页拉取，达 maxPages 或遇循环/总数漂移立即标 PARTIAL
 * - 严格过滤非目标申请号，保留全部 (system, caseId) 案卷候选（不覆盖第二案卷）
 * - 使用复合键（ownerScope|system|caseId|recordType|sourceRecordId）去重，防跨系统同 feeId 碰撞
 * - 命中 R009（>1 个案卷）时禁止自动合并费用或自动选择第一个案卷的最近一期年费
 * - 全程确定性排序，不受并发返回顺序影响
 */
export async function fetchEasyAnnuitySnapshot(
  options: FetchEasyAnnuityOptions,
): Promise<EasyAnnuityFeeSnapshot> {
  const observedAt = options.observedAt ?? new Date().toISOString()
  const systems: EasySystemMode[] = options.systems.length > 0 ? [...new Set(options.systems)].sort() : ['large', 'sme']
  const maxFeeSearchPages = options.maxFeeSearchPages ?? 10
  const maxIcSearchPages = options.maxIcSearchPages ?? 10
  const caseConcurrency = Math.max(1, options.caseConcurrency ?? 3)
  const targetAppNos = [...new Set(options.appNos.map(n => normalizeApplicationNumber(n).normalized ?? n.trim()).filter(Boolean))].sort()
  const targetSet = new Set(targetAppNos)

  const feesByCompositeKey = new Map<string, PatentFeeRecord>()
  const seenOfficialFeeIds = new Set<string>()
  const matchesByAppNo = new Map<
    string,
    Map<string, { easyCaseId: string; caseVolume: string; customerName?: string; system: EasySystemMode; observedAt?: string }>
  >()
  const sourceCoveragesByAppNo: Record<string, SourceCoverageRecord[]> = {}
  const easyNearestByAppNo: Record<string, EasyNearestAnnualFee> = {}
  const errors: string[] = []
  let queriedRows = 0
  let globalComplete = true
  let stoppedEarly = false

  const markStopped = () => {
    if (!stoppedEarly) {
      stoppedEarly = true
      globalComplete = false
      errors.push('已取消或暂停 EASY 预抓取')
    }
  }

  const recordMatch = (
    appNo: string,
    sys: EasySystemMode,
    caseId: string,
    caseVolume: string,
    customerName: string,
  ) => {
    const cleanId = caseId.trim()
    if (!cleanId) return
    const map =
      matchesByAppNo.get(appNo) ??
      new Map<
        string,
        { easyCaseId: string; caseVolume: string; customerName?: string; system: EasySystemMode; observedAt?: string }
      >()
    const key = `${sys}:${cleanId.toLowerCase()}`
    const prev = map.get(key)
    if (prev) {
      if (!prev.caseVolume && caseVolume) prev.caseVolume = caseVolume
      if (!prev.customerName && customerName) prev.customerName = customerName
    } else {
      map.set(key, {
        easyCaseId: cleanId,
        caseVolume: caseVolume || '',
        ...(customerName ? { customerName } : {}),
        system: sys,
        observedAt,
      })
    }
    matchesByAppNo.set(appNo, map)
  }

  // 1) FeeSearch 多页抓取
  for (const sys of systems) {
    for (const chunkAppNos of chunkArray(targetAppNos, 10)) {
      const variants = expandAppNoVariants(chunkAppNos)
      const pageSize = 100
      const seenPageSigs = new Set<string>()
      const chunkSeenFeeIds = new Set<string>()
      const uniqueRowsByAppNo = new Map<string, number>()
      let reportedTotal: number | null = null
      let requestedPages = 0
      let retrievedPages = 0
      let deduplicatedRows = 0
      let status: SourceCoverageStatus = 'COMPLETE'
      let completionReason = 'COMPLETE'
      let errorCode: string | undefined
      let errorMessage: string | undefined

      for (let pageIndex = 1; pageIndex <= maxFeeSearchPages; pageIndex += 1) {
        if (options.shouldStop?.()) {
          markStopped()
          status = 'PARTIAL'
          completionReason = 'CANCELLED_OR_PAUSED'
          break
        }
        requestedPages += 1
        const res = await options.adapters.searchFees(sys, { pageIndex, pageSize, appNos: variants })
        if (!res.ok || !Array.isArray(res.rows)) {
          status = res.errorCode === 'SESSION_EXPIRED' ? 'AUTH_REQUIRED' : pageIndex === 1 ? 'ERROR' : 'PARTIAL'
          completionReason = pageIndex === 1 ? 'FIRST_PAGE_FAILED' : 'NEXT_PAGE_FAILED'
          errorCode = res.errorCode
          errorMessage = res.errorMessage ?? 'EASY 费用列表查询失败'
          errors.push(`${sys === 'large' ? '大客户' : '中小客户'}费用拉取失败：${errorMessage}`)
          globalComplete = false
          break
        }

        retrievedPages += 1
        const pageTotal = typeof res.total === 'number' && Number.isSafeInteger(res.total) && res.total >= 0 ? res.total : null
        if (pageTotal !== null) {
          if (reportedTotal === null) reportedTotal = pageTotal
          else if (reportedTotal !== pageTotal) {
            status = 'PARTIAL'
            completionReason = 'TOTAL_CHANGED'
          }
        }

        const pageSig = `${res.rows.length}:${res.rows.map(r => r.feeId).join(',')}`
        if (res.rows.length > 0 && seenPageSigs.has(pageSig)) {
          status = 'PARTIAL'
          completionReason = 'LOOP_DETECTED'
          globalComplete = false
          break
        }
        seenPageSigs.add(pageSig)

        for (const row of res.rows) {
          queriedRows += 1
          const mapped = mapEasyFeeRowToPatentFeeRecord(row, observedAt, sys, options.ownerScope)
          if (!mapped) continue
          // 过滤无关申请号
          if (!targetSet.has(mapped.applicationNumber)) continue
          const dedupeKey = mapped.canonicalKey ?? `${options.ownerScope}|${sys}|${row.caseId}|fee_search|${row.feeId}`
          if (chunkSeenFeeIds.has(dedupeKey)) {
            deduplicatedRows += 1
            continue
          }
          chunkSeenFeeIds.add(dedupeKey)
          feesByCompositeKey.set(dedupeKey, mapped)
          if (row.feeId && row.caseId) {
            seenOfficialFeeIds.add(`${mapped.applicationNumber}|${sys}|${row.caseId.toLowerCase()}|${row.feeId}`)
          }
          uniqueRowsByAppNo.set(mapped.applicationNumber, (uniqueRowsByAppNo.get(mapped.applicationNumber) ?? 0) + 1)
          recordMatch(mapped.applicationNumber, sys, row.caseId || `${sys}:${row.caseVolume}`, row.caseVolume || '', row.customerName?.trim() || '')
        }

        if (res.rows.length === 0) {
          if (reportedTotal !== null && chunkSeenFeeIds.size < reportedTotal) {
            status = 'PARTIAL'
            completionReason = 'SHORT_PAGE_BEFORE_TOTAL'
            globalComplete = false
          }
          break
        }
        if (reportedTotal !== null && pageIndex * pageSize >= reportedTotal) break
        if (reportedTotal === null && res.rows.length < pageSize) break
        if (pageIndex === maxFeeSearchPages) {
          status = 'PARTIAL'
          completionReason = 'MAX_PAGES_REACHED'
          globalComplete = false
          errors.push(`${sys === 'large' ? '大客户' : '中小客户'}费用分页达到上限(${maxFeeSearchPages}页)，结果未完整覆盖`)
        }
      }

      for (const appNo of chunkAppNos) {
        const uCount = uniqueRowsByAppNo.get(appNo) ?? 0
        const appStatus: SourceCoverageStatus =
          status === 'COMPLETE' && uCount === 0 ? 'EXPLICIT_EMPTY' : status
        pushCoverage(sourceCoveragesByAppNo, appNo, {
          source: 'EASY',
          system: sys,
          subquery: 'easy_fee_search',
          status: appStatus,
          requestedPages,
          retrievedPages,
          reportedTotal,
          uniqueRows: uCount,
          invalidRows: 0,
          deduplicatedRows,
          completionReason: appStatus === 'EXPLICIT_EMPTY' ? 'EXPLICIT_EMPTY' : completionReason,
          ...(errorCode ? { errorCode } : {}),
          ...(errorMessage ? { errorMessage } : {}),
          observedAt,
          evidenceRefs: [`easy-fee-search-${sys}`],
        })
      }
    }
  }

  // 2) ICSearchList 全量多页补查（用于发现多案卷一对多冲突与补全 case_id / 我方文号 / 客户名）
  for (const sys of systems) {
    for (const chunkAppNos of chunkArray(targetAppNos, 8)) {
      const variants = expandAppNoVariants(chunkAppNos)
      const pageSize = 100
      const seenPageSigs = new Set<string>()
      const seenCaseIds = new Set<string>()
      const uniqueByAppNo = new Map<string, number>()
      let reportedTotal: number | null = null
      let requestedPages = 0
      let retrievedPages = 0
      let deduplicatedRows = 0
      let status: SourceCoverageStatus = 'COMPLETE'
      let completionReason = 'COMPLETE'
      let errorCode: string | undefined
      let errorMessage: string | undefined

      for (let pageIndex = 1; pageIndex <= maxIcSearchPages; pageIndex += 1) {
        if (options.shouldStop?.()) {
          markStopped()
          status = 'PARTIAL'
          completionReason = 'CANCELLED_OR_PAUSED'
          break
        }
        requestedPages += 1
        const res = await options.adapters.searchPatents(sys, { pageIndex, pageSize, appNos: variants })
        if (!res.ok || !Array.isArray(res.rows)) {
          status = res.errorCode === 'SESSION_EXPIRED' ? 'AUTH_REQUIRED' : pageIndex === 1 ? 'ERROR' : 'PARTIAL'
          completionReason = pageIndex === 1 ? 'FIRST_PAGE_FAILED' : 'NEXT_PAGE_FAILED'
          errorCode = res.errorCode
          errorMessage = res.errorMessage ?? 'EASY 案件列表查询失败'
          errors.push(`${sys === 'large' ? '大客户' : '中小客户'}案件检索失败：${errorMessage}`)
          globalComplete = false
          break
        }

        retrievedPages += 1
        const pageTotal = typeof res.total === 'number' && Number.isSafeInteger(res.total) && res.total >= 0 ? res.total : null
        if (pageTotal !== null) {
          if (reportedTotal === null) reportedTotal = pageTotal
          else if (reportedTotal !== pageTotal) {
            status = 'PARTIAL'
            completionReason = 'TOTAL_CHANGED'
          }
        }

        const pageSig = `${res.rows.length}:${res.rows.map(r => r.caseId).join(',')}`
        if (res.rows.length > 0 && seenPageSigs.has(pageSig)) {
          status = 'PARTIAL'
          completionReason = 'LOOP_DETECTED'
          globalComplete = false
          break
        }
        seenPageSigs.add(pageSig)

        for (const row of res.rows) {
          const norm = normalizeApplicationNumber(row.appNo || '').normalized
          if (!norm || !targetSet.has(norm) || !row.caseId) continue
          const dedupeKey = `${sys}:${row.caseId.toLowerCase()}`
          if (seenCaseIds.has(dedupeKey)) {
            deduplicatedRows += 1
            continue
          }
          seenCaseIds.add(dedupeKey)
          uniqueByAppNo.set(norm, (uniqueByAppNo.get(norm) ?? 0) + 1)
          recordMatch(norm, sys, row.caseId, row.caseVolume?.trim() || '', row.raw?.customer_name?.trim() || '')
        }

        if (res.rows.length === 0) {
          if (reportedTotal !== null && seenCaseIds.size < reportedTotal) {
            status = 'PARTIAL'
            completionReason = 'SHORT_PAGE_BEFORE_TOTAL'
            globalComplete = false
          }
          break
        }
        if (reportedTotal !== null && pageIndex * pageSize >= reportedTotal) break
        if (reportedTotal === null && res.rows.length < pageSize) break
        if (pageIndex === maxIcSearchPages) {
          status = 'PARTIAL'
          completionReason = 'MAX_PAGES_REACHED'
          globalComplete = false
          errors.push(`${sys === 'large' ? '大客户' : '中小客户'}案件列表分页达到上限(${maxIcSearchPages}页)`)
        }
      }

      for (const appNo of chunkAppNos) {
        const uCount = uniqueByAppNo.get(appNo) ?? 0
        const appStatus: SourceCoverageStatus =
          status === 'COMPLETE' && uCount === 0 ? 'EXPLICIT_EMPTY' : status
        pushCoverage(sourceCoveragesByAppNo, appNo, {
          source: 'EASY',
          system: sys,
          subquery: 'easy_ic_search',
          status: appStatus,
          requestedPages,
          retrievedPages,
          reportedTotal,
          uniqueRows: uCount,
          invalidRows: 0,
          deduplicatedRows,
          completionReason: appStatus === 'EXPLICIT_EMPTY' ? 'EXPLICIT_EMPTY' : completionReason,
          ...(errorCode ? { errorCode } : {}),
          ...(errorMessage ? { errorMessage } : {}),
          observedAt,
          evidenceRefs: [`easy-ic-search-${sys}`],
        })
      }
    }
  }

  // 3) 整理候选案卷（确定性排序），仅对无多案卷歧义的案件拉取 GetProcList + GetFeeListByCase
  const easyMatchesByAppNo: EasyAnnuityFeeSnapshot['easyMatchesByAppNo'] = {}
  const caseTasks: Array<{ sys: EasySystemMode; caseId: string; appNo: string }> = []
  const uuidRe = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

  for (const appNo of targetAppNos) {
    const map = matchesByAppNo.get(appNo)
    const sortedMatches = map
      ? [...map.values()].sort((a, b) =>
          `${a.system}:${a.easyCaseId}:${a.caseVolume}`.localeCompare(`${b.system}:${b.easyCaseId}:${b.caseVolume}`),
        )
      : []
    if (sortedMatches.length > 0) easyMatchesByAppNo[appNo] = sortedMatches

    // R009：一对多冲突时不自动合并多案卷详情，留给人工确认
    if (sortedMatches.length === 1) {
      const m = sortedMatches[0]
      if (uuidRe.test(m.easyCaseId)) {
        caseTasks.push({ sys: m.system, caseId: m.easyCaseId, appNo })
      }
    }
  }

  let cursor = 0
  const workers = Array.from({ length: Math.min(caseConcurrency, caseTasks.length) }, async () => {
    while (cursor < caseTasks.length) {
      if (options.shouldStop?.()) {
        markStopped()
        break
      }
      const target = caseTasks[cursor++]
      if (!target) break
      const res = await options.adapters.readEasyCaseAnnuity(target.sys, target.caseId)
      if (!res.ok || !res.data) {
        globalComplete = false
        const status: SourceCoverageStatus = res.errorCode === 'SESSION_EXPIRED' ? 'AUTH_REQUIRED' : 'ERROR'
        const msg = res.errorMessage ?? '案件处理事项与官费详情查询失败'
        errors.push(`${target.appNo} 案件详情拉取失败：${msg}`)
        for (const sub of ['easy_case_proc', 'easy_case_official_fee'] as const) {
          pushCoverage(sourceCoveragesByAppNo, target.appNo, {
            source: 'EASY',
            system: target.sys,
            subquery: sub,
            caseId: target.caseId,
            status,
            requestedPages: 1,
            retrievedPages: 0,
            reportedTotal: null,
            uniqueRows: 0,
            invalidRows: 0,
            deduplicatedRows: 0,
            completionReason: 'DETAIL_FETCH_FAILED',
            ...(res.errorCode ? { errorCode: res.errorCode } : {}),
            errorMessage: msg,
            observedAt,
            evidenceRefs: [`easy-case-${target.sys}-${target.caseId}`],
          })
        }
        continue
      }

      const { procs, officialFees, procCoverage, feeCoverage } = res.data
      const procCovRec = mapSubqueryCoverage(target.sys, 'easy_case_proc', target.caseId, procCoverage, observedAt)
      const feeCovRec = mapSubqueryCoverage(target.sys, 'easy_case_official_fee', target.caseId, feeCoverage, observedAt)
      pushCoverage(sourceCoveragesByAppNo, target.appNo, procCovRec)
      pushCoverage(sourceCoveragesByAppNo, target.appNo, feeCovRec)
      if (!isCoverageComplete(procCovRec.status) || !isCoverageComplete(feeCovRec.status)) {
        globalComplete = false
      }

      const nearest = extractEasyNearestAnnualFee(procs, officialFees)
      if (nearest) {
        easyNearestByAppNo[target.appNo] = nearest
      }

      for (const row of officialFees) {
        const mapped = mapEasyCaseOfficialFeeRowToPatentFeeRecord(
          target.appNo,
          row,
          observedAt,
          target.sys,
          undefined,
          { ownerScope: options.ownerScope, caseId: target.caseId },
        )
        if (!mapped) continue
        // 用 O(1) 复合键去重：按 appNo + system + caseId + feeId（不同系统同 feeId 互不覆盖）
        const officialFeeKey = row.feeId
          ? `${target.appNo}|${target.sys}|${target.caseId.toLowerCase()}|${row.feeId}`
          : null
        if (officialFeeKey && seenOfficialFeeIds.has(officialFeeKey)) continue
        if (officialFeeKey) seenOfficialFeeIds.add(officialFeeKey)
        const key = mapped.canonicalKey ?? `${options.ownerScope}|${target.sys}|${target.caseId}|official_fee|${row.feeId}`
        feesByCompositeKey.set(key, mapped)
      }
    }
  })
  await Promise.all(workers)

  // 4) 确定性排序输出
  const easyFeesByAppNo: Record<string, PatentFeeRecord[]> = {}
  for (const fee of feesByCompositeKey.values()) {
    const arr = easyFeesByAppNo[fee.applicationNumber] ?? []
    arr.push(fee)
    easyFeesByAppNo[fee.applicationNumber] = arr
  }
  for (const appNo of Object.keys(easyFeesByAppNo)) {
    easyFeesByAppNo[appNo].sort((a, b) =>
      `${a.system ?? ''}|${a.easyCaseId ?? ''}|${a.patentYear ?? 999}|${a.normalDueDate ?? ''}|${a.recordId}`.localeCompare(
        `${b.system ?? ''}|${b.easyCaseId ?? ''}|${b.patentYear ?? 999}|${b.normalDueDate ?? ''}|${b.recordId}`,
      ),
    )
  }
  for (const appNo of Object.keys(sourceCoveragesByAppNo)) {
    sourceCoveragesByAppNo[appNo].sort((a, b) =>
      `${a.system ?? ''}|${a.subquery}|${a.caseId ?? ''}`.localeCompare(`${b.system ?? ''}|${b.subquery}|${b.caseId ?? ''}`),
    )
  }

  return {
    easyFeesByAppNo,
    easyMatchesByAppNo,
    easyNearestByAppNo,
    sourceCoveragesByAppNo,
    easyQueryComplete: globalComplete && errors.length === 0,
    queriedRows,
    errors,
  }
}

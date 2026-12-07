import { isPctDeletionReadbackProgress, isPctReplayQueueWait, isPctReplayRetryLimit, PCT_DELETION_PROGRESS_CHANNEL, PCT_NOTICE_SME_LIST_TIMEOUT_MS, PCT_REPLAY_QUEUE_CHECK_INTERVAL_MS, PCT_REPLAY_QUEUE_WAIT_DEFAULT, PCT_REPLAY_RETRY_LIMIT, type PctNoticeRunOwner, type PctNoticeWriteTag, type PctReplayHold } from '../shared/pct-notice-run'
import { isRecord } from '../shared/guards'
import { newUuid } from '../utils/uuid'
import type { ApiErrorCode } from '../api/types'
import { createDefaultNoticeImportQuery } from '../api/notice-params'
import type {
  NoticeActionRequest,
  NoticeActionResult,
  NoticeDownloadQuery,
  NoticeImportQuery,
  NoticeInitData,
  NoticeOptionItem,
  NoticeReplayQuery,
  NoticeRow,
  NoticeSearchRequest,
  NoticeSearchResult
} from '../api/notice-types'
import { MessageType, type MessageBridge } from '../shared/message'
import { failedReplayIds, replayRowsComplete } from '../shared/notice-status'
import { searchNotices, searchPatents } from '../query/query-requests'
import { isQueryGuid } from '../query/query-validator'
import type { CustomerMode } from '../settings/customer-mode'
import { modeLabel } from '../settings/customer-mode'
import {
  decodeBase64ToArrayBuffer,
  extractReplayCheckRecords,
  isReplayRowUnimported,
  mergeUnimportedUnion,
  parseNoticeExportTable,
  type MergedReplayCheckRecord,
  type ReplayCheckRecord
} from './pct-notice-excel'
import { annotatePctUnion, eligiblePctImportRows, replayHoldIdentity, type PctImportClaim, type PctImportEntry } from './pct-notice-import-plan'

export interface UnifiedCpcAccount {
  key: string
  label: string
  largeId?: string
  smeId?: string
}

export interface PctNoticeWorkflowParams {
  selectedAccountKeys: string[]
  replayQuery: Omit<NoticeReplayQuery, 'account' | 'pageIndex' | 'pageSize'>
  downloadQuery: Omit<NoticeDownloadQuery, 'account' | 'pageIndex' | 'pageSize'>
  importQuery: Omit<NoticeImportQuery, 'pageIndex' | 'pageSize'>
}

export type PctNoticeStepStatus = 'idle' | 'running' | 'done' | 'error' | 'skipped' | 'paused'

export interface Step1SystemSummary {
  exportedRows: number
  unimportedRows: number
  accountResults: Array<{ label: string; exported: number; unimported: number; note?: string }>
}

export interface Step1UnionResult {
  large: Step1SystemSummary
  sme: Step1SystemSummary
  mergedRows: MergedReplayCheckRecord[]
}

export interface Step1SystemExport {
  summary: Step1SystemSummary
  records: ReplayCheckRecord[]
  auditRecords?: ReplayCheckRecord[]
}

export interface SystemPipelineProgress {
  mode: CustomerMode
  step4Status: PctNoticeStepStatus
  step4Detail: string
  deletedPctCount: number
  deferredDeleteCount?: number
  step5Status: PctNoticeStepStatus
  step5Detail: string
  analyzedReplayCount: number
  step6Status: PctNoticeStepStatus
  step6Detail: string
  importRound1Count: number
  importRound2Count: number
  nonSystemFilteredCount: number
  logs: string[]
}

const SEARCH_PAGE_SIZE = 200
const ACTION_BATCH_SIZE = 50

class ReplayAnalysisPaused extends Error {}
export class PctSessionProbeUnavailable extends Error {}

class ReplayAnalysisFailed extends Error {}

class NoticeActionError extends Error {
  constructor(message: string, readonly code: ApiErrorCode) { super(message) }
}

function isPendingWrite(error: unknown): boolean {
  return error instanceof NoticeActionError && error.code === 'FLOW_STATUS_UNVERIFIED' ||
    error instanceof Error && (error.message.startsWith('上次工作流写入结果未确认') ||
      error.message === '扩展后台没有在时限内返回。')
}

function isTransientRead(code: ApiErrorCode, status?: number): boolean {
  return code === 'NETWORK_ERROR' || code === 'REQUEST_TIMEOUT' ||
    code === 'HTTP_ERROR' && (status === undefined || status === 429 || status >= 500)
}

function isPeerBusyTimeout(error: unknown): boolean {
  return error instanceof Error && error.message.includes('会话核验超时')
}

/** 原站行字段可能是字符串或数字，统一转成纯标量文本；对象等其它类型按空串处理。 */
function fieldText(value: unknown): string {
  return typeof value === 'string'
    ? value
    : typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint'
      ? String(value)
      : ''
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new Error('任务已被用户中止。')
  }
}

export async function waitForRetry(ms: number, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal)
  await new Promise<void>(resolve => {
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
  })
  throwIfAborted(signal)
}

export function createInitialSystemPipelineProgress(mode: CustomerMode): SystemPipelineProgress {
  return {
    mode,
    step4Status: 'idle',
    step4Detail: '等待执行',
    deletedPctCount: 0,
    step5Status: 'idle',
    step5Detail: '等待执行',
    analyzedReplayCount: 0,
    step6Status: 'idle',
    step6Detail: '等待执行',
    importRound1Count: 0,
    importRound2Count: 0,
    nonSystemFilteredCount: 0,
    logs: []
  }
}

/** 将大客户与中小客户的 CPC 收文账号按名称合并为统一勾选项。 */
export function mergeCpcAccounts(
  largeAccounts: readonly NoticeOptionItem[],
  smeAccounts: readonly NoticeOptionItem[]
): UnifiedCpcAccount[] {
  const map = new Map<string, UnifiedCpcAccount>()
  for (const item of largeAccounts) {
    const label = item.label.trim()
    if (!label || !item.value.trim()) continue
    const existing = map.get(label)
    if (existing) {
      if (!existing.largeId) existing.largeId = item.value.trim()
    } else {
      map.set(label, { key: label, label, largeId: item.value.trim() })
    }
  }
  for (const item of smeAccounts) {
    const label = item.label.trim()
    if (!label || !item.value.trim()) continue
    const existing = map.get(label)
    if (existing) {
      if (!existing.smeId) existing.smeId = item.value.trim()
    } else {
      map.set(label, { key: label, label, smeId: item.value.trim() })
    }
  }
  return [...map.values()]
}

export function isPctDownloadRow(row: NoticeRow): boolean {
  const raw = row.ShenQingH ?? row.cnApplicationnumber ?? row.app_no ?? row.appno ?? ''
  const appNo = typeof raw === 'string' || typeof raw === 'number' ? String(raw).trim().toUpperCase() : ''
  return appNo.startsWith('PCT/')
}

function mapOptionGuidByLabel(
  value: string,
  sourceOptions: readonly { value: string; label: string }[] | undefined,
  targetOptions: readonly { value: string; label: string }[] | undefined
): string {
  const trimmed = value.trim()
  if (!trimmed || !sourceOptions?.length || !targetOptions?.length) return value
  const src = sourceOptions.find(opt => opt.value === trimmed)
  if (!src) return value
  const target = targetOptions.find(opt => opt.label.trim() === src.label.trim())
  return target ? target.value : value
}

function mapTreeNodeGuidByLabel(
  value: string,
  sourceNodes: readonly { id: string; name: string }[] | undefined,
  targetNodes: readonly { id: string; name: string }[] | undefined
): string {
  const trimmed = value.trim()
  if (!trimmed || !sourceNodes?.length || !targetNodes?.length) return value
  const ids = trimmed.split(',').map(s => s.trim()).filter(Boolean)
  if (!ids.length) return value
  const mapped = ids.map(id => {
    const src = sourceNodes.find(n => n.id === id)
    if (!src) return id
    const target = targetNodes.find(n => n.name.trim() === src.name.trim())
    return target ? target.id : id
  })
  return mapped.join(',')
}

/** 导入来文条件在发往目标系统（如中小客户）时，按名称对齐字典 GUID，并强制查询未处理（status='0'）。 */
export function adaptImportQueryForSystem(
  base: Omit<NoticeImportQuery, 'pageIndex' | 'pageSize'>,
  sourceInit: NoticeInitData | null,
  targetInit: NoticeInitData | null
): Omit<NoticeImportQuery, 'pageIndex' | 'pageSize'> {
  if (!sourceInit || !targetInit || sourceInit === targetInit) {
    return { ...base, status: '0' }
  }
  return {
    ...base,
    status: '0',
    apply_type: mapOptionGuidByLabel(base.apply_type, sourceInit.applyTypes, targetInit.applyTypes),
    agency_id: mapOptionGuidByLabel(base.agency_id, sourceInit.agencies, targetInit.agencies),
    flow_direction: mapOptionGuidByLabel(base.flow_direction, sourceInit.directions, targetInit.directions),
    branch_dept_id: mapOptionGuidByLabel(base.branch_dept_id, sourceInit.branches, targetInit.branches),
    apply_tags_id: mapOptionGuidByLabel(base.apply_tags_id, sourceInit.applyTags, targetInit.applyTags),
    customer_country: mapOptionGuidByLabel(base.customer_country, sourceInit.countries, targetInit.countries),
    assayer: mapTreeNodeGuidByLabel(base.assayer, sourceInit.users, targetInit.users),
    sales_help: mapTreeNodeGuidByLabel(base.sales_help, sourceInit.users, targetInit.users)
  }
}

export function partitionImportRows(rows: readonly NoticeRow[]): {
  nonSystemRows: NoticeRow[]
  closedCaseRows: NoticeRow[]
  normalRows: NoticeRow[]
} {
  const nonSystemRows: NoticeRow[] = []
  const closedCaseRows: NoticeRow[] = []
  const normalRows: NoticeRow[] = []
  for (const row of rows) {
    const oaId = fieldText(row.oa_id).trim()
    if (!oaId) continue
    const volume = fieldText(row.case_volume).trim()
    if (!volume) {
      nonSystemRows.push(row)
      continue
    }
    if (Number(row.is_finish) === 1) {
      closedCaseRows.push(row)
      continue
    }
    normalRows.push(row)
  }
  return { nonSystemRows, closedCaseRows, normalRows }
}

async function searchAllPages(
  bridge: MessageBridge,
  buildReq: (pageIndex: number, pageSize: number) => NoticeSearchRequest,
  signal?: AbortSignal,
  requireComplete = false
): Promise<NoticeRow[]> {
  const allRows: NoticeRow[] = []
  const seenImportIds = new Set<string>()
  let expectedTotal: number | undefined
  let pageIndex = 1
  while (true) {
    throwIfAborted(signal)
    const request = buildReq(pageIndex, SEARCH_PAGE_SIZE)
    let resp = await searchNotices(bridge, request, signal)
    for (const interval of [2_000, 8_000]) {
      const retry = resp.type === MessageType.Error ? isPendingWrite(new Error(resp.payload.message))
        : resp.type === MessageType.SearchNoticeResult && !resp.payload.ok &&
          isTransientRead(resp.payload.error.code, resp.payload.error.status)
      if (!retry) break
      await waitForRetry(interval, signal)
      resp = await searchNotices(bridge, request, signal)
    }
    if (resp.type === MessageType.Error) {
      throw new Error(resp.payload.message)
    }
    if (resp.type !== MessageType.SearchNoticeResult || !resp.payload.ok) {
      const msg = resp.type === MessageType.SearchNoticeResult && !resp.payload.ok ? resp.payload.error.message : '来文列表查询失败。'
      throw new Error(msg)
    }
    const data: NoticeSearchResult = resp.payload.data
    if (data.needCpcLogin) {
      throw new Error(data.loginMessage || 'CPC 账号需要前往原站扫码登录后再操作。')
    }
    if (requireComplete) {
      if (request.tab === 'import' && request.query.status === '1' && data.confirmedCompletedImportPage !== true) {
        throw new Error('原站未明确确认已完成来文清单。')
      }
      expectedTotal ??= data.total
      if (!Number.isSafeInteger(data.total) || data.total !== expectedTotal || data.total < allRows.length + data.rows.length ||
          (data.rows.length === 0 && data.total > allRows.length)) {
        throw new Error('导入来文查询的返回数量与分页不一致，请续办后重新核对。')
      }
      for (const row of data.rows) {
        const id = fieldText(row.oa_id).trim()
        if (!id || seenImportIds.has(id)) throw new Error('导入来文查询存在缺少标识或重复分页的记录，请重新核对。')
        seenImportIds.add(id)
      }
    }
    allRows.push(...data.rows)
    if (data.rows.length === 0 || allRows.length >= data.total || (!requireComplete && data.rows.length < SEARCH_PAGE_SIZE)) {
      break
    }
    pageIndex += 1
  }
  return allRows
}

export async function sendNoticeAction(bridge: MessageBridge, req: NoticeActionRequest, signal?: AbortSignal, pctRun?: PctNoticeWriteTag): Promise<NoticeActionResult> {
  throwIfAborted(signal)
  const resp = await bridge.request({ type: MessageType.NoticeAction, payload: req, ...(pctRun ? { pctRun } : {}) }, signal)
  if (resp.type === MessageType.Error) {
    throw new Error(resp.payload.message)
  }
  if (resp.type !== MessageType.NoticeActionResult) {
    throw new Error('操作返回了意外响应。')
  }
  if (!resp.payload.ok) {
    throw new NoticeActionError(resp.payload.error.message, resp.payload.error.code)
  }
  if (resp.payload.data.needCpcLogin) {
    throw new Error(resp.payload.data.message || 'CPC 账号登录已过期，请先前往原站扫码登录。')
  }
  return resp.payload.data
}

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size))
  }
  return out
}

function accountsForMode(accounts: readonly UnifiedCpcAccount[], mode: CustomerMode): Array<{ id: string; label: string }> {
  const list: Array<{ id: string; label: string }> = []
  for (const acc of accounts) {
    const id = mode === 'large' ? acc.largeId : acc.smeId
    if (id) list.push({ id, label: acc.label })
  }
  return list
}

function isEmptyExportMessage(message: string): boolean {
  return /^(?:当前条件下)?(?:无|没有)可导出(?:的)?数据[。！!\s]*$/.test(message.trim())
}

async function readReplayExport(
  bridge: MessageBridge,
  account: { id: string; label: string },
  replayQuery: Omit<NoticeReplayQuery, 'account' | 'pageIndex' | 'pageSize'>,
  signal?: AbortSignal
): Promise<string[][] | null> {
  const sendExport = () => bridge.request({
    type: MessageType.ExportNotice,
    payload: {
      tab: 'replay',
      delivery: 'inline',
      accountLabel: account.label,
      query: { ...replayQuery, account: account.id, pageIndex: 1, pageSize: SEARCH_PAGE_SIZE }
    }
  }, signal)
  let response = await sendExport()
  for (const interval of [2_000, 6_000]) {
    const retry = response.type === MessageType.Error
      ? response.payload.message === '扩展后台没有在时限内返回。'
      : response.type === MessageType.ExportNoticeResult && !response.payload.ok &&
        isTransientRead(response.payload.error.code, response.payload.error.status)
    if (!retry) break
    await waitForRetry(interval, signal)
    response = await sendExport()
  }
  throwIfAborted(signal)
  if (response.type === MessageType.ExportNoticeResult && response.payload.ok) {
    const result = response.payload.data
    if (result.async) {
      throw new Error(result.message || '原站未返回同步导出的清单。请缩小发文日期范围后重试。')
    }
    if (!result.fileBase64) throw new Error('EASY 清单取件未返回文件内容。')
    return parseNoticeExportTable(decodeBase64ToArrayBuffer(result.fileBase64), result.mimeType)
  }
  const message = response.type === MessageType.Error ? response.payload.message
    : response.type === MessageType.ExportNoticeResult && !response.payload.ok ? response.payload.error.message
    : '导出清单返回了意外响应。'
  if (isEmptyExportMessage(message)) return null
  throw new Error(message)
}

export async function exportReplayUnimportedForSystem(
  mode: CustomerMode,
  bridge: MessageBridge,
  accounts: readonly UnifiedCpcAccount[],
  replayQuery: Omit<NoticeReplayQuery, 'account' | 'pageIndex' | 'pageSize'>,
  onLog?: (msg: string) => void,
  signal?: AbortSignal
): Promise<Step1SystemExport> {
  const sysAccounts = accountsForMode(accounts, mode)
  const auditRecords: ReplayCheckRecord[] = []
  const accountResults: Step1SystemSummary['accountResults'] = []
  let exportedTotal = 0

  for (const acc of sysAccounts) {
    throwIfAborted(signal)
    onLog?.(`正在导出「${acc.label}」来文二次下载清单…`)
    let grid: string[][] | null
    try {
      grid = await readReplayExport(bridge, acc, replayQuery, signal)
    } catch (error) {
      throwIfAborted(signal)
      const reason = error instanceof Error ? error.message : '导出失败。'
      const detail = /127\.0\.0\.1:18383\/login\/isLogin\b/i.test(reason)
        ? 'EASY 返回 CPC 登录服务连接失败（127.0.0.1:18383）。请联系该系统管理员恢复 CPC 服务后重试。'
        : reason
      const message = `${modeLabel(mode)}系统收文账号「${acc.label}」导出失败。${detail}`
      onLog?.(message)
      throw new Error(message, { cause: error })
    }
    if (!grid) {
      accountResults.push({ label: acc.label, exported: 0, unimported: 0, note: '无可导出数据' })
      onLog?.(`「${acc.label}」无可导出数据。`)
      continue
    }
    const exportedCount = Math.max(0, grid.length - 1)
    const accountRecords = extractReplayCheckRecords(grid, { system: mode, accountLabel: acc.label })
    const unimported = accountRecords.filter(row => isReplayRowUnimported(row.importStatus))
    exportedTotal += exportedCount
    auditRecords.push(...accountRecords)
    accountResults.push({ label: acc.label, exported: exportedCount, unimported: unimported.length })
    onLog?.(`「${acc.label}」导出 ${exportedCount} 条，其中未导入 ${unimported.length} 条。`)
  }

  const records = auditRecords.filter(row => isReplayRowUnimported(row.importStatus))
  return {
    summary: {
      exportedRows: exportedTotal,
      unimportedRows: records.length,
      accountResults
    },
    records,
    auditRecords
  }
}

/** 第一步：大小客户系统并行导出「来文二次下载」核对清单，筛选未导入后取并集。 */
export async function runStep1ExportUnimportedUnion(options: {
  largeBridge: MessageBridge
  smeBridge: MessageBridge
  accounts: readonly UnifiedCpcAccount[]
  replayQuery: Omit<NoticeReplayQuery, 'account' | 'pageIndex' | 'pageSize'>
  onLog?: (mode: CustomerMode, message: string) => void
  signal?: AbortSignal
}): Promise<Step1UnionResult> {
  const [large, sme] = await Promise.allSettled([
    exportReplayUnimportedForSystem(
      'large',
      options.largeBridge,
      options.accounts,
      options.replayQuery,
      msg => options.onLog?.('large', msg),
      options.signal
    ),
    exportReplayUnimportedForSystem(
      'sme',
      options.smeBridge,
      options.accounts,
      options.replayQuery,
      msg => options.onLog?.('sme', msg),
      options.signal
    )
  ])

  throwIfAborted(options.signal)
  if (large.status === 'rejected' || sme.status === 'rejected') {
    const failures = [large, sme].flatMap(result => {
      if (result.status === 'fulfilled') return []
      const reason: unknown = result.reason
      return [reason instanceof Error ? reason.message : '来文并集清单导出失败。']
    })
    throw new Error(failures.join(' '))
  }
  return buildStep1UnionResult(large.value, sme.value)
}

export function buildStep1UnionResult(large: Step1SystemExport, sme: Step1SystemExport): Step1UnionResult {
  const mergedRows = mergeUnimportedUnion([...large.records, ...sme.records])
  if (large.auditRecords && sme.auditRecords) {
    annotatePctUnion([...large.auditRecords, ...sme.auditRecords], mergedRows)
  }
  return { large: large.summary, sme: sme.summary, mergedRows }
}

export function searchPctImportCandidates(
  bridge: MessageBridge,
  query: Omit<NoticeImportQuery, 'pageIndex' | 'pageSize'>,
  signal?: AbortSignal
): Promise<NoticeRow[]> {
  return searchAllPages(bridge, (pageIndex, pageSize) => ({
    tab: 'import', query: { ...query, status: '0', pageIndex, pageSize }
  }), signal, true)
}

export function pctInternationalApplication(value: unknown): string {
  const app = fieldText(value).normalize('NFKC').replace(/\s+/g, '').toUpperCase()
  return /^PCT\/[A-Z]{2}\d{4}\/\d+$/.test(app) ? app : ''
}

export async function readPctCaseCatalog(bridge: MessageBridge, applications: readonly string[], signal?: AbortSignal) {
  const matches = new Map<string, Set<string>>()
  const requested = [...new Set(applications.map(pctInternationalApplication).filter(Boolean))]
  async function readGroup(group: string[], retries = 2): Promise<void> {
    const appNumbers = group.join('\n')
    const groupMatches = new Map(group.map(app => [app, new Set<string>()]))
    const readField = async (key: 'pct_app_no' | 'app_no'): Promise<boolean> => {
      let expectedTotal: number | undefined
      const seen = new Set<string>()
      for (let pageIndex = 1; pageIndex <= 6; pageIndex++) {
        throwIfAborted(signal)
        const read = () => searchPatents(bridge, { batch: true, query: {
          fields: { [key]: appNumbers }, pageIndex, pageSize: 100,
          colsel: ';case_id;case_volume;app_no;pct_app_no;'
        } }, signal)
        let reply = await read().catch(() => undefined)
        const retry = !reply || reply.type === MessageType.Error && isPendingWrite(new Error(reply.payload.message)) ||
          reply.type === MessageType.SearchPatentResult && !reply.payload.ok &&
          isTransientRead(reply.payload.error.code, reply.payload.error.status)
        if (retry) {
          await waitForRetry(1_000, signal)
          reply = await read().catch(() => undefined)
        }
        throwIfAborted(signal)
        if (reply?.type !== MessageType.SearchPatentResult || !reply.payload.ok) return false
        const { total, rows, confirmedCatalogPage } = reply.payload.data
        expectedTotal ??= total
        if (confirmedCatalogPage !== true || reply.payload.data.pageIndex !== pageIndex ||
            total !== expectedTotal || seen.size + rows.length > total) return false
        for (const row of rows) {
          const app = pctInternationalApplication(key === 'pct_app_no' ? row.pctAppNo : row.appNo)
          const caseId = row.caseId.toLowerCase()
          const signature = JSON.stringify([app, caseId])
          if (!groupMatches.has(app) || !isQueryGuid(caseId) || !row.caseVolume || seen.has(signature)) return false
          seen.add(signature)
          groupMatches.get(app)?.add(caseId)
        }
        if (seen.size === total) return true
        if (!rows.length) return false
      }
      return false
    }
    if (await readField('pct_app_no') && await readField('app_no')) {
      for (const [app, cases] of groupMatches) matches.set(app, cases)
    } else if (group.length > 1 && retries > 0) {
      const midpoint = Math.ceil(group.length / 2)
      await readGroup(group.slice(0, midpoint), retries - 1)
      await readGroup(group.slice(midpoint), retries - 1)
    }
  }
  for (const group of chunkArray(requested, 25)) await readGroup(group)
  return matches
}

export function readPctCompletedImportRows(
  bridge: MessageBridge, mode: CustomerMode, appNo: string, signal?: AbortSignal
): Promise<NoticeRow[]> {
  const query = createDefaultNoticeImportQuery()
  return searchAllPages(bridge, (pageIndex, pageSize) => ({
    tab: 'import', query: { ...query, status: '1', app_no: appNo, pageIndex, pageSize },
    ...(mode === 'sme' ? { timeoutMs: PCT_NOTICE_SME_LIST_TIMEOUT_MS } : {})
  }), signal, true)
}

export async function readPctCompletedImportIds(
  bridge: MessageBridge, mode: CustomerMode, appNo: string, ids: readonly string[], signal?: AbortSignal
): Promise<string[]> {
  const rows = await readPctCompletedImportRows(bridge, mode, appNo, signal)
  const completed = new Set(rows.map(row => fieldText(row.oa_id).trim().toUpperCase()))
  return ids.filter(id => completed.has(id.trim().toUpperCase()))
}

/** 步骤 4 -> 5 -> 6 单系统顺序管道（由外层对大小客户系统 Promise.all 并行调用）。 */
export async function runSystemParallelPipeline(options: {
  mode: CustomerMode
  bridge: MessageBridge
  accounts: readonly UnifiedCpcAccount[]
  replayQuery: Omit<NoticeReplayQuery, 'account' | 'pageIndex' | 'pageSize'>
  downloadQuery: Omit<NoticeDownloadQuery, 'account' | 'pageIndex' | 'pageSize'>
  importQuery: Omit<NoticeImportQuery, 'pageIndex' | 'pageSize'>
  initData: Pick<NoticeInitData, 'closeCaseRule' | 'closeCaseImportNotice'> | null
  onProgress: (progress: SystemPipelineProgress) => void
  resumeProgress?: SystemPipelineProgress
  saveCompletedPhase?: () => Promise<void>
  prepareOnly?: boolean
  onReplayHold?: (holds: PctReplayHold[]) => void
  hadReplayHolds?: boolean
  importDuringReplayHold?: boolean
  importRound?: 1 | 2
  importPlan?: {
    entries: readonly PctImportEntry[]
    claims: () => readonly PctImportClaim[]
    saveClaims: (claims: readonly PctImportClaim[]) => Promise<void>
    recoverClaims?: () => Promise<void>
  }
  signal?: AbortSignal
  walOwner?: PctNoticeRunOwner
  replayQueueWaitMinutes?: number
  replayRetryLimit?: number
}): Promise<SystemPipelineProgress> {
  const previous = options.resumeProgress?.mode === options.mode ? options.resumeProgress : undefined
  const state = previous ? { ...previous, logs: [...previous.logs] } : createInitialSystemPipelineProgress(options.mode)
  const emit = (logMsg?: string): void => {
    if (logMsg) state.logs.push(logMsg)
    options.onProgress({ ...state, logs: [...state.logs] })
  }

  const sysAccounts = accountsForMode(options.accounts, options.mode)
  const queueWaitMinutes = isPctReplayQueueWait(options.replayQueueWaitMinutes) ? options.replayQueueWaitMinutes : PCT_REPLAY_QUEUE_WAIT_DEFAULT
  const queueWaitMs = queueWaitMinutes * 60_000
  const replayRetryLimit = isPctReplayRetryLimit(options.replayRetryLimit) ? options.replayRetryLimit : PCT_REPLAY_RETRY_LIMIT
  async function sendWrite(request: NoticeActionRequest, importRound?: 1 | 2,
    recovery?: Pick<PctNoticeWriteTag, 'replayIdentities' | 'deleteIdentities' | 'deleteAccounts' | 'retryFailedReplay' | 'replayRetryLimit' | 'reconcileDeleteOnly'>) {
    const tag = options.walOwner && { ...options.walOwner, importRound, ...recovery }
    const runtime = globalThis.chrome?.runtime
    if (!tag || !runtime?.onMessage) return sendNoticeAction(options.bridge, request, options.signal, tag)
    const progressId = newUuid()
    const onReadback = (packet: unknown, sender: chrome.runtime.MessageSender) => {
      if (options.signal?.aborted || sender.id !== runtime.id || !isRecord(packet) ||
          packet.channel !== PCT_DELETION_PROGRESS_CHANNEL || packet.id !== progressId ||
          !isPctDeletionReadbackProgress(packet.progress)) return
      const { accountIndex, accountCount, query, pageIndex, phase, elapsedMs } = packet.progress
      const scope = query === 'application' ? '按申请号' : '按原查询范围'
      const seconds = (elapsedMs / 1000).toFixed(1)
      const status = phase === 'reading' ? '正在查询'
        : phase === 'waiting' ? `仍在等待 EASY 响应，已等 ${seconds} 秒`
          : phase === 'received' ? `已返回，耗时 ${seconds} 秒` : `未取得可核验结果，耗时 ${seconds} 秒`
      const detail = `核验删除回执 · 收文账号 ${accountIndex}/${accountCount} · ${scope}查第 ${pageIndex} 页：${status}`
      if (request.action === 'deleteDownloadOa') state.step4Detail = detail
      else if (request.action === 'downloadTzsList') state.step5Detail = detail
      else state.step6Detail = detail
      emit(`${new Date().toLocaleTimeString('zh-CN', { hour12: false })} ${detail}`)
    }
    runtime.onMessage.addListener(onReadback)
    try {
      return await sendNoticeAction(options.bridge, request, options.signal, { ...tag, progressId })
    } finally {
      runtime.onMessage.removeListener(onReadback)
    }
  }

  async function reconcileDeletion(fids: string[], deleteIdentities?: PctReplayHold[]): Promise<NoticeActionResult> {
    const result = await sendWrite({ action: 'deleteDownloadOa', fids }, undefined, { reconcileDeleteOnly: true, deleteIdentities })
    if (!result.ok) throw new NoticeActionError(result.message || '删除回执仍待核验。', 'FLOW_STATUS_UNVERIFIED')
    return result
  }

  async function waitForReplayAnalysis(fids?: string[], queueDeadline = Date.now() + queueWaitMs): Promise<void> {
    const intervals = fids ? [0, 5_000, 10_000, 15_000, 20_000, 25_000] :
      [0, ...Array<number>(queueWaitMs / PCT_REPLAY_QUEUE_CHECK_INTERVAL_MS).fill(PCT_REPLAY_QUEUE_CHECK_INTERVAL_MS)]
    for (const [index, interval] of intervals.entries()) {
      const remaining = queueDeadline - Date.now()
      if (!fids && remaining <= 0) break
      if (interval) await waitForRetry(fids ? interval : Math.min(interval, remaining), options.signal)
      throwIfAborted(options.signal)
      if (!fids) {
        state.step5Detail = `原站队列空闲检查 ${index + 1}/${intervals.length} 次，等待设置 ${queueWaitMinutes} 分钟。`
        emit()
      }
      try {
        const status = await sendNoticeAction(options.bridge, { action: 'checkReplayAnalysis', fids }, options.signal)
        if (status.ok && status.replayAnalysis === 'idle') {
          const explicitFailures = fids ? failedReplayIds(fids, status.statusRows) : []
          if (explicitFailures.length) {
            throw new ReplayAnalysisFailed(`原站明确失败 ${explicitFailures.length} 条二次分析，已停止自动重试。`)
          }
          if (!fids || replayRowsComplete(fids, status.statusRows)) return
        }
      } catch (error) {
        throwIfAborted(options.signal)
        if (error instanceof ReplayAnalysisFailed) throw error
        if (isPendingWrite(error) || error instanceof NoticeActionError && isTransientRead(error.code)) continue
        throw new ReplayAnalysisPaused(error instanceof Error ? error.message : '暂时无法核验 EASY 二次分析，请稍后续办。')
      }
    }
    throw new ReplayAnalysisPaused(fids ? '二次分析已受理，部分目标尚未确认完成。请稍后续办。'
      : `EASY 二次分析队列仍忙，已用完 ${queueWaitMinutes} 分钟等待设置，本批未受理。请稍后续办。`)
  }

  async function submitReplayBatch(
    request: Extract<NoticeActionRequest, { action: 'downloadTzsList' }>, identities: PctReplayHold[],
    isolatedRetry = false
  ): Promise<NoticeActionResult> {
    let retryFailed = isolatedRetry
    let queueDeadline: number | undefined
    const submitOrReconcile = async () => {
      const tag = { replayIdentities: identities, replayRetryLimit,
        ...(retryFailed ? { retryFailedReplay: true as const } : {}) }
      for (const interval of [5_000, 15_000]) {
        try { return await sendWrite(request, undefined, tag) } catch (error) {
          if (!options.walOwner || !(isPendingWrite(error) || isPeerBusyTimeout(error) ||
            error instanceof NoticeActionError && isTransientRead(error.code) ||
            error instanceof Error && error.message === '该工作流正在执行，请等待当前结果。')) throw error
          state.step5Detail = `账号「${request.accountLabel}」正在自动复核本批回执，已确认进度已保留。`
          emit(state.step5Detail)
          await waitForRetry(interval, options.signal)
        }
      }
      return sendWrite(request, undefined, tag)
    }
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const result = await submitOrReconcile()
      if (result.replayAnalysis === 'busy') {
        state.step5Detail = `账号「${request.accountLabel}」本批未受理，正在等原站队列空闲。`
        emit(state.step5Detail)
        queueDeadline ??= Date.now() + queueWaitMs
        await waitForReplayAnalysis(undefined, queueDeadline)
        continue
      }
      if (result.replayAnalysis === 'pending') {
        state.step5Detail = `账号「${request.accountLabel}」本批已受理，正在回查逐条状态。`
        emit(state.step5Detail)
        if (options.walOwner) {
          retryFailed = false // Settle this round before opening another context.
          continue
        }
        await waitForReplayAnalysis(request.fids)
        return result
      }
      if (!result.ok) throw new Error(result.message || '二次下载分析失败。')
      return result
    }
    throw new ReplayAnalysisPaused('本批超过自动复核次数，已保留进度和待核验目标。')
  }

  async function analyzeReplayBatch(
    request: Extract<NoticeActionRequest, { action: 'downloadTzsList' }>, identities: PctReplayHold[]
  ): Promise<NoticeActionResult> {
    const initial = await submitReplayBatch(request, identities)
    const { fids, xlh } = request
    if (!options.walOwner || !fids || !xlh) return initial
    let result = initial
    let retried = false
    for (let round = 1; round <= replayRetryLimit; round++) {
      const eligible = new Set(result.retryableReplayIds)
      const pending = fids.flatMap((id, index) => eligible.has(id) ? [{ id, serial: xlh[index] }] : [])
      if (!pending.length) break
      throwIfAborted(options.signal)
      emit(`账号「${request.accountLabel}」正在新窗口复核第 ${round}/${replayRetryLimit} 轮（${pending.length} 条），确认失败后补跑。`)
      result = await submitReplayBatch({ ...request, fids: pending.map(item => item.id), xlh: pending.map(item => item.serial) },
        identities.filter(identity => eligible.has(identity.fid)), true)
      retried = true
    }
    return retried && fids.length > 1 ? submitReplayBatch(request, identities) : result
  }

  async function deletePendingNotices(afterAnalysis = false): Promise<void> {
    const continuing = state.step4Status !== 'idle' && state.step4Status !== 'done'
    const previouslyConfirmed = afterAnalysis ? state.deletedPctCount : 0
    state.deletedPctCount = previouslyConfirmed
    state.deferredDeleteCount = 0
    // 步骤 4：在「来文下载」中删除所有「PCT/」开头的官文
    state.step4Status = 'running'
    state.step4Detail = afterAnalysis ? '二次分析回执复核后，正在重查待下载列表…' : '正在检查待下载列表中的 PCT/ 官文…'
    emit(afterAnalysis ? '步骤 4 · 二次分析后复查：检查上次隔离的待下载官文。' : '步骤 4 · 检查待下载列表中的 PCT/ 官文。')
    try {
      if (continuing && options.walOwner) {
        state.step4Detail = '正在核验上次删除的回执…'
        emit(state.step4Detail)
        await reconcileDeletion([])
      }
      const pctFids = new Set<string>()
      const identities = new Map<string, PctReplayHold>()
      const accountsByFid = new Map<string, Set<string>>()
      for (const acc of sysAccounts) {
        throwIfAborted(options.signal)
        emit(`来文下载检索账号「${acc.label}」…`)
        const rows = await searchAllPages(
          options.bridge,
          (pageIndex, pageSize) => ({
            tab: 'download',
            ...(options.mode === 'sme' ? { timeoutMs: PCT_NOTICE_SME_LIST_TIMEOUT_MS } : {}),
            query: {
              ...options.downloadQuery,
              account: acc.id,
              pageIndex,
              pageSize
            }
          }),
          options.signal
        )
        let matchedHere = 0
        for (const row of rows) {
          if (!isPctDownloadRow(row)) continue
          const fid = fieldText(row.fid).trim()
          if (fid) {
            pctFids.add(fid)
            const accounts = accountsByFid.get(fid) ?? new Set<string>()
            accounts.add(acc.id)
            accountsByFid.set(fid, accounts)
            const identity = replayHoldIdentity(row)
            if (identity) identities.set(fid, identity)
            matchedHere += 1
          }
        }
        emit(`账号「${acc.label}」共 ${rows.length} 条，命中 PCT/ 官文 ${matchedHere} 条。`)
      }
      const fidsList = [...pctFids]
      if (fidsList.length === 0) {
        state.step4Status = 'done'
        const detail = afterAnalysis ? '复查未发现仍待清理的 PCT/ 官文，本次未发起删除。'
          : '待下载列表没有命中 PCT/ 官文，无需删除。'
        state.step4Detail = previouslyConfirmed ? `${detail}此前已确认删除 ${previouslyConfirmed} 条。` : detail
        emit(detail)
      } else {
        let skipped = 0
        for (const batch of chunkArray(fidsList, ACTION_BATCH_SIZE)) {
          const deleteIdentities = batch.flatMap(id => {
            const identity = identities.get(id)
            return identity ? [identity] : []
          })
          const deleteAccounts = [...new Set(batch.flatMap(id => [...(accountsByFid.get(id) ?? [])]))]
          const sendDelete = () => sendWrite({ action: 'deleteDownloadOa', fids: batch }, undefined, { deleteIdentities, deleteAccounts })
          async function dispatchDeletion(): Promise<NoticeActionResult> {
            for (const interval of [5_000, 15_000]) {
              try {
                return await sendDelete()
              } catch (error) {
                if (!(isPeerBusyTimeout(error) || error instanceof NoticeActionError && isTransientRead(error.code))) throw error
                emit(`删除回执或对端核验繁忙，正在自动重试：${error instanceof Error ? error.message : '请稍候'}`)
                await waitForRetry(interval, options.signal)
              }
            }
            return sendDelete()
          }
          let res: NoticeActionResult
          try {
            res = await dispatchDeletion()
          } catch (error) {
            if (!options.walOwner || !isPendingWrite(error)) throw error
            state.step4Detail = '删除回执待核验，正在回查本批原目标…'
            emit(state.step4Detail)
            await waitForRetry(5_000, options.signal)
            res = await reconcileDeletion(batch, deleteIdentities)
          }
          if (!res.ok) throw new Error(res.message || '删除 PCT/ 官文失败。')
          const deferred = res.skippedDeleteCount ?? 0
          skipped += deferred
          state.deferredDeleteCount = skipped
          const confirmed = batch.length - deferred
          state.deletedPctCount += confirmed
          const details = [
            confirmed ? `本批确认删除 ${confirmed} 条 PCT/ 官文` : '',
            deferred ? `${deferred} 条因关联二次分析回执待核验，暂缓发送删除` : ''
          ].filter(Boolean)
          state.step4Detail = details.join('，')
          emit(`${state.step4Detail}。`)
        }
        state.step4Status = 'done'
        state.step4Detail = [
          state.deletedPctCount ? `累计确认删除 ${state.deletedPctCount} 条 PCT/ 官文` : '',
          skipped ? `${skipped} 条等待关联二次分析回执核验后再尝试删除` : ''
        ].filter(Boolean).join('，')
        emit()
      }
    } catch (error) {
      state.step4Status = isPendingWrite(error) ? 'paused' : 'error'
      state.step4Detail = error instanceof Error ? error.message : '来文下载删除失败'
      if (state.step5Status !== 'done') {
        state.step5Status = 'paused'
        state.step5Detail = '等待本系统确认步骤 4 后再继续二次分析。'
      }
      emit(`步骤 4 ${state.step4Status === 'paused' ? '暂停' : '失败'}：${state.step4Detail}`)
      throw error
    }
  }

  async function analyzeReplayNotices(): Promise<void> {
    state.analyzedReplayCount = 0
    let pendingReplayCount = 0
    let pendingReplayIds: string[] = []
    let failedReplayCount = 0
    let gotReplayReceipt = false
    const holdIdentities = new Map<string, PctReplayHold>()
    // 步骤 5：「来文二次下载」分析所有（勾选所有，导入未导入的都要分析）
    state.step5Status = 'running'
    state.step5Detail = '正在检索来文二次下载列表…'
    emit('开始执行：来文二次下载全量分析（含已导入与未导入）')
    try {
      for (const acc of sysAccounts) {
        throwIfAborted(options.signal)
        emit(`二次下载检索账号「${acc.label}」…`)
        const rows = await searchAllPages(
          options.bridge,
          (pageIndex, pageSize) => ({
            tab: 'replay',
            ...(options.mode === 'sme' ? { timeoutMs: PCT_NOTICE_SME_LIST_TIMEOUT_MS } : {}),
            query: {
              ...options.replayQuery,
              account: acc.id,
              pageIndex,
              pageSize
            }
          }),
          options.signal
        )
        const items: Array<{ fid: string; xlh: string }> = []
        const seenFid = new Set<string>()
        for (const row of rows) {
          const fid = fieldText(row.fid).trim()
          if (!fid || seenFid.has(fid)) continue
          seenFid.add(fid)
          const identity = replayHoldIdentity(row)
          if (identity) {
            const previous = holdIdentities.get(fid)
            holdIdentities.set(fid, previous ? { ...identity, applications: [...new Set([
              ...previous.applications, ...identity.applications
            ])], serial: previous.serial === identity.serial ? identity.serial : '' } : identity)
          }
          items.push({ fid, xlh: fieldText(row.fawenxlh).trim() })
        }
        if (items.length === 0) {
          emit(`账号「${acc.label}」在当前条件下无二次下载记录。`)
          continue
        }
        state.step5Detail = `正在处理账号「${acc.label}」的二次分析。若有旧写入待确认，会先回查原站。`
        emit()
        const result = await analyzeReplayBatch(
          {
            action: 'downloadTzsList',
            account: acc.id,
            accountLabel: acc.label,
            fids: items.map(i => i.fid),
            xlh: items.map(i => i.xlh),
            startTime: options.replayQuery.startTime,
            endTime: options.replayQuery.endTime,
            isReplay: true
          },
          items.flatMap(item => {
            const identity = holdIdentities.get(item.fid)
            return identity?.serial ? [identity] : []
          })
        )
        const verified = items.length - (result.skippedReplayCount ?? 0)
        gotReplayReceipt = true
        pendingReplayCount = result.pendingReplayCount ?? 0
        pendingReplayIds = result.pendingReplayIds ?? []
        failedReplayCount = result.failedReplayCount ?? 0
        for (const identity of result.pendingReplayIdentities ?? []) {
          const current = holdIdentities.get(identity.fid)
          if (!current) holdIdentities.set(identity.fid, identity)
          else if (current.serial === identity.serial) {
            holdIdentities.set(identity.fid, {
              ...current, applications: [...new Set([...current.applications, ...identity.applications])]
            })
          } else {
            holdIdentities.set(identity.fid, { ...current, serial: '' })
          }
        }
        state.analyzedReplayCount += verified
        state.step5Detail = `已分析 ${state.analyzedReplayCount} 条（当前账号 ${acc.label}）`
        const historical = result.historicalReplayCount ? `（含原站既有成功 ${result.historicalReplayCount} 条）` : ''
        emit(`账号「${acc.label}」本批已确认 ${verified} 条${historical}，累计 ${state.analyzedReplayCount} 条${pendingReplayCount ? `，另有 ${pendingReplayCount} 条回执待核验` : ''}。`)
      }
      if (options.hadReplayHolds && !gotReplayReceipt) {
        throw new ReplayAnalysisPaused('待核验批次未出现在当前原站回查结果中，请续办复核。')
      }
      if (pendingReplayCount) {
        const missingCount = pendingReplayCount - failedReplayCount
        const unresolved = [
          failedReplayCount ? `原站明确失败 ${failedReplayCount} 条` : '',
          missingCount ? `回执待核验 ${missingCount} 条` : ''
        ].filter(Boolean).join('，')
        const holds = pendingReplayIds.flatMap(id => {
          const identity = holdIdentities.get(id)
          return identity?.serial ? [identity] : []
        })
        if (options.prepareOnly && options.onReplayHold && holds.length === pendingReplayCount) {
          options.onReplayHold(holds)
          state.step5Status = 'paused'
          state.step5Detail = `已确认 ${state.analyzedReplayCount} 条，已隔离${unresolved}。`
          emit(`步骤 5：${state.step5Detail}`)
          return
        }
        throw new ReplayAnalysisPaused(`已确认 ${state.analyzedReplayCount} 条二次分析，${unresolved}。续办会优先回查这些记录。`)
      }
      state.step5Status = 'done'
      state.step5Detail = state.analyzedReplayCount > 0 ? `共分析 ${state.analyzedReplayCount} 条` : '当前条件下无待分析记录'
    } catch (error) {
      state.step5Detail = error instanceof Error ? error.message : '二次下载分析失败'
      state.step5Status = error instanceof ReplayAnalysisPaused || isPendingWrite(error) ? 'paused' : 'error'
      emit(`步骤 5 ${state.step5Status === 'paused' ? '暂停' : '失败'}：${state.step5Detail}`)
      throw error
    }
  }

  throwIfAborted(options.signal)
  if (state.step4Status !== 'done') {
    await deletePendingNotices()
    await options.saveCompletedPhase?.()
  }
  throwIfAborted(options.signal)
  if (state.step5Status !== 'done' && !options.importDuringReplayHold) {
    await analyzeReplayNotices()
    emit()
    await options.saveCompletedPhase?.()
  }
  if (options.prepareOnly) {
    if (state.deferredDeleteCount && (state.step5Status === 'done' || state.step5Status === 'paused')) {
      await deletePendingNotices(true)
      await options.saveCompletedPhase?.()
    }
    return state
  }

  // 步骤 6：按跨系统核对计划导入未处理来文。
  throwIfAborted(options.signal)
  const plan = options.importPlan
  const savedClaims = () => plan?.claims().filter(claim => claim.mode === options.mode) ?? []
  state.importRound1Count = savedClaims().filter(claim => claim.round === 1 && claim.confirmed).length
  state.importRound2Count = savedClaims().filter(claim => claim.round === 2 && claim.confirmed).length
  if (options.importRound !== 2) state.nonSystemFilteredCount = 0
  state.step6Status = 'running'
    state.step6Detail = `正在执行第 ${options.importRound ?? 1} 轮导入…`
  emit(options.importRound ? `开始执行：第 ${options.importRound} 轮导入来文` : '开始执行：两轮导入来文')
  try {
    const closeRule = options.initData?.closeCaseRule ?? '1'
    const closeImport = options.initData?.closeCaseImportNotice ?? '0'
    const shouldSplitClosed = (closeRule === '1' && closeImport === '1') || closeRule !== '1'

    const executeImportRound = async (round: 1 | 2): Promise<string> => {
      throwIfAborted(options.signal)
      const rows = await searchPctImportCandidates(options.bridge, options.importQuery, options.signal)
      const { nonSystemRows, closedCaseRows, normalRows } = partitionImportRows(rows)
      const claimById = new Map<string, PctImportClaim>()
      if (plan) {
        const claims = savedClaims()
        const known = new Map(claims.map(claim => [claim.key, claim]))
        const confirmedIds = new Set(claims.filter(claim => claim.confirmed).map(claim => claim.oaId))
        const matches = eligiblePctImportRows(rows, plan.entries)
        for (const [key, match] of matches) {
          if (match.size !== 1) continue
          const [oaId, row] = [...match][0]
          const existing = known.get(key)
          if (confirmedIds.has(oaId) || existing?.confirmed) continue
          const action = shouldSplitClosed && Number(row.is_finish) === 1 ? 'importCloseCase' : 'importNotice'
          if (existing && (existing.oaId !== oaId || existing.round !== round || existing.action !== action)) continue
          claimById.set(oaId, { key, oaId, action, mode: options.mode, round, confirmed: false })
        }
        if (claims.some(claim => !claim.confirmed && claim.round === round && claimById.get(claim.oaId)?.key !== claim.key)) {
          throw new Error('上次导入回执待核验，原目标已无法按同一条件确认，请在 EASY 核对后续办。')
        }
        const held = closedCaseRows.length + normalRows.length - claimById.size
        if (held > 0) emit(`第 ${round} 轮有 ${held} 条已处理或未通过双系统核对，已跳过。`)
      }
      const selectedIds = (items: readonly NoticeRow[]) => items.map(r => fieldText(r.oa_id).trim())
        .filter(id => id && (!plan || claimById.has(id)))
      const candidates = new Set(selectedIds([...closedCaseRows, ...normalRows])).size
      state.nonSystemFilteredCount += nonSystemRows.length
      emit(rows.length
        ? `第 ${round} 轮查询：原站查到 ${rows.length} 条，${candidates} 条进入导入前检查${nonSystemRows.length ? `，另有 ${nonSystemRows.length} 条缺少我方文号` : ''}。`
        : `第 ${round} 轮查询：当前导入条件下，原站返回 0 条待导入记录。`)
      let eligibleCount = 0
      let confirmedNow = 0
      const field = round === 1 ? 'importRound1Count' : 'importRound2Count'
      const recordImported = (count: number): void => {
        state[field] += count
        confirmedNow += count
        state.step6Detail = `第 ${round} 轮：原站查到 ${rows.length} 条，已通过检查 ${eligibleCount} 条，本次确认成功 ${confirmedNow} 条。`
        emit()
      }
      const saveClaims = async (batch: readonly string[], confirmed: boolean) => {
        if (plan) await plan.saveClaims(batch.map(id => ({ ...claimById.get(id)!, confirmed })))
      }
      const writeImportBatch = async (request: Extract<NoticeActionRequest, { action: 'importNotice' | 'importCloseCase' }>) => {
        const ids = request.oaIds
        eligibleCount += ids.length
        await saveClaims(ids, false)
        try {
          const result = await sendWrite(request, round)
          if (!result.ok) throw new Error(result.message || `第 ${round} 轮导入失败。`)
        } catch (error) {
          throwIfAborted(options.signal)
          if (!plan?.recoverClaims) throw error
          emit(`第 ${round} 轮导入回执未确认，正在回查原站已完成清单。`)
          await plan.recoverClaims()
          const verified = new Set(savedClaims().filter(claim => claim.confirmed && claim.confirmedFromReadback).map(claim => claim.oaId))
          const count = ids.filter(id => verified.has(id)).length
          if (count) recordImported(count)
          if (count !== ids.length) throw new ReplayAnalysisPaused(`第 ${round} 轮已回查确认 ${count}/${ids.length} 条导入，其余回执待核验。`)
          return
        }
        await saveClaims(ids, true)
        recordImported(ids.length)
      }
      const checkBatch = async (batch: string[]): Promise<string[]> => {
        const check = async (oaIds: string[]) => {
          const result = await sendNoticeAction(options.bridge, { action: 'importCheck', oaIds }, options.signal)
          if (!result.ok) throw new Error(result.message || '导入前检查未通过。')
          if (result.checkWarnings?.length) emit(`第 ${round} 轮导入前提示：${result.checkWarnings.join('；')}`)
          return !result.checkWarnings?.length
        }
        if (await check(batch) || !plan) return batch
        const clear: string[] = []
        if (batch.length > 1) {
          for (const id of batch) {
            if (await check([id])) clear.push(id)
          }
        }
        emit(`第 ${round} 轮有 ${batch.length - clear.length} 条存在原站重复或费减提示，已暂缓导入。`)
        if (savedClaims().some(claim => !claim.confirmed && batch.includes(claim.oaId) && !clear.includes(claim.oaId))) {
          throw new Error('上次待核验的导入目标出现原站检查提示，请先到 EASY 核对回执。')
        }
        return clear
      }
      const importNormal = async (targetRows: readonly NoticeRow[]): Promise<void> => {
        const oaIds = [...new Set(selectedIds(targetRows))]
        for (const chunk of chunkArray(oaIds, ACTION_BATCH_SIZE)) {
          const batch = await checkBatch(chunk)
          if (!batch.length) continue
          await writeImportBatch({ action: 'importNotice', oaIds: batch, mailSales: 'N', checkName: false })
        }
      }

      if (shouldSplitClosed && closedCaseRows.length > 0) {
        const closedIds = [...new Set(selectedIds(closedCaseRows))]
        for (const chunk of chunkArray(closedIds, ACTION_BATCH_SIZE)) {
          const batch = plan ? await checkBatch(chunk) : chunk
          if (!batch.length) continue
          await writeImportBatch({ action: 'importCloseCase', oaIds: batch })
        }
        if (normalRows.length > 0) {
          await importNormal(normalRows)
        }
      } else {
        await importNormal([...closedCaseRows, ...normalRows])
      }
      const summary = `原站查到 ${rows.length} 条，可导入 ${eligibleCount} 条，本次确认成功 ${confirmedNow} 条` +
        (state[field] > confirmedNow ? `，本轮账本累计确认 ${state[field]} 条` : '')
      emit(`第 ${round} 轮结果：${summary}。`)
      return summary
    }

    if (options.importRound !== 2) {
      const summary = await executeImportRound(1)
      state.step6Detail = `第 1 轮：${summary}。等待双系统复核。`
      state.step6Status = 'paused'
      emit()
      if (options.importRound === 1) return state
    }

    const summary = await executeImportRound(2)
    state.step6Status = options.importDuringReplayHold ? 'paused' : 'done'
    state.step6Detail = `第 1 轮账本确认 ${state.importRound1Count} 条 · 第 2 轮：${summary}。`
    emit()
  } catch (error) {
    state.step6Status = error instanceof ReplayAnalysisPaused || error instanceof PctSessionProbeUnavailable ? 'paused' : 'error'
    state.step6Detail = error instanceof Error ? error.message : '导入来文失败'
    emit(`步骤 6 ${state.step6Status === 'paused' ? '暂停' : '失败'}：${state.step6Detail}`)
    throw error
  }

  return { ...state, logs: [...state.logs] }
}

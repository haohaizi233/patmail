import { isQueryGuid } from '../query/query-validator'
import { isRecord } from '../shared/guards'
import { fileSearchTimeoutMs, fileSearchValueLimit, isFileSearchBusinessField, type FileSearchQuery } from './file-search-params'
import type { DictionarySnapshot } from './dictionaries'
import type { FileTempNameList, FileTempNameRow } from './file-temp-name'
import type { HistoryQueryDetail, HistoryQueryOption } from './query-history'
import type { FileSearchResult, PatentFile } from './file-search-types'
import { isLimitMonitorInputField, isLimitMonitorType, type LimitMonitorQuery } from './limit-monitor-params'
import type { LimitMonitorResult, LimitMonitorRow } from './limit-monitor-types'
import { filingSearchValueLimit, isFilingSearchInputField, type FilingSearchQuery } from './filing-search-params'
import type { FilingSearchResult, FilingSearchRow } from './filing-search-types'
import type { FilingFlowRow, FilingUser } from './filing-export'
import type { FeeSearchResult } from './fee-search-types'
export { isFeeSearchQuery } from './fee-search-params'
import type { PatentSearchResult } from './patent-search-types'
export { isPatentSearchQuery } from './patent-search-params'
import type {
  NoticeActionRequest,
  NoticeExcelUploadRequest,
  NoticeExportRequest,
  NoticeSearchRequest,
  NoticeSearchResult,
  NoticeTabId
} from './notice-types'
import { isProcessKind, isProcessOpenTarget, PROCESS_SPECS, type ProcessListQuery, type ProcessListResult, type ProcessListRow } from './mail-process'
import type { SessionSummary } from './session'
import type { CaseContactExport } from '../case-contact/query'
import type {
  FeeReduceInspectResult,
  FeeReduceReviewersResult,
  FeeReduceSubmitRequest,
  FeeReduceSubmitResult
} from './fee-reduce-types'
import type { ApiError, ApiResult } from './types'

const QUERY_KEYS = new Set([
  'caseVolume', 'applicationNo', 'customerName', 'fileName', 'fileDescriptionId',
  'resolvedFields', 'pageIndex', 'pageSize', 'includeApplicationType'
])
const ERROR_CODES = new Set([
  'INVALID_ORIGIN', 'INVALID_QUERY', 'NETWORK_ERROR', 'REQUEST_TIMEOUT',
  'HTTP_ERROR', 'SESSION_EXPIRED', 'AUTH_UNKNOWN', 'BUSINESS_ERROR',
  'INVALID_RESPONSE', 'UNEXPECTED_HTML', 'REQUEST_ABORTED', 'FLOW_STATUS_UNVERIFIED'
])

function optionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string'
}

function isResolvedFields(value: unknown): value is Record<string, string> {
  if (!isRecord(value) || Object.keys(value).length > 120) return false
  return Object.keys(value).every(key => isFileSearchBusinessField(key) &&
    typeof value[key] === 'string' && value[key].length <= fileSearchValueLimit(key))
}

export function isFileSearchQuery(value: unknown): value is FileSearchQuery {
  if (!isRecord(value) || Object.keys(value).some(key => !QUERY_KEYS.has(key))) return false
  if (value.resolvedFields !== undefined && !isResolvedFields(value.resolvedFields)) return false
  if (value.includeApplicationType !== undefined && value.includeApplicationType !== true) return false
  return Number.isSafeInteger(value.pageIndex) && Number(value.pageIndex) >= 1 &&
    Number.isSafeInteger(value.pageSize) && Number(value.pageSize) >= 1 &&
    Number(value.pageSize) <= 100 &&
    ['caseVolume', 'applicationNo', 'customerName', 'fileName', 'fileDescriptionId']
      .every(key => optionalString(value[key]))
}

function pageNumber(value: unknown, fallback: number, max: number): number {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : fallback
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) return fallback
  return parsed
}

/** 丢掉未登记字段、超长值和非法页码，避免一条坏字段让整次查询被后台拒绝。 */
export function coerceFileSearchQuery(value: unknown): FileSearchQuery | null {
  if (!isRecord(value)) return null
  const resolved: Record<string, string> = {}
  const source = isRecord(value.resolvedFields) ? value.resolvedFields : {}
  const entries = Object.entries(source).filter((entry): entry is [string, string] =>
    isFileSearchBusinessField(entry[0]) && typeof entry[1] === 'string' && entry[1].length <= fileSearchValueLimit(entry[0]))
  const ranked = [...entries.filter(([, text]) => text.trim()), ...entries.filter(([, text]) => !text.trim())]
  for (const [key, text] of ranked) {
    if (Object.keys(resolved).length >= 120) break
    resolved[key] = text
  }
  const query: FileSearchQuery = {
    ...(value.resolvedFields === undefined ? {} : { resolvedFields: resolved }),
    ...(value.includeApplicationType === true ? { includeApplicationType: true as const } : {}),
    pageIndex: pageNumber(value.pageIndex, 1, 1_000_000),
    pageSize: pageNumber(value.pageSize, 20, 100)
  }
  for (const key of ['caseVolume', 'applicationNo', 'customerName', 'fileName', 'fileDescriptionId'] as const) {
    const raw = value[key]
    if (typeof raw === 'string' && raw.length <= fileSearchValueLimit(key)) query[key] = raw
  }
  return query
}

const CONTINUATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** 转发到后台之前先收成校验能通过的查询。校验本身仍然拒绝脏消息。 */
export function prepareForwardedSearch(message: unknown): void {
  if (!isRecord(message) || message.type !== 'WORKSPACE' || !isRecord(message.payload)) return
  if (message.payload.action !== 'forward' || !isRecord(message.payload.message)) return
  const inner = message.payload.message
  if (inner.type !== 'SEARCH_FILES' || !isRecord(inner.payload)) return
  const query = coerceFileSearchQuery(inner.payload.query)
  if (!query) return
  const continuation = inner.payload.continuation
  const keep = isRecord(continuation) && Object.keys(continuation).length === 1 &&
    typeof continuation.querySessionId === 'string' && CONTINUATION_ID.test(continuation.querySessionId)
  const chosen = fileSearchTimeoutMs(inner.payload.timeoutMs)
  const timeoutMs = inner.payload.timeoutMs !== undefined && chosen === Number(inner.payload.timeoutMs) ? chosen : undefined
  // batch 是批量拉页的标记，得跟着查询一起过去：收消息时把它一并留好，别在这层收丢。
  const batch = inner.payload.batch === true ? { batch: true as const } : {}
  inner.payload = keep
    ? { query, continuation, ...batch, ...(timeoutMs === undefined ? {} : { timeoutMs }) }
    : { query, ...batch, ...(timeoutMs === undefined ? {} : { timeoutMs }) }
}

function isApiError(value: unknown): value is ApiError {
  return isRecord(value) && typeof value.code === 'string' && ERROR_CODES.has(value.code) &&
    typeof value.message === 'string' &&
    (value.status === undefined || Number.isSafeInteger(value.status)) &&
    (value.responseKeys === undefined ||
      (Array.isArray(value.responseKeys) && value.responseKeys.every(key => typeof key === 'string')))
}

export function isApiResult<T>(value: unknown, isData: (data: unknown) => data is T): value is ApiResult<T> {
  if (!isRecord(value)) return false
  if (value.ok === false) return isApiError(value.error)
  return value.ok === true && isData(value.data)
}

function optionalStringArray(value: unknown): boolean {
  return value === undefined || (Array.isArray(value) && value.every(item => typeof item === 'string'))
}

function isSessionSummary(value: unknown): value is SessionSummary {
  return isRecord(value) &&
    ['unknown', 'checking', 'authenticated', 'unauthenticated', 'expired', 'error'].includes(String(value.status)) &&
    typeof value.checkedAt === 'string' && optionalString(value.displayName) &&
    optionalString(value.userId) && optionalString(value.loginName) &&
    optionalString(value.deptId) &&
    optionalString(value.deptName) && optionalString(value.deptFullName) &&
    optionalStringArray(value.roleNames) && optionalString(value.message)
}

const OPTIONAL_FILE_KEYS = [
  'fileNo', 'fileDescription', 'fileStatus', 'fileType', 'caseId', 'caseName',
  'caseVolume', 'customerVolume', 'applicationNo', 'applicationType', 'customerName',
  'ctrlProc', 'uploadTime', 'officialPostDate'
] as const

function isPatentFile(value: unknown): value is PatentFile {
  return isRecord(value) && typeof value.fileId === 'string' &&
    typeof value.fileName === 'string' && OPTIONAL_FILE_KEYS.every(key => optionalString(value[key]))
}

function isFileSearchResult(value: unknown): value is FileSearchResult {
  return isRecord(value) && Array.isArray(value.items) && value.items.every(isPatentFile) &&
    Number.isSafeInteger(value.total) && Number(value.total) >= 0 &&
    Number.isSafeInteger(value.pageIndex) && Number(value.pageIndex) >= 1 &&
    Number.isSafeInteger(value.pageSize) && Number(value.pageSize) >= 1 &&
    Number.isSafeInteger(value.totalPages) && Number(value.totalPages) >= 0
}

export function isSessionResult(value: unknown): value is ApiResult<SessionSummary> {
  return isApiResult(value, isSessionSummary)
}

export function isFileSearchApiResult(value: unknown): value is ApiResult<FileSearchResult> {
  return isApiResult(value, isFileSearchResult)
}

const LIMIT_QUERY_KEYS = new Set(['type', 'caseVolume', 'applicationNo', 'customerName', 'ctrlProcId', 'fields', 'pageIndex', 'pageSize'])

export function isLimitMonitorQuery(value: unknown): value is LimitMonitorQuery {
  if (!isRecord(value) || Object.keys(value).some(key => !LIMIT_QUERY_KEYS.has(key))) return false
  if (typeof value.type !== 'string' || !isLimitMonitorType(value.type)) return false
  if (value.fields !== undefined && (!isRecord(value.fields) || Object.entries(value.fields).some(([key, item]) => !isLimitMonitorInputField(key) || typeof item !== 'string' || item.length > fileSearchValueLimit(key)))) return false
  return Number.isSafeInteger(value.pageIndex) && Number(value.pageIndex) >= 1 &&
    Number.isSafeInteger(value.pageSize) && Number(value.pageSize) >= 1 && Number(value.pageSize) <= 100 &&
    ['caseVolume', 'applicationNo', 'customerName', 'ctrlProcId'].every(key => optionalString(value[key]))
}

function isLimitRow(value: unknown): value is LimitMonitorRow {
  return isRecord(value) && ['procId', 'caseId', 'caseVolume', 'caseName', 'ctrlProc', 'customerName', 'appNo', 'docDate', 'intDueDate', 'cusDueDate', 'legalDueDate']
    .every(key => typeof value[key] === 'string')
}

function isLimitResult(value: unknown): value is LimitMonitorResult {
  return isRecord(value) && Array.isArray(value.items) && value.items.every(isLimitRow) &&
    Number.isSafeInteger(value.total) && Number(value.total) >= 0 &&
    Number.isSafeInteger(value.pageIndex) && Number(value.pageIndex) >= 1 &&
    Number.isSafeInteger(value.pageSize) && Number(value.pageSize) >= 1 &&
    Number.isSafeInteger(value.totalPages) && Number(value.totalPages) >= 0
}

export function isLimitMonitorApiResult(value: unknown): value is ApiResult<LimitMonitorResult> {
  return isApiResult(value, isLimitResult)
}

const FILING_QUERY_KEYS = new Set(['fields', 'displayValues', 'pageIndex', 'pageSize'])

function isFilingFieldMap(value: unknown, limit: (key: string) => number): boolean {
  return isRecord(value) && Object.keys(value).length <= 60 &&
    Object.entries(value).every(([key, item]) => isFilingSearchInputField(key) && typeof item === 'string' && item.length <= limit(key))
}

export function isFilingSearchQuery(value: unknown): value is FilingSearchQuery {
  if (!isRecord(value) || Object.keys(value).some(key => !FILING_QUERY_KEYS.has(key))) return false
  if (value.fields !== undefined && !isFilingFieldMap(value.fields, filingSearchValueLimit)) return false
  if (value.displayValues !== undefined && !isFilingFieldMap(value.displayValues, () => 200)) return false
  return Number.isSafeInteger(value.pageIndex) && Number(value.pageIndex) >= 1 &&
    Number.isSafeInteger(value.pageSize) && Number(value.pageSize) >= 1 && Number(value.pageSize) <= 100
}

const FILING_ROW_KEYS = [
  'filingId', 'caseId', 'procId', 'caseVolume', 'caseName', 'customerName',
  'customerCode', 'applyType', 'ctrlProc', 'intDueDate', 'filingDate', 'caseType',
  'branchDept', 'createUser', 'createTime', 'flowStatus', 'flowDirection', 'appNo', 'customerVolume',
  'appDate', 'caseStatus'
] as const

function isFilingRow(value: unknown): value is FilingSearchRow {
  return isRecord(value) && FILING_ROW_KEYS.every(key => typeof value[key] === 'string')
}

function isFilingResult(value: unknown): value is FilingSearchResult {
  return isRecord(value) && Array.isArray(value.items) && value.items.every(isFilingRow) &&
    Number.isSafeInteger(value.total) && Number(value.total) >= 0 &&
    Number.isSafeInteger(value.pageIndex) && Number(value.pageIndex) >= 1 &&
    Number.isSafeInteger(value.pageSize) && Number(value.pageSize) >= 1 &&
    Number.isSafeInteger(value.totalPages) && Number(value.totalPages) >= 0
}

export function isFilingSearchApiResult(value: unknown): value is ApiResult<FilingSearchResult> {
  return isApiResult(value, isFilingResult)
}

const FILING_FLOW_ROW_KEYS = ['nodeName', 'auditUserId', 'auditUserName', 'auditType', 'auditTime', 'remark'] as const

function isFilingFlowRow(value: unknown): value is FilingFlowRow {
  return isRecord(value) && FILING_FLOW_ROW_KEYS.every(key => typeof value[key] === 'string' && value[key].length <= 500)
}

export function isFilingFlowApiResult(value: unknown): value is ApiResult<FilingFlowRow[]> {
  return isApiResult(value, (data): data is FilingFlowRow[] =>
    Array.isArray(data) && data.length <= 500 && data.every(isFilingFlowRow))
}

const FILING_USER_KEYS = ['userId', 'cnName', 'deptFullName', 'email', 'tel'] as const

function isFilingUser(value: unknown): value is FilingUser {
  return isRecord(value) && FILING_USER_KEYS.every(key => typeof value[key] === 'string' && value[key].length <= 300)
}

export function isFilingUserApiResult(value: unknown): value is ApiResult<FilingUser> {
  return isApiResult(value, isFilingUser)
}

const MAIL_PROCESS_KEYS = new Set(['kind', 'searchKey', 'pageIndex', 'pageSize'])

export function isMailProcessQuery(value: unknown): value is ProcessListQuery {
  if (!isRecord(value) || Object.keys(value).some(key => !MAIL_PROCESS_KEYS.has(key))) return false
  return isProcessKind(value.kind) && typeof value.searchKey === 'string' && value.searchKey.length <= 200 &&
    Number.isSafeInteger(value.pageIndex) && Number(value.pageIndex) >= 1 &&
    Number.isSafeInteger(value.pageSize) && Number(value.pageSize) >= 1 && Number(value.pageSize) <= 100
}

function isProcessListRow(value: unknown, kind: ProcessListQuery['kind']): value is ProcessListRow {
  if (!isRecord(value) || typeof value.id !== 'string' || !isRecord(value.cells)) return false
  if (Object.keys(value).some(key => key !== 'id' && key !== 'cells' && key !== 'open')) return false
  if (value.open !== null && !isProcessOpenTarget(value.open)) return false
  if (isRecord(value.open) && value.open.kind !== kind) return false
  const columns = PROCESS_SPECS[kind].columns
  const cells = value.cells
  return Object.keys(cells).length === columns.length && columns.every(column => typeof cells[column.key] === 'string')
}

function isMailProcessResult(value: unknown): value is ProcessListResult {
  if (!isRecord(value) || !isProcessKind(value.kind)) return false
  const kind = value.kind
  return Array.isArray(value.items) && value.items.every(item => isProcessListRow(item, kind)) &&
    Number.isSafeInteger(value.total) && Number(value.total) >= 0 &&
    Number.isSafeInteger(value.pageIndex) && Number(value.pageIndex) >= 1 &&
    Number.isSafeInteger(value.pageSize) && Number(value.pageSize) >= 1 &&
    Number.isSafeInteger(value.totalPages) && Number(value.totalPages) >= 0 &&
    Object.keys(value).every(key => ['kind', 'items', 'total', 'pageIndex', 'pageSize', 'totalPages'].includes(key))
}

export function isMailProcessApiResult(value: unknown): value is ApiResult<ProcessListResult> {
  return isApiResult(value, isMailProcessResult)
}

function isHistoryOption(value: unknown): value is HistoryQueryOption {
  return isRecord(value) && typeof value.id === 'string' && typeof value.name === 'string' && value.source === 'easy'
}

function isHistoryDetail(value: unknown): value is HistoryQueryDetail {
  return isRecord(value) && typeof value.id === 'string' && typeof value.name === 'string' && typeof value.queryXml === 'string'
}

export function isHistoryListResult(value: unknown): value is ApiResult<HistoryQueryOption[]> {
  return isApiResult(value, (data): data is HistoryQueryOption[] => Array.isArray(data) && data.every(isHistoryOption))
}

export function isHistoryDetailResult(value: unknown): value is ApiResult<HistoryQueryDetail> {
  return isApiResult(value, isHistoryDetail)
}

export function isHistorySaveResult(value: unknown): value is ApiResult<{ saved: true }> {
  return isApiResult(value, (data): data is { saved: true } => isRecord(data) && data.saved === true && Object.keys(data).length === 1)
}

export function isHistoryDeleteResult(value: unknown): value is ApiResult<{ deleted: true }> {
  return isApiResult(value, (data): data is { deleted: true } => isRecord(data) && data.deleted === true && Object.keys(data).length === 1)
}

function isFileTempNameRow(value: unknown): value is FileTempNameRow {
  return isRecord(value) && typeof value.id === 'string' && isQueryGuid(value.id) &&
    typeof value.tempName === 'string' && value.tempName.length > 0 && value.tempName.length <= 80 &&
    typeof value.newFilename === 'string' && value.newFilename.length > 0 && value.newFilename.length <= 2000 &&
    typeof value.fileNameType === 'string' && value.fileNameType.length > 0 && value.fileNameType.length <= 500 &&
    Object.keys(value).length === 4
}

export function isFileTempNamesResult(value: unknown): value is ApiResult<FileTempNameList> {
  return isApiResult(value, (data): data is FileTempNameList =>
    isRecord(data) && Array.isArray(data.templates) && data.templates.length <= 500 &&
    data.templates.every(isFileTempNameRow) && Object.keys(data).length === 1)
}

function isCustomerListSnapshot(value: Record<string, unknown>): boolean {
  if (value.kind !== 'customerList' || !Array.isArray(value.customers) || value.customers.length > 50_000) return false
  const keys = Object.keys(value)
  if (keys.length !== 2 && !(keys.length === 3 && value.takenAt !== undefined && typeof value.takenAt === 'string' && value.takenAt.length <= 40)) return false
  return value.customers.every(item => isRecord(item) && Object.keys(item).length === 2 &&
    typeof item.id === 'string' && isQueryGuid(item.id) &&
    typeof item.name === 'string' && item.name.trim() === item.name && item.name.length > 0 && item.name.length <= 200)
}

function isDictionarySnapshot(value: unknown): value is DictionarySnapshot {
  return isRecord(value) && (value.kind === 'basic' || value.kind === 'flow' || value.kind === 'fileType' ||
    value.kind === 'fieldColumn' || value.kind === 'listColumn' || value.kind === 'mailType' || value.kind === 'reviewer' || value.kind === 'picker' || value.kind === 'mailSet' || value.kind === 'signature' ||
    isCustomerListSnapshot(value))
}

export function isDictionaryResult(value: unknown): value is ApiResult<DictionarySnapshot> {
  return isApiResult(value, isDictionarySnapshot)
}

function isBoundedText(value: unknown, limit: number): value is string {
  // eslint-disable-next-line no-control-regex -- 存量豁免：有意匹配控制字符（文件名与输入清洗）
  return typeof value === 'string' && value.length <= limit && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)
}

function isVolumeToken(value: unknown): value is string {
  // eslint-disable-next-line no-control-regex -- 存量豁免：有意匹配控制字符（文件名与输入清洗）
  return typeof value === 'string' && value.length >= 1 && value.length <= 80 && !/[\u0000-\u001f<>]/.test(value)
}

export function isVolumeList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length >= 1 && value.length <= 300 && value.every(isVolumeToken)
}

function isContactRow(value: unknown): boolean {
  return isRecord(value) && Object.keys(value).length === 3 &&
    isVolumeToken(value.volume) && isBoundedText(value.tech, 80) && isBoundedText(value.email, 200)
}

function isCaseContactExport(value: unknown): value is CaseContactExport {
  if (!isRecord(value) || Object.keys(value).length !== 3) return false
  if (!Array.isArray(value.rows) || !Array.isArray(value.unmatched) || !Array.isArray(value.failed)) return false
  if (value.rows.length > 300 || value.unmatched.length > 300 || value.failed.length > 300) return false
  return value.rows.every(isContactRow) && value.unmatched.every(isVolumeToken) && value.failed.every(isVolumeToken)
}

export function isCaseContactResult(value: unknown): value is ApiResult<CaseContactExport> {
  return isApiResult(value, isCaseContactExport)
}

function isFeeSearchResult(value: unknown): value is FeeSearchResult {
  return isRecord(value) && Array.isArray(value.rows) && typeof value.total === 'number'
}

export function isFeeSearchApiResult(value: unknown): value is ApiResult<FeeSearchResult> {
  return isApiResult(value, isFeeSearchResult)
}

function isPatentSearchResult(value: unknown): value is PatentSearchResult {
  return isRecord(value) && Array.isArray(value.rows) && typeof value.total === 'number'
}

export function isPatentSearchApiResult(value: unknown): value is ApiResult<PatentSearchResult> {
  return isApiResult(value, isPatentSearchResult)
}

const NOTICE_TABS = new Set<string>(['import', 'download', 'cert', 'replay', 'hand', 'handHis', 'nolaiuto', 'handExcel'])
const READONLY_NOTICE_ACTIONS = new Set<string>([
  'refreshCounts',
  'checkReplayAnalysis',
  'importCheck',
  'getNoticeDetail',
  'searchNoticeCases',
  'getCaseMeta',
  'getAppNoFiles',
  'checkCpcUserStatus',
  'getCpcTzsUser',
  'getUploadProcessList',
  'getUploadProcessDetailList',
  'openEasyNoticeTab'
])

export function isNoticeTabId(value: unknown): value is NoticeTabId {
  return typeof value === 'string' && NOTICE_TABS.has(value)
}

function isNoticePagination(query: Record<string, unknown>): boolean {
  return (
    Number.isSafeInteger(query.pageIndex) &&
    Number(query.pageIndex) >= 1 &&
    Number.isSafeInteger(query.pageSize) &&
    Number(query.pageSize) >= 1 &&
    Number(query.pageSize) <= 200
  )
}

export function isNoticeSearchRequest(value: unknown): value is NoticeSearchRequest {
  if (!isRecord(value) || !isNoticeTabId(value.tab) || !isRecord(value.query)) return false
  if (!isNoticePagination(value.query)) return false
  if (value.timeoutMs !== undefined && fileSearchTimeoutMs(value.timeoutMs) !== value.timeoutMs) return false
  return Object.keys(value).every(k => k === 'tab' || k === 'query' || k === 'timeoutMs')
}

export function isNoticeActionRequest(value: unknown): value is NoticeActionRequest {
  return isRecord(value) && typeof value.action === 'string' && value.action.length > 0 && value.action.length <= 60
}

export function isWriteNoticeAction(value: unknown): boolean {
  if (!isNoticeActionRequest(value)) return false
  return !READONLY_NOTICE_ACTIONS.has(value.action)
}

export function isNoticeExportRequest(value: unknown): value is NoticeExportRequest {
  if (!isRecord(value)) return false
  if (value.tab !== 'import' && value.tab !== 'download' && value.tab !== 'cert' && value.tab !== 'replay') return false
  if (!isRecord(value.query)) return false
  if (value.columns !== undefined) {
    if (
      !Array.isArray(value.columns) ||
      value.columns.length > 300 ||
      !value.columns.every(c => isRecord(c) && typeof c.value === 'string' && typeof c.text === 'string')
    ) {
      return false
    }
  }
  if (value.accountLabel !== undefined && (typeof value.accountLabel !== 'string' || value.accountLabel.length > 200)) return false
  if (value.timeoutMs !== undefined && fileSearchTimeoutMs(value.timeoutMs) !== value.timeoutMs) return false
  if (value.delivery !== undefined && value.delivery !== 'download' && value.delivery !== 'inline') return false
  return Object.keys(value).every(
    k => k === 'tab' || k === 'query' || k === 'columns' || k === 'accountLabel' || k === 'timeoutMs' || k === 'delivery'
  )
}

export function isNoticeExcelUploadRequest(value: unknown): value is NoticeExcelUploadRequest {
  return (
    isRecord(value) &&
    typeof value.fileName === 'string' &&
    value.fileName.trim().length > 0 &&
    value.fileName.length <= 260 &&
    typeof value.mimeType === 'string' &&
    value.mimeType.length <= 200 &&
    typeof value.base64 === 'string' &&
    value.base64.length > 0 &&
    value.base64.length <= 25_000_000 &&
    Object.keys(value).length === 3
  )
}

function isNoticeSearchResult(value: unknown): value is NoticeSearchResult {
  return isRecord(value) && isNoticeTabId(value.tab) && Array.isArray(value.rows) && typeof value.total === 'number'
}

export function isNoticeSearchApiResult(value: unknown): value is ApiResult<NoticeSearchResult> {
  return isApiResult(value, isNoticeSearchResult)
}

export function isFeeReduceInspectPayload(value: unknown): value is { caseVolumes: string[] } {
  return (
    isRecord(value) &&
    Array.isArray(value.caseVolumes) &&
    value.caseVolumes.length > 0 &&
    value.caseVolumes.length <= 2000 &&
    value.caseVolumes.every(v => typeof v === 'string' && v.trim().length > 0 && v.length <= 200)
  )
}

export function isFeeReduceSubmitPayload(value: unknown): value is FeeReduceSubmitRequest {
  if (!isRecord(value)) return false
  if (typeof value.caseVolume !== 'string' || !value.caseVolume.trim() || value.caseVolume.length > 80) return false
  if (typeof value.caseId !== 'string' || !isQueryGuid(value.caseId)) return false
  if (typeof value.procId !== 'string' || !isQueryGuid(value.procId)) return false
  if (value.oaName !== undefined && (typeof value.oaName !== 'string' || value.oaName.length > 200)) return false
  if (value.remark !== undefined && (typeof value.remark !== 'string' || value.remark.length > 200)) return false
  if (value.reviewerStrategy !== undefined && value.reviewerStrategy !== 'first' && value.reviewerStrategy !== 'least_busy' && value.reviewerStrategy !== 'specific') {
    return false
  }
  if (value.defaultReviewerId !== undefined && value.defaultReviewerId !== '' && (typeof value.defaultReviewerId !== 'string' || !isQueryGuid(value.defaultReviewerId))) {
    return false
  }
  if (value.overrideReviewerId !== undefined && value.overrideReviewerId !== '' && (typeof value.overrideReviewerId !== 'string' || !isQueryGuid(value.overrideReviewerId))) {
    return false
  }
  if (value.resumeFilingId !== undefined && value.resumeFilingId !== '' && (typeof value.resumeFilingId !== 'string' || !isQueryGuid(value.resumeFilingId))) {
    return false
  }
  return true
}

function isFeeReduceInspectResult(value: unknown): value is FeeReduceInspectResult {
  return isRecord(value) && Array.isArray(value.items)
}

export function isFeeReduceInspectApiResult(value: unknown): value is ApiResult<FeeReduceInspectResult> {
  return isApiResult(value, isFeeReduceInspectResult)
}

function isFeeReduceReviewersResult(value: unknown): value is FeeReduceReviewersResult {
  return isRecord(value) && Array.isArray(value.reviewers) && typeof value.nodeName === 'string'
}

export function isFeeReduceReviewersApiResult(value: unknown): value is ApiResult<FeeReduceReviewersResult> {
  return isApiResult(value, isFeeReduceReviewersResult)
}

function isFeeReduceSubmitResult(value: unknown): value is FeeReduceSubmitResult {
  if (!isRecord(value) || typeof value.caseId !== 'string') return false
  if (value.outcome === 'already_completed') {
    return typeof value.caseVolume === 'string' && typeof value.procId === 'string' &&
      (value.procStatus === '完成' || value.procStatus === '递交中') && typeof value.message === 'string'
  }
  return (value.outcome === undefined || value.outcome === 'submitted') && typeof value.filingId === 'string'
}

export function isFeeReduceSubmitApiResult(value: unknown): value is ApiResult<FeeReduceSubmitResult> {
  return isApiResult(value, isFeeReduceSubmitResult)
}

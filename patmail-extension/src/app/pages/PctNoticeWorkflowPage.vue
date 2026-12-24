<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch, type DirectiveBinding, type ObjectDirective } from 'vue'
import ThemeSelect from '../../shell/components/ThemeSelect.vue'
import TreeOptionSelect from '../../shell/components/TreeOptionSelect.vue'
import WDatePicker from '../../shell/components/WDatePicker.vue'
import { useFitColumns, type FitColumnDefinition } from '../../shell/use-fit-columns'
import { isEasyOrigin } from '../../api/config'
import {
  NOTICE_ORDERBY_OPTIONS,
  NOTICE_REPLAY_APPLY_TYPE_OPTIONS,
  NOTICE_UNGET_STATUS_OPTIONS,
  NOTICE_YES_NO_OPTIONS,
  createDefaultNoticeDownloadQuery,
  createDefaultNoticeImportQuery,
  createDefaultNoticeReplayQuery
} from '../../api/notice-params'
import type {
  NoticeDownloadQuery,
  NoticeImportQuery,
  NoticeInitData,
  NoticeReplayQuery
} from '../../api/notice-types'
import { downloadXlsxSheets } from '../../customer/xlsx-table'
import { isQueryGuid } from '../../query/query-validator'
import { createRecoveryClient } from '../../recovery/client'
import type { TreeOption } from '../../query/option-tree'
import { isRecord } from '../../shared/guards'
import { tabOrigin } from '../../shared/connection'
import { isPctReplayHold, isPctReplayQueueWait, isPctReplayRetryLimit, PCT_REPLAY_QUEUE_WAIT_DEFAULT, PCT_REPLAY_QUEUE_WAIT_MINUTES, PCT_REPLAY_RETRY_LIMIT, PCT_REPLAY_RETRY_MAX, PCT_SAME_OPERATOR_REQUIRED, samePctNoticeOperator, type PctReplayHold } from '../../shared/pct-notice-run'
import { MessageType, type DualSystemStatusSnapshot, type MessageBridge } from '../../shared/message'
import type { CustomerMode } from '../../settings/customer-mode'
import { confirmDialog, infoDialog } from '../dialog'
import { useWorkspace } from '../composables/useWorkspace'
import {
  checkDualEasySystems,
  createWorkflowBridge,
  openDualEasyLogin
} from '../services/full-page-bridge'
import {
  buildUnimportedUnionSheet,
  type MergedReplayCheckRecord
} from '../../workflow/pct-notice-excel'
import {
  buildPctImportAudit,
  choosePctImportOwners,
  choosePctRematchTargets,
  confirmPctImportClaims,
  eligiblePctImportRows,
  enrichReplayHolds,
  filterPctEntriesForReplayHolds,
  matchPctImportRows,
  pctImportApplication,
  narrowPctImportEntries,
  type PctImportClaim,
  type PctImportEntry
} from '../../workflow/pct-notice-import-plan'
import {
  adaptImportQueryForSystem,
  buildStep1UnionResult,
  createInitialSystemPipelineProgress,
  exportReplayUnimportedForSystem,
  mergeCpcAccounts,
  pctInternationalApplication,
  PctSessionProbeUnavailable,
  readPctCaseCatalog,
  readPctCompletedImportIds,
  readPctCompletedImportRows,
  runStep1ExportUnimportedUnion,
  runSystemParallelPipeline,
  searchPctImportCandidates,
  sendNoticeAction,
  waitForRetry,
  type PctNoticeStepStatus,
  type Step1SystemExport,
  type Step1UnionResult,
  type SystemPipelineProgress,
  type UnifiedCpcAccount
} from '../../workflow/pct-notice-runner'

const props = withDefaults(
  defineProps<{
    embedded?: boolean
    isActive?: boolean
  }>(),
  { embedded: false, isActive: true }
)

defineEmits<{
  back: []
}>()

const STORAGE_KEY = 'patmail.pctNoticeWorkflow.params.v1'
const DEFAULT_ACCOUNT_KEYS = ['44287', '44542']
const SYSTEM_MODES = ['large', 'sme'] as const

const largeBridge: MessageBridge = createWorkflowBridge('pct-notice', 'large')
const smeBridge: MessageBridge = createWorkflowBridge('pct-notice', 'sme')
const { connection } = useWorkspace()

const checkingSystems = ref(false)
const dualStatus = ref<DualSystemStatusSnapshot | null>(null)
const largeInit = ref<NoticeInitData | null>(null)
const smeInit = ref<NoticeInitData | null>(null)
const loadingInit = ref(false)
const initError = ref('')

const syncDownloadDateWithReplay = ref(true)
const useCurrentAssayer = ref(false)
const selectedAccountKeys = ref<string[]>([...DEFAULT_ACCOUNT_KEYS])
const replayQueueWaitMinutes = ref<number>(PCT_REPLAY_QUEUE_WAIT_DEFAULT)
const replayRetryLimit = ref(PCT_REPLAY_RETRY_LIMIT)
const replayQueueWaitOptions = PCT_REPLAY_QUEUE_WAIT_MINUTES.map(value => ({ value, label: `${value} 分钟` }))
const replayRetryOptions = Array.from({ length: PCT_REPLAY_RETRY_MAX + 1 }, (_, value) => ({
  value, label: value ? `${value} 次` : '关闭'
}))

const defaultReplay = createDefaultNoticeReplayQuery()
const replayQuery = reactive<Omit<NoticeReplayQuery, 'account' | 'pageIndex' | 'pageSize'>>({
  applyType: '2',
  applyNo: defaultReplay.applyNo,
  caseName: defaultReplay.caseName,
  noticeName: defaultReplay.noticeName,
  xlh: defaultReplay.xlh,
  startTime: defaultReplay.startTime,
  endTime: defaultReplay.endTime
})

const defaultDownload = createDefaultNoticeDownloadQuery()
const downloadQuery = reactive<Omit<NoticeDownloadQuery, 'account' | 'pageIndex' | 'pageSize'>>({
  casename: defaultDownload.casename,
  appno: defaultDownload.appno,
  startTime: defaultDownload.startTime,
  endTime: defaultDownload.endTime,
  status: 'unprocess'
})

const defaultImport = createDefaultNoticeImportQuery()
const importQuery = reactive<Omit<NoticeImportQuery, 'pageIndex' | 'pageSize'>>({
  ...defaultImport,
  status: '0'
})

const recovery = createRecoveryClient()
type CloseRules = { closeCaseRule: string; closeCaseImportNotice: string }
type PctBatch = {
  id: string
  accounts: UnifiedCpcAccount[]
  replay: typeof replayQuery
  download: typeof downloadQuery
  importNotice: typeof importQuery
  smeImportNotice: typeof importQuery
  largeRules: CloseRules
  smeRules: CloseRules
  exportDispatched: boolean
  exports?: Partial<Record<CustomerMode, Step1SystemExport>>
  importEntries?: PctImportEntry[]
  importClaims?: PctImportClaim[]
  completedReceiptKeys?: string[]
  partialReplayHolds?: Record<CustomerMode, PctReplayHold[]>
  importRound1Done?: boolean
  importReviewBlocked?: boolean
  deferredImports?: Record<CustomerMode, number>
  rematchTargets?: Record<CustomerMode, string[]>
  finished?: boolean
  updatedAt?: number
  progress?: { step1Status: PctNoticeStepStatus; step1Detail: string; step1Logs?: string[]; error?: string;
    large: SystemPipelineProgress; sme: SystemPipelineProgress }
}
const LOG_LIMIT = 80
const savedBatch = ref<PctBatch | null>(null)
const canResumeBatch = computed(() => Boolean(savedBatch.value && !savedBatch.value.finished))
const importReviewBlocked = computed(() => savedBatch.value?.importReviewBlocked === true)
const starting = ref(false)
let disposed = false
let restoredScope: string | null = null

function batchScope(snap: DualSystemStatusSnapshot): string {
  return JSON.stringify(['pct-notice-batch', snap.large.origin, snap.large.operatorId.toLowerCase(),
    snap.sme.origin, snap.sme.operatorId.toLowerCase()])
}

function exportScope(snap: DualSystemStatusSnapshot): string {
  return `${batchScope(snap)}:export`
}

function savedLogs(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((line): line is string => typeof line === 'string').slice(-LOG_LIMIT).map(line => line.slice(0, 500)) : []
}

function isSavedUnion(value: unknown): value is Step1UnionResult {
  return isRecord(value) && isRecord(value.large) && isRecord(value.sme) && Array.isArray(value.mergedRows) &&
    value.mergedRows.every((row: unknown) => isRecord(row) && Array.isArray(row.systems) &&
      row.systems.every((mode: unknown) => mode === 'large' || mode === 'sme') && Array.isArray(row.accountLabels) &&
      row.accountLabels.every((label: unknown) => typeof label === 'string') &&
      ['key', 'noticeName', 'fawenxlh', 'postDate', 'applyNo', 'caseName', 'account', 'importStatus']
        .every(field => typeof row[field] === 'string') &&
      (row.crossSystemStatus === undefined || typeof row.crossSystemStatus === 'string'))
}

function matchesQuery<T extends object>(value: unknown, shape: T): value is T {
  return isRecord(value) && Object.keys(value).length === Object.keys(shape).length &&
    Object.entries(shape).every(([key, expected]) => typeof value[key] === typeof expected)
}

function isSavedSystemProgress(value: unknown, mode: CustomerMode): value is SystemPipelineProgress {
  if (!isRecord(value)) return false
  const { deferredDeleteCount, ...base } = value
  return (deferredDeleteCount === undefined || typeof deferredDeleteCount === 'number' &&
    Number.isSafeInteger(deferredDeleteCount) && deferredDeleteCount >= 0) &&
    matchesQuery(base, createInitialSystemPipelineProgress(mode)) && base.mode === mode && Array.isArray(base.logs)
}

function closeRules(data: NoticeInitData | null): CloseRules {
  return { closeCaseRule: data?.closeCaseRule ?? '1', closeCaseImportNotice: data?.closeCaseImportNotice ?? '0' }
}

function isSavedSystemExport(value: unknown, mode: CustomerMode): value is Step1SystemExport {
  const validRecords = (rows: unknown): boolean => Array.isArray(rows) && rows.every((row: unknown) =>
    isRecord(row) && row.system === mode &&
    ['accountLabel', 'noticeName', 'fawenxlh', 'postDate', 'applyNo', 'caseName', 'account', 'importStatus']
      .every(field => typeof row[field] === 'string'))
  return isRecord(value) && isRecord(value.summary) && typeof value.summary.exportedRows === 'number' &&
    typeof value.summary.unimportedRows === 'number' && Array.isArray(value.summary.accountResults) &&
    validRecords(value.records) && (value.auditRecords === undefined ||
      (validRecords(value.auditRecords) && (value.auditRecords as unknown[]).length === value.summary.exportedRows))
}

function isSavedImportEntry(value: unknown): value is PctImportEntry {
  return isRecord(value) && typeof value.key === 'string' && typeof value.serial === 'string' &&
    Array.isArray(value.fallbacks) && value.fallbacks.every(fallback => typeof fallback === 'string') &&
    Array.isArray(value.systems) && value.systems.length === 1 && (value.systems[0] === 'large' || value.systems[0] === 'sme')
}

function isSavedImportClaim(value: unknown): value is PctImportClaim {
  return isRecord(value) && typeof value.key === 'string' && typeof value.oaId === 'string' &&
    (value.mode === 'large' || value.mode === 'sme') && (value.round === 1 || value.round === 2) &&
    (value.action === 'importNotice' || value.action === 'importCloseCase') && typeof value.confirmed === 'boolean' &&
    (value.confirmedFromReadback === undefined || value.confirmedFromReadback === true && value.confirmed === true)
}

async function readSavedBatch(snap: DualSystemStatusSnapshot): Promise<PctBatch | null> {
  const value = await recovery.get('workflow-desk', batchScope(snap))
  if (!value || (isRecord(value) && value.forgotten === true)) return null
  if (!isRecord(value) || typeof value.id !== 'string' || !isQueryGuid(value.id) ||
      typeof value.exportDispatched !== 'boolean' || !Array.isArray(value.accounts) || !value.accounts.length ||
      !value.accounts.every((account: unknown): account is UnifiedCpcAccount => isRecord(account) &&
        typeof account.key === 'string' && typeof account.label === 'string' &&
        (account.largeId === undefined || typeof account.largeId === 'string') &&
        (account.smeId === undefined || typeof account.smeId === 'string') &&
        Boolean(account.largeId || account.smeId)) ||
      !matchesQuery(value.replay, replayQuery) || !matchesQuery(value.download, downloadQuery) ||
      !matchesQuery(value.importNotice, importQuery) || value.importNotice.status !== '0' ||
      !matchesQuery(value.smeImportNotice, importQuery) || value.smeImportNotice.status !== '0' ||
      !matchesQuery(value.largeRules, closeRules(null)) || !matchesQuery(value.smeRules, closeRules(null))) {
    throw new Error('PCT 批次恢复记录无效，请核对上一次执行。')
  }
  const progress = isRecord(value.progress) ? value.progress : undefined
  const exports: PctBatch['exports'] = {}
  if (isRecord(value.exports)) {
    for (const mode of SYSTEM_MODES) {
      const saved = value.exports[mode]
      if (saved === undefined) continue
      if (!isSavedSystemExport(saved, mode)) throw new Error('PCT 清单恢复记录无效，请核对上一次执行。')
      exports[mode] = saved
    }
  }
  const entries = value.importEntries
  const claims = value.importClaims
  const holds = value.partialReplayHolds
  if ((entries !== undefined && (!Array.isArray(entries) || !entries.every(isSavedImportEntry))) ||
      (claims !== undefined && (!Array.isArray(claims) || !claims.every(isSavedImportClaim) ||
        !claims.every(claim => entries?.some(entry => entry.key === claim.key && entry.systems[0] === claim.mode))))) {
    throw new Error('PCT 导入计划恢复记录无效，请核对上一次执行。')
  }
  if (holds !== undefined && (!isRecord(holds) || !Array.isArray(holds.large) || !holds.large.every(isPctReplayHold) ||
      !Array.isArray(holds.sme) || !holds.sme.every(isPctReplayHold))) {
    throw new Error('PCT 待核验记录不完整，请核对上一次执行。')
  }
  return { id: value.id, exportDispatched: value.exportDispatched, accounts: value.accounts,
    exports, importEntries: entries, importClaims: claims, importRound1Done: value.importRound1Done === true,
    completedReceiptKeys: Array.isArray(value.completedReceiptKeys)
      ? value.completedReceiptKeys.filter((key): key is string => typeof key === 'string') : undefined,
    partialReplayHolds: holds as PctBatch['partialReplayHolds'],
    importReviewBlocked: value.importReviewBlocked === true || value.importsCompleteWithHolds === true,
    deferredImports: isRecord(value.deferredImports) && typeof value.deferredImports.large === 'number' &&
      typeof value.deferredImports.sme === 'number' ? { large: value.deferredImports.large, sme: value.deferredImports.sme } : undefined,
    updatedAt: typeof value.updatedAt === 'number' ? value.updatedAt : undefined,
    finished: value.finished === true,
    replay: value.replay, download: value.download, importNotice: value.importNotice,
    smeImportNotice: value.smeImportNotice, largeRules: value.largeRules, smeRules: value.smeRules,
    progress: progress && typeof progress.step1Status === 'string' && typeof progress.step1Detail === 'string' &&
      isSavedSystemProgress(progress.large, 'large') && isSavedSystemProgress(progress.sme, 'sme')
      ? progress as PctBatch['progress'] : undefined }
}

function loadSavedParams(): void {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (isPctReplayQueueWait(parsed.replayQueueWaitMinutes)) replayQueueWaitMinutes.value = parsed.replayQueueWaitMinutes
    if (isPctReplayRetryLimit(parsed.replayRetryLimit)) replayRetryLimit.value = parsed.replayRetryLimit
    if (Array.isArray(parsed.selectedAccountKeys)) {
      selectedAccountKeys.value = parsed.selectedAccountKeys.filter((v): v is string => typeof v === 'string')
    }
    if (typeof parsed.syncDownloadDateWithReplay === 'boolean') {
      syncDownloadDateWithReplay.value = parsed.syncDownloadDateWithReplay
    }
    useCurrentAssayer.value = parsed.useCurrentAssayer === true
    if (parsed.replayQuery && typeof parsed.replayQuery === 'object') {
      Object.assign(replayQuery, parsed.replayQuery)
    }
    if (parsed.downloadQuery && typeof parsed.downloadQuery === 'object') {
      Object.assign(downloadQuery, parsed.downloadQuery)
    }
    if (parsed.importQuery && typeof parsed.importQuery === 'object') {
      const savedAssayer = isRecord(parsed.importQuery) && typeof parsed.importQuery.assayer === 'string'
        ? parsed.importQuery.assayer.split(',').map(id => id.trim()).filter(Boolean) : []
      Object.assign(importQuery, parsed.importQuery, {
        status: '0', assayer: savedAssayer.every(isQueryGuid) ? savedAssayer.join(',') : ''
      })
    }
  } catch { /* ignore */ }
}

function saveParams(): void {
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        selectedAccountKeys: selectedAccountKeys.value,
        replayQueueWaitMinutes: replayQueueWaitMinutes.value,
        replayRetryLimit: replayRetryLimit.value,
        syncDownloadDateWithReplay: syncDownloadDateWithReplay.value,
        useCurrentAssayer: useCurrentAssayer.value,
        replayQuery: { ...replayQuery },
        downloadQuery: { ...downloadQuery },
        importQuery: { ...importQuery, status: '0' }
      })
    )
  } catch { /* ignore */ }
}

loadSavedParams()
watch([selectedAccountKeys, syncDownloadDateWithReplay, useCurrentAssayer, replayQuery, downloadQuery, importQuery,
  replayQueueWaitMinutes, replayRetryLimit], saveParams, { deep: true })

watch(
  [() => replayQuery.startTime, () => replayQuery.endTime, syncDownloadDateWithReplay],
  ([start, end, synced]) => {
    if (!synced) return
    downloadQuery.startTime = start
    downloadQuery.endTime = end
    importQuery.post_date_s = start
    importQuery.post_date_e = end
  },
  { immediate: true }
)

const unifiedAccounts = computed<UnifiedCpcAccount[]>(() =>
  mergeCpcAccounts(largeInit.value?.cpcAccounts ?? [], smeInit.value?.cpcAccounts ?? [])
)

const selectedAccounts = computed(() => {
  const picked = new Set(selectedAccountKeys.value)
  return unifiedAccounts.value.filter(acc => picked.has(acc.key))
})

const applyTypeOptions = computed(() => [
  { value: '', label: '全部申请类型' },
  ...(largeInit.value?.applyTypes ?? []).map(item => ({ value: item.value, label: item.label }))
])

const agencyOptions = computed(() => [
  { value: '', label: '全部代理机构' },
  ...(largeInit.value?.agencies ?? []).map(item => ({ value: item.value, label: item.label }))
])

const fileTypeTreeOptions = computed<TreeOption[]>(() =>
  (largeInit.value?.fileTypes ?? []).map(node => ({
    value: node.id,
    label: node.name,
    ...(node.parentId ? { parent: node.parentId } : {}),
    ...(node.selectable === false ? { selectable: false } : {})
  }))
)

const directionTreeOptions = computed<TreeOption[]>(() =>
  (largeInit.value?.directions ?? []).map(item => ({ value: item.value, label: item.label }))
)

const tagTreeOptions = computed<TreeOption[]>(() =>
  (largeInit.value?.applyTags ?? []).map(item => ({ value: item.value, label: item.label }))
)

const branchTreeOptions = computed<TreeOption[]>(() =>
  (largeInit.value?.branches ?? []).map(item => ({ value: item.value, label: item.label }))
)

const countryTreeOptions = computed<TreeOption[]>(() =>
  (largeInit.value?.countries ?? []).map(item => ({
    value: item.value,
    label: item.label,
    ...(item.parent ? { parent: item.parent } : {})
  }))
)

const userTreeOptions = computed<TreeOption[]>(() =>
  (largeInit.value?.users ?? []).map(node => ({
    value: node.id,
    label: node.name,
    ...(node.parentId ? { parent: node.parentId } : {}),
    ...(node.selectable === false ? { selectable: false } : {})
  }))
)

function treeStatus(list: readonly unknown[]): 'loading' | 'ready' | 'empty' {
  if (list.length > 0) return 'ready'
  if (loadingInit.value) return 'loading'
  return 'empty'
}

function toggleAccount(key: string, checked: boolean): void {
  const next = new Set(selectedAccountKeys.value)
  if (checked) next.add(key)
  else next.delete(key)
  selectedAccountKeys.value = [...next]
}

function selectAllAccounts(): void {
  selectedAccountKeys.value = unifiedAccounts.value.map(a => a.key)
}

function selectDefaultAccounts(): void {
  selectedAccountKeys.value = [...DEFAULT_ACCOUNT_KEYS]
}

function clearAllAccounts(): void {
  selectedAccountKeys.value = []
}

async function loadDualInit(force = false): Promise<void> {
  const snap = dualStatus.value
  if (!snap?.allReady) return
  const scope = batchScope(snap)
  if (!force && largeInit.value && smeInit.value) return
  loadingInit.value = true
  initError.value = ''
  try {
    const [largeRes, smeRes] = await Promise.all([
      largeBridge.request({ type: MessageType.LoadNoticeInit }),
      smeBridge.request({ type: MessageType.LoadNoticeInit })
    ])
    if (disposed || !dualStatus.value?.allReady || batchScope(dualStatus.value) !== scope) return
    if (largeRes.type === MessageType.LoadNoticeInitResult && largeRes.payload.ok) {
      largeInit.value = largeRes.payload.data
    } else {
      initError.value = largeRes.type === MessageType.Error
        ? `大客户字典加载失败：${largeRes.payload.message}`
        : '大客户字典加载失败。'
    }
    if (smeRes.type === MessageType.LoadNoticeInitResult && smeRes.payload.ok) {
      smeInit.value = smeRes.payload.data
    } else if (!initError.value) {
      initError.value = smeRes.type === MessageType.Error
        ? `中小客户字典加载失败：${smeRes.payload.message}`
        : '中小客户字典加载失败。'
    }
    if (!syncDownloadDateWithReplay.value && !downloadQuery.startTime && largeInit.value?.defaultTzsStartDate) {
      downloadQuery.startTime = largeInit.value.defaultTzsStartDate
    }
  } finally {
    loadingInit.value = false
  }
}

async function silentCheckDualSystems(): Promise<DualSystemStatusSnapshot | null> {
  if (checkingSystems.value || running.value || disposed) return null
  checkingSystems.value = true
  try {
    const snap = await checkDualEasySystems()
    if (disposed) return null
    const previous = dualStatus.value
    const scopeChanged = previous && (!snap || batchScope(previous) !== batchScope(snap))
    if (scopeChanged) {
      largeInit.value = null
      smeInit.value = null
    }
    dualStatus.value = snap
    if (snap?.allReady) {
      if (scopeChanged || !loadingInit.value) void loadDualInit(false)
      const scope = batchScope(snap)
      if (restoredScope !== scope) {
        if (restoredScope !== null) {
          savedBatch.value = null
          runError.value = ''
          restoreBatchProgress(null)
          restoredScope = null
        }
        const batch = await readSavedBatch(snap).catch((error: unknown) => {
          runError.value = error instanceof Error ? error.message : 'PCT 批次账本不可用。'
          return undefined
        })
        if (disposed) return null
        if (batch === undefined) return snap
        restoredScope = scope
        savedBatch.value = batch
        restoreBatchProgress(batch)
        if (!batch || batch.finished) {
          const standalone = await recovery.get('workflow-desk', exportScope(snap)).catch(() => null)
          if (disposed) return null
          if (!batch || (isRecord(standalone) && typeof standalone.at === 'number' && standalone.at > (batch.updatedAt ?? 0))) {
            restoreStandaloneExport(standalone)
          }
        }
      }
    } else if (scopeChanged) {
      restoredScope = null
      savedBatch.value = null
      restoreBatchProgress(null)
    }
    return snap
  } finally {
    checkingSystems.value = false
  }
}

async function openLogin(mode: CustomerMode): Promise<void> {
  await openDualEasyLogin(mode)
}

const running = ref(false)
const runError = ref('')
const step1Status = ref<PctNoticeStepStatus>('idle')
const step1Detail = ref('等待执行')
const step1Result = ref<Step1UnionResult | null>(null)
const step1Logs = ref<string[]>([])
const largeProgress = ref<SystemPipelineProgress>(createInitialSystemPipelineProgress('large'))
const smeProgress = ref<SystemPipelineProgress>(createInitialSystemPipelineProgress('sme'))

type LogPosition = readonly [active: boolean, length: number, lastLine: string | undefined]

function followLatestLog(element: HTMLElement, { value, oldValue }: DirectiveBinding<LogPosition>): void {
  if (value[0] && value.some((part, index) => part !== oldValue?.[index])) {
    element.scrollTop = element.scrollHeight
  }
}

const vFollowLog: ObjectDirective<HTMLElement, LogPosition> = { mounted: followLatestLog, updated: followLatestLog }
let activeController: AbortController | null = null
let activeRunId: string | null = null

let checkTimer: ReturnType<typeof setTimeout> | undefined
let checkPending = false
const checkBlocked = computed(() => checkingSystems.value || running.value || starting.value)
const browserTabs = typeof chrome === 'undefined' ? undefined : chrome.tabs

function flushSystemCheck(): void {
  if (!checkPending || !props.isActive || checkBlocked.value || disposed) return
  checkPending = false
  void silentCheckDualSystems()
}

function scheduleSystemCheck(): void {
  if (!props.isActive || disposed || checkTimer !== undefined) return
  checkTimer = setTimeout(() => {
    checkTimer = undefined
    checkPending = true
    flushSystemCheck()
  }, 200)
}

function onVisibilityChange(): void {
  if (document.visibilityState === 'visible') scheduleSystemCheck()
}

function onEasyTabRemoved(tabId: number): void {
  if (dualStatus.value?.large.tabId === tabId || dualStatus.value?.sme.tabId === tabId) scheduleSystemCheck()
}

const onEasyTabUpdated: Parameters<typeof chrome.tabs.onUpdated.addListener>[0] = (tabId, change, tab) => {
  if (change.status !== 'complete') return
  const origin = tabOrigin(tab.url)
  if (origin && isEasyOrigin(origin)) scheduleSystemCheck()
  else onEasyTabRemoved(tabId)
}

watch(checkBlocked, flushSystemCheck)
watch(() => props.isActive, active => {
  if (active) scheduleSystemCheck()
})
watch([
  () => connection.value.sessionStatus,
  () => connection.value.connectionVersion,
  () => connection.value.operatorId
], scheduleSystemCheck)

onMounted(() => {
  window.addEventListener('focus', scheduleSystemCheck)
  document.addEventListener('visibilitychange', onVisibilityChange)
  browserTabs?.onUpdated?.addListener(onEasyTabUpdated)
  browserTabs?.onRemoved?.addListener(onEasyTabRemoved)
  if (props.isActive) void silentCheckDualSystems()
})

function restoreBatchProgress(batch: PctBatch | null): void {
  const progress = batch?.progress
  const { large, sme } = batch?.exports ?? {}
  step1Result.value = large && sme ? buildStep1UnionResult(large, sme) : null
  step1Logs.value = savedLogs(progress?.step1Logs)
  if (batch || !dualStatus.value?.allReady) runError.value = typeof progress?.error === 'string' ? progress.error : ''
  if (!progress) {
    step1Status.value = 'idle'
    step1Detail.value = batch ? '上次批次已保存；阶段进度不可用，续办前将核验写入回执。' : '等待执行'
    largeProgress.value = createInitialSystemPipelineProgress('large')
    smeProgress.value = createInitialSystemPipelineProgress('sme')
    return
  }
  step1Status.value = progress.step1Status === 'running' ? 'paused' : progress.step1Status
  step1Detail.value = progress.step1Status === 'running' ? `页面刷新时中断：${progress.step1Detail}` : progress.step1Detail
  const restoreSystem = (saved: SystemPipelineProgress): SystemPipelineProgress => ({
    ...saved,
    logs: savedLogs(saved.logs),
    step4Status: saved.step4Status === 'running' ? 'paused' : saved.step4Status,
    step5Status: saved.step5Status === 'running' ? 'paused' : saved.step5Status,
    step6Status: saved.step6Status === 'running' || (saved.step6Status === 'done' && batch?.importReviewBlocked &&
      (batch.deferredImports === undefined || Boolean(batch.deferredImports[saved.mode]))) ? 'paused' : saved.step6Status,
    step4Detail: saved.step4Status === 'running' ? `页面刷新时中断：${saved.step4Detail}` : saved.step4Detail,
    step5Detail: saved.step5Status === 'running' ? `页面刷新时中断：${saved.step5Detail}` : saved.step5Detail,
    step6Detail: saved.step6Status === 'running' ? `页面刷新时中断：${saved.step6Detail}` : saved.step6Detail
      .replace(/ · 本批仍有 (\d+) 条未导入$/, ' · 双系统清单确认未导入 $1 条')
  })
  largeProgress.value = restoreSystem(progress.large)
  smeProgress.value = restoreSystem(progress.sme)
}

function restoreStandaloneExport(value: unknown): void {
  if (!isRecord(value) || typeof value.detail !== 'string' ||
      (value.status !== 'done' && value.status !== 'running' && value.status !== 'error')) return
  step1Status.value = value.status === 'running' ? 'paused' : value.status
  step1Detail.value = value.status === 'running' ? '独立导出在刷新时中断，可重新发起。' : value.detail
  step1Logs.value = savedLogs(value.logs)
  if (isSavedUnion(value.result)) step1Result.value = value.result
}

function snapshotProgress(): NonNullable<PctBatch['progress']> {
  return { step1Status: step1Status.value, step1Detail: step1Detail.value,
    step1Logs: savedLogs(step1Logs.value), error: runError.value,
    large: { ...largeProgress.value, logs: savedLogs(largeProgress.value.logs) },
    sme: { ...smeProgress.value, logs: savedLogs(smeProgress.value.logs) } }
}

function persistProgress(runId: string, scope: string, batch: PctBatch): void {
  if (activeRunId !== runId) return
  const next = { ...batch, updatedAt: Date.now(), progress: snapshotProgress() }
  if (JSON.stringify(savedBatch.value?.progress) === JSON.stringify(next.progress)) return
  savedBatch.value = next
  void recovery.put('workflow-desk', scope, next).catch(() => {
    if (activeRunId === runId) runError.value = '阶段进度未能写入恢复账本，刷新后将显示最后一次已保存的进度。'
  })
}

function saveBatchCheckpoint(scope: string, batch: PctBatch): Promise<void> {
  const next = { ...batch, updatedAt: Date.now(), progress: snapshotProgress() }
  savedBatch.value = next
  return recovery.put('workflow-desk', scope, next)
}

onBeforeUnmount(() => {
  disposed = true
  clearTimeout(checkTimer)
  window.removeEventListener('focus', scheduleSystemCheck)
  document.removeEventListener('visibilitychange', onVisibilityChange)
  browserTabs?.onUpdated?.removeListener(onEasyTabUpdated)
  browserTabs?.onRemoved?.removeListener(onEasyTabRemoved)
  activeRunId = null
  activeController?.abort()
})

const precheckOk = computed(() => Boolean(dualStatus.value?.allReady))
const operatorMatches = computed(() => {
  const snap = dualStatus.value
  return Boolean(snap?.allReady && samePctNoticeOperator(snap.large, snap.sme))
})
const analystTreeOptions = computed(() => {
  const snap = dualStatus.value
  const options = userTreeOptions.value
  if (!snap || !operatorMatches.value || options.some(option => option.value === snap.large.operatorId)) return options
  return [...options, { value: snap.large.operatorId,
    label: snap.large.displayName || snap.large.loginName || '当前分析人' }]
})
const selectedAssayer = computed(() => useCurrentAssayer.value && operatorMatches.value
  ? dualStatus.value?.large.operatorId ?? '' : importQuery.assayer)

function selectAssayer(value: string): void {
  const suggestedId = useCurrentAssayer.value ? dualStatus.value?.large.operatorId : undefined
  importQuery.assayer = suggestedId
    ? value.split(',').filter(id => id !== suggestedId).join(',')
    : value
  useCurrentAssayer.value = false
}

function resolveAssayers(snap: DualSystemStatusSnapshot): Record<CustomerMode, string> {
  if (useCurrentAssayer.value) return { large: snap.large.operatorId, sme: snap.sme.operatorId }
  const ids = [...new Set(importQuery.assayer.split(',').map(id => id.trim()).filter(Boolean))]
  const mapped = ids.map(id => {
    if (id === snap.large.operatorId) return snap.sme.operatorId
    const source = largeInit.value?.users.find(node => node.id === id && node.selectable !== false)
    const users = (smeInit.value?.users ?? []).filter(node => node.selectable !== false)
    const name = source?.name.normalize('NFKC').trim()
    const matches = name ? users.filter(node => node.name.normalize('NFKC').trim() === name) : []
    const target = source && (matches.find(node => node.id === source.id) ?? (matches.length === 1 ? matches[0] : undefined))
    if (!target) throw new Error(`无法在中小客户系统唯一匹配分析人员「${source?.name || '原选择'}」，请重新选择分析人员或清除筛选。`)
    return target.id
  })
  return { large: ids.join(','), sme: mapped.join(',') }
}
const writeOpen = computed(() => Boolean(dualStatus.value?.writeSwitchOpen))
const executionHint = computed(() => {
  if (starting.value || running.value) return ''
  if (checkingSystems.value) return '正在检查两套 EASY 会话。'
  if (!precheckOk.value) return '请先在步骤 1 确认两套 EASY 系统均在线。'
  if (!operatorMatches.value) return PCT_SAME_OPERATOR_REQUIRED
  if (!canResumeBatch.value && !selectedAccounts.value.length) return loadingInit.value
    ? '正在加载收文账号。'
    : '请至少勾选一个收文账号。'
  if (!writeOpen.value) return '只读模式下可导出清单。全流程需在「系统设置」开启写开关。'
  if (importReviewBlocked.value) return '批次还有分析回执或导入目标待处理，复核将沿用原批次。'
  if (canResumeBatch.value) return '有未完成的批次，续办沿用该批次的账号和查询条件。'
  return ''
})
const parallelStatus = computed<PctNoticeStepStatus>(() => {
  const channels = [largeProgress.value, smeProgress.value]
  const stages = channels.flatMap(channel => [channel.step4Status, channel.step5Status, channel.step6Status])
  if (running.value || stages.includes('running')) return 'running'
  if (stages.includes('error')) return 'error'
  if (!running.value && importReviewBlocked.value) return 'paused'
  if (stages.includes('paused')) return 'paused'
  if (channels.every(channel => channel.step6Status === 'done' || channel.step6Status === 'skipped')) return 'done'
  return 'idle'
})

const PREVIEW_PAGE_SIZE = 25
const previewPage = ref(1)
const previewTotal = computed(() => Math.min(step1Result.value?.mergedRows.length ?? 0, 200))
const previewPages = computed(() => Math.ceil(previewTotal.value / PREVIEW_PAGE_SIZE))
const previewRows = computed<MergedReplayCheckRecord[]>(() => {
  const start = (previewPage.value - 1) * PREVIEW_PAGE_SIZE
  return step1Result.value?.mergedRows.slice(start, Math.min(start + PREVIEW_PAGE_SIZE, previewTotal.value)) ?? []
})
const previewSheet = computed(() => buildUnimportedUnionSheet(previewRows.value))
const previewTableHost = ref<HTMLElement | null>(null)
watch(step1Result, () => { previewPage.value = 1 })
watch(previewPage, () => {
  if (previewTableHost.value) previewTableHost.value.scrollTop = 0
}, { flush: 'post' })
const { colWidths: previewWidths, tableStyle: previewTableStyle } = useFitColumns({
  host: previewTableHost,
  watchSource: previewSheet,
  autoMode: true,
  columns: (): FitColumnDefinition[] => {
    const [headings, ...rows] = previewSheet.value
    return headings.map((title, index) => ({
      title,
      values: rows.map(row => row[index]),
      mode: [2, 6, 8].includes(index) ? 'grow' : undefined
    }))
  }
})
const partialExportSummary = computed(() => {
  const { large, sme } = savedBatch.value?.exports ?? {}
  if (large && !sme) return `已保存大客户清单，共 ${large.summary.exportedRows} 条，未导入 ${large.summary.unimportedRows} 条。`
  if (sme && !large) return `已保存中小客户清单，共 ${sme.summary.exportedRows} 条，未导入 ${sme.summary.unimportedRows} 条。`
  return ''
})

function downloadUnionExcel(): void {
  if (!step1Result.value) return
  const sheetRows = buildUnimportedUnionSheet(step1Result.value.mergedRows)
  const dateStamp = new Date().toISOString().slice(0, 10)
  downloadXlsxSheets(
    [{ name: '未导入核对清单并集', rows: sheetRows, freezeHeader: true }],
    `PCT来文未导入核对清单并集_${dateStamp}.xlsx`
  )
}

function statusBadgeLabel(status: PctNoticeStepStatus): string {
  switch (status) {
    case 'running':
      return '执行中'
    case 'done':
      return '已完成'
    case 'error':
      return '失败'
    case 'paused':
      return '已暂停'
    case 'skipped':
      return '已跳过'
    default:
      return '待执行'
  }
}

async function executeStep1Only(): Promise<void> {
  if (running.value || starting.value || checkingSystems.value || disposed) return
  starting.value = true
  try {
    await runStep1Only()
  } finally {
    starting.value = false
  }
}

async function runStep1Only(): Promise<void> {
  const snap = await silentCheckDualSystems()
  if (!snap?.allReady) {
    await infoDialog({ title: '预准备未通过', message: '请先确保大客户与中小客户系统均在线后再执行。' })
    return
  }
  await loadDualInit(false)
  if (disposed) return
  if (selectedAccounts.value.length === 0) {
    await infoDialog({ title: '提示', message: '请至少勾选一个收文账号。' })
    return
  }

  activeController = new AbortController()
  running.value = true
  runError.value = ''
  step1Status.value = 'running'
  step1Detail.value = '正在并行导出双系统来文二次下载清单…'
  step1Logs.value = []
  step1Result.value = null
  const saveExport = async (result?: Step1UnionResult): Promise<void> => {
    try {
      await recovery.put('workflow-desk', exportScope(snap), { at: Date.now(), status: step1Status.value,
        detail: step1Detail.value, logs: savedLogs(step1Logs.value), result })
    } catch {
      if (!disposed) runError.value ||= '独立导出记录未能保存，刷新后可能需要重新导出。'
    }
  }
  try {
    await saveExport()
    if (disposed || activeController.signal.aborted) return
    const res = await runStep1ExportUnimportedUnion({
      largeBridge,
      smeBridge,
      accounts: selectedAccounts.value,
      replayQuery: { ...replayQuery },
      onLog: (mode, msg) => {
        if (disposed) return
        step1Logs.value.push(`[${mode === 'large' ? '大客户' : '中小客户'}] ${msg}`)
        void saveExport()
      },
      signal: activeController.signal
    })
    if (disposed) return
    step1Result.value = res
    step1Status.value = 'done'
    step1Detail.value = `大客户未导入 ${res.large.unimportedRows} 条 · 中小客户未导入 ${res.sme.unimportedRows} 条 · 并集 ${res.mergedRows.length} 条`
    await saveExport(res)
    if (!disposed) downloadUnionExcel()
  } catch (error) {
    step1Status.value = 'error'
    runError.value = error instanceof Error ? error.message : '导出未导入并集清单失败。'
    step1Detail.value = runError.value
    if (!disposed) await saveExport()
  } finally {
    running.value = false
    activeController = null
  }
}

import { createWorkflowTelemetrySession } from '../../telemetry'

const pctNoticeTelemetry = createWorkflowTelemetrySession('pctNotice')

async function executeFullWorkflow(restart = false): Promise<void> {
  if (running.value || starting.value || checkingSystems.value || disposed) return
  starting.value = true
  const exec = pctNoticeTelemetry.beginExecution()
  try {
    const snap = await silentCheckDualSystems()
    if (!snap?.allReady) {
      exec.complete({ status: 'blocked', attributes: { reason: 'dual_systems_not_ready' } })
      await infoDialog({ title: '预准备未通过', message: '请先确保大客户与中小客户系统均在线后再执行。' })
      return
    }
    if (!samePctNoticeOperator(snap.large, snap.sme)) {
      exec.complete({ status: 'blocked', attributes: { reason: 'operator_mismatch' } })
      await infoDialog({ title: '双系统账号不一致', message: PCT_SAME_OPERATOR_REQUIRED })
      return
    }
    if (!snap.writeSwitchOpen) {
      exec.complete({ status: 'blocked', attributes: { reason: 'write_switch_closed' } })
      await infoDialog({ title: '写开关未开启', message: '全流程会执行删除待下载、二次分析与导入系统等写操作，请先在「系统设置」开启写开关。' })
      return
    }
    await runFullWorkflow(restart, snap)
    exec.complete({ status: 'success' })
  } catch (error) {
    exec.fail(error)
    throw error
  } finally {
    starting.value = false
  }
}

async function runFullWorkflow(restart: boolean, snap: NonNullable<Awaited<ReturnType<typeof silentCheckDualSystems>>>): Promise<void> {
  await loadDualInit(false)
  if (disposed) return
  let batch: PctBatch
  const scope = batchScope(snap)
  let resuming = false
  try {
    const stored = await readSavedBatch(snap)
    const previous = stored?.finished ? null : stored
    if (restart && !previous) {
      await infoDialog({ title: '批次已变化', message: '当前没有可重新办理的未完成批次，请刷新后再执行。' })
      return
    }
    if (!previous && selectedAccounts.value.length === 0) {
      await infoDialog({ title: '提示', message: '请至少勾选一个收文账号。' })
      return
    }
    resuming = previous !== null
    if (!previous && (!largeInit.value || !smeInit.value)) {
      throw new Error('两套系统的字典或导入规则未加载，请刷新预准备后再执行。')
    }
    batch = previous ?? {
      id: crypto.randomUUID(), accounts: selectedAccounts.value.map(account => ({ ...account })),
      replay: { ...replayQuery }, download: { ...downloadQuery },
      importNotice: { ...importQuery, status: '0' },
      smeImportNotice: adaptImportQueryForSystem(importQuery, largeInit.value, smeInit.value),
      largeRules: closeRules(largeInit.value), smeRules: closeRules(smeInit.value), exportDispatched: false
    }
    const assayers = resolveAssayers(snap)
    const linkedDates = syncDownloadDateWithReplay.value
      ? { post_date_s: batch.replay.startTime, post_date_e: batch.replay.endTime }
      : { post_date_s: batch.importNotice.post_date_s, post_date_e: batch.importNotice.post_date_e }
    if (batch.importNotice.assayer !== assayers.large || batch.smeImportNotice.assayer !== assayers.sme ||
        batch.importNotice.post_date_s !== linkedDates.post_date_s || batch.importNotice.post_date_e !== linkedDates.post_date_e ||
        batch.smeImportNotice.post_date_s !== linkedDates.post_date_s || batch.smeImportNotice.post_date_e !== linkedDates.post_date_e) {
      batch = {
        ...batch,
        importNotice: { ...batch.importNotice, ...linkedDates, assayer: assayers.large },
        smeImportNotice: { ...batch.smeImportNotice, ...linkedDates, assayer: assayers.sme },
        importRound1Done: false,
        importReviewBlocked: Boolean(previous)
      }
    }
    if (batch.accounts.some(account => !account.largeId || !account.smeId)) {
      const configured = new Map(mergeCpcAccounts(largeInit.value?.cpcAccounts ?? [], smeInit.value?.cpcAccounts ?? [])
        .map(account => [account.key, account]))
      const accounts = batch.accounts.map(account => ({
        ...account,
        largeId: account.largeId || configured.get(account.key)?.largeId,
        smeId: account.smeId || configured.get(account.key)?.smeId
      }))
      if (accounts.some(account => !account.largeId || !account.smeId)) {
        throw new Error('已选收文账号需要在两套系统均配置，才能执行跨系统核对。')
      }
      batch = { ...batch, accounts, exports: {}, exportDispatched: false }
    }
  } catch (error) {
    runError.value = error instanceof Error ? error.message : 'PCT 批次账本不可用。'
    return
  }
  const replayReview = SYSTEM_MODES.some(mode => batch.partialReplayHolds?.[mode].length)
    ? '将回查未确认的分析项，原站明确失败的记录由账本控制补跑。' : ''
  const assayerLabel = useCurrentAssayer.value ? '仅查询当前分析人。' : batch.importNotice.assayer ? '按所选分析人员查询。' : '不限分析人。'
  const confirmed = await confirmDialog({
    title: restart ? '确认从步骤 1 重新办理 PCT 批次？'
      : resuming ? '确认续办上次 PCT 批次？' : '确认执行「PCT官文下载上传」全流程？',
    message: restart ? `将沿用 ${batch.accounts.length} 个收文账号，重新查询并导出清单，再从头核对各步骤。${assayerLabel}已确认的写入会跳过，待核验的写入先回查原站。${replayReview}`
      : resuming ? `将沿用 ${batch.accounts.length} 个收文账号续办。${assayerLabel}已确认的写入会保留，待核验记录先回查原站。${replayReview}`
      : `已勾选 ${batch.accounts.length} 个收文账号。${assayerLabel}两套清单核对齐备后，才会清理 PCT/ 和全量分析。两边分析完成后，再核对导入状态与归属，按核对结果执行两轮导入。`,
    confirmLabel: restart ? '重新办' : resuming ? '续办' : '开始执行',
    cancelLabel: '取消'
  })
  if (!confirmed || disposed || running.value) return

  if (restart) {
    batch = { ...batch, exports: undefined, exportDispatched: false, importRound1Done: false,
      importReviewBlocked: false, deferredImports: undefined, rematchTargets: undefined, progress: undefined }
  }

  activeController = new AbortController()
  const { signal } = activeController
  activeRunId = batch.id
  running.value = true
  runError.value = ''
  step1Status.value = 'running'
  step1Detail.value = '正在并行导出双系统来文二次下载清单…'
  step1Logs.value = savedLogs(batch.progress?.step1Logs)
  step1Result.value = batch.exports?.large && batch.exports.sme ? buildStep1UnionResult(batch.exports.large, batch.exports.sme) : null
  const progress = { large: largeProgress, sme: smeProgress }
  const bridges = { large: largeBridge, sme: smeBridge }
  const targets = { large: snap.large, sme: snap.sme }
  const replaySettings = { replayQueueWaitMinutes: replayQueueWaitMinutes.value, replayRetryLimit: replayRetryLimit.value }
  const completed = batch.partialReplayHolds || batch.deferredImports || batch.importReviewBlocked
    ? [] : SYSTEM_MODES.filter(mode => {
      const saved = batch.progress?.[mode]
      return saved?.step4Status === 'done' && saved.step5Status === 'done' && saved.step6Status === 'done' && !saved.deferredDeleteCount
    })
  batch.importReviewBlocked = false
  for (const mode of SYSTEM_MODES) {
    const cached = batch.progress?.[mode]
    progress[mode].value = cached ? { ...cached, logs: savedLogs(cached.logs) } : createInitialSystemPipelineProgress(mode)
    if (completed.includes(mode)) continue
    progress[mode].value.step6Status = 'idle'
    progress[mode].value.step6Detail = '等待双系统完成步骤 4、5。'
  }

  function assertActive(): void {
    if (activeRunId !== batch.id || signal.aborted) throw new Error('任务已被用户中止。')
  }

  let sessionVerification: Promise<void> | undefined
  function assertSameSessions(): Promise<void> {
    return sessionVerification ??= verifySessions().finally(() => { sessionVerification = undefined })
  }

  async function verifySessions(): Promise<void> {
    let unavailable = '双系统'
    for (const delay of [0, 0, 2_000]) {
      if (delay) await waitForRetry(delay, signal)
      assertActive()
      const current = await checkDualEasySystems()
      assertActive()
      if (!current) {
        unavailable = '双系统'
        continue
      }
      if (!current.writeSwitchOpen) throw new Error('EASY 写开关已关闭，导入已暂停。')
      const timedOut: string[] = []
      for (const mode of SYSTEM_MODES) {
        const name = mode === 'large' ? '大客户系统' : '中小客户系统'
        const node = current[mode]
        if (!node.ready && node.reason === 'unreachable') {
          timedOut.push(name)
          continue
        }
        if (!node.ready) throw new Error(`${name}会话未就绪，导入已暂停。 ${node.message}`)
        const expected = targets[mode]
        if (node.origin !== expected.origin || node.operatorId.toLowerCase() !== expected.operatorId.toLowerCase()) {
          throw new Error(`${name}登录账号或站点已变化，导入已暂停。`)
        }
      }
      if (!timedOut.length) {
        if (!samePctNoticeOperator(current.large, current.sme)) throw new Error(PCT_SAME_OPERATOR_REQUIRED)
        return
      }
      unavailable = timedOut.join('与')
    }
    throw new PctSessionProbeUnavailable(`EASY ${unavailable}会话核验暂未响应，已保留确认进度，续办会继续核验。`)
  }

  async function prepareChannel(mode: CustomerMode): Promise<void> {
    if (batch.exports?.[mode]?.auditRecords) return
    const exported = await exportReplayUnimportedForSystem(mode, bridges[mode], batch.accounts, batch.replay, message => {
      if (activeRunId === batch.id) {
        step1Logs.value.push(`[${mode === 'large' ? '大客户' : '中小客户'}] ${message}`)
        persistProgress(batch.id, scope, batch)
      }
    }, signal)
    assertActive()
    batch.exports = { ...batch.exports, [mode]: exported }
    await saveBatchCheckpoint(scope, batch)
  }

  const importQueries = { large: batch.importNotice, sme: batch.smeImportNotice }
  const replayHolds: Record<CustomerMode, PctReplayHold[]> = { large: [], sme: [] }
  const syncedImportClaims = new Set<string>()

  async function runChannel(mode: CustomerMode, entries?: readonly PctImportEntry[], round?: 1 | 2): Promise<void> {
    assertActive()
    if (completed.includes(mode)) return
    await runSystemParallelPipeline({
      mode,
      ...replaySettings,
      bridge: bridges[mode],
      accounts: batch.accounts,
      replayQuery: batch.replay,
      downloadQuery: batch.download,
      importQuery: importQueries[mode],
      initData: mode === 'large' ? batch.largeRules : batch.smeRules,
      walOwner: { runId: batch.id, origin: targets[mode].origin, operatorId: targets[mode].operatorId },
      onProgress: next => { if (activeRunId === batch.id) { progress[mode].value = next; persistProgress(batch.id, scope, batch) } },
      resumeProgress: progress[mode].value,
      prepareOnly: entries === undefined,
      onReplayHold: holds => { replayHolds[mode] = holds },
      hadReplayHolds: Boolean(batch.partialReplayHolds?.[mode].length),
      importDuringReplayHold: entries !== undefined && !!batch.partialReplayHolds,
      importRound: round,
      importPlan: entries && {
        entries: entries.filter(entry => entry.systems[0] === mode),
        claims: () => batch.importClaims ?? [],
        recoverClaims: () => recoverPriorImportReceipts([], mode),
        saveClaims: async claims => {
          assertActive()
          const updated = new Map((batch.importClaims ?? []).map(claim => [claim.key, claim]))
          for (const claim of claims) updated.set(claim.key, claim)
          batch.importClaims = [...updated.values()]
          await saveBatchCheckpoint(scope, batch)
        }
      },
      saveCompletedPhase: async () => { assertActive(); await saveBatchCheckpoint(scope, batch) },
      signal
    })
    assertActive()
    await saveBatchCheckpoint(scope, batch)
  }

  function settledFailures(results: readonly PromiseSettledResult<unknown>[]): string[] {
    return results.flatMap(result => {
      if (result.status === 'fulfilled') return []
      const reason: unknown = result.reason
      return [reason instanceof Error ? reason.message : 'PCT 通道尚未完成。']
    })
  }

  async function recoverPriorImportReceipts(freshRecords: Parameters<typeof confirmPctImportClaims>[2] = [], onlyMode?: CustomerMode): Promise<void> {
    const originalClaims = batch.importClaims ?? []
    const unresolved = originalClaims.filter(claim => !claim.confirmed && (!onlyMode || claim.mode === onlyMode))
    const entries = batch.importEntries ?? []
    const proofs = confirmPctImportClaims(unresolved, entries, freshRecords).filter(claim => claim.confirmed)
    const verified = new Set(proofs.map(claim => claim.key))
    const entryByKey = new Map(entries.map(entry => [entry.key, entry]))
    await Promise.all(SYSTEM_MODES.map(async mode => {
      const byApplication = new Map<string, PctImportClaim[]>()
      for (const claim of unresolved) {
        if (claim.mode !== mode || verified.has(claim.key)) continue
        const application = pctImportApplication(entryByKey.get(claim.key))
        if (!application) continue
        const group = byApplication.get(application) ?? []
        group.push(claim)
        byApplication.set(application, group)
      }
      for (const [application, group] of byApplication) {
        assertActive()
        const ids = new Set(await readPctCompletedImportIds(bridges[mode], mode, application,
          group.map(claim => claim.oaId), signal).catch(() => []))
        for (const claim of group) {
          if (ids.has(claim.oaId)) {
            proofs.push({ ...claim, confirmed: true, confirmedFromReadback: true })
            verified.add(claim.key)
          }
        }
      }
    }))
    if (proofs.length) await assertSameSessions()
    proofs.push(...originalClaims.filter(claim => (!onlyMode || claim.mode === onlyMode) && claim.confirmed && claim.confirmedFromReadback &&
      !syncedImportClaims.has(claim.key)))
    if (proofs.length) {
      const newlyConfirmed = originalClaims.filter(claim => !claim.confirmed && verified.has(claim.key)).length
      batch.importClaims = (batch.importClaims ?? []).map(claim => verified.has(claim.key)
        ? { ...claim, confirmed: true, confirmedFromReadback: true } : claim)
      if (newlyConfirmed) step1Logs.value.push(`按原站已完成清单回查，确认上次导入的 ${newlyConfirmed} 条官文。`)
      await saveBatchCheckpoint(scope, batch)
      const groups = new Map<string, PctImportClaim[]>()
      for (const claim of proofs) {
        const key = JSON.stringify([claim.mode, claim.round, claim.action])
        const group = groups.get(key) ?? []
        group.push(claim)
        groups.set(key, group)
      }
      for (const group of groups.values()) {
        const { mode, action, round: priorRound } = group[0]
        for (let index = 0; index < group.length; index += 50) {
          assertActive()
          const selected = group.slice(index, index + 50)
          const result = await bridges[mode].request({ type: MessageType.NoticeAction,
            payload: { action, oaIds: selected.map(claim => claim.oaId) },
            pctRun: { runId: batch.id, origin: targets[mode].origin, operatorId: targets[mode].operatorId,
              importRound: priorRound, reconcileImportOnly: true }
          }, signal)
          if (result.type === MessageType.Error) {
            if (result.payload.message.startsWith('上次工作流写入结果未确认')) continue
            throw new Error(result.payload.message)
          }
          if (result.type !== MessageType.NoticeActionResult || !result.payload.ok || !result.payload.data.ok) {
            throw new Error('导入账本核验尚未确认，请续办复核。')
          }
          for (const claim of selected) syncedImportClaims.add(claim.key)
        }
      }
    }
  }

  let checkpointOpened = false
  try {
    await saveBatchCheckpoint(scope, batch)
    checkpointOpened = true
    assertActive()
    const exportFailures = settledFailures(await Promise.allSettled(SYSTEM_MODES.map(prepareChannel)))
    assertActive()
    const { large, sme } = batch.exports ?? {}
    if (exportFailures.length || !large?.auditRecords || !sme?.auditRecords) {
      step1Status.value = 'paused'
      step1Detail.value = '双系统核对清单未齐备。已保存成功的清单，步骤 4–6 等待续办。'
      for (const mode of SYSTEM_MODES) {
        if (progress[mode].value.step4Status === 'done') continue
        progress[mode].value.step4Status = 'paused'
        progress[mode].value.step4Detail = '等待双系统核对清单。'
      }
      throw new Error(exportFailures.join(' ') || step1Detail.value)
    }
    const auditRecords = [...large.auditRecords, ...sme.auditRecords]
    const audit = buildPctImportAudit(auditRecords)
    await assertSameSessions()
    const result = buildStep1UnionResult(large, sme)
    step1Result.value = result
    step1Status.value = 'done'
    step1Detail.value = `未导入并集 ${result.mergedRows.length} 条 · 任一系统已导入 ${audit.imported} 条 · 状态或身份待核对 ${audit.uncertain} 条`
    if (!batch.exportDispatched) {
      batch.exportDispatched = true
      try { await saveBatchCheckpoint(scope, batch) } catch (error) { batch.exportDispatched = false; throw error }
      assertActive()
      downloadUnionExcel()
    }
    await recoverPriorImportReceipts()
    const preparationFailures = settledFailures(await Promise.allSettled(SYSTEM_MODES.map(mode => runChannel(mode))))
    assertActive()
    const incompleteChannels = SYSTEM_MODES.filter(mode => {
      const channel = progress[mode].value
      return channel.step4Status !== 'done' || channel.step5Status !== 'done' && !replayHolds[mode].length
    })
    if (!preparationFailures.length && incompleteChannels.length) {
      preparationFailures.push('双系统前置步骤尚未确认完成，导入未开始。请续办复核。')
    }
    if (preparationFailures.length) {
      for (const mode of SYSTEM_MODES) {
        if (completed.includes(mode)) continue
        progress[mode].value.step6Status = 'paused'
        progress[mode].value.step6Detail = '前置步骤尚未完成，等待续办。'
      }
      throw new Error(preparationFailures.join(' '))
    }
    for (const mode of SYSTEM_MODES) replayHolds[mode] = enrichReplayHolds(replayHolds[mode], auditRecords)
    const heldReplay = [...replayHolds.large, ...replayHolds.sme]
    batch.partialReplayHolds = heldReplay.length ? replayHolds : undefined
    if (heldReplay.length) {
      step1Logs.value.push(`已隔离 ${heldReplay.length} 条缺少分析回执的官文及其关联案件，其余记录继续双系统复核和导入。`)
      await saveBatchCheckpoint(scope, batch)
    }

    const rematchChecked = { large: new Set<string>(), sme: new Set<string>() }
    const caseCatalog = { large: new Map<string, Set<string>>(), sme: new Map<string, Set<string>>() }
    async function runImportRound(round: 1 | 2): Promise<{ deferred: Record<CustomerMode, number>; unlocated: number }> {
      const reviewDetail = `正在复核第 ${round} 轮的双系统导入状态与案件归属。`
      for (const mode of SYSTEM_MODES) {
        if (!completed.includes(mode)) {
          progress[mode].value.step6Status = 'running'
          progress[mode].value.step6Detail = reviewDetail
        }
      }
      await saveBatchCheckpoint(scope, batch)
      const readSite = async (mode: CustomerMode) => {
        const fresh = await exportReplayUnimportedForSystem(mode, bridges[mode], batch.accounts, batch.replay, undefined, signal)
        if (!fresh.auditRecords) throw new Error('导入前复核缺少原站清单，请续办后重试。')
        const rows = await searchPctImportCandidates(bridges[mode], importQueries[mode], signal)
        return { records: fresh.auditRecords, rows }
      }
      async function reviewSites() {
        const [large, sme] = await Promise.allSettled([readSite('large'), readSite('sme')])
        assertActive()
        if (large.status === 'rejected' || sme.status === 'rejected') {
          throw new Error(settledFailures([large, sme]).join(' '))
        }
        const records = [...large.value.records, ...sme.value.records]
        const freshAudit = buildPctImportAudit(records)
        await assertSameSessions()
        await recoverPriorImportReceipts(records)
        for (const mode of SYSTEM_MODES) replayHolds[mode] = enrichReplayHolds(replayHolds[mode], records)
        const current = narrowPctImportEntries(audit.entries, freshAudit.entries)
        const currentKeys = new Set(current.map(entry => entry.key))
        const receiptOnly = narrowPctImportEntries([...audit.entries, ...audit.receiptOnly],
          [...freshAudit.entries, ...freshAudit.receiptOnly]).filter(entry => !currentKeys.has(entry.key))
        const checked = filterPctEntriesForReplayHolds(current, [...replayHolds.large, ...replayHolds.sme])
        return { rows: { large: large.value.rows, sme: sme.value.rows }, current, checked, receiptOnly }
      }
      let review = await reviewSites()
      const previouslyClaimed = new Set(batch.importClaims?.map(claim => claim.key))
      const rematchEntries = review.checked.filter(entry => !previouslyClaimed.has(entry.key))
      const rematchApps = { large: new Map<string, string>(), sme: new Map<string, string>() }
      for (const mode of SYSTEM_MODES) {
        for (const records of matchPctImportRows(review.rows[mode], rematchEntries).values()) {
          for (const [oaId, row] of records) {
            if (String(row.case_volume ?? '').trim() || String(row.case_id ?? '').trim()) continue
            const app = pctInternationalApplication(row.ShenQingH || row.cn_applicationnumber)
            if (app) rematchApps[mode].set(oaId, app)
          }
        }
      }
      const applications = [...new Set([...rematchApps.large.values(), ...rematchApps.sme.values()])]
      if (applications.length) {
        await Promise.allSettled(SYSTEM_MODES.map(async mode => {
          const missing = applications.filter(app => !caseCatalog[mode].has(app))
          for (const [app, ids] of await readPctCaseCatalog(bridges[mode], missing, signal)) caseCatalog[mode].set(app, ids)
        }))
        assertActive()
        await assertSameSessions()
        for (const mode of SYSTEM_MODES) {
          const other = mode === 'large' ? 'sme' : 'large'
          const apps = [...rematchApps[mode].values()]
          const unverified = apps.filter(app => !caseCatalog[mode].has(app) || !caseCatalog[other].has(app))
          if (unverified.length) {
            step1Logs.value.push(`${mode === 'large' ? '大客户' : '中小客户'}有 ${unverified.length} 条官文的案件查询未得到完整回执，暂缓重新匹配。`)
          }
          const missingLocalCase = apps.filter(app => caseCatalog[mode].get(app)?.size === 0)
          const otherOnly = missingLocalCase.filter(app => (caseCatalog[other].get(app)?.size ?? 0) > 0).length
          const neitherSite = missingLocalCase.filter(app => caseCatalog[other].get(app)?.size === 0).length
          if (otherOnly) {
            step1Logs.value.push(`${otherOnly} 条官文的案件仅在${other === 'large' ? '大客户' : '中小客户'}站，已跳过${mode === 'large' ? '大客户' : '中小客户'}站重新匹配。`)
          }
          if (neitherSite) {
            step1Logs.value.push(`${neitherSite} 条官文的案件在双系统均未建案，已跳过${mode === 'large' ? '大客户' : '中小客户'}站重新匹配。`)
          }
        }
      }
      // A copy proven to have no local case must not block a unique rematch on the owning site.
      const rematchRows = Object.fromEntries(SYSTEM_MODES.map(mode => [mode, review.rows[mode].filter(row => {
        const app = rematchApps[mode].get(String(row.oa_id ?? '').trim())
        return !app || caseCatalog[mode].get(app)?.size !== 0
      })])) as typeof review.rows
      const rematch = choosePctRematchTargets(rematchEntries, rematchRows)
      for (const mode of SYSTEM_MODES) {
        const other = mode === 'large' ? 'sme' : 'large'
        rematch[mode] = rematch[mode].filter(id => {
          const app = rematchApps[mode].get(id)
          return !rematchChecked[mode].has(id) && Boolean(app &&
            caseCatalog[mode].get(app)?.size === 1 && caseCatalog[other].get(app)?.size === 0)
        })
      }
      if (rematch.large.length || rematch.sme.length) {
        batch.rematchTargets = rematch
        await saveBatchCheckpoint(scope, batch)
        const outcomes = await Promise.allSettled(SYSTEM_MODES.map(async mode => {
          if (completed.includes(mode)) return
          let refused = 0
          let uncertain = 0
          for (const oaId of rematch[mode]) {
            assertActive()
            rematchChecked[mode].add(oaId)
            try {
              const reply = await sendNoticeAction(bridges[mode], { action: 'reMatchNotice', oaIds: [oaId] }, signal,
                { runId: batch.id, origin: targets[mode].origin, operatorId: targets[mode].operatorId })
              if (!reply.ok) refused += 1
            } catch {
              assertActive()
              uncertain += 1
            }
          }
          if (refused || uncertain) step1Logs.value.push(
            `${mode === 'large' ? '大客户' : '中小客户'}重新匹配：原站返回失败 ${refused} 条，回执待核验 ${uncertain} 条。`)
        }))
        assertActive()
        const failures = settledFailures(outcomes)
        if (failures.length) throw new Error(failures.join(' '))
        step1Logs.value.push(`原站重新匹配回查：大客户 ${rematch.large.length} 条，中小客户 ${rematch.sme.length} 条。`)
        review = await reviewSites()
      }
      const { rows, current, checked } = review
      const visibleTargets = {
        large: matchPctImportRows(rows.large, current),
        sme: matchPctImportRows(rows.sme, current)
      }
      const completedElsewhere = new Set(batch.completedReceiptKeys)
      const receiptBlocked = new Set<string>()
      const visible = new Set([...visibleTargets.large.keys(), ...visibleTargets.sme.keys()])
      const knownConfirmed = new Set(batch.importClaims?.filter(claim => claim.confirmed).map(claim => claim.key))
      const byApplication = new Map<string, PctImportEntry[]>()
      for (const entry of [...current, ...review.receiptOnly]) {
        if (knownConfirmed.has(entry.key) || completedElsewhere.has(entry.key)) continue
        const app = pctImportApplication(entry)
        if (!app) {
          receiptBlocked.add(entry.key)
          continue
        }
        const group = byApplication.get(app) ?? []
        group.push(entry)
        byApplication.set(app, group)
      }
      await Promise.all(SYSTEM_MODES.map(async mode => {
        for (const [app, entries] of byApplication) {
          assertActive()
          try {
            const completedRows = await readPctCompletedImportRows(bridges[mode], mode, app, signal)
            for (const key of matchPctImportRows(completedRows, entries).keys()) completedElsewhere.add(key)
          } catch {
            assertActive()
            for (const entry of entries) receiptBlocked.add(entry.key)
          }
        }
      }))
      if (byApplication.size) await assertSameSessions()
      if (completedElsewhere.size) batch.completedReceiptKeys = [...completedElsewhere]
      for (const key of completedElsewhere) receiptBlocked.delete(key)
      if (completedElsewhere.size || receiptBlocked.size) {
        step1Logs.value.push(`第 ${round} 轮已完成清单核验：双站已导入 ${completedElsewhere.size} 条，回执待核验 ${receiptBlocked.size} 条。`)
      }
      const actionableTargets = {
        large: eligiblePctImportRows(rows.large, current),
        sme: eligiblePctImportRows(rows.sme, current)
      }
      const noLocalCase = (mode: CustomerMode, row: (typeof rows.large)[number]) => {
        const app = pctInternationalApplication(row.ShenQingH || row.cn_applicationnumber)
        return Boolean(app) && caseCatalog[mode].get(app)?.size === 0
      }
      const unresolvedLinks = (mode: CustomerMode) => [...visibleTargets[mode]].flatMap(([key, records]) =>
        !actionableTargets[mode].has(key) && [...records.values()].some(row => !noLocalCase(mode, row)) ? [key] : [])
      const eligible = choosePctImportOwners(checked, rows)
      const owners = new Map((batch.importEntries ?? []).map(entry => [entry.key, entry]))
      const claims = batch.importClaims ?? []
      const confirmed = new Set([...knownConfirmed, ...completedElsewhere])
      const assigned = eligible.filter(entry => !confirmed.has(entry.key) && !receiptBlocked.has(entry.key) &&
        (!owners.has(entry.key) || owners.get(entry.key)?.systems[0] === entry.systems[0]))
      const assignedKeys = new Set(assigned.map(entry => entry.key))
      if (claims.some(claim => !claim.confirmed && !assignedKeys.has(claim.key) && !receiptBlocked.has(claim.key))) {
        throw new Error('上次导入仍有回执待核验，最新清单无法确认原目标。请在 EASY 核对该批回执后续办。')
      }
      for (const entry of assigned) owners.set(entry.key, entry)
      batch.importEntries = [...owners.values()]
      const held = new Set([...actionableTargets.large.keys(), ...actionableTargets.sme.keys()]
        .filter(key => !confirmed.has(key) && !assignedKeys.has(key))).size
      const nonSystemCount = new Set(SYSTEM_MODES.flatMap(mode => [...visibleTargets[mode]].flatMap(([key, records]) =>
        !actionableTargets[mode].has(key) && !confirmed.has(key) &&
        [...records.values()].every(row => noLocalCase(mode, row)) ? [key] : []))).size
      const siteCounts = SYSTEM_MODES.map(mode => {
        const name = mode === 'large' ? '大客户' : '中小客户'
        const assignedCount = assigned.filter(entry => entry.systems[0] === mode).length
        return `${name}原站查到 ${rows[mode].length} 条，本批匹配 ${visibleTargets[mode].size} 条，分配导入 ${assignedCount} 条`
      })
      step1Logs.value.push(`第 ${round} 轮导入前复核：${siteCounts.join('；')}。当前无唯一可写目标 ${held} 条${nonSystemCount ? `（另有 ${nonSystemCount} 条无我方文号的非本系统记录已跳过）` : ''}。`)
      await saveBatchCheckpoint(scope, batch)
      const outcomes = await Promise.allSettled(SYSTEM_MODES.map(mode => runChannel(mode, assigned, round)))
      assertActive()
      const failures = settledFailures(outcomes)
      if (failures.length) {
        for (const [index, mode] of SYSTEM_MODES.entries()) {
          if (outcomes[index].status !== 'fulfilled' || completed.includes(mode)) continue
          const peer = mode === 'large' ? '中小客户系统' : '大客户系统'
          const channel = progress[mode].value
          channel.step6Detail = channel.step6Detail.replace(/等待双系统复核。$/, '') +
            ` 本轮已确认的导入进度已保存，等待${peer}完成第 ${round} 轮后汇总。`
        }
        throw new Error(failures.join(' '))
      }
      const allClaims = batch.importClaims ?? []
      const imported = new Set([...completedElsewhere, ...allClaims.filter(claim => claim.confirmed).map(claim => claim.key)])
      const unconfirmedFor = (mode: CustomerMode) => allClaims.filter(claim => !claim.confirmed && claim.mode === mode).map(claim => claim.key)
      const unlocated = new Set([
        ...current.filter(entry => pctImportApplication(entry) && !visible.has(entry.key)),
        ...review.receiptOnly
      ].map(entry => entry.key).filter(key => !imported.has(key))).size
      const remaining = (mode: CustomerMode) => new Set([
        ...[...actionableTargets[mode].keys(), ...unresolvedLinks(mode),
          ...[...visibleTargets[mode].keys()].filter(key => receiptBlocked.has(key))].filter(key => !imported.has(key)),
        ...unconfirmedFor(mode)
      ]).size
      return {
        unlocated,
        deferred: { large: remaining('large'), sme: remaining('sme') }
      }
    }
    if (!batch.importRound1Done) {
      await runImportRound(1)
      if (!heldReplay.length) batch.importRound1Done = true
      await saveBatchCheckpoint(scope, batch)
    }
    const { deferred: deferredImports, unlocated } = await runImportRound(2)
    batch.deferredImports = deferredImports.large || deferredImports.sme ? deferredImports : undefined
    const deferredDeletes = SYSTEM_MODES.some(mode => Boolean(progress[mode].value.deferredDeleteCount))
    if (heldReplay.length || batch.deferredImports || deferredDeletes || unlocated) {
      batch.importReviewBlocked = true
      if (unlocated) step1Logs.value.push(`双站仍有 ${unlocated} 条官文未确认导入入口或完成回执，等待续办复核。`)
      for (const mode of SYSTEM_MODES) {
        if (completed.includes(mode)) continue
        const channel = progress[mode].value
        if (deferredImports[mode] || replayHolds[mode].length || channel.deferredDeleteCount || unlocated) channel.step6Status = 'paused'
        if (unlocated) channel.step6Detail += ` · 双站有 ${unlocated} 条本批官文未确认导入入口或完成回执`
        if (deferredImports[mode]) channel.step6Detail += ` · 尚有 ${deferredImports[mode]} 条待核验导入或案件关联`
        if (replayHolds[mode].length) channel.step6Detail += ` · 本系统有 ${replayHolds[mode].length} 条分析待复核`
      }
      await saveBatchCheckpoint(scope, batch)
      return
    }
    const complete = { ...batch, finished: true, updatedAt: Date.now(), progress: snapshotProgress() }
    await recovery.put('workflow-desk', scope, complete)
    if (activeRunId === batch.id) savedBatch.value = complete
  } catch (error) {
    if (activeRunId !== batch.id) return
    if (step1Status.value === 'running') {
      step1Status.value = 'error'
      step1Detail.value = error instanceof Error ? error.message : '并集清单导出失败。'
    }
    runError.value = error instanceof Error ? error.message : '工作流执行失败。'
    for (const mode of SYSTEM_MODES) {
      const channel = progress[mode].value
      if (channel.step6Status === 'running' && channel.step6Detail.startsWith('正在复核')) {
        channel.step6Status = 'paused'
        channel.step6Detail = '双系统导入复核未完成，等待续办。'
      }
    }
    if (checkpointOpened) {
      await saveBatchCheckpoint(scope, batch).catch(() => {
        if (!disposed) runError.value += ' 最新进度未能保存，刷新后会恢复至最后一次已保存的检查点。'
      })
    }
  } finally {
    if (activeRunId === batch.id) {
      running.value = false
      activeController = null
      activeRunId = null
    }
  }
}

function abortExecution(): void {
  activeController?.abort()
}
</script>

<template>
  <div class="pct-notice-page">
    <!-- 预准备状态栏（后台静默检查） -->
    <section class="card precheck-card">
      <div class="section-head">
        <div>
          <h3>步骤 1 · 双系统预检</h3>
          <p class="hint">自动核验两套 EASY 会话。执行全流程需要两端由同一人登录。</p>
        </div>
        <button type="button" class="ghost" :disabled="checkingSystems || running || starting" @click="silentCheckDualSystems">
          {{ checkingSystems ? '正在检测…' : '重新检测' }}
        </button>
      </div>

      <div class="precheck-grid">
        <div class="precheck-item" :class="{ ok: dualStatus?.large.ready, fail: dualStatus && !dualStatus.large.ready }">
          <div class="precheck-title">
            <b>大客户系统</b>
            <span class="pill">{{ dualStatus?.large.ready ? '在线' : '未就绪' }}</span>
          </div>
          <p>{{ dualStatus?.large.message || '正在后台静默检测大客户系统…' }}</p>
          <div v-if="dualStatus && !dualStatus.large.ready" class="precheck-actions">
            <button type="button" class="solid tiny" @click="openLogin('large')">打开大客户系统登录</button>
          </div>
        </div>

        <div class="precheck-item" :class="{ ok: dualStatus?.sme.ready, fail: dualStatus && !dualStatus.sme.ready }">
          <div class="precheck-title">
            <b>中小客户系统</b>
            <span class="pill">{{ dualStatus?.sme.ready ? '在线' : '未就绪' }}</span>
          </div>
          <p>{{ dualStatus?.sme.message || '正在后台静默检测中小客户系统…' }}</p>
          <div v-if="dualStatus && !dualStatus.sme.ready" class="precheck-actions">
            <button type="button" class="solid tiny" @click="openLogin('sme')">打开中小客户系统登录</button>
          </div>
        </div>

        <div class="precheck-item" :class="{ ok: writeOpen, warn: dualStatus && !writeOpen }">
          <div class="precheck-title">
            <b>全局写开关</b>
            <span class="pill">{{ writeOpen ? '已开启' : '未开启' }}</span>
          </div>
          <p>{{ writeOpen ? '可执行删除 PCT/、二次分析与导入系统。' : '开启后可执行步骤 4–6。' }}</p>
        </div>
      </div>

      <div v-if="dualStatus && !dualStatus.allReady" class="guide-banner">
        <strong>预准备不通过指引：</strong>
        <span>请登录上方未就绪的 EASY 系统。完成登录后，回到工作台会自动检测。</span>
      </div>
      <p v-else-if="precheckOk && !operatorMatches" class="hint warn">{{ PCT_SAME_OPERATOR_REQUIRED }}</p>
      <p v-if="initError" class="hint warn">{{ initError }}</p>
    </section>

    <!-- 参数配置区 -->
    <section class="card params-card">
      <div class="section-head">
        <h3>收文账号（可多选）</h3>
        <div class="inline-actions">
          <button type="button" class="ghost tiny" :disabled="!precheckOk || loadingInit || running" @click="loadDualInit(true)">
            {{ loadingInit ? '加载中…' : '刷新账号与字典' }}
          </button>
          <button type="button" class="ghost tiny" :disabled="unifiedAccounts.length === 0 || running" @click="selectDefaultAccounts">默认勾选</button>
          <button type="button" class="ghost tiny" :disabled="unifiedAccounts.length === 0 || running" @click="selectAllAccounts">全选</button>
          <button type="button" class="ghost tiny" :disabled="selectedAccounts.length === 0 || running" @click="clearAllAccounts">清空</button>
        </div>
      </div>
      <div v-if="unifiedAccounts.length > 0" class="account-checks">
        <label v-for="acc in unifiedAccounts" :key="acc.key" class="account-chip">
          <input
            type="checkbox"
            :checked="selectedAccountKeys.includes(acc.key)"
            :disabled="running"
            @change="toggleAccount(acc.key, ($event.target as HTMLInputElement).checked)"
          />
          <span>{{ acc.label }}</span>
          <small v-if="!acc.largeId" class="only-tag">仅中小</small>
          <small v-else-if="!acc.smeId" class="only-tag">仅大客户</small>
        </label>
      </div>
      <p v-else class="hint">{{ precheckOk ? (loadingInit ? '正在加载双系统收文账号…' : '未读取到可用收文账号。') : '双系统均在线后自动加载收文账号列表。' }}</p>
    </section>

    <section class="card params-card">
      <h3>「来文二次下载」与「来文下载」查询条件</h3>
      <div class="sub-block">
        <h4>来文二次下载条件（步骤 2 导出并集、步骤 5 全量分析）</h4>
        <div class="form-grid">
          <label class="field">
            <span>申请类型</span>
            <ThemeSelect
              :model-value="replayQuery.applyType"
              :options="[...NOTICE_REPLAY_APPLY_TYPE_OPTIONS]"
              :disabled="running"
              @update:model-value="replayQuery.applyType = String($event) as '' | '1' | '2' | '3'"
            />
          </label>
          <label class="field">
            <span>发文日期</span>
            <div class="date-pair">
              <WDatePicker v-model="replayQuery.startTime" :max="replayQuery.endTime" placeholder="开始日期" />
              <span>到</span>
              <WDatePicker v-model="replayQuery.endTime" :min="replayQuery.startTime" placeholder="结束日期" />
            </div>
          </label>
          <label class="field">
            <span>申请号</span>
            <input v-model="replayQuery.applyNo" type="text" placeholder="请输入申请号" :disabled="running" />
          </label>
          <label class="field">
            <span>发明创造名称</span>
            <input v-model="replayQuery.caseName" type="text" placeholder="请输入发明创造名称" :disabled="running" />
          </label>
          <label class="field">
            <span>来文名称</span>
            <input v-model="replayQuery.noticeName" type="text" placeholder="请输入通知书名称" :disabled="running" />
          </label>
          <label class="field">
            <span>发文序号</span>
            <input v-model="replayQuery.xlh" type="text" placeholder="请输入发文序列号" :disabled="running" />
          </label>
        </div>
      </div>

      <div class="sub-block">
        <div class="section-head">
          <h4>来文下载条件（用于步骤 4 删除 PCT/ 开头官文）</h4>
          <label class="page-check">
            <input v-model="syncDownloadDateWithReplay" type="checkbox" :disabled="running" />
            <span>同步二次下载、待下载和导入来文的发文日期</span>
          </label>
        </div>
        <div class="form-grid">
          <label class="field">
            <span>下载状态</span>
            <ThemeSelect
              :model-value="downloadQuery.status"
              :options="[...NOTICE_UNGET_STATUS_OPTIONS]"
              :disabled="running"
              @update:model-value="downloadQuery.status = String($event) as '' | 'unprocess' | 'process'"
            />
          </label>
          <label class="field">
            <span>发文日期</span>
            <div class="date-pair">
              <WDatePicker v-model="downloadQuery.startTime" :disabled="running || syncDownloadDateWithReplay" :max="downloadQuery.endTime" placeholder="开始日期" />
              <span>到</span>
              <WDatePicker v-model="downloadQuery.endTime" :disabled="running || syncDownloadDateWithReplay" :min="downloadQuery.startTime" placeholder="结束日期" />
            </div>
          </label>
          <label class="field">
            <span>申请号</span>
            <input v-model="downloadQuery.appno" type="text" placeholder="请输入申请号" :disabled="running" />
          </label>
          <label class="field">
            <span>发明创造名称</span>
            <input v-model="downloadQuery.casename" type="text" placeholder="请输入发明创造名称" :disabled="running" />
          </label>
        </div>
      </div>
    </section>

    <section class="card params-card import-card" aria-labelledby="pct-import-heading">
      <div class="section-head import-head">
        <h3 id="pct-import-heading">「导入来文」查询条件（步骤 6 两轮导入）</h3>
        <label class="page-check">
          <input v-model="useCurrentAssayer" type="checkbox" :disabled="running" />
          <span>仅查当前分析人</span>
        </label>
        <span class="import-status">处理状态 <strong>未处理</strong></span>
      </div>
      <div class="import-group">
        <h4>文号</h4>
        <div class="import-grid import-identifiers">
          <div class="field">
            <div class="import-field-heading">
              <label class="import-field-label" for="pct-import-case-volume">我方文号</label>
              <label class="import-check">
                <input v-model="importQuery.is_fuzzy_query_case_volume" type="checkbox" :disabled="running" />
                <span>模糊查询</span>
              </label>
            </div>
            <textarea id="pct-import-case-volume" v-model="importQuery.case_volume" rows="2" placeholder="多个用分号/空格/换行分隔" :disabled="running" />
          </div>
          <label class="field">
            <span>申请号</span>
            <textarea v-model="importQuery.app_no" rows="2" placeholder="多个用分号/空格/换行分隔" :disabled="running" />
          </label>
        </div>
      </div>
      <div class="import-group">
        <h4>日期与时间</h4>
        <div class="import-grid import-dates">
          <label class="field">
            <span>官方发文日</span>
            <div class="date-pair">
              <WDatePicker v-model="importQuery.post_date_s" :disabled="running || syncDownloadDateWithReplay" :max="importQuery.post_date_e" placeholder="开始日期" />
              <span>到</span>
              <WDatePicker v-model="importQuery.post_date_e" :disabled="running || syncDownloadDateWithReplay" :min="importQuery.post_date_s" placeholder="结束日期" />
            </div>
          </label>
          <label class="field">
            <span>下载日期</span>
            <div class="date-pair">
              <WDatePicker v-model="importQuery.xiazairq_s" :max="importQuery.xiazairq_e" placeholder="开始日期" />
              <span>到</span>
              <WDatePicker v-model="importQuery.xiazairq_e" :min="importQuery.xiazairq_s" placeholder="结束日期" />
            </div>
          </label>
          <label class="field">
            <span>来文分析日期</span>
            <div class="date-pair">
              <WDatePicker v-model="importQuery.update_time_s" :max="importQuery.update_time_e" placeholder="开始日期" />
              <span>到</span>
              <WDatePicker v-model="importQuery.update_time_e" :min="importQuery.update_time_s" placeholder="结束日期" />
            </div>
          </label>
          <div class="field">
            <span>分析时间（时分秒）</span>
            <div class="date-pair import-time-pair">
              <input v-model="importQuery.update_time_shmm" type="text" aria-label="分析开始时间" placeholder="yyyy-MM-dd HH:mm:ss" :disabled="running" />
              <span>到</span>
              <input v-model="importQuery.update_time_ehmm" type="text" aria-label="分析结束时间" placeholder="yyyy-MM-dd HH:mm:ss" :disabled="running" />
            </div>
          </div>
        </div>
      </div>
      <div class="import-group">
        <h4>来文与案件</h4>
        <div class="import-grid import-case">
          <label class="field">
            <span>来文类型</span>
            <TreeOptionSelect
              :model-value="importQuery.filedesc"
              :options="fileTypeTreeOptions"
              :status="treeStatus(fileTypeTreeOptions)"
              empty-text="选择来文类型"
              @update:model-value="importQuery.filedesc = $event"
            />
          </label>
          <label class="field">
            <span>申请类型</span>
            <ThemeSelect
              :model-value="importQuery.apply_type"
              :options="applyTypeOptions"
              :disabled="running"
              @update:model-value="importQuery.apply_type = String($event)"
            />
          </label>
          <label class="field">
            <span>案件流向</span>
            <TreeOptionSelect :model-value="importQuery.flow_direction" :options="directionTreeOptions" :status="treeStatus(directionTreeOptions)" empty-text="选择案件流向" @update:model-value="importQuery.flow_direction = $event" />
          </label>
          <label class="field">
            <span>专利标签</span>
            <TreeOptionSelect :model-value="importQuery.apply_tags_id" :options="tagTreeOptions" :status="treeStatus(tagTreeOptions)" empty-text="暂无专利标签选项" @update:model-value="importQuery.apply_tags_id = $event" />
          </label>
          <label class="field">
            <span>优先审查</span>
            <ThemeSelect :model-value="importQuery.is_speed_checkd" :options="[...NOTICE_YES_NO_OPTIONS]" @update:model-value="importQuery.is_speed_checkd = String($event) as '' | '1' | '0'" />
          </label>
          <label class="field">
            <span>预审案件</span>
            <ThemeSelect :model-value="importQuery.hearing_the_case" :options="[...NOTICE_YES_NO_OPTIONS]" @update:model-value="importQuery.hearing_the_case = String($event) as '' | '1' | '0'" />
          </label>
          <label class="field">
            <span>案件中是否导入</span>
            <ThemeSelect :model-value="importQuery.files_is_case" :options="[...NOTICE_YES_NO_OPTIONS]" @update:model-value="importQuery.files_is_case = String($event) as '' | '1' | '0'" />
          </label>
          <label class="field">
            <span>排序栏位</span>
            <ThemeSelect :model-value="importQuery.orderby" :options="[...NOTICE_ORDERBY_OPTIONS]" @update:model-value="importQuery.orderby = String($event) as NoticeImportQuery['orderby']" />
          </label>
        </div>
      </div>
      <div class="import-group">
        <h4>客户与经办</h4>
        <div class="import-grid import-people">
          <label class="field">
            <span>客户名称</span>
            <input v-model="importQuery.customer_name" type="text" placeholder="请输入客户名称" :disabled="running" />
          </label>
          <label class="field">
            <span>客户代码</span>
            <input v-model="importQuery.customer_code" type="text" placeholder="请输入客户代码" :disabled="running" />
          </label>
          <label class="field">
            <span>客户国家(地区)</span>
            <TreeOptionSelect :model-value="importQuery.customer_country" :options="countryTreeOptions" :status="treeStatus(countryTreeOptions)" empty-text="选择国家(地区)" @update:model-value="importQuery.customer_country = $event" />
          </label>
          <label class="field">
            <span>申请人</span>
            <input v-model="importQuery.applicant_name" type="text" placeholder="请输入申请人" :disabled="running" />
          </label>
          <label class="field">
            <span>第一申请人行政区划</span>
            <input v-model="importQuery.app_area_name" type="text" placeholder="例如：广东省深圳市" :disabled="running" />
          </label>
          <label class="field">
            <span>外部案源人</span>
            <input v-model="importQuery.introducer" type="text" placeholder="请输入外部案源人" :disabled="running" />
          </label>
          <label class="field">
            <span>代理机构</span>
            <ThemeSelect :model-value="importQuery.agency_id" :options="agencyOptions" @update:model-value="importQuery.agency_id = String($event)" />
          </label>
          <label class="field">
            <span>所属分部</span>
            <TreeOptionSelect :model-value="importQuery.branch_dept_id" :options="branchTreeOptions" :status="treeStatus(branchTreeOptions)" empty-text="选择所属分部" @update:model-value="importQuery.branch_dept_id = $event" />
          </label>
          <label class="field">
            <span>业务助理</span>
            <TreeOptionSelect :model-value="importQuery.sales_help" :options="userTreeOptions" :status="treeStatus(userTreeOptions)" empty-text="选择业务助理" @update:model-value="importQuery.sales_help = $event" />
          </label>
          <label class="field">
            <span>分析人员</span>
            <TreeOptionSelect
              :model-value="selectedAssayer"
              :options="analystTreeOptions"
              :status="treeStatus(analystTreeOptions)"
              :disabled="running || starting"
              empty-text="暂无人员字典"
              @update:model-value="selectAssayer"
            />
          </label>
        </div>
      </div>
      <div class="import-options">
        <span class="import-field-label">接口接收</span>
        <label class="import-check">
          <input v-model="importQuery.is_hz_interfice" type="checkbox" :disabled="running" />
          <span>光华导入官文</span>
        </label>
      </div>
    </section>

    <!-- 执行控制 -->
    <section class="card action-bar">
      <div class="action-buttons">
        <button type="button" class="ghost" :disabled="starting || checkingSystems || running || !precheckOk || selectedAccounts.length === 0" @click="executeStep1Only">
          仅导出并集清单
        </button>
        <button type="button" class="solid" :disabled="starting || checkingSystems || running || !operatorMatches || !writeOpen || (!canResumeBatch && selectedAccounts.length === 0)" @click="executeFullWorkflow()">
          {{ running ? '正在执行…' : starting ? '正在准备…' : importReviewBlocked ? '复核待处理记录' : canResumeBatch ? '续办上次全流程' : '开始执行全流程' }}
        </button>
        <button v-if="canResumeBatch" type="button" class="ghost" :disabled="starting || checkingSystems || running || !operatorMatches || !writeOpen" @click="executeFullWorkflow(true)">
          重新办
        </button>
        <button v-if="running" type="button" class="ghost warn-btn" @click="abortExecution">中止执行</button>
      </div>
      <p v-if="runError" class="hint warn">{{ runError }}</p>
      <p v-else-if="executionHint" class="hint">{{ executionHint }}</p>
    </section>

    <!-- 并集清单结果与预览 -->
    <section class="card progress-card">
      <div class="section-head">
        <h3>步骤 2 · 导出未导入并集清单</h3>
        <div class="inline-actions">
          <span class="step-badge" :class="step1Status">{{ statusBadgeLabel(step1Status) }}</span>
          <button v-if="step1Result" type="button" class="ghost tiny" @click="downloadUnionExcel">重新下载并集 Excel</button>
        </div>
      </div>
      <p class="hint">{{ step1Detail }}</p>
      <p v-if="partialExportSummary" class="hint">{{ partialExportSummary }}</p>
      <p v-if="!precheckOk && !running" class="hint">确认两套 EASY 会话后自动恢复本批次的清单和进度。</p>
      <div v-if="step1Logs.length" v-follow-log="[isActive, step1Logs.length, step1Logs.at(-1)]" class="log-box" role="region" aria-label="清单导出记录" tabindex="0">
        <div v-for="(line, idx) in step1Logs" :key="idx" class="log-line">{{ line }}</div>
      </div>
      <div v-if="previewRows.length" ref="previewTableHost" class="preview-table-wrap" role="region" aria-label="未导入并集预览" tabindex="0">
        <table class="grid preview-table" :style="previewTableStyle">
          <colgroup>
            <col v-for="(width, index) in previewWidths" :key="index" :style="{ width: width + 'px' }" />
          </colgroup>
          <thead>
            <tr>
              <th v-for="heading in previewSheet[0]" :key="heading" scope="col">{{ heading }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(row, index) in previewRows" :key="row.key">
              <td v-for="(cell, column) in previewSheet[index + 1]" :key="column">
                <span class="preview-cell" v-hint.clip="cell">{{ cell }}</span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-if="previewPages > 1" class="inline-actions preview-pager">
        <span class="hint">预览 {{ previewPage }}/{{ previewPages }} 页 · {{ previewTotal }} 条</span>
        <button type="button" class="ghost tiny" :disabled="previewPage <= 1" @click="previewPage--">上一页</button>
        <button type="button" class="ghost tiny" :disabled="previewPage >= previewPages" @click="previewPage++">下一页</button>
      </div>
    </section>

    <!-- 双系统并行进度监控 -->
    <section class="card progress-card" aria-labelledby="pct-parallel-heading">
      <div class="section-head">
        <h3 id="pct-parallel-heading">步骤 3 · 双系统并行处理</h3>
        <div class="parallel-recovery-settings">
          <label>
            <span>队列空闲等待</span>
            <ThemeSelect v-model="replayQueueWaitMinutes" :options="replayQueueWaitOptions" :disabled="running || starting" aria-label="队列空闲等待" />
          </label>
          <label>
            <span>失败后新窗口补跑</span>
            <ThemeSelect v-model="replayRetryLimit" :options="replayRetryOptions" :disabled="running || starting" aria-label="失败后新窗口补跑" />
          </label>
        </div>
        <div class="inline-actions">
          <button v-if="canResumeBatch" type="button" class="solid tiny"
            :disabled="starting || checkingSystems || running || !operatorMatches || !writeOpen" @click="executeFullWorkflow()">
            {{ running ? '正在执行…' : starting ? '正在准备…' : importReviewBlocked ? '复核待处理记录' : '续办上次全流程' }}
          </button>
          <button v-if="canResumeBatch" type="button" class="ghost tiny"
            :disabled="starting || checkingSystems || running || !operatorMatches || !writeOpen" @click="executeFullWorkflow(true)">
            重新办
          </button>
          <span class="step-badge" :class="parallelStatus" role="status">{{ !running && importReviewBlocked ? '已复核 · 批次未完成' : statusBadgeLabel(parallelStatus) }}</span>
        </div>
      </div>
      <div class="dual-progress-grid">
        <section v-for="prog in [largeProgress, smeProgress]" :key="prog.mode" class="system-progress">
          <h4>{{ prog.mode === 'large' ? '大客户系统' : '中小客户系统' }}</h4>
          <div class="step-row">
            <span>步骤 4 · 删除 PCT/ 待下载官文</span>
            <span class="step-badge" :class="prog.step4Status">{{ prog.step4Status === 'running' && prog.step5Status === 'done' ? '复查中' : statusBadgeLabel(prog.step4Status) }}</span>
            <small>{{ prog.step4Detail }}</small>
          </div>
          <div class="step-row">
            <span>步骤 5 · 来文二次下载全量分析</span>
            <span class="step-badge" :class="prog.step5Status">{{ statusBadgeLabel(prog.step5Status) }}</span>
            <small>{{ prog.step5Detail }}</small>
          </div>
          <div class="step-row">
            <span>步骤 6 · 两轮导入来文</span>
            <span class="step-badge" :class="prog.step6Status">{{ statusBadgeLabel(prog.step6Status) }}</span>
            <small>{{ prog.step6Detail }}</small>
          </div>
          <div v-if="prog.logs.length" v-follow-log="[isActive, prog.logs.length, prog.logs.at(-1)]" class="log-box" role="region" :aria-label="prog.mode === 'large' ? '大客户运行记录' : '中小客户运行记录'" tabindex="0">
            <div v-for="(line, idx) in prog.logs" :key="idx" class="log-line">{{ line }}</div>
          </div>
        </section>
      </div>
    </section>
  </div>
</template>

<style scoped>
.pct-notice-page { display: flex; flex-direction: column; gap: 16px; }
.section-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.parallel-recovery-settings { display: flex; flex-wrap: wrap; justify-content: center; gap: 8px 18px; }
.parallel-recovery-settings label { display: flex; align-items: center; gap: 8px; font-size: 12px; white-space: nowrap; }
.parallel-recovery-settings :deep(.theme-select) { min-width: 92px; }
.inline-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.precheck-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; margin-top: 12px; }
.precheck-item { border: 1px solid var(--line, #e2e8f0); border-radius: 10px; padding: 12px; background: var(--surface-soft, #f8fafc); }
.precheck-item.ok { border-color: #86efac; background: #f0fdf4; }
.precheck-item.fail { border-color: #fca5a5; background: #fef2f2; }
.precheck-item.warn { border-color: #fde047; background: #fefce8; }
.precheck-title { display: flex; align-items: center; justify-content: space-between; margin-bottom: 6px; }
.precheck-item p { margin: 0; font-size: 13px; color: var(--ink-2, #475569); }
.precheck-actions { margin-top: 8px; }
.pill { font-size: 12px; padding: 2px 8px; border-radius: 999px; background: rgba(15, 23, 42, 0.08); }
.guide-banner { margin-top: 12px; padding: 10px 12px; border-radius: 8px; background: #fff7ed; border: 1px solid #fdba74; color: #9a3412; font-size: 13px; }
.account-checks { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 10px; }
.account-chip { display: inline-flex; align-items: center; gap: 6px; padding: 6px 10px; border: 1px solid var(--line, #e2e8f0); border-radius: 8px; background: #fff; cursor: pointer; font-size: 13px; }
.only-tag { font-size: 11px; color: #64748b; background: #f1f5f9; padding: 1px 5px; border-radius: 4px; }
.sub-block { margin-top: 14px; padding-top: 12px; border-top: 1px dashed var(--line, #e2e8f0); }
.sub-block h4 { margin: 0 0 10px; font-size: 14px; }
.form-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 12px; }
.field { display: flex; flex-direction: column; gap: 6px; font-size: 13px; }
.field > span, .import-field-label { font-weight: 600; color: var(--ink-2, #334155); }
.date-pair { display: flex; align-items: center; gap: 6px; }
.import-card { container: pct-import / inline-size; }
.import-head { padding-bottom: 14px; }
.import-head h3 { margin: 0; }
.import-status { display: inline-flex; align-items: center; gap: 7px; padding: 5px 10px; border-radius: 999px; background: var(--surface-soft, #f8fafc); color: var(--ink-3, #64748b); font-size: 12px; }
.import-status strong { color: var(--ink-2, #334155); }
.import-group, .import-options { border-top: 1px solid var(--line, #e2e8f0); padding-top: 14px; }
.import-group + .import-group, .import-options { margin-top: 16px; }
.import-group h4 { margin: 0 0 10px; font-size: 13px; color: var(--ink, #1e293b); }
.import-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px 14px; }
.import-grid .field { min-width: 0; }
.import-grid .field > span, .import-field-heading { min-height: 18px; }
.import-field-heading { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 14px; }
.import-identifiers textarea { min-height: 60px; resize: vertical; }
.import-grid input[type="text"], .import-dates :deep(.w-date-picker > input) { min-height: 36px; }
.import-grid input[type="text"] { padding: 0 10px; }
.import-dates .date-pair { display: grid; grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr); }
.import-dates .date-pair > span:not(.w-date-picker) { color: var(--ink-3, #64748b); }
.import-dates :deep(.w-date-picker), .import-time-pair input { width: 100%; min-width: 0; }
.import-time-pair input { font-variant-numeric: tabular-nums; }
.import-grid :deep(.theme-select-status) { display: flex; align-items: center; min-height: 36px; padding: 0 10px; border: 1px solid var(--line, #e2e8f0); border-radius: 10px; color: var(--ink-3, #64748b); background: var(--surface-soft, #f8fafc); }
.import-options { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 16px; font-size: 13px; }
.import-check { display: flex; align-items: center; gap: 6px; align-self: flex-start; }
.import-check input { width: auto; margin: 0; }
@container pct-import (min-width: 460px) {
  .import-identifiers, .import-case, .import-people { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@container pct-import (min-width: 700px) {
  .import-dates { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@container pct-import (min-width: 880px) {
  .import-case { grid-template-columns: repeat(4, minmax(0, 1fr)); }
}
@container pct-import (min-width: 1100px) {
  .import-people { grid-template-columns: repeat(5, minmax(0, 1fr)); }
}
@container pct-import (min-width: 1380px) {
  .import-dates { grid-template-columns: repeat(4, minmax(0, 1fr)); }
}
.action-bar { display: flex; flex-direction: column; gap: 8px; }
.action-buttons { display: flex; flex-wrap: wrap; gap: 10px; }
.dual-progress-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 320px), 1fr)); gap: 12px; margin-top: 12px; }
.system-progress { min-width: 0; padding: 12px; border: 1px solid var(--line, #e2e8f0); border-radius: 10px; background: var(--surface-soft, #f8fafc); }
.system-progress h4 { margin: 0 0 4px; font-size: 14px; }
.system-progress .step-row:last-of-type { border-bottom: 0; }
.step-row { display: grid; grid-template-columns: 1fr auto; gap: 4px 10px; padding: 8px 0; border-bottom: 1px solid var(--line, #f1f5f9); align-items: center; }
.step-row small { grid-column: 1 / -1; color: var(--ink-3, #64748b); }
.step-badge { font-size: 12px; padding: 2px 8px; border-radius: 999px; background: #f1f5f9; color: #475569; }
.step-badge.running { background: #dbeafe; color: #1d4ed8; }
.step-badge.done { background: #dcfce7; color: #15803d; }
.step-badge.error { background: #fee2e2; color: #b91c1c; }
.step-badge.paused { background: #fef3c7; color: #92400e; }
.log-box { margin-top: 10px; max-height: 180px; overflow: hidden auto; contain: paint; overflow-anchor: none; border: 1px solid #f2d6e5; border-radius: 12px; padding: 6px 12px; background: linear-gradient(145deg, #fff5fa, #fffafd); color: #55334b; font-size: 12px; }
.log-box:focus-visible { outline: 2px solid var(--pink, #d94d8a); outline-offset: 2px; }
.log-line { display: flex; align-items: baseline; gap: 8px; padding: 4px 0; line-height: 1.55; overflow-wrap: anywhere; }
.log-line::before { content: ''; flex: 0 0 5px; height: 5px; align-self: flex-start; margin-top: 7px; border-radius: 50%; background: #dd83aa; }
.log-line + .log-line { border-top: 1px dashed #f3dce9; }
.preview-table-wrap { margin-top: 12px; min-width: 0; max-height: 320px; overflow: hidden auto; contain: paint; overflow-anchor: none; }
.preview-pager { justify-content: flex-end; margin-top: 8px; }
.preview-table { width: 100%; table-layout: fixed; }
.preview-table th { overflow-wrap: anywhere; }
.preview-cell { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.hint.warn { color: #b91c1c; }
</style>

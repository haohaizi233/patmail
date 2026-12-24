<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import ThemeSelect from '../../shell/components/ThemeSelect.vue'
import WDatePicker from '../../shell/components/WDatePicker.vue'
import { isEasyOrigin } from '../../api/config'
import { FILE_SEARCH_TIMEOUT_MS, type FileSearchTimeoutMs } from '../../api/file-search-params'
import type { BasicDataSnapshot, FileTypeTreeSnapshot } from '../../api/dictionaries/types'
import type { FileSearchResult, PatentFile } from '../../api/file-search-types'
import { downloadXlsxSheets } from '../../customer/xlsx-table'
import type { CustomerMode } from '../../settings/customer-mode'
import { tabOrigin } from '../../shared/connection'
import { MessageType, type DualSystemStatusSnapshot, type MessageBridge } from '../../shared/message'
import { useTopProgress, type TopProgress } from '../composables/useTopProgress'
import { useWorkspace } from '../composables/useWorkspace'
import { runPagedFetch, type PageFetchResult } from '../page-pool'
import { PermitPool } from '../../utils/permit-pool'
import {
  checkDualEasySystems,
  createWorkflowBridge,
  openDualEasyLogin
} from '../services/full-page-bridge'
import {
  buildMismatchExportFilename,
  buildMismatchWorkbookSheets,
  evaluateMismatchRow,
  resolveMismatchFilterIds,
  summarizeMismatchRows,
  systemModeLabel,
  type MismatchCheckRow,
  type MismatchFilterResolution
} from '../../workflow/mismatch-check'
import {
  parseMismatchWorkbookBuffer,
  type MismatchExcelImportResult
} from '../../workflow/mismatch-excel-import'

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

const STORAGE_KEY = 'patmail.mismatchCheckWorkflow.params.v1'
const SYSTEM_MODES = ['large', 'sme'] as const
const TOTAL_CONCURRENCY = 6
const PAGE_SIZE = 100
const DEFAULT_RETRY_COUNT = 3
const retryOptions = [0, 1, 2, 3, 4, 5].map(value => ({ value, label: `${value} 次` }))

const bridges: Record<CustomerMode, MessageBridge> = {
  large: createWorkflowBridge('mismatch-check', 'large'),
  sme: createWorkflowBridge('mismatch-check', 'sme')
}

const { connection } = useWorkspace()

interface SystemProgressState {
  status: 'idle' | 'resolving' | 'querying' | 'done' | 'error' | 'cancelled' | 'skipped'
  total: number
  fetched: number
  completedPages: number
  totalPages: number
  mismatchCount: number
  message: string
  resolved?: MismatchFilterResolution
}

function emptySystemState(): SystemProgressState {
  return {
    status: 'idle',
    total: 0,
    fetched: 0,
    completedPages: 0,
    totalPages: 0,
    mismatchCount: 0,
    message: '待筛查'
  }
}

function formatDate(d: Date): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function defaultDateRange(): { start: string; end: string } {
  const end = new Date()
  const start = new Date(end)
  start.setDate(end.getDate() - 6)
  return { start: formatDate(start), end: formatDate(end) }
}

const defaults = defaultDateRange()
const selectedModes = ref<CustomerMode[]>(['large', 'sme'])
const finishDateStart = ref(defaults.start)
const finishDateEnd = ref(defaults.end)
const timeoutMs = ref<FileSearchTimeoutMs>(300_000)
const retryCount = ref(DEFAULT_RETRY_COUNT)

const timeoutOptions = FILE_SEARCH_TIMEOUT_MS.map(ms => ({
  value: ms,
  label: `${Math.round(ms / 60_000)} 分钟`
}))

const checkingSystems = ref(false)
const dualStatus = ref<DualSystemStatusSnapshot | null>(null)
const running = ref(false)
const cancelled = ref(false)
const errorMessage = ref('')
const statusMessage = ref('')
const activeTab = ref<'mismatch' | 'all'>('mismatch')
const keyword = ref('')
const results = ref<MismatchCheckRow[]>([])
const activeRunModes = ref<CustomerMode[]>([])
const excelInputRef = ref<HTMLInputElement | null>(null)
const importingExcel = ref(false)
const offlineSource = ref<{
  fileName: string
  buffer: ArrayBuffer
  result: MismatchExcelImportResult
} | null>(null)

const systemStates = reactive<Record<CustomerMode, SystemProgressState>>({
  large: emptySystemState(),
  sme: emptySystemState()
})

let disposed = false
let runToken = 0
let activeController: AbortController | null = null
const seenRowKeys = new Set<string>()

let checkTimer: ReturnType<typeof setTimeout> | undefined
let checkPending = false
const checkBlocked = computed(() => checkingSystems.value || running.value)
const browserTabs = typeof chrome === 'undefined' ? undefined : chrome.tabs

async function silentCheckDualSystems(): Promise<DualSystemStatusSnapshot | null> {
  if (checkingSystems.value || running.value || disposed) return null
  checkingSystems.value = true
  try {
    const snap = await checkDualEasySystems()
    if (!disposed) dualStatus.value = snap
    return snap
  } finally {
    if (!disposed) checkingSystems.value = false
  }
}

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

function loadSavedParams(): void {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (Array.isArray(parsed.selectedModes)) {
      const valid = parsed.selectedModes.filter((m): m is CustomerMode => m === 'large' || m === 'sme')
      if (valid.length > 0) selectedModes.value = valid
    }
    if (typeof parsed.finishDateStart === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(parsed.finishDateStart)) {
      finishDateStart.value = parsed.finishDateStart
    }
    if (typeof parsed.finishDateEnd === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(parsed.finishDateEnd)) {
      finishDateEnd.value = parsed.finishDateEnd
    }
    if (typeof parsed.timeoutMs === 'number' && (FILE_SEARCH_TIMEOUT_MS as readonly number[]).includes(parsed.timeoutMs)) {
      timeoutMs.value = parsed.timeoutMs as FileSearchTimeoutMs
    }
    const savedRetry = retryOptions.find(option => option.value === parsed.retryCount)
    if (savedRetry) retryCount.value = savedRetry.value
  } catch {
    // ignore storage errors
  }
}

watch([selectedModes, finishDateStart, finishDateEnd, timeoutMs, retryCount], () => {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      selectedModes: selectedModes.value,
      finishDateStart: finishDateStart.value,
      finishDateEnd: finishDateEnd.value,
      timeoutMs: timeoutMs.value,
      retryCount: retryCount.value
    }))
  } catch {
    // ignore storage errors
  }
}, { deep: true })

onMounted(() => {
  loadSavedParams()
  window.addEventListener('focus', scheduleSystemCheck)
  document.addEventListener('visibilitychange', onVisibilityChange)
  browserTabs?.onUpdated?.addListener(onEasyTabUpdated)
  browserTabs?.onRemoved?.addListener(onEasyTabRemoved)
  if (props.isActive) void silentCheckDualSystems()
})

onBeforeUnmount(() => {
  disposed = true
  runToken += 1
  activeController?.abort()
  activeController = null
  if (checkTimer !== undefined) {
    clearTimeout(checkTimer)
    checkTimer = undefined
  }
  window.removeEventListener('focus', scheduleSystemCheck)
  document.removeEventListener('visibilitychange', onVisibilityChange)
  browserTabs?.onUpdated?.removeListener(onEasyTabUpdated)
  browserTabs?.onRemoved?.removeListener(onEasyTabRemoved)
})

async function handleOpenLogin(mode: CustomerMode): Promise<void> {
  await openDualEasyLogin(mode)
}

function toggleMode(mode: CustomerMode): void {
  if (running.value) return
  if (selectedModes.value.includes(mode)) {
    if (selectedModes.value.length === 1) return
    selectedModes.value = selectedModes.value.filter(m => m !== mode)
  } else {
    selectedModes.value = [...selectedModes.value, mode]
  }
}

function applyPreset(days: number): void {
  if (running.value) return
  const end = new Date()
  if (days === 1) {
    const y = new Date(end)
    y.setDate(end.getDate() - 1)
    finishDateStart.value = formatDate(y)
    finishDateEnd.value = formatDate(y)
    return
  }
  const start = new Date(end)
  start.setDate(end.getDate() - (days - 1))
  finishDateStart.value = formatDate(start)
  finishDateEnd.value = formatDate(end)
}

const topProgress = computed<TopProgress>(() => {
  if (!running.value) {
    return { visible: false, done: 0, total: 0, percent: 0, eta: '', status: 'idle', label: '', summary: '', detail: '' }
  }
  const active = activeRunModes.value.length > 0 ? activeRunModes.value : selectedModes.value
  const totalPages = active.reduce((acc, m) => acc + Math.max(systemStates[m].totalPages, 1), 0)
  const donePages = active.reduce((acc, m) => acc + systemStates[m].completedPages, 0)
  const percent = totalPages > 0 ? Math.min(99, Math.max(4, Math.round((donePages / totalPages) * 100))) : 4
  const detail = active.map(m => `${systemModeLabel(m)}: ${systemStates[m].message}`).join(' ｜ ')
  return {
    visible: true,
    done: donePages,
    total: totalPages,
    percent,
    eta: '',
    status: 'running',
    label: '货不对板筛查',
    summary: `已完成 ${donePages}/${totalPages} 页 · 已输出 ${results.value.length} 条`,
    detail
  }
})

useTopProgress(topProgress, computed(() => props.isActive))

function systemStatusText(mode: CustomerMode): string {
  const info = dualStatus.value?.[mode]
  if (!info) return checkingSystems.value ? '自动检测中...' : '等待检测'
  if (info.ready) {
    const who = info.displayName || info.loginName
    return who ? `已登录（${who}）` : '已登录'
  }
  return info.message || '未登录或未连接'
}

function isSystemReady(mode: CustomerMode): boolean {
  return dualStatus.value?.[mode]?.ready === true
}

function systemHostLabel(mode: CustomerMode): string {
  const origin = dualStatus.value?.[mode]?.origin
  const host = origin ? origin.replace(/^https?:\/\//, '') : ''
  const label = systemModeLabel(mode)
  return host ? `${label}（${host}）` : label
}

const canStart = computed(() => {
  if (running.value) return false
  if (!finishDateStart.value || !finishDateEnd.value) return false
  if (finishDateStart.value > finishDateEnd.value) return false
  return selectedModes.value.length > 0
})

async function loadSystemFilterResolution(mode: CustomerMode, signal: AbortSignal): Promise<MismatchFilterResolution> {
  const bridge = bridges[mode]
  const basicRes = await bridge.request({ type: MessageType.LoadDictionary, payload: { kind: 'basic', force: false } }, signal)
  if (basicRes.type === MessageType.Error) throw new Error(basicRes.payload.message)
  if (basicRes.type !== MessageType.DictionaryResult) {
    throw new Error(`${systemModeLabel(mode)}读取基础字典失败。`)
  }
  if (!basicRes.payload.ok) {
    throw new Error(basicRes.payload.error.message)
  }
  if (basicRes.payload.data.kind !== 'basic') {
    throw new Error(`${systemModeLabel(mode)}基础字典类型不匹配。`)
  }
  const basic = basicRes.payload.data as BasicDataSnapshot
  const provisional = resolveMismatchFilterIds(basic, null)
  if (!provisional.caseTypeId) {
    throw new Error(`${systemModeLabel(mode)}未找到案件类型「专利」。`)
  }
  const ftRes = await bridge.request({
    type: MessageType.LoadDictionary,
    payload: { kind: 'fileType', caseTypeId: provisional.caseTypeId, force: false }
  }, signal)
  if (ftRes.type === MessageType.Error) throw new Error(ftRes.payload.message)
  if (ftRes.type !== MessageType.DictionaryResult) {
    throw new Error(`${systemModeLabel(mode)}读取文件类型树失败。`)
  }
  if (!ftRes.payload.ok) {
    throw new Error(ftRes.payload.error.message)
  }
  if (ftRes.payload.data.kind !== 'fileType') {
    throw new Error(`${systemModeLabel(mode)}文件类型树返回异常。`)
  }
  const fileType = ftRes.payload.data as FileTypeTreeSnapshot
  const resolved = resolveMismatchFilterIds(basic, fileType)
  if (!resolved.ok) {
    throw new Error(`${systemModeLabel(mode)}缺少筛选字典：${resolved.missing.join('、')}`)
  }
  return resolved
}

function appendStreamRows(mode: CustomerMode, items: readonly PatentFile[], token: number): void {
  if (disposed || token !== runToken) return
  const state = systemStates[mode]
  const incoming: MismatchCheckRow[] = []
  let mismatchDelta = 0
  for (const file of items) {
    const key = `${mode}:${file.fileId}`
    if (seenRowKeys.has(key)) continue
    seenRowKeys.add(key)
    const row = evaluateMismatchRow(file, mode)
    incoming.push(row)
    if (row.isMismatch) mismatchDelta += 1
  }
  if (incoming.length > 0) {
    results.value = [...results.value, ...incoming]
    state.fetched += incoming.length
    state.mismatchCount += mismatchDelta
  }
}

async function runSingleSystem(
  mode: CustomerMode,
  token: number,
  signal: AbortSignal,
  pool: PermitPool,
  exclusiveConcurrency: boolean
): Promise<void> {
  const state = systemStates[mode]
  state.status = 'resolving'
  state.message = '正在读取站点字典...'

  const resolved = await loadSystemFilterResolution(mode, signal)
  if (disposed || token !== runToken || signal.aborted) return
  state.resolved = resolved

  const bridge = bridges[mode]
  const resolvedFields: Record<string, string> = {
    case_type: resolved.caseTypeId,
    customer_country: resolved.customerCountry,
    filetype: resolved.filetypeId,
    i_ctrl_proc: resolved.ctrlProcId,
    proc_status: resolved.procStatusId,
    finish_date_s: finishDateStart.value,
    finish_date_e: finishDateEnd.value
  }

  state.status = 'querying'
  state.message = '正在查询第 1 页以探测总页数...'

  const retries = retryCount.value
  const modeHint = exclusiveConcurrency ? '独享 6 路并发拉取中' : '共享 6 路并发拉取中'
  let firstError = '第 1 页文件查询返回异常。'
  const fetchPage = async (page: number): Promise<PageFetchResult<FileSearchResult>> => {
    const res = await pool.run(() => bridge.request({
      type: MessageType.SearchFiles,
      payload: {
        query: {
          resolvedFields,
          includeApplicationType: true,
          pageIndex: page,
          pageSize: PAGE_SIZE
        },
        timeoutMs: timeoutMs.value,
        batch: true
      }
    }, signal), signal)

    if (res.type === MessageType.Error) {
      if (page === 1) firstError = res.payload.message
      return { ok: false, session: false }
    }
    if (res.type !== MessageType.SearchFilesResult) {
      return { ok: false, session: false, retry: false }
    }
    if (res.payload.ok) return { ok: true, rows: [res.payload.data] }
    const { code, message, status } = res.payload.error
    if (page === 1) firstError = message
    return {
      ok: false,
      session: code === 'SESSION_EXPIRED',
      retry: code === 'REQUEST_TIMEOUT' || code === 'NETWORK_ERROR' ||
        (code === 'HTTP_ERROR' && (status === 429 || (status !== undefined && status >= 500)))
    }
  }

  const pageOptions = {
    concurrency: TOTAL_CONCURRENCY,
    attempts: retries + 1,
    signal,
    onRetry: (page: number, retry: number) => {
      state.message = `第 ${page} 页查询失败，正在重试（${retry}/${retries}），已输出 ${state.fetched} 条`
    },
    onPage: (page: number, [data]: FileSearchResult[]) => {
      if (disposed || token !== runToken || signal.aborted) return
      if (page === 1) {
        state.total = data.total
        state.totalPages = Math.max(1, data.totalPages)
      }
      state.completedPages += 1
      appendStreamRows(mode, data.items, token)
      state.message = `${modeHint}：已完成 ${state.completedPages}/${state.totalPages} 页（已输出 ${state.fetched} 条，异常 ${state.mismatchCount} 条）`
    }
  }

  const firstMissed = await runPagedFetch([1], fetchPage, pageOptions)
  if (disposed || token !== runToken || signal.aborted) return
  if (firstMissed.length > 0) throw new Error(firstError)

  const remainingPages = state.total > 0 ? Array.from({ length: state.totalPages - 1 }, (_, i) => i + 2) : []
  const missed = await runPagedFetch(remainingPages, fetchPage, pageOptions)

  if (disposed || token !== runToken || signal.aborted) return

  if (missed.length > 0) {
    state.status = 'error'
    state.message = `部分页拉取失败（第 ${missed.join('、')} 页），已输出 ${state.fetched} 条`
    throw new Error(`${systemModeLabel(mode)}有 ${missed.length} 页未能成功拉取（第 ${missed.slice(0, 5).join('、')} 页${missed.length > 5 ? '等' : ''}）。`)
  }

  state.status = 'done'
  state.message = `完成：共 ${state.fetched} 条，异常 ${state.mismatchCount} 条`
}

import { createWorkflowTelemetrySession } from '../../telemetry'

const mismatchTelemetry = createWorkflowTelemetrySession('mismatchCheck')

async function startCheck(): Promise<void> {
  mismatchTelemetry.start()
  try {
    await startCheckInner()
    if (cancelled.value) {
      mismatchTelemetry.cancel('user_cancelled')
    } else if (errorMessage.value && results.value.length === 0) {
      mismatchTelemetry.complete({ status: 'failed', error: new Error(errorMessage.value) })
    } else {
      mismatchTelemetry.recordItems('verified', results.value.length)
      mismatchTelemetry.complete({ status: 'success' })
    }
  } catch (error) {
    mismatchTelemetry.complete({ status: 'failed', error })
    throw error
  }
}

async function startCheckInner(): Promise<void> {
  if (!canStart.value) return
  errorMessage.value = ''
  statusMessage.value = ''
  cancelled.value = false

  const snap = await silentCheckDualSystems()
  if (disposed) return

  const runnableModes = selectedModes.value.filter(mode => snap?.[mode]?.ready ?? isSystemReady(mode))
  const skippedModes = selectedModes.value.filter(mode => !runnableModes.includes(mode))

  if (runnableModes.length === 0) {
    errorMessage.value = '所选系统均未登录 EASY，请先至少登录一个系统后再启动。'
    return
  }

  const token = ++runToken
  activeController?.abort()
  const controller = new AbortController()
  activeController = controller

  running.value = true
  offlineSource.value = null
  activeRunModes.value = runnableModes
  results.value = []
  seenRowKeys.clear()
  for (const mode of SYSTEM_MODES) {
    systemStates[mode] = emptySystemState()
  }
  for (const mode of skippedModes) {
    systemStates[mode].status = 'skipped'
    systemStates[mode].message = '未登录，本次已跳过'
  }

  const pool = new PermitPool(TOTAL_CONCURRENCY)
  const exclusiveConcurrency = runnableModes.length === 1

  try {
    await Promise.all(runnableModes.map(async mode => {
      try {
        await runSingleSystem(mode, token, controller.signal, pool, exclusiveConcurrency)
      } catch (err) {
        if (disposed || token !== runToken || controller.signal.aborted) return
        const msg = err instanceof Error ? err.message : String(err)
        systemStates[mode].status = 'error'
        systemStates[mode].message = msg
        errorMessage.value = errorMessage.value
          ? `${errorMessage.value}；${systemModeLabel(mode)}：${msg}`
          : `${systemModeLabel(mode)}：${msg}`
      }
    }))

    if (!disposed && token === runToken) {
      if (cancelled.value) {
        for (const mode of runnableModes) {
          const state = systemStates[mode]
          if (state.status !== 'resolving' && state.status !== 'querying') continue
          state.status = 'cancelled'
          state.message = `已取消（已输出 ${state.fetched} 条）`
        }
      }
      const sum = summarizeMismatchRows(results.value)
      const skipNote = skippedModes.length > 0 ? `（已跳过未登录系统：${skippedModes.map(systemModeLabel).join('、')}）` : ''
      statusMessage.value = cancelled.value
        ? `筛查已取消，已流式输出 ${sum.total} 条，其中货不对板异常 ${sum.mismatchCount} 条。`
        : `筛查完成：共 ${sum.total} 条文件记录，货不对板异常 ${sum.mismatchCount} 条${skipNote}。`
      activeTab.value = sum.mismatchCount > 0 ? 'mismatch' : 'all'
    }
  } finally {
    if (activeController === controller) activeController = null
    if (!disposed && token === runToken) {
      running.value = false
      activeRunModes.value = []
    }
  }
}

function cancelCheck(): void {
  if (!running.value || cancelled.value) return
  cancelled.value = true
  statusMessage.value = '正在停止筛查并保留已拉取结果...'
  activeController?.abort()
}

const summary = computed(() => summarizeMismatchRows(results.value))
const showSystemColumn = computed(() =>
  selectedModes.value.length > 1 ||
  new Set(results.value.map(r => r.systemMode)).size > 1 ||
  offlineSource.value?.result.hasSystemColumn === true
)

const filteredRows = computed(() => {
  const base = activeTab.value === 'mismatch'
    ? results.value.filter(r => r.isMismatch)
    : results.value
  const q = keyword.value.trim().toLowerCase()
  if (!q) return base
  return base.filter(r =>
    r.caseVolume.toLowerCase().includes(q) ||
    r.customerVolume.toLowerCase().includes(q) ||
    r.fileName.toLowerCase().includes(q) ||
    r.extractedWenhao.toLowerCase().includes(q) ||
    r.customerName.toLowerCase().includes(q)
  )
})

const previewRows = computed(() => filteredRows.value.slice(0, 500))

async function readFileArrayBuffer(file: File): Promise<ArrayBuffer> {
  if (typeof file.arrayBuffer === 'function') {
    return file.arrayBuffer()
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as ArrayBuffer)
    reader.onerror = () => reject(reader.error ?? new Error('读取文件失败。'))
    reader.readAsArrayBuffer(file)
  })
}

function applyOfflineResult(fileName: string, buffer: ArrayBuffer, parsed: MismatchExcelImportResult): void {
  offlineSource.value = { fileName, buffer, result: parsed }
  results.value = parsed.rows
  const sum = summarizeMismatchRows(parsed.rows)
  activeTab.value = sum.mismatchCount > 0 ? 'mismatch' : 'all'
  errorMessage.value = ''
  statusMessage.value = `已离线解析「${fileName}」（工作表：${parsed.selectedSheet}）：共 ${sum.total} 条，货不对板异常 ${sum.mismatchCount} 条。`
}

function triggerExcelImport(): void {
  if (running.value || importingExcel.value) return
  excelInputRef.value?.click()
}

async function handleExcelFileChange(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  if (!/\.xlsx$/i.test(file.name)) {
    errorMessage.value = '目前仅支持导入 .xlsx 格式的 Excel 文件。'
    return
  }

  importingExcel.value = true
  errorMessage.value = ''
  try {
    const buffer = await readFileArrayBuffer(file)
    const defaultMode: CustomerMode = selectedModes.value.length === 1 ? selectedModes.value[0] : 'large'
    const parsed = await parseMismatchWorkbookBuffer(buffer, { defaultSystemMode: defaultMode })
    if (!disposed) {
      applyOfflineResult(file.name, buffer, parsed)
    }
  } catch (err) {
    if (!disposed) {
      errorMessage.value = err instanceof Error ? err.message : String(err)
    }
  } finally {
    if (!disposed) importingExcel.value = false
  }
}

async function switchOfflineSheet(sheetName: string): Promise<void> {
  const current = offlineSource.value
  if (!current || importingExcel.value || running.value || sheetName === current.result.selectedSheet) return
  importingExcel.value = true
  errorMessage.value = ''
  try {
    const defaultMode: CustomerMode = selectedModes.value.length === 1 ? selectedModes.value[0] : 'large'
    const parsed = await parseMismatchWorkbookBuffer(current.buffer, {
      sheetName,
      defaultSystemMode: defaultMode
    })
    if (!disposed) {
      applyOfflineResult(current.fileName, current.buffer, parsed)
    }
  } catch (err) {
    if (!disposed) {
      errorMessage.value = err instanceof Error ? err.message : String(err)
    }
  } finally {
    if (!disposed) importingExcel.value = false
  }
}

function clearOfflineImport(): void {
  if (running.value) return
  offlineSource.value = null
  results.value = []
  errorMessage.value = ''
  statusMessage.value = ''
}

function exportExcel(): void {
  if (!results.value.length) return
  const sheets = buildMismatchWorkbookSheets(results.value, showSystemColumn.value)
  const fileName = offlineSource.value
    ? buildMismatchExportFilename({ mode: 'offline', sourceFileName: offlineSource.value.fileName })
    : buildMismatchExportFilename({
        mode: 'online',
        startDate: finishDateStart.value,
        endDate: finishDateEnd.value
      })
  downloadXlsxSheets(sheets, fileName)
}
</script>

<template>
  <div class="mismatch-page">
    <section class="panel-card">
      <div class="card-head">
        <div>
          <h2>1. 系统连接与筛查范围</h2>
          <p class="muted">纯只读筛查，无需开启写开关；任一系统就绪即可启动，单系统独享 6 路并发、双系统共享 6 路并发并实时流式输出。</p>
        </div>
        <span class="auto-detect-badge" :class="{ checking: checkingSystems }">
          {{ checkingSystems ? '正在热检测登录状态...' : '登录状态自动热检测' }}
        </span>
      </div>

      <div class="system-grid">
        <div
          v-for="mode in SYSTEM_MODES"
          :key="mode"
          class="system-box"
          :class="{ active: selectedModes.includes(mode), ready: isSystemReady(mode) }"
        >
          <div class="system-box-top">
            <label class="checkbox-label">
              <input
                type="checkbox"
                :checked="selectedModes.includes(mode)"
                :disabled="running"
                @change="toggleMode(mode)"
              >
              <strong>{{ systemHostLabel(mode) }}</strong>
            </label>
            <span class="status-pill" :class="isSystemReady(mode) ? 'ok' : 'warn'">
              {{ systemStatusText(mode) }}
            </span>
          </div>
          <div class="system-box-meta">
            <span>{{ systemStates[mode].message }}</span>
            <button
              v-if="!isSystemReady(mode)"
              type="button"
              class="btn-link"
              @click="handleOpenLogin(mode)"
            >
              打开登录页
            </button>
          </div>
          <div v-if="systemStates[mode].resolved" class="resolved-tags">
            <span>类型：{{ systemStates[mode].resolved?.caseTypeName }}</span>
            <span>国家：{{ systemStates[mode].resolved?.customerCountryName }}</span>
            <span>文件：{{ systemStates[mode].resolved?.filetypeName }}</span>
            <span>事项：{{ systemStates[mode].resolved?.ctrlProcName }} / {{ systemStates[mode].resolved?.procStatusName }}</span>
          </div>
        </div>
      </div>

      <div class="filter-bar">
        <div class="field-group">
          <label>处理事项完成日（起）</label>
          <WDatePicker v-model="finishDateStart" :max="finishDateEnd" :disabled="running" />
        </div>
        <div class="field-group">
          <label>处理事项完成日（止）</label>
          <WDatePicker v-model="finishDateEnd" :min="finishDateStart" :disabled="running" />
        </div>
        <div class="field-group">
          <label>单页查询超时</label>
          <ThemeSelect v-model="timeoutMs" :options="timeoutOptions" :disabled="running" />
        </div>
        <div class="field-group">
          <label>自动重试次数</label>
          <ThemeSelect v-model="retryCount" :options="retryOptions" :disabled="running" aria-label="自动重试次数" />
        </div>
        <div class="preset-buttons">
          <button type="button" class="btn-chip" :disabled="running" @click="applyPreset(1)">昨天</button>
          <button type="button" class="btn-chip" :disabled="running" @click="applyPreset(7)">近 7 天</button>
          <button type="button" class="btn-chip" :disabled="running" @click="applyPreset(30)">近 30 天</button>
        </div>
        <div class="action-buttons">
          <button v-if="!running" type="button" class="btn-primary" :disabled="!canStart" @click="startCheck">
            开始筛查
          </button>
          <button v-else type="button" class="btn-danger" :disabled="cancelled" @click="cancelCheck">
            停止筛查
          </button>
          <button
            type="button"
            class="btn-secondary"
            :disabled="running || importingExcel"
            @click="triggerExcelImport"
          >
            {{ importingExcel ? '正在解析...' : '导入本地 Excel' }}
          </button>
          <input
            ref="excelInputRef"
            type="file"
            accept=".xlsx"
            class="sr-only"
            aria-label="导入本地 Excel 文件"
            @change="handleExcelFileChange"
          >
        </div>
      </div>

      <div v-if="offlineSource" class="offline-banner">
        <div class="offline-banner-main">
          <strong>离线导入：{{ offlineSource.fileName }}</strong>
          <span class="muted-inline">
            第 {{ offlineSource.result.headerRowNumber }} 行识别为表头 · 共 {{ offlineSource.result.rows.length }} 条
            <template v-if="offlineSource.result.skippedEmptyRows > 0">
              · 跳过 {{ offlineSource.result.skippedEmptyRows }} 空行
            </template>
          </span>
          <span v-if="offlineSource.result.warnings.length > 0" class="offline-warn">
            {{ offlineSource.result.warnings.join('；') }}
          </span>
        </div>
        <div class="offline-banner-actions">
          <label v-if="offlineSource.result.availableSheets.length > 1" class="sheet-select-label">
            <span>工作表</span>
            <select
              class="sheet-select"
              :value="offlineSource.result.selectedSheet"
              :disabled="running || importingExcel"
              aria-label="切换离线工作表"
              @change="switchOfflineSheet(($event.target as HTMLSelectElement).value)"
            >
              <option
                v-for="name in offlineSource.result.availableSheets"
                :key="name"
                :value="name"
              >
                {{ name }}
              </option>
            </select>
          </label>
          <button
            type="button"
            class="btn-link"
            :disabled="running"
            @click="clearOfflineImport"
          >
            清除离线数据
          </button>
        </div>
      </div>

      <p v-if="errorMessage" class="notice-error">{{ errorMessage }}</p>
      <p v-if="statusMessage && (!errorMessage || cancelled)" class="notice-info">{{ statusMessage }}</p>
    </section>

    <section v-if="results.length > 0 || running" class="panel-card">
      <div class="card-head">
        <div class="summary-strip">
          <div class="stat-item">
            <span class="stat-label">总记录</span>
            <strong>{{ summary.total }}</strong>
          </div>
          <div class="stat-item">
            <span class="stat-label">客户文号一致</span>
            <strong class="ok">{{ summary.customerMatched }}</strong>
          </div>
          <div class="stat-item">
            <span class="stat-label">我方文号一致</span>
            <strong class="ok">{{ summary.ourMatched }}</strong>
          </div>
          <div class="stat-item">
            <span class="stat-label">货不对板异常</span>
            <strong class="bad">{{ summary.mismatchCount }}</strong>
          </div>
          <div class="stat-item">
            <span class="stat-label">未提取到文号</span>
            <strong>{{ summary.emptyExtractedCount }}</strong>
          </div>
        </div>
        <button
          type="button"
          class="btn-primary"
          :disabled="results.length === 0"
          @click="exportExcel"
        >
          导出货不对板排查清单 (.xlsx)
        </button>
      </div>

      <div class="table-toolbar">
        <div class="tab-group">
          <button
            type="button"
            class="tab-btn"
            :class="{ active: activeTab === 'mismatch' }"
            @click="activeTab = 'mismatch'"
          >
            货不对板异常（{{ summary.mismatchCount }}）
          </button>
          <button
            type="button"
            class="tab-btn"
            :class="{ active: activeTab === 'all' }"
            @click="activeTab = 'all'"
          >
            全部筛查结果（{{ summary.total }}）
          </button>
        </div>
        <input
          v-model="keyword"
          type="search"
          class="search-input"
          placeholder="搜索文号 / 附件名 / 客户名..."
        >
      </div>

      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th v-if="showSystemColumn">系统</th>
              <th>我方文号</th>
              <th>客户文号</th>
              <th>附件名称</th>
              <th>提取文号</th>
              <th>比对客户文号</th>
              <th>比对我方文号</th>
              <th>案件状态</th>
              <th>上传时间</th>
              <th>申请类型</th>
              <th>客户名称</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="previewRows.length === 0">
              <td :colspan="showSystemColumn ? 11 : 10" class="empty-cell">
                {{ running ? '正在并发拉取并流式解析...' : '当前视图暂无数据' }}
              </td>
            </tr>
            <tr
              v-for="row in previewRows"
              :key="`${row.systemMode}-${row.fileId}`"
              :class="{ 'row-mismatch': row.isMismatch }"
            >
              <td v-if="showSystemColumn">{{ row.systemLabel }}</td>
              <td>{{ row.caseVolume }}</td>
              <td>{{ row.customerVolume }}</td>
              <td class="col-filename" :title="row.fileName">{{ row.fileName }}</td>
              <td class="mono">{{ row.extractedWenhao || '—' }}</td>
              <td>
                <span class="flag-pill" :class="row.matchCustomer === 'TRUE' ? 'ok' : 'bad'">
                  {{ row.matchCustomer }}
                </span>
              </td>
              <td>
                <span
                  v-if="row.matchOur"
                  class="flag-pill"
                  :class="row.matchOur === 'TRUE' ? 'ok' : 'bad'"
                >
                  {{ row.matchOur }}
                </span>
                <span v-else class="muted">—</span>
              </td>
              <td>{{ row.caseStatus }}</td>
              <td>{{ row.uploadTime }}</td>
              <td>{{ row.applicationType }}</td>
              <td class="col-customer" :title="row.customerName">{{ row.customerName }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-if="filteredRows.length > 500" class="muted table-note">
        页面仅预览前 500 条（共 {{ filteredRows.length }} 条），导出 Excel 将包含全部记录。
      </p>
    </section>
  </div>
</template>

<style scoped>
.mismatch-page {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.panel-card {
  background: var(--surface-card, #fff);
  border: 1px solid var(--border-subtle, #e2e8f0);
  border-radius: 14px;
  padding: 16px 20px;
}
.card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 14px;
}
.card-head h2 {
  margin: 0;
  font-size: 16px;
}
.muted {
  color: var(--text-muted, #64748b);
  font-size: 13px;
  margin: 4px 0 0;
}
.auto-detect-badge {
  display: inline-flex;
  align-items: center;
  padding: 4px 10px;
  border-radius: 999px;
  font-size: 12px;
  white-space: nowrap;
  flex-shrink: 0;
  background: #f0fdf4;
  color: #166534;
  border: 1px solid #bbf7d0;
}
.auto-detect-badge.checking {
  background: #eff6ff;
  color: #1d4ed8;
  border-color: #bfdbfe;
}
.system-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
  gap: 12px;
  margin-bottom: 14px;
}
.system-box {
  border: 1px solid var(--border-subtle, #e2e8f0);
  border-radius: 10px;
  padding: 12px 14px;
  background: var(--surface-subtle, #f8fafc);
}
.system-box.active {
  border-color: var(--accent, #2563eb);
  background: var(--surface-card, #fff);
}
.system-box-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.checkbox-label {
  display: flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
}
.system-box-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 8px;
  font-size: 12px;
  color: var(--text-muted, #64748b);
}
.resolved-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 8px;
  font-size: 11px;
  color: var(--text-muted, #475569);
}
.resolved-tags span {
  background: var(--surface-subtle, #f1f5f9);
  padding: 2px 6px;
  border-radius: 4px;
}
.status-pill {
  font-size: 12px;
  padding: 2px 8px;
  border-radius: 999px;
  white-space: nowrap;
  flex-shrink: 0;
}
.status-pill.ok {
  background: #dcfce7;
  color: #166534;
}
.status-pill.warn {
  background: #fef3c7;
  color: #92400e;
}
.filter-bar {
  display: flex;
  align-items: flex-end;
  gap: 12px;
  flex-wrap: wrap;
}
.field-group {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 150px;
}
.field-group label {
  font-size: 12px;
  color: var(--text-muted, #475569);
}
.preset-buttons,
.action-buttons {
  display: flex;
  gap: 8px;
  align-items: center;
}
.btn-primary,
.btn-secondary,
.btn-danger,
.btn-chip,
.btn-link,
.tab-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  white-space: nowrap;
  flex-shrink: 0;
  line-height: 1.4;
  min-height: 34px;
  box-sizing: border-box;
  border-radius: 8px;
  cursor: pointer;
  font-size: 13px;
  border: 1px solid transparent;
}
.btn-primary {
  background: var(--accent, #2563eb);
  color: #fff;
  padding: 6px 16px;
}
.btn-primary:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.btn-secondary {
  background: var(--surface-card, #fff);
  color: var(--accent, #2563eb);
  border-color: var(--accent, #2563eb);
  padding: 6px 14px;
}
.btn-secondary:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
.offline-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin-top: 12px;
  padding: 10px 12px;
  border-radius: 10px;
  background: #f8fafc;
  border: 1px solid #cbd5e1;
  font-size: 13px;
}
.offline-banner-main {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.muted-inline {
  color: var(--text-muted, #64748b);
  font-size: 12px;
}
.offline-warn {
  color: #b45309;
  font-size: 12px;
}
.offline-banner-actions {
  display: flex;
  align-items: center;
  gap: 10px;
}
.sheet-select-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text-muted, #475569);
}
.sheet-select {
  height: 28px;
  padding: 2px 8px;
  border-radius: 6px;
  border: 1px solid var(--border-subtle, #cbd5e1);
  background: var(--surface-card, #fff);
  font-size: 12px;
}
.btn-danger {
  background: #dc2626;
  color: #fff;
  padding: 6px 16px;
}
.btn-chip {
  background: var(--surface-subtle, #f8fafc);
  border-color: var(--border-subtle, #cbd5e1);
  color: inherit;
  padding: 6px 12px;
}
.btn-link {
  min-height: 26px;
  background: transparent;
  color: var(--accent, #2563eb);
  padding: 2px 8px;
}
.notice-error {
  margin: 10px 0 0;
  color: #b91c1c;
  font-size: 13px;
}
.notice-info {
  margin: 10px 0 0;
  color: #0369a1;
  font-size: 13px;
}
.summary-strip {
  display: flex;
  gap: 20px;
  flex-wrap: wrap;
}
.stat-item {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.stat-label {
  font-size: 12px;
  color: var(--text-muted, #64748b);
}
.stat-item strong {
  font-size: 18px;
}
.stat-item strong.ok {
  color: #15803d;
}
.stat-item strong.bad {
  color: #dc2626;
}
.table-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 10px;
}
.tab-group {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
.tab-btn {
  padding: 6px 14px;
  background: var(--surface-subtle, #f1f5f9);
  border-color: var(--border-subtle, #cbd5e1);
  color: inherit;
}
.tab-btn.active {
  background: var(--accent, #2563eb);
  color: #fff;
  border-color: var(--accent, #2563eb);
}
.search-input {
  width: 320px;
  max-width: 100%;
  min-width: 220px;
  height: 34px;
  box-sizing: border-box;
  padding: 6px 12px;
  border-radius: 8px;
  border: 1px solid var(--border-subtle, #cbd5e1);
  font-size: 13px;
}
.table-wrap {
  overflow: auto;
  max-height: 540px;
  border: 1px solid var(--border-subtle, #e2e8f0);
  border-radius: 10px;
}
.data-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}
.data-table th,
.data-table td {
  padding: 8px 10px;
  border-bottom: 1px solid var(--border-subtle, #e2e8f0);
  text-align: left;
  white-space: nowrap;
}
.data-table th {
  position: sticky;
  top: 0;
  background: var(--surface-subtle, #f8fafc);
  z-index: 1;
}
.row-mismatch {
  background: #fef2f2;
}
.col-filename {
  max-width: 300px;
  overflow: hidden;
  text-overflow: ellipsis;
}
.col-customer {
  max-width: 180px;
  overflow: hidden;
  text-overflow: ellipsis;
}
.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}
.flag-pill {
  display: inline-block;
  padding: 1px 6px;
  border-radius: 4px;
  font-size: 11px;
  font-weight: 600;
}
.flag-pill.ok {
  background: #dcfce7;
  color: #166534;
}
.flag-pill.bad {
  background: #fee2e2;
  color: #b91c1c;
}
.empty-cell {
  text-align: center;
  padding: 24px;
  color: var(--text-muted, #64748b);
}
.table-note {
  margin-top: 8px;
}
</style>

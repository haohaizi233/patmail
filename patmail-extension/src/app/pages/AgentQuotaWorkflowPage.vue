<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import WDatePicker from '../../shell/components/WDatePicker.vue'
import type { PatentExportQueueItem } from '../../api/fee-export'
import type { PatentInitData } from '../../api/patent-search-types'
import { isEasyOrigin } from '../../api/config'
import { downloadXlsxSheets, readXlsxSheets } from '../../customer/xlsx-table'
import type { CustomerMode } from '../../settings/customer-mode'
import { useWriteSwitch } from '../../settings/use-write-switch'
import { tabOrigin } from '../../shared/connection'
import { MessageType, type DualSystemStatusSnapshot, type MessageBridge } from '../../shared/message'
import { downloadNamedBlob } from '../../utils/download-blob'
import { createRecoveryClient } from '../../recovery/client'
import { useTopProgress, type TopProgress } from '../composables/useTopProgress'
import { useWorkspace } from '../composables/useWorkspace'
import {
  checkDualEasySystems,
  createWorkflowBridge,
  openDualEasyLogin,
} from '../services/full-page-bridge'
import {
  AGENT_QUOTA_EXPORT_COLUMNS,
  AGENT_QUOTA_WORKFLOW_ID,
  bisectDateRange,
  buildAgentQuotaCsv,
  buildAgentQuotaExportRows,
  buildAgentQuotaPatentQuery,
  calculateAgentQuota,
  decodeBase64ToArrayBuffer,
  isMatchedExportQueueItem,
  parseAgentQuotaSheetRows,
  resolveAgentQuotaQueryFilters,
  type AgentQuotaCaseRow,
  type AgentQuotaDateRange,
  type AgentQuotaQueryFilters,
  type AgentQuotaReport,
} from '../../workflow/agent-quota'
import {
  agentQuotaDeskScope,
  decodeCompactCases,
  encodeCompactCases,
  isPendingExportFresh,
  parseAgentQuotaDeskSnapshot,
  type AgentQuotaDeskSnapshot,
  type AgentQuotaPendingExport,
} from '../../workflow/agent-quota-recovery'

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

const STORAGE_KEY = 'patmail.agentQuotaWorkflow.params.v1'
const POLL_INTERVAL_MS = 2000
const POLL_TIMEOUT_MS = 180_000
const WAL_SAVE_DELAY_MS = 400

const bridges: Record<CustomerMode, MessageBridge> = {
  large: createWorkflowBridge(AGENT_QUOTA_WORKFLOW_ID, 'large'),
  sme: createWorkflowBridge(AGENT_QUOTA_WORKFLOW_ID, 'sme'),
}

const recovery = createRecoveryClient()
const { connection } = useWorkspace()
const { open: writeOpen } = useWriteSwitch()

function todayYmd(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function yearStartYmd(ymd: string): string {
  const year = ymd.slice(0, 4)
  return /^\d{4}$/.test(year) ? `${year}-01-01` : `${new Date().getFullYear()}-01-01`
}

const initialToday = todayYmd()
const selectedMode = ref<CustomerMode>('large')
const monthlyInventUtilityTotal = ref(20)
const monthlyDesign = ref(13)
const yearlyLimitTwo = ref(240)
const yearlyLimitThree = ref(400)
const cutoffDate = ref(initialToday)
const startDate = ref(yearStartYmd(initialToday))

const checkingSystems = ref(false)
const dualStatus = ref<DualSystemStatusSnapshot | null>(null)
const running = ref(false)
const phaseText = ref('')
const progressPercent = ref(0)
const statusNotice = ref('')
const errorMessage = ref('')
const dataSourceLabel = ref('')

const loadedCases = shallowRef<AgentQuotaCaseRow[]>([])
const previewCases = shallowRef<AgentQuotaCaseRow[]>([])
const report = shallowRef<AgentQuotaReport | null>(null)
const rawExcel = shallowRef<{ fileName: string; buffer: ArrayBuffer } | null>(null)
const pendingExport = ref<AgentQuotaPendingExport | null>(null)
const agentKeyword = ref('')
const onlyNegative = ref(false)
const visibleRowCount = ref(0)
const excelInputRef = ref<HTMLInputElement | null>(null)
const filterCache = new Map<string, AgentQuotaQueryFilters>()

interface ModeRuntimeState {
  loadedCases: AgentQuotaCaseRow[]
  previewCases: AgentQuotaCaseRow[]
  report: AgentQuotaReport | null
  rawExcel: { fileName: string; buffer: ArrayBuffer } | null
  pendingExport: AgentQuotaPendingExport | null
  dataSourceLabel: string
  statusNotice: string
  errorMessage: string
  agentKeyword: string
  onlyNegative: boolean
}
const modeStateCache = new Map<CustomerMode, ModeRuntimeState>()

let disposed = false
let activeController: AbortController | null = null
let checkTimer: ReturnType<typeof setTimeout> | undefined
let checkPending = false
let walSaveTimer: ReturnType<typeof setTimeout> | undefined
let streamRafId: number | null = null
let hydrated = false
let hydrating = false
let lastHydratedScope = ''
const browserTabs = typeof chrome === 'undefined' ? undefined : chrome.tabs

function modeLabel(mode: CustomerMode): string {
  return mode === 'large' ? '大客户' : '中小客户'
}

function modeHost(mode: CustomerMode): string {
  const origin = dualStatus.value?.[mode]?.origin
  return origin ? origin.replace(/^https?:\/\//, '') : mode === 'large' ? '183.36.43.66:88' : '183.36.43.44:88'
}

function isModeReady(mode: CustomerMode): boolean {
  return dualStatus.value?.[mode]?.ready === true
}

function modeStatusText(mode: CustomerMode): string {
  const info = dualStatus.value?.[mode]
  if (!info) return checkingSystems.value ? '自动检测中…' : '待检测'
  if (info.ready) {
    const who = info.displayName || info.loginName
    return who ? `已登录（${who}）` : '已登录'
  }
  return info.message || '未登录或未连接'
}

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
  if (!checkPending || !props.isActive || checkingSystems.value || running.value || disposed) return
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

watch([checkingSystems, running], ([c, r]) => {
  if (!c && !r) flushSystemCheck()
})
watch(() => props.isActive, active => {
  if (active) scheduleSystemCheck()
})
watch([
  () => connection.value.sessionStatus,
  () => connection.value.connectionVersion,
  () => connection.value.operatorId,
], scheduleSystemCheck)

function loadSavedParams(): void {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (parsed.selectedMode === 'large' || parsed.selectedMode === 'sme') selectedMode.value = parsed.selectedMode
    if (typeof parsed.monthlyInventUtilityTotal === 'number' && parsed.monthlyInventUtilityTotal >= 0) {
      monthlyInventUtilityTotal.value = Math.floor(parsed.monthlyInventUtilityTotal)
    }
    if (typeof parsed.monthlyDesign === 'number' && parsed.monthlyDesign >= 0) {
      monthlyDesign.value = Math.floor(parsed.monthlyDesign)
    }
    if (typeof parsed.yearlyLimitTwo === 'number' && parsed.yearlyLimitTwo >= 0) {
      yearlyLimitTwo.value = Math.floor(parsed.yearlyLimitTwo)
    }
    if (typeof parsed.yearlyLimitThree === 'number' && parsed.yearlyLimitThree >= 0) {
      yearlyLimitThree.value = Math.floor(parsed.yearlyLimitThree)
    }
    if (typeof parsed.cutoffDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(parsed.cutoffDate)) {
      cutoffDate.value = parsed.cutoffDate
    }
    if (typeof parsed.startDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(parsed.startDate)) {
      startDate.value = parsed.startDate
    }
  } catch {
    // ignore storage errors
  }
}

watch(
  [selectedMode, monthlyInventUtilityTotal, monthlyDesign, yearlyLimitTwo, yearlyLimitThree, startDate, cutoffDate, agentKeyword, onlyNegative],
  () => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        selectedMode: selectedMode.value,
        monthlyInventUtilityTotal: monthlyInventUtilityTotal.value,
        monthlyDesign: monthlyDesign.value,
        yearlyLimitTwo: yearlyLimitTwo.value,
        yearlyLimitThree: yearlyLimitThree.value,
        startDate: startDate.value,
        cutoffDate: cutoffDate.value,
      }))
    } catch {
      // ignore storage errors
    }
    scheduleWalSave()
  }
)

watch(cutoffDate, next => {
  if (/^\d{4}-\d{2}-\d{2}$/.test(next) && startDate.value.slice(0, 4) !== next.slice(0, 4)) {
    startDate.value = yearStartYmd(next)
  }
})

function currentDeskOrigin(mode: CustomerMode = selectedMode.value): string {
  return (
    dualStatus.value?.[mode]?.origin ||
    (mode === 'large' ? 'http://183.36.43.66:88' : 'http://183.36.43.44:88')
  )
}

function currentDeskOperator(mode: CustomerMode = selectedMode.value): string {
  return (
    dualStatus.value?.[mode]?.loginName ||
    connection.value.operatorId ||
    ''
  )
}

function currentDeskScope(mode: CustomerMode = selectedMode.value): string {
  return agentQuotaDeskScope(currentDeskOrigin(mode), currentDeskOperator(mode), mode)
}

function captureModeState(): ModeRuntimeState {
  return {
    loadedCases: loadedCases.value,
    previewCases: previewCases.value,
    report: report.value,
    rawExcel: rawExcel.value,
    pendingExport: pendingExport.value,
    dataSourceLabel: dataSourceLabel.value,
    statusNotice: statusNotice.value,
    errorMessage: errorMessage.value,
    agentKeyword: agentKeyword.value,
    onlyNegative: onlyNegative.value,
  }
}

function resetDisplayedState(): void {
  stopRowStream()
  loadedCases.value = []
  previewCases.value = []
  report.value = null
  rawExcel.value = null
  pendingExport.value = null
  dataSourceLabel.value = ''
  statusNotice.value = ''
  errorMessage.value = ''
  agentKeyword.value = ''
  onlyNegative.value = false
  visibleRowCount.value = 0
}

function restoreModeState(state: ModeRuntimeState): void {
  stopRowStream()
  loadedCases.value = state.loadedCases
  previewCases.value = state.previewCases
  report.value = state.report
  rawExcel.value = state.rawExcel
  pendingExport.value = state.pendingExport
  dataSourceLabel.value = state.dataSourceLabel
  statusNotice.value = state.statusNotice
  errorMessage.value = state.errorMessage
  agentKeyword.value = state.agentKeyword
  onlyNegative.value = state.onlyNegative
  visibleRowCount.value = state.report?.rows.length ?? 0
}

function buildDeskSnapshot(mode: CustomerMode = selectedMode.value, state?: ModeRuntimeState): AgentQuotaDeskSnapshot {
  const targetCases = state ? state.loadedCases : loadedCases.value
  const targetPreview = state ? state.previewCases : previewCases.value
  const { agents, compactCases } = encodeCompactCases(targetCases)
  const preview = targetPreview.length ? targetPreview.slice(0, 20) : targetCases.slice(0, 20)
  return {
    version: 1,
    savedAt: Date.now(),
    mode: mode === 'sme' ? 'small' : 'large',
    params: currentParams(),
    dataSourceLabel: state ? state.dataSourceLabel : dataSourceLabel.value,
    agentKeyword: state ? state.agentKeyword : agentKeyword.value,
    onlyNegative: state ? state.onlyNegative : onlyNegative.value,
    agents,
    compactCases,
    previewCases: preview,
    report: state ? state.report : report.value,
    pendingExport: state ? state.pendingExport : pendingExport.value,
  }
}

async function flushWalNow(mode: CustomerMode = selectedMode.value): Promise<void> {
  if (!hydrated || hydrating) return
  if (walSaveTimer !== undefined) {
    clearTimeout(walSaveTimer)
    walSaveTimer = undefined
  }
  const state = mode === selectedMode.value ? captureModeState() : modeStateCache.get(mode)
  if (!state) return
  if (mode === selectedMode.value) modeStateCache.set(mode, state)
  if (!state.loadedCases.length && !state.report && !state.pendingExport) return
  await recovery.put('workflow-desk', currentDeskScope(mode), buildDeskSnapshot(mode, state)).catch(() => {})
}

function scheduleWalSave(): void {
  if (!hydrated || hydrating || disposed) return
  if (walSaveTimer !== undefined) clearTimeout(walSaveTimer)
  walSaveTimer = setTimeout(() => {
    walSaveTimer = undefined
    void flushWalNow()
  }, WAL_SAVE_DELAY_MS)
}

function applySnapshot(snap: AgentQuotaDeskSnapshot): void {
  monthlyInventUtilityTotal.value = snap.params.monthlyInventUtilityTotal
  monthlyDesign.value = snap.params.monthlyDesign
  yearlyLimitTwo.value = snap.params.yearlyLimitTwo
  yearlyLimitThree.value = snap.params.yearlyLimitThree
  cutoffDate.value = snap.params.cutoffDate
  startDate.value = snap.params.startDate || yearStartYmd(snap.params.cutoffDate)
  agentKeyword.value = snap.agentKeyword
  onlyNegative.value = snap.onlyNegative
  dataSourceLabel.value = snap.dataSourceLabel
  const decodedCases = decodeCompactCases(snap.agents, snap.compactCases)
  loadedCases.value = decodedCases
  previewCases.value = snap.previewCases
  const restoredReport = snap.report ?? (decodedCases.length > 0 ? calculateAgentQuota(decodedCases, snap.params) : null)
  report.value = restoredReport
  visibleRowCount.value = restoredReport?.rows.length ?? 0
  pendingExport.value = snap.pendingExport
  errorMessage.value = ''
  if (restoredReport) {
    statusNotice.value = `已从 WAL 恢复${modeLabel(selectedMode.value)}统计结果：共 ${restoredReport.rows.length} 位代理人，有效案件 ${restoredReport.validCases} 条（超额 ${restoredReport.negativeAgents} 人）。`
  }
  modeStateCache.set(selectedMode.value, captureModeState())
}

async function hydrateFromWal(force = false, mode: CustomerMode = selectedMode.value): Promise<void> {
  const scope = currentDeskScope(mode)
  if (!force && hydrated && scope === lastHydratedScope) return
  hydrating = true
  try {
    let raw = await recovery.get('workflow-desk', scope).catch(() => null)
    let snap = parseAgentQuotaDeskSnapshot(raw)
    if (!snap && currentDeskOperator(mode)) {
      const fallbackScope = agentQuotaDeskScope(currentDeskOrigin(mode), '', mode)
      if (fallbackScope !== scope) {
        raw = await recovery.get('workflow-desk', fallbackScope).catch(() => null)
        snap = parseAgentQuotaDeskSnapshot(raw)
      }
    }
    if (disposed || mode !== selectedMode.value) return
    lastHydratedScope = scope
    hydrated = true
    if (!snap) return
    applySnapshot(snap)
    if (snap.pendingExport && isPendingExportFresh(snap.pendingExport) && props.isActive && !running.value) {
      void resumePendingExport(snap.pendingExport)
    }
  } finally {
    hydrating = false
  }
}

async function switchMode(nextMode: CustomerMode): Promise<void> {
  if (running.value || nextMode === selectedMode.value) return
  const prevMode = selectedMode.value
  modeStateCache.set(prevMode, captureModeState())
  void flushWalNow(prevMode)

  selectedMode.value = nextMode
  const cached = modeStateCache.get(nextMode)
  if (cached) {
    restoreModeState(cached)
    lastHydratedScope = currentDeskScope(nextMode)
    return
  }
  resetDisplayedState()
  await hydrateFromWal(true, nextMode)
}

function onPageHide(): void {
  void flushWalNow()
}

watch(
  [
    () => dualStatus.value?.[selectedMode.value]?.origin,
    () => dualStatus.value?.[selectedMode.value]?.loginName,
    () => connection.value.operatorId,
  ],
  () => {
    if (
      hydrated &&
      !running.value &&
      !report.value &&
      !loadedCases.value.length &&
      currentDeskScope() !== lastHydratedScope
    ) {
      void hydrateFromWal(true)
    }
  }
)

onMounted(() => {
  loadSavedParams()
  void hydrateFromWal()
  window.addEventListener('focus', scheduleSystemCheck)
  window.addEventListener('pagehide', onPageHide)
  document.addEventListener('visibilitychange', onVisibilityChange)
  browserTabs?.onUpdated?.addListener(onEasyTabUpdated)
  browserTabs?.onRemoved?.addListener(onEasyTabRemoved)
  if (props.isActive) void silentCheckDualSystems()
})

onBeforeUnmount(() => {
  void flushWalNow()
  stopRowStream()
  disposed = true
  activeController?.abort()
  activeController = null
  if (checkTimer !== undefined) {
    clearTimeout(checkTimer)
    checkTimer = undefined
  }
  if (walSaveTimer !== undefined) {
    clearTimeout(walSaveTimer)
    walSaveTimer = undefined
  }
  window.removeEventListener('focus', scheduleSystemCheck)
  window.removeEventListener('pagehide', onPageHide)
  document.removeEventListener('visibilitychange', onVisibilityChange)
  browserTabs?.onUpdated?.removeListener(onEasyTabUpdated)
  browserTabs?.onRemoved?.removeListener(onEasyTabRemoved)
})

const topProgress = computed<TopProgress>(() => {
  if (!running.value) {
    return { visible: false, done: 0, total: 0, percent: 0, eta: '', status: 'idle', label: '', summary: '', detail: '' }
  }
  return {
    visible: true,
    done: progressPercent.value,
    total: 100,
    percent: Math.max(5, Math.min(99, progressPercent.value)),
    eta: '',
    status: 'running',
    label: '代理人数据统计',
    summary: phaseText.value || '正在处理…',
    detail: `${modeLabel(selectedMode.value)} · ${startDate.value} 至 ${cutoffDate.value}`,
  }
})

useTopProgress(topProgress, computed(() => props.isActive))

const canRunOnline = computed(() =>
  !running.value &&
  isModeReady(selectedMode.value) &&
  writeOpen.value &&
  Boolean(startDate.value) &&
  Boolean(cutoffDate.value) &&
  startDate.value <= cutoffDate.value
)

const filteredRows = computed(() => {
  const current = report.value
  if (!current) return []
  const kw = agentKeyword.value.trim().toLowerCase()
  return current.rows.filter(row => {
    if (onlyNegative.value && !row.hasNegative) return false
    if (kw && !row.agent.toLowerCase().includes(kw)) return false
    return true
  })
})

const streamingRows = computed(() => filteredRows.value.slice(0, visibleRowCount.value))
const isStreamingTable = computed(() => visibleRowCount.value < filteredRows.value.length)

function stopRowStream(): void {
  if (streamRafId !== null) {
    cancelAnimationFrame(streamRafId)
    streamRafId = null
  }
}

function startRowStream(totalRows: number): void {
  stopRowStream()
  if (totalRows <= 0) {
    visibleRowCount.value = 0
    return
  }
  const step = Math.max(4, Math.ceil(totalRows / 14))
  visibleRowCount.value = Math.min(totalRows, 6)
  const tick = (): void => {
    if (disposed) {
      streamRafId = null
      return
    }
    const next = Math.min(totalRows, visibleRowCount.value + step)
    visibleRowCount.value = next
    if (next < totalRows) {
      streamRafId = requestAnimationFrame(tick)
    } else {
      streamRafId = null
    }
  }
  if (visibleRowCount.value < totalRows) {
    streamRafId = requestAnimationFrame(tick)
  }
}

watch([agentKeyword, onlyNegative], () => {
  stopRowStream()
  visibleRowCount.value = filteredRows.value.length
})

function currentParams() {
  return {
    monthlyInventUtilityTotal: Math.max(0, Math.floor(Number(monthlyInventUtilityTotal.value) || 0)),
    monthlyDesign: Math.max(0, Math.floor(Number(monthlyDesign.value) || 0)),
    yearlyLimitTwo: Math.max(0, Math.floor(Number(yearlyLimitTwo.value) || 0)),
    yearlyLimitThree: Math.max(0, Math.floor(Number(yearlyLimitThree.value) || 0)),
    startDate: startDate.value,
    cutoffDate: cutoffDate.value,
  }
}

function runCalculation(cases: readonly AgentQuotaCaseRow[], source: string): void {
  const computedReport = calculateAgentQuota(cases, currentParams())
  report.value = computedReport
  dataSourceLabel.value = source
  statusNotice.value = `统计完成：共 ${computedReport.rows.length} 位代理人，有效案件 ${computedReport.validCases} 条（超额 ${computedReport.negativeAgents} 人）。`
  startRowStream(computedReport.rows.length)
}

function recalculateExisting(): void {
  if (!loadedCases.value.length || running.value) return
  errorMessage.value = ''
  try {
    runCalculation(loadedCases.value, dataSourceLabel.value || '本地重算')
    void flushWalNow()
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : '重新统计失败。'
  }
}

async function clearSavedReport(): Promise<void> {
  if (running.value) return
  const mode = selectedMode.value
  modeStateCache.delete(mode)
  resetDisplayedState()
  await recovery.forget('workflow-desk', currentDeskScope(mode)).catch(() => {})
  const anonScope = agentQuotaDeskScope(currentDeskOrigin(mode), '', mode)
  if (anonScope !== currentDeskScope(mode)) {
    await recovery.forget('workflow-desk', anonScope).catch(() => {})
  }
}

async function abandonPendingExport(): Promise<void> {
  pendingExport.value = null
  errorMessage.value = ''
  await flushWalNow()
}

function waitNextPoll(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new Error('已取消统计。'))
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error('已取消统计。'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

const MAX_CHUNK_RETRIES = 2
const MAX_POLL_CONSECUTIVE_ERRORS = 3

class EasyExportRetryableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'EasyExportRetryableError'
  }
}

async function readQueueSafe(bridge: MessageBridge, signal: AbortSignal): Promise<PatentExportQueueItem[]> {
  const res = await bridge.request({ type: MessageType.ReadPatentExportQueue, payload: {} }, signal)
  if (res.type === MessageType.Error) throw new Error(res.payload.message)
  if (res.type !== MessageType.ReadPatentExportQueueResult) throw new Error('读取 EASY 下载队列响应异常。')
  if (!res.payload.ok) throw new Error(res.payload.error.message)
  return res.payload.data
}

async function readQueueBaseline(bridge: MessageBridge, signal: AbortSignal): Promise<string[]> {
  let lastError: unknown
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const queue = await readQueueSafe(bridge, signal)
      return queue.map(item => item.fileGuid)
    } catch (err) {
      if (signal.aborted) throw err
      lastError = err
      if (attempt < 3) await waitNextPoll(500, signal)
    }
  }
  throw lastError instanceof Error ? lastError : new Error('读取 EASY 下载队列基线失败。')
}

async function parseAndAnalyzeBuffer(buffer: ArrayBuffer, fileName: string, source: string): Promise<void> {
  phaseText.value = '正在解析案件清单 Excel…'
  progressPercent.value = 85
  const sheets = await readXlsxSheets(buffer, undefined, { maxRows: 200_000 })
  if (!sheets.length) throw new Error('Excel 文件中没有可读取的工作表。')
  if (sheets.some(sheet => sheet.truncated)) {
    throw new Error('案件清单超过 200,000 行上限，请缩小日期范围后重试。')
  }
  const { records } = parseAgentQuotaSheetRows(sheets[0].rows)
  if (!records.length) throw new Error('案件清单中没有有效记录。')
  loadedCases.value = records
  previewCases.value = records.slice(0, 20)
  rawExcel.value = { fileName, buffer }
  runCalculation(records, source)
  await flushWalNow()
}

async function parseChunkBuffer(buffer: ArrayBuffer): Promise<AgentQuotaCaseRow[]> {
  const sheets = await readXlsxSheets(buffer, undefined, { maxRows: 200_000 })
  if (!sheets.length) return []
  if (sheets.some(sheet => sheet.truncated)) {
    throw new EasyExportRetryableError('分片案件清单超过 200,000 行上限，将自动拆分为更小区间。')
  }
  const rows = sheets[0].rows
  if (rows.length <= 1) return []
  try {
    const { records } = parseAgentQuotaSheetRows(rows)
    return records
  } catch (err) {
    // 空表或仅表头行时返回空数组，避免整年流程因某月无新申请而中断
    if (rows.length <= 2) return []
    throw err
  }
}

async function pollAndDownloadQueuedExport(
  pending: AgentQuotaPendingExport,
  signal: AbortSignal,
  rangeLabel?: string,
): Promise<{ fileBase64: string; fileName: string }> {
  const mode: CustomerMode = pending.mode === 'small' ? 'sme' : 'large'
  const bridge = bridges[mode]
  const knownGuids = new Set(pending.knownGuids.map(g => g.toLowerCase()))
  let targetGuid = pending.targetGuid?.toLowerCase()
  const waitStartedAt = pending.submittedAt || pending.startedAt || Date.now()
  const deadline = waitStartedAt + POLL_TIMEOUT_MS
  let pollCount = 0
  let consecutivePollErrors = 0
  const fallbackName = `案件清单_${pending.params.cutoffDate || cutoffDate.value}.xlsx`
  const prefix = rangeLabel ? `[${rangeLabel}] ` : ''

  while (true) {
    if (Date.now() > deadline) {
      throw new EasyExportRetryableError(`${prefix}等待 EASY 后台生成案件清单超时（180 秒）。`)
    }
    pollCount += 1
    if (pollCount > 1) {
      await waitNextPoll(POLL_INTERVAL_MS, signal)
    }
    const elapsedSec = Math.max(0, Math.round((Date.now() - waitStartedAt) / 1000))
    phaseText.value = `${prefix}EASY 后台正在生成案件清单（已等待 ${elapsedSec} 秒，第 ${pollCount} 次查询状态）…`

    let queue: PatentExportQueueItem[]
    try {
      queue = await readQueueSafe(bridge, signal)
      consecutivePollErrors = 0
    } catch (err) {
      if (signal.aborted) throw err
      consecutivePollErrors += 1
      if (consecutivePollErrors > MAX_POLL_CONSECUTIVE_ERRORS) {
        throw err instanceof Error ? err : new Error(`${prefix}连续读取 EASY 下载队列失败。`)
      }
      phaseText.value = `${prefix}读取队列波动，正在重试（${consecutivePollErrors}/${MAX_POLL_CONSECUTIVE_ERRORS}）…`
      continue
    }

    const item = queue.find(q => isMatchedExportQueueItem(q, knownGuids, targetGuid, pending.submittedAt))
    if (!item) continue
    if (targetGuid !== item.fileGuid) {
      targetGuid = item.fileGuid
      pending.targetGuid = item.fileGuid
      pendingExport.value = { ...pending }
      scheduleWalSave()
    }
    if (item.phase === 'export_failed') {
      throw new EasyExportRetryableError(`${prefix}EASY 后台生成案件清单失败。`)
    }
    if (item.phase === 'ready') {
      phaseText.value = `${prefix}清单已生成，正在拉取文件数据…`
      const dlRes = await bridge.request({
        type: MessageType.DownloadPatentExport,
        payload: { fileGuid: item.fileGuid, delivery: 'inline' },
      }, signal)
      if (dlRes.type === MessageType.Error) throw new Error(dlRes.payload.message)
      if (dlRes.type !== MessageType.ExportFeeResult) {
        throw new Error(`${prefix}拉取 EASY 导出文件失败。`)
      }
      if (!dlRes.payload.ok) {
        throw new Error(dlRes.payload.error.message)
      }
      if (!dlRes.payload.data.fileBase64) {
        throw new Error(`${prefix}EASY 未返回有效的 Excel 文件内容。`)
      }
      return {
        fileBase64: dlRes.payload.data.fileBase64,
        fileName: dlRes.payload.data.fileName || item.fileName || fallbackName,
      }
    }
  }
}

async function runChunkedFetch(
  mode: CustomerMode,
  initialPending: AgentQuotaPendingExport | null,
  isResume: boolean,
): Promise<void> {
  const bridge = bridges[mode]
  activeController?.abort()
  const controller = new AbortController()
  activeController = controller
  const { signal } = controller

  running.value = true
  errorMessage.value = ''
  if (!isResume) {
    statusNotice.value = ''
    loadedCases.value = []
    previewCases.value = []
    report.value = null
    rawExcel.value = null
  } else {
    statusNotice.value = '检测到未完成的流式统计任务，正在从断点继续拉取…'
  }
  phaseText.value = `正在连接${modeLabel(mode)}并读取字典…`
  progressPercent.value = 8

  try {
    const cacheOrigin = dualStatus.value?.[mode]?.origin || connection.value.easyOrigin || mode
    const cacheKey = `${mode}:${cacheOrigin}`
    let resolvedFilters = filterCache.get(cacheKey)
    let prefetchedKnownGuids: string[] | null = null

    const snapPromise = checkDualEasySystems()
    if (resolvedFilters) {
      const [snap, baseline] = await Promise.all([
        snapPromise,
        isResume && initialPending?.targetGuid ? Promise.resolve(null) : readQueueBaseline(bridge, signal),
      ])
      if (!disposed) dualStatus.value = snap
      if (signal.aborted) throw new Error('已取消统计。')
      if (!snap?.[mode]?.ready) {
        throw new Error(snap?.[mode]?.message || `${modeLabel(mode)}未就绪，请先在 Chrome 中登录 EASY。`)
      }
      prefetchedKnownGuids = baseline
    } else {
      const [snap, initRes, ctrlRes, baseline] = await Promise.all([
        snapPromise,
        bridge.request({ type: MessageType.LoadPatentInit }, signal),
        bridge.request({ type: MessageType.LoadPatentCtrlProc, payload: { countryIds: 'CN', procType: '' } }, signal),
        isResume && initialPending?.targetGuid ? Promise.resolve(null) : readQueueBaseline(bridge, signal),
      ])
      if (!disposed) dualStatus.value = snap
      if (signal.aborted) throw new Error('已取消统计。')
      if (!snap?.[mode]?.ready) {
        throw new Error(snap?.[mode]?.message || `${modeLabel(mode)}未就绪，请先在 Chrome 中登录 EASY。`)
      }
      if (initRes.type === MessageType.Error) throw new Error(initRes.payload.message)
      if (initRes.type !== MessageType.LoadPatentInitResult) {
        throw new Error('读取专利初始化字典失败。')
      }
      if (!initRes.payload.ok) {
        throw new Error(initRes.payload.error.message)
      }
      const initData: PatentInitData = initRes.payload.data

      const cnValue = initData.countries.find(opt => opt.value.trim().toUpperCase() === 'CN')?.value.trim() || 'CN'
      let extraCtrlProcs =
        ctrlRes.type === MessageType.LoadPatentCtrlProcResult && ctrlRes.payload.ok ? ctrlRes.payload.data : []
      if (cnValue !== 'CN') {
        const extraRes = await bridge.request({
          type: MessageType.LoadPatentCtrlProc,
          payload: { countryIds: cnValue, procType: '' },
        }, signal)
        if (extraRes.type === MessageType.LoadPatentCtrlProcResult && extraRes.payload.ok) {
          extraCtrlProcs = extraRes.payload.data
        }
      }

      const resolved = resolveAgentQuotaQueryFilters(initData, extraCtrlProcs)
      if (!resolved.ok) {
        throw new Error(`未能匹配以下筛选条件：${resolved.missing.join('、')}`)
      }
      resolvedFilters = resolved.filters
      filterCache.set(cacheKey, resolvedFilters)
      prefetchedKnownGuids = baseline
    }

    progressPercent.value = 18

    const paramsSnap = initialPending?.params ?? currentParams()
    const fullStart = paramsSnap.startDate || startDate.value
    const fullEnd = paramsSnap.cutoffDate || cutoffDate.value
    const remainingRanges: AgentQuotaDateRange[] = isResume && initialPending?.remainingRanges?.length
      ? initialPending.remainingRanges.map(r => ({ ...r }))
      : (fullStart && fullEnd && fullStart <= fullEnd
        ? [{ startDate: fullStart, endDate: fullEnd, label: `${fullStart}~${fullEnd}` }]
        : [])

    if (!remainingRanges.length) {
      throw new Error('起止日期范围无效，请检查查询起始日期与统计截止日期。')
    }

    const completedRangeLabels: string[] = isResume && initialPending?.completedRangeLabels
      ? [...initialPending.completedRangeLabels]
      : []
    let totalRanges = isResume && initialPending?.totalRanges
      ? Math.max(initialPending.totalRanges, completedRangeLabels.length + remainingRanges.length)
      : remainingRanges.length
    const startedAt = initialPending?.startedAt || Date.now()
    let pendingTargetGuid = isResume ? initialPending?.targetGuid?.toLowerCase() : undefined
    let pendingKnownGuids = isResume && initialPending?.knownGuids ? [...initialPending.knownGuids] : []
    let pendingSubmittedAt = isResume ? initialPending?.submittedAt : undefined

    const syncPending = async (targetGuid?: string, knownGuids: string[] = [], submittedAt?: number): Promise<void> => {
      pendingExport.value = {
        mode: mode === 'sme' ? 'small' : 'large',
        sourceLabel: `${modeLabel(mode)}（纯接口流式拉取）`,
        targetGuid,
        knownGuids,
        startedAt,
        ...(submittedAt !== undefined ? { submittedAt } : {}),
        remainingRanges: remainingRanges.map(r => ({ ...r })),
        completedRangeLabels: [...completedRangeLabels],
        totalRanges,
        params: paramsSnap,
      }
      await flushWalNow()
    }

    await syncPending(pendingTargetGuid, pendingKnownGuids, pendingSubmittedAt)

    while (remainingRanges.length > 0) {
      if (signal.aborted) throw new Error('已取消统计。')
      const range = remainingRanges[0]
      const currentIdx = completedRangeLabels.length + 1
      let chunkDone = false

      for (let attempt = 0; attempt <= MAX_CHUNK_RETRIES; attempt += 1) {
        if (signal.aborted) throw new Error('已取消统计。')
        try {
          let fileBase64: string | undefined
          if (pendingTargetGuid && attempt === 0) {
            const activePending: AgentQuotaPendingExport = {
              mode: mode === 'sme' ? 'small' : 'large',
              sourceLabel: `${modeLabel(mode)}（纯接口流式拉取）`,
              targetGuid: pendingTargetGuid,
              knownGuids: pendingKnownGuids,
              startedAt,
              submittedAt: pendingSubmittedAt ?? startedAt,
              remainingRanges: remainingRanges.map(r => ({ ...r })),
              completedRangeLabels: [...completedRangeLabels],
              totalRanges,
              params: paramsSnap,
            }
            const downloaded = await pollAndDownloadQueuedExport(activePending, signal, range.label)
            fileBase64 = downloaded.fileBase64
          } else {
            const knownGuids = prefetchedKnownGuids ?? await readQueueBaseline(bridge, signal)
            prefetchedKnownGuids = null
            const query = buildAgentQuotaPatentQuery(resolvedFilters, range.startDate, range.endDate)
            const retryTag = attempt > 0 ? `（第 ${attempt + 1} 次尝试）` : ''
            phaseText.value = totalRanges > 1
              ? `正在拉取容灾分片 ${range.label}（${currentIdx}/${totalRanges}）${retryTag}…`
              : `正在向 EASY 请求全量案件清单（${range.label}）${retryTag}…`
            const submittedAt = Date.now()
            const exportRes = await bridge.request({
              type: MessageType.ExportFee,
              payload: {
                mode: 'patent',
                query,
                columns: AGENT_QUOTA_EXPORT_COLUMNS,
                delivery: 'inline',
                timeoutMs: 300_000,
              },
            }, signal)
            if (exportRes.type === MessageType.Error) {
              throw new EasyExportRetryableError(exportRes.payload.message)
            }
            if (exportRes.type !== MessageType.ExportFeeResult) {
              throw new EasyExportRetryableError('请求 EASY 导出失败。')
            }
            if (!exportRes.payload.ok) {
              throw new EasyExportRetryableError(exportRes.payload.error.message)
            }

            fileBase64 = exportRes.payload.data.fileBase64
            if (!fileBase64) {
              pendingTargetGuid = exportRes.payload.data.fileGuid?.toLowerCase()
              pendingKnownGuids = knownGuids
              pendingSubmittedAt = submittedAt
              await syncPending(pendingTargetGuid, pendingKnownGuids, pendingSubmittedAt)

              const downloaded = await pollAndDownloadQueuedExport(
                pendingExport.value!,
                signal,
                range.label,
              )
              fileBase64 = downloaded.fileBase64
            }
          }

          const buffer = decodeBase64ToArrayBuffer(fileBase64)
          const chunkRecords = await parseChunkBuffer(buffer)
          if (chunkRecords.length > 0) {
            loadedCases.value = [...loadedCases.value, ...chunkRecords]
            if (previewCases.value.length < 20) {
              previewCases.value = loadedCases.value.slice(0, 20)
            }
          }

          remainingRanges.shift()
          completedRangeLabels.push(range.label)
          pendingTargetGuid = undefined
          pendingKnownGuids = []
          pendingSubmittedAt = undefined

          const ratio = completedRangeLabels.length / Math.max(1, totalRanges)
          progressPercent.value = Math.min(95, Math.round(15 + ratio * 80))

          if (loadedCases.value.length > 0) {
            const sourceText = totalRanges > 1
              ? `${modeLabel(mode)}（分片容灾拉取 ${completedRangeLabels.length}/${totalRanges} · 累计 ${loadedCases.value.length} 条）`
              : `${modeLabel(mode)}（纯接口拉取）`
            runCalculation(loadedCases.value, sourceText)
          } else {
            statusNotice.value = `已完成 ${completedRangeLabels.length}/${totalRanges} 个分片（${range.label} 暂无符合条件的案件），继续拉取中…`
          }
          await syncPending(undefined, [], undefined)
          chunkDone = true
          break
        } catch (err) {
          if (signal.aborted || !(err instanceof EasyExportRetryableError)) {
            throw err
          }
          pendingTargetGuid = undefined
          pendingKnownGuids = []
          pendingSubmittedAt = undefined
          if (attempt < MAX_CHUNK_RETRIES) {
            phaseText.value = `${range.label} 导出异常，正在自动重试（${attempt + 1}/${MAX_CHUNK_RETRIES}）…`
            await syncPending(undefined, [], undefined)
            await waitNextPoll(1500 * (attempt + 1), signal)
          }
        }
      }

      if (!chunkDone) {
        const split = bisectDateRange(range)
        if (split) {
          remainingRanges.splice(0, 1, split[0], split[1])
          totalRanges += 1
          phaseText.value = `${range.label} 多次导出失败，自动拆分为 ${split[0].label} 与 ${split[1].label} 继续拉取…`
          await syncPending(undefined, [], undefined)
          continue
        }
        await syncPending(undefined, [], undefined)
        throw new Error(
          `分片 ${range.label} 多次重试仍失败；已保留前 ${completedRangeLabels.length} 个分片（${loadedCases.value.length} 条案件），可稍后点击「继续拉取剩余分片」。`,
        )
      }
    }

    pendingExport.value = null
    if (loadedCases.value.length > 0) {
      const finalSource = totalRanges > 1
        ? `${modeLabel(mode)}（分片容灾拉取 ${completedRangeLabels.length}/${totalRanges}）`
        : `${modeLabel(mode)}（纯接口拉取）`
      if (totalRanges > 1) {
        runCalculation(loadedCases.value, finalSource)
      }
    } else {
      statusNotice.value = '查询完成，所选日期范围内暂无符合条件的案件。'
    }
    await flushWalNow()
    progressPercent.value = 100
  } catch (err) {
    if (!disposed) {
      errorMessage.value = err instanceof Error ? err.message : '在线拉取或统计失败。'
    }
  } finally {
    if (activeController === controller) activeController = null
    if (!disposed) {
      running.value = false
      phaseText.value = ''
    }
  }
}

async function resumePendingExport(pending: AgentQuotaPendingExport): Promise<void> {
  if (running.value) return
  const mode: CustomerMode = pending.mode === 'small' ? 'sme' : 'large'
  await runChunkedFetch(mode, pending, true)
}

async function runOnlineFetch(): Promise<void> {
  if (!canRunOnline.value) return
  await runChunkedFetch(selectedMode.value, null, false)
}

function cancelOnlineRun(): void {
  activeController?.abort()
}

async function handleLocalExcelUpload(event: Event): Promise<void> {
  const input = event.currentTarget as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file || running.value) return
  running.value = true
  errorMessage.value = ''
  statusNotice.value = ''
  try {
    const buffer = await file.arrayBuffer()
    await parseAndAnalyzeBuffer(buffer, file.name, `本地文件（${file.name}）`)
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : '读取本地 Excel 失败。'
  } finally {
    running.value = false
    phaseText.value = ''
  }
}

function exportResultExcel(): void {
  const current = report.value
  if (!current) return
  const { rows, highlightRows } = buildAgentQuotaExportRows(current)
  downloadXlsxSheets(
    [{
      name: '代理人额度统计',
      rows,
      freezeHeader: true,
      styledHeader: true,
      autoFilter: true,
      highlightRows,
    }],
    `代理额度统计_${modeLabel(selectedMode.value)}_${cutoffDate.value}.xlsx`
  )
}

function exportResultCsv(): void {
  const current = report.value
  if (!current) return
  const csv = buildAgentQuotaCsv(current)
  downloadNamedBlob(
    new Blob([csv], { type: 'text/csv;charset=utf-8' }),
    `代理额度统计_${modeLabel(selectedMode.value)}_${cutoffDate.value}.csv`
  )
}

function saveRawExcel(): void {
  const raw = rawExcel.value
  if (!raw) return
  downloadNamedBlob(
    new Blob([raw.buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
    raw.fileName
  )
}
</script>

<template>
  <div class="agent-quota-page">
    <!-- 系统连接 -->
    <section class="quota-card">
      <div class="quota-card-head">
        <div>
          <h3>EASY 系统连接</h3>
          <p class="quota-muted">复用 Chrome 已登录会话，纯接口拉取「中国 · 普通新申请 / PCT进国家 · 新申请 / 客户自撰」案件并统计。</p>
        </div>
        <button type="button" class="btn btn-ghost" :disabled="checkingSystems || running" @click="void silentCheckDualSystems()">
          {{ checkingSystems ? '检测中…' : '刷新连接' }}
        </button>
      </div>

      <div class="quota-system-grid">
        <div
          v-for="mode in (['large', 'sme'] as const)"
          :key="mode"
          class="quota-system-item"
          :class="{ active: selectedMode === mode, ready: isModeReady(mode) }"
          role="radio"
          :aria-checked="selectedMode === mode"
          tabindex="0"
          @click="void switchMode(mode)"
          @keydown.enter.prevent="void switchMode(mode)"
          @keydown.space.prevent="void switchMode(mode)"
        >
          <div class="quota-system-top">
            <span class="quota-system-name">{{ modeLabel(mode) }}</span>
            <span class="quota-dot" :class="{ ok: isModeReady(mode) }">
              {{ isModeReady(mode) ? '已连接' : '未连接' }}
            </span>
          </div>
          <div class="quota-system-host">{{ modeHost(mode) }}</div>
          <div class="quota-system-status">
            <span>{{ modeStatusText(mode) }}</span>
            <button
              v-if="!isModeReady(mode)"
              type="button"
              class="text-link"
              @click.stop="void openDualEasyLogin(mode)"
            >
              去登录
            </button>
          </div>
        </div>
      </div>

      <p v-if="!writeOpen" class="quota-warn">
        当前系统写开关未开启：在线拉取需在 EASY 服务端生成案件清单队列任务，请先开启右上角写开关，或直接导入本地 `.xlsx` 统计。
      </p>
    </section>

    <!-- 额度参数与操作 -->
    <section class="quota-card">
      <div class="quota-card-head">
        <div>
          <h3>额度参数与取数范围</h3>
          <p class="quota-muted">默认按截止日期所在年份 1 月 1 日至截止日统计，月度剩余按月累计结转。</p>
        </div>
      </div>

      <div class="quota-params-grid">
        <label class="quota-field">
          <span>发明和实用型月度总限额</span>
          <input v-model.number="monthlyInventUtilityTotal" type="number" min="0" :disabled="running" />
        </label>
        <label class="quota-field">
          <span>外观设计月度限额</span>
          <input v-model.number="monthlyDesign" type="number" min="0" :disabled="running" />
        </label>
        <label class="quota-field">
          <span>两类年度限额</span>
          <input v-model.number="yearlyLimitTwo" type="number" min="0" :disabled="running" />
        </label>
        <label class="quota-field">
          <span>三类年度限额</span>
          <input v-model.number="yearlyLimitThree" type="number" min="0" :disabled="running" />
        </label>
        <label class="quota-field">
          <span>查询起始日期</span>
          <WDatePicker v-model="startDate" :max="cutoffDate" :disabled="running" />
        </label>
        <label class="quota-field">
          <span>统计截止日期</span>
          <WDatePicker v-model="cutoffDate" :min="startDate" :disabled="running" />
        </label>
      </div>

      <div class="quota-actions">
        <button type="button" class="btn btn-primary" :disabled="!canRunOnline" @click="void runOnlineFetch()">
          {{ running ? (phaseText || '正在统计…') : `在线拉取并统计（${modeLabel(selectedMode)}）` }}
        </button>
        <button v-if="running" type="button" class="btn btn-ghost" @click="cancelOnlineRun">
          取消
        </button>
        <label class="btn btn-ghost quota-upload" :class="{ disabled: running }">
          导入本地案件清单 (.xlsx)
          <input ref="excelInputRef" type="file" accept=".xlsx" :disabled="running" @change="void handleLocalExcelUpload($event)" />
        </label>
        <button
          v-if="loadedCases.length"
          type="button"
          class="btn btn-ghost"
          :disabled="running"
          @click="recalculateExisting"
        >
          按当前参数重新统计
        </button>
        <button
          v-if="pendingExport && !running"
          type="button"
          class="btn btn-ghost"
          @click="void resumePendingExport(pendingExport)"
        >
          {{ pendingExport.remainingRanges?.length ? `继续拉取剩余分片（剩 ${pendingExport.remainingRanges.length} 片）` : '继续拉取队列结果' }}
        </button>
        <button
          v-if="pendingExport && !running"
          type="button"
          class="btn btn-ghost"
          @click="void abandonPendingExport()"
        >
          放弃未完成导出
        </button>
        <button
          v-if="report || loadedCases.length"
          type="button"
          class="btn btn-ghost"
          :disabled="running"
          @click="void clearSavedReport()"
        >
          清空统计记录
        </button>
      </div>

      <p v-if="errorMessage" class="quota-error" role="alert">{{ errorMessage }}</p>
      <p v-else-if="statusNotice" class="quota-success" role="status">{{ statusNotice }}</p>
    </section>

    <!-- 统计结果 -->
    <section v-if="report" class="quota-card">
      <div class="quota-card-head">
        <div>
          <h3>代理人额度统计结果（{{ modeLabel(selectedMode) }}）</h3>
          <p class="quota-muted">
            来源：{{ dataSourceLabel }} · 代理人数 {{ report.rows.length }} · 有效案件 {{ report.validCases }} / {{ report.totalInputCases }} · 超额 {{ report.negativeAgents }} 人
            <span v-if="isStreamingTable"> · 正在流式渲染 {{ streamingRows.length }} / {{ filteredRows.length }} 行…</span>
          </p>
        </div>
        <div class="quota-actions">
          <button type="button" class="btn btn-primary" @click="exportResultExcel">导出统计结果 (Excel)</button>
          <button type="button" class="btn btn-ghost" @click="exportResultCsv">导出结果 (CSV)</button>
          <button v-if="rawExcel" type="button" class="btn btn-ghost" @click="saveRawExcel">保存原始案件清单</button>
        </div>
      </div>

      <div class="quota-filter-bar">
        <input
          v-model="agentKeyword"
          type="search"
          class="quota-search"
          placeholder="搜索案件代理人…"
          aria-label="搜索案件代理人"
        />
        <label class="quota-check">
          <input v-model="onlyNegative" type="checkbox" />
          <span>仅显示超额（含负数）代理人</span>
        </label>
      </div>

      <details v-if="loadedCases.length" class="quota-preview">
        <summary>查看原始案件预览（前 20 条，共 {{ loadedCases.length }} 条）</summary>
        <div class="quota-table-scroll">
          <table class="quota-table compact">
            <thead>
              <tr>
                <th scope="col">我方文号</th>
                <th scope="col">申请类型</th>
                <th scope="col">新申请递交日</th>
                <th scope="col">案件代理人</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(item, idx) in (previewCases.length ? previewCases : loadedCases.slice(0, 20))" :key="idx">
                <td>{{ item.caseVolume || '—' }}</td>
                <td>{{ item.applyType || '—' }}</td>
                <td>{{ item.filingDate || '—' }}</td>
                <td>{{ item.agent || '—' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </details>

      <div class="quota-table-scroll">
        <table class="quota-table">
          <thead>
            <tr>
              <th scope="col" class="sticky-col">案件代理人</th>
              <template v-for="month in report.months" :key="month">
                <th scope="col">{{ month }}_发明和实用型总剩余</th>
                <th scope="col">{{ month }}_外观剩余</th>
              </template>
              <th scope="col">两类年度余额</th>
              <th scope="col">三类年度余额</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!filteredRows.length">
              <td :colspan="report.months.length * 2 + 3" class="quota-empty-cell">没有符合筛选条件的代理人记录。</td>
            </tr>
            <tr v-for="row in streamingRows" :key="row.agent">
              <td class="sticky-col agent-cell">{{ row.agent }}</td>
              <template v-for="m in row.months" :key="m.month">
                <td :class="{ neg: m.inventUtilityRemaining < 0 }">{{ m.inventUtilityRemaining }}</td>
                <td :class="{ neg: m.designRemaining < 0 }">{{ m.designRemaining }}</td>
              </template>
              <td :class="{ neg: row.yearlyTwoRemaining < 0 }">{{ row.yearlyTwoRemaining }}</td>
              <td :class="{ neg: row.yearlyThreeRemaining < 0 }">{{ row.yearlyThreeRemaining }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  </div>
</template>

<style scoped>
.agent-quota-page {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 16px;
  min-width: 0;
  max-width: 100%;
}
.quota-card {
  min-width: 0;
  max-width: 100%;
  box-sizing: border-box;
  padding: 16px;
  background: var(--surface-card, #fff);
  border: 1px solid var(--border, #ead9e2);
  border-radius: 16px;
}
.quota-card-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;
  margin-bottom: 12px;
}
h3 { margin: 0 0 4px; font-size: 16px; }
.quota-muted { margin: 0; color: var(--text-muted, #645460); font-size: 13px; }
.quota-system-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: 12px;
  min-width: 0;
  max-width: 100%;
}
.quota-system-item {
  padding: 12px 14px;
  border: 1px solid var(--border, #ead9e2);
  border-radius: 12px;
  background: var(--surface, #fff);
  cursor: pointer;
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}
.quota-system-item.active {
  border-color: var(--accent, #c52c67);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent, #c52c67) 18%, transparent);
}
.quota-system-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 4px;
}
.quota-system-name { font-weight: 700; font-size: 14px; }
.quota-dot {
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 12px;
  background: #f3edf1;
  color: var(--text-muted, #645460);
}
.quota-dot.ok { background: #e8f7ef; color: #16794f; }
.quota-system-host { font-size: 12px; color: var(--text-muted, #645460); margin-bottom: 6px; }
.quota-system-status {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 13px;
}
.text-link {
  border: 0;
  padding: 0;
  background: transparent;
  color: var(--accent, #c52c67);
  font: inherit;
  cursor: pointer;
  text-decoration: underline;
}
.quota-params-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
  gap: 12px;
  margin-bottom: 14px;
  min-width: 0;
  max-width: 100%;
}
.quota-field { display: grid; gap: 6px; font-size: 13px; min-width: 0; max-width: 100%; }
.quota-field > span { font-weight: 600; color: var(--text-muted, #645460); }
.quota-field input[type="number"] {
  width: 100%;
  box-sizing: border-box;
  padding: 8px 10px;
  border: 1px solid var(--border, #ead9e2);
  border-radius: 10px;
  background: var(--surface, #fff);
  color: inherit;
  font: inherit;
}
.quota-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 6px 14px;
  min-height: 34px;
  border: 1px solid transparent;
  border-radius: 9px;
  font: inherit;
  font-size: 13px;
  white-space: nowrap;
  cursor: pointer;
}
.btn-primary { background: var(--accent, #c52c67); color: #fff; }
.btn-ghost { background: var(--surface-card, #fff); border-color: var(--border, #ead9e2); color: inherit; }
.btn:disabled, .btn.disabled { opacity: 0.5; cursor: not-allowed; }
.quota-upload { position: relative; overflow: hidden; }
.quota-upload input { position: absolute; inset: 0; opacity: 0; cursor: inherit; }
.quota-warn { margin: 10px 0 0; font-size: 13px; color: #9a5b13; }
.quota-error { margin: 10px 0 0; font-size: 13px; color: #c02641; }
.quota-success { margin: 10px 0 0; font-size: 13px; color: #16794f; }
.quota-filter-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 12px;
  margin-bottom: 12px;
}
.quota-search {
  min-width: 220px;
  padding: 7px 10px;
  border: 1px solid var(--border, #ead9e2);
  border-radius: 9px;
  background: var(--surface, #fff);
  color: inherit;
  font: inherit;
  font-size: 13px;
}
.quota-check { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; cursor: pointer; }
.quota-preview { margin-bottom: 12px; font-size: 13px; min-width: 0; max-width: 100%; }
.quota-preview summary { cursor: pointer; font-weight: 600; color: var(--text-muted, #645460); }
.quota-table-scroll {
  width: 100%;
  max-width: 100%;
  box-sizing: border-box;
  overflow: auto;
  margin-top: 8px;
  max-height: 540px;
  border: 1px solid var(--border, #ead9e2);
  border-radius: 10px;
}
.quota-table {
  width: max-content;
  min-width: 100%;
  border-collapse: collapse;
  font-size: 13px;
  text-align: right;
  white-space: nowrap;
}
.quota-table.compact { width: 100%; text-align: left; }
.quota-table th, .quota-table td {
  padding: 8px 12px;
  border-bottom: 1px solid var(--border, #ead9e2);
}
.quota-table thead th {
  position: sticky;
  top: 0;
  z-index: 2;
  background: var(--surface-muted, #faf4f7);
  font-weight: 700;
}
.quota-table .sticky-col {
  position: sticky;
  left: 0;
  z-index: 1;
  text-align: left;
  background: var(--surface-card, #fff);
  border-right: 1px solid var(--border, #ead9e2);
}
.quota-table thead th.sticky-col {
  z-index: 3;
  background: var(--surface-muted, #faf4f7);
}
.agent-cell { font-weight: 600; }
td.neg { color: #c02641; font-weight: 700; }
.quota-empty-cell { text-align: center; color: var(--text-muted, #645460); padding: 20px; }
</style>

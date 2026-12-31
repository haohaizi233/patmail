<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import ThemeSelect from '../../shell/components/ThemeSelect.vue'
import WDatePicker from '../../shell/components/WDatePicker.vue'
import { customerMode } from '../../settings/customer-mode'
import { createCnipaClient } from '../../cnipa/client'
import { getSharedCnipaScheduler } from '../../cnipa/scheduler'
import { deriveCnipaAccountSummary, type CnipaSessionState } from '../../cnipa/session-contract'
import {
  buildBatchFromManualInput,
  buildBatchFromMappedSheet,
  buildFeeReductionBatchFromMappedSheet,
  previewCsvText,
  previewSpreadsheetBuffer,
  type AnnuityExcelColumnKey,
  type AnnuitySheetPreview,
  type FeeReductionExcelColumnKey,
} from '../../annuity/import'
import {
  FEE_REDUCTION_YEAR_RANGE_OPTIONS,
  buildFeeReductionBatchFromManualInput,
  filterFeeReductionResultsByYearRange,
  type FeeReductionBatchSummary,
  type FeeReductionCaseResult,
  type FeeReductionTask,
  type FeeReductionYearRange,
} from '../../annuity/fee-reduction-filing'
import {
  clearFeeReductionTasks,
  createFeeReductionTask,
  listFeeReductionTasks,
  requeueFailedFeeReductionItems,
  runFeeReductionTask,
  saveFeeReductionTask,
} from '../../annuity/fee-reduction-runner'
import { readEasyCaseAnnuity, searchFees, searchPatents } from '../../query/query-requests'
import { MessageType } from '../../shared/message'
import type { FeeSearchRow } from '../../api/fee-search-types'
import { fetchEasyAnnuitySnapshot } from '../../annuity/easy-fetcher'
import {
  buildIdentityBatchFromEasyFeeRows,
  type EasyAnnuityFeeSnapshot,
  type EasySystemMode,
} from '../../annuity/easy-source'
import {
  evaluateEasyVsCnipaCheck,
  exportAnnuityEvidenceZip,
  exportAnnuityReportXlsx,
  exportFeeReductionReportXlsx,
  pickNearestAnnualFee,
  pickNearestEasyAnnualFee,
} from '../../annuity/export'
import {
  formatConfidenceLabel,
  formatFeeCategoryLabel,
  formatFeeSourceLabel,
  formatLegalStatusLabel,
  formatLocalDateTime,
  formatPaymentStatusLabel,
  formatSeverityLabel,
} from '../../annuity/labels'
import { resolveSurchargeSummary } from '../../annuity/fee-model'
import type { IdentityBatchSummary, PatentIdentity } from '../../annuity/identity'
import type { ReconciliationDiffItem } from '../../annuity/reconciliation'
import type { AnnuityRiskFinding } from '../../annuity/risk-rules'
import { runAnnuityVerificationTask } from '../../annuity/runner'
import { mapAnnuityRunResults } from '../../annuity/telemetry-mapper'
import {
  buildAnnuityOwnerScope,
  canAccessAnnuityTask,
  listAnnuityTasks,
  saveAnnuityTask,
  type AnnuityCaseResult,
  type AnnuityVerificationTask,
} from '../../annuity/store'
import {
  deriveCoverage,
  deriveTaskSummary,
  deriveVerdict,
  selectLatestHistoricalPaidAnnualFee,
  selectNearestPayableAnnualFee,
} from '../../annuity/verdict'
import { executeWorkflowAction } from '../../workflow/runtime/execution-runtime'
import { useTopProgress, type TopProgress } from '../composables/useTopProgress'
import { createWorkflowBridge } from '../services/full-page-bridge'
import { useWorkspace } from '../composables/useWorkspace'

const props = withDefaults(defineProps<{ embedded?: boolean; isActive?: boolean }>(), {
  embedded: false,
  isActive: true,
})
defineEmits<{ back: [] }>()

const client = createCnipaClient()
const easyBridges: Record<EasySystemMode, ReturnType<typeof createWorkflowBridge>> = {
  large: createWorkflowBridge('patent-annuity-verification', 'large'),
  sme: createWorkflowBridge('patent-annuity-verification', 'sme'),
}
const { connection } = useWorkspace()

// EASY 在线导入条件
const easySelectedSystems = ref<EasySystemMode[]>([customerMode()])
const easyKeywordAppNo = ref('')
const easyKeywordVolume = ref('')
const easyDueDateFrom = ref('')
const easyDueDateTo = ref('')
const easyPayStatus = ref<'' | '0' | '1'>('0')
const easyImporting = ref(false)
const easyImportNote = ref('')
let easyImportController: AbortController | null = null

const easyPayStatusOptions = [
  { value: '0' as const, label: '未缴官费（推荐）' },
  { value: '' as const, label: '全部官费' },
  { value: '1' as const, label: '已缴官费' },
]

function formatLocalIsoDate(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function fillEasyNext90Days(): void {
  const start = new Date()
  const end = new Date(start)
  end.setDate(end.getDate() + 90)
  easyDueDateFrom.value = formatLocalIsoDate(start)
  easyDueDateTo.value = formatLocalIsoDate(end)
}

function cancelEasyImport(): void {
  easyImportController?.abort()
}

// 自定义关注周期 & 导出范围
const customWatchDays = ref<number>(90)
const exportScope = ref<'all' | 'filtered' | 'anomalies'>('filtered')
const exportingZip = ref(false)
const exportScopeOptions = [
  { value: 'filtered' as const, label: '导出当前筛选' },
  { value: 'all' as const, label: '导出全部结果' },
  { value: 'anomalies' as const, label: '导出仅异常' },
]

type QueryType = 'annuity' | 'fee_reduction'
const queryType = ref<QueryType>('annuity')

// 表二：费减备案公共查询状态
const fjManualText = ref('')
const fjColumnMapping = ref<Partial<Record<FeeReductionExcelColumnKey, number>>>({})
const fjBatchSummary = shallowRef<FeeReductionBatchSummary | null>(null)
const fjTask = ref<FeeReductionTask | null>(null)
const fjResults = ref<FeeReductionCaseResult[]>([])
const fjRunning = ref(false)
const fjPauseRequested = ref(false)
const fjCancelRequested = ref(false)
const fjCompletedCount = ref(0)
const fjNotice = ref('')
const fjNoticeTone = ref<'info' | 'ok' | 'warn' | 'error'>('info')
const fjYearRange = ref<FeeReductionYearRange>('this_year')
const fjYearRangeOptions = FEE_REDUCTION_YEAR_RANGE_OPTIONS.map(o => ({ value: o.value, label: o.label }))
const fjYearRangeLabel = computed(
  () => FEE_REDUCTION_YEAR_RANGE_OPTIONS.find(o => o.value === fjYearRange.value)?.label ?? '今年',
)
const fjRawRecordCount = computed(() =>
  fjResults.value.reduce((sum, item) => sum + item.records.length, 0),
)
const storageWarning = ref<string | null>(null)
const uploadedFileBuffer = shallowRef<ArrayBuffer | null>(null)
const uploadedFileText = ref<string | null>(null)

function fjMappingValue(key: FeeReductionExcelColumnKey): number {
  return fjColumnMapping.value[key] ?? -1
}

function setFjMappingValue(key: FeeReductionExcelColumnKey, value: number): void {
  const next = { ...fjColumnMapping.value }
  if (value < 0) delete next[key]
  else next[key] = value
  fjColumnMapping.value = next
}

const interactiveSession = ref<CnipaSessionState | null>(null)
const cpquerySession = ref<CnipaSessionState | null>(null)
const checkingSession = ref(false)
let lastSessionCheckAt = 0

const cnipaAccountSummary = computed(() =>
  deriveCnipaAccountSummary(interactiveSession.value, cpquerySession.value),
)

function cnipaSummaryTagClass(): string {
  const st = cnipaAccountSummary.value.state
  if (st === 'both_ready') return 'green'
  if (st === 'partial_shared') return 'blue'
  if (st === 'degraded_timeout') return 'orange'
  if (st === 'auth_required') return 'pink'
  return 'gray'
}

function cnipaCardClass(session: CnipaSessionState | null): Record<string, boolean> {
  return {
    ok: Boolean(session?.authenticated),
    standby: Boolean(!session?.authenticated && session?.sharedAccountReady),
  }
}

function cnipaTagClass(session: CnipaSessionState | null, subsystem: 'interactive' | 'cpquery'): string {
  if (session?.authenticated) {
    return 'green'
  }
  if (session?.probeErrorKind === 'challenge') return 'orange'
  if (session?.sharedAccountReady) return 'blue'
  if (session?.status === 'auth_required') return 'pink'
  if (subsystem === 'cpquery' && queryType.value === 'fee_reduction' && !session?.tabOpen) return 'gray'
  return 'orange'
}

function cnipaTagLabel(session: CnipaSessionState | null, subsystem: 'interactive' | 'cpquery'): string {
  if (session?.authenticated) {
    return '已连接'
  }
  if (session?.probeErrorKind === 'challenge') return '待刷新校验'
  if (session?.probeErrorKind === 'http') return '服务异常'
  if (session?.sharedAccountReady) {
    return session.status === 'auth_required' && session.tabOpen ? '待自动续期' : '共享已登录'
  }
  if (session?.status === 'auth_required') return '需重新登录'
  if (session?.tabOpen && (session.probeErrorKind === 'timeout' || session.probeErrorKind === 'network')) {
    return '探测超时'
  }
  if (subsystem === 'cpquery' && queryType.value === 'fee_reduction' && !session?.tabOpen) return '按需打开'
  return session?.tabOpen ? '未连接' : '未打开'
}

function cnipaFootText(session: CnipaSessionState | null, subsystem: 'interactive' | 'cpquery'): string {
  const defaultHint =
    subsystem === 'interactive'
      ? '用于表一兜底应缴费与表二费减备案查询'
      : '核验「费足 / 未缴」状态、历史已缴与案件基本信息'
  if (!session) return defaultHint
  if (session.authenticated) {
    return session.displayName ? `当前账号：${session.displayName}` : '已连接'
  }
  if (session.probeErrorKind === 'challenge') {
    const pageLabel = subsystem === 'cpquery' ? '查询页' : '业务页'
    if (session.sharedAccountReady) {
      const who = session.sharedDisplayName ? `（${session.sharedDisplayName}）` : ''
      return `共享账号仍在线${who}，刷新${pageLabel}完成安全校验即可`
    }
    return '页面安全校验未完成（HTTP 400/412），刷新即可恢复'
  }
  if (session.probeErrorKind === 'http') {
    return session.message || defaultHint
  }
  if (session.sharedAccountReady) {
    const who = session.sharedDisplayName ? `（${session.sharedDisplayName}）` : ''
    if (subsystem === 'cpquery' && queryType.value === 'fee_reduction' && !session.tabOpen) {
      return `共享账号已登录${who}，表二无需此页`
    }
    if (session.status === 'auth_required' && session.tabOpen) {
      return `共享账号仍在线${who}，打开将尝试免密续期`
    }
    return `共享账号已登录${who}，按需打开即可免密恢复`
  }
  if (session.tabOpen && (session.probeErrorKind === 'timeout' || session.probeErrorKind === 'network')) {
    return '页面已打开，探测响应超时（不代表已掉线）'
  }
  if (subsystem === 'cpquery' && queryType.value === 'fee_reduction' && !session.tabOpen) {
    return '表二无需此页；仅表一权威核验需要'
  }
  return session.message || defaultHint
}

function cnipaFootTitle(session: CnipaSessionState | null): string | undefined {
  if (session?.authenticated && session.stale) {
    return session.message || '网络响应稍慢，暂保留当前有效会话，可点击右上角「刷新连接」重测'
  }
  return session?.message
}

function cnipaActionLabel(session: CnipaSessionState | null, subsystem: 'interactive' | 'cpquery'): string | null {
  if (session?.authenticated) {
    return null
  }
  if (session?.probeErrorKind === 'challenge') {
    return subsystem === 'cpquery' ? '刷新查询页' : '刷新业务页'
  }
  if (session?.tabOpen && (session.probeErrorKind === 'timeout' || session.probeErrorKind === 'network')) {
    return '重测连接'
  }
  if (session?.status === 'auth_required' && !session.sharedAccountReady) {
    return '打开并登录'
  }
  return subsystem === 'interactive' ? '打开业务页' : '打开查询页'
}

function handleCnipaCardAction(session: CnipaSessionState | null, subsystem: 'interactive' | 'cpquery'): void {
  if (session?.probeErrorKind === 'challenge') {
    void openCnipa(subsystem, { reload: true })
    return
  }
  if (
    !session?.authenticated &&
    session?.tabOpen &&
    (session.probeErrorKind === 'timeout' || session.probeErrorKind === 'network')
  ) {
    void refreshSession(true)
    return
  }
  void openCnipa(subsystem)
}

type SourceTab = 'manual' | 'file' | 'easy' | 'history'
const sourceTab = ref<SourceTab>('manual')
const manualText = ref('')
const fileInputRef = ref<HTMLInputElement | null>(null)
const isDragOver = ref(false)
const uploadedFileName = ref('')
const sheetPreview = shallowRef<AnnuitySheetPreview | null>(null)
const columnMapping = ref<Partial<Record<AnnuityExcelColumnKey, number>>>({})
const importError = ref('')
const batchSummary = shallowRef<IdentityBatchSummary | null>(null)
const showInvalidDetails = ref(false)

// 策略配置
const mode = ref<'cnipa_only' | 'dual_easy'>('cnipa_only')
const annualFeeOnly = ref(false)
const watchWindowDays = ref<number>(90)
const batchSize = ref<number>(10)

const modeOptions = [
  { value: 'cnipa_only' as const, label: '仅查询 CNIPA 官方应缴费' },
  { value: 'dual_easy' as const, label: 'CNIPA × EASY 双源对账' },
]
const watchWindowOptions = [
  { value: 7, label: '未来 7 天' },
  { value: 15, label: '未来 15 天' },
  { value: 30, label: '未来 30 天' },
  { value: 60, label: '未来 60 天' },
  { value: 90, label: '未来 90 天（推荐）' },
  { value: -1, label: '自定义天数' },
]
const effectiveWatchWindowDays = computed(() =>
  watchWindowDays.value > 0 ? watchWindowDays.value : Math.min(Math.max(Number(customWatchDays.value) || 90, 1), 365),
)
const batchSizeOptions = [
  { value: 1, label: '1 件 / 批（逐件保守）' },
  { value: 5, label: '5 件 / 批' },
  { value: 10, label: '10 件 / 批（默认）' },
]
const riskFilterOptions = [
  { value: 'ALL', label: '全部风险状态' },
  { value: 'OVERDUE', label: '逾期 / 滞纳' },
  { value: 'URGENT', label: '紧急临期' },
  { value: 'UPCOMING', label: '关注期待缴' },
  { value: 'RECONCILIATION_CONFLICT', label: '对账冲突' },
  { value: 'UNKNOWN', label: '未知 / 查询失败' },
  { value: 'NORMAL', label: '无应缴 / 正常' },
]

const mappingOptions = computed(() => [
  { value: -1, label: '（不映射）' },
  ...(sheetPreview.value?.headers.map((h, idx) => ({
    value: idx,
    label: h || `第 ${idx + 1} 列`,
  })) ?? []),
])

function mappingValue(key: AnnuityExcelColumnKey): number {
  return columnMapping.value[key] ?? -1
}

function setMappingValue(key: AnnuityExcelColumnKey, value: number): void {
  const next = { ...columnMapping.value }
  if (value < 0) delete next[key]
  else next[key] = value
  columnMapping.value = next
}

// 任务与运行控制
const currentTask = ref<AnnuityVerificationTask | null>(null)
const historyTasks = ref<AnnuityVerificationTask[]>([])
const running = ref(false)
const pauseRequested = ref(false)
const cancelRequested = ref(false)
const etaMs = ref<number | null>(null)
const statusNotice = ref('')
const statusTone = ref<'info' | 'ok' | 'warn' | 'error'>('info')

// 结果视图
type ResultView = 'overview' | 'fees' | 'matrix' | 'anomalies'
const resultView = ref<ResultView>('overview')
const searchText = ref('')
const riskFilter = ref('ALL')
const selectedCase = shallowRef<AnnuityCaseResult | null>(null)
const reviewNote = ref('')

const ownerScope = computed(() =>
  buildAnnuityOwnerScope(connection.value.easyOrigin, connection.value.operatorId),
)

const allResults = computed<AnnuityCaseResult[]>(() =>
  currentTask.value ? Object.values(currentTask.value.resultsByAppNo) : [],
)

const filteredResults = computed<AnnuityCaseResult[]>(() => {
  const q = searchText.value.trim().toLowerCase()
  return allResults.value.filter(r => {
    if (riskFilter.value !== 'ALL' && r.riskStatus !== riskFilter.value) return false
    if (!q) return true
    return (
      r.applicationNumber.toLowerCase().includes(q) ||
      (r.identity.caseVolume ?? '').toLowerCase().includes(q) ||
      (r.identity.clientName ?? '').toLowerCase().includes(q) ||
      (r.identity.patentTitle ?? '').toLowerCase().includes(q)
    )
  })
})

const invalidIdentities = computed<PatentIdentity[]>(() =>
  (batchSummary.value?.items ?? []).filter(i => i.validationStatus !== 'VALID'),
)

const feeDetailRows = computed(() =>
  filteredResults.value.flatMap(r => [...r.cnipaFees, ...r.easyFees]),
)

interface AnomalyRow {
  result: AnnuityCaseResult
  finding: AnnuityRiskFinding
  diff: ReconciliationDiffItem | null
}

const anomalyRows = computed<AnomalyRow[]>(() =>
  filteredResults.value.flatMap((r): AnomalyRow[] =>
    r.reconciliationDiffs.length > 0
      ? r.reconciliationDiffs.map(d => ({ result: r, finding: d.finding, diff: d }))
      : r.findings.map(f => ({ result: r, finding: f, diff: null })),
  ),
)

const taskSummary = computed(() => (currentTask.value ? deriveTaskSummary(currentTask.value) : null))

const kpiStats = computed(() => {
  const s = taskSummary.value
  if (!s) {
    return {
      total: 0,
      failCount: 0,
      unpaidCount: 0,
      payableSum: null as string | null,
      noPayableCount: 0,
      riskTotal: 0,
      p0Count: 0,
      p1Count: 0,
      verifiedCompleteCount: 0,
      needsReviewCount: 0,
      pendingCount: 0,
    }
  }
  return {
    total: s.totalCases,
    failCount: s.failedCount + s.unknownCount + s.blockedCount,
    unpaidCount: s.unpaidCount,
    payableSum: s.payableSum,
    noPayableCount: s.noPayableCount,
    riskTotal: s.riskTotal,
    p0Count: s.p0Count,
    p1Count: s.p1Count,
    verifiedCompleteCount: s.verifiedCompleteCount,
    needsReviewCount: s.needsReviewCount,
    pendingCount: s.pendingCount,
  }
})

const progressPercent = computed(() => {
  const task = currentTask.value
  if (!task) return 0
  const total = task.completedAppNos.length + task.pendingAppNos.length
  return total === 0 ? 0 : Math.round((task.completedAppNos.length / total) * 100)
})

const topProgressState = computed<TopProgress>(() => {
  const done = currentTask.value?.completedAppNos.length ?? 0
  const total = done + (currentTask.value?.pendingAppNos.length ?? 0)
  const eta = etaMs.value !== null ? `${Math.max(1, Math.round(etaMs.value / 1000))} 秒` : ''
  const summary = total > 0 ? `已完成 ${done} / ${total} 件` : '正在准备只读查询…'
  return {
    visible: running.value,
    done,
    total,
    percent: progressPercent.value,
    eta,
    status: running.value ? 'run' : 'done',
    summary,
    detail: currentTask.value ? `请求 ${currentTask.value.telemetry.requestCount} 次` : '',
    label: '专利年费智能核查',
    mode: 'state',
    stage: executionLabel(currentTask.value?.status ?? 'RUNNING'),
  }
})

useTopProgress(topProgressState, computed(() => props.isActive))

const yearColumns = Array.from({ length: 20 }, (_, i) => i + 1)

function executionLabel(status: string): string {
  const map: Record<string, string> = {
    QUEUED: '排队中',
    RUNNING: '查询中',
    SUCCEEDED: '已查询',
    FAILED: '失败',
    PARTIAL: '部分完成',
    PAUSED: '已暂停',
    CANCELLED: '已取消',
    AUTH_REQUIRED: '待重新登录',
    UNKNOWN: '未知',
  }
  return map[status] ?? status
}

function feeStatusLabel(status: string): string {
  const map: Record<string, string> = {
    PAID: '已缴（费足）',
    UNPAID: '待缴',
    PARTIALLY_PAID: '部分已缴',
    NOT_APPLICABLE: '不适用',
    NO_PAYABLE_RECORD: '无应缴记录',
    UNKNOWN: '未知',
  }
  return map[status] ?? status
}

function riskStatusLabel(status: string): string {
  const map: Record<string, string> = {
    NORMAL: '无应缴/正常',
    UPCOMING: '关注期待缴',
    URGENT: '紧急临期',
    OVERDUE: '逾期/滞纳',
    LEGAL_STATUS_RISK: '法律状态风险',
    RECONCILIATION_CONFLICT: '对账冲突',
    MANUAL_REVIEW_REQUIRED: '待人工核查',
    UNKNOWN: '未知/失败',
  }
  return map[status] ?? status
}

function riskTagClass(status: string): string {
  if (status === 'OVERDUE' || status === 'URGENT' || status === 'LEGAL_STATUS_RISK') return 'pink'
  if (status === 'UPCOMING' || status === 'RECONCILIATION_CONFLICT' || status === 'UNKNOWN') return 'orange'
  if (status === 'NORMAL') return 'green'
  return 'gray'
}

function severityTagClass(severity: string): string {
  if (severity === 'P0') return 'pink'
  if (severity === 'P1') return 'orange'
  if (severity === 'P2') return 'blue'
  return 'gray'
}

async function refreshSession(force = false): Promise<void> {
  if (checkingSession.value) return
  if (!force && Date.now() - lastSessionCheckAt < 3000) return
  checkingSession.value = true
  lastSessionCheckAt = Date.now()
  try {
    const res = await client.checkSession({ force })
    interactiveSession.value = res.interactive
    cpquerySession.value = res.cpquery
  } finally {
    checkingSession.value = false
  }
}

function onWindowFocusOrVisible(): void {
  if (document.visibilityState === 'visible' && props.isActive) {
    void refreshSession(false)
  }
}

watch(() => props.isActive, active => {
  if (active) void refreshSession(false)
})

async function openCnipa(target: 'interactive' | 'cpquery', options?: { reload?: boolean }): Promise<void> {
  await client.openPortal(target, options)
}

function parseManualInput(): void {
  importError.value = ''
  showInvalidDetails.value = false
  if (queryType.value === 'fee_reduction') {
    const summary = buildFeeReductionBatchFromManualInput(fjManualText.value)
    fjBatchSummary.value = summary
    if (summary.validUniqueCount === 0) {
      importError.value = '未识别到有效费减备案查询行（每行需同时包含“备案人名称”和“备案证件号码”，支持 Tab / 逗号 / 空格分隔）。'
    }
    return
  }
  const summary = buildBatchFromManualInput(manualText.value)
  batchSummary.value = summary
  if (summary.validUniqueCount === 0) {
    importError.value = '未识别到有效申请号，请检查格式（支持 13 位/9 位、带点及 ZL/CN 前缀）。'
  }
}

function fillSamplePlaceholder(): void {
  if (queryType.value === 'fee_reduction') {
    fjManualText.value = '北京璟石知识产权管理有限公司\t911101053182906931'
    parseManualInput()
    return
  }
  manualText.value = '2099100000003\n2099100000018'
  parseManualInput()
}

function clearManualInput(): void {
  if (queryType.value === 'fee_reduction') {
    fjManualText.value = ''
    fjBatchSummary.value = null
    importError.value = ''
    return
  }
  manualText.value = ''
  batchSummary.value = null
  importError.value = ''
}

function triggerFilePick(): void {
  fileInputRef.value?.click()
}

function applyPreview(preview: AnnuitySheetPreview): void {
  sheetPreview.value = preview
  columnMapping.value = { ...preview.suggestedMapping }
  fjColumnMapping.value = { ...preview.suggestedFeeReductionMapping }
  if (preview.detectedFormat === 'fee_reduction') {
    queryType.value = 'fee_reduction'
  } else if (preview.detectedFormat === 'annuity') {
    queryType.value = 'annuity'
  }
  batchSummary.value = null
  fjBatchSummary.value = null
}

async function onChangePreviewSheet(sheetName: string): Promise<void> {
  if (!uploadedFileBuffer.value) return
  try {
    const preview = await previewSpreadsheetBuffer(uploadedFileBuffer.value, sheetName)
    applyPreview(preview)
  } catch (err) {
    importError.value = err instanceof Error ? err.message : '切换工作表失败。'
  }
}

async function processUploadedFile(file: File): Promise<void> {
  importError.value = ''
  uploadedFileName.value = file.name
  try {
    if (/\.csv$/i.test(file.name)) {
      const text = await file.text()
      uploadedFileBuffer.value = null
      uploadedFileText.value = text
      applyPreview(previewCsvText(text))
    } else {
      const buffer = await file.arrayBuffer()
      uploadedFileText.value = null
      uploadedFileBuffer.value = buffer
      applyPreview(await previewSpreadsheetBuffer(buffer))
    }
  } catch (err) {
    importError.value = err instanceof Error ? err.message : '读取表格失败，请确认文件未损坏。'
  }
}

async function onFileSelected(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (file) await processUploadedFile(file)
  input.value = ''
}

async function onFileDrop(event: DragEvent): Promise<void> {
  isDragOver.value = false
  const file = event.dataTransfer?.files?.[0]
  if (file) await processUploadedFile(file)
}

function confirmSheetMapping(): void {
  importError.value = ''
  showInvalidDetails.value = false
  if (!sheetPreview.value) return
  const src = sheetPreview.value.selectedSheet === 'CSV' ? 'csv' : 'excel'
  if (queryType.value === 'fee_reduction') {
    if (fjColumnMapping.value.filerName === undefined || fjColumnMapping.value.idNumber === undefined) {
      importError.value = '请先映射“备案人名称”和“备案证件号码”两列（必选）。'
      return
    }
    fjBatchSummary.value = buildFeeReductionBatchFromMappedSheet(sheetPreview.value, fjColumnMapping.value, src)
    return
  }
  if (columnMapping.value.applicationNumber === undefined) {
    importError.value = '请先映射“申请号”列（必选）。'
    return
  }
  batchSummary.value = buildBatchFromMappedSheet(sheetPreview.value, columnMapping.value, src)
}

const fjDisplayRows = computed(() => {
  const rows: Array<{
    seq: number
    filerName: string
    idNumber: string
    filingDate: string
    filingYear: string
    validUntil: string
    filingStatus: string
    businessType: string
    filerType: string
    isError: boolean
    isFilteredEmpty: boolean
  }> = []
  let seq = 1
  const filteredItems = filterFeeReductionResultsByYearRange(fjResults.value, fjYearRange.value)
  for (const item of filteredItems) {
    if (item.records.length === 0) {
      const isFilteredEmpty = item.executionStatus === 'SUCCEEDED' && item.rawRecordCount > 0
      rows.push({
        seq: seq++,
        filerName: item.filerName,
        idNumber: item.idNumber,
        filingDate: '—',
        filingYear: '—',
        validUntil: '—',
        filingStatus: isFilteredEmpty
          ? `所选年度无记录（历史 ${item.rawRecordCount} 条）`
          : item.outcome === 'no_record'
            ? '未查到备案记录'
            : (item.errorMessage || item.executionStatus),
        businessType: '—',
        filerType: '—',
        isError: item.executionStatus !== 'SUCCEEDED',
        isFilteredEmpty,
      })
      continue
    }
    for (const rec of item.records) {
      rows.push({
        seq: seq++,
        filerName: rec.filerName,
        idNumber: rec.idNumber,
        filingDate: rec.filingDate || '—',
        filingYear: rec.filingYear || '—',
        validUntil: rec.validUntil || '—',
        filingStatus: rec.filingStatus || '—',
        businessType: rec.businessType || '—',
        filerType: rec.filerType || '—',
        isError: false,
        isFilteredEmpty: false,
      })
    }
  }
  return rows
})

function loadLatestFeeReductionTask(): void {
  const saved = listFeeReductionTasks(ownerScope.value)
  if (saved.length > 0 && !fjRunning.value) {
    fjTask.value = saved[0]
    fjResults.value = Object.values(saved[0].resultsByKey)
    fjCompletedCount.value = saved[0].completedKeys.length
  } else if (saved.length === 0 && fjTask.value && fjTask.value.ownerScope !== ownerScope.value) {
    fjTask.value = null
    fjResults.value = []
    fjCompletedCount.value = 0
  }
}

function clearLocalFeeReductionRecords(): void {
  clearFeeReductionTasks(ownerScope.value)
  fjTask.value = null
  fjResults.value = []
  fjCompletedCount.value = 0
  fjNoticeTone.value = 'info'
  fjNotice.value = '已清除当前账号下的本地费减备案缓存记录。'
}

function requestAnnuityPause(): void {
  pauseRequested.value = true
  statusTone.value = 'info'
  statusNotice.value = '正在请求暂停（等待当前在途请求安全收口后保存检查点）…'
}

function requestFjPause(): void {
  fjPauseRequested.value = true
  fjNoticeTone.value = 'info'
  fjNotice.value = '正在请求暂停（等待当前在途请求安全收口后保存检查点）…'
}

async function startFeeReductionQuery(modeAction: 'new' | 'resume' | 'retry_failed' = 'new'): Promise<void> {
  if (fjRunning.value) return
  importError.value = ''
  fjNotice.value = ''

  let task: FeeReductionTask | null = null
  if (modeAction === 'resume' && fjTask.value) {
    if (fjTask.value.ownerScope !== ownerScope.value) {
      importError.value = '账号已切换，已阻止续跑上一账号的费减备案任务。'
      return
    }
    task = fjTask.value
  } else if (modeAction === 'retry_failed' && fjTask.value) {
    if (fjTask.value.ownerScope !== ownerScope.value) {
      importError.value = '账号已切换，已阻止重试上一账号的费减备案任务。'
      return
    }
    task = requeueFailedFeeReductionItems(fjTask.value)
  } else {
    const targets = fjBatchSummary.value?.uniqueValidItems ?? []
    if (targets.length === 0) {
      importError.value = '请先输入或导入至少 1 行有效的“备案人名称 + 备案证件号码”。'
      return
    }
    task = createFeeReductionTask(ownerScope.value, targets)
  }

  if (task.pendingKeys.length === 0) {
    fjNoticeTone.value = 'info'
    fjNotice.value = '当前没有待查询或待重试的备案人项目。'
    return
  }

  fjTask.value = task
  fjResults.value = Object.values(task.resultsByKey)
  fjCompletedCount.value = task.completedKeys.length
  fjRunning.value = true
  fjPauseRequested.value = false
  fjCancelRequested.value = false

  try {
    const updated = await runFeeReductionTask(task, client, {
      currentOwnerScope: ownerScope.value,
      pageSize: 50,
      maxPages: 20,
      shouldPause: () => fjPauseRequested.value,
      shouldCancel: () => fjCancelRequested.value,
      onProgress: (t, completed) => {
        fjTask.value = { ...t }
        fjResults.value = Object.values(t.resultsByKey)
        fjCompletedCount.value = completed
      },
      onRateLimitWait: info => {
        fjNoticeTone.value = 'warn'
        fjNotice.value = `CNIPA 触发频控，令牌桶退避等待 ${Math.max(1, Math.round(info.waitMs / 1000))} 秒后自动继续（第 ${info.attempt}/${info.maxAttempts} 次）…`
      },
      onPausedForCooldown: (nextEligibleAt, waitMs) => {
        fjNoticeTone.value = 'warn'
        fjNotice.value = `服务器要求冷却约 ${Math.max(1, Math.round(waitMs / 1000))} 秒，已安全暂停。下一次可请求时间：${formatLocalDateTime(nextEligibleAt)}`
      },
      onCheckpoint: t => {
        const saved = saveFeeReductionTask(t)
        if (!saved.ok) {
          storageWarning.value = saved.message
          t.storageWarning = saved.message
        }
      },
    })
    fjTask.value = { ...updated }
    fjResults.value = Object.values(updated.resultsByKey)
    fjCompletedCount.value = updated.completedKeys.length

    if (updated.status === 'AUTH_REQUIRED') {
      fjNoticeTone.value = 'warn'
      fjNotice.value = '专利业务办理系统登录已失效，已安全暂停，请重新登录后点击「继续查询」。'
      void refreshSession(true)
    } else if (updated.status === 'CANCELLED') {
      fjNoticeTone.value = 'info'
      fjNotice.value = '已取消当前费减备案查询，已核验结果已保留（状态非整批成功）。'
    } else if (updated.status === 'PAUSED') {
      fjNoticeTone.value = 'warn'
      fjNotice.value = updated.nextEligibleAt
        ? `已暂停，下一次可请求时间：${formatLocalDateTime(updated.nextEligibleAt)}`
        : '已暂停当前费减备案查询，已完成项将在续跑时自动跳过。'
    } else if (updated.status === 'PARTIAL') {
      const failCount = fjResults.value.filter(r => r.executionStatus !== 'SUCCEEDED').length
      fjNoticeTone.value = 'warn'
      fjNotice.value = `费减备案查询部分完成，其中 ${failCount} 项失败或分页不完整，请核查或点击「重试失败项」。`
    } else {
      fjNoticeTone.value = 'ok'
      fjNotice.value = `费减备案查询完成，共返回 ${fjRawRecordCount.value} 条备案记录（当前「${fjYearRangeLabel.value}」显示 ${fjDisplayRows.value.length} 行）。`
    }
  } catch (err) {
    fjNoticeTone.value = 'error'
    fjNotice.value = err instanceof Error ? err.message : '费减备案查询异常。'
  } finally {
    fjRunning.value = false
  }
}

function exportFeeReductionExcel(): void {
  if (fjResults.value.length === 0) return
  exportFeeReductionReportXlsx(fjResults.value, { yearRange: fjYearRange.value })
}

function loadHistory(): void {
  historyTasks.value = listAnnuityTasks(ownerScope.value)
  if (currentTask.value && !canAccessAnnuityTask(currentTask.value, ownerScope.value)) {
    currentTask.value = null
    selectedCase.value = null
  }
}

watch(ownerScope, () => {
  loadHistory()
  loadLatestFeeReductionTask()
})

function toggleEasySystem(sys: EasySystemMode): void {
  if (easySelectedSystems.value.includes(sys)) {
    easySelectedSystems.value = easySelectedSystems.value.filter(s => s !== sys)
  } else {
    easySelectedSystems.value = [...easySelectedSystems.value, sys]
  }
}

async function importFromEasyOnline(): Promise<void> {
  if (easyImporting.value) return
  importError.value = ''
  easyImportNote.value = ''
  if (easySelectedSystems.value.length === 0) {
    importError.value = '请至少勾选一个 EASY 系统（大客户或中小客户）。'
    return
  }
  const rawAppNo = easyKeywordAppNo.value.trim()
  const volume = easyKeywordVolume.value.trim()
  const fromDate = easyDueDateFrom.value.trim()
  const toDate = easyDueDateTo.value.trim()
  if (!rawAppNo && !volume && !fromDate && !toDate) {
    importError.value = '请至少填写一个筛选条件（申请号、我方文号或应付期限起止），避免全表慢查询超时。'
    return
  }
  if (fromDate && toDate && fromDate > toDate) {
    importError.value = '应付期限起不能晚于应付期限止。'
    return
  }

  const appTokens = rawAppNo
    ? rawAppNo.split(/[\r\n,，;；\s]+/).map(s => s.trim()).filter(Boolean)
    : []
  const normalizedAppNo = appTokens.join(';')
  const isFuzzyAppNo = appTokens.length === 1

  const controller = new AbortController()
  easyImportController = controller
  easyImporting.value = true
  try {
    const rowsBySystem: Array<{ system: EasySystemMode; rows: FeeSearchRow[] }> = []
    const errors: string[] = []
    let totalAvailable = 0
    let loadedRows = 0
    let aborted = false
    const pageSize = 100
    const maxPages = 5

    for (const sys of easySelectedSystems.value) {
      if (controller.signal.aborted) {
        aborted = true
        break
      }
      const collectedById = new Map<string, FeeSearchRow>()
      let sysTotal = 0
      for (let pageIndex = 1; pageIndex <= maxPages; pageIndex += 1) {
        const res = await searchFees(
          easyBridges[sys],
          {
            timeoutMs: 60_000,
            query: {
              pageIndex,
              pageSize,
              fee_class: 'O',
              ...(easyPayStatus.value ? { pay_status: easyPayStatus.value } : {}),
              ...(normalizedAppNo ? { app_no: normalizedAppNo, is_fuzzy_query_app_no: isFuzzyAppNo } : {}),
              ...(volume ? { case_volume: volume, is_fuzzy_query_case_volume: true } : {}),
              ...(fromDate ? { pay_due_date_from: fromDate } : {}),
              ...(toDate ? { pay_due_date_to: toDate } : {}),
            },
          },
          controller.signal,
        )
        if (controller.signal.aborted) {
          aborted = true
          break
        }
        if (res.type === MessageType.SearchFeeResult && res.payload.ok) {
          sysTotal = res.payload.data.total
          for (const row of res.payload.data.rows) {
            collectedById.set(row.feeId, row)
          }
          if (res.payload.data.rows.length < pageSize || pageIndex * pageSize >= sysTotal) break
        } else {
          const msg =
            res.type === MessageType.Error
              ? res.payload.message
              : res.type === MessageType.SearchFeeResult && !res.payload.ok
                ? res.payload.error.message
                : 'EASY 未返回有效费用列表'
          errors.push(`${sys === 'large' ? '大客户' : '中小客户'}：${msg}`)
          break
        }
      }
      const rows = [...collectedById.values()]
      loadedRows += rows.length
      totalAvailable += Math.max(sysTotal, rows.length)
      rowsBySystem.push({ system: sys, rows })
      if (aborted) break
    }

    if (aborted) {
      easyImportNote.value = '已取消从 EASY 读取案件。'
      return
    }
    const summary = buildIdentityBatchFromEasyFeeRows(rowsBySystem)
    batchSummary.value = summary
    const truncatedHint = totalAvailable > loadedRows ? '（数量较多，已截断前 500 条/系统，建议缩小期限范围）' : ''
    easyImportNote.value = `已从 EASY 读取 ${loadedRows} / 共 ${totalAvailable} 条官费记录，识别 ${summary.validUniqueCount} 件有效去重专利。${truncatedHint}`
    if (errors.length > 0) importError.value = errors.join('；')
  } catch (err) {
    importError.value = err instanceof Error ? err.message : '从 EASY 读取案件失败，请稍后重试。'
  } finally {
    if (easyImportController === controller) easyImportController = null
    easyImporting.value = false
  }
}

async function fetchEasyFeesForAppNos(appNos: readonly string[]): Promise<EasyAnnuityFeeSnapshot> {
  const systems = easySelectedSystems.value.length > 0 ? [...easySelectedSystems.value] : (['large', 'sme'] as EasySystemMode[])
  return fetchEasyAnnuitySnapshot({
    appNos,
    systems,
    ownerScope: ownerScope.value,
    maxFeeSearchPages: 10,
    maxIcSearchPages: 10,
    caseConcurrency: 3,
    shouldStop: () => cancelRequested.value || pauseRequested.value,
    adapters: {
      async searchFees(sys, { pageIndex, pageSize, appNos: variants }) {
        const res = await searchFees(easyBridges[sys], {
          query: {
            pageIndex,
            pageSize,
            fee_class: 'O',
            app_no: variants.join(';'),
            is_fuzzy_query_app_no: false,
          },
        })
        if (res.type === MessageType.SearchFeeResult && res.payload.ok) {
          return { ok: true, rows: res.payload.data.rows, total: res.payload.data.total }
        }
        return {
          ok: false,
          errorCode:
            res.type === MessageType.SearchFeeResult && !res.payload.ok ? res.payload.error.code : 'ERROR',
          errorMessage:
            res.type === MessageType.Error
              ? res.payload.message
              : res.type === MessageType.SearchFeeResult && !res.payload.ok
                ? res.payload.error.message
                : 'EASY 未返回有效费用列表',
        }
      },
      async searchPatents(sys, { pageIndex, pageSize, appNos: variants }) {
        const res = await searchPatents(easyBridges[sys], {
          query: {
            pageIndex,
            pageSize,
            is_fuzzy_query_app_no: false,
            fields: { app_no: variants.join(';') },
          },
          batch: true,
        })
        if (res.type === MessageType.SearchPatentResult && res.payload.ok) {
          return { ok: true, rows: res.payload.data.rows, total: res.payload.data.total }
        }
        return {
          ok: false,
          errorCode:
            res.type === MessageType.SearchPatentResult && !res.payload.ok ? res.payload.error.code : 'ERROR',
          errorMessage:
            res.type === MessageType.Error
              ? res.payload.message
              : res.type === MessageType.SearchPatentResult && !res.payload.ok
                ? res.payload.error.message
                : 'EASY 未返回有效案件列表',
        }
      },
      async readEasyCaseAnnuity(sys, caseId) {
        const res = await readEasyCaseAnnuity(easyBridges[sys], { caseId })
        if (res.type === MessageType.ReadEasyCaseAnnuityResult && res.payload.ok) {
          return { ok: true, data: res.payload.data }
        }
        return {
          ok: false,
          errorCode:
            res.type === MessageType.ReadEasyCaseAnnuityResult && !res.payload.ok ? res.payload.error.code : 'ERROR',
          errorMessage:
            res.type === MessageType.Error
              ? res.payload.message
              : res.type === MessageType.ReadEasyCaseAnnuityResult && !res.payload.ok
                ? res.payload.error.message
                : '案件处理事项与官费详情查询失败',
        }
      },
    },
  })
}

function selectHistoryTask(task: AnnuityVerificationTask, subset: 'all' | 'failed' | 'anomaly' | 'unpaid' = 'all'): void {
  if (subset === 'all') {
    currentTask.value = task
    batchSummary.value = {
      totalRaw: task.identities.length,
      validUniqueCount: task.completedAppNos.length + task.pendingAppNos.length,
      duplicateCount: 0,
      invalidCount: 0,
      multiCaseAppNoCount: 0,
      items: task.identities,
      uniqueValidAppNumbers: [...task.completedAppNos, ...task.pendingAppNos],
      duplicateAppNumbers: [],
      ambiguousAppNumbers: [],
    }
    statusTone.value = 'info'
    statusNotice.value = `已载入历史任务 ${task.taskId}`
    return
  }
  const values = Object.values(task.resultsByAppNo)
  const picked = values.filter(r => {
    if (subset === 'failed') return r.executionStatus === 'FAILED' || r.executionStatus === 'UNKNOWN' || r.executionStatus === 'AUTH_REQUIRED'
    if (subset === 'anomaly') return r.findings.length > 0 || r.reconciliationDiffs.length > 0
    return r.feeStatus === 'UNPAID'
  })
  const pickedNos = picked.map(r => r.applicationNumber)
  batchSummary.value = {
    totalRaw: picked.length,
    validUniqueCount: pickedNos.length,
    duplicateCount: 0,
    invalidCount: 0,
    multiCaseAppNoCount: 0,
    items: picked.map(r => r.identity),
    uniqueValidAppNumbers: pickedNos,
    duplicateAppNumbers: [],
    ambiguousAppNumbers: [],
  }
  statusTone.value = 'info'
  statusNotice.value = `已从历史任务 ${task.taskId} 提取 ${pickedNos.length} 件（${subset}），点击「开始核查」即可复查。`
}

async function runPrimaryAction(): Promise<void> {
  if (queryType.value === 'annuity') {
    if (running.value) return
    if (sourceTab.value === 'manual' && manualText.value.trim()) {
      parseManualInput()
      if (!batchSummary.value || batchSummary.value.uniqueValidAppNumbers.length === 0) return
    } else if (
      sourceTab.value === 'file' &&
      sheetPreview.value &&
      (!batchSummary.value || batchSummary.value.uniqueValidAppNumbers.length === 0)
    ) {
      confirmSheetMapping()
      if (!batchSummary.value || batchSummary.value.uniqueValidAppNumbers.length === 0) return
    }
    await startVerification(false)
    return
  }

  if (fjRunning.value) return
  if (sourceTab.value === 'manual' && fjManualText.value.trim()) {
    parseManualInput()
    if (!fjBatchSummary.value || fjBatchSummary.value.uniqueValidItems.length === 0) return
  } else if (
    sourceTab.value === 'file' &&
    sheetPreview.value &&
    (!fjBatchSummary.value || fjBatchSummary.value.uniqueValidItems.length === 0)
  ) {
    confirmSheetMapping()
    if (!fjBatchSummary.value || fjBatchSummary.value.uniqueValidItems.length === 0) return
  }
  await startFeeReductionQuery('new')
}

async function startVerification(resume = false): Promise<void> {
  if (running.value) return
  importError.value = ''
  statusNotice.value = ''

  let task = resume ? currentTask.value : null
  if (!task) {
    if (!batchSummary.value || batchSummary.value.uniqueValidAppNumbers.length === 0) {
      importError.value = '请先在上方导入并预检至少 1 个有效申请号。'
      return
    }
    const now = new Date().toISOString()
    task = {
      taskId: `annuity_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      schemaVersion: 2,
      ownerScope: ownerScope.value,
      createdAt: now,
      updatedAt: now,
      inputSummary: `${batchSummary.value.uniqueValidAppNumbers.length} 件去重专利`,
      selectedEasySystems: [...easySelectedSystems.value],
      policy: {
        mode: mode.value,
        annualFeeOnly: annualFeeOnly.value,
        watchWindowDays: effectiveWatchWindowDays.value,
        batchSize: batchSize.value,
        saveEvidence: true,
      },
      status: 'QUEUED',
      identities: batchSummary.value.items,
      resultsByAppNo: {},
      completedAppNos: [],
      pendingAppNos: [...batchSummary.value.uniqueValidAppNumbers],
      nextEligibleAt: null,
      storageWarning: null,
      telemetry: {
        totalQueryMs: 0,
        requestCount: 0,
        retryCount: 0,
        authExpiredCount: 0,
        exportCount: 0,
      },
    }
    currentTask.value = task
  } else if (!canAccessAnnuityTask(task, ownerScope.value)) {
    importError.value = '账号范围已变更，已禁止续跑上一账号的历史任务。'
    return
  }

  running.value = true
  pauseRequested.value = false
  cancelRequested.value = false
  const prevCompletedSnapshot = new Set(task.completedAppNos)
  const prevStatusesSnapshot = new Map(
    Object.entries(task.resultsByAppNo).map(([appNo, r]) => [appNo, r.executionStatus]),
  )
  let latestTelemetrySummary: ReturnType<typeof mapAnnuityRunResults> | null = null
  try {
    const updated = await executeWorkflowAction({
      workflowId: 'patent-annuity-verification',
      categoryId: 'quality-inspection',
      trigger: resume ? 'resume' : 'manual',
      completionMode: 'classified-result',
      action: async handle => {
        const easySnapshot = task.policy.mode === 'dual_easy'
          ? await fetchEasyFeesForAppNos(task.pendingAppNos)
          : null
        if (easySnapshot?.errors.length) {
          statusTone.value = 'warn'
          statusNotice.value = `EASY 部分数据读取不完整（将标记 R010）：${easySnapshot.errors.join('；')}`
        }
        const res = await runAnnuityVerificationTask(task, client, {
          shouldPause: () => pauseRequested.value,
          shouldCancel: () => cancelRequested.value,
          easyFeesByAppNo: easySnapshot?.easyFeesByAppNo,
          easyNearestByAppNo: easySnapshot?.easyNearestByAppNo,
          easyMatchesByAppNo: easySnapshot?.easyMatchesByAppNo,
          easyCoveragesByAppNo: easySnapshot?.sourceCoveragesByAppNo,
          selectedEasySystems: task.selectedEasySystems ?? easySelectedSystems.value,
          interactiveScheduler: getSharedCnipaScheduler('cnipa:interactive'),
          easyQueryComplete: easySnapshot?.easyQueryComplete,
          onProgress: (t, eta) => {
            currentTask.value = { ...t }
            etaMs.value = eta
            if (statusTone.value === 'warn' && statusNotice.value.includes('令牌桶智能退避')) {
              statusNotice.value = ''
            }
          },
          onRateLimitWait: info => {
            statusTone.value = 'warn'
            const waitSec = Math.max(1, Math.round(info.waitMs / 1000))
            const paceSec = (info.currentIntervalMs / 1000).toFixed(1)
            statusNotice.value = `CNIPA 触发频控，令牌桶智能退避中：等待 ${waitSec} 秒后自动续查 ${info.appNo}（第 ${info.attempt}/${info.maxAttempts} 次，当前节奏 ${paceSec} 秒/次，已完成 ${task.completedAppNos.length} 件）`
          },
          onPausedForCooldown: (nextEligibleAt, waitMs) => {
            statusTone.value = 'warn'
            statusNotice.value = `服务器要求冷却约 ${Math.max(1, Math.round(waitMs / 1000))} 秒，已安全暂停。下一次可请求时间：${formatLocalDateTime(nextEligibleAt)}`
          },
          onCheckpoint: t => {
            const saved = saveAnnuityTask(t)
            if (!saved.ok) {
              storageWarning.value = saved.message
              t.storageWarning = saved.message
            }
            loadHistory()
          },
        })
        const mapped = mapAnnuityRunResults(res, {
          previousCompletedAppNos: prevCompletedSnapshot,
          previousResultStatuses: prevStatusesSnapshot,
        })
        latestTelemetrySummary = mapped
        for (const item of mapped.items) {
          handle.recordResult({
            metricId: item.metricId,
            unit: item.unit,
            status: item.status,
            count: item.count,
            operationId: item.operationId,
            businessItemId: item.businessItemId,
            ...(item.reasonCode ? { reasonCode: item.reasonCode } : {}),
          })
        }
        return res
      },
      classifyResult: result => {
        const diag = latestTelemetrySummary?.diagnostics
        return {
          status: latestTelemetrySummary?.terminalStatus ?? (
            result.status === 'CANCELLED'
              ? 'cancelled'
              : result.status === 'AUTH_REQUIRED'
                ? 'blocked'
                : result.status === 'PAUSED'
                  ? 'interrupted'
                  : result.status === 'PARTIAL'
                    ? 'partial_success'
                    : result.status === 'SUCCEEDED'
                      ? 'success'
                      : 'failed'
          ),
          metrics: latestTelemetrySummary?.metrics ?? {
            completed: result.completedAppNos.length,
            pending: result.pendingAppNos.length,
            requests: result.telemetry.requestCount,
          },
          ...(diag?.primaryErrorCode || diag?.primaryErrorCategory
            ? {
                attributes: {
                  ...(diag.primaryErrorCode ? { errorCode: diag.primaryErrorCode } : {}),
                  ...(diag.primaryErrorCategory ? { errorCategory: diag.primaryErrorCategory } : {}),
                  ...(diag.stepId ? { stepId: diag.stepId } : {}),
                  recoverable: diag.recoverable,
                  ...(diag.evidenceGap ? { evidenceGap: diag.evidenceGap } : {}),
                },
              }
            : {}),
        }
      },
    })
    currentTask.value = { ...updated }
    if (updated.status === 'AUTH_REQUIRED') {
      statusTone.value = 'warn'
      statusNotice.value = 'CNIPA 登录已失效或受限，任务已安全暂停。请重新登录后点击“继续核查”。'
      void refreshSession(true)
    } else if (updated.status === 'PAUSED') {
      const hasRateLimit = Object.values(updated.resultsByAppNo).some(r => r.errorCode === 'rate_limited')
      statusTone.value = 'warn'
      statusNotice.value = hasRateLimit
        ? `CNIPA 审查信息查询触发访问频控，已自动暂停并保留已完成 ${updated.completedAppNos.length} 件。请稍等数秒后点击“继续核查”或“重试失败项”。`
        : `已暂停当前核查，已完成 ${updated.completedAppNos.length} 件并已本地保存。`
    } else if (updated.status === 'SUCCEEDED') {
      statusTone.value = 'ok'
      statusNotice.value = '核查完成！提示：无应缴费记录不代表历史费用已全部缴纳。'
    } else if (updated.status === 'PARTIAL') {
      statusTone.value = 'warn'
      statusNotice.value = '部分案件查询失败或返回未知状态，请前往“异常对照”复核。'
    } else if (updated.status === 'CANCELLED') {
      statusTone.value = 'info'
      statusNotice.value = '已取消当前核查，已完成的结果均已本地保留。'
    }
  } catch (err) {
    statusTone.value = 'error'
    statusNotice.value = err instanceof Error ? err.message : '年费核查执行异常，请稍后重试。'
  } finally {
    running.value = false
    etaMs.value = null
  }
}

function nearestFeeSummary(result: AnnuityCaseResult): string {
  const first = pickNearestAnnualFee(result)
  if (!first) {
    return result.feeStatus === 'PAID' ? '已缴清（费足）' : '—'
  }
  const yearLabel = first.patentYear ? `第${first.patentYear}年` : (first.feeTypeRaw || first.feeType || '')
  const amt = first.payableAmount ?? first.paidAmount
  const base = `${yearLabel} ${amt ? `¥${amt}` : ''}`.trim()
  const surcharge = resolveSurchargeSummary(
    result.surchargeSchedule,
    selectNearestPayableAnnualFee(result.cnipaFees).surcharges,
    formatLocalIsoDate(new Date()),
  )
  if (surcharge.hasSurcharge) {
    if (surcharge.status === 'ACTIVE' && surcharge.currentSurchargeAmount) {
      return `${base}（含滞纳金 ¥${surcharge.currentSurchargeAmount}）`
    }
    return `${base}（有滞纳金档位）`
  }
  return base
}

function easyFeeAmountSummary(result: AnnuityCaseResult): string {
  const nearest = pickNearestEasyAnnualFee(result)
  if (!nearest) return '—'
  const yearLabel = nearest.patentYear ? `第${nearest.patentYear}年` : (nearest.yearLabel ?? '')
  const amt = nearest.amount ? `¥${nearest.amount}` : '金额未知'
  return `${yearLabel} ${amt}`.trim()
}

function easyDiffSummaryLabel(result: AnnuityCaseResult): string {
  if (currentTask.value?.policy.mode !== 'dual_easy') return '—'
  return evaluateEasyVsCnipaCheck(result)
}

function easyDiffTagClass(result: AnnuityCaseResult): string {
  const label = evaluateEasyVsCnipaCheck(result)
  if (label === '【正常】') return 'green'
  if (label.includes('不一致')) return 'pink'
  return 'gray'
}

async function retryFailedItems(): Promise<void> {
  if (!currentTask.value || running.value) return
  const failedNos = Object.values(currentTask.value.resultsByAppNo)
    .filter(r => r.executionStatus === 'FAILED' || r.executionStatus === 'UNKNOWN' || r.executionStatus === 'AUTH_REQUIRED')
    .map(r => r.applicationNumber)
  if (failedNos.length === 0) return
  const failedSet = new Set(failedNos)
  currentTask.value.completedAppNos = currentTask.value.completedAppNos.filter(no => !failedSet.has(no))
  currentTask.value.pendingAppNos = [...new Set([...currentTask.value.pendingAppNos, ...failedNos])]
  await startVerification(true)
}

function saveReview(status: 'CONFIRMED_ANOMALY' | 'ACCEPTED_DIFF' | 'MANUAL_FOLLOWUP'): void {
  if (!selectedCase.value || !currentTask.value) return
  const updated: AnnuityCaseResult = {
    ...selectedCase.value,
    manualReview: { status, note: reviewNote.value.trim(), reviewedAt: new Date().toISOString() },
  }
  currentTask.value.resultsByAppNo[updated.applicationNumber] = updated
  selectedCase.value = updated
  const saved = saveAnnuityTask(currentTask.value)
  if (!saved.ok) storageWarning.value = saved.message
  statusTone.value = saved.ok ? 'ok' : 'warn'
  statusNotice.value = saved.ok
    ? `已保存本地人工复核记录（不写回 EASY）：${updated.applicationNumber}`
    : saved.message
}

function resultsForExport(): AnnuityCaseResult[] {
  if (exportScope.value === 'all') return allResults.value
  if (exportScope.value === 'anomalies') {
    return allResults.value.filter(r => r.findings.length > 0 || r.reconciliationDiffs.length > 0 || r.executionStatus !== 'SUCCEEDED')
  }
  return filteredResults.value
}

function exportScopeLabel(): string {
  if (exportScope.value === 'all') return '全部结果'
  if (exportScope.value === 'anomalies') return '仅异常'
  return '当前筛选'
}

function exportReport(): void {
  if (!currentTask.value) return
  currentTask.value.telemetry.exportCount += 1
  saveAnnuityTask(currentTask.value)
  exportAnnuityReportXlsx(currentTask.value, resultsForExport(), {
    asOfDate: formatLocalIsoDate(new Date()),
    scopeLabel: exportScopeLabel(),
  })
}

async function exportEvidenceZip(): Promise<void> {
  if (!currentTask.value || exportingZip.value) return
  exportingZip.value = true
  try {
    currentTask.value.telemetry.exportCount += 1
    saveAnnuityTask(currentTask.value)
    await exportAnnuityEvidenceZip(currentTask.value, resultsForExport(), {
      asOfDate: formatLocalIsoDate(new Date()),
      scopeLabel: exportScopeLabel(),
    })
  } finally {
    exportingZip.value = false
  }
}

function matrixCellText(result: AnnuityCaseResult, year: number): string {
  const hit = result.cnipaFees.find(f => f.patentYear === year)
  if (!hit) return '—'
  if (hit.feeCategory === 'SURCHARGE') return '滞'
  if (hit.paymentStatus === 'UNPAID') return '待'
  if (hit.paymentStatus === 'PAID') return '缴'
  return '?'
}

function matrixCellTitle(result: AnnuityCaseResult, year: number): string {
  const hit = result.cnipaFees.find(f => f.patentYear === year)
  if (!hit) return `第 ${year} 年：未返回官方记录（不代表已缴）`
  const paidInfo = hit.paymentStatus === 'PAID'
    ? ` · 实缴 ${hit.paidAmount ?? hit.payableAmount ?? '未知'}${hit.actualPaymentDate ? `（${hit.actualPaymentDate}）` : ''}`
    : ''
  return `第 ${year} 年 · ${hit.feeTypeRaw || hit.feeType || '费用'} · ${feeStatusLabel(hit.paymentStatus)} · 金额 ${hit.payableAmount ?? '未知'} · 截止 ${hit.normalDueDate ?? '未知'}${paidInfo}`
}

function matrixCellClass(result: AnnuityCaseResult, year: number): string {
  const hit = result.cnipaFees.find(f => f.patentYear === year)
  if (!hit) return 'm-unknown'
  if (hit.feeCategory === 'SURCHARGE') return 'm-overdue'
  if (hit.paymentStatus === 'UNPAID') return 'm-unpaid'
  if (hit.paymentStatus === 'PAID') return 'm-paid'
  return 'm-unknown'
}

onMounted(() => {
  loadHistory()
  loadLatestFeeReductionTask()
  void refreshSession(false)
  window.addEventListener('focus', onWindowFocusOrVisible)
  document.addEventListener('visibilitychange', onWindowFocusOrVisible)
})

onUnmounted(() => {
  pauseRequested.value = true
  fjPauseRequested.value = true
  easyImportController?.abort()
  window.removeEventListener('focus', onWindowFocusOrVisible)
  document.removeEventListener('visibilitychange', onWindowFocusOrVisible)
})
</script>

<template>
  <div class="annuity-desk">
    <!-- 1. 平台会话连接 -->
    <section class="card">
      <div class="card-head">
        <div>
          <h2>1. 平台会话连接</h2>
          <p class="annuity-sub">纯只读核查，不触发下单或缴费写入；两个 CNIPA 页面共享同一账号，与 EASY 会话相互独立。</p>
        </div>
        <div class="annuity-head-tools">
          <span
            v-if="interactiveSession || cpquerySession"
            class="tag"
            :class="cnipaSummaryTagClass()"
            :title="cnipaAccountSummary.detail"
          >
            {{ cnipaAccountSummary.headline }}
          </span>
          <span class="home-live-tag" :class="{ busy: checkingSession }">
            <i />
            {{ checkingSession ? '正在探测会话…' : '只读安全模式' }}
          </span>
          <button type="button" class="home-tool-btn" :disabled="checkingSession" @click="refreshSession(true)">
            刷新连接
          </button>
        </div>
      </div>

      <div class="annuity-conn-grid">
        <article class="annuity-conn-card" :class="cnipaCardClass(interactiveSession)">
          <div class="annuity-conn-top">
            <div>
              <strong>CNIPA 专利业务办理系统</strong>
              <small>缴费服务 & 费减备案 · interactive.cponline.cnipa.gov.cn</small>
            </div>
            <span class="tag" :class="cnipaTagClass(interactiveSession, 'interactive')">
              {{ cnipaTagLabel(interactiveSession, 'interactive') }}
            </span>
          </div>
          <div class="annuity-conn-foot">
            <span :title="cnipaFootTitle(interactiveSession)">{{ cnipaFootText(interactiveSession, 'interactive') }}</span>
            <button
              v-if="cnipaActionLabel(interactiveSession, 'interactive')"
              type="button"
              class="home-tool-btn"
              @click="handleCnipaCardAction(interactiveSession, 'interactive')"
            >
              {{ cnipaActionLabel(interactiveSession, 'interactive') }}
            </button>
          </div>
        </article>

        <article class="annuity-conn-card" :class="cnipaCardClass(cpquerySession)">
          <div class="annuity-conn-top">
            <div>
              <strong>CNIPA 审查信息查询</strong>
              <small>表一权威主源 · cpquery.cponline.cnipa.gov.cn</small>
            </div>
            <span class="tag" :class="cnipaTagClass(cpquerySession, 'cpquery')">
              {{ cnipaTagLabel(cpquerySession, 'cpquery') }}
            </span>
          </div>
          <div class="annuity-conn-foot">
            <span :title="cnipaFootTitle(cpquerySession)">{{ cnipaFootText(cpquerySession, 'cpquery') }}</span>
            <button
              v-if="cnipaActionLabel(cpquerySession, 'cpquery')"
              type="button"
              class="home-tool-btn"
              @click="handleCnipaCardAction(cpquerySession, 'cpquery')"
            >
              {{ cnipaActionLabel(cpquerySession, 'cpquery') }}
            </button>
          </div>
        </article>

        <article class="annuity-conn-card" :class="{ ok: connection.sessionStatus === 'authenticated' }">
          <div class="annuity-conn-top">
            <div>
              <strong>EASY 内部系统</strong>
              <small>可选源 · 仅双源对账需要</small>
            </div>
            <span class="tag" :class="connection.sessionStatus === 'authenticated' ? 'green' : 'gray'">
              {{ connection.sessionStatus === 'authenticated' ? '已连接' : '未连接' }}
            </span>
          </div>
          <div class="annuity-conn-foot">
            <span>{{ connection.displayName ? `当前登录：${connection.displayName}` : '仅查 CNIPA 时无需登录 EASY' }}</span>
          </div>
        </article>
      </div>
    </section>

    <!-- 2. 案件导入与核查策略 -->
    <section class="card">
      <div class="card-head">
        <div>
          <h2>2. 案件导入与核查策略</h2>
          <p class="annuity-sub">
            {{ queryType === 'annuity'
              ? '表一（官网年费核查）：手动粘贴 1 个字段（申请号），支持 Excel/CSV 自动识别与双源金额校对。'
              : '表二（官网费减备案查询）：手动粘贴同一行 2 个字段（备案人名称 + 备案证件号码），支持 Excel/CSV 自动识别。' }}
          </p>
        </div>
        <span v-if="queryType === 'annuity' && batchSummary" class="tag purple">
          已预检 {{ batchSummary.validUniqueCount }} 件有效专利
        </span>
        <span v-else-if="queryType === 'fee_reduction' && fjBatchSummary" class="tag purple">
          已预检 {{ fjBatchSummary.validUniqueCount }} 条有效备案人
        </span>
      </div>

      <div class="tabs annuity-tabs">
        <button type="button" :class="{ on: queryType === 'annuity' }" @click="queryType = 'annuity'; importError = ''">
          表一：官网年费核查（申请号）
        </button>
        <button type="button" :class="{ on: queryType === 'fee_reduction' }" @click="queryType = 'fee_reduction'; importError = ''; if (sourceTab === 'easy' || sourceTab === 'history') sourceTab = 'manual'">
          表二：官网费减备案查询（名称 + 证件号）
        </button>
      </div>

      <div class="annuity-source-head">
        <div class="tabs annuity-tabs">
          <button type="button" :class="{ on: sourceTab === 'manual' }" @click="sourceTab = 'manual'">手动粘贴</button>
          <button type="button" :class="{ on: sourceTab === 'file' }" @click="sourceTab = 'file'">Excel / CSV 导入</button>
          <button v-if="queryType === 'annuity'" type="button" :class="{ on: sourceTab === 'easy' }" @click="sourceTab = 'easy'">EASY 在线导入</button>
          <button v-if="queryType === 'annuity'" type="button" :class="{ on: sourceTab === 'history' }" @click="sourceTab = 'history'; loadHistory()">历史任务</button>
        </div>
        <div class="annuity-head-tools">
          <template v-if="queryType === 'fee_reduction'">
            <div class="annuity-year-select">
              <ThemeSelect v-model="fjYearRange" :options="fjYearRangeOptions" aria-label="备案年度" />
            </div>
            <button
              v-if="fjTask && fjTask.pendingKeys.length > 0 && !fjRunning"
              type="button"
              class="ghost"
              @click="startFeeReductionQuery('resume')"
            >
              继续查询 ({{ fjTask.pendingKeys.length }})
            </button>
            <button
              v-if="fjResults.some(r => r.executionStatus !== 'SUCCEEDED') && !fjRunning"
              type="button"
              class="ghost"
              @click="startFeeReductionQuery('retry_failed')"
            >
              重试失败项
            </button>
            <button v-if="fjRunning" type="button" class="ghost" @click="requestFjPause">暂停</button>
            <button v-if="fjRunning" type="button" class="ghost" @click="fjCancelRequested = true">取消</button>
          </template>
          <button
            type="button"
            class="solid annuity-primary-start"
            :disabled="queryType === 'annuity' ? running : fjRunning"
            @click="runPrimaryAction"
          >
            {{ queryType === 'annuity'
              ? (running ? '核查执行中…' : '开始核查')
              : (fjRunning ? '查询执行中…' : '开始查询备案') }}
          </button>
        </div>
      </div>

      <div v-if="sourceTab === 'manual' && queryType === 'annuity'" class="annuity-source-box">
        <textarea
          v-model="manualText"
          class="annuity-textarea"
          rows="4"
          placeholder="每行粘贴一个申请号，支持带点、ZL/CN 前缀、全角字符、逗号或制表符分隔"
        />
        <div class="annuity-inline-actions">
          <button type="button" class="ghost" @click="parseManualInput">预检申请号</button>
          <button type="button" class="ghost" @click="fillSamplePlaceholder">填入合成测试号</button>
          <button v-if="manualText" type="button" class="ghost" @click="clearManualInput">清空</button>
        </div>
      </div>

      <div v-else-if="sourceTab === 'manual' && queryType === 'fee_reduction'" class="annuity-source-box">
        <textarea
          v-model="fjManualText"
          class="annuity-textarea"
          rows="4"
          placeholder="每行粘贴一条（备案人名称 + 备案证件号码），支持 Tab / 逗号 / 空格分隔，例如：&#10;北京璟石知识产权管理有限公司	911101053182906931"
        />
        <div class="annuity-inline-actions">
          <button type="button" class="ghost" @click="fillSamplePlaceholder">填入示例行</button>
          <button v-if="fjManualText" type="button" class="ghost" @click="clearManualInput">清空</button>
        </div>
      </div>

      <div v-else-if="sourceTab === 'file'" class="annuity-source-box">
        <input
          ref="fileInputRef"
          type="file"
          accept=".xlsx,.csv"
          class="sr-only"
          @change="onFileSelected"
        >
        <div
          class="annuity-dropzone"
          :class="{ over: isDragOver }"
          @click="triggerFilePick"
          @dragover.prevent="isDragOver = true"
          @dragleave="isDragOver = false"
          @drop.prevent="onFileDrop"
        >
          <strong>{{ uploadedFileName ? `已选择：${uploadedFileName}` : '点击选择或拖入 .xlsx / .csv 文件' }}</strong>
          <span>导入后先确认表头列映射，再执行去重与格式预检</span>
        </div>

        <div v-if="sheetPreview" class="annuity-map-panel">
          <div v-if="sheetPreview.availableSheets.length > 1" class="annuity-inline-actions">
            <span class="annuity-sub">工作表：</span>
            <button
              v-for="sName in sheetPreview.availableSheets"
              :key="sName"
              type="button"
              class="home-tool-btn"
              :class="{ solid: sheetPreview.selectedSheet === sName }"
              @click="onChangePreviewSheet(sName)"
            >
              {{ sName }}
            </button>
            <span class="tag blue">
              {{ queryType === 'fee_reduction' ? '已识别：表二（费减备案）' : '已识别：表一（年费核查）' }}
            </span>
          </div>
          <div v-if="queryType === 'fee_reduction'" class="annuity-map-grid">
            <label class="annuity-field">
              <span>备案人名称列（必选）</span>
              <ThemeSelect
                :model-value="fjMappingValue('filerName')"
                :options="mappingOptions"
                aria-label="备案人名称列"
                @update:model-value="v => setFjMappingValue('filerName', v)"
              />
            </label>
            <label class="annuity-field">
              <span>备案证件号码列（必选）</span>
              <ThemeSelect
                :model-value="fjMappingValue('idNumber')"
                :options="mappingOptions"
                aria-label="备案证件号码列"
                @update:model-value="v => setFjMappingValue('idNumber', v)"
              />
            </label>
            <button type="button" class="solid" @click="confirmSheetMapping">应用映射并预检</button>
          </div>
          <div v-else class="annuity-map-grid">
            <label class="annuity-field">
              <span>申请号列（必选）</span>
              <ThemeSelect
                :model-value="mappingValue('applicationNumber')"
                :options="mappingOptions"
                aria-label="申请号列"
                @update:model-value="v => setMappingValue('applicationNumber', v)"
              />
            </label>
            <label class="annuity-field">
              <span>我方文号列</span>
              <ThemeSelect
                :model-value="mappingValue('caseVolume')"
                :options="mappingOptions"
                aria-label="我方文号列"
                @update:model-value="v => setMappingValue('caseVolume', v)"
              />
            </label>
            <label class="annuity-field">
              <span>客户名称列</span>
              <ThemeSelect
                :model-value="mappingValue('clientName')"
                :options="mappingOptions"
                aria-label="客户名称列"
                @update:model-value="v => setMappingValue('clientName', v)"
              />
            </label>
            <label class="annuity-field">
              <span>内部官费列</span>
              <ThemeSelect
                :model-value="mappingValue('internalFeeAmount')"
                :options="mappingOptions"
                aria-label="内部官费列"
                @update:model-value="v => setMappingValue('internalFeeAmount', v)"
              />
            </label>
            <label class="annuity-field">
              <span>内部期限列</span>
              <ThemeSelect
                :model-value="mappingValue('internalDueDate')"
                :options="mappingOptions"
                aria-label="内部期限列"
                @update:model-value="v => setMappingValue('internalDueDate', v)"
              />
            </label>
            <button type="button" class="solid" @click="confirmSheetMapping">应用映射并预检</button>
          </div>
          <div v-if="sheetPreview.sampleRows.length" class="annuity-preview-wrap">
            <table class="grid">
              <thead>
                <tr>
                  <th v-for="(h, idx) in sheetPreview.headers" :key="idx">{{ h || `列 ${idx + 1}` }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(row, rIdx) in sheetPreview.sampleRows.slice(0, 3)" :key="rIdx">
                  <td v-for="(_, cIdx) in sheetPreview.headers" :key="cIdx">{{ row[cIdx] || '—' }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <div v-else-if="sourceTab === 'easy'" class="annuity-source-box">
        <div class="annuity-map-panel">
          <div class="annuity-inline-actions">
            <label class="home-picker-item annuity-check-chip">
              <input :checked="easySelectedSystems.includes('large')" type="checkbox" :disabled="easyImporting" @change="toggleEasySystem('large')">
              <span>大客户 EASY</span>
            </label>
            <label class="home-picker-item annuity-check-chip">
              <input :checked="easySelectedSystems.includes('sme')" type="checkbox" :disabled="easyImporting" @change="toggleEasySystem('sme')">
              <span>中小客户 EASY</span>
            </label>
            <button type="button" class="ghost" :disabled="easyImporting" @click="fillEasyNext90Days">
              填近 90 天期限
            </button>
          </div>
          <div class="annuity-map-grid">
            <label class="annuity-field">
              <span>申请号关键词（可选）</span>
              <input v-model="easyKeywordAppNo" class="annuity-input" :disabled="easyImporting" placeholder="如 20242001，多个用分号分隔">
            </label>
            <label class="annuity-field">
              <span>我方文号关键词（可选）</span>
              <input v-model="easyKeywordVolume" class="annuity-input" :disabled="easyImporting" placeholder="如 H2024-">
            </label>
            <label class="annuity-field">
              <span>缴费状态</span>
              <ThemeSelect v-model="easyPayStatus" :options="easyPayStatusOptions" :disabled="easyImporting" aria-label="缴费状态" />
            </label>
            <div class="annuity-field">
              <span>应付期限起（可选）</span>
              <WDatePicker v-model="easyDueDateFrom" :max="easyDueDateTo" :disabled="easyImporting" placeholder="yyyy-MM-dd" />
            </div>
            <div class="annuity-field">
              <span>应付期限止（可选）</span>
              <WDatePicker v-model="easyDueDateTo" :min="easyDueDateFrom" :disabled="easyImporting" placeholder="yyyy-MM-dd" />
            </div>
            <div class="annuity-inline-actions">
              <button type="button" class="solid" :disabled="easyImporting" @click="importFromEasyOnline">
                {{ easyImporting ? '正在读取…' : '从 EASY 读取案件' }}
              </button>
              <button v-if="easyImporting" type="button" class="ghost" @click="cancelEasyImport">
                取消读取
              </button>
            </div>
          </div>
          <p v-if="easyImportNote" class="annuity-alert ok">{{ easyImportNote }}</p>
        </div>
      </div>

      <div v-else class="annuity-source-box">
        <div v-if="historyTasks.length === 0" class="annuity-empty-inline">暂无历史核查任务记录。</div>
        <div v-for="item in historyTasks" :key="item.taskId" class="annuity-history-item">
          <div>
            <strong>{{ item.inputSummary }}</strong>
            <small>{{ item.taskId }} · {{ item.updatedAt.slice(0, 19).replace('T', ' ') }}</small>
          </div>
          <div class="annuity-inline-actions">
            <span class="tag gray">{{ executionLabel(item.status) }}</span>
            <button type="button" class="home-tool-btn" @click="selectHistoryTask(item, 'all')">全部</button>
            <button type="button" class="home-tool-btn" @click="selectHistoryTask(item, 'failed')">仅失败</button>
            <button type="button" class="home-tool-btn" @click="selectHistoryTask(item, 'anomaly')">仅异常</button>
            <button type="button" class="home-tool-btn" @click="selectHistoryTask(item, 'unpaid')">仅待缴</button>
          </div>
        </div>
      </div>

      <p v-if="importError" class="annuity-alert error">{{ importError }}</p>

      <div v-if="queryType === 'annuity' && batchSummary" class="annuity-precheck-bar">
        <span class="chip">原始输入 <b>{{ batchSummary.totalRaw }}</b></span>
        <span class="tag green">有效去重 <b>{{ batchSummary.validUniqueCount }}</b></span>
        <span class="tag gray">重复跳过 <b>{{ batchSummary.duplicateCount }}</b></span>
        <span class="tag" :class="batchSummary.invalidCount > 0 ? 'pink' : 'gray'">无效待修 <b>{{ batchSummary.invalidCount }}</b></span>
        <span class="tag" :class="batchSummary.multiCaseAppNoCount > 0 ? 'orange' : 'gray'">多案卷歧义 <b>{{ batchSummary.multiCaseAppNoCount }}</b></span>
        <button
          v-if="invalidIdentities.length > 0"
          type="button"
          class="linkish"
          @click="showInvalidDetails = !showInvalidDetails"
        >
          {{ showInvalidDetails ? '收起无效明细' : '查看无效明细' }}
        </button>
      </div>
      <div v-else-if="queryType === 'fee_reduction' && fjBatchSummary" class="annuity-precheck-bar">
        <span class="chip">原始输入 <b>{{ fjBatchSummary.totalRaw }}</b></span>
        <span class="tag green">有效去重 <b>{{ fjBatchSummary.validUniqueCount }}</b></span>
        <span class="tag gray">重复跳过 <b>{{ fjBatchSummary.duplicateCount }}</b></span>
        <span class="tag" :class="fjBatchSummary.invalidCount > 0 ? 'pink' : 'gray'">缺字段待修 <b>{{ fjBatchSummary.invalidCount }}</b></span>
      </div>
      <div v-if="queryType === 'annuity' && showInvalidDetails && invalidIdentities.length" class="annuity-invalid-list">
        <div v-for="bad in invalidIdentities.slice(0, 10)" :key="bad.recordKey">
          <code>{{ bad.rawInput }}</code> · {{ bad.warnings.join('；') }}
        </div>
      </div>

      <div v-if="queryType === 'annuity'" class="annuity-strategy-divider" />

      <p v-if="storageWarning" class="annuity-alert warn">{{ storageWarning }}</p>
      <div v-if="queryType === 'annuity'" class="annuity-strategy-bar">
        <div class="annuity-strategy-fields">
          <label class="annuity-field">
            <span>核查模式</span>
            <ThemeSelect v-model="mode" :options="modeOptions" :disabled="running" aria-label="核查模式" />
          </label>
          <label class="annuity-field">
            <span>关注周期</span>
            <ThemeSelect v-model="watchWindowDays" :options="watchWindowOptions" :disabled="running" aria-label="关注周期" />
          </label>
          <label v-if="watchWindowDays === -1" class="annuity-field annuity-custom-days">
            <span>自定义天数</span>
            <input v-model.number="customWatchDays" type="number" min="1" max="365" class="annuity-input" :disabled="running">
          </label>
          <label class="annuity-field">
            <span>批次大小</span>
            <ThemeSelect v-model="batchSize" :options="batchSizeOptions" :disabled="running" aria-label="批次大小" />
          </label>
          <label class="home-picker-item annuity-check-chip">
            <input v-model="annualFeeOnly" type="checkbox" :disabled="running">
            <span>仅看年费与滞纳金</span>
          </label>
        </div>

        <div class="annuity-run-actions">
          <button
            v-if="currentTask && currentTask.pendingAppNos.length > 0 && !running"
            type="button"
            class="ghost"
            @click="startVerification(true)"
          >
            继续核查
          </button>
          <button
            v-if="currentTask && kpiStats.failCount > 0 && !running"
            type="button"
            class="ghost"
            @click="retryFailedItems"
          >
            重试失败项 ({{ kpiStats.failCount }})
          </button>
          <button v-if="running" type="button" class="ghost" @click="requestAnnuityPause">暂停</button>
          <button v-if="running" type="button" class="ghost" @click="cancelRequested = true">取消</button>
          <div v-if="currentTask" class="annuity-export-select">
            <ThemeSelect v-model="exportScope" :options="exportScopeOptions" aria-label="导出范围" />
          </div>
          <button type="button" class="ghost" :disabled="!currentTask" @click="exportReport">导出 Excel</button>
          <button type="button" class="ghost" :disabled="!currentTask || exportingZip" @click="exportEvidenceZip">
            {{ exportingZip ? '打包中…' : '证据 ZIP' }}
          </button>
        </div>
      </div>

      <p v-if="queryType === 'fee_reduction' && fjNotice && (fjNoticeTone !== 'ok' || fjResults.length === 0)" class="annuity-alert" :class="fjNoticeTone">{{ fjNotice }}</p>
      <div v-if="queryType === 'annuity' && currentTask" class="annuity-progress-box">
        <div class="annuity-progress-head">
          <span class="tag" :class="currentTask.status === 'SUCCEEDED' ? 'green' : currentTask.status === 'AUTH_REQUIRED' ? 'orange' : 'purple'">
            {{ executionLabel(currentTask.status) }}
          </span>
          <span>已完成 <b>{{ currentTask.completedAppNos.length }}</b> / 待查 <b>{{ currentTask.pendingAppNos.length }}</b> · 进度 <b>{{ progressPercent }}%</b></span>
          <span class="annuity-meta-right">
            请求 {{ currentTask.telemetry.requestCount }} 次 · 重试 {{ currentTask.telemetry.retryCount }} 次
            <template v-if="etaMs !== null"> · 预计剩余 {{ Math.max(1, Math.round(etaMs / 1000)) }} 秒</template>
          </span>
        </div>
        <div class="annuity-progress-track">
          <div class="annuity-progress-fill" :style="{ width: progressPercent + '%' }" />
        </div>
        <p v-if="statusNotice" class="annuity-alert" :class="statusTone">{{ statusNotice }}</p>
      </div>
    </section>

    <!-- 3. 表二：费减备案结果工作台 -->
    <section v-if="queryType === 'fee_reduction' && fjResults.length > 0" class="card">
      <div class="card-head">
        <div>
          <h2>3. 官网费减备案查询结果（表二）</h2>
          <p class="annuity-sub">
            当前「{{ fjYearRangeLabel }}」显示 {{ fjDisplayRows.length }} 行 / 原站共返回 {{ fjRawRecordCount }} 条备案记录（切换年度即时更新表格）。
          </p>
        </div>
        <div class="annuity-head-tools">
          <button v-if="!fjRunning" type="button" class="ghost" @click="clearLocalFeeReductionRecords">清除本地记录</button>
          <button type="button" class="ghost" @click="exportFeeReductionExcel">导出 Excel（表二）</button>
        </div>
      </div>
      <div class="annuity-table-wrap">
        <table class="grid annuity-fit-table">
          <colgroup>
            <col style="width: 5%">
            <col style="width: 28%">
            <col style="width: 22%">
            <col style="width: 12%">
            <col style="width: 8%">
            <col style="width: 11%">
            <col style="width: 14%">
          </colgroup>
          <thead>
            <tr>
              <th>序号</th>
              <th>备案人名称</th>
              <th>证件号码</th>
              <th>备案日期</th>
              <th>年度</th>
              <th>有效日</th>
              <th>状态</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in fjDisplayRows" :key="row.seq">
              <td>{{ row.seq }}</td>
              <td class="cell-ellipsis" :title="`${row.filerName}${row.filerType && row.filerType !== '—' ? ` (${row.filerType})` : ''}`">
                {{ row.filerName }}
              </td>
              <td class="mono cell-ellipsis" :title="`${row.idNumber}${row.businessType && row.businessType !== '—' ? ` · ${row.businessType}` : ''}`">
                {{ row.idNumber }}
              </td>
              <td class="mono cell-ellipsis" :title="row.filingDate">{{ row.filingDate }}</td>
              <td class="cell-ellipsis" :title="row.filingYear">{{ row.filingYear }}</td>
              <td class="mono cell-ellipsis" :title="row.validUntil">{{ row.validUntil }}</td>
              <td class="cell-ellipsis" :title="row.filingStatus">
                <span class="tag tag-compact" :class="row.isError ? 'pink' : row.isFilteredEmpty ? 'gray' : row.filingStatus.includes('通过') ? 'green' : 'orange'">
                  {{ row.filingStatus }}
                </span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- 3. 表一：核查结果工作台 -->
    <template v-if="queryType === 'annuity' && currentTask">
      <p v-if="queryType === 'annuity' && taskSummary?.isPartialTask && taskSummary?.bannerLabel" class="annuity-alert warn">
        {{ taskSummary.bannerLabel }}（完整核验 {{ taskSummary.verifiedCompleteCount }} / 待核查 {{ taskSummary.needsReviewCount }} / 失败 {{ taskSummary.failedCount + taskSummary.unknownCount + taskSummary.blockedCount }} / 待查 {{ taskSummary.pendingCount }}）
      </p>
      <div class="metric-row annuity-metrics">
        <article class="metric tone-pink">
          <div class="metric-body">
            <b>已核查案件</b>
            <strong>{{ kpiStats.total }}</strong>
            <small :class="{ down: kpiStats.failCount > 0 }">完整 {{ kpiStats.verifiedCompleteCount }} · 待核查 {{ kpiStats.needsReviewCount }} · 失败/未知 {{ kpiStats.failCount }}</small>
          </div>
        </article>
        <article class="metric tone-orange">
          <div class="metric-body">
            <b>有待缴记录</b>
            <strong>{{ kpiStats.unpaidCount }}</strong>
            <small>应缴合计：{{ kpiStats.payableSum ? `¥${kpiStats.payableSum}` : '—' }}</small>
          </div>
        </article>
        <article class="metric tone-rose">
          <div class="metric-body">
            <b>风险与对账异常</b>
            <strong>{{ kpiStats.riskTotal }}</strong>
            <small>P0：{{ kpiStats.p0Count }} · P1：{{ kpiStats.p1Count }}</small>
          </div>
        </article>
        <article class="metric tone-green">
          <div class="metric-body">
            <b>无应缴记录</b>
            <strong>{{ kpiStats.noPayableCount }}</strong>
            <small>不代表历史费用已全部缴纳</small>
          </div>
        </article>
      </div>

      <section class="card">
        <div class="annuity-result-bar">
          <div class="tabs annuity-tabs-inline">
            <button type="button" :class="{ on: resultView === 'overview' }" @click="resultView = 'overview'">案件总览 ({{ filteredResults.length }})</button>
            <button type="button" :class="{ on: resultView === 'fees' }" @click="resultView = 'fees'">费用明细 ({{ feeDetailRows.length }})</button>
            <button type="button" :class="{ on: resultView === 'matrix' }" @click="resultView = 'matrix'">年费矩阵</button>
            <button type="button" :class="{ on: resultView === 'anomalies' }" @click="resultView = 'anomalies'">异常对照 ({{ anomalyRows.length }})</button>
          </div>

          <div class="filters annuity-filters">
            <label class="grow">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>
              <input v-model="searchText" placeholder="搜索申请号 / 我方文号 / 客户">
            </label>
            <div class="annuity-filter-select">
              <ThemeSelect v-model="riskFilter" :options="riskFilterOptions" aria-label="筛选风险状态" />
            </div>
          </div>
        </div>

        <div v-if="resultView === 'overview'" class="annuity-table-wrap">
          <table v-if="currentTask?.policy.mode === 'dual_easy'" class="grid annuity-fit-table">
            <colgroup>
              <col style="width: 11%">
              <col style="width: 13%">
              <col style="width: 16%">
              <col style="width: 12%">
              <col style="width: 12%">
              <col style="width: 9%">
              <col style="width: 9%">
              <col style="width: 13%">
              <col style="width: 5%">
            </colgroup>
            <thead>
              <tr>
                <th>我方文号</th>
                <th>申请号</th>
                <th>发明名称</th>
                <th>官网应缴</th>
                <th>知易通应缴</th>
                <th>官网截止日</th>
                <th>案件状态</th>
                <th>校对</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="filteredResults.length === 0">
                <td colspan="9" class="annuity-empty-cell">当前筛选条件下暂无案件记录。</td>
              </tr>
              <tr v-for="r in filteredResults" :key="r.applicationNumber">
                <td class="mono cell-ellipsis" :title="r.identity.caseVolume ?? '—'">{{ r.identity.caseVolume || '—' }}</td>
                <td class="mono cell-ellipsis" :title="r.applicationNumber">{{ r.applicationNumber }}</td>
                <td class="cell-ellipsis" :title="r.basicInfo?.patentTitle ?? r.identity.patentTitle ?? '—'">{{ r.basicInfo?.patentTitle ?? r.identity.patentTitle ?? '—' }}</td>
                <td class="cell-ellipsis" :title="nearestFeeSummary(r)">{{ nearestFeeSummary(r) }}</td>
                <td class="cell-ellipsis" :title="`${easyFeeAmountSummary(r)}${pickNearestEasyAnnualFee(r)?.dueDate ? ` · 限 ${pickNearestEasyAnnualFee(r)?.dueDate}` : ''}`">{{ easyFeeAmountSummary(r) }}</td>
                <td class="mono cell-ellipsis" :title="r.nearestDueDate ?? '—'">{{ r.nearestDueDate ?? '—' }}</td>
                <td class="cell-ellipsis" :title="formatLegalStatusLabel(r.basicInfo?.officialCaseStatus ?? r.basicInfo?.legalStatusText ?? r.legalStatus)">{{ formatLegalStatusLabel(r.basicInfo?.officialCaseStatus ?? r.basicInfo?.legalStatusText ?? r.legalStatus) }}</td>
                <td class="cell-ellipsis" :title="easyDiffSummaryLabel(r)">
                  <span class="tag tag-compact" :class="easyDiffTagClass(r)">{{ easyDiffSummaryLabel(r) }}</span>
                </td>
                <td><button type="button" class="go" @click="selectedCase = r; reviewNote = r.manualReview?.note ?? ''">详情</button></td>
              </tr>
            </tbody>
          </table>
          <table v-else class="grid annuity-fit-table">
            <colgroup>
              <col style="width: 13%">
              <col style="width: 9%">
              <col style="width: 18%">
              <col style="width: 15%">
              <col style="width: 7%">
              <col style="width: 11%">
              <col style="width: 9%">
              <col style="width: 6%">
              <col style="width: 7%">
              <col style="width: 5%">
            </colgroup>
            <thead>
              <tr>
                <th>申请号</th>
                <th>申请日</th>
                <th>发明名称</th>
                <th>申请人</th>
                <th>类型</th>
                <th>最近应缴</th>
                <th>截止日</th>
                <th>费用状态</th>
                <th>案件状态</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="filteredResults.length === 0">
                <td colspan="10" class="annuity-empty-cell">当前筛选条件下暂无案件记录。</td>
              </tr>
              <tr v-for="r in filteredResults" :key="r.applicationNumber">
                <td class="mono cell-ellipsis" :title="r.applicationNumber">{{ r.applicationNumber }}</td>
                <td class="mono cell-ellipsis" :title="r.basicInfo?.applicationDate ?? '—'">{{ r.basicInfo?.applicationDate ?? '—' }}</td>
                <td class="cell-ellipsis" :title="r.basicInfo?.patentTitle ?? r.identity.patentTitle ?? '—'">{{ r.basicInfo?.patentTitle ?? r.identity.patentTitle ?? '—' }}</td>
                <td class="cell-ellipsis" :title="r.basicInfo?.applicant ?? r.identity.clientName ?? '—'">{{ r.basicInfo?.applicant ?? r.identity.clientName ?? '—' }}</td>
                <td class="cell-ellipsis" :title="r.basicInfo?.patentType ?? r.identity.patentType ?? '—'">{{ r.basicInfo?.patentType ?? r.identity.patentType ?? '—' }}</td>
                <td class="cell-ellipsis" :title="nearestFeeSummary(r)">{{ nearestFeeSummary(r) }}</td>
                <td class="mono cell-ellipsis" :title="`${r.nearestDueDate ?? '—'}${r.daysToDue !== null ? ` (${r.daysToDue}天)` : ''}`">{{ r.nearestDueDate ?? '—' }}</td>
                <td class="cell-ellipsis" :title="formatPaymentStatusLabel(r.feeStatus)">{{ formatPaymentStatusLabel(r.feeStatus) }}</td>
                <td class="cell-ellipsis" :title="formatLegalStatusLabel(r.basicInfo?.officialCaseStatus ?? r.basicInfo?.legalStatusText ?? r.legalStatus)">{{ formatLegalStatusLabel(r.basicInfo?.officialCaseStatus ?? r.basicInfo?.legalStatusText ?? r.legalStatus) }}</td>
                <td><button type="button" class="go" @click="selectedCase = r; reviewNote = r.manualReview?.note ?? ''">详情</button></td>
              </tr>
            </tbody>
          </table>
        </div>

        <div v-else-if="resultView === 'fees'" class="annuity-table-wrap">
          <table class="grid annuity-fit-table">
            <colgroup>
              <col style="width: 15%">
              <col style="width: 9%">
              <col style="width: 9%">
              <col style="width: 24%">
              <col style="width: 11%">
              <col style="width: 11%">
              <col style="width: 11%">
              <col style="width: 10%">
            </colgroup>
            <thead>
              <tr>
                <th>申请号</th>
                <th>来源</th>
                <th>费用分类</th>
                <th>费用名称</th>
                <th>应缴金额</th>
                <th>已缴金额</th>
                <th>正常期限</th>
                <th>缴费状态</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="feeDetailRows.length === 0">
                <td colspan="8" class="annuity-empty-cell">当前结果暂未包含费用明细记录。</td>
              </tr>
              <tr v-for="f in feeDetailRows" :key="f.recordId">
                <td class="mono cell-ellipsis" :title="f.applicationNumber">{{ f.applicationNumber }}</td>
                <td class="cell-ellipsis"><span class="tag tag-compact" :class="f.source === 'CNIPA' ? 'purple' : 'blue'">{{ formatFeeSourceLabel(f.source) }}</span></td>
                <td class="cell-ellipsis" :title="formatFeeCategoryLabel(f.feeCategory)">{{ formatFeeCategoryLabel(f.feeCategory) }}</td>
                <td class="cell-ellipsis" :title="f.feeTypeRaw || f.feeType || '未分类'">{{ f.feeTypeRaw || f.feeType || '未分类' }}</td>
                <td class="mono cell-ellipsis" :title="f.payableAmount ? `¥${f.payableAmount}` : '—'">{{ f.payableAmount ? `¥${f.payableAmount}` : '—' }}</td>
                <td class="mono cell-ellipsis" :title="f.paidAmount ? `¥${f.paidAmount}` : '—'">{{ f.paidAmount ? `¥${f.paidAmount}` : '—' }}</td>
                <td class="mono cell-ellipsis" :title="f.normalDueDate ?? '—'">{{ f.normalDueDate ?? '—' }}</td>
                <td class="cell-ellipsis">
                  <span class="tag tag-compact" :class="f.paymentStatus === 'PAID' ? 'green' : f.paymentStatus === 'UNPAID' ? 'orange' : 'gray'">
                    {{ formatPaymentStatusLabel(f.paymentStatus) }}
                  </span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <div v-else-if="resultView === 'matrix'" class="annuity-table-wrap">
          <div class="annuity-legend">
            <span class="m-pill m-overdue">滞 滞纳金</span>
            <span class="m-pill m-unpaid">待 待缴</span>
            <span class="m-pill m-paid">缴 已缴</span>
            <span class="m-pill m-unknown">— 未返回记录（不代表已缴）</span>
          </div>
          <table class="grid annuity-matrix annuity-fit-table">
            <colgroup>
              <col style="width: 118px">
              <col v-for="y in yearColumns" :key="y">
            </colgroup>
            <thead>
              <tr>
                <th class="matrix-app">申请号</th>
                <th v-for="y in yearColumns" :key="y">{{ y }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="r in filteredResults" :key="r.applicationNumber">
                <td class="mono matrix-app cell-ellipsis" :title="r.applicationNumber">{{ r.applicationNumber }}</td>
                <td v-for="y in yearColumns" :key="y" class="m-cell" :title="matrixCellTitle(r, y)">
                  <span class="m-pill m-pill-sm" :class="matrixCellClass(r, y)">{{ matrixCellText(r, y) }}</span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <div v-else class="annuity-anomaly-list">
          <div v-if="anomalyRows.length === 0" class="annuity-empty-inline">
            未发现风险或双源对账异常。
          </div>
          <article v-for="row in anomalyRows" :key="row.finding.findingId" class="annuity-diff-card">
            <div class="annuity-diff-head">
              <div class="annuity-inline-actions">
                <span class="tag" :class="severityTagClass(row.finding.severity)">{{ formatSeverityLabel(row.finding.severity) }} · {{ row.finding.ruleId }}</span>
                <strong class="mono">{{ row.finding.applicationNumber }}</strong>
                <span>{{ row.finding.title }}</span>
              </div>
              <button type="button" class="home-tool-btn" @click="selectedCase = row.result; reviewNote = row.result.manualReview?.note ?? ''">
                复核详情
              </button>
            </div>
            <div v-if="row.diff" class="annuity-diff-compare">
              <div class="diff-side easy">
                <small>知易通内部记录</small>
                <b>{{ row.diff.easyValue || '—' }}</b>
              </div>
              <div class="diff-mid">
                <span>{{ row.diff.diffValue || '存在差异' }}</span>
              </div>
              <div class="diff-side cnipa">
                <small>国知局官网数据</small>
                <b>{{ row.diff.cnipaValue || '—' }}</b>
              </div>
            </div>
            <p class="annuity-diff-desc">{{ row.finding.description }}</p>
            <div class="annuity-diff-foot">
              <span>建议动作：{{ row.finding.recommendedAction }}</span>
              <span class="tag gray">确认度：{{ formatConfidenceLabel(row.finding.confidence) }}</span>
            </div>
          </article>
        </div>
      </section>
    </template>

    <!-- 案件详情 Drawer -->
    <div v-if="selectedCase" class="annuity-drawer-mask" @click.self="selectedCase = null">
      <aside class="annuity-drawer">
        <div class="annuity-drawer-head">
          <div>
            <h3>{{ selectedCase.applicationNumber }}</h3>
            <small>{{ selectedCase.identity.caseVolume || '未关联我方文号' }} · {{ selectedCase.identity.clientName || '未关联客户' }}</small>
          </div>
          <button type="button" class="qr-close" aria-label="关闭详情" @click="selectedCase = null">×</button>
        </div>

        <div class="annuity-drawer-tags">
          <span class="tag gray">查询：{{ executionLabel(selectedCase.executionStatus) }}</span>
          <span class="tag gray">费用：{{ feeStatusLabel(selectedCase.feeStatus) }}</span>
          <span class="tag" :class="riskTagClass(selectedCase.riskStatus)">{{ riskStatusLabel(selectedCase.riskStatus) }}</span>
        </div>

        <p v-if="selectedCase.errorMessage" class="annuity-alert error">{{ selectedCase.errorMessage }}</p>

        <section v-if="currentTask?.policy.mode === 'dual_easy'" class="annuity-drawer-sec">
          <h4>知易通 vs 官网最近一期应缴校对</h4>
          <div class="annuity-diff-compare">
            <div class="diff-side easy">
              <small>知易通（处理事项 + 官费）</small>
              <strong>{{ pickNearestEasyAnnualFee(selectedCase)?.yearLabel ?? '无应缴记录' }}</strong>
              <p class="mono">金额：{{ pickNearestEasyAnnualFee(selectedCase)?.amount ? `¥${pickNearestEasyAnnualFee(selectedCase)?.amount}` : '—' }}</p>
              <p class="mono">截止：{{ pickNearestEasyAnnualFee(selectedCase)?.dueDate ?? '—' }}</p>
            </div>
            <div class="diff-side cnipa">
              <small>CNIPA 官网</small>
              <strong>{{ pickNearestAnnualFee(selectedCase)?.feeType ?? pickNearestAnnualFee(selectedCase)?.feeTypeRaw ?? '无应缴记录' }}</strong>
              <p class="mono">金额：{{ pickNearestAnnualFee(selectedCase)?.payableAmount ? `¥${pickNearestAnnualFee(selectedCase)?.payableAmount}` : (pickNearestAnnualFee(selectedCase)?.paidAmount ? `¥${pickNearestAnnualFee(selectedCase)?.paidAmount}` : '—') }}</p>
              <p class="mono">截止：{{ pickNearestAnnualFee(selectedCase)?.normalDueDate ?? '—' }}</p>
            </div>
          </div>
          <p style="margin: 6px 0 0">
            校对结果：<span class="tag tag-compact" :class="easyDiffTagClass(selectedCase)">{{ evaluateEasyVsCnipaCheck(selectedCase) }}</span>
          </p>
        </section>

        <section class="annuity-drawer-sec">
          <h4>来源覆盖与核查结论</h4>
          <p class="annuity-sub">
            核查结论：<strong>{{ deriveVerdict(selectedCase, currentTask?.policy.mode ?? 'cnipa_only').label }}</strong>
            · 覆盖状态：<strong>{{ deriveCoverage(selectedCase, currentTask?.policy.mode ?? 'cnipa_only', currentTask?.selectedEasySystems).complete ? '完整' : '不完整' }}</strong>
          </p>
          <ul v-if="selectedCase.sourceCoverages?.length" class="annuity-finding-list">
            <li v-for="(cov, idx) in selectedCase.sourceCoverages" :key="`${cov.source}-${cov.subquery}-${idx}`">
              <span class="tag gray">{{ cov.source }}{{ cov.system ? `/${cov.system}` : '' }} · {{ cov.subquery }}</span>
              <strong>{{ cov.status }}（{{ cov.completionReason }}）</strong>
              <p>页 {{ cov.retrievedPages }}/{{ cov.requestedPages }} · 有效行 {{ cov.uniqueRows }} · 坏行 {{ cov.invalidRows }}</p>
            </li>
          </ul>
          <p v-if="selectLatestHistoricalPaidAnnualFee(selectedCase.cnipaFees)" class="annuity-sub">
            最近历史已缴年费（不参与应缴比对）：{{ selectLatestHistoricalPaidAnnualFee(selectedCase.cnipaFees)?.feeType ?? selectLatestHistoricalPaidAnnualFee(selectedCase.cnipaFees)?.feeTypeRaw }}
            · 实缴 {{ selectLatestHistoricalPaidAnnualFee(selectedCase.cnipaFees)?.paidAmount ?? '未知' }}
          </p>
          <div v-if="selectedCase.surchargeSchedule && selectedCase.surchargeSchedule.length > 0" class="annuity-surcharge-sec">
            <h5 class="annuity-sub-heading">应缴滞纳金阶梯明细</h5>
            <table class="grid annuity-surcharge-table">
              <thead>
                <tr>
                  <th>缴费时间</th>
                  <th>当前年费</th>
                  <th>应缴滞纳金</th>
                  <th>总计</th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="(tier, tIdx) in selectedCase.surchargeSchedule"
                  :key="`${tier.startDate ?? ''}-${tier.endDate ?? ''}-${tIdx}`"
                  :class="{ 'is-active-tier': Boolean(tier.startDate && tier.endDate && formatLocalIsoDate(new Date()) >= tier.startDate && formatLocalIsoDate(new Date()) <= tier.endDate) }"
                >
                  <td class="mono">{{ tier.periodText ?? `${tier.startDate ?? ''}~${tier.endDate ?? ''}` }}</td>
                  <td class="mono">{{ tier.annualFeeAmount ?? '—' }}</td>
                  <td class="mono">{{ tier.surchargeAmount ?? '—' }}</td>
                  <td class="mono">{{ tier.totalAmount ?? '—' }}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p v-else-if="selectNearestPayableAnnualFee(selectedCase.cnipaFees).surcharges.length > 0" class="annuity-sub">
            待核滞纳金（独立列示）：{{ selectNearestPayableAnnualFee(selectedCase.cnipaFees).surcharges.map(s => `${s.feeTypeRaw ?? '滞纳金'} ${s.payableAmount ?? '未知'}`).join('；') }}
          </p>
          <p v-if="(selectedCase.easyCaseMatches?.length ?? 0) > 1" class="annuity-alert warn">
            检测到 {{ selectedCase.easyCaseMatches?.length }} 个候选内部案卷（R009），已阻断自动对账：
            {{ selectedCase.easyCaseMatches?.map(m => `${m.system}:${m.caseVolume || m.easyCaseId}`).join(' / ') }}
          </p>
        </section>

        <section class="annuity-drawer-sec">
          <h4>风险与对账发现（{{ selectedCase.findings.length }}）</h4>
          <p v-if="selectedCase.findings.length === 0" class="annuity-empty-inline">暂无风险发现记录。</p>
          <ul v-else class="annuity-finding-list">
            <li v-for="f in selectedCase.findings" :key="f.findingId">
              <span class="tag" :class="severityTagClass(f.severity)">{{ f.severity }} · {{ f.ruleId }}</span>
              <strong>{{ f.title }}</strong>
              <p>{{ f.description }}</p>
            </li>
          </ul>
        </section>

        <section class="annuity-drawer-sec">
          <h4>本地人工复核（仅保存本机，不写回 EASY）</h4>
          <textarea v-model="reviewNote" class="annuity-textarea" rows="3" placeholder="输入核查备注或差异原因说明…" />
          <div class="annuity-inline-actions">
            <button type="button" class="solid" @click="saveReview('CONFIRMED_ANOMALY')">确认异常</button>
            <button type="button" class="ghost" @click="saveReview('ACCEPTED_DIFF')">接受差异</button>
            <button type="button" class="ghost" @click="saveReview('MANUAL_FOLLOWUP')">待人工跟进</button>
          </div>
        </section>
      </aside>
    </div>
  </div>
</template>

<style scoped>
.annuity-desk { display: flex; flex-direction: column; gap: 14px; min-width: 0; }
.annuity-sub { margin: 3px 0 0; font-size: 12.5px; color: var(--sub); }
.annuity-surcharge-sec { margin-top: 8px; }
.annuity-sub-heading { margin: 0 0 6px; font-size: 12px; font-weight: 600; color: var(--text); }
.annuity-surcharge-table { width: 100%; font-size: 12px; }
.annuity-surcharge-table tr.is-active-tier td { background: #fff3f8; font-weight: 600; color: #b4235a; }
.annuity-head-tools { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.annuity-conn-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 12px; }
.annuity-conn-card { display: flex; flex-direction: column; gap: 10px; padding: 14px 16px; border-radius: 14px; border: 1px solid #f0e2ec; background: linear-gradient(180deg, #fff 0%, #fffbfd 100%); transition: border-color .16s ease, box-shadow .16s ease; }
.annuity-conn-card.ok { border-color: #cdecd9; background: linear-gradient(180deg, #fff 0%, #f5fcf8 100%); }
.annuity-conn-card.standby { border-color: #cfe0fb; background: linear-gradient(180deg, #fff 0%, #f5f9ff 100%); }
.annuity-conn-card:hover { border-color: #f3c4d9; box-shadow: 0 6px 16px #f6d7e530; }
.annuity-conn-top { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; }
.annuity-conn-top strong { display: block; font-size: 14px; color: var(--text); }
.annuity-conn-top small { display: block; margin-top: 2px; font-size: 11.5px; color: var(--sub); }
.annuity-conn-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12px; color: #66758f; margin-top: auto; }
.annuity-conn-foot > span { min-width: 0; }
.annuity-conn-foot .home-tool-btn { flex-shrink: 0; white-space: nowrap; }
.annuity-source-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-bottom: 12px; }
.annuity-source-head .annuity-tabs { margin-bottom: 0; }
.annuity-primary-start { min-width: 112px; padding: 0 18px; font-size: 13px; font-weight: 600; }
.annuity-tabs { margin-bottom: 12px; }
.annuity-tabs button, .annuity-tabs-inline button { font-size: 13px; font-weight: 600; transition: background .15s ease, color .15s ease; }
.annuity-source-box { display: flex; flex-direction: column; gap: 10px; }
.annuity-textarea { width: 100%; border: 1px solid #eadff0; border-radius: 12px; padding: 10px 12px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; line-height: 1.5; background: #fffdfd; }
.annuity-textarea:focus { border-color: #ff7aaa; box-shadow: 0 0 0 3px #ff4f931a; }
.annuity-inline-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.annuity-dropzone { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px; padding: 24px 16px; border: 1.5px dashed #f0c2d8; border-radius: 14px; background: #fff9fc; color: #66758f; cursor: pointer; text-align: center; transition: border-color .15s ease, background .15s ease; }
.annuity-dropzone strong { color: var(--text); font-size: 13.5px; }
.annuity-dropzone span { font-size: 12px; color: var(--sub); }
.annuity-dropzone:hover, .annuity-dropzone.over { border-color: #ff4f93; background: #fff0f6; }
.annuity-map-panel { display: flex; flex-direction: column; gap: 12px; padding: 12px 14px; border: 1px solid #f3e4ec; border-radius: 12px; background: #fffafd; }
.annuity-map-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; align-items: end; }
.annuity-field { display: flex; flex-direction: column; gap: 5px; min-width: 140px; }
.annuity-field > span { font-size: 12px; font-weight: 600; color: #5b6782; }
.annuity-field :deep(.theme-select) { display: block; width: 100%; }
.annuity-field :deep(.theme-select-trigger) { width: 100%; height: 36px; border-radius: 10px; border-color: #eadff0; font-size: 13px; }
.annuity-field :deep(.w-date-picker) { display: block; width: 100%; }
.annuity-field :deep(.w-date-picker .Wdate) { width: 100%; height: 36px; border-radius: 10px; border-color: #eadff0; font-size: 13px; box-sizing: border-box; }
.annuity-preview-wrap { overflow-x: auto; border: 1px solid #f3e7ee; border-radius: 10px; background: #fff; }
.annuity-easy-note { padding: 12px 14px; border-radius: 12px; border: 1px solid #f3e4ec; background: #fff9fc; }
.annuity-easy-note strong { font-size: 13px; color: var(--text); }
.annuity-easy-note p { margin: 4px 0 0; font-size: 12px; color: #66758f; line-height: 1.5; }
.annuity-input { width: 100%; height: 36px; border: 1px solid #eadff0; border-radius: 10px; padding: 0 10px; font-size: 13px; background: #fff; }
.annuity-custom-days { width: 110px; min-width: 110px; }
.annuity-export-select { width: 132px; }
.annuity-export-select :deep(.theme-select) { display: block; width: 100%; }
.annuity-export-select :deep(.theme-select-trigger) { width: 100%; height: 36px; border-radius: 10px; border-color: #eadff0; font-size: 12.5px; }
.annuity-year-select { width: 116px; flex: 0 0 auto; }
.annuity-year-select :deep(.theme-select) { display: block; width: 100%; min-width: 0; }
.annuity-year-select :deep(.theme-select-trigger) { width: 100%; min-width: 0; box-sizing: border-box; height: 36px; border-radius: 10px; border-color: #eadff0; font-size: 13px; }
.annuity-history-item { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 10px 12px; border-radius: 12px; border: 1px solid #f3e7ee; background: #fffbfd; }
.annuity-history-item strong { display: block; font-size: 13px; }
.annuity-history-item small { display: block; margin-top: 2px; font-size: 11.5px; color: var(--sub); }
.annuity-precheck-bar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 10px; }
.annuity-invalid-list { margin-top: 8px; padding: 10px 12px; border-radius: 10px; background: #fff5f8; border: 1px solid #f7d0df; font-size: 12px; color: #b42352; display: grid; gap: 4px; }
.annuity-strategy-divider { height: 1px; background: #f3e7ee; margin: 14px 0; }
.annuity-strategy-bar { display: flex; align-items: flex-end; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.annuity-strategy-fields { display: flex; align-items: flex-end; gap: 10px; flex-wrap: wrap; }
.annuity-check-chip { height: 36px; padding: 0 12px; }
.annuity-run-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.annuity-run-actions button { padding: 0 16px; font-size: 13px; font-weight: 600; }
.annuity-run-actions button:disabled { opacity: .5; cursor: not-allowed; box-shadow: none; }
.annuity-progress-box { margin-top: 12px; padding: 10px 12px; border-radius: 12px; background: #fff9fc; border: 1px solid #f3d7e5; display: flex; flex-direction: column; gap: 8px; }
.annuity-progress-head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; font-size: 12.5px; color: #4d5975; }
.annuity-meta-right { margin-left: auto; color: var(--sub); font-size: 12px; font-variant-numeric: tabular-nums; }
.annuity-progress-track { height: 8px; border-radius: 999px; background: #f6e4ee; overflow: hidden; }
.annuity-progress-fill { height: 100%; border-radius: inherit; background: linear-gradient(90deg, #ff85b3, #ff4f93, #a864fd); transition: width .22s ease; }
.annuity-alert { margin: 8px 0 0; padding: 8px 12px; border-radius: 10px; font-size: 12.5px; background: #f4f7ff; color: #35507c; border: 1px solid #dce6fa; }
.annuity-alert.ok { background: #e9fbf4; color: #157a45; border-color: #c7efdc; }
.annuity-alert.warn { background: #fff6e8; color: #9a6700; border-color: #f3d9a8; }
.annuity-alert.error { background: #fff0f5; color: #c4234e; border-color: #f6c4d6; }
.annuity-metrics { margin: 0; }
.annuity-result-bar { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-bottom: 12px; }
.annuity-tabs-inline { margin-bottom: 0; }
.annuity-filters { margin-bottom: 0; }
.annuity-filter-select { width: 168px; }
.annuity-filter-select :deep(.theme-select) { display: block; width: 100%; }
.annuity-filter-select :deep(.theme-select-trigger) { width: 100%; height: 36px; border-radius: 10px; border-color: #eadff0; font-size: 13px; }
.annuity-table-wrap { overflow-x: hidden; border: 1px solid #f3e7ee; border-radius: 12px; }
.annuity-fit-table { width: 100%; table-layout: fixed; border-collapse: collapse; }
.annuity-fit-table th, .annuity-fit-table td { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 8px 6px; font-size: 12px; vertical-align: middle; }
.cell-ellipsis { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tag-compact { max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 2px 7px; font-size: 11px; }
.annuity-empty-cell { text-align: center !important; padding: 28px !important; color: var(--sub); }
.annuity-empty-inline { padding: 20px; text-align: center; color: var(--sub); font-size: 13px; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
.annuity-legend { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 10px 12px; border-bottom: 1px solid #f3e7ee; background: #fffafd; }
.annuity-matrix th, .annuity-matrix td { padding: 6px 2px; text-align: center; font-size: 11px; }
.matrix-app { text-align: left !important; padding-left: 8px !important; border-right: 1px solid #f3e7ee; }
.m-pill { display: inline-flex; align-items: center; justify-content: center; min-width: 24px; height: 22px; padding: 0 6px; border-radius: 6px; font-size: 11px; font-weight: 700; }
.m-pill-sm { min-width: 18px; height: 20px; padding: 0 3px; font-size: 10.5px; }
.m-unknown { background: #f4f2f7; color: #8c8296; }
.m-unpaid { background: #fff4df; color: #b25a00; }
.m-overdue { background: #ffe5ee; color: #c4234e; }
.m-paid { background: #e6f9ef; color: #157a45; }
.annuity-anomaly-list { display: grid; gap: 10px; }
.annuity-diff-card { padding: 12px 14px; border-radius: 14px; border: 1px solid #f3e2ec; background: linear-gradient(180deg, #fff 0%, #fffbfd 100%); display: grid; gap: 8px; }
.annuity-diff-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.annuity-diff-compare { display: grid; grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr); gap: 10px; align-items: center; }
.diff-side { padding: 8px 10px; border-radius: 10px; border: 1px solid #f0e4ec; background: #fff; }
.diff-side.easy { background: #f8faff; border-color: #e0e8f8; }
.diff-side.cnipa { background: #fff7fb; border-color: #f5d6e6; }
.diff-side small { display: block; font-size: 11px; color: var(--sub); }
.diff-side b { display: block; margin-top: 2px; font-size: 13px; color: var(--text); }
.diff-mid span { display: inline-block; padding: 3px 10px; border-radius: 999px; background: #ffe8f1; color: #c4234e; font-size: 11.5px; font-weight: 700; white-space: nowrap; }
.annuity-diff-desc { margin: 0; font-size: 12.5px; color: #52607a; line-height: 1.5; }
.annuity-diff-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; font-size: 12px; color: var(--sub); }
.annuity-drawer-mask { position: fixed; inset: 0; z-index: 80; background: #4e405640; display: flex; justify-content: flex-end; }
.annuity-drawer { width: min(460px, 94vw); height: 100%; background: #fff; border-left: 1px solid #f3e4ec; box-shadow: -12px 0 36px #4e405626; padding: 18px 20px; overflow-y: auto; display: flex; flex-direction: column; gap: 14px; }
.annuity-drawer-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; padding-right: 28px; position: relative; }
.annuity-drawer-head h3 { margin: 0; font-size: 17px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
.annuity-drawer-head small { display: block; margin-top: 3px; font-size: 12px; color: var(--sub); }
.annuity-drawer-head .qr-close { top: -4px; right: -4px; }
.annuity-drawer-tags { display: flex; gap: 6px; flex-wrap: wrap; }
.annuity-drawer-sec { display: flex; flex-direction: column; gap: 8px; padding-top: 12px; border-top: 1px solid #f3e7ee; }
.annuity-drawer-sec h4 { margin: 0; font-size: 13.5px; color: var(--text); }
.annuity-finding-list { list-style: none; padding: 0; margin: 0; display: grid; gap: 8px; }
.annuity-finding-list li { padding: 10px 12px; border-radius: 12px; border: 1px solid #f3e7ee; background: #fffbfd; display: grid; gap: 4px; }
.annuity-finding-list li strong { font-size: 13px; color: var(--text); }
.annuity-finding-list li p { margin: 0; font-size: 12px; color: #5b6782; line-height: 1.5; }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
@media (max-width: 720px) { .annuity-diff-compare { grid-template-columns: 1fr; } }
</style>

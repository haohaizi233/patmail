<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import ThemeSelect from '../../shell/components/ThemeSelect.vue'
import WDatePicker from '../../shell/components/WDatePicker.vue'
import { useFitColumns, type FitColumnDefinition } from '../../shell/use-fit-columns'
import { downloadXlsxRows } from '../../customer/xlsx-table'
import { createRecoveryClient } from '../../recovery/client'
import { checkDualEasySystems, createWorkflowBridge, openDualEasyLogin } from '../services/full-page-bridge'
import { useTopProgress, type TopProgress } from '../composables/useTopProgress'
import type { DualSystemStatusSnapshot } from '../../shared/message'
import type { CustomerMode } from '../../settings/customer-mode'
import {
  restoreMonthlyWalCheckpoint,
  runMonthlyEasyPipeline,
  serializeMonthlyWalCheckpoint,
  type MonthlyEasyStreamUpdate,
  type MonthlyEasyTaskData,
  type MonthlyEasyTaskSnapshot,
  type MonthlyEasyWalCheckpoint,
} from '../../workflow/monthly-report-easy-fetcher'
import {
  MONTHLY_CUSTOMER_CATALOG,
  MONTHLY_DIRECTORS,
  MONTHLY_REPORT_EXPORT_COLUMNS,
  applyMonthlyPinnedOverrides,
  buildMonthlyReportExportRows,
  computeInventionGrantRate,
  emptyMonthlyCustomerMetrics,
  isDirectorSummaryFilename,
  normalizeMonthlyCustomerName,
  type MonthlyDirector,
  type MonthlyPatchedFileResult,
  type MonthlyPinnedOverrides,
  type MonthlyReportPayload,
} from '../../workflow/monthly-report'
import { batchPatchMonthlyTemplates } from '../../workflow/monthly-report-xlsx-patcher'

const props = withDefaults(defineProps<{ embedded?: boolean; isActive?: boolean }>(), {
  embedded: false,
  isActive: true,
})
const emit = defineEmits<{ (e: 'back'): void }>()

const recovery = createRecoveryClient()
const CONFIG_SCOPE = 'monthly-report:config'
const PAYLOAD_SCOPE = 'monthly-report:payload'
const CHECKPOINT_SCOPE_PREFIX = 'monthly-report:checkpoint:'

function defaultTargetMonth(): string {
  const d = new Date()
  d.setMonth(d.getMonth() - 1)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

const targetDate = ref(`${defaultTargetMonth()}-01`)
const targetMonth = computed(() =>
  /^\d{4}-\d{2}/.test(targetDate.value) ? targetDate.value.slice(0, 7) : defaultTargetMonth(),
)
const serviceUrl = ref('http://43.138.138.200:8098')
const selectedDirector = ref<'全部' | MonthlyDirector>('全部')
const searchKeyword = ref('')
const serviceStatus = ref<'idle' | 'ok' | 'error'>('idle')
const serviceMessage = ref('')
const loadingData = ref(false)
const fetchingEasy = ref(false)
const easyProgressLabel = ref('')
const easyProgressDone = ref(0)
const easyProgressTotal = ref(0)
const easyRowsFetched = ref(0)
const easyElapsedMs = ref(0)
const easyWave = ref<1 | 2>(1)
const easyAutoRecovered = ref(0)
const easyRetryingCount = ref(0)
const easyTasks = ref<MonthlyEasyTaskSnapshot[]>([])
const showTaskBoard = ref(false)
const lastTaskDatasets = ref<Record<string, MonthlyEasyTaskData>>({})
const lastFetchModes = ref<CustomerMode[]>([])
const easyAbortController = ref<AbortController | null>(null)
const dualStatus = ref<DualSystemStatusSnapshot | null>(null)
const checkingDual = ref(false)
const lastDualCheckedAt = ref('')
const patchingTemplates = ref(false)

let dualInFlight: Promise<DualSystemStatusSnapshot | null> | null = null
let lastDualCheckMs = 0
let dualHeartbeatTimer: ReturnType<typeof setInterval> | null = null
let lastWalPersistMs = 0
let lastWalDoneTasks = -1
let walWriteInFlight: Promise<void> | null = null
let walPendingCheckpoint: MonthlyEasyWalCheckpoint | null = null

const resumableTaskKeys = computed(() => easyTasks.value.filter(t => t.status !== 'done').map(t => t.key))

const monthlyTopProgress = computed<TopProgress>(() => {
  if (fetchingEasy.value) {
    const total = Math.max(1, easyProgressTotal.value)
    const done = Math.min(total, easyProgressDone.value)
    const percent = Math.min(100, Math.round((done / total) * 100))
    const recoverySuffix = easyAutoRecovered.value > 0 ? ` · 已自动治愈 ${easyAutoRecovered.value} 项` : ''
    return {
      visible: true,
      mode: 'bar',
      status: 'running',
      done,
      total,
      percent,
      eta: '',
      elapsed: `${(easyElapsedMs.value / 1000).toFixed(1)}s`,
      label: easyWave.value === 2 ? '大客户月报 · 自动容灾补拉第 2 轮' : '大客户月报 · 双库流式取数',
      summary: `已完成 ${done}/${total} 项 · ${easyRowsFetched.value} 条${recoverySuffix}`,
      detail: easyProgressLabel.value,
    }
  }
  return { visible: false, done: 0, total: 0, percent: 0, eta: '', status: 'idle', label: '', summary: '', detail: '' }
})

useTopProgress(monthlyTopProgress, computed(() => props.isActive))
const statusMessage = ref('')
const errorMessage = ref('')

const rawPayload = ref<MonthlyReportPayload | null>(null)
const pinnedOverrides = ref<MonthlyPinnedOverrides>({})
const uploadedFiles = ref<Array<{ name: string; bytes: Uint8Array; size: number }>>([])
const patchResults = ref<MonthlyPatchedFileResult[]>([])
const patchedZipBytes = ref<Uint8Array | null>(null)
const activeDiffFile = ref<string>('')
const currentPage = ref(1)
const PAGE_SIZE = 50
const tableHost = ref<HTMLElement | null>(null)
const fileInputRef = ref<HTMLInputElement | null>(null)
const jsonInputRef = ref<HTMLInputElement | null>(null)

const effectivePayload = computed<MonthlyReportPayload | null>(() => {
  if (!rawPayload.value) return null
  return applyMonthlyPinnedOverrides(rawPayload.value, pinnedOverrides.value)
})

const directorOptions = [
  { value: '全部', label: '全部总监（51 家）' },
  ...MONTHLY_DIRECTORS.map(d => ({ value: d, label: d })),
]

interface DisplayRow {
  director: string
  customer: string
  db: string
  certMode: string
  app: string
  oa: string
  auth: string
  rate: string
  rej: string
  rev: string
  pct: string
  overseas: string
  entrustCn: string
  entrustOther: string
  draftAvg: string
  replyAvg: string
  pinned: boolean
}

const filteredRows = computed<DisplayRow[]>(() => {
  const payload = effectivePayload.value
  const kw = searchKeyword.value.trim().toLowerCase()
  const catalogMap = new Map(MONTHLY_CUSTOMER_CATALOG.map(c => [c.name, c]))
  const rows: DisplayRow[] = []

  const names = payload
    ? [
        ...MONTHLY_CUSTOMER_CATALOG.map(c => c.name),
        ...Object.keys(payload.customers).filter(n => !catalogMap.has(n)),
      ]
    : MONTHLY_CUSTOMER_CATALOG.map(c => c.name)

  for (const name of names) {
    const cat = catalogMap.get(name)
    const dir = cat?.director ?? '-'
    if (selectedDirector.value !== '全部' && dir !== selectedDirector.value) continue
    if (kw && !name.toLowerCase().includes(kw) && !dir.toLowerCase().includes(kw)) continue
    const m = payload?.customers[name] ?? emptyMonthlyCustomerMetrics()
    const rate = payload ? computeInventionGrantRate(m) : null
    const draftVals = [m.撰写初稿.发明, m.撰写初稿.实用新型, m.撰写初稿.外观设计].map(v => (v !== undefined ? String(v) : '-'))
    const oaAvg = m.答复初稿OA.发明 ?? m.答复初稿OA.实用新型 ?? m.答复初稿OA.外观设计
    const revAvg = m.答复初稿复审.发明 ?? m.答复初稿复审.实用新型 ?? m.答复初稿复审.外观设计
    rows.push({
      director: dir,
      customer: name,
      db: cat?.db ?? '-',
      certMode: cat?.certMode === 'cert' ? '下证书' : '登记',
      app: payload ? `${m.申请[0]}/${m.申请[1]}/${m.申请[2]}` : '-',
      oa: payload ? `${m.OA[0]}/${m.OA[1]}/${m.OA[2]}` : '-',
      auth: payload ? `${m.授权[0]}/${m.授权[1]}/${m.授权[2]}` : '-',
      rate: rate === null ? '-' : `${(rate * 100).toFixed(1)}%`,
      rej: payload ? `${m.驳回[0]}/${m.驳回[1]}/${m.驳回[2]}` : '-',
      rev: payload ? String(m.复审[0]) : '-',
      pct: payload ? String(m.PCT[0]) : '-',
      overseas: payload ? String(m.海外[0]) : '-',
      entrustCn: payload ? `${m.委CN[0]}/${m.委CN[1]}/${m.委CN[2]}` : '-',
      entrustOther: payload ? `PCT:${m.委WO全} / 外:${m.委涉外全}` : '-',
      draftAvg: payload ? draftVals.join('/') : '-',
      replyAvg: payload ? `OA:${oaAvg ?? '-'} / 复:${revAvg ?? '-'}` : '-',
      pinned: Boolean(pinnedOverrides.value[name]),
    })
  }
  return rows
})

const totalPages = computed(() => Math.max(1, Math.ceil(filteredRows.value.length / PAGE_SIZE)))
const pagedRows = computed(() => {
  const safe = Math.min(Math.max(1, currentPage.value), totalPages.value)
  const start = (safe - 1) * PAGE_SIZE
  return filteredRows.value.slice(start, start + PAGE_SIZE)
})

watch([selectedDirector, searchKeyword], () => {
  currentPage.value = 1
})

const { colWidths, tableStyle } = useFitColumns({
  host: tableHost,
  autoMode: true,
  noHorizontalScroll: true,
  watchSource: () => [filteredRows.value, currentPage.value] as const,
  columns: (ctx): FitColumnDefinition[] => {
    const custs = filteredRows.value.map(r => r.customer)
    return [
      { title: '总监', values: filteredRows.value.map(r => r.director) },
      { title: '客户', values: custs, mode: 'lock', fixedWidth: Math.ceil(ctx.measure('客户', custs, 'lock').content) + 14 },
      { title: '库', values: filteredRows.value.map(r => r.db) },
      { title: '授权口径', values: filteredRows.value.map(r => r.certMode) },
      { title: '申请(发/实/外)', values: filteredRows.value.map(r => r.app) },
      { title: 'OA(发/实/外)', values: filteredRows.value.map(r => r.oa) },
      { title: '授权(发/实/外)', values: filteredRows.value.map(r => r.auth) },
      { title: '发明授权率', values: filteredRows.value.map(r => r.rate) },
      { title: '驳回(发/实/外)', values: filteredRows.value.map(r => r.rej) },
      { title: '复审/PCT/海外', values: filteredRows.value.map(r => `${r.rev}/${r.pct}/${r.overseas}`) },
      { title: '委案CN(发/实/外)', values: filteredRows.value.map(r => r.entrustCn) },
      { title: '委案PCT/涉外', values: filteredRows.value.map(r => r.entrustOther) },
      { title: '撰写均值(天)', values: filteredRows.value.map(r => r.draftAvg) },
      { title: '答复均值(天)', values: filteredRows.value.map(r => r.replyAvg) },
    ]
  },
})

async function persistConfig(): Promise<void> {
  try {
    await recovery.put('workflow-desk', CONFIG_SCOPE, {
      serviceUrl: serviceUrl.value,
      targetDate: targetDate.value,
      targetMonth: targetMonth.value,
      pinnedOverrides: pinnedOverrides.value,
    })
  } catch {
    // ignore WAL errors
  }
}

async function persistPayload(): Promise<void> {
  if (!rawPayload.value) return
  try {
    await recovery.put('workflow-desk', PAYLOAD_SCOPE, JSON.parse(JSON.stringify(rawPayload.value)))
  } catch {
    // ignore WAL errors
  }
}

function flushWalCheckpoint(checkpoint: MonthlyEasyWalCheckpoint): Promise<void> {
  walPendingCheckpoint = checkpoint
  if (walWriteInFlight) return walWriteInFlight
  walWriteInFlight = (async () => {
    while (walPendingCheckpoint) {
      const next = walPendingCheckpoint
      walPendingCheckpoint = null
      try {
        await recovery.put('workflow-desk', `${CHECKPOINT_SCOPE_PREFIX}${next.month}`, next)
      } catch {
        // ignore WAL errors
      }
    }
  })().finally(() => {
    walWriteInFlight = null
  })
  return walWriteInFlight
}

async function restoreMonthCheckpoint(month: string): Promise<boolean> {
  try {
    const raw = await recovery.get('workflow-desk', `${CHECKPOINT_SCOPE_PREFIX}${month}`)
    const restored = restoreMonthlyWalCheckpoint(raw)
    if (!restored) return false
    rawPayload.value = restored.payload
    easyTasks.value = restored.checkpoint.tasks
    lastTaskDatasets.value = restored.checkpoint.datasetsByTask
    lastFetchModes.value = restored.checkpoint.modes
    easyAutoRecovered.value = restored.checkpoint.autoRecoveredCount
    easyElapsedMs.value = restored.checkpoint.elapsedMs
    const doneCount = restored.checkpoint.tasks.filter(t => t.status === 'done').length
    const totalCount = restored.checkpoint.tasks.length
    easyProgressDone.value = doneCount
    easyProgressTotal.value = totalCount
    easyRowsFetched.value = restored.checkpoint.tasks.reduce((sum, t) => sum + t.rowsFetched, 0)
    if (restored.resumableKeys.length > 0) {
      easyProgressLabel.value = `WAL 断点已恢复（${doneCount}/${totalCount} 项已完成，剩余 ${restored.resumableKeys.length} 项可续传）`
      statusMessage.value = `已从 WAL 恢复 ${month} 取数断点（已完成 ${doneCount}/${totalCount} 项，剩余 ${restored.resumableKeys.length} 项可点击「断点续传」继续）。`
    } else {
      easyProgressLabel.value = `已完成 ${month} 全量拉取（${totalCount}/${totalCount} 项）`
      statusMessage.value = `已从 WAL 恢复 ${month} 完整月报数据（${totalCount}/${totalCount} 项，共 ${easyRowsFetched.value} 条明细）。`
    }
    return true
  } catch {
    return false
  }
}

function handleWindowFocusOrVisible(): void {
  if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
  void refreshDualStatus({ silent: true })
}

onMounted(async () => {
  void refreshDualStatus({ force: true })
  if (typeof window !== 'undefined') {
    window.addEventListener('focus', handleWindowFocusOrVisible)
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleWindowFocusOrVisible)
  }
  dualHeartbeatTimer = setInterval(() => {
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
    if (fetchingEasy.value) return
    void refreshDualStatus({ silent: true })
  }, 20_000)

  try {
    const cfg = await recovery.get('workflow-desk', CONFIG_SCOPE) as Record<string, unknown> | null
    if (cfg) {
      if (typeof cfg.serviceUrl === 'string' && cfg.serviceUrl) serviceUrl.value = cfg.serviceUrl
      if (typeof cfg.targetDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(cfg.targetDate)) {
        targetDate.value = cfg.targetDate
      } else if (typeof cfg.targetMonth === 'string' && /^\d{4}-\d{2}$/.test(cfg.targetMonth)) {
        targetDate.value = `${cfg.targetMonth}-01`
      }
      if (cfg.pinnedOverrides && typeof cfg.pinnedOverrides === 'object') {
        pinnedOverrides.value = cfg.pinnedOverrides as MonthlyPinnedOverrides
      }
    }
    const restored = await restoreMonthCheckpoint(targetMonth.value)
    if (!restored) {
      const saved = await recovery.get('workflow-desk', PAYLOAD_SCOPE) as MonthlyReportPayload | null
      if (saved && saved.version === 1 && saved.customers) {
        rawPayload.value = saved
        statusMessage.value = `已从本地 WAL 恢复 ${saved.month} 月报数据（${Object.keys(saved.customers).length} 家客户）`
      }
    }
  } catch {
    // ignore restore errors
  }
})

onBeforeUnmount(() => {
  if (typeof window !== 'undefined') {
    window.removeEventListener('focus', handleWindowFocusOrVisible)
  }
  if (typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', handleWindowFocusOrVisible)
  }
  if (dualHeartbeatTimer) {
    clearInterval(dualHeartbeatTimer)
    dualHeartbeatTimer = null
  }
  if (fetchingEasy.value && easyTasks.value.length) {
    void flushWalCheckpoint(
      serializeMonthlyWalCheckpoint(targetMonth.value, lastFetchModes.value, {
        tasks: easyTasks.value,
        datasetsByTask: lastTaskDatasets.value,
        elapsedMs: easyElapsedMs.value,
        autoRecoveredCount: easyAutoRecovered.value,
      }),
    )
  }
  easyAbortController.value?.abort()
})

watch([serviceUrl, targetDate], () => {
  void persistConfig()
})

watch(targetMonth, (newMonth, oldMonth) => {
  if (!newMonth || newMonth === oldMonth || fetchingEasy.value) return
  easyTasks.value = []
  lastTaskDatasets.value = {}
  void restoreMonthCheckpoint(newMonth)
})

async function refreshDualStatus(opts?: { silent?: boolean; force?: boolean }): Promise<DualSystemStatusSnapshot | null> {
  const now = Date.now()
  if (!opts?.force && now - lastDualCheckMs < 2500 && dualStatus.value) {
    return dualStatus.value
  }
  if (dualInFlight) return dualInFlight
  if (!opts?.silent) checkingDual.value = true
  dualInFlight = (async () => {
    try {
      const snap = await checkDualEasySystems()
      dualStatus.value = snap
      lastDualCheckMs = Date.now()
      const d = new Date()
      lastDualCheckedAt.value = [d.getHours(), d.getMinutes(), d.getSeconds()]
        .map(n => String(n).padStart(2, '0'))
        .join(':')
      return snap
    } catch {
      if (!opts?.silent) dualStatus.value = null
      return null
    } finally {
      checkingDual.value = false
      dualInFlight = null
    }
  })()
  return dualInFlight
}

async function openEasyPoolLogin(mode: CustomerMode): Promise<void> {
  await openDualEasyLogin(mode)
}

function cancelEasyFetch(): void {
  easyAbortController.value?.abort()
}

function applyStreamUpdate(update: MonthlyEasyStreamUpdate, forceWal = false): void {
  rawPayload.value = update.payload
  easyTasks.value = update.tasks
  lastTaskDatasets.value = update.datasetsByTask
  easyProgressLabel.value = update.activeLabel
  easyProgressDone.value = update.doneTasks + update.failedTasks
  easyProgressTotal.value = update.totalTasks
  easyRowsFetched.value = update.totalRowsFetched
  easyElapsedMs.value = update.elapsedMs
  easyWave.value = update.wave
  easyAutoRecovered.value = update.autoRecoveredCount
  easyRetryingCount.value = update.retryingCount
  const now = Date.now()
  if (forceWal || update.doneTasks !== lastWalDoneTasks || now - lastWalPersistMs >= 1000) {
    lastWalPersistMs = now
    lastWalDoneTasks = update.doneTasks
    void persistPayload()
    void flushWalCheckpoint(
      serializeMonthlyWalCheckpoint(targetMonth.value, lastFetchModes.value, update),
    )
  }
}

import { executeWorkflowAction } from '../../workflow/runtime/execution-runtime'

function opaqueMonthlyOpId(prefix: string, seed: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return `${prefix}_${(h >>> 0).toString(16).padStart(8, '0')}`
}

async function executeEasyPipeline(onlyTaskKeys?: string[]): Promise<void> {
  await executeWorkflowAction({
    workflowId: 'monthlyReport',
    completionMode: 'explicit',
    action: async handle => {
      const prevDoneKeys = new Set(easyTasks.value.filter(t => t.status === 'done').map(t => t.key))
      await executeEasyPipelineInner(onlyTaskKeys)
      const newlyDoneTasks = easyTasks.value.filter(t => t.status === 'done' && !prevDoneKeys.has(t.key))
      for (const task of newlyDoneTasks) {
        handle.recordResult({
          metricId: 'monthly_data_task',
          status: 'verified',
          count: 1,
          operationId: opaqueMonthlyOpId('mr_task', `${handle.context.runId}:${targetMonth.value}:${task.key}`),
        })
      }
      if (errorMessage.value && newlyDoneTasks.length > 0) {
        handle.complete({ status: 'partial_success' })
      } else if (errorMessage.value) {
        handle.fail(new Error(errorMessage.value))
      } else if (newlyDoneTasks.length > 0) {
        handle.complete({ status: 'success' })
      } else {
        handle.complete({ status: 'no_op' })
      }
    },
  })
}

async function executeEasyPipelineInner(onlyTaskKeys?: string[]): Promise<void> {
  if (fetchingEasy.value || loadingData.value) return
  errorMessage.value = ''
  statusMessage.value = ''
  const snap = await refreshDualStatus({ force: true })
  const modes: CustomerMode[] = []
  if (snap?.large?.ready) modes.push('large')
  if (snap?.sme?.ready) modes.push('sme')
  if (!modes.length) {
    errorMessage.value = '未检测到已登录的 EASY 网页会话，请先登录「大客户池 (183.36.43.66:88)」或「中小客户池 (183.36.43.44:88)」。'
    return
  }

  const controller = new AbortController()
  easyAbortController.value = controller
  fetchingEasy.value = true
  lastFetchModes.value = modes
  lastWalDoneTasks = -1
  if (!onlyTaskKeys?.length) {
    easyProgressDone.value = 0
    easyProgressTotal.value = 1
    easyRowsFetched.value = 0
    easyElapsedMs.value = 0
    easyWave.value = 1
    easyAutoRecovered.value = 0
    easyRetryingCount.value = 0
    easyTasks.value = []
    lastTaskDatasets.value = {}
    try {
      await recovery.forget('workflow-desk', `${CHECKPOINT_SCOPE_PREFIX}${targetMonth.value}`)
    } catch {
      // ignore
    }
  }
  easyProgressLabel.value = onlyTaskKeys?.length
    ? `正在断点续传 ${onlyTaskKeys.length} 个未完成任务…`
    : '正在并行启动双库流式取数…'

  try {
    const finalUpdate = await runMonthlyEasyPipeline({
      month: targetMonth.value.trim(),
      modes,
      signal: controller.signal,
      bridgeFactory: mode => createWorkflowBridge('monthly-report', mode),
      ...(onlyTaskKeys?.length ? { onlyTaskKeys, existingDatasetsByTask: lastTaskDatasets.value } : {}),
      onStreamUpdate: u => applyStreamUpdate(u, false),
    })
    applyStreamUpdate(finalUpdate, true)
    await persistPayload()
    await flushWalCheckpoint(serializeMonthlyWalCheckpoint(targetMonth.value, modes, finalUpdate))

    if (controller.signal.aborted) {
      statusMessage.value = `已暂停取数并保存 WAL 断点（已完成 ${finalUpdate.doneTasks}/${finalUpdate.totalTasks} 项），刷新页面后仍可点击「断点续传」继续。`
      return
    }

    const poolHint = modes.length === 2
      ? '双库（IPEasy-D + IPEasy-X）'
      : modes[0] === 'large'
        ? '大客户池（IPEasy-D，阿维塔/菲亚兰德需同时登录中小客户池）'
        : '中小客户池（IPEasy-X，大客户需同时登录大客户池）'

    if (finalUpdate.failedTasks > 0) {
      showTaskBoard.value = true
      const firstFailed = finalUpdate.tasks.find(t => t.status === 'failed')
      const hasAuthErr = finalUpdate.tasks.some(t => t.status === 'failed' && t.authExpired)
      const errDetail = firstFailed?.error ? `（示例原因：${firstFailed.error}）` : ''
      errorMessage.value = hasAuthErr
        ? `部分任务因会话失效中止（成功 ${finalUpdate.doneTasks}/${finalUpdate.totalTasks}），断点已存入 WAL，重新登录后点击「断点续传」即可${errDetail}。`
        : `已完成两轮容灾拉取（成功 ${finalUpdate.doneTasks}/${finalUpdate.totalTasks}，自动治愈 ${finalUpdate.autoRecoveredCount} 项），断点已保护，可点击「断点续传」增量补全${errDetail}。`
    } else {
      const recoveryHint = finalUpdate.autoRecoveredCount > 0 ? `，自动容灾治愈 ${finalUpdate.autoRecoveredCount} 项` : ''
      statusMessage.value = `已完成 ${finalUpdate.payload.month} EASY 双库流式取数（${poolHint}，共拉取 ${finalUpdate.totalRowsFetched} 条明细${recoveryHint}，耗时 ${(finalUpdate.elapsedMs / 1000).toFixed(1)}s）。`
    }
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : String(err)
  } finally {
    fetchingEasy.value = false
    easyAbortController.value = null
  }
}

async function fetchFromEasyWeb(): Promise<void> {
  await executeEasyPipeline()
}

async function resumeFromWalCheckpoint(): Promise<void> {
  if (!resumableTaskKeys.value.length) return
  await executeEasyPipeline([...resumableTaskKeys.value])
}

async function checkServiceHealth(): Promise<void> {
  serviceMessage.value = ''
  const base = serviceUrl.value.trim().replace(/\/+$/, '')
  if (!base) {
    serviceStatus.value = 'error'
    serviceMessage.value = '请先输入只读服务地址。'
    return
  }
  try {
    const resp = await fetch(`${base}/health`)
    const json = await resp.json() as { ok?: boolean; server?: string; driver?: string; error?: string }
    if (!resp.ok || !json.ok) {
      serviceStatus.value = 'error'
      serviceMessage.value = json.error || `HTTP ${resp.status}`
      return
    }
    serviceStatus.value = 'ok'
    serviceMessage.value = `已连通 ${json.server} (${json.driver})`
  } catch (err) {
    serviceStatus.value = 'error'
    serviceMessage.value = err instanceof Error ? err.message : '无法连接到只读服务'
  }
}

async function fetchMonthlyData(): Promise<void> {
  if (loadingData.value) return
  errorMessage.value = ''
  statusMessage.value = ''
  const base = serviceUrl.value.trim().replace(/\/+$/, '')
  if (!base) {
    errorMessage.value = '请先输入只读服务地址，或使用「导入 JSON」。'
    return
  }
  loadingData.value = true
  try {
    const resp = await fetch(`${base}/api/monthly-report?month=${encodeURIComponent(targetMonth.value.trim())}`)
    const json = await resp.json() as { ok?: boolean; data?: MonthlyReportPayload; error?: string }
    if (!resp.ok || !json.ok || !json.data) {
      throw new Error(json.error || `拉取失败 (HTTP ${resp.status})`)
    }
    rawPayload.value = json.data
    serviceStatus.value = 'ok'
    statusMessage.value = `已拉取 ${json.data.month} 月报数据（共 ${Object.keys(json.data.customers).length} 家客户 · ${json.data.source}）`
    await persistPayload()
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : String(err)
  } finally {
    loadingData.value = false
  }
}

function triggerJsonImport(): void {
  jsonInputRef.value?.click()
}

async function onJsonFileSelected(ev: Event): Promise<void> {
  const input = ev.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  errorMessage.value = ''
  try {
    const parsed = JSON.parse(await file.text()) as MonthlyReportPayload
    if (!parsed || !parsed.customers || typeof parsed.customers !== 'object') {
      throw new Error('JSON 格式无效：缺少 customers 字段')
    }
    rawPayload.value = {
      version: 1,
      month: parsed.month || targetMonth.value,
      generatedAt: parsed.generatedAt || new Date().toISOString(),
      source: parsed.source || `导入文件: ${file.name}`,
      customers: parsed.customers,
    }
    if (parsed.month && /^\d{4}-\d{2}$/.test(parsed.month)) {
      targetDate.value = `${parsed.month}-01`
    }
    statusMessage.value = `已导入 ${rawPayload.value.month} 离线月报 JSON（${Object.keys(rawPayload.value.customers).length} 家客户）`
    await persistPayload()
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : String(err)
  }
}

function exportCheckWorkbook(): void {
  if (!effectivePayload.value) return
  const rows = buildMonthlyReportExportRows(effectivePayload.value)
  const matrix: string[][] = [
    [...MONTHLY_REPORT_EXPORT_COLUMNS],
    ...rows.map(r => MONTHLY_REPORT_EXPORT_COLUMNS.map(col => r[col])),
  ]
  downloadXlsxRows(matrix, `大客户月度报表核对_${effectivePayload.value.month}.xlsx`)
}

function triggerTemplatePick(): void {
  fileInputRef.value?.click()
}

async function readPickedFiles(fileList: FileList | null): Promise<void> {
  if (!fileList?.length) return
  const next: Array<{ name: string; bytes: Uint8Array; size: number }> = []
  for (const f of Array.from(fileList)) {
    const buf = await f.arrayBuffer()
    next.push({ name: f.name, bytes: new Uint8Array(buf), size: f.size })
  }
  uploadedFiles.value = next
  patchResults.value = []
  patchedZipBytes.value = null
  activeDiffFile.value = ''
}

function onTemplateFilesSelected(ev: Event): void {
  const input = ev.target as HTMLInputElement
  void readPickedFiles(input.files)
  input.value = ''
}

function onDropTemplates(ev: DragEvent): void {
  ev.preventDefault()
  void readPickedFiles(ev.dataTransfer?.files ?? null)
}

async function runBatchPatchWithFiles(files: Array<{ name: string; bytes: Uint8Array }>, autoDownload = false): Promise<void> {
  if (patchingTemplates.value || !effectivePayload.value || !files.length) return
  await executeWorkflowAction({
    workflowId: 'monthlyReport',
    completionMode: 'explicit',
    action: async handle => {
      errorMessage.value = ''
      patchingTemplates.value = true
      try {
        const res = await batchPatchMonthlyTemplates(files, effectivePayload.value!)
        patchResults.value = res.results
        patchedZipBytes.value = res.zipBytes
        const firstMatched = res.results.find(r => r.diffs.length > 0)
        activeDiffFile.value = firstMatched?.filename ?? res.results[0]?.filename ?? ''
        const matchedItems = res.results.filter(r => r.matched)
        matchedItems.forEach((_, idx) => {
          handle.recordResult({
            metricId: 'monthly_report_file',
            status: 'verified',
            count: 1,
            operationId: opaqueMonthlyOpId('mr_file', `${handle.context.runId}:${targetMonth.value}:${idx}`),
          })
        })
        const matchedCount = matchedItems.length
        const totalCells = res.results.reduce((sum, r) => sum + r.diffs.length, 0)
        statusMessage.value = `本地保真填表完成：成功匹配 ${matchedCount}/${res.results.length} 个模板文件，共写入 ${totalCells} 个单元格（嵌入图片与公式已保留）。`
        if (autoDownload) {
          downloadPatchedZip()
        }
        handle.complete({ status: matchedCount > 0 ? 'success' : 'no_op' })
      } catch (err) {
        errorMessage.value = err instanceof Error ? err.message : String(err)
        handle.fail(err)
      } finally {
        patchingTemplates.value = false
      }
    },
  })
}

async function runBatchPatch(): Promise<void> {
  await runBatchPatchWithFiles(uploadedFiles.value.map(f => ({ name: f.name, bytes: f.bytes })), false)
}

async function runBuiltinTemplateExport(): Promise<void> {
  if (patchingTemplates.value || !effectivePayload.value) return
  errorMessage.value = ''
  try {
    const templateUrl = globalThis.chrome?.runtime?.getURL?.('templates/monthly-report-templates.zip')
      ?? '/templates/monthly-report-templates.zip'
    const resp = await fetch(templateUrl)
    if (!resp.ok) {
      throw new Error(`加载内置模板失败 (HTTP ${resp.status})`)
    }
    const bytes = new Uint8Array(await resp.arrayBuffer())
    await runBatchPatchWithFiles([{ name: 'monthly-report-templates.zip', bytes }], true)
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : String(err)
  }
}

function downloadPatchedZip(): void {
  if (!patchedZipBytes.value || !effectivePayload.value) return
  const blob = new Blob([new Uint8Array(patchedZipBytes.value)], { type: 'application/zip' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `大客户月度报表成品_${effectivePayload.value.month}.zip`
  a.click()
  URL.revokeObjectURL(url)
}

const activeDiffRows = computed(() => {
  const hit = patchResults.value.find(r => r.filename === activeDiffFile.value)
  return hit?.diffs ?? []
})

function recognizeHint(name: string): string {
  if (/\.zip$/i.test(name)) return 'ZIP 压缩包（自动展开内部 .xlsx）'
  const dir = isDirectorSummaryFilename(name)
  if (dir) return `总监汇总表 · ${dir}`
  return `客户单表 · ${normalizeMonthlyCustomerName(name)}`
}
</script>

<template>
  <section class="monthly-report-page">
    <header v-if="!embedded" class="mr-header">
      <button type="button" class="ghost" @click="emit('back')">← 返回</button>
      <h1>大客户月度报表</h1>
    </header>

    <div class="mr-card">
      <div class="mr-dual-bar">
        <div class="mr-dual-badges">
          <span
            class="mr-badge"
            :class="dualStatus?.large?.ready ? 'is-online' : 'is-offline'"
            :title="dualStatus?.large?.message || ''"
          >
            大客户池 IPEasy-D：{{ dualStatus?.large?.ready ? `在线 (${dualStatus.large.displayName || dualStatus.large.loginName || '已登录'})` : '未登录' }}
          </span>
          <button v-if="!dualStatus?.large?.ready" type="button" class="ghost mr-mini-btn" @click="openEasyPoolLogin('large')">
            去登录大客户池
          </button>
          <span
            class="mr-badge"
            :class="dualStatus?.sme?.ready ? 'is-online' : 'is-offline'"
            :title="dualStatus?.sme?.message || ''"
          >
            中小客户池 IPEasy-X：{{ dualStatus?.sme?.ready ? `在线 (${dualStatus.sme.displayName || dualStatus.sme.loginName || '已登录'})` : '未登录' }}
          </span>
          <button v-if="!dualStatus?.sme?.ready" type="button" class="ghost mr-mini-btn" @click="openEasyPoolLogin('sme')">
            去登录中小客户池
          </button>
          <button type="button" class="ghost mr-mini-btn" :disabled="checkingDual" @click="refreshDualStatus({ force: true })">
            {{ checkingDual ? '检测中…' : `刷新会话${lastDualCheckedAt ? ` (${lastDualCheckedAt})` : ''}` }}
          </button>
        </div>
        <div class="mr-actions">
          <button
            v-if="resumableTaskKeys.length && !fetchingEasy"
            type="button"
            class="solid"
            @click="resumeFromWalCheckpoint"
          >
            断点续传（剩余 {{ resumableTaskKeys.length }} 项）
          </button>
          <button
            type="button"
            :class="resumableTaskKeys.length && !fetchingEasy ? 'ghost' : 'solid'"
            :disabled="fetchingEasy || loadingData"
            @click="fetchFromEasyWeb"
          >
            {{ fetchingEasy ? '双库流式取数中…' : resumableTaskKeys.length ? '全量重拉（覆盖断点）' : '从 EASY 网页直连取数（无需 SQL）' }}
          </button>
          <button v-if="fetchingEasy" type="button" class="ghost" @click="cancelEasyFetch">取消取数</button>
        </div>
      </div>

      <div v-if="easyTasks.length" class="mr-progress-wrap">
        <div class="mr-progress-head">
          <span>
            {{ easyProgressLabel }}
            <template v-if="easyWave === 2"> · 自动容灾补拉第 2 轮</template>
            <template v-if="easyAutoRecovered > 0">（已自动治愈 {{ easyAutoRecovered }} 项）</template>
          </span>
          <span>
            任务 {{ easyProgressDone }}/{{ easyProgressTotal }} · 明细 {{ easyRowsFetched }} 条 · {{ (easyElapsedMs / 1000).toFixed(1) }}s
            <button type="button" class="mr-link-btn" @click="showTaskBoard = !showTaskBoard">
              {{ showTaskBoard ? '收起流水线明细' : '展开流水线明细' }}
            </button>
          </span>
        </div>
        <div v-if="showTaskBoard && easyTasks.length" class="mr-task-grid">
          <span
            v-for="t in easyTasks"
            :key="t.key"
            class="mr-task-pill"
            :class="`is-${t.status}`"
            :title="t.error || `${t.label}: ${t.pagesDone}/${t.pagesTotal} 页 (${t.rowsFetched} 条)`"
          >
            {{ t.label }}
            <template v-if="t.status === 'running'">({{ t.pagesDone }}/{{ t.pagesTotal }}页)</template>
            <template v-else-if="t.status === 'done'">· {{ t.rowsFetched }}条</template>
            <template v-else-if="t.status === 'failed'">· 失败</template>
          </span>
        </div>
      </div>

      <div class="mr-toolbar">
        <label class="mr-field">
          <span>目标月份（{{ targetMonth }}）</span>
          <WDatePicker v-model="targetDate" placeholder="选择统计月份内任意日期" />
        </label>
        <label class="mr-field mr-field-grow">
          <span>只读 SQL 服务地址（可选备用：公网 FRP 或局域网 192.168.7.197:18790）</span>
          <input v-model="serviceUrl" type="text" class="mr-input" placeholder="http://43.138.138.200:8098">
        </label>
        <div class="mr-actions">
          <button type="button" class="ghost" @click="checkServiceHealth">检测 SQL 连通</button>
          <button type="button" class="ghost" :disabled="loadingData || fetchingEasy" @click="fetchMonthlyData">
            {{ loadingData ? '正在拉取…' : '从 SQL 服务取数' }}
          </button>
          <button type="button" class="ghost" @click="triggerJsonImport">导入 JSON</button>
          <input ref="jsonInputRef" type="file" accept=".json" hidden @change="onJsonFileSelected">
        </div>
      </div>

      <p v-if="serviceMessage" class="mr-hint" :class="serviceStatus === 'error' ? 'is-err' : 'is-ok'">
        {{ serviceMessage }}
      </p>
      <p v-if="errorMessage" class="mr-banner is-err">{{ errorMessage }}</p>
      <p v-else-if="statusMessage" class="mr-banner is-ok">{{ statusMessage }}</p>

      <div class="mr-filter-row">
        <label class="mr-field">
          <span>总监筛选</span>
          <ThemeSelect v-model="selectedDirector" :options="directorOptions" aria-label="总监筛选" />
        </label>
        <label class="mr-field mr-field-grow">
          <span>搜索客户</span>
          <input v-model="searchKeyword" type="text" class="mr-input" placeholder="输入客户名或总监姓名筛选…">
        </label>
        <div class="mr-actions">
          <button type="button" class="ghost" :disabled="!effectivePayload" @click="exportCheckWorkbook">
            导出全量核对表 (.xlsx)
          </button>
        </div>
      </div>

      <div ref="tableHost" class="mr-table-wrap">
        <table class="mr-table" :style="tableStyle">
          <colgroup>
            <col v-for="(w, i) in colWidths" :key="i" :style="{ width: w + 'px' }">
          </colgroup>
          <thead>
            <tr>
              <th>总监</th>
              <th>客户</th>
              <th>库</th>
              <th>授权口径</th>
              <th>申请(发/实/外)</th>
              <th>OA(发/实/外)</th>
              <th>授权(发/实/外)</th>
              <th>发明授权率</th>
              <th>驳回(发/实/外)</th>
              <th>复审/PCT/海外</th>
              <th>委案CN(发/实/外)</th>
              <th>委案PCT/涉外</th>
              <th>撰写均值(天)</th>
              <th>答复均值(天)</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in pagedRows" :key="row.customer">
              <td v-hint.clip="row.director">{{ row.director }}</td>
              <td class="col-no-clip" v-hint.clip="row.customer"><strong>{{ row.customer }}</strong></td>
              <td v-hint.clip="row.db">{{ row.db }}</td>
              <td v-hint.clip="row.certMode">{{ row.certMode }}</td>
              <td v-hint.clip="row.app">{{ row.app }}</td>
              <td v-hint.clip="row.oa">{{ row.oa }}</td>
              <td v-hint.clip="row.auth">{{ row.auth }}</td>
              <td v-hint.clip="row.rate">{{ row.rate }}</td>
              <td v-hint.clip="row.rej">{{ row.rej }}</td>
              <td v-hint.clip="`${row.rev}/${row.pct}/${row.overseas}`">{{ row.rev }}/{{ row.pct }}/{{ row.overseas }}</td>
              <td v-hint.clip="row.entrustCn">{{ row.entrustCn }}</td>
              <td v-hint.clip="row.entrustOther">{{ row.entrustOther }}</td>
              <td v-hint.clip="row.draftAvg">{{ row.draftAvg }}</td>
              <td v-hint.clip="row.replyAvg">{{ row.replyAvg }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div class="mr-pagination">
        <span>共 {{ filteredRows.length }} 家客户 · 第 {{ currentPage }} / {{ totalPages }} 页</span>
        <div class="mr-page-btns">
          <button type="button" class="ghost" :disabled="currentPage <= 1" @click="currentPage = 1">首页</button>
          <button type="button" class="ghost" :disabled="currentPage <= 1" @click="currentPage -= 1">上一页</button>
          <button type="button" class="ghost" :disabled="currentPage >= totalPages" @click="currentPage += 1">下一页</button>
          <button type="button" class="ghost" :disabled="currentPage >= totalPages" @click="currentPage = totalPages">末页</button>
        </div>
      </div>
    </div>

    <div class="mr-card">
      <div class="mr-section-head">
        <h2>2. 本地模板保真填表（已内置 55 份底板，免上传直出成品 ZIP）</h2>
        <div class="mr-actions">
          <button
            type="button"
            class="solid"
            :disabled="patchingTemplates || !effectivePayload"
            @click="runBuiltinTemplateExport"
          >
            {{ patchingTemplates ? '正在生成成品 ZIP…' : '一键使用内置模板生成并导出 (.zip)' }}
          </button>
          <button type="button" class="ghost" @click="triggerTemplatePick">上传自定义模板覆盖 (.xlsx / .zip)</button>
          <button
            v-if="uploadedFiles.length > 0"
            type="button"
            class="ghost"
            :disabled="patchingTemplates || !effectivePayload"
            @click="runBatchPatch"
          >
            {{ patchingTemplates ? '正在修补 XML…' : '使用已上传模板填表' }}
          </button>
          <button
            v-if="patchedZipBytes"
            type="button"
            class="ghost"
            @click="downloadPatchedZip"
          >
            重新下载成品 ZIP
          </button>
          <input ref="fileInputRef" type="file" multiple accept=".xlsx,.zip" hidden @change="onTemplateFilesSelected">
        </div>
      </div>

      <div class="mr-dropzone" @dragover.prevent @drop="onDropTemplates">
        <p>已内置 4 位总监 × 51 家客户共 55 份官方底板；取数后直接点击上方「一键使用内置模板生成并导出 (.zip)」即可。如需临时替换底板，也可将 `.zip` 或 `.xlsx` 拖放到此处。</p>
        <ul v-if="uploadedFiles.length" class="mr-file-list">
          <li v-for="f in uploadedFiles" :key="f.name">
            <strong>{{ f.name }}</strong>
            <span>{{ recognizeHint(f.name) }} · {{ Math.round(f.size / 1024) }} KB</span>
          </li>
        </ul>
      </div>

      <div v-if="patchResults.length" class="mr-diff-panel">
        <div class="mr-diff-files">
          <button
            v-for="r in patchResults"
            :key="r.filename"
            type="button"
            class="mr-file-pill"
            :class="{ active: activeDiffFile === r.filename, warn: !r.matched }"
            @click="activeDiffFile = r.filename"
          >
            {{ r.outputFilename }}（{{ r.matched ? `${r.diffs.length} 格` : '跳过' }}）
          </button>
        </div>
        <div v-if="activeDiffRows.length" class="mr-diff-table-wrap">
          <table class="mr-diff-table">
            <thead>
              <tr>
                <th>Sheet</th>
                <th>单元格</th>
                <th>指标</th>
                <th>原值</th>
                <th>新值</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(d, idx) in activeDiffRows" :key="d.sheet + d.cellRef + idx">
                <td>{{ d.sheet }}</td>
                <td>{{ d.cellRef }}</td>
                <td>{{ d.label }}</td>
                <td>{{ d.oldValue || '-' }}</td>
                <td><strong>{{ d.newValue }}</strong></td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.monthly-report-page { display: flex; flex-direction: column; gap: 16px; }
.mr-card { background: var(--panel, #fff); border: 1px solid rgba(236, 72, 153, 0.16); border-radius: 14px; padding: 16px; display: flex; flex-direction: column; gap: 12px; }
.mr-dual-bar { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: space-between; padding: 10px 12px; border-radius: 10px; background: #fff8fb; border: 1px solid rgba(236, 72, 153, 0.14); }
.mr-dual-badges { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.mr-badge { font-size: 12px; padding: 4px 10px; border-radius: 999px; font-weight: 500; }
.mr-badge.is-online { background: #ecfdf5; color: #047857; }
.mr-badge.is-offline { background: #fff1f2; color: #be123c; }
.mr-mini-btn { height: 28px; padding: 0 10px; font-size: 12px; }
.mr-progress-wrap { display: flex; flex-direction: column; gap: 6px; padding: 8px 12px; border-radius: 8px; background: #fdf2f8; }
.mr-progress-head { display: flex; flex-wrap: wrap; gap: 8px; justify-content: space-between; align-items: center; font-size: 12px; color: #831843; }
.mr-progress-track { height: 6px; border-radius: 999px; background: rgba(236, 72, 153, 0.18); overflow: hidden; }
.mr-progress-fill { height: 100%; background: #ec4899; transition: width 0.2s ease; }
.mr-retry-btn { border-color: #fb7185; color: #be123c; }
.mr-link-btn { background: transparent; border: none; color: #be185d; cursor: pointer; font-size: 12px; text-decoration: underline; margin-left: 8px; padding: 0; }
.mr-task-grid { display: flex; flex-wrap: wrap; gap: 6px; padding-top: 4px; }
.mr-task-pill { font-size: 11px; padding: 2px 8px; border-radius: 999px; border: 1px solid #e2e8f0; background: #fff; color: #64748b; }
.mr-task-pill.is-running { border-color: #f472b6; color: #be185d; background: #fff1f2; }
.mr-task-pill.is-done { border-color: #a7f3d0; color: #047857; background: #ecfdf5; }
.mr-task-pill.is-failed { border-color: #fda4af; color: #be123c; background: #fff1f2; font-weight: 600; }
.mr-toolbar, .mr-filter-row, .mr-section-head { display: flex; flex-wrap: wrap; gap: 12px; align-items: flex-end; justify-content: space-between; }
.mr-field { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: #64748b; }
.mr-field-grow { flex: 1; min-width: 240px; }
.mr-input { height: 34px; padding: 0 10px; border: 1px solid #e2e8f0; border-radius: 8px; font-size: 13px; background: #fff; }
.mr-month { width: 150px; }
.mr-actions { display: flex; gap: 8px; flex-wrap: wrap; }
.mr-hint, .mr-banner { margin: 0; font-size: 12px; padding: 8px 12px; border-radius: 8px; }
.mr-hint.is-ok, .mr-banner.is-ok { background: #ecfdf5; color: #047857; }
.mr-hint.is-err, .mr-banner.is-err { background: #fff1f2; color: #be123c; }
.mr-table-wrap { width: 100%; overflow: hidden; border: 1px solid #f1f5f9; border-radius: 10px; }
.mr-table { border-collapse: collapse; font-size: 12px; table-layout: fixed; }
.mr-table th, .mr-table td { padding: 7px 8px; border-bottom: 1px solid #f1f5f9; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; text-align: left; }
.mr-table th { background: #fdf2f8; color: #831843; font-weight: 600; }
.col-no-clip { text-overflow: clip; }
.mr-pagination { display: flex; justify-content: space-between; align-items: center; font-size: 12px; color: #64748b; }
.mr-page-btns { display: flex; gap: 6px; }
.mr-dropzone { border: 1.5px dashed #f472b6; border-radius: 10px; padding: 14px; background: #fff8fb; font-size: 13px; color: #475569; }
.mr-file-list { margin: 8px 0 0; padding-left: 18px; display: flex; flex-direction: column; gap: 4px; }
.mr-file-list li { display: flex; gap: 10px; align-items: center; font-size: 12px; }
.mr-diff-files { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 10px; }
.mr-file-pill { border: 1px solid #e2e8f0; background: #fff; border-radius: 999px; padding: 4px 10px; font-size: 12px; cursor: pointer; }
.mr-file-pill.active { background: #ec4899; color: #fff; border-color: #ec4899; }
.mr-file-pill.warn { border-color: #fda4af; color: #be123c; }
.mr-diff-table-wrap { max-height: 260px; overflow: auto; border: 1px solid #f1f5f9; border-radius: 8px; }
.mr-diff-table { width: 100%; border-collapse: collapse; font-size: 12px; }
.mr-diff-table th, .mr-diff-table td { padding: 6px 10px; border-bottom: 1px solid #f1f5f9; text-align: left; }
</style>

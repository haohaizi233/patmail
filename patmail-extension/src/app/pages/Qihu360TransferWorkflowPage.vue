<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import ThemeSelect from '../../shell/components/ThemeSelect.vue'
import WDatePicker from '../../shell/components/WDatePicker.vue'
import { FILE_SEARCH_TIMEOUT_MS, type FileSearchTimeoutMs } from '../../api/file-search-params'
import type { PatentFile } from '../../api/file-search-types'
import {
  downloadEasyPdfBytes,
  fetchDesignBriefTextFromEasy,
  isPdfBytes,
  lookup360FilePublicationNo,
} from '../../api/qihu360-easy-pdf'
import {
  check360IpmsSession,
  lookup360CaseByManagerNo,
  type Qihu360SessionCheckResult,
} from '../../api/qihu360-ipms-client'
import {
  bytesToBase64,
  type Qihu360ExecResult,
} from '../../api/qihu360-ipms-executor'
import { downloadXlsxSheets } from '../../customer/xlsx-table'
import { createRecoveryClient } from '../../recovery/client'
import { scopeFromConnection } from '../../shared/connection'
import { MessageType, type MessageBridge } from '../../shared/message'
import { PermitPool } from '../../utils/permit-pool'
import { useTopProgress, type TopProgress } from '../composables/useTopProgress'
import { useWorkspace } from '../composables/useWorkspace'
import { confirmDialog } from '../dialog'
import { runPagedFetch, type PageFetchResult } from '../page-pool'
import { createWorkflowBridge } from '../services/full-page-bridge'
import { batchMarkEasyFilesCompleted } from '../services/easy-file-status-client'
import { execute360TaskViaWal } from '../services/qihu360-automation-client'
import {
  parseQihu360DeskSnapshot,
  qihu360DeskScope,
  type Qihu360DeskSnapshot,
} from '../../workflow/qihu360-recovery'
import {
  extract360TaskFieldsFromPdfText,
  extractPdfTextFromBytes,
  type Qihu360ParsedFields,
} from '../../workflow/qihu360-pdf-parser'
import {
  build360PlanSheets,
  classify360Files,
  default360UpdateStart,
  format360UploadFileName,
  numberToChineseRound,
  patentFileTo360Record,
  QIHU360_BRANCHES,
  QIHU360_DEFAULT_QUERY,
  QIHU360_STATUS_OPTIONS,
  shouldSkip360Task,
  type Qihu360FileRecord,
  type Qihu360IpmsMatch,
  type Qihu360TransferTask,
} from '../../workflow/qihu360-transfer'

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

const STORAGE_KEY = 'patmail.qihu360TransferWorkflow.params.v2'
const DONE_STORAGE_KEY = 'patmail.qihu360TransferWorkflow.done.v1'
const CONCURRENCY = 6
const PDF_CONCURRENCY = 4
const PAGE_SIZE = 100
const bridge: MessageBridge = createWorkflowBridge('qihu360-transfer')
const { connection } = useWorkspace()

const currentAccount = computed(() => scopeFromConnection(connection.value))
const isConnected = computed(() => Boolean(currentAccount.value))
const connectedLabel = computed(() => {
  const account = currentAccount.value
  if (!account) return '未连接 EASY 账号，请先在浏览器中登录大客户系统'
  const who = connection.value.displayName || account.operatorId
  const host = account.easyOrigin.replace(/^https?:\/\//, '')
  return who ? `已连接（${who} · ${host}）` : `已连接（${host}）`
})

function todayDate(): string {
  const d = new Date()
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

const customerName = ref<string>(QIHU360_DEFAULT_QUERY.customerName)
const fileStatus = ref<string>(QIHU360_DEFAULT_QUERY.fileStatus)
const updateStart = ref<string>(default360UpdateStart())
const updateEnd = ref<string>(todayDate())
const timeoutMs = ref<FileSearchTimeoutMs>(300_000)

const statusOptions = QIHU360_STATUS_OPTIONS.map(o => ({ value: o.value, label: o.label }))
const timeoutOptions = FILE_SEARCH_TIMEOUT_MS.map(ms => ({
  value: ms,
  label: `${Math.round(ms / 60_000)} 分钟`,
}))

const branchFilterOptions = [
  { value: 'all', label: '全部分支' },
  ...QIHU360_BRANCHES.map(b => ({ value: b.id, label: b.label })),
]

const selectedStatusLabel = computed(
  () => QIHU360_STATUS_OPTIONS.find(o => o.value === fileStatus.value)?.label ?? '全部状态'
)

const running = ref(false)
const cancelled = ref(false)
const errorMessage = ref('')
const statusMessage = ref('')
const activeTab = ref<'plan' | 'missing' | 'rules'>('plan')
const branchFilter = ref<string>('all')
const keyword = ref('')

const rawFiles = ref<Qihu360FileRecord[]>([])
const totalCount = ref(0)
const totalPages = ref(1)
const completedPages = ref(0)

const ipmsSession = ref<Qihu360SessionCheckResult | null>(null)
const checkingIpms = ref(false)
const probingIpms = ref(false)
const ipmsProgress = ref({ done: 0, total: 0 })
const ipmsMatches = ref<Map<string, Qihu360IpmsMatch>>(new Map())

const selectedTaskKeys = ref<Set<string>>(new Set())
const parsingPdfs = ref(false)
const pdfProgress = ref({ done: 0, total: 0 })
const parsedMap = ref<Map<string, Qihu360ParsedFields>>(new Map())
const pdfCache = new Map<string, { bytes: Uint8Array; fileName: string }>()

const executing = ref(false)
const execProgress = ref({ done: 0, total: 0, currentLabel: '' })
const execStateMap = ref<Map<string, Qihu360ExecResult>>(new Map())
const doneFileIds = ref<Set<string>>(new Set())
const markingCompleted = ref(false)
const markedCompletedIds = ref<Set<string>>(new Set())
const markCompletedFileIds = computed(() => {
  const seen = new Set<string>()
  const out: string[] = []
  for (const task of plan.value.tasks) {
    const id = task.fileId
    if (!id || seen.has(id) || markedCompletedIds.value.has(id)) continue
    if (execStateMap.value.get(task.taskKey)?.status === 'success' || doneFileIds.value.has(id)) {
      seen.add(id)
      out.push(id)
    }
  }
  return out
})

let disposed = false
let runToken = 0
let ipmsToken = 0
let execToken = 0
let activeController: AbortController | null = null
let ipmsController: AbortController | null = null
let execController: AbortController | null = null
const seenFileIds = new Set<string>()

function loadSavedParams(): void {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, unknown>
      if (typeof parsed.customerName === 'string' && parsed.customerName.trim()) {
        customerName.value = parsed.customerName.trim()
      }
      if (
        typeof parsed.fileStatus === 'string' &&
        QIHU360_STATUS_OPTIONS.some(o => o.value === parsed.fileStatus)
      ) {
        fileStatus.value = parsed.fileStatus
      }
      if (typeof parsed.updateStart === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(parsed.updateStart)) {
        updateStart.value = parsed.updateStart
      }
      if (typeof parsed.updateEnd === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(parsed.updateEnd)) {
        updateEnd.value = parsed.updateEnd
      }
      if (typeof parsed.timeoutMs === 'number' && (FILE_SEARCH_TIMEOUT_MS as readonly number[]).includes(parsed.timeoutMs)) {
        timeoutMs.value = parsed.timeoutMs as FileSearchTimeoutMs
      }
    }
    const doneRaw = localStorage.getItem(DONE_STORAGE_KEY)
    if (doneRaw) {
      const ids = JSON.parse(doneRaw) as unknown
      if (Array.isArray(ids)) {
        doneFileIds.value = new Set(ids.filter((id): id is string => typeof id === 'string'))
      }
    }
  } catch {
    // ignore storage errors
  }
}

function saveDoneFileIds(): void {
  try {
    localStorage.setItem(DONE_STORAGE_KEY, JSON.stringify(Array.from(doneFileIds.value)))
  } catch {
    // ignore storage errors
  }
}

watch([customerName, fileStatus, updateStart, updateEnd, timeoutMs], () => {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      customerName: customerName.value,
      fileStatus: fileStatus.value,
      updateStart: updateStart.value,
      updateEnd: updateEnd.value,
      timeoutMs: timeoutMs.value,
    }))
  } catch {
    // ignore storage errors
  }
})

const recovery = createRecoveryClient()
let deskRestoredScope: string | null = null
const restoredPlanOverride = ref<ReturnType<typeof classify360Files> | null>(null)

async function persistDeskSnapshot(): Promise<void> {
  try {
    const snapshot: Qihu360DeskSnapshot = {
      version: 1,
      savedAt: Date.now(),
      queryParams: {
        startDate: updateStart.value,
        endDate: updateEnd.value,
        customerName: customerName.value,
        selectedStatuses: [fileStatus.value],
      },
      plan: plan.value,
      ipmsMatches: Object.fromEntries(ipmsMatches.value),
      doneFileIds: Array.from(doneFileIds.value),
      execStates: Object.fromEntries(execStateMap.value),
      statusMessage: statusMessage.value,
    }
    const scope = qihu360DeskScope(currentAccount.value)
    await recovery.put('workflow-desk', scope, JSON.parse(JSON.stringify(snapshot)))
    deskRestoredScope = scope
  } catch {
    // WAL persistence should never break UI operations
  }
}

async function restoreDeskSnapshot(): Promise<boolean> {
  const scope = qihu360DeskScope(currentAccount.value)
  if (deskRestoredScope === scope) return false
  try {
    const raw = await recovery.get('workflow-desk', scope)
    const snapshot = parseQihu360DeskSnapshot(raw)
    if (!snapshot || snapshot.plan.tasks.length === 0) return false
    if (running.value || probingIpms.value || executing.value || parsingPdfs.value) return false
    if (snapshot.queryParams.startDate) updateStart.value = snapshot.queryParams.startDate
    if (snapshot.queryParams.endDate) updateEnd.value = snapshot.queryParams.endDate
    if (snapshot.queryParams.customerName) customerName.value = snapshot.queryParams.customerName
    if (snapshot.queryParams.selectedStatuses[0]) fileStatus.value = snapshot.queryParams.selectedStatuses[0]
    restoredPlanOverride.value = snapshot.plan
    ipmsMatches.value = new Map(Object.entries(snapshot.ipmsMatches))
    doneFileIds.value = new Set(snapshot.doneFileIds)
    execStateMap.value = new Map(Object.entries(snapshot.execStates))
    statusMessage.value = snapshot.statusMessage
      ? snapshot.statusMessage.includes('（已从本地 WAL 恢复缓存）')
        ? snapshot.statusMessage
        : `${snapshot.statusMessage}（已从本地 WAL 恢复缓存）`
      : `已从本地 WAL 恢复 ${snapshot.plan.tasks.length} 条转交任务`
    deskRestoredScope = scope
    return true
  } catch {
    return false
  }
}

watch(currentAccount, next => {
  if (next && plan.value.tasks.length === 0 && !running.value && !probingIpms.value && !executing.value) {
    void restoreDeskSnapshot()
  }
})

watch(rawFiles, rows => {
  if (rows.length > 0) restoredPlanOverride.value = null
})

onMounted(() => {
  loadSavedParams()
  void restoreDeskSnapshot()
})

onBeforeUnmount(() => {
  disposed = true
  runToken += 1
  ipmsToken += 1
  execToken += 1
  activeController?.abort()
  activeController = null
  ipmsController?.abort()
  ipmsController = null
  execController?.abort()
  execController = null
})

const plan = computed(() =>
  rawFiles.value.length > 0 || !restoredPlanOverride.value
    ? classify360Files(rawFiles.value)
    : restoredPlanOverride.value
)

const matchedCount = computed(() => {
  let count = 0
  for (const match of ipmsMatches.value.values()) {
    if (match.found) count += 1
  }
  return count
})

const skipCount = computed(() => {
  let count = 0
  for (const task of plan.value.tasks) {
    const match = ipmsMatches.value.get(task.customerVolume)
    if (shouldSkip360Task(task, match?.found ? match.statusName : '')) {
      count += 1
    }
  }
  return count
})

function getTaskMatch(task: Qihu360TransferTask): Qihu360IpmsMatch | undefined {
  return ipmsMatches.value.get(task.customerVolume)
}

function getTaskSkipReason(task: Qihu360TransferTask): string | null {
  const match = getTaskMatch(task)
  return shouldSkip360Task(task, match?.found ? match.statusName : '')
}

const filteredTasks = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  return plan.value.tasks.filter(t => {
    if (branchFilter.value !== 'all' && t.branch !== branchFilter.value) return false
    if (!kw) return true
    const hay = `${t.branchLabel} ${t.customerVolume} ${t.caseVolume} ${t.applicationNo} ${t.caseName} ${t.fileDescription} ${t.targetNoticeType} ${t.workClass}`.toLowerCase()
    return hay.includes(kw)
  })
})

const filteredMissing = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  if (!kw) return plan.value.missingManagerNoRows
  return plan.value.missingManagerNoRows.filter(r => {
    const hay = `${r.caseVolume} ${r.applicationNo} ${r.caseName} ${r.fileDescription} ${r.fileName}`.toLowerCase()
    return hay.includes(kw)
  })
})

const pageSizeOptions = [20, 50, 100, 200].map(n => ({ value: n, label: `每页 ${n} 条` }))
const planPage = ref(1)
const planPageSize = ref(50)
const planTotalPages = computed(() => Math.max(1, Math.ceil(filteredTasks.value.length / planPageSize.value)))
const pagedTasks = computed(() => {
  const start = (planPage.value - 1) * planPageSize.value
  return filteredTasks.value.slice(start, start + planPageSize.value)
})

const missingPage = ref(1)
const missingPageSize = ref(50)
const missingTotalPages = computed(() => Math.max(1, Math.ceil(filteredMissing.value.length / missingPageSize.value)))
const pagedMissing = computed(() => {
  const start = (missingPage.value - 1) * missingPageSize.value
  return filteredMissing.value.slice(start, start + missingPageSize.value)
})

watch([branchFilter, keyword, planPageSize], () => {
  planPage.value = 1
})

watch([keyword, missingPageSize], () => {
  missingPage.value = 1
})

watch(planTotalPages, total => {
  if (planPage.value > total) planPage.value = total
})

watch(missingTotalPages, total => {
  if (missingPage.value > total) missingPage.value = total
})

const allPageSelected = computed(() => {
  if (pagedTasks.value.length === 0) return false
  return pagedTasks.value.every(t => selectedTaskKeys.value.has(t.taskKey))
})

function toggleSelectAllPaged(): void {
  const next = new Set(selectedTaskKeys.value)
  if (allPageSelected.value) {
    for (const t of pagedTasks.value) next.delete(t.taskKey)
  } else {
    for (const t of pagedTasks.value) next.add(t.taskKey)
  }
  selectedTaskKeys.value = next
}

function toggleTaskSelection(taskKey: string): void {
  const next = new Set(selectedTaskKeys.value)
  if (next.has(taskKey)) next.delete(taskKey)
  else next.add(taskKey)
  selectedTaskKeys.value = next
}

const selectedTasksList = computed(() =>
  plan.value.tasks.filter(t => selectedTaskKeys.value.has(t.taskKey))
)

const failedTasksList = computed(() =>
  plan.value.tasks.filter(t => {
    const status = execStateMap.value.get(t.taskKey)?.status
    return status === 'error' || status === 'pending'
  })
)

const canStart = computed(() => {
  if (running.value || executing.value) return false
  if (!customerName.value.trim()) return false
  if (!updateStart.value || !updateEnd.value) return false
  return updateStart.value <= updateEnd.value
})

const topProgress = computed<TopProgress>(() => {
  if (!running.value && !probingIpms.value && !parsingPdfs.value && !executing.value) {
    return { visible: false, done: 0, total: 0, percent: 0, eta: '', status: 'idle', label: '', summary: '', detail: '' }
  }
  if (executing.value) {
    const total = Math.max(execProgress.value.total, 1)
    const done = execProgress.value.done
    return {
      visible: true,
      done,
      total,
      percent: Math.min(99, Math.max(5, Math.round((done / total) * 100))),
      eta: '',
      status: 'running',
      label: '360 转文自动提交',
      summary: `已处理 ${done}/${total} 条`,
      detail: execProgress.value.currentLabel || '正在通过 360 IPMS 接口提交...',
    }
  }
  if (parsingPdfs.value) {
    const total = Math.max(pdfProgress.value.total, 1)
    const done = pdfProgress.value.done
    return {
      visible: true,
      done,
      total,
      percent: Math.min(99, Math.max(5, Math.round((done / total) * 100))),
      eta: '',
      status: 'running',
      label: '官文 PDF 解析',
      summary: `已下载解析 ${done}/${total} 份 PDF`,
      detail: '提取发文日 / 年费年度 / 公开号 / 受理信息...',
    }
  }
  if (probingIpms.value) {
    const total = Math.max(ipmsProgress.value.total, 1)
    const done = ipmsProgress.value.done
    return {
      visible: true,
      done,
      total,
      percent: Math.min(99, Math.max(5, Math.round((done / total) * 100))),
      eta: '',
      status: 'running',
      label: '360 IPMS 联查',
      summary: `已核验 ${done}/${total} 个管理编号`,
      detail: `已匹配 ${matchedCount.value} 案 · 自动跳过 ${skipCount.value} 条`,
    }
  }
  const total = Math.max(totalPages.value, 1)
  const done = completedPages.value
  return {
    visible: true,
    done,
    total,
    percent: Math.min(99, Math.max(5, Math.round((done / total) * 100))),
    eta: '',
    status: 'running',
    label: '360转文自动化',
    summary: `已完成 ${done}/${total} 页 · 已拉取 ${rawFiles.value.length} 条`,
    detail: `可执行计划 ${plan.value.tasks.length} · 缺客户文号 ${plan.value.missingManagerNoRows.length}`,
  }
})

useTopProgress(topProgress, computed(() => props.isActive))

function appendStreamFiles(items: readonly PatentFile[], token: number): void {
  if (disposed || token !== runToken) return
  const next: Qihu360FileRecord[] = []
  for (const item of items) {
    if (!item.fileId || seenFileIds.has(item.fileId)) continue
    seenFileIds.add(item.fileId)
    next.push(patentFileTo360Record(item))
  }
  if (next.length > 0) {
    rawFiles.value = [...rawFiles.value, ...next]
  }
}

async function startFetch(): Promise<void> {
  if (!canStart.value) return
  errorMessage.value = ''
  statusMessage.value = ''
  cancelled.value = false

  if (!isConnected.value) {
    errorMessage.value = '请先在浏览器中登录并连接已登录的大客户 EASY 账号。'
    return
  }

  runToken += 1
  const token = runToken
  activeController?.abort()
  const controller = new AbortController()
  activeController = controller

  running.value = true
  rawFiles.value = []
  restoredPlanOverride.value = null
  markedCompletedIds.value = new Set()
  ipmsMatches.value = new Map()
  selectedTaskKeys.value = new Set()
  parsedMap.value = new Map()
  execStateMap.value = new Map()
  pdfCache.clear()
  seenFileIds.clear()
  totalCount.value = 0
  totalPages.value = 1
  completedPages.value = 0
  statusMessage.value = '正在查询第 1 页以探测总页数...'
  let fetchSucceeded = false

  const resolvedFields: Record<string, string> = {
    customer_name_vague: customerName.value.trim(),
    fileclass: QIHU360_DEFAULT_QUERY.fileClass,
    update_s: updateStart.value,
    update_e: updateEnd.value,
  }
  if (fileStatus.value) {
    resolvedFields.file_status = fileStatus.value
  }

  const pool = new PermitPool(CONCURRENCY)

  try {
    const firstRes = await pool.run(() => bridge.request({
      type: MessageType.SearchFiles,
      payload: {
        query: {
          resolvedFields,
          includeApplicationType: true,
          pageIndex: 1,
          pageSize: PAGE_SIZE,
        },
        timeoutMs: timeoutMs.value,
        batch: true,
      },
    }, controller.signal), controller.signal)

    if (disposed || token !== runToken || controller.signal.aborted) return

    if (firstRes.type === MessageType.Error) {
      throw new Error(firstRes.payload.message)
    }
    if (firstRes.type !== MessageType.SearchFilesResult || !firstRes.payload.ok) {
      throw new Error(firstRes.type === MessageType.SearchFilesResult && !firstRes.payload.ok
        ? firstRes.payload.error.message
        : '大客户文件查询返回异常。')
    }

    const firstData = firstRes.payload.data
    totalCount.value = firstData.total
    totalPages.value = Math.max(1, firstData.totalPages)
    completedPages.value = 1
    appendStreamFiles(firstData.items, token)

    if (firstData.total === 0 || totalPages.value <= 1) {
      fetchSucceeded = true
      statusMessage.value = `检索完成（${selectedStatusLabel.value}）：共 ${rawFiles.value.length} 条 CPC 官文，4 分支计划 ${plan.value.tasks.length} 条，缺客户文号 ${plan.value.missingManagerNoRows.length} 条。`
      return
    }

    const remaining = Array.from({ length: totalPages.value - 1 }, (_, i) => i + 2)
    statusMessage.value = `6 路并发流式拉取中：已完成 1/${totalPages.value} 页（已入库 ${rawFiles.value.length} 条）`

    const fetchPage = async (page: number): Promise<PageFetchResult<PatentFile>> => {
      if (disposed || token !== runToken || controller.signal.aborted) {
        return { ok: false, session: false }
      }
      const res = await pool.run(() => bridge.request({
        type: MessageType.SearchFiles,
        payload: {
          query: {
            resolvedFields,
            includeApplicationType: true,
            pageIndex: page,
            pageSize: PAGE_SIZE,
          },
          timeoutMs: timeoutMs.value,
          batch: true,
        },
      }, controller.signal), controller.signal)

      if (res.type === MessageType.SearchFilesResult && res.payload.ok) {
        return { ok: true, rows: res.payload.data.items }
      }
      const sessionExpired = res.type === MessageType.SearchFilesResult && !res.payload.ok && res.payload.error.code === 'SESSION_EXPIRED'
      return { ok: false, session: sessionExpired }
    }

    const missed = await runPagedFetch<PatentFile>(remaining, fetchPage, {
      concurrency: CONCURRENCY,
      attempts: 3,
      signal: controller.signal,
      onPage: (_page, items) => {
        if (disposed || token !== runToken || controller.signal.aborted) return
        completedPages.value += 1
        appendStreamFiles(items, token)
        statusMessage.value = `6 路并发流式拉取中：已完成 ${completedPages.value}/${totalPages.value} 页（已入库 ${rawFiles.value.length} 条）`
      },
    })

    if (disposed || token !== runToken || controller.signal.aborted) return

    if (missed.length > 0) {
      throw new Error(`部分页面拉取失败（第 ${missed.slice(0, 5).join('、')} 页${missed.length > 5 ? '等' : ''}）。`)
    }

    fetchSucceeded = true
    statusMessage.value = `检索完成（${selectedStatusLabel.value}）：共 ${rawFiles.value.length} 条 CPC 官文，4 分支计划 ${plan.value.tasks.length} 条，缺客户文号 ${plan.value.missingManagerNoRows.length} 条。`
  } catch (err) {
    if (controller.signal.aborted) {
      statusMessage.value = `已停止检索（已保留已拉取的 ${rawFiles.value.length} 条结果）。`
    } else {
      errorMessage.value = err instanceof Error ? err.message : String(err)
    }
  } finally {
    if (!disposed && token === runToken) {
      running.value = false
      activeController = null
      if (plan.value.tasks.length > 0) {
        void persistDeskSnapshot()
      } else if (fetchSucceeded) {
        void recovery.forget('workflow-desk', qihu360DeskScope(currentAccount.value)).catch(() => undefined)
      }
    }
  }
}

function stopFetch(): void {
  if (!running.value) return
  cancelled.value = true
  runToken += 1
  activeController?.abort()
  activeController = null
  running.value = false
  statusMessage.value = `已停止检索（已保留已拉取的 ${rawFiles.value.length} 条结果）。`
}

async function handleCheckIpmsSession(): Promise<void> {
  if (checkingIpms.value) return
  checkingIpms.value = true
  try {
    ipmsSession.value = await check360IpmsSession()
  } finally {
    checkingIpms.value = false
  }
}

async function startIpmsLookup(): Promise<void> {
  if (probingIpms.value || plan.value.tasks.length === 0) return
  errorMessage.value = ''

  ipmsToken += 1
  const token = ipmsToken
  ipmsController?.abort()
  const controller = new AbortController()
  ipmsController = controller

  const uniqueMgrs = Array.from(new Set(plan.value.tasks.map(t => t.customerVolume).filter(Boolean)))
  probingIpms.value = true
  ipmsProgress.value = { done: 0, total: uniqueMgrs.length }

  try {
    const sessionCheck = await check360IpmsSession(controller.signal)
    if (disposed || token !== ipmsToken || controller.signal.aborted) return
    ipmsSession.value = sessionCheck
    if (!sessionCheck.ok) {
      errorMessage.value = sessionCheck.message
      return
    }

    const pool = new PermitPool(CONCURRENCY)
    const nextMap = new Map<string, Qihu360IpmsMatch>(ipmsMatches.value)

    await Promise.all(
      uniqueMgrs.map(mgr => pool.run(async () => {
        if (disposed || token !== ipmsToken || controller.signal.aborted) return
        const match = await lookup360CaseByManagerNo(mgr, controller.signal)
        if (disposed || token !== ipmsToken || controller.signal.aborted) return
        nextMap.set(mgr, match)
        ipmsProgress.value = { done: ipmsProgress.value.done + 1, total: uniqueMgrs.length }
        if (ipmsProgress.value.done % 6 === 0 || ipmsProgress.value.done === uniqueMgrs.length) {
          ipmsMatches.value = new Map(nextMap)
        }
      }, controller.signal))
    )

    if (disposed || token !== ipmsToken || controller.signal.aborted) return
    ipmsMatches.value = nextMap
    statusMessage.value = `360 IPMS 联查完成：已核验 ${uniqueMgrs.length} 个管理编号，匹配 ${matchedCount.value} 案，触发二通/多通答复自动跳过 ${skipCount.value} 条。`
  } catch (err) {
    if (!controller.signal.aborted) {
      errorMessage.value = err instanceof Error ? err.message : String(err)
    }
  } finally {
    if (!disposed && token === ipmsToken) {
      probingIpms.value = false
      ipmsController = null
      if (plan.value.tasks.length > 0) {
        void persistDeskSnapshot()
      }
    }
  }
}

function stopIpmsLookup(): void {
  if (!probingIpms.value) return
  ipmsToken += 1
  ipmsController?.abort()
  ipmsController = null
  probingIpms.value = false
  statusMessage.value = `已停止 360 联查（已完成 ${ipmsProgress.value.done}/${ipmsProgress.value.total}，已匹配 ${matchedCount.value} 案）。`
}

async function ensureTaskPdfAndParse(
  task: Qihu360TransferTask,
  signal: AbortSignal
): Promise<{ pdf: { bytes: Uint8Array; fileName: string }; parsed: Qihu360ParsedFields }> {
  const account = currentAccount.value
  if (!account) {
    throw new Error('未连接大客户 EASY 账号，无法下载官文 PDF。')
  }

  let pdf = pdfCache.get(task.fileId)
  if (!pdf) {
    const downloaded = await downloadEasyPdfBytes(account.easyOrigin, task.fileNo, task.fileName, signal)
    pdf = { bytes: downloaded.bytes, fileName: format360UploadFileName(task, downloaded.fileName) }
    pdfCache.set(task.fileId, pdf)
  }

  const parseWithTask = async (source: Qihu360TransferTask): Promise<Qihu360ParsedFields> => {
    const page1Text = isPdfBytes(pdf.bytes) ? await extractPdfTextFromBytes(pdf.bytes, 1) : ''
    const match = ipmsMatches.value.get(source.customerVolume)
    const effectiveDesign = source.isDesignCase || Boolean(match?.found && match.appTypeName.includes('外观'))
    const effectiveTask = effectiveDesign === source.isDesignCase ? source : { ...source, isDesignCase: effectiveDesign }
    let designBriefRaw = ''
    if (effectiveTask.branch === 'acceptance' && effectiveTask.isDesignCase) {
      designBriefRaw = await fetchDesignBriefTextFromEasy(
        bridge,
        account.easyOrigin,
        effectiveTask.customerVolume,
        signal
      )
    }
    const parsed = extract360TaskFieldsFromPdfText(effectiveTask, page1Text, pdf.fileName, designBriefRaw)
    const next = new Map(parsedMap.value)
    next.set(task.taskKey, parsed)
    parsedMap.value = next
    return parsed
  }

  let parsed = parsedMap.value.get(task.taskKey) ?? await parseWithTask(task)
  if (parsed.missingFields.includes('OPENNO') && !task.publicationNo?.trim()) {
    const publicationNo = await lookup360FilePublicationNo(bridge, task, signal)
    if (publicationNo) parsed = await parseWithTask({ ...task, publicationNo })
  }

  return { pdf, parsed }
}

async function parseSelectedTasks(): Promise<void> {
  if (parsingPdfs.value || executing.value) return
  const targets = selectedTasksList.value.length > 0 ? selectedTasksList.value : filteredTasks.value.slice(0, 20)
  if (targets.length === 0) return

  errorMessage.value = ''
  execToken += 1
  const token = execToken
  execController?.abort()
  const controller = new AbortController()
  execController = controller

  parsingPdfs.value = true
  pdfProgress.value = { done: 0, total: targets.length }

  const pool = new PermitPool(PDF_CONCURRENCY)
  try {
    await Promise.all(
      targets.map(task => pool.run(async () => {
        if (disposed || token !== execToken || controller.signal.aborted) return
        try {
          await ensureTaskPdfAndParse(task, controller.signal)
        } catch (err) {
          const nextExec = new Map(execStateMap.value)
          nextExec.set(task.taskKey, {
            status: 'error',
            message: `PDF解析失败: ${err instanceof Error ? err.message : String(err)}`,
            steps: [],
          })
          execStateMap.value = nextExec
        } finally {
          pdfProgress.value = { done: pdfProgress.value.done + 1, total: targets.length }
        }
      }, controller.signal))
    )
    if (!disposed && token === execToken && !controller.signal.aborted) {
      statusMessage.value = `已完成 ${pdfProgress.value.done} 份官文 PDF 下载与字段提取。`
    }
  } catch (err) {
    if (!controller.signal.aborted) {
      errorMessage.value = err instanceof Error ? err.message : String(err)
    }
  } finally {
    if (!disposed && token === execToken) {
      parsingPdfs.value = false
      execController = null
    }
  }
}

import { executeWorkflowAction } from '../../workflow/runtime/execution-runtime'
import { mapQihu360OfficialMarkOutcome, mapQihu360TransferOutcome } from '../../workflow/qihu360-telemetry-mapper'

async function runSingleOrBatch(targets: readonly Qihu360TransferTask[]): Promise<void> {
  await executeWorkflowAction({
    workflowId: 'qihu360Workspace',
    completionMode: 'explicit',
    action: async handle => {
      const outcomes = await runSingleOrBatchInner(targets)
      let verifiedCount = 0
      let skippedCount = 0
      let failedCount = 0
      let unknownCount = 0
      for (const mapped of outcomes) {
        if (mapped.outcome === 'verified') verifiedCount += 1
        else if (mapped.outcome === 'skipped') skippedCount += 1
        else if (mapped.outcome === 'failed') failedCount += 1
        else unknownCount += 1
        handle.recordResult(
          {
            metricId: mapped.metricId,
            unit: mapped.unit,
            status: mapped.status,
            outcome: mapped.outcome,
            count: mapped.count,
            operationId: mapped.operationId,
            ...(mapped.businessItemId ? { businessItemId: mapped.businessItemId } : {}),
            ...(mapped.reasonCode ? { reasonCode: mapped.reasonCode } : {}),
          },
          { operationType: mapped.operationType },
        )
      }
      if (errorMessage.value && outcomes.length === 0) {
        handle.fail(new Error(errorMessage.value))
      } else if (outcomes.length === 0) {
        handle.complete({ status: 'no_op' })
      } else if (failedCount === 0 && unknownCount === 0) {
        handle.complete({ status: 'success', metrics: { verifiedCount, skippedCount } })
      } else if (verifiedCount > 0 || skippedCount > 0) {
        handle.complete({ status: 'partial_success', metrics: { verifiedCount, skippedCount, failedCount, unknownCount } })
      } else if (unknownCount > 0 && failedCount === 0) {
        handle.complete({ status: 'unknown', metrics: { unknownCount } })
      } else {
        handle.complete({ status: 'failed', metrics: { failedCount, unknownCount } })
      }
    },
  })
}

async function runSingleOrBatchInner(targets: readonly Qihu360TransferTask[]): Promise<ReturnType<typeof mapQihu360TransferOutcome>[]> {
  const mappedOutcomes: ReturnType<typeof mapQihu360TransferOutcome>[] = []
  if (executing.value || parsingPdfs.value || targets.length === 0) return mappedOutcomes
  errorMessage.value = ''

  execToken += 1
  const token = execToken
  execController?.abort()
  const controller = new AbortController()
  execController = controller

  executing.value = true
  execProgress.value = { done: 0, total: targets.length, currentLabel: '' }

  try {
    for (const task of targets) {
      if (disposed || token !== execToken || controller.signal.aborted) break
      execProgress.value = {
        ...execProgress.value,
        currentLabel: `${task.customerVolume} · ${task.fileDescription}`,
      }

      const nextExec = new Map(execStateMap.value)
      if (doneFileIds.value.has(task.fileId)) {
        nextExec.set(task.taskKey, {
          status: 'skipped',
          message: '本地防重台账已记录完成，自动跳过',
          steps: [],
        })
        mappedOutcomes.push(mapQihu360TransferOutcome({ taskKey: task.taskKey, status: 'skipped', reasonCode: 'already_done' }))
        execStateMap.value = nextExec
        execProgress.value = { ...execProgress.value, done: execProgress.value.done + 1 }
        continue
      }

      const normalizedFileStatus = task.fileStatus.trim().toUpperCase()
      const isUnprocessedFile = !normalizedFileStatus || normalizedFileStatus === 'UN' || normalizedFileStatus.includes('未处理')
      if (!isUnprocessedFile) {
        nextExec.set(task.taskKey, {
          status: 'skipped',
          message: `官文状态为 ${task.fileStatus}，仅处理未处理(UN)官文，已自动跳过`,
          steps: [],
        })
        mappedOutcomes.push(mapQihu360TransferOutcome({ taskKey: task.taskKey, status: 'skipped', reasonCode: 'status_not_unprocessed' }))
        execStateMap.value = nextExec
        execProgress.value = { ...execProgress.value, done: execProgress.value.done + 1 }
        continue
      }

      const skipReason = getTaskSkipReason(task)
      if (skipReason) {
        nextExec.set(task.taskKey, { status: 'skipped', message: skipReason, steps: [] })
        mappedOutcomes.push(mapQihu360TransferOutcome({ taskKey: task.taskKey, status: 'skipped', reasonCode: 'precheck_skipped' }))
        execStateMap.value = nextExec
        execProgress.value = { ...execProgress.value, done: execProgress.value.done + 1 }
        continue
      }

      try {
        const { pdf, parsed } = await ensureTaskPdfAndParse(task, controller.signal)
        if (disposed || token !== execToken || controller.signal.aborted) break

        const effectiveRound = parsed.reviewRound ?? task.reviewRound
        const match = getTaskMatch(task)
        const effectiveSkip = shouldSkip360Task(
          { branch: task.branch, fileDescription: task.fileDescription, reviewRound: effectiveRound },
          match?.found ? match.statusName : ''
        )
        if (effectiveSkip) {
          const skipExec = new Map(execStateMap.value)
          skipExec.set(task.taskKey, { status: 'skipped', message: effectiveSkip, steps: [] })
          mappedOutcomes.push(mapQihu360TransferOutcome({ taskKey: task.taskKey, status: 'skipped', reasonCode: 'effective_skipped' }))
          execStateMap.value = skipExec
          execProgress.value = { ...execProgress.value, done: execProgress.value.done + 1 }
          continue
        }

        if (parsed.missingFields.length > 0) {
          const missMsg = `缺少必填字段（${parsed.missingFields.join('、')}），已拦截提交`
          const missExec = new Map(execStateMap.value)
          missExec.set(task.taskKey, { status: 'error', message: missMsg, steps: [] })
          mappedOutcomes.push(mapQihu360TransferOutcome({ taskKey: task.taskKey, status: 'error', reasonCode: 'missing_required_fields' }))
          execStateMap.value = missExec
          errorMessage.value = `${task.customerVolume}（${task.fileDescription}）失败：${missMsg}`
          execProgress.value = { ...execProgress.value, done: execProgress.value.done + 1 }
          continue
        }

        const effectiveDesign = task.isDesignCase || Boolean(match?.found && match.appTypeName.includes('外观'))
        const effectiveWorkClass =
          task.branch === 'examination' && effectiveRound !== null
            ? `第${numberToChineseRound(effectiveRound)}次审查`
            : task.workClass
        const effectiveNoticeType =
          task.branch === 'examination' && effectiveRound !== null
            ? `第${numberToChineseRound(effectiveRound)}次审查意见通知书`
            : task.targetNoticeType

        const res = await execute360TaskViaWal(task.fileId || task.taskKey, {
          branch: task.branch,
          managerNo: task.customerVolume,
          workClass: effectiveWorkClass,
          targetNoticeType: effectiveNoticeType,
          reviewRound: effectiveRound,
          isDesignCase: effectiveDesign,
          fieldValues: parsed.fieldValues,
          abstractText: parsed.abstractText,
          pdfBase64: bytesToBase64(pdf.bytes),
          pdfFileName: format360UploadFileName(task, pdf.fileName),
          dryRun: false,
        })

        const afterExec = new Map(execStateMap.value)
        afterExec.set(task.taskKey, res)
        execStateMap.value = afterExec

        if (res.status === 'success') {
          mappedOutcomes.push(mapQihu360TransferOutcome({ taskKey: task.taskKey, status: 'success' }))
          const nextDone = new Set(doneFileIds.value)
          nextDone.add(task.fileId)
          doneFileIds.value = nextDone
          saveDoneFileIds()
        } else if (res.status === 'error') {
          mappedOutcomes.push(mapQihu360TransferOutcome({ taskKey: task.taskKey, status: 'error', reasonCode: 'wal_transfer_failed' }))
          errorMessage.value = `${task.customerVolume}（${task.fileDescription}）失败：${res.message}`
        } else if (res.status === 'pending') {
          mappedOutcomes.push(mapQihu360TransferOutcome({ taskKey: task.taskKey, status: 'pending', reasonCode: 'wal_pending_verification' }))
          errorMessage.value = `${task.customerVolume}（${task.fileDescription}）待核验：${res.message}`
        } else {
          mappedOutcomes.push(mapQihu360TransferOutcome({ taskKey: task.taskKey, status: 'unknown', reasonCode: 'unconfirmed_status' }))
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        const afterErr = new Map(execStateMap.value)
        afterErr.set(task.taskKey, {
          status: 'error',
          message: msg,
          steps: [],
        })
        mappedOutcomes.push(mapQihu360TransferOutcome({ taskKey: task.taskKey, status: 'error', reasonCode: 'transfer_exception' }))
        execStateMap.value = afterErr
        errorMessage.value = `${task.customerVolume}（${task.fileDescription}）失败：${msg}`
      }

      execProgress.value = { ...execProgress.value, done: execProgress.value.done + 1 }
      if (execProgress.value.done % 5 === 0) {
        await persistDeskSnapshot()
      }
    }

    if (!disposed && token === execToken && !controller.signal.aborted) {
      statusMessage.value = `转文执行结束：共处理 ${execProgress.value.done}/${targets.length} 条。`
    }
  } finally {
    if (!disposed && token === execToken) {
      if (plan.value.tasks.length > 0) {
        await persistDeskSnapshot()
      }
      executing.value = false
      execController = null
    }
  }
  return mappedOutcomes
}

function stopExecution(): void {
  if (!executing.value && !parsingPdfs.value) return
  execToken += 1
  execController?.abort()
  execController = null
  executing.value = false
  parsingPdfs.value = false
  statusMessage.value = `已停止执行（已完成 ${execProgress.value.done}/${execProgress.value.total} 条）。`
}

function clearDoneLedger(): void {
  doneFileIds.value = new Set()
  saveDoneFileIds()
  void recovery.forget('workflow-desk', qihu360DeskScope(currentAccount.value)).catch(() => undefined)
  statusMessage.value = '已清空本地防重台账。'
}

async function markDoneAsCompleted(): Promise<void> {
  if (markingCompleted.value || executing.value || running.value) return
  const ids = markCompletedFileIds.value
  if (!ids.length) return
  errorMessage.value = ''
  statusMessage.value = ''
  const confirmed = await confirmDialog({
    title: `确认将 ${ids.length} 份已完成转文的官文标为「已完成 (SN)」？`,
    message: '直接复用本次查询结果中的 file_id，通过 SaveFileReceiveInfo (isbatch=true) 批量改为「已完成」，不重新检索 EASY。',
    confirmLabel: '确认标为已完成',
  })
  if (!confirmed) return
  markingCompleted.value = true
  try {
    const res = await executeWorkflowAction({
      workflowId: 'qihu360Workspace',
      completionMode: 'explicit',
      action: async handle => {
        const inner = await batchMarkEasyFilesCompleted('qihu360-transfer', ids)
        if (inner.ok) {
          for (const mapped of mapQihu360OfficialMarkOutcome({
            batchSeed: `${ids.length}:${Date.now()}`,
            updatedCount: inner.updatedCount,
            skippedCount: inner.skippedCount,
          })) {
            handle.recordResult(
              {
                metricId: mapped.metricId,
                unit: mapped.unit,
                status: mapped.status,
                outcome: mapped.outcome,
                count: mapped.count,
                operationId: mapped.operationId,
              },
              { operationType: mapped.operationType },
            )
          }
          handle.complete({
            status: inner.updatedCount > 0 || inner.skippedCount > 0 ? 'success' : 'no_op',
            metrics: { updatedCount: inner.updatedCount, skippedCount: inner.skippedCount },
          })
        } else {
          handle.fail(new Error(inner.error))
        }
        return inner
      },
    })
    if (res.ok) {
      const idSet = new Set(ids)
      const next = new Set(markedCompletedIds.value)
      for (const id of ids) next.add(id)
      markedCompletedIds.value = next
      rawFiles.value = rawFiles.value.map(r => (idSet.has(r.fileId) ? { ...r, fileStatus: '已完成' } : r))
      if (restoredPlanOverride.value) {
        restoredPlanOverride.value = {
          ...restoredPlanOverride.value,
          tasks: restoredPlanOverride.value.tasks.map(t => (idSet.has(t.fileId) ? { ...t, fileStatus: '已完成' } : t)),
        }
      }
      await persistDeskSnapshot()
      statusMessage.value = `已在 EASY 批量标为「已完成」：成功 ${res.updatedCount} 条${res.skippedCount > 0 ? `（跳过已完成 ${res.skippedCount} 条）` : ''}。`
    } else {
      errorMessage.value = res.error
    }
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : String(err)
  } finally {
    markingCompleted.value = false
  }
}

function formatParsedSummary(task: Qihu360TransferTask): string {
  const parsed = parsedMap.value.get(task.taskKey)
  if (!parsed) return task.requiredFields.join(', ')
  const pairs = task.requiredFields.map(k => {
    const v = parsed.fieldValues[k]
    if (!v) return `${k}=(待补充)`
    return k === '外观设计简要说明' ? `${k}=(${v.split('\n').length}行)` : `${k}=${v}`
  })
  return pairs.join(' · ')
}

function exportWorkbook(): void {
  const sheets = build360PlanSheets(plan.value, ipmsMatches.value)
  const stamp = todayDate().replace(/-/g, '')
  downloadXlsxSheets(sheets, `360转文执行计划_${stamp}.xlsx`)
}
</script>

<template>
  <div class="qihu-page">
    <div class="qihu-card">
      <div class="qihu-card-head">
        <div>
          <h3>1. EASY 连接与 360 官文检索范围</h3>
          <p class="qihu-sub">复用当前已登录的大客户 EASY 会话并发拉取 360 CPC 官文，支持内存 PDF 解析、360 案件联查以及 4 分支自动转文执行。</p>
        </div>
        <div class="qihu-conn-group">
          <div class="qihu-conn-badge" :class="{ ready: isConnected }">
            <span class="qihu-dot" />
            <span>{{ connectedLabel }}</span>
          </div>
          <button
            type="button"
            class="qihu-btn qihu-btn-ghost qihu-btn-sm"
            :disabled="checkingIpms"
            @click="handleCheckIpmsSession"
          >
            {{ checkingIpms ? '检测中...' : '检测 360 会话' }}
          </button>
        </div>
      </div>

      <p
        v-if="ipmsSession"
        class="qihu-msg"
        :class="ipmsSession.ok ? 'qihu-msg-ok' : 'qihu-msg-err'"
      >
        {{ ipmsSession.message }}
      </p>

      <div class="qihu-form-row">
        <label class="qihu-field">
          <span>客户名称</span>
          <input v-model="customerName" type="text" class="qihu-input" :disabled="running" placeholder="360">
        </label>
        <label class="qihu-field">
          <span>文件状态</span>
          <ThemeSelect
            v-model="fileStatus"
            :options="statusOptions"
            :disabled="running"
          />
        </label>
        <label class="qihu-field">
          <span>上传起始日期</span>
          <WDatePicker v-model="updateStart" :disabled="running" />
        </label>
        <label class="qihu-field">
          <span>上传截止日期</span>
          <WDatePicker v-model="updateEnd" :disabled="running" />
        </label>
        <label class="qihu-field">
          <span>单页查询超时</span>
          <ThemeSelect
            v-model="timeoutMs"
            :options="timeoutOptions"
            :disabled="running"
          />
        </label>
        <div class="qihu-actions">
          <button
            v-if="!running"
            type="button"
            class="qihu-btn qihu-btn-primary"
            :disabled="!canStart"
            @click="startFetch"
          >
            开始检索与分类
          </button>
          <button
            v-else
            type="button"
            class="qihu-btn qihu-btn-danger"
            @click="stopFetch"
          >
            停止检索
          </button>
          <button
            v-if="!probingIpms"
            type="button"
            class="qihu-btn qihu-btn-ghost"
            :disabled="running || plan.tasks.length === 0"
            @click="startIpmsLookup"
          >
            联查 360 案件状态
          </button>
          <button
            v-else
            type="button"
            class="qihu-btn qihu-btn-danger"
            @click="stopIpmsLookup"
          >
            停止联查 ({{ ipmsProgress.done }}/{{ ipmsProgress.total }})
          </button>
          <button
            type="button"
            class="qihu-btn qihu-btn-ghost"
            :disabled="rawFiles.length === 0"
            @click="exportWorkbook"
          >
            导出转文计划 (.xlsx)
          </button>
        </div>
      </div>

      <div class="qihu-exec-bar">
        <span class="qihu-exec-note">直连 360 IPMS 后台接口自动提交官文、答复与受理流程，自动校验必填字段并防重跳过已处理项。</span>
        <div class="qihu-actions">
          <button
            v-if="!parsingPdfs && !executing"
            type="button"
            class="qihu-btn qihu-btn-ghost qihu-btn-sm"
            :disabled="running || filteredTasks.length === 0"
            @click="parseSelectedTasks"
          >
            解析选中 PDF ({{ selectedTasksList.length || Math.min(filteredTasks.length, 20) }})
          </button>
          <button
            v-if="!executing"
            type="button"
            class="qihu-btn qihu-btn-primary qihu-btn-sm"
            :disabled="running || parsingPdfs || selectedTasksList.length === 0"
            @click="runSingleOrBatch(selectedTasksList)"
          >
            执行选中 ({{ selectedTasksList.length }})
          </button>
          <button
            v-else
            type="button"
            class="qihu-btn qihu-btn-danger qihu-btn-sm"
            @click="stopExecution"
          >
            停止执行 ({{ execProgress.done }}/{{ execProgress.total }})
          </button>
          <button
            v-if="!executing && failedTasksList.length > 0"
            type="button"
            class="qihu-btn qihu-btn-ghost qihu-btn-sm"
            :disabled="running || parsingPdfs"
            @click="runSingleOrBatch(failedTasksList)"
          >
            核验并重试 ({{ failedTasksList.length }})
          </button>
          <button
            v-if="markCompletedFileIds.length > 0"
            type="button"
            class="qihu-btn qihu-btn-ghost qihu-btn-sm"
            :disabled="markingCompleted || executing || running"
            @click="markDoneAsCompleted"
          >
            {{ markingCompleted ? '标记中...' : `一键标为已完成 (${markCompletedFileIds.length})` }}
          </button>
          <button
            v-if="doneFileIds.size > 0"
            type="button"
            class="qihu-btn qihu-btn-ghost qihu-btn-sm"
            :disabled="executing"
            @click="clearDoneLedger"
          >
            清空防重台账 ({{ doneFileIds.size }})
          </button>
        </div>
      </div>

      <div class="qihu-fixed-tags">
        <span>文件来源：官方来文(CPC文件)</span>
        <span>当前状态筛选：{{ selectedStatusLabel }}</span>
        <span>并发：6 路共享池</span>
        <span>目标平台：360 IPMS (11.139.66.114:8080)</span>
      </div>

      <p v-if="statusMessage" class="qihu-msg qihu-msg-info">{{ statusMessage }}</p>
      <p v-if="errorMessage" class="qihu-msg qihu-msg-err">{{ errorMessage }}</p>
    </div>

    <div class="qihu-card">
      <div class="qihu-stats-bar">
        <div class="qihu-stat">
          <span class="qihu-stat-label">已拉取官文</span>
          <strong class="qihu-stat-val">{{ rawFiles.length }}</strong>
        </div>
        <div class="qihu-stat">
          <span class="qihu-stat-label">4分支转文计划</span>
          <strong class="qihu-stat-val accent">{{ plan.tasks.length }}</strong>
        </div>
        <div class="qihu-stat">
          <span class="qihu-stat-label">缺少客户文号</span>
          <strong class="qihu-stat-val warn">{{ plan.missingManagerNoRows.length }}</strong>
        </div>
        <div class="qihu-stat">
          <span class="qihu-stat-label">360已匹配案件</span>
          <strong class="qihu-stat-val ok">{{ matchedCount }}</strong>
        </div>
        <div class="qihu-stat">
          <span class="qihu-stat-label">自动跳过(N通答复)</span>
          <strong class="qihu-stat-val warn">{{ skipCount }}</strong>
        </div>
        <div class="qihu-stat">
          <span class="qihu-stat-label">已解析 PDF</span>
          <strong class="qihu-stat-val">{{ parsedMap.size }}</strong>
        </div>
      </div>

      <div class="qihu-toolbar">
        <div class="qihu-tabs">
          <button
            type="button"
            class="qihu-tab"
            :class="{ active: activeTab === 'plan' }"
            @click="activeTab = 'plan'"
          >
            4分支转文计划 ({{ plan.tasks.length }})
          </button>
          <button
            type="button"
            class="qihu-tab"
            :class="{ active: activeTab === 'missing' }"
            @click="activeTab = 'missing'"
          >
            缺少客户文号 ({{ plan.missingManagerNoRows.length }})
          </button>
          <button
            type="button"
            class="qihu-tab"
            :class="{ active: activeTab === 'rules' }"
            @click="activeTab = 'rules'"
          >
            360平台与分支规则
          </button>
        </div>
        <div v-if="activeTab !== 'rules'" class="qihu-filter-box">
          <div v-if="activeTab === 'plan'" class="qihu-branch-select">
            <ThemeSelect v-model="branchFilter" :options="branchFilterOptions" />
          </div>
          <input
            v-model="keyword"
            type="text"
            class="qihu-input-search"
            placeholder="过滤客户文号 / 我方文号 / 文件描述"
          >
        </div>
      </div>

      <div v-if="activeTab === 'plan'" class="qihu-table-wrap">
        <table class="qihu-table qihu-table-plan">
          <colgroup>
            <col style="width: 3%">
            <col style="width: 7%">
            <col style="width: 6.5%">
            <col style="width: 8%">
            <col style="width: 12.5%">
            <col style="width: 14%">
            <col style="width: 14%">
            <col style="width: 20%">
            <col style="width: 7%">
            <col style="width: 8%">
          </colgroup>
          <thead>
            <tr>
              <th>
                <input
                  type="checkbox"
                  :checked="allPageSelected"
                  :disabled="pagedTasks.length === 0"
                  @change="toggleSelectAllPaged"
                >
              </th>
              <th>分支</th>
              <th>客户文号</th>
              <th>我方文号</th>
              <th>文件描述 / 目标通知书</th>
              <th>需回填 / PDF提取值</th>
              <th>360 目标动作</th>
              <th>360 状态 &amp; 判定</th>
              <th>官方发文日</th>
              <th>执行</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="pagedTasks.length === 0">
              <td colspan="10" class="qihu-empty">{{ running ? '正在流式拉取...' : '暂无匹配的 360 转文计划' }}</td>
            </tr>
            <tr v-for="task in pagedTasks" :key="task.taskKey">
              <td>
                <input
                  type="checkbox"
                  :checked="selectedTaskKeys.has(task.taskKey)"
                  @change="toggleTaskSelection(task.taskKey)"
                >
              </td>
              <td><span class="qihu-pill pill-blue">{{ task.branchLabel }}</span></td>
              <td class="mono cell-ellipsis" :title="task.customerVolume">{{ task.customerVolume }}</td>
              <td class="mono cell-ellipsis" :title="task.caseVolume || '-'">{{ task.caseVolume || '-' }}</td>
              <td>
                <div>{{ task.fileDescription || task.fileName }}</div>
                <div v-if="task.targetNoticeType && task.targetNoticeType !== task.fileDescription" class="qihu-sub-note">
                  → {{ task.targetNoticeType }}
                </div>
              </td>
              <td class="mono cell-wrap" :title="formatParsedSummary(task)">
                {{ formatParsedSummary(task) }}
              </td>
              <td class="mono cell-ellipsis" :title="task.targetAction">{{ task.targetAction }}</td>
              <td>
                <div class="qihu-pill-group">
                  <template v-if="getTaskMatch(task)">
                    <span v-if="getTaskMatch(task)?.error" class="qihu-pill pill-rose">
                      查询失败
                    </span>
                    <span v-else-if="!getTaskMatch(task)?.found" class="qihu-pill pill-amber">
                      360未找到
                    </span>
                    <span v-else class="qihu-pill pill-green">
                      {{ getTaskMatch(task)?.statusName }}
                    </span>
                  </template>
                  <span v-if="getTaskSkipReason(task)" class="qihu-pill pill-amber">
                    {{ getTaskSkipReason(task) }}
                  </span>
                  <span v-if="task.reviewRound !== null" class="qihu-pill pill-blue">第 {{ task.reviewRound }} 次</span>
                  <span v-if="task.isDesignCase" class="qihu-pill pill-rose">外观</span>
                </div>
              </td>
              <td class="mono cell-date">{{ task.officialPostDate || task.uploadTime || '-' }}</td>
              <td>
                <div class="qihu-exec-cell">
                  <button
                    type="button"
                    class="qihu-btn qihu-btn-ghost qihu-btn-xs"
                    :disabled="running || executing"
                    @click="runSingleOrBatch([task])"
                  >
                    执行
                  </button>
                  <span
                    v-if="execStateMap.get(task.taskKey)"
                    class="qihu-pill"
                    :class="{
                      'pill-green': execStateMap.get(task.taskKey)?.status === 'success',
                      'pill-blue': execStateMap.get(task.taskKey)?.status === 'dry_run',
                      'pill-amber': ['skipped', 'pending'].includes(execStateMap.get(task.taskKey)?.status ?? ''),
                      'pill-rose': execStateMap.get(task.taskKey)?.status === 'error',
                    }"
                    :title="
                      execStateMap.get(task.taskKey)?.steps?.length
                        ? `${execStateMap.get(task.taskKey)?.message}\n步骤：${execStateMap.get(task.taskKey)?.steps.join(' → ')}`
                        : execStateMap.get(task.taskKey)?.message
                    "
                  >
                    {{
                      execStateMap.get(task.taskKey)?.status === 'success'
                        ? '已提交'
                        : execStateMap.get(task.taskKey)?.status === 'skipped'
                          ? '已跳过'
                          : execStateMap.get(task.taskKey)?.status === 'pending' ? '待核验' : '失败'
                    }}
                  </span>
                  <span v-else-if="doneFileIds.has(task.fileId)" class="qihu-pill pill-green">已记录</span>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
        <div v-if="filteredTasks.length > 0" class="qihu-pagination">
          <span class="qihu-page-info">共 {{ filteredTasks.length }} 条 · 第 {{ planPage }} / {{ planTotalPages }} 页</span>
          <div class="qihu-page-controls">
            <div class="qihu-page-size">
              <ThemeSelect v-model="planPageSize" :options="pageSizeOptions" />
            </div>
            <button type="button" class="qihu-btn qihu-btn-ghost qihu-btn-sm" :disabled="planPage <= 1" @click="planPage = 1">
              首页
            </button>
            <button type="button" class="qihu-btn qihu-btn-ghost qihu-btn-sm" :disabled="planPage <= 1" @click="planPage -= 1">
              上一页
            </button>
            <button type="button" class="qihu-btn qihu-btn-ghost qihu-btn-sm" :disabled="planPage >= planTotalPages" @click="planPage += 1">
              下一页
            </button>
            <button type="button" class="qihu-btn qihu-btn-ghost qihu-btn-sm" :disabled="planPage >= planTotalPages" @click="planPage = planTotalPages">
              末页
            </button>
          </div>
        </div>
      </div>

      <div v-else-if="activeTab === 'missing'" class="qihu-table-wrap">
        <table class="qihu-table qihu-table-missing">
          <colgroup>
            <col style="width: 17%">
            <col style="width: 16%">
            <col style="width: 9%">
            <col style="width: 25%">
            <col style="width: 23%">
            <col style="width: 10%">
          </colgroup>
          <thead>
            <tr>
              <th>我方文号</th>
              <th>申请号</th>
              <th>申请类型</th>
              <th>案件名称</th>
              <th>文件描述</th>
              <th>上传时间</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="pagedMissing.length === 0">
              <td colspan="6" class="qihu-empty">暂无缺少客户文号的记录</td>
            </tr>
            <tr v-for="row in pagedMissing" :key="row.fileId">
              <td class="mono cell-ellipsis" :title="row.caseVolume || '-'">{{ row.caseVolume || '-' }}</td>
              <td class="mono cell-ellipsis" :title="row.applicationNo || '-'">{{ row.applicationNo || '-' }}</td>
              <td>{{ row.applicationType || '-' }}</td>
              <td>{{ row.caseName || '-' }}</td>
              <td>{{ row.fileDescription || row.fileName }}</td>
              <td class="mono cell-date">{{ row.uploadTime || '-' }}</td>
            </tr>
          </tbody>
        </table>
        <div v-if="filteredMissing.length > missingPageSize" class="qihu-pagination">
          <span class="qihu-page-info">共 {{ filteredMissing.length }} 条 · 第 {{ missingPage }} / {{ missingTotalPages }} 页</span>
          <div class="qihu-page-controls">
            <button type="button" class="qihu-btn qihu-btn-ghost qihu-btn-sm" :disabled="missingPage <= 1" @click="missingPage = 1">
              首页
            </button>
            <button type="button" class="qihu-btn qihu-btn-ghost qihu-btn-sm" :disabled="missingPage <= 1" @click="missingPage -= 1">
              上一页
            </button>
            <button type="button" class="qihu-btn qihu-btn-ghost qihu-btn-sm" :disabled="missingPage >= missingTotalPages" @click="missingPage += 1">
              下一页
            </button>
            <button type="button" class="qihu-btn qihu-btn-ghost qihu-btn-sm" :disabled="missingPage >= missingTotalPages" @click="missingPage = missingTotalPages">
              末页
            </button>
          </div>
        </div>
      </div>

      <div v-else class="qihu-rules-panel">
        <div class="qihu-rules-block">
          <h4>360 企业安全浏览器直连 CDP 启动参数（绕过 7890 代理）</h4>
          <pre class="qihu-code">D:\APP\360ent\Application\360ent.exe --remote-debugging-port=9223 --no-proxy-server --ignore-certificate-errors https://11.139.66.114:8080/</pre>
        </div>

        <div class="qihu-rules-block">
          <h4>4 分支转文映射（已通过 CDP 9223 核对 360 IPMS 原站接口）</h4>
          <div class="qihu-table-wrap">
            <table class="qihu-table">
              <thead>
                <tr>
                  <th>分支名称</th>
                  <th>匹配规则</th>
                  <th>360 目标动作</th>
                  <th>WORKCLASS</th>
                  <th>说明</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="b in QIHU360_BRANCHES" :key="b.id">
                  <td>{{ b.label }}</td>
                  <td>{{ b.matchRule }}</td>
                  <td class="mono">{{ b.targetAction }}</td>
                  <td>{{ b.workClass }}</td>
                  <td>{{ b.note }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.qihu-page {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.qihu-card {
  background: var(--surface-card, #fff);
  border: 1px solid var(--border-soft, rgba(226, 204, 214, 0.72));
  border-radius: 16px;
  padding: 16px 18px;
  box-shadow: 0 4px 16px rgba(92, 62, 82, 0.04);
}

.qihu-card-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 14px;
}

.qihu-card-head h3 {
  margin: 0 0 4px;
  font-size: 15px;
  color: var(--ink, #4a3140);
}

.qihu-sub {
  margin: 0;
  font-size: 12px;
  color: var(--muted, #7d6272);
}

.qihu-conn-group {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.qihu-conn-badge {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 6px 12px;
  border-radius: 999px;
  font-size: 12px;
  background: #fdf2f4;
  color: #9e3953;
  border: 1px solid rgba(224, 120, 148, 0.3);
  white-space: nowrap;
}

.qihu-conn-badge.ready {
  background: #eefaf2;
  color: #1f7a44;
  border-color: rgba(44, 165, 93, 0.3);
}

.qihu-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: currentColor;
}

.qihu-form-row {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 12px;
}

.qihu-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 150px;
}

.qihu-field > span {
  font-size: 12px;
  color: var(--muted, #7d6272);
}

.qihu-input {
  height: 36px;
  padding: 0 10px;
  border-radius: 10px;
  border: 1px solid var(--border-soft, rgba(226, 204, 214, 0.9));
  background: #fff;
  font-size: 13px;
  color: var(--ink, #4a3140);
}

.qihu-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}

.qihu-exec-bar {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  margin-top: 12px;
  padding: 10px 14px;
  border-radius: 12px;
  background: #fdf8fa;
  border: 1px solid rgba(226, 204, 214, 0.8);
}

.qihu-exec-note {
  font-size: 12px;
  color: var(--ink-muted, #6f5363);
}

.qihu-btn {
  height: 36px;
  padding: 0 16px;
  border-radius: 10px;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  border: 1px solid transparent;
  transition: opacity 0.15s ease;
}

.qihu-btn-sm {
  height: 30px;
  padding: 0 12px;
  font-size: 12px;
}

.qihu-btn-xs {
  height: 24px;
  padding: 0 8px;
  font-size: 11px;
  border-radius: 6px;
}

.qihu-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.qihu-btn-primary {
  background: var(--accent, #e45b86);
  color: #fff;
}

.qihu-btn-danger {
  background: #d93848;
  color: #fff;
}

.qihu-btn-ghost {
  background: #fff;
  color: var(--ink, #4a3140);
  border-color: var(--border-soft, rgba(226, 204, 214, 0.9));
}

.qihu-fixed-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 12px;
}

.qihu-fixed-tags span {
  font-size: 11px;
  padding: 3px 10px;
  border-radius: 999px;
  background: rgba(247, 232, 238, 0.65);
  color: var(--muted, #7d6272);
}

.qihu-msg {
  margin: 10px 0 0;
  font-size: 12px;
  padding: 8px 12px;
  border-radius: 10px;
}

.qihu-msg-info {
  background: #f4f8ff;
  color: #295294;
}

.qihu-msg-ok {
  background: #eefaf2;
  color: #1f7a44;
  margin-bottom: 10px;
}

.qihu-msg-err {
  background: #fff2f4;
  color: #b7273c;
}

.qihu-stats-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 20px;
  padding-bottom: 12px;
  border-bottom: 1px solid rgba(235, 217, 224, 0.7);
  margin-bottom: 12px;
}

.qihu-stat {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.qihu-stat-label {
  font-size: 12px;
  color: var(--muted, #7d6272);
}

.qihu-stat-val {
  font-size: 18px;
  color: var(--ink, #4a3140);
}

.qihu-stat-val.accent {
  color: #0e6ad8;
}

.qihu-stat-val.warn {
  color: #c25b00;
}

.qihu-stat-val.ok {
  color: #1f7a44;
}

.qihu-toolbar {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  margin-bottom: 12px;
}

.qihu-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.qihu-tab {
  padding: 6px 12px;
  border-radius: 999px;
  border: 1px solid rgba(226, 204, 214, 0.85);
  background: #fff;
  font-size: 12px;
  color: var(--muted, #7d6272);
  cursor: pointer;
  white-space: nowrap;
}

.qihu-tab.active {
  background: var(--accent, #e45b86);
  color: #fff;
  border-color: transparent;
}

.qihu-filter-box {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}

.qihu-branch-select {
  min-width: 190px;
}

.qihu-input-search {
  height: 36px;
  padding: 0 10px;
  border-radius: 10px;
  border: 1px solid rgba(226, 204, 214, 0.9);
  font-size: 12px;
  color: var(--ink, #4a3140);
  background: #fff;
  min-width: 220px;
}

.qihu-table-wrap {
  overflow-x: auto;
}

.qihu-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}

.qihu-table-plan {
  table-layout: fixed;
  min-width: 1280px;
}

.qihu-table-missing {
  table-layout: fixed;
  min-width: 960px;
}

.qihu-table th,
.qihu-table td {
  padding: 8px 10px;
  border-bottom: 1px solid rgba(235, 217, 224, 0.65);
  text-align: left;
  vertical-align: middle;
}

.cell-ellipsis {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.cell-wrap {
  word-break: break-word;
}

.cell-date {
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

.qihu-pill-group {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  align-items: center;
  min-width: 0;
  max-width: 100%;
}

.qihu-pill-group .qihu-pill {
  max-width: 100%;
  box-sizing: border-box;
  white-space: normal;
  word-break: break-word;
  line-height: 1.35;
  margin: 0;
}

.qihu-exec-cell {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
}

.qihu-pagination {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  padding-top: 12px;
}

.qihu-page-info {
  font-size: 12px;
  color: var(--muted, #7d6272);
}

.qihu-page-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.qihu-page-size {
  min-width: 120px;
}

.qihu-table th {
  color: var(--muted, #7d6272);
  font-weight: 600;
  white-space: nowrap;
}

.qihu-sub-note {
  margin-top: 2px;
  font-size: 11px;
  color: #0e6ad8;
}

.qihu-empty {
  text-align: center;
  color: var(--muted, #7d6272);
  padding: 20px 10px !important;
}

.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}

.qihu-pill {
  display: inline-block;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  margin: 2px 4px 2px 0;
  white-space: nowrap;
}

.pill-blue {
  background: #e9f2ff;
  color: #1659b5;
}

.pill-amber {
  background: #fff5e5;
  color: #a65c00;
}

.pill-rose {
  background: #fdecef;
  color: #b42646;
}

.pill-green {
  background: #eefaf2;
  color: #1f7a44;
}

.qihu-rules-panel {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.qihu-rules-block h4 {
  margin: 0 0 8px;
  font-size: 13px;
  color: var(--ink, #4a3140);
}

.qihu-code {
  margin: 0;
  padding: 10px 12px;
  border-radius: 10px;
  background: #faf5f7;
  border: 1px solid rgba(226, 204, 214, 0.7);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  overflow-x: auto;
  color: var(--ink, #4a3140);
}
</style>

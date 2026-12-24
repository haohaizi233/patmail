<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import ThemeSelect from '../../shell/components/ThemeSelect.vue'
import WDatePicker from '../../shell/components/WDatePicker.vue'
import { FILE_SEARCH_TIMEOUT_MS, type FileSearchTimeoutMs } from '../../api/file-search-params'
import type { PatentFile } from '../../api/file-search-types'
import { downloadXlsxSheets } from '../../customer/xlsx-table'
import { TCL_IPMS_DOWNLOAD_NAME_TEMPLATE, TCL_IPMS_DOWNLOAD_NAME_TEMPLATE_ID } from '../../query/file-builtin-templates'
import { createRecoveryClient } from '../../recovery/client'
import { useWriteSwitch } from '../../settings/use-write-switch'
import { scopeFromConnection } from '../../shared/connection'
import { MessageType, type MessageBridge } from '../../shared/message'
import type {
  TclEasyTemplateOption,
  TclIpmsArchiveStatus,
  TclIpmsBatchDocItem,
  TclIpmsSessionInfo,
  TclParseType,
  TclUploadReceipt,
} from '../../shared/tcl-transfer-channel'
import { PermitPool } from '../../utils/permit-pool'
import { useTopProgress, type TopProgress } from '../composables/useTopProgress'
import { useWorkspace } from '../composables/useWorkspace'
import { confirmDialog } from '../dialog'
import { runPagedFetch, type PageFetchResult } from '../page-pool'
import { createWorkflowBridge } from '../services/full-page-bridge'
import {
  checkTclIpmsSession,
  listTclEasyTemplates,
  listTclIpmsTabs,
  openTclIpmsTab,
  syncTclWalStates,
  transferTclFromEasy,
  uploadTclLocalZip,
  verifyTclIpmsArchive,
} from '../services/tcl-automation-client'
import { batchMarkEasyFilesReceiptRegistered } from '../services/easy-file-status-client'
import {
  formatTclIpmsArchiveSummary,
  formatTclIpmsBatchSummary,
  formatTclIpmsDocBadge,
  inspectTclZipContent,
  isTclParserBusy,
  matchTclFileToIpmsDoc,
} from '../../workflow/tcl-status-resilience'
import {
  buildTclArchiveName,
  buildTclExportSheets,
  parseTclDeskSnapshot,
  patentFileToTclRecord,
  recommendedParseTypeForFileClass,
  TCL_DEFAULT_QUERY,
  TCL_FILE_CLASS_OPTIONS,
  TCL_PARSE_TYPE_OPTIONS,
  tclDeskScope,
  type TclDeskSnapshot,
  type TclFileClass,
  type TclFileRecord,
} from '../../workflow/tcl-transfer'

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

const CONCURRENCY = 6
const PAGE_SIZE = 100
const LOCAL_CHUNK_BYTES = 256 * 1024
const bridge: MessageBridge = createWorkflowBridge('tcl-ipms-transfer')
const recovery = createRecoveryClient()
const { connection } = useWorkspace()
const { open: writeSwitchOpen } = useWriteSwitch()

const currentAccount = computed(() => scopeFromConnection(connection.value))
const isEasyConnected = computed(() => Boolean(currentAccount.value))
const easyConnectedLabel = computed(() => {
  const account = currentAccount.value
  if (!account) return '未连接 EASY 账号，请先在浏览器中登录 EASY 系统'
  const who = connection.value.displayName || account.operatorId
  const host = account.easyOrigin.replace(/^https?:\/\//, '')
  return who ? `EASY 已连接（${who} · ${host}）` : `EASY 已连接（${host}）`
})

function todayDate(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

const customerName = ref<string>(TCL_DEFAULT_QUERY.customerName)
const updateStart = ref<string>(TCL_DEFAULT_QUERY.updateStart)
const updateEnd = ref<string>(todayDate())
const fileClass = ref<TclFileClass>(TCL_DEFAULT_QUERY.fileClass)
const timeoutMs = ref<FileSearchTimeoutMs>(300_000)
const templateId = ref<string>(TCL_IPMS_DOWNLOAD_NAME_TEMPLATE_ID)
const parseType = ref<TclParseType>(TCL_DEFAULT_QUERY.defaultParseType)
const keyword = ref('')

const templateList = ref<TclEasyTemplateOption[]>([])
const ipmsSession = ref<TclIpmsSessionInfo | null>(null)
const ipmsChecking = ref(false)
const ipmsStatusText = ref('待检测 TCL IPMS 连接')
const ipmsArchiveStatus = ref<TclIpmsArchiveStatus | null>(null)
const verifyingArchive = ref(false)
const archivePolling = ref(false)
const archivePollTimedOut = ref(false)

const timeoutOptions = FILE_SEARCH_TIMEOUT_MS.map(ms => ({
  value: ms,
  label: `${Math.round(ms / 60_000)} 分钟`,
}))
const templateOptions = computed(() => [
  { value: TCL_IPMS_DOWNLOAD_NAME_TEMPLATE_ID, label: TCL_IPMS_DOWNLOAD_NAME_TEMPLATE.name },
  { value: '', label: '使用原文件名（不套模板）' },
  ...templateList.value.map(t => ({ value: t.id, label: t.tempName })),
])
const fileClassOptions = TCL_FILE_CLASS_OPTIONS.map(o => ({ value: o.value, label: o.label }))
const parseTypeOptions = TCL_PARSE_TYPE_OPTIONS.map(o => ({ value: o.value, label: o.label }))

const running = ref(false)
const uploading = ref(false)
const markingCompleted = ref(false)
const markedCompletedIds = ref<Set<string>>(new Set())
const errorMessage = ref('')
const statusMessage = ref('')
const totalPages = ref(1)
const completedPages = ref(0)
const rawFiles = ref<TclFileRecord[]>([])
const selectedFileIds = ref<Set<string>>(new Set())
const receiptsByFileId = ref<Record<string, TclUploadReceipt>>({})
const detailReceipt = ref<TclUploadReceipt | null>(null)
const localFileInput = ref<HTMLInputElement | null>(null)

let disposed = false
let runToken = 0
let activeController: AbortController | null = null
let deskRestoredScope: string | null = null
let isRestoringDesk = false
let deskPersistTimer: ReturnType<typeof setTimeout> | null = null
let deskDirty = false
let ipmsRefreshInFlight = false
let ipmsRefreshQueued = false
let ipmsRefreshTimer: ReturnType<typeof setTimeout> | null = null
let ipmsPollTimer: ReturnType<typeof setInterval> | null = null
let archivePollTimer: ReturnType<typeof setTimeout> | null = null
let archivePollTargetName = ''
let archivePollAttempts = 0
let archivePollExpectedCount = 0
let archivePollStableCount = 0
let archivePollLastTotal = -1
const ARCHIVE_POLL_MAX_ATTEMPTS = 40
const ARCHIVE_POLL_INTERVAL_MS = 3000
const IPMS_AUTO_POLL_MS = 4000
const seenFileIds = new Set<string>()

const ipmsConnected = computed(() => Boolean(ipmsSession.value?.authenticated))
const ipmsBadgeLabel = computed(() => {
  if (ipmsChecking.value) return 'TCL IPMS 检测中...'
  if (ipmsSession.value?.authenticated) {
    return ipmsSession.value.userName
      ? `IPMS 已登录（${ipmsSession.value.userName}）`
      : 'IPMS 已登录'
  }
  return ipmsStatusText.value
})

const filteredRows = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  if (!kw) return rawFiles.value
  return rawFiles.value.filter(r => {
    const hay = `${r.caseVolume} ${r.customerVolume} ${r.applicationNo} ${r.caseName} ${r.fileDescription} ${r.fileName}`.toLowerCase()
    return hay.includes(kw)
  })
})

const uploadedCount = computed(() =>
  rawFiles.value.filter(r => receiptsByFileId.value[r.fileId]?.status === 'uploaded').length
)
const markCompletedFileIds = computed(() =>
  rawFiles.value
    .filter(r => receiptsByFileId.value[r.fileId]?.status === 'uploaded' && !markedCompletedIds.value.has(r.fileId))
    .map(r => r.fileId)
)
const pendingCount = computed(() =>
  rawFiles.value.filter(r => receiptsByFileId.value[r.fileId]?.status === 'pending_verification').length
)
const latestUploadedArchiveName = computed(() => {
  if (detailReceipt.value?.archiveName) return detailReceipt.value.archiveName
  const list = Object.values(receiptsByFileId.value)
    .filter(r => (r.status === 'uploaded' || r.status === 'pending_verification') && Boolean(r.archiveName))
    .sort((a, b) => (b.finishedAt || '').localeCompare(a.finishedAt || ''))
  return list[0]?.archiveName || ''
})
const batchDocByFileId = computed<Record<string, TclIpmsBatchDocItem>>(() => {
  const batch = ipmsArchiveStatus.value?.batch
  if (!batch || !batch.items.length) return {}
  const map: Record<string, TclIpmsBatchDocItem> = {}
  for (const row of rawFiles.value) {
    const matched = matchTclFileToIpmsDoc(row, batch.items)
    if (matched) map[row.fileId] = matched
  }
  return map
})
const selectableRows = computed(() =>
  rawFiles.value.filter(r => {
    const st = receiptsByFileId.value[r.fileId]?.status
    return st !== 'uploaded' && st !== 'pending_verification' && selectedFileIds.value.has(r.fileId)
  })
)
const allFilteredSelected = computed(() =>
  filteredRows.value.length > 0 && filteredRows.value.every(r => selectedFileIds.value.has(r.fileId))
)
const canStartSearch = computed(() =>
  !running.value && !uploading.value && Boolean(customerName.value.trim()) && Boolean(updateStart.value) && Boolean(updateEnd.value) && updateStart.value <= updateEnd.value
)

const topProgress = computed<TopProgress>(() => {
  if (uploading.value) {
    return {
      visible: true,
      done: 1,
      total: 2,
      percent: 55,
      eta: '',
      status: 'running',
      label: 'TCL 官文直传 IPMS',
      summary: `正在打包并上传 ${selectableRows.value.length || '本地'} 个文件`,
      detail: 'EASY 内存打包 ZIP → IPMS preSign 三步纯接口直传...',
    }
  }
  if (!running.value) {
    return { visible: false, done: 0, total: 0, percent: 0, eta: '', status: 'idle', label: '', summary: '', detail: '' }
  }
  const total = Math.max(1, totalPages.value)
  const done = completedPages.value
  return {
    visible: true,
    done,
    total,
    percent: Math.min(99, Math.max(5, Math.round((done / total) * 100))),
    eta: '',
    status: 'running',
    label: 'TCL 官文检索',
    summary: `已完成 ${done}/${total} 页 · 已拉取 ${rawFiles.value.length} 条`,
    detail: `客户：${customerName.value}`,
  }
})

useTopProgress(topProgress, computed(() => props.isActive))

function scheduleDeskPersist(): void {
  if (isRestoringDesk || disposed || !deskRestoredScope) return
  deskDirty = true
  if (deskPersistTimer) clearTimeout(deskPersistTimer)
  deskPersistTimer = setTimeout(() => {
    deskPersistTimer = null
    if (!deskDirty) return
    deskDirty = false
    void persistDeskSnapshot()
  }, 150)
}

async function persistDeskSnapshot(): Promise<void> {
  if (deskPersistTimer) {
    clearTimeout(deskPersistTimer)
    deskPersistTimer = null
  }
  deskDirty = false
  try {
    const scope = tclDeskScope(currentAccount.value)
    const snapshot: TclDeskSnapshot = {
      version: 1,
      savedAt: Date.now(),
      customerName: customerName.value,
      updateStart: updateStart.value,
      updateEnd: updateEnd.value,
      fileClass: fileClass.value,
      templateId: templateId.value,
      parseType: parseType.value,
      keyword: keyword.value,
      files: rawFiles.value,
      selectedFileIds: Array.from(selectedFileIds.value),
      receiptsByFileId: receiptsByFileId.value,
      statusMessage: statusMessage.value,
    }
    await recovery.put('workflow-desk', scope, JSON.parse(JSON.stringify(snapshot)))
    deskRestoredScope = scope
  } catch {
    // non-fatal
  }
}

async function syncWalReceipts(): Promise<void> {
  if (!isEasyConnected.value) return
  try {
    const res = await syncTclWalStates()
    if (!res.ok) return
    const nextReceipts = { ...receiptsByFileId.value }
    const nextSel = new Set(selectedFileIds.value)
    let changed = false
    for (const r of res.receipts) {
      for (const fid of r.fileIds) {
        const prev = nextReceipts[fid]
        if (!prev || prev.status !== r.status) {
          nextReceipts[fid] = r
          changed = true
        }
        if (r.status === 'uploaded' || r.status === 'pending_verification') {
          if (nextSel.delete(fid)) changed = true
        }
      }
    }
    if (changed) {
      receiptsByFileId.value = nextReceipts
      selectedFileIds.value = nextSel
      void persistDeskSnapshot()
    }
  } catch {
    // passive sync
  }
}

async function restoreDeskSnapshot(): Promise<void> {
  const scope = tclDeskScope(currentAccount.value)
  if (deskRestoredScope === scope) return
  isRestoringDesk = true
  try {
    const raw = await recovery.get('workflow-desk', scope)
    const snap = parseTclDeskSnapshot(raw)
    if (!snap) {
      deskRestoredScope = scope
      return
    }
    if (running.value || uploading.value) return
    if (snap.customerName) customerName.value = snap.customerName
    if (snap.updateStart) updateStart.value = snap.updateStart
    if (snap.updateEnd) updateEnd.value = snap.updateEnd
    fileClass.value = snap.fileClass
    if (snap.templateId) templateId.value = snap.templateId
    parseType.value = snap.parseType
    keyword.value = snap.keyword
    if (snap.files.length > 0) {
      rawFiles.value = snap.files
      seenFileIds.clear()
      for (const f of snap.files) seenFileIds.add(f.fileId)
      selectedFileIds.value = new Set(snap.selectedFileIds)
      receiptsByFileId.value = snap.receiptsByFileId
      statusMessage.value = snap.statusMessage
        ? snap.statusMessage.includes('已从本地 WAL 恢复') ? snap.statusMessage : `${snap.statusMessage}（已从本地 WAL 恢复）`
        : `已从本地 WAL 恢复 ${snap.files.length} 条记录`
      deskRestoredScope = scope
      await syncWalReceipts()
    } else {
      deskRestoredScope = scope
    }
  } catch {
    // ignore restore errors
  } finally {
    isRestoringDesk = false
  }
}

async function loadTemplates(): Promise<void> {
  if (!isEasyConnected.value) return
  try {
    const res = await listTclEasyTemplates()
    if (!res.ok) return
    templateList.value = res.templates
    const currentIsValidAccountTpl = res.templates.some(t => t.id === templateId.value)
    const currentIsBuiltin = templateId.value === TCL_IPMS_DOWNLOAD_NAME_TEMPLATE_ID
    if (!currentIsValidAccountTpl) {
      const preferred = res.templates.find(t => t.tempName.includes(TCL_DEFAULT_QUERY.defaultTemplateKeyword))
      if (preferred && (!templateId.value || currentIsBuiltin || !currentIsValidAccountTpl)) {
        templateId.value = preferred.id
      } else if (!currentIsBuiltin && templateId.value !== '') {
        templateId.value = TCL_IPMS_DOWNLOAD_NAME_TEMPLATE_ID
      }
    }
  } catch {
    // keep built-in fallback template
  }
}

function stopArchivePolling(): void {
  if (archivePollTimer) {
    clearTimeout(archivePollTimer)
    archivePollTimer = null
  }
  archivePolling.value = false
}

function scheduleNextArchivePoll(): void {
  if (archivePollTimer) {
    clearTimeout(archivePollTimer)
    archivePollTimer = null
  }
  if (disposed) return
  if (!props.isActive || (typeof document !== 'undefined' && document.visibilityState !== 'visible')) {
    archivePolling.value = true
    return
  }
  archivePolling.value = true
  archivePollTimer = setTimeout(() => {
    archivePollTimer = null
    if (disposed || !archivePolling.value) return
    if (!props.isActive || (typeof document !== 'undefined' && document.visibilityState !== 'visible')) return
    void verifyArchiveStatus(archivePollTargetName || undefined, false, true)
  }, ARCHIVE_POLL_INTERVAL_MS)
}

function resolveExpectedCountForArchive(archiveName: string): number {
  if (!archiveName) return 0
  const hit = Object.values(receiptsByFileId.value).find(r => r.archiveName === archiveName && r.fileIds.length > 0)
  return hit ? hit.fileIds.length : 0
}

function syncIpmsAutoPoll(): void {
  const shouldPoll = !disposed && !ipmsConnected.value && props.isActive &&
    (typeof document === 'undefined' || document.visibilityState === 'visible')
  if (shouldPoll) {
    if (!ipmsPollTimer) {
      ipmsPollTimer = setInterval(() => {
        if (disposed || ipmsConnected.value || !props.isActive) {
          syncIpmsAutoPoll()
          return
        }
        if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
        void refreshIpmsStatus(true)
      }, IPMS_AUTO_POLL_MS)
    }
  } else if (ipmsPollTimer) {
    clearInterval(ipmsPollTimer)
    ipmsPollTimer = null
  }
}

function scheduleIpmsRefresh(silent = true): void {
  if (disposed) return
  if (ipmsRefreshTimer) clearTimeout(ipmsRefreshTimer)
  ipmsRefreshTimer = setTimeout(() => {
    ipmsRefreshTimer = null
    if (!disposed) void refreshIpmsStatus(silent)
  }, 250)
}

async function refreshIpmsStatus(silent = false): Promise<void> {
  if (disposed) return
  if (ipmsRefreshInFlight) {
    ipmsRefreshQueued = true
    return
  }
  ipmsRefreshInFlight = true
  const wasConnected = ipmsConnected.value
  if (!silent || !ipmsSession.value) ipmsChecking.value = true
  try {
    const tabsRes = await listTclIpmsTabs()
    if (!tabsRes.ok || tabsRes.tabs.length === 0) {
      ipmsSession.value = null
      ipmsStatusText.value = '未打开 TCL IPMS 标签页（需免 VPN 直连）'
      return
    }
    let firstFailure: { session: TclIpmsSessionInfo | null; text: string } | null = null
    let authenticatedSession: TclIpmsSessionInfo | null = null
    for (const tab of tabsRes.tabs) {
      const checkRes = await checkTclIpmsSession(tab.tabId)
      if (checkRes.ok && checkRes.session) {
        if (checkRes.session.authenticated) {
          authenticatedSession = checkRes.session
          break
        }
        if (!firstFailure) {
          firstFailure = {
            session: checkRes.session,
            text: checkRes.session.error || '未登录 TCL IPMS',
          }
        }
      } else if (!firstFailure) {
        firstFailure = {
          session: null,
          text: !checkRes.ok ? checkRes.error : '检测失败',
        }
      }
    }
    if (authenticatedSession) {
      ipmsSession.value = authenticatedSession
      ipmsStatusText.value = '已登录'
      if (!wasConnected && latestUploadedArchiveName.value &&
        (!ipmsArchiveStatus.value || isTclParserBusy(ipmsArchiveStatus.value.status) || isTclParserBusy(ipmsArchiveStatus.value.batch?.parserStatus))) {
        void verifyArchiveStatus(latestUploadedArchiveName.value, false, true)
      }
    } else if (firstFailure) {
      ipmsSession.value = firstFailure.session
      ipmsStatusText.value = firstFailure.text
    }
  } catch (err) {
    ipmsSession.value = null
    ipmsStatusText.value = err instanceof Error ? err.message : '检测 TCL IPMS 失败'
  } finally {
    ipmsChecking.value = false
    ipmsRefreshInFlight = false
    syncIpmsAutoPoll()
    if (ipmsRefreshQueued && !disposed) {
      ipmsRefreshQueued = false
      scheduleIpmsRefresh(true)
    }
  }
}

async function openIpms(view: 'upload' | 'loop' = 'upload'): Promise<void> {
  const res = await openTclIpmsTab(view)
  if (!res.ok) {
    errorMessage.value = res.error
    return
  }
  statusMessage.value = view === 'loop'
    ? '已切换到 TCL IPMS 归档进度页。'
    : '已打开 TCL IPMS 页面，登录完成后将自动检测连接状态。'
  scheduleIpmsRefresh(true)
}

async function verifyArchiveStatus(archiveName?: string, waitForIdle = false, silent = false): Promise<void> {
  if (verifyingArchive.value || disposed) return
  if (!silent) {
    archivePollAttempts = 0
    archivePollTimedOut.value = false
    archivePollStableCount = 0
    archivePollLastTotal = -1
  }
  const targetName = typeof archiveName === 'string' && archiveName.trim()
    ? archiveName.trim()
    : latestUploadedArchiveName.value
  if (targetName && targetName !== archivePollTargetName) {
    archivePollAttempts = 0
    archivePollStableCount = 0
    archivePollLastTotal = -1
  }
  archivePollTargetName = targetName
  archivePollExpectedCount = resolveExpectedCountForArchive(targetName)

  verifyingArchive.value = true
  if (!silent) errorMessage.value = ''
  try {
    const res = await verifyTclIpmsArchive(ipmsSession.value?.tabId, targetName || undefined, waitForIdle)
    if (disposed) return
    if (!res.ok) {
      stopArchivePolling()
      if (!silent) errorMessage.value = res.error
      return
    }
    const busy = isTclParserBusy(res.archive.status) || isTclParserBusy(res.archive.batch?.parserStatus)
    if (!busy) {
      stopArchivePolling()
      archivePollTimedOut.value = false
      archivePollStableCount = 0
      archivePollLastTotal = -1
      ipmsArchiveStatus.value = res.archive
      if (res.archive.batch) {
        const summary = formatTclIpmsBatchSummary(res.archive.batch)
        statusMessage.value = summary
        if (res.archive.batch.totalCount === 0) {
          errorMessage.value = summary
        }
      } else {
        statusMessage.value = formatTclIpmsArchiveSummary(res.archive)
      }
      return
    }

    const batchTotal = res.archive.batch?.totalCount ?? 0
    if (batchTotal > 0 && archivePollExpectedCount > 0 && batchTotal >= archivePollExpectedCount) {
      if (batchTotal === archivePollLastTotal) archivePollStableCount += 1
      else archivePollStableCount = 1
      archivePollLastTotal = batchTotal
      if (archivePollStableCount >= 3) {
        stopArchivePolling()
        archivePollTimedOut.value = false
        const converged: TclIpmsArchiveStatus = {
          ...res.archive,
          status: 'MATCHED',
          ...(res.archive.batch ? { batch: { ...res.archive.batch, parserStatus: 'MATCHED' } } : {}),
        }
        ipmsArchiveStatus.value = converged
        statusMessage.value = converged.batch
          ? formatTclIpmsBatchSummary(converged.batch)
          : formatTclIpmsArchiveSummary(converged)
        return
      }
    } else {
      archivePollStableCount = 0
      archivePollLastTotal = batchTotal
    }

    ipmsArchiveStatus.value = res.archive
    if (res.archive.batch) {
      statusMessage.value = formatTclIpmsBatchSummary(res.archive.batch)
    } else {
      statusMessage.value = formatTclIpmsArchiveSummary(res.archive)
    }

    archivePollAttempts += 1
    if (archivePollAttempts < ARCHIVE_POLL_MAX_ATTEMPTS && !disposed) {
      scheduleNextArchivePoll()
    } else {
      stopArchivePolling()
      archivePollTimedOut.value = true
      statusMessage.value = `IPMS 队列仍在解析中（${res.archive.status}），已停止自动轮询，可点击「核验 IPMS 解析状态」手动刷新或前往 IPMS 归档进度页查看。`
    }
  } finally {
    verifyingArchive.value = false
  }
}

watch(fileClass, next => {
  if (isRestoringDesk) return
  parseType.value = recommendedParseTypeForFileClass(next)
})

watch([customerName, updateStart, updateEnd, fileClass, templateId, parseType, keyword], () => {
  scheduleDeskPersist()
})

watch(currentAccount, next => {
  if (next) {
    void loadTemplates()
    if (rawFiles.value.length === 0) void restoreDeskSnapshot()
    else void syncWalReceipts()
  }
})

const onWindowFocus = () => {
  scheduleIpmsRefresh(true)
  if (archivePolling.value && !archivePollTimer && !verifyingArchive.value) {
    scheduleNextArchivePoll()
  }
}
const onVisibilityChange = () => {
  syncIpmsAutoPoll()
  if (document.visibilityState === 'visible') {
    scheduleIpmsRefresh(true)
    if (archivePolling.value && !archivePollTimer && !verifyingArchive.value) {
      scheduleNextArchivePoll()
    }
  }
}
const onTabUpdated = (_tabId: number, changeInfo: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => {
  if (
    (changeInfo.url || changeInfo.status === 'complete' || changeInfo.title) &&
    (tab.url?.includes('ipms.tcl.com') || tab.url?.includes('.tcl.com') || tab.id === ipmsSession.value?.tabId)
  ) {
    scheduleIpmsRefresh(true)
  }
}
const onTabCreated = (tab: chrome.tabs.Tab) => {
  if (tab.url?.includes('ipms.tcl.com')) scheduleIpmsRefresh(true)
}
const onTabRemoved = (tabId: number) => {
  if (tabId === ipmsSession.value?.tabId || !ipmsConnected.value) scheduleIpmsRefresh(true)
}

watch(
  () => props.isActive,
  active => {
    syncIpmsAutoPoll()
    if (active) {
      scheduleIpmsRefresh(true)
      if (archivePolling.value && !archivePollTimer && !verifyingArchive.value) {
        scheduleNextArchivePoll()
      }
    }
  }
)

watch(ipmsConnected, () => {
  syncIpmsAutoPoll()
})

onMounted(() => {
  void restoreDeskSnapshot()
  void loadTemplates()
  void refreshIpmsStatus()
  syncIpmsAutoPoll()
  window.addEventListener('focus', onWindowFocus)
  document.addEventListener('visibilitychange', onVisibilityChange)
  try {
    chrome.tabs?.onUpdated?.addListener(onTabUpdated)
    chrome.tabs?.onCreated?.addListener(onTabCreated)
    chrome.tabs?.onRemoved?.addListener(onTabRemoved)
  } catch {
    // ignore outside extension runtime
  }
})

onBeforeUnmount(() => {
  window.removeEventListener('focus', onWindowFocus)
  document.removeEventListener('visibilitychange', onVisibilityChange)
  try {
    chrome.tabs?.onUpdated?.removeListener(onTabUpdated)
    chrome.tabs?.onCreated?.removeListener(onTabCreated)
    chrome.tabs?.onRemoved?.removeListener(onTabRemoved)
  } catch {
    // ignore outside extension runtime
  }
  if (ipmsRefreshTimer) {
    clearTimeout(ipmsRefreshTimer)
    ipmsRefreshTimer = null
  }
  if (ipmsPollTimer) {
    clearInterval(ipmsPollTimer)
    ipmsPollTimer = null
  }
  stopArchivePolling()
  if (deskDirty) void persistDeskSnapshot()
  else if (deskPersistTimer) {
    clearTimeout(deskPersistTimer)
    deskPersistTimer = null
  }
  disposed = true
  runToken += 1
  activeController?.abort()
  activeController = null
})

function appendFiles(items: readonly PatentFile[], token: number): void {
  if (disposed || token !== runToken) return
  const next: TclFileRecord[] = []
  for (const item of items) {
    const rec = patentFileToTclRecord(item)
    if (!rec.fileId || seenFileIds.has(rec.fileId)) continue
    seenFileIds.add(rec.fileId)
    next.push(rec)
  }
  if (next.length > 0) {
    rawFiles.value = [...rawFiles.value, ...next]
  }
}

async function startSearch(): Promise<void> {
  if (!canStartSearch.value) return
  errorMessage.value = ''
  statusMessage.value = ''
  if (!isEasyConnected.value) {
    errorMessage.value = '请先在浏览器中登录并连接 EASY 系统。'
    return
  }
  runToken += 1
  const token = runToken
  activeController?.abort()
  const controller = new AbortController()
  activeController = controller

  running.value = true
  rawFiles.value = []
  markedCompletedIds.value = new Set()
  seenFileIds.clear()
  totalPages.value = 1
  completedPages.value = 0
  statusMessage.value = '正在查询第 1 页以探测总页数...'

  const resolvedFields: Record<string, string> = {
    customer_name_vague: customerName.value.trim(),
    flow_direction: TCL_DEFAULT_QUERY.flowDirection,
    fileclass: fileClass.value,
    file_status: TCL_DEFAULT_QUERY.fileStatus,
    update_s: updateStart.value,
    update_e: updateEnd.value,
  }
  const pool = new PermitPool(CONCURRENCY)

  try {
    const firstRes = await pool.run(() => bridge.request({
      type: MessageType.SearchFiles,
      payload: {
        query: { resolvedFields, pageIndex: 1, pageSize: PAGE_SIZE },
        timeoutMs: timeoutMs.value,
        batch: true,
      },
    }, controller.signal), controller.signal)
    if (disposed || token !== runToken || controller.signal.aborted) return
    if (firstRes.type === MessageType.Error) throw new Error(firstRes.payload.message)
    if (firstRes.type !== MessageType.SearchFilesResult || !firstRes.payload.ok) {
      throw new Error(firstRes.type === MessageType.SearchFilesResult && !firstRes.payload.ok
        ? firstRes.payload.error.message
        : 'EASY 文件查询返回异常。')
    }
    const firstData = firstRes.payload.data
    totalPages.value = Math.max(1, firstData.totalPages)
    completedPages.value = 1
    appendFiles(firstData.items, token)

    if (firstData.total > 0 && totalPages.value > 1) {
      const remaining = Array.from({ length: totalPages.value - 1 }, (_, i) => i + 2)
      const fetchPage = async (page: number): Promise<PageFetchResult<PatentFile>> => {
        if (disposed || token !== runToken || controller.signal.aborted) return { ok: false, session: false }
        const res = await pool.run(() => bridge.request({
          type: MessageType.SearchFiles,
          payload: {
            query: { resolvedFields, pageIndex: page, pageSize: PAGE_SIZE },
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
          appendFiles(items, token)
          statusMessage.value = `6 路并发流式拉取中：已完成 ${completedPages.value}/${totalPages.value} 页（共 ${rawFiles.value.length} 条）`
        },
      })
      if (disposed || token !== runToken || controller.signal.aborted) return
      if (missed.length > 0) {
        throw new Error(`部分页面拉取失败（第 ${missed.slice(0, 5).join('、')} 页）。`)
      }
    }

    const nextSel = new Set<string>()
    for (const r of rawFiles.value) {
      const st = receiptsByFileId.value[r.fileId]?.status
      if (st !== 'uploaded' && st !== 'pending_verification') nextSel.add(r.fileId)
    }
    selectedFileIds.value = nextSel
    await syncWalReceipts()
    statusMessage.value = `检索完成：共 ${rawFiles.value.length} 条未处理 CPC 官文。`
    await persistDeskSnapshot()
  } catch (err) {
    if (controller.signal.aborted) {
      statusMessage.value = `已停止检索（保留 ${rawFiles.value.length} 条结果）。`
    } else {
      errorMessage.value = err instanceof Error ? err.message : String(err)
    }
  } finally {
    if (!disposed && token === runToken) {
      running.value = false
      activeController = null
    }
  }
}

function stopSearch(): void {
  if (!running.value) return
  activeController?.abort()
}

function toggleSelectAll(): void {
  const next = new Set(selectedFileIds.value)
  if (allFilteredSelected.value) {
    for (const r of filteredRows.value) next.delete(r.fileId)
  } else {
    for (const r of filteredRows.value) {
      const st = receiptsByFileId.value[r.fileId]?.status
      if (st !== 'uploaded' && st !== 'pending_verification') next.add(r.fileId)
    }
  }
  selectedFileIds.value = next
  scheduleDeskPersist()
}

function toggleRow(fileId: string): void {
  const next = new Set(selectedFileIds.value)
  if (next.has(fileId)) next.delete(fileId)
  else next.add(fileId)
  selectedFileIds.value = next
  scheduleDeskPersist()
}

import { executeWorkflowAction } from '../../workflow/runtime/execution-runtime'

async function runTransferToIpms(resumeReceipt?: TclUploadReceipt): Promise<void> {
  await executeWorkflowAction({
    workflowId: 'tclTransfer',
    completionMode: 'explicit',
    action: async handle => {
      const beforeUploaded = uploadedCount.value
      await runTransferToIpmsInner(resumeReceipt)
      const newlyUploaded = Math.max(0, uploadedCount.value - beforeUploaded)
      if (newlyUploaded > 0) {
        handle.recordResult({ resultStatus: 'verified', count: newlyUploaded })
      }
      if (errorMessage.value) {
        handle.fail(new Error(errorMessage.value))
      } else {
        handle.complete({ status: newlyUploaded > 0 ? 'success' : 'no_op' })
      }
    },
  })
}

async function runTransferToIpmsInner(resumeReceipt?: TclUploadReceipt): Promise<void> {
  if (running.value || uploading.value) return
  errorMessage.value = ''
  statusMessage.value = ''
  if (!writeSwitchOpen.value) {
    errorMessage.value = '写开关已关闭，请先在系统设置开启「写开关」。'
    return
  }
  if (!isEasyConnected.value) {
    errorMessage.value = '请先连接已登录的 EASY 系统。'
    return
  }
  if (!ipmsConnected.value) {
    await refreshIpmsStatus()
    if (!ipmsConnected.value) {
      errorMessage.value = '未检测到已登录的 TCL IPMS 标签页，请先打开并登录（需免 VPN 直连）。'
      return
    }
  }
  const resumeIdSet = resumeReceipt ? new Set(resumeReceipt.fileIds) : null
  const targets = resumeIdSet
    ? rawFiles.value.filter(r => {
        const st = receiptsByFileId.value[r.fileId]?.status
        return resumeIdSet.has(r.fileId) && st !== 'uploaded' && st !== 'pending_verification'
      })
    : selectableRows.value
  if (!targets.length) {
    errorMessage.value = '请先勾选待上传的 CPC 官文。'
    return
  }
  const tplName =
    templateId.value === TCL_IPMS_DOWNLOAD_NAME_TEMPLATE_ID
      ? TCL_IPMS_DOWNLOAD_NAME_TEMPLATE.name
      : templateList.value.find(t => t.id === templateId.value)?.tempName || '原文件名'

  let resumeFileGuid = resumeReceipt?.fileGuid || ''
  let batchKey = resumeReceipt?.batchKey || targets.map(r => r.fileId).sort().join(',').slice(0, 120)
  let archiveName = resumeReceipt?.archiveName || buildTclArchiveName(tplName)
  if (!resumeReceipt) {
    const sharedGuids = new Set(
      targets
        .map(r => receiptsByFileId.value[r.fileId])
        .filter((rc): rc is TclUploadReceipt => Boolean(rc && rc.status === 'failed' && rc.retryable !== false && rc.fileGuid))
        .map(rc => rc.fileGuid!)
    )
    if (sharedGuids.size === 1) {
      const firstReceipt = receiptsByFileId.value[targets[0].fileId]
      if (firstReceipt && firstReceipt.fileIds.length === targets.length) {
        resumeFileGuid = [...sharedGuids][0]
        batchKey = firstReceipt.batchKey
        if (firstReceipt.archiveName) archiveName = firstReceipt.archiveName
      }
    }
  }

  const allPdfWithCpc = parseType.value === 'cpc' && targets.every(r => /\.pdf$/i.test(r.fileName.trim()))
  const purePdfTip = allPdfWithCpc
    ? '\n提示：检测到所选文件均为纯 PDF，打包后若不含 CPC XML 将自动切换为 ocr 识别解析，避免 IPMS 入库 0 条。'
    : ''
  const confirmed = await confirmDialog({
    title: resumeFileGuid
      ? `确认从断点续传 ${targets.length} 份官文到 TCL IPMS？`
      : `确认打包并直传 ${targets.length} 份官文到 TCL IPMS？`,
    message: resumeFileGuid
      ? `来源系统：${easyConnectedLabel.value}\n断点缓存：guid ${resumeFileGuid.slice(0, 8)}...\n目标解析：${parseType.value}\n压缩包名：${archiveName}\n将跳过重命名与重新打包，直接从已保存的 EASY 打包缓存续传至 IPMS（若缓存已过期将自动回退重新打包）。${purePdfTip}`
      : `来源系统：${easyConnectedLabel.value}\n命名模板：${tplName}\n目标解析：${parseType.value}\n压缩包名：${archiveName}\n将纯接口内存打包并通过 preSign 三步直传，不落地多余临时文件。${purePdfTip}`,
    confirmLabel: resumeFileGuid ? '开始断点续传' : '开始打包并直传',
  })
  if (!confirmed) return

  uploading.value = true
  try {
    const res = await transferTclFromEasy({
      batchKey,
      items: targets.map(r => ({ fileId: r.fileId, fileNo: r.fileNo, fileName: r.fileName })),
      tempId: templateId.value,
      archiveName,
      parseType: parseType.value,
      ipmsTabId: ipmsSession.value?.tabId,
      resumeFileGuid: resumeFileGuid || undefined,
    })
    if (res.receipt) {
      const nextReceipts = { ...receiptsByFileId.value }
      const nextSel = new Set(selectedFileIds.value)
      for (const fid of res.receipt.fileIds) {
        nextReceipts[fid] = res.receipt
        if (res.receipt.status === 'uploaded' || res.receipt.status === 'pending_verification') {
          nextSel.delete(fid)
        }
      }
      receiptsByFileId.value = nextReceipts
      selectedFileIds.value = nextSel
      detailReceipt.value = res.receipt
    }
    if (res.ok) {
      const actualParseType = res.receipt.parseType || parseType.value
      const switchNote = actualParseType !== parseType.value
        ? `，已自动切换为 ${actualParseType} 解析`
        : ''
      statusMessage.value = `上传成功：${res.receipt.archiveName}（已触发 ${actualParseType} 智能解析${switchNote}）。`
      void verifyArchiveStatus(res.receipt.archiveName, true)
    } else {
      errorMessage.value = res.error
    }
    await persistDeskSnapshot()
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : String(err)
    await syncWalReceipts()
  } finally {
    uploading.value = false
  }
}

function triggerLocalZipUpload(): void {
  if (!writeSwitchOpen.value) {
    errorMessage.value = '写开关已关闭，请先在系统设置开启「写开关」。'
    return
  }
  localFileInput.value?.click()
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const stride = 0x8000
  for (let i = 0; i < bytes.length; i += stride) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + stride, bytes.length)))
  }
  return btoa(binary)
}

async function onLocalZipSelected(ev: Event): Promise<void> {
  const input = ev.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  errorMessage.value = ''
  statusMessage.value = ''
  if (!ipmsConnected.value) {
    await refreshIpmsStatus()
    if (!ipmsConnected.value) {
      errorMessage.value = '未检测到已登录的 TCL IPMS 标签页，请先打开并登录。'
      return
    }
  }
  uploading.value = true
  try {
    const bytes = new Uint8Array(await file.arrayBuffer())
    let effectiveParseType: TclParseType = parseType.value
    let autoSwitchedToOcr = false
    if (parseType.value === 'cpc') {
      const zipInfo = inspectTclZipContent(bytes)
      if (zipInfo.isPurePdfZip) {
        effectiveParseType = 'ocr'
        autoSwitchedToOcr = true
      }
    }
    const chunksBase64: string[] = []
    for (let off = 0; off < bytes.byteLength; off += LOCAL_CHUNK_BYTES) {
      chunksBase64.push(bytesToBase64(bytes.subarray(off, Math.min(off + LOCAL_CHUNK_BYTES, bytes.byteLength))))
    }
    const res = await uploadTclLocalZip({
      batchKey: `local:${file.name}:${file.size}:${file.lastModified}`,
      archiveName: file.name,
      chunksBase64,
      byteLength: bytes.byteLength,
      parseType: effectiveParseType,
      ipmsTabId: ipmsSession.value?.tabId,
    })
    if (res.receipt) detailReceipt.value = res.receipt
    if (res.ok) {
      statusMessage.value = autoSwitchedToOcr
        ? `本地 ZIP 已上传至 TCL IPMS：${file.name}（检测到纯 PDF 压缩包，已自动使用 ocr 解析）`
        : `本地 ZIP 已上传至 TCL IPMS：${file.name}`
      void verifyArchiveStatus(file.name, true)
    } else errorMessage.value = res.error
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : String(err)
  } finally {
    uploading.value = false
  }
}

function exportExcel(): void {
  const sheets = buildTclExportSheets(rawFiles.value, receiptsByFileId.value)
  downloadXlsxSheets(sheets, `TCL实业官文清单_${todayDate().replace(/-/g, '')}.xlsx`)
}

function receiptLabel(r?: TclUploadReceipt): string {
  if (!r) return '待上传'
  if (r.status === 'uploaded') return '已上传 IPMS'
  if (r.status === 'pending_verification') return '待核验'
  return '失败'
}

async function markUploadedAsCompleted(): Promise<void> {
  if (markingCompleted.value || uploading.value || running.value) return
  const ids = markCompletedFileIds.value
  if (!ids.length) return
  errorMessage.value = ''
  statusMessage.value = ''
  if (!writeSwitchOpen.value) {
    errorMessage.value = '写开关已关闭，请先在系统设置开启「写开关」。'
    return
  }
  if (!isEasyConnected.value) {
    errorMessage.value = '请先连接已登录的 EASY 系统。'
    return
  }
  const confirmed = await confirmDialog({
    title: `确认将 ${ids.length} 份官文标为「已登回执 (FN)」？`,
    message: '直接复用本次查询结果中的 file_id，通过 SaveFileReceiveInfo (isbatch=true) 批量改为「已登回执」，不重新检索 EASY。',
    confirmLabel: '确认标为已登回执',
  })
  if (!confirmed) return
  markingCompleted.value = true
  try {
    const res = await batchMarkEasyFilesReceiptRegistered('tcl-ipms-transfer', ids)
    if (res.ok) {
      const idSet = new Set(ids)
      const next = new Set(markedCompletedIds.value)
      for (const id of ids) next.add(id)
      markedCompletedIds.value = next
      rawFiles.value = rawFiles.value.map(r => (idSet.has(r.fileId) ? { ...r, fileStatus: '已登回执' } : r))
      await persistDeskSnapshot()
      statusMessage.value = `已在 EASY 批量标为「已登回执」：成功 ${res.updatedCount} 条${res.skippedCount > 0 ? `（跳过已登回执 ${res.skippedCount} 条）` : ''}。`
    } else {
      errorMessage.value = res.error
    }
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : String(err)
  } finally {
    markingCompleted.value = false
  }
}
</script>

<template>
  <div class="tcl-page">
    <div class="tcl-card">
      <div class="tcl-card-head">
        <div>
          <h3>1. 系统连接与检索范围</h3>
          <p class="tcl-sub">纯接口、无 sleep 打通 EASY → TCL IPMS：智能复用当前已连接 EASY 系统，按命名模板内存打包 ZIP，通过 preSign 三步直传并受双层 WAL 保护。</p>
        </div>
        <div class="tcl-badges">
          <div class="tcl-conn-badge" :class="{ ready: isEasyConnected }">
            <span class="tcl-dot" />
            <span>{{ easyConnectedLabel }}</span>
          </div>
          <div class="tcl-conn-badge" :class="{ ready: ipmsConnected }">
            <span class="tcl-dot" />
            <span>{{ ipmsBadgeLabel }}</span>
          </div>
          <div class="tcl-conn-badge" :class="{ ready: writeSwitchOpen }">
            <span class="tcl-dot" />
            <span>{{ writeSwitchOpen ? '写开关：已开启' : '写开关：只读拦截' }}</span>
          </div>
        </div>
      </div>

      <div class="tcl-form-row">
        <label class="tcl-field">
          <span>客户名称</span>
          <input v-model="customerName" type="text" class="tcl-input" :disabled="running" placeholder="TCL实业">
        </label>
        <label class="tcl-field">
          <span>上传起始日期</span>
          <WDatePicker v-model="updateStart" :disabled="running" />
        </label>
        <label class="tcl-field">
          <span>上传截止日期</span>
          <WDatePicker v-model="updateEnd" :disabled="running" />
        </label>
        <label class="tcl-field tcl-field-wide">
          <span>文件来源</span>
          <ThemeSelect v-model="fileClass" :options="fileClassOptions" :disabled="running || uploading" />
        </label>
        <label class="tcl-field tcl-field-wide">
          <span>EASY 命名模板</span>
          <ThemeSelect v-model="templateId" :options="templateOptions" :disabled="running || uploading" />
        </label>
        <label class="tcl-field">
          <span>IPMS 解析方式</span>
          <ThemeSelect v-model="parseType" :options="parseTypeOptions" :disabled="uploading" />
        </label>
        <label class="tcl-field">
          <span>单页超时</span>
          <ThemeSelect v-model="timeoutMs" :options="timeoutOptions" :disabled="running" />
        </label>
      </div>

      <div class="tcl-actions-row">
        <button
          v-if="!running"
          type="button"
          class="tcl-btn tcl-btn-primary"
          :disabled="!canStartSearch"
          @click="startSearch"
        >
          开始检索
        </button>
        <button v-else type="button" class="tcl-btn tcl-btn-danger" @click="stopSearch">
          停止检索
        </button>
        <button type="button" class="tcl-btn tcl-btn-ghost" :disabled="ipmsChecking" @click="() => refreshIpmsStatus(false)">
          刷新 IPMS 连接
        </button>
        <button type="button" class="tcl-btn tcl-btn-ghost" @click="openIpms('upload')">
          打开 TCL IPMS
        </button>
        <button type="button" class="tcl-btn tcl-btn-ghost" :disabled="rawFiles.length === 0" @click="exportExcel">
          导出清单 (.xlsx)
        </button>
      </div>

      <div class="tcl-fixed-tags">
        <span>流向：内-内 (II) / 外-内 (OI)</span>
        <span>来源：{{ fileClass === '.zip' ? '官方来文zip（原始 CPC 包）' : '官方来文(CPC文件)（拆解 PDF）' }}</span>
        <span>状态：未处理 (UN)</span>
        <span>网络提示：ipms.tcl.com 需免 VPN 直连</span>
        <span>保护：WorkflowWal 按 fileId 跨批次防重</span>
      </div>

      <p v-if="statusMessage" class="tcl-msg tcl-msg-info">{{ statusMessage }}</p>
      <p v-if="errorMessage" class="tcl-msg tcl-msg-err">{{ errorMessage }}</p>
    </div>

    <div class="tcl-card">
      <div class="tcl-stats-bar">
        <div class="tcl-stat">
          <span class="tcl-stat-label">未处理官文</span>
          <strong class="tcl-stat-val">{{ rawFiles.length }}</strong>
        </div>
        <div class="tcl-stat">
          <span class="tcl-stat-label">待直传勾选</span>
          <strong class="tcl-stat-val accent">{{ selectableRows.length }}</strong>
        </div>
        <div class="tcl-stat">
          <span class="tcl-stat-label">已上传 IPMS</span>
          <strong class="tcl-stat-val ok">{{ uploadedCount }}</strong>
        </div>
        <div class="tcl-stat">
          <span class="tcl-stat-label">待核验</span>
          <strong class="tcl-stat-val warn">{{ pendingCount }}</strong>
        </div>
      </div>

      <div class="tcl-toolbar">
        <div class="tcl-toolbar-left">
          <button
            type="button"
            class="tcl-btn tcl-btn-primary tcl-btn-sm"
            :disabled="uploading || running || selectableRows.length === 0"
            @click="() => runTransferToIpms()"
          >
            {{ uploading ? '正在打包上传...' : `一键打包并直传 IPMS (${selectableRows.length})` }}
          </button>
          <button
            type="button"
            class="tcl-btn tcl-btn-ghost tcl-btn-sm"
            :disabled="uploading || running"
            @click="triggerLocalZipUpload"
          >
            上传本地 ZIP
          </button>
          <button type="button" class="tcl-btn tcl-btn-ghost tcl-btn-sm" :disabled="verifyingArchive" @click="() => verifyArchiveStatus()">
            {{ verifyingArchive ? '核验中...' : '核验 IPMS 解析状态' }}
          </button>
          <button
            type="button"
            class="tcl-btn tcl-btn-ghost tcl-btn-sm"
            :disabled="markingCompleted || uploading || running || markCompletedFileIds.length === 0"
            @click="markUploadedAsCompleted"
          >
            {{ markingCompleted ? '标记中...' : `一键标为已登回执 (${markCompletedFileIds.length})` }}
          </button>
          <button type="button" class="tcl-btn tcl-btn-ghost tcl-btn-sm" @click="openIpms('loop')">
            查看 IPMS 归档进度
          </button>
          <span
            v-if="ipmsArchiveStatus"
            class="tcl-pill"
            :class="isTclParserBusy(ipmsArchiveStatus.status) || (ipmsArchiveStatus.unmatchedCount || 0) > 0 || (ipmsArchiveStatus.backedApproveCount || 0) > 0 ? 'pill-amber' : 'pill-green'"
          >
            {{ isTclParserBusy(ipmsArchiveStatus.status)
              ? ((ipmsArchiveStatus.batch?.totalCount ?? 0) > 0
                ? `IPMS 解析中（${ipmsArchiveStatus.status} · 已落库 ${ipmsArchiveStatus.batch!.totalCount} 条）`
                : archivePolling
                  ? `IPMS 解析中（${ipmsArchiveStatus.status} · 自动轮询中）`
                  : `IPMS 解析中（${ipmsArchiveStatus.status}）`)
              : `IPMS：已上传 ${ipmsArchiveStatus.uploadedTotal ?? 0} · 待审核 ${ipmsArchiveStatus.approveTotal ?? 0} · 已归档 ${ipmsArchiveStatus.archivedTotal ?? 0}` }}
          </span>
          <input ref="localFileInput" type="file" accept=".zip" class="tcl-hidden-input" @change="onLocalZipSelected">
        </div>
        <input
          v-model="keyword"
          type="text"
          class="tcl-input-search"
          placeholder="过滤文号 / 申请号 / 文件描述"
        >
      </div>

      <div class="tcl-table-wrap">
        <table class="tcl-table">
          <thead>
            <tr>
              <th style="width: 36px">
                <input type="checkbox" :checked="allFilteredSelected" :disabled="uploading || filteredRows.length === 0" @change="toggleSelectAll">
              </th>
              <th>我方文号</th>
              <th>客户文号</th>
              <th>申请号</th>
              <th>案件名称</th>
              <th>文件描述</th>
              <th>原文件名</th>
              <th>上传状态</th>
              <th>上传时间</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="filteredRows.length === 0">
              <td colspan="9" class="tcl-empty">{{ running ? '正在流式拉取...' : '暂无未处理 CPC 官文，点击「开始检索」获取。' }}</td>
            </tr>
            <tr v-for="row in filteredRows" :key="row.fileId">
              <td>
                <input
                  type="checkbox"
                  :checked="selectedFileIds.has(row.fileId)"
                  :disabled="uploading || ['uploaded', 'pending_verification'].includes(receiptsByFileId[row.fileId]?.status || '')"
                  @change="toggleRow(row.fileId)"
                >
              </td>
              <td class="mono">{{ row.caseVolume || '-' }}</td>
              <td class="mono">{{ row.customerVolume || '-' }}</td>
              <td class="mono">{{ row.applicationNo || '-' }}</td>
              <td>{{ row.caseName || '-' }}</td>
              <td>{{ row.fileDescription || '-' }}</td>
              <td>{{ row.fileName }}</td>
              <td>
                <div class="tcl-status-stack">
                  <span
                    class="tcl-pill"
                    :class="receiptsByFileId[row.fileId]?.status === 'uploaded' ? 'pill-green' : receiptsByFileId[row.fileId]?.status === 'pending_verification' ? 'pill-amber' : receiptsByFileId[row.fileId]?.status === 'failed' ? 'pill-rose' : 'pill-muted'"
                    :style="receiptsByFileId[row.fileId] ? 'cursor: pointer' : undefined"
                    @click="receiptsByFileId[row.fileId] && (detailReceipt = receiptsByFileId[row.fileId])"
                  >
                    {{ receiptLabel(receiptsByFileId[row.fileId]) }}
                  </span>
                  <span
                    v-if="batchDocByFileId[row.fileId]"
                    class="tcl-pill"
                    :class="formatTclIpmsDocBadge(batchDocByFileId[row.fileId]).tone === 'green' ? 'pill-green' : formatTclIpmsDocBadge(batchDocByFileId[row.fileId]).tone === 'amber' ? 'pill-amber' : 'pill-rose'"
                    :title="`${batchDocByFileId[row.fileId].parseFileName || ''} ${batchDocByFileId[row.fileId].matchSn || ''} ${batchDocByFileId[row.fileId].errorMsg || ''}`.trim()"
                  >
                    {{ formatTclIpmsDocBadge(batchDocByFileId[row.fileId]).label }}
                  </span>
                  <span
                    v-else-if="ipmsArchiveStatus?.batch && receiptsByFileId[row.fileId]?.archiveName === ipmsArchiveStatus.batch.archiveName && ipmsArchiveStatus.batch.totalCount === 0 && ipmsArchiveStatus.batch.parserStatus !== 'RUNNING' && ipmsArchiveStatus.batch.parserStatus !== 'INIT'"
                    class="tcl-pill pill-rose"
                    title="IPMS 列表中未查到该批次的入库记录"
                  >
                    IPMS 未入库
                  </span>
                </div>
              </td>
              <td class="mono">{{ row.uploadTime || '-' }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <div v-if="detailReceipt" class="tcl-modal-backdrop" @click.self="detailReceipt = null">
      <div class="tcl-modal">
        <div class="tcl-modal-head">
          <div>
            <h4>TCL IPMS 上传回执详情</h4>
            <p class="tcl-sub">{{ detailReceipt.archiveName }}</p>
          </div>
          <span
            class="tcl-pill"
            :class="detailReceipt.status === 'uploaded' ? 'pill-green' : detailReceipt.status === 'pending_verification' ? 'pill-amber' : 'pill-rose'"
          >
            {{ receiptLabel(detailReceipt) }}
          </span>
        </div>
        <div class="tcl-modal-meta">
          <div>
            <span class="tcl-stat-label">文件数 / 大小</span>
            <div class="mono">{{ detailReceipt.fileIds.length || '本地包' }} / {{ Math.round((detailReceipt.byteLength || 0) / 1024) }} KB</div>
          </div>
          <div>
            <span class="tcl-stat-label">解析方式</span>
            <div class="mono">{{ detailReceipt.parseType }}</div>
          </div>
          <div>
            <span class="tcl-stat-label">更新时间</span>
            <div class="mono">{{ detailReceipt.finishedAt }}</div>
          </div>
        </div>
        <p v-if="detailReceipt.error" class="tcl-msg tcl-msg-err">{{ detailReceipt.error }}</p>
        <p
          v-if="detailReceipt.status === 'failed' && detailReceipt.retryable !== false && detailReceipt.fileGuid"
          class="tcl-msg tcl-msg-info"
        >
          已保存 EASY 打包断点（guid {{ detailReceipt.fileGuid.slice(0, 8) }}...），点击「断点续传」将跳过重命名与重新打包，直接续传至 IPMS。
        </p>
        <p
          v-if="ipmsArchiveStatus?.batch && ipmsArchiveStatus.batch.archiveName === detailReceipt.archiveName"
          class="tcl-msg"
          :class="ipmsArchiveStatus.batch.totalCount === 0 && ipmsArchiveStatus.batch.parserStatus !== 'RUNNING' && ipmsArchiveStatus.batch.parserStatus !== 'INIT' ? 'tcl-msg-err' : 'tcl-msg-info'"
        >
          {{ formatTclIpmsBatchSummary(ipmsArchiveStatus.batch) }}
        </p>
        <p v-else-if="ipmsArchiveStatus" class="tcl-msg tcl-msg-info">{{ formatTclIpmsArchiveSummary(ipmsArchiveStatus) }}</p>
        <p v-if="detailReceipt.notice" class="tcl-msg tcl-msg-info">{{ detailReceipt.notice }}</p>
        <ul v-if="detailReceipt.steps.length" class="tcl-step-list">
          <li v-for="(s, idx) in detailReceipt.steps" :key="`${idx}-${s.name}`" class="tcl-step-item">
            <span class="tcl-pill" :class="s.ok ? 'pill-green' : 'pill-rose'">{{ s.ok ? '成功' : '失败' }}</span>
            <strong>{{ s.name }}</strong>
            <span v-if="s.detail" class="tcl-sub">{{ s.detail }}</span>
          </li>
        </ul>
        <div class="tcl-modal-foot">
          <button
            v-if="detailReceipt.status === 'failed' && detailReceipt.retryable !== false && detailReceipt.fileIds.length > 0 && !uploading"
            type="button"
            class="tcl-btn tcl-btn-primary tcl-btn-sm"
            @click="() => { const rc = detailReceipt; detailReceipt = null; if (rc) void runTransferToIpms(rc) }"
          >
            {{ detailReceipt.fileGuid || detailReceipt.resumeStage ? '断点续传' : '重新打包并上传' }}
          </button>
          <button type="button" class="tcl-btn tcl-btn-ghost tcl-btn-sm" :disabled="verifyingArchive" @click="() => verifyArchiveStatus(detailReceipt?.archiveName)">
            {{ verifyingArchive ? '核验中...' : '核验 IPMS 解析状态' }}
          </button>
          <button type="button" class="tcl-btn tcl-btn-ghost tcl-btn-sm" @click="openIpms('loop')">前往 IPMS 查看归档进度</button>
          <button type="button" class="tcl-btn tcl-btn-primary tcl-btn-sm" @click="detailReceipt = null">关闭</button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.tcl-page {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.tcl-card {
  background: var(--surface-card, #fff);
  border: 1px solid var(--border-soft, rgba(226, 204, 214, 0.72));
  border-radius: 16px;
  padding: 16px 18px;
  box-shadow: 0 4px 16px rgba(92, 62, 82, 0.04);
}

.tcl-card-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 14px;
}

.tcl-card-head h3 {
  margin: 0 0 4px;
  font-size: 15px;
  color: var(--ink, #4a3140);
}

.tcl-sub {
  margin: 0;
  font-size: 12px;
  color: var(--muted, #7d6272);
}

.tcl-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.tcl-conn-badge {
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

.tcl-conn-badge.ready {
  background: #eefaf2;
  color: #1f7a44;
  border-color: rgba(44, 165, 93, 0.3);
}

.tcl-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: currentColor;
}

.tcl-form-row {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 12px;
}

.tcl-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 150px;
}

.tcl-field-wide {
  min-width: 220px;
}

.tcl-field > span {
  font-size: 12px;
  color: var(--muted, #7d6272);
}

.tcl-input {
  height: 36px;
  padding: 0 10px;
  border-radius: 10px;
  border: 1px solid var(--border-soft, rgba(226, 204, 214, 0.9));
  background: #fff;
  font-size: 13px;
  color: var(--ink, #4a3140);
}

.tcl-actions-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 12px;
}

.tcl-btn {
  height: 36px;
  padding: 0 16px;
  border-radius: 10px;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  border: 1px solid transparent;
}

.tcl-btn-sm {
  height: 32px;
  padding: 0 12px;
  font-size: 12px;
}

.tcl-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.tcl-btn-primary {
  background: var(--accent, #e45b86);
  color: #fff;
}

.tcl-btn-danger {
  background: #d93848;
  color: #fff;
}

.tcl-btn-ghost {
  background: #fff;
  color: var(--ink, #4a3140);
  border-color: var(--border-soft, rgba(226, 204, 214, 0.9));
}

.tcl-fixed-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 12px;
}

.tcl-fixed-tags span {
  font-size: 11px;
  padding: 3px 10px;
  border-radius: 999px;
  background: rgba(247, 232, 238, 0.65);
  color: var(--muted, #7d6272);
}

.tcl-msg {
  margin: 10px 0 0;
  font-size: 12px;
  padding: 8px 12px;
  border-radius: 10px;
}

.tcl-msg-info {
  background: #f4f8ff;
  color: #295294;
}

.tcl-msg-err {
  background: #fff2f4;
  color: #b7273c;
}

.tcl-stats-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 20px;
  padding-bottom: 12px;
  border-bottom: 1px solid rgba(235, 217, 224, 0.7);
  margin-bottom: 12px;
}

.tcl-stat {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.tcl-stat-label {
  font-size: 12px;
  color: var(--muted, #7d6272);
}

.tcl-stat-val {
  font-size: 18px;
  color: var(--ink, #4a3140);
}

.tcl-stat-val.accent {
  color: #0e6ad8;
}

.tcl-stat-val.ok {
  color: #1f7a44;
}

.tcl-stat-val.warn {
  color: #c25b00;
}

.tcl-toolbar {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  margin-bottom: 12px;
}

.tcl-toolbar-left {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}

.tcl-hidden-input {
  display: none;
}

.tcl-status-stack {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
}

.tcl-input-search {
  height: 32px;
  padding: 0 10px;
  border-radius: 8px;
  border: 1px solid rgba(226, 204, 214, 0.9);
  font-size: 12px;
  color: var(--ink, #4a3140);
  background: #fff;
  min-width: 220px;
}

.tcl-table-wrap {
  overflow-x: auto;
}

.tcl-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}

.tcl-table th,
.tcl-table td {
  padding: 8px 10px;
  border-bottom: 1px solid rgba(235, 217, 224, 0.65);
  text-align: left;
  vertical-align: middle;
}

.tcl-table th {
  color: var(--muted, #7d6272);
  font-weight: 600;
  white-space: nowrap;
}

.tcl-empty {
  text-align: center;
  color: var(--muted, #7d6272);
  padding: 20px 10px !important;
}

.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}

.tcl-pill {
  display: inline-block;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  white-space: nowrap;
}

.pill-green {
  background: #eaf8ef;
  color: #1f7a44;
}

.pill-amber {
  background: #fff5e5;
  color: #a65c00;
}

.pill-rose {
  background: #fdecef;
  color: #b42646;
}

.pill-muted {
  background: #f3eff2;
  color: #6f5d68;
}

.tcl-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: rgba(45, 29, 39, 0.35);
}

.tcl-modal {
  width: min(600px, 100%);
  max-height: 85vh;
  overflow-y: auto;
  background: #fff;
  border-radius: 16px;
  padding: 18px 20px;
  box-shadow: 0 18px 48px rgba(45, 29, 39, 0.2);
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.tcl-modal-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
}

.tcl-modal-head h4 {
  margin: 0 0 4px;
  font-size: 15px;
  color: var(--ink, #4a3140);
}

.tcl-modal-meta {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 10px;
  padding: 10px 12px;
  border-radius: 10px;
  background: #fcf6f8;
  font-size: 12px;
}

.tcl-step-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.tcl-step-item {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border-radius: 8px;
  border: 1px solid rgba(235, 217, 224, 0.75);
  font-size: 12px;
}

.tcl-modal-foot {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
</style>

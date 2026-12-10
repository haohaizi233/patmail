<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import ThemeSelect from '../../shell/components/ThemeSelect.vue'
import WDatePicker from '../../shell/components/WDatePicker.vue'
import type { BasicDataSnapshot, FileTypeTreeSnapshot } from '../../api/dictionaries/types'
import { downloadXlsxRows, downloadXlsxSheets } from '../../customer/xlsx-table'
import { scopeFromConnection } from '../../shared/connection'
import { MessageType, type MessageBridge } from '../../shared/message'
import { PermitPool } from '../../utils/permit-pool'
import {
  type GeelyExmailCandidate,
  type GeelyExmailFetchItem,
  type GeelyExmailTabInfo,
  type GeelyProposalExecutionReceipt,
  type GeelyUploadFilePayload,
} from '../../shared/geely-proposal-channel'
import {
  executeGeelyProposal,
  fetchGeelyExmailMails,
  listGeelyExmailDomesticBatch,
  listGeelyExmailTabs,
  readGeelyExmailBodies,
} from '../services/geely-automation-client'
import { useTopProgress, type TopProgress } from '../composables/useTopProgress'
import { useWorkspace } from '../composables/useWorkspace'
import { useWriteSwitch } from '../../settings/use-write-switch'
import { confirmDialog } from '../dialog'
import { createWorkflowBridge } from '../services/full-page-bridge'
import { createRecoveryClient } from '../../recovery/client'
import {
  buildGeelyDisclosureRows,
  buildGeelyDisclosureUploadPayload,
  buildGeelyWorkbookSheets,
  parseGeelyCaseNumbers,
  parseGeelyMailBatch,
  parseGeelyMailBlock,
  resolveGeelyDictionaryIds,
  toGeelySubmitPayload,
  type GeelyDictionaryResolution,
  type GeelyProposalItem
} from '../../workflow/geely-proposal'
import {
  geelyDeskScope,
  parseGeelyDeskSnapshot,
  shouldFlushGeelyDesk,
  shouldFlushGeelyScanProgress,
  type GeelyDeskSnapshot,
  type GeelyScanCursor,
} from '../../workflow/geely-proposal-recovery'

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

const STORAGE_KEY = 'patmail.geelyProposalWorkflow.rawMailText.v1'
const PARAMS_STORAGE_KEY = 'patmail.geelyProposalWorkflow.params.v1'
const CONCURRENCY = 6
const bridge: MessageBridge = createWorkflowBridge('geely-proposal')
const recovery = createRecoveryClient()
const { connection } = useWorkspace()
const { open: writeSwitchOpen } = useWriteSwitch()
let deskRestoredScope: string | null = null
let loadedFromLegacyStorage = false
const activeScanCursor = ref<GeelyScanCursor | null>(null)
const resumableCursor = computed(() =>
  !scanningMails.value &&
  !fetchingMails.value &&
  activeScanCursor.value &&
  activeScanCursor.value.nextPage < activeScanCursor.value.totalPages
    ? activeScanCursor.value
    : null
)

const rawMailText = ref('')
const items = ref<GeelyProposalItem[]>([])
const dictInfo = ref<GeelyDictionaryResolution | null>(null)
const runningPreflight = ref(false)
const doneCount = ref(0)
const totalCount = ref(0)
const statusMessage = ref('')
const errorMessage = ref('')

// 腾讯企业邮自动抓取状态
const today = new Date()
const defaultDate = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
const startDate = ref(defaultDate)
const endDate = ref(defaultDate)
const exmailTabs = ref<GeelyExmailTabInfo[]>([])
const selectedExmailTabId = ref<number | null>(null)
const caseNumbersInput = ref('')
const mailKeyword = ref('代理机构确认收到委托')
const senderFilter = ref('geelyip@geely.com')
const fetchingMails = ref(false)
const fetchTargetCount = ref(0)

// 自动建案执行与表格筛选状态
const selectedIds = ref<Set<string>>(new Set())
const receipts = ref<Record<string, GeelyProposalExecutionReceipt>>({})
const runningCreate = ref(false)
const createDoneCount = ref(0)
const createTotalCount = ref(0)
const activeTab = ref<'all' | 'ready' | 'exists' | 'warn'>('all')
const tableKeyword = ref('')
let createStopRequested = false

let disposed = false
let suppressRawWatch = false
let runToken = 0
let activeController: AbortController | null = null

const exmailTabOptions = computed(() =>
  exmailTabs.value.length === 0
    ? [{ value: '', label: '请先打开 exmail.qq.com', disabled: true }]
    : exmailTabs.value.map(tab => ({ value: String(tab.id), label: tab.title }))
)

const selectedExmailTabValue = computed({
  get: () => (selectedExmailTabId.value === null ? '' : String(selectedExmailTabId.value)),
  set: (val: string) => {
    const num = Number(val)
    selectedExmailTabId.value = val && Number.isSafeInteger(num) ? num : null
  },
})

const selectedExmailTab = computed(() =>
  exmailTabs.value.find(t => t.id === selectedExmailTabId.value) ?? null
)
const isExmailReady = computed(() =>
  Boolean(selectedExmailTab.value && selectedExmailTab.value.authenticated !== false)
)

const parsedCaseNumbersCount = computed(() => parseGeelyCaseNumbers(caseNumbersInput.value).valid.length)

async function refreshExmailTabs(silent = true): Promise<void> {
  try {
    const res = await listGeelyExmailTabs()
    if (!res.ok) {
      if (!silent) errorMessage.value = res.error
      return
    }
    exmailTabs.value = res.tabs
    if (res.tabs.length > 0 && !res.tabs.some(t => t.id === selectedExmailTabId.value)) {
      selectedExmailTabId.value = res.tabs[0].id
    } else if (res.tabs.length === 0) {
      selectedExmailTabId.value = null
    }
  } catch (err) {
    if (!silent) errorMessage.value = err instanceof Error ? err.message : String(err)
  }
}

async function fetchMailsFromExmail(): Promise<void> {
  if (fetchingMails.value || runningPreflight.value || runningCreate.value) return
  errorMessage.value = ''
  statusMessage.value = ''
  if (selectedExmailTabId.value === null) {
    errorMessage.value = '请先在浏览器中打开并登录腾讯企业邮箱（https://exmail.qq.com），再点击刷新邮箱标签。'
    return
  }
  const { valid, invalid } = parseGeelyCaseNumbers(caseNumbersInput.value)
  if (!valid.length) {
    errorMessage.value = '请输入至少一个标准 6 位吉利文号（如 JL264960）。'
    return
  }
  fetchTargetCount.value = valid.length
  fetchDoneCount.value = 0
  fetchingMails.value = true
  tablePage.value = 1
  items.value = []
  selectedIds.value = new Set()
  receipts.value = {}
  caseNumbersInput.value = ''
  try {
    const allResults: GeelyExmailFetchItem[] = []
    let addedSinceLastSave = 0
    let lastDeskSavedAt = Date.now()
    for (let i = 0; i < valid.length; i += 4) {
      const slice = valid.slice(i, i + 4)
      const res = await fetchGeelyExmailMails({
        tabId: selectedExmailTabId.value,
        caseNumbers: slice,
        keyword: mailKeyword.value.trim(),
        senderFilter: senderFilter.value.trim(),
      })
      if (!res.ok) {
        errorMessage.value = res.error
        return
      }
      allResults.push(...res.results)
      const newParsed = res.results
        .filter(r => r.ok && r.bodyText)
        .map((r, offset) => parseGeelyMailBlock(r.bodyText, items.value.length + offset))
      if (newParsed.length > 0) {
        items.value = [...items.value, ...newParsed]
        const newCases = res.results.filter(r => r.ok && r.bodyText).map(r => r.caseNumber)
        caseNumbersInput.value = caseNumbersInput.value
          ? `${caseNumbersInput.value}\n${newCases.join('\n')}`
          : newCases.join('\n')
        syncDefaultSelection()
        addedSinceLastSave += newParsed.length
        if (shouldFlushGeelyDesk(addedSinceLastSave, lastDeskSavedAt)) {
          await persistDeskSnapshot()
          addedSinceLastSave = 0
          lastDeskSavedAt = Date.now()
        }
      }
      fetchDoneCount.value = Math.min(valid.length, i + slice.length)
    }
    const okBodies = allResults.filter(r => r.ok && r.bodyText).map(r => r.bodyText)
    const failedCases = allResults.filter(r => !r.ok).map(r => `${r.caseNumber}(${r.error || '未找到'})`)
    suppressRawWatch = true
    try {
      rawMailText.value = okBodies.join('\n---\n')
      await nextTick()
    } finally {
      suppressRawWatch = false
    }
    const parts = [`企业邮抓取完成：成功 ${okBodies.length}/${valid.length} 封`]
    if (failedCases.length) parts.push(`未抓取：${failedCases.join('、')}`)
    if (invalid.length) parts.push(`忽略格式不符文号：${invalid.join('、')}`)
    statusMessage.value = parts.join('；')
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : String(err)
  } finally {
    if (items.value.length > 0) {
      await persistDeskSnapshot()
    }
    fetchingMails.value = false
  }
}

const scanningMails = ref(false)
const fetchDoneCount = ref(0)
const scanStage = ref<'list' | 'body'>('list')
const scanDone = ref(0)
const scanTotal = ref(0)
const scanFoundCount = ref(0)

async function scanDomesticMailsFromExmail(resume = false): Promise<void> {
  if (scanningMails.value || fetchingMails.value || runningPreflight.value || runningCreate.value) return
  errorMessage.value = ''
  statusMessage.value = ''
  if (selectedExmailTabId.value === null) {
    errorMessage.value = '请先在浏览器中打开并登录腾讯企业邮箱（https://exmail.qq.com）。'
    return
  }
  const resumeCursor = resume ? activeScanCursor.value : null
  if (resumeCursor) {
    startDate.value = resumeCursor.startDate
    endDate.value = resumeCursor.endDate
    if (resumeCursor.keyword) mailKeyword.value = resumeCursor.keyword
    if (resumeCursor.sender) senderFilter.value = resumeCursor.sender
  }
  const keyword = mailKeyword.value.trim() || '代理机构确认收到委托'
  const sender = senderFilter.value.trim() || 'geelyip@geely.com'
  const SAFETY_PAGE_CAP = 500

  let scannedEmails = resumeCursor ? resumeCursor.scannedEmails : 0
  let skippedForeign = resumeCursor ? resumeCursor.skippedForeign : 0
  let discoveredTotalPages = resumeCursor ? Math.max(1, resumeCursor.totalPages) : 1
  let startPage = resumeCursor ? resumeCursor.nextPage : 0
  const byCaseNumber = new Map<string, GeelyExmailCandidate>()
  if (resumeCursor) {
    for (const existing of items.value) {
      if (existing.caseNumber && !byCaseNumber.has(existing.caseNumber)) {
        byCaseNumber.set(existing.caseNumber, {
          caseNumber: existing.caseNumber,
          mailid: '',
          subject: existing.patentName,
        })
      }
    }
  } else {
    tablePage.value = 1
    items.value = []
    selectedIds.value = new Set()
    receipts.value = {}
    caseNumbersInput.value = ''
    activeScanCursor.value = null
  }
  loadedFromLegacyStorage = false

  scanningMails.value = true
  scanStage.value = 'list'
  scanDone.value = startPage
  scanTotal.value = discoveredTotalPages
  scanFoundCount.value = byCaseNumber.size

  try {
    const okItems: GeelyExmailFetchItem[] = []
    const BODY_BATCH = 6
    let addedSinceLastSave = 0
    let lastSavedPage = startPage
    let lastDeskSavedAt = Date.now()

    while (startPage < SAFETY_PAGE_CAP) {
      if (activeScanCursor.value === null) {
        activeScanCursor.value = {
          version: 1,
          nextPage: startPage,
          totalPages: discoveredTotalPages,
          scannedEmails,
          skippedForeign,
          startDate: startDate.value,
          endDate: endDate.value,
          keyword,
          sender,
        }
        await persistDeskSnapshot()
      }
      const pageCount = startPage === 0 ? 2 : 4
      const listRes = await listGeelyExmailDomesticBatch({
        tabId: selectedExmailTabId.value,
        keyword,
        senderFilter: sender,
        startPage,
        pageCount,
        dateStart: startDate.value,
        dateEnd: endDate.value,
      })
      if (!listRes.ok) {
        errorMessage.value = listRes.error
        if (listRes.error.includes('登录态已过期')) {
          void refreshExmailTabs(true)
        }
        return
      }
      if (startPage === 0 && listRes.totalPages > 0) {
        discoveredTotalPages = listRes.totalPages
      }
      scanTotal.value = Math.max(1, discoveredTotalPages)
      const pageCursor: GeelyScanCursor = {
        version: 1,
        nextPage: startPage,
        totalPages: discoveredTotalPages,
        scannedEmails,
        skippedForeign,
        startDate: startDate.value,
        endDate: endDate.value,
        keyword,
        sender,
      }
      const firstCheckpoint = activeScanCursor.value === null
      activeScanCursor.value = pageCursor
      if (firstCheckpoint) await persistDeskSnapshot()

      const newCandidates: GeelyExmailCandidate[] = []
      for (const cand of listRes.candidates) {
        if (!byCaseNumber.has(cand.caseNumber)) {
          byCaseNumber.set(cand.caseNumber, cand)
          newCandidates.push(cand)
        }
      }
      scanFoundCount.value = byCaseNumber.size

      let bodySkippedForeign = 0
      if (newCandidates.length > 0) {
        for (let i = 0; i < newCandidates.length; i += BODY_BATCH) {
          const slice = newCandidates.slice(i, i + BODY_BATCH)
          const bodyRes = await readGeelyExmailBodies({
            tabId: selectedExmailTabId.value,
            candidates: slice,
          })
          if (!bodyRes.ok) {
            errorMessage.value = bodyRes.error
            if (bodyRes.error.includes('登录态已过期')) {
              void refreshExmailTabs(true)
            }
            return
          }
          bodySkippedForeign += bodyRes.skippedForeign
          const batchOk = bodyRes.results.filter(item => item.ok && item.bodyText)
          if (batchOk.length > 0) {
            okItems.push(...batchOk)
            const newParsed = batchOk.map((item, offset) =>
              parseGeelyMailBlock(item.bodyText, items.value.length + offset),
            )
            items.value = [...items.value, ...newParsed]
            const newCases = batchOk.map(r => r.caseNumber)
            caseNumbersInput.value = caseNumbersInput.value
              ? `${caseNumbersInput.value}\n${newCases.join('\n')}`
              : newCases.join('\n')
            syncDefaultSelection()
            addedSinceLastSave += newParsed.length
          }
        }
      }

      scannedEmails += listRes.scannedEmails
      skippedForeign += listRes.skippedForeign + bodySkippedForeign
      startPage += pageCount
      scanDone.value = Math.min(discoveredTotalPages, startPage)
      if (!listRes.hasMore || startPage >= discoveredTotalPages) {
        activeScanCursor.value = null
        break
      }
      activeScanCursor.value = { ...pageCursor, nextPage: startPage, scannedEmails, skippedForeign }

      if (shouldFlushGeelyScanProgress(addedSinceLastSave, startPage > lastSavedPage, lastDeskSavedAt)) {
        await persistDeskSnapshot()
        addedSinceLastSave = 0
        lastSavedPage = startPage
        lastDeskSavedAt = Date.now()
      }
    }

    suppressRawWatch = true
    try {
      rawMailText.value = okItems.map(r => r.bodyText).join('\n---\n')
      await nextTick()
    } finally {
      suppressRawWatch = false
    }

    if (items.value.length > 0) {
      statusMessage.value =
        `已扫描 ${scannedEmails} 封邮件：提取国内待立案 ${items.value.length} 件，` +
        `已过滤涉外/衍生案 ${skippedForeign} 件。`
      if (isConnected.value) {
        await runPreflightCheck()
      }
    } else {
      statusMessage.value =
        `已扫描 ${scannedEmails} 封邮件（${startDate.value || '不限'} ~ ${endDate.value || '不限'}）：` +
        `未找到符合条件的国内待立案邮件（已过滤涉外/衍生案 ${skippedForeign} 件）。`
    }
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : String(err)
  } finally {
    if (items.value.length > 0 || activeScanCursor.value !== null || scanDone.value > 0) {
      await persistDeskSnapshot()
    }
    scanningMails.value = false
  }
}

function syncDefaultSelection(): void {
  const next = new Set<string>()
  for (const item of items.value) {
    if (!item.skip && item.checkStatus !== 'exists') {
      next.add(item.id)
    }
  }
  selectedIds.value = next
}

function toggleSelectItem(id: string): void {
  const next = new Set(selectedIds.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  selectedIds.value = next
}

const currentAccount = computed(() => scopeFromConnection(connection.value))
const isConnected = computed(() => Boolean(currentAccount.value))
const connectedText = computed(() => {
  const account = currentAccount.value
  if (!account) return 'EASY 未连接'
  const who = connection.value.displayName || account.operatorId
  const host = account.easyOrigin.replace(/^https?:\/\//, '')
  return who ? `EASY 已连接 · ${who}` : `EASY 已连接 · ${host}`
})

async function persistDeskSnapshot(): Promise<void> {
  try {
    const snapshot: GeelyDeskSnapshot = {
      version: 1,
      savedAt: Date.now(),
      startDate: startDate.value,
      endDate: endDate.value,
      mailKeyword: mailKeyword.value,
      senderFilter: senderFilter.value,
      caseNumbersInput: caseNumbersInput.value,
      items: items.value,
      selectedIds: Array.from(selectedIds.value),
      receipts: receipts.value,
      statusMessage: statusMessage.value,
      scanCursor: activeScanCursor.value,
    }
    const scope = geelyDeskScope(currentAccount.value)
    await recovery.put('workflow-desk', scope, JSON.parse(JSON.stringify(snapshot)))
    deskRestoredScope = scope
  } catch {
    // WAL persistence should never break UI operations
  }
}

async function restoreDeskSnapshot(): Promise<boolean> {
  const scope = geelyDeskScope(currentAccount.value)
  if (deskRestoredScope === scope) return false
  try {
    const raw = await recovery.get('workflow-desk', scope)
    const snapshot = parseGeelyDeskSnapshot(raw)
    if (!snapshot || (snapshot.items.length === 0 && !snapshot.scanCursor)) return false
    if (scanningMails.value || fetchingMails.value || runningPreflight.value || runningCreate.value) {
      return false
    }
    loadedFromLegacyStorage = false
    try {
      localStorage.removeItem(STORAGE_KEY)
    } catch {
      // ignore
    }
    if (snapshot.startDate) startDate.value = snapshot.startDate
    if (snapshot.endDate) endDate.value = snapshot.endDate
    if (snapshot.mailKeyword) mailKeyword.value = snapshot.mailKeyword
    if (snapshot.senderFilter) senderFilter.value = snapshot.senderFilter
    caseNumbersInput.value = snapshot.caseNumbersInput
    items.value = snapshot.items
    selectedIds.value = new Set(snapshot.selectedIds)
    receipts.value = snapshot.receipts
    activeScanCursor.value = snapshot.scanCursor ?? null
    if (snapshot.scanCursor) {
      statusMessage.value =
        `已从本地 WAL 恢复 ${snapshot.items.length} 条记录` +
        `（上次扫描至第 ${snapshot.scanCursor.nextPage}/${snapshot.scanCursor.totalPages} 页，可点击「继续扫描」续传）`
    } else {
      statusMessage.value = snapshot.statusMessage
        ? snapshot.statusMessage.includes('（已从本地 WAL 恢复缓存）')
          ? snapshot.statusMessage
          : `${snapshot.statusMessage}（已从本地 WAL 恢复缓存）`
        : `已从本地 WAL 恢复 ${snapshot.items.length} 条记录`
    }
    deskRestoredScope = scope
    return true
  } catch {
    return false
  }
}

watch(currentAccount, next => {
  if (
    next &&
    (items.value.length === 0 || loadedFromLegacyStorage) &&
    !scanningMails.value &&
    !fetchingMails.value &&
    !runningPreflight.value &&
    !runningCreate.value
  ) {
    void restoreDeskSnapshot()
  }
})

watch([startDate, endDate, mailKeyword, senderFilter], () => {
  try {
    localStorage.setItem(
      PARAMS_STORAGE_KEY,
      JSON.stringify({
        startDate: startDate.value,
        endDate: endDate.value,
        mailKeyword: mailKeyword.value,
        senderFilter: senderFilter.value,
      }),
    )
  } catch {
    // ignore storage errors
  }
})

watch(rawMailText, text => {
  if (suppressRawWatch) return
  items.value = parseGeelyMailBatch(text)
  syncDefaultSelection()
})

let exmailRefreshTimer: ReturnType<typeof setTimeout> | null = null
const scheduleExmailRefresh = () => {
  if (disposed) return
  if (exmailRefreshTimer) clearTimeout(exmailRefreshTimer)
  exmailRefreshTimer = setTimeout(() => {
    exmailRefreshTimer = null
    if (!disposed) void refreshExmailTabs(true)
  }, 250)
}

const onWindowFocus = () => scheduleExmailRefresh()
const onVisibilityChange = () => {
  if (document.visibilityState === 'visible') scheduleExmailRefresh()
}
const onTabUpdated = (_tabId: number, changeInfo: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => {
  if ((changeInfo.url || changeInfo.status === 'complete' || changeInfo.title) && tab.url?.includes('exmail.qq.com')) {
    scheduleExmailRefresh()
  }
}
const onTabRemoved = (tabId: number) => {
  if (tabId === selectedExmailTabId.value || exmailTabs.value.some(t => t.id === tabId)) {
    scheduleExmailRefresh()
  }
}
const onTabCreated = (tab: chrome.tabs.Tab) => {
  if (tab.url?.includes('exmail.qq.com')) scheduleExmailRefresh()
}

watch(
  () => props.isActive,
  active => {
    if (active) scheduleExmailRefresh()
  }
)

onMounted(() => {
  try {
    const rawParams = localStorage.getItem(PARAMS_STORAGE_KEY)
    if (rawParams) {
      const parsed = JSON.parse(rawParams) as Record<string, unknown>
      if (typeof parsed.startDate === 'string' && parsed.startDate) startDate.value = parsed.startDate
      if (typeof parsed.endDate === 'string' && parsed.endDate) endDate.value = parsed.endDate
      if (typeof parsed.mailKeyword === 'string' && parsed.mailKeyword) mailKeyword.value = parsed.mailKeyword
      if (typeof parsed.senderFilter === 'string' && parsed.senderFilter) senderFilter.value = parsed.senderFilter
    }
  } catch {
    // ignore
  }
  void restoreDeskSnapshot().then(restored => {
    if (!restored && items.value.length === 0 && !scanningMails.value && !fetchingMails.value) {
      try {
        const saved = localStorage.getItem(STORAGE_KEY)
        if (saved) {
          loadedFromLegacyStorage = true
          rawMailText.value = saved
        }
      } catch {
        // ignore
      }
    }
  })
  void refreshExmailTabs(true)
  window.addEventListener('focus', onWindowFocus)
  document.addEventListener('visibilitychange', onVisibilityChange)
  if (typeof chrome !== 'undefined' && chrome.tabs) {
    chrome.tabs.onUpdated?.addListener(onTabUpdated)
    chrome.tabs.onRemoved?.addListener(onTabRemoved)
    chrome.tabs.onCreated?.addListener(onTabCreated)
  }
})

onBeforeUnmount(() => {
  disposed = true
  runToken += 1
  activeController?.abort()
  activeController = null
  if (exmailRefreshTimer) {
    clearTimeout(exmailRefreshTimer)
    exmailRefreshTimer = null
  }
  window.removeEventListener('focus', onWindowFocus)
  document.removeEventListener('visibilitychange', onVisibilityChange)
  if (typeof chrome !== 'undefined' && chrome.tabs) {
    chrome.tabs.onUpdated?.removeListener(onTabUpdated)
    chrome.tabs.onRemoved?.removeListener(onTabRemoved)
    chrome.tabs.onCreated?.removeListener(onTabCreated)
  }
})

const topProgress = computed<TopProgress>(() => {
  if (runningCreate.value) {
    const total = Math.max(1, createTotalCount.value)
    const done = createDoneCount.value
    const percent = Math.min(99, Math.max(5, Math.round((done / total) * 100)))
    return {
      visible: true,
      done,
      total,
      percent,
      eta: '',
      status: 'running',
      label: '吉利提案批量自动建案',
      summary: `已完成 ${done}/${createTotalCount.value} 件`,
      detail: '正在依次写入 EASY 新建提案、子案、联系人/发明人与交底书...',
    }
  }
  if (runningPreflight.value) {
    const total = Math.max(1, totalCount.value)
    const done = doneCount.value
    const percent = Math.min(99, Math.max(5, Math.round((done / total) * 100)))
    return {
      visible: true,
      done,
      total,
      percent,
      eta: '',
      status: 'running',
      label: '吉利提案字典预检与查重',
      summary: `已完成 ${done}/${totalCount.value} 件`,
      detail: '6 路并发核对当前 EASY 系统已存在客户文号...'
    }
  }
  if (scanningMails.value) {
    const total = Math.max(1, scanTotal.value)
    const done = scanDone.value
    if (scanStage.value === 'list') {
      const percent = Math.min(98, Math.max(4, Math.round((done / total) * 98)))
      return {
        visible: true,
        done,
        total,
        percent,
        eta: '',
        status: 'running',
        label: '吉利企业邮国内件扫描',
        summary: `列表扫描 ${done}/${total} 页 · 已发现 ${scanFoundCount.value} 件 · 已入表 ${items.value.length} 件`,
        detail: `${startDate.value || '不限'} ~ ${endDate.value || '不限'} 正在边扫列表边拉取正文并实时更新表格...`,
      }
    }
    const percent = Math.min(99, 25 + Math.round((done / total) * 74))
    return {
      visible: true,
      done,
      total,
      percent,
      eta: '',
      status: 'running',
      label: '吉利企业邮国内件扫描',
      summary: `提取正文 ${done}/${total} 封`,
      detail: '正在并发拉取邮件正文并校验国内案号...',
    }
  }
  if (fetchingMails.value) {
    const total = Math.max(1, fetchTargetCount.value)
    const done = fetchDoneCount.value
    const percent = Math.min(99, Math.max(5, Math.round((done / total) * 100)))
    return {
      visible: true,
      done,
      total,
      percent,
      eta: '',
      status: 'running',
      label: '吉利企业邮按文号抓取',
      summary: `已抓取 ${done}/${fetchTargetCount.value} 封`,
      detail: '正在从腾讯企业邮并发检索并提取委托邮件正文...',
    }
  }
  return { visible: false, done: 0, total: 0, percent: 0, eta: '', status: 'idle', label: '', summary: '', detail: '' }
})

useTopProgress(topProgress, computed(() => props.isActive))

function fillSampleMail(): void {
  rawMailText.value = [
    '主题：JL264960_代理机构确认收到委托',
    '专利名称：一种新能源汽车热管理系统及控制方法',
    '专利类型：发明',
    '专利工程师：张三(13800138000 / zhangsan@geely.com)',
    '技术联系人：李四(13900139000 / lisi@geely.com)',
    '发明人：王五，赵六',
    '申请人：浙江吉利控股集团有限公司',
    '要求递交期限：2026-12-20',
    '委案要求：需先做案前检索',
    '代理人：晏波(主)',
    '是否加急：是',
    '---',
    '主题：JL264961_代理机构确认收到委托',
    '专利名称：车载显示屏支架外观设计',
    '专利类型：外观设计',
    '专利工程师：张三(13800138000 / zhangsan@geely.com)',
    '技术联系人：钱七(qianqi@geely.com)',
    '发明人：孙八',
    '要求递交期限：无',
    '委案要求：无',
    '代理人：无',
    '是否加急：无'
  ].join('\n')
}

function clearAll(): void {
  rawMailText.value = ''
  items.value = []
  selectedIds.value = new Set()
  receipts.value = {}
  caseNumbersInput.value = ''
  errorMessage.value = ''
  statusMessage.value = ''
  tablePage.value = 1
  activeScanCursor.value = null
  loadedFromLegacyStorage = false
  try {
    localStorage.removeItem(STORAGE_KEY)
  } catch {
    // ignore
  }
  void recovery.forget('workflow-desk', geelyDeskScope(currentAccount.value)).catch(() => undefined)
}

async function loadLargeDictionaries(): Promise<GeelyDictionaryResolution> {
  const basicRes = await bridge.request({ type: MessageType.LoadDictionary, payload: { kind: 'basic', force: false } })
  if (basicRes.type === MessageType.Error) throw new Error(basicRes.payload.message)
  if (basicRes.type !== MessageType.DictionaryResult || !basicRes.payload.ok || basicRes.payload.data.kind !== 'basic') {
    throw new Error(basicRes.type === MessageType.DictionaryResult && !basicRes.payload.ok
      ? basicRes.payload.error.message
      : '读取 EASY 基础字典失败。')
  }
  const basic = basicRes.payload.data as BasicDataSnapshot
  const provisional = resolveGeelyDictionaryIds(basic, null)
  if (!provisional.patentCaseTypeId) throw new Error('未在当前 EASY 系统找到「专利」案件类型。')

  const ftRes = await bridge.request({
    type: MessageType.LoadDictionary,
    payload: { kind: 'fileType', caseTypeId: provisional.patentCaseTypeId, force: false }
  })
  if (ftRes.type === MessageType.Error) throw new Error(ftRes.payload.message)
  if (ftRes.type !== MessageType.DictionaryResult || !ftRes.payload.ok || ftRes.payload.data.kind !== 'fileType') {
    throw new Error(ftRes.type === MessageType.DictionaryResult && !ftRes.payload.ok
      ? ftRes.payload.error.message
      : '读取 EASY 文件类型树失败。')
  }
  const resolved = resolveGeelyDictionaryIds(basic, ftRes.payload.data as FileTypeTreeSnapshot)
  if (!resolved.ok) {
    throw new Error(`EASY 字典缺少：${resolved.missing.join('、')}`)
  }
  return resolved
}

async function runPreflightCheck(): Promise<void> {
  if (runningPreflight.value) return
  errorMessage.value = ''
  statusMessage.value = ''

  const targets = items.value.filter(item => !item.skip && item.caseNumber)
  if (targets.length === 0) {
    errorMessage.value = '请先粘贴包含标准文号（JLxxxxxx）的吉利委托邮件内容。'
    return
  }

  if (!isConnected.value) {
    errorMessage.value = '请先在浏览器中登录并连接当前 EASY 账号。'
    return
  }

  const token = ++runToken
  activeController?.abort()
  const controller = new AbortController()
  activeController = controller

  runningPreflight.value = true
  doneCount.value = 0
  totalCount.value = targets.length

  try {
    const resolved = await loadLargeDictionaries()
    if (disposed || token !== runToken || controller.signal.aborted) return
    dictInfo.value = resolved

    const pool = new PermitPool(CONCURRENCY)
    await Promise.all(targets.map(async target => {
      target.checkStatus = 'checking'
      target.checkMessage = '查重中...'
      try {
        const res = await pool.run(() => bridge.request({
          type: MessageType.SearchFiles,
          payload: {
            query: {
              resolvedFields: {
                case_type: resolved.patentCaseTypeId,
                case_volume_customer: target.caseNumber
              },
              pageIndex: 1,
              pageSize: 10
            },
            timeoutMs: 60_000,
            batch: true
          }
        }, controller.signal), controller.signal)

        if (disposed || token !== runToken || controller.signal.aborted) return
        if (res.type === MessageType.Error) {
          target.checkStatus = 'error'
          target.checkMessage = res.payload.message
        } else if (res.type === MessageType.SearchFilesResult && res.payload.ok) {
          const total = res.payload.data.total
          target.existingCount = total
          if (total > 0) {
            target.checkStatus = 'exists'
            target.checkMessage = `已存在 ${total} 条文件`
          } else {
            target.checkStatus = 'available'
            target.checkMessage = '未建案，可新建'
          }
        } else {
          target.checkStatus = 'error'
          target.checkMessage = res.type === MessageType.SearchFilesResult && !res.payload.ok
            ? res.payload.error.message
            : '查重响应异常'
        }
      } catch (err) {
        if (disposed || token !== runToken || controller.signal.aborted) return
        target.checkStatus = 'error'
        target.checkMessage = err instanceof Error ? err.message : String(err)
      } finally {
        if (!disposed && token === runToken) doneCount.value += 1
      }
    }))

    if (!disposed && token === runToken) {
      const existsCount = items.value.filter(i => i.checkStatus === 'exists').length
      const availCount = items.value.filter(i => i.checkStatus === 'available').length
      syncDefaultSelection()
      statusMessage.value = `字典预检与查重完成：可新建 ${availCount} 件，库中已存在 ${existsCount} 件。`
    }
  } catch (err) {
    if (!disposed && token === runToken) {
      errorMessage.value = err instanceof Error ? err.message : String(err)
    }
  } finally {
    if (activeController === controller) activeController = null
    if (!disposed && token === runToken) {
      runningPreflight.value = false
      if (items.value.length > 0) {
        void persistDeskSnapshot()
      }
    }
  }
}

function stopPreflight(): void {
  if (!runningPreflight.value) return
  runToken += 1
  activeController?.abort()
  runningPreflight.value = false
  statusMessage.value = '已停止查重。'
}

const hasCheckableItems = computed(() =>
  items.value.some(item => !item.skip && Boolean(item.caseNumber))
)

const summary = computed(() => {
  let ready = 0
  let skipped = 0
  let exists = 0
  let warn = 0
  for (const item of items.value) {
    if (item.skip) skipped += 1
    else if (item.checkStatus !== 'exists') ready += 1
    if (item.checkStatus === 'exists') exists += 1
    if (item.warnings.length > 0) warn += 1
  }
  return { total: items.value.length, ready, skipped, exists, warn }
})

const TABLE_PAGE_SIZE = 50
const tablePage = ref(1)

const filteredItems = computed(() => {
  const kw = tableKeyword.value.trim().toLowerCase()
  return items.value.filter(item => {
    if (activeTab.value === 'ready' && (item.skip || item.checkStatus === 'exists')) return false
    if (activeTab.value === 'exists' && item.checkStatus !== 'exists') return false
    if (activeTab.value === 'warn' && item.warnings.length === 0 && !item.skip) return false
    if (!kw) return true
    return (
      item.caseNumber.toLowerCase().includes(kw) ||
      item.patentName.toLowerCase().includes(kw) ||
      item.resolvedAgent.toLowerCase().includes(kw) ||
      item.engineer.name.toLowerCase().includes(kw)
    )
  })
})

const totalTablePages = computed(() => Math.max(1, Math.ceil(filteredItems.value.length / TABLE_PAGE_SIZE)))

const pagedItems = computed(() => {
  const safePage = Math.min(Math.max(1, tablePage.value), totalTablePages.value)
  const start = (safePage - 1) * TABLE_PAGE_SIZE
  return filteredItems.value.slice(start, start + TABLE_PAGE_SIZE)
})

watch([activeTab, tableKeyword], () => {
  tablePage.value = 1
})

watch(totalTablePages, maxPage => {
  if (tablePage.value > maxPage) tablePage.value = maxPage
})

function exportExcel(): void {
  if (!items.value.length) return
  const sheets = buildGeelyWorkbookSheets(items.value)
  const today = new Date()
  const stamp = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
  downloadXlsxSheets(sheets, `吉利新建提案核对清单_${stamp}.xlsx`)
}

function downloadDisclosureExcel(): void {
  const ready = items.value.filter(item => !item.skip && Boolean(item.caseNumber))
  if (!ready.length) return
  const rows = buildGeelyDisclosureRows(ready)
  const today = new Date()
  const stamp = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
  downloadXlsxRows(rows, `吉利交底书_${stamp}.xlsx`, '交底书')
}

const selectedTargets = computed(() =>
  items.value.filter(item => selectedIds.value.has(item.id) && !item.skip && Boolean(item.caseNumber) && Boolean(item.patentName))
)

async function runBatchCreateProposals(): Promise<void> {
  if (runningCreate.value || runningPreflight.value) return
  errorMessage.value = ''
  statusMessage.value = ''

  if (!writeSwitchOpen.value) {
    errorMessage.value = '写开关已关闭，请先在系统设置打开「写开关」后再执行建案写入。'
    return
  }
  if (!isConnected.value) {
    errorMessage.value = '请先在浏览器中登录并连接当前 EASY 账号。'
    return
  }
  const targets = selectedTargets.value
  if (!targets.length) {
    errorMessage.value = '请至少勾选 1 件包含文号和专利名称的待建案件。'
    return
  }

  const uploadPayload: GeelyUploadFilePayload = buildGeelyDisclosureUploadPayload(targets)

  const confirmed = await confirmDialog({
    title: `确认批量新建 ${targets.length} 件吉利提案？`,
    message: [
      `目标站点：${connectedText.value}`,
      `建案文号：${targets.map(t => t.caseNumber).join('、')}`,
      `交底书附件：自动生成标准 10 列交底书（${uploadPayload.name}，共 ${targets.length} 条）`,
    ].join('\n'),
    confirmLabel: '开始自动建案',
  })
  if (!confirmed) return

  runningCreate.value = true
  createStopRequested = false
  createDoneCount.value = 0
  createTotalCount.value = targets.length

  let success = 0
  let failed = 0
  try {
    for (const item of targets) {
      if (disposed || createStopRequested) break
      const submitPayload = toGeelySubmitPayload(item, dictInfo.value)
      try {
        const res = await executeGeelyProposal({
          item: submitPayload,
          uploadFile: uploadPayload,
        })
        if (res.receipt) {
          receipts.value = { ...receipts.value, [item.id]: res.receipt }
        }
        if (res.ok && res.receipt?.status === 'created') {
          success += 1
        } else {
          failed += 1
        }
      } catch (err) {
        failed += 1
        const msg = err instanceof Error ? err.message : String(err)
        receipts.value = {
          ...receipts.value,
          [item.id]: {
            caseNumber: item.caseNumber,
            status: 'failed',
            steps: [],
            finishedAt: new Date().toISOString(),
            error: msg,
          },
        }
      }
      createDoneCount.value += 1
      if (createDoneCount.value % 5 === 0) {
        await persistDeskSnapshot()
      }
    }
    statusMessage.value = createStopRequested
      ? `已停止建案：成功 ${success} 件，失败 ${failed} 件。`
      : `吉利自动建案结束：成功 ${success} 件，失败 ${failed} 件。`
  } finally {
    if (items.value.length > 0) {
      await persistDeskSnapshot()
    }
    runningCreate.value = false
  }
}

function stopBatchCreate(): void {
  if (!runningCreate.value) return
  createStopRequested = true
}
</script>

<template>
  <div class="geely-wrap">
    <!-- 顶部会话与状态条 -->
    <div class="geely-top-strip">
      <section class="geely-session-bar" aria-label="腾讯企业邮与吉利建案连接">
        <div class="geely-session-info">
          <b class="geely-platform-title">吉利提案建案</b>
          <span
            class="theme-select-badge"
            :class="isExmailReady ? 'tone-green' : 'tone-orange'"
          >
            {{ selectedExmailTabId === null ? '未检测到企业邮' : isExmailReady ? '企业邮已登录' : '企业邮登录已过期' }}
          </span>
          <span class="geely-pill tone-lavender">exmail.qq.com</span>
        </div>
      </section>

      <div class="geely-top-actions">
        <span class="geely-status-chip" :class="isConnected ? 'is-ok' : 'is-warn'">
          <span class="geely-dot" />
          {{ connectedText }}
        </span>
        <span class="geely-status-chip" :class="writeSwitchOpen ? 'is-ok' : 'is-bad'">
          <span class="geely-dot" />
          写开关：{{ writeSwitchOpen ? '已开启' : '只读拦截' }}
        </span>
      </div>
    </div>

    <!-- 主控卡片：采集、解析与查重 -->
    <section class="card geely-card">
      <div class="geely-card-head">
        <div>
          <h3>1. 委托邮件抓取、解析与查重</h3>
          <p class="geely-sub">支持从腾讯企业邮自动提取吉利委托正文或直接粘贴，自动推导绝限、流程、代理人与备注，并支持 6 路并发查重。</p>
        </div>
        <div class="geely-actions">
          <span class="geely-pill tone-pink">待抓文号：{{ parsedCaseNumbersCount }} 条</span>
          <button
            type="button"
            class="ghost geely-btn-sm"
            :disabled="runningPreflight"
            @click="fillSampleMail"
          >
            填入示例
          </button>
          <button
            type="button"
            class="ghost geely-btn-sm"
            :disabled="runningPreflight || !rawMailText"
            @click="clearAll"
          >
            清空
          </button>
        </div>
      </div>

      <div v-if="dictInfo" class="geely-dict-tags">
        <span class="geely-pill tone-lavender">专利类型 ID：{{ dictInfo.patentCaseTypeId }}</span>
        <span class="geely-pill tone-mint">文件类型：{{ dictInfo.fileTypeJiaodiName }}</span>
        <span class="geely-pill tone-pink">流程字典：{{ Object.keys(dictInfo.procIds).join(' / ') }}</span>
      </div>

      <div class="geely-exmail-drawer">
        <div class="geely-form-row">
          <label class="geely-field geely-field-select">
            <span>企业邮标签页</span>
            <ThemeSelect
              v-model="selectedExmailTabValue"
              :options="exmailTabOptions"
              :disabled="fetchingMails || runningCreate"
              aria-label="企业邮标签页"
            />
          </label>
          <label class="geely-field">
            <span>主题关键词</span>
            <input v-model="mailKeyword" type="text" class="geely-input" :disabled="fetchingMails || runningCreate">
          </label>
          <label class="geely-field">
            <span>发件人过滤</span>
            <input v-model="senderFilter" type="text" class="geely-input" :disabled="fetchingMails || scanningMails || runningCreate">
          </label>
          <label class="geely-field geely-date-field">
            <span>开始日期</span>
            <WDatePicker v-model="startDate" :max="endDate" :disabled="fetchingMails || scanningMails || runningCreate" />
          </label>
          <label class="geely-field geely-date-field">
            <span>截止日期</span>
            <WDatePicker v-model="endDate" :min="startDate" :disabled="fetchingMails || scanningMails || runningCreate" />
          </label>
        </div>

        <div class="geely-fetch-row">
          <textarea
            v-model="caseNumbersInput"
            class="geely-case-box"
            rows="2"
            placeholder="输入待抓取文号（如 JL264960、JL264936，支持换行/逗号/空格分隔），或直接点击右侧「一键扫描国内待立案」自动识别近期国内委案..."
            :disabled="fetchingMails || scanningMails || runningCreate"
          />
          <button
            type="button"
            class="ghost geely-btn"
            :disabled="fetchingMails || scanningMails || runningCreate"
            v-hint="'在选中的企业邮标签页依次检索文号并提取委托邮件正文'"
            @click="fetchMailsFromExmail"
          >
            {{ fetchingMails ? '正在抓取企业邮…' : '按文号抓取邮件' }}
          </button>
          <button
            v-if="resumableCursor"
            type="button"
            class="geely-btn ghost"
            :disabled="fetchingMails || scanningMails || runningPreflight || runningCreate"
            v-hint="`从上次中断的第 ${resumableCursor.nextPage}/${resumableCursor.totalPages} 页继续扫描并追加入表`"
            @click="scanDomesticMailsFromExmail(true)"
          >
            继续扫描 ({{ resumableCursor.nextPage }}/{{ resumableCursor.totalPages }} 页)
          </button>
          <button
            type="button"
            class="solid geely-btn"
            :disabled="fetchingMails || scanningMails || runningCreate"
            v-hint="'自动扫描企业邮近期 JLxxxxxx_代理机构确认收到委托 国内邮件（过滤涉外/PCT/转发）并自动查重'"
            @click="scanDomesticMailsFromExmail(false)"
          >
            {{ scanningMails ? '正在扫描国内件…' : '一键扫描国内待立案' }}
          </button>
        </div>
      </div>

      <div class="geely-bottom-actions">
        <div class="geely-actions">
          <button
            v-if="!runningPreflight"
            type="button"
            class="solid geely-btn"
            :disabled="!hasCheckableItems"
            @click="runPreflightCheck"
          >
            字典预检 & 6 路并发查重
          </button>
          <button v-else type="button" class="geely-btn-danger" @click="stopPreflight">
            停止查重
          </button>
          <button
            type="button"
            class="ghost geely-btn"
            :disabled="items.length === 0"
            @click="exportExcel"
          >
            导出核对清单 (.xlsx)
          </button>
          <button
            type="button"
            class="ghost geely-btn"
            :disabled="summary.ready === 0"
            v-hint="'按吉利标准 10 列格式生成交底书 Excel（建案时若未手动选择文件也会自动生成上传）'"
            @click="downloadDisclosureExcel"
          >
            下载交底书 (.xlsx)
          </button>
        </div>
        <div class="geely-actions">
          <button
            v-if="!runningCreate"
            type="button"
            class="solid geely-btn"
            :disabled="selectedTargets.length === 0 || runningPreflight"
            v-hint="'受 WorkflowWal 幂等保护与写开关门禁控制，自动新建提案、子案、联系人/发明人并上传交底书'"
            @click="runBatchCreateProposals"
          >
            开始批量自动建案 ({{ selectedTargets.length }})
          </button>
          <button v-else type="button" class="geely-btn-danger" @click="stopBatchCreate">
            停止建案
          </button>
        </div>
      </div>

      <p v-if="errorMessage" class="geely-msg geely-msg-err">{{ errorMessage }}</p>
      <p v-else-if="statusMessage" class="geely-msg geely-msg-info">{{ statusMessage }}</p>
    </section>

    <!-- 数据看板与建案清单 -->
    <section v-if="items.length > 0" class="card geely-card">
      <div class="geely-stats-bar">
        <div class="geely-stat">
          <span class="geely-stat-label">解析总数</span>
          <strong class="geely-stat-val">{{ summary.total }}</strong>
        </div>
        <div class="geely-stat">
          <span class="geely-stat-label">可建案</span>
          <strong class="geely-stat-val mint">{{ summary.ready }}</strong>
        </div>
        <div class="geely-stat">
          <span class="geely-stat-label">特殊后缀跳过</span>
          <strong class="geely-stat-val">{{ summary.skipped }}</strong>
        </div>
        <div class="geely-stat">
          <span class="geely-stat-label">库中已存在</span>
          <strong class="geely-stat-val rose">{{ summary.exists }}</strong>
        </div>
        <div class="geely-stat">
          <span class="geely-stat-label">缺项 / 异常提醒</span>
          <strong class="geely-stat-val accent">{{ summary.warn }}</strong>
        </div>
      </div>

      <div class="geely-toolbar">
        <div class="geely-tabs">
          <button type="button" class="geely-tab" :class="{ active: activeTab === 'all' }" @click="activeTab = 'all'">
            全部 ({{ summary.total }})
          </button>
          <button type="button" class="geely-tab" :class="{ active: activeTab === 'ready' }" @click="activeTab = 'ready'">
            可建案 ({{ summary.ready }})
          </button>
          <button type="button" class="geely-tab" :class="{ active: activeTab === 'exists' }" @click="activeTab = 'exists'">
            已存在 ({{ summary.exists }})
          </button>
          <button type="button" class="geely-tab" :class="{ active: activeTab === 'warn' }" @click="activeTab = 'warn'">
            提醒/跳过 ({{ summary.warn + summary.skipped }})
          </button>
        </div>
        <div class="geely-toolbar-right">
          <input
            v-model="tableKeyword"
            type="text"
            class="geely-search-input"
            placeholder="过滤文号 / 专利名称 / 代理人"
          >
        </div>
      </div>

      <div class="geely-table-wrap">
        <table class="geely-table">
          <thead>
            <tr>
              <th style="width: 44px">建案</th>
              <th>客户文号</th>
              <th>专利名称</th>
              <th>专利类型</th>
              <th>IPR经办人</th>
              <th>技术联系人</th>
              <th>发明人</th>
              <th>承办代理人</th>
              <th>流程分配</th>
              <th>计算绝限</th>
              <th>查重状态</th>
              <th>建案回执</th>
              <th>备注 / 提醒</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="filteredItems.length === 0">
              <td colspan="13" class="geely-empty">当前筛选条件下没有匹配的记录。</td>
            </tr>
            <tr
              v-for="item in pagedItems"
              :key="item.id"
              :class="{ 'row-skip': item.skip, 'row-exists': item.checkStatus === 'exists' }"
            >
              <td>
                <input
                  type="checkbox"
                  :checked="selectedIds.has(item.id)"
                  :disabled="item.skip || !item.caseNumber || !item.patentName || runningCreate"
                  @change="toggleSelectItem(item.id)"
                >
              </td>
              <td class="mono">{{ item.caseNumber || '—' }}</td>
              <td class="col-wide" :title="item.patentName">{{ item.patentName || '—' }}</td>
              <td>{{ item.patentType }}</td>
              <td>{{ item.engineer.name || '—' }}</td>
              <td>{{ item.technical.name || '—' }}</td>
              <td class="col-mid" :title="item.inventorNames.join('、')">{{ item.inventorNames.join('、') || '—' }}</td>
              <td>{{ item.resolvedAgent }}</td>
              <td>{{ item.procMode.procName }}</td>
              <td class="mono">{{ item.dueDate }}</td>
              <td>
                <span
                  class="geely-pill"
                  :class="item.checkStatus === 'available' ? 'tone-mint' : item.checkStatus === 'exists' || item.checkStatus === 'error' ? 'tone-rose' : 'tone-lavender'"
                >
                  {{ item.checkMessage }}
                </span>
              </td>
              <td>
                <span
                  v-if="receipts[item.id]"
                  class="geely-pill"
                  :class="receipts[item.id].status === 'created' ? 'tone-mint' : 'tone-rose'"
                  :title="receipts[item.id].steps.map(s => `${s.name}:${s.ok ? '成功' : '失败'}`).join(' | ') || receipts[item.id].error"
                >
                  {{ receipts[item.id].status === 'created' ? '建案成功' : receipts[item.id].status === 'already_submitted' ? '已提交拦截' : `失败: ${receipts[item.id].error || ''}` }}
                </span>
                <span v-else class="geely-pill tone-lavender">待执行</span>
              </td>
              <td class="col-wide" :title="item.remark || item.warnings.join('；')">
                {{ item.skip ? item.skipReason : (item.warnings.length ? item.warnings.join('；') : (item.remark.replace(/\n/g, ' | ') || '完整')) }}
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <div v-if="filteredItems.length > 0" class="geely-pagination">
        <span class="geely-page-meta">
          共 {{ filteredItems.length }} 条 · 每页 {{ TABLE_PAGE_SIZE }} 条
        </span>
        <div class="geely-page-controls">
          <button
            type="button"
            class="geely-page-btn"
            :disabled="tablePage <= 1"
            @click="tablePage = 1"
          >
            首页
          </button>
          <button
            type="button"
            class="geely-page-btn"
            :disabled="tablePage <= 1"
            @click="tablePage = Math.max(1, tablePage - 1)"
          >
            上一页
          </button>
          <span class="geely-page-indicator">{{ tablePage }} / {{ totalTablePages }}</span>
          <button
            type="button"
            class="geely-page-btn"
            :disabled="tablePage >= totalTablePages"
            @click="tablePage = Math.min(totalTablePages, tablePage + 1)"
          >
            下一页
          </button>
          <button
            type="button"
            class="geely-page-btn"
            :disabled="tablePage >= totalTablePages"
            @click="tablePage = totalTablePages"
          >
            末页
          </button>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
.geely-wrap {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 2px 0 24px;
}

.geely-top-strip {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.geely-session-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  padding: 6px 12px;
  border-radius: 14px;
  background: #ffffff;
  border: 1px solid #f6e5ee;
  box-shadow: 0 4px 14px #f6d7e524;
}

.geely-session-info {
  display: flex;
  align-items: center;
  gap: 8px;
}

.geely-platform-title {
  font-size: 13px;
  font-weight: 700;
  color: #4e4056;
  white-space: nowrap;
}

.geely-session-btns,
.geely-top-actions,
.geely-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.geely-status-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 11px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  border: 1px solid rgba(226, 204, 214, 0.8);
  background: #fff;
  color: #6a5160;
}

.geely-status-chip.is-ok {
  background: #eefaf2;
  color: #1f7a44;
  border-color: rgba(44, 165, 93, 0.3);
}

.geely-status-chip.is-warn {
  background: #fff7ea;
  color: #9b5d16;
  border-color: rgba(235, 169, 64, 0.35);
}

.geely-status-chip.is-bad {
  background: #fdf2f4;
  color: #a63452;
  border-color: rgba(224, 120, 148, 0.35);
}

.geely-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: currentColor;
}

.geely-card {
  background: var(--surface-card, rgba(255, 255, 255, 0.94));
  border: 1px solid var(--border-soft, rgba(235, 207, 221, 0.82));
  border-radius: 16px;
  padding: 14px 18px;
  box-shadow: 0 4px 16px rgba(92, 62, 82, 0.04);
}

.geely-card-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 12px;
}

.geely-card-head h3 {
  margin: 0 0 3px;
  font-size: 14.5px;
  color: var(--ink, #4a3140);
}

.geely-sub {
  margin: 0;
  font-size: 12px;
  color: var(--muted, #7d6272);
}

.geely-dict-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 10px;
}

.geely-exmail-drawer {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 10px 12px;
  border-radius: 12px;
  background: #fff9fc;
  border: 1px dashed rgba(226, 184, 206, 0.85);
  margin-bottom: 10px;
}

.geely-form-row {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 10px;
}

.geely-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 150px;
}

.geely-field-select {
  min-width: 210px;
}

.geely-field > span {
  font-size: 12px;
  color: var(--muted, #7d6272);
}

.geely-input,
.geely-search-input {
  height: 34px;
  padding: 0 11px;
  border-radius: 10px;
  border: 1px solid var(--border-soft, rgba(226, 204, 214, 0.9));
  background: #fff;
  font-size: 12.5px;
  color: var(--ink, #4a3140);
  box-sizing: border-box;
}

.geely-search-input {
  width: 220px;
  height: 30px;
}

.geely-fetch-row {
  display: flex;
  align-items: stretch;
  gap: 10px;
  flex-wrap: wrap;
}

.geely-case-box {
  flex: 1 1 320px;
  min-height: 44px;
  box-sizing: border-box;
  border-radius: 10px;
  border: 1px solid var(--border-soft, rgba(226, 204, 214, 0.9));
  background: #fff;
  padding: 8px 11px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12.5px;
  color: var(--ink, #4a3140);
  resize: vertical;
}

.geely-date-field {
  width: 155px;
  flex: 0 0 155px;
}

.geely-bottom-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  margin-top: 10px;
}

.geely-btn {
  height: 34px;
  padding: 0 14px;
  border-radius: 10px;
  font-size: 12.5px;
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  white-space: nowrap;
  cursor: pointer;
}

.geely-btn-sm {
  height: 30px;
  padding: 0 12px;
  border-radius: 9px;
  font-size: 12px;
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  white-space: nowrap;
  cursor: pointer;
}

.geely-btn-danger {
  height: 34px;
  padding: 0 14px;
  border-radius: 10px;
  border: none;
  background: #e15b75;
  color: #fff;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
}

.geely-file-btn {
  position: relative;
}

.geely-link-btn {
  border: none;
  background: transparent;
  color: #c25582;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  padding: 2px 6px;
}

.geely-msg {
  margin: 10px 0 0;
  padding: 8px 12px;
  border-radius: 10px;
  font-size: 12.5px;
}

.geely-msg-info {
  background: #fff5fa;
  color: #8f3c63;
  border: 1px solid rgba(235, 175, 203, 0.45);
}

.geely-msg-err {
  background: #fdf2f4;
  color: #a9324d;
  border: 1px solid rgba(224, 120, 148, 0.4);
}

.geely-stats-bar {
  display: grid;
  grid-template-columns: repeat(5, minmax(100px, 1fr));
  gap: 10px;
  margin-bottom: 12px;
}

.geely-stat {
  background: #fff9fc;
  border: 1px solid rgba(235, 207, 221, 0.72);
  border-radius: 12px;
  padding: 9px 13px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.geely-stat-label {
  font-size: 11.5px;
  color: var(--muted, #7d6272);
}

.geely-stat-val {
  font-size: 18px;
  font-weight: 700;
  color: var(--ink, #4a3140);
}

.geely-stat-val.accent {
  color: #d04e85;
}

.geely-stat-val.mint {
  color: #218852;
}

.geely-stat-val.rose {
  color: #c23b5c;
}

.geely-toolbar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 10px;
}

.geely-tabs {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}

.geely-tab {
  height: 30px;
  padding: 0 12px;
  border-radius: 999px;
  border: 1px solid rgba(226, 204, 214, 0.8);
  background: #fff;
  color: #6a5160;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}

.geely-tab.active {
  background: linear-gradient(135deg, #ff7eb3, #ff9a9e);
  color: #fff;
  border-color: transparent;
}

.geely-table-wrap {
  overflow-x: auto;
  border: 1px solid rgba(235, 207, 221, 0.75);
  border-radius: 12px;
}

.geely-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
}

.geely-table th {
  background: #fff6fa;
  color: #6b4c5d;
  font-weight: 600;
  text-align: left;
  padding: 9px 11px;
  border-bottom: 1px solid rgba(235, 207, 221, 0.8);
  white-space: nowrap;
}

.geely-table td {
  padding: 8px 11px;
  border-bottom: 1px solid rgba(242, 224, 233, 0.65);
  color: var(--ink, #4a3140);
  vertical-align: middle;
}

.geely-table tr:last-child td {
  border-bottom: none;
}

.geely-table tr.row-skip td {
  opacity: 0.6;
  background: #fffafc;
}

.geely-table tr.row-exists td {
  background: #fff5f7;
}

.geely-empty {
  text-align: center;
  padding: 26px 12px !important;
  color: var(--muted, #8a6e7d);
}

.col-wide {
  max-width: 240px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.col-mid {
  max-width: 160px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.geely-pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 9px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 600;
  white-space: nowrap;
}

.tone-mint {
  background: #eefaf2;
  color: #1f7a44;
}

.tone-amber {
  background: #fff7ea;
  color: #9b5d16;
}

.tone-rose {
  background: #fdf2f4;
  color: #a63452;
}

.tone-pink {
  background: #fff0f6;
  color: #c24278;
}

.tone-lavender {
  background: #f5f1ff;
  color: #6b54a8;
}

.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}

.geely-pagination {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 4px 2px;
  font-size: 12.5px;
  color: var(--muted, #8a6e7d);
}

.geely-page-controls {
  display: flex;
  align-items: center;
  gap: 6px;
}

.geely-page-btn {
  padding: 4px 12px;
  border-radius: 999px;
  border: 1px solid #f4c6dc;
  background: #fff7fb;
  color: #a63d6d;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.15s ease;
}

.geely-page-btn:hover:not(:disabled) {
  background: #ffe6f2;
  border-color: #ec8fb9;
}

.geely-page-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.geely-page-indicator {
  min-width: 56px;
  text-align: center;
  font-weight: 600;
  color: #6b4e5e;
}
</style>

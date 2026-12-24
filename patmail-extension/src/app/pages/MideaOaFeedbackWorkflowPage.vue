<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import WDatePicker from '../../shell/components/WDatePicker.vue'
import { downloadXlsxSheets, readXlsxRows } from '../../customer/xlsx-table'
import { createRecoveryClient } from '../../recovery/client'
import { useWriteSwitch } from '../../settings/use-write-switch'
import { scopeFromConnection } from '../../shared/connection'
import { MessageType, type MessageBridge } from '../../shared/message'
import { isMideaUploadAttachment } from '../../shared/midea-oa-channel'
import type {
  MideaAutoLoginCredentials,
  MideaCaseSubmitReceipt,
  MideaIpmsTabInfo,
  MideaIpmsTaskIdentity,
  MideaIpmsTaskContext,
  MideaUploadAttachment,
} from '../../shared/midea-oa-channel'
import { PermitPool } from '../../utils/permit-pool'
import {
  MIDEA_ALLOWED_CTRL_PROCS,
  MIDEA_EASY_QUERY_TEMPLATE,
  buildMideaFeedbackWorkbookSheets,
  matchLocalFilesForCase,
  pairEasyReceiptsWithAttachments,
  parseEasyFileListRows,
  parseMideaManagementIdsFromRows,
  type MideaPendingCase,
} from '../../workflow/midea-oa-feedback'
import { useTopProgress, type TopProgress } from '../composables/useTopProgress'
import { useWorkspace } from '../composables/useWorkspace'
import { confirmDialog } from '../dialog'
import { createWorkflowBridge } from '../services/full-page-bridge'
import {
  mideaDeskScope,
  mideaTaskProgressKey,
  parseMideaDeskSnapshot,
  type MideaDeskSnapshot,
} from '../../workflow/midea-oa-recovery'
import {
  autoLoginMideaIpms,
  checkMideaIpmsSession,
  fetchMideaEasyAttachments,
  fetchMideaExmailVerifyCode,
  listMideaIpmsTabs,
  navigateAndExportMideaIpms,
  openMideaIpmsLoginTab,
  submitMideaIpmsCase,
} from '../services/midea-automation-client'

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

const PROGRESS_STORAGE_KEY = 'patmail.mideaOaFeedback.progress.v1'
const AUTH_CONFIG_STORAGE_KEY = 'patmail.mideaOaFeedback.authConfig.v1'
const bridge: MessageBridge = createWorkflowBridge('midea-oa-feedback')
const recovery = createRecoveryClient()
let deskRestoredScope: string | null = null
const { connection } = useWorkspace()
const { open: writeSwitchOpen } = useWriteSwitch()

const today = new Date()
const defaultDate = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
const startDate = ref(defaultDate)
const endDate = ref(defaultDate)

// Session & smart auto-login state
const ipmsTabs = ref<MideaIpmsTabInfo[]>([])
const selectedIpmsTab = ref<number>(-1)
const sessionState = ref<'idle' | 'checking' | 'verified' | 'expired' | 'error'>('idle')
const sessionUserName = ref('')
const sessionMessage = ref('正在检测美的 IPMS 登录态...')
const checkingSession = ref(false)
const showAuthConfig = ref(false)
const showOfflineFallback = ref(false)
const verifyCode = ref('')

const authConfig = reactive<MideaAutoLoginCredentials>({
  account: '',
  password: '',
  emailPrefix: '',
})

const hasSavedCredentials = computed(
  () =>
    authConfig.account.trim().length > 0 &&
    authConfig.password.length > 0 &&
    authConfig.emailPrefix.trim().length > 0
)

// Workflow data state
const managementIdsText = ref('')
const skippedWoIds = ref<string[]>([])
const ipmsTaskMap = ref<Record<string, MideaIpmsTaskContext>>({})
const pendingCases = ref<MideaPendingCase[]>([])
const selectedIds = ref<Set<string>>(new Set())
const localFiles = ref<Array<{ file: File; name: string; relativePath: string }>>([])
const receipts = ref<Record<string, MideaCaseSubmitReceipt>>({})
const doneSet = ref<Set<string>>(new Set())

// Table filters & UI state
const activeTab = ref<'all' | 'ready' | 'missing' | 'done'>('all')
const keyword = ref('')
const busyAction = ref<'' | 'login' | 'open' | 'code' | 'ipms' | 'easy' | 'submit'>('')
const statusMessage = ref('')
const errorMessage = ref('')
const easyDoneCount = ref(0)
const easyTotalCount = ref(0)
const easyMatchedCount = ref(0)
const submitDoneCount = ref(0)
const submitTotalCount = ref(0)
const currentCaseLabel = ref('')
const lastDoneSummary = ref('')
let stopRequested = false
let disposed = false

const currentAccount = computed(() => scopeFromConnection(connection.value))
const isEasyConnected = computed(() => Boolean(currentAccount.value))
const easyConnectedText = computed(() => {
  const account = currentAccount.value
  if (!account) return 'EASY 未连接'
  const who = connection.value.displayName || account.operatorId
  return who ? `EASY 已连接 · ${who}` : `EASY 已连接 · ${account.easyOrigin.replace(/^https?:\/\//, '')}`
})

const managementIds = computed(() => {
  const raw = managementIdsText.value
    .split(/[\s,，;；]+/)
    .map(s => s.trim())
    .filter(Boolean)
  return Array.from(new Set(raw.filter(id => !id.includes('-WO'))))
})

const matchedCount = computed(() =>
  pendingCases.value.filter(item => hasAnyAttachments(item)).length
)

function taskProgressKey(item: MideaPendingCase): string | null {
  return mideaTaskProgressKey({ caseNumber: item.caseNumber, ...item.taskIdentity })
}

function receiptFor(item: MideaPendingCase): MideaCaseSubmitReceipt | undefined {
  const key = taskProgressKey(item)
  return key ? receipts.value[key] : undefined
}

function isTaskDone(item: MideaPendingCase): boolean {
  const key = taskProgressKey(item)
  return Boolean(key && (doneSet.value.has(key) || receipts.value[key]?.status === 'submitted'))
}

const completedCount = computed(() =>
  pendingCases.value.filter(isTaskDone).length
)

const filteredCases = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  return pendingCases.value.filter(item => {
    const matched = hasAnyAttachments(item)
    const isDone = isTaskDone(item)
    if (activeTab.value === 'ready' && !matched) return false
    if (activeTab.value === 'missing' && matched) return false
    if (activeTab.value === 'done' && !isDone) return false
    if (!kw) return true
    return (
      item.caseNumber.toLowerCase().includes(kw) ||
      item.appNo.toLowerCase().includes(kw) ||
      item.fileDescription.toLowerCase().includes(kw)
    )
  })
})

const MIDEA_PAGE_SIZE = 50
const casePage = ref(1)

const caseTotalPages = computed(() => Math.max(1, Math.ceil(filteredCases.value.length / MIDEA_PAGE_SIZE)))

const pagedCases = computed(() =>
  filteredCases.value.slice((casePage.value - 1) * MIDEA_PAGE_SIZE, casePage.value * MIDEA_PAGE_SIZE)
)

function isSelectableCase(item: MideaPendingCase): boolean {
  return !isTaskDone(item) && hasAnyAttachments(item)
}

const pageSelectableIds = computed(() => pagedCases.value.filter(isSelectableCase).map(item => item.id))

const pageAllSelected = computed(
  () => pageSelectableIds.value.length > 0 && pageSelectableIds.value.every(id => selectedIds.value.has(id))
)

const allSelectableIds = computed(() => filteredCases.value.filter(isSelectableCase).map(item => item.id))

function selectAllCases(): void {
  const next = new Set(selectedIds.value)
  for (const id of allSelectableIds.value) next.add(id)
  selectedIds.value = next
}

function selectCurrentPage(): void {
  const next = new Set(selectedIds.value)
  for (const id of pageSelectableIds.value) next.add(id)
  selectedIds.value = next
}

function unselectCurrentPage(): void {
  const next = new Set(selectedIds.value)
  for (const item of pagedCases.value) next.delete(item.id)
  selectedIds.value = next
}

function clearAllSelection(): void {
  selectedIds.value = new Set()
}

watch([activeTab, keyword], () => {
  casePage.value = 1
})

watch(caseTotalPages, total => {
  if (casePage.value > total) casePage.value = total
})

const selectedTargets = computed(() =>
  pendingCases.value.filter(item => selectedIds.value.has(item.id) && !isTaskDone(item) && hasAnyAttachments(item))
)

const dateRangeLabel = computed(() => `${startDate.value || '不限'} ~ ${endDate.value || '不限'}`)

const progress = computed<TopProgress>(() => {
  if (busyAction.value === 'login') {
    return {
      visible: true,
      mode: 'state',
      status: 'run',
      label: '美的 IPMS',
      stage: '智能登录',
      done: 0,
      total: 1,
      percent: 30,
      eta: '',
      summary: '正在检测会话状态并尝试自动获取企业邮验证码',
      detail: '已登录将直接复用现有会话',
    }
  }
  if (busyAction.value === 'ipms') {
    return {
      visible: true,
      mode: 'state',
      status: 'run',
      label: '美的 IPMS',
      stage: '提取国内答复',
      done: 0,
      total: 1,
      percent: 55,
      eta: '',
      summary: '正在直连导航「国内答复」并提取递交管理编号',
      detail: '自动过滤 -WO 涉外案件',
    }
  }
  if (busyAction.value === 'easy') {
    const total = Math.max(1, easyTotalCount.value)
    const percent = Math.round((easyDoneCount.value / total) * 100)
    return {
      visible: true,
      mode: 'bar',
      status: 'run',
      label: 'EASY 回执检索',
      done: easyDoneCount.value,
      total,
      percent,
      eta: '',
      summary: `已检索 ${easyDoneCount.value}/${total} 个管理编号（匹配 ${easyMatchedCount.value} 条回执）`,
      detail: '正在并发检索官方回执并配对意见陈述书',
    }
  }
  if (busyAction.value === 'submit') {
    const total = Math.max(1, submitTotalCount.value)
    return {
      visible: true,
      mode: 'bar',
      status: 'run',
      label: '批量反馈美的 IPMS',
      done: submitDoneCount.value,
      total,
      percent: Math.round((submitDoneCount.value / total) * 100),
      eta: '',
      summary: `已完成 ${submitDoneCount.value}/${total}`,
      detail: currentCaseLabel.value ? `正在处理 ${currentCaseLabel.value}` : '正在自动拉取 EASY 附件并上传美的 IPMS',
    }
  }
  if (lastDoneSummary.value) {
    return {
      visible: true,
      mode: 'state',
      status: 'done',
      label: '美的 OA 反馈',
      stage: '完成',
      done: 1,
      total: 1,
      percent: 100,
      eta: '',
      summary: lastDoneSummary.value,
      detail: '',
      onDismiss: () => {
        lastDoneSummary.value = ''
      },
    }
  }
  return {
    visible: false,
    mode: 'bar',
    status: 'done',
    label: '',
    done: 0,
    total: 0,
    percent: 0,
    eta: '',
    summary: '',
    detail: '',
  }
})

useTopProgress(progress, computed(() => props.isActive))

function loadProgress(): void {
  try {
    const raw = localStorage.getItem(PROGRESS_STORAGE_KEY)
    if (!raw) return
    const parsed = JSON.parse(raw) as unknown
    if (Array.isArray(parsed)) {
      doneSet.value = new Set(parsed.filter((s): s is string => typeof s === 'string' && s.startsWith('midea-task:')))
    }
  } catch {
    /* ignore */
  }
}

function saveProgress(): void {
  try {
    localStorage.setItem(PROGRESS_STORAGE_KEY, JSON.stringify(Array.from(doneSet.value)))
  } catch {
    /* ignore */
  }
}

function clearProgress(): void {
  doneSet.value = new Set()
  saveProgress()
  void recovery.forget('workflow-desk', mideaDeskScope(currentAccount.value)).catch(() => undefined)
  statusMessage.value = '已清除本地断点记录。'
}

async function persistDeskSnapshot(): Promise<void> {
  try {
    const snapshot: MideaDeskSnapshot = {
      version: 1,
      savedAt: Date.now(),
      startDate: startDate.value,
      endDate: endDate.value,
      managementIdsText: managementIdsText.value,
      skippedWoIds: skippedWoIds.value,
      ipmsTaskMap: ipmsTaskMap.value,
      pendingCases: pendingCases.value,
      selectedIds: Array.from(selectedIds.value),
      receipts: receipts.value,
      doneIds: Array.from(doneSet.value),
      statusMessage: statusMessage.value,
    }
    const scope = mideaDeskScope(currentAccount.value)
    await recovery.put('workflow-desk', scope, JSON.parse(JSON.stringify(snapshot)))
    deskRestoredScope = scope
  } catch {
    // WAL persistence should never break UI operations
  }
}

async function restoreDeskSnapshot(): Promise<boolean> {
  const scope = mideaDeskScope(currentAccount.value)
  if (deskRestoredScope === scope) return false
  try {
    const raw = await recovery.get('workflow-desk', scope)
    const snapshot = parseMideaDeskSnapshot(raw)
    if (!snapshot || (snapshot.pendingCases.length === 0 && !snapshot.managementIdsText.trim())) {
      return false
    }
    if (busyAction.value !== '') return false
    if (snapshot.startDate) startDate.value = snapshot.startDate
    if (snapshot.endDate) endDate.value = snapshot.endDate
    managementIdsText.value = snapshot.managementIdsText
    skippedWoIds.value = snapshot.skippedWoIds
    ipmsTaskMap.value = snapshot.ipmsTaskMap
    pendingCases.value = snapshot.pendingCases.map(item => {
      const context = snapshot.ipmsTaskMap[item.caseNumber.trim().toUpperCase()]
      return item.taskIdentity || !context?.pendingTaskId || !context.workflowInstanceId || !context.taskId
        ? item
        : { ...item, taskIdentity: { pendingTaskId: context.pendingTaskId, workflowInstanceId: context.workflowInstanceId, taskId: context.taskId } }
    })
    selectedIds.value = new Set(snapshot.selectedIds)
    receipts.value = snapshot.receipts
    if (snapshot.doneIds.length > 0) {
      doneSet.value = new Set([...doneSet.value, ...snapshot.doneIds])
    }
    statusMessage.value = snapshot.statusMessage
      ? snapshot.statusMessage.includes('（已从本地 WAL 恢复缓存）')
        ? snapshot.statusMessage
        : `${snapshot.statusMessage}（已从本地 WAL 恢复缓存）`
      : `已从本地 WAL 恢复 ${snapshot.pendingCases.length} 条美的待反馈记录`
    deskRestoredScope = scope
    return true
  } catch {
    return false
  }
}

watch(currentAccount, next => {
  if (next && pendingCases.value.length === 0 && !managementIdsText.value.trim() && busyAction.value === '') {
    void restoreDeskSnapshot()
  }
})

async function loadAuthConfig(): Promise<void> {
  try {
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      const res = await chrome.storage.local.get(AUTH_CONFIG_STORAGE_KEY)
      const saved = res[AUTH_CONFIG_STORAGE_KEY] as Partial<MideaAutoLoginCredentials> | undefined
      if (saved) {
        authConfig.account = typeof saved.account === 'string' ? saved.account : ''
        authConfig.password = typeof saved.password === 'string' ? saved.password : ''
        authConfig.emailPrefix = typeof saved.emailPrefix === 'string' ? saved.emailPrefix : ''
      }
    }
  } catch {
    /* ignore */
  }
}

async function saveAuthConfig(): Promise<void> {
  try {
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      await chrome.storage.local.set({
        [AUTH_CONFIG_STORAGE_KEY]: {
          account: authConfig.account.trim(),
          password: authConfig.password,
          emailPrefix: authConfig.emailPrefix.trim(),
        },
      })
      statusMessage.value = '已保存美的智能登录配置（仅保存在本机扩展存储中）。'
      showAuthConfig.value = false
    }
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : '保存配置失败。'
  }
}

function syncTabSelection(tabs: MideaIpmsTabInfo[]): void {
  ipmsTabs.value = tabs
  if (tabs.length > 0) {
    selectedIpmsTab.value = tabs[0].id
  } else {
    selectedIpmsTab.value = -1
  }
}

async function refreshIpmsTabs(): Promise<void> {
  const res = await listMideaIpmsTabs()
  if (!res.ok) {
    errorMessage.value = res.error
    return
  }
  syncTabSelection(res.tabs)
}

async function detectSession(): Promise<boolean> {
  if (checkingSession.value) return sessionState.value === 'verified'
  checkingSession.value = true
  sessionState.value = 'checking'
  try {
    const res = await checkMideaIpmsSession()
    if (!res.ok) {
      sessionState.value = 'error'
      sessionMessage.value = res.error
      if (res.tabs) syncTabSelection(res.tabs)
      return false
    }
    syncTabSelection(res.tabs)
    if (res.loggedIn) {
      sessionState.value = 'verified'
      sessionUserName.value = res.userName || ''
      sessionMessage.value = res.message
      return true
    }
    sessionState.value = 'idle'
    sessionUserName.value = ''
    sessionMessage.value = res.message
    return false
  } catch (err) {
    sessionState.value = 'error'
    sessionMessage.value = err instanceof Error ? err.message : '检测美的会话失败。'
    return false
  } finally {
    checkingSession.value = false
  }
}

async function smartLoginOrReuse(silentIfLoggedIn = false): Promise<boolean> {
  if (busyAction.value) return false
  errorMessage.value = ''
  if (!silentIfLoggedIn) statusMessage.value = ''
  busyAction.value = 'login'
  sessionState.value = 'checking'
  try {
    const res = await autoLoginMideaIpms(hasSavedCredentials.value ? { ...authConfig } : undefined)
    if (res.tab) {
      const merged = ipmsTabs.value.some(t => t.id === res.tab!.id)
        ? ipmsTabs.value
        : [res.tab, ...ipmsTabs.value]
      syncTabSelection(merged)
      selectedIpmsTab.value = res.tab.id
    } else {
      await refreshIpmsTabs()
    }
    if (!res.ok) {
      sessionState.value = 'idle'
      errorMessage.value = res.error
      sessionMessage.value = res.error
      if (!hasSavedCredentials.value) showAuthConfig.value = true
      return false
    }
    sessionState.value = 'verified'
    sessionUserName.value = res.userName || ''
    sessionMessage.value = res.message
    statusMessage.value = res.message
    return true
  } catch (err) {
    sessionState.value = 'error'
    errorMessage.value = err instanceof Error ? err.message : String(err)
    return false
  } finally {
    busyAction.value = ''
  }
}

async function openIpmsDirect(): Promise<void> {
  if (busyAction.value) return
  errorMessage.value = ''
  statusMessage.value = ''
  busyAction.value = 'open'
  try {
    const res = await openMideaIpmsLoginTab()
    if (!res || !res.ok) {
      errorMessage.value = res?.error || '打开美的 IPMS 页面失败，请检查扩展权限或后台状态。'
      return
    }
    await refreshIpmsTabs()
    selectedIpmsTab.value = res.tab.id
    statusMessage.value = '已直连打开 https://ipms.midea.com，可直接完成登录或使用智能登录。'
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : '打开美的 IPMS 页面失败。'
  } finally {
    busyAction.value = ''
  }
}

async function fetchCodeFromExmail(): Promise<void> {
  if (busyAction.value) return
  errorMessage.value = ''
  statusMessage.value = ''
  busyAction.value = 'code'
  try {
    const res = await fetchMideaExmailVerifyCode()
    if (!res.ok) {
      errorMessage.value = res.error
      return
    }
    verifyCode.value = res.code
    statusMessage.value = `已从企业邮提取验证码：${res.code}`
  } finally {
    busyAction.value = ''
  }
}

async function extractFromIpms(triggerExcelExport: boolean): Promise<boolean> {
  if (busyAction.value) return false
  errorMessage.value = ''
  statusMessage.value = ''

  if (sessionState.value !== 'verified') {
    const ok = await detectSession()
    if (!ok && hasSavedCredentials.value) {
      const logged = await smartLoginOrReuse(true)
      if (!logged) return false
    }
  }

  if (selectedIpmsTab.value < 0) {
    await refreshIpmsTabs()
  }
  if (selectedIpmsTab.value < 0) {
    errorMessage.value = '请先打开并登录 https://ipms.midea.com 标签页，或点击“智能登录”。'
    return false
  }

  busyAction.value = 'ipms'
  try {
    const res = await navigateAndExportMideaIpms({
      tabId: selectedIpmsTab.value,
      triggerExcelExport,
    })
    if (!res.ok) {
      errorMessage.value = res.error
      return false
    }
    const nextMap: Record<string, MideaIpmsTaskContext> = {}
    for (const task of res.tasks ?? []) {
      const key = task.caseNumber.trim().toUpperCase()
      if (key) nextMap[key] = task
    }
    ipmsTaskMap.value = nextMap
    managementIdsText.value = res.managementIds.join('\n')
    skippedWoIds.value = []
    statusMessage.value = res.message
    return true
  } finally {
    busyAction.value = ''
    if (!disposed && (managementIdsText.value.trim() || pendingCases.value.length > 0)) {
      void persistDeskSnapshot()
    }
  }
}

async function runExtractAndSearchFlow(): Promise<void> {
  if (busyAction.value) return
  if (!isEasyConnected.value) {
    errorMessage.value = '请先在浏览器连接已登录的 EASY 账号。'
    return
  }
  const ok = await extractFromIpms(false)
  if (!ok || disposed) return
  if (managementIds.value.length === 0) {
    statusMessage.value = '美的「国内答复」暂无待递交管理编号。'
    return
  }
  await searchEasyReceipts()
}

async function onImportManagementExcel(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  errorMessage.value = ''
  try {
    const rows = await readXlsxRows(await file.arrayBuffer())
    const parsed = parseMideaManagementIdsFromRows(rows)
    ipmsTaskMap.value = {}
    managementIdsText.value = parsed.valid.join('\n')
    skippedWoIds.value = parsed.skippedWo
    statusMessage.value = `已导入「${file.name}」：有效管理编号 ${parsed.valid.length} 条，过滤 -WO ${parsed.skippedWo.length} 条。`
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : '读取导出 Excel 失败。'
  }
}

function onManagementIdsInput(): void {
  ipmsTaskMap.value = {}
}

async function searchEasyReceipts(): Promise<void> {
  if (busyAction.value) return
  errorMessage.value = ''
  statusMessage.value = ''
  if (!isEasyConnected.value) {
    errorMessage.value = '请先在浏览器连接已登录的 EASY 账号。'
    return
  }
  const ids = managementIds.value
  if (ids.length === 0) {
    errorMessage.value = '请先提取或输入至少一条管理编号。'
    return
  }

  busyAction.value = 'easy'
  easyDoneCount.value = 0
  easyTotalCount.value = ids.length
  easyMatchedCount.value = 0
  lastDoneSummary.value = ''
  pendingCases.value = []
  selectedIds.value = new Set()
  casePage.value = 1
  let failedCount = 0
  let firstError = ''
  try {
    const pool = new PermitPool(6)
    await Promise.all(
      ids.map(caseNo =>
        pool.run(async () => {
          try {
            const res = await bridge.request({
              type: MessageType.SearchFiles,
              payload: {
                query: {
                  resolvedFields: {
                    ...MIDEA_EASY_QUERY_TEMPLATE.resolvedFields,
                    case_volume_customer: caseNo,
                    ...(startDate.value ? { update_s: startDate.value } : {}),
                    ...(endDate.value ? { update_e: endDate.value } : {}),
                  },
                  pageIndex: 1,
                  pageSize: 50,
                },
                timeoutMs: 60_000,
                batch: true,
              },
            })
            if (disposed) return
            if (res.type === MessageType.SearchFilesResult && res.payload.ok) {
              const rows = res.payload.data.items ?? []
              const ctx = ipmsTaskMap.value[caseNo.trim().toUpperCase()]
              const paired = pairEasyReceiptsWithAttachments(rows, caseNo, defaultDate, ctx, {
                requireAllowedCtrlProc: true,
                useTemplateNaming: true,
              })
              if (paired.length > 0) {
                pendingCases.value = [...pendingCases.value, ...paired]
                const nextSel = new Set(selectedIds.value)
                for (const item of paired) {
                  if (!isTaskDone(item)) nextSel.add(item.id)
                }
                selectedIds.value = nextSel
              }
              easyMatchedCount.value = pendingCases.value.length
            } else {
              failedCount += 1
              if (!firstError && res.type === MessageType.SearchFilesResult && !res.payload.ok) {
                firstError = res.payload.error.message
              }
            }
          } catch (err) {
            failedCount += 1
            if (!firstError) {
              firstError = err instanceof Error ? err.message : String(err)
            }
          } finally {
            easyDoneCount.value += 1
          }
        })
      )
    )
    if (disposed) return
    const hasRoundContext = ids.some(id => Boolean(ipmsTaskMap.value[id.trim().toUpperCase()]))
    const failSuffix = failedCount > 0 ? `（另有 ${failedCount} 条查询失败或超时）` : ''
    const doneMsg = `EASY 检索完成：共匹配 ${pendingCases.value.length} 条${hasRoundContext ? '本轮' : ''}待反馈回执记录。${failSuffix}`
    statusMessage.value = doneMsg
    lastDoneSummary.value = doneMsg
    if (failedCount > 0) {
      errorMessage.value = firstError
        ? `${failedCount} 条管理编号 EASY 检索失败或超时：${firstError}`
        : `${failedCount} 条管理编号 EASY 检索失败或超时，请稍后重试。`
    }
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : String(err)
  } finally {
    busyAction.value = ''
    if (!disposed && pendingCases.value.length > 0) {
      void persistDeskSnapshot()
    }
  }
}

async function onImportEasyListExcel(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  errorMessage.value = ''
  try {
    const rows = await readXlsxRows(await file.arrayBuffer())
    const parsed = parseEasyFileListRows(rows).map(item => {
      const task = ipmsTaskMap.value[item.caseNumber.trim().toUpperCase()]
      return task?.pendingTaskId && task.workflowInstanceId && task.taskId
        ? { ...item, taskIdentity: { pendingTaskId: task.pendingTaskId, workflowInstanceId: task.workflowInstanceId, taskId: task.taskId } }
        : item
    })
    pendingCases.value = parsed
    casePage.value = 1
    selectedIds.value = new Set(parsed.filter(i => !isTaskDone(i)).map(i => i.id))
    statusMessage.value = `已从「${file.name}」识别 ${parsed.length} 条回执任务。`
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : '解析文件清单失败。'
  }
}

function onSelectLocalFolder(event: Event): void {
  const input = event.target as HTMLInputElement
  const list = Array.from(input.files ?? [])
  input.value = ''
  localFiles.value = list.map(file => ({
    file,
    name: file.name,
    relativePath: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name,
  }))
  statusMessage.value = `已加载本地解压文件 ${localFiles.value.length} 个。`
}

function matchedFor(item: MideaPendingCase) {
  return matchLocalFilesForCase(item.appNo, localFiles.value)
}

function hasAnyAttachments(item: MideaPendingCase): boolean {
  return matchedFor(item).some(m => m.file.file.size > 0) ||
    (item.easyAttachments?.some(file => file.fileNo.trim().length > 0 && file.fileName.trim().length > 0) ?? false)
}

function attachmentBadgesFor(item: MideaPendingCase): Array<{ key: string; label: string; kind: 'local' | 'easy'; isReceipt: boolean }> {
  const local = matchedFor(item)
  if (local.length > 0) {
    return local.map(m => ({
      key: `local:${m.file.relativePath}`,
      label: m.file.name,
      kind: 'local' as const,
      isReceipt: m.targetTypeLabel.includes('回执'),
    }))
  }
  return (item.easyAttachments ?? []).map((att, idx) => ({
    key: `easy:${att.fileNo || idx}`,
    label: att.fileName,
    kind: 'easy' as const,
    isReceipt: att.targetTypeLabel.includes('回执'),
  }))
}

function toggleSelectCase(id: string): void {
  const next = new Set(selectedIds.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  selectedIds.value = next
}

async function fileToBase64(file: File): Promise<string> {
  const buf = await file.arrayBuffer()
  const bytes = new Uint8Array(buf)
  let binary = ''
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i])
  }
  return btoa(binary)
}

import { executeWorkflowAction } from '../../workflow/runtime/execution-runtime'

async function runBatchSubmit(): Promise<void> {
  await executeWorkflowAction({
    workflowId: 'mideaOaFeedback',
    completionMode: 'explicit',
    action: async handle => {
      const targetCount = selectedTargets.value.length
      if (targetCount > 0) handle.recordResult({ outcome: 'detected', count: targetCount })
      await runBatchSubmitInner()
      if (errorMessage.value) {
        handle.fail(new Error(errorMessage.value))
      } else {
        handle.complete({ status: 'success' })
      }
    },
  })
}

async function runBatchSubmitInner(): Promise<void> {
  if (busyAction.value) return
  errorMessage.value = ''
  statusMessage.value = ''

  if (!writeSwitchOpen.value) {
    errorMessage.value = '当前写开关处于关闭状态，请先在右上角或系统设置开启写开关后再提交美的 IPMS。'
    return
  }
  if (sessionState.value !== 'verified') {
    const ok = await detectSession()
    if (!ok) {
      errorMessage.value = '美的 IPMS 会话未登录或已失效，请先完成登录。'
      return
    }
  }
  const targets = selectedTargets.value
  if (targets.length === 0) {
    errorMessage.value = '请至少勾选 1 条待提交案件。'
    return
  }
  const missingAttachments = targets.filter(item => !hasAnyAttachments(item))
  if (missingAttachments.length > 0) {
    errorMessage.value = `所选案件中有 ${missingAttachments.length} 件没有有效附件，已阻止提交。`
    return
  }

  const ok = await confirmDialog({
    title: '确认批量反馈美的 IPMS',
    message: `即将以 6 路并发直连 https://ipms.midea.com 并对 ${targets.length} 件案件执行发文日填写、文件上传与提交操作；受 WorkflowWal 幂等防重保护。确认继续？`,
    confirmLabel: '确认提交',
    cancelLabel: '取消',
    warn: true,
  })
  if (!ok) return

  busyAction.value = 'submit'
  stopRequested = false
  submitDoneCount.value = 0
  submitTotalCount.value = targets.length
  currentCaseLabel.value = ''
  lastDoneSummary.value = ''

  const MIDEA_SUBMIT_CONCURRENCY = 6
  let success = 0
  let failed = 0
  let snapshotInFlight = false
  const activeCases = new Set<string>()
  const syncActiveCaseLabel = (): void => {
    if (activeCases.size === 0) {
      currentCaseLabel.value = ''
      return
    }
    const first = activeCases.values().next().value ?? ''
    currentCaseLabel.value = activeCases.size === 1 ? first : `${first} 等 ${activeCases.size} 件`
  }
  const maybePersistSnapshot = (): void => {
    if (submitDoneCount.value % 5 !== 0 || snapshotInFlight || disposed) return
    snapshotInFlight = true
    void persistDeskSnapshot().finally(() => {
      snapshotInFlight = false
    })
  }
  try {
    const pool = new PermitPool(MIDEA_SUBMIT_CONCURRENCY)
    await Promise.all(
      targets.map(item =>
        pool.run(async () => {
          if (disposed || stopRequested) return
          activeCases.add(item.caseNumber)
          syncActiveCaseLabel()
          try {
            const matched = matchedFor(item)
            const files: MideaUploadAttachment[] = []
            if (matched.length > 0) {
              for (const m of matched) {
                files.push({
                  name: m.file.name,
                  mimeType: m.file.file.type || 'application/pdf',
                  base64: await fileToBase64(m.file.file),
                  targetTypeLabel: m.targetTypeLabel,
                })
              }
            } else if (item.easyAttachments && item.easyAttachments.length > 0) {
              const fetched = await fetchMideaEasyAttachments(item.easyAttachments)
              if (disposed) return
              if (!fetched.ok) {
                failed += 1
                const progressKey = taskProgressKey(item)
                if (progressKey) receipts.value = {
                  ...receipts.value,
                  [progressKey]: {
                    caseNumber: item.caseNumber,
                    status: 'failed',
                    appNo: item.appNo,
                    steps: [{ name: '从 EASY 自动拉取附件', ok: false, detail: fetched.error }],
                    finishedAt: new Date().toISOString(),
                    error: fetched.error,
                  },
                }
                submitDoneCount.value += 1
                maybePersistSnapshot()
                return
              }
              files.push(...fetched.files)
            }

            if (disposed || stopRequested) return

            if (files.length === 0 || !files.every(isMideaUploadAttachment)) {
              failed += 1
              const progressKey = taskProgressKey(item)
              if (progressKey) receipts.value = {
                ...receipts.value,
                [progressKey]: {
                  caseNumber: item.caseNumber,
                  status: 'failed',
                  appNo: item.appNo,
                  steps: [{ name: '校验附件', ok: false, detail: '至少需要一个非空、格式有效的附件。' }],
                  finishedAt: new Date().toISOString(),
                  error: '至少需要一个有效附件。',
                },
              }
              submitDoneCount.value += 1
              maybePersistSnapshot()
              return
            }

            const expectedTask: MideaIpmsTaskIdentity | undefined = item.taskIdentity

            const res = await submitMideaIpmsCase({
              tabId: selectedIpmsTab.value,
              item: {
                caseNumber: item.caseNumber,
                officialPostDate: item.officialPostDate,
                appNo: item.appNo,
                dateRange: dateRangeLabel.value,
                files,
                ...(expectedTask ? { expectedTask } : {}),
              },
            })
            if (disposed) return

            if (res.receipt) {
              const caseKey = item.caseNumber.trim().toUpperCase()
              const receiptTaskIdentity = res.receipt.taskIdentity
              if (receiptTaskIdentity) {
                item.taskIdentity = receiptTaskIdentity
                pendingCases.value = pendingCases.value.map(pending => pending.caseNumber.trim().toUpperCase() === caseKey
                  ? { ...pending, taskIdentity: receiptTaskIdentity }
                  : pending)
                ipmsTaskMap.value = {
                  ...ipmsTaskMap.value,
                  [caseKey]: { ...(ipmsTaskMap.value[caseKey] ?? { caseNumber: item.caseNumber }), ...receiptTaskIdentity },
                }
              }
              const progressKey = taskProgressKey(item)
              if (progressKey) receipts.value = { ...receipts.value, [progressKey]: res.receipt }
            }
            if (res.ok) {
              success += 1
              const progressKey = taskProgressKey(item)
              if (progressKey) {
                doneSet.value = new Set([...doneSet.value, progressKey])
                saveProgress()
              }
            } else {
              failed += 1
            }
            submitDoneCount.value += 1
            maybePersistSnapshot()
          } finally {
            activeCases.delete(item.caseNumber)
            syncActiveCaseLabel()
          }
        })
      )
    )
    const summaryMsg = stopRequested
      ? `已停止美的反馈：成功 ${success} 件，失败 ${failed} 件。`
      : `美的 OA 反馈完成：成功 ${success} 件，失败 ${failed} 件。`
    statusMessage.value = summaryMsg
    lastDoneSummary.value = summaryMsg
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : String(err)
  } finally {
    if (pendingCases.value.length > 0) {
      await persistDeskSnapshot()
    }
    currentCaseLabel.value = ''
    busyAction.value = ''
  }
}

function exportReport(): void {
  if (!pendingCases.value.length) return
  const reportReceipts = Object.fromEntries(
    pendingCases.value.flatMap(item => {
      const receipt = receiptFor(item)
      return receipt ? [[item.id, receipt]] : []
    })
  )
  downloadXlsxSheets(
    buildMideaFeedbackWorkbookSheets(pendingCases.value, reportReceipts),
    `美的OA反馈核对_${defaultDate}.xlsx`
  )
}

onMounted(async () => {
  loadProgress()
  await restoreDeskSnapshot()
  await loadAuthConfig()
  await detectSession()
})

onBeforeUnmount(() => {
  disposed = true
})
</script>

<template>
  <div class="midea-wrap">
    <!-- 顶部：精简自动会话栏（自动检测并选择最佳美的标签页，无数字ID下拉/查找标签页冗余按钮） -->
    <div class="midea-top-strip">
      <section class="midea-session-bar" aria-label="美的 IPMS 登录会话">
        <div class="midea-session-info">
          <b class="midea-platform-title">美的 IPMS</b>
          <span
            class="theme-select-badge"
            :class="sessionState === 'verified' ? 'tone-green' : 'tone-orange'"
          >
            {{
              sessionState === 'checking'
                ? '检测中'
                : sessionState === 'verified'
                  ? '已验证'
                  : sessionState === 'error'
                    ? '连接异常'
                    : '未登录'
            }}
          </span>
          <span v-if="sessionUserName" class="midea-pill tone-mint">{{ sessionUserName }}</span>
          <span class="midea-pill tone-lavender">免 VPN 直连</span>
        </div>

        <div class="midea-session-btns">
          <button
            type="button"
            class="solid midea-btn-sm"
            :disabled="Boolean(busyAction)"
            v-hint="'自动检测登录态：已登录直接复用；未登录则自动取企业邮验证码登录'"
            @click="smartLoginOrReuse(false)"
          >
            {{ busyAction === 'login' ? '智能登录中…' : sessionState === 'verified' ? '复用会话 / 重检' : '智能验证码登录' }}
          </button>
          <button
            type="button"
            class="ghost midea-btn-sm"
            :disabled="Boolean(busyAction)"
            v-hint="'聚焦或打开美的 IPMS 页面'"
            @click="openIpmsDirect"
          >
            打开美的
          </button>
          <button
            type="button"
            class="ghost midea-btn-sm"
            :disabled="Boolean(busyAction)"
            @click="showAuthConfig = !showAuthConfig"
          >
            {{ showAuthConfig ? '收起配置' : '登录配置' }}
          </button>
        </div>
      </section>

      <div class="midea-top-actions">
        <span class="midea-status-chip" :class="isEasyConnected ? 'is-ok' : 'is-warn'">
          <span class="midea-dot" />
          {{ easyConnectedText }}
        </span>
        <span class="midea-status-chip" :class="writeSwitchOpen ? 'is-ok' : 'is-bad'">
          <span class="midea-dot" />
          写开关：{{ writeSwitchOpen ? '已开启' : '只读拦截' }}
        </span>
      </div>
    </div>

    <div v-if="verifyCode" class="midea-session-meta">
      <span class="midea-pill tone-pink">最近企业邮验证码：{{ verifyCode }}</span>
      <button
        type="button"
        class="midea-link-btn"
        :disabled="Boolean(busyAction)"
        @click="fetchCodeFromExmail"
      >
        {{ busyAction === 'code' ? '读取企业邮中…' : '重新读取企业邮验证码' }}
      </button>
    </div>

    <!-- 可折叠：智能登录账号凭据配置（仅保存在本机 chrome.storage.local） -->
    <section v-if="showAuthConfig" class="card midea-card midea-auth-drawer">
      <div class="midea-card-head">
        <div>
          <h3>美的 IPMS 智能登录凭据（仅本机存储）</h3>
          <p class="midea-sub">未检测到有效会话时，自动填入账号密码并从已登录的腾讯企业邮（exmail.qq.com）提取验证码完成登录。</p>
        </div>
        <button type="button" class="ghost midea-btn-sm" @click="showAuthConfig = false">关闭</button>
      </div>
      <div class="midea-form-row">
        <label class="midea-field">
          <span>IPMS 账号</span>
          <input v-model="authConfig.account" type="text" class="midea-input" placeholder="如：shijihengcheng">
        </label>
        <label class="midea-field">
          <span>IPMS 密码</span>
          <input v-model="authConfig.password" type="password" class="midea-input" placeholder="输入登录密码">
        </label>
        <label class="midea-field">
          <span>企业邮前缀</span>
          <input v-model="authConfig.emailPrefix" type="text" class="midea-input" placeholder="如：sjhcip">
        </label>
        <div class="midea-actions">
          <button type="button" class="solid midea-btn" @click="saveAuthConfig">保存配置</button>
          <button type="button" class="ghost midea-btn" @click="smartLoginOrReuse(false)">保存并测试登录</button>
        </div>
      </div>
    </section>

    <!-- 主控卡片：步骤 1 & 2 紧凑双行布局 -->
    <section class="card midea-card">
      <div class="midea-card-head">
        <div>
          <h3>1. 全自动案件采集、回执检索与附件拉取</h3>
          <p class="muted midea-sub">直连提取美的「国内答复」递交清单（自动过滤 -WO），并发检索 EASY 回执并自动拉取对应官方回执与意见陈述书。</p>
        </div>
        <div class="midea-actions">
          <button
            type="button"
            class="solid midea-btn-sm"
            :disabled="Boolean(busyAction)"
            v-hint="'一键串联：先导航美的国内答复提取编号与轮次信息，再自动并发检索 EASY 本轮回执并配对附件'"
            @click="runExtractAndSearchFlow"
          >
            {{ busyAction === 'ipms' ? '1/2 提取编号中…' : busyAction === 'easy' ? '2/2 检索配对中…' : '一键提取并查回执' }}
          </button>
          <span class="midea-pill tone-pink">有效文号：{{ managementIds.length }} 条</span>
          <button
            type="button"
            class="ghost midea-btn-sm"
            @click="showOfflineFallback = !showOfflineFallback"
          >
            {{ showOfflineFallback ? '收起离线兜底' : '离线兜底' }}
          </button>
        </div>
      </div>

      <div class="midea-control-rows">
        <!-- Row 1: 美的 IPMS 来源 -->
        <div class="midea-form-row">
          <button
            type="button"
            class="solid midea-btn"
            :disabled="Boolean(busyAction)"
            @click="extractFromIpms(false)"
          >
            {{ busyAction === 'ipms' ? '正在提取…' : '导航国内答复并提取编号' }}
          </button>
          <button
            type="button"
            class="ghost midea-btn"
            :disabled="Boolean(busyAction)"
            @click="extractFromIpms(true)"
          >
            提取并导出官方 Excel
          </button>
          <span v-if="skippedWoIds.length" class="midea-pill tone-amber">已过滤 -WO：{{ skippedWoIds.length }} 条</span>
        </div>

        <textarea
          v-model="managementIdsText"
          @input="onManagementIdsInput"
          class="midea-ids-box"
          rows="5"
          placeholder="管理编号列表（自动提取或直接粘贴，自动过滤 -WO，支持每行一个或空格/逗号分隔）..."
        />

        <!-- Row 2: EASY 日期范围 & 自动检索 -->
        <div class="midea-form-row">
          <label class="midea-field midea-date-field">
            <span>上传开始日期</span>
            <WDatePicker v-model="startDate" :max="endDate" :disabled="Boolean(busyAction)" />
          </label>
          <label class="midea-field midea-date-field">
            <span>上传截止日期</span>
            <WDatePicker v-model="endDate" :min="startDate" :disabled="Boolean(busyAction)" />
          </label>
          <div class="midea-actions">
            <button
              type="button"
              class="solid midea-btn"
              :disabled="Boolean(busyAction) || managementIds.length === 0"
              @click="searchEasyReceipts"
            >
              {{ busyAction === 'easy' ? '检索与配对中…' : `EASY 并发查回执并配对附件 (${managementIds.length})` }}
            </button>
          </div>
          <span class="midea-pill tone-lavender">
            内置模板：{{ MIDEA_EASY_QUERY_TEMPLATE.title }} · 处理事项：{{ MIDEA_ALLOWED_CTRL_PROCS.join(' / ') }} · 命名：申请号-文件描述
          </span>
        </div>

        <!-- 可折叠离线兜底工具 -->
        <div v-if="showOfflineFallback" class="midea-fallback-drawer">
          <span class="midea-sub">离线兜底（仅当接口不可用时手动导入本地 Excel / 文件夹覆盖）：</span>
          <label class="ghost midea-btn-sm midea-file-btn">
            <span>导入 Data_export*.xlsx</span>
            <input type="file" accept=".xlsx,.xls" hidden @change="onImportManagementExcel">
          </label>
          <label class="ghost midea-btn-sm midea-file-btn">
            <span>导入 文件清单*.xlsx</span>
            <input type="file" accept=".xlsx,.xls" hidden @change="onImportEasyListExcel">
          </label>
          <label class="ghost midea-btn-sm midea-file-btn">
            <span>本地解压文件夹 ({{ localFiles.length }})</span>
            <input type="file" webkitdirectory multiple hidden @change="onSelectLocalFolder">
          </label>
        </div>
      </div>

      <p v-if="statusMessage" class="midea-msg midea-msg-info">{{ statusMessage }}</p>
      <p v-if="errorMessage" class="midea-msg midea-msg-err">{{ errorMessage }}</p>
    </section>

    <!-- 数据看板与批量提交卡片 -->
    <section class="card midea-card">
      <div class="midea-stats-bar">
        <div class="midea-stat">
          <span class="midea-stat-label">待查管理编号</span>
          <strong class="midea-stat-val">{{ managementIds.length }}</strong>
        </div>
        <div class="midea-stat">
          <span class="midea-stat-label">匹配待反馈回执</span>
          <strong class="midea-stat-val accent">{{ pendingCases.length }}</strong>
        </div>
        <div class="midea-stat">
          <span class="midea-stat-label">附件已就绪 (可直传)</span>
          <strong class="midea-stat-val mint">{{ matchedCount }}</strong>
        </div>
        <div class="midea-stat">
          <span class="midea-stat-label">已完成提交 (断点)</span>
          <strong class="midea-stat-val">{{ completedCount }}</strong>
        </div>
      </div>

      <div class="midea-toolbar">
        <div class="midea-tabs">
          <button type="button" class="midea-tab" :class="{ active: activeTab === 'all' }" @click="activeTab = 'all'">
            全部 ({{ pendingCases.length }})
          </button>
          <button type="button" class="midea-tab" :class="{ active: activeTab === 'ready' }" @click="activeTab = 'ready'">
            附件就绪 ({{ matchedCount }})
          </button>
          <button type="button" class="midea-tab" :class="{ active: activeTab === 'missing' }" @click="activeTab = 'missing'">
            缺附件 ({{ pendingCases.length - matchedCount }})
          </button>
          <button type="button" class="midea-tab" :class="{ active: activeTab === 'done' }" @click="activeTab = 'done'">
            已完成 ({{ completedCount }})
          </button>
        </div>

        <div class="midea-toolbar-right">
          <input
            v-model="keyword"
            type="text"
            class="midea-search-input"
            placeholder="过滤客户文号 / 申请号 / 描述"
          >
          <button type="button" class="ghost midea-btn-sm" :disabled="Boolean(busyAction)" @click="clearProgress">
            清除断点
          </button>
          <button
            type="button"
            class="ghost midea-btn-sm"
            :disabled="pendingCases.length === 0"
            @click="exportReport"
          >
            导出核对表 (.xlsx)
          </button>
          <button
            v-if="busyAction !== 'submit'"
            type="button"
            class="solid midea-btn-sm"
            :disabled="Boolean(busyAction) || selectedTargets.length === 0"
            @click="runBatchSubmit"
          >
            开始批量提交 ({{ selectedTargets.length }})
          </button>
          <button v-else type="button" class="midea-btn-danger" @click="stopRequested = true">停止提交</button>
        </div>
      </div>

      <div v-if="pendingCases.length > 0" class="midea-select-bar">
        <span class="midea-select-count">
          已选 <strong>{{ selectedTargets.length }}</strong> / {{ allSelectableIds.length }} 条待提交
        </span>
        <span class="midea-select-sep" />
        <button
          type="button"
          class="midea-link-btn"
          :disabled="busyAction === 'submit' || allSelectableIds.length === 0"
          @click="selectAllCases"
        >
          全选全部
        </button>
        <button
          type="button"
          class="midea-link-btn"
          :disabled="busyAction === 'submit' || pageSelectableIds.length === 0"
          @click="selectCurrentPage"
        >
          全选本页
        </button>
        <button
          type="button"
          class="midea-link-btn"
          :disabled="busyAction === 'submit'"
          @click="unselectCurrentPage"
        >
          取消本页
        </button>
        <button
          type="button"
          class="midea-link-btn is-danger"
          :disabled="busyAction === 'submit' || selectedIds.size === 0"
          @click="clearAllSelection"
        >
          清空选择
        </button>
      </div>

      <div class="midea-table-wrap">
        <table class="midea-table">
          <thead>
            <tr>
              <th style="width: 44px">
                <input
                  type="checkbox"
                  title="全选/取消本页"
                  :checked="pageAllSelected"
                  :disabled="busyAction === 'submit' || pageSelectableIds.length === 0"
                  @change="pageAllSelected ? unselectCurrentPage() : selectCurrentPage()"
                >
              </th>
              <th>客户文号</th>
              <th>官方发文日</th>
              <th>申请号</th>
              <th>文件描述</th>
              <th>待上传附件（EASY 自动拉取 / zTree 类型）</th>
              <th>状态 / 回执</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="filteredCases.length === 0">
              <td colspan="7" class="midea-empty">
                {{
                  busyAction === 'easy' && pendingCases.length === 0
                    ? '正在检索 EASY，匹配到的回执会实时出现在这里…'
                    : pendingCases.length === 0
                      ? '尚未检索待反馈回执，请先提取管理编号并点击「EASY 并发查回执并配对附件」。'
                      : '当前筛选条件下没有匹配的记录。'
                }}
              </td>
            </tr>
            <tr v-for="item in pagedCases" :key="item.id">
              <td>
                <input
                  type="checkbox"
                  :checked="selectedIds.has(item.id)"
                  :disabled="busyAction === 'submit' || !isSelectableCase(item)"
                  @change="toggleSelectCase(item.id)"
                >
              </td>
              <td class="mono">{{ item.caseNumber }}</td>
              <td class="mono">{{ item.officialPostDate }}</td>
              <td class="mono">{{ item.appNo || '详情页读取' }}</td>
              <td>
                {{ item.fileDescription }}
                <span v-if="item.workClass" class="midea-pill tone-lavender" style="margin-left: 6px">{{ item.workClass }}</span>
              </td>
              <td>
                <span v-if="attachmentBadgesFor(item).length === 0" class="midea-pill tone-amber">未匹配到附件</span>
                <span
                  v-for="b in attachmentBadgesFor(item)"
                  :key="b.key"
                  class="midea-pill"
                  :class="b.kind === 'easy' ? 'tone-mint' : 'tone-pink'"
                  style="margin-right: 4px"
                >
                  {{ b.kind === 'easy' ? 'EASY' : '本地' }} · {{ b.label }} → {{ b.isReceipt ? '官方回执' : '意见陈述书' }}
                </span>
              </td>
              <td>
                <span
                  v-if="isTaskDone(item)"
                  class="midea-pill tone-mint"
                >
                  已提交
                </span>
                <span v-else-if="receiptFor(item)?.status === 'failed'" class="midea-pill tone-rose">
                  失败：{{ receiptFor(item)?.error }}
                </span>
                <span v-else class="midea-pill tone-lavender">待提交</span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <div v-if="filteredCases.length > 0" class="midea-pagination">
        <span class="midea-page-info">
          共 {{ filteredCases.length }} 条 · 已选 {{ selectedTargets.length }} 条 · 每页 50 条 · 第 {{ casePage }} / {{ caseTotalPages }} 页
        </span>
        <div class="midea-page-actions">
          <button type="button" class="ghost midea-btn-sm" :disabled="casePage <= 1" @click="casePage = 1">首页</button>
          <button type="button" class="ghost midea-btn-sm" :disabled="casePage <= 1" @click="casePage -= 1">上一页</button>
          <button type="button" class="ghost midea-btn-sm" :disabled="casePage >= caseTotalPages" @click="casePage += 1">下一页</button>
          <button type="button" class="ghost midea-btn-sm" :disabled="casePage >= caseTotalPages" @click="casePage = caseTotalPages">末页</button>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
.midea-wrap {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 2px 0 24px;
}

.midea-top-strip {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.midea-session-bar {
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

.midea-session-info {
  display: flex;
  align-items: center;
  gap: 8px;
}

.midea-platform-title {
  font-size: 13px;
  font-weight: 700;
  color: #4e4056;
  white-space: nowrap;
}

.midea-session-btns {
  display: flex;
  align-items: center;
  gap: 6px;
}

.midea-top-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.midea-session-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 0 2px;
}

.midea-status-chip {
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

.midea-status-chip.is-ok {
  background: #eefaf2;
  color: #1f7a44;
  border-color: rgba(44, 165, 93, 0.3);
}

.midea-status-chip.is-warn {
  background: #fff7ea;
  color: #9b5d16;
  border-color: rgba(235, 169, 64, 0.35);
}

.midea-status-chip.is-bad {
  background: #fdf2f4;
  color: #a63452;
  border-color: rgba(224, 120, 148, 0.35);
}

.midea-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: currentColor;
}

.midea-card {
  background: var(--surface-card, rgba(255, 255, 255, 0.94));
  border: 1px solid var(--border-soft, rgba(235, 207, 221, 0.82));
  border-radius: 16px;
  padding: 14px 18px;
  box-shadow: 0 4px 16px rgba(92, 62, 82, 0.04);
}

.midea-auth-drawer {
  background: linear-gradient(180deg, rgba(255, 249, 252, 0.96), #fff);
}

.midea-fallback-drawer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border-radius: 12px;
  background: #fff9fc;
  border: 1px dashed rgba(226, 184, 206, 0.85);
}

.midea-card-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 12px;
}

.midea-card-head h3 {
  margin: 0 0 3px;
  font-size: 14.5px;
  color: var(--ink, #4a3140);
}

.midea-sub {
  margin: 0;
  font-size: 12px;
  color: var(--muted, #7d6272);
}

.midea-control-rows {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.midea-form-row {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 10px;
}

.midea-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 150px;
}

.midea-date-field {
  min-width: 145px;
}

.midea-field > span {
  font-size: 12px;
  color: var(--muted, #7d6272);
}

.midea-input,
.midea-search-input {
  height: 34px;
  padding: 0 11px;
  border-radius: 10px;
  border: 1px solid var(--border-soft, rgba(226, 204, 214, 0.9));
  background: #fff;
  font-size: 12.5px;
  color: var(--ink, #4a3140);
  box-sizing: border-box;
}

.midea-search-input {
  width: 210px;
  height: 30px;
}

.midea-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}

.midea-btn {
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

.midea-btn-sm {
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

.midea-btn-danger {
  height: 30px;
  padding: 0 12px;
  border-radius: 9px;
  border: none;
  background: #e15b75;
  color: #fff;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}

.midea-file-btn {
  position: relative;
}

.midea-link-btn {
  border: none;
  background: transparent;
  color: #c25582;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  padding: 2px 6px;
}

.midea-ids-box {
  width: 100%;
  min-height: 112px;
  box-sizing: border-box;
  border-radius: 10px;
  border: 1px solid var(--border-soft, rgba(226, 204, 214, 0.9));
  background: #fffafd;
  padding: 10px 12px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--ink, #4a3140);
  resize: vertical;
}

.midea-msg {
  margin: 10px 0 0;
  padding: 8px 12px;
  border-radius: 10px;
  font-size: 12.5px;
}

.midea-msg-info {
  background: #fff5fa;
  color: #8f3c63;
  border: 1px solid rgba(235, 175, 203, 0.45);
}

.midea-msg-err {
  background: #fdf2f4;
  color: #a9324d;
  border: 1px solid rgba(224, 120, 148, 0.4);
}

.midea-stats-bar {
  display: grid;
  grid-template-columns: repeat(4, minmax(110px, 1fr));
  gap: 10px;
  margin-bottom: 12px;
}

.midea-stat {
  background: #fff9fc;
  border: 1px solid rgba(235, 207, 221, 0.72);
  border-radius: 12px;
  padding: 9px 13px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.midea-stat-label {
  font-size: 11.5px;
  color: var(--muted, #7d6272);
}

.midea-stat-val {
  font-size: 18px;
  font-weight: 700;
  color: var(--ink, #4a3140);
}

.midea-stat-val.accent {
  color: #d04e85;
}

.midea-stat-val.mint {
  color: #218852;
}

.midea-toolbar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 10px;
}

.midea-tabs {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}

.midea-tab {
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

.midea-tab.active {
  background: linear-gradient(135deg, #ff7eb3, #ff9a9e);
  color: #fff;
  border-color: transparent;
}

.midea-toolbar-right {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.midea-table-wrap {
  overflow-x: auto;
  border: 1px solid rgba(235, 207, 221, 0.75);
  border-radius: 12px;
}

.midea-pagination {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin-top: 10px;
}

.midea-page-info {
  font-size: 12px;
  color: #8a6f7d;
}

.midea-page-actions {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}

.midea-select-bar {
  display: flex;
  align-items: center;
  gap: 4px 12px;
  flex-wrap: wrap;
  padding: 6px 12px;
  margin-bottom: 8px;
  border-radius: 10px;
  background: rgba(255, 240, 246, 0.7);
  border: 1px dashed rgba(235, 207, 221, 0.9);
  font-size: 12px;
  color: #6a5160;
}

.midea-select-count strong {
  color: #e0558f;
  font-size: 13px;
}

.midea-select-sep {
  width: 1px;
  height: 14px;
  background: rgba(200, 170, 185, 0.6);
}

.midea-select-bar .midea-link-btn {
  font-size: 12px;
  padding: 2px 4px;
}

.midea-select-bar .midea-link-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.midea-select-bar .midea-link-btn.is-danger {
  color: #c2416b;
}

.midea-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
}

.midea-table th {
  background: #fff6fa;
  color: #6b4c5d;
  font-weight: 600;
  text-align: left;
  padding: 9px 11px;
  border-bottom: 1px solid rgba(235, 207, 221, 0.8);
  white-space: nowrap;
}

.midea-table td {
  padding: 8px 11px;
  border-bottom: 1px solid rgba(242, 224, 233, 0.65);
  color: var(--ink, #4a3140);
  vertical-align: middle;
}

.midea-table tr:last-child td {
  border-bottom: none;
}

.midea-empty {
  text-align: center;
  padding: 26px 12px !important;
  color: var(--muted, #8a6e7d);
}

.midea-pill {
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
</style>

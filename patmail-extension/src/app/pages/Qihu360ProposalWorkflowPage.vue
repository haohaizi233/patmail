<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import ThemeSelect from '../../shell/components/ThemeSelect.vue'
import WDatePicker from '../../shell/components/WDatePicker.vue'
import WorkflowSubmitBar from '../components/WorkflowSubmitBar.vue'
import { DEFAULT_EASY_FLOW_URGENCY_ID, EASY_FLOW_URGENCY_OPTIONS } from '../../workflow/submit-flow'
import { check360IpmsSession, QIHU360_IPMS_ORIGIN } from '../../api/qihu360-ipms-client'
import { downloadXlsxSheets } from '../../customer/xlsx-table'
import { createRecoveryClient } from '../../recovery/client'
import { useWriteSwitch } from '../../settings/use-write-switch'
import { scopeFromConnection } from '../../shared/connection'
import { MessageType, type MessageBridge } from '../../shared/message'
import type {
  Qihu360OaDelegationItem,
  Qihu360ProposalReceipt,
  Qihu360ProposalSubmitPayload,
  Qihu360UndertakerOption,
} from '../../shared/qihu360-proposal-channel'
import { PermitPool } from '../../utils/permit-pool'
import { runWithStatusBackoff } from '../../workflow/geely-status-resilience'
import {
  build360ProposalExportSheets,
  parseQihu360ProposalDeskSnapshot,
  QIHU360_DEFAULT_CUSTOMER_NAME,
  QIHU360_DEFAULT_PROC_NAME,
  QIHU360_DEFAULT_UNDERTAKER_NAME,
  qihu360ProposalDeskScope,
  type Qihu360ProposalDeskSnapshot,
} from '../../workflow/qihu360-proposal'
import { useTopProgress, type TopProgress } from '../composables/useTopProgress'
import { useWorkspace } from '../composables/useWorkspace'
import { confirmDialog } from '../dialog'
import { createWorkflowBridge } from '../services/full-page-bridge'
import {
  cancel360OaDelegations,
  confirm360ProposalDelegate,
  execute360Proposal,
  list360OaDelegations,
  list360Undertakers,
  open360EasyProposal,
  submit360ProposalFlow,
  sync360ProposalWalStates,
  verify360Proposal,
} from '../services/qihu360-proposal-client'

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
const SUBMIT_FLOW_STORAGE_KEY = 'patmail.qihu360Proposal.submitFlow.v1'
const OA_POLL_MS = 4000

const bridge: MessageBridge = createWorkflowBridge('qihu360-proposal')
const recovery = createRecoveryClient()
const { connection } = useWorkspace()
const { open: writeSwitchOpen } = useWriteSwitch()

const currentAccount = computed(() => scopeFromConnection(connection.value))
const isEasyConnected = computed(() => Boolean(currentAccount.value))
const easyBadgeText = computed(() => {
  const acct = currentAccount.value
  if (!acct) return 'EASY 未连接'
  const who = connection.value.displayName || acct.operatorId
  const host = acct.easyOrigin.replace(/^https?:\/\//, '')
  return who ? `EASY 已连接 · ${who}` : `EASY 已连接 · ${host}`
})

// 360 OA smart session detection
const oaConnected = ref(false)
const oaChecking = ref(false)
const oaStatusText = ref('待检测 360 OA 登录态')
let oaRefreshInFlight = false
let oaRefreshQueued = false
let oaRefreshTimer: ReturnType<typeof setTimeout> | null = null
let oaPollTimer: ReturnType<typeof setInterval> | null = null
let oaSessionController: AbortController | null = null
let fetchOaToken = 0

// State
const items = ref<Qihu360OaDelegationItem[]>([])
const selectedIds = ref<Set<string>>(new Set())
const receipts = ref<Record<string, Qihu360ProposalReceipt>>({})
const activeTab = ref<'all' | 'available' | 'pending_submit' | 'exists' | 'issues'>('all')
const filterKeyword = ref('')
const detailItem = ref<Qihu360OaDelegationItem | null>(null)
const detailReceipt = ref<Qihu360ProposalReceipt | null>(null)

const fetchingOa = ref(false)
const runningPreflight = ref(false)
const runningCreate = ref(false)
const runningSubmitAll = ref(false)
const runningConfirmAll = ref(false)
const progressDone = ref(0)
const progressTotal = ref(0)
const progressLabel = ref('')
const progressDetail = ref('')
const statusMessage = ref('')
const errorMessage = ref('')

// Submit flow config (defaults reviewer to current logged-in EASY user)
const undertakerName = ref(QIHU360_DEFAULT_UNDERTAKER_NAME)
const undertakerOptions = ref<Qihu360UndertakerOption[]>([])
const undertakersLoaded = ref(false)
const submitFlowConfig = ref({
  autoSubmitAfterCreate: false,
  autoConfirmDelegateAfterCreate: false,
  reviewerId: '',
  reviewerName: '',
  urgencyId: DEFAULT_EASY_FLOW_URGENCY_ID,
  remark: '',
})
let hasSavedSubmitReviewer = false
const reviewerOptions = ref<Array<{ value: string; label: string }>>([])
const reviewersLoaded = ref(false)

const selectedSubmitReviewerId = computed({
  get: () => submitFlowConfig.value.reviewerId,
  set: (val: string) => {
    hasSavedSubmitReviewer = true
    submitFlowConfig.value.reviewerId = val
    const hit = reviewerOptions.value.find(o => o.value === val)
    if (hit) submitFlowConfig.value.reviewerName = hit.label
  },
})

const reviewerSelectOptions = computed(() => {
  const list = [...reviewerOptions.value]
  if (
    submitFlowConfig.value.reviewerId &&
    !list.some(o => o.value === submitFlowConfig.value.reviewerId)
  ) {
    list.unshift({
      value: submitFlowConfig.value.reviewerId,
      label: submitFlowConfig.value.reviewerName || submitFlowConfig.value.reviewerId,
    })
  }
  return list
})

let disposed = false
let runToken = 0
let activeController: AbortController | null = null
let deskRestoredScope = ''
let deskPersistTimer: ReturnType<typeof setTimeout> | null = null
let deskDirty = false

const isBusy = computed(() => fetchingOa.value || runningPreflight.value || runningCreate.value || runningSubmitAll.value || runningConfirmAll.value)

function applyDefaultSubmitReviewer(): void {
  if (hasSavedSubmitReviewer && submitFlowConfig.value.reviewerId) return
  const acct = currentAccount.value
  if (!acct?.operatorId) return
  submitFlowConfig.value.reviewerId = acct.operatorId
  submitFlowConfig.value.reviewerName = connection.value.displayName || acct.operatorId
}

async function loadSubmitReviewers(): Promise<void> {
  if (reviewersLoaded.value || !isEasyConnected.value) return
  try {
    const res = await bridge.request({ type: MessageType.LoadDictionary, payload: { kind: 'reviewer', force: false } })
    if (res.type === MessageType.DictionaryResult && res.payload.ok && res.payload.data.kind === 'reviewer') {
      reviewerOptions.value = res.payload.data.reviewers.map(r => ({ value: r.id, label: r.name }))
      reviewersLoaded.value = true
      applyDefaultSubmitReviewer()
    }
  } catch {
    // non-fatal: operator can still use default current user
  }
}

const undertakerSelectOptions = computed(() => {
  const list = undertakerOptions.value.map(u => ({
    value: u.name,
    label: u.deptName ? `${u.name}（${u.deptName}）` : u.name,
  }))
  if (undertakerName.value && !list.some(u => u.value === undertakerName.value)) {
    list.unshift({ value: undertakerName.value, label: undertakerName.value })
  }
  return list
})

async function loadUndertakers(): Promise<void> {
  if (undertakersLoaded.value || !isEasyConnected.value) return
  try {
    const res = await list360Undertakers()
    if (res.ok && res.users.length > 0) {
      undertakerOptions.value = res.users
      undertakersLoaded.value = true
    }
  } catch {
    // non-fatal: operator can still keep default undertakerName
  }
}

watch([submitFlowConfig, undertakerName], ([cfg, uName]) => {
  try {
    localStorage.setItem(SUBMIT_FLOW_STORAGE_KEY, JSON.stringify({ ...cfg, undertakerName: uName }))
  } catch {
    // ignore storage errors
  }
}, { deep: true })

// Counts & filtering
function isFinalized(status?: Qihu360ProposalReceipt['status']): boolean {
  return status === 'created' || status === 'already_submitted' || status === 'pending_verification'
}

function canSelectForCreate(item: Qihu360OaDelegationItem): boolean {
  return Boolean(item.managerNo) && Boolean(item.patentTitle) &&
    item.checkStatus !== 'exists' && !isFinalized(receipts.value[item.id]?.status)
}

function isPendingSubmit(item: Qihu360OaDelegationItem): boolean {
  const r = receipts.value[item.id]
  return r?.status === 'created' && Boolean(r.applyId) && !r.flowSubmitted && r.originState !== 'removed'
}

function canConfirmDelegate(item: Qihu360OaDelegationItem): boolean {
  if (!item.wfOInsId || !item.id || !item.managerNo) return false
  const r = receipts.value[item.id]
  if (r?.delegateConfirmed) return false
  return r?.status === 'created' || r?.status === 'already_submitted' || item.checkStatus === 'exists'
}

const availableItems = computed(() => items.value.filter(canSelectForCreate))
const pendingSubmitItems = computed(() => items.value.filter(isPendingSubmit))
const pendingConfirmItems = computed(() => items.value.filter(canConfirmDelegate))
const existsItems = computed(() => items.value.filter(i => i.checkStatus === 'exists' || receipts.value[i.id]?.status === 'already_submitted'))
const issueItems = computed(() => items.value.filter(i => {
  const r = receipts.value[i.id]
  return i.checkStatus === 'error' || r?.status === 'pending_verification' || r?.status === 'failed' || i.warnings.length > 0
}))

const filteredItems = computed(() => {
  let list = items.value
  if (activeTab.value === 'available') list = availableItems.value
  else if (activeTab.value === 'pending_submit') list = pendingSubmitItems.value
  else if (activeTab.value === 'exists') list = existsItems.value
  else if (activeTab.value === 'issues') list = issueItems.value
  const kw = filterKeyword.value.trim().toLowerCase()
  if (!kw) return list
  return list.filter(item =>
    `${item.managerNo} ${item.patentTitle} ${item.attorneyName} ${item.transactorName} ${item.inventorNames.join(' ')}`.toLowerCase().includes(kw)
  )
})

const selectedCreateTargets = computed(() =>
  items.value.filter(i => selectedIds.value.has(i.id) && canSelectForCreate(i))
)

const allFilteredSelected = computed(() => {
  const selectable = filteredItems.value.filter(canSelectForCreate)
  return selectable.length > 0 && selectable.every(i => selectedIds.value.has(i.id))
})

const topProgress = computed<TopProgress>(() => {
  if (!isBusy.value) {
    return { visible: false, done: 0, total: 0, percent: 0, eta: '', status: 'idle', label: '', summary: '', detail: '' }
  }
  const total = Math.max(1, progressTotal.value)
  const done = progressDone.value
  return {
    visible: true,
    done,
    total,
    percent: Math.min(99, Math.max(5, Math.round((done / total) * 100))),
    eta: '',
    status: 'running',
    label: progressLabel.value || '360立案',
    summary: `已完成 ${done}/${total}`,
    detail: progressDetail.value,
  }
})

useTopProgress(topProgress, computed(() => props.isActive))

// Desk persistence
function scheduleDeskPersist(): void {
  if (disposed || !deskRestoredScope) return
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
    const scope = qihu360ProposalDeskScope(currentAccount.value)
    const snapshot: Qihu360ProposalDeskSnapshot = {
      version: 1,
      savedAt: Date.now(),
      scope: 'confirm_delegate',
      items: items.value,
      selectedIds: Array.from(selectedIds.value),
      receipts: receipts.value,
      statusMessage: statusMessage.value,
    }
    await recovery.put('workflow-desk', scope, JSON.parse(JSON.stringify(snapshot)))
    deskRestoredScope = scope
  } catch {
    // non-fatal
  }
}

async function restoreDeskSnapshot(): Promise<void> {
  const scope = qihu360ProposalDeskScope(currentAccount.value)
  if (deskRestoredScope === scope) return
  try {
    const raw = await recovery.get('workflow-desk', scope)
    const snap = parseQihu360ProposalDeskSnapshot(raw)
    if (!snap || snap.scope !== 'confirm_delegate') {
      deskRestoredScope = scope
      return
    }
    if (isBusy.value) return
    items.value = snap.items
    selectedIds.value = new Set(snap.selectedIds)
    receipts.value = snap.receipts
    statusMessage.value = snap.statusMessage
      ? (snap.statusMessage.includes('已从本地 WAL 恢复') ? snap.statusMessage : `${snap.statusMessage}（已从本地 WAL 恢复）`)
      : `已从本地 WAL 恢复 ${snap.items.length} 条 360 委托`
    deskRestoredScope = scope
    await syncWalReceipts()
  } catch {
    deskRestoredScope = scope
  }
}

// 360 OA smart session detection
function syncOaAutoPoll(): void {
  const shouldPoll = !disposed && !oaConnected.value && props.isActive &&
    (typeof document === 'undefined' || document.visibilityState === 'visible')
  if (shouldPoll) {
    if (!oaPollTimer) {
      oaPollTimer = setInterval(() => {
        if (disposed || oaConnected.value || !props.isActive) {
          syncOaAutoPoll()
          return
        }
        if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
        void refreshOaSession(true, true)
      }, OA_POLL_MS)
    }
  } else if (oaPollTimer) {
    clearInterval(oaPollTimer)
    oaPollTimer = null
  }
}

function scheduleOaRefresh(silent = true): void {
  if (disposed) return
  if (oaRefreshTimer) clearTimeout(oaRefreshTimer)
  oaRefreshTimer = setTimeout(() => {
    oaRefreshTimer = null
    if (!disposed) void refreshOaSession(silent)
  }, 250)
}

async function refreshOaSession(silent = false, fromPoll = false): Promise<void> {
  if (disposed) return
  if (oaRefreshInFlight) {
    if (!fromPoll) oaRefreshQueued = true
    return
  }
  oaRefreshInFlight = true
  oaSessionController?.abort()
  const controller = new AbortController()
  oaSessionController = controller
  if (!silent || !oaConnected.value) oaChecking.value = true
  try {
    const res = await check360IpmsSession(controller.signal)
    if (disposed || controller.signal.aborted) return
    oaConnected.value = res.ok
    oaStatusText.value = res.ok ? '360 OA 已登录' : (res.message || '360 OA 未登录')
  } catch (err) {
    if (disposed || controller.signal.aborted) return
    oaConnected.value = false
    oaStatusText.value = err instanceof Error ? err.message : '360 OA 检测失败'
  } finally {
    if (oaSessionController === controller) oaSessionController = null
    oaChecking.value = false
    oaRefreshInFlight = false
    syncOaAutoPoll()
    if (oaRefreshQueued && !disposed) {
      oaRefreshQueued = false
      scheduleOaRefresh(true)
    }
  }
}

async function open360Oa(): Promise<void> {
  try {
    const existing = await chrome.tabs.query({ url: `${QIHU360_IPMS_ORIGIN}/*` })
    const tab = existing.find(t => t.id !== undefined)
    if (tab?.id !== undefined) {
      await chrome.tabs.update(tab.id, { active: true })
      if (tab.windowId !== undefined) await chrome.windows.update(tab.windowId, { focused: true }).catch(() => undefined)
    } else {
      await chrome.tabs.create({ url: `${QIHU360_IPMS_ORIGIN}/`, active: true })
    }
    statusMessage.value = '已打开 360 OA 页面，登录后将自动检测连接状态。'
    scheduleOaRefresh(true)
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : '打开 360 OA 失败。'
  }
}

// WAL sync with live GetFlowInfo cross-check
async function syncWalReceipts(): Promise<void> {
  if (!isEasyConnected.value || items.value.length === 0) return
  const managerNos = Array.from(new Set(items.value.map(i => i.managerNo.trim().toUpperCase()).filter(Boolean)))
  if (!managerNos.length) return
  try {
    const res = await sync360ProposalWalStates(managerNos)
    if (!res.ok) return
    const nextReceipts = { ...receipts.value }
    const nextSel = new Set(selectedIds.value)
    let changed = false
    for (const item of items.value) {
      const walReceipt = res.receipts[item.managerNo.trim().toUpperCase()]
      if (!walReceipt) continue
      const existing = nextReceipts[item.id]
      const flowChanged = walReceipt.flowSubmitted !== undefined &&
        (existing?.flowSubmitted !== walReceipt.flowSubmitted || existing?.flowSubmitLabel !== walReceipt.flowSubmitLabel)
      const delegateChanged = Boolean(walReceipt.delegateConfirmed) &&
        (!existing?.delegateConfirmed || existing.delegateConfirmedLabel !== walReceipt.delegateConfirmedLabel)
      const passive = walReceipt.originState === 'unverified'
      const keepVerified = passive && existing?.applyId === walReceipt.applyId &&
        existing?.originState && existing.originState !== 'unverified' && existing.originState !== 'removed'
      if (keepVerified) {
        if ((flowChanged || delegateChanged) && existing) {
          nextReceipts[item.id] = {
            ...existing,
            flowSubmitted: walReceipt.flowSubmitted ?? existing.flowSubmitted,
            flowSubmitLabel: walReceipt.flowSubmitLabel || existing.flowSubmitLabel,
            delegateConfirmed: walReceipt.delegateConfirmed ?? existing.delegateConfirmed,
            delegateConfirmedLabel: walReceipt.delegateConfirmedLabel || existing.delegateConfirmedLabel,
            delegateEasyHandler: walReceipt.delegateEasyHandler || existing.delegateEasyHandler,
            delegateAttorneyName: walReceipt.delegateAttorneyName || existing.delegateAttorneyName,
            ...(walReceipt.delegateConfirmed ? { delegateError: '' } : {}),
          }
          changed = true
        }
      } else if (!existing || existing.status !== walReceipt.status || existing.originState !== walReceipt.originState ||
        existing.applyId !== walReceipt.applyId || flowChanged || delegateChanged || (walReceipt.caseVolume && !existing.caseVolume)) {
        nextReceipts[item.id] = walReceipt.originState === 'removed' ? walReceipt : {
          ...walReceipt,
          steps: existing?.steps?.length ? existing.steps : walReceipt.steps,
          caseVolume: walReceipt.caseVolume || existing?.caseVolume,
          applyCaseId: walReceipt.applyCaseId || existing?.applyCaseId,
          flowSubmitted: walReceipt.flowSubmitted ?? existing?.flowSubmitted,
          flowSubmitLabel: walReceipt.flowSubmitLabel || existing?.flowSubmitLabel,
          delegateConfirmed: walReceipt.delegateConfirmed ?? existing?.delegateConfirmed,
          delegateConfirmedLabel: walReceipt.delegateConfirmedLabel || existing?.delegateConfirmedLabel,
          delegateEasyHandler: walReceipt.delegateEasyHandler || existing?.delegateEasyHandler,
          delegateAttorneyName: walReceipt.delegateAttorneyName || existing?.delegateAttorneyName,
          delegateError: walReceipt.delegateConfirmed ? '' : existing?.delegateError,
        }
        changed = true
      }
      if (isFinalized(nextReceipts[item.id]?.status)) {
        if (nextSel.delete(item.id)) changed = true
      }
    }
    if (changed) {
      receipts.value = nextReceipts
      selectedIds.value = nextSel
      scheduleDeskPersist()
    }
  } catch {
    // passive sync
  }
}

function syncDefaultSelection(): void {
  const next = new Set<string>()
  for (const item of items.value) {
    if (canSelectForCreate(item)) next.add(item.id)
  }
  selectedIds.value = next
}

function stopFetchOaDelegations(): void {
  if (!fetchingOa.value) return
  fetchOaToken += 1
  fetchingOa.value = false
  statusMessage.value = '已停止拉取 360 OA 委托。'
  void cancel360OaDelegations().catch(() => undefined)
}

// Fetch delegations from 360 OA
async function fetchOaDelegations(): Promise<void> {
  if (isBusy.value) return
  const token = ++fetchOaToken
  errorMessage.value = ''
  statusMessage.value = ''
  fetchingOa.value = true
  progressLabel.value = '拉取 360 OA 新申请委托'
  progressDone.value = 0
  progressTotal.value = 1
  progressDetail.value = '正在查询 360 待办列表与交底书附件...'
  try {
    const res = await list360OaDelegations('confirm_delegate')
    if (disposed || token !== fetchOaToken) return
    if (!res.ok) {
      errorMessage.value = res.error
      return
    }
    items.value = res.items
    progressDone.value = 1
    oaConnected.value = true
    oaStatusText.value = '360 OA 已登录'
    await syncWalReceipts()
    if (disposed || token !== fetchOaToken) return
    syncDefaultSelection()
    const warnSuffix = res.warnings.length > 0 ? `（${res.warnings.length} 条详情读取提示）` : ''
    statusMessage.value = `已从 360 OA 拉取 ${res.items.length} 条新申请委托${warnSuffix}。`
    await persistDeskSnapshot()
    if (isEasyConnected.value && res.items.length > 0 && !disposed && token === fetchOaToken) {
      void runPreflightCheck()
    }
  } catch (err) {
    if (disposed || token !== fetchOaToken) return
    errorMessage.value = err instanceof Error ? err.message : String(err)
  } finally {
    if (token === fetchOaToken) fetchingOa.value = false
  }
}

// EASY 6-way duplicate check
async function runPreflightCheck(): Promise<void> {
  if (runningPreflight.value || items.value.length === 0) return
  if (!isEasyConnected.value) {
    errorMessage.value = '请先在浏览器中登录并连接 EASY 系统。'
    return
  }
  errorMessage.value = ''
  const token = ++runToken
  activeController?.abort()
  const controller = new AbortController()
  activeController = controller

  runningPreflight.value = true
  progressLabel.value = 'EASY 6 路并发查重'
  progressDone.value = 0
  progressTotal.value = items.value.length
  progressDetail.value = '正在查重客户文号与同步提审状态...'

  try {
    await syncWalReceipts()
    const pool = new PermitPool(CONCURRENCY)
    await Promise.all(
      items.value.map(item =>
        pool.run(async () => {
          if (disposed || token !== runToken || controller.signal.aborted) return
          const existing = receipts.value[item.id]
          if (existing?.status === 'created' && existing.applyId) {
            item.checkStatus = 'exists'
            item.checkMessage = existing.caseVolume ? `已建案 · ${existing.caseVolume}` : '已建案'
            progressDone.value += 1
            return
          }
          if (!item.managerNo.trim()) {
            item.checkStatus = 'error'
            item.checkMessage = '缺少客户文号'
            progressDone.value += 1
            return
          }
          item.checkStatus = 'checking'
          item.checkMessage = '查重中...'
          try {
            const managerNoUpper = item.managerNo.trim().toUpperCase()
            const data = await runWithStatusBackoff(async () => {
              const r = await bridge.request({
                type: MessageType.SearchFiles,
                payload: {
                  query: {
                    resolvedFields: {
                      customer_name_vague: '360',
                      case_volume_customer: item.managerNo.trim(),
                    },
                    pageIndex: 1,
                    pageSize: 50,
                  },
                  timeoutMs: 60_000,
                  batch: true,
                },
              }, controller.signal)
              if (r.type === MessageType.Error) throw new Error(r.payload.message)
              if (r.type !== MessageType.SearchFilesResult || !r.payload.ok) {
                const msg = r.type === MessageType.SearchFilesResult && !r.payload.ok
                  ? r.payload.error.message
                  : '查重响应异常'
                throw new Error(msg)
              }
              return r.payload.data
            }, { maxRetries: 2, scheduleMs: [600, 1500], signal: controller.signal })
            const total = data.total
            const rows = data.items
            const exactCount = rows.length > 0
              ? rows.filter(f => (f.customerVolume || '').trim().toUpperCase() === managerNoUpper).length
              : total
            item.existingCount = exactCount
            if (exactCount > 0) {
              item.checkStatus = 'exists'
              const hitVolume = rows.find(f => (f.customerVolume || '').trim().toUpperCase() === managerNoUpper)?.caseVolume
              item.checkMessage = hitVolume ? `库中已存在 · ${hitVolume}` : `库中已存在 (${exactCount})`
              if (hitVolume && !receipts.value[item.id]) {
                receipts.value = {
                  ...receipts.value,
                  [item.id]: {
                    managerNo: item.managerNo,
                    status: 'already_submitted',
                    steps: [],
                    finishedAt: new Date().toISOString(),
                    caseVolume: hitVolume,
                    writeStarted: false,
                  },
                }
              } else if (hitVolume && receipts.value[item.id] && !receipts.value[item.id].caseVolume) {
                receipts.value = {
                  ...receipts.value,
                  [item.id]: { ...receipts.value[item.id], caseVolume: hitVolume },
                }
              }
            } else {
              item.checkStatus = 'available'
              item.checkMessage = '未建案，可新建'
            }
          } catch (err) {
            item.checkStatus = 'error'
            item.checkMessage = err instanceof Error ? err.message : String(err)
          } finally {
            progressDetail.value = `已查重：${item.managerNo}`
            progressDone.value += 1
          }
        }, controller.signal)
      )
    )
    if (!disposed && token === runToken) {
      await syncWalReceipts()
      syncDefaultSelection()
      statusMessage.value = `查重完成：可建案 ${availableItems.value.length} 件，待提审 ${pendingSubmitItems.value.length} 件，已存在 ${existsItems.value.length} 件。`
      await persistDeskSnapshot()
    }
  } finally {
    if (!disposed && token === runToken) {
      runningPreflight.value = false
      activeController = null
    }
  }
}

function toSubmitPayload(item: Qihu360OaDelegationItem): Qihu360ProposalSubmitPayload {
  const att = item.attachments.find(a => a.fileId === item.selectedAttachmentId)
  return {
    managerNo: item.managerNo,
    patentTitle: item.patentTitle,
    patentType: item.patentType,
    applyTypeId: '',
    countryCode: item.countryCode || 'CN',
    customerName: QIHU360_DEFAULT_CUSTOMER_NAME,
    contactName: item.transactorName,
    contactEmail: item.transactorEmail,
    contactPhone: item.transactorPhone,
    applicantNames: item.applicantNames,
    inventorNames: item.inventorNames,
    attorneyName: item.attorneyName,
    undertakerName: undertakerName.value.trim() || QIHU360_DEFAULT_UNDERTAKER_NAME,
    procName: QIHU360_DEFAULT_PROC_NAME,
    dueDate: item.dueDate,
    remark: item.remark,
    ...(att ? { disclosureFile: { fileId: att.fileId, fileName: att.fileName } } : {}),
  }
}

import { executeWorkflowAction } from '../../workflow/runtime/execution-runtime'
import { mapQihu360ProposalOutcome } from '../../workflow/qihu360-telemetry-mapper'

// Create proposals
async function executeBatchCreate(resumeItem?: Qihu360OaDelegationItem): Promise<void> {
  await executeWorkflowAction({
    workflowId: 'qihu360Workspace',
    completionMode: 'explicit',
    action: async handle => {
      const outcomes = await executeBatchCreateInner(resumeItem)
      let verifiedCount = 0
      let failedCount = 0
      let skippedCount = 0
      let unknownCount = 0
      for (const mapped of outcomes) {
        if (mapped.outcome === 'verified') verifiedCount += 1
        else if (mapped.outcome === 'failed') failedCount += 1
        else if (mapped.outcome === 'skipped') skippedCount += 1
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

async function executeBatchCreateInner(resumeItem?: Qihu360OaDelegationItem): Promise<ReturnType<typeof mapQihu360ProposalOutcome>[]> {
  const mappedOutcomes: ReturnType<typeof mapQihu360ProposalOutcome>[] = []
  if (isBusy.value) return mappedOutcomes
  errorMessage.value = ''
  if (!writeSwitchOpen.value) {
    errorMessage.value = '写开关已关闭，请先在系统设置开启「写开关」。'
    return mappedOutcomes
  }
  if (!isEasyConnected.value) {
    errorMessage.value = '请先连接已登录的 EASY 系统。'
    return mappedOutcomes
  }
  const targets = resumeItem ? [resumeItem] : selectedCreateTargets.value
  if (targets.length === 0) {
    errorMessage.value = '请先勾选可建案的 360 委托。'
    return mappedOutcomes
  }
  const attCount = targets.filter(i => Boolean(i.selectedAttachmentId)).length
  const confirmed = await confirmDialog({
    title: resumeItem
      ? `确认断点续传「${resumeItem.managerNo}」？`
      : `确认批量自动立案 ${targets.length} 件 360 提案？`,
    message: `目标客户：${QIHU360_DEFAULT_CUSTOMER_NAME}\n处理人：${undertakerName.value.trim() || QIHU360_DEFAULT_UNDERTAKER_NAME}\n处理事项：${QIHU360_DEFAULT_PROC_NAME}\n目标 EASY：${easyBadgeText.value}\n交底书附件：${attCount} 份\n受 WorkflowWal 保护，建案前再次查重。`,
    confirmLabel: resumeItem ? '开始续传' : '确认开始立案',
  })
  if (!confirmed) return mappedOutcomes

  runningCreate.value = true
  progressLabel.value = resumeItem ? '断点续传 360 立案' : '批量执行 360 自动立案'
  progressDone.value = 0
  progressTotal.value = targets.length
  let okCount = 0
  let failCount = 0
  try {
    for (const item of targets) {
      progressDetail.value = `正在处理：${item.managerNo}`
      const resumeApplyId = resumeItem ? receipts.value[item.id]?.applyId : undefined
      const res = await execute360Proposal(toSubmitPayload(item), resumeApplyId)
      mappedOutcomes.push(
        mapQihu360ProposalOutcome({
          itemId: item.id,
          ok: res.ok,
          receiptStatus: res.receipt?.status,
          errorCode: res.ok ? undefined : 'proposal_failed',
        }),
      )
      if (res.receipt) {
        receipts.value = { ...receipts.value, [item.id]: res.receipt }
        if (isFinalized(res.receipt.status)) {
          const nextSel = new Set(selectedIds.value)
          nextSel.delete(item.id)
          selectedIds.value = nextSel
        }
        if (res.receipt.status === 'created' || res.receipt.status === 'already_submitted') {
          item.checkStatus = 'exists'
          item.checkMessage = res.receipt.caseVolume ? `已建案 · ${res.receipt.caseVolume}` : '已建案'
        }
      }
      if (res.ok && res.receipt?.status === 'created') {
        okCount += 1
        if (submitFlowConfig.value.autoSubmitAfterCreate && res.receipt.applyId) {
          await submitSingleFlow(item, true)
        }
        if (submitFlowConfig.value.autoConfirmDelegateAfterCreate) {
          await confirmSingleDelegate(item, true)
        }
      } else if (res.ok) {
        okCount += 1
        if (submitFlowConfig.value.autoConfirmDelegateAfterCreate && res.receipt?.status === 'already_submitted') {
          await confirmSingleDelegate(item, true)
        }
      } else {
        failCount += 1
      }
      progressDone.value += 1
    }
    statusMessage.value = `批量立案完成：成功 ${okCount} 件，失败/待核验 ${failCount} 件。`
    await persistDeskSnapshot()
  } finally {
    runningCreate.value = false
  }
  return mappedOutcomes
}

async function submitSingleFlow(item: Qihu360OaDelegationItem, silent = false): Promise<boolean> {
  const r = receipts.value[item.id]
  if (!r?.applyId) return false
  if (!writeSwitchOpen.value) {
    if (!silent) errorMessage.value = '写开关已关闭，已拦截提审。'
    return false
  }
  const res = await submit360ProposalFlow(r.applyId, item.managerNo, {
    reviewerId: submitFlowConfig.value.reviewerId,
    reviewerName: submitFlowConfig.value.reviewerName,
    urgencyId: submitFlowConfig.value.urgencyId,
    remark: submitFlowConfig.value.remark,
  })
  if (res.ok && res.submitted) {
    receipts.value = {
      ...receipts.value,
      [item.id]: {
        ...r,
        flowSubmitted: true,
        flowSubmitLabel: res.nodeLabel || '已提审',
        steps: [...(r.steps || []), ...(res.steps || [])],
      },
    }
    if (!silent) statusMessage.value = `${item.managerNo} 提审成功：${res.nodeLabel || '已提审'}`
    scheduleDeskPersist()
    return true
  }
  if (!silent) errorMessage.value = res.error || `${item.managerNo} 提审未完成`
  return false
}

async function confirmSingleDelegate(item: Qihu360OaDelegationItem, silent = false): Promise<boolean> {
  if (!writeSwitchOpen.value) {
    if (!silent) errorMessage.value = '写开关已关闭，已拦截 360 确认委托。'
    return false
  }
  if (!isEasyConnected.value) {
    if (!silent) errorMessage.value = '请先连接已登录的 EASY 系统。'
    return false
  }
  if (!item.wfOInsId) {
    if (!silent) errorMessage.value = `${item.managerNo} 缺少 360 流程实例 ID，无法确认委托。`
    return false
  }
  const r = receipts.value[item.id]
  try {
    const res = await confirm360ProposalDelegate({
      dataId: item.id,
      wfOInsId: item.wfOInsId,
      managerNo: item.managerNo,
      applyId: r?.applyId,
      caseVolume: r?.caseVolume,
      attorneyName: item.attorneyName,
    })
    const baseReceipt: Qihu360ProposalReceipt = r ?? {
      managerNo: item.managerNo,
      status: 'already_submitted',
      steps: [],
      finishedAt: new Date().toISOString(),
      writeStarted: false,
    }
    if (res.ok && res.confirmed) {
      receipts.value = {
        ...receipts.value,
        [item.id]: {
          ...baseReceipt,
          caseVolume: res.caseVolume || baseReceipt.caseVolume,
          delegateConfirmed: true,
          delegateConfirmedLabel: res.nextNode || '已确认委托',
          delegateEasyHandler: res.easyHandler,
          delegateAttorneyName: res.attorneyName,
          delegateError: '',
        },
      }
      if (!silent) {
        statusMessage.value = `${item.managerNo} 已确认委托（我方文号：${res.caseVolume || baseReceipt.caseVolume || '-'}，处理人：${res.easyHandler || '-'} → ${res.nextNode || '代理人撰写初稿'}）`
      }
      scheduleDeskPersist()
      return true
    }
    receipts.value = {
      ...receipts.value,
      [item.id]: {
        ...baseReceipt,
        ...(res.caseVolume ? { caseVolume: res.caseVolume } : {}),
        ...(res.easyHandler ? { delegateEasyHandler: res.easyHandler } : {}),
        ...(res.attorneyName ? { delegateAttorneyName: res.attorneyName } : {}),
        delegateError: res.error || '确认委托失败',
      },
    }
    if (!silent) errorMessage.value = res.error || `${item.managerNo} 确认委托未完成`
    scheduleDeskPersist()
    return false
  } catch (err) {
    const msg = err instanceof Error ? err.message : `${item.managerNo} 确认委托异常`
    if (!silent) errorMessage.value = msg
    return false
  }
}

async function confirmAllPendingDelegates(): Promise<void> {
  if (isBusy.value || pendingConfirmItems.value.length === 0) return
  if (!writeSwitchOpen.value) {
    errorMessage.value = '写开关已关闭，请先开启写开关。'
    return
  }
  const targets = [...pendingConfirmItems.value]
  const confirmed = await confirmDialog({
    title: `确认一键执行 ${targets.length} 件 360 确认委托？`,
    message: '将逐件比对知易通处理人与 360 代理人是否一致，一致后将我方文号填入 360 代理机构文号并提交确认委托；不一致将自动拦截。',
    confirmLabel: '开始确认委托',
  })
  if (!confirmed) return
  runningConfirmAll.value = true
  progressLabel.value = '一键确认委托'
  progressDone.value = 0
  progressTotal.value = targets.length
  let ok = 0
  let fail = 0
  try {
    for (const item of targets) {
      progressDetail.value = `正在确认：${item.managerNo}`
      if (await confirmSingleDelegate(item, true)) ok += 1
      else fail += 1
      progressDone.value += 1
    }
    statusMessage.value = `一键确认委托完成：成功 ${ok} 件，拦截/失败 ${fail} 件。`
    await persistDeskSnapshot()
  } finally {
    runningConfirmAll.value = false
  }
}

async function submitAllPendingFlows(): Promise<void> {
  if (isBusy.value || pendingSubmitItems.value.length === 0) return
  if (!writeSwitchOpen.value) {
    errorMessage.value = '写开关已关闭，请先开启写开关。'
    return
  }
  const targets = [...pendingSubmitItems.value]
  const confirmed = await confirmDialog({
    title: `确认一键提审 ${targets.length} 件已建案提案？`,
    message: `审核人：${submitFlowConfig.value.reviewerName || '未选择（仅免审节点可通过）'}\n备注：${submitFlowConfig.value.remark || '同意'}`,
    confirmLabel: '确认一键提审',
  })
  if (!confirmed) return
  runningSubmitAll.value = true
  progressLabel.value = '一键批量提审'
  progressDone.value = 0
  progressTotal.value = targets.length
  let ok = 0
  let fail = 0
  try {
    for (const item of targets) {
      progressDetail.value = `正在提审：${item.managerNo}`
      if (await submitSingleFlow(item, true)) ok += 1
      else fail += 1
      progressDone.value += 1
    }
    statusMessage.value = `一键提审完成：成功 ${ok} 件，失败/待核验 ${fail} 件。`
    await persistDeskSnapshot()
  } finally {
    runningSubmitAll.value = false
  }
}

async function verifySingleItem(item: Qihu360OaDelegationItem): Promise<void> {
  const existing = receipts.value[item.id]
  errorMessage.value = ''
  const selectedAtt = item.attachments.find(a => a.fileId === item.selectedAttachmentId)
  const res = await verify360Proposal({
    managerNo: item.managerNo,
    applyId: existing?.applyId,
    expectUpload: Boolean(item.selectedAttachmentId),
    ...(selectedAtt?.fileName ? { disclosureFileName: selectedAtt.fileName } : {}),
    payload: { patentTitle: item.patentTitle },
  })
  if (res.receipt) {
    const sameApply = existing?.applyId && existing.applyId === res.receipt.applyId
    const keepDelegate = res.receipt.originState !== 'removed' && Boolean(existing)
    receipts.value = {
      ...receipts.value,
      [item.id]: {
        ...res.receipt,
        flowSubmitted: res.receipt.flowSubmitted ?? (sameApply ? existing.flowSubmitted : undefined),
        flowSubmitLabel: res.receipt.flowSubmitLabel || (sameApply ? existing.flowSubmitLabel : undefined),
        ...(keepDelegate ? {
          delegateConfirmed: res.receipt.delegateConfirmed ?? existing?.delegateConfirmed,
          delegateConfirmedLabel: res.receipt.delegateConfirmedLabel || existing?.delegateConfirmedLabel,
          delegateEasyHandler: res.receipt.delegateEasyHandler || existing?.delegateEasyHandler,
          delegateAttorneyName: res.receipt.delegateAttorneyName || existing?.delegateAttorneyName,
          delegateError: existing?.delegateError,
        } : {}),
      },
    }
    if (res.receipt.originState === 'removed') {
      item.checkStatus = 'available'
      item.checkMessage = '原站已删除，可重建'
      statusMessage.value = `${item.managerNo}：原站提案已删除，已解除 WAL 锁允许重新立案。`
    } else if (res.ok) {
      await syncWalReceipts()
      statusMessage.value = `${item.managerNo}：原站核验存在。`
    }
    await persistDeskSnapshot()
  } else if (!res.ok) {
    errorMessage.value = res.error || '核验失败。'
  }
}

async function openEasy(item: Qihu360OaDelegationItem): Promise<void> {
  const applyId = receipts.value[item.id]?.applyId
  if (!applyId) return
  const res = await open360EasyProposal(applyId, item.managerNo)
  if (!res.ok) errorMessage.value = res.error || '打开 EASY 提案页失败。'
}

function toggleSelectAll(): void {
  const next = new Set(selectedIds.value)
  const selectable = filteredItems.value.filter(canSelectForCreate)
  if (allFilteredSelected.value) {
    for (const i of selectable) next.delete(i.id)
  } else {
    for (const i of selectable) next.add(i.id)
  }
  selectedIds.value = next
}

function toggleRow(id: string): void {
  const next = new Set(selectedIds.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  selectedIds.value = next
}

function exportExcel(): void {
  const sheets = build360ProposalExportSheets(items.value, receipts.value)
  downloadXlsxSheets(sheets, `360立案清单_${new Date().toISOString().slice(0, 10).replace(/-/g, '')}.xlsx`)
}

function receiptBadgeText(r?: Qihu360ProposalReceipt, item?: Qihu360OaDelegationItem): string {
  if (!r) {
    if (item?.checkStatus === 'exists') return '无需重复立案'
    return '待立案'
  }
  if (r.delegateConfirmed) {
    return `已确认委托${r.caseVolume ? ` · ${r.caseVolume}` : ''}`
  }
  if (r.delegateError) {
    return `确认委托异常${r.caseVolume ? ` · ${r.caseVolume}` : ''}`
  }
  if (r.status === 'created') {
    if (r.flowSubmitted) return `${r.flowSubmitLabel || '已提审'}${r.caseVolume ? ` · ${r.caseVolume}` : ''}`
    return `已建案未提审${r.caseVolume ? ` · ${r.caseVolume}` : ''}`
  }
  if (r.status === 'already_submitted') return `库中已存在${r.caseVolume ? ` · ${r.caseVolume}` : ''}`
  if (r.status === 'pending_verification') return '待核验'
  if (r.originState === 'removed') return '已删可重建'
  return '失败'
}

function receiptBadgeClass(r?: Qihu360ProposalReceipt): string {
  if (!r) return 'pill-muted'
  if (r.delegateConfirmed) return 'pill-green'
  if (r.delegateError) return 'pill-amber'
  if (r.status === 'created') return r.flowSubmitted ? 'pill-green' : 'pill-blue'
  if (r.status === 'already_submitted') return 'pill-muted'
  if (r.status === 'pending_verification') return 'pill-amber'
  return 'pill-rose'
}

const onWindowFocus = () => scheduleOaRefresh(true)
const onVisibilityChange = () => {
  syncOaAutoPoll()
  if (document.visibilityState === 'visible') scheduleOaRefresh(true)
}
const onTabUpdated = (_tabId: number, changeInfo: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => {
  if ((changeInfo.url || changeInfo.status === 'complete' || changeInfo.title) && tab.url?.includes('11.139.66.114')) {
    scheduleOaRefresh(true)
  }
}
const onTabCreated = (tab: chrome.tabs.Tab) => {
  if (tab.url?.includes('11.139.66.114')) scheduleOaRefresh(true)
}
const onTabRemoved = () => {
  if (!oaConnected.value) scheduleOaRefresh(true)
}

watch(currentAccount, (next, prev) => {
  const changedScope = !prev || next?.easyOrigin !== prev.easyOrigin || next?.operatorId !== prev.operatorId
  if (changedScope) {
    undertakersLoaded.value = false
    undertakerOptions.value = []
  }
  if (next) {
    applyDefaultSubmitReviewer()
    void loadSubmitReviewers()
    void loadUndertakers()
    if (items.value.length === 0) void restoreDeskSnapshot()
    else void syncWalReceipts()
  }
})

watch(() => props.isActive, active => {
  syncOaAutoPoll()
  if (active) scheduleOaRefresh(true)
})

watch(oaConnected, () => syncOaAutoPoll())

const onBeforeUnload = () => {
  if (fetchingOa.value) {
    void cancel360OaDelegations().catch(() => undefined)
  }
}

onMounted(() => {
  try {
    const raw = localStorage.getItem(SUBMIT_FLOW_STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, unknown>
      if (typeof parsed.autoSubmitAfterCreate === 'boolean') submitFlowConfig.value.autoSubmitAfterCreate = parsed.autoSubmitAfterCreate
      if (typeof parsed.autoConfirmDelegateAfterCreate === 'boolean') submitFlowConfig.value.autoConfirmDelegateAfterCreate = parsed.autoConfirmDelegateAfterCreate
      if (typeof parsed.reviewerId === 'string' && parsed.reviewerId) {
        hasSavedSubmitReviewer = true
        submitFlowConfig.value.reviewerId = parsed.reviewerId
      }
      if (typeof parsed.reviewerName === 'string') submitFlowConfig.value.reviewerName = parsed.reviewerName
      if (typeof parsed.urgencyId === 'string' && parsed.urgencyId) submitFlowConfig.value.urgencyId = parsed.urgencyId
      if (typeof parsed.remark === 'string') submitFlowConfig.value.remark = parsed.remark
      if (typeof parsed.undertakerName === 'string' && parsed.undertakerName.trim()) {
        undertakerName.value = parsed.undertakerName.trim()
      }
    }
  } catch {
    // ignore
  }
  applyDefaultSubmitReviewer()
  void loadSubmitReviewers()
  void loadUndertakers()
  void restoreDeskSnapshot()
  void cancel360OaDelegations()
    .catch(() => undefined)
    .finally(() => {
      if (!disposed) void refreshOaSession()
    })
  syncOaAutoPoll()
  window.addEventListener('beforeunload', onBeforeUnload)
  window.addEventListener('focus', onWindowFocus)
  document.addEventListener('visibilitychange', onVisibilityChange)
  try {
    chrome.tabs?.onUpdated?.addListener(onTabUpdated)
    chrome.tabs?.onCreated?.addListener(onTabCreated)
    chrome.tabs?.onRemoved?.addListener(onTabRemoved)
  } catch {
    // ignore
  }
})

onBeforeUnmount(() => {
  window.removeEventListener('beforeunload', onBeforeUnload)
  window.removeEventListener('focus', onWindowFocus)
  document.removeEventListener('visibilitychange', onVisibilityChange)
  if (fetchingOa.value) {
    void cancel360OaDelegations().catch(() => undefined)
  }
  oaSessionController?.abort()
  oaSessionController = null
  try {
    chrome.tabs?.onUpdated?.removeListener(onTabUpdated)
    chrome.tabs?.onCreated?.removeListener(onTabCreated)
    chrome.tabs?.onRemoved?.removeListener(onTabRemoved)
  } catch {
    // ignore
  }
  if (oaRefreshTimer) {
    clearTimeout(oaRefreshTimer)
    oaRefreshTimer = null
  }
  if (oaPollTimer) {
    clearInterval(oaPollTimer)
    oaPollTimer = null
  }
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
</script>

<template>
  <div class="q360p-page">
    <div class="q360p-card">
      <div class="q360p-head">
        <div>
          <h3>1. 360 OA 委托拉取与系统连接</h3>
          <p class="q360p-sub">自动从 360 客户 OA 读取新申请委托与交底书附件，经 EASY 6 路查重与双层 WAL 保护后批量立案并闭环提审。</p>
        </div>
        <div class="q360p-badges">
          <div class="q360p-badge" :class="{ ready: isEasyConnected }">
            <span class="q360p-dot" />
            <span>{{ easyBadgeText }}</span>
          </div>
          <div class="q360p-badge" :class="{ ready: oaConnected }">
            <span class="q360p-dot" />
            <span>{{ oaChecking ? '360 OA 检测中...' : oaStatusText }}</span>
          </div>
          <div class="q360p-badge" :class="{ ready: writeSwitchOpen }">
            <span class="q360p-dot" />
            <span>{{ writeSwitchOpen ? '写开关：已开启' : '写开关：只读拦截' }}</span>
          </div>
        </div>
      </div>

      <div class="q360p-controls">
        <button type="button" class="solid q360p-btn" :disabled="isBusy" @click="fetchOaDelegations">
          {{ fetchingOa ? '拉取中...' : '拉取 360 新申请委托' }}
        </button>
        <button v-if="fetchingOa" type="button" class="ghost q360p-btn" @click="stopFetchOaDelegations">
          停止拉取
        </button>
        <button type="button" class="ghost q360p-btn" :disabled="oaChecking" @click="() => refreshOaSession(false)">
          刷新 360 登录态
        </button>
        <button type="button" class="ghost q360p-btn" @click="open360Oa">
          打开 360 OA
        </button>
        <button type="button" class="ghost q360p-btn" :disabled="isBusy || items.length === 0" @click="runPreflightCheck">
          {{ runningPreflight ? '查重中...' : '6 路并发查重' }}
        </button>
        <button type="button" class="ghost q360p-btn" :disabled="items.length === 0" @click="exportExcel">
          导出清单 (.xlsx)
        </button>
      </div>

      <WorkflowSubmitBar
        v-model:auto-submit="submitFlowConfig.autoSubmitAfterCreate"
        auto-submit-label="建案后自动提审"
        v-model:reviewer-id="selectedSubmitReviewerId"
        reviewer-label="提审审核人"
        :reviewer-options="reviewerSelectOptions"
        reviewer-placeholder="选择审核人"
        v-model:urgency-id="submitFlowConfig.urgencyId"
        :urgency-options="EASY_FLOW_URGENCY_OPTIONS"
        v-model:remark="submitFlowConfig.remark"
        remark-placeholder="提审备注（选填，留空默认「同意」）"
        style="margin-top: 10px"
        @open-reviewers="loadSubmitReviewers"
      >
        <template #extra-checks>
          <label class="q360p-check">
            <input v-model="submitFlowConfig.autoConfirmDelegateAfterCreate" type="checkbox">
            <span>建案后自动确认委托</span>
          </label>
        </template>
      </WorkflowSubmitBar>

      <div class="q360p-bottom-actions">
        <div class="q360p-tags">
          <span>客户：{{ QIHU360_DEFAULT_CUSTOMER_NAME }}</span>
          <div class="q360p-tag-select">
            <span class="q360p-tag-label">处理人：</span>
            <ThemeSelect
              v-model="undertakerName"
              :options="undertakerSelectOptions"
              :disabled="isBusy"
              placeholder="选择处理人"
              aria-label="处理人"
              @open="loadUndertakers"
            />
          </div>
          <span>处理事项：{{ QIHU360_DEFAULT_PROC_NAME }}</span>
          <span>费用规则：AX</span>
          <span>请求费减：按申请人自动带出</span>
          <span>保护：WorkflowWal 双层幂等</span>
        </div>
        <div class="q360p-action-right">
          <button
            type="button"
            class="ghost q360p-btn"
            :disabled="isBusy || pendingConfirmItems.length === 0"
            @click="confirmAllPendingDelegates"
          >
            {{ runningConfirmAll ? '确认中...' : `一键确认委托 (${pendingConfirmItems.length})` }}
          </button>
          <button
            type="button"
            class="ghost q360p-btn"
            :disabled="isBusy || pendingSubmitItems.length === 0"
            @click="submitAllPendingFlows"
          >
            {{ runningSubmitAll ? '提审中...' : `一键提审所有 (${pendingSubmitItems.length})` }}
          </button>
          <button
            type="button"
            class="solid q360p-btn"
            :disabled="isBusy || selectedCreateTargets.length === 0"
            @click="() => executeBatchCreate()"
          >
            {{ runningCreate ? '立案中...' : `开始批量自动立案 (${selectedCreateTargets.length})` }}
          </button>
        </div>
      </div>

      <p v-if="statusMessage" class="q360p-msg info">{{ statusMessage }}</p>
      <p v-if="errorMessage" class="q360p-msg err">{{ errorMessage }}</p>
    </div>

    <div class="q360p-card">
      <div class="q360p-toolbar">
        <div class="q360p-tabs">
          <button type="button" :class="{ active: activeTab === 'all' }" @click="activeTab = 'all'">全部 ({{ items.length }})</button>
          <button type="button" :class="{ active: activeTab === 'available' }" @click="activeTab = 'available'">可建案 ({{ availableItems.length }})</button>
          <button type="button" :class="{ active: activeTab === 'pending_submit' }" @click="activeTab = 'pending_submit'">待提审 ({{ pendingSubmitItems.length }})</button>
          <button type="button" :class="{ active: activeTab === 'exists' }" @click="activeTab = 'exists'">已存在 ({{ existsItems.length }})</button>
          <button type="button" :class="{ active: activeTab === 'issues' }" @click="activeTab = 'issues'">提醒/异常 ({{ issueItems.length }})</button>
        </div>
        <input v-model="filterKeyword" type="text" class="q360p-search" placeholder="过滤文号 / 专利名称 / 代理人">
      </div>

      <div class="q360p-table-wrap">
        <table class="q360p-table">
          <thead>
            <tr>
              <th style="width: 36px">
                <input type="checkbox" :checked="allFilteredSelected" :disabled="isBusy || filteredItems.length === 0" @change="toggleSelectAll">
              </th>
              <th>客户文号</th>
              <th>专利名称</th>
              <th>类型/国家</th>
              <th>经办人 / 申请人</th>
              <th>发明人</th>
              <th>指定代理人</th>
              <th style="width: 132px">计算绝限</th>
              <th>交底书附件</th>
              <th>查重状态</th>
              <th>建案回执与操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="filteredItems.length === 0">
              <td colspan="11" class="q360p-empty">{{ fetchingOa ? '正在从 360 OA 读取委托...' : '暂无数据，请点击「拉取 360 新申请委托」。' }}</td>
            </tr>
            <tr v-for="item in filteredItems" :key="item.id">
              <td>
                <input
                  type="checkbox"
                  :checked="selectedIds.has(item.id)"
                  :disabled="isBusy || !canSelectForCreate(item)"
                  @change="toggleRow(item.id)"
                >
              </td>
              <td class="mono">{{ item.managerNo || '-' }}</td>
              <td class="q360p-title" :title="item.patentTitle">{{ item.patentTitle || '-' }}</td>
              <td>{{ item.patentType }} / {{ item.countryCode }}</td>
              <td>
                <div>{{ item.transactorName || '-' }}</div>
                <div class="q360p-muted">{{ item.applicantNames.join('；') }}</div>
              </td>
              <td>{{ item.inventorNames.join('、') || '-' }}</td>
              <td>{{ item.attorneyName || '-' }}</td>
              <td>
                <WDatePicker v-model="item.dueDate" :disabled="isBusy || isFinalized(receipts[item.id]?.status)" @update:model-value="scheduleDeskPersist" />
              </td>
              <td>
                <span v-if="item.attachments.length === 0" class="q360p-muted">无附件</span>
                <span v-else :title="item.attachments.find(a => a.fileId === item.selectedAttachmentId)?.fileName || item.attachments[0].fileName">
                  {{ (item.attachments.find(a => a.fileId === item.selectedAttachmentId) || item.attachments[0]).fileName }}
                </span>
              </td>
              <td>
                <span
                  class="q360p-pill"
                  :class="item.checkStatus === 'exists' ? 'pill-rose' : item.checkStatus === 'available' ? 'pill-green' : item.checkStatus === 'error' ? 'pill-amber' : 'pill-muted'"
                >
                  {{ item.checkMessage || '待查重' }}
                </span>
              </td>
              <td>
                <div class="q360p-ops">
                  <span class="q360p-pill" :class="receiptBadgeClass(receipts[item.id])">
                    {{ receiptBadgeText(receipts[item.id], item) }}
                  </span>
                  <button
                    v-if="receipts[item.id]"
                    type="button"
                    class="q360p-mini-btn"
                    @click="detailItem = item; detailReceipt = receipts[item.id]"
                  >
                    详情
                  </button>
                  <button
                    v-if="receipts[item.id]?.applyId"
                    type="button"
                    class="q360p-mini-btn"
                    @click="openEasy(item)"
                  >
                    打开 EASY
                  </button>
                  <button
                    v-if="receipts[item.id]?.status === 'created' || receipts[item.id]?.status === 'pending_verification'"
                    type="button"
                    class="q360p-mini-btn"
                    :disabled="isBusy"
                    @click="verifySingleItem(item)"
                  >
                    核验
                  </button>
                  <button
                    v-if="receipts[item.id]?.canResume && receipts[item.id]?.status === 'pending_verification'"
                    type="button"
                    class="q360p-mini-btn accent"
                    :disabled="isBusy"
                    @click="executeBatchCreate(item)"
                  >
                    续传
                  </button>
                  <button
                    v-if="isPendingSubmit(item)"
                    type="button"
                    class="q360p-mini-btn accent"
                    :disabled="isBusy"
                    @click="submitSingleFlow(item)"
                  >
                    提审
                  </button>
                  <button
                    v-if="canConfirmDelegate(item)"
                    type="button"
                    class="q360p-mini-btn accent"
                    :disabled="isBusy"
                    @click="confirmSingleDelegate(item)"
                  >
                    确认委托
                  </button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <div v-if="detailReceipt && detailItem" class="q360p-modal-backdrop" @click.self="detailReceipt = null">
      <div class="q360p-modal">
        <div class="q360p-modal-head">
          <div>
            <h4>360 立案回执详情 · {{ detailItem.managerNo }}</h4>
            <p class="q360p-sub">{{ detailItem.patentTitle }}</p>
          </div>
          <span class="q360p-pill" :class="receiptBadgeClass(detailReceipt)">{{ receiptBadgeText(detailReceipt, detailItem) }}</span>
        </div>
        <div class="q360p-modal-meta">
          <div><span>apply_id</span><strong class="mono">{{ detailReceipt.applyId || '-' }}</strong></div>
          <div><span>我方文号</span><strong class="mono">{{ detailReceipt.caseVolume || '-' }}</strong></div>
          <div><span>原站状态</span><strong>{{ detailReceipt.originState || '-' }}</strong></div>
          <div><span>更新时间</span><strong class="mono">{{ detailReceipt.finishedAt }}</strong></div>
          <div><span>确认委托</span><strong>{{ detailReceipt.delegateConfirmed ? (detailReceipt.delegateConfirmedLabel || '已确认') : (detailReceipt.delegateError ? '异常' : '未确认') }}</strong></div>
          <div><span>知易通处理人</span><strong>{{ detailReceipt.delegateEasyHandler || '-' }}</strong></div>
          <div><span>360 代理人</span><strong>{{ detailReceipt.delegateAttorneyName || detailItem.attorneyName || '-' }}</strong></div>
        </div>
        <p v-if="detailReceipt.delegateError" class="q360p-msg err">确认委托：{{ detailReceipt.delegateError }}</p>
        <p v-if="detailReceipt.error" class="q360p-msg err">{{ detailReceipt.error }}</p>
        <ul v-if="detailReceipt.steps.length" class="q360p-steps">
          <li v-for="(s, idx) in detailReceipt.steps" :key="`${idx}-${s.name}`">
            <span class="q360p-pill" :class="s.ok ? 'pill-green' : 'pill-rose'">{{ s.ok ? '成功' : '失败' }}</span>
            <strong>{{ s.name }}</strong>
            <span v-if="s.detail" class="q360p-muted">{{ s.detail }}</span>
          </li>
        </ul>
        <div class="q360p-modal-foot">
          <button v-if="detailReceipt.applyId" type="button" class="ghost q360p-btn sm" @click="openEasy(detailItem)">打开 EASY</button>
          <button type="button" class="ghost q360p-btn sm" :disabled="isBusy" @click="verifySingleItem(detailItem)">核验回执</button>
          <button type="button" class="solid q360p-btn sm" @click="detailReceipt = null">关闭</button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.q360p-page {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.q360p-card {
  background: var(--surface-card, #fff);
  border: 1px solid var(--border-soft, rgba(226, 204, 214, 0.72));
  border-radius: 16px;
  padding: 16px 18px;
  box-shadow: 0 4px 16px rgba(92, 62, 82, 0.04);
}

.q360p-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 12px;
}

.q360p-head h3 {
  margin: 0 0 4px;
  font-size: 15px;
  color: var(--ink, #4a3140);
}

.q360p-sub {
  margin: 0;
  font-size: 12px;
  color: var(--muted, #7d6272);
}

.q360p-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.q360p-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 11px;
  border-radius: 999px;
  font-size: 12px;
  background: #fdf2f4;
  color: #9e3953;
  border: 1px solid rgba(224, 120, 148, 0.3);
  white-space: nowrap;
}

.q360p-badge.ready {
  background: #eefaf2;
  color: #1f7a44;
  border-color: rgba(44, 165, 93, 0.3);
}

.q360p-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: currentColor;
}

.q360p-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.q360p-check {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
}

.q360p-bottom-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  margin-top: 10px;
}

.q360p-tags {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  font-size: 11.5px;
  color: var(--muted, #7d6272);
}

.q360p-tags > span {
  display: inline-flex;
  align-items: center;
  min-height: 28px;
  padding: 0 10px;
  line-height: 1.2;
  border-radius: 999px;
  background: #fdf4f8;
  border: 1px solid #f2dce6;
}

.q360p-tag-select {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 28px;
  padding: 2px 4px 2px 9px;
  border-radius: 999px;
  background: #fdf4f8;
  border: 1px solid #f2dce6;
}

.q360p-tag-label {
  padding: 0;
  border: none;
  background: transparent;
  line-height: 1.2;
  white-space: nowrap;
}

.q360p-tag-select :deep(.theme-select) {
  min-width: 112px;
}

.q360p-tag-select :deep(.theme-select-trigger) {
  height: 24px;
  min-height: 24px;
  padding: 0 8px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 600;
  background: #fff;
  border-color: #f0d7e2;
  color: var(--ink, #4a3140);
}

.q360p-action-right {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.q360p-btn {
  height: 34px;
  padding: 0 14px;
  border-radius: 10px;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  border: 1px solid transparent;
}

.q360p-btn.sm {
  height: 30px;
  padding: 0 12px;
  font-size: 12px;
}

.q360p-btn.solid {
  background: var(--accent, #e45b86);
  color: #fff;
}

.q360p-btn.ghost {
  background: #fff;
  color: var(--ink, #4a3140);
  border-color: var(--border, #e7cfd9);
}

.q360p-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.q360p-msg {
  margin: 10px 0 0;
  padding: 8px 12px;
  border-radius: 10px;
  font-size: 12.5px;
}

.q360p-msg.info {
  background: #f5f9ff;
  color: #24579b;
  border: 1px solid #d7e6fb;
}

.q360p-msg.err {
  background: #fff2f4;
  color: #b42341;
  border: 1px solid #f8cdd5;
}

.q360p-toolbar {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  margin-bottom: 10px;
}

.q360p-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.q360p-tabs button {
  padding: 5px 12px;
  border-radius: 999px;
  border: 1px solid #f0d7e2;
  background: #fff;
  color: #6b4e5e;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}

.q360p-tabs button.active {
  background: #e45b86;
  color: #fff;
  border-color: #e45b86;
}

.q360p-search {
  width: 240px;
  height: 32px;
  padding: 0 10px;
  border-radius: 8px;
  border: 1px solid #e7cfd9;
  font-size: 12.5px;
}

.q360p-table-wrap {
  overflow-x: auto;
}

.q360p-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
}

.q360p-table th,
.q360p-table td {
  padding: 8px 10px;
  border-bottom: 1px solid #f4e6ec;
  text-align: left;
  vertical-align: middle;
}

.q360p-table th {
  font-size: 12px;
  color: var(--muted, #7d6272);
  background: #fff9fc;
  white-space: nowrap;
}

.q360p-title {
  max-width: 260px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.q360p-muted {
  font-size: 11.5px;
  color: var(--muted, #8a6e7d);
}

.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
}

.q360p-empty {
  text-align: center !important;
  color: var(--muted, #8a6e7d);
  padding: 28px 12px !important;
}

.q360p-pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 600;
  white-space: nowrap;
}

.pill-green { background: #eefaf2; color: #1f7a44; }
.pill-blue { background: #eff6ff; color: #1d4ed8; }
.pill-amber { background: #fff8e6; color: #9a6700; }
.pill-rose { background: #fff1f3; color: #be123c; }
.pill-muted { background: #f3eff1; color: #6e5964; }

.q360p-ops {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
}

.q360p-mini-btn {
  padding: 2px 8px;
  border-radius: 6px;
  border: 1px solid #e7cfd9;
  background: #fff;
  color: #5b3f4f;
  font-size: 11.5px;
  cursor: pointer;
  white-space: nowrap;
}

.q360p-mini-btn.accent {
  background: #e45b86;
  color: #fff;
  border-color: #e45b86;
}

.q360p-mini-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.q360p-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 90;
  background: rgba(54, 34, 46, 0.42);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
}

.q360p-modal {
  width: min(640px, 100%);
  max-height: 85vh;
  overflow-y: auto;
  background: #fff;
  border-radius: 16px;
  padding: 18px 20px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.q360p-modal-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
}

.q360p-modal-head h4 {
  margin: 0 0 4px;
  font-size: 15px;
}

.q360p-modal-meta {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
  padding: 10px 12px;
  border-radius: 10px;
  background: #fff9fc;
  border: 1px solid #f2dce6;
  font-size: 12px;
}

.q360p-modal-meta div {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.q360p-modal-meta span {
  color: var(--muted, #7d6272);
}

.q360p-steps {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.q360p-steps li {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 6px 10px;
  border-radius: 8px;
  background: #fffafd;
  border: 1px solid #f2dce6;
  font-size: 12px;
}

.q360p-modal-foot {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
</style>

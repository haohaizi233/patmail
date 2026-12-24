<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import ThemeSelect from '../../shell/components/ThemeSelect.vue'
import WDatePicker from '../../shell/components/WDatePicker.vue'
import { useFitColumns, type FitColumnDefinition } from '../../shell/use-fit-columns'
import ColumnExportModal from '../components/ColumnExportModal.vue'
import WorkflowSubmitBar from '../components/WorkflowSubmitBar.vue'
import {
  DEFAULT_EASY_FLOW_URGENCY_ID,
  EASY_FLOW_URGENCY_OPTIONS,
  formatEasyFlowUrgencyLabel,
} from '../../workflow/submit-flow'
import { loadSavedExportColumns } from '../export-columns-store'
import type { BasicDataSnapshot, FileTypeTreeSnapshot } from '../../api/dictionaries/types'
import { downloadXlsxRows, downloadXlsxSheets } from '../../customer/xlsx-table'
import { scopeFromConnection } from '../../shared/connection'
import { MessageType, type MessageBridge } from '../../shared/message'
import { PermitPool } from '../../utils/permit-pool'
import {
  type GeelyEasyCaseSnapshot,
  type GeelyExmailCandidate,
  type GeelyExmailFetchItem,
  type GeelyExmailTabInfo,
  type GeelyFilingSyncReceipt,
  type GeelyGrantCaseSnapshot,
  type GeelyInspectFilingCaseReply,
  type GeelyInspectGrantCaseReply,
  type GeelyMultipleInventorNotice,
  type GeelyProposalExecutionReceipt,
  type GeelyProposalSubmitPayload,
  type GeelyUploadFilePayload,
  type GeelyActiveProposalHit,
  type GeelyWalHistoryItem,
} from '../../shared/geely-proposal-channel'
import {
  executeGeelyFilingSync,
  executeGeelyProposal,
  fetchGeelyExmailMails,
  inspectGeelyFilingCase,
  inspectGeelyGrantCase,
  listGeelyExmailDomesticBatch,
  listGeelyExmailTabs,
  listGeelyWalHistory,
  openGeelyEasyCase,
  openGeelyEasyProposal,
  probeGeelyActiveProposals,
  readGeelyExmailBodies,
  resumeGeelyProposal,
  submitGeelyProposalFlow,
  syncGeelyFilingWalStates,
  syncGeelyWalStates,
  verifyGeelyProposal,
} from '../services/geely-automation-client'
import { useTopProgress, type TopProgress } from '../composables/useTopProgress'
import { useWorkspace } from '../composables/useWorkspace'
import { useWriteSwitch } from '../../settings/use-write-switch'
import { confirmDialog } from '../dialog'
import { createWorkflowBridge } from '../services/full-page-bridge'
import { createRecoveryClient } from '../../recovery/client'
import {
  GEELY_CUSTOM_PRESET_ID,
  GEELY_FILING_EXPORT_COLUMNS,
  GEELY_GENERIC_MAIL_EXPORT_COLUMNS,
  GEELY_GRANT_EXPORT_COLUMNS,
  GEELY_MAIL_BUSINESS_PRESETS,
  buildGeelyFilingExportRows,
  buildGeelyFilingSyncPayload,
  buildGeelyGenericMailExportRows,
  buildGeelyGrantExportRows,
  computeGeelyFilingDiff,
  filterExportRowsByColumns,
  geelyBusinessDeskScope,
  parseGeelyBusinessDeskSnapshot,
  parseGeelyExamineDelay,
  parseGeelyFilingMail,
  parseGeelyGenericMail,
  parseGeelyGrantMail,
  pickGeelyRegistrationProc,
  resolveGeelyBusinessPreset,
  sortAndDedupeGeelyCandidates,
  type GeelyBusinessDeskSnapshot,
  type GeelyFilingDiff,
  type GeelyFilingMailParsed,
  type GeelyGenericMailRow,
  type GeelyGrantMailParsed,
} from '../../workflow/geely-business'
import {
  GEELY_PROPOSAL_EXPORT_COLUMNS,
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
import {
  abortableSleep,
  classifyStatusError,
  createStatusCircuitBreaker,
  reconcileItemStatus,
  runWithStatusBackoff,
} from '../../workflow/geely-status-resilience'
import { buildInventorAlertDialogPayload } from '../../workflow/geely-inventor-matching'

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
const businessCaseNumbersInput = ref('')
const selectedBusinessPresetId = ref('proposal-create')
const customMailKeyword = ref('')
const activeBusinessPreset = computed(() => resolveGeelyBusinessPreset(selectedBusinessPresetId.value))
const activeBusinessMode = computed(() => activeBusinessPreset.value.mode)
const mailKeyword = computed(() => activeBusinessPreset.value.id === GEELY_CUSTOM_PRESET_ID
  ? customMailKeyword.value.trim()
  : activeBusinessPreset.value.keyword)
const activeCaseNumbersInput = computed({
  get: () => activeBusinessMode.value === 'proposal-create' ? caseNumbersInput.value : businessCaseNumbersInput.value,
  set: (value: string) => {
    if (activeBusinessMode.value === 'proposal-create') caseNumbersInput.value = value
    else businessCaseNumbersInput.value = value
  },
})
const businessPresetOptions = GEELY_MAIL_BUSINESS_PRESETS.map(p => ({
  value: p.id,
  label: p.label,
}))

interface FilingUiRow {
  uid?: string
  sentAt?: number
  orderIndex?: number
  mailId?: string
  mail: GeelyFilingMailParsed
  easy: GeelyEasyCaseSnapshot | null
  diff: GeelyFilingDiff | null
  receipt: GeelyFilingSyncReceipt | null
  error: string
  selected: boolean
}

function canSyncFilingRow(row: FilingUiRow): boolean {
  return Boolean(row.easy && row.diff && !row.diff.inventorIdentityConflict &&
    (row.diff.hasActionableChanges || row.receipt?.status === 'pending_verification'))
}

function needsFilingReinspection(row: FilingUiRow): boolean {
  return Boolean(row.error || !row.easy ||
    (row.diff?.inventorIdentityConflict && row.easy.inventors.some(inv => inv.nameEn === undefined)))
}
interface GrantUiRow {
  uid?: string
  sentAt?: number
  orderIndex?: number
  mail: GeelyGrantMailParsed
  easy: GeelyGrantCaseSnapshot | null
  error: string
}
const TABLE_PAGE_SIZE = 50
const filingRows = ref<FilingUiRow[]>([])
const grantRows = ref<GrantUiRow[]>([])
const genericMailRows = ref<GeelyGenericMailRow[]>([])
const filingPage = ref(1)
const grantPage = ref(1)
const genericPage = ref(1)
const grantSelectedIndices = ref<Set<number>>(new Set())
const genericSelectedIndices = ref<Set<number>>(new Set())

const totalFilingPages = computed(() => Math.max(1, Math.ceil(filingRows.value.length / TABLE_PAGE_SIZE)))
const pagedFilingRows = computed(() => {
  const safePage = Math.min(Math.max(1, filingPage.value), totalFilingPages.value)
  const start = (safePage - 1) * TABLE_PAGE_SIZE
  return filingRows.value.slice(start, start + TABLE_PAGE_SIZE)
})

const totalGrantPages = computed(() => Math.max(1, Math.ceil(grantRows.value.length / TABLE_PAGE_SIZE)))
const pagedGrantRows = computed(() => {
  const safePage = Math.min(Math.max(1, grantPage.value), totalGrantPages.value)
  const start = (safePage - 1) * TABLE_PAGE_SIZE
  return grantRows.value.slice(start, start + TABLE_PAGE_SIZE).map((row, offset) => ({ row, index: start + offset }))
})

const totalGenericPages = computed(() => Math.max(1, Math.ceil(genericMailRows.value.length / TABLE_PAGE_SIZE)))
const pagedGenericMailRows = computed(() => {
  const safePage = Math.min(Math.max(1, genericPage.value), totalGenericPages.value)
  const start = (safePage - 1) * TABLE_PAGE_SIZE
  return genericMailRows.value.slice(start, start + TABLE_PAGE_SIZE).map((row, offset) => ({ row, index: start + offset }))
})

watch(totalFilingPages, maxPage => {
  if (filingPage.value > maxPage) filingPage.value = maxPage
})
watch(totalGrantPages, maxPage => {
  if (grantPage.value > maxPage) grantPage.value = maxPage
})
watch(totalGenericPages, maxPage => {
  if (genericPage.value > maxPage) genericPage.value = maxPage
})

const selectedGrantRows = computed(() => grantRows.value.filter((_, i) => grantSelectedIndices.value.has(i)))
const selectedGenericMailRows = computed(() => genericMailRows.value.filter((_, i) => genericSelectedIndices.value.has(i)))
const businessScanning = ref(false)
const businessInspecting = ref(false)
const businessSyncing = ref(false)
const businessRestoring = ref(false)
const businessBusy = computed(() =>
  businessRestoring.value || businessScanning.value || businessInspecting.value || businessSyncing.value)
const businessError = ref('')
const businessStatus = ref('')
const businessProgress = ref({ done: 0, total: 0, stage: '', detail: '' })

function formatDateOffset(daysBack: number): string {
  const d = new Date()
  d.setDate(d.getDate() - daysBack)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function currentBusinessAccountScope(): string {
  const acct = currentAccount.value
  return acct ? `${acct.easyOrigin}:${acct.operatorId}` : 'anon'
}

async function hydrateFilingWalReceipts(presetId: string): Promise<void> {
  if (resolveGeelyBusinessPreset(presetId).mode !== 'filing-sync' || !filingRows.value.length) return
  const accountScope = currentBusinessAccountScope()
  try {
    const res = await syncGeelyFilingWalStates(filingRows.value.map(r => r.mail.caseNumber))
    if (!res.ok || presetId !== selectedBusinessPresetId.value || accountScope !== currentBusinessAccountScope()) return
    let changed = false
    for (const row of filingRows.value) {
      const hit = res.receipts[row.mail.caseNumber.toUpperCase()]
      if (!hit || (row.easy && row.easy.caseId !== hit.caseId) || (hit.status === 'synced' && row.diff?.hasActionableChanges)) continue
      if (!row.receipt || (hit.status !== row.receipt.status && hit.finishedAt >= row.receipt.finishedAt)) {
        row.receipt = hit
        if (hit.status === 'synced') row.selected = false
        else if (canSyncFilingRow(row)) row.selected = true
        changed = true
      }
    }
    if (changed) filingRows.value = [...filingRows.value]
  } catch {
    // ignore WAL sync errors
  }
}

let businessDeskRestoredScope = ''
let businessRestoreRun = 0

async function persistBusinessDeskSnapshot(
  presetId = selectedBusinessPresetId.value,
  accountScope = currentBusinessAccountScope()
): Promise<void> {
  const preset = resolveGeelyBusinessPreset(presetId)
  if (preset.mode === 'proposal-create') return
  try {
    const snapshot: GeelyBusinessDeskSnapshot = {
      version: 1,
      presetId: preset.id,
      savedAt: Date.now(),
      statusMessage: businessStatus.value,
      ...(preset.mode === 'filing-sync' ? { filingRows: filingRows.value } : {}),
      ...(preset.mode === 'grant-export' ? { grantRows: grantRows.value } : {}),
      ...(preset.mode === 'mail-viewer' ? { genericMailRows: genericMailRows.value } : {}),
    }
    const scope = geelyBusinessDeskScope(accountScope, preset.id)
    await recovery.put('workflow-desk', scope, JSON.parse(JSON.stringify(snapshot)))
    businessDeskRestoredScope = scope
  } catch {
    // WAL persistence must not block UI
  }
}

async function restoreBusinessDeskSnapshot(
  presetId = selectedBusinessPresetId.value,
  options?: { force?: boolean }
): Promise<void> {
  const preset = resolveGeelyBusinessPreset(presetId)
  if (preset.mode === 'proposal-create') return
  if (businessScanning.value || businessInspecting.value || businessSyncing.value) return
  const accountScope = currentBusinessAccountScope()
  const scope = geelyBusinessDeskScope(accountScope, preset.id)
  if (!options?.force && businessDeskRestoredScope === scope) return
  const run = ++businessRestoreRun
  businessRestoring.value = true
  try {
    const raw = await recovery.get('workflow-desk', scope)
    const snap = parseGeelyBusinessDeskSnapshot(raw)
    if (
      disposed ||
      run !== businessRestoreRun ||
      selectedBusinessPresetId.value !== presetId ||
      accountScope !== currentBusinessAccountScope() ||
      businessScanning.value ||
      businessInspecting.value ||
      businessSyncing.value
    ) {
      return
    }
    if (!snap || snap.presetId !== preset.id) {
      if (preset.mode === 'filing-sync') {
        filingRows.value = []
        filingPage.value = 1
      } else if (preset.mode === 'grant-export') {
        grantRows.value = []
        grantSelectedIndices.value = new Set()
        grantPage.value = 1
      } else {
        genericMailRows.value = []
        genericSelectedIndices.value = new Set()
        genericPage.value = 1
      }
      businessStatus.value = ''
      businessDeskRestoredScope = scope
      return
    }
    if (preset.mode === 'filing-sync' && snap.filingRows) {
      filingRows.value = snap.filingRows.map(row => {
        if (!row.easy) return row
        const mail = row.mail.rawBody ? parseGeelyFilingMail(row.mail.subject, row.mail.rawBody) : row.mail
        const diff = computeGeelyFilingDiff(mail, row.easy)
        return {
          ...row,
          mail,
          diff,
          selected: diff.hasActionableChanges || row.receipt?.status === 'pending_verification',
        }
      })
      filingPage.value = 1
      businessStatus.value = snap.statusMessage
        ? snap.statusMessage.includes('已从本地 WAL 恢复') ? snap.statusMessage : `${snap.statusMessage}（已从本地 WAL 恢复）`
        : `已从本地 WAL 恢复 ${snap.filingRows.length} 条递交记录`
      businessDeskRestoredScope = scope
      await hydrateFilingWalReceipts(preset.id)
    } else if (preset.mode === 'grant-export' && snap.grantRows) {
      grantRows.value = snap.grantRows
      grantSelectedIndices.value = new Set(snap.grantRows.map((_, i) => i))
      grantPage.value = 1
      businessStatus.value = snap.statusMessage
        ? snap.statusMessage.includes('已从本地 WAL 恢复') ? snap.statusMessage : `${snap.statusMessage}（已从本地 WAL 恢复）`
        : `已从本地 WAL 恢复 ${snap.grantRows.length} 条授权办登记录`
      businessDeskRestoredScope = scope
    } else if (preset.mode === 'mail-viewer' && snap.genericMailRows) {
      genericMailRows.value = snap.genericMailRows
      genericSelectedIndices.value = new Set(snap.genericMailRows.map((_, i) => i))
      genericPage.value = 1
      businessStatus.value = snap.statusMessage
        ? snap.statusMessage.includes('已从本地 WAL 恢复') ? snap.statusMessage : `${snap.statusMessage}（已从本地 WAL 恢复）`
        : `已从本地 WAL 恢复 ${snap.genericMailRows.length} 条邮件记录`
      businessDeskRestoredScope = scope
    }
  } catch {
    // ignore restore errors
  } finally {
    if (run === businessRestoreRun) businessRestoring.value = false
  }
}

function selectBusinessPreset(nextId: string): void {
  if (nextId === selectedBusinessPresetId.value || businessBusy.value) return
  const preset = resolveGeelyBusinessPreset(nextId)
  selectedBusinessPresetId.value = preset.id
  businessError.value = ''
  businessStatus.value = ''
  filingPage.value = 1
  grantPage.value = 1
  genericPage.value = 1
  if (preset.defaultDaysBack > 0) startDate.value = formatDateOffset(preset.defaultDaysBack)
  if (preset.mode === 'proposal-create') {
    void restoreDeskSnapshot()
  } else {
    void restoreBusinessDeskSnapshot(preset.id, { force: true })
  }
}

let businessRowSeq = 0
function nextBusinessRowUid(caseNumber: string): string {
  businessRowSeq += 1
  return `${caseNumber}:${Date.now()}:${businessRowSeq}`
}

function createThrottledFlush(fn: () => void, intervalMs = 150) {
  let timer: ReturnType<typeof setTimeout> | null = null
  let lastRun = 0
  return {
    schedule() {
      const now = Date.now()
      if (now - lastRun >= intervalMs) {
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
        lastRun = now
        fn()
        return
      }
      if (!timer) {
        timer = setTimeout(() => {
          timer = null
          lastRun = Date.now()
          fn()
        }, Math.max(16, intervalMs - (now - lastRun)))
      }
    },
    flushNow() {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      lastRun = Date.now()
      fn()
    },
  }
}

function createNonBlockingCheckpoint(presetId: string, every = 10) {
  const accountScope = currentBusinessAccountScope()
  let pendingCount = 0
  let chain: Promise<void> = Promise.resolve()
  return {
    tick() {
      pendingCount += 1
      if (pendingCount < every) return
      pendingCount = 0
      chain = chain.then(() => persistBusinessDeskSnapshot(presetId, accountScope)).catch(() => undefined)
    },
    async flush() {
      pendingCount = 0
      await chain
    },
  }
}

function isTransientInspectError(msg: string, notFound?: boolean): boolean {
  if (notFound === true) return false
  if (/登录态已失效|未连接已登录|不在允许范围内|缺少客户文号/.test(msg)) return false
  return true
}

const INSPECT_RETRY_DELAYS_MS = [400, 1000] as const

interface SharedInspectState<TReply> {
  authAborted: boolean
  authAbortMsg: string
  caseCache: Map<string, Promise<TReply>>
}

async function inspectSingleFilingCaseWithRetry(
  caseNumber: string,
  state: SharedInspectState<GeelyInspectFilingCaseReply>
): Promise<GeelyInspectFilingCaseReply> {
  const key = caseNumber.trim().toUpperCase()
  const existing = state.caseCache.get(key)
  if (existing) return existing

  const run = (async (): Promise<GeelyInspectFilingCaseReply> => {
    if (state.authAborted) {
      return { ok: false, error: state.authAbortMsg || 'EASY 登录态已失效，已跳过' }
    }
    let lastErrMsg = ''
    for (let attempt = 0; attempt <= INSPECT_RETRY_DELAYS_MS.length; attempt += 1) {
      if (state.authAborted) {
        return { ok: false, error: state.authAbortMsg || 'EASY 登录态已失效，已跳过' }
      }
      try {
        const res = await inspectGeelyFilingCase(key)
        if (res?.ok) return res
        lastErrMsg = res?.error || '查案未返回有效结果'
        if (/登录态已失效/.test(lastErrMsg)) {
          state.authAborted = true
          state.authAbortMsg = lastErrMsg
          return { ok: false, error: lastErrMsg }
        }
        if (!isTransientInspectError(lastErrMsg, res?.notFound) || attempt >= INSPECT_RETRY_DELAYS_MS.length) {
          return { ok: false, error: lastErrMsg, ...(res?.notFound ? { notFound: true } : {}) }
        }
      } catch (err) {
        lastErrMsg = err instanceof Error ? err.message : String(err)
        if (/登录态已失效/.test(lastErrMsg)) {
          state.authAborted = true
          state.authAbortMsg = lastErrMsg
          return { ok: false, error: lastErrMsg }
        }
        if (attempt >= INSPECT_RETRY_DELAYS_MS.length) {
          return { ok: false, error: lastErrMsg || '查案未返回有效结果' }
        }
      }
      await new Promise<void>(resolve => setTimeout(resolve, INSPECT_RETRY_DELAYS_MS[attempt]))
    }
    return { ok: false, error: lastErrMsg || '查案未返回有效结果' }
  })()

  state.caseCache.set(key, run)
  return run
}

async function inspectSingleGrantCaseWithRetry(
  caseNumber: string,
  state: SharedInspectState<GeelyInspectGrantCaseReply>
): Promise<GeelyInspectGrantCaseReply> {
  const key = caseNumber.trim().toUpperCase()
  const existing = state.caseCache.get(key)
  if (existing) return existing

  const run = (async (): Promise<GeelyInspectGrantCaseReply> => {
    if (state.authAborted) {
      return { ok: false, error: state.authAbortMsg || 'EASY 登录态已失效，已跳过' }
    }
    let lastErrMsg = ''
    for (let attempt = 0; attempt <= INSPECT_RETRY_DELAYS_MS.length; attempt += 1) {
      if (state.authAborted) {
        return { ok: false, error: state.authAbortMsg || 'EASY 登录态已失效，已跳过' }
      }
      try {
        const res = await inspectGeelyGrantCase(key)
        if (res?.ok) return res
        lastErrMsg = res?.error || '查案未返回有效结果'
        if (/登录态已失效/.test(lastErrMsg)) {
          state.authAborted = true
          state.authAbortMsg = lastErrMsg
          return { ok: false, error: lastErrMsg }
        }
        if (!isTransientInspectError(lastErrMsg, res?.notFound) || attempt >= INSPECT_RETRY_DELAYS_MS.length) {
          return { ok: false, error: lastErrMsg, ...(res?.notFound ? { notFound: true } : {}) }
        }
      } catch (err) {
        lastErrMsg = err instanceof Error ? err.message : String(err)
        if (/登录态已失效/.test(lastErrMsg)) {
          state.authAborted = true
          state.authAbortMsg = lastErrMsg
          return { ok: false, error: lastErrMsg }
        }
        if (attempt >= INSPECT_RETRY_DELAYS_MS.length) {
          return { ok: false, error: lastErrMsg || '查案未返回有效结果' }
        }
      }
      await new Promise<void>(resolve => setTimeout(resolve, INSPECT_RETRY_DELAYS_MS[attempt]))
    }
    return { ok: false, error: lastErrMsg || '查案未返回有效结果' }
  })()

  state.caseCache.set(key, run)
  return run
}

import { executeWorkflowAction } from '../../workflow/runtime/execution-runtime'

async function scanAndLoadBusinessMails(): Promise<void> {
  await executeWorkflowAction({
    workflowId: 'geelyProposal',
    completionMode: 'explicit',
    action: async handle => {
      await scanAndLoadBusinessMailsInner()
      const detected = filingRows.value.length + grantRows.value.length + genericMailRows.value.length
      if (detected > 0) {
        handle.recordResult({ outcome: 'detected', count: detected })
      }
      if (businessError.value) {
        handle.fail(new Error(businessError.value))
      } else {
        handle.complete({ status: 'success' })
      }
    },
  })
}

async function scanAndLoadBusinessMailsInner(): Promise<void> {
  if (businessBusy.value) return
  businessError.value = ''
  businessStatus.value = ''
  const kw = mailKeyword.value
  if (!kw) {
    businessError.value = '请先输入或选择主题关键词。'
    return
  }
  const runPresetId = selectedBusinessPresetId.value
  const runAccountScope = currentBusinessAccountScope()
  const mode = activeBusinessMode.value
  const dateStart = startDate.value
  const dateEnd = endDate.value
  const sender = senderFilter.value.trim()
  const manualCases = parseGeelyCaseNumbers(businessCaseNumbersInput.value).valid
  const previousRows = mode === 'filing-sync' ? filingRows.value.length
    : mode === 'grant-export' ? grantRows.value.length : genericMailRows.value.length
  const retainedResults = previousRows ? `下方保留上次结果（${previousRows} 条）。` : ''
  let replacedRows = false
  businessScanning.value = true
  businessProgress.value = { done: 0, total: 1, stage: `扫描「${activeBusinessPreset.value.modeBadge}」邮件`, detail: `关键词：${kw}` }
  try {
    if (!selectedExmailTabId.value) await refreshExmailTabs(true)
    const exmailTabId = selectedExmailTabId.value
    if (!exmailTabId) throw new Error('请先打开并登录腾讯企业邮（exmail.qq.com）。')
    const failedExmailItems: string[] = []
    let exmailSessionError = ''
    let hitPageCap = false
    const runExmailWithRetry = async <T extends { ok: boolean; error?: string }>(
      label: string,
      fn: () => Promise<T>
    ): Promise<T | null> => {
      let lastMsg = ''
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        if (exmailSessionError) {
          lastMsg = exmailSessionError
          break
        }
        try {
          const res = await fn()
          if (res.ok) return res
          lastMsg = res.error || '读取失败'
        } catch (err) {
          lastMsg = err instanceof Error ? err.message : String(err)
        }
        if (lastMsg.includes('登录态已过期')) {
          if (!exmailSessionError) void refreshExmailTabs(true)
          exmailSessionError = lastMsg
          break
        }
        if (attempt < 2) await new Promise<void>(r => setTimeout(r, 350))
      }
      failedExmailItems.push(`${label}(${lastMsg || '读取失败'})`)
      return null
    }

    let candidates: GeelyExmailCandidate[] = []
    let listMatchCount = 0
    let dedupedCount = 0
    const dedupeByCaseNumber = mode === 'filing-sync' || mode === 'grant-export'
    if (manualCases.length === 0) {
      const seenMailId = new Set<string>()
      const BUSINESS_SAFETY_PAGE_CAP = 200
      let page = 0
      let knownTotalPages = 1
      let hasMore = true
      while (hasMore && page < BUSINESS_SAFETY_PAGE_CAP) {
        const pageCount = page === 0 ? 3 : 5
        const displayEnd = knownTotalPages > page ? Math.min(page + pageCount, knownTotalPages) : page + pageCount
        businessProgress.value = {
          done: page,
          total: Math.max(businessProgress.value.total, knownTotalPages, page + pageCount, 1),
          stage: '扫描企业邮列表',
          detail: `正在扫描第 ${page + 1}-${displayEnd} / ${Math.max(knownTotalPages, displayEnd)} 页（已命中 ${candidates.length} 封）…`,
        }
        const batch = await listGeelyExmailDomesticBatch({
          tabId: exmailTabId,
          keyword: kw,
          senderFilter: sender || 'geelyip@geely.com',
          startPage: page,
          pageCount,
          dateStart,
          dateEnd,
        })
        if (!batch.ok) {
          if (batch.error.includes('登录态已过期')) void refreshExmailTabs(true)
          throw new Error(batch.error)
        }
        for (const c of batch.candidates) {
          if (seenMailId.has(c.mailid)) continue
          seenMailId.add(c.mailid)
          candidates.push(c)
        }
        hasMore = batch.hasMore
        page += pageCount
        knownTotalPages = Math.max(knownTotalPages, batch.totalPages || 0)
        businessProgress.value = {
          done: Math.min(page, Math.max(knownTotalPages, page)),
          total: Math.max(knownTotalPages, page, 1),
          stage: '扫描企业邮列表',
          detail: `已扫描 ${Math.min(page, knownTotalPages)}/${Math.max(knownTotalPages, 1)} 页 · 命中 ${candidates.length} 封「${kw}」邮件`,
        }
      }
      hitPageCap = hasMore && page >= BUSINESS_SAFETY_PAGE_CAP
      if (!candidates.length) {
        businessStatus.value = hitPageCap
          ? `${dateStart} ~ ${dateEnd} 扫描达到 200 页上限，已扫描范围内没有符合「${kw}」及筛选条件的邮件。${retainedResults}`
          : `${dateStart} ~ ${dateEnd} 扫描完成，符合「${kw}」及筛选条件的邮件 0 封。${retainedResults}`
        await persistBusinessDeskSnapshot(runPresetId, runAccountScope)
        return
      }
      listMatchCount = candidates.length
      const deduped = sortAndDedupeGeelyCandidates(candidates, { dedupeByCaseNumber })
      candidates = deduped.items
      dedupedCount = deduped.dedupedCount
    }

    // Decoupled dual-pipeline: Exmail 6-way producer -> throttled UI stream -> EASY 6-way consumer
    const easyConnected = isConnected.value && runAccountScope === currentBusinessAccountScope()
    const exmailTotal = manualCases.length > 0 ? manualCases.length : candidates.length
    const exmailPool = new PermitPool(CONCURRENCY)
    const easyPool = new PermitPool(CONCURRENCY)
    const checkpoint = createNonBlockingCheckpoint(runPresetId, 10)
    const genericOrderMap = new WeakMap<GeelyGenericMailRow, number>()
    const sortByOrder = <T extends { orderIndex?: number; sentAt?: number }>(list: T[]): T[] =>
      [...list].sort((a, b) => {
        const oa = a.orderIndex ?? Number.MAX_SAFE_INTEGER
        const ob = b.orderIndex ?? Number.MAX_SAFE_INTEGER
        if (oa !== ob) return oa - ob
        return (b.sentAt ?? -1) - (a.sentAt ?? -1)
      })
    const flusher = createThrottledFlush(() => {
      if (mode === 'filing-sync') filingRows.value = sortByOrder(filingRows.value)
      else if (mode === 'grant-export') grantRows.value = sortByOrder(grantRows.value)
      else {
        genericMailRows.value = [...genericMailRows.value].sort(
          (a, b) => (genericOrderMap.get(a) ?? Number.MAX_SAFE_INTEGER) - (genericOrderMap.get(b) ?? Number.MAX_SAFE_INTEGER)
        )
      }
    }, 150)

    const startResultBatch = () => {
      if (replacedRows) return
      replacedRows = true
      if (mode === 'filing-sync') {
        filingRows.value = []
        filingPage.value = 1
      } else if (mode === 'grant-export') {
        grantRows.value = []
        grantSelectedIndices.value = new Set()
        grantPage.value = 1
      } else {
        genericMailRows.value = []
        genericSelectedIndices.value = new Set()
        genericPage.value = 1
      }
    }

    let mailDone = 0
    let skippedForeignBodies = 0
    let parsedCount = 0
    let easyQueued = 0
    let easyDone = 0
    const easyTasks: Promise<void>[] = []
    const filingState: SharedInspectState<GeelyInspectFilingCaseReply> = {
      authAborted: false,
      authAbortMsg: '',
      caseCache: new Map(),
    }
    const grantState: SharedInspectState<GeelyInspectGrantCaseReply> = {
      authAborted: false,
      authAbortMsg: '',
      caseCache: new Map(),
    }

    if (easyConnected && (mode === 'filing-sync' || mode === 'grant-export')) {
      businessInspecting.value = true
    }

    const updateStreamProgress = (lastCase: string) => {
      if (easyConnected && (mode === 'filing-sync' || mode === 'grant-export')) {
        const totalUnits = Math.max(exmailTotal + easyQueued, 1)
        const doneUnits = mailDone + easyDone
        businessProgress.value = {
          done: doneUnits,
          total: totalUnits,
          stage: '企业邮读取 + EASY 流水线比对',
          detail: `邮件 ${mailDone}/${exmailTotal} · 查案 ${easyDone}/${easyQueued}${lastCase ? `（${lastCase}）` : ''}`,
        }
      } else {
        businessProgress.value = {
          done: mailDone,
          total: Math.max(exmailTotal, 1),
          stage: '读取并解析邮件正文',
          detail: `已读取 ${mailDone}/${exmailTotal} 封${lastCase ? `（${lastCase}）` : ''}`,
        }
      }
    }

    updateStreamProgress('')

    const seenCaseInStream = new Set<string>()
    const handleFetchedItems = (items: GeelyExmailFetchItem[], orderIndex: number, sentAt?: number) => {
      for (const item of items) {
        if (mode === 'filing-sync') {
          const mail = parseGeelyFilingMail(item.subject, item.bodyText)
          if (mail.caseNumber !== item.caseNumber || !item.subject.toUpperCase().startsWith(`${item.caseNumber}_`) ||
            !item.subject.includes(kw)) continue
          const caseKey = mail.caseNumber.trim().toUpperCase()
          if (seenCaseInStream.has(caseKey)) {
            dedupedCount += 1
            continue
          }
          seenCaseInStream.add(caseKey)
          startResultBatch()
          parsedCount += 1
          const row: FilingUiRow = {
            uid: nextBusinessRowUid(mail.caseNumber),
            sentAt: item.sentAt ?? sentAt,
            orderIndex,
            mailId: item.mailId,
            mail,
            easy: null,
            diff: null,
            receipt: null,
            error: '',
            selected: false,
          }
          filingRows.value.push(row)
          flusher.schedule()
          if (easyConnected) {
            easyQueued += 1
            easyTasks.push(
              easyPool.run(async () => {
                const res = await inspectSingleFilingCaseWithRetry(row.mail.caseNumber, filingState)
                if (!res.ok) {
                  row.easy = null
                  row.diff = null
                  row.selected = false
                  row.error = res.error || '查案未返回有效结果'
                } else {
                  row.error = ''
                  row.easy = res.snapshot
                  row.diff = computeGeelyFilingDiff(row.mail, res.snapshot)
                  row.selected = row.diff.hasActionableChanges
                }
                easyDone += 1
                flusher.schedule()
                checkpoint.tick()
                updateStreamProgress(row.mail.caseNumber)
              })
            )
          }
        } else if (mode === 'grant-export') {
          const mail = parseGeelyGrantMail(item.subject, item.bodyText)
          if (!mail.caseNumber) continue
          const caseKey = mail.caseNumber.trim().toUpperCase()
          if (seenCaseInStream.has(caseKey)) {
            dedupedCount += 1
            continue
          }
          seenCaseInStream.add(caseKey)
          startResultBatch()
          parsedCount += 1
          const idx = grantRows.value.length
          const row: GrantUiRow = {
            uid: nextBusinessRowUid(mail.caseNumber),
            sentAt,
            orderIndex,
            mail,
            easy: null,
            error: '',
          }
          grantRows.value.push(row)
          grantSelectedIndices.value.add(idx)
          flusher.schedule()
          if (easyConnected) {
            easyQueued += 1
            easyTasks.push(
              easyPool.run(async () => {
                const res = await inspectSingleGrantCaseWithRetry(row.mail.caseNumber, grantState)
                if (!res.ok) {
                  row.easy = null
                  row.error = res.error || '查案未返回有效结果'
                } else {
                  row.error = ''
                  row.easy = res.snapshot
                }
                easyDone += 1
                flusher.schedule()
                checkpoint.tick()
                updateStreamProgress(row.mail.caseNumber)
              })
            )
          }
        } else {
          const parsedRow = parseGeelyGenericMail(item.subject, item.bodyText)
          startResultBatch()
          parsedCount += 1
          const idx = genericMailRows.value.length
          genericOrderMap.set(parsedRow, orderIndex)
          genericMailRows.value.push(parsedRow)
          genericSelectedIndices.value.add(idx)
          flusher.schedule()
          checkpoint.tick()
        }
      }
    }

    if (manualCases.length > 0) {
      await Promise.all(
        manualCases.map((caseNo, idx) =>
          exmailPool.run(async () => {
            const res = await runExmailWithRetry(caseNo, () =>
              fetchGeelyExmailMails({
                tabId: exmailTabId,
                caseNumbers: [caseNo],
                keyword: kw,
                senderFilter: sender || undefined,
              })
            )
            if (res?.ok) {
              const readable = res.results.filter(r => r.ok && r.bodyText.trim())
              for (const item of res.results) {
                if (!item.ok || !item.bodyText.trim()) failedExmailItems.push(`${caseNo}(${item.error || '正文为空'})`)
              }
              handleFetchedItems(readable, idx)
            }
            mailDone += 1
            updateStreamProgress(caseNo)
          })
        )
      )
    } else {
      await Promise.all(
        candidates.map((cand, idx) =>
          exmailPool.run(async () => {
            const bodiesRes = await runExmailWithRetry(cand.caseNumber || cand.mailid, () =>
              readGeelyExmailBodies({
                tabId: exmailTabId,
                candidates: [cand],
              })
            )
            if (bodiesRes?.ok) {
              skippedForeignBodies += bodiesRes.skippedForeign
              const readable = bodiesRes.results.filter(r => r.ok && r.bodyText.trim())
              if (!readable.length && !bodiesRes.skippedForeign) {
                failedExmailItems.push(`${cand.caseNumber}(${bodiesRes.results[0]?.error || '正文为空'})`)
              }
              handleFetchedItems(readable, idx, cand.sentAt)
            }
            mailDone += 1
            updateStreamProgress(cand.caseNumber)
          })
        )
      )
    }

    await Promise.all(easyTasks)
    flusher.flushNow()
    await checkpoint.flush()

    if (parsedCount === 0) {
      businessStatus.value = failedExmailItems.length
        ? '本次没有生成结果。'
        : '已完成读取，未解析出符合条件的记录。'
    } else if (mode === 'filing-sync') {
      if (runAccountScope === currentBusinessAccountScope()) await hydrateFilingWalReceipts(runPresetId)
      if (!easyConnected) {
        businessStatus.value = '连接 EASY 后点击「查案并比对原站差异」。'
      } else {
        const totalDiff = filingRows.value.filter(r => r.diff?.hasActionableChanges).length
        const totalErr = filingRows.value.filter(r => Boolean(r.error) || !r.easy).length
        if (filingState.authAborted) {
          businessError.value = `${filingState.authAbortMsg}（已保存已完成进度，重新登录后可点击「重查失败项」继续）`
        }
        businessStatus.value = totalErr > 0
          ? `查案比对完成：共 ${filingRows.value.length} 件，可补充 ${totalDiff} 件，失败 ${totalErr} 件（可点击「重查失败项」）。`
          : `查案比对完成：共 ${filingRows.value.length} 件，其中 ${totalDiff} 件存在可补充差异。`
      }
    } else if (mode === 'grant-export') {
      grantSelectedIndices.value = new Set(grantRows.value.map((_, i) => i))
      if (!easyConnected) {
        businessStatus.value = '连接 EASY 后点击「拉取 EASY 办登事项」。'
      } else {
        const totalHits = grantRows.value.filter(r => Boolean(r.easy) && !r.error).length
        const totalErr = grantRows.value.length - totalHits
        if (grantState.authAborted) {
          businessError.value = `${grantState.authAbortMsg}（已保存已完成进度，重新登录后可点击「重查失败项」继续）`
        }
        businessStatus.value = totalErr > 0
          ? `已拉取 EASY 办登事项：命中 ${totalHits}/${grantRows.value.length} 件，失败 ${totalErr} 件（可点击「重查失败项」）。`
          : `已拉取 EASY 办登事项：命中 ${totalHits}/${grantRows.value.length} 件，可直接导出 Excel。`
      }
    } else {
      genericSelectedIndices.value = new Set(genericMailRows.value.map((_, i) => i))
    }
    const searched = manualCases.length > 0 ? `按文号查询 ${manualCases.length} 件`
      : `${dateStart} ~ ${dateEnd}「${kw}」列表命中 ${listMatchCount} 封`
    businessStatus.value = `${searched}，解析 ${parsedCount} 条。${businessStatus.value}`
    if (dedupedCount > 0) {
      const dedupeTip = `已自动合并 ${dedupedCount} 封同文号历史旧邮件，以最新要求为准`
      businessStatus.value = businessStatus.value ? `${businessStatus.value}（${dedupeTip}）` : dedupeTip
    }
    if (hitPageCap) {
      const capWarn = `已达安全扫描上限 200 页，如需更早邮件请缩小日期区间分段抓取`
      businessStatus.value = businessStatus.value ? `${businessStatus.value}（${capWarn}）` : capWarn
    }
    if (failedExmailItems.length > 0) {
      const warn = `${manualCases.length ? '按文号抓取失败' : '正文读取失败'} ${failedExmailItems.length} ${manualCases.length ? '项' : '封'}：${failedExmailItems.slice(0, 5).join('、')}${failedExmailItems.length > 5 ? '…' : ''}`
      businessStatus.value = businessStatus.value ? `${businessStatus.value}（${warn}）` : warn
    }
    if (skippedForeignBodies > 0) businessStatus.value += `（正文识别为涉外件 ${skippedForeignBodies} 封）`
    if (!replacedRows) businessStatus.value += retainedResults
    await persistBusinessDeskSnapshot(runPresetId, runAccountScope)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    businessError.value = replacedRows ? message : `${message}${retainedResults ? ` ${retainedResults}` : ''}`
  } finally {
    businessScanning.value = false
    businessInspecting.value = false
    if (!disposed && runAccountScope !== currentBusinessAccountScope()) {
      void restoreBusinessDeskSnapshot(runPresetId)
    }
  }
}

async function inspectAllFilingRows(onlyFailed = false): Promise<void> {
  if (businessBusy.value || !filingRows.value.length) return
  const targets = onlyFailed ? filingRows.value.filter(needsFilingReinspection) : filingRows.value
  if (!targets.length) return
  const runPresetId = selectedBusinessPresetId.value
  businessError.value = ''
  businessInspecting.value = true
  businessProgress.value = { done: 0, total: targets.length, stage: onlyFailed ? '重查失败递交案件' : '查案并比对原站差异', detail: '6 路并发读取 EASY 案件...' }
  const state: SharedInspectState<GeelyInspectFilingCaseReply> = {
    authAborted: false,
    authAbortMsg: '',
    caseCache: new Map(),
  }
  const flusher = createThrottledFlush(() => {
    filingRows.value = [...filingRows.value]
  }, 150)
  const checkpoint = createNonBlockingCheckpoint(runPresetId, 10)
  try {
    const pool = new PermitPool(CONCURRENCY)
    await Promise.all(
      targets.map(row =>
        pool.run(async () => {
          const res = await inspectSingleFilingCaseWithRetry(row.mail.caseNumber, state)
          if (!res.ok) {
            row.easy = null
            row.diff = null
            row.selected = false
            row.error = res.error || '查案未返回有效结果'
          } else {
            row.error = ''
            row.easy = res.snapshot
            row.diff = computeGeelyFilingDiff(row.mail, res.snapshot)
            row.selected = row.diff.hasActionableChanges
          }
          flusher.schedule()
          checkpoint.tick()
          businessProgress.value = {
            ...businessProgress.value,
            done: businessProgress.value.done + 1,
            detail: `正在核对：${row.mail.caseNumber}`,
          }
        })
      )
    )
    flusher.flushNow()
    await checkpoint.flush()
    const totalDiff = filingRows.value.filter(r => r.diff?.hasActionableChanges).length
    const totalErr = filingRows.value.filter(r => Boolean(r.error) || !r.easy).length
    if (state.authAborted) {
      businessError.value = `${state.authAbortMsg}（已保存已完成进度，重新登录后可点击「重查失败项」继续）`
    }
    businessStatus.value = totalErr > 0
      ? `查案比对完成：共 ${filingRows.value.length} 件，可补充 ${totalDiff} 件，失败 ${totalErr} 件（可点击「重查失败项」）。`
      : `查案比对完成：共 ${filingRows.value.length} 件，其中 ${totalDiff} 件存在可补充差异。`
    await hydrateFilingWalReceipts(runPresetId)
    await persistBusinessDeskSnapshot(runPresetId)
  } finally {
    businessInspecting.value = false
  }
}

const FILING_WRITE_CONCURRENCY = 4

async function syncSelectedFilingRows(): Promise<void> {
  if (businessBusy.value) return
  if (!writeSwitchOpen.value) {
    businessError.value = '写开关已关闭，请先在系统设置开启「写开关」。'
    return
  }
  const rows = filingRows.value
  const accountScope = currentBusinessAccountScope()
  const targets = rows.filter(r => r.selected && canSyncFilingRow(r))
  if (!targets.length) return
  if (!selectedExmailTabId.value) {
    await refreshExmailTabs(true)
    if (!selectedExmailTabId.value) {
      businessError.value = '请先连接腾讯企业邮，以便回填前复核最新递交邮件。'
      return
    }
  }
  const exmailTabId = selectedExmailTabId.value
  const filingKeyword = mailKeyword.value
  const filingSender = senderFilter.value.trim() || 'geelyip@geely.com'
  const removeCount = targets.reduce((sum, row) =>
    sum + (row.diff?.applicantRemovals.length ?? 0) + (row.diff?.inventorRemovals.length ?? 0), 0)
  const confirmed = await confirmDialog({
    title: `确认智能回填 ${targets.length} 件递交案件？`,
    message: `按最新递交邮件同步申请人和发明人名单及顺序，预计解除 ${removeCount} 项案件关联。回填前复核邮件，写入后回查并保存 WAL。其他案件字段沿用现有补充规则。`,
    confirmLabel: '确认回填',
  })
  if (!confirmed || businessBusy.value || activeBusinessMode.value !== 'filing-sync' ||
    rows !== filingRows.value || accountScope !== currentBusinessAccountScope() ||
    (senderFilter.value.trim() || 'geelyip@geely.com') !== filingSender) return
  const runPresetId = selectedBusinessPresetId.value
  businessError.value = ''
  businessSyncing.value = true
  businessProgress.value = {
    done: 0,
    total: targets.length,
    stage: `智能回填 EASY（${FILING_WRITE_CONCURRENCY} 路并发）`,
    detail: `共 ${targets.length} 件待同步`,
  }
  let okCount = 0
  let failCount = 0
  let skipCount = 0
  let doneCountLocal = 0
  let abortReason = ''
  const filingInventorNotices: Array<{ caseNumber: string; notices: GeelyMultipleInventorNotice[] }> = []
  const writePool = new PermitPool(FILING_WRITE_CONCURRENCY)
  const caseLocks = new Map<string, Promise<void>>()
  const latestSnapshots = new Map<string, GeelyEasyCaseSnapshot>()
  const flusher = createThrottledFlush(() => {
    filingRows.value = [...filingRows.value]
  }, 150)
  const checkpoint = createNonBlockingCheckpoint(runPresetId, 1)

  const runWithCaseLock = async (caseKey: string, task: () => Promise<void>): Promise<void> => {
    const prev = caseLocks.get(caseKey) ?? Promise.resolve()
    const current = prev.then(task, task)
    const settled = current.catch(() => undefined)
    caseLocks.set(caseKey, settled)
    await current
  }

  try {
    await Promise.all(
      targets.map(row =>
        writePool.run(() =>
          runWithCaseLock(row.easy?.caseId || row.mail.caseNumber, async () => {
            if (!row.easy || !row.diff) return
            if (abortReason) {
              skipCount += 1
              doneCountLocal += 1
              businessProgress.value = {
                ...businessProgress.value,
                done: doneCountLocal,
                detail: `已跳过：${row.mail.caseNumber}（${abortReason}）`,
              }
              return
            }

            const cachedSnapshot = latestSnapshots.get(row.easy.caseId)
            if (cachedSnapshot) {
              row.easy = cachedSnapshot
              row.diff = computeGeelyFilingDiff(row.mail, cachedSnapshot)
              if (!canSyncFilingRow(row)) {
                row.selected = false
                row.error = ''
                row.receipt = {
                  caseNumber: row.mail.caseNumber,
                  caseId: cachedSnapshot.caseId,
                  caseVolume: cachedSnapshot.caseVolume,
                  status: 'no_changes',
                  steps: [{ name: '同案协同', ok: true, detail: '同案前序写入已同步完成' }],
                  finishedAt: new Date().toISOString(),
                }
                okCount += 1
                doneCountLocal += 1
                flusher.schedule()
                checkpoint.tick()
                businessProgress.value = {
                  ...businessProgress.value,
                  done: doneCountLocal,
                  detail: `已完成 ${doneCountLocal}/${targets.length}（成功 ${okCount} · 失败/待核验 ${failCount}）· 最近：${row.mail.caseNumber}`,
                }
                return
              }
            }

            try {
              const latest = await fetchGeelyExmailMails({
                tabId: exmailTabId, caseNumbers: [row.mail.caseNumber], keyword: filingKeyword, senderFilter: filingSender,
              })
              if (!latest.ok) throw new Error(latest.error || '无法确认最新递交邮件。')
              const currentMail = latest.results[0]
              if (!currentMail?.ok || !currentMail.mailId) throw new Error(currentMail?.error || '无法确认最新递交邮件。')
              const latestMail = parseGeelyFilingMail(currentMail.subject, currentMail.bodyText)
              if (latestMail.caseNumber !== row.mail.caseNumber || (row.mailId
                ? row.mailId !== currentMail.mailId
                : latestMail.rawBody.trim() !== row.mail.rawBody.trim())) {
                throw new Error('企业邮最新递交邮件与当前工作台不一致，请重新抓取并核对。')
              }
              if (!latestMail.hasApplicantRoster || !latestMail.hasInventorRoster) {
                throw new Error('最新递交邮件没有完整、明确的申请人和发明人名单，请人工核对。')
              }
              if (accountScope !== currentBusinessAccountScope()) throw new Error('EASY 登录人已变更，请重新查案后回填。')
              const payload = { ...buildGeelyFilingSyncPayload(row.mail, row.easy, row.diff), filingMailId: currentMail.mailId }
              const res = await executeGeelyFilingSync(payload)
              if (res.receipt) {
                row.receipt = res.receipt
                if (res.receipt.inventorNotices?.length) {
                  const existingIdx = filingInventorNotices.findIndex(e => e.caseNumber === row.mail.caseNumber)
                  const entry = { caseNumber: row.mail.caseNumber, notices: res.receipt.inventorNotices }
                  if (existingIdx >= 0) filingInventorNotices[existingIdx] = entry
                  else filingInventorNotices.push(entry)
                }
              }
              if (res.ok) {
                okCount += 1
                row.selected = false
                row.error = ''
                try {
                  const live = await inspectGeelyFilingCase(row.mail.caseNumber)
                  if (live.ok) {
                    latestSnapshots.set(live.snapshot.caseId, live.snapshot)
                    row.easy = live.snapshot
                    row.diff = computeGeelyFilingDiff(row.mail, live.snapshot)
                  }
                } catch {
                  // best-effort live refresh after verified write
                }
              } else {
                failCount += 1
                row.error = res.error || '回填未完成'
                if (/登录态已失效|写开关已关闭/.test(row.error) && !abortReason) {
                  abortReason = row.error
                }
                if (res.receipt?.writeStarted) {
                  try {
                    const live = await inspectGeelyFilingCase(row.mail.caseNumber)
                    if (live.ok) {
                      latestSnapshots.set(live.snapshot.caseId, live.snapshot)
                      row.easy = live.snapshot
                      row.diff = computeGeelyFilingDiff(row.mail, live.snapshot)
                    }
                  } catch {
                    // keep original error
                  }
                }
              }
            } catch (err) {
              failCount += 1
              row.error = err instanceof Error ? err.message : String(err)
            }

            doneCountLocal += 1
            flusher.schedule()
            checkpoint.tick()
            businessProgress.value = {
              ...businessProgress.value,
              done: doneCountLocal,
              detail: `已完成 ${doneCountLocal}/${targets.length}（成功 ${okCount} · 失败/待核验 ${failCount}）· 最近：${row.mail.caseNumber}`,
            }
          })
        )
      )
    )
    flusher.flushNow()
    await checkpoint.flush()
    if (abortReason) {
      businessError.value = `${abortReason}（已提前中止后续回填，已跳过 ${skipCount} 件，已完成进度已保存）`
    }
    businessStatus.value = skipCount > 0
      ? `智能回填结束：成功 ${okCount} 件，失败/待核验 ${failCount} 件，跳过 ${skipCount} 件。`
      : `智能回填结束：成功 ${okCount} 件，失败/待核验 ${failCount} 件。`
    await persistBusinessDeskSnapshot(runPresetId)
  } finally {
    businessSyncing.value = false
  }
  if (filingInventorNotices.length > 0 && !disposed) {
    await warnMultipleInventors(filingInventorNotices)
  }
}

const filingTableHost = ref<HTMLElement | null>(null)
const grantTableHost = ref<HTMLElement | null>(null)
const genericTableHost = ref<HTMLElement | null>(null)

function filingKeyFlagsText(row: FilingUiRow): string {
  const pub = row.mail.aheadPub ? '提前公开' : '常规公开'
  const exam = row.mail.essenceExam ? '实审' : '否'
  const fee = row.mail.feeReduce.percent ? `费减${row.mail.feeReduce.percent}%` : '不减缓'
  const delay = row.mail.examineDelay ?? parseGeelyExamineDelay(row.mail.delayRaw, row.mail.patentType, row.mail.reviewStrategy)
  return delay.enabled
    ? `${pub} · ${exam} · ${fee} · ${delay.displayText}`
    : `${pub} · ${exam} · ${fee}`
}

function filingPartiesText(row: FilingUiRow): string {
  return `申${row.mail.applicants.length} / 发${row.mail.inventors.length}`
}

function filingDiffText(row: FilingUiRow): string {
  if (row.error) return row.error
  if (!row.diff) return '待查案比对'
  return row.diff.summaryTags.join(' · ') || '已一致'
}

function filingReceiptText(row: FilingUiRow): string {
  if (!row.receipt) return '-'
  if (row.receipt.status === 'synced') return '已回查确认'
  if (row.receipt.status === 'no_changes') return '无需修改'
  if (row.receipt.status === 'pending_verification') return '待核验'
  return '失败'
}

function grantOpinionText(row: GrantUiRow): string {
  return `缴费:${row.mail.shouldPay || '-'} / ${row.mail.payRequirement || '-'} / 分案:${row.mail.isDivisional || '-'}`
}

function grantDueText(row: GrantUiRow): string {
  const p = row.easy ? pickGeelyRegistrationProc(row.easy.procs) : null
  if (!p) return '-'
  return `内:${p.intDueDate || '-'} / 官:${p.legalDueDate || '-'}`
}

const { colWidths: filingColWidths, tableStyle: filingTableStyle } = useFitColumns({
  host: filingTableHost,
  autoMode: true,
  noHorizontalScroll: true,
  watchSource: () => [activeBusinessMode.value, filingRows.value, filingPage.value] as const,
  columns: (ctx): FitColumnDefinition[] => {
    const clientNoValues = filingRows.value.map(r => r.mail.caseNumber)
    const ourNoValues = filingRows.value.map(r => r.easy?.caseVolume || '未查案')
    return [
      { title: '选', values: [], mode: 'lock', fixedWidth: 42 },
      { title: '客户文号', values: clientNoValues, mode: 'lock', fixedWidth: Math.ceil(ctx.measure('客户文号', clientNoValues, 'lock').content) + 12 },
      { title: '我方文号', values: ourNoValues, mode: 'lock', fixedWidth: Math.ceil(ctx.measure('我方文号', ourNoValues, 'lock').content) + 12 },
      { title: '专利名称', values: filingRows.value.map(r => r.mail.patentName || '-'), mode: 'grow' },
      { title: '类型', values: filingRows.value.map(r => r.mail.patentType || '-') },
      { title: '公开/实审/费减', values: filingRows.value.map(filingKeyFlagsText) },
      { title: '申请人/发明人', values: filingRows.value.map(filingPartiesText) },
      { title: '原站差异', values: filingRows.value.map(filingDiffText), mode: 'grow' },
      { title: '状态回执', values: filingRows.value.map(filingReceiptText) },
      { title: '操作', values: ['打开 EASY'], mode: 'lock', fixedWidth: 88 },
    ]
  },
})

const { colWidths: grantColWidths, tableStyle: grantTableStyle } = useFitColumns({
  host: grantTableHost,
  autoMode: true,
  noHorizontalScroll: true,
  watchSource: () => [activeBusinessMode.value, grantRows.value, grantPage.value] as const,
  columns: (ctx): FitColumnDefinition[] => {
    const clientNoValues = grantRows.value.map(r => r.mail.caseNumber)
    const ourNoValues = grantRows.value.map(r => r.easy?.caseVolume || (r.error ? '查询失败' : '待拉取'))
    const appNoValues = grantRows.value.map(r => r.mail.applicationNo || r.easy?.appNo || '-')
    return [
      { title: '选', values: [], mode: 'lock', fixedWidth: 42 },
      { title: '客户文号', values: clientNoValues, mode: 'lock', fixedWidth: Math.ceil(ctx.measure('客户文号', clientNoValues, 'lock').content) + 12 },
      { title: '我方文号', values: ourNoValues, mode: 'lock', fixedWidth: Math.ceil(ctx.measure('我方文号', ourNoValues, 'lock').content) + 12 },
      { title: '专利名称', values: grantRows.value.map(r => r.mail.patentName || r.easy?.caseName || '-'), mode: 'grow' },
      { title: '申请号', values: appNoValues, mode: 'lock', fixedWidth: Math.ceil(ctx.measure('申请号', appNoValues, 'lock').content) + 12 },
      { title: '缴费/分案', values: grantRows.value.map(grantOpinionText) },
      { title: '处理事项', values: grantRows.value.map(r => r.error || (r.easy ? pickGeelyRegistrationProc(r.easy.procs)?.ctrlProc || '未见办登事项' : '-')) },
      { title: '内控/官方期限', values: grantRows.value.map(grantDueText) },
      { title: '处理人', values: grantRows.value.map(r => (r.easy ? pickGeelyRegistrationProc(r.easy.procs)?.pics || '-' : '-')) },
      { title: '备注', values: grantRows.value.map(r => (r.easy ? pickGeelyRegistrationProc(r.easy.procs)?.procNote || '-' : '-')), mode: 'grow' },
    ]
  },
})

const { colWidths: genericColWidths, tableStyle: genericTableStyle } = useFitColumns({
  host: genericTableHost,
  autoMode: true,
  noHorizontalScroll: true,
  watchSource: () => [activeBusinessMode.value, genericMailRows.value, genericPage.value] as const,
  columns: (ctx): FitColumnDefinition[] => {
    const caseNoValues = genericMailRows.value.map(r => r.caseNumber || '-')
    const appNoValues = genericMailRows.value.map(r => r.applicationNo || '-')
    return [
      { title: '选', values: [], mode: 'lock', fixedWidth: 42 },
      { title: '案卷编号', values: caseNoValues, mode: 'lock', fixedWidth: Math.ceil(ctx.measure('案卷编号', caseNoValues, 'lock').content) + 12 },
      { title: '业务类型', values: genericMailRows.value.map(r => r.mailType || '-') },
      { title: '专利名称', values: genericMailRows.value.map(r => r.patentName || r.subject), mode: 'grow' },
      { title: '申请号', values: appNoValues, mode: 'lock', fixedWidth: Math.ceil(ctx.measure('申请号', appNoValues, 'lock').content) + 12 },
      { title: '国家', values: genericMailRows.value.map(r => r.country || '-') },
      { title: '专利工程师', values: genericMailRows.value.map(r => r.engineer || '-') },
      { title: '核心结论/意见', values: genericMailRows.value.map(r => r.summary || '-'), mode: 'grow' },
    ]
  },
})

const exportModalState = ref<{
  open: boolean
  title: string
  exportKey: string
  filename: string
  columns: string[]
  rows: Array<Record<string, string>>
  extraSheets?: Array<{ name: string; rows: string[][] }>
  primarySheetName?: string
}>({
  open: false,
  title: '导出列设置',
  exportKey: 'default',
  filename: 'export.xlsx',
  columns: [],
  rows: [],
})

function exportStorageKey(exportKey: string): string {
  return `geely-export-cols:${currentBusinessAccountScope()}:${exportKey}`
}

const exportModalStorageKey = computed(() => exportStorageKey(exportModalState.value.exportKey))

function executeColumnExport(
  config: {
    filename: string
    rows: Array<Record<string, string>>
    extraSheets?: Array<{ name: string; rows: string[][] }>
    primarySheetName?: string
  },
  selectedColumns: string[]
): void {
  const matrix = filterExportRowsByColumns(config.rows, selectedColumns)
  if (matrix.length > 0) {
    if (config.extraSheets && config.extraSheets.length > 0) {
      downloadXlsxSheets(
        [{ name: config.primarySheetName || '明细', rows: matrix }, ...config.extraSheets],
        config.filename
      )
    } else {
      downloadXlsxRows(matrix, config.filename)
    }
  }
}

async function runDirectExport(config: {
  exportKey: string
  filename: string
  columns: readonly string[]
  rows: Array<Record<string, string>>
  extraSheets?: Array<{ name: string; rows: string[][] }>
  primarySheetName?: string
}): Promise<void> {
  if (!config.rows.length) return
  const selectedColumns = await loadSavedExportColumns(exportStorageKey(config.exportKey), config.columns)
  executeColumnExport(config, selectedColumns)
}

function openColumnExportModal(config: {
  title: string
  exportKey: string
  filename: string
  columns: readonly string[]
  rows?: Array<Record<string, string>>
  extraSheets?: Array<{ name: string; rows: string[][] }>
  primarySheetName?: string
}): void {
  exportModalState.value = {
    open: true,
    title: config.title,
    exportKey: config.exportKey,
    filename: config.filename,
    columns: [...config.columns],
    rows: config.rows ?? [],
    extraSheets: config.extraSheets,
    primarySheetName: config.primarySheetName,
  }
}

function onConfirmColumnExport(selectedColumns: string[]): void {
  const st = exportModalState.value
  executeColumnExport(st, selectedColumns)
  exportModalState.value = { ...st, open: false }
}

function buildFilingExportConfig() {
  const rows = buildGeelyFilingExportRows(filingRows.value)
  return {
    title: '导出设置 · 「代理机构递交」核对表',
    exportKey: 'filing-sync',
    filename: `吉利_代理机构递交核对_${defaultDate.replace(/-/g, '')}.xlsx`,
    columns: GEELY_FILING_EXPORT_COLUMNS,
    rows,
  }
}

async function exportFilingExcel(): Promise<void> {
  await runDirectExport(buildFilingExportConfig())
}

function openFilingExportSettings(): void {
  openColumnExportModal(buildFilingExportConfig())
}

async function inspectAllGrantRows(onlyFailed = false): Promise<void> {
  if (businessBusy.value || !grantRows.value.length) return
  const targets = onlyFailed ? grantRows.value.filter(r => Boolean(r.error) || !r.easy) : grantRows.value
  if (!targets.length) return
  const runPresetId = selectedBusinessPresetId.value
  businessError.value = ''
  businessInspecting.value = true
  businessProgress.value = { done: 0, total: targets.length, stage: onlyFailed ? '重查失败办登案件' : '拉取 EASY 办登事项', detail: '6 路并发查询处理事项...' }
  const state: SharedInspectState<GeelyInspectGrantCaseReply> = {
    authAborted: false,
    authAbortMsg: '',
    caseCache: new Map(),
  }
  const flusher = createThrottledFlush(() => {
    grantRows.value = [...grantRows.value]
  }, 150)
  const checkpoint = createNonBlockingCheckpoint(runPresetId, 10)
  try {
    const pool = new PermitPool(CONCURRENCY)
    await Promise.all(
      targets.map(row =>
        pool.run(async () => {
          const res = await inspectSingleGrantCaseWithRetry(row.mail.caseNumber, state)
          if (!res.ok) {
            row.easy = null
            row.error = res.error || '查案未返回有效结果'
          } else {
            row.error = ''
            row.easy = res.snapshot
          }
          flusher.schedule()
          checkpoint.tick()
          businessProgress.value = {
            ...businessProgress.value,
            done: businessProgress.value.done + 1,
            detail: `正在查询：${row.mail.caseNumber}`,
          }
        })
      )
    )
    flusher.flushNow()
    await checkpoint.flush()
    const totalHits = grantRows.value.filter(r => Boolean(r.easy) && !r.error).length
    const totalErr = grantRows.value.length - totalHits
    if (state.authAborted) {
      businessError.value = `${state.authAbortMsg}（已保存已完成进度，重新登录后可点击「重查失败项」继续）`
    }
    businessStatus.value = totalErr > 0
      ? `已拉取 EASY 办登事项：命中 ${totalHits}/${grantRows.value.length} 件，失败 ${totalErr} 件（可点击「重查失败项」）。`
      : `已拉取 EASY 办登事项：命中 ${totalHits}/${grantRows.value.length} 件，可直接导出 Excel。`
    await persistBusinessDeskSnapshot(runPresetId)
  } finally {
    businessInspecting.value = false
  }
}

const filingFailedCount = computed(
  () => filingRows.value.filter(needsFilingReinspection).length
)
const grantFailedCount = computed(
  () => grantRows.value.filter(r => Boolean(r.error) || !r.easy).length
)

function buildGrantExportConfig() {
  const rows = buildGeelyGrantExportRows(selectedGrantRows.value)
  return {
    title: '导出设置 · 「授权办登意见」表',
    exportKey: 'grant-export',
    filename: `吉利_授权办登意见_${defaultDate.replace(/-/g, '')}.xlsx`,
    columns: GEELY_GRANT_EXPORT_COLUMNS,
    rows,
  }
}

async function exportGrantExcel(): Promise<void> {
  await runDirectExport(buildGrantExportConfig())
}

function openGrantExportSettings(): void {
  openColumnExportModal(buildGrantExportConfig())
}

function buildGenericMailExportConfig() {
  const rows = buildGeelyGenericMailExportRows(selectedGenericMailRows.value)
  const label = (mailKeyword.value || '邮件清单').replace(/[\\/:*?"<>|]/g, '_')
  return {
    title: `导出设置 · 「${label}」邮件清单`,
    exportKey: `mail-viewer:${selectedBusinessPresetId.value}`,
    filename: `吉利_${label}_${defaultDate.replace(/-/g, '')}.xlsx`,
    columns: GEELY_GENERIC_MAIL_EXPORT_COLUMNS,
    rows,
  }
}

async function exportGenericMailExcel(): Promise<void> {
  await runDirectExport(buildGenericMailExportConfig())
}

function openGenericMailExportSettings(): void {
  openColumnExportModal(buildGenericMailExportConfig())
}

const filingActionableTotal = computed(
  () => filingRows.value.filter(canSyncFilingRow).length
)
const filingActionableCount = computed(
  () => filingRows.value.filter(r => r.selected && canSyncFilingRow(r)).length
)

function selectAllFilingRows(): void {
  for (const r of filingRows.value) {
    if (canSyncFilingRow(r)) r.selected = true
  }
}
function unselectAllFilingRows(): void {
  for (const r of filingRows.value) r.selected = false
}
function selectPageFilingRows(): void {
  for (const r of pagedFilingRows.value) {
    if (canSyncFilingRow(r)) r.selected = true
  }
}
function unselectPageFilingRows(): void {
  for (const r of pagedFilingRows.value) r.selected = false
}

function toggleGrantRow(index: number): void {
  const next = new Set(grantSelectedIndices.value)
  if (next.has(index)) next.delete(index)
  else next.add(index)
  grantSelectedIndices.value = next
}
function selectAllGrantRows(): void {
  grantSelectedIndices.value = new Set(grantRows.value.map((_, i) => i))
}
function unselectAllGrantRows(): void {
  grantSelectedIndices.value = new Set()
}
function selectPageGrantRows(): void {
  const next = new Set(grantSelectedIndices.value)
  for (const entry of pagedGrantRows.value) next.add(entry.index)
  grantSelectedIndices.value = next
}
function unselectPageGrantRows(): void {
  const next = new Set(grantSelectedIndices.value)
  for (const entry of pagedGrantRows.value) next.delete(entry.index)
  grantSelectedIndices.value = next
}

function toggleGenericRow(index: number): void {
  const next = new Set(genericSelectedIndices.value)
  if (next.has(index)) next.delete(index)
  else next.add(index)
  genericSelectedIndices.value = next
}
function selectAllGenericRows(): void {
  genericSelectedIndices.value = new Set(genericMailRows.value.map((_, i) => i))
}
function unselectAllGenericRows(): void {
  genericSelectedIndices.value = new Set()
}
function selectPageGenericRows(): void {
  const next = new Set(genericSelectedIndices.value)
  for (const entry of pagedGenericMailRows.value) next.add(entry.index)
  genericSelectedIndices.value = next
}
function unselectPageGenericRows(): void {
  const next = new Set(genericSelectedIndices.value)
  for (const entry of pagedGenericMailRows.value) next.delete(entry.index)
  genericSelectedIndices.value = next
}

function selectAllProposalItems(): void {
  const next = new Set(selectedIds.value)
  for (const item of filteredItems.value) {
    if (canSelectProposal(item)) next.add(item.id)
  }
  selectedIds.value = next
}
function unselectAllProposalItems(): void {
  const next = new Set(selectedIds.value)
  for (const item of filteredItems.value) next.delete(item.id)
  selectedIds.value = next
}
function selectPageProposalItems(): void {
  const next = new Set(selectedIds.value)
  for (const item of pagedItems.value) {
    if (canSelectProposal(item)) next.add(item.id)
  }
  selectedIds.value = next
}
function unselectPageProposalItems(): void {
  const next = new Set(selectedIds.value)
  for (const item of pagedItems.value) next.delete(item.id)
  selectedIds.value = next
}
const senderFilter = ref('geelyip@geely.com')
const fetchingMails = ref(false)
const fetchTargetCount = ref(0)

// 自动建案执行与表格筛选状态
const selectedIds = ref<Set<string>>(new Set())
const receipts = ref<Record<string, GeelyProposalExecutionReceipt>>({})
const runningCreate = ref(false)
const createDoneCount = ref(0)
const createTotalCount = ref(0)
const runningSubmitFlow = ref(false)
const submitFlowDone = ref(0)
const submitFlowTotal = ref(0)
const submittingItemId = ref<string | null>(null)
let submitFlowStopRequested = false
const SUBMIT_FLOW_STORAGE_KEY = 'patmail.geelyProposal.submitConfig.v1'
const submitFlowConfig = ref({
  autoSubmitAfterCreate: false,
  reviewerId: '',
  reviewerName: '',
  urgencyId: DEFAULT_EASY_FLOW_URGENCY_ID,
  remark: '',
})
const reviewerDictItems = ref<Array<{ id: string; name: string }>>([])
const reviewerSelectOptions = computed(() => {
  const opts = [
    { value: '', label: '（免审自动 END / 不指定审核人）' },
    ...reviewerDictItems.value.map(r => ({ value: r.id, label: r.name })),
  ]
  if (submitFlowConfig.value.reviewerId && !opts.some(o => o.value === submitFlowConfig.value.reviewerId)) {
    opts.push({ value: submitFlowConfig.value.reviewerId, label: submitFlowConfig.value.reviewerName || submitFlowConfig.value.reviewerId })
  }
  return opts
})
let hasSavedSubmitReviewer = false
const selectedSubmitReviewerId = computed({
  get: () => submitFlowConfig.value.reviewerId,
  set: (val: string) => {
    hasSavedSubmitReviewer = true
    submitFlowConfig.value.reviewerId = val
    const hit = reviewerDictItems.value.find(r => r.id === val)
    submitFlowConfig.value.reviewerName = hit ? hit.name : ''
  },
})
const submittableItems = computed(() =>
  items.value.filter(item => {
    const r = receipts.value[item.id]
    return r?.status === 'created' && Boolean(r.applyId) && !r.flowSubmitted && r.originState !== 'removed'
  })
)

function applyDefaultSubmitReviewer(): void {
  if (hasSavedSubmitReviewer || submitFlowConfig.value.reviewerId || !currentAccount.value) return
  const operatorId = currentAccount.value.operatorId.trim()
  const displayName = (connection.value.displayName || '').trim()
  const hit =
    reviewerDictItems.value.find(r => r.id.toLowerCase() === operatorId.toLowerCase()) ??
    (displayName ? reviewerDictItems.value.find(r => r.name.trim() === displayName) : undefined)
  if (hit) {
    submitFlowConfig.value.reviewerId = hit.id
    submitFlowConfig.value.reviewerName = hit.name
    return
  }
  if (operatorId) {
    submitFlowConfig.value.reviewerId = operatorId
    submitFlowConfig.value.reviewerName = displayName || operatorId
  }
}

async function loadSubmitReviewers(): Promise<void> {
  if (!isConnected.value || reviewerDictItems.value.length > 0) {
    applyDefaultSubmitReviewer()
    return
  }
  try {
    const res = await bridge.request({ type: MessageType.LoadDictionary, payload: { kind: 'reviewer', force: false } }).catch(() => null)
    if (res && res.type === MessageType.DictionaryResult && res.payload.ok && res.payload.data.kind === 'reviewer') {
      reviewerDictItems.value = res.payload.data.reviewers.map(r => ({ id: r.id, name: r.name }))
      if (submitFlowConfig.value.reviewerId && !submitFlowConfig.value.reviewerName) {
        const hit = reviewerDictItems.value.find(r => r.id === submitFlowConfig.value.reviewerId)
        if (hit) submitFlowConfig.value.reviewerName = hit.name
      }
      applyDefaultSubmitReviewer()
    }
  } catch {
    // non-fatal reviewer dict load
  }
}

watch(submitFlowConfig, val => {
  try {
    localStorage.setItem(SUBMIT_FLOW_STORAGE_KEY, JSON.stringify(val))
  } catch {
    // ignore storage errors
  }
}, { deep: true })

const activeTab = ref<'all' | 'ready' | 'pending_submit' | 'exists' | 'warn'>('all')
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
    await syncWalReceipts()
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
    if (resumeCursor.sender) senderFilter.value = resumeCursor.sender
  }
  const keyword = resumeCursor?.keyword || mailKeyword.value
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
      await syncWalReceipts()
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

function isFinalizedReceiptStatus(status: GeelyProposalExecutionReceipt['status'] | undefined): boolean {
  return status === 'created' || status === 'already_submitted' || status === 'pending_verification'
}

async function syncWalReceipts(): Promise<void> {
  if (!isConnected.value || items.value.length === 0) return
  const caseNumbers = Array.from(
    new Set(
      items.value
        .filter(item => !item.skip && /^JL\d{6}$/i.test(item.caseNumber.trim()))
        .map(item => item.caseNumber.trim().toUpperCase())
    )
  )
  if (!caseNumbers.length) return
  try {
    const res = await runWithStatusBackoff(() => syncGeelyWalStates(caseNumbers), {
      maxRetries: 1,
      scheduleMs: [400],
    })
    if (!res?.ok) return
    const byCase = res.receipts
    if (!byCase || Object.keys(byCase).length === 0) return

    const nextReceipts = { ...receipts.value }
    const nextSelected = new Set(selectedIds.value)
    let changed = false

    for (const item of items.value) {
      const key = item.caseNumber.trim().toUpperCase()
      const walReceipt = byCase[key]
      if (!walReceipt) continue
      const existing = nextReceipts[item.id]
      const passive = walReceipt.originState === 'unverified' || (!walReceipt.originState && walReceipt.status === 'created')
      const keepVerified = passive && existing?.applyId === walReceipt.applyId &&
        existing?.originState && existing.originState !== 'unverified' && existing.originState !== 'removed'
      const flowChanged = walReceipt.flowSubmitted !== undefined &&
        (existing?.flowSubmitted !== walReceipt.flowSubmitted || existing?.flowSubmitLabel !== walReceipt.flowSubmitLabel)
      if (keepVerified) {
        if (flowChanged && existing) {
          nextReceipts[item.id] = {
            ...existing,
            flowSubmitted: walReceipt.flowSubmitted,
            flowSubmitLabel: walReceipt.flowSubmitLabel,
          }
          changed = true
        }
      } else if (!existing || existing.status !== walReceipt.status ||
        existing.originState !== walReceipt.originState || existing.applyId !== walReceipt.applyId ||
        (walReceipt.caseVolume && !existing.caseVolume) || (walReceipt.easyOrigin && !existing.easyOrigin) ||
        flowChanged) {
        nextReceipts[item.id] = walReceipt.originState === 'removed' ? walReceipt : {
          ...walReceipt,
          steps: existing?.steps?.length ? existing.steps : walReceipt.steps,
          caseVolume: walReceipt.caseVolume || existing?.caseVolume,
          applyCaseId: walReceipt.applyCaseId || existing?.applyCaseId,
          easyOrigin: walReceipt.easyOrigin || existing?.easyOrigin,
          flowSubmitted: walReceipt.flowSubmitted ?? existing?.flowSubmitted,
          flowSubmitLabel: walReceipt.flowSubmitLabel || existing?.flowSubmitLabel,
        }
        changed = true
      }
      const effectiveReceipt = nextReceipts[item.id]
      const reconciled = reconcileItemStatus({ item, walReceipt: effectiveReceipt })
      if (item.checkStatus !== reconciled.checkStatus || item.checkMessage !== reconciled.checkMessage) {
        item.checkStatus = reconciled.checkStatus
        item.checkMessage = reconciled.checkMessage
        item.existingCount = reconciled.existingCount
        changed = true
      }
      if (isFinalizedReceiptStatus(effectiveReceipt.status)) {
        if (nextSelected.delete(item.id)) changed = true
      }
    }

    if (changed) {
      receipts.value = nextReceipts
      selectedIds.value = nextSelected
    }
  } catch {
    // Passive WAL sync should never break UI operations
  }
}

function canSelectProposal(item: GeelyProposalItem): boolean {
  return !item.skip && Boolean(item.caseNumber) && Boolean(item.patentName) &&
    item.checkStatus !== 'exists' && !isFinalizedReceiptStatus(receipts.value[item.id]?.status)
}

function syncDefaultSelection(): void {
  const next = new Set<string>()
  for (const item of items.value) {
    if (canSelectProposal(item)) next.add(item.id)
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
  if (activeBusinessMode.value !== 'proposal-create') return false
  const scope = geelyDeskScope(currentAccount.value)
  if (deskRestoredScope === scope) return false
  const formAtStart = [startDate.value, endDate.value, senderFilter.value, caseNumbersInput.value]
  try {
    const raw = await recovery.get('workflow-desk', scope)
    const snapshot = parseGeelyDeskSnapshot(raw)
    if (!snapshot || (snapshot.items.length === 0 && !snapshot.scanCursor)) return false
    if (disposed || activeBusinessMode.value !== 'proposal-create' || geelyDeskScope(currentAccount.value) !== scope ||
      scanningMails.value || fetchingMails.value || runningPreflight.value || runningCreate.value) {
      return false
    }
    loadedFromLegacyStorage = false
    try {
      localStorage.removeItem(STORAGE_KEY)
    } catch {
      // ignore
    }
    const formNow = [startDate.value, endDate.value, senderFilter.value, caseNumbersInput.value]
    if (formAtStart.every((value, index) => value === formNow[index])) {
      if (snapshot.startDate) startDate.value = snapshot.startDate
      if (snapshot.endDate) endDate.value = snapshot.endDate
      if (snapshot.senderFilter) senderFilter.value = snapshot.senderFilter
      caseNumbersInput.value = snapshot.caseNumbersInput
    }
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
    await syncWalReceipts()
    if (isConnected.value && items.value.some(item =>
      isFinalizedReceiptStatus(receipts.value[item.id]?.status) && receipts.value[item.id]?.applyId
    )) void runPreflightCheck()
    return true
  } catch {
    return false
  }
}

watch(currentAccount, next => {
  if (next) {
    applyDefaultSubmitReviewer()
    void loadSubmitReviewers()
  }
  if (
    next &&
    (items.value.length === 0 || loadedFromLegacyStorage) &&
    !scanningMails.value &&
    !fetchingMails.value &&
    !runningPreflight.value &&
    !runningCreate.value
  ) {
    void restoreDeskSnapshot()
  } else if (next && items.value.length > 0) {
    void syncWalReceipts()
  }
  if (
    next &&
    activeBusinessMode.value !== 'proposal-create' &&
    !businessScanning.value &&
    !businessInspecting.value &&
    !businessSyncing.value
  ) {
    void restoreBusinessDeskSnapshot(selectedBusinessPresetId.value)
  }
  if (next && showHistoryPanel.value) {
    void loadWalHistory()
  }
})

watch([startDate, endDate, senderFilter, selectedBusinessPresetId, customMailKeyword], () => {
  try {
    localStorage.setItem(
      PARAMS_STORAGE_KEY,
      JSON.stringify({
        startDate: startDate.value,
        endDate: endDate.value,
        senderFilter: senderFilter.value,
        selectedBusinessPresetId: selectedBusinessPresetId.value,
        customMailKeyword: customMailKeyword.value,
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
  void syncWalReceipts()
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
    const rawSubmit = localStorage.getItem(SUBMIT_FLOW_STORAGE_KEY)
    if (rawSubmit) {
      const parsed = JSON.parse(rawSubmit) as Record<string, unknown>
      if (typeof parsed.autoSubmitAfterCreate === 'boolean') submitFlowConfig.value.autoSubmitAfterCreate = parsed.autoSubmitAfterCreate
      if (typeof parsed.reviewerId === 'string' && parsed.reviewerId) {
        hasSavedSubmitReviewer = true
        submitFlowConfig.value.reviewerId = parsed.reviewerId
      }
      if (typeof parsed.reviewerName === 'string') submitFlowConfig.value.reviewerName = parsed.reviewerName
      if (typeof parsed.urgencyId === 'string' && parsed.urgencyId) submitFlowConfig.value.urgencyId = parsed.urgencyId
      if (typeof parsed.remark === 'string') submitFlowConfig.value.remark = parsed.remark
    }
  } catch {
    // ignore storage parse error
  }
  if (isConnected.value) {
    applyDefaultSubmitReviewer()
    void loadSubmitReviewers()
  }
  try {
    const rawParams = localStorage.getItem(PARAMS_STORAGE_KEY)
    if (rawParams) {
      const parsed = JSON.parse(rawParams) as Record<string, unknown>
      if (typeof parsed.startDate === 'string' && parsed.startDate) startDate.value = parsed.startDate
      if (typeof parsed.endDate === 'string' && parsed.endDate) endDate.value = parsed.endDate
      if (typeof parsed.senderFilter === 'string' && parsed.senderFilter) senderFilter.value = parsed.senderFilter
      const legacyKeyword = typeof parsed.mailKeyword === 'string' ? parsed.mailKeyword : ''
      if (typeof parsed.selectedBusinessPresetId === 'string' && parsed.selectedBusinessPresetId) {
        selectedBusinessPresetId.value = resolveGeelyBusinessPreset(parsed.selectedBusinessPresetId).id
      } else if (legacyKeyword.trim()) {
        selectedBusinessPresetId.value = resolveGeelyBusinessPreset(legacyKeyword).id
      }
      if (typeof parsed.customMailKeyword === 'string') customMailKeyword.value = parsed.customMailKeyword
      else if (selectedBusinessPresetId.value === GEELY_CUSTOM_PRESET_ID) customMailKeyword.value = legacyKeyword
    }
  } catch {
    // ignore
  }
  if (activeBusinessMode.value !== 'proposal-create') {
    void restoreBusinessDeskSnapshot(selectedBusinessPresetId.value)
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
  if (businessSyncing.value || businessInspecting.value || businessScanning.value) {
    const total = Math.max(1, businessProgress.value.total)
    const done = businessProgress.value.done
    const percent = Math.min(99, Math.max(5, Math.round((done / total) * 100)))
    return {
      visible: true,
      done,
      total,
      percent,
      eta: '',
      status: 'running',
      label: businessProgress.value.stage || activeBusinessPreset.value.label,
      summary: `已完成 ${done}/${businessProgress.value.total}`,
      detail: businessProgress.value.detail,
    }
  }
  if (runningSubmitFlow.value) {
    const total = Math.max(1, submitFlowTotal.value)
    const done = submitFlowDone.value
    const percent = Math.min(99, Math.max(5, Math.round((done / total) * 100)))
    return {
      visible: true,
      done,
      total,
      percent,
      eta: '',
      status: 'run',
      label: '吉利提案批量提审',
      summary: `已完成 ${done}/${submitFlowTotal.value} 件`,
      detail: submitFlowConfig.value.reviewerName ? `审核人：${submitFlowConfig.value.reviewerName}` : '按原站流程自动流转（免审直达 END）...',
    }
  }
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

const hasAnyActiveRows = computed(() => {
  if (activeBusinessMode.value === 'filing-sync') return filingRows.value.length > 0
  if (activeBusinessMode.value === 'grant-export') return grantRows.value.length > 0
  if (activeBusinessMode.value === 'mail-viewer') return genericMailRows.value.length > 0
  return Boolean(rawMailText.value) || items.value.length > 0
})

function clearAll(): void {
  if (activeBusinessMode.value === 'filing-sync') {
    filingRows.value = []
    filingPage.value = 1
    businessError.value = ''
    businessStatus.value = ''
    void recovery.forget('workflow-desk', geelyBusinessDeskScope(currentBusinessAccountScope(), selectedBusinessPresetId.value)).catch(() => undefined)
    return
  }
  if (activeBusinessMode.value === 'grant-export') {
    grantRows.value = []
    grantSelectedIndices.value = new Set()
    grantPage.value = 1
    businessError.value = ''
    businessStatus.value = ''
    void recovery.forget('workflow-desk', geelyBusinessDeskScope(currentBusinessAccountScope(), selectedBusinessPresetId.value)).catch(() => undefined)
    return
  }
  if (activeBusinessMode.value === 'mail-viewer') {
    genericMailRows.value = []
    genericSelectedIndices.value = new Set()
    genericPage.value = 1
    businessError.value = ''
    businessStatus.value = ''
    void recovery.forget('workflow-desk', geelyBusinessDeskScope(currentBusinessAccountScope(), selectedBusinessPresetId.value)).catch(() => undefined)
    return
  }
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
    const breaker = createStatusCircuitBreaker({ maxConsecutiveFailures: 3 })
    const pool = new PermitPool(CONCURRENCY)
    let degradedCount = 0

    let activeHits: Record<string, GeelyActiveProposalHit> = {}
    let activeProbeError = ''
    const [, resolved] = await Promise.all([
      syncWalReceipts(),
      loadLargeDictionaries(),
      runWithStatusBackoff(
        async () => {
          const reply = await probeGeelyActiveProposals(
            targets.map(t => ({ caseNumber: t.caseNumber, patentName: t.patentName }))
          )
          if (!reply.ok) throw new Error(reply.error || '在途提案查重失败')
          return reply
        },
        { maxRetries: 1, scheduleMs: [600], signal: controller.signal }
      )
        .then(probeRes => {
          if (!disposed && token === runToken && !controller.signal.aborted) {
            activeHits = probeRes.hits ?? {}
          }
        })
        .catch(err => {
          if (!disposed && token === runToken && !controller.signal.aborted) {
            activeProbeError = err instanceof Error ? err.message : String(err)
            breaker.recordFailure(err)
          }
        }),
    ])
    if (disposed || token !== runToken || controller.signal.aborted) return
    dictInfo.value = resolved

    await Promise.all(targets.map(async target => {
      const existingReceipt = receipts.value[target.id]
      const needsOriginCheck = existingReceipt?.status === 'created' ||
        (existingReceipt?.status === 'pending_verification' &&
          (Boolean(existingReceipt.applyId) || existingReceipt.originState === 'conflict'))
      if (activeProbeError && !needsOriginCheck) {
        const reconciled = reconcileItemStatus({
          item: target,
          walReceipt: existingReceipt,
          liveProbe: { ok: false, error: activeProbeError },
        })
        target.checkStatus = reconciled.checkStatus
        target.checkMessage = reconciled.checkMessage
        target.existingCount = reconciled.existingCount
        if (reconciled.degraded) degradedCount += 1
        if (!disposed && token === runToken) doneCount.value += 1
        return
      }
      if (breaker.isTripped() || controller.signal.aborted) {
        const reconciled = reconcileItemStatus({
          item: target,
          walReceipt: existingReceipt,
          liveProbe: { ok: false, error: breaker.getReason() || '状态检测已停止' },
        })
        target.checkStatus = reconciled.checkStatus
        target.checkMessage = reconciled.checkMessage
        target.existingCount = reconciled.existingCount
        if (reconciled.degraded) degradedCount += 1
        if (!disposed && token === runToken) doneCount.value += 1
        return
      }

      if (!needsOriginCheck) {
        const activeHit = activeHits[target.caseNumber.trim().toUpperCase()]
        if (activeHit) {
          if (!receipts.value[target.id]) {
            receipts.value = {
              ...receipts.value,
              [target.id]: {
                caseNumber: target.caseNumber,
                status: 'already_submitted',
                steps: [
                  {
                    name: '在途提案查重',
                    ok: true,
                    detail: `EASY 已存在（${activeHit.stageLabel}${activeHit.caseVolume ? ` · ${activeHit.caseVolume}` : ''}，apply_id=${activeHit.applyId}）`,
                  },
                ],
                finishedAt: new Date().toISOString(),
                applyId: activeHit.applyId,
                ...(activeHit.caseVolume ? { caseVolume: activeHit.caseVolume } : {}),
                activeStage: activeHit.stage,
                activeStageLabel: activeHit.stageLabel,
                flowSubmitted: activeHit.stage === 'in_review',
                ...(activeHit.stage === 'in_review' ? { flowSubmitLabel: activeHit.stageLabel } : {}),
                writeStarted: false,
                retryable: false,
              },
            }
          }
          const reconciled = reconcileItemStatus({
            item: target,
            walReceipt: receipts.value[target.id],
            liveProbe: { ok: true, total: 1, activeHit },
          })
          target.checkStatus = reconciled.checkStatus
          target.checkMessage = reconciled.checkMessage
          target.existingCount = reconciled.existingCount
          breaker.recordSuccess()
          if (!disposed && token === runToken) doneCount.value += 1
          return
        }
      }

      target.checkStatus = 'checking'
      target.checkMessage = '查重中...'
      try {
        const pacingDelay = breaker.nextDelayMs()
        if (pacingDelay > 0) {
          await abortableSleep(pacingDelay, controller.signal)
        }
        if (needsOriginCheck) {
          const verified = await pool.run(
            () => runWithStatusBackoff(async () => {
              const reply = await verifyGeelyProposal({
                item: toGeelySubmitPayload(target, resolved),
                applyId: existingReceipt?.applyId,
                expectUpload: true,
              })
              if (!reply.ok && !reply.receipt) throw new Error(reply.error)
              return reply
            }, { maxRetries: 2, scheduleMs: [600, 1500], signal: controller.signal }),
            controller.signal
          )
          if (disposed || token !== runToken || controller.signal.aborted) return
          if (verified.receipt && receipts.value[target.id] === existingReceipt) {
            const sameApply = existingReceipt?.applyId && existingReceipt.applyId === verified.receipt.applyId
            receipts.value = {
              ...receipts.value,
              [target.id]: {
                ...verified.receipt,
                flowSubmitted: verified.receipt.flowSubmitted ?? (sameApply ? existingReceipt.flowSubmitted : undefined),
                flowSubmitLabel: verified.receipt.flowSubmitLabel || (sameApply ? existingReceipt.flowSubmitLabel : undefined),
              },
            }
          }
          const reconciled = reconcileItemStatus({ item: target, walReceipt: receipts.value[target.id] })
          target.checkStatus = reconciled.checkStatus
          target.checkMessage = reconciled.checkMessage
          target.existingCount = reconciled.existingCount
          breaker.recordSuccess()
          return
        }

        const total = await pool.run(
          () =>
            runWithStatusBackoff(
              async () => {
                const res = await bridge.request({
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
                }, controller.signal)
                if (res.type === MessageType.Error) {
                  throw new Error(res.payload.message)
                }
                if (res.type !== MessageType.SearchFilesResult || !res.payload.ok) {
                  const errMsg = res.type === MessageType.SearchFilesResult && !res.payload.ok
                    ? res.payload.error.message
                    : '查重响应异常'
                  throw new Error(errMsg)
                }
                return res.payload.data.total
              },
              {
                maxRetries: 2,
                scheduleMs: [600, 1500],
                signal: controller.signal,
              }
            ),
          controller.signal
        )

        if (disposed || token !== runToken || controller.signal.aborted) return
        breaker.recordSuccess()
        const reconciled = reconcileItemStatus({
          item: target,
          walReceipt: receipts.value[target.id],
          liveProbe: { ok: true, total },
        })
        target.checkStatus = reconciled.checkStatus
        target.checkMessage = reconciled.checkMessage
        target.existingCount = reconciled.existingCount
      } catch (err) {
        if (disposed || token !== runToken) return
        const msg = breaker.isTripped()
          ? breaker.getReason()
          : err instanceof Error
            ? err.message
            : String(err)
        if (!controller.signal.aborted) {
          breaker.recordFailure(err)
          if (breaker.isTripped()) {
            controller.abort()
          }
        }
        if (needsOriginCheck && existingReceipt && receipts.value[target.id] === existingReceipt) {
          receipts.value = { ...receipts.value, [target.id]: { ...existingReceipt, originState: 'unavailable', error: msg } }
        }
        const reconciled = reconcileItemStatus({
          item: target,
          walReceipt: receipts.value[target.id],
          liveProbe: { ok: false, error: msg },
        })
        target.checkStatus = reconciled.checkStatus
        target.checkMessage = reconciled.checkMessage
        target.existingCount = reconciled.existingCount
        if (reconciled.degraded) degradedCount += 1
      } finally {
        if (!disposed && token === runToken) doneCount.value += 1
      }
    }))

    if (!disposed && token === runToken) {
      await syncWalReceipts()
      const existsCount = items.value.filter(i => i.checkStatus === 'exists').length
      const availCount = items.value.filter(i => i.checkStatus === 'available').length
      syncDefaultSelection()
      if (breaker.isTripped()) {
        errorMessage.value = `${breaker.getReason()}（已完成可用 ${availCount} 件，已存在 ${existsCount} 件，降级 ${degradedCount} 件）`
      } else {
        statusMessage.value = degradedCount > 0
          ? `字典预检与查重完成：可新建 ${availCount} 件，库中已存在 ${existsCount} 件，检测降级 ${degradedCount} 件。`
          : `字典预检与查重完成：可新建 ${availCount} 件，库中已存在 ${existsCount} 件。`
      }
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

const tablePage = ref(1)

const filteredItems = computed(() => {
  const kw = tableKeyword.value.trim().toLowerCase()
  return items.value.filter(item => {
    if (activeTab.value === 'ready' && (item.skip || item.checkStatus === 'exists')) return false
    if (activeTab.value === 'pending_submit') {
      const r = receipts.value[item.id]
      if (!(r?.status === 'created' && Boolean(r.applyId) && !r.flowSubmitted && r.originState !== 'removed')) return false
    }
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

function buildProposalExportConfig() {
  const today = new Date()
  const stamp = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
  const base = {
    title: '导出设置 · 「吉利新建提案」核对清单',
    exportKey: 'proposal-create',
    filename: `吉利新建提案核对清单_${stamp}.xlsx`,
    columns: GEELY_PROPOSAL_EXPORT_COLUMNS,
  }
  if (!items.value.length) {
    return { ...base, rows: [] as Array<Record<string, string>>, primarySheetName: '吉利建案清单', extraSheets: [] as Array<{ name: string; rows: string[][] }> }
  }
  const sheets = buildGeelyWorkbookSheets(items.value)
  const primary = sheets[0]
  if (!primary || primary.rows.length < 2) {
    return { ...base, rows: [] as Array<Record<string, string>>, primarySheetName: primary?.name || '吉利建案清单', extraSheets: [] as Array<{ name: string; rows: string[][] }>, fallbackSheets: sheets }
  }
  const headers = primary.rows[0].map(v => String(v ?? ''))
  const records = primary.rows.slice(1).map(row => {
    const rec: Record<string, string> = {}
    headers.forEach((h, i) => {
      rec[h] = String(row[i] ?? '')
    })
    return rec
  })
  const extraSheets = sheets.slice(1).map(s => ({
    name: s.name,
    rows: s.rows.map(r => r.map(v => String(v ?? ''))),
  }))
  return {
    ...base,
    rows: records,
    primarySheetName: primary.name,
    extraSheets,
  }
}

async function exportExcel(): Promise<void> {
  if (!items.value.length) return
  const cfg = buildProposalExportConfig()
  if ('fallbackSheets' in cfg && cfg.fallbackSheets) {
    downloadXlsxSheets(cfg.fallbackSheets, cfg.filename)
    return
  }
  await runDirectExport(cfg)
}

function openProposalExportSettings(): void {
  openColumnExportModal(buildProposalExportConfig())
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
  items.value.filter(item => selectedIds.value.has(item.id) && canSelectProposal(item))
)

const verifyingItemId = ref<string | null>(null)
const batchVerifying = ref(false)
const pendingVerificationItems = computed(() =>
  items.value.filter(item => receipts.value[item.id]?.status === 'pending_verification')
)

const receiptDetail = ref<{
  caseNumber: string
  item?: GeelyProposalItem
  receipt: GeelyProposalExecutionReceipt
} | null>(null)
const refreshingDetail = ref(false)
const copiedApplyId = ref(false)

const showHistoryPanel = ref(false)
const loadingHistory = ref(false)
const historyItems = ref<GeelyWalHistoryItem[]>([])
const historyFilter = ref<'all' | 'created' | 'pending_verification'>('all')
const historyKeyword = ref('')
const historyError = ref('')

async function openEasyProposal(applyId?: string, title?: string): Promise<void> {
  const cleanApplyId = (applyId || '').trim()
  if (!cleanApplyId) return
  if (!isConnected.value) {
    errorMessage.value = '请先在浏览器中登录并连接当前 EASY 账号。'
    return
  }
  errorMessage.value = ''
  try {
    const res = await openGeelyEasyProposal({
      applyId: cleanApplyId,
      title,
      caseTypeId: dictInfo.value?.patentCaseTypeId,
    })
    if (!res.ok) {
      errorMessage.value = res.error || '打开 EASY 提案页失败。'
      if (res.needsVerification) {
        if (receiptDetail.value?.caseNumber === title) await refreshReceiptDetail()
        else if (items.value.some(item => item.caseNumber === title)) await runPreflightCheck()
      }
    }
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : String(err)
  }
}

async function openEasyCase(caseId?: string, caseVolume?: string, caseNumber?: string, patentTitle?: string): Promise<void> {
  const id = (caseId || '').trim()
  if (!id) return
  if (!isConnected.value) {
    errorMessage.value = '请先在浏览器中登录并连接当前 EASY 账号。'
    return
  }
  errorMessage.value = ''
  try {
    const res = await openGeelyEasyCase({ caseId: id, caseVolume, caseNumber, patentTitle })
    if (!res.ok) errorMessage.value = res.error || '打开 EASY 案件页失败。'
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : '打开 EASY 案件页失败。'
  }
}

function receiptLabel(receipt?: GeelyProposalExecutionReceipt): string {
  if (!receipt) return '待执行'
  switch (receipt.originState) {
    case 'unverified': return '待原站核验'
    case 'partial': return '原站部分完成'
    case 'removed': return '原站已删除'
    case 'conflict': return '同文号仍存在'
    case 'unavailable': return '原站核验失败'
  }
  if (receipt.status === 'created') {
    if (receipt.flowSubmitted) {
      return '已提审 · ' + (receipt.caseVolume || receipt.flowSubmitLabel || '完成')
    }
    return '已建案未提审' + (receipt.caseVolume ? ' · ' + receipt.caseVolume : '')
  }
  if (receipt.status === 'already_submitted') return '已存在/已提交'
  if (receipt.status === 'pending_verification') return '待核验'
  return receipt.confirmedAbsent ? '原站已删除' : '上次建案失败'
}

function syntheticSubmitPayload(caseNumber: string): GeelyProposalSubmitPayload {
  return {
    caseNumber,
    patentName: caseNumber,
    patentType: '发明',
    applyTypeId: '',
    engineer: { name: '', phone: '', email: '' },
    technical: { name: '', phone: '', email: '' },
    inventorNames: [],
    applicantName: '浙江吉利控股集团有限公司',
    resolvedAgent: '',
    procMode: { allocate: false, procName: '不分配' },
    dueDate: '',
    remark: '',
  }
}

function formatReceiptTime(iso?: string): string {
  if (!iso) return '—'
  const ms = Date.parse(iso)
  if (Number.isNaN(ms)) return iso
  return new Date(ms).toLocaleString('zh-CN', { hour12: false })
}

function openReceiptDetail(item: GeelyProposalItem | undefined, receipt: GeelyProposalExecutionReceipt): void {
  copiedApplyId.value = false
  receiptDetail.value = {
    caseNumber: receipt.caseNumber || item?.caseNumber || '',
    item,
    receipt,
  }
}

async function copyApplyId(applyId?: string): Promise<void> {
  if (!applyId) return
  try {
    await navigator.clipboard.writeText(applyId)
    copiedApplyId.value = true
    setTimeout(() => {
      copiedApplyId.value = false
    }, 1500)
  } catch {
    // ignore clipboard errors
  }
}

async function refreshReceiptDetail(): Promise<void> {
  const detail = receiptDetail.value
  if (!detail || refreshingDetail.value) return
  if (!isConnected.value) {
    errorMessage.value = '请先在浏览器中登录并连接当前 EASY 账号。'
    return
  }
  refreshingDetail.value = true
  errorMessage.value = ''
  try {
    const payload = detail.item
      ? toGeelySubmitPayload(detail.item, dictInfo.value)
      : syntheticSubmitPayload(detail.caseNumber)
    const res = await runWithStatusBackoff(
      () =>
        verifyGeelyProposal({
          item: payload,
          applyId: detail.receipt.applyId,
          expectUpload: true,
        }),
      { maxRetries: 2, scheduleMs: [600, 1500] }
    )
    if (res.receipt) {
      receiptDetail.value = { ...detail, receipt: res.receipt }
      const matchedItem =
        detail.item ??
        items.value.find(i => i.caseNumber.trim().toUpperCase() === detail.caseNumber.trim().toUpperCase())
      if (matchedItem) {
        receipts.value = { ...receipts.value, [matchedItem.id]: res.receipt }
        const reconciled = reconcileItemStatus({ item: matchedItem, walReceipt: res.receipt })
        matchedItem.checkStatus = reconciled.checkStatus
        matchedItem.checkMessage = reconciled.checkMessage
        matchedItem.existingCount = reconciled.existingCount
        if (isFinalizedReceiptStatus(res.receipt.status)) {
          const nextSel = new Set(selectedIds.value)
          nextSel.delete(matchedItem.id)
          selectedIds.value = nextSel
        } else {
          syncDefaultSelection()
        }
        await persistDeskSnapshot()
      }
      if (showHistoryPanel.value) {
        void loadWalHistory()
      }
    }
    if (!res.ok && !res.receipt) {
      const error = res.error || '刷新服务端回执失败。'
      const receipt: GeelyProposalExecutionReceipt = { ...detail.receipt, originState: 'unavailable', error }
      receiptDetail.value = { ...detail, receipt }
      if (detail.item) receipts.value = { ...receipts.value, [detail.item.id]: receipt }
      errorMessage.value = error
    }
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : String(err)
  } finally {
    refreshingDetail.value = false
  }
}

const historyPage = ref(1)
const filteredHistoryItems = computed(() => {
  const kw = historyKeyword.value.trim().toLowerCase()
  return historyItems.value.filter(entry => {
    if (historyFilter.value !== 'all' && entry.status !== historyFilter.value) return false
    if (!kw) return true
    return (
      entry.caseNumber.toLowerCase().includes(kw) ||
      (entry.caseVolume ?? '').toLowerCase().includes(kw) ||
      (entry.applyId ?? '').toLowerCase().includes(kw)
    )
  })
})
const totalHistoryPages = computed(() => Math.max(1, Math.ceil(filteredHistoryItems.value.length / TABLE_PAGE_SIZE)))
const pagedHistoryItems = computed(() => {
  const safePage = Math.min(Math.max(1, historyPage.value), totalHistoryPages.value)
  const start = (safePage - 1) * TABLE_PAGE_SIZE
  return filteredHistoryItems.value.slice(start, start + TABLE_PAGE_SIZE)
})
watch([historyFilter, historyKeyword], () => {
  historyPage.value = 1
})
watch(totalHistoryPages, maxPage => {
  if (historyPage.value > maxPage) historyPage.value = maxPage
})

async function loadWalHistory(): Promise<void> {
  if (loadingHistory.value) return
  if (!isConnected.value) {
    historyItems.value = []
    historyError.value = '请先连接已登录的 EASY 账号后再查看建案历史。'
    return
  }
  loadingHistory.value = true
  historyError.value = ''
  try {
    const res = await runWithStatusBackoff(() => listGeelyWalHistory(), {
      maxRetries: 1,
      scheduleMs: [400],
    })
    if (!res?.ok) {
      historyError.value = res?.error || '读取建案历史失败。'
      return
    }
    historyItems.value = res.items
  } catch (err) {
    historyError.value = err instanceof Error ? err.message : String(err)
  } finally {
    loadingHistory.value = false
  }
}

function toggleHistoryPanel(): void {
  showHistoryPanel.value = !showHistoryPanel.value
  if (showHistoryPanel.value) {
    void loadWalHistory()
  }
}

function openHistoryReceiptDetail(entry: GeelyWalHistoryItem): void {
  const matchedItem = items.value.find(
    i => i.caseNumber.trim().toUpperCase() === entry.caseNumber.trim().toUpperCase()
  )
  const existing = matchedItem ? receipts.value[matchedItem.id] : undefined
  const receipt: GeelyProposalExecutionReceipt = existing ?? {
    caseNumber: entry.caseNumber,
    status: entry.status,
    steps: entry.lastStep
      ? [{ name: entry.lastStep, ok: entry.status === 'created', detail: entry.caseVolume || entry.applyId }]
      : [],
    finishedAt: entry.updatedAt,
    applyId: entry.applyId,
    applyCaseId: entry.applyCaseId,
    caseVolume: entry.caseVolume,
    easyOrigin: entry.easyOrigin,
    writeStarted: true,
    retryable: false,
    canResume: entry.status === 'pending_verification',
  }
  openReceiptDetail(matchedItem, receipt)
}

function formatReceiptTooltip(receipt: GeelyProposalExecutionReceipt): string {
  const parts: string[] = []
  if (receipt.applyId) parts.push(`apply_id=${receipt.applyId}`)
  if (receipt.caseVolume) parts.push(`案卷号=${receipt.caseVolume}`)
  if (receipt.missingSteps?.length) parts.push(`待补步骤=${receipt.missingSteps.join('、')}`)
  if (receipt.failedStep) parts.push(`失败步骤=${receipt.failedStep}`)
  const stepSummary = receipt.steps.map(s => `${s.name}:${s.ok ? '成功' : '失败'}`).join(' | ')
  if (stepSummary) parts.push(stepSummary)
  if (receipt.error) parts.push(receipt.error)
  return parts.join('\n')
}

async function verifyPendingItem(item: GeelyProposalItem): Promise<void> {
  if (verifyingItemId.value || runningCreate.value || batchVerifying.value) return
  if (!isConnected.value) {
    errorMessage.value = '请先在浏览器中登录并连接当前 EASY 账号。'
    return
  }
  errorMessage.value = ''
  statusMessage.value = ''
  verifyingItemId.value = item.id
  try {
    const prevReceipt = receipts.value[item.id]
    const res = await verifyGeelyProposal({
      item: toGeelySubmitPayload(item, dictInfo.value),
      applyId: prevReceipt?.applyId,
      expectUpload: true,
    })
    if (res.receipt) {
      receipts.value = { ...receipts.value, [item.id]: res.receipt }
      const reconciled = reconcileItemStatus({ item, walReceipt: res.receipt })
      item.checkStatus = reconciled.checkStatus
      item.checkMessage = reconciled.checkMessage
      item.existingCount = reconciled.existingCount
      if (isFinalizedReceiptStatus(res.receipt.status)) {
        const nextSel = new Set(selectedIds.value)
        nextSel.delete(item.id)
        selectedIds.value = nextSel
      } else {
        syncDefaultSelection()
      }
    }
    if (res.ok && res.receipt?.status === 'created') {
      statusMessage.value = `${item.caseNumber} 回执核验通过：已确认在 EASY 建案成功${res.receipt.caseVolume ? `（${res.receipt.caseVolume}）` : ''}。`
    } else {
      errorMessage.value = (!res.ok ? res.error : '') || res.receipt?.error || '核验未通过'
    }
    await persistDeskSnapshot()
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : String(err)
  } finally {
    verifyingItemId.value = null
  }
}

async function verifyAllPendingItems(): Promise<void> {
  const targets = pendingVerificationItems.value
  if (!targets.length || batchVerifying.value || runningCreate.value) return
  if (!isConnected.value) {
    errorMessage.value = '请先在浏览器中登录并连接当前 EASY 账号。'
    return
  }
  errorMessage.value = ''
  statusMessage.value = ''
  batchVerifying.value = true
  let confirmedCount = 0
  let partialCount = 0
  let unlockedCount = 0
  const breaker = createStatusCircuitBreaker({ maxConsecutiveFailures: 3 })
  try {
    for (const item of targets) {
      if (disposed || breaker.isTripped()) break
      const pacingDelay = breaker.nextDelayMs()
      if (pacingDelay > 0) {
        await abortableSleep(pacingDelay)
      }
      const prevReceipt = receipts.value[item.id]
      try {
        const res = await runWithStatusBackoff(
          async () => {
            const reply = await verifyGeelyProposal({
              item: toGeelySubmitPayload(item, dictInfo.value),
              applyId: prevReceipt?.applyId,
              expectUpload: true,
            })
            if (!reply.ok && !reply.receipt) {
              throw new Error(reply.error || 'EASY 核验请求失败')
            }
            return reply
          },
          { maxRetries: 2, scheduleMs: [600, 1500] }
        )
        breaker.recordSuccess()
        if (res.receipt) {
          receipts.value = { ...receipts.value, [item.id]: res.receipt }
          const reconciled = reconcileItemStatus({ item, walReceipt: res.receipt })
          item.checkStatus = reconciled.checkStatus
          item.checkMessage = reconciled.checkMessage
          item.existingCount = reconciled.existingCount
          if (res.receipt.status === 'created') confirmedCount += 1
          else if (res.receipt.status === 'pending_verification') partialCount += 1
          else if (res.receipt.status === 'failed') unlockedCount += 1
        }
        await persistDeskSnapshot()
      } catch (err) {
        breaker.recordFailure(err)
        if (breaker.isTripped()) break
      }
    }
    syncDefaultSelection()
    if (breaker.isTripped()) {
      errorMessage.value = `${breaker.getReason()}（已核验：确认成功 ${confirmedCount} 件，待续传 ${partialCount} 件，解除锁定 ${unlockedCount} 件）`
    } else {
      statusMessage.value = `待核验批量核对完成：确认成功 ${confirmedCount} 件，待断点续传 ${partialCount} 件，已解除锁定 ${unlockedCount} 件。`
    }
    await persistDeskSnapshot()
    if (showHistoryPanel.value) {
      void loadWalHistory()
    }
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : String(err)
  } finally {
    batchVerifying.value = false
  }
}

async function warnMultipleInventors(
  entries: Array<{ caseNumber: string; notices: GeelyMultipleInventorNotice[] }>
): Promise<void> {
  const payload = buildInventorAlertDialogPayload(entries)
  if (!payload) return
  await confirmDialog({
    title: payload.title,
    message: payload.message,
    table: {
      headers: payload.headers,
      rows: payload.rows,
    },
    confirmLabel: '知道了',
    cancelLabel: '',
    warn: true,
  })
}

async function resumePendingItem(item: GeelyProposalItem): Promise<void> {
  if (verifyingItemId.value || runningCreate.value || batchVerifying.value) return
  errorMessage.value = ''
  statusMessage.value = ''
  if (!writeSwitchOpen.value) {
    errorMessage.value = '写开关已关闭，请先在系统设置打开「写开关」后再执行断点续传。'
    return
  }
  if (!isConnected.value) {
    errorMessage.value = '请先在浏览器中登录并连接当前 EASY 账号。'
    return
  }
  const prevReceipt = receipts.value[item.id]
  const uploadPayload = buildGeelyDisclosureUploadPayload([item])
  const confirmed = await confirmDialog({
    title: `确认对 ${item.caseNumber} 执行断点续传？`,
    message: [
      `目标站点：${connectedText.value}`,
      `已有 apply_id：${prevReceipt?.applyId || '自动从 WAL 读取'}`,
      prevReceipt?.missingSteps?.length ? `待补全步骤：${prevReceipt.missingSteps.join('、')}` : '将先核验 EASY 已有进度，仅补全缺失步骤，不重复建案。',
    ].join('\n'),
    confirmLabel: '开始断点续传',
  })
  if (!confirmed) return

  verifyingItemId.value = item.id
  let resumedNotices: GeelyMultipleInventorNotice[] = []
  try {
    const submitPayload = toGeelySubmitPayload(item, dictInfo.value)
    let res = await resumeGeelyProposal({
      item: submitPayload,
      applyId: prevReceipt?.applyId,
      uploadFile: uploadPayload,
    })
    for (let resumeTry = 0; resumeTry < 2; resumeTry += 1) {
      const errText = (!res.ok ? res.error : '') || res.receipt?.error || ''
      if (res.ok || classifyStatusError(errText) !== 'transient' || disposed) break
      statusMessage.value = `${item.caseNumber} 断点续传遇到瞬时异常（${errText.slice(0, 40)}），正在自动重试第 ${resumeTry + 1} 次…`
      await abortableSleep(1500 * (resumeTry + 1))
      res = await resumeGeelyProposal({
        item: submitPayload,
        applyId: res.receipt?.applyId ?? prevReceipt?.applyId,
        uploadFile: uploadPayload,
      })
    }
    if (res.receipt) {
      resumedNotices = res.receipt.multipleInventorNotices ?? []
      receipts.value = { ...receipts.value, [item.id]: res.receipt }
      const reconciled = reconcileItemStatus({ item, walReceipt: res.receipt })
      item.checkStatus = reconciled.checkStatus
      item.checkMessage = reconciled.checkMessage
      item.existingCount = reconciled.existingCount
      if (receiptDetail.value?.caseNumber === item.caseNumber) {
        receiptDetail.value = { ...receiptDetail.value, receipt: res.receipt }
      }
    }
    if (res.ok && res.receipt?.status === 'created') {
      const nextSel = new Set(selectedIds.value)
      nextSel.delete(item.id)
      selectedIds.value = nextSel
      statusMessage.value = `${item.caseNumber} 断点续传完成：已在 EASY 确认建案成功${res.receipt.caseVolume ? `（${res.receipt.caseVolume}）` : ''}。`
    } else {
      errorMessage.value = (!res.ok ? res.error : '') || res.receipt?.error || '断点续传未完成'
    }
    await persistDeskSnapshot()
    if (showHistoryPanel.value) {
      void loadWalHistory()
    }
  } catch (err) {
    await syncWalReceipts()
    errorMessage.value = err instanceof Error ? err.message : String(err)
  } finally {
    verifyingItemId.value = null
  }
  if (resumedNotices.length > 0 && !disposed) {
    await warnMultipleInventors([{ caseNumber: item.caseNumber, notices: resumedNotices }])
  }
}

async function submitSingleProposalFlow(
  item: GeelyProposalItem,
  opts: { silent?: boolean } = {}
): Promise<{ ok: boolean; error?: string }> {
  const prev = receipts.value[item.id]
  if (!prev?.applyId) {
    const error = '缺少 apply_id，无法提审。'
    if (!opts.silent) errorMessage.value = error
    return { ok: false, error }
  }
  if (!writeSwitchOpen.value) {
    const error = '写开关已关闭，请先开启写开关后再提审。'
    if (!opts.silent) errorMessage.value = error
    return { ok: false, error }
  }
  submittingItemId.value = item.id
  try {
    const res = await submitGeelyProposalFlow({
      caseNumber: item.caseNumber,
      applyId: prev.applyId,
      options: {
        reviewerId: submitFlowConfig.value.reviewerId,
        reviewerName: submitFlowConfig.value.reviewerName,
        urgencyId: submitFlowConfig.value.urgencyId,
        remark: submitFlowConfig.value.remark,
      },
    })
    if (res.ok && res.submitted) {
      receipts.value = {
        ...receipts.value,
        [item.id]: {
          ...prev,
          flowSubmitted: true,
          flowSubmitLabel: res.nodeLabel || '已提审',
          steps: [...(prev.steps ?? []), ...(res.steps ?? [])],
        },
      }
      await persistDeskSnapshot()
      if (!opts.silent) {
        errorMessage.value = ''
        statusMessage.value = `${item.caseNumber} 提审完成：${res.nodeLabel || '已提审'}`
      }
      return { ok: true }
    }
    const err = res.error || '提审未完成。'
    if (!opts.silent) errorMessage.value = `${item.caseNumber} 提审失败：${err}`
    return { ok: false, error: err }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (!opts.silent) errorMessage.value = `${item.caseNumber} 提审异常：${msg}`
    return { ok: false, error: msg }
  } finally {
    submittingItemId.value = null
  }
}

function stopBatchSubmitProposals(): void {
  submitFlowStopRequested = true
}

async function runBatchSubmitProposals(): Promise<void> {
  if (runningSubmitFlow.value || runningCreate.value || runningPreflight.value) return
  errorMessage.value = ''
  statusMessage.value = ''
  if (!writeSwitchOpen.value) {
    errorMessage.value = '写开关已关闭，请先在系统设置打开「写开关」后再执行提审。'
    return
  }
  const targets = submittableItems.value
  if (!targets.length) {
    errorMessage.value = '当前没有可提审的已建案提案。'
    return
  }
  const urgencyLabel = formatEasyFlowUrgencyLabel(submitFlowConfig.value.urgencyId)
  const confirmed = await confirmDialog({
    title: `确认一键提审所有 ${targets.length} 件已建案吉利提案？`,
    message: `审核人：${submitFlowConfig.value.reviewerName || '免审自动 END / 不指定'}\n紧急程度：${urgencyLabel}\n提审备注：${submitFlowConfig.value.remark || '（无）'}`,
    confirmLabel: '一键提审所有',
  })
  if (!confirmed) return

  runningSubmitFlow.value = true
  submitFlowStopRequested = false
  submitFlowDone.value = 0
  submitFlowTotal.value = targets.length
  let okCount = 0
  let failCount = 0
  let lastError = ''
  try {
    for (const item of targets) {
      if (disposed || submitFlowStopRequested) break
      const res = await submitSingleProposalFlow(item, { silent: true })
      if (res.ok) okCount += 1
      else {
        failCount += 1
        lastError = res.error || lastError
        if (/登录态已失效|未连接|写开关已关闭/.test(res.error || '')) break
      }
      submitFlowDone.value += 1
    }
    if (failCount > 0 && lastError) {
      errorMessage.value = `批量提审完成：成功 ${okCount} 件，失败 ${failCount} 件（${lastError}）`
    } else {
      statusMessage.value = submitFlowStopRequested
        ? `已停止提审：成功 ${okCount} 件，失败 ${failCount} 件。`
        : `吉利提案批量提审完成：成功 ${okCount} 件，失败 ${failCount} 件。`
    }
  } finally {
    runningSubmitFlow.value = false
  }
}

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
  let consecutiveFailures = 0
  let circuitBreakReason = ''
  const multiInventorEntries: Array<{ caseNumber: string; notices: GeelyMultipleInventorNotice[] }> = []
  try {
    for (const item of targets) {
      if (disposed || createStopRequested) break
      const submitPayload = toGeelySubmitPayload(item, dictInfo.value)
      let itemError = ''
      const runAutoResume = async (
        initialRes: Awaited<ReturnType<typeof executeGeelyProposal>>
      ): Promise<Awaited<ReturnType<typeof executeGeelyProposal>>> => {
        let current = initialRes
        for (let resumeTry = 0; resumeTry < 2; resumeTry += 1) {
          const pendingReceipt = current.receipt
          const errText = (!current.ok ? current.error : '') || pendingReceipt?.error || ''
          if (
            current.ok ||
            pendingReceipt?.status !== 'pending_verification' ||
            !pendingReceipt.applyId ||
            classifyStatusError(errText) !== 'transient' ||
            createStopRequested ||
            disposed
          ) {
            break
          }
          statusMessage.value = `${item.caseNumber} 写入中断（${errText.slice(0, 40)}），正在自动续传第 ${resumeTry + 1} 次…`
          await abortableSleep(1500 * (resumeTry + 1))
          current = await resumeGeelyProposal({
            item: submitPayload,
            applyId: pendingReceipt.applyId,
            uploadFile: uploadPayload,
          })
        }
        return current
      }

      const applyItemReceipt = (receipt: GeelyProposalExecutionReceipt): void => {
        if (receipt.multipleInventorNotices?.length) {
          const existingIdx = multiInventorEntries.findIndex(e => e.caseNumber === item.caseNumber)
          const entry = { caseNumber: item.caseNumber, notices: receipt.multipleInventorNotices }
          if (existingIdx >= 0) multiInventorEntries[existingIdx] = entry
          else multiInventorEntries.push(entry)
        }
        receipts.value = { ...receipts.value, [item.id]: receipt }
        const reconciled = reconcileItemStatus({ item, walReceipt: receipt })
        item.checkStatus = reconciled.checkStatus
        item.checkMessage = reconciled.checkMessage
        item.existingCount = reconciled.existingCount
        if (isFinalizedReceiptStatus(receipt.status)) {
          const nextSel = new Set(selectedIds.value)
          nextSel.delete(item.id)
          selectedIds.value = nextSel
        }
      }

      try {
        let res = await executeGeelyProposal({
          item: submitPayload,
          uploadFile: uploadPayload,
        })
        // 容灾 1：写入尚未开始但预检/网络遇到瞬时错误时，自动重试 executeGeelyProposal 最多 2 次
        for (let preTry = 0; preTry < 2; preTry += 1) {
          const errText = (!res.ok ? res.error : '') || res.receipt?.error || ''
          if (
            res.ok ||
            res.receipt?.status !== 'failed' ||
            res.receipt.retryable === false ||
            classifyStatusError(errText) !== 'transient' ||
            createStopRequested ||
            disposed
          ) {
            break
          }
          statusMessage.value = `${item.caseNumber} 预检/连接瞬时异常（${errText.slice(0, 40)}），正在自动重试第 ${preTry + 1} 次…`
          await abortableSleep(1200 * (preTry + 1))
          res = await executeGeelyProposal({
            item: submitPayload,
            uploadFile: uploadPayload,
          })
        }
        // 容灾 2：写入已开始但因瞬时错误中断时，自动“核验→断点续传”最多 2 次（续传只补缺失步骤，不重复建案）
        res = await runAutoResume(res)
        if (res.receipt) {
          applyItemReceipt(res.receipt)
        }
        if (res.ok && res.receipt?.status === 'created') {
          success += 1
          consecutiveFailures = 0
          if (submitFlowConfig.value.autoSubmitAfterCreate && res.receipt.applyId && !createStopRequested && !disposed) {
            const subRes = await submitSingleProposalFlow(item, { silent: true })
            if (!subRes.ok && subRes.error) {
              statusMessage.value = `${item.caseNumber} 建案成功，但自动提审失败：${subRes.error}`
            }
          }
        } else {
          failed += 1
          consecutiveFailures += 1
          itemError = (!res.ok ? res.error : '') || res.receipt?.error || ''
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        itemError = msg
        // 容灾 3：SW 通道异常（如 port closed）前先同步 WAL，避免丢失已发起写入的 applyId
        await syncWalReceipts()
        const syncedReceipt = receipts.value[item.id]
        if (syncedReceipt?.status === 'pending_verification' && syncedReceipt.applyId) {
          try {
            const resumed = await runAutoResume({ ok: false, error: msg, receipt: { ...syncedReceipt, error: msg } })
            if (resumed.receipt) {
              applyItemReceipt(resumed.receipt)
            }
            if (resumed.ok && resumed.receipt?.status === 'created') {
              success += 1
              consecutiveFailures = 0
              itemError = ''
            } else {
              failed += 1
              consecutiveFailures += 1
              itemError = (!resumed.ok ? resumed.error : '') || resumed.receipt?.error || msg
            }
          } catch (resumeErr) {
            failed += 1
            consecutiveFailures += 1
            itemError = resumeErr instanceof Error ? resumeErr.message : String(resumeErr)
          }
        } else {
          failed += 1
          consecutiveFailures += 1
          if (!syncedReceipt || syncedReceipt.status === 'failed') {
            applyItemReceipt({
              caseNumber: item.caseNumber,
              status: 'failed',
              steps: [],
              finishedAt: new Date().toISOString(),
              error: msg,
              retryable: true,
            })
          }
        }
      }
      createDoneCount.value += 1
      await persistDeskSnapshot()

      if (/登录态已失效|未连接/.test(itemError)) {
        circuitBreakReason = '检测到 EASY 登录态失效或断开连接，已熔断停止后续建案。'
        break
      }
      if (/写开关已关闭/.test(itemError)) {
        circuitBreakReason = '检测到写开关已关闭，已熔断停止后续建案。'
        break
      }
      if (consecutiveFailures >= 3) {
        circuitBreakReason = '连续 3 件建案失败，已触发保护性熔断停止后续建案，请核对回执与 EASY 状态。'
        break
      }
    }
    if (circuitBreakReason) {
      errorMessage.value = `${circuitBreakReason}（已完成：成功 ${success} 件，失败 ${failed} 件）`
    } else {
      statusMessage.value = createStopRequested
        ? `已停止建案：成功 ${success} 件，失败 ${failed} 件。`
        : `吉利自动建案结束：成功 ${success} 件，失败 ${failed} 件。`
    }
  } finally {
    if (items.value.length > 0) {
      await persistDeskSnapshot()
    }
    runningCreate.value = false
  }
  if (multiInventorEntries.length > 0 && !disposed) {
    await warnMultipleInventors(multiInventorEntries)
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
        <button
          type="button"
          class="ghost geely-btn-sm"
          @click="toggleHistoryPanel"
        >
          {{ showHistoryPanel ? '收起建案历史' : `建案历史${historyItems.length ? ` (${historyItems.length})` : ''}` }}
        </button>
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
            :disabled="runningPreflight || businessBusy || !hasAnyActiveRows"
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
          <div class="geely-field geely-field-select">
            <span>企业邮标签页</span>
            <div class="geely-tab-row">
              <ThemeSelect
                v-model="selectedExmailTabValue"
                :options="exmailTabOptions"
                :disabled="fetchingMails || scanningMails || businessScanning || runningCreate"
                aria-label="企业邮标签页"
              />
              <button
                type="button"
                class="ghost geely-btn-sm geely-refresh-btn"
                :disabled="fetchingMails || scanningMails || businessScanning"
                title="刷新企业邮标签页列表"
                @click="refreshExmailTabs(false)"
              >
                刷新
              </button>
            </div>
          </div>
          <label class="geely-field geely-field-business">
            <span>业务场景 / 主题关键词</span>
            <ThemeSelect
              :model-value="selectedBusinessPresetId"
              :options="businessPresetOptions"
              :disabled="fetchingMails || scanningMails || runningPreflight || businessBusy || runningCreate"
              aria-label="业务场景与主题关键词"
              @update:model-value="selectBusinessPreset"
            />
          </label>
          <label v-if="selectedBusinessPresetId === GEELY_CUSTOM_PRESET_ID" class="geely-field">
            <span>自定义关键词</span>
            <input
              v-model="customMailKeyword"
              type="text"
              class="geely-input"
              placeholder="输入邮件主题关键词"
              :disabled="businessScanning"
            >
          </label>
          <label class="geely-field">
            <span>发件人过滤</span>
            <input v-model="senderFilter" type="text" class="geely-input" :disabled="fetchingMails || scanningMails || businessScanning || runningCreate">
          </label>
          <label class="geely-field geely-date-field">
            <span>开始日期</span>
            <WDatePicker v-model="startDate" :max="endDate" :disabled="fetchingMails || scanningMails || businessScanning || runningCreate" />
          </label>
          <label class="geely-field geely-date-field">
            <span>截止日期</span>
            <WDatePicker v-model="endDate" :min="startDate" :disabled="fetchingMails || scanningMails || businessScanning || runningCreate" />
          </label>
        </div>

        <p class="geely-mode-hint">
          <span class="geely-pill tone-pink">{{ activeBusinessPreset.modeBadge }}</span>
          <span>{{ activeBusinessPreset.description }}</span>
        </p>

        <div class="geely-fetch-row">
          <textarea
            v-model="activeCaseNumbersInput"
            class="geely-case-box"
            rows="2"
            :placeholder="activeBusinessMode === 'proposal-create'
              ? '输入待抓取文号（如 JL264960、JL264936，支持换行/逗号/空格分隔），或直接点击右侧「一键扫描国内待立案」自动识别近期国内委案...'
              : '可选：指定客户文号（如 JL263922、JL262356），留空则按日期范围与主题关键词自动扫描企业邮...'"
            :disabled="fetchingMails || scanningMails || businessScanning || runningCreate"
          />
          <template v-if="activeBusinessMode === 'proposal-create'">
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
          </template>
          <template v-else>
            <button
              type="button"
              class="solid geely-btn"
              :disabled="businessBusy"
              @click="scanAndLoadBusinessMails"
            >
              {{ businessScanning ? '正在抓取邮件…' : `抓取「${activeBusinessPreset.modeBadge}」邮件` }}
            </button>
          </template>
        </div>
      </div>

      <!-- 多业务面板：代理机构递交 -->
      <div v-if="activeBusinessMode === 'filing-sync'" class="geely-biz-panel">
        <div class="geely-bottom-actions">
          <div class="geely-actions">
            <button
              type="button"
              class="ghost geely-btn"
              :disabled="businessBusy || filingRows.length === 0"
              @click="inspectAllFilingRows()"
            >
              {{ businessInspecting ? '正在查案比对…' : `查案并比对原站差异 (${filingRows.length})` }}
            </button>
            <button
              v-if="filingFailedCount > 0"
              type="button"
              class="ghost geely-btn"
              :disabled="businessBusy"
              @click="inspectAllFilingRows(true)"
            >
              重查失败项 ({{ filingFailedCount }})
            </button>
            <button
              type="button"
              class="ghost geely-btn"
              :disabled="filingRows.length === 0"
              @click="exportFilingExcel"
            >
              导出核对表 (.xlsx)
            </button>
            <button
              type="button"
              class="ghost geely-btn"
              @click="openFilingExportSettings"
            >
              导出设置
            </button>
          </div>
          <div class="geely-actions">
            <button
              type="button"
              class="solid geely-btn"
              :disabled="businessBusy || filingActionableCount === 0"
              @click="syncSelectedFilingRows"
            >
              {{ businessSyncing ? '正在智能回填…' : `一键智能回填 EASY (${filingActionableCount})` }}
            </button>
          </div>
        </div>
        <p v-if="businessError" class="geely-msg geely-msg-err">{{ businessError }}</p>
        <p v-if="businessStatus" class="geely-msg geely-msg-info">{{ businessStatus }}</p>
        <div v-if="filingRows.length > 0" class="geely-select-bar">
          <div class="geely-select-actions">
            <button type="button" class="geely-select-btn" :disabled="businessSyncing" @click="selectAllFilingRows">勾选所有</button>
            <button type="button" class="geely-select-btn" :disabled="businessSyncing" @click="unselectAllFilingRows">取消勾选所有</button>
            <button type="button" class="geely-select-btn" :disabled="businessSyncing" @click="selectPageFilingRows">勾选本页</button>
            <button type="button" class="geely-select-btn" :disabled="businessSyncing" @click="unselectPageFilingRows">取消勾选本页</button>
          </div>
          <span class="geely-select-meta">已选 {{ filingActionableCount }} / 可回填 {{ filingActionableTotal }} 条（共 {{ filingRows.length }} 条）</span>
        </div>
        <div v-if="filingRows.length > 0" ref="filingTableHost" class="geely-biz-table-wrap">
          <table class="geely-table geely-single-line-table" :style="filingTableStyle">
            <colgroup>
              <col v-for="(w, i) in filingColWidths" :key="i" :style="{ width: w + 'px' }">
            </colgroup>
            <thead>
              <tr>
                <th>选</th>
                <th>客户文号</th>
                <th>我方文号</th>
                <th>专利名称</th>
                <th>类型</th>
                <th>公开/实审/费减</th>
                <th>申请人/发明人</th>
                <th>原站差异</th>
                <th>状态回执</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(row, idx) in pagedFilingRows" :key="row.uid || (row.mail.caseNumber + ':' + row.mail.subject + ':' + idx)">
                <td>
                  <input
                    v-model="row.selected"
                    type="checkbox"
                    :disabled="!canSyncFilingRow(row) || businessSyncing"
                    v-hint="!row.diff ? '请先查案比对原站差异' : row.receipt?.status === 'pending_verification' ? '回查上次写入并继续同步' : !row.diff.hasActionableChanges ? '当前与原站已一致，无需回填' : ''"
                  >
                </td>
                <td class="col-no-clip" v-hint.clip="row.mail.caseNumber"><strong>{{ row.mail.caseNumber }}</strong></td>
                <td class="geely-muted col-no-clip" v-hint.clip="row.easy?.caseVolume || '未查案'">{{ row.easy?.caseVolume || '未查案' }}</td>
                <td v-hint.clip="row.mail.patentName || '-'">{{ row.mail.patentName || '-' }}</td>
                <td v-hint.clip="row.mail.patentType || '-'">{{ row.mail.patentType || '-' }}</td>
                <td v-hint.clip="filingKeyFlagsText(row)">{{ filingKeyFlagsText(row) }}</td>
                <td v-hint.clip="filingPartiesText(row)">{{ filingPartiesText(row) }}</td>
                <td v-hint.clip="filingDiffText(row)">
                  <span v-if="row.error" class="geely-pill tone-pink">{{ row.error }}</span>
                  <span v-else-if="!row.diff" class="geely-muted">待查案比对</span>
                  <span v-else-if="row.diff.summaryTags.length === 0" class="geely-pill tone-mint">已一致</span>
                  <span v-else class="geely-pill tone-lavender">{{ row.diff.summaryTags.join(' · ') }}</span>
                </td>
                <td v-hint.clip="filingReceiptText(row)">
                  <span v-if="!row.receipt" class="geely-muted">-</span>
                  <span v-else class="geely-pill" :class="row.receipt.status === 'synced' || row.receipt.status === 'no_changes' ? 'tone-mint' : 'tone-pink'">
                    {{ filingReceiptText(row) }}
                  </span>
                </td>
                <td class="col-no-clip">
                  <button
                    v-if="row.easy?.caseId || row.receipt?.caseId"
                    type="button"
                    class="ghost geely-mini-btn"
                    style="white-space: nowrap"
                    @click="openEasyCase(row.easy?.caseId || row.receipt?.caseId, row.easy?.caseVolume, row.mail.caseNumber, row.mail.patentName)"
                  >
                    打开 EASY
                  </button>
                  <span v-else class="geely-muted">-</span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-if="filingRows.length > 0" class="geely-pagination">
          <span class="geely-page-meta">
            共 {{ filingRows.length }} 条 · 每页 {{ TABLE_PAGE_SIZE }} 条
          </span>
          <div class="geely-page-controls">
            <button type="button" class="geely-page-btn" :disabled="filingPage <= 1" @click="filingPage = 1">首页</button>
            <button type="button" class="geely-page-btn" :disabled="filingPage <= 1" @click="filingPage = Math.max(1, filingPage - 1)">上一页</button>
            <span class="geely-page-indicator">{{ filingPage }} / {{ totalFilingPages }}</span>
            <button type="button" class="geely-page-btn" :disabled="filingPage >= totalFilingPages" @click="filingPage = Math.min(totalFilingPages, filingPage + 1)">下一页</button>
            <button type="button" class="geely-page-btn" :disabled="filingPage >= totalFilingPages" @click="filingPage = totalFilingPages">末页</button>
          </div>
        </div>
      </div>

      <!-- 多业务面板：授权办登意见 -->
      <div v-else-if="activeBusinessMode === 'grant-export'" class="geely-biz-panel">
        <div class="geely-bottom-actions">
          <div class="geely-actions">
            <button
              type="button"
              class="solid geely-btn"
              :disabled="businessBusy || grantRows.length === 0"
              @click="inspectAllGrantRows()"
            >
              {{ businessInspecting ? '正在拉取办登事项…' : `拉取 EASY 办登事项 (${grantRows.length})` }}
            </button>
            <button
              v-if="grantFailedCount > 0"
              type="button"
              class="ghost geely-btn"
              :disabled="businessBusy"
              @click="inspectAllGrantRows(true)"
            >
              重查失败项 ({{ grantFailedCount }})
            </button>
          </div>
          <div class="geely-actions">
            <button
              type="button"
              class="ghost geely-btn"
              :disabled="selectedGrantRows.length === 0"
              @click="exportGrantExcel"
            >
              导出授权办登表 (.xlsx)
            </button>
            <button
              type="button"
              class="ghost geely-btn"
              @click="openGrantExportSettings"
            >
              导出设置
            </button>
          </div>
        </div>
        <p v-if="businessError" class="geely-msg geely-msg-err">{{ businessError }}</p>
        <p v-if="businessStatus" class="geely-msg geely-msg-info">{{ businessStatus }}</p>
        <div v-if="grantRows.length > 0" class="geely-select-bar">
          <div class="geely-select-actions">
            <button type="button" class="geely-select-btn" @click="selectAllGrantRows">勾选所有</button>
            <button type="button" class="geely-select-btn" @click="unselectAllGrantRows">取消勾选所有</button>
            <button type="button" class="geely-select-btn" @click="selectPageGrantRows">勾选本页</button>
            <button type="button" class="geely-select-btn" @click="unselectPageGrantRows">取消勾选本页</button>
          </div>
          <span class="geely-select-meta">已选 {{ selectedGrantRows.length }} / {{ grantRows.length }} 条</span>
        </div>
        <div v-if="grantRows.length > 0" ref="grantTableHost" class="geely-biz-table-wrap">
          <table class="geely-table geely-single-line-table" :style="grantTableStyle">
            <colgroup>
              <col v-for="(w, i) in grantColWidths" :key="i" :style="{ width: w + 'px' }">
            </colgroup>
            <thead>
              <tr>
                <th>选</th>
                <th>客户文号</th>
                <th>我方文号</th>
                <th>专利名称</th>
                <th>申请号</th>
                <th>缴费/分案</th>
                <th>处理事项</th>
                <th>内控/官方期限</th>
                <th>处理人</th>
                <th>备注</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="entry in pagedGrantRows" :key="entry.row.uid || (entry.row.mail.caseNumber + ':' + entry.row.mail.subject + ':' + entry.index)">
                <td>
                  <input type="checkbox" :checked="grantSelectedIndices.has(entry.index)" @change="toggleGrantRow(entry.index)">
                </td>
                <td class="col-no-clip" v-hint.clip="entry.row.mail.caseNumber"><strong>{{ entry.row.mail.caseNumber }}</strong></td>
                <td class="geely-muted col-no-clip" v-hint.clip="entry.row.easy?.caseVolume || (entry.row.error ? '查询失败' : '待拉取')">{{ entry.row.easy?.caseVolume || (entry.row.error ? '查询失败' : '待拉取') }}</td>
                <td v-hint.clip="entry.row.mail.patentName || entry.row.easy?.caseName || '-'">{{ entry.row.mail.patentName || entry.row.easy?.caseName || '-' }}</td>
                <td class="col-no-clip" v-hint.clip="entry.row.mail.applicationNo || entry.row.easy?.appNo || '-'">{{ entry.row.mail.applicationNo || entry.row.easy?.appNo || '-' }}</td>
                <td v-hint.clip="grantOpinionText(entry.row)">{{ grantOpinionText(entry.row) }}</td>
                <td v-hint.clip="entry.row.error || (entry.row.easy ? pickGeelyRegistrationProc(entry.row.easy.procs)?.ctrlProc || '未见办登事项' : '-')">
                  <span v-if="entry.row.error" class="geely-pill tone-pink">{{ entry.row.error }}</span>
                  <span v-else>{{ entry.row.easy ? (pickGeelyRegistrationProc(entry.row.easy.procs)?.ctrlProc || '未见办登事项') : '-' }}</span>
                </td>
                <td v-hint.clip="grantDueText(entry.row)">{{ grantDueText(entry.row) }}</td>
                <td v-hint.clip="entry.row.easy ? (pickGeelyRegistrationProc(entry.row.easy.procs)?.pics || '-') : '-'">{{ entry.row.easy ? (pickGeelyRegistrationProc(entry.row.easy.procs)?.pics || '-') : '-' }}</td>
                <td class="geely-muted" v-hint.clip="entry.row.easy ? (pickGeelyRegistrationProc(entry.row.easy.procs)?.procNote || '-') : '-'">{{ entry.row.easy ? (pickGeelyRegistrationProc(entry.row.easy.procs)?.procNote || '-') : '-' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-if="grantRows.length > 0" class="geely-pagination">
          <span class="geely-page-meta">
            共 {{ grantRows.length }} 条 · 每页 {{ TABLE_PAGE_SIZE }} 条
          </span>
          <div class="geely-page-controls">
            <button type="button" class="geely-page-btn" :disabled="grantPage <= 1" @click="grantPage = 1">首页</button>
            <button type="button" class="geely-page-btn" :disabled="grantPage <= 1" @click="grantPage = Math.max(1, grantPage - 1)">上一页</button>
            <span class="geely-page-indicator">{{ grantPage }} / {{ totalGrantPages }}</span>
            <button type="button" class="geely-page-btn" :disabled="grantPage >= totalGrantPages" @click="grantPage = Math.min(totalGrantPages, grantPage + 1)">下一页</button>
            <button type="button" class="geely-page-btn" :disabled="grantPage >= totalGrantPages" @click="grantPage = totalGrantPages">末页</button>
          </div>
        </div>
      </div>

      <!-- 多业务面板：其他邮件整理导出 -->
      <div v-else-if="activeBusinessMode === 'mail-viewer'" class="geely-biz-panel">
        <div class="geely-bottom-actions">
          <div class="geely-actions">
            <span class="geely-muted">共抓取 {{ genericMailRows.length }} 封邮件</span>
          </div>
          <div class="geely-actions">
            <button
              type="button"
              class="ghost geely-btn"
              :disabled="selectedGenericMailRows.length === 0"
              @click="exportGenericMailExcel"
            >
              导出邮件清单 (.xlsx)
            </button>
            <button
              type="button"
              class="ghost geely-btn"
              @click="openGenericMailExportSettings"
            >
              导出设置
            </button>
          </div>
        </div>
        <p v-if="businessError" class="geely-msg geely-msg-err">{{ businessError }}</p>
        <p v-if="businessStatus" class="geely-msg geely-msg-info">{{ businessStatus }}</p>
        <div v-if="genericMailRows.length > 0" class="geely-select-bar">
          <div class="geely-select-actions">
            <button type="button" class="geely-select-btn" @click="selectAllGenericRows">勾选所有</button>
            <button type="button" class="geely-select-btn" @click="unselectAllGenericRows">取消勾选所有</button>
            <button type="button" class="geely-select-btn" @click="selectPageGenericRows">勾选本页</button>
            <button type="button" class="geely-select-btn" @click="unselectPageGenericRows">取消勾选本页</button>
          </div>
          <span class="geely-select-meta">已选 {{ selectedGenericMailRows.length }} / {{ genericMailRows.length }} 条</span>
        </div>
        <div v-if="genericMailRows.length > 0" ref="genericTableHost" class="geely-biz-table-wrap">
          <table class="geely-table geely-single-line-table" :style="genericTableStyle">
            <colgroup>
              <col v-for="(w, i) in genericColWidths" :key="i" :style="{ width: w + 'px' }">
            </colgroup>
            <thead>
              <tr>
                <th>选</th>
                <th>案卷编号</th>
                <th>业务类型</th>
                <th>专利名称</th>
                <th>申请号</th>
                <th>国家</th>
                <th>专利工程师</th>
                <th>核心结论/意见</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="entry in pagedGenericMailRows" :key="entry.row.caseNumber + entry.index">
                <td>
                  <input type="checkbox" :checked="genericSelectedIndices.has(entry.index)" @change="toggleGenericRow(entry.index)">
                </td>
                <td class="col-no-clip" v-hint.clip="entry.row.caseNumber || '-'"><strong>{{ entry.row.caseNumber || '-' }}</strong></td>
                <td class="geely-muted" v-hint.clip="entry.row.mailType || '-'">{{ entry.row.mailType || '-' }}</td>
                <td v-hint.clip="entry.row.patentName || entry.row.subject">{{ entry.row.patentName || entry.row.subject }}</td>
                <td class="col-no-clip" v-hint.clip="entry.row.applicationNo || '-'">{{ entry.row.applicationNo || '-' }}</td>
                <td v-hint.clip="entry.row.country || '-'">{{ entry.row.country || '-' }}</td>
                <td v-hint.clip="entry.row.engineer || '-'">{{ entry.row.engineer || '-' }}</td>
                <td v-hint.clip="entry.row.summary || '-'">{{ entry.row.summary || '-' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-if="genericMailRows.length > 0" class="geely-pagination">
          <span class="geely-page-meta">
            共 {{ genericMailRows.length }} 条 · 每页 {{ TABLE_PAGE_SIZE }} 条
          </span>
          <div class="geely-page-controls">
            <button type="button" class="geely-page-btn" :disabled="genericPage <= 1" @click="genericPage = 1">首页</button>
            <button type="button" class="geely-page-btn" :disabled="genericPage <= 1" @click="genericPage = Math.max(1, genericPage - 1)">上一页</button>
            <span class="geely-page-indicator">{{ genericPage }} / {{ totalGenericPages }}</span>
            <button type="button" class="geely-page-btn" :disabled="genericPage >= totalGenericPages" @click="genericPage = Math.min(totalGenericPages, genericPage + 1)">下一页</button>
            <button type="button" class="geely-page-btn" :disabled="genericPage >= totalGenericPages" @click="genericPage = totalGenericPages">末页</button>
          </div>
        </div>
      </div>

      <WorkflowSubmitBar
        v-if="activeBusinessMode === 'proposal-create'"
        v-model:auto-submit="submitFlowConfig.autoSubmitAfterCreate"
        auto-submit-label="建案后自动提审"
        v-model:reviewer-id="selectedSubmitReviewerId"
        reviewer-label="提审审核人"
        :reviewer-options="reviewerSelectOptions"
        reviewer-placeholder="选择审核人"
        v-model:urgency-id="submitFlowConfig.urgencyId"
        :urgency-options="EASY_FLOW_URGENCY_OPTIONS"
        v-model:remark="submitFlowConfig.remark"
        style="margin-top: 8px"
        @open-reviewers="loadSubmitReviewers"
      />

      <div v-if="activeBusinessMode === 'proposal-create'" class="geely-bottom-actions">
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
            @click="openProposalExportSettings"
          >
            导出设置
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
            v-if="pendingVerificationItems.length > 0 && !runningCreate"
            type="button"
            class="ghost geely-btn"
            :disabled="batchVerifying || Boolean(verifyingItemId)"
            v-hint="'只读查询 EASY 服务端状态，核对已有提案/子案/附件并自动对齐回执'"
            @click="verifyAllPendingItems"
          >
            {{ batchVerifying ? '正在核验回执…' : `核验待核项 (${pendingVerificationItems.length})` }}
          </button>
          <button
            v-if="submittableItems.length > 0 && !runningSubmitFlow && !runningCreate"
            type="button"
            class="ghost geely-btn"
            :disabled="Boolean(submittingItemId) || runningPreflight"
            v-hint="'对已建案的吉利提案执行 ApplySubmit 提审（受 WAL 幂等与写开关保护）'"
            @click="runBatchSubmitProposals"
          >
            一键提审所有 ({{ submittableItems.length }})
          </button>
          <button v-else-if="runningSubmitFlow" type="button" class="geely-btn-danger" @click="stopBatchSubmitProposals">
            停止提审
          </button>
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

      <template v-if="activeBusinessMode === 'proposal-create'">
        <p v-if="errorMessage" class="geely-msg geely-msg-err">{{ errorMessage }}</p>
        <p v-else-if="statusMessage" class="geely-msg geely-msg-info">{{ statusMessage }}</p>
      </template>
    </section>

    <!-- 数据看板与建案清单 -->
    <section v-if="activeBusinessMode === 'proposal-create' && items.length > 0" class="card geely-card">
      <div class="geely-toolbar">
        <div class="geely-tabs">
          <button type="button" class="geely-tab" :class="{ active: activeTab === 'all' }" @click="activeTab = 'all'">
            全部 ({{ summary.total }})
          </button>
          <button type="button" class="geely-tab" :class="{ active: activeTab === 'ready' }" @click="activeTab = 'ready'">
            可建案 ({{ summary.ready }})
          </button>
          <button type="button" class="geely-tab" :class="{ active: activeTab === 'pending_submit' }" @click="activeTab = 'pending_submit'">
            待提审 ({{ submittableItems.length }})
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

      <div v-if="filteredItems.length > 0" class="geely-select-bar">
        <div class="geely-select-actions">
          <button type="button" class="geely-select-btn" :disabled="runningCreate" @click="selectAllProposalItems">勾选所有</button>
          <button type="button" class="geely-select-btn" :disabled="runningCreate" @click="unselectAllProposalItems">取消勾选所有</button>
          <button type="button" class="geely-select-btn" :disabled="runningCreate" @click="selectPageProposalItems">勾选本页</button>
          <button type="button" class="geely-select-btn" :disabled="runningCreate" @click="unselectPageProposalItems">取消勾选本页</button>
        </div>
        <span class="geely-select-meta">已选 {{ selectedTargets.length }} 条（当前筛选 {{ filteredItems.length }} 条）</span>
      </div>

      <div class="geely-table-wrap geely-proposal-table-wrap">
        <table class="geely-table geely-proposal-table">
          <colgroup>
            <col style="width: 3.4%">
            <col style="width: 6.8%">
            <col style="width: 12.4%">
            <col style="width: 5.6%">
            <col style="width: 6.4%">
            <col style="width: 6.4%">
            <col style="width: 8.2%">
            <col style="width: 6.4%">
            <col style="width: 7.2%">
            <col style="width: 7.2%">
            <col style="width: 9.0%">
            <col style="width: 12.5%">
            <col style="width: 8.5%">
          </colgroup>
          <thead>
            <tr>
              <th>建案</th>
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
                  :disabled="runningCreate || !canSelectProposal(item)"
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
              <td>{{ item.procMode.allocate ? item.procMode.procName : `${item.procMode.procName}（不配案）` }}</td>
              <td class="mono">{{ item.dueDate }}</td>
              <td>
                <span
                  class="geely-pill"
                  :class="item.checkStatus === 'available' ? 'tone-mint' : item.checkStatus === 'exists' || item.checkStatus === 'error' ? 'tone-rose' : 'tone-lavender'"
                  :title="item.checkMessage"
                >
                  {{ item.checkMessage }}
                </span>
              </td>
              <td>
                <div class="geely-receipt-cell">
                  <span
                    class="geely-pill"
                    :class="receipts[item.id]?.status === 'created' && receipts[item.id]?.flowSubmitted ? 'tone-mint' : 'tone-lavender'"
                    :title="receipts[item.id] ? formatReceiptTooltip(receipts[item.id]) : undefined"
                  >
                    {{ receiptLabel(receipts[item.id]) }}
                  </span>
                  <div
                    v-if="isFinalizedReceiptStatus(receipts[item.id]?.status) || receipts[item.id]?.status === 'pending_verification'"
                    class="geely-receipt-actions"
                  >
                    <template v-if="isFinalizedReceiptStatus(receipts[item.id]?.status)">
                      <button
                        type="button"
                        class="ghost geely-mini-btn"
                        @click="openReceiptDetail(item, receipts[item.id])"
                      >
                        查看回执
                      </button>
                      <button
                        v-if="receipts[item.id]?.applyId && receipts[item.id].originState !== 'conflict'"
                        type="button"
                        class="ghost geely-mini-btn"
                        @click="openEasyProposal(receipts[item.id].applyId, item.caseNumber)"
                      >
                        打开 EASY
                      </button>
                      <button
                        v-if="receipts[item.id]?.status === 'created' && receipts[item.id]?.applyId && !receipts[item.id]?.flowSubmitted && receipts[item.id]?.originState !== 'removed'"
                        type="button"
                        class="ghost geely-mini-btn"
                        :disabled="submittingItemId === item.id || runningSubmitFlow || runningCreate"
                        @click="submitSingleProposalFlow(item)"
                      >
                        {{ submittingItemId === item.id ? '提审中…' : '提审' }}
                      </button>
                    </template>
                    <template v-if="receipts[item.id]?.status === 'pending_verification'">
                      <button
                        type="button"
                        class="ghost geely-mini-btn"
                        :disabled="verifyingItemId === item.id || batchVerifying || runningCreate"
                        @click="verifyPendingItem(item)"
                      >
                        {{ verifyingItemId === item.id ? '核验中…' : '核验回执' }}
                      </button>
                      <button
                        type="button"
                        class="ghost geely-mini-btn"
                        :disabled="verifyingItemId === item.id || batchVerifying || runningCreate"
                        v-if="receipts[item.id].canResume !== false"
                        @click="resumePendingItem(item)"
                      >
                        断点续传
                      </button>
                    </template>
                  </div>
                </div>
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
    <!-- 建案历史记录面板 -->
    <section v-if="showHistoryPanel" class="card geely-card geely-history-card" aria-label="吉利建案历史记录">
      <div class="geely-card-head">
        <div>
          <h3>建案历史记录（当前 EASY 账号）</h3>
          <p class="geely-sub">读取本机 WorkflowWal 账本记录，支持一键核验服务端状态或直达 EASY 提案详情页。</p>
        </div>
        <div class="geely-actions">
          <button
            type="button"
            class="ghost geely-btn-sm"
            :disabled="loadingHistory"
            @click="loadWalHistory"
          >
            {{ loadingHistory ? '刷新中…' : '刷新历史' }}
          </button>
          <button
            type="button"
            class="ghost geely-btn-sm"
            @click="showHistoryPanel = false"
          >
            关闭
          </button>
        </div>
      </div>

      <div class="geely-toolbar">
        <div class="geely-tabs">
          <button type="button" class="geely-tab" :class="{ active: historyFilter === 'all' }" @click="historyFilter = 'all'">
            全部 ({{ historyItems.length }})
          </button>
          <button
            type="button"
            class="geely-tab"
            :class="{ active: historyFilter === 'created' }"
            @click="historyFilter = 'created'"
          >
            建案成功 ({{ historyItems.filter(h => h.status === 'created').length }})
          </button>
          <button
            type="button"
            class="geely-tab"
            :class="{ active: historyFilter === 'pending_verification' }"
            @click="historyFilter = 'pending_verification'"
          >
            待核验 ({{ historyItems.filter(h => h.status === 'pending_verification').length }})
          </button>
        </div>
        <div class="geely-toolbar-right">
          <input
            v-model="historyKeyword"
            type="text"
            class="geely-search-input"
            placeholder="过滤文号 / 案卷号 / apply_id"
          >
        </div>
      </div>

      <p v-if="historyError" class="geely-msg geely-msg-err">{{ historyError }}</p>

      <div v-if="filteredItems.length > 0" class="geely-select-bar">
        <div class="geely-select-actions">
          <button type="button" class="geely-select-btn" :disabled="runningCreate" @click="selectAllProposalItems">勾选所有</button>
          <button type="button" class="geely-select-btn" :disabled="runningCreate" @click="unselectAllProposalItems">取消勾选所有</button>
          <button type="button" class="geely-select-btn" :disabled="runningCreate" @click="selectPageProposalItems">勾选本页</button>
          <button type="button" class="geely-select-btn" :disabled="runningCreate" @click="unselectPageProposalItems">取消勾选本页</button>
        </div>
        <span class="geely-select-meta">已选 {{ selectedTargets.length }} 条（当前筛选 {{ filteredItems.length }} 条）</span>
      </div>

      <div class="geely-table-wrap">
        <table class="geely-table">
          <thead>
            <tr>
              <th>客户文号</th>
              <th>状态</th>
              <th>EASY 案卷号</th>
              <th>提案 ID (apply_id)</th>
              <th>更新时间</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="filteredHistoryItems.length === 0">
              <td colspan="6" class="geely-empty">
                {{ loadingHistory ? '正在读取本地 WAL 建案历史…' : '当前账号暂无吉利建案历史记录。' }}
              </td>
            </tr>
            <tr v-for="entry in pagedHistoryItems" :key="`${entry.easyOrigin}-${entry.caseNumber}`">
              <td class="mono">{{ entry.caseNumber }}</td>
              <td>
                <span
                  class="geely-pill"
                  :class="entry.status === 'created' ? 'tone-mint' : 'tone-rose'"
                >
                  {{ entry.status === 'created' ? '建案成功' : '待核验' }}
                </span>
              </td>
              <td class="mono">{{ entry.caseVolume || '未记录（可刷新核验）' }}</td>
              <td class="mono col-mid" :title="entry.applyId || ''">{{ entry.applyId || '—' }}</td>
              <td class="mono">{{ formatReceiptTime(entry.updatedAt) }}</td>
              <td>
                <div class="geely-receipt-actions">
                  <button
                    type="button"
                    class="ghost geely-mini-btn"
                    @click="openHistoryReceiptDetail(entry)"
                  >
                    查看回执
                  </button>
                  <button
                    v-if="entry.applyId"
                    type="button"
                    class="ghost geely-mini-btn"
                    @click="openEasyProposal(entry.applyId, entry.caseNumber)"
                  >
                    打开 EASY
                  </button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-if="filteredHistoryItems.length > 0" class="geely-pagination">
        <span class="geely-page-meta">
          共 {{ filteredHistoryItems.length }} 条 · 每页 {{ TABLE_PAGE_SIZE }} 条
        </span>
        <div class="geely-page-controls">
          <button type="button" class="geely-page-btn" :disabled="historyPage <= 1" @click="historyPage = 1">首页</button>
          <button type="button" class="geely-page-btn" :disabled="historyPage <= 1" @click="historyPage = Math.max(1, historyPage - 1)">上一页</button>
          <span class="geely-page-indicator">{{ historyPage }} / {{ totalHistoryPages }}</span>
          <button type="button" class="geely-page-btn" :disabled="historyPage >= totalHistoryPages" @click="historyPage = Math.min(totalHistoryPages, historyPage + 1)">下一页</button>
          <button type="button" class="geely-page-btn" :disabled="historyPage >= totalHistoryPages" @click="historyPage = totalHistoryPages">末页</button>
        </div>
      </div>
    </section>

    <!-- 回执详情弹窗 -->
    <div
      v-if="receiptDetail"
      class="geely-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="吉利建案回执详情"
      @click.self="receiptDetail = null"
    >
      <div class="geely-modal-card">
        <div class="geely-card-head">
          <div>
            <h3>建案回执详情 · {{ receiptDetail.caseNumber }}</h3>
            <p class="geely-sub">
              {{ receiptDetail.item?.patentName || '来自 WAL 账本记录' }}
            </p>
          </div>
          <span
            class="geely-pill"
            :class="
              receiptDetail.receipt.status === 'created'
                ? 'tone-mint'
                : receiptDetail.receipt.status === 'already_submitted'
                  ? 'tone-lavender'
                  : 'tone-rose'
            "
          >
            {{
              receiptDetail.receipt.status === 'created'
                ? receiptLabel(receiptDetail.receipt)
                : receiptDetail.receipt.status === 'already_submitted'
                  ? '已存在/已提交'
                  : receiptDetail.receipt.status === 'pending_verification'
                    ? '待核验'
                    : '失败'
            }}
          </span>
        </div>

        <div class="geely-detail-grid">
          <div class="geely-detail-item">
            <span class="geely-detail-label">EASY 案卷号</span>
            <strong class="mono">{{ receiptDetail.receipt.caseVolume || '未记录（可点击刷新获取）' }}</strong>
          </div>
          <div class="geely-detail-item">
            <span class="geely-detail-label">更新时间</span>
            <span class="mono">{{ formatReceiptTime(receiptDetail.receipt.finishedAt) }}</span>
          </div>
          <div class="geely-detail-item geely-detail-wide">
            <span class="geely-detail-label">提案 ID (apply_id)</span>
            <div class="geely-detail-inline">
              <span class="mono">{{ receiptDetail.receipt.applyId || '—' }}</span>
              <button
                v-if="receiptDetail.receipt.applyId"
                type="button"
                class="ghost geely-mini-btn"
                @click="copyApplyId(receiptDetail.receipt.applyId)"
              >
                {{ copiedApplyId ? '已复制' : '复制' }}
              </button>
            </div>
          </div>
          <div class="geely-detail-item geely-detail-wide">
            <span class="geely-detail-label">子案 ID (apply_case_id)</span>
            <span class="mono">{{ receiptDetail.receipt.applyCaseId || '—' }}</span>
          </div>
        </div>

        <div v-if="receiptDetail.receipt.multipleInventorNotices?.length" class="geely-msg geely-msg-warn">
          发明人核对提醒：{{
            receiptDetail.receipt.multipleInventorNotices.map(n =>
              n.reason === 'created_new'
                ? `${n.inventorName}（库中无记录，已新建，请核对是否已有中文名档案）`
                : n.reason === 'replaced_with_bilingual'
                  ? `${n.inventorName}（已替换为带中文名档案${n.selectedNameCn ? `「${n.selectedNameCn}」` : ''}）`
                  : `${n.inventorName}（共 ${n.matchCount} 条${n.selectedNameCn && n.isEnglish ? `，已优先选「${n.selectedNameCn}」` : '，已默认选第 1 条'}）`
            ).join('；')
          }}，请到 EASY 核对。
        </div>
        <div v-if="receiptDetail.receipt.missingSteps?.length" class="geely-msg geely-msg-err">
          待补全步骤：{{ receiptDetail.receipt.missingSteps.join('、') }}
        </div>
        <div v-else-if="receiptDetail.receipt.error" class="geely-msg geely-msg-err">
          {{ receiptDetail.receipt.error }}
        </div>

        <div v-if="receiptDetail.receipt.steps.length" class="geely-detail-steps">
          <div class="geely-detail-label">执行步骤</div>
          <ul class="geely-step-list">
            <li v-for="(st, idx) in receiptDetail.receipt.steps" :key="`${st.name}-${idx}`" class="geely-step-row">
              <span class="geely-pill" :class="st.ok ? 'tone-mint' : 'tone-rose'">
                {{ st.ok ? '成功' : '失败' }}
              </span>
              <strong>{{ st.name }}</strong>
              <span v-if="st.detail" class="geely-step-detail">{{ st.detail }}</span>
            </li>
          </ul>
        </div>

        <div v-if="receiptDetail.receipt.serverState" class="geely-detail-server">
          <div class="geely-detail-label">服务端实时核验摘要</div>
          <p class="geely-sub">
            联系人：{{ receiptDetail.receipt.serverState.contactNames.join('、') || '无' }} ·
            发明人：{{ receiptDetail.receipt.serverState.inventorNames.join('、') || '无' }} ·
            附件：{{ receiptDetail.receipt.serverState.fileNames.join('、') || '无' }}
          </p>
        </div>

        <div class="geely-bottom-actions">
          <div class="geely-actions">
            <button
              type="button"
              class="solid geely-btn-sm"
              :disabled="refreshingDetail"
              @click="refreshReceiptDetail"
            >
              {{ refreshingDetail ? '刷新中…' : '刷新服务端回执' }}
            </button>
            <button
              v-if="receiptDetail.receipt.applyId && receiptDetail.receipt.originState !== 'conflict'"
              type="button"
              class="ghost geely-btn-sm"
              @click="openEasyProposal(receiptDetail.receipt.applyId, receiptDetail.caseNumber)"
            >
              在 EASY 中打开提案
            </button>
            <button
              v-if="receiptDetail.receipt.status === 'pending_verification' && receiptDetail.receipt.canResume !== false && receiptDetail.item"
              type="button"
              class="ghost geely-btn-sm"
              :disabled="refreshingDetail || Boolean(verifyingItemId)"
              @click="resumePendingItem(receiptDetail.item)"
            >
              断点续传
            </button>
          </div>
          <button type="button" class="ghost geely-btn-sm" @click="receiptDetail = null">
            关闭
          </button>
        </div>
      </div>
    </div>
    <ColumnExportModal
      :open="exportModalState.open"
      :title="exportModalState.title"
      :columns="exportModalState.columns"
      :storage-key="exportModalStorageKey"
      :row-count="exportModalState.rows.length"
      @close="exportModalState = { ...exportModalState, open: false }"
      @confirm="onConfirmColumnExport"
    />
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
  min-width: 250px;
}

.geely-field-business {
  min-width: 270px;
}

.geely-tab-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.geely-tab-row :deep(.theme-select),
.geely-field-business :deep(.theme-select) {
  flex: 1;
  min-width: 0;
}

.geely-tab-row :deep(.theme-select-trigger),
.geely-field-business :deep(.theme-select-trigger) {
  height: 34px;
  border-radius: 10px;
  border: 1px solid var(--border-soft, rgba(226, 204, 214, 0.9));
  background: #fff;
  font-size: 12.5px;
  color: var(--ink, #4a3140);
  box-shadow: none;
}

.geely-refresh-btn {
  height: 34px;
  padding: 0 10px;
  border-radius: 10px;
  flex-shrink: 0;
}

.geely-mode-hint {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0;
  font-size: 12px;
  color: var(--muted, #7d6272);
}

.geely-biz-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-top: 4px;
}

.geely-biz-table-wrap {
  overflow-x: hidden;
  border: 1px solid var(--border-soft, rgba(226, 204, 214, 0.75));
  border-radius: 10px;
  background: #fff;
}

.geely-single-line-table {
  table-layout: fixed;
  width: 100%;
}

.geely-single-line-table th,
.geely-single-line-table td {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.geely-single-line-table td.col-no-clip {
  overflow: visible;
  text-overflow: clip;
}

.geely-biz-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}

.geely-biz-table th,
.geely-biz-table td {
  padding: 8px 10px;
  border-bottom: 1px solid rgba(226, 204, 214, 0.45);
  text-align: left;
  vertical-align: top;
}

.geely-biz-table th {
  background: #fff5fa;
  color: #6b495d;
  font-weight: 600;
  white-space: nowrap;
}

.geely-muted {
  font-size: 11px;
  color: var(--muted, #8e7282);
}

.geely-tag-list {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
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

.geely-msg-warn {
  background: #fff7ed;
  color: #b45309;
  border: 1px solid rgba(245, 158, 11, 0.45);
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

.geely-proposal-table-wrap {
  overflow-x: hidden;
}

.geely-proposal-table {
  table-layout: fixed;
  width: 100%;
}

.geely-proposal-table th {
  padding: 8px 6px;
  font-size: 11.5px;
  overflow: hidden;
  text-overflow: ellipsis;
}

.geely-proposal-table td {
  padding: 7px 6px;
  font-size: 12px;
  overflow: hidden;
  text-overflow: ellipsis;
}

.geely-proposal-table .col-wide,
.geely-proposal-table .col-mid {
  max-width: none;
}

.geely-proposal-table .geely-pill {
  display: inline-block;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  vertical-align: middle;
}

.geely-proposal-table .geely-receipt-cell {
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
  min-width: 0;
  max-width: 100%;
}

.geely-proposal-table .geely-receipt-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  width: 100%;
  white-space: normal;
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

.geely-receipt-cell {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.geely-receipt-actions {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
  width: max-content;
}

.geely-receipt-actions .geely-mini-btn {
  padding-inline: 6px;
}

.geely-mini-btn {
  padding: 2px 8px;
  font-size: 11px;
  line-height: 1.4;
  border-radius: 6px;
  cursor: pointer;
}

.geely-select-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 2px 2px 8px;
}

.geely-select-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.geely-select-btn {
  height: 26px;
  padding: 0 10px;
  border-radius: 7px;
  border: 1px solid rgba(226, 198, 212, 0.9);
  background: #fff9fc;
  color: #6b455b;
  font-size: 12px;
  cursor: pointer;
  transition: border-color 0.14s ease, color 0.14s ease, background-color 0.14s ease;
}

.geely-select-btn:hover:not(:disabled) {
  border-color: #ef84b2;
  background: #fff1f7;
  color: #c43673;
}

.geely-select-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.geely-select-meta {
  font-size: 12px;
  color: var(--muted, #8a6e7d);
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

.geely-history-card {
  border-color: rgba(214, 175, 198, 0.9);
}

.geely-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 90;
  background: rgba(54, 34, 46, 0.42);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
}

.geely-modal-card {
  width: min(640px, 100%);
  max-height: 85vh;
  overflow-y: auto;
  background: #ffffff;
  border-radius: 18px;
  border: 1px solid rgba(235, 207, 221, 0.9);
  box-shadow: 0 18px 48px rgba(72, 42, 60, 0.22);
  padding: 18px 20px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.geely-detail-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
  background: #fff9fc;
  border: 1px solid rgba(235, 207, 221, 0.72);
  border-radius: 12px;
  padding: 12px 14px;
}

.geely-detail-item {
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: 12.5px;
  color: var(--ink, #4a3140);
  word-break: break-all;
}

.geely-detail-wide {
  grid-column: 1 / -1;
}

.geely-detail-label {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--muted, #7d6272);
}

.geely-detail-inline {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.geely-detail-steps,
.geely-detail-server {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.geely-step-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.geely-step-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 12.5px;
  padding: 6px 10px;
  border-radius: 9px;
  background: #fffafd;
  border: 1px solid rgba(235, 207, 221, 0.6);
}

.geely-step-detail {
  color: var(--muted, #7d6272);
  font-size: 12px;
}

</style>

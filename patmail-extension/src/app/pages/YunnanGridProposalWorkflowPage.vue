<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import ThemeSelect from '../../shell/components/ThemeSelect.vue'
import WDatePicker from '../../shell/components/WDatePicker.vue'
import WorkflowSubmitBar from '../components/WorkflowSubmitBar.vue'
import { DEFAULT_EASY_FLOW_URGENCY_ID, EASY_FLOW_URGENCY_OPTIONS } from '../../workflow/submit-flow'
import { downloadXlsxSheets } from '../../customer/xlsx-table'
import { createRecoveryClient } from '../../recovery/client'
import { useWriteSwitch } from '../../settings/use-write-switch'
import { scopeFromConnection } from '../../shared/connection'
import type { GeelyUploadFilePayload } from '../../shared/geely-proposal-channel'
import { MessageType, type MessageBridge } from '../../shared/message'
import type {
  YunnanGridFileMatchConfidence,
  YunnanGridParsedFileMeta,
  YunnanGridProposalItem,
  YunnanGridProposalReceipt,
  YunnanGridProposalSubmitPayload,
  YunnanGridUndertakerOption,
} from '../../shared/yunnan-grid-proposal-channel'
import { PermitPool } from '../../utils/permit-pool'
import {
  buildSearchReportDocxBytes,
  buildSearchReportFileName,
  buildSearchReportUploadPayload,
  bytesToBase64,
  computeUploadFingerprint,
  expandUploadedFiles,
  extractDisclosureDocxMeta,
  extractFilesFromDataTransfer,
  isLikelyWindowsFilePathText,
} from '../../workflow/yunnan-grid-docx'
import {
  buildYunnanGridBusinessKey,
  buildYunnanGridCaseRemark,
  buildYunnanGridExportSheets,
  computeYunnanGridDueDate,
  createItemFromDisclosureMeta,
  matchYunnanGridFilesToItems,
  normalizeCompareText,
  parseYunnanGridProposalDeskSnapshot,
  parseYunnanGridWechatBatch,
  splitApplicantNames,
  YUNNAN_GRID_DEFAULT_AGENT_NAME,
  YUNNAN_GRID_DEFAULT_CUSTOMER_NAME,
  YUNNAN_GRID_DEFAULT_DUE_DAYS,
  YUNNAN_GRID_DEFAULT_PROC_NAME,
  YUNNAN_GRID_FIXED_SEARCH_REPORT_INSTRUCTION,
  YUNNAN_GRID_PATENT_TYPES,
  YUNNAN_GRID_PROC_OPTIONS,
  YUNNAN_GRID_SAMPLE_WECHAT_TEXT,
  yunnanGridProposalDeskScope,
  type YunnanGridProposalDeskSnapshot,
} from '../../workflow/yunnan-grid-proposal'
import { taskCheckSnapshot } from '../check-progress'
import { useTopProgress, type TopProgress } from '../composables/useTopProgress'
import { useWorkspace } from '../composables/useWorkspace'
import { confirmDialog } from '../dialog'
import { createWorkflowBridge } from '../services/full-page-bridge'
import {
  executeYunnanGridProposal,
  listYunnanGridUndertakers,
  openYunnanGridEasyCase,
  openYunnanGridEasyProposal,
  submitYunnanGridProposalFlow,
  syncYunnanGridProposalWalStates,
  verifyYunnanGridProposal,
} from '../services/yunnan-grid-proposal-client'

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
const SUBMIT_FLOW_STORAGE_KEY = 'patmail.yunnanGridProposal.submitFlow.v1'

const MATCH_CONFIDENCE_LABELS: Record<YunnanGridFileMatchConfidence, string> = {
  exact_docx: '交底书精确匹配',
  exact_filename: '文件名精确匹配',
  substring: '标题包含匹配',
  fuzzy: '模糊相似匹配',
  single_fallback: '单件默认匹配',
  manual: '手动指定',
  unmatched: '未匹配文件',
}

const bridge: MessageBridge = createWorkflowBridge('yunnan-grid-proposal')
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

// Configurable defaults (initialized with confirmed fixed rules)
const showConfigPanel = ref(false)
const customerName = ref(YUNNAN_GRID_DEFAULT_CUSTOMER_NAME)
const defaultAgentName = ref(YUNNAN_GRID_DEFAULT_AGENT_NAME)
const defaultProcName = ref(YUNNAN_GRID_DEFAULT_PROC_NAME)
const defaultDueDays = ref(YUNNAN_GRID_DEFAULT_DUE_DAYS)
const fixedInstruction = ref(YUNNAN_GRID_FIXED_SEARCH_REPORT_INSTRUCTION)
const includeSearchReport = ref(true)
const bindContact = ref(true)

// Intake state
const rawText = ref('')
const isDragOver = ref(false)
const isPastePulse = ref(false)
const dropzoneRef = ref<HTMLElement | null>(null)
const fileInputRef = ref<HTMLInputElement | null>(null)
const uploadedFiles = ref<YunnanGridParsedFileMeta[]>([])
const fileBytesMap = new Map<string, Uint8Array>()
let pastePulseTimer: ReturnType<typeof setTimeout> | null = null

// Case list & execution state
const items = ref<YunnanGridProposalItem[]>([])
const selectedIds = ref<Set<string>>(new Set())
const receipts = ref<Record<string, YunnanGridProposalReceipt>>({})
const activeTab = ref<'all' | 'available' | 'pending_submit' | 'exists' | 'issues'>('all')
const filterKeyword = ref('')
const expandedIds = ref<Set<string>>(new Set())

const parsingFiles = ref(false)
const runningPreflight = ref(false)
const runningCreate = ref(false)
const runningSubmitAll = ref(false)
const progressDone = ref(0)
const progressTotal = ref(0)
const progressLabel = ref('')
const progressDetail = ref('')
const progressStartedAt = ref(0)
const statusMessage = ref('')
const errorMessage = ref('')

function safeTrim(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

// Submit flow config (defaults reviewer to current logged-in EASY user)
const submitFlowConfig = ref({
  autoSubmitAfterCreate: false,
  reviewerId: '',
  reviewerName: '',
  urgencyId: DEFAULT_EASY_FLOW_URGENCY_ID,
  remark: '',
})
let hasSavedSubmitReviewer = false
const reviewerOptions = ref<Array<{ value: string; label: string }>>([])
const reviewersLoaded = ref(false)

// Hot-loaded EASY assignable undertakers/agents (default 晏波)
const undertakerOptions = ref<YunnanGridUndertakerOption[]>([])
const loadingUndertakers = ref(false)
const undertakersLoaded = ref(false)

function buildAgentOptionsFor(currentName: string): Array<{ value: string; label: string }> {
  const out: Array<{ value: string; label: string }> = []
  const seen = new Set<string>()
  const push = (name: string, label?: string): void => {
    const clean = name.trim()
    if (!clean || seen.has(clean)) return
    seen.add(clean)
    out.push({ value: clean, label: label || clean })
  }

  // Always keep 晏波 at the top as the default option
  const yanBo = undertakerOptions.value.find(u => u.name === YUNNAN_GRID_DEFAULT_AGENT_NAME)
  push(
    YUNNAN_GRID_DEFAULT_AGENT_NAME,
    yanBo?.deptName ? `${yanBo.name} · ${yanBo.deptName}` : YUNNAN_GRID_DEFAULT_AGENT_NAME
  )

  // Ensure current value stays selectable even before EASY connects
  if (currentName.trim()) push(currentName.trim())

  if (undertakerOptions.value.length > 0) {
    for (const u of undertakerOptions.value) {
      push(u.name, u.deptName ? `${u.name} · ${u.deptName}` : u.name)
    }
  } else {
    for (const r of reviewerOptions.value) {
      push(r.label)
    }
  }
  return out
}

const defaultAgentSelectOptions = computed(() => buildAgentOptionsFor(defaultAgentName.value))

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
  if (submitFlowConfig.value.reviewerId && !list.some(o => o.value === submitFlowConfig.value.reviewerId)) {
    list.unshift({
      value: submitFlowConfig.value.reviewerId,
      label: submitFlowConfig.value.reviewerName || submitFlowConfig.value.reviewerId,
    })
  }
  return list
})

let disposed = false
let deskRestoredScope = ''
let deskPersistTimer: ReturnType<typeof setTimeout> | null = null
let deskDirty = false
let fileSeq = 1

const isBusy = computed(
  () => parsingFiles.value || runningPreflight.value || runningCreate.value || runningSubmitAll.value
)

const topProgress = computed<TopProgress>(() => {
  if (!isBusy.value) {
    return { visible: false, done: 0, total: 0, percent: 0, eta: '', status: 'idle', label: '', summary: '', detail: '' }
  }
  const total = Math.max(1, progressTotal.value)
  const done = progressDone.value
  const label = progressLabel.value || '云南电网立案'
  const snap = taskCheckSnapshot(done, total, progressStartedAt.value || Date.now(), Date.now(), 'run')
  return {
    visible: true,
    done: snap.done,
    total: snap.total,
    percent: Math.max(snap.percent, 5),
    eta: snap.eta,
    status: 'run',
    label,
    summary: `${label} ${done}/${total}`,
    detail: progressDetail.value,
  }
})

useTopProgress(topProgress, computed(() => props.isActive))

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
    // reviewer dropdown falls back to current operator
  }
}

async function loadUndertakers(force = false): Promise<void> {
  if ((undertakersLoaded.value && !force) || !isEasyConnected.value || loadingUndertakers.value) return
  loadingUndertakers.value = true
  try {
    const res = await listYunnanGridUndertakers()
    if (res.ok && res.users.length > 0) {
      undertakerOptions.value = res.users
      undertakersLoaded.value = true
      if (force) statusMessage.value = `已从 EASY 动态加载 ${res.users.length} 位可配案人员。`
    }
  } catch {
    // silently fall back to reviewerOptions / manual default 晏波
  } finally {
    loadingUndertakers.value = false
  }
}

function resetDefaultsToFixed(): void {
  customerName.value = YUNNAN_GRID_DEFAULT_CUSTOMER_NAME
  defaultAgentName.value = YUNNAN_GRID_DEFAULT_AGENT_NAME
  defaultProcName.value = YUNNAN_GRID_DEFAULT_PROC_NAME
  defaultDueDays.value = YUNNAN_GRID_DEFAULT_DUE_DAYS
  fixedInstruction.value = YUNNAN_GRID_FIXED_SEARCH_REPORT_INSTRUCTION
  includeSearchReport.value = true
  bindContact.value = true
  statusMessage.value = '已恢复云南电网默认固定规则（未覆盖已解析行，如需同步请点击「应用到当前全部案件行」）。'
  scheduleDeskPersist()
}

function loadSavedSubmitFlowConfig(): void {
  try {
    const raw = localStorage.getItem(SUBMIT_FLOW_STORAGE_KEY)
    if (!raw) return
    const parsed = JSON.parse(raw) as Partial<typeof submitFlowConfig.value>
    if (typeof parsed.autoSubmitAfterCreate === 'boolean') {
      submitFlowConfig.value.autoSubmitAfterCreate = parsed.autoSubmitAfterCreate
    }
    if (typeof parsed.reviewerId === 'string' && parsed.reviewerId.trim()) {
      submitFlowConfig.value.reviewerId = parsed.reviewerId.trim()
      hasSavedSubmitReviewer = true
    }
    if (typeof parsed.reviewerName === 'string') {
      submitFlowConfig.value.reviewerName = parsed.reviewerName.trim()
    }
    if (typeof parsed.urgencyId === 'string' && parsed.urgencyId.trim()) {
      submitFlowConfig.value.urgencyId = parsed.urgencyId.trim()
    }
    if (typeof parsed.remark === 'string') {
      submitFlowConfig.value.remark = parsed.remark
    }
  } catch {
    // ignore invalid local config
  }
}

watch(
  submitFlowConfig,
  val => {
    try {
      localStorage.setItem(SUBMIT_FLOW_STORAGE_KEY, JSON.stringify(val))
    } catch {
      // ignore storage errors
    }
  },
  { deep: true }
)

function scheduleDeskPersist(): void {
  deskDirty = true
  if (!currentAccount.value) return
  if (deskPersistTimer) clearTimeout(deskPersistTimer)
  deskPersistTimer = setTimeout(() => {
    void persistDeskSnapshot()
  }, 600)
}

async function persistDeskSnapshot(): Promise<void> {
  const acct = currentAccount.value
  if (!acct || !deskDirty) return
  deskDirty = false
  const snapshot: YunnanGridProposalDeskSnapshot = {
    version: 1,
    savedAt: Date.now(),
    rawText: rawText.value,
    customerName: customerName.value,
    defaultAgentName: defaultAgentName.value,
    defaultProcName: defaultProcName.value,
    defaultDueDays: defaultDueDays.value,
    fixedInstruction: fixedInstruction.value,
    includeSearchReport: includeSearchReport.value,
    bindContact: bindContact.value,
    bindContactExplicit: true,
    items: items.value,
    selectedIds: [...selectedIds.value],
    receipts: receipts.value,
    statusMessage: statusMessage.value,
  }
  try {
    await recovery.put(
      'workflow-desk',
      yunnanGridProposalDeskScope(acct),
      JSON.parse(JSON.stringify(snapshot))
    )
  } catch {
    // best effort persistence
  }
}

async function restoreDeskSnapshot(): Promise<void> {
  const acct = currentAccount.value
  if (!acct) return
  const scope = yunnanGridProposalDeskScope(acct)
  if (deskRestoredScope === scope) return
  deskRestoredScope = scope
  try {
    const raw = await recovery.get('workflow-desk', scope)
    const snap = parseYunnanGridProposalDeskSnapshot(raw)
    if (!snap) return
    if (!rawText.value && snap.rawText) rawText.value = snap.rawText
    customerName.value = snap.customerName
    defaultAgentName.value = snap.defaultAgentName
    defaultProcName.value = snap.defaultProcName
    defaultDueDays.value = snap.defaultDueDays
    fixedInstruction.value = snap.fixedInstruction
    includeSearchReport.value = snap.includeSearchReport
    bindContact.value = snap.bindContact
    if (items.value.length === 0 && snap.items.length > 0) {
      items.value = snap.items
      selectedIds.value = new Set(snap.selectedIds)
    }
    receipts.value = { ...snap.receipts, ...receipts.value }
    if (snap.statusMessage && !statusMessage.value) statusMessage.value = snap.statusMessage
    await syncWalStatesForItems()
  } catch {
    // ignore restore errors
  }
}

async function syncWalStatesForItems(): Promise<void> {
  if (!isEasyConnected.value || items.value.length === 0) return
  const keys = items.value.map(i => i.businessKey).filter(Boolean)
  if (keys.length === 0) return
  try {
    const res = await syncYunnanGridProposalWalStates(keys)
    if (res.ok) {
      const next = { ...receipts.value }
      for (const [k, r] of Object.entries(res.receipts)) {
        next[k] = {
          ...(next[k] ?? {}),
          ...r,
          patentTitle: r.patentTitle || next[k]?.patentTitle || '',
        }
      }
      receipts.value = next
    }
  } catch {
    // ignore sync errors
  }
}

// Computed stats & filtering
const counts = computed(() => {
  let available = 0
  let pendingSubmit = 0
  let exists = 0
  let issues = 0
  for (const item of items.value) {
    const r = receipts.value[item.businessKey]
    if (r?.status === 'created' && !r.flowSubmitted) pendingSubmit += 1
    if (item.checkStatus === 'exists' || r?.status === 'already_submitted') exists += 1
    else if (item.checkStatus === 'available' && r?.status !== 'created') available += 1
    if (item.warnings.length > 0 || item.checkStatus === 'error' || r?.status === 'failed' || r?.status === 'pending_verification') {
      issues += 1
    }
  }
  return { all: items.value.length, available, pendingSubmit, exists, issues }
})

const filteredItems = computed(() => {
  const kw = filterKeyword.value.trim().toLowerCase()
  return items.value.filter(item => {
    const r = receipts.value[item.businessKey]
    if (activeTab.value === 'available' && (item.checkStatus !== 'available' || r?.status === 'created' || r?.status === 'already_submitted')) {
      return false
    }
    if (activeTab.value === 'pending_submit' && !(r?.status === 'created' && !r.flowSubmitted)) {
      return false
    }
    if (activeTab.value === 'exists' && item.checkStatus !== 'exists' && r?.status !== 'already_submitted') {
      return false
    }
    if (activeTab.value === 'issues' && item.warnings.length === 0 && item.checkStatus !== 'error' && r?.status !== 'failed' && r?.status !== 'pending_verification') {
      return false
    }
    if (!kw) return true
    return (
      item.patentTitle.toLowerCase().includes(kw) ||
      item.applicantNames.join(' ').toLowerCase().includes(kw) ||
      item.contactName.toLowerCase().includes(kw) ||
      item.matchedFileName.toLowerCase().includes(kw) ||
      (r?.caseVolume ?? '').toLowerCase().includes(kw)
    )
  })
})

const selectedItems = computed(() => items.value.filter(i => selectedIds.value.has(i.id)))
const pendingSubmitCount = computed(() =>
  items.value.filter(i => {
    const r = receipts.value[i.businessKey]
    return r?.status === 'created' && Boolean(r.applyId) && !r.flowSubmitted
  }).length
)

const fileSelectOptions = computed(() => [
  { value: '', label: '未匹配文件' },
  ...uploadedFiles.value.map(f => ({
    value: f.id,
    label: f.isArchiveBundle && f.archiveEntries?.length
      ? `${f.name}（ZIP整包 · ${f.archiveEntries.length} 文件）`
      : f.sourceArchive
        ? `${f.name}（来自 ${f.sourceArchive}）`
        : f.name,
  })),
])

const isAllFilteredSelected = computed(() => {
  if (filteredItems.value.length === 0) return false
  return filteredItems.value.every(i => selectedIds.value.has(i.id))
})

function toggleSelectAllFiltered(): void {
  const next = new Set(selectedIds.value)
  if (isAllFilteredSelected.value) {
    for (const i of filteredItems.value) next.delete(i.id)
  } else {
    for (const i of filteredItems.value) {
      if (canSelectForCreate(i)) next.add(i.id)
    }
  }
  selectedIds.value = next
  scheduleDeskPersist()
}

function canSelectForCreate(item: YunnanGridProposalItem): boolean {
  const r = receipts.value[item.businessKey]
  if (r?.status === 'created' || r?.status === 'already_submitted') return false
  if (item.checkStatus !== 'available') return false
  return Boolean(safeTrim(item.patentTitle))
}

function toggleItemSelect(id: string): void {
  const next = new Set(selectedIds.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  selectedIds.value = next
  scheduleDeskPersist()
}

// Intake actions
function fillSampleText(): void {
  rawText.value = YUNNAN_GRID_SAMPLE_WECHAT_TEXT
  parseWechatText()
}

function clearAllIntake(): void {
  rawText.value = ''
  items.value = []
  selectedIds.value = new Set()
  uploadedFiles.value = []
  fileBytesMap.clear()
  statusMessage.value = '已清空输入与清单'
  errorMessage.value = ''
  scheduleDeskPersist()
}

function parseWechatText(): void {
  errorMessage.value = ''
  const parsed = parseYunnanGridWechatBatch(rawText.value, {
    defaultCustomerName: customerName.value,
    defaultAgentName: defaultAgentName.value,
    defaultProcName: defaultProcName.value,
    defaultDueDays: defaultDueDays.value,
    fixedInstruction: fixedInstruction.value,
    includeSearchReport: includeSearchReport.value,
  })
  if (parsed.length === 0) {
    errorMessage.value = '未能从文案中解析出案件信息，请粘贴微信委案文案或直接上传交底书生成。'
    return
  }
  const matched = matchYunnanGridFilesToItems(parsed, uploadedFiles.value)
  items.value = matched
  selectedIds.value = new Set(matched.filter(canSelectForCreate).map(i => i.id))
  const matchedCount = matched.filter(i => i.matchedFileId).length
  statusMessage.value = `已解析 ${matched.length} 件案件${uploadedFiles.value.length ? `，智能匹配交底书 ${matchedCount}/${matched.length} 件` : ''}${isEasyConnected.value ? '，正在前置查重…' : '（连接 EASY 后自动查重）'}。`
  scheduleDeskPersist()
  void syncWalStatesForItems()
  if (isEasyConnected.value) void runDuplicateCheck({ onlyPending: true, auto: true })
}

function rerunSmartMatch(): void {
  if (items.value.length === 0) {
    if (uploadedFiles.value.length > 0) createItemsFromUnmatchedFiles()
    return
  }
  items.value = matchYunnanGridFilesToItems(items.value, uploadedFiles.value)
  const matchedCount = items.value.filter(i => i.matchedFileId).length
  statusMessage.value = `重新智能匹配完成：${matchedCount}/${items.value.length} 件已匹配交底书。`
  scheduleDeskPersist()
}

function createItemsFromUnmatchedFiles(): void {
  const usedIds = new Set(items.value.map(i => i.matchedFileId).filter(Boolean))
  const unmatched = uploadedFiles.value.filter(f => !usedIds.has(f.id))
  if (unmatched.length === 0) {
    statusMessage.value = '当前所有已上传文件均已匹配到案件行。'
    return
  }
  const added = unmatched.map((meta, idx) =>
    createItemFromDisclosureMeta(meta, items.value.length + idx, {
      defaultCustomerName: customerName.value,
      defaultAgentName: defaultAgentName.value,
      defaultProcName: defaultProcName.value,
      defaultDueDays: defaultDueDays.value,
      fixedInstruction: fixedInstruction.value,
      includeSearchReport: includeSearchReport.value,
    })
  )
  items.value = [...items.value, ...added]
  const nextSel = new Set(selectedIds.value)
  for (const a of added) {
    if (canSelectForCreate(a)) nextSel.add(a.id)
  }
  selectedIds.value = nextSel
  statusMessage.value = `已从 ${added.length} 份未匹配交底书自动建立案件行${isEasyConnected.value ? '，正在前置查重…' : '（连接 EASY 后自动查重）'}。`
  scheduleDeskPersist()
  if (isEasyConnected.value) void runDuplicateCheck({ onlyPending: true, auto: true })
}

async function handleFilesSelected(files: FileList | File[]): Promise<void> {
  const list = Array.from(files)
  if (list.length === 0) return
  parsingFiles.value = true
  errorMessage.value = ''
  progressStartedAt.value = Date.now()
  progressDone.value = 0
  progressTotal.value = list.length
  progressLabel.value = '解析技术交底书'
  progressDetail.value = `共 ${list.length} 个文件…`
  try {
    const expanded = await expandUploadedFiles(list, {
      knownTitles: items.value.map(i => i.patentTitle).filter(Boolean),
    })
    if (expanded.length === 0) {
      errorMessage.value = '未在所选文件/压缩包中找到可上传的 .docx / .doc / .pdf 文件。'
      return
    }
    progressTotal.value = expanded.length
    progressDone.value = 0
    const existingFingerprints = new Set(uploadedFiles.value.map(f => f.fingerprint || f.name))
    const newMetas: YunnanGridParsedFileMeta[] = []
    for (const file of expanded) {
      progressDetail.value = file.name
      const fingerprint = computeUploadFingerprint(file.name, file.bytes, file.sourceArchive)
      if (existingFingerprints.has(fingerprint)) {
        progressDone.value += 1
        continue
      }
      const meta = await extractDisclosureDocxMeta(file.bytes, file.name)
      const id = `ygf-${fileSeq++}`
      fileBytesMap.set(id, file.bytes)
      newMetas.push({
        id,
        name: file.name,
        size: file.size,
        mimeType: file.mimeType,
        ...meta,
        fingerprint,
        ...(file.isArchiveBundle ? { isArchiveBundle: true } : {}),
        ...(file.archiveEntries?.length ? { archiveEntries: file.archiveEntries } : {}),
        ...(file.sourceArchive ? { sourceArchive: file.sourceArchive } : {}),
      })
      existingFingerprints.add(fingerprint)
      progressDone.value += 1
    }
    uploadedFiles.value = [...uploadedFiles.value, ...newMetas]
    if (items.value.length > 0) {
      items.value = matchYunnanGridFilesToItems(items.value, uploadedFiles.value)
      const matchedCount = items.value.filter(i => i.matchedFileId).length
      statusMessage.value =
        newMetas.length === 0
          ? `所选文件已在列表中（共 ${uploadedFiles.value.length} 份），已刷新智能匹配状态（${matchedCount}/${items.value.length} 件）。`
          : `已导入 ${newMetas.length} 份文件（共 ${uploadedFiles.value.length} 份），智能匹配 ${matchedCount}/${items.value.length} 件。`
    } else if (rawText.value.trim()) {
      parseWechatText()
    } else {
      createItemsFromUnmatchedFiles()
    }
    scheduleDeskPersist()
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : '读取交底书文件失败。'
  } finally {
    parsingFiles.value = false
    progressLabel.value = ''
    progressDetail.value = ''
    if (fileInputRef.value) fileInputRef.value.value = ''
  }
}

function onFileInputChange(ev: Event): void {
  const input = ev.target as HTMLInputElement
  if (input.files?.length) void handleFilesSelected(input.files)
}

async function onDropFiles(ev: DragEvent): Promise<void> {
  isDragOver.value = false
  const extracted = await extractFilesFromDataTransfer(ev.dataTransfer)
  if (extracted.length > 0) void handleFilesSelected(extracted)
}

function triggerPastePulse(): void {
  isPastePulse.value = true
  if (pastePulseTimer) clearTimeout(pastePulseTimer)
  pastePulseTimer = setTimeout(() => {
    isPastePulse.value = false
  }, 900)
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName.toLowerCase()
  return tag === 'input' || tag === 'textarea' || target.isContentEditable
}

async function handleClipboardPaste(ev: ClipboardEvent, fromDropzone: boolean): Promise<void> {
  const dt = ev.clipboardData
  if (!dt) return
  const hasFileItems =
    (dt.files?.length ?? 0) > 0 ||
    Array.from(dt.items ?? []).some(item => item.kind === 'file')

  if (hasFileItems) {
    ev.preventDefault()
    const extracted = await extractFilesFromDataTransfer(dt)
    if (extracted.length > 0) {
      triggerPastePulse()
      await handleFilesSelected(extracted)
      if (!errorMessage.value) {
        statusMessage.value = `已从剪贴板粘贴 ${extracted.length} 份文件。${statusMessage.value}`
      }
    }
    return
  }

  // Only inspect plain text when pasting on the dropzone or outside editable text inputs
  if (fromDropzone || !isEditableTarget(ev.target)) {
    const text = dt.getData('text/plain') || ''
    if (text && isLikelyWindowsFilePathText(text)) {
      ev.preventDefault()
      errorMessage.value =
        '检测到剪贴板里是 Windows 文件路径文字（例如 Ctrl+Shift+C「复制文件地址」），浏览器安全机制不允许按路径读取本地文件。请在微信或文件资源管理器中直接选中文件按 Ctrl+C 复制，再回到这里按 Ctrl+V 粘贴。'
    }
  }
}

function onDropzonePaste(ev: ClipboardEvent): void {
  void handleClipboardPaste(ev, true)
}

function onWindowPaste(ev: ClipboardEvent): void {
  if (!props.isActive || disposed) return
  void handleClipboardPaste(ev, false)
}

function removeUploadedFile(fileId: string): void {
  uploadedFiles.value = uploadedFiles.value.filter(f => f.id !== fileId)
  fileBytesMap.delete(fileId)
  items.value = items.value.map(item =>
    item.matchedFileId === fileId
      ? { ...item, matchedFileId: '', matchedFileName: '', matchConfidence: 'unmatched', matchScore: 0 }
      : item
  )
  scheduleDeskPersist()
}

function onManualFileMatch(item: YunnanGridProposalItem, fileId: string): void {
  if (!fileId) {
    item.matchedFileId = ''
    item.matchedFileName = ''
    item.matchConfidence = 'unmatched'
    item.matchScore = 0
  } else {
    const file = uploadedFiles.value.find(f => f.id === fileId)
    if (!file) return
    item.matchedFileId = file.id
    item.matchedFileName = file.name
    item.matchConfidence = 'manual'
    item.matchScore = 100
  }
  scheduleDeskPersist()
}

function onPatentTypeChange(item: YunnanGridProposalItem, nextType: string): void {
  item.patentType = nextType
  const isInvention = nextType === '发明'
  item.isEssenceExam = isInvention
  item.isAheadPub = isInvention
  scheduleDeskPersist()
}

function onTitleOrCustomerChange(item: YunnanGridProposalItem): void {
  item.businessKey = buildYunnanGridBusinessKey(item.customerName, item.patentTitle) || item.id
  item.checkStatus = 'pending'
  item.checkMessage = ''
  const nextSel = new Set(selectedIds.value)
  if (nextSel.delete(item.id)) selectedIds.value = nextSel
  scheduleDeskPersist()
}

function onApplicantsChange(item: YunnanGridProposalItem, raw: string): void {
  item.applicantNames = splitApplicantNames(raw)
  scheduleDeskPersist()
}

function rebuildItemRemark(item: YunnanGridProposalItem): void {
  if (Array.isArray(item.contacts) && item.contacts.length > 0) {
    item.contacts[0] = {
      ...item.contacts[0],
      name: item.contactName,
      phone: item.contactPhone,
      email: item.contactEmail,
    }
  }
  item.remark = buildYunnanGridCaseRemark({
    contactLabel: item.contactLabel,
    contactName: item.contactName,
    contactPhone: item.contactPhone,
    contactEmail: item.contactEmail,
    contacts: item.contacts,
    extraTechPhone: item.extraContactPhone,
    fixedInstruction: fixedInstruction.value,
  })
  scheduleDeskPersist()
}

function applyDefaultsToAllRows(): void {
  const due = computeYunnanGridDueDate(new Date(), defaultDueDays.value)
  for (const item of items.value) {
    item.customerName = safeTrim(customerName.value) || YUNNAN_GRID_DEFAULT_CUSTOMER_NAME
    item.agentName = safeTrim(defaultAgentName.value) || YUNNAN_GRID_DEFAULT_AGENT_NAME
    item.procName = safeTrim(defaultProcName.value) || YUNNAN_GRID_DEFAULT_PROC_NAME
    item.dueDate = due
    item.includeSearchReport = includeSearchReport.value
    item.businessKey = buildYunnanGridBusinessKey(item.customerName, item.patentTitle) || item.id
    rebuildItemRemark(item)
  }
  statusMessage.value = '已将当前固定规则与默认参数应用到全部案件行。'
  scheduleDeskPersist()
}

// Download built-in 查新检索报告.docx
function triggerBytesDownload(bytes: Uint8Array, fileName: string): void {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  const blob = new Blob([copy], {
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = fileName
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

async function downloadSearchReportTemplate(patentTitle = ''): Promise<void> {
  try {
    const bytes = await buildSearchReportDocxBytes(patentTitle)
    triggerBytesDownload(bytes, buildSearchReportFileName(patentTitle))
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : '生成查新检索报告模板失败。'
  }
}

// 6-way concurrent EASY duplicate check (upfront & fail-closed before create)
async function runDuplicateCheck(options: { onlyPending?: boolean; auto?: boolean } = {}): Promise<void> {
  if (!isEasyConnected.value) {
    if (!options.auto) errorMessage.value = '请先在浏览器中登录并连接 EASY 系统。'
    return
  }
  if (runningPreflight.value) return
  const targets = items.value.filter(i => {
    if (!safeTrim(i.patentTitle)) return false
    const r = receipts.value[i.businessKey]
    if (options.onlyPending && (r?.status === 'created' || r?.status === 'already_submitted')) return false
    return !options.onlyPending || i.checkStatus === 'pending' || i.checkStatus === 'error'
  })
  if (targets.length === 0) {
    if (!options.auto) errorMessage.value = '请先解析文案或导入交底书。'
    return
  }
  runningPreflight.value = true
  errorMessage.value = ''
  progressStartedAt.value = Date.now()
  progressDone.value = 0
  progressTotal.value = targets.length
  progressLabel.value = '6 路查重'
  progressDetail.value = '正在并发查重（客户 + 案件名称）…'

  const pool = new PermitPool(CONCURRENCY)
  try {
    await Promise.all(
      targets.map(item =>
        pool.run(async () => {
          item.checkStatus = 'checking'
          item.checkMessage = '查重中…'
          const pendingSel = new Set(selectedIds.value)
          if (pendingSel.delete(item.id)) selectedIds.value = pendingSel
          progressDetail.value = safeTrim(item.patentTitle)
          const custName = safeTrim(item.customerName) || YUNNAN_GRID_DEFAULT_CUSTOMER_NAME
          const custKey = custName.includes('云南电网') ? '云南电网' : custName
          try {
            const res = await bridge.request({
              type: MessageType.SearchFiles,
              payload: {
                query: {
                  resolvedFields: {
                    customer_name_vague: custKey,
                    case_name: safeTrim(item.patentTitle),
                  },
                  pageIndex: 1,
                  pageSize: 50,
                },
                timeoutMs: 60_000,
                batch: true,
              },
            })
            if (res.type === MessageType.SearchFilesResult && res.payload.ok) {
              const targetNorm = normalizeCompareText(safeTrim(item.patentTitle))
              const hits = (res.payload.data.items ?? []).filter(r => {
                const name = String(r.caseName ?? '')
                return normalizeCompareText(name) === targetNorm
              })
              item.existingCount = hits.length
              if (hits.length > 0) {
                item.checkStatus = 'exists'
                item.existingCaseId = hits[0].caseId || ''
                item.existingCaseVolume = hits[0].caseVolume || ''
                item.checkMessage = `已存在 ${hits.length} 条同名案${item.existingCaseVolume ? `（${item.existingCaseVolume}）` : ''}`
                const nextSel = new Set(selectedIds.value)
                nextSel.delete(item.id)
                selectedIds.value = nextSel
              } else {
                item.checkStatus = 'available'
                item.checkMessage = '未建案，可新建'
                if (canSelectForCreate(item)) {
                  const nextSel = new Set(selectedIds.value)
                  nextSel.add(item.id)
                  selectedIds.value = nextSel
                }
              }
            } else {
              item.checkStatus = 'error'
              item.checkMessage =
                res.type === MessageType.SearchFilesResult && !res.payload.ok
                  ? res.payload.error.message
                  : '查重返回异常'
              const nextSel = new Set(selectedIds.value)
              nextSel.delete(item.id)
              selectedIds.value = nextSel
            }
          } catch (err) {
            item.checkStatus = 'error'
            item.checkMessage = err instanceof Error ? err.message : '查重异常'
            const nextSel = new Set(selectedIds.value)
            nextSel.delete(item.id)
            selectedIds.value = nextSel
          } finally {
            progressDone.value += 1
          }
        })
      )
    )
    statusMessage.value = `查重完成：可新建 ${counts.value.available} 件，已存在 ${counts.value.exists} 件${counts.value.issues > 0 ? `，提醒/异常 ${counts.value.issues} 件` : ''}。`
    scheduleDeskPersist()
  } finally {
    runningPreflight.value = false
    progressLabel.value = ''
    progressDetail.value = ''
  }
}

watch(isEasyConnected, connected => {
  if (!connected || items.value.length === 0) return
  if (items.value.some(i => i.checkStatus === 'pending' && safeTrim(i.patentTitle))) {
    void runDuplicateCheck({ onlyPending: true, auto: true })
  }
})

function buildSubmitPayload(item: YunnanGridProposalItem): YunnanGridProposalSubmitPayload {
  const safeCustomer = safeTrim(item.customerName) || YUNNAN_GRID_DEFAULT_CUSTOMER_NAME
  return {
    businessKey: safeTrim(item.businessKey) || buildYunnanGridBusinessKey(safeCustomer, safeTrim(item.patentTitle)) || item.id,
    patentTitle: safeTrim(item.patentTitle),
    patentType: safeTrim(item.patentType) || '发明',
    applyTypeId: '',
    customerName: safeCustomer,
    applicantNames: Array.isArray(item.applicantNames) && item.applicantNames.length ? [...item.applicantNames] : [safeCustomer],
    contactName: safeTrim(item.contactName),
    contactPhone: safeTrim(item.contactPhone),
    contactEmail: safeTrim(item.contactEmail),
    contacts: Array.isArray(item.contacts) ? item.contacts.map(c => ({ ...c })) : undefined,
    bindContact: bindContact.value,
    agentName: safeTrim(item.agentName) || YUNNAN_GRID_DEFAULT_AGENT_NAME,
    procName: safeTrim(item.procName) || YUNNAN_GRID_DEFAULT_PROC_NAME,
    dueDate: safeTrim(item.dueDate) || computeYunnanGridDueDate(new Date(), defaultDueDays.value),
    isEssenceExam: Boolean(item.isEssenceExam),
    isAheadPub: Boolean(item.isAheadPub),
    isFeeReduce: Boolean(item.isFeeReduce),
    isFeeMonitor: item.isFeeMonitor !== false,
    remark: safeTrim(item.remark),
  }
}

async function buildUploadPayloads(item: YunnanGridProposalItem): Promise<GeelyUploadFilePayload[]> {
  const files: GeelyUploadFilePayload[] = []
  if (item.matchedFileId) {
    const meta = uploadedFiles.value.find(f => f.id === item.matchedFileId)
    const bytes = fileBytesMap.get(item.matchedFileId)
    if (meta && bytes) {
      files.push({
        name: meta.name,
        mimeType: meta.mimeType,
        base64: bytesToBase64(bytes),
      })
    }
  }
  if (item.includeSearchReport) {
    files.push(await buildSearchReportUploadPayload(item.patentTitle))
  }
  return files
}

import { executeWorkflowAction } from '../../workflow/runtime/execution-runtime'

async function runBatchCreate(resumeOnlyItem?: YunnanGridProposalItem): Promise<void> {
  await executeWorkflowAction({
    workflowId: 'yunnanGridProposal',
    completionMode: 'explicit',
    action: async handle => {
      const targetCount = resumeOnlyItem ? 1 : selectedItems.value.length
      if (targetCount > 0) handle.recordResult({ outcome: 'detected', count: targetCount })
      await runBatchCreateInner(resumeOnlyItem)
      if (errorMessage.value) {
        handle.fail(new Error(errorMessage.value))
      } else {
        handle.complete({ status: targetCount > 0 ? 'success' : 'no_op' })
      }
    },
  })
}

async function runBatchCreateInner(resumeOnlyItem?: YunnanGridProposalItem): Promise<void> {
  if (!isEasyConnected.value) {
    errorMessage.value = '请先连接并登录 EASY 系统。'
    return
  }
  if (!writeSwitchOpen.value) {
    errorMessage.value = '系统「写开关」尚未开启，请先在右上角或设置页开启写开关后再执行自动建案。'
    return
  }
  const targets = resumeOnlyItem ? [resumeOnlyItem] : selectedItems.value.filter(canSelectForCreate)
  if (targets.length === 0) {
    errorMessage.value = '请先勾选待建案的有效行。'
    return
  }

  const missingDisclosureCount = targets.filter(i => !i.matchedFileId || !fileBytesMap.has(i.matchedFileId)).length
  const host = currentAccount.value?.easyOrigin.replace(/^https?:\/\//, '') ?? ''
  const confirmed = await confirmDialog({
    title: resumeOnlyItem ? '确认续传建案' : `确认批量立案（${targets.length} 件）`,
    message: [
      `目标站点：${host}`,
      `默认客户：${customerName.value} · 配案人：${defaultAgentName.value} · 承办：${defaultProcName.value}`,
      `附件规则：技术交底书${includeSearchReport.value ? ' + 内置查新检索报告.docx' : ''}（文件描述均选「技术交底书」）`,
      `发明人：按规则不填写`,
      missingDisclosureCount > 0 ? `注意：有 ${missingDisclosureCount} 件未匹配到技术交底书本地文件，将仅上传查新检索报告（若开启）。` : '',
      submitFlowConfig.value.autoSubmitAfterCreate ? `建案完成后将自动提审给：${submitFlowConfig.value.reviewerName || submitFlowConfig.value.reviewerId}` : '',
    ]
      .filter(Boolean)
      .join('\n'),
    confirmLabel: resumeOnlyItem ? '确认续传' : '开始立案',
    cancelLabel: '取消',
  })
  if (!confirmed) return

  runningCreate.value = true
  errorMessage.value = ''
  progressStartedAt.value = Date.now()
  progressDone.value = 0
  progressTotal.value = targets.length
  progressLabel.value = '云南电网立案'
  let okCount = 0
  let failCount = 0

  try {
    for (const item of targets) {
      if (disposed) break
      progressDetail.value = `(${progressDone.value + 1}/${targets.length}) ${safeTrim(item.patentTitle)}`
      try {
        const payload = buildSubmitPayload(item)
        const uploadFiles = await buildUploadPayloads(item)
        const prevReceipt = receipts.value[item.businessKey]
        const res = await executeYunnanGridProposal(payload, uploadFiles, prevReceipt?.canResume ? prevReceipt.applyId : undefined)
        if (res.receipt) {
          receipts.value = { ...receipts.value, [item.businessKey]: res.receipt }
        }
        if (res.ok && res.receipt?.status === 'created') {
          okCount += 1
          const nextSel = new Set(selectedIds.value)
          nextSel.delete(item.id)
          selectedIds.value = nextSel
          if (submitFlowConfig.value.autoSubmitAfterCreate && res.receipt.applyId && !res.receipt.flowSubmitted) {
            await submitSingleFlow(item, res.receipt)
          }
        } else if (res.receipt?.status === 'already_submitted') {
          item.checkStatus = 'exists'
          if (res.receipt.existingCaseId) item.existingCaseId = res.receipt.existingCaseId
          if (res.receipt.caseVolume) item.existingCaseVolume = res.receipt.caseVolume
          item.checkMessage = `已存在${res.receipt.caseVolume ? `（${res.receipt.caseVolume}）` : '（跳过新建）'}`
        } else {
          failCount += 1
          if (res.error) errorMessage.value = res.error
        }
      } catch (err) {
        failCount += 1
        const msg = err instanceof Error ? err.message : '建案执行异常'
        errorMessage.value = msg
        receipts.value = {
          ...receipts.value,
          [item.businessKey]: {
            businessKey: item.businessKey,
            patentTitle: safeTrim(item.patentTitle),
            status: 'failed',
            steps: [{ name: '执行立案', ok: false, detail: msg }],
            finishedAt: new Date().toISOString(),
            error: msg,
            writeStarted: false,
            retryable: true,
          },
        }
      }
      progressDone.value += 1
      scheduleDeskPersist()
    }
    statusMessage.value = `批量立案完成：成功 ${okCount} 件${failCount > 0 ? `，失败/待核验 ${failCount} 件` : ''}。`
  } finally {
    runningCreate.value = false
    progressLabel.value = ''
    progressDetail.value = ''
  }
}

async function submitSingleFlow(item: YunnanGridProposalItem, receipt: YunnanGridProposalReceipt): Promise<boolean> {
  if (!receipt.applyId) return false
  if (!writeSwitchOpen.value) {
    errorMessage.value = '请先开启「写开关」后再执行提审。'
    return false
  }
  try {
    const res = await submitYunnanGridProposalFlow(receipt.applyId, item.businessKey, {
      reviewerId: submitFlowConfig.value.reviewerId || currentAccount.value?.operatorId || '',
      reviewerName: submitFlowConfig.value.reviewerName || connection.value.displayName || '',
      urgencyId: submitFlowConfig.value.urgencyId,
      remark: submitFlowConfig.value.remark,
    })
    if (res.ok && res.submitted) {
      receipts.value = {
        ...receipts.value,
        [item.businessKey]: {
          ...receipt,
          flowSubmitted: true,
          flowSubmitLabel: res.nodeLabel || '已提审',
        },
      }
      scheduleDeskPersist()
      return true
    }
    errorMessage.value = res.error || `「${item.patentTitle}」提审未成功`
    return false
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : `「${item.patentTitle}」提审异常`
    return false
  }
}

async function submitAllPendingFlows(): Promise<void> {
  const targets = items.value
    .map(item => ({ item, receipt: receipts.value[item.businessKey] }))
    .filter(({ receipt }) => receipt?.status === 'created' && Boolean(receipt.applyId) && !receipt.flowSubmitted)
  if (targets.length === 0) return
  if (!writeSwitchOpen.value) {
    errorMessage.value = '请先开启「写开关」后再执行一键提审。'
    return
  }
  const ok = await confirmDialog({
    title: `一键提审（${targets.length} 件）`,
    message: `审核人：${submitFlowConfig.value.reviewerName || submitFlowConfig.value.reviewerId}\n确定将全部已建案未提审提案提交审核吗？`,
    confirmLabel: '确认提审',
    cancelLabel: '取消',
  })
  if (!ok) return

  runningSubmitAll.value = true
  progressStartedAt.value = Date.now()
  progressDone.value = 0
  progressTotal.value = targets.length
  progressLabel.value = '批量提审'
  let passed = 0
  try {
    for (const { item, receipt } of targets) {
      progressDetail.value = `(${progressDone.value + 1}/${targets.length}) ${safeTrim(item.patentTitle)}`
      if (receipt && (await submitSingleFlow(item, receipt))) passed += 1
      progressDone.value += 1
    }
    statusMessage.value = `一键提审完成：成功 ${passed}/${targets.length} 件。`
  } finally {
    runningSubmitAll.value = false
    progressLabel.value = ''
    progressDetail.value = ''
  }
}

async function verifySingleItem(item: YunnanGridProposalItem): Promise<void> {
  const r = receipts.value[item.businessKey]
  const expectedFileNames: string[] = []
  if (item.matchedFileName) expectedFileNames.push(item.matchedFileName)
  if (item.includeSearchReport) expectedFileNames.push(buildSearchReportFileName(item.patentTitle))

  try {
    const res = await verifyYunnanGridProposal({
      businessKey: item.businessKey,
      patentTitle: safeTrim(item.patentTitle),
      customerName: safeTrim(item.customerName),
      applyId: r?.applyId,
      expectedFileNames,
    })
    if (res.receipt) {
      receipts.value = {
        ...receipts.value,
        [item.businessKey]: {
          ...res.receipt,
          patentTitle: res.receipt.patentTitle || safeTrim(item.patentTitle),
        },
      }
      scheduleDeskPersist()
      statusMessage.value = `核验「${item.patentTitle}」：${res.receipt.steps.at(-1)?.detail || res.receipt.status}`
    } else {
      errorMessage.value = res.error || '核验失败'
    }
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : '核验异常'
  }
}

async function openInEasy(item: YunnanGridProposalItem): Promise<void> {
  const r = receipts.value[item.businessKey]
  try {
    if (r?.applyId) {
      const res = await openYunnanGridEasyProposal(r.applyId, safeTrim(item.patentTitle))
      if (!res.ok) errorMessage.value = res.error || '打开 EASY 提案页失败'
      return
    }
    const res = await openYunnanGridEasyCase({
      caseId: r?.existingCaseId || item.existingCaseId,
      caseVolume: r?.caseVolume || item.existingCaseVolume,
      patentTitle: safeTrim(item.patentTitle),
      customerName: safeTrim(item.customerName),
    })
    if (!res.ok) errorMessage.value = res.error || '打开 EASY 案件页失败'
  } catch (err) {
    errorMessage.value = err instanceof Error ? err.message : '打开 EASY 页面失败'
  }
}

function exportChecklistExcel(): void {
  if (items.value.length === 0) return
  const sheets = buildYunnanGridExportSheets(items.value, receipts.value)
  const stamp = new Date().toISOString().slice(0, 10)
  downloadXlsxSheets(sheets, `云南电网立案清单-${stamp}.xlsx`)
}

function toggleRowExpand(id: string): void {
  const next = new Set(expandedIds.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  expandedIds.value = next
}

function flagSummaryText(item: YunnanGridProposalItem): string {
  const parts: string[] = []
  if (item.isEssenceExam) parts.push('实审')
  if (item.isAheadPub) parts.push('公布')
  if (item.isFeeReduce) parts.push('费减')
  return parts.length > 0 ? parts.join('·') : '不费减'
}

function statusBadgeText(item: YunnanGridProposalItem): string {
  const r = receipts.value[item.businessKey]
  if (r?.flowSubmitted) return `已提审（${r.flowSubmitLabel || '完成'}）`
  if (r?.status === 'created') return r.caseVolume ? `已建案 · ${r.caseVolume}` : '已建案'
  if (r?.status === 'pending_verification') return '待核验'
  if (r?.status === 'already_submitted') return '已存在（跳过）'
  if (r?.status === 'failed') return '建案失败'
  if (item.checkStatus === 'checking') return '查重中…'
  if (item.checkStatus === 'exists') return `已存在 (${item.existingCount})`
  if (item.checkStatus === 'available') return '可新建'
  if (item.checkStatus === 'error') return '查重异常'
  return '待查重'
}

function statusBadgeClass(item: YunnanGridProposalItem): string {
  const r = receipts.value[item.businessKey]
  if (r?.flowSubmitted || r?.status === 'created' || item.checkStatus === 'available') return 'yg-badge-ok'
  if (r?.status === 'pending_verification') return 'yg-badge-warn'
  if (r?.status === 'failed' || item.checkStatus === 'error') return 'yg-badge-err'
  if (r?.status === 'already_submitted' || item.checkStatus === 'exists') return 'yg-badge-muted'
  return 'yg-badge-idle'
}

watch(
  () => [currentAccount.value?.easyOrigin, currentAccount.value?.operatorId],
  () => {
    applyDefaultSubmitReviewer()
    void loadSubmitReviewers()
    void loadUndertakers()
    void restoreDeskSnapshot()
  }
)

onMounted(() => {
  loadSavedSubmitFlowConfig()
  applyDefaultSubmitReviewer()
  void loadSubmitReviewers()
  void loadUndertakers()
  void restoreDeskSnapshot()
  window.addEventListener('paste', onWindowPaste)
})

onBeforeUnmount(() => {
  disposed = true
  window.removeEventListener('paste', onWindowPaste)
  if (deskPersistTimer) clearTimeout(deskPersistTimer)
  if (pastePulseTimer) clearTimeout(pastePulseTimer)
  void persistDeskSnapshot()
})
</script>

<template>
  <section class="yg-page" :class="{ 'yg-embedded': embedded }">
    <!-- Top Header -->
    <header class="yg-header">
      <div class="yg-header-left">
        <button v-if="!embedded" type="button" class="yg-btn yg-btn-ghost" @click="$emit('back')">← 返回工作流</button>
        <div>
          <h2 class="yg-title">云南电网立案</h2>
          <p class="yg-subtitle">微信委案文案批量解析 · 技术交底书智能匹配 · 内置查新检索报告自动随案上传</p>
        </div>
      </div>
      <div class="yg-header-right">
        <span class="yg-pill" :class="isEasyConnected ? 'yg-pill-ok' : 'yg-pill-warn'">{{ easyBadgeText }}</span>
        <span class="yg-pill" :class="writeSwitchOpen ? 'yg-pill-ok' : 'yg-pill-muted'">
          {{ writeSwitchOpen ? '写开关已开' : '写开关已关（只读）' }}
        </span>
      </div>
    </header>

    <!-- Fixed Rules Bar -->
    <div class="yg-rules-bar">
      <div class="yg-rules-chips">
        <span class="yg-rule-chip">客户：{{ customerName }}</span>
        <span class="yg-rule-chip">基本信息：普通新申请</span>
        <span class="yg-rule-chip">承办：{{ defaultProcName }}</span>
        <span class="yg-rule-chip">配案：{{ defaultAgentName }}</span>
        <span class="yg-rule-chip">绝限：今天+{{ defaultDueDays }}天（周末顺延）</span>
        <span class="yg-rule-chip">发明默认：实审 + 公布 · 不费减 · 监控年费：是</span>
        <span class="yg-rule-chip">客户联系人：默认绑定（发明人/技术联系人）</span>
        <span class="yg-rule-chip">发明人：不填写</span>
        <span class="yg-rule-chip">附件描述：均为「技术交底书」</span>
      </div>
      <div class="yg-rules-actions">
        <label class="yg-inline-check">
          <input v-model="includeSearchReport" type="checkbox" @change="applyDefaultsToAllRows" />
          自动附带内置查新检索报告
        </label>
        <button type="button" class="yg-btn yg-btn-sm" @click="downloadSearchReportTemplate('')">
          下载空白查新检索报告 (.docx)
        </button>
        <button type="button" class="yg-btn yg-btn-sm yg-btn-ghost" @click="showConfigPanel = !showConfigPanel">
          {{ showConfigPanel ? '收起默认配置' : '调整默认配置' }}
        </button>
      </div>
    </div>

    <!-- Collapsible Defaults Panel -->
    <div v-if="showConfigPanel" class="yg-config-panel">
      <div class="yg-config-row-4">
        <label class="yg-field">
          <span>默认 EASY 客户</span>
          <input v-model="customerName" type="text" class="yg-input yg-config-input" />
        </label>
        <div class="yg-field">
          <div class="yg-field-label-row">
            <span>默认配案人（承办人）</span>
            <button
              type="button"
              class="yg-field-refresh"
              :disabled="loadingUndertakers || !isEasyConnected"
              :title="undertakersLoaded ? `已加载 ${undertakerOptions.length} 位人员，点击刷新` : '从 EASY 动态加载人员'"
              @click="loadUndertakers(true)"
            >
              {{ loadingUndertakers ? '加载中…' : undertakersLoaded ? `刷新 (${undertakerOptions.length})` : '加载人员' }}
            </button>
          </div>
          <ThemeSelect
            v-model="defaultAgentName"
            :options="defaultAgentSelectOptions"
            placeholder="选择配案人"
          />
        </div>
        <div class="yg-field">
          <span>默认承办事项</span>
          <ThemeSelect
            v-model="defaultProcName"
            :options="YUNNAN_GRID_PROC_OPTIONS.map(v => ({ value: v, label: v }))"
          />
        </div>
        <label class="yg-field">
          <span>默认绝限天数（+N 天）</span>
          <input v-model.number="defaultDueDays" type="number" min="0" max="60" class="yg-input yg-config-input" />
        </label>
      </div>
      <div class="yg-config-row-full">
        <label class="yg-field">
          <span>固定备注要求</span>
          <input v-model="fixedInstruction" type="text" class="yg-input yg-config-input" />
        </label>
      </div>
      <div class="yg-config-footer">
        <label class="yg-config-check">
          <input v-model="bindContact" type="checkbox" @change="scheduleDeskPersist" />
          <span>自动将联系人绑定至 EASY 客户联系人库（默认开启，有发明人填发明人，发明人与技术联系人都有时均绑定）</span>
        </label>
        <div class="yg-config-footer-actions">
          <button type="button" class="yg-btn yg-btn-sm yg-btn-ghost" @click="resetDefaultsToFixed">
            恢复默认规则
          </button>
          <button type="button" class="yg-btn yg-btn-sm yg-btn-primary" @click="applyDefaultsToAllRows">
            应用到当前全部案件行
          </button>
        </div>
      </div>
    </div>

    <!-- Intake Grid: WeChat text + File Dropzone -->
    <div class="yg-intake-grid">
      <div class="yg-card">
        <div class="yg-card-head">
          <strong>1. 粘贴微信委案文案（支持批量）</strong>
          <div class="yg-card-actions">
            <button type="button" class="yg-btn yg-btn-sm yg-btn-ghost" @click="fillSampleText">填入示例</button>
            <button type="button" class="yg-btn yg-btn-sm yg-btn-ghost" @click="clearAllIntake">清空</button>
          </div>
        </div>
        <textarea
          v-model="rawText"
          class="yg-textarea"
          rows="6"
          placeholder="粘贴来自微信的单件或多件委案文案，支持 --- 分隔、多条「您好，请查收…」或包含多个「案件名称：…」的文本。"
          @input="scheduleDeskPersist"
        />
        <div class="yg-card-foot">
          <button type="button" class="yg-btn yg-btn-primary" :disabled="isBusy" @click="parseWechatText">
            智能解析文案
          </button>
          <span class="yg-hint">解析后会自动与右侧交底书智能匹配，并补全缺失的申请人/联系人/类型。</span>
        </div>
      </div>

      <div class="yg-card">
        <div class="yg-card-head">
          <strong>2. 上传技术交底书（点击 / 拖拽 / Ctrl+V 粘贴 / ZIP）</strong>
          <div class="yg-card-actions">
            <button
              type="button"
              class="yg-btn yg-btn-sm yg-btn-ghost"
              :disabled="uploadedFiles.length === 0"
              @click="rerunSmartMatch"
            >
              重新智能匹配
            </button>
            <button
              type="button"
              class="yg-btn yg-btn-sm yg-btn-ghost"
              :disabled="uploadedFiles.length === 0"
              @click="createItemsFromUnmatchedFiles"
            >
              从无文案交底书建行
            </button>
          </div>
        </div>
        <div
          ref="dropzoneRef"
          class="yg-dropzone"
          tabindex="0"
          :class="{ 'yg-dropzone-active': isDragOver, 'yg-dropzone-pulse': isPastePulse }"
          @dragover.prevent="isDragOver = true"
          @dragleave.prevent="isDragOver = false"
          @drop.prevent="onDropFiles"
          @paste="onDropzonePaste"
          @click="fileInputRef?.click()"
        >
          <input
            ref="fileInputRef"
            type="file"
            multiple
            accept=".docx,.doc,.pdf,.zip"
            style="display: none"
            @change="onFileInputChange"
          />
          <p class="yg-drop-title">点击选择 · 拖拽文件/文件夹 · 或直接 <kbd class="yg-kbd">Ctrl+V</kbd> 粘贴文件</p>
          <p class="yg-hint">
            支持微信电脑版或资源管理器 <kbd class="yg-kbd">Ctrl+C</kbd> 复制文件后直接粘贴（`.docx` / `.doc` / `.pdf` / `.zip`），自动解析表格字段并智能配对。
          </p>
        </div>
        <div v-if="uploadedFiles.length > 0" class="yg-file-list">
          <div v-for="file in uploadedFiles" :key="file.id" class="yg-file-chip">
            <span class="yg-file-name" :title="file.name">{{ file.name }}</span>
            <span
              v-if="file.isArchiveBundle && file.archiveEntries?.length"
              class="yg-file-bundle"
              :title="file.archiveEntries.join('\n')"
            >ZIP整包 · {{ file.archiveEntries.length }} 文件</span>
            <span v-else-if="file.sourceArchive" class="yg-file-meta">来自：{{ file.sourceArchive }}</span>
            <span v-if="file.extractedTitle" class="yg-file-meta">识别名称：{{ file.extractedTitle }}</span>
            <span v-if="file.parseWarning" class="yg-file-warn">{{ file.parseWarning }}</span>
            <button type="button" class="yg-file-del" title="移除" @click.stop="removeUploadedFile(file.id)">×</button>
          </div>
        </div>
      </div>
    </div>

    <!-- Status / Error -->
    <p v-if="errorMessage" class="yg-msg yg-msg-err">{{ errorMessage }}</p>
    <p v-else-if="statusMessage" class="yg-msg yg-msg-info">{{ statusMessage }}</p>

    <!-- Action Toolbar -->
    <div class="yg-toolbar">
      <div class="yg-tabs">
        <button type="button" class="yg-tab" :class="{ active: activeTab === 'all' }" @click="activeTab = 'all'">
          全部 ({{ counts.all }})
        </button>
        <button type="button" class="yg-tab" :class="{ active: activeTab === 'available' }" @click="activeTab = 'available'">
          可新建 ({{ counts.available }})
        </button>
        <button type="button" class="yg-tab" :class="{ active: activeTab === 'pending_submit' }" @click="activeTab = 'pending_submit'">
          待提审 ({{ counts.pendingSubmit }})
        </button>
        <button type="button" class="yg-tab" :class="{ active: activeTab === 'exists' }" @click="activeTab = 'exists'">
          已存在 ({{ counts.exists }})
        </button>
        <button type="button" class="yg-tab" :class="{ active: activeTab === 'issues' }" @click="activeTab = 'issues'">
          提醒/异常 ({{ counts.issues }})
        </button>
      </div>
      <div class="yg-toolbar-actions">
        <input v-model="filterKeyword" type="search" class="yg-input yg-search" placeholder="筛选名称/申请人/联系人/文号" />
        <button type="button" class="yg-btn" :disabled="isBusy || items.length === 0" @click="runDuplicateCheck()">
          6 路查重
        </button>
        <button type="button" class="yg-btn" :disabled="items.length === 0" @click="exportChecklistExcel">
          导出清单 (.xlsx)
        </button>
        <button
          type="button"
          class="yg-btn yg-btn-primary"
          :disabled="isBusy || selectedItems.length === 0"
          @click="runBatchCreate()"
        >
          批量立案 ({{ selectedItems.length }})
        </button>
      </div>
    </div>

    <!-- Flow Submission Bar -->
    <WorkflowSubmitBar
      v-model:auto-submit="submitFlowConfig.autoSubmitAfterCreate"
      auto-submit-label="建案后自动提审"
      v-model:reviewer-id="selectedSubmitReviewerId"
      reviewer-label="审核人"
      :reviewer-options="reviewerSelectOptions"
      v-model:urgency-id="submitFlowConfig.urgencyId"
      urgency-label="紧急度"
      :urgency-options="EASY_FLOW_URGENCY_OPTIONS"
      :show-remark="false"
      @open-reviewers="loadSubmitReviewers"
    >
      <template #actions>
        <button
          type="button"
          class="yg-btn yg-btn-sm"
          :disabled="isBusy || pendingSubmitCount === 0"
          @click="submitAllPendingFlows"
        >
          一键提审所有 ({{ pendingSubmitCount }})
        </button>
      </template>
    </WorkflowSubmitBar>

    <!-- Summary Table with Inline Expandable Detail Row -->
    <div class="yg-table-wrap">
      <table class="yg-table">
        <thead>
          <tr>
            <th style="width: 36px">
              <input type="checkbox" :checked="isAllFilteredSelected" @change="toggleSelectAllFiltered" />
            </th>
            <th>案件名称</th>
            <th>类型</th>
            <th>申请人</th>
            <th>联系人</th>
            <th>交底书 & 检索报告</th>
            <th>承办 / 配案 / 绝限</th>
            <th>状态</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="filteredItems.length === 0">
            <td colspan="9" class="yg-empty">
              暂无案件。请在上方粘贴微信委案文案点击「智能解析文案」，或直接上传技术交底书。
            </td>
          </tr>
          <template v-for="item in filteredItems" :key="item.id">
            <tr class="yg-summary-row" :class="{ 'is-expanded': expandedIds.has(item.id) }">
              <td>
                <input
                  type="checkbox"
                  :checked="selectedIds.has(item.id)"
                  :disabled="!canSelectForCreate(item)"
                  @change="toggleItemSelect(item.id)"
                />
              </td>
              <td>
                <div class="yg-single-line yg-col-title" :title="item.patentTitle">
                  <span v-if="item.warnings.length" class="yg-warn-tag" :title="item.warnings.join('；')">⚠</span>
                  {{ item.patentTitle || '（未填写案件名称）' }}
                </div>
              </td>
              <td>
                <span class="yg-type-pill">{{ item.patentType }}</span>
              </td>
              <td>
                <div class="yg-single-line yg-col-applicant" :title="item.applicantNames.join('；')">
                  {{ item.applicantNames.join('；') || '—' }}
                </div>
              </td>
              <td>
                <div
                  class="yg-single-line yg-col-contact"
                  :title="item.contacts?.length
                    ? item.contacts.map(c => `${c.role}：${[c.name, c.phone, c.email].filter(Boolean).join(' ')}`).join('\n')
                    : [item.contactName, item.contactPhone, item.contactEmail].filter(Boolean).join(' · ')"
                >
                  {{
                    item.contacts && item.contacts.length > 1
                      ? item.contacts.map(c => c.name).filter(Boolean).join('、')
                      : [item.contactName, item.contactPhone || item.contactEmail].filter(Boolean).join(' ') || '—'
                  }}
                </div>
              </td>
              <td>
                <div class="yg-inline-file">
                  <span class="yg-file-ellipsis" :title="item.matchedFileName || '未匹配技术交底书'">
                    {{ item.matchedFileName || '未匹配交底书' }}
                  </span>
                  <span class="yg-match-tag" :class="item.matchedFileId ? 'ok' : 'warn'">
                    {{ MATCH_CONFIDENCE_LABELS[item.matchConfidence] }}
                  </span>
                  <span v-if="item.includeSearchReport" class="yg-cell-muted">+报告</span>
                  <button
                    type="button"
                    class="yg-link-btn"
                    title="下载带本案名称的查新检索报告"
                    @click="downloadSearchReportTemplate(item.patentTitle)"
                  >
                    下载
                  </button>
                </div>
              </td>
              <td>
                <div class="yg-single-line yg-col-meta" :title="`${item.procName} · ${item.agentName} · ${item.dueDate} · ${flagSummaryText(item)}`">
                  {{ item.procName }} · {{ item.agentName }} · {{ item.dueDate }}
                </div>
              </td>
              <td>
                <span
                  class="yg-badge"
                  :class="statusBadgeClass(item)"
                  :title="receipts[item.businessKey]?.error || statusBadgeText(item)"
                >
                  {{ statusBadgeText(item) }}
                </span>
              </td>
              <td>
                <div class="yg-row-actions">
                  <button
                    type="button"
                    class="yg-btn yg-btn-xs"
                    :class="{ 'yg-btn-detail-open': expandedIds.has(item.id) }"
                    @click="toggleRowExpand(item.id)"
                  >
                    {{ expandedIds.has(item.id) ? '收起' : '详情' }}
                  </button>
                  <button
                    v-if="receipts[item.businessKey]?.applyId || receipts[item.businessKey]?.status === 'failed' || receipts[item.businessKey]?.status === 'pending_verification'"
                    type="button"
                    class="yg-btn yg-btn-xs"
                    @click="verifySingleItem(item)"
                  >
                    核验
                  </button>
                  <button
                    v-if="receipts[item.businessKey]?.canResume"
                    type="button"
                    class="yg-btn yg-btn-xs"
                    @click="runBatchCreate(item)"
                  >
                    续传
                  </button>
                  <button
                    v-if="receipts[item.businessKey]?.status === 'created' && receipts[item.businessKey]?.applyId && !receipts[item.businessKey]?.flowSubmitted"
                    type="button"
                    class="yg-btn yg-btn-xs yg-btn-primary"
                    @click="submitSingleFlow(item, receipts[item.businessKey]!)"
                  >
                    提审
                  </button>
                  <button
                    v-if="receipts[item.businessKey]?.applyId || item.checkStatus === 'exists' || receipts[item.businessKey]?.status === 'already_submitted'"
                    type="button"
                    class="yg-btn yg-btn-xs"
                    @click="openInEasy(item)"
                  >
                    打开EASY
                  </button>
                </div>
              </td>
            </tr>

            <!-- Expanded Detail Panel -->
            <tr v-if="expandedIds.has(item.id)" class="yg-detail-row">
              <td colspan="9">
                <div class="yg-detail-panel">
                  <div class="yg-detail-row-1">
                    <label class="yg-field">
                      <span>案件名称</span>
                      <input
                        v-model="item.patentTitle"
                        type="text"
                        class="yg-cell-input yg-detail-input"
                        placeholder="请输入案件名称"
                        @change="onTitleOrCustomerChange(item)"
                      />
                    </label>
                    <div class="yg-field">
                      <span>专利类型</span>
                      <ThemeSelect
                        :model-value="item.patentType"
                        :options="YUNNAN_GRID_PATENT_TYPES.map(v => ({ value: v, label: v }))"
                        @update:model-value="val => onPatentTypeChange(item, String(val))"
                      />
                    </div>
                    <label class="yg-field">
                      <span>EASY 客户</span>
                      <input
                        v-model="item.customerName"
                        type="text"
                        class="yg-cell-input yg-detail-input"
                        @change="onTitleOrCustomerChange(item)"
                      />
                    </label>
                    <label class="yg-field">
                      <span>申请人（多申请人用；分隔）</span>
                      <input
                        :value="item.applicantNames.join('；')"
                        type="text"
                        class="yg-cell-input yg-detail-input"
                        placeholder="多申请人用；分隔"
                        @change="e => onApplicantsChange(item, (e.target as HTMLInputElement).value)"
                      />
                    </label>
                    <div class="yg-field">
                      <span>联系人（姓名 / 电话 / 邮箱）</span>
                      <div class="yg-contact-inline">
                        <input
                          v-model="item.contactName"
                          type="text"
                          class="yg-cell-input yg-detail-input yg-contact-name"
                          placeholder="姓名"
                          @change="rebuildItemRemark(item)"
                        />
                        <input
                          v-model="item.contactPhone"
                          type="text"
                          class="yg-cell-input yg-detail-input yg-contact-phone"
                          placeholder="电话"
                          @change="rebuildItemRemark(item)"
                        />
                        <input
                          v-model="item.contactEmail"
                          type="text"
                          class="yg-cell-input yg-detail-input yg-contact-email"
                          placeholder="邮箱"
                          @change="rebuildItemRemark(item)"
                        />
                      </div>
                    </div>
                  </div>

                  <div class="yg-detail-row-2">
                    <div class="yg-field">
                      <div class="yg-field-label-row">
                        <span>匹配交底书</span>
                        <div class="yg-file-label-tools">
                          <span class="yg-match-tag" :class="item.matchedFileId ? 'ok' : 'warn'">
                            {{ MATCH_CONFIDENCE_LABELS[item.matchConfidence] }}
                          </span>
                          <label class="yg-mini-check">
                            <input v-model="item.includeSearchReport" type="checkbox" @change="scheduleDeskPersist" />
                            +查新报告
                          </label>
                          <button
                            type="button"
                            class="yg-link-btn"
                            @click="downloadSearchReportTemplate(item.patentTitle)"
                          >
                            下载
                          </button>
                        </div>
                      </div>
                      <ThemeSelect
                        :model-value="item.matchedFileId"
                        :options="fileSelectOptions"
                        @update:model-value="val => onManualFileMatch(item, String(val))"
                      />
                    </div>
                    <div class="yg-field">
                      <span>承办事项</span>
                      <ThemeSelect
                        v-model="item.procName"
                        :options="YUNNAN_GRID_PROC_OPTIONS.map(v => ({ value: v, label: v }))"
                        @update:model-value="scheduleDeskPersist"
                      />
                    </div>
                    <div class="yg-field">
                      <span>配案人（承办人）</span>
                      <ThemeSelect
                        v-model="item.agentName"
                        :options="buildAgentOptionsFor(item.agentName)"
                        placeholder="选择配案人"
                        @update:model-value="scheduleDeskPersist"
                      />
                    </div>
                    <div class="yg-field">
                      <span>计算绝限</span>
                      <WDatePicker v-model="item.dueDate" @update:model-value="scheduleDeskPersist" />
                    </div>
                    <div class="yg-field">
                      <span>申请选项</span>
                      <div class="yg-flags-inline">
                        <label class="yg-flag-pill" :class="{ active: item.isEssenceExam }">
                          <input v-model="item.isEssenceExam" type="checkbox" @change="scheduleDeskPersist" />
                          实审
                        </label>
                        <label class="yg-flag-pill" :class="{ active: item.isAheadPub }">
                          <input v-model="item.isAheadPub" type="checkbox" @change="scheduleDeskPersist" />
                          公布
                        </label>
                        <label class="yg-flag-pill" :class="{ active: item.isFeeReduce }">
                          <input v-model="item.isFeeReduce" type="checkbox" @change="scheduleDeskPersist" />
                          费减
                        </label>
                        <label class="yg-flag-pill" :class="{ active: item.isFeeMonitor !== false }">
                          <input
                            :checked="item.isFeeMonitor !== false"
                            type="checkbox"
                            @change="e => { item.isFeeMonitor = (e.target as HTMLInputElement).checked; scheduleDeskPersist() }"
                          />
                          监控年费
                        </label>
                      </div>
                    </div>
                  </div>

                  <div class="yg-field">
                    <span>案件备注</span>
                    <textarea v-model="item.remark" rows="2" class="yg-cell-textarea yg-detail-remark" @change="scheduleDeskPersist" />
                  </div>

                  <div v-if="item.extraNote" class="yg-detail-extra">
                    <strong>微信附注原文：</strong>{{ item.extraNote }}
                  </div>

                  <div v-if="receipts[item.businessKey]?.steps?.length" class="yg-steps">
                    <h4>执行步骤回执</h4>
                    <ul>
                      <li
                        v-for="(s, sIdx) in receipts[item.businessKey]!.steps"
                        :key="sIdx"
                        :class="s.ok ? 'ok' : 'err'"
                      >
                        {{ s.ok ? '✓' : '✗' }} {{ s.name }}<span v-if="s.detail"> — {{ s.detail }}</span>
                      </li>
                    </ul>
                  </div>
                </div>
              </td>
            </tr>
          </template>
        </tbody>
      </table>
    </div>
  </section>
</template>

<style scoped>
.yg-page {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px 18px 28px;
  color: var(--ink, #4a3140);
}
.yg-embedded {
  padding: 4px 0 20px;
}
.yg-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.yg-header-left {
  display: flex;
  align-items: center;
  gap: 12px;
}
.yg-header-right {
  display: flex;
  gap: 8px;
  align-items: center;
}
.yg-title {
  margin: 0;
  font-size: 16px;
  font-weight: 700;
  color: var(--ink, #4a3140);
}
.yg-subtitle {
  margin: 2px 0 0;
  font-size: 12px;
  color: var(--muted, #7d6272);
}
.yg-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 500;
  padding: 5px 11px;
  border-radius: 999px;
  white-space: nowrap;
}
.yg-pill::before {
  content: '';
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
}
.yg-pill-ok { background: #eefaf2; color: #1f7a44; border: 1px solid rgba(44, 165, 93, 0.3); }
.yg-pill-warn { background: #fff8e6; color: #9a6700; border: 1px solid rgba(217, 119, 6, 0.28); }
.yg-pill-muted { background: #fdf2f6; color: #8c5a71; border: 1px solid #f0d7e2; }

.yg-rules-bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  padding: 10px 14px;
  border-radius: 14px;
  background: #fff9fc;
  border: 1px solid #f2dce6;
  box-shadow: 0 2px 10px rgba(92, 62, 82, 0.03);
}
.yg-rules-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.yg-rule-chip {
  font-size: 11.5px;
  padding: 3px 9px;
  border-radius: 999px;
  background: #fdf2f6;
  border: 1px solid #f0d7e2;
  color: #6b4e5e;
}
.yg-rules-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }

.yg-config-panel {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px 18px;
  border-radius: 16px;
  background: #fff;
  border: 1px solid #f2dce6;
  box-shadow: 0 4px 16px rgba(92, 62, 82, 0.04);
}
.yg-config-row-4 {
  display: grid;
  grid-template-columns: 1.3fr 1.15fr 0.9fr 0.75fr;
  gap: 12px;
  align-items: end;
}
@media (max-width: 980px) {
  .yg-config-row-4 {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
@media (max-width: 600px) {
  .yg-config-row-4 {
    grid-template-columns: 1fr;
  }
}
.yg-config-row-full {
  width: 100%;
}
.yg-config-input {
  height: 34px;
}
.yg-config-panel :deep(.theme-select) {
  width: 100%;
  min-width: 0;
}
.yg-config-panel :deep(.theme-select-trigger) {
  height: 34px;
  min-width: 0;
  width: 100%;
  padding: 0 28px 0 10px;
  font-size: 12.5px;
  border-radius: 8px;
}
.yg-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
  font-size: 12px;
  font-weight: 500;
  color: var(--muted, #7d6272);
}
.yg-field-label-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
}
.yg-field-refresh {
  border: none;
  background: transparent;
  padding: 0;
  font-size: 11px;
  font-weight: 600;
  color: var(--accent, #e45b86);
  cursor: pointer;
  white-space: nowrap;
}
.yg-field-refresh:hover:not(:disabled) {
  text-decoration: underline;
}
.yg-field-refresh:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.yg-config-footer {
  display: flex;
  justify-content: space-between;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px 14px;
  padding-top: 12px;
  border-top: 1px dashed #f0d7e2;
}
.yg-config-check {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 12px;
  color: var(--ink, #4a3140);
  line-height: 1.45;
  white-space: normal;
  cursor: pointer;
}
.yg-config-footer-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: nowrap;
}
.yg-proc-agent-row > :deep(.theme-select) {
  flex: 1 1 0;
  min-width: 78px;
}

.yg-intake-grid {
  display: grid;
  grid-template-columns: 1.15fr 1fr;
  gap: 12px;
  align-items: stretch;
}
@media (max-width: 980px) {
  .yg-intake-grid { grid-template-columns: 1fr; }
}
.yg-card {
  background: #fff;
  border: 1px solid #f2dce6;
  border-radius: 16px;
  padding: 14px 16px;
  box-shadow: 0 4px 16px rgba(92, 62, 82, 0.04);
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.yg-card-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  font-size: 13.5px;
  color: var(--ink, #4a3140);
}
.yg-card-actions { display: flex; gap: 4px; flex-wrap: nowrap; }
.yg-card-foot { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.yg-textarea {
  flex: 1;
  width: 100%;
  min-height: 118px;
  box-sizing: border-box;
  border: 1px solid #ebd5df;
  border-radius: 10px;
  padding: 9px 11px;
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--ink, #4a3140);
  background: #fffafd;
  resize: vertical;
  outline: none;
  transition: border-color 0.15s, box-shadow 0.15s;
}
.yg-textarea:focus {
  border-color: var(--accent, #e45b86);
  box-shadow: 0 0 0 3px rgba(228, 91, 134, 0.12);
}
.yg-dropzone {
  flex: 1;
  display: flex;
  flex-direction: column;
  justify-content: center;
  align-items: center;
  min-height: 136px;
  border: 1.5px dashed #e6adc2;
  background: #fff7fa;
  border-radius: 12px;
  padding: 18px 16px;
  text-align: center;
  cursor: pointer;
  outline: none;
  transition: border-color 0.15s, background 0.15s, box-shadow 0.15s;
}
.yg-dropzone:hover,
.yg-dropzone:focus-visible {
  border-color: var(--accent, #e45b86);
  background: #fff0f6;
  box-shadow: 0 0 0 3px rgba(228, 91, 134, 0.12);
}
.yg-dropzone-active {
  border-color: var(--accent, #e45b86);
  background: #ffe6f0;
  box-shadow: 0 0 0 3px rgba(228, 91, 134, 0.18);
}
.yg-dropzone-pulse {
  animation: ygPastePulse 0.85s ease-out;
}
@keyframes ygPastePulse {
  0% { box-shadow: 0 0 0 0 rgba(228, 91, 134, 0.45); background: #ffe4ef; }
  100% { box-shadow: 0 0 0 10px rgba(228, 91, 134, 0); background: #fff7fa; }
}
.yg-drop-title {
  margin: 0 0 6px;
  font-weight: 600;
  font-size: 13px;
  color: #b83b66;
}
.yg-kbd {
  display: inline-block;
  padding: 1px 6px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px;
  font-weight: 600;
  color: #9e3953;
  background: #fff;
  border: 1px solid #ecc4d4;
  border-bottom-width: 2px;
  border-radius: 5px;
  vertical-align: middle;
}
.yg-hint { font-size: 11.5px; color: var(--muted, #8a6e7d); margin: 0; line-height: 1.5; }
.yg-file-list { display: flex; flex-direction: column; gap: 5px; max-height: 128px; overflow-y: auto; }
.yg-file-chip {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  padding: 5px 9px;
  background: #fff9fc;
  border: 1px solid #f2dce6;
  border-radius: 8px;
}
.yg-file-name { font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 240px; color: var(--ink, #4a3140); }
.yg-file-bundle { padding: 1px 6px; border-radius: 999px; background: #f3efff; border: 1px solid #d9d0f6; color: #5f54c4; font-size: 11px; font-weight: 600; white-space: nowrap; }
.yg-file-meta { color: #1f7a44; font-size: 11px; }
.yg-file-warn { color: #9a6700; font-size: 11px; }
.yg-file-del {
  margin-left: auto;
  border: none;
  background: transparent;
  cursor: pointer;
  font-size: 15px;
  color: #9c7b8c;
  padding: 0 2px;
}
.yg-file-del:hover { color: #be123c; }

.yg-msg { margin: 0; padding: 8px 12px; border-radius: 10px; font-size: 12.5px; }
.yg-msg-err { background: #fff2f4; color: #b42341; border: 1px solid #f8cdd5; }
.yg-msg-info { background: #eefaf2; color: #1f7a44; border: 1px solid rgba(44, 165, 93, 0.28); }

.yg-toolbar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.yg-tabs { display: flex; gap: 6px; flex-wrap: wrap; }
.yg-tab {
  border: 1px solid #f0d7e2;
  background: #fff;
  color: #6b4e5e;
  border-radius: 999px;
  padding: 5px 12px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  transition: background 0.15s, border-color 0.15s, color 0.15s;
}
.yg-tab:hover { border-color: #e4a3bc; background: #fff7fa; }
.yg-tab.active { background: var(--accent, #e45b86); border-color: var(--accent, #e45b86); color: #fff; }
.yg-toolbar-actions { display: flex; gap: 8px; align-items: center; flex-wrap: nowrap; }
@media (max-width: 1120px) {
  .yg-toolbar-actions { flex-wrap: wrap; }
}
.yg-search { width: 220px; }

.yg-input, .yg-cell-input {
  border: 1px solid #e7cfd9;
  border-radius: 8px;
  padding: 5px 8px;
  font-size: 12px;
  color: var(--ink, #4a3140);
  background: #fff;
  box-sizing: border-box;
  width: 100%;
  outline: none;
  transition: border-color 0.15s, box-shadow 0.15s;
}
.yg-input:focus, .yg-cell-input:focus, .yg-cell-textarea:focus {
  border-color: var(--accent, #e45b86);
  box-shadow: 0 0 0 2px rgba(228, 91, 134, 0.12);
}
.yg-cell-textarea {
  border: 1px solid #e7cfd9;
  border-radius: 8px;
  padding: 5px 7px;
  font-size: 11.5px;
  line-height: 1.45;
  color: var(--ink, #4a3140);
  background: #fff;
  width: 100%;
  box-sizing: border-box;
  resize: vertical;
  outline: none;
}

.yg-table-wrap {
  background: #fff;
  border: 1px solid #f2dce6;
  border-radius: 14px;
  box-shadow: 0 4px 16px rgba(92, 62, 82, 0.04);
  overflow-x: auto;
}
.yg-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
}
.yg-table th,
.yg-table td {
  border-bottom: 1px solid #f4e6ec;
  padding: 10px 12px;
  text-align: left;
  vertical-align: middle;
}
.yg-table th {
  background: #fff9fc;
  font-weight: 600;
  font-size: 12px;
  color: var(--muted, #7d6272);
  white-space: nowrap;
}
.yg-summary-row td {
  white-space: nowrap;
  padding: 9px 10px;
}
.yg-summary-row:hover {
  background: #fffafd;
}
.yg-summary-row.is-expanded {
  background: #fff7fa;
}
.yg-single-line {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.yg-col-title {
  max-width: 240px;
  font-weight: 600;
  color: var(--ink, #4a3140);
}
.yg-col-applicant {
  max-width: 155px;
  color: var(--ink, #4a3140);
}
.yg-col-contact {
  max-width: 140px;
  color: var(--muted, #6b4e5e);
}
.yg-col-meta {
  max-width: 190px;
  color: var(--ink, #4a3140);
}
.yg-inline-file {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-wrap: nowrap;
  white-space: nowrap;
}
.yg-cell-muted {
  font-size: 11.5px;
  color: var(--muted, #8a6e7d);
  line-height: 1.4;
  white-space: nowrap;
}
.yg-file-ellipsis {
  display: inline-block;
  max-width: 165px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  vertical-align: middle;
}
.yg-type-pill {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 999px;
  background: #fdf2f6;
  border: 1px solid #f0d7e2;
  color: #8c5a71;
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
}
.yg-empty {
  text-align: center;
  color: var(--muted, #8a6e7d);
  padding: 32px !important;
}
.yg-detail-row > td {
  padding: 0;
  background: #fff9fc;
  border-bottom: 1px solid #f0d7e2;
}
.yg-detail-panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 14px 12px;
}
.yg-detail-panel .yg-field {
  gap: 3px;
  font-size: 11.5px;
}
.yg-detail-input {
  height: 30px;
  padding: 4px 8px;
}
.yg-detail-panel :deep(.theme-select) {
  width: 100%;
  min-width: 0;
}
.yg-detail-panel :deep(.theme-select-trigger) {
  height: 30px;
  min-width: 0;
  width: 100%;
  padding: 0 24px 0 8px;
  font-size: 12px;
  border-radius: 7px;
}
.yg-detail-row-1 {
  display: grid;
  grid-template-columns: 1.75fr 0.65fr 1fr 1.2fr 1.7fr;
  gap: 8px 10px;
  align-items: end;
}
.yg-detail-row-2 {
  display: grid;
  grid-template-columns: 1.85fr 0.72fr 1fr 0.88fr auto;
  gap: 8px 10px;
  align-items: end;
}
.yg-file-label-tools {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  flex-wrap: nowrap;
  white-space: nowrap;
}
@media (max-width: 1240px) {
  .yg-detail-row-1 {
    grid-template-columns: 1.4fr 0.7fr 1fr 1.1fr;
  }
  .yg-detail-row-1 > :last-child {
    grid-column: span 4;
  }
  .yg-detail-row-2 {
    grid-template-columns: 1.5fr 0.8fr 1fr 1fr;
  }
  .yg-detail-row-2 > :last-child {
    grid-column: span 4;
  }
}
@media (max-width: 760px) {
  .yg-detail-row-1,
  .yg-detail-row-2 {
    grid-template-columns: 1fr 1fr;
  }
  .yg-detail-row-1 > :last-child,
  .yg-detail-row-2 > :last-child {
    grid-column: span 2;
  }
}
.yg-contact-inline {
  display: flex;
  gap: 5px;
  flex-wrap: nowrap;
}
.yg-contact-name { flex: 0 0 74px; min-width: 68px; }
.yg-contact-phone { flex: 0 0 108px; min-width: 100px; }
.yg-contact-email { flex: 1 1 120px; min-width: 100px; }
.yg-flags-inline {
  display: flex;
  flex-wrap: nowrap;
  gap: 5px;
  align-items: center;
  height: 30px;
}
.yg-flag-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 9px;
  border-radius: 999px;
  font-size: 11.5px;
  color: #6b4e5e;
  background: #fff;
  border: 1px solid #f0d7e2;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.15s, border-color 0.15s, color 0.15s;
}
.yg-flag-pill.active {
  background: #fff0f6;
  border-color: #e6adc2;
  color: #b83b66;
  font-weight: 600;
}
.yg-detail-remark {
  min-height: 44px;
  padding: 6px 9px;
  font-size: 12px;
  line-height: 1.45;
}
.yg-detail-extra {
  font-size: 11.5px;
  color: var(--muted, #7d6272);
  padding: 5px 9px;
  border-radius: 7px;
  background: #fff;
  border: 1px solid #f2dce6;
}
.yg-cell-sub { display: flex; align-items: center; gap: 7px; margin-top: 4px; flex-wrap: wrap; }
.yg-inline-check, .yg-mini-check { display: inline-flex; align-items: center; gap: 5px; font-size: 12px; cursor: pointer; white-space: nowrap; }
.yg-mini-check { font-size: 11.5px; color: var(--ink, #4a3140); }
.yg-warn-tag { font-size: 11px; color: #9a6700; white-space: nowrap; }
.yg-match-tag { font-size: 11px; padding: 1px 7px; border-radius: 999px; font-weight: 500; white-space: nowrap; }
.yg-match-tag.ok { background: #eefaf2; color: #1f7a44; }
.yg-match-tag.warn { background: #fff8e6; color: #9a6700; }
.yg-link-btn {
  border: none;
  background: transparent;
  color: var(--accent, #e45b86);
  cursor: pointer;
  font-size: 11.5px;
  font-weight: 600;
  padding: 0;
  text-decoration: underline;
}
.yg-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 9px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 600;
  white-space: nowrap;
}
.yg-badge-ok { background: #eefaf2; color: #1f7a44; }
.yg-badge-warn { background: #fff8e6; color: #9a6700; }
.yg-badge-err { background: #fff1f3; color: #be123c; }
.yg-badge-muted { background: #f3eff1; color: #6e5964; }
.yg-badge-idle { background: #fdf4f8; color: #8c5a71; border: 1px solid #f2dce6; }
.yg-err-mini { font-size: 11px; color: #be123c; margin-top: 3px; max-width: 150px; word-break: break-word; }
.yg-row-actions { display: flex; flex-wrap: nowrap; gap: 5px; }
.yg-btn-detail-open {
  background: #fff0f6;
  border-color: #e6adc2;
  color: #b83b66;
}

.yg-btn {
  height: 32px;
  border: 1px solid #e7cfd9;
  background: #fff;
  color: var(--ink, #4a3140);
  border-radius: 9px;
  padding: 0 13px;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.15s, border-color 0.15s, opacity 0.15s;
}
.yg-btn:hover:not(:disabled) { background: #fff7fa; border-color: #e4a3bc; }
.yg-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.yg-btn-primary {
  background: var(--accent, #e45b86);
  border-color: var(--accent, #e45b86);
  color: #fff;
}
.yg-btn-primary:hover:not(:disabled) { background: #d14873; border-color: #d14873; }
.yg-btn-ghost { background: transparent; border-color: transparent; color: #6b4e5e; }
.yg-btn-ghost:hover:not(:disabled) { background: #fff3f8; border-color: transparent; }
.yg-btn-sm { height: 28px; padding: 0 10px; font-size: 12px; }
.yg-btn-xs { height: 24px; padding: 0 8px; font-size: 11.5px; border-radius: 6px; }

.yg-steps h4 { margin: 0 0 6px; font-size: 12.5px; color: var(--ink, #4a3140); }
.yg-steps ul { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 5px; }
.yg-steps li { padding: 5px 10px; border-radius: 8px; background: #fff; border: 1px solid #f2dce6; font-size: 12px; }
.yg-steps li.ok { color: #1f7a44; }
.yg-steps li.err { color: #be123c; }
</style>

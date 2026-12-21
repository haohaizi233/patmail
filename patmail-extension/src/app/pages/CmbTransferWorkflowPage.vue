<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import ThemeSelect from '../../shell/components/ThemeSelect.vue'
import WDatePicker from '../../shell/components/WDatePicker.vue'
import { FILE_SEARCH_TIMEOUT_MS, type FileSearchTimeoutMs } from '../../api/file-search-params'
import { fileSearchPageCountMatches } from '../../api/file-search-normalizer'
import type { PatentFile } from '../../api/file-search-types'
import { downloadXlsxSheets } from '../../customer/xlsx-table'
import { fetchMailSenders } from '../../customer/mailset-load'
import { fetchMailboxSignature } from '../../mail/signature-load'
import { createRecoveryClient } from '../../recovery/client'
import { useWriteSwitch } from '../../settings/use-write-switch'
import { scopeFromConnection } from '../../shared/connection'
import type { CmbFnReceipt, CmbSendReceipt, CmbSendTaskPayload } from '../../shared/cmb-transfer-channel'
import { MessageType, type MessageBridge } from '../../shared/message'
import { PermitPool } from '../../utils/permit-pool'
import { taskCheckSnapshot, type TaskCheckStatus } from '../check-progress'
import { useTopProgress, type TopProgress } from '../composables/useTopProgress'
import { useWorkspace } from '../composables/useWorkspace'
import { confirmDialog } from '../dialog'
import { runPagedFetch, type PageFetchResult } from '../page-pool'
import {
  executeCmbSendTask,
  markCmbFnBatch,
  openCmbEasyMail,
  resumeCmbSendTask,
  syncCmbWalStates,
  verifyCmbFnBatch,
  verifyCmbSendTask,
} from '../services/cmb-automation-client'
import { createWorkflowBridge } from '../services/full-page-bridge'
import {
  isCmbTransientFailure,
  shouldAutoResumeCmbSend,
} from '../../workflow/cmb-status-resilience'
import {
  buildCmbPlanSheets,
  classifyCmbFiles,
  CMB_BUILTIN_SIGNATURES,
  CMB_DEFAULT_QUERY,
  CMB_MAIL_DEFAULTS,
  CMB_MARK_FN_KEYWORDS,
  CMB_SEND_BRANCHES,
  cmbDeskScope,
  parseCmbDeskSnapshot,
  patentFileToCmbRecord,
  resolveCmbBuiltinSignature,
  type CmbDeskSnapshot,
  type CmbFileRecord,
  type CmbMailConfig,
  type CmbSendTask,
} from '../../workflow/cmb-transfer'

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

const STORAGE_KEY = 'patmail.cmbTransferWorkflow.params.v1'
const MAIL_CONFIG_STORAGE_KEY = 'patmail.cmbTransferWorkflow.mailConfig.v1'
const CONTACTS_CACHE_STORAGE_KEY = 'patmail.cmbTransferWorkflow.contactsCache.v1'
const CONTACTS_CACHE_TTL_MS = 15 * 60_000
const CONCURRENCY = 6
const SEND_CONCURRENCY = 3
const PAGE_SIZE = 100
const FN_BATCH_SIZE = 20
const bridge: MessageBridge = createWorkflowBridge('cmb-transfer')
const recovery = createRecoveryClient()
const { connection, rules, customers } = useWorkspace()
const { open: writeSwitchOpen } = useWriteSwitch()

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

const customerName = ref<string>(CMB_DEFAULT_QUERY.customerName)
const updateStart = ref<string>(CMB_DEFAULT_QUERY.updateStart)
const updateEnd = ref<string>(todayDate())
const timeoutMs = ref<FileSearchTimeoutMs>(300_000)
const submitFlow = ref(false)

const timeoutOptions = FILE_SEARCH_TIMEOUT_MS.map(ms => ({
  value: ms,
  label: `${Math.round(ms / 60_000)} 分钟`,
}))

const branchFilterOptions = [
  { value: 'all', label: '全部分支' },
  ...CMB_SEND_BRANCHES.map(b => ({ value: b.id, label: `${b.index}. ${b.label}` })),
]

const mailConfig = reactive<CmbMailConfig>({
  fixedSender: CMB_MAIL_DEFAULTS.fixedSender,
  fixedTo: CMB_MAIL_DEFAULTS.fixedTo,
  fixedCcFirst: CMB_MAIL_DEFAULTS.fixedCcFirst,
  fixedBcc: [...CMB_MAIL_DEFAULTS.fixedBcc],
  signatureName: CMB_MAIL_DEFAULTS.signatureName,
  reviewerId: CMB_MAIL_DEFAULTS.reviewerId,
  reviewerName: CMB_MAIL_DEFAULTS.reviewerName,
  autoAppendCaseContact: CMB_MAIL_DEFAULTS.autoAppendCaseContact,
  fallbackFirstInventor: CMB_MAIL_DEFAULTS.fallbackFirstInventor,
  onlyPdf: CMB_MAIL_DEFAULTS.onlyPdf,
  postFileTempText: CMB_MAIL_DEFAULTS.postFileTempText,
  targetFileDesc: CMB_MAIL_DEFAULTS.targetFileDesc,
  salutationFrom: CMB_MAIL_DEFAULTS.salutationFrom,
  salutationTo: CMB_MAIL_DEFAULTS.salutationTo,
  replyReplacement: CMB_MAIL_DEFAULTS.replyReplacement,
})

const senderDictItems = ref<Array<{ id: string; label: string }>>([])
const signatureDictItems = ref<Array<{ id: string; name: string }>>([])
const reviewerDictItems = ref<Array<{ id: string; name: string }>>([])
const customerContactItems = ref<Array<{ value: string; label: string; email: string; name: string; contactType: string }>>([])
const matchedCustomerNames = ref<string[]>([])
const loadingMailDicts = ref(false)
const loadingCustomerContacts = ref(false)
const showContactProgress = ref(false)
const crossVerifying = ref(false)
const contactLoadTotal = ref(0)
const contactLoadDone = ref(0)
const contactLoadStage = ref('')
const contactLoadStartedAt = ref(0)
const fetchStartedAt = ref(0)
const fnStartedAt = ref(0)
const sendStartedAt = ref(0)
const settledProgress = ref<TopProgress | null>(null)
let settledProgressTimer: ReturnType<typeof setTimeout> | null = null
const customToMode = ref(false)
const customCcMode = ref(false)
const bccPickerValue = ref('')
const customBccInput = ref('')
let customerContactTimer: ReturnType<typeof setTimeout> | null = null

function clearSettledProgress(): void {
  if (settledProgressTimer) {
    clearTimeout(settledProgressTimer)
    settledProgressTimer = null
  }
  settledProgress.value = null
}

function setSettledProgress(entry: Omit<TopProgress, 'visible' | 'eta' | 'onDismiss'>, autoClearMs?: number): void {
  clearSettledProgress()
  settledProgress.value = { ...entry, visible: true, eta: '', onDismiss: clearSettledProgress }
  if (autoClearMs && autoClearMs > 0) {
    settledProgressTimer = setTimeout(() => {
      settledProgressTimer = null
      settledProgress.value = null
    }, autoClearMs)
  }
}

const senderSelectOptions = computed(() => {
  const opts = senderDictItems.value.map(s => ({ value: s.label, label: s.label }))
  if (mailConfig.fixedSender && !opts.some(o => o.value === mailConfig.fixedSender)) {
    opts.unshift({ value: mailConfig.fixedSender, label: mailConfig.fixedSender })
  }
  return opts
})
const signatureSelectOptions = computed(() => {
  const opts = signatureDictItems.value.map(s => ({ value: s.name, label: s.name }))
  for (const name of Object.keys(CMB_BUILTIN_SIGNATURES)) {
    if (!opts.some(o => o.value === name)) {
      opts.unshift({ value: name, label: `${name}（内置兜底）` })
    }
  }
  if (mailConfig.signatureName && !opts.some(o => o.value === mailConfig.signatureName)) {
    opts.unshift({ value: mailConfig.signatureName, label: mailConfig.signatureName })
  }
  return opts
})
const reviewerSelectOptions = computed(() => {
  const opts = reviewerDictItems.value.map(r => ({ value: r.id, label: r.name }))
  if (mailConfig.reviewerId && !opts.some(o => o.value === mailConfig.reviewerId)) {
    opts.unshift({ value: mailConfig.reviewerId, label: mailConfig.reviewerName || mailConfig.reviewerId })
  }
  return opts
})
const toSelectOptions = computed(() => {
  const opts = customerContactItems.value.map(item => ({ value: item.value, label: item.label }))
  if (mailConfig.fixedTo && !opts.some(o => o.value === mailConfig.fixedTo)) {
    opts.unshift({ value: mailConfig.fixedTo, label: mailConfig.fixedTo })
  }
  return opts
})
const ccSelectOptions = computed(() => {
  const opts = [
    { value: '', label: '（不设固定抄送）' },
    ...customerContactItems.value.map(item => ({ value: item.value, label: item.label })),
  ]
  if (mailConfig.fixedCcFirst && !opts.some(o => o.value === mailConfig.fixedCcFirst)) {
    opts.unshift({ value: mailConfig.fixedCcFirst, label: mailConfig.fixedCcFirst })
  }
  return opts
})

function extractEmailKey(addr: string): string {
  const trimmed = addr.trim()
  const m = trimmed.match(/<([^>]+)>/)
  return (m?.[1] ?? trimmed).trim().toLowerCase()
}

const bccAddOptions = computed(() => {
  const existing = new Set(mailConfig.fixedBcc.map(extractEmailKey).filter(Boolean))
  const seen = new Set<string>()
  const opts: Array<{ value: string; label: string }> = []
  for (const s of senderDictItems.value) {
    const key = extractEmailKey(s.label)
    if (!key || existing.has(key) || seen.has(key)) continue
    seen.add(key)
    opts.push({ value: s.label, label: `[发件箱] ${s.label}` })
  }
  for (const c of customerContactItems.value) {
    const key = extractEmailKey(c.value)
    if (!key || existing.has(key) || seen.has(key)) continue
    seen.add(key)
    opts.push({ value: c.value, label: `[客户联系人] ${c.label}` })
  }
  return opts
})

function addBccAddress(raw: string): void {
  const parts = raw.split(/[\n,;；]+/).map(s => s.trim()).filter(Boolean)
  if (!parts.length) return
  const existing = new Set(mailConfig.fixedBcc.map(extractEmailKey).filter(Boolean))
  const next = [...mailConfig.fixedBcc]
  for (const part of parts) {
    const key = extractEmailKey(part)
    if (!key || existing.has(key)) continue
    existing.add(key)
    next.push(part)
  }
  mailConfig.fixedBcc = next
}

function onPickBcc(val: string): void {
  if (!val) return
  addBccAddress(val)
  bccPickerValue.value = ''
}

function onAddCustomBcc(): void {
  if (!customBccInput.value.trim()) return
  addBccAddress(customBccInput.value)
  customBccInput.value = ''
}

function removeBccAddress(index: number): void {
  mailConfig.fixedBcc = mailConfig.fixedBcc.filter((_, idx) => idx !== index)
}

const selectedReviewerId = computed({
  get: () => mailConfig.reviewerId ?? '',
  set: (val: string) => {
    mailConfig.reviewerId = val
    const hit = reviewerDictItems.value.find(r => r.id === val)
    if (hit) mailConfig.reviewerName = hit.name
    else if (!val) mailConfig.reviewerName = ''
  },
})

function compactCustomerName(name: string): string {
  return name.trim().replace(/\s+/g, '')
}

type CmbContactItem = { value: string; label: string; email: string; name: string; contactType: string }
type CmbContactCacheEntry = {
  updatedAt: number
  matchedCustomers: Array<{ id: string; name: string }>
  contacts: CmbContactItem[]
}

function contactCacheKey(): string {
  const origin = currentAccount.value?.easyOrigin || ''
  const key = compactCustomerName(customerName.value)
  return origin && key ? `${origin}::${key}` : ''
}

function readContactsCacheMap(): Record<string, CmbContactCacheEntry> {
  try {
    const raw = localStorage.getItem(CONTACTS_CACHE_STORAGE_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return parsed as Record<string, CmbContactCacheEntry>
  } catch {
    return {}
  }
}

function saveContactsCache(entry: CmbContactCacheEntry): void {
  const cacheKey = contactCacheKey()
  if (!cacheKey) return
  try {
    const map = readContactsCacheMap()
    map[cacheKey] = entry
    const keys = Object.keys(map)
    if (keys.length > 10) {
      keys
        .sort((a, b) => (map[a]?.updatedAt ?? 0) - (map[b]?.updatedAt ?? 0))
        .slice(0, keys.length - 10)
        .forEach(k => delete map[k])
    }
    localStorage.setItem(CONTACTS_CACHE_STORAGE_KEY, JSON.stringify(map))
  } catch {
    // ignore storage quota errors
  }
}

function hydrateContactsFromCache(): CmbContactCacheEntry | null {
  const cacheKey = contactCacheKey()
  if (!cacheKey) return null
  const entry = readContactsCacheMap()[cacheKey]
  if (!entry || !Array.isArray(entry.contacts)) return null
  if (entry.contacts.length > 0) {
    customerContactItems.value = entry.contacts
    matchedCustomerNames.value = Array.isArray(entry.matchedCustomers)
      ? entry.matchedCustomers.map(c => c.name).filter(Boolean)
      : []
  }
  return entry
}

async function loadCustomerContacts(force = false, options?: { silent?: boolean }): Promise<void> {
  if (!isConnected.value || loadingCustomerContacts.value) return
  const key = compactCustomerName(customerName.value)
  if (!key) {
    customerContactItems.value = []
    matchedCustomerNames.value = []
    return
  }
  const cached = hydrateContactsFromCache()
  if (!force && cached && cached.contacts.length > 0 && Date.now() - cached.updatedAt < CONTACTS_CACHE_TTL_MS) {
    return
  }
  const silent = options?.silent ?? !force
  loadingCustomerContacts.value = true
  showContactProgress.value = !silent
  if (!silent) {
    clearSettledProgress()
    contactLoadStartedAt.value = Date.now()
    contactLoadTotal.value = 2
    contactLoadDone.value = 0
    contactLoadStage.value = '正在拉取 EASY 客户列表...'
  }
  try {
    const candidates: Array<{ id: string; name: string }> = []
    const seenIds = new Set<string>()
    const addCandidate = (id: string, name: string) => {
      const cleanId = id.trim()
      if (!cleanId) return
      const lower = cleanId.toLowerCase()
      if (seenIds.has(lower)) return
      seenIds.add(lower)
      candidates.push({ id: cleanId, name: name.trim() })
    }

    if (!force && cached?.matchedCustomers?.length) {
      for (const c of cached.matchedCustomers.slice(0, 3)) {
        addCandidate(c.id, c.name)
      }
    } else {
      const profileExact: Array<{ id: string; name: string }> = []
      const profileLoose: Array<{ id: string; name: string }> = []
      for (const profile of customers.value) {
        if (!profile.easyCustomerId) continue
        const pname = compactCustomerName(profile.name)
        if (!pname) continue
        if (pname === key) profileExact.push({ id: profile.easyCustomerId, name: profile.name })
        else if (pname.includes(key) || key.includes(pname)) profileLoose.push({ id: profile.easyCustomerId, name: profile.name })
      }
      for (const c of (profileExact.length > 0 ? profileExact : profileLoose).slice(0, 3)) {
        addCandidate(c.id, c.name)
      }

      const listRes = await bridge.request({ type: MessageType.LoadDictionary, payload: { kind: 'customerList', force } }).catch(() => null)
      if (listRes && listRes.type === MessageType.DictionaryResult && listRes.payload.ok && listRes.payload.data.kind === 'customerList') {
        const exact: Array<{ id: string; name: string }> = []
        const loose: Array<{ id: string; name: string }> = []
        for (const item of listRes.payload.data.customers) {
          const cname = compactCustomerName(item.name)
          if (!cname) continue
          if (cname === key) exact.push(item)
          else if (cname.length >= 2 && key.length >= 2 && (cname.includes(key) || key.includes(cname))) loose.push(item)
        }
        for (const c of (exact.length > 0 ? exact : loose).slice(0, 3)) {
          addCandidate(c.id, c.name)
        }
      }
    }

    const targets = candidates.slice(0, 3)
    if (!silent) {
      contactLoadTotal.value = Math.max(1, 1 + targets.length)
      contactLoadDone.value = 1
      contactLoadStage.value = targets.length ? `正在读取 ${targets.length} 个匹配客户联系人...` : '未匹配到客户目录'
    }
    if (!targets.length) {
      if (!cached?.contacts?.length) {
        customerContactItems.value = []
        matchedCustomerNames.value = []
      }
      if (!silent) {
        setSettledProgress({
          done: contactLoadTotal.value,
          total: contactLoadTotal.value,
          percent: 100,
          status: 'done',
          label: '招商联系人加载',
          summary: cached?.contacts?.length ? `已保留缓存 ${cached.contacts.length} 位联系人` : '未匹配到客户目录',
          detail: `客户关键词：${customerName.value.trim()}`,
        }, 4500)
      }
      return
    }

    const dirResults = await Promise.all(
      targets.map(async c => {
        const res = await bridge.request({ type: MessageType.ReadCustomerDirectory, payload: { customerId: c.id } }).catch(() => null)
        if (!silent) {
          contactLoadDone.value += 1
          contactLoadStage.value = `已读取 ${c.name}（${Math.min(targets.length, contactLoadDone.value - 1)}/${targets.length}）`
        }
        return { customer: c, res }
      })
    )

    const mergedByEmail = new Map<string, CmbContactItem>()
    if (!force && cached?.contacts?.length) {
      for (const item of cached.contacts) {
        const emailKey = extractEmailKey(item.email || item.value)
        if (emailKey) mergedByEmail.set(emailKey, item)
      }
    }
    const matchedCustomers: Array<{ id: string; name: string }> = []
    let freshCount = 0
    for (const { customer, res } of dirResults) {
      if (!res || res.type !== MessageType.CustomerDirectoryResult || !res.payload.ok) continue
      matchedCustomers.push(customer)
      for (const row of res.payload.data.rows) {
        const rawEmail = row.email.trim()
        if (!rawEmail) continue
        const emailKey = extractEmailKey(rawEmail)
        if (!emailKey) continue
        const name = row.name.trim()
        const contactType = row.contactType.trim()
        const value = rawEmail.includes('<') ? rawEmail : `${name || rawEmail}<${rawEmail}>`
        const label = `${name ? `${name} <${rawEmail}>` : rawEmail}${contactType ? ` · ${contactType}` : ''}`
        mergedByEmail.set(emailKey, { value, label, email: rawEmail, name, contactType })
        freshCount += 1
      }
    }
    if (freshCount > 0 || !cached?.contacts?.length) {
      const contacts = [...mergedByEmail.values()]
      customerContactItems.value = contacts
      matchedCustomerNames.value = matchedCustomers.map(c => c.name)
      saveContactsCache({
        updatedAt: Date.now(),
        matchedCustomers: matchedCustomers.length ? matchedCustomers : (cached?.matchedCustomers ?? []),
        contacts,
      })
      if (!silent) {
        setSettledProgress({
          done: contactLoadTotal.value,
          total: contactLoadTotal.value,
          percent: 100,
          status: 'done',
          label: '招商联系人加载',
          summary: `已加载 ${contacts.length} 位客户联系人`,
          detail: matchedCustomerNames.value.length ? `匹配客户：${matchedCustomerNames.value.join('、')}` : '未匹配到客户联系人',
        }, 4500)
      }
    } else if (!silent) {
      setSettledProgress({
        done: contactLoadTotal.value,
        total: contactLoadTotal.value,
        percent: 100,
        status: 'hold',
        label: '招商联系人加载',
        summary: `原站未返回新数据，已兜底使用缓存 ${cached.contacts.length} 位联系人`,
        detail: matchedCustomerNames.value.join('、'),
      }, 4500)
    }
  } catch {
    // non-fatal contact directory load; keep cached contacts as fallback
  } finally {
    loadingCustomerContacts.value = false
    showContactProgress.value = false
  }
}

function ensureCustomerContacts(): void {
  if (customerContactItems.value.length > 0 || loadingCustomerContacts.value) return
  void loadCustomerContacts(false, { silent: true })
}

async function loadMailDictionaries(force = false): Promise<void> {
  if (!isConnected.value || loadingMailDicts.value) return
  loadingMailDicts.value = true
  if (force && contactLoadStartedAt.value === 0) contactLoadStartedAt.value = Date.now()
  try {
    const [senderRes, sigRes, revRes] = await Promise.all([
      fetchMailSenders(bridge, force),
      fetchMailboxSignature(bridge, force),
      bridge.request({ type: MessageType.LoadDictionary, payload: { kind: 'reviewer', force } }).catch(() => null),
      loadCustomerContacts(force, { silent: !force }),
    ])
    senderDictItems.value = senderRes.items.map(s => ({ id: s.id, label: s.label }))
    signatureDictItems.value = (sigRes.data?.items ?? []).map(s => ({ id: s.id, name: s.name }))
    if (revRes && revRes.type === MessageType.DictionaryResult && revRes.payload.ok && revRes.payload.data.kind === 'reviewer') {
      reviewerDictItems.value = revRes.payload.data.reviewers.map(r => ({ id: r.id, name: r.name }))
    }
  } catch {
    // non-fatal dictionary load
  } finally {
    loadingMailDicts.value = false
  }
}

function syncFromGlobalRules(): void {
  const bundle = rules.value
  if (!bundle) {
    statusMessage.value = '暂未读取到全局发文默认配置。'
    return
  }
  if (bundle.defaultSender?.label) {
    mailConfig.fixedSender = bundle.defaultSender.label
  }
  if (bundle.defaultReviewer?.userId) {
    mailConfig.reviewerId = bundle.defaultReviewer.userId
    mailConfig.reviewerName = bundle.defaultReviewer.name || mailConfig.reviewerName
  }
  if (bundle.defaultSignatureId) {
    const hit = signatureDictItems.value.find(s => s.id === bundle.defaultSignatureId)
    if (hit) mailConfig.signatureName = hit.name
  }
  statusMessage.value = '已从「发文规则 / 文件管理」同步默认发件人、签名与复核人。'
}

const running = ref(false)
const runningFn = ref(false)
const runningSend = ref(false)
const cancelled = ref(false)
const errorMessage = ref('')
const statusMessage = ref('')
const activeTab = ref<'send' | 'fn' | 'rest' | 'rules'>('send')
const branchFilter = ref<string>('all')
const keyword = ref('')

const rawFiles = ref<CmbFileRecord[]>([])
const totalCount = ref(0)
const totalPages = ref(1)
const completedPages = ref(0)

// Execution & WAL state
const selectedFnIds = ref<Set<string>>(new Set())
const selectedTaskKeys = ref<Set<string>>(new Set())
const fnReceiptsByFileId = ref<Record<string, CmbFnReceipt>>({})
const sendReceiptsByTaskKey = ref<Record<string, CmbSendReceipt>>({})
const fnDoneCount = ref(0)
const fnTotalCount = ref(0)
const sendDoneCount = ref(0)
const sendTotalCount = ref(0)
const busyItemKey = ref<string | null>(null)
const detailTaskKey = ref<string | null>(null)
let fnStopRequested = false
let sendStopRequested = false
let deskRestoredScope: string | null = null
let deskRestoreRun = 0
let isRestoringDesk = false
let queryEditVersion = 0
let deskPersistTimer: ReturnType<typeof setTimeout> | null = null
let deskDirty = false

const detailTask = computed(() =>
  detailTaskKey.value ? plan.value.sendTasks.find(t => t.taskKey === detailTaskKey.value) ?? null : null
)
const detailReceipt = computed(() =>
  detailTaskKey.value ? sendReceiptsByTaskKey.value[detailTaskKey.value] ?? null : null
)

function openReceiptDetail(taskKey: string): void {
  detailTaskKey.value = taskKey
}

function closeReceiptDetail(): void {
  detailTaskKey.value = null
}

async function copyMailId(mailId: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(mailId)
    statusMessage.value = `已复制 mail_id：${mailId}`
  } catch {
    // ignore clipboard failures
  }
}

let disposed = false
let runToken = 0
let activeController: AbortController | null = null
const seenFileIds = new Set<string>()

function loadSavedParams(): void {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, unknown>
      if (typeof parsed.customerName === 'string' && parsed.customerName.trim()) {
        customerName.value = parsed.customerName.trim()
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
      if (typeof parsed.submitFlow === 'boolean') {
        submitFlow.value = parsed.submitFlow
      }
    }
    const rawMail = localStorage.getItem(MAIL_CONFIG_STORAGE_KEY)
    if (rawMail) {
      const m = JSON.parse(rawMail) as Record<string, unknown>
      if (typeof m.fixedSender === 'string') mailConfig.fixedSender = m.fixedSender
      if (typeof m.fixedTo === 'string') mailConfig.fixedTo = m.fixedTo
      if (typeof m.fixedCcFirst === 'string') mailConfig.fixedCcFirst = m.fixedCcFirst
      if (Array.isArray(m.fixedBcc)) mailConfig.fixedBcc = m.fixedBcc.filter((v): v is string => typeof v === 'string')
      if (typeof m.signatureName === 'string') mailConfig.signatureName = m.signatureName
      if (typeof m.reviewerId === 'string') mailConfig.reviewerId = m.reviewerId
      if (typeof m.reviewerName === 'string') mailConfig.reviewerName = m.reviewerName
      if (typeof m.autoAppendCaseContact === 'boolean') mailConfig.autoAppendCaseContact = m.autoAppendCaseContact
      if (typeof m.fallbackFirstInventor === 'boolean') mailConfig.fallbackFirstInventor = m.fallbackFirstInventor
      if (typeof m.onlyPdf === 'boolean') mailConfig.onlyPdf = m.onlyPdf
      if (typeof m.salutationFrom === 'string') mailConfig.salutationFrom = m.salutationFrom
      if (typeof m.salutationTo === 'string') mailConfig.salutationTo = m.salutationTo
      if (typeof m.replyReplacement === 'string') mailConfig.replyReplacement = m.replyReplacement
    }
  } catch {
    // ignore storage errors
  }
}

watch([customerName, updateStart, updateEnd], () => { queryEditVersion += 1 }, { flush: 'sync' })

watch([customerName, updateStart, updateEnd, timeoutMs, submitFlow], () => {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      customerName: customerName.value,
      updateStart: updateStart.value,
      updateEnd: updateEnd.value,
      timeoutMs: timeoutMs.value,
      submitFlow: submitFlow.value,
    }))
  } catch {
    // ignore storage errors
  }
  scheduleDeskPersist()
})

watch([activeTab, branchFilter, keyword], () => {
  scheduleDeskPersist()
})

watch(
  () => ({ ...mailConfig, fixedBcc: [...mailConfig.fixedBcc] }),
  cfg => {
    try {
      localStorage.setItem(MAIL_CONFIG_STORAGE_KEY, JSON.stringify(cfg))
    } catch {
      // ignore storage errors
    }
    scheduleDeskPersist()
  },
  { deep: true }
)

function scheduleDeskPersist(): void {
  if (isRestoringDesk || disposed || running.value || !deskRestoredScope) return
  deskDirty = true
  if (deskPersistTimer) clearTimeout(deskPersistTimer)
  deskPersistTimer = setTimeout(() => {
    deskPersistTimer = null
    if (!deskDirty) return
    deskDirty = false
    void persistDeskSnapshot()
  }, 150)
}

function cancelScheduledDeskPersist(): void {
  if (deskPersistTimer) {
    clearTimeout(deskPersistTimer)
    deskPersistTimer = null
  }
  deskDirty = false
}

async function persistDeskSnapshot(): Promise<void> {
  cancelScheduledDeskPersist()
  try {
    const scope = cmbDeskScope(currentAccount.value)
    const snapshot: CmbDeskSnapshot = {
      version: 1,
      savedAt: Date.now(),
      customerName: customerName.value,
      updateStart: updateStart.value,
      updateEnd: updateEnd.value,
      submitFlow: submitFlow.value,
      activeTab: activeTab.value,
      branchFilter: branchFilter.value,
      keyword: keyword.value,
      mailConfig: {
      ...mailConfig,
      fixedBcc: [...mailConfig.fixedBcc],
      signatureFallbackHtml: resolveCmbBuiltinSignature(mailConfig.signatureName) || undefined,
    },
      files: rawFiles.value,
      selectedFnIds: Array.from(selectedFnIds.value),
      selectedTaskKeys: Array.from(selectedTaskKeys.value),
      fnReceiptsByFileId: fnReceiptsByFileId.value,
      sendReceiptsByTaskKey: sendReceiptsByTaskKey.value,
      statusMessage: statusMessage.value,
    }
    await recovery.put('workflow-desk', scope, JSON.parse(JSON.stringify(snapshot)))
    deskRestoredScope = scope
  } catch {
    // never block UI on desk persistence errors
  }
}

const plan = computed(() => classifyCmbFiles(rawFiles.value, { onlyPdf: mailConfig.onlyPdf !== false }))

function computeCrossVerifyStartDate(tasks: readonly CmbSendTask[], fallbackStart: string): string {
  let minDate = ''
  for (const task of tasks) {
    for (const file of task.files) {
      const m = /^(\d{4}-\d{2}-\d{2})/.exec((file.uploadTime || '').trim())
      if (m?.[1] && (!minDate || m[1] < minDate)) minDate = m[1]
    }
  }
  if (!minDate) return fallbackStart
  const ts = Date.parse(`${minDate}T00:00:00Z`)
  if (!Number.isFinite(ts)) return fallbackStart
  return new Date(ts - 86_400_000).toISOString().slice(0, 10)
}

async function syncWalReceipts(): Promise<number> {
  if (!isConnected.value || rawFiles.value.length === 0) return 0
  const scope = cmbDeskScope(currentAccount.value)
  const searchRun = runToken
  const taskKeys = plan.value.sendTasks.map(t => t.taskKey)
  const fnFileIds = plan.value.markFnRows.map(r => r.fileId)
  if (!taskKeys.length && !fnFileIds.length) return 0
  try {
    const res = await syncCmbWalStates({
      taskKeys,
      fnFileIds,
      customerName: customerName.value.trim(),
      createStartDate: computeCrossVerifyStartDate(plan.value.sendTasks, updateStart.value),
      sendTasks: plan.value.sendTasks.map(t => ({
        taskKey: t.taskKey,
        caseVolume: t.caseVolume,
        mailTypeName: t.mailTypeName,
        fileDescriptions: t.files.map(f => f.fileDescription).filter(Boolean),
      })),
    })
    if (!res.ok || disposed || searchRun !== runToken || scope !== cmbDeskScope(currentAccount.value)) return 0
    let changed = false
    if (Object.keys(res.sendReceipts).length > 0) {
      const nextSend = { ...sendReceiptsByTaskKey.value }
      const nextSel = new Set(selectedTaskKeys.value)
      for (const [k, receipt] of Object.entries(res.sendReceipts)) {
        const prev = nextSend[k]
        if (!prev || prev.status !== receipt.status || (receipt.mailId && !prev.mailId)) {
          nextSend[k] = {
            ...receipt,
            mailId: receipt.mailId || prev?.mailId,
            attachmentNames: receipt.attachmentNames?.length ? receipt.attachmentNames : prev?.attachmentNames,
          }
          changed = true
        }
        if (receipt.status === 'submitted' || receipt.status === 'draft_saved' || receipt.status === 'pending_verification') {
          if (nextSel.delete(k)) changed = true
        }
      }
      sendReceiptsByTaskKey.value = nextSend
      selectedTaskKeys.value = nextSel
    }
    if (res.clearedSendTaskKeys?.length) {
      const nextSend = { ...sendReceiptsByTaskKey.value }
      const nextSel = new Set(selectedTaskKeys.value)
      const planKeys = new Set(plan.value.sendTasks.map(t => t.taskKey))
      for (const k of res.clearedSendTaskKeys) {
        if (k in nextSend) {
          delete nextSend[k]
          changed = true
        }
        if (planKeys.has(k) && !nextSel.has(k)) {
          nextSel.add(k)
          changed = true
        }
      }
      sendReceiptsByTaskKey.value = nextSend
      selectedTaskKeys.value = nextSel
    }
    if (res.fnMarkedFileIds.length > 0 || res.fnPendingFileIds.length > 0) {
      const nextFn = { ...fnReceiptsByFileId.value }
      const nextSelFn = new Set(selectedFnIds.value)
      const now = new Date().toISOString()
      for (const fid of res.fnMarkedFileIds) {
        if (nextFn[fid]?.status !== 'marked') {
          nextFn[fid] = { batchKey: fid, fileIds: [fid], status: 'marked', steps: [], finishedAt: now, easyOrigin: res.easyOrigin }
          changed = true
        }
        if (nextSelFn.delete(fid)) changed = true
      }
      for (const fid of res.fnPendingFileIds) {
        if (!nextFn[fid]) {
          nextFn[fid] = { batchKey: fid, fileIds: [fid], status: 'pending_verification', steps: [], finishedAt: now, easyOrigin: res.easyOrigin }
          changed = true
        }
        if (nextSelFn.delete(fid)) changed = true
      }
      fnReceiptsByFileId.value = nextFn
      selectedFnIds.value = nextSelFn
    }
    if (changed && !running.value) void persistDeskSnapshot()
    return res.crossVerifiedCount ?? 0
  } catch {
    // passive WAL sync should not break UI
    return 0
  }
}

function syncDefaultSelections(): void {
  const nextFn = new Set<string>()
  for (const r of plan.value.markFnRows) {
    const st = fnReceiptsByFileId.value[r.fileId]?.status
    if (st !== 'marked' && st !== 'pending_verification') nextFn.add(r.fileId)
  }
  selectedFnIds.value = nextFn

  const nextSend = new Set<string>()
  for (const t of plan.value.sendTasks) {
    const st = sendReceiptsByTaskKey.value[t.taskKey]?.status
    if (st !== 'submitted' && st !== 'draft_saved' && st !== 'pending_verification') nextSend.add(t.taskKey)
  }
  selectedTaskKeys.value = nextSend
}

async function restoreDeskSnapshot(): Promise<void> {
  const scope = cmbDeskScope(currentAccount.value)
  if (deskRestoredScope === scope) return
  const restoreRun = ++deskRestoreRun
  const searchRun = runToken
  const queryVersionAtStart = queryEditVersion
  isRestoringDesk = true
  try {
    const raw = await recovery.get('workflow-desk', scope)
    if (disposed || restoreRun !== deskRestoreRun || searchRun !== runToken ||
      scope !== cmbDeskScope(currentAccount.value) || running.value || runningFn.value || runningSend.value) return
    const snap = parseCmbDeskSnapshot(raw)
    if (!snap) {
      deskRestoredScope = scope
      return
    }
    if (queryVersionAtStart === queryEditVersion) {
      if (snap.customerName) customerName.value = snap.customerName
      if (snap.updateStart) updateStart.value = snap.updateStart
      if (snap.updateEnd) updateEnd.value = snap.updateEnd
    }
    submitFlow.value = snap.submitFlow
    if (snap.activeTab) activeTab.value = snap.activeTab
    if (typeof snap.branchFilter === 'string') branchFilter.value = snap.branchFilter
    if (typeof snap.keyword === 'string') keyword.value = snap.keyword
    if (snap.mailConfig) {
      mailConfig.fixedSender = snap.mailConfig.fixedSender
      mailConfig.fixedTo = snap.mailConfig.fixedTo
      mailConfig.fixedCcFirst = snap.mailConfig.fixedCcFirst
      mailConfig.fixedBcc = [...snap.mailConfig.fixedBcc]
      mailConfig.signatureName = snap.mailConfig.signatureName
      mailConfig.salutationFrom = snap.mailConfig.salutationFrom
      mailConfig.salutationTo = snap.mailConfig.salutationTo
      mailConfig.replyReplacement = snap.mailConfig.replyReplacement
    }
    if (snap.files.length > 0) {
      rawFiles.value = snap.files
      seenFileIds.clear()
      for (const f of snap.files) seenFileIds.add(f.fileId)
      fnReceiptsByFileId.value = snap.fnReceiptsByFileId
      sendReceiptsByTaskKey.value = snap.sendReceiptsByTaskKey
      selectedFnIds.value = new Set(snap.selectedFnIds)
      selectedTaskKeys.value = new Set(snap.selectedTaskKeys)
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
    if (restoreRun === deskRestoreRun) isRestoringDesk = false
  }
}

watch(customerName, () => {
  hydrateContactsFromCache()
  if (customerContactTimer) clearTimeout(customerContactTimer)
  customerContactTimer = setTimeout(() => {
    customerContactTimer = null
    void loadCustomerContacts(false, { silent: true })
  }, 400)
})

watch(currentAccount, next => {
  if (next) {
    hydrateContactsFromCache()
    void loadMailDictionaries(false)
    if (rawFiles.value.length === 0) void restoreDeskSnapshot()
    else void syncWalReceipts()
  }
})

onMounted(() => {
  loadSavedParams()
  void restoreDeskSnapshot()
  void loadMailDictionaries(false)
})

onBeforeUnmount(() => {
  if (customerContactTimer) {
    clearTimeout(customerContactTimer)
    customerContactTimer = null
  }
  if (settledProgressTimer) {
    clearTimeout(settledProgressTimer)
    settledProgressTimer = null
  }
  if (deskDirty) {
    void persistDeskSnapshot()
  } else if (deskPersistTimer) {
    clearTimeout(deskPersistTimer)
    deskPersistTimer = null
  }
  disposed = true
  runToken += 1
  activeController?.abort()
  activeController = null
})

const filteredSendTasks = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  return plan.value.sendTasks.filter(t => {
    if (branchFilter.value !== 'all' && t.branchId !== branchFilter.value) return false
    if (!kw) return true
    const hay = `${t.branchLabel} ${t.caseVolume} ${t.customerVolume} ${t.applicationNo} ${t.caseName} ${t.fileDescriptions} ${t.mailTypeName}`.toLowerCase()
    return hay.includes(kw)
  })
})

const filteredFnRows = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  if (!kw) return plan.value.markFnRows
  return plan.value.markFnRows.filter(r => {
    const hay = `${r.caseVolume} ${r.customerVolume ?? ''} ${r.applicationNo ?? ''} ${r.caseName ?? ''} ${r.fileDescription} ${r.fileName}`.toLowerCase()
    return hay.includes(kw)
  })
})

const filteredRestRows = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  const combined = [
    ...plan.value.unpairedNoticeRows.map(r => ({ kind: '公布/实审未成对', row: r })),
    ...plan.value.unmatchedRows.map(r => ({ kind: '其他未匹配规则', row: r })),
  ]
  if (!kw) return combined
  return combined.filter(({ kind, row }) => {
    const hay = `${kind} ${row.caseVolume} ${row.customerVolume ?? ''} ${row.applicationNo ?? ''} ${row.caseName ?? ''} ${row.fileDescription} ${row.fileName}`.toLowerCase()
    return hay.includes(kw)
  })
})

const canStart = computed(() => {
  if (running.value || runningFn.value || runningSend.value) return false
  if (!customerName.value.trim()) return false
  if (!updateStart.value || !updateEnd.value) return false
  return updateStart.value <= updateEnd.value
})

const selectableFnRows = computed(() =>
  plan.value.markFnRows.filter(r => {
    const st = fnReceiptsByFileId.value[r.fileId]?.status
    return st !== 'marked' && st !== 'pending_verification' && selectedFnIds.value.has(r.fileId)
  })
)

const selectableSendTasks = computed(() =>
  plan.value.sendTasks.filter(t => {
    const st = sendReceiptsByTaskKey.value[t.taskKey]?.status
    return st !== 'submitted' && st !== 'draft_saved' && st !== 'pending_verification' && selectedTaskKeys.value.has(t.taskKey)
  })
)

const allFilteredFnSelected = computed(() =>
  filteredFnRows.value.length > 0 && filteredFnRows.value.every(r => selectedFnIds.value.has(r.fileId))
)
const allFilteredSendSelected = computed(() =>
  filteredSendTasks.value.length > 0 && filteredSendTasks.value.every(t => selectedTaskKeys.value.has(t.taskKey))
)

function toggleSelectAllFn(): void {
  const next = new Set(selectedFnIds.value)
  if (allFilteredFnSelected.value) {
    for (const r of filteredFnRows.value) next.delete(r.fileId)
  } else {
    for (const r of filteredFnRows.value) {
      const st = fnReceiptsByFileId.value[r.fileId]?.status
      if (st !== 'marked' && st !== 'pending_verification') next.add(r.fileId)
    }
  }
  selectedFnIds.value = next
  scheduleDeskPersist()
}

function toggleSelectAllSend(): void {
  const next = new Set(selectedTaskKeys.value)
  if (allFilteredSendSelected.value) {
    for (const t of filteredSendTasks.value) next.delete(t.taskKey)
  } else {
    for (const t of filteredSendTasks.value) {
      const st = sendReceiptsByTaskKey.value[t.taskKey]?.status
      if (st !== 'submitted' && st !== 'draft_saved' && st !== 'pending_verification') next.add(t.taskKey)
    }
  }
  selectedTaskKeys.value = next
  scheduleDeskPersist()
}

function toggleFnId(fileId: string): void {
  const next = new Set(selectedFnIds.value)
  if (next.has(fileId)) next.delete(fileId)
  else next.add(fileId)
  selectedFnIds.value = next
  scheduleDeskPersist()
}

function toggleTaskKey(taskKey: string): void {
  const next = new Set(selectedTaskKeys.value)
  if (next.has(taskKey)) next.delete(taskKey)
  else next.add(taskKey)
  selectedTaskKeys.value = next
  scheduleDeskPersist()
}

const topProgress = computed<TopProgress>(() => {
  const runStatus: TaskCheckStatus = 'run'
  if (runningSend.value) {
    const total = Math.max(1, sendTotalCount.value)
    const done = sendDoneCount.value
    const snapshot = taskCheckSnapshot(done, total, sendStartedAt.value || Date.now(), Date.now(), runStatus)
    return {
      visible: true,
      done: snapshot.done,
      total: snapshot.total,
      percent: Math.min(99, Math.max(5, snapshot.percent)),
      eta: snapshot.eta,
      status: runStatus,
      label: '招商 8 分支批量发文',
      summary: `已完成 ${snapshot.done}/${sendTotalCount.value} 封`,
      detail: submitFlow.value ? '正在创建草稿、清洗正文、保存并提交免审流程...' : '正在创建草稿、补挂附件、清洗正文并保存草稿...',
    }
  }
  if (runningFn.value) {
    const total = Math.max(1, fnTotalCount.value)
    const done = fnDoneCount.value
    const snapshot = taskCheckSnapshot(done, total, fnStartedAt.value || Date.now(), Date.now(), runStatus)
    return {
      visible: true,
      done: snapshot.done,
      total: snapshot.total,
      percent: Math.min(99, Math.max(5, snapshot.percent)),
      eta: snapshot.eta,
      status: runStatus,
      label: '招商批量标记已登回执(FN)',
      summary: `已完成 ${snapshot.done}/${fnTotalCount.value} 条`,
      detail: '纯接口批量调用 SaveFileReceiveInfo...',
    }
  }
  if (running.value) {
    const total = Math.max(totalPages.value, 1)
    const done = completedPages.value
    const snapshot = taskCheckSnapshot(done, total, fetchStartedAt.value || Date.now(), Date.now(), runStatus)
    return {
      visible: true,
      done: snapshot.done,
      total: snapshot.total,
      percent: Math.min(99, Math.max(5, snapshot.percent)),
      eta: snapshot.eta,
      status: runStatus,
      label: '招商官文转文',
      summary: `已完成 ${snapshot.done}/${snapshot.total} 页 · 已拉取 ${rawFiles.value.length} 条`,
      detail: crossVerifying.value
        ? '正在交叉核验原站草稿与已提审记录...'
        : `待标FN ${plan.value.markFnRows.length} · 8分支计划 ${plan.value.sendTasks.length}`,
    }
  }
  if (loadingCustomerContacts.value && showContactProgress.value) {
    const total = Math.max(1, contactLoadTotal.value || 2)
    const done = Math.min(total, contactLoadDone.value)
    const snapshot = taskCheckSnapshot(done, total, contactLoadStartedAt.value || Date.now(), Date.now(), runStatus)
    return {
      visible: true,
      done: snapshot.done,
      total: snapshot.total,
      percent: Math.min(99, Math.max(8, snapshot.percent)),
      eta: snapshot.eta,
      status: runStatus,
      label: '招商字典与联系人',
      summary: `加载字典与联系人 ${snapshot.done}/${snapshot.total}`,
      detail: contactLoadStage.value || '正在读取发件箱、签名、复核人与客户联系人...',
    }
  }
  if (settledProgress.value) {
    return settledProgress.value
  }
  return { visible: false, done: 0, total: 0, percent: 0, eta: '', status: 'idle', label: '', summary: '', detail: '' }
})

useTopProgress(topProgress, computed(() => props.isActive))

function appendStreamFiles(items: readonly PatentFile[], token: number): void {
  if (disposed || token !== runToken) return
  const next: CmbFileRecord[] = []
  for (const item of items) {
    if (!item.fileId || seenFileIds.has(item.fileId)) continue
    seenFileIds.add(item.fileId)
    next.push(patentFileToCmbRecord(item))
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
  const previousFiles = rawFiles.value
  let firstPageAccepted = false

  cancelScheduledDeskPersist()
  clearSettledProgress()
  fetchStartedAt.value = Date.now()
  running.value = true
  totalCount.value = 0
  totalPages.value = 1
  completedPages.value = 0
  statusMessage.value = '正在查询第 1 页以探测总页数...'

  const resolvedFields: Record<string, string> = {
    customer_name_vague: customerName.value.trim(),
    flow_direction: CMB_DEFAULT_QUERY.flowDirection,
    fileclass: CMB_DEFAULT_QUERY.fileClass,
    file_status: CMB_DEFAULT_QUERY.fileStatus,
    update_s: updateStart.value,
    update_e: updateEnd.value,
  }

  const pool = new PermitPool(CONCURRENCY)

  try {
    const firstRes = await pool.run(() => bridge.request({
      type: MessageType.SearchFiles,
      payload: {
        query: {
          resolvedFields,
          pageIndex: 1,
          pageSize: PAGE_SIZE,
        },
        timeoutMs: timeoutMs.value,
        batch: true,
      },
    }, controller.signal), controller.signal)

    if (disposed || token !== runToken) return
    controller.signal.throwIfAborted()

    if (firstRes.type === MessageType.Error) {
      throw new Error(firstRes.payload.message)
    }
    if (firstRes.type !== MessageType.SearchFilesResult || !firstRes.payload.ok) {
      throw new Error(firstRes.type === MessageType.SearchFilesResult && !firstRes.payload.ok
        ? firstRes.payload.error.message
        : '大客户文件查询返回异常。')
    }

    const firstData = firstRes.payload.data
    if (!fileSearchPageCountMatches(firstData.total, firstData.items.length, 1, PAGE_SIZE)) {
      throw new Error(`EASY 文件查询总数与明细不一致（共 ${firstData.total} 条，第 1 页返回 ${firstData.items.length} 条）。`)
    }
    firstPageAccepted = true
    rawFiles.value = []
    seenFileIds.clear()
    totalCount.value = firstData.total
    totalPages.value = Math.max(1, Math.ceil(firstData.total / PAGE_SIZE))
    completedPages.value = 1
    appendStreamFiles(firstData.items, token)

    if (firstData.total > 0 && totalPages.value > 1) {
      const remaining = Array.from({ length: totalPages.value - 1 }, (_, i) => i + 2)
      const inconsistentPages = new Set<number>()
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
              pageIndex: page,
              pageSize: PAGE_SIZE,
            },
            timeoutMs: timeoutMs.value,
            batch: true,
          },
        }, controller.signal), controller.signal)

        if (res.type === MessageType.SearchFilesResult && res.payload.ok) {
          const { total, items } = res.payload.data
          if (total === firstData.total && fileSearchPageCountMatches(total, items.length, page, PAGE_SIZE)) {
            inconsistentPages.delete(page)
            return { ok: true, rows: items }
          }
          inconsistentPages.add(page)
        }
        if (res.type === MessageType.SearchFilesResult && !res.payload.ok && res.payload.error.code === 'INVALID_RESPONSE') {
          inconsistentPages.add(page)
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

      if (disposed || token !== runToken) return
      controller.signal.throwIfAborted()
      if (missed.length > 0) {
        const pages = `第 ${missed.slice(0, 5).join('、')}${missed.length > 5 ? ' 等' : ''} 页`
        const reason = missed.some(page => inconsistentPages.has(page)) ? '，含 EASY 响应不一致或无效的分页' : ''
        throw new Error(`部分页面拉取失败（${pages}${reason}）。`)
      }
    }

    if (rawFiles.value.length !== firstData.total) {
      throw new Error(`EASY 报告 ${firstData.total} 条，实际取得 ${rawFiles.value.length} 条，结果不完整。`)
    }
    syncDefaultSelections()
    crossVerifying.value = true
    let crossHits = 0
    try {
      crossHits = await syncWalReceipts()
    } finally {
      crossVerifying.value = false
    }
    if (disposed || token !== runToken) return
    controller.signal.throwIfAborted()
    statusMessage.value =
      `检索完成：共 ${rawFiles.value.length} 条未处理 CPC 官文，待标 FN ${plan.value.markFnRows.length} 条，8 分支计划 ${plan.value.sendTasks.length} 封` +
      (crossHits > 0 ? `（原站交叉核验命中 ${crossHits} 封已有草稿/已提审）。` : '。')
    setSettledProgress({
      done: totalPages.value,
      total: Math.max(1, totalPages.value),
      percent: 100,
      status: 'done',
      label: '招商官文检索',
      summary: `已完成 ${rawFiles.value.length} 条未处理官文分类`,
      detail: `待标FN ${plan.value.markFnRows.length} · 8分支计划 ${plan.value.sendTasks.length}`,
    }, 6000)
    await persistDeskSnapshot()
  } catch (err) {
    if (disposed || token !== runToken) return
    if (controller.signal.aborted) {
      statusMessage.value = firstPageAccepted
        ? `已停止检索（保留本次已拉取的 ${rawFiles.value.length} 条结果）。`
        : previousFiles.length ? `已停止检索（保留上次的 ${previousFiles.length} 条结果）。` : '已停止检索。'
      setSettledProgress({
        done: completedPages.value,
        total: Math.max(1, totalPages.value),
        percent: Math.round((completedPages.value / Math.max(1, totalPages.value)) * 100),
        status: 'hold',
        label: '招商官文检索',
        summary: '已停止检索',
        detail: statusMessage.value,
      }, 6000)
    } else {
      statusMessage.value = ''
      if (firstPageAccepted) {
        rawFiles.value = previousFiles
        seenFileIds.clear()
        for (const file of previousFiles) seenFileIds.add(file.fileId)
      }
      const reason = err instanceof Error ? err.message : String(err)
      const retained = previousFiles.length ? `保留上次的 ${previousFiles.length} 条结果。` : ''
      errorMessage.value = `检索未完成。${reason}${retained}`
      setSettledProgress({
        done: completedPages.value,
        total: Math.max(1, totalPages.value),
        percent: Math.round((completedPages.value / Math.max(1, totalPages.value)) * 100),
        status: 'fail',
        label: '招商官文检索',
        summary: '检索未完成',
        detail: errorMessage.value,
      }, 8000)
    }
  } finally {
    if (!disposed && token === runToken) {
      running.value = false
      activeController = null
    }
  }
}

function stopFetch(): void {
  if (!running.value) return
  cancelled.value = true
  activeController?.abort()
}

function toSendTaskPayload(task: CmbSendTask): CmbSendTaskPayload {
  return {
    taskKey: task.taskKey,
    branchIndex: task.branchIndex,
    branchLabel: task.branchLabel,
    caseVolume: task.caseVolume,
    mailTypeId: task.mailTypeId,
    mailTypeName: task.mailTypeName,
    paired: task.paired,
    needAttachments: task.needAttachments,
    attachmentKeyword: task.attachmentKeyword,
    replaceReplyText: task.replaceReplyText,
    files: task.files.map(f => ({
      fileId: f.fileId,
      fileName: f.fileName,
      fileDescription: f.fileDescription,
      caseId: f.caseId,
    })),
    mailConfig: {
      ...mailConfig,
      fixedBcc: [...mailConfig.fixedBcc],
      signatureFallbackHtml: resolveCmbBuiltinSignature(mailConfig.signatureName) || undefined,
    },
    submitFlow: submitFlow.value,
  }
}

async function runBatchMarkFn(): Promise<void> {
  if (runningFn.value || runningSend.value || running.value) return
  errorMessage.value = ''
  statusMessage.value = ''
  if (!writeSwitchOpen.value) {
    errorMessage.value = '写开关已关闭，请先在系统设置开启「写开关」。'
    return
  }
  if (!isConnected.value) {
    errorMessage.value = '请先连接已登录的大客户 EASY 账号。'
    return
  }
  const targets = selectableFnRows.value
  if (!targets.length) {
    errorMessage.value = '请先勾选待标记为 FN 的官文。'
    return
  }
  const confirmed = await confirmDialog({
    title: `确认批量标记 ${targets.length} 条官文为「已登回执(FN)」？`,
    message: `目标站点：${connectedLabel.value}\n将通过 SaveFileReceiveInfo 纯接口分批更新（每批 ${FN_BATCH_SIZE} 条），受 WorkflowWal 幂等保护。`,
    confirmLabel: '开始标 FN',
  })
  if (!confirmed) return

  clearSettledProgress()
  fnStartedAt.value = Date.now()
  runningFn.value = true
  fnStopRequested = false
  fnDoneCount.value = 0
  fnTotalCount.value = targets.length
  let marked = 0
  let failed = 0
  try {
    for (let i = 0; i < targets.length; i += FN_BATCH_SIZE) {
      if (disposed || fnStopRequested) break
      const slice = targets.slice(i, i + FN_BATCH_SIZE)
      const fileIds = slice.map(r => r.fileId)
      const batchKey = fileIds.slice().sort().join(',').slice(0, 120)
      try {
        let res = await markCmbFnBatch({ batchKey, fileIds })
        let receipt: CmbFnReceipt = res.receipt ?? {
          batchKey,
          fileIds,
          status: res.ok ? 'marked' : 'pending_verification',
          steps: [],
          finishedAt: new Date().toISOString(),
          error: res.ok ? undefined : res.error,
        }
        if (receipt.status === 'pending_verification' && isCmbTransientFailure((!res.ok ? res.error : '') || receipt.error)) {
          const verified = await verifyCmbFnBatch({ batchKey, fileIds }).catch(() => null)
          if (verified?.receipt) {
            res = verified
            receipt = verified.receipt
          }
        }
        const nextFn = { ...fnReceiptsByFileId.value }
        const nextSel = new Set(selectedFnIds.value)
        for (const fid of fileIds) {
          nextFn[fid] = receipt
          if (receipt.status === 'marked' || receipt.status === 'pending_verification') nextSel.delete(fid)
        }
        fnReceiptsByFileId.value = nextFn
        selectedFnIds.value = nextSel
        if (receipt.status === 'marked') marked += fileIds.length
        else failed += fileIds.length
        if (!res.ok && /登录态已失效|写开关已关闭/.test(res.error || '')) {
          errorMessage.value = res.error
          break
        }
      } catch (err) {
        failed += fileIds.length
        errorMessage.value = err instanceof Error ? err.message : String(err)
      }
      fnDoneCount.value = Math.min(targets.length, i + slice.length)
      await persistDeskSnapshot()
    }
    if (!errorMessage.value) {
      statusMessage.value = fnStopRequested
        ? `已停止标 FN：成功 ${marked} 条，待核验/失败 ${failed} 条。`
        : `批量标 FN 完成：成功 ${marked} 条，待核验/失败 ${failed} 条。`
    }
    setSettledProgress({
      done: fnDoneCount.value,
      total: targets.length,
      percent: Math.round((fnDoneCount.value / Math.max(1, targets.length)) * 100),
      status: errorMessage.value ? 'fail' : (fnStopRequested || failed > 0 ? 'hold' : 'done'),
      label: '招商批量标 FN',
      summary: `成功 ${marked} 条 · 待核验/失败 ${failed} 条`,
      detail: errorMessage.value || statusMessage.value,
    }, 8000)
  } finally {
    runningFn.value = false
    await persistDeskSnapshot()
  }
}

async function runBatchSend(): Promise<void> {
  if (runningSend.value || runningFn.value || running.value) return
  errorMessage.value = ''
  statusMessage.value = ''
  if (!writeSwitchOpen.value) {
    errorMessage.value = '写开关已关闭，请先在系统设置开启「写开关」。'
    return
  }
  if (!isConnected.value) {
    errorMessage.value = '请先连接已登录的大客户 EASY 账号。'
    return
  }
  const targets = selectableSendTasks.value
  if (!targets.length) {
    errorMessage.value = '请先勾选待执行的发文任务。'
    return
  }
  const modeText = submitFlow.value ? '保存草稿并自动提交（仅免审 END 节点）' : '仅生成并保存草稿'
  const confirmed = await confirmDialog({
    title: `确认批量执行 ${targets.length} 封招商发文？`,
    message: `目标站点：${connectedLabel.value}\n执行模式：${modeText}\n并发流水线：${SEND_CONCURRENCY} 路并发（逐封独立 WAL 保护）\n主送：${mailConfig.fixedTo}\n首位抄送：${mailConfig.fixedCcFirst}`,
    confirmLabel: '开始执行发文',
  })
  if (!confirmed) return

  clearSettledProgress()
  sendStartedAt.value = Date.now()
  runningSend.value = true
  sendStopRequested = false
  sendDoneCount.value = 0
  sendTotalCount.value = targets.length
  let succeeded = 0
  let failed = 0
  let consecutiveFailures = 0
  let circuitReason = ''
  const pool = new PermitPool(SEND_CONCURRENCY)
  try {
    await Promise.all(
      targets.map(task =>
        pool.run(async () => {
          if (disposed || sendStopRequested || circuitReason) return
          const payload = toSendTaskPayload(task)
          let errText = ''
          const applyReceipt = (r?: CmbSendReceipt) => {
            if (!r) return
            sendReceiptsByTaskKey.value = { ...sendReceiptsByTaskKey.value, [task.taskKey]: r }
            if (r.status === 'submitted' || r.status === 'draft_saved' || r.status === 'pending_verification') {
              const nextSel = new Set(selectedTaskKeys.value)
              nextSel.delete(task.taskKey)
              selectedTaskKeys.value = nextSel
            }
          }
          try {
            let res = await executeCmbSendTask({ task: payload })
            applyReceipt(res.receipt)
            errText = (!res.ok ? res.error : '') || res.receipt?.error || ''
            for (let attempt = 1; attempt <= 2 && shouldAutoResumeCmbSend(res.receipt, errText); attempt += 1) {
              if (disposed || sendStopRequested || circuitReason) break
              res = await resumeCmbSendTask({ task: payload, mailId: res.receipt?.mailId })
              applyReceipt(res.receipt)
              errText = (!res.ok ? res.error : '') || res.receipt?.error || ''
            }
            if (res.ok && res.receipt && (res.receipt.status === 'submitted' || res.receipt.status === 'draft_saved')) {
              succeeded += 1
              consecutiveFailures = 0
            } else if (res.receipt?.status === 'pending_verification' && res.receipt.mailId) {
              try {
                const verified = await verifyCmbSendTask({ taskKey: task.taskKey, mailId: res.receipt.mailId })
                applyReceipt(verified.receipt)
                if (verified.ok && verified.receipt && (verified.receipt.status === 'submitted' || verified.receipt.status === 'draft_saved')) {
                  succeeded += 1
                  consecutiveFailures = 0
                  errText = ''
                } else {
                  failed += 1
                  if (!isCmbTransientFailure(errText)) consecutiveFailures += 1
                }
              } catch {
                failed += 1
                if (!isCmbTransientFailure(errText)) consecutiveFailures += 1
              }
            } else {
              failed += 1
              if (!isCmbTransientFailure(errText)) consecutiveFailures += 1
            }
          } catch (err) {
            errText = err instanceof Error ? err.message : String(err)
            await syncWalReceipts()
            let recovered = false
            let synced: CmbSendReceipt | undefined = sendReceiptsByTaskKey.value[task.taskKey]
            if (synced?.status === 'pending_verification' && synced.mailId && isCmbTransientFailure(errText)) {
              for (let attempt = 1; attempt <= 2 && !disposed && !sendStopRequested && !circuitReason; attempt += 1) {
                try {
                  const res = await resumeCmbSendTask({ task: payload, mailId: synced?.mailId })
                  applyReceipt(res.receipt)
                  if (res.ok && res.receipt && (res.receipt.status === 'submitted' || res.receipt.status === 'draft_saved')) {
                    recovered = true
                    break
                  }
                  errText = (!res.ok ? res.error : '') || res.receipt?.error || errText
                  synced = res.receipt
                  if (!shouldAutoResumeCmbSend(res.receipt, errText)) break
                } catch (resumeErr) {
                  errText = resumeErr instanceof Error ? resumeErr.message : String(resumeErr)
                  await syncWalReceipts()
                  synced = sendReceiptsByTaskKey.value[task.taskKey]
                  if (!synced?.mailId || !isCmbTransientFailure(errText)) break
                }
              }
            }
            if (recovered) {
              succeeded += 1
              consecutiveFailures = 0
            } else {
              failed += 1
              if (!isCmbTransientFailure(errText)) consecutiveFailures += 1
            }
          }
          sendDoneCount.value += 1
          scheduleDeskPersist()
          if (!circuitReason && /登录态已失效|未连接/.test(errText)) {
            circuitReason = '检测到 EASY 登录态失效，已熔断停止后续发文。'
          } else if (!circuitReason && /写开关已关闭/.test(errText)) {
            circuitReason = '检测到写开关已关闭，已熔断停止后续发文。'
          } else if (!circuitReason && consecutiveFailures >= 5) {
            circuitReason = '连续 5 封发文非瞬态失败，已触发保护性熔断停止。'
          }
        })
      )
    )
    if (circuitReason) {
      errorMessage.value = `${circuitReason}（成功 ${succeeded} 封，失败/待核验 ${failed} 封）`
    } else {
      statusMessage.value = sendStopRequested
        ? `已停止发文：成功 ${succeeded} 封，失败/待核验 ${failed} 封。`
        : `批量发文完成：成功 ${succeeded} 封，失败/待核验 ${failed} 封。`
    }
    setSettledProgress({
      done: sendDoneCount.value,
      total: targets.length,
      percent: Math.round((sendDoneCount.value / Math.max(1, targets.length)) * 100),
      status: circuitReason ? 'fail' : (sendStopRequested || failed > 0 ? 'hold' : 'done'),
      label: '招商 8 分支批量发文',
      summary: `成功 ${succeeded} 封 · 失败/待核验 ${failed} 封`,
      detail: errorMessage.value || statusMessage.value,
    }, 8000)
  } finally {
    runningSend.value = false
    await persistDeskSnapshot()
  }
}

async function verifySingleFn(row: CmbFileRecord): Promise<void> {
  if (busyItemKey.value || runningFn.value || runningSend.value) return
  busyItemKey.value = row.fileId
  try {
    const prev = fnReceiptsByFileId.value[row.fileId]
    const res = await verifyCmbFnBatch({ batchKey: prev?.batchKey || row.fileId, fileIds: prev?.fileIds || [row.fileId] })
    if (res.receipt) {
      const nextFn = { ...fnReceiptsByFileId.value }
      for (const fid of res.receipt.fileIds) nextFn[fid] = res.receipt
      fnReceiptsByFileId.value = nextFn
    }
    if (res.ok) statusMessage.value = `${row.caseVolume || row.fileId} 已确认标记为 FN。`
    else errorMessage.value = res.error || '核验 FN 失败。'
    await persistDeskSnapshot()
  } finally {
    busyItemKey.value = null
  }
}

async function verifySingleSend(task: CmbSendTask): Promise<void> {
  if (busyItemKey.value || runningFn.value || runningSend.value) return
  busyItemKey.value = task.taskKey
  try {
    const prev = sendReceiptsByTaskKey.value[task.taskKey]
    const res = await verifyCmbSendTask({ taskKey: task.taskKey, mailId: prev?.mailId })
    if (!res.ok && res.receipt?.writeStarted === false) {
      const nextSend = { ...sendReceiptsByTaskKey.value }
      delete nextSend[task.taskKey]
      sendReceiptsByTaskKey.value = nextSend
      const nextSel = new Set(selectedTaskKeys.value)
      nextSel.add(task.taskKey)
      selectedTaskKeys.value = nextSel
      errorMessage.value = ''
      statusMessage.value = `${task.caseVolume} 原站草稿已删除，已重置 WAL 缓存，可重新执行发文。`
    } else {
      if (res.receipt) {
        sendReceiptsByTaskKey.value = { ...sendReceiptsByTaskKey.value, [task.taskKey]: res.receipt }
      }
      if (res.ok) statusMessage.value = `${task.caseVolume} 回执已核验更新。`
      else errorMessage.value = res.error || '核验发文状态失败。'
    }
    await persistDeskSnapshot()
  } finally {
    busyItemKey.value = null
  }
}

async function resumeSingleSend(task: CmbSendTask): Promise<void> {
  if (busyItemKey.value || runningFn.value || runningSend.value) return
  if (!writeSwitchOpen.value) {
    errorMessage.value = '写开关已关闭，请先开启写开关后再续传。'
    return
  }
  busyItemKey.value = task.taskKey
  try {
    const payload = toSendTaskPayload(task)
    let prev = sendReceiptsByTaskKey.value[task.taskKey]
    let res = await resumeCmbSendTask({ task: payload, mailId: prev?.mailId })
    if (res.receipt) {
      sendReceiptsByTaskKey.value = { ...sendReceiptsByTaskKey.value, [task.taskKey]: res.receipt }
      prev = res.receipt
    }
    let errText = (!res.ok ? res.error : '') || res.receipt?.error || ''
    for (let attempt = 1; attempt <= 2 && shouldAutoResumeCmbSend(res.receipt, errText); attempt += 1) {
      res = await resumeCmbSendTask({ task: payload, mailId: res.receipt?.mailId || prev?.mailId })
      if (res.receipt) {
        sendReceiptsByTaskKey.value = { ...sendReceiptsByTaskKey.value, [task.taskKey]: res.receipt }
        prev = res.receipt
      }
      errText = (!res.ok ? res.error : '') || res.receipt?.error || ''
    }
    if (res.ok) statusMessage.value = `${task.caseVolume} 续传完成。`
    else errorMessage.value = errText || '续传失败。'
    await persistDeskSnapshot()
  } finally {
    busyItemKey.value = null
  }
}

async function openMailInEasy(task: CmbSendTask, mailId?: string): Promise<void> {
  if (!mailId) return
  const res = await openCmbEasyMail({ mailId, title: task.caseVolume })
  if (!res.ok) errorMessage.value = res.error
}

function sendReceiptLabel(r?: CmbSendReceipt): string {
  if (!r) return '待执行'
  if (r.status === 'submitted') return '已提交(免审)'
  if (r.status === 'draft_saved') return '已存草稿'
  if (r.status === 'pending_verification') return '待核验'
  return '失败'
}

function fnReceiptLabel(r?: CmbFnReceipt): string {
  if (!r) return '待标记'
  if (r.status === 'marked') return '已标 FN'
  if (r.status === 'pending_verification') return '待核验'
  return '失败'
}

function exportWorkbook(): void {
  const sheets = buildCmbPlanSheets(plan.value)
  const stamp = todayDate().replace(/-/g, '')
  downloadXlsxSheets(sheets, `招商官文转文规划_${stamp}.xlsx`)
}
</script>

<template>
  <div class="cmb-page">
    <div class="cmb-card">
      <div class="cmb-card-head">
        <div>
          <h3>1. 系统连接与检索范围</h3>
          <p class="cmb-sub">纯接口、无 sleep 复刻招商官文转文全流程：并发拉取未处理 CPC 官文 → 阶段 A 批量标 FN → 阶段 B 8 分支发文（含配对、补挂附件、正文清洗与 WAL 容灾）。</p>
        </div>
        <div class="cmb-badges">
          <div class="cmb-conn-badge" :class="{ ready: isConnected }">
            <span class="cmb-dot" />
            <span>{{ connectedLabel }}</span>
          </div>
          <div class="cmb-conn-badge" :class="{ ready: writeSwitchOpen }">
            <span class="cmb-dot" />
            <span>{{ writeSwitchOpen ? '写开关：已开启' : '写开关：只读拦截' }}</span>
          </div>
        </div>
      </div>

      <div class="cmb-form-row">
        <label class="cmb-field">
          <span>客户名称</span>
          <input v-model="customerName" type="text" class="cmb-input" :disabled="running" placeholder="招商银行">
        </label>
        <label class="cmb-field">
          <span>上传起始日期</span>
          <WDatePicker v-model="updateStart" :disabled="running" />
        </label>
        <label class="cmb-field">
          <span>上传截止日期</span>
          <WDatePicker v-model="updateEnd" :disabled="running" />
        </label>
        <label class="cmb-field">
          <span>单页查询超时</span>
          <ThemeSelect
            v-model="timeoutMs"
            :options="timeoutOptions"
            :disabled="running"
          />
        </label>
        <div class="cmb-actions">
          <button
            v-if="!running"
            type="button"
            class="cmb-btn cmb-btn-primary"
            :disabled="!canStart"
            @click="startFetch"
          >
            开始检索与分类
          </button>
          <button
            v-else
            type="button"
            class="cmb-btn cmb-btn-danger"
            @click="stopFetch"
          >
            停止检索
          </button>
          <button
            type="button"
            class="cmb-btn cmb-btn-ghost"
            :disabled="rawFiles.length === 0"
            @click="exportWorkbook"
          >
            导出规划表 (.xlsx)
          </button>
        </div>
      </div>

      <div class="cmb-fixed-tags">
        <span>流向：内-内 (II) / 外-内 (OI)</span>
        <span>文件来源：官方来文(CPC文件)</span>
        <span>状态：未处理 (UN)</span>
        <span>并发：查询 6 路 / 发文 {{ SEND_CONCURRENCY }} 路流水线</span>
        <span>保护：WorkflowWal + 原站交叉核验</span>
      </div>

      <p v-if="statusMessage" class="cmb-msg cmb-msg-info">{{ statusMessage }}</p>
      <p v-if="errorMessage" class="cmb-msg cmb-msg-err">{{ errorMessage }}</p>
    </div>

    <div class="cmb-card">
      <div class="cmb-stats-bar">
        <div class="cmb-stat">
          <span class="cmb-stat-label">未处理官文</span>
          <strong class="cmb-stat-val">{{ rawFiles.length }}</strong>
        </div>
        <div class="cmb-stat">
          <span class="cmb-stat-label">8分支发文计划</span>
          <strong class="cmb-stat-val accent">{{ plan.sendTasks.length }}</strong>
        </div>
        <div class="cmb-stat">
          <span class="cmb-stat-label">待标 FN (已登回执)</span>
          <strong class="cmb-stat-val warn">{{ plan.markFnRows.length }}</strong>
        </div>
        <div class="cmb-stat">
          <span class="cmb-stat-label">未配对 / 其他</span>
          <strong class="cmb-stat-val">{{ plan.unpairedNoticeRows.length + plan.unmatchedRows.length }}</strong>
        </div>
        <div class="cmb-stat">
          <span class="cmb-stat-label">受理 vs 申请费</span>
          <strong class="cmb-stat-val" :class="plan.consistency.acceptanceFeeMatch ? '' : 'warn'">
            {{ plan.consistency.acceptanceCount }} / {{ plan.consistency.filingFeeNoticeCount }}
          </strong>
        </div>
        <div class="cmb-stat">
          <span class="cmb-stat-label">公布 vs 实审</span>
          <strong class="cmb-stat-val" :class="plan.consistency.pubSubstantiveMatch ? '' : 'warn'">
            {{ plan.consistency.publicationCount }} / {{ plan.consistency.substantiveCount }}
          </strong>
        </div>
      </div>

      <div class="cmb-toolbar">
        <div class="cmb-tabs">
          <button type="button" class="cmb-tab" :class="{ active: activeTab === 'send' }" @click="activeTab = 'send'">
            8分支发文计划 ({{ plan.sendTasks.length }})
          </button>
          <button type="button" class="cmb-tab" :class="{ active: activeTab === 'fn' }" @click="activeTab = 'fn'">
            待标FN清单 ({{ plan.markFnRows.length }})
          </button>
          <button type="button" class="cmb-tab" :class="{ active: activeTab === 'rest' }" @click="activeTab = 'rest'">
            未配对 / 其他 ({{ plan.unpairedNoticeRows.length + plan.unmatchedRows.length }})
          </button>
          <button type="button" class="cmb-tab" :class="{ active: activeTab === 'rules' }" @click="activeTab = 'rules'">
            邮件与分支规则
          </button>
        </div>
        <div v-if="activeTab !== 'rules'" class="cmb-filter-box">
          <template v-if="activeTab === 'send'">
            <label class="cmb-check-inline">
              <input v-model="submitFlow" type="checkbox" :disabled="runningSend">
              <span>保存后自动提交免审流程</span>
            </label>
            <button
              v-if="!runningSend"
              type="button"
              class="cmb-btn cmb-btn-primary cmb-btn-sm"
              :disabled="selectableSendTasks.length === 0 || runningFn || running"
              @click="runBatchSend"
            >
              批量执行发文 ({{ selectableSendTasks.length }})
            </button>
            <button v-else type="button" class="cmb-btn cmb-btn-danger cmb-btn-sm" @click="sendStopRequested = true">
              停止发文
            </button>
            <div class="cmb-branch-select">
              <ThemeSelect v-model="branchFilter" :options="branchFilterOptions" />
            </div>
          </template>
          <template v-else-if="activeTab === 'fn'">
            <button
              v-if="!runningFn"
              type="button"
              class="cmb-btn cmb-btn-primary cmb-btn-sm"
              :disabled="selectableFnRows.length === 0 || runningSend || running"
              @click="runBatchMarkFn"
            >
              批量标为 FN ({{ selectableFnRows.length }})
            </button>
            <button v-else type="button" class="cmb-btn cmb-btn-danger cmb-btn-sm" @click="fnStopRequested = true">
              停止标 FN
            </button>
          </template>
          <input
            v-model="keyword"
            type="text"
            class="cmb-input-search"
            placeholder="过滤文号 / 申请号 / 文件描述"
          >
        </div>
      </div>

      <div v-if="activeTab === 'send'" class="cmb-table-wrap">
        <table class="cmb-table">
          <thead>
            <tr>
              <th style="width: 36px">
                <input type="checkbox" :checked="allFilteredSendSelected" :disabled="runningSend || filteredSendTasks.length === 0" @change="toggleSelectAllSend">
              </th>
              <th>分支</th>
              <th>我方文号</th>
              <th>申请号</th>
              <th>文件描述</th>
              <th>EASY 发文类型</th>
              <th>特殊标记</th>
              <th>执行状态</th>
              <th>上传时间</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="filteredSendTasks.length === 0">
              <td colspan="9" class="cmb-empty">{{ running ? '正在流式拉取...' : '暂无匹配的 8 分支发文计划' }}</td>
            </tr>
            <tr v-for="task in filteredSendTasks" :key="task.taskKey">
              <td>
                <input
                  type="checkbox"
                  :checked="selectedTaskKeys.has(task.taskKey)"
                  :disabled="runningSend || ['submitted', 'draft_saved', 'pending_verification'].includes(sendReceiptsByTaskKey[task.taskKey]?.status || '')"
                  @change="toggleTaskKey(task.taskKey)"
                >
              </td>
              <td><span class="cmb-tag">{{ task.branchIndex }}</span></td>
              <td class="mono">{{ task.caseVolume || '-' }}</td>
              <td class="mono">{{ task.applicationNo || '-' }}</td>
              <td>{{ task.fileDescriptions }}</td>
              <td>{{ task.mailTypeName }}</td>
              <td>
                <span v-if="task.paired" class="cmb-pill pill-blue">两两配对 (2份)</span>
                <span v-if="task.needAttachments" class="cmb-pill pill-amber">补挂: {{ task.attachmentKeyword }}</span>
                <span v-if="task.replaceReplyText" class="cmb-pill pill-rose">办登正文替换</span>
                <span v-if="!task.paired && !task.needAttachments && !task.replaceReplyText">-</span>
              </td>
              <td>
                <div class="cmb-receipt-cell">
                  <span
                    class="cmb-pill"
                    :class="sendReceiptsByTaskKey[task.taskKey]?.status === 'submitted' || sendReceiptsByTaskKey[task.taskKey]?.status === 'draft_saved' ? 'pill-green' : sendReceiptsByTaskKey[task.taskKey]?.status === 'pending_verification' ? 'pill-amber' : sendReceiptsByTaskKey[task.taskKey]?.status === 'failed' ? 'pill-rose' : 'pill-muted'"
                    :style="sendReceiptsByTaskKey[task.taskKey] ? 'cursor: pointer' : undefined"
                    :title="sendReceiptsByTaskKey[task.taskKey]?.error || sendReceiptsByTaskKey[task.taskKey]?.attachmentNames?.join('、')"
                    @click="sendReceiptsByTaskKey[task.taskKey] && openReceiptDetail(task.taskKey)"
                  >
                    {{ sendReceiptLabel(sendReceiptsByTaskKey[task.taskKey]) }}
                  </span>
                  <button
                    v-if="sendReceiptsByTaskKey[task.taskKey]"
                    type="button"
                    class="cmb-mini-btn"
                    @click="openReceiptDetail(task.taskKey)"
                  >
                    详情
                  </button>
                  <button
                    v-if="sendReceiptsByTaskKey[task.taskKey]?.mailId"
                    type="button"
                    class="cmb-mini-btn"
                    @click="openMailInEasy(task, sendReceiptsByTaskKey[task.taskKey]?.mailId)"
                  >
                    打开 EASY
                  </button>
                  <button
                    v-if="sendReceiptsByTaskKey[task.taskKey]?.status === 'pending_verification'"
                    type="button"
                    class="cmb-mini-btn"
                    :disabled="busyItemKey === task.taskKey || runningSend"
                    @click="verifySingleSend(task)"
                  >
                    核验
                  </button>
                  <button
                    v-if="sendReceiptsByTaskKey[task.taskKey]?.status === 'pending_verification' && sendReceiptsByTaskKey[task.taskKey]?.mailId"
                    type="button"
                    class="cmb-mini-btn"
                    :disabled="busyItemKey === task.taskKey || runningSend"
                    @click="resumeSingleSend(task)"
                  >
                    续传
                  </button>
                </div>
              </td>
              <td class="mono">{{ task.uploadTime || '-' }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div v-else-if="activeTab === 'fn'" class="cmb-table-wrap">
        <table class="cmb-table">
          <thead>
            <tr>
              <th style="width: 36px">
                <input type="checkbox" :checked="allFilteredFnSelected" :disabled="runningFn || filteredFnRows.length === 0" @change="toggleSelectAllFn">
              </th>
              <th>我方文号</th>
              <th>客户文号</th>
              <th>申请号</th>
              <th>案件名称</th>
              <th>文件描述</th>
              <th>标记状态</th>
              <th>上传时间</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="filteredFnRows.length === 0">
              <td colspan="8" class="cmb-empty">{{ running ? '正在流式拉取...' : '暂无待标 FN 文件' }}</td>
            </tr>
            <tr v-for="row in filteredFnRows" :key="row.fileId">
              <td>
                <input
                  type="checkbox"
                  :checked="selectedFnIds.has(row.fileId)"
                  :disabled="runningFn || ['marked', 'pending_verification'].includes(fnReceiptsByFileId[row.fileId]?.status || '')"
                  @change="toggleFnId(row.fileId)"
                >
              </td>
              <td class="mono">{{ row.caseVolume || '-' }}</td>
              <td class="mono">{{ row.customerVolume || '-' }}</td>
              <td class="mono">{{ row.applicationNo || '-' }}</td>
              <td>{{ row.caseName || '-' }}</td>
              <td>{{ row.fileDescription }}</td>
              <td>
                <div class="cmb-receipt-cell">
                  <span
                    class="cmb-pill"
                    :class="fnReceiptsByFileId[row.fileId]?.status === 'marked' ? 'pill-green' : fnReceiptsByFileId[row.fileId]?.status === 'pending_verification' ? 'pill-amber' : fnReceiptsByFileId[row.fileId]?.status === 'failed' ? 'pill-rose' : 'pill-muted'"
                    :title="fnReceiptsByFileId[row.fileId]?.error"
                  >
                    {{ fnReceiptLabel(fnReceiptsByFileId[row.fileId]) }}
                  </span>
                  <button
                    v-if="fnReceiptsByFileId[row.fileId]?.status === 'pending_verification'"
                    type="button"
                    class="cmb-mini-btn"
                    :disabled="busyItemKey === row.fileId || runningFn"
                    @click="verifySingleFn(row)"
                  >
                    核验
                  </button>
                </div>
              </td>
              <td class="mono">{{ row.uploadTime || '-' }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div v-else-if="activeTab === 'rest'" class="cmb-table-wrap">
        <table class="cmb-table">
          <thead>
            <tr>
              <th>归类状态</th>
              <th>我方文号</th>
              <th>申请号</th>
              <th>案件名称</th>
              <th>文件描述</th>
              <th>上传时间</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="filteredRestRows.length === 0">
              <td colspan="6" class="cmb-empty">暂无未配对或其他未命中文件</td>
            </tr>
            <tr v-for="item in filteredRestRows" :key="item.row.fileId">
              <td><span class="cmb-pill pill-muted">{{ item.kind }}</span></td>
              <td class="mono">{{ item.row.caseVolume || '-' }}</td>
              <td class="mono">{{ item.row.applicationNo || '-' }}</td>
              <td>{{ item.row.caseName || '-' }}</td>
              <td>{{ item.row.fileDescription || item.row.fileName }}</td>
              <td class="mono">{{ item.row.uploadTime || '-' }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div v-else class="cmb-rules-panel">
        <div class="cmb-rules-block">
          <div class="cmb-card-head cmb-rules-head">
            <div>
              <h4>发文参数与邮件规则（修改后自动保存）</h4>
              <p class="cmb-sub">
                复用 EASY 发件箱、客户联系人、签名与复核人字典，可在执行前调整本次参数。
                <span v-if="matchedCustomerNames.length > 0" class="cmb-pill pill-blue" style="margin-left: 6px">
                  已加载「{{ matchedCustomerNames.join('、') }}」联系人 {{ customerContactItems.length }} 位
                </span>
                <span v-else-if="loadingCustomerContacts" class="cmb-pill pill-muted" style="margin-left: 6px">
                  正在读取客户联系人...
                </span>
              </p>
            </div>
            <div class="cmb-actions">
              <button type="button" class="cmb-btn cmb-btn-ghost cmb-btn-sm" :disabled="loadingMailDicts || loadingCustomerContacts" @click="loadMailDictionaries(true)">
                {{ loadingMailDicts || loadingCustomerContacts ? '刷新中...' : '刷新字典' }}
              </button>
              <button type="button" class="cmb-btn cmb-btn-ghost cmb-btn-sm" @click="syncFromGlobalRules">
                同步全局发文默认配置
              </button>
            </div>
          </div>

          <div class="cmb-mail-grid">
            <label class="cmb-field cmb-span-2">
              <span>发件人</span>
              <ThemeSelect v-model="mailConfig.fixedSender" :options="senderSelectOptions" />
            </label>
            <label class="cmb-field cmb-span-2">
              <span>邮件签名</span>
              <ThemeSelect v-model="mailConfig.signatureName" :options="signatureSelectOptions" />
            </label>
            <label class="cmb-field cmb-span-2">
              <span>复核提交人</span>
              <ThemeSelect v-model="selectedReviewerId" :options="reviewerSelectOptions" />
            </label>

            <div class="cmb-field cmb-span-3">
              <div class="cmb-field-label-row">
                <span>主送 (To)</span>
                <button type="button" class="cmb-link-toggle" @click="customToMode = !customToMode">
                  {{ customToMode ? '下拉' : '手填' }}
                </button>
              </div>
              <ThemeSelect v-if="!customToMode" v-model="mailConfig.fixedTo" :options="toSelectOptions" placeholder="选择客户联系人" @open="ensureCustomerContacts" />
              <input v-else v-model="mailConfig.fixedTo" type="text" class="cmb-input" placeholder="如 zhangmihao2@cmbchina.com<zhangmihao2@cmbchina.com>">
            </div>

            <div class="cmb-field cmb-span-3">
              <div class="cmb-field-label-row">
                <span>固定抄送 (CC)</span>
                <button type="button" class="cmb-link-toggle" @click="customCcMode = !customCcMode">
                  {{ customCcMode ? '下拉' : '手填' }}
                </button>
              </div>
              <ThemeSelect v-if="!customCcMode" v-model="mailConfig.fixedCcFirst" :options="ccSelectOptions" placeholder="选择固定抄送联系人" @open="ensureCustomerContacts" />
              <input v-else v-model="mailConfig.fixedCcFirst" type="text" class="cmb-input" placeholder="留空则仅抄送案件技术联系人">
            </div>

            <div class="cmb-field cmb-span-6">
              <span>密送 (BCC)</span>
              <div v-if="mailConfig.fixedBcc.length > 0" class="cmb-bcc-chips">
                <span v-for="(addr, idx) in mailConfig.fixedBcc" :key="`${addr}-${idx}`" class="cmb-bcc-chip">
                  <span class="cmb-bcc-chip-text">{{ addr }}</span>
                  <button type="button" class="cmb-bcc-chip-remove" title="移除" @click="removeBccAddress(idx)">×</button>
                </span>
              </div>
              <div class="cmb-bcc-controls">
                <ThemeSelect :model-value="bccPickerValue" :options="bccAddOptions" placeholder="从发件箱 / 客户联系人添加密送..." @open="ensureCustomerContacts" @update:model-value="onPickBcc" />
                <input v-model="customBccInput" type="text" class="cmb-input cmb-bcc-custom" placeholder="或输入自定义密送邮箱后回车" @keydown.enter.prevent="onAddCustomBcc">
                <button type="button" class="cmb-btn cmb-btn-ghost cmb-btn-sm" :disabled="!customBccInput.trim()" @click="onAddCustomBcc">添加</button>
              </div>
            </div>
          </div>

          <div class="cmb-fixed-tags">
            <label class="cmb-check-inline">
              <input v-model="mailConfig.autoAppendCaseContact" type="checkbox">
              <span>追加案件技术联系人</span>
            </label>
            <label class="cmb-check-inline">
              <input v-model="mailConfig.fallbackFirstInventor" type="checkbox">
              <span>无联系人时兜底第一发明人邮箱</span>
            </label>
            <label class="cmb-check-inline">
              <input v-model="mailConfig.onlyPdf" type="checkbox">
              <span>仅发 PDF（自动排除收据与非 PDF）</span>
            </label>
          </div>

          <div class="cmb-rules-grid">
            <label class="cmb-field">
              <span>称呼替换（原词）</span>
              <input v-model="mailConfig.salutationFrom" type="text" class="cmb-input">
            </label>
            <label class="cmb-field">
              <span>称呼替换（目标词）</span>
              <input v-model="mailConfig.salutationTo" type="text" class="cmb-input">
            </label>
            <label class="cmb-field" style="grid-column: span 2">
              <span>办登回复提示语替换（分支 6）</span>
              <input v-model="mailConfig.replyReplacement" type="text" class="cmb-input">
            </label>
          </div>
          <p class="cmb-sub" style="margin-top: 8px;">
            阶段 A 批量标 FN 关键词：{{ CMB_MARK_FN_KEYWORDS.join('、') }}
          </p>
        </div>

        <div class="cmb-rules-block">
          <h4>8 分支映射表（已通过原站 GetMailType 核对 GUID）</h4>
          <div class="cmb-table-wrap">
            <table class="cmb-table">
              <thead>
                <tr>
                  <th>分支</th>
                  <th>匹配官文关键词</th>
                  <th>EASY 发文类型</th>
                  <th>MailType GUID</th>
                  <th>说明</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="b in CMB_SEND_BRANCHES" :key="b.id">
                  <td>{{ b.index }}</td>
                  <td>{{ b.keywords.join(' + ') }}</td>
                  <td>{{ b.mailTypeName }}</td>
                  <td class="mono">{{ b.mailTypeId }}</td>
                  <td>{{ b.note }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>

    <div v-if="detailTask && detailReceipt" class="cmb-modal-backdrop" @click.self="closeReceiptDetail">
      <div class="cmb-modal">
        <div class="cmb-modal-head">
          <div>
            <h4>发文回执详情 · {{ detailTask.caseVolume || detailTask.branchLabel }}</h4>
            <p class="cmb-sub">{{ detailTask.branchLabel }} · {{ detailTask.mailTypeName }}</p>
          </div>
          <span
            class="cmb-pill"
            :class="detailReceipt.status === 'submitted' || detailReceipt.status === 'draft_saved' ? 'pill-green' : detailReceipt.status === 'pending_verification' ? 'pill-amber' : 'pill-rose'"
          >
            {{ sendReceiptLabel(detailReceipt) }}
          </span>
        </div>

        <div class="cmb-modal-meta">
          <div>
            <span class="cmb-stat-label">mail_id</span>
            <div class="cmb-meta-line">
              <span class="mono">{{ detailReceipt.mailId || '-' }}</span>
              <button
                v-if="detailReceipt.mailId"
                type="button"
                class="cmb-mini-btn"
                @click="copyMailId(detailReceipt.mailId)"
              >
                复制
              </button>
            </div>
          </div>
          <div>
            <span class="cmb-stat-label">更新时间</span>
            <div class="mono">{{ detailReceipt.finishedAt }}</div>
          </div>
        </div>

        <div v-if="detailReceipt.attachmentNames?.length" class="cmb-modal-section">
          <div class="cmb-stat-label">已挂载附件</div>
          <p class="cmb-sub">{{ detailReceipt.attachmentNames.join('、') }}</p>
        </div>

        <p v-if="detailReceipt.error" class="cmb-msg cmb-msg-err">{{ detailReceipt.error }}</p>

        <div class="cmb-modal-section">
          <div class="cmb-stat-label">执行步骤</div>
          <div v-if="!detailReceipt.steps.length" class="cmb-sub">暂无步骤明细，可点击「刷新服务端回执」核验。</div>
          <ul v-else class="cmb-step-list">
            <li v-for="(s, idx) in detailReceipt.steps" :key="`${idx}-${s.name}`" class="cmb-step-item">
              <span class="cmb-pill" :class="s.ok ? 'pill-green' : 'pill-rose'">{{ s.ok ? '成功' : '失败' }}</span>
              <strong>{{ s.name }}</strong>
              <span v-if="s.detail" class="cmb-sub">{{ s.detail }}</span>
            </li>
          </ul>
        </div>

        <div class="cmb-modal-foot">
          <button
            type="button"
            class="cmb-btn cmb-btn-primary cmb-btn-sm"
            :disabled="busyItemKey === detailTask.taskKey || runningSend || !detailReceipt.mailId"
            @click="verifySingleSend(detailTask)"
          >
            刷新服务端回执
          </button>
          <button
            v-if="detailReceipt.mailId"
            type="button"
            class="cmb-btn cmb-btn-ghost cmb-btn-sm"
            @click="openMailInEasy(detailTask, detailReceipt.mailId)"
          >
            在 EASY 中打开草稿
          </button>
          <button
            v-if="detailReceipt.status === 'pending_verification' && detailReceipt.mailId"
            type="button"
            class="cmb-btn cmb-btn-ghost cmb-btn-sm"
            :disabled="busyItemKey === detailTask.taskKey || runningSend"
            @click="resumeSingleSend(detailTask)"
          >
            断点续传
          </button>
          <button type="button" class="cmb-btn cmb-btn-ghost cmb-btn-sm" @click="closeReceiptDetail">关闭</button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.cmb-page {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.cmb-card {
  background: var(--surface-card, #fff);
  border: 1px solid var(--border-soft, rgba(226, 204, 214, 0.72));
  border-radius: 16px;
  padding: 16px 18px;
  box-shadow: 0 4px 16px rgba(92, 62, 82, 0.04);
}

.cmb-card-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 14px;
}

.cmb-card-head h3 {
  margin: 0 0 4px;
  font-size: 15px;
  color: var(--ink, #4a3140);
}

.cmb-sub {
  margin: 0;
  font-size: 12px;
  color: var(--muted, #7d6272);
}

.cmb-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.cmb-conn-badge {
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

.cmb-conn-badge.ready {
  background: #eefaf2;
  color: #1f7a44;
  border-color: rgba(44, 165, 93, 0.3);
}

.cmb-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: currentColor;
}

.cmb-form-row {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 12px;
}

.cmb-mail-grid {
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  gap: 12px 14px;
  align-items: start;
}

.cmb-span-2 {
  grid-column: span 2;
}

.cmb-span-3 {
  grid-column: span 3;
}

.cmb-span-6 {
  grid-column: 1 / -1;
}

.cmb-mail-grid .cmb-field {
  min-width: 0;
  width: 100%;
}

.cmb-mail-grid .cmb-input {
  width: 100%;
  min-width: 0;
  box-sizing: border-box;
}

.cmb-mail-grid :deep(.theme-select) {
  min-width: 0;
  width: 100%;
  max-width: 100%;
}

.cmb-field-label-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  color: var(--muted, #7d6272);
}

.cmb-link-toggle {
  padding: 0 4px;
  border: none;
  background: transparent;
  color: var(--accent, #e45b86);
  font-size: 11px;
  cursor: pointer;
  white-space: nowrap;
}

.cmb-link-toggle:hover {
  text-decoration: underline;
}

.cmb-bcc-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 6px;
}

.cmb-bcc-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  padding: 4px 10px;
  border-radius: 999px;
  background: #f9edf2;
  border: 1px solid rgba(226, 204, 214, 0.85);
  font-size: 12px;
  color: var(--ink, #4a3140);
}

.cmb-bcc-chip-text {
  word-break: break-all;
}

.cmb-bcc-chip-remove {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  padding: 0;
  border: none;
  border-radius: 50%;
  background: transparent;
  color: var(--muted, #7d6272);
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
}

.cmb-bcc-chip-remove:hover {
  background: rgba(228, 91, 134, 0.16);
  color: var(--accent, #e45b86);
}

.cmb-bcc-controls {
  display: grid;
  grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr) auto;
  gap: 8px;
  align-items: center;
}

@media (max-width: 960px) {
  .cmb-mail-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .cmb-span-2,
  .cmb-span-3 {
    grid-column: span 1;
  }

  .cmb-bcc-controls {
    grid-template-columns: minmax(0, 1fr);
  }
}

@media (max-width: 640px) {
  .cmb-mail-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}

.cmb-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 150px;
}

.cmb-field > span {
  font-size: 12px;
  color: var(--muted, #7d6272);
}

.cmb-input {
  height: 36px;
  padding: 0 10px;
  border-radius: 10px;
  border: 1px solid var(--border-soft, rgba(226, 204, 214, 0.9));
  background: #fff;
  font-size: 13px;
  color: var(--ink, #4a3140);
}

.cmb-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}

.cmb-btn {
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

.cmb-btn-sm {
  height: 32px;
  padding: 0 12px;
  font-size: 12px;
}

.cmb-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.cmb-btn-primary {
  background: var(--accent, #e45b86);
  color: #fff;
}

.cmb-btn-danger {
  background: #d93848;
  color: #fff;
}

.cmb-btn-ghost {
  background: #fff;
  color: var(--ink, #4a3140);
  border-color: var(--border-soft, rgba(226, 204, 214, 0.9));
}

.cmb-fixed-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 12px;
}

.cmb-fixed-tags span {
  font-size: 11px;
  padding: 3px 10px;
  border-radius: 999px;
  background: rgba(247, 232, 238, 0.65);
  color: var(--muted, #7d6272);
}

.cmb-msg {
  margin: 10px 0 0;
  font-size: 12px;
  padding: 8px 12px;
  border-radius: 10px;
}

.cmb-msg-info {
  background: #f4f8ff;
  color: #295294;
}

.cmb-msg-err {
  background: #fff2f4;
  color: #b7273c;
}

.cmb-stats-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 20px;
  padding-bottom: 12px;
  border-bottom: 1px solid rgba(235, 217, 224, 0.7);
  margin-bottom: 12px;
}

.cmb-stat {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.cmb-stat-label {
  font-size: 12px;
  color: var(--muted, #7d6272);
}

.cmb-stat-val {
  font-size: 18px;
  color: var(--ink, #4a3140);
}

.cmb-stat-val.accent {
  color: #0e6ad8;
}

.cmb-stat-val.warn {
  color: #c25b00;
}

.cmb-toolbar {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  margin-bottom: 12px;
}

.cmb-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.cmb-tab {
  padding: 6px 12px;
  border-radius: 999px;
  border: 1px solid rgba(226, 204, 214, 0.85);
  background: #fff;
  font-size: 12px;
  color: var(--muted, #7d6272);
  cursor: pointer;
  white-space: nowrap;
}

.cmb-tab.active {
  background: var(--accent, #e45b86);
  color: #fff;
  border-color: transparent;
}

.cmb-filter-box {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}

.cmb-check-inline {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: var(--ink, #4a3140);
  white-space: nowrap;
}

.cmb-branch-select {
  min-width: 220px;
}

.cmb-input-search {
  height: 32px;
  padding: 0 10px;
  border-radius: 8px;
  border: 1px solid rgba(226, 204, 214, 0.9);
  font-size: 12px;
  color: var(--ink, #4a3140);
  background: #fff;
  min-width: 210px;
}

.cmb-table-wrap {
  overflow-x: auto;
}

.cmb-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}

.cmb-table th,
.cmb-table td {
  padding: 8px 10px;
  border-bottom: 1px solid rgba(235, 217, 224, 0.65);
  text-align: left;
  vertical-align: middle;
}

.cmb-table th {
  color: var(--muted, #7d6272);
  font-weight: 600;
  white-space: nowrap;
}

.cmb-empty {
  text-align: center;
  color: var(--muted, #7d6272);
  padding: 20px 10px !important;
}

.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}

.cmb-tag {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border-radius: 50%;
  background: #f7e6ee;
  color: #a93b61;
  font-weight: 700;
}

.cmb-receipt-cell {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
}

.cmb-mini-btn {
  padding: 2px 6px;
  font-size: 11px;
  border-radius: 6px;
  border: 1px solid rgba(226, 204, 214, 0.9);
  background: #fff;
  color: var(--ink, #4a3140);
  cursor: pointer;
  white-space: nowrap;
}

.cmb-mini-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.cmb-pill {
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

.pill-muted {
  background: #f3eff2;
  color: #6f5d68;
}

.cmb-rules-panel {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.cmb-rules-block h4 {
  margin: 0 0 8px;
  font-size: 13px;
  color: var(--ink, #4a3140);
}

.cmb-rules-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 10px;
}

.cmb-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: rgba(45, 29, 39, 0.35);
}

.cmb-modal {
  width: min(640px, 100%);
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

.cmb-modal-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
}

.cmb-modal-head h4 {
  margin: 0 0 4px;
  font-size: 15px;
  color: var(--ink, #4a3140);
}

.cmb-modal-meta {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: 12px;
  padding: 10px 12px;
  border-radius: 10px;
  background: #fcf6f8;
}

.cmb-meta-line {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
}

.cmb-modal-section {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.cmb-step-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.cmb-step-item {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border-radius: 8px;
  border: 1px solid rgba(235, 217, 224, 0.75);
  font-size: 12px;
}

.cmb-modal-foot {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  justify-content: flex-end;
  padding-top: 6px;
}
</style>

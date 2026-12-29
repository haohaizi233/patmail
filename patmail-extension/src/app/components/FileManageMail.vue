<script setup lang="ts">
import { computed, inject, onMounted, onUnmounted, ref, watch } from 'vue'
import ThemeSelect from '../../shell/components/ThemeSelect.vue'
import { sameOptionValue } from '../../shell/components/theme-select'
import EmptyGuide from './EmptyGuide.vue'
import { assessQueryScope } from '../../api/file-search-params'
import { CURRENT_ENVIRONMENT } from '../../api/config'
import { coerceFileSearchQuery } from '../../api/message-guards'
import type { PatentFile } from '../../api/file-search-types'
import type { MailSender } from '../../customer/mailset'
import { customerMailStyleLabel, summarizeBoundQuery } from '../../customer/mail-flow'
import { mailTypePath, type MailTypePathNode } from '../../customer/mail-type-path'
import { downloadNameText, type FileDownloadSelection } from '../../mail/download-name'
import { type FileManageFile, type FileManageLetterPlan } from '../../customer/file-manage-plan'
import { fileManageRunStatus } from '../../customer/file-manage-runs'
import type { FileManageSubmitItem } from '../../customer/file-manage-submit'
import {
  fileMailIds,
  fileMailSenderAddress,
  loadFileManageLedger,
  planFileMail,
  prepareFileMail,
  readFileManageLedger,
  splitFileMailBatch,
  type FileManageLetterReceipt,
  type FileManageMark,
} from '../../application/mail/mail-letter-usecases'
import { fileDescriptionBase, fileDescriptionSuffix } from '../../mail/rules/file-description-leaf'
import { useMailSubmission } from '../composables/useMailSubmission'
import type { CustomerQueryProfile } from '../../customer/types'
import type { MailSignatureItem } from '../../mail/easy/signature-read'
import { defaultSignatureChoice, signatureChoices, signatureKey } from '../../mail/signature-catalog'
import { fetchMailboxSignature } from '../../mail/signature-load'
import type { MailRuleBundle } from '../../mail/types'
import { isQueryGuid } from '../../query/query-validator'
import type { TreeOption } from '../../query/option-tree'
import { flushRecovery, holdRecovery, peekRecovery, recallRecovery, scheduleRecovery, systemScope } from '../../recovery/wal-ledger'
import { sceneOwnerChanged, scopeFromConnection } from '../../shared/connection'
import { MessageType, type MessageBridge } from '../../shared/message'
import { useMailConcurrency } from '../../settings/use-mail-concurrency'
import MailConcurrencyControl from './MailConcurrencyControl.vue'
import { useWorkspace } from '../composables/useWorkspace'
import { openQueryBinding } from '../services/query-binding-navigation'
import { beginProgress, classifySubmitText, endProgress, logProgress, noteProgress, progressSummaryLine, tallyProgress } from '../dialog'

const props = defineProps<{
  customers: CustomerQueryProfile[]
  rules: MailRuleBundle | null
  senders: MailSender[]
  mailTypes?: MailTypePathNode[]
}>()

const bridge = inject<MessageBridge>('bridge')
const { connection, call } = useWorkspace()
const { concurrency } = useMailConcurrency()
const customerId = ref('')
const searching = ref(false)
const sending = ref(false)
const notice = ref('')
const letters = ref<FileManageLetterPlan[]>([])
const notes = ref<string[]>([])
const outcomes = ref<Record<string, string>>({})
const ledgerMarks = ref<FileManageMark[]>([])
const receipts = ref<Record<string, FileManageLetterReceipt>>({})
const verifyingKey = ref<string | null>(null)
const resumingKey = ref<string | null>(null)
const receiptModalKey = ref<string | null>(null)
const copiedMailId = ref(false)
const siteSignatures = ref<MailSignatureItem[]>([])
const reservedSignatureId = ref('')
const foundFiles = ref<FileManageFile[]>([])
const descriptionNodes = ref<TreeOption[]>()
const picked = ref<string[]>([])
const mappingSelections = ref<Record<string, string>>({})
const fuzzySuffixMatching = ref(true)

const bound = computed(() => props.customers.filter(item => item.enabled !== false && item.workflowId === 'file-manage' && (item.querySurface ?? 'file') === 'file'))
const options = computed(() => bound.value.map(item => ({
  value: item.id,
  label: item.workflowRemark?.trim() ? `${item.name}（${item.workflowRemark.trim()}）` : item.name
})))
const customer = computed(() => bound.value.find(item => sameOptionValue(item.id, customerId.value)) ?? null)
const pickedSender = computed(() => {
  const custom = customer.value?.fileMailConfig?.sender
  const saved = custom ? { mailsetId: custom.id, label: custom.label } : props.rules?.defaultSender
  if (!saved || !isQueryGuid(saved.mailsetId)) return null
  const live = props.senders.find(item => item.id.toLowerCase() === saved.mailsetId.toLowerCase())
  if (custom && !live) return null
  const address = fileMailSenderAddress(live ?? { label: saved.label })
  return address ? { id: saved.mailsetId, ...address, label: saved.label } : null
})
const reviewer = computed(() => {
  const custom = customer.value?.fileMailConfig?.reviewer
  const saved = custom ? { userId: custom.id, name: custom.name } : props.rules?.defaultReviewer
  if (!saved || !isQueryGuid(saved.userId) || !saved.name.trim()) return null
  return saved
})
const signatureChoice = computed(() => {
  const custom = customer.value?.fileMailConfig?.signature
  const choices = signatureChoices(siteSignatures.value, props.rules?.signatures ?? [], connection.value.operatorId)
  if (custom) return choices.find(item => sameOptionValue(item.key, signatureKey(custom.source ?? 'site', custom.id))) ?? null
  return defaultSignatureChoice(choices, props.rules?.defaultSignatureId ?? null, reservedSignatureId.value || null)
})
const readyLetters = computed(() => letters.value.filter(item => !item.blocked && item.mailTypeId && item.subject))
const descriptionConflictCount = computed(() => letters.value.filter(item => item.descriptionConflict).length)
const pickedLetters = computed(() => readyLetters.value.filter(item => picked.value.includes(item.key)))
const allReadyPicked = computed(() => readyLetters.value.length > 0 && readyLetters.value.every(item => picked.value.includes(item.key)))
const styleLabel = computed(() => customer.value ? customerMailStyleLabel(customer.value) : '')

function readFileDesk(): unknown | null {
  if (!letters.value.length && !foundFiles.value.length && !picked.value.length) return null
  const owner = connection.value.operatorId
  return {
    version: 1,
    operatorId: isQueryGuid(owner) ? owner.toLowerCase() : '',
    customerId: customerId.value,
    notice: notice.value,
    letters: letters.value,
    notes: notes.value,
    outcomes: { ...outcomes.value },
    foundFiles: foundFiles.value,
    picked: picked.value
  }
}

let sceneOwner = ''

function applyFileDesk(payload: unknown): void {
  if (!payload || typeof payload !== 'object' || letters.value.length || foundFiles.value.length) return
  const desk = payload as Record<string, unknown>
  if (desk.version !== 1) return
  const owner = typeof desk.operatorId === 'string' ? desk.operatorId.toLowerCase() : ''
  const live = connection.value.operatorId
  if (isQueryGuid(live) && owner && live.toLowerCase() !== owner) return
  if (owner) sceneOwner = owner
  if (typeof desk.customerId === 'string') customerId.value = desk.customerId
  if (typeof desk.notice === 'string') notice.value = desk.notice
  letters.value = Array.isArray(desk.letters) ? desk.letters as FileManageLetterPlan[] : []
  notes.value = Array.isArray(desk.notes) ? desk.notes.filter((item): item is string => typeof item === 'string') : []
  outcomes.value = desk.outcomes && typeof desk.outcomes === 'object' ? desk.outcomes as Record<string, string> : {}
  foundFiles.value = Array.isArray(desk.foundFiles) ? desk.foundFiles as FileManageFile[] : []
  picked.value = Array.isArray(desk.picked) ? desk.picked.filter((item): item is string => typeof item === 'string') : []
  if (foundFiles.value.length && props.rules) rebuild(foundFiles.value)
  if (!notice.value && (letters.value.length || foundFiles.value.length)) notice.value = '登录中断前的发文已经从本机恢复账本找回。'
}

watch([bound, customerId], () => {
  if (!customerId.value || props.customers.length === 0) return
  const next = bound.value.find(item => sameOptionValue(item.id, customerId.value))?.id ?? ''
  if (next !== customerId.value) customerId.value = next
})

let fileScope = systemScope(connection.value.easyOrigin, 'file')
let parkingFile = false

function pokeFile(): void {
  if (parkingFile) return
  scheduleRecovery('file-desk', fileScope, readFileDesk)
}

watch(() => connection.value.easyOrigin, (next, previous) => {
  if (next === previous) return
  mappingSelections.value = {}
  descriptionNodes.value = undefined
  if (!previous) {
    fileScope = systemScope(next, 'file')
    if (letters.value.length || foundFiles.value.length) return
    const arriving = fileScope
    void recallRecovery('file-desk', arriving).then(async saved => {
      if (!saved) saved = await recallRecovery('file-desk', 'file')
      if (fileScope !== arriving || letters.value.length || foundFiles.value.length) return
      applyFileDesk(saved)
      pokeFile()
    }).catch(() => { /* 这个系统还没有账本 */ })
    return
  }
  parkingFile = true
  const payload = readFileDesk()
  holdRecovery('file-desk', systemScope(previous, 'file'), payload)
  customerId.value = ''
  notice.value = ''
  letters.value = []
  notes.value = []
  outcomes.value = {}
  foundFiles.value = []
  picked.value = []
  fileScope = systemScope(next, 'file')
  const cached = peekRecovery('file-desk', fileScope)
  const arriving = fileScope
  if (cached) applyFileDesk(cached)
  parkingFile = false
  pokeFile()
  if (cached === undefined) {
    void recallRecovery('file-desk', arriving).then(saved => {
      if (fileScope !== arriving || letters.value.length || foundFiles.value.length) return
      applyFileDesk(saved)
      pokeFile()
    }).catch(() => { /* 这个系统还没有账本 */ })
  }
})

watch(() => connection.value.operatorId, (next, previous) => {
  if (next === previous) return
  if (!next) return
  const owner = sceneOwner || (isQueryGuid(previous) ? previous.toLowerCase() : '')
  if (!sceneOwnerChanged(owner, next)) {
    if (isQueryGuid(next) && !sceneOwner) sceneOwner = next.toLowerCase()
    return
  }
  mappingSelections.value = {}
  descriptionNodes.value = undefined
  parkingFile = true
  const payload = readFileDesk()
  const origin = connection.value.easyOrigin
  holdRecovery('file-desk', systemScope(origin, `${owner}|file`), payload)
  holdRecovery('file-desk', fileScope, null)
  customerId.value = ''
  notice.value = ''
  letters.value = []
  notes.value = []
  outcomes.value = {}
  foundFiles.value = []
  picked.value = []
  sceneOwner = next.toLowerCase()
  fileScope = systemScope(origin, `${sceneOwner}|file`)
  const cached = peekRecovery('file-desk', fileScope)
  const arriving = fileScope
  if (cached) applyFileDesk(cached)
  parkingFile = false
  pokeFile()
  if (cached === undefined) {
    void recallRecovery('file-desk', arriving).then(saved => {
      if (fileScope !== arriving || letters.value.length || foundFiles.value.length) return
      applyFileDesk(saved)
      pokeFile()
    }).catch(() => { /* 新账号还没有这份发文 */ })
  }
})

watch([letters, foundFiles, picked, outcomes, notice, customerId], () => {
  pokeFile()
}, { deep: true })

onMounted(() => {
  fileScope = systemScope(connection.value.easyOrigin, 'file')
  if (fileScope.endsWith('|local')) return
  void recallRecovery('file-desk', fileScope).then(async payload => {
    if (!payload) payload = await recallRecovery('file-desk', 'file')
    applyFileDesk(payload)
  }).catch(() => { /* 没有账本就重新查 */ })
})
onUnmounted(() => { void flushRecovery('file-desk', fileScope, readFileDesk) })

function asFile(file: PatentFile): FileManageFile {
  return {
    fileId: file.fileId,
    fileName: file.fileName,
    fileDescription: file.fileDescription?.trim() ?? '',
    ...(file.fileDescriptionCode ? { fileDescriptionCode: file.fileDescriptionCode } : {}),
    ...(file.fileType ? { fileType: file.fileType } : {}),
    ...(file.applicationType ? { applicationType: file.applicationType } : {}),
    customerName: file.customerName?.trim() ?? '',
    ...(file.caseVolume ? { caseVolume: file.caseVolume } : {}),
    ...(file.customerVolume ? { customerVolume: file.customerVolume } : {}),
    ...(file.caseName ? { caseName: file.caseName } : {}),
    ...(file.applicationNo ? { applicationNo: file.applicationNo } : {}),
    ...(file.officialPostDate ? { officialPostDate: file.officialPostDate } : {})
  }
}

async function renameForMail(files: FileManageFile[], selection: FileDownloadSelection | undefined): Promise<{ ok: true; files: FileManageFile[] } | { ok: false; message: string }> {
  if (!selection) return { ok: true, files }
  if (!bridge) return { ok: false, message: '没有连上页面，下载名称没有套上，没有继续发文。' }
  const response = await bridge.request({
    type: MessageType.ResolveDownloadNames,
    payload: { fileIds: files.map(file => file.fileId), selection }
  })
  if (response.type === MessageType.Error) return { ok: false, message: response.payload.message }
  if (response.type !== MessageType.ResolveDownloadNamesResult) return { ok: false, message: '下载名称没有返回，没有按原文件名发文。' }
  if (!response.payload.ok) return { ok: false, message: response.payload.error.message }
  const names = response.payload.data.names
  if (names.length !== files.length) return { ok: false, message: '生成的文件名数量和文件对不上，没有按原文件名发文。' }
  return { ok: true, files: files.map((file, index) => ({ ...file, fileName: names[index] ?? file.fileName })) }
}

function rebuild(files: FileManageFile[]): void {
  const profile = customer.value
  if (!profile) return
  foundFiles.value = files
  const planned = planFileMail({
    customerName: profile.name,
    mailStyle: profile.fileMailStyle === 'single_file' ? 'single_file' : 'merge_by_customer_description',
    files,
    mappings: props.rules?.mappings ?? [],
    descriptionNodes: descriptionNodes.value,
    mappingSelections: mappingSelections.value,
    suffixMatching: fuzzySuffixMatching.value ? 'fuzzy' : 'exact',
    subject: props.rules?.subject ?? null,
    hasSender: Boolean(pickedSender.value),
    hasReviewer: Boolean(reviewer.value),
    hasSignature: Boolean(signatureToken())
  })
  const selectionIdentity = (letter: FileManageLetterPlan) => JSON.stringify([
    letter.mailTypeId, letter.files.map(file => file.fileId).sort()
  ])
  const previousSelections = new Map(letters.value.map(item => [item.key, selectionIdentity(item)]))
  letters.value = planned.letters
  notes.value = planned.notes
  const ready = new Map(planned.letters.filter(item => !item.blocked && item.mailTypeId && item.subject).map(item => [item.key, selectionIdentity(item)]))
  picked.value = picked.value.filter(key => ready.has(key) && previousSelections.get(key) === ready.get(key))
}

async function search(): Promise<void> {
  const profile = customer.value
  if (!bridge || !profile || searching.value) return
  if (connection.value.sessionStatus !== 'authenticated') {
    notice.value = '还没连上 EASY。'
    return
  }
  const fields = profile.boundQuery ?? {}
  if (profile.fileMailStyle !== 'merge_by_customer_description' && profile.fileMailStyle !== 'single_file') {
    notice.value = '这位客户还没选发文方式。'
    letters.value = []
    return
  }
  if (!assessQueryScope(fields).sufficient) {
    notice.value = '这位客户还没绑定足够的查询条件。先到文件查询里查一次并绑到这位客户。'
    letters.value = []
    return
  }
  const query = coerceFileSearchQuery({ resolvedFields: fields, pageIndex: 1, pageSize: 100 })
  if (!query) {
    notice.value = '绑定的查询条件不能用来查询。'
    return
  }
  const searchCustomerId = profile.id
  const searchOrigin = connection.value.easyOrigin
  const searchOperator = connection.value.operatorId
  const searchRevision = profile.revision
  const stillCurrent = () => customer.value?.id === searchCustomerId && customer.value?.revision === searchRevision
    && connection.value.easyOrigin === searchOrigin && connection.value.operatorId === searchOperator
  searching.value = true
  notice.value = ''
  outcomes.value = {}
  letters.value = []
  notes.value = []
  foundFiles.value = []
  picked.value = []
  mappingSelections.value = {}
  try {
    descriptionNodes.value = undefined
    const tree = bridge.request({
      type: MessageType.LoadDictionary,
      payload: { kind: 'fileType', force: false, caseTypeId: CURRENT_ENVIRONMENT.caseTypeId }
    }).catch(() => null)
    const files: FileManageFile[] = []
    let total = 0
    for (let page = 1; page <= 3; page += 1) {
      const response = await bridge.request({
        type: MessageType.SearchFiles,
        payload: { query: { ...query, pageIndex: page, pageSize: 100, includeApplicationType: true } }
      })
      if (!stillCurrent()) return
      if (response.type !== MessageType.SearchFilesResult) {
        notice.value = response.type === MessageType.Error ? response.payload.message : '文件查询返回了意外结果。'
        return
      }
      if (!response.payload.ok) {
        notice.value = response.payload.error.message
        return
      }
      total = response.payload.data.total
      files.push(...response.payload.data.items.map(asFile))
      if (files.length >= total || response.payload.data.items.length === 0) break
    }
    if (!files.length) {
      notice.value = '按绑定条件没有查到文件。'
      return
    }
    const dictionary = await tree
    if (!stillCurrent()) return
    if (dictionary?.type === MessageType.DictionaryResult && dictionary.payload.ok && dictionary.payload.data.kind === 'fileType' && dictionary.payload.data.nodes.length) {
      descriptionNodes.value = dictionary.payload.data.nodes.map(node => ({
        value: node.id, label: node.name, parent: node.parentId, selectable: node.selectable
      }))
    }
    const named = await renameForMail(files, profile.fileDownloadName)
    if (!stillCurrent()) return
    if (!named.ok) {
      notice.value = named.message
      return
    }
    ledgerMarks.value = await loadFileManageLedger()
    rebuild(named.files)
    if (profile.fileDownloadName) notes.value = [`文件名已按「${downloadNameText(profile.fileDownloadName)}」生成。`, ...notes.value]
    if (total > files.length) notes.value = [`查询共 ${total} 个文件，这次先取前 ${files.length} 个。`, ...notes.value]
    notice.value = `查到 ${files.length} 个文件，收成 ${letters.value.length} 封。`
  } finally {
    searching.value = false
  }
}

function signatureToken(): string {
  const choice = signatureChoice.value
  if (!choice) return ''
  if (choice.source === 'site' && isQueryGuid(choice.id)) return choice.id
  return choice.content.trim().slice(0, 4000)
}

function itemOf(letter: FileManageLetterPlan): FileManageSubmitItem | null {
  return prepareFileMail(letter, {
    sender: pickedSender.value,
    reviewer: reviewer.value,
    signature: signatureToken(),
    singleFile: customer.value?.fileMailStyle === 'single_file',
    addresses: customer.value?.fileMailConfig ? { to: customer.value.fileMailConfig.to, cc: customer.value.fileMailConfig.cc } : undefined
  })
}

function letterLabel(letter: FileManageLetterPlan): string {
  const volume = letter.files.map(file => file.caseVolume?.trim()).find(Boolean)
  return volume || letter.description || letter.files[0]?.fileName || '这一封'
}

function toggleLetter(key: string): void {
  picked.value = picked.value.includes(key) ? picked.value.filter(item => item !== key) : [...picked.value, key]
}

function toggleReady(on: boolean): void {
  picked.value = on ? readyLetters.value.map(item => item.key) : []
}

async function rememberRun(
  item: FileManageSubmitItem, letter: FileManageLetterPlan | undefined, text: string,
  scope: ReturnType<typeof scopeFromConnection>, name: string | undefined,
): Promise<void> {
  if (!scope || !name) return
  const subject = (item.subject || (letter ? letterLabel(letter) : '')).slice(0, 500)
  const note = text.replace(/\s+/g, ' ').trim().slice(0, 200)
  try {
    await call({
      action: 'recordFileManageRun',
      expectedScope: scope,
      run: {
        customerName: name.slice(0, 120),
        subject,
        fileCount: Math.max(1, Math.min(100, fileMailIds(item).length)),
        status: fileManageRunStatus(text),
        note
      }
    })
  } catch {
    // 这一封已经处理完。记录写不上不影响发文结果。
  }
}

async function submit(): Promise<void> {
  if (!bridge || sending.value) return
  if (!props.rules || !customer.value || !foundFiles.value.length) {
    notice.value = '请重新按绑定条件查询，确认发文映射后再提交。'
    return
  }
  rebuild(foundFiles.value)
  const queued = pickedLetters.value.flatMap(letter => {
    const item = itemOf(letter)
    return item ? [item] : []
  })
  if (!queued.length) {
    notice.value = readyLetters.value.length ? '先勾选要发的。' : '没有可以创建的发文。先看下面每一封为什么停住。'
    return
  }
  const { batch, overflow } = splitFileMailBatch(queued)
  const scope = scopeFromConnection(connection.value)
  const customerName = customer.value?.name.trim()
  sending.value = true
  beginProgress('提交到 EASY', batch.length + (overflow.length ? 1 : 0))
  try {
    let finished = 0
    const { halted, unstarted } = await useMailSubmission(bridge).submitFiles(connection.value.operatorId, batch, concurrency.value, {
      start(item) {
        const letter = letters.value.find(entry => entry.files.some(file => file.fileId.toLowerCase() === item.fileId.toLowerCase()))
        logProgress(`正在处理 ${letter ? letterLabel(letter) : '这一封'}。`)
      },
      async receipt(item, text, results) {
        const letter = letters.value.find(entry => entry.files.some(file => file.fileId.toLowerCase() === item.fileId.toLowerCase()))
        const label = letter ? letterLabel(letter) : '这一封'
        const kind = classifySubmitText(text)
        tallyProgress(kind, fileMailIds(item).length)
        if (kind !== 'success') noteProgress(kind, label, text)
        finished += 1
        text.split('\n').forEach((line, lineIndex) => logProgress(lineIndex === 0 ? `${label}：${line}` : line, finished))
        const firstResult = results?.[0]
        if (firstResult?.steps?.length && firstResult.state !== 'submitted') {
          const failedStep = [...firstResult.steps].reverse().find(step => !step.ok)
          if (failedStep) {
            logProgress(`  ↳ 失败步骤【${failedStep.name}】${failedStep.detail ? `：${failedStep.detail}` : ''}`, finished)
          }
        }
        if (letter) {
          const state = firstResult?.state ?? (kind === 'success' ? 'submitted' : kind === 'abnormal' ? 'unknown' : 'failed')
          receipts.value = {
            ...receipts.value,
            [letter.key]: {
              state,
              mailId: firstResult?.mailId ?? '',
              message: firstResult?.message || text,
              steps: firstResult?.steps ?? [],
              updatedAt: new Date().toLocaleString('zh-CN', { hour12: false }),
            },
          }
        }
        const next = { ...outcomes.value }
        for (const fileId of fileMailIds(item)) next[fileId.toLowerCase()] = text
        outcomes.value = next
        ledgerMarks.value = readFileManageLedger()
        await rememberRun(item, letter, text, scope, customerName)
      }
    })
    if (halted) {
      for (const item of unstarted) {
        const letter = letters.value.find(entry => entry.files.some(file => file.fileId.toLowerCase() === item.fileId.toLowerCase()))
        const skipLabel = letter ? letterLabel(letter) : '这一封'
        const reason = '上一封结果无法确认，这一件没有开始。'
        tallyProgress('skipped', fileMailIds(item).length)
        noteProgress('skipped', skipLabel, reason)
        logProgress(`${skipLabel}：跳过。${reason}`)
      }
    }
    for (const item of overflow) {
      const letter = letters.value.find(entry => entry.files.some(file => file.fileId.toLowerCase() === item.fileId.toLowerCase()))
      const skipLabel = letter ? letterLabel(letter) : '这一封'
      const reason = '超过一次 20 封的上限，这次没有开始。'
      tallyProgress('skipped', fileMailIds(item).length)
      noteProgress('skipped', skipLabel, reason)
      logProgress(`${skipLabel}：跳过。${reason}`)
    }
    logProgress(progressSummaryLine())
  } catch (error) {
    logProgress(error instanceof Error ? error.message : '提交中断了。')
    logProgress(progressSummaryLine())
  } finally {
    endProgress()
    sending.value = false
  }
}

watch(() => connection.value.sessionStatus, (status) => {
  if (status === 'authenticated') void loadSignatures()
}, { immediate: true })

watch(customerId, (next, previous) => {
  if (next === previous) return
  mappingSelections.value = {}
  letters.value = []
  foundFiles.value = []
  picked.value = []
  outcomes.value = {}
  receipts.value = {}
  verifyingKey.value = null
  resumingKey.value = null
  receiptModalKey.value = null
  notes.value = []
  notice.value = ''
}, { flush: 'sync' })

watch([() => customer.value?.fileMailConfig, () => props.rules?.revision], () => {
  if (!sending.value && foundFiles.value.length) rebuild(foundFiles.value)
}, { deep: true })

watch([signatureChoice, pickedSender, reviewer], () => {
  if (foundFiles.value.length) rebuild(foundFiles.value)
})

async function loadSignatures(): Promise<void> {
  if (!bridge) return
  const loaded = await fetchMailboxSignature(bridge, false)
  siteSignatures.value = loaded.data?.items ?? []
  reservedSignatureId.value = loaded.data?.reserved?.id ?? ''
}

function markForLetter(letter: FileManageLetterPlan): FileManageMark | undefined {
  const ids = new Set(letter.files.map(file => file.fileId.toLowerCase()))
  const matches = ledgerMarks.value.filter(mark => ids.has(mark.fileId.toLowerCase()))
  return matches.find(m => m.state === 'unknown')
    ?? matches.find(m => m.state === 'created')
    ?? matches.find(m => m.state === 'submitted')
}

function receiptForLetter(letter: FileManageLetterPlan): FileManageLetterReceipt | undefined {
  return receipts.value[letter.key]
}

function canVerifyLetter(letter: FileManageLetterPlan): boolean {
  const receipt = receiptForLetter(letter)
  const mark = markForLetter(letter)
  return receipt?.state === 'unknown' || receipt?.state === 'created' || receipt?.state === 'failed' ||
    mark?.state === 'unknown' || mark?.state === 'created'
}

function canResumeLetter(letter: FileManageLetterPlan): boolean {
  return canVerifyLetter(letter) && Boolean(itemOf(letter))
}

function canViewReceipt(letter: FileManageLetterPlan): boolean {
  return Boolean(receiptForLetter(letter) || markForLetter(letter))
}

function openReceiptModal(letter: FileManageLetterPlan): void {
  copiedMailId.value = false
  receiptModalKey.value = letter.key
}

const activeReceiptLetter = computed(() =>
  receiptModalKey.value ? letters.value.find(item => item.key === receiptModalKey.value) ?? null : null
)

const activeReceipt = computed<FileManageLetterReceipt | null>(() => {
  const letter = activeReceiptLetter.value
  if (!letter) return null
  const existing = receiptForLetter(letter)
  if (existing) return existing
  const mark = markForLetter(letter)
  if (!mark) return null
  return {
    state: mark.state,
    mailId: mark.mailId,
    message: mark.state === 'unknown'
      ? '上次创建或提交结果尚未确认，已锁定防止重复操作，请点击「刷新服务端核验」。'
      : mark.state === 'created'
        ? '本地记录存在未提交草稿，再次提交会沿用此草稿。'
        : '本地记录已提交审核。',
    steps: [],
    updatedAt: '',
  }
})

function receiptStateLabel(state: FileManageLetterReceipt['state']): string {
  if (state === 'submitted') return '已提交审核'
  if (state === 'created') return '已有草稿'
  if (state === 'unknown') return '待核验'
  return '失败'
}

async function copyMailId(mailId: string): Promise<void> {
  if (!mailId) return
  try {
    await navigator.clipboard.writeText(mailId)
    copiedMailId.value = true
    setTimeout(() => { copiedMailId.value = false }, 1500)
  } catch {
    // ignore clipboard errors
  }
}

async function verifyLetter(letter: FileManageLetterPlan): Promise<void> {
  if (!bridge || verifyingKey.value) return
  const expectedCustomerId = customerId.value
  const fileIds = letter.files.map(file => file.fileId)
  const existingMailId = receiptForLetter(letter)?.mailId || markForLetter(letter)?.mailId || ''
  verifyingKey.value = letter.key
  try {
    const res = await useMailSubmission(bridge).verifyFile({
      fileIds,
      ...(existingMailId ? { mailId: existingMailId } : {}),
      subject: letter.subject || undefined,
    })
    if (customerId.value !== expectedCustomerId) return
    const mappedState: FileManageLetterReceipt['state'] =
      res.resolution === 'submitted'
        ? 'submitted'
        : res.resolution === 'created'
          ? 'created'
          : res.resolution === 'absent'
            ? 'failed'
            : 'unknown'
    receipts.value = {
      ...receipts.value,
      [letter.key]: {
        state: mappedState,
        mailId: res.mailId,
        message: res.message,
        steps: res.steps,
        updatedAt: new Date().toLocaleString('zh-CN', { hour12: false }),
      },
    }
    const nextOutcomes = { ...outcomes.value }
    if (res.resolution === 'absent') {
      for (const id of fileIds) delete nextOutcomes[id.toLowerCase()]
    } else {
      for (const id of fileIds) nextOutcomes[id.toLowerCase()] = res.message
    }
    outcomes.value = nextOutcomes
    ledgerMarks.value = await loadFileManageLedger()
    notice.value = `${letterLabel(letter)}：${res.message}`
  } catch (error) {
    notice.value = error instanceof Error ? error.message : '核验原站状态失败。'
  } finally {
    if (verifyingKey.value === letter.key) verifyingKey.value = null
  }
}

async function resumeLetter(letter: FileManageLetterPlan): Promise<void> {
  if (!bridge || sending.value || verifyingKey.value || resumingKey.value) return
  const expectedCustomerId = customerId.value
  const item = itemOf(letter)
  if (!item) {
    notice.value = '当前发件人、审核人、签名或标题配置不完整，无法断点续传。'
    return
  }
  const scope = scopeFromConnection(connection.value)
  const customerName = customer.value?.name.trim()
  resumingKey.value = letter.key
  try {
    const { text, results } = await useMailSubmission(bridge).resumeFile(connection.value.operatorId, item)
    if (customerId.value !== expectedCustomerId) return
    const firstResult = results[0]
    const state: FileManageLetterReceipt['state'] =
      firstResult?.state ?? (classifySubmitText(text) === 'success' ? 'submitted' : 'failed')
    receipts.value = {
      ...receipts.value,
      [letter.key]: {
        state,
        mailId: firstResult?.mailId ?? '',
        message: firstResult?.message || text,
        steps: firstResult?.steps ?? [],
        updatedAt: new Date().toLocaleString('zh-CN', { hour12: false }),
      },
    }
    const nextOutcomes = { ...outcomes.value }
    for (const fileId of fileMailIds(item)) nextOutcomes[fileId.toLowerCase()] = text
    outcomes.value = nextOutcomes
    if (state === 'submitted') {
      picked.value = picked.value.filter(key => key !== letter.key)
    }
    ledgerMarks.value = await loadFileManageLedger()
    notice.value = `${letterLabel(letter)}：${text}`
    await rememberRun(item, letter, text, scope, customerName)
  } catch (error) {
    notice.value = error instanceof Error ? error.message : '断点续传失败。'
  } finally {
    if (resumingKey.value === letter.key) resumingKey.value = null
  }
}

function statusOf(letter: FileManageLetterPlan): string {
  const hit = letter.files.map(file => outcomes.value[file.fileId.toLowerCase()]).find(Boolean)
  if (hit) return hit
  if (letter.blocked) return letter.blocked
  const mark = markForLetter(letter)
  if (mark?.state === 'unknown') return '待核验（上次结果未确认，请先核验回执）'
  if (mark?.state === 'created') return '已有草稿（可续传提交）'
  if (mark?.state === 'submitted') return '已提交审核'
  return '可以创建'
}

function fileNames(letter: FileManageLetterPlan): string {
  return letter.files.map(file => file.fileName).join('、')
}

function mappingOptions(letter: FileManageLetterPlan): Array<{ value: string; label: string }> {
  const choices = letter.mappingChoices ?? []
  return choices.map(choice => {
    const sameSourcePath = choices.some(other => other.descriptionPath === choice.descriptionPath && other.descriptionId !== choice.descriptionId)
    const leaf = sameSourcePath ? `${choice.descriptionPath} · ${choice.descriptionId}` : choice.descriptionPath
    const type = mailTypePath(props.mailTypes ?? [], choice.mailTypeId).split('/').join(' / ') || choice.mailTypeName
    return { value: choice.key, label: `${leaf} → ${type}` }
  })
}

function setSuffixMatching(enabled: boolean): void {
  fuzzySuffixMatching.value = enabled
  mappingSelections.value = {}
  picked.value = []
  if (foundFiles.value.length) rebuild(foundFiles.value)
}

function descriptionText(letter: FileManageLetterPlan): string {
  return letter.differingSuffixes?.includes(fileDescriptionSuffix(letter.description))
    ? fileDescriptionBase(letter.description) : letter.description
}

function chooseMapping(letter: FileManageLetterPlan, key: string): void {
  const fileId = letter.files[0]?.fileId.toLowerCase()
  if (searching.value || sending.value || !fileId || (key && !letter.mappingChoices?.some(choice => choice.key === key))) return
  if (key) mappingSelections.value[fileId] = key
  else delete mappingSelections.value[fileId]
  picked.value = picked.value.filter(item => item !== letter.key)
  rebuild(foundFiles.value)
}
</script>

<template>
  <div>
    <div v-if="options.length === 0">
      <EmptyGuide text="还没有绑到文件管理的客户。到客户管理里把查询入口设成文件查询，并选择文件管理。" action="去客户" hash="/customers" />
    </div>
    <template v-else>
      <div class="form-grid">
        <label>客户
          <ThemeSelect v-model="customerId" placeholder="选择客户" :options="options" :disabled="searching || sending" />
        </label>
      </div>
      <template v-if="customer">
        <p class="hint">查询条件：{{ summarizeBoundQuery(customer.boundQuery) }}</p>
        <p v-if="customer.fileDownloadName" class="hint">发文文件名：{{ downloadNameText(customer.fileDownloadName) }}。查询仍用原来的条件，文件名在发文前按这个下载名称生成。</p>
        <p class="hint">发文方式：{{ styleLabel }}。收件人是案件联系人。抄送按客户配置（未配置则为发件人和商务），发件人是{{ pickedSender ? `（${pickedSender.label}）` : '' }}。审核人是{{ reviewer ? reviewer.name : '还没设' }}。签名是{{ signatureChoice ? signatureChoice.name : '还没设' }}。</p>
        <p v-if="!pickedSender" class="hint">发件人未设置或客户选择已失效，请在客户配置或发文映射中检查。</p>
        <p v-if="!reviewer" class="hint">审核人未设置，请在客户配置或发文映射中检查。</p>
        <p v-if="!rules?.subject.template.trim()" class="hint">还没有标题模板。到发文映射里写一条。</p>
        <p v-if="!signatureChoice" class="hint">签名未设置或客户选择已失效，请在客户配置或发文映射中检查。</p>
        <div class="file-manage-actions">
          <button type="button" class="solid" :disabled="searching || sending" @click="search">{{ searching ? '正在查询…' : '按绑定条件查询' }}</button>
          <button type="button" class="ghost" :disabled="searching || sending" @click="openQueryBinding(customer.id, 'file')">绑定查询条件</button>
          <label class="suffix-matching-switch">
            <input type="checkbox" role="switch" aria-label="文件描述后缀模糊匹配" :checked="fuzzySuffixMatching" :disabled="searching || sending" @change="setSuffixMatching(($event.target as HTMLInputElement).checked)" />
            {{ fuzzySuffixMatching ? '后缀模糊匹配' : '精确匹配' }}
          </label>
        </div>
      </template>
      <p v-if="notice" class="hint">{{ notice }}</p>
      <p v-for="note in notes" :key="note" class="hint">{{ note }}</p>
      <p v-if="descriptionConflictCount" role="alert" class="description-match-alert">
        {{ descriptionConflictCount }} 封的文件描述映射存在歧义。确认具体映射后才可勾选。
      </p>
      <p v-if="letters.length" class="hint">勾选要发的。停住的不能勾。</p>
      <table v-if="letters.length" class="grid file-manage-grid">
        <colgroup>
          <col class="pick" />
          <col class="files" />
          <col class="desc" />
          <col class="application-type" />
          <col class="type" />
          <col class="to" />
          <col class="cc" />
          <col class="title" />
          <col class="state" />
        </colgroup>
        <thead>
          <tr>
            <th class="pick"><input type="checkbox" aria-label="勾选可以创建的" :checked="allReadyPicked" :disabled="sending || readyLetters.length === 0" @change="toggleReady(($event.target as HTMLInputElement).checked)" /></th>
            <th>文件</th><th>文件描述</th><th>申请类型</th><th>发文类型</th><th>收件人</th><th>抄送</th><th>标题</th><th>状态</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="letter in letters" :key="letter.key" :class="{ 'is-selected': picked.includes(letter.key) }">
            <td class="pick"><input type="checkbox" :aria-label="letterLabel(letter)" :checked="picked.includes(letter.key)" :disabled="sending || Boolean(letter.blocked) || !letter.mailTypeId || !letter.subject" @change="toggleLetter(letter.key)" /></td>
            <td class="files"><span class="clip wrap" v-hint.clip="fileNames(letter)">{{ fileNames(letter) }}</span></td>
            <td class="desc">
              <span class="clip wrap" v-hint.clip="letter.description || '没有描述'">{{ descriptionText(letter) || '没有描述' }}</span>
              <mark v-for="suffix in letter.differingSuffixes" :key="suffix" class="description-suffix" title="按文件描述主体匹配">{{ suffix }}</mark>
              <small v-if="letter.descriptionFallback && !letter.differingSuffixes?.length" class="hint description-match-note">编号兼容匹配：{{ letter.descriptionFallback }}</small>
            </td>
            <td class="application-type"><span class="clip wrap" v-hint.clip="letter.applicationType || '—'">{{ letter.applicationType || '—' }}</span></td>
            <td class="type">
              <span v-if="letter.mailTypeName || !letter.mappingChoices?.length" class="clip wrap" v-hint.clip="letter.mailTypeName || '没对上'">{{ letter.mailTypeName || '没对上' }}</span>
              <div v-if="letter.mappingChoices?.length" class="mapping-choice">
                <ThemeSelect
                  :model-value="letter.selectedMappingKey || ''"
                  :options="mappingOptions(letter)"
                  :aria-label="`选择具体映射：${fileNames(letter)}`"
                  placeholder="选择具体映射"
                  :disabled="searching || sending"
                  @update:model-value="chooseMapping(letter, $event)"
                />
                <button v-if="letter.selectedMappingKey" type="button" class="text-button" :disabled="searching || sending" @click="chooseMapping(letter, '')">撤销选择</button>
              </div>
            </td>
            <td class="to"><span class="clip wrap" v-hint.clip="customer?.fileMailConfig?.to || '案件联系人'">案件联系人{{ customer?.fileMailConfig?.to ? '＋客户追加' : '' }}</span></td>
            <td class="cc"><span class="clip wrap" v-hint.clip="customer?.fileMailConfig?.cc ? '按客户抄送配置' : '发件人，商务'">{{ customer?.fileMailConfig?.cc ? '按客户配置' : '发件人，商务' }}</span></td>
            <td class="title"><span class="clip one" v-hint.clip="letter.subject || '还没有标题'">{{ letter.subject || '还没有标题' }}</span></td>
            <td class="state">
              <span v-if="letter.descriptionConflict" class="description-match-conflict">{{ letter.descriptionConflict }}</span>
              <small v-if="letter.descriptionConflict && !letter.mappingChoices?.length" class="hint">候选叶子尚未配置发文映射。</small>
              <span v-if="statusOf(letter) !== letter.descriptionConflict" class="clip wrap" v-hint.clip="statusOf(letter)">{{ statusOf(letter) }}</span>
              <div v-if="canVerifyLetter(letter) || canViewReceipt(letter)" class="receipt-actions">
                <button v-if="canViewReceipt(letter)" type="button" class="text-button" :disabled="sending || Boolean(resumingKey)" @click="openReceiptModal(letter)">查看回执</button>
                <button v-if="canVerifyLetter(letter)" type="button" class="text-button" :disabled="sending || Boolean(resumingKey) || verifyingKey === letter.key" @click="verifyLetter(letter)">{{ verifyingKey === letter.key ? '核验中…' : '核验回执' }}</button>
                <button v-if="canResumeLetter(letter)" type="button" class="text-button" :disabled="sending || Boolean(verifyingKey) || Boolean(resumingKey)" @click="resumeLetter(letter)">{{ resumingKey === letter.key ? '续传中…' : '断点续传' }}</button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
      <div v-if="letters.length" class="file-manage-submit-bar">
        <button type="button" class="solid" :disabled="sending || Boolean(resumingKey) || pickedLetters.length === 0" @click="submit">{{ sending ? '正在创建并提交…' : (pickedLetters.length ? `创建并提交（${pickedLetters.length} 封）` : '创建并提交') }}</button>
        <MailConcurrencyControl :disabled="sending || Boolean(resumingKey)" />
      </div>
      <div v-if="activeReceiptLetter && activeReceipt" class="fm-modal-backdrop" @click.self="receiptModalKey = null">
        <div class="fm-modal" role="dialog" aria-modal="true" :aria-label="`发文回执详情 · ${letterLabel(activeReceiptLetter)}`">
          <div class="fm-modal-header">
            <div>
              <h4>发文回执详情 · {{ letterLabel(activeReceiptLetter) }}</h4>
              <p class="fm-modal-sub">{{ activeReceiptLetter.subject || fileNames(activeReceiptLetter) }}</p>
            </div>
            <span class="fm-pill" :class="`tone-${activeReceipt.state}`">{{ receiptStateLabel(activeReceipt.state) }}</span>
          </div>
          <div class="fm-meta-card">
            <div class="fm-meta-row">
              <div>
                <div class="fm-meta-label">发文 ID (mail_id)</div>
                <div class="fm-meta-value">
                  <code>{{ activeReceipt.mailId || '—' }}</code>
                  <button v-if="activeReceipt.mailId" type="button" class="fm-mini-btn" @click="copyMailId(activeReceipt.mailId)">{{ copiedMailId ? '已复制' : '复制' }}</button>
                </div>
              </div>
              <div>
                <div class="fm-meta-label">更新时间</div>
                <div class="fm-meta-value">{{ activeReceipt.updatedAt || '本地账本记录' }}</div>
              </div>
            </div>
          </div>
          <div class="fm-message-box" :class="`tone-${activeReceipt.state}`">{{ activeReceipt.message }}</div>
          <div class="fm-steps-title">执行与核验步骤</div>
          <ul v-if="activeReceipt.steps.length" class="fm-steps-list">
            <li v-for="(step, idx) in activeReceipt.steps" :key="`${step.name}-${idx}`" class="fm-step-item">
              <span class="fm-step-badge" :class="step.ok ? 'is-ok' : 'is-fail'">{{ step.ok ? '成功' : '失败' }}</span>
              <strong class="fm-step-name">{{ step.name }}</strong>
              <span v-if="step.detail" class="fm-step-detail">{{ step.detail }}</span>
            </li>
          </ul>
          <p v-else class="hint">暂无步骤日志，点击「刷新服务端核验」可重新读取原站状态并生成核验日志。</p>
          <div class="fm-modal-footer">
            <button v-if="canResumeLetter(activeReceiptLetter)" type="button" class="solid" :disabled="sending || Boolean(verifyingKey) || Boolean(resumingKey)" @click="resumeLetter(activeReceiptLetter)">{{ resumingKey === activeReceiptLetter.key ? '正在续传…' : '断点续传' }}</button>
            <button type="button" class="ghost" :disabled="sending || Boolean(resumingKey) || verifyingKey === activeReceiptLetter.key" @click="verifyLetter(activeReceiptLetter)">{{ verifyingKey === activeReceiptLetter.key ? '正在核验…' : '刷新服务端核验' }}</button>
            <button type="button" class="ghost" @click="receiptModalKey = null">关闭</button>
          </div>
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.description-match-note {
  display: block;
  overflow-wrap: anywhere;
}
.mapping-choice {
  display: grid;
  gap: 0.25rem;
  min-width: 0;
}
.file-manage-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  margin-block: 12px 10px;
}
.file-manage-submit-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px 14px;
  margin-top: 12px;
}
.suffix-matching-switch {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin: 0;
}
.description-suffix {
  display: inline-block;
  margin-inline-start: 4px;
  padding: 0 3px;
  border-radius: 3px;
  background: #fff0b8;
  color: #714307;
}
.mapping-choice .text-button {
  justify-self: start;
}
.description-match-alert,
.description-match-conflict {
  color: #99224c;
  font-weight: 600;
}
.description-match-alert {
  padding: 0.65rem 0.8rem;
  border: 1px solid #efb3c8;
  border-radius: 0.5rem;
  background: #fff1f6;
}
.description-match-conflict {
  display: block;
  white-space: normal;
}
.receipt-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 4px;
}
.fm-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 1200;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: rgba(34, 18, 28, 0.38);
}
.fm-modal {
  width: min(640px, 96vw);
  max-height: 86vh;
  overflow: auto;
  padding: 20px 22px;
  border-radius: 16px;
  background: #fff;
  box-shadow: 0 20px 60px rgba(45, 19, 36, 0.22);
}
.fm-modal-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 14px;
}
.fm-modal-header h4 {
  margin: 0;
  font-size: 16px;
  color: #2b1824;
}
.fm-modal-sub {
  margin: 4px 0 0;
  font-size: 12px;
  color: #6b5362;
  overflow-wrap: anywhere;
}
.fm-pill {
  flex-shrink: 0;
  padding: 3px 10px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
}
.fm-pill.tone-submitted { background: #e8f8f0; color: #167a4c; }
.fm-pill.tone-created { background: #f2edff; color: #5b3da6; }
.fm-pill.tone-unknown, .fm-pill.tone-failed { background: #fff0f4; color: #b52450; }
.fm-meta-card {
  padding: 12px 14px;
  border: 1px solid #f0dbe5;
  border-radius: 12px;
  background: #fff9fc;
  margin-bottom: 12px;
}
.fm-meta-row {
  display: grid;
  grid-template-columns: 1.5fr 1fr;
  gap: 12px;
}
.fm-meta-label {
  font-size: 12px;
  color: #7c6071;
  margin-bottom: 4px;
}
.fm-meta-value {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: #2b1824;
  overflow-wrap: anywhere;
}
.fm-mini-btn {
  padding: 2px 8px;
  border: 1px solid #e6c6d6;
  border-radius: 6px;
  background: #fff;
  font-size: 12px;
  cursor: pointer;
}
.fm-message-box {
  padding: 10px 12px;
  border-radius: 10px;
  font-size: 13px;
  margin-bottom: 14px;
  border: 1px solid #f2cad8;
  background: #fff4f8;
  color: #8f2247;
}
.fm-message-box.tone-submitted {
  border-color: #bfe6d2;
  background: #f2fbf6;
  color: #166a42;
}
.fm-message-box.tone-created {
  border-color: #d7c9fb;
  background: #f7f4ff;
  color: #4f3591;
}
.fm-steps-title {
  font-size: 13px;
  font-weight: 600;
  color: #4e3545;
  margin-bottom: 8px;
}
.fm-steps-list {
  list-style: none;
  margin: 0 0 16px;
  padding: 0;
  display: grid;
  gap: 8px;
}
.fm-step-item {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  border: 1px solid #f1e3ea;
  border-radius: 10px;
  background: #fff;
  font-size: 13px;
}
.fm-step-badge {
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
}
.fm-step-badge.is-ok { background: #e8f8f0; color: #167a4c; }
.fm-step-badge.is-fail { background: #fff0f4; color: #b52450; }
.fm-step-name { color: #2b1824; }
.fm-step-detail { color: #6c5563; overflow-wrap: anywhere; }
.fm-modal-footer {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
}
</style>

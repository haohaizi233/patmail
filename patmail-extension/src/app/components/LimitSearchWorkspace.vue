<script setup lang="ts">
import { computed, inject, onActivated, onMounted, onUnmounted, ref, watch } from 'vue'
import LimitPage from '../../shell/pages/LimitPage.vue'
import LimitQuerySection from '../../floating/LimitQuerySection.vue'
import BindQueryBar from './BindQueryBar.vue'
import type { LimitMonitorResult, LimitMonitorRow } from '../../api/limit-monitor-types'
import { isLimitMonitorType, type LimitMonitorQuery } from '../../api/limit-monitor-params'
import { PCT_RESUME_KEY, PENDING_CUSTOMER_KEY, querySnapshot } from '../../customer/mail-flow'
import { clonePctTask, readWorkflowTask, writeWorkflowTask } from '../../customer/pct-sheet'
import { deadlineMailIds, deadlineMailLabel, needsDeadlineAddressChoice, planDeadlineMail } from '../../application/mail/mail-letter-usecases'
import { useMailSubmission } from '../composables/useMailSubmission'
import { inventorCustomerNames, recipientModeForTask } from '../../workflow/catalog'
import { joinCaseVolumes, splitCaseVolumes } from '../../customer/volume-list'
import { isQueryGuid } from '../../query/query-validator'
import { flushRecovery, holdRecovery, peekRecovery, recallRecovery, scheduleRecovery, systemScope } from '../../recovery/wal-ledger'
import { sceneOwnerChanged, scopeFromConnection } from '../../shared/connection'
import { readLimitTimeout } from '../../api/query-timeout'
import { MessageType, type MessageBridge } from '../../shared/message'
import { useWorkflowCatalog } from '../composables/useWorkflowCatalog'
import { useWorkspace } from '../composables/useWorkspace'
import { beginProgress, classifySubmitText, clipCompany, endProgress, logProgress, noteProgress, openSummary, progressSummaryLine, tallyProgress, warnBusinessRecipients } from '../dialog'
import { useMailConcurrency } from '../../settings/use-mail-concurrency'
import MailConcurrencyControl from './MailConcurrencyControl.vue'
import { useWriteSwitch } from '../../settings/use-write-switch'

const { open: writesOpen, ready: writesReady } = useWriteSwitch()
const { concurrency } = useMailConcurrency()
const bridge = inject<MessageBridge>('bridge')
const { connection, customers, call, rules } = useWorkspace()
const { catalog } = useWorkflowCatalog()
const pctDefinition = computed(() => catalog.value.workflows.find(item => item.id === 'pct-reminder') ?? null)
const connected = computed(() => connection.value.sessionStatus === 'authenticated')
const loading = ref(false)
const message = ref('')
const rows = ref<LimitMonitorRow[]>([])
const gates = ref<Record<string, 'open' | 'pending' | 'done'>>({})
const checkingGates = ref(false)
let gateToken = 0
const total = ref(0)
const pageIndex = ref(1)
const pageSize = ref(10)
const selected = ref<string[]>([])
const confirmedIds = ref<string[]>([])
const templateId = ref('')
const activeTemplateName = ref('')
const seed = ref<Record<string, string> | null>(null)
const seedToken = ref(0)
const draftFields = ref<Record<string, string>>({})
const submittedFields = ref<Record<string, string>>({})
const sheetMerged = ref(false)
const lastQuery = ref<Omit<LimitMonitorQuery, 'pageIndex' | 'pageSize'> | null>(null)

const pctCustomer = computed(() => {
  const pending = sessionStorage.getItem(PENDING_CUSTOMER_KEY) || ''
  const marked = customers.value.filter(item => item.workflowId === 'pct-reminder' && item.querySurface === 'limit')
  return marked.find(item => item.id === pending) ?? marked[0] ?? null
})
const boundFields = computed(() => {
  const draft = querySnapshot(draftFields.value)
  if (Object.keys(draft).length) return draft
  return submittedFields.value
})
const shownPageSize = computed(() => sheetMerged.value ? Math.max(rows.value.length, 1) : pageSize.value)

/** 任务表格里有仲行或空着的收件人时，和期限监控一样给出「信任AI / 直接全选」两个按钮。 */
const hasIprGap = computed(() => {
  const task = readWorkflowTask()
  const sheetRows = task?.rows ?? []
  if (!sheetRows.length) return false
  const open = rows.value.filter(row => {
    const gate = gates.value[row.procId]
    return gate === 'open' || gate === 'done'
  }).map(row => row.procId)
  return needsDeadlineAddressChoice(rows.value, sheetRows, selected.value, open, recipientModeForTask(task, catalog.value.workflows))
})

function textFor(code: string, fallback: string, timeoutMs = 60_000): string {
  if (code === 'REQUEST_TIMEOUT') return `原网站查询太慢，没有在 ${timeoutMs / 60_000} 分钟内返回。可以把超时时间调长后再查。`
  if (code === 'SESSION_EXPIRED') return 'EASY 登录已失效，请在原网站重新登录后检测。'
  if (code === 'HTTP_ERROR') return 'EASY 暂时没有返回列表，可以再查一次。'
  if (code === 'INVALID_QUERY') return fallback || '请输入查询条件。'
  return fallback || '期限查询失败，请稍后重试。'
}

function remember(input: { caseVolume?: string; applicationNo?: string; customerName?: string; ctrlProcId?: string; fields?: Record<string, string> }): void {
  const snap = querySnapshot({
    ...(input.fields ?? {}),
    ...(input.caseVolume ? { case_volume: input.caseVolume } : {}),
    ...(input.applicationNo ? { app_no: input.applicationNo } : {}),
    ...(input.customerName ? { customer_name: input.customerName } : {}),
    ...(input.ctrlProcId ? { ctrl_proc: input.ctrlProcId } : {})
  })
  if (Object.keys(snap).length) submittedFields.value = snap
}


async function requestPage(query: LimitMonitorQuery): Promise<LimitMonitorResult> {
  if (!bridge || !connected.value) throw '尚未连接 EASY。'
  const timeoutMs = await readLimitTimeout()
  const response = await bridge.request({ type: MessageType.SearchLimitMonitor, payload: { query, timeoutMs } })
  if (response.type === MessageType.Error) throw response.payload.message
  if (response.type !== MessageType.SearchLimitMonitorResult) throw '期限查询返回了意外结果。'
  if (!response.payload.ok) throw textFor(response.payload.error.code, response.payload.error.message, timeoutMs)
  return response.payload.data
}

async function markSendGates(items: LimitMonitorRow[]): Promise<void> {
  const token = ++gateToken
  if (!bridge || !items.length) {
    gates.value = {}
    checkingGates.value = false
    return
  }
  const current = bridge
  checkingGates.value = true
  const jobs = new Map<string, { caseId: string; procId: string }>()
  for (const row of items) {
    if (isQueryGuid(row.caseId) && isQueryGuid(row.procId)) jobs.set(`${row.caseId}|${row.procId}`, { caseId: row.caseId, procId: row.procId })
  }
  const resolved = new Map<string, 'open' | 'pending' | 'done'>()
  const queue = [...jobs.values()]
  let failed = 0
  async function worker(): Promise<void> {
    while (queue.length && token === gateToken) {
      const job = queue.shift()
      if (!job) return
      const response = await current.request({ type: MessageType.ReadCaseBusFlow, payload: { caseId: job.caseId, procId: job.procId } })
      if (token !== gateToken) return
      if (response.type === MessageType.CaseBusFlowResult && response.payload.ok) {
        resolved.set(`${job.caseId}|${job.procId}`, response.payload.data.gate)
      } else {
        failed += 1
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, Math.max(queue.length, 1)) }, () => worker()))
  if (token !== gateToken) return
  const next: Record<string, 'open' | 'pending' | 'done'> = {}
  let unchecked = 0
  for (const row of items) {
    if (!isQueryGuid(row.caseId) || !isQueryGuid(row.procId)) {
      unchecked += 1
      continue
    }
    const gate = resolved.get(`${row.caseId}|${row.procId}`)
    if (gate) next[row.procId] = gate
    else unchecked += 1
  }
  gates.value = next
  checkingGates.value = false
  selected.value = selected.value.filter(id => {
    const gate = next[id]
    return !gate || gate === 'open' || gate === 'done'
  })
  const pending = items.filter(row => next[row.procId] === 'pending').length
  const bits = [
    pending ? `待审核 ${pending} 个，已标灰，不能勾选。` : '',
    failed ? `${failed} 件没有读到发文流程，没有当成已提交审核。勾选还在，可以再点「提交到 EASY」。` : '',
    unchecked ? `${unchecked} 件没有核对到发文流程，不按还没提交审核计算。` : ''
  ].filter(Boolean)
  if (bits.length) message.value = [message.value, ...bits].filter(Boolean).join('')
}

function limitEmptyMessage(tplName?: string, q?: Omit<LimitMonitorQuery, 'pageIndex' | 'pageSize'>): string {
  const name = tplName?.trim() || activeTemplateName.value.trim()
  if (name) {
    return `「${name}」模板查询完成，当前条件下没有符合的期限记录。`
  }
  const hasConditions = Boolean(
    q?.caseVolume || q?.applicationNo || q?.customerName || q?.ctrlProcId ||
    (q?.fields && Object.values(q.fields).some(v => typeof v === 'string' && v.trim()))
  )
  if (hasConditions) {
    return '查询完成，当前筛选条件下没有符合的期限记录。'
  }
  return '查询完成，当前没有可显示的期限记录。'
}

async function search(input: { type: string; caseVolume?: string; applicationNo?: string; customerName?: string; ctrlProcId?: string; fields?: Record<string, string>; templateId?: string; templateName?: string; reset?: boolean; page?: number }): Promise<void> {
  if (input.reset) {
    rows.value = []
    gates.value = {}
    checkingGates.value = false
    gateToken += 1
    total.value = 0
    message.value = ''
    pageIndex.value = 1
    selected.value = []
    templateId.value = ''
    activeTemplateName.value = ''
    lastQuery.value = null
    submittedFields.value = {}
    sheetMerged.value = false
    return
  }
  if (!bridge || !connected.value) {
    message.value = '尚未连接 EASY。'
    return
  }
  if (!isLimitMonitorType(input.type)) {
    message.value = '这个页签还不能查询。'
    return
  }
  remember(input)
  const query = {
    type: input.type,
    caseVolume: input.caseVolume ?? '',
    applicationNo: input.applicationNo ?? '',
    customerName: input.customerName ?? '',
    ...(input.ctrlProcId ? { ctrlProcId: input.ctrlProcId } : {}),
    ...(input.fields ? { fields: input.fields } : {})
  }
  lastQuery.value = query
  if (input.templateId) templateId.value = input.templateId
  if (input.templateName !== undefined) activeTemplateName.value = input.templateName
  if (!input.page && splitCaseVolumes(query.caseVolume ?? '').length > 1) {
    await showCollected(query, input.templateName)
    return
  }
  if (!input.page) {
    selected.value = []
    sheetMerged.value = false
  }
  loading.value = true
  message.value = ''
  const targetPage = input.page ?? 1
  try {
    const data = await requestPage({ ...query, pageIndex: targetPage, pageSize: pageSize.value })
    rows.value = data.items
    gates.value = {}
    checkingGates.value = data.items.length > 0
    total.value = data.total
    pageIndex.value = targetPage
    message.value = data.items.length ? '' : limitEmptyMessage(input.templateName, query)
    void markSendGates(data.items)
  } catch (error) {
    message.value = typeof error === 'string' ? error : '期限查询失败，请重试。'
  } finally {
    loading.value = false
  }
}

async function showCollected(query: Omit<LimitMonitorQuery, 'pageIndex' | 'pageSize'>, tplName?: string): Promise<void> {
  loading.value = true
  sheetMerged.value = true
  selected.value = []
  message.value = '正在按这些文号一起查询…'
  try {
    const first = await requestPage({ ...query, pageIndex: 1, pageSize: 100 })
    const items = [...first.items]
    const pages = Math.min(20, Math.ceil(first.total / 100))
    for (let page = 2; page <= pages; page += 1) {
      const next = await requestPage({ ...query, pageIndex: page, pageSize: 100 })
      items.push(...next.items)
    }
    rows.value = items
    gates.value = {}
    checkingGates.value = items.length > 0
    total.value = items.length
    pageIndex.value = 1
    const name = tplName?.trim() || activeTemplateName.value.trim()
    message.value = items.length ? `一起查完，共 ${items.length} 件。` : (name ? `「${name}」模板查询完成，当前文号条件下没有符合的期限记录。` : '这些文号查询完成，当前条件下没有符合的期限记录。')
    void markSendGates(items)
  } catch (error) {
    message.value = typeof error === 'string' ? error : '期限查询失败，请重试。'
  } finally {
    loading.value = false
  }
}

function goPage(page: number): void {
  if (!lastQuery.value || loading.value || sheetMerged.value) return
  void search({ ...lastQuery.value, page })
}

function loadBound(fields: Record<string, string>): void {
  seedToken.value += 1
  seed.value = { ...fields }
}

function onSelect(ids: string[]): void {
  selected.value = ids
}

/** 进度浮窗标题带上这次提交用的模式，方便区分是哪种口径发出去的。 */
function submitTitle(address?: string): string {
  if (address === 'all') return '提交到 EASY：不信任仲裁全选'
  if (address === 'trust') return '提交到 EASY：信任仲裁'
  return '提交到 EASY：直接提交'
}

async function onSubmitAsk(address?: string): Promise<void> {
  if (!writesReady.value) {
    message.value = '正在读取系统设置里的写开关。'
    return
  }
  if (!writesOpen.value) {
    message.value = '写开关在系统设置里关着，没有提交到 EASY。'
    return
  }
  if (!bridge || !connected.value) {
    message.value = '尚未连接 EASY。'
    return
  }
  const task = readWorkflowTask()
  const flow = catalog.value.workflows.find(item => item.id === task?.workflowId) ?? pctDefinition.value
  const open = new Set(rows.value.filter(row => {
    const gate = gates.value[row.procId]
    return gate === 'open' || gate === 'done'
  }).map(row => row.procId))
  const procIds = selected.value.filter(item => isQueryGuid(item) && open.has(item))
  if (!selected.value.length) {
    message.value = '先勾选要提交的事项。'
    return
  }
  if (!procIds.length) {
    message.value = checkingGates.value ? '还在核对发文审核状态，先不能提交。' : '已提交审核的不能提交。'
    return
  }
  confirmedIds.value = procIds
  const reviewerId = rules.value?.defaultReviewer?.userId ?? ''
  if (!isQueryGuid(reviewerId)) {
    message.value = '还没有默认审核人。请到发文映射里设置。'
    return
  }
  const planned = planDeadlineMail({
    reviewerId,
    procIds,
    rows: rows.value,
    sheetRows: task?.rows ?? [],
    mode: recipientModeForTask(task, catalog.value.workflows),
    specials: inventorCustomerNames(flow),
    address: address === 'auto' || address === 'trust' ? 'auto' : address === 'all' ? 'all' : undefined,
    ...(rules.value?.defaultSender?.mailsetId && isQueryGuid(rules.value.defaultSender.mailsetId) ? { senderId: rules.value.defaultSender.mailsetId } : {})
  })
  if (!planned.ok) {
    message.value = planned.message
    return
  }
  const sent = new Set<string>()
  const width = concurrency.value
  beginProgress(submitTitle(address), planned.items.length)
  let finished = 0
  const summaryRows: string[][] = []
  const cautionRows: string[][] = []
  try {
    const { halted, unstarted } = await useMailSubmission(bridge).submitDeadlines(connection.value.operatorId, planned.items, width, {
      gates(item) {
        const label = deadlineMailLabel(item, id => rows.value.find(entry => entry.procId === id)?.caseVolume ?? '')
        logProgress(`正在处理 ${label}。`)
        return gates.value
      },
      receipt(item, text, got) {
        const label = deadlineMailLabel(item, id => rows.value.find(entry => entry.procId === id)?.caseVolume ?? '')
        const kind = classifySubmitText(text)
        tallyProgress(kind, deadlineMailIds(item).length)
        if (kind !== 'success') noteProgress(kind, label, text)
        const volumes = new Map(deadlineMailIds(item).map(id => [id, rows.value.find(entry => entry.procId === id)?.caseVolume ?? id]))
        for (const result of got) {
          summaryRows.push([
            volumes.get(result.procId) ?? result.procId,
            clipCompany(item.customerName),
            result.to || '',
            result.cc || ''
          ])
          if (result.to && /请认真核对/.test(result.message)) cautionRows.push([volumes.get(result.procId) ?? result.procId, result.to])
        }
        finished += 1
        text.split('\n').forEach((line, lineIndex) => logProgress(lineIndex === 0 ? `${label}：${line}` : line, finished))
        for (const result of got) if (result.state === 'submitted') sent.add(result.procId.toLowerCase())
      }
    })
    if (sent.size) {
      const keep = (id: string) => !sent.has(id.toLowerCase())
      confirmedIds.value = confirmedIds.value.filter(keep)
      selected.value = selected.value.filter(keep)
    }
    if (halted) {
      for (const item of unstarted) {
        const skipLabel = deadlineMailLabel(item, id => rows.value.find(entry => entry.procId === id)?.caseVolume ?? '')
        const reason = '上一封结果无法确认，这一件没有开始。'
        tallyProgress('skipped', deadlineMailIds(item).length)
        noteProgress('skipped', skipLabel, reason)
        logProgress(`${skipLabel}：跳过。${reason}`)
      }
    }
    logProgress(progressSummaryLine(), finished)
    message.value = progressSummaryLine()
    if (cautionRows.length) await warnBusinessRecipients(cautionRows)
    if (summaryRows.length) {
      openSummary(
        `${submitTitle(address)} · ${progressSummaryLine().replace(/^统计：|。$/g, '')}`,
        ['案号', '公司', '收件人', '抄送人'],
        summaryRows,
        `提交总结-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}.xlsx`
      )
    }
  } catch (error: unknown) {
    logProgress(error instanceof Error ? error.message : '提交中断了。')
    logProgress(progressSummaryLine())
    message.value = '提交中断了。进度框里有已经完成的统计。'
  } finally {
    endProgress()
  }
}

async function onConfirm(ids: string[]): Promise<void> {
  const open = new Set(rows.value.filter(row => {
    const gate = gates.value[row.procId]
    return gate === 'open' || gate === 'done'
  }).map(row => row.procId))
  const procIds = ids.filter(item => isQueryGuid(item) && open.has(item))
  if (!procIds.length && ids.length) {
    message.value = checkingGates.value ? '还在核对发文审核状态，先不能确认。' : '已提交审核的不能勾选。'
    return
  }
  confirmedIds.value = procIds
  const stored = readWorkflowTask()
  if (stored) {
    const next = clonePctTask({ ...stored, confirmedProcIds: procIds })
    writeWorkflowTask(next)
    message.value = `已确认勾选 ${procIds.length} 件，写进这次工作流任务。任务记在插件里，还不会提交到 EASY。`
    return
  }
  const customer = pctCustomer.value
  if (!customer?.pctTask) {
    message.value = `已确认勾选 ${procIds.length} 件。创建任务时会带上这些处理事项。任务记在插件里，还不会提交到 EASY。`
    return
  }
  const scope = scopeFromConnection(connection.value)
  if (!scope) {
    message.value = `已确认勾选 ${procIds.length} 件。还没确认当前登录的人，没有写进任务。`
    return
  }
  const result = await call({
    action: 'saveCustomer',
    profile: JSON.parse(JSON.stringify({ ...customer, pctTask: clonePctTask({ ...customer.pctTask, confirmedProcIds: procIds }), updatedAt: new Date().toISOString() })),
    expectedScope: scope,
    expectedRevision: customer.revision ?? 1
  })
  message.value = result?.ok
    ? `已确认勾选 ${procIds.length} 件，并写进${customer.name}的 PCT 任务。任务记在插件里，还不会提交到 EASY。`
    : (result?.message || `已确认勾选 ${procIds.length} 件，但没有写进任务。`)
}


function seedQuery(volumes: string[], ctrl: string): void {
  seedToken.value += 1
  seed.value = {
    ...querySnapshot(draftFields.value),
    case_volume: joinCaseVolumes(volumes),
    ctrl_proc: ctrl
  }
}

async function resumeQuery(): Promise<void> {
  const raw = sessionStorage.getItem(PCT_RESUME_KEY)
  if (!raw) return
  sessionStorage.removeItem(PCT_RESUME_KEY)
  let parsed: { caseVolume?: string; ctrlProcId?: string }
  try {
    parsed = JSON.parse(raw) as { caseVolume?: string; ctrlProcId?: string }
  } catch {
    return
  }
  const caseVolume = parsed.caseVolume?.trim() ?? ''
  const ctrl = parsed.ctrlProcId?.trim() ?? ''
  if (!caseVolume || !isQueryGuid(ctrl)) return
  if (!connected.value) {
    message.value = '任务已经记下。连上 EASY 之后，可以用我方文号再查一次。'
    return
  }
  seedQuery(splitCaseVolumes(caseVolume), ctrl)
  await search({ type: 'all', caseVolume, ctrlProcId: ctrl, fields: { case_volume: caseVolume, ctrl_proc: ctrl } })
}

let limitScope = systemScope(connection.value.easyOrigin, 'page')
let sceneOwner = ''
let parking = false

function pokeLimit(): void {
  if (parking) return
  scheduleRecovery('limit-query', limitScope, readLimitDesk)
}

watch(() => connection.value.easyOrigin, (next, previous) => {
  if (next === previous) return
  if (!previous) {
    limitScope = systemScope(next, 'page')
    if (rows.value.length) return
    const arriving = limitScope
    void recallRecovery('limit-query', arriving).then(async saved => {
      if (!saved) saved = await recallRecovery('limit-query', 'page')
      if (limitScope !== arriving || rows.value.length) return
      applyLimitDesk(saved)
      pokeLimit()
    }).catch(() => { /* 这个系统还没有账本 */ })
    return
  }
  parking = true
  gateToken += 1
  const payload = readLimitDesk()
  holdRecovery('limit-query', systemScope(previous, 'page'), payload)
  rows.value = []
  gates.value = {}
  checkingGates.value = false
  selected.value = []
  confirmedIds.value = []
  message.value = ''
  total.value = 0
  loading.value = false
  sheetMerged.value = false
  submittedFields.value = {}
  draftFields.value = {}
  seed.value = null
  seedToken.value += 1
  limitScope = systemScope(next, 'page')
  const cached = peekRecovery('limit-query', limitScope)
  const arriving = limitScope
  if (cached) applyLimitDesk(cached)
  parking = false
  pokeLimit()
  if (cached === undefined) {
    void recallRecovery('limit-query', arriving).then(saved => {
      if (limitScope !== arriving || rows.value.length) return
      applyLimitDesk(saved)
      pokeLimit()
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
  parking = true
  gateToken += 1
  const payload = readLimitDesk()
  const origin = connection.value.easyOrigin
  holdRecovery('limit-query', systemScope(origin, `${owner}|page`), payload)
  holdRecovery('limit-query', limitScope, null)
  rows.value = []
  gates.value = {}
  checkingGates.value = false
  selected.value = []
  confirmedIds.value = []
  message.value = ''
  total.value = 0
  loading.value = false
  sheetMerged.value = false
  submittedFields.value = {}
  draftFields.value = {}
  seed.value = null
  seedToken.value += 1
  sceneOwner = next.toLowerCase()
  limitScope = systemScope(origin, `${sceneOwner}|page`)
  const cached = peekRecovery('limit-query', limitScope)
  const arriving = limitScope
  if (cached) applyLimitDesk(cached)
  parking = false
  pokeLimit()
  if (cached === undefined) {
    void recallRecovery('limit-query', arriving).then(saved => {
      if (limitScope !== arriving || rows.value.length) return
      applyLimitDesk(saved)
      pokeLimit()
    }).catch(() => { /* 新账号还没有这份查询 */ })
  }
})

function readLimitDesk(): unknown | null {
  if (!rows.value.length && !selected.value.length && !confirmedIds.value.length) return null
  const owner = connection.value.operatorId
  return {
    version: 1,
    operatorId: isQueryGuid(owner) ? owner.toLowerCase() : '',
    rows: rows.value,
    gates: { ...gates.value },
    selected: selected.value,
    confirmedIds: confirmedIds.value,
    message: message.value,
    total: total.value,
    pageIndex: pageIndex.value,
    pageSize: pageSize.value
  }
}

function applyLimitDesk(payload: unknown): void {
  if (!payload || typeof payload !== 'object' || rows.value.length) return
  const desk = payload as Record<string, unknown>
  if (desk.version !== 1 || !Array.isArray(desk.rows) || !desk.rows.length) return
  const owner = typeof desk.operatorId === 'string' ? desk.operatorId.toLowerCase() : ''
  const live = connection.value.operatorId
  if (isQueryGuid(live) && owner && live.toLowerCase() !== owner) return
  if (owner) sceneOwner = owner
  rows.value = desk.rows as LimitMonitorRow[]
  gates.value = desk.gates && typeof desk.gates === 'object' ? desk.gates as Record<string, 'open' | 'pending' | 'done'> : {}
  selected.value = Array.isArray(desk.selected) ? desk.selected.filter((item): item is string => typeof item === 'string') : []
  confirmedIds.value = Array.isArray(desk.confirmedIds) ? desk.confirmedIds.filter((item): item is string => typeof item === 'string') : []
  if (typeof desk.message === 'string' && desk.message) message.value = desk.message
  if (typeof desk.total === 'number') total.value = desk.total
  if (typeof desk.pageIndex === 'number' && desk.pageIndex > 0) pageIndex.value = desk.pageIndex
  if (!message.value) message.value = '登录中断前的查询结果已经从本机恢复账本找回。'
}

watch([rows, selected, confirmedIds, message, pageIndex], () => {
  pokeLimit()
}, { deep: true })

onMounted(() => {
  limitScope = systemScope(connection.value.easyOrigin, 'page')
  if (!limitScope.endsWith('|local')) {
    void recallRecovery('limit-query', limitScope).then(async payload => {
      if (!payload) payload = await recallRecovery('limit-query', 'page')
      applyLimitDesk(payload)
    }).catch(() => { /* 没有账本就等下一次查询 */ })
  }
  void resumeQuery()
})
onActivated(() => { void resumeQuery() })
onUnmounted(() => { void flushRecovery('limit-query', limitScope, readLimitDesk) })

</script>

<template>
  <LimitPage live hide-form selectable :ipr-gap="hasIprGap" :writes-open="writesOpen" :writes-ready="writesReady" :selected="selected" :rows="rows" :gates="gates" :checking="checkingGates" :total="sheetMerged ? rows.length : total" :loading="loading" :message="message" :connected="connected" :page-index="pageIndex" :page-size="shownPageSize" @page="goPage" @select="onSelect" @confirm="onConfirm" @submit="onSubmitAsk">
    <template #toolbar-extra>
      <MailConcurrencyControl :disabled="loading || checkingGates" />
    </template>
    <section v-if="!connected" class="card"><p class="empty">尚未确认 EASY 用户，不能读取期限模板。</p></section>
    <template v-else>
      <LimitQuerySection :bridge="bridge" :user-id="connection.operatorId" :can-search="connected && !loading" :seed="seed" :seed-token="seedToken" @search="search" @draft="draftFields = $event" />
      <BindQueryBar surface="limit" show-load :fields="boundFields" :template-id="templateId" @load="loadBound" />
      <p v-if="selected.length" class="hint">已勾选 {{ selected.length }} 件。点「提交到 EASY」会按这些行创建发文。</p>
    </template>
  </LimitPage>
</template>

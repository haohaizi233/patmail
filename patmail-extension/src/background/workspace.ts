import type { NoticeActionRequest } from '../api/notice-types'
import { LiveEasyAcceptanceRunner } from '../automation/acceptance-runner'
import { acceptanceBlockReason, blockedAcceptance } from '../automation/acceptance-context'
import { isReadonlyProbe } from '../automation/acceptance-trust'
import type { EvidenceRepository } from '../automation/evidence-store'
import type { TaskStore } from '../automation/task-service'
import type { CustomerQueryProfile } from '../customer/types'
import { readMailRules } from '../mail/repository'
import type { MailRuleBundle } from '../mail/types'
import type { QueryTemplate } from '../query/query-types'
import { chooseAppTab, EasyConnectionController, emptyConnection, accountScopeMatches, freezeAccount, resumeLoginChoice, sameAccountContext, sameOperatorId, tabOrigin, type AccountContextSnapshot, type BrowserTabRef, type EasyConnectionContext, type EasyTabCandidate, type ExpectedAccountScope, type SessionObservation } from '../shared/connection'
import { caseContactExportBlock } from '../customer/skills'
import { appendFileManageRun, enqueueFileManageWrite, fileManageRunKey, parseFileManageRuns } from '../customer/file-manage-runs'
import { isMessage, workspaceForwardBlock, MessageType, type AppMessage, type BackgroundResponse, type ContentRequest, type CreatedTaskResult, type DualSystemNodeStatus, type DualSystemStatusSnapshot, type FeeBatchPause, type FileManageRun } from '../shared/message'
import { PCT_SAME_OPERATOR_REQUIRED, samePctNoticeOperator, type PctDeletionReadbackProgress } from '../shared/pct-notice-run'
import { loadAccount, deleteCustomerAccount, deleteQueryTemplateAccount, refreshStaleTasks, saveCustomerAccount, saveQueryTemplateAccount, saveRuleAccount, type LocalArea } from './account-data'
import { observeSearchPage, resolveSelectedFiles, toQueryObservation, type QueryObservationResult } from '../automation/file-search-snapshot'
import { rememberFileTypeTree } from '../automation/file-description-resolver'
import { isConfirmedOperator } from '../automation/operator'
import { readSmeCustomerList } from '../customer/sme-customers'
import { customerMode, modeLabel, modeOrigin, originsForMode, preferredModeOrigin, originMatchesMode, setCustomerMode as saveCustomerMode, type CustomerMode } from '../settings/customer-mode'
import { planTrustedTask } from '../automation/task-planner'
import type { AutomationTask } from '../automation/types'
import { createRecoveryClient } from '../recovery/client'
import { isWriteSwitchOpen } from '../settings/write-switch'
import { createLimitMailWriteGuard } from './limit-mail-write-guard'
import { dispatchRecoveryRequest } from './recovery'
import { runLawRemarksWrite } from './law-remarks-write'
import { LAW_REMARKS_WORKFLOW_ID } from '../shared/law-remarks'
import { runWorkflowWrite, workflowWriteStep } from './workflow-write'
import { pctNoticeWal, readPctPendingDownloadIds, readPctReplayBaseline, readPctReplayListSuccesses, readPctReplayReceipts, verifyPctNoticeDeletion } from './pct-notice-write'
import { withFeeReduceCheckpoint } from './fee-reduce-checkpoint'
import { bgNetContext, captureNetworkObservationSnapshot, createRunContext, resolveCanonicalWorkflowId, type NetworkCorrelationContext, type RunContext } from '../telemetry'

function extractForwardedRunContext(
  workflowId: string | undefined,
  raw?: { runId?: string; traceId?: string; attemptId?: string; operationId?: string }
): { runContext?: RunContext; operationId?: string } {
  if (!raw || !raw.runId || !raw.traceId || !workflowId) return {}
  return {
    runContext: createRunContext({
      workflowId,
      runId: raw.runId,
      traceId: raw.traceId,
      attemptId: raw.attemptId,
    }),
    ...(raw.operationId ? { operationId: raw.operationId } : {}),
  }
}

const mailJournal = createRecoveryClient(dispatchRecoveryRequest)
const guardLimitMail = createLimitMailWriteGuard({
  load: scope => mailJournal.get('limit-mail-intent', scope),
  save: (scope, marks) => mailJournal.put('limit-mail-intent', scope, marks),
})

export interface WorkspacePayload {
  ok: boolean
  message: string
  connection: EasyConnectionContext
  tabs: EasyTabCandidate[]
  customers: CustomerQueryProfile[]
  templates: QueryTemplate[]
  rules: MailRuleBundle | null
  tasks: { taskId: string; createdAt: string; customerName: string; fileCount: number; mailCount: number; status: string; verifiedAt: string; updatedAt: string }[]
  fileManageRuns: FileManageRun[]
  forwarded: AppMessage | null
  appTab: { tabId: number; created: boolean } | null
  createdTask: CreatedTaskResult | null
  dualSystems?: DualSystemStatusSnapshot
  contextError?: 'STALE_CONTEXT'
  feeBatchPause?: FeeBatchPause
  rulesSaved?: boolean
  tasksRevalidated?: boolean
  pendingRevalidation?: boolean
}

export function workspaceResult(partial: Partial<WorkspacePayload> & { connection: EasyConnectionContext }): BackgroundResponse {
  const payload: WorkspacePayload = {
    ok: partial.ok ?? false,
    message: partial.message ?? partial.connection.message,
    connection: partial.connection,
    tabs: partial.tabs ?? [],
    customers: partial.customers ?? [],
    templates: partial.templates ?? [],
    rules: partial.rules ?? null,
    tasks: partial.tasks ?? [],
    fileManageRuns: partial.fileManageRuns ?? [],
    forwarded: partial.forwarded ?? null,
    appTab: partial.appTab ?? null,
    createdTask: partial.createdTask ?? null,
    ...(partial.dualSystems ? { dualSystems: partial.dualSystems } : {}),
    ...(partial.contextError ? { contextError: partial.contextError } : {}),
    ...(partial.feeBatchPause ? { feeBatchPause: partial.feeBatchPause } : {}),
    ...(partial.rulesSaved !== undefined ? { rulesSaved: partial.rulesSaved, tasksRevalidated: partial.tasksRevalidated, pendingRevalidation: partial.pendingRevalidation } : {})
  }
  return { type: MessageType.WorkspaceResult, payload }
}

export interface WorkspaceHost {
  connection: EasyConnectionController
  area: LocalArea
  tasks: TaskStore | null
  evidence: EvidenceRepository
  queryTabs(): Promise<BrowserTabRef[]>
  getTab(tabId: number): Promise<BrowserTabRef>
  createTab(url: string): Promise<void>
  focusTab(tabId: number, windowId?: number): Promise<void>
  openApp(): Promise<{ tabId: number; created: boolean }>
  sendToTab(tabId: number, message: AppMessage): Promise<unknown>
  openReplayRetryTab?(origin: string): Promise<{ send(message: AppMessage): Promise<unknown>; close(): Promise<void> }>
  publishPctDeletionProgress?(id: string, progress: PctDeletionReadbackProgress): void
  limitMailWriteGuard?: typeof guardLimitMail
  persist?(context: EasyConnectionContext): void
}

class StaleContextError extends Error {
  constructor() { super('STALE_CONTEXT') }
}

async function accountPayload(host: WorkspaceHost, frozen?: AccountContextSnapshot): Promise<Pick<WorkspacePayload, 'customers' | 'templates' | 'rules' | 'tasks' | 'fileManageRuns'>> {
  const start = frozen ?? freezeAccount(host.connection.context)
  if (!start) return { customers: [], templates: [], rules: null, tasks: [], fileManageRuns: [] }
  if (!sameAccountContext(host.connection.context, start)) throw new StaleContextError()
  const account = await loadAccount(host.area, start.easyOrigin, start.operatorId)
  const tasks = host.tasks ? await host.tasks.list(start.easyOrigin, start.operatorId) : []
  const key = fileManageRunKey(start.easyOrigin, start.operatorId)
  const stored = await host.area.get(key)
  if (!sameAccountContext(host.connection.context, start)) throw new StaleContextError()
  return {
    customers: account.customers,
    templates: account.templates,
    rules: account.rules,
    tasks: tasks.map(task => ({
      taskId: task.taskId, createdAt: task.createdAt, customerName: task.customerName,
      fileCount: task.selectedFiles.length, mailCount: task.items.length, status: task.status,
      verifiedAt: task.verifiedAt, updatedAt: task.updatedAt
    })),
    fileManageRuns: parseFileManageRuns(stored[key])
  }
}

async function readAccount(host: WorkspaceHost, frozen?: AccountContextSnapshot): Promise<Pick<WorkspacePayload, 'customers' | 'templates' | 'rules' | 'tasks' | 'fileManageRuns'> | null> {
  try {
    return await accountPayload(host, frozen)
  } catch (error) {
    if (error instanceof StaleContextError) return null
    throw error
  }
}

function staleResult(host: WorkspaceHost): BackgroundResponse {
  return workspaceResult({
    ok: false,
    message: 'STALE_CONTEXT',
    contextError: 'STALE_CONTEXT',
    connection: host.connection.context
  })
}

function rememberObservedSearch(frozen: AccountContextSnapshot, request: AppMessage, response: AppMessage): Promise<QueryObservationResult | null> {
  if (request.type !== MessageType.SearchFiles || response.type !== MessageType.SearchFilesResult || !response.payload.ok || !response.payload.data) return Promise.resolve(null)
  const continuation = request.payload.continuation
  return observeSearchPage({
    scope: frozen,
    query: request.payload.query,
    result: response.payload.data,
    ...(continuation ? { run: { mode: 'continue' as const, querySessionId: continuation.querySessionId } } : { run: { mode: 'start' as const } })
  }).then(toQueryObservation)
}

function sourceMessageFor(recorded: QueryObservationResult): string {
  if (!recorded.ok) return recorded.code === 'QUERY_SESSION_INVALID' ? '这次翻页的查询运行已失效，请重新查询。' : recorded.code === 'QUERY_SESSION_REVALIDATION_REQUIRED' ? recorded.message : recorded.message
  if (recorded.revocationDiagnostic) return recorded.revocationDiagnostic
  if (recorded.status === 'CONFLICT') return '查询运行冲突。'
  if (recorded.persistence === 'PERSISTED') return '已保存查询来源。'
  if (recorded.persistence === 'MEMORY_ONLY') return '仅内存保存。'
  return '查询来源保存失败。'
}

function annotateSearch<T extends AppMessage>(response: T, recorded: QueryObservationResult): T {
  if (response.type !== MessageType.SearchFilesResult || !response.payload.ok || !response.payload.data) return response
  const data = { ...response.payload.data }
  delete data.querySessionId
  if (recorded.ok) {
    data.querySessionId = recorded.querySessionId
    data.sourcePersistence = recorded.persistence
    data.sourceCode = recorded.status === 'CONFLICT' ? 'FILE_DATA_CONFLICT' : recorded.persistence
    data.sourceMessage = sourceMessageFor(recorded)
  } else {
    data.sourceCode = recorded.code
    data.sourceMessage = sourceMessageFor(recorded)
  }
  return { ...response, payload: { ...response.payload, data } }
}

function stripSearchContinuation(message: AppMessage): AppMessage {
  if (message.type !== MessageType.SearchFiles) return message
  const timeoutMs = message.payload.timeoutMs
  return {
    type: MessageType.SearchFiles,
    payload: {
      query: message.payload.query,
      // batch 是批量拉页的标记（不占「新查询取消旧查询」的槽），continuation 留在后台记账，batch 要跟着过去。
      ...(message.payload.batch === true ? { batch: true as const } : {}),
      ...(timeoutMs === undefined ? {} : { timeoutMs })
    }
  }
}

function createdOf(task: AutomationTask): CreatedTaskResult {
  return {
    taskId: task.taskId,
    taskFingerprint: task.taskFingerprint,
    status: task.status,
    createdAt: task.createdAt,
    itemCount: task.items.length,
    persisted: true,
    fileSource: task.fileSource === 'SEARCH_RESPONSE_OBSERVED' ? 'SEARCH_RESPONSE_OBSERVED' : 'FILE_SOURCE_UNVERIFIED'
  }
}

async function boundTab(host: WorkspaceHost): Promise<{ ok: true; tabId: number } | { ok: false; message: string }> {
  const tabId = host.connection.context.easyTabId
  if (tabId == null) return { ok: false, message: '尚未连接 EASY。' }
  try {
    const tab = await host.getTab(tabId)
    if (typeof tab.id !== 'number' || !tabOrigin(tab.url)) {
      const remembered = host.connection.lastOperatorFor(host.connection.homeOrigin)
      host.connection.context = {
        ...emptyConnection(host.connection.homeOrigin),
        lastOperatorId: remembered.operatorId,
        lastDisplayName: remembered.displayName,
        connectionVersion: host.connection.context.connectionVersion + 1,
        sessionStatus: 'error',
        message: '绑定页面已经离开 EASY 站点。'
      }
      remember(host)
      return { ok: false, message: host.connection.context.message }
    }
    return { ok: true, tabId }
  } catch {
    host.connection.detach(tabId)
    remember(host)
    return { ok: false, message: '绑定的 EASY 标签页已关闭。' }
  }
}

/** 写操作前重新读取登录身份，并返回冻结后的账号。 */
async function mutationGuard(host: WorkspaceHost, scope: ExpectedAccountScope): Promise<{ ok: true; account: AccountContextSnapshot } | { ok: false; response: BackgroundResponse }> {
  const gate = await recheckBoundSession(host)
  if (gate !== 'same') {
    const account = await readAccount(host)
    return { ok: false, response: workspaceResult({ ok: false, message: gate === 'changed' ? '会话已变化，请重新读取后再保存。' : (host.connection.context.message || '尚未确认 EASY 用户。'), connection: host.connection.context, ...(account ?? {}) }) }
  }
  if (!accountScopeMatches(host.connection.context, scope)) {
    const account = await readAccount(host)
    return { ok: false, response: workspaceResult({ ok: false, message: '保存时的账号与当前会话不一致，已拒绝。', connection: host.connection.context, ...(account ?? {}) }) }
  }
  const frozen = freezeAccount(host.connection.context)
  if (!frozen) {
    return { ok: false, response: workspaceResult({ ok: false, message: host.connection.context.message || '尚未确认 EASY 用户。', connection: host.connection.context }) }
  }
  return { ok: true, account: frozen }
}

async function recheckTasks(host: WorkspaceHost, frozen: AccountContextSnapshot): Promise<void> {
  if (!host.tasks || !sameAccountContext(host.connection.context, frozen)) return
  const account = await loadAccount(host.area, frozen.easyOrigin, frozen.operatorId)
  if (!account.rules || !sameAccountContext(host.connection.context, frozen)) return
  await refreshStaleTasks(host.tasks, frozen.easyOrigin, frozen.operatorId, account.rules, account.customers, account.templates)
}
const activeForwards = new WeakMap<WorkspaceHost, number>()
interface DualTabCacheEntry {
  tabId: number
  origin: string
  operatorId: string
  loginName?: string
  displayName: string
  verifiedAt: number
}

const dualTabCache = new WeakMap<
  WorkspaceHost,
  Partial<Record<CustomerMode, DualTabCacheEntry>>
>()
const activeModeForwards = new WeakMap<WorkspaceHost, Record<CustomerMode, number>>()

function bumpModeForward(host: WorkspaceHost, mode: CustomerMode, delta: 1 | -1): void {
  const counts = activeModeForwards.get(host) ?? { large: 0, sme: 0 }
  counts[mode] = Math.max(0, counts[mode] + delta)
  activeModeForwards.set(host, counts)
}

function activeModeForwardCount(host: WorkspaceHost, mode: CustomerMode): number {
  return activeModeForwards.get(host)?.[mode] ?? 0
}

function rememberDualTab(host: WorkspaceHost, mode: CustomerMode, entry: DualTabCacheEntry | null): void {
  const map = dualTabCache.get(host) ?? {}
  if (entry) map[mode] = entry
  else delete map[mode]
  dualTabCache.set(host, map)
}

async function probeSystemMode(host: WorkspaceHost, mode: CustomerMode): Promise<DualSystemNodeStatus> {
  const label = modeLabel(mode)
  const fallbackOrigin = modeOrigin(mode)
  const loginUrl = `${fallbackOrigin}/`
  const candidates = host.connection.list(await host.queryTabs()).filter(tab => originMatchesMode(tab.origin, mode))
  if (candidates.length === 0) {
    rememberDualTab(host, mode, null)
    return {
      mode,
      label,
      ready: false,
      tabId: null,
      origin: fallbackOrigin,
      loginUrl,
      operatorId: '',
      displayName: '',
      reason: 'no_tab',
      message: `未检测到已打开的${label}页面，请先打开并登录 ${loginUrl}`
    }
  }

  const seen: Array<{ tab: EasyTabCandidate; observation: SessionObservation }> = []
  for (const tab of candidates) {
    const observation = await observeTab(host, tab.id)
    if (observation) seen.push({ tab, observation })
  }

  const loggedIn = seen.filter(
    item => item.observation.ok && item.observation.status === 'authenticated' && item.observation.userId && isConfirmedOperator(item.observation.userId)
  )
  const operators = new Set(loggedIn.map(item => item.observation.userId))
  if (operators.size === 1 && loggedIn[0]) {
    const found = loggedIn[0]
    const operatorId = found.observation.userId ?? ''
    const displayName = found.observation.displayName ?? ''
    rememberDualTab(host, mode, {
      tabId: found.tab.id,
      origin: found.tab.origin,
      operatorId,
      loginName: found.observation.loginName,
      displayName,
      verifiedAt: Date.now()
    })
    return {
      mode,
      label,
      ready: true,
      tabId: found.tab.id,
      origin: found.tab.origin,
      loginUrl: `${found.tab.origin}/`,
      operatorId,
      loginName: found.observation.loginName,
      displayName,
      reason: 'ready',
      message: displayName ? `已在线（${displayName}）` : '已在线'
    }
  }

  if (operators.size > 1) {
    rememberDualTab(host, mode, null)
    return {
      mode,
      label,
      ready: false,
      tabId: null,
      origin: candidates[0].origin,
      loginUrl: `${candidates[0].origin}/`,
      operatorId: '',
      displayName: '',
      reason: 'multiple_accounts',
      message: `${label}打开了多个不同登录账号的页面，请只保留一个已登录账号。`
    }
  }
  if (seen.some(item => !item.observation.ok && item.observation.status === 'expired')) {
    rememberDualTab(host, mode, null)
    return {
      mode,
      label,
      ready: false,
      tabId: candidates[0].id,
      origin: candidates[0].origin,
      loginUrl: `${candidates[0].origin}/`,
      operatorId: '',
      displayName: '',
      reason: 'session_expired',
      message: `${label}登录会话已过期，请在原站页面重新登录。`
    }
  }
  if (seen.length === 0 || seen.every(item => !item.observation.ok && item.observation.status === 'error')) {
    if (activeModeForwardCount(host, mode) === 0) {
      rememberDualTab(host, mode, null)
    }
    return {
      mode,
      label,
      ready: false,
      tabId: candidates[0].id,
      origin: candidates[0].origin,
      loginUrl: `${candidates[0].origin}/`,
      operatorId: '',
      displayName: '',
      reason: 'unreachable',
      message: seen.length === 0
        ? `已找到${label}页面，但内容脚本未响应，请刷新该页面。`
        : `${label}页面网络或会话检测超时，请稍后再试。`
    }
  }
  rememberDualTab(host, mode, null)
  return {
    mode,
    label,
    ready: false,
    tabId: candidates[0].id,
    origin: candidates[0].origin,
    loginUrl: `${candidates[0].origin}/`,
    operatorId: '',
    displayName: '',
    reason: 'not_logged_in',
    message: `${label}页面尚未登录，请先完成登录。`
  }
}

async function resolveDualTargetTab(host: WorkspaceHost, mode: CustomerMode): Promise<{ ok: true; tabId: number } | { ok: false; message: string }> {
  const cached = dualTabCache.get(host)?.[mode]
  if (cached) {
    try {
      const tab = await host.getTab(cached.tabId)
      const origin = tabOrigin(tab.url)
      if (typeof tab.id === 'number' && origin && originMatchesMode(origin, mode)) {
        return { ok: true, tabId: tab.id }
      }
    } catch {
      rememberDualTab(host, mode, null)
    }
  }
  const conn = host.connection.context
  if (conn.easyTabId != null && conn.sessionStatus === 'authenticated' && originMatchesMode(conn.easyOrigin, mode)) {
    try {
      const tab = await host.getTab(conn.easyTabId)
      const origin = tabOrigin(tab.url)
      if (typeof tab.id === 'number' && origin && originMatchesMode(origin, mode)) {
        rememberDualTab(host, mode, {
          tabId: tab.id,
          origin,
          operatorId: conn.operatorId,
          displayName: conn.displayName,
          verifiedAt: Date.now()
        })
        return { ok: true, tabId: tab.id }
      }
    } catch { /* ignore */ }
  }
  const probed = await probeSystemMode(host, mode)
  if (probed.ready && probed.tabId != null) {
    return { ok: true, tabId: probed.tabId }
  }
  return { ok: false, message: probed.message }
}

const PEER_CACHE_FRESH_MS = 30_000
const PEER_CACHE_BUSY_MS = 30 * 60_000

async function verifyPeerSession(host: WorkspaceHost, peerMode: CustomerMode): Promise<DualSystemNodeStatus> {
  const cached = dualTabCache.get(host)?.[peerMode]
  if (cached) {
    const age = Date.now() - cached.verifiedAt
    const peerBusy = activeModeForwardCount(host, peerMode) > 0
    if (age < PEER_CACHE_FRESH_MS || (peerBusy && age < PEER_CACHE_BUSY_MS)) {
      try {
        const tab = await host.getTab(cached.tabId)
        if (tabOrigin(tab.url) === cached.origin) {
          return {
            mode: peerMode,
            label: modeLabel(peerMode),
            ready: true,
            tabId: cached.tabId,
            origin: cached.origin,
            loginUrl: `${cached.origin}/`,
            operatorId: cached.operatorId,
            loginName: cached.loginName,
            displayName: cached.displayName,
            reason: 'ready',
            message: cached.displayName ? `已在线（${cached.displayName}）` : '已在线'
          }
        }
      } catch {
        // Tab disappeared or changed; fall through to live probe.
      }
    }
  }
  return probeSystemMode(host, peerMode)
}

async function forwardToTargetMode(host: WorkspaceHost, targetMode: CustomerMode, message: ContentRequest, workflowId?: string): Promise<BackgroundResponse> {
  if (workflowId && (message.type === MessageType.SubmitLimitMail || message.type === MessageType.SubmitFileManage)) {
    return workspaceResult({ ok: false, message: '发文必须通过已绑定的 EASY 账号派发。', connection: host.connection.context })
  }
  const forwardBlock = workspaceForwardBlock(message)
  if (forwardBlock) {
    return workspaceResult({ ok: false, message: forwardBlock, connection: host.connection.context })
  }
  const target = await resolveDualTargetTab(host, targetMode)
  if (!target.ok) {
    return workspaceResult({ ok: false, message: target.message, connection: host.connection.context })
  }
  try {
    activeForwards.set(host, (activeForwards.get(host) ?? 0) + 1)
    bumpModeForward(host, targetMode, 1)
    let response: unknown
    try {
      const send = () => host.sendToTab(target.tabId, stripSearchContinuation(message))
      if (message.type === MessageType.ReadLawRemark || message.type === MessageType.WriteLawRemark) {
        const expectedScope = message.payload.expectedScope
        if (workflowId !== LAW_REMARKS_WORKFLOW_ID || !expectedScope || !originMatchesMode(expectedScope.easyOrigin, targetMode)) {
          return workspaceResult({
            ok: false,
            message: '法条备注批次的 EASY 连接已变化，请重新预检。',
            connection: host.connection.context,
            contextError: 'STALE_CONTEXT',
          })
        }
        let account = dualTabCache.get(host)?.[targetMode]
        if (!account || account.tabId !== target.tabId || !isConfirmedOperator(account.operatorId)) {
          await probeSystemMode(host, targetMode)
          account = dualTabCache.get(host)?.[targetMode]
        }
        if (!account || account.tabId !== target.tabId || target.tabId !== expectedScope.easyTabId ||
            account.origin !== expectedScope.easyOrigin || !isConfirmedOperator(account.operatorId) ||
            !sameOperatorId(account.operatorId, expectedScope.operatorId)) {
          return workspaceResult({
            ok: false,
            message: '法条备注批次的 EASY 连接已变化，请重新预检。',
            connection: host.connection.context,
            contextError: 'STALE_CONTEXT',
          })
        }
        if (message.type === MessageType.WriteLawRemark) {
          const observation = await observeTab(host, target.tabId)
          let liveOrigin: string | null = null
          try {
            liveOrigin = tabOrigin((await host.getTab(target.tabId)).url)
          } catch {
            liveOrigin = null
          }
          if (observation?.status !== 'authenticated' || !observation.ok ||
              !sameOperatorId(observation.userId ?? '', expectedScope.operatorId) ||
              liveOrigin !== expectedScope.easyOrigin) {
            return workspaceResult({
              ok: false,
              message: '法条备注批次的 EASY 连接已变化，请重新预检。',
              connection: host.connection.context,
              contextError: 'STALE_CONTEXT',
            })
          }
          let scopeValid = true
          const sameDualAccount = () => scopeValid
          response = await runLawRemarksWrite(
            message.payload,
            sameDualAccount,
            async verifyReceipt => {
              const live = await observeTab(host, target.tabId)
              let origin: string | null = null
              try {
                origin = tabOrigin((await host.getTab(target.tabId)).url)
              } catch {
                origin = null
              }
              if (live?.status !== 'authenticated' || !live.ok ||
                  !sameOperatorId(live.userId ?? '', expectedScope.operatorId) ||
                  origin !== expectedScope.easyOrigin) {
                scopeValid = false
                throw new Error('法条备注批次的 EASY 连接已变化，请重新预检。')
              }
              return host.sendToTab(target.tabId, {
                type: MessageType.ExecuteLawRemark,
                payload: { ...message.payload, verifyReceipt },
              })
            },
          )
        } else {
          response = await send()
        }
      } else {
      const write = workflowWriteStep(message, true, workflowId)
      if (write) {
        if (workflowId === 'pct-notice' && write.workflow === 'pct-notice' &&
            message.type === MessageType.NoticeAction && !message.pctRun) {
          throw new Error('PCT 写操作缺少可恢复的批次标识，请刷新工作台后再试。')
        }
        const account = dualTabCache.get(host)?.[targetMode]
        if (!account || account.tabId !== target.tabId || !isConfirmedOperator(account.operatorId)) {
          throw new Error('当前登录人还没确认，工作流没有发送。')
        }
        const sameAccount = async () => {
          const observation = await observeTab(host, target.tabId)
          return observation?.status === 'authenticated' && observation.ok &&
            sameOperatorId(observation.userId ?? '', account.operatorId) &&
            tabOrigin((await host.getTab(target.tabId)).url) === account.origin
        }
        if (message.type === MessageType.NoticeAction && message.pctRun) {
          const tag = message.pctRun
          const progressId = tag.progressId
          if (tag.origin !== account.origin || !sameOperatorId(tag.operatorId, account.operatorId)) {
            throw new Error('PCT 批次对应的 EASY 账号已变化，写操作没有发送。')
          }
          const peerMode: CustomerMode = targetMode === 'large' ? 'sme' : 'large'
          const [local, peer] = await Promise.all([
            observeTab(host, target.tabId), verifyPeerSession(host, peerMode)
          ])
          if (!local?.ok || local.status !== 'authenticated') {
            throw new Error(local?.message || `${modeLabel(targetMode)}登录会话不可用，请检查原站登录状态。`)
          }
          if (!sameOperatorId(local.userId ?? '', tag.operatorId)) {
            throw new Error('PCT 批次对应的 EASY 账号已变化，写操作没有发送。')
          }
          if (!peer.ready) {
            if (peer.reason === 'unreachable') {
              throw new Error(`${modeLabel(peerMode)}会话核验超时（对端原站繁忙），请稍后重试。`)
            }
            throw new Error(peer.message || `${modeLabel(peerMode)}未就绪，请检查原站登录状态。`)
          }
          if (!samePctNoticeOperator({ operatorId: tag.operatorId, loginName: local.loginName }, peer)) {
            throw new Error(PCT_SAME_OPERATOR_REQUIRED)
          }
          response = await pctNoticeWal.runAction(message.payload, tag, sameAccount,
            payload => host.sendToTab(target.tabId, { type: MessageType.NoticeAction, payload }),
            (ids, targetAccounts) => verifyPctNoticeDeletion(tag, targetMode, ids, sameAccount,
              payload => host.sendToTab(target.tabId, { type: MessageType.SearchNotice, payload }), undefined, targetAccounts,
              progressId && host.publishPctDeletionProgress ? progress => host.publishPctDeletionProgress?.(progressId, progress) : undefined),
            (ids, waitForRows) => readPctReplayReceipts(ids, sameAccount,
              payload => host.sendToTab(target.tabId, { type: MessageType.NoticeAction, payload }), undefined, waitForRows),
            async ids => await sameAccount() ? readPctReplayBaseline(ids,
              payload => host.sendToTab(target.tabId, { type: MessageType.NoticeAction, payload })) : undefined,
            oaId => host.sendToTab(target.tabId, { type: MessageType.NoticeAction, payload: { action: 'getNoticeDetail', oaId } }),
            (account, identities) => readPctReplayListSuccesses(tag, targetMode, account, identities, sameAccount,
              payload => host.sendToTab(target.tabId, { type: MessageType.SearchNotice, payload })),
            host.openReplayRetryTab && (async () => {
              const fresh = await host.openReplayRetryTab!(account.origin)
              const freshAccount = async () => {
                const reply = await fresh.send({ type: MessageType.CheckSession })
                return isMessage(reply) && reply.type === MessageType.SessionResult && reply.payload.ok &&
                  reply.payload.data.status === 'authenticated' &&
                  sameOperatorId(reply.payload.data.userId ?? '', account.operatorId)
              }
              const send = (payload: NoticeActionRequest) => fresh.send({ type: MessageType.NoticeAction, payload })
              return {
                sameAccount: freshAccount,
                verify: (ids: readonly string[]) => readPctReplayReceipts(ids, freshAccount, send),
                baseline: async (ids: readonly string[]) => await freshAccount() ? readPctReplayBaseline(ids, send) : undefined,
                send, close: () => fresh.close()
              }
            }),
            (cpcAccount, identities) => readPctPendingDownloadIds(tag, targetMode, cpcAccount, identities, sameAccount,
              payload => host.sendToTab(target.tabId, { type: MessageType.SearchNotice, payload })))
        } else {
          response = await runWorkflowWrite(write, { easyOrigin: account.origin, operatorId: account.operatorId }, sameAccount, send)
        }
      } else {
        response = await send()
      }
      }
    } finally {
      bumpModeForward(host, targetMode, -1)
      activeForwards.set(host, Math.max(0, (activeForwards.get(host) ?? 0) - 1))
    }
    if (!isMessage(response) || response.type === MessageType.Workspace || response.type === MessageType.WorkspaceResult) {
      return workspaceResult({ ok: false, message: `${modeLabel(targetMode)}页面没有返回可识别的结果，请刷新该页面后再试。`, connection: host.connection.context })
    }
    return workspaceResult({ ok: true, message: '', connection: host.connection.context, forwarded: response })
  } catch (error) {
    const text = error instanceof Error ? error.message : ''
    if (/no tab with id|tab was closed|receiving end does not exist|could not establish connection/i.test(text)) {
      rememberDualTab(host, targetMode, null)
      return workspaceResult({ ok: false, message: `${modeLabel(targetMode)}标签页已关闭或失效。`, connection: host.connection.context })
    }
    return workspaceResult({ ok: false, message: text || `${modeLabel(targetMode)}请求执行失败。`, connection: host.connection.context })
  }
}

export function hasActiveForwards(host: WorkspaceHost): boolean {
  return (activeForwards.get(host) ?? 0) > 0
}

const READ_ONLY_FORWARD_TYPES = new Set<string>([
  MessageType.SearchNotice,
  MessageType.LoadNoticeInit,
  MessageType.SearchFiles,
  MessageType.SearchLimitMonitor,
  MessageType.SearchFiling,
  MessageType.SearchFee,
  MessageType.LoadDictionary,
  MessageType.ReadHagueCase,
  MessageType.ReadCaseBusFlow,
  MessageType.ReadEasyCaseAnnuity,
  MessageType.InspectFeeReduceCases,
  MessageType.ReadFeeReduceReviewers,
  MessageType.VerifyFileManage,
])

function canRecoverTransientSessionDip(
  host: WorkspaceHost,
  frozen: AccountContextSnapshot,
  messageType: string,
): boolean {
  const ctx = host.connection.context
  return (
    READ_ONLY_FORWARD_TYPES.has(messageType) &&
    ctx.easyTabId === frozen.easyTabId &&
    ctx.easyOrigin === frozen.easyOrigin &&
    ctx.connectionVersion === frozen.connectionVersion &&
    !ctx.operatorId &&
    !ctx.accountOffer
  )
}

export async function recheckBoundSession(host: WorkspaceHost, immediateRetry = false): Promise<'same' | 'changed' | 'invalid'> {
  if (host.connection.context.easyTabId == null) return 'invalid'
  const version = host.connection.context.connectionVersion
  const operator = host.connection.context.operatorId
  await readBoundSession(host, 0, false, immediateRetry)
  if (host.connection.context.accountOffer) return 'changed'
  if (host.connection.context.connectionVersion !== version) return 'changed'
  if (operator && !sameOperatorId(operator, host.connection.context.operatorId)) return 'changed'
  if (host.connection.context.sessionStatus !== 'authenticated') return 'invalid'
  return 'same'
}

export async function handleWorkspaceMessage(message: AppMessage, host: WorkspaceHost): Promise<BackgroundResponse> {
  if (message.type !== MessageType.Workspace) {
    return workspaceResult({ ok: false, message: '后台没有处理这条消息。', connection: host.connection.context })
  }
  const action = message.payload
  if (action.action === 'focus') {
    const appTab = await host.openApp()
    return workspaceResult({ ok: true, message: appTab.created ? '已打开工作台。' : '已回到已打开的工作台。', connection: host.connection.context, appTab })
  }
  if (action.action === 'checkDualSystems') {
    const [large, sme] = await Promise.all([probeSystemMode(host, 'large'), probeSystemMode(host, 'sme')])
    const writeSwitchOpen = isWriteSwitchOpen()
    const allReady = large.ready && sme.ready
    const snapshot: DualSystemStatusSnapshot = {
      checkedAt: new Date().toISOString(),
      large,
      sme,
      writeSwitchOpen,
      allReady
    }
    return workspaceResult({
      ok: allReady,
      message: allReady ? '大客户与中小客户系统均已在线。' : '部分系统未就绪，请按指引检查。',
      connection: host.connection.context,
      dualSystems: snapshot
    })
  }
  if (action.action === 'openDualLogin') {
    const allowedOrigins = originsForMode(action.mode)
    const tabs = await host.queryTabs()
    const existing = tabs.find(tab => {
      if (tab.id == null) return false
      const origin = tabOrigin(tab.url)
      return Boolean(origin && allowedOrigins.includes(origin))
    })
    if (existing?.id != null) {
      await host.focusTab(existing.id, existing.windowId)
    } else {
      await host.createTab(`${modeOrigin(action.mode)}/`)
    }
    return workspaceResult({
      ok: true,
      message: `已打开${modeLabel(action.mode)}登录页面，登录后回到工作台将自动检测。`,
      connection: host.connection.context
    })
  }
  if (action.action === 'openLogin') {
    const origin = preferredModeOrigin(customerMode(),host.connection.context.easyOrigin)
    host.connection.retarget(origin)
    const existing=(await host.queryTabs()).find(tab=>tab.id!=null&&tabOrigin(tab.url)===origin)
    if(existing?.id!=null)await host.focusTab(existing.id,existing.windowId)
    else await host.createTab(`${origin}/`)
    return workspaceResult({ ok: true, message: `已打开${modeLabel(customerMode())}登录页面。登录后回到工作台即可读取该账号。`, connection: host.connection.context })
  }
  if (action.action === 'setCustomerMode') {
    await saveCustomerMode(action.mode)
    host.connection.retarget(preferredModeOrigin(action.mode,host.connection.context.easyOrigin))
    const boundId = host.connection.context.easyTabId
    if (boundId != null && !originMatchesMode(host.connection.context.easyOrigin, action.mode)) {
      host.connection.detach(boundId)
      remember(host)
    }
    const tabs = await ensureEasySession(host)
    const account = await readAccount(host)
    if (!account) return staleResult(host)
    const connected = host.connection.context.sessionStatus === 'authenticated'
    const label = modeLabel(action.mode)
    const name = host.connection.context.displayName
    return workspaceResult({
      ok: true,
      message: connected ? `已切换到${label}${name ? `，当前是 ${name}` : '。'}` : (host.connection.context.message || `已切换到${label}。`),
      connection: host.connection.context,
      tabs,
      ...account
    })
  }
  if (action.action === 'listTabs' || action.action === 'load' || action.action === 'refreshSession' || action.action === 'recheckAccountSwitch') {
    const clearDeclined =
      action.action === 'recheckAccountSwitch' ||
      (action.action === 'load' && host.connection.context.sessionStatus !== 'authenticated')
    const hadDeclined = Boolean(clearDeclined && host.connection.declinedOperatorId)
    if (clearDeclined) {
      host.connection.declinedOperatorId = ''
    }
    const force = action.action === 'refreshSession' || action.action === 'recheckAccountSwitch' || hadDeclined
    const tabs = await ensureEasySession(host, { force })
    const account = await readAccount(host)
    if (!account) return staleResult(host)
    const connected = host.connection.context.sessionStatus === 'authenticated'
    const name = host.connection.context.displayName
    const idle = tabs.length === 0 ? '尚未连接 EASY。' : '已找到 EASY 页面，但还没有读到登录。请刷新该 EASY 页面。'
    return workspaceResult({
      ok: force ? connected : true,
      message: host.connection.context.message || (connected ? (name ? `已连接 ${name}` : '已连接到当前登录账号。') : force ? '已重新检测会话。' : idle),
      connection: host.connection.context,
      tabs,
      ...account
    })
  }
  if (action.action === 'declineAccountSwitch') {
    const offered = host.connection.context.accountOffer?.operatorId ?? ''
    if (offered) host.connection.declinedOperatorId = offered
    host.connection.context = {
      ...host.connection.context,
      operatorId: '',
      displayName: '',
      accountOffer: null,
      sessionStatus: host.connection.context.sessionStatus === 'authenticated' ? 'unauthenticated' : host.connection.context.sessionStatus,
      message: '仍留在上一位登录人的现场。换回原来的账号即可继续。'
    }
    remember(host)
    return workspaceResult({ ok: true, message: host.connection.context.message, connection: host.connection.context })
  }
  if (action.action === 'bind') {
    const tabs = await modeTabs(host)
    const chosen = tabs.find(tab => tab.id === action.tabId)
    if (!chosen) {
      return workspaceResult({ ok: false, message: '请选择一个 EASY 标签页。', connection: host.connection.context, tabs })
    }
    const begun = host.connection.beginBind(chosen)
    if (!begun.ok) return workspaceResult({ ok: false, message: begun.message, connection: host.connection.context, tabs })
    await readBoundSession(host, 0, true)
    if (host.connection.context.sessionStatus === 'authenticated') host.connection.declinedOperatorId = ''
    const account = await readAccount(host)
    if (!account) return staleResult(host)
    return workspaceResult({ ok: host.connection.context.sessionStatus === 'authenticated', message: host.connection.context.message, connection: host.connection.context, tabs, ...account })
  }
  let frozenAccount: AccountContextSnapshot | null = null
  if (action.action === 'saveCustomer' || action.action === 'deleteCustomer' || action.action === 'saveQueryTemplate' || action.action === 'deleteQueryTemplate' || action.action === 'saveRules' || action.action === 'createTaskPlan' || action.action === 'recordFileManageRun') {
    const gate = await mutationGuard(host, action.expectedScope)
    if (!gate.ok) return gate.response
    frozenAccount = gate.account
  }
  const frozenNow = (): AccountContextSnapshot => {
    if (!frozenAccount || !sameAccountContext(host.connection.context, frozenAccount)) throw new StaleContextError()
    return frozenAccount
  }
  const failWrite = async (message: string): Promise<BackgroundResponse> => {
    if (!frozenAccount || !sameAccountContext(host.connection.context, frozenAccount)) return staleResult(host)
    const account = await readAccount(host, frozenAccount)
    if (!account) return staleResult(host)
    return workspaceResult({ ok: false, message, connection: host.connection.context, ...account })
  }
  const finishWrite = async (message: string, createdTask: CreatedTaskResult | null = null): Promise<BackgroundResponse> => {
    if (!frozenAccount || !sameAccountContext(host.connection.context, frozenAccount)) return staleResult(host)
    const account = await readAccount(host, frozenAccount)
    if (!account) return staleResult(host)
    return workspaceResult({ ok: true, message, connection: host.connection.context, createdTask, ...account })
  }
  if (action.action === 'recordFileManageRun') {
    try {
      const frozen = frozenNow()
      const key = fileManageRunKey(frozen.easyOrigin, frozen.operatorId)
      await enqueueFileManageWrite(key, async () => {
        if (!sameAccountContext(host.connection.context, frozen)) throw new StaleContextError()
        const stored = await host.area.get(key)
        const next = appendFileManageRun(parseFileManageRuns(stored[key]), {
          id: crypto.randomUUID(),
          at: new Date().toISOString(),
          customerName: action.run.customerName.trim(),
          subject: action.run.subject,
          fileCount: action.run.fileCount,
          status: action.run.status,
          note: action.run.note
        })
        if (!sameAccountContext(host.connection.context, frozen)) throw new StaleContextError()
        await host.area.set({ [key]: next })
      })
      return await finishWrite('文件管理发文已记入本地记录。')
    } catch (error) {
      if (error instanceof StaleContextError) return staleResult(host)
      return await failWrite(error instanceof Error ? error.message : '本地记录没有写入。')
    }
  }
  if (action.action === 'saveCustomer') {
    try {
      const frozen = frozenNow()
      await saveCustomerAccount(host.area, frozen.easyOrigin, frozen.operatorId, action.profile, action.expectedRevision)
      await recheckTasks(host, frozen)
      return await finishWrite('客户配置已保存。名称或 EASY GUID 变化的任务会重新核验。')
    } catch (error) {
      if (error instanceof StaleContextError) return staleResult(host)
      return failWrite(error instanceof Error ? error.message : '客户没有保存。')
    }
  }
  if (action.action === 'deleteCustomer') {
    try {
      const frozen = frozenNow()
      await deleteCustomerAccount(host.area, frozen.easyOrigin, frozen.operatorId, action.id, action.expectedRevision)
      await recheckTasks(host, frozen)
      return await finishWrite('客户配置已删除。相关任务会重新核验。')
    } catch (error) {
      if (error instanceof StaleContextError) return staleResult(host)
      return failWrite(error instanceof Error ? error.message : '客户没有删除。')
    }
  }
  if (action.action === 'saveQueryTemplate') {
    try {
      const frozen = frozenNow()
      await saveQueryTemplateAccount(host.area, frozen.easyOrigin, frozen.operatorId, action.template, action.expectedVersion)
      await recheckTasks(host, frozen)
      return await finishWrite(action.template.queryType === 'FilingSearch'
        ? '递交查询模板已保存在本机。原网站没有模板功能，不会写入。'
        : '本地模板已保存。原网站历史模板没有被写入。')
    } catch (error) {
      if (error instanceof StaleContextError) return staleResult(host)
      return failWrite(error instanceof Error ? error.message : '模板没有保存。')
    }
  }
  if (action.action === 'deleteQueryTemplate') {
    try {
      const frozen = frozenNow()
      await deleteQueryTemplateAccount(host.area, frozen.easyOrigin, frozen.operatorId, action.id)
      await recheckTasks(host, frozen)
      return await finishWrite('本地模板已删除。')
    } catch (error) {
      if (error instanceof StaleContextError) return staleResult(host)
      return failWrite(error instanceof Error ? error.message : '模板没有删除。')
    }
  }
  if (action.action === 'saveRules') {
    try {
      const frozen = frozenNow()
      const checked = readMailRules(action.bundle, frozen.operatorId)
      if (!checked.writable) return failWrite(checked.warning ?? '发文配置未通过校验。')
      const outcome = await saveRuleAccount(host.area, frozen.easyOrigin, frozen.operatorId, checked.bundle, host.tasks)
      const message = outcome.pendingRevalidation
        ? '发文规则已保存。旧任务重新核验没有完成，可以单独重试，不必再次保存规则。'
        : '发文规则已保存。内容变化的旧任务会标记为过期。'
      if (!frozenAccount || !sameAccountContext(host.connection.context, frozen)) return staleResult(host)
      const account = await readAccount(host, frozen)
      if (!account) return staleResult(host)
      return workspaceResult({
        ok: true,
        message,
        connection: host.connection.context,
        rulesSaved: true,
        tasksRevalidated: outcome.tasksRevalidated,
        pendingRevalidation: outcome.pendingRevalidation,
        ...account
      })
    } catch (error) {
      if (error instanceof StaleContextError) return staleResult(host)
      return failWrite(error instanceof Error ? error.message : '规则没有保存。')
    }
  }
  if (action.action === 'createTaskPlan') {
    try {
      const frozen = frozenNow()
      const accountNow = await loadAccount(host.area, frozen.easyOrigin, frozen.operatorId)
      if (!sameAccountContext(host.connection.context, frozen)) return staleResult(host)
      if (!accountNow.rules || !host.tasks) {
        return workspaceResult({ ok: false, message: '没有可核验的发文规则，任务未保存。', connection: host.connection.context })
      }
      const resolved = await resolveSelectedFiles(action.files, frozen, { profiles: accountNow.customers })
      const task = planTrustedTask({
        origin: frozen.easyOrigin,
        operatorId: frozen.operatorId,
        files: resolved.files,
        rules: accountNow.rules,
        profiles: accountNow.customers,
        templates: accountNow.templates,
        verifiedSelection: resolved.selections
      })
      if (resolved.issue === 'MIXED_QUERY_SESSION') {
        task.issues.push({ code: 'MIXED_QUERY_SESSION', message: '所选文件不属于同一次查询运行。', itemId: '' })
        if (task.status !== 'UNKNOWN') task.status = 'BLOCKED'
      }
      if (resolved.issue === 'FILE_DATA_CONFLICT') {
        task.issues.push({ code: 'FILE_DATA_CONFLICT', message: '同一文件在查询响应中的业务字段不一致，不能进入可信计划。', itemId: '' })
        if (task.status !== 'UNKNOWN') task.status = 'BLOCKED'
      }
      if (resolved.requiresRevalidation) {
        task.issues.push({ code: 'EVIDENCE_REVALIDATION_REQUIRED', message: '查询证据需要重新核验后才能当作当前来源。', itemId: '' })
        if (task.status !== 'UNKNOWN') task.status = 'BLOCKED'
      }
      if (resolved.mismatches.length > 0) {
        task.issues.push({ code: 'FILE_FIELD_MISMATCH', message: '页面提交的文件字段与查询响应不一致，已按查询快照重建。', itemId: '' })
        if (task.status !== 'UNKNOWN') task.status = 'BLOCKED'
      }
      if (!sameAccountContext(host.connection.context, frozen)) return staleResult(host)
      const persisted = await host.tasks.save(task)
      if (!persisted.ok) {
        return workspaceResult({ ok: false, message: persisted.message, connection: host.connection.context })
      }
      if (!sameAccountContext(host.connection.context, frozen)) return staleResult(host)
      return await finishWrite(`已保存 · 任务 ${persisted.task.taskId}`, createdOf(persisted.task))
    } catch (error) {
      if (error instanceof StaleContextError) return staleResult(host)
      return workspaceResult({ ok: false, message: error instanceof Error ? error.message : '任务没有保存。', connection: host.connection.context })
    }
  }
  if (action.action === 'forward') {
    const message = action.message
    const feeSubmit = message.type === MessageType.SubmitFeeReduceFiling
    const unavailable = (message: string, pause: FeeBatchPause = 'not_sent', stale = false) => workspaceResult({
      ok: false, message, connection: host.connection.context,
      ...(stale ? { contextError: 'STALE_CONTEXT' as const } : {}),
      ...(feeSubmit ? { feeBatchPause: pause } : {})
    })
    const feeRequest = message.type === MessageType.InspectFeeReduceCases || message.type === MessageType.SubmitFeeReduceFiling
    const feeScope = feeRequest ? message.payload.expectedScope : undefined
    if (feeRequest && (action.targetMode || !feeScope || !accountScopeMatches(host.connection.context, feeScope))) {
      return unavailable('原 EASY 连接已变化，请重新连接本批次的账号。', 'not_sent', true)
    }
    if (action.message.type === MessageType.SubmitFeeReduceFiling && action.message.payload.resumeFilingId !== undefined) {
      return workspaceResult({ ok: false, message: '费减续办参数必须由 WAL 生成。', connection: host.connection.context })
    }
    const lawRequest = message.type === MessageType.ReadLawRemark || message.type === MessageType.WriteLawRemark
    const lawScope = lawRequest ? message.payload.expectedScope : undefined
    if (lawRequest) {
      if (!lawScope || action.workflowId !== LAW_REMARKS_WORKFLOW_ID ||
          (action.targetMode
            ? !originMatchesMode(lawScope.easyOrigin, action.targetMode)
            : !accountScopeMatches(host.connection.context, lawScope))) {
        return unavailable('法条备注批次的 EASY 连接已变化，请重新预检。', 'not_sent', true)
      }
    }
    if (action.targetMode) {
      return forwardToTargetMode(host, action.targetMode, action.message, action.workflowId)
    }
    const initialMailAccount = action.message.type === MessageType.SubmitLimitMail
      ? freezeAccount(host.connection.context) : null
    const workflowWrite = workflowWriteStep(action.message, false, action.workflowId)
    const initialWorkflowAccount = workflowWrite ? freezeAccount(host.connection.context) : null
    if (action.message.type === MessageType.LoadDictionary && action.message.payload.kind === 'customerList') {
      const local = await readSmeCustomerList(action.message.payload.force)
      if (local) {
        return workspaceResult({
          ok: true,
          message: '',
          connection: host.connection.context,
          forwarded: { type: MessageType.DictionaryResult, payload: local }
        })
      }
    }
    const readBurst = (action.message.type === MessageType.LookupIcFlow
      || action.message.type === MessageType.ReadHagueCase
      || action.message.type === MessageType.SearchLimitMonitor
      || action.message.type === MessageType.ReadCaseBusFlow)
      && host.connection.context.sessionStatus === 'authenticated'
      && host.connection.context.easyTabId != null
    if (!readBurst && action.message.type !== MessageType.CancelHagueRead && action.message.type !== MessageType.CheckSession && action.message.type !== MessageType.CancelSessionCheck) {
      const gate = await recheckBoundSession(host, lawRequest)
      if (gate !== 'same') {
        return unavailable(gate === 'changed' ? '会话已变化，请重新检测后再继续。' : (host.connection.context.message || '尚未确认 EASY 用户。'))
      }
    }
    const target = await boundTab(host)
    if (!target.ok) return unavailable(target.message)
    const expectedScope = feeScope ?? lawScope
    if (expectedScope && (expectedScope.easyTabId !== target.tabId || !accountScopeMatches(host.connection.context, expectedScope))) {
      return unavailable('原 EASY 连接已变化，请重新连接本批次的账号。', 'not_sent', true)
    }
    const forwardBlock = workspaceForwardBlock(action.message)
    if (forwardBlock) {
      return unavailable(forwardBlock)
    }
    let outbound = action.message
    if (outbound.type === MessageType.SubmitLimitMail || outbound.type === MessageType.SubmitFileManage) {
      const operatorId = host.connection.context.operatorId
      if (!isConfirmedOperator(operatorId)) {
        return workspaceResult({ ok: false, message: '当前登录人还没确认，没有提交。', connection: host.connection.context })
      }
      if (outbound.type === MessageType.SubmitLimitMail) {
        if (!initialMailAccount || initialMailAccount.easyTabId !== target.tabId ||
            !sameAccountContext(host.connection.context, initialMailAccount)) return staleResult(host)
        const account = await readAccount(host, initialMailAccount)
        if (!account) return staleResult(host)
        const reviewerId = account.rules?.defaultReviewer?.userId ?? ''
        if (!isConfirmedOperator(reviewerId)) {
          return workspaceResult({ ok: false, message: '还没有默认审核人。请到发文映射里设置。', connection: host.connection.context })
        }
        outbound = { ...outbound, payload: { ...outbound.payload, userId: operatorId, items: outbound.payload.items.map(item => ({ ...item, reviewerId })) } }
      } else {
        outbound = { ...outbound, payload: { ...outbound.payload, userId: operatorId } }
      }
    }
    if (action.message.type === MessageType.ExportCaseContacts) {
      const frozen = freezeAccount(host.connection.context)
      const account = frozen ? await readAccount(host, frozen) : null
      const contactBlock = caseContactExportBlock(host.connection.context.easyOrigin, account?.customers ?? [])
      if (contactBlock) return workspaceResult({ ok: false, message: contactBlock, connection: host.connection.context })
    }
    const frozen = freezeAccount(host.connection.context)
    const version = host.connection.context.connectionVersion
    let feeSent = false
    let feeConnectionLost = false
    try {
      let response: unknown
      activeForwards.set(host, (activeForwards.get(host) ?? 0) + 1)
      const forwardedCtx = extractForwardedRunContext(action.workflowId, action.telemetryContext)
      const forwardNetCtx: NetworkCorrelationContext | undefined = forwardedCtx.runContext
        ? {
            workflowId: resolveCanonicalWorkflowId(forwardedCtx.runContext.workflowId),
            runId: forwardedCtx.runContext.runId,
            traceId: forwardedCtx.runContext.traceId,
            attemptId: forwardedCtx.runContext.attemptId,
            contextSource: 'explicit',
          }
        : action.workflowId
          ? { workflowId: resolveCanonicalWorkflowId(action.workflowId), contextSource: 'explicit' }
          : undefined
      const endTabNet = bgNetContext.trackTabForward(
        target.tabId,
        forwardNetCtx ? captureNetworkObservationSnapshot(forwardNetCtx) : undefined,
      )
      try {
        const request = outbound
        const send = () => request.type === MessageType.SubmitLimitMail && initialMailAccount
          ? (host.limitMailWriteGuard ?? guardLimitMail)(
            JSON.stringify(['phase3-write', initialMailAccount.easyOrigin, initialMailAccount.operatorId.toLowerCase()]),
            request.payload.items,
            () => sameAccountContext(host.connection.context, initialMailAccount),
            () => isWriteSwitchOpen(),
            items => host.sendToTab(target.tabId, {
              type: MessageType.SubmitLimitMail,
              payload: { userId: initialMailAccount.operatorId, items },
            }),
            async (procId, caseId) => {
              const reply = await host.sendToTab(target.tabId, {
                type: MessageType.ReadCaseBusFlow,
                payload: { procId, caseId, requireProc: true },
              })
              return isMessage(reply) && reply.type === MessageType.CaseBusFlowResult && reply.payload.ok &&
                (reply.payload.data.gate === 'open' || reply.payload.data.gate === 'done')
            },
          )
          : host.sendToTab(target.tabId, stripSearchContinuation(request))
        if (request.type === MessageType.WriteLawRemark) {
          response = await runLawRemarksWrite(request.payload,
            () => accountScopeMatches(host.connection.context, request.payload.expectedScope),
            verifyReceipt => host.sendToTab(target.tabId, {
              type: MessageType.ExecuteLawRemark, payload: { ...request.payload, verifyReceipt }
            }),
            forwardedCtx.runContext,
            forwardedCtx.operationId)
        } else if (workflowWrite) {
          if (!initialWorkflowAccount || initialWorkflowAccount.easyTabId !== target.tabId ||
              !sameAccountContext(host.connection.context, initialWorkflowAccount)) return feeSubmit
            ? unavailable('原 EASY 连接已变化，请重新连接本批次的账号。', 'not_sent', true) : staleResult(host)
          response = await runWorkflowWrite(
            workflowWrite, initialWorkflowAccount,
            () => sameAccountContext(host.connection.context, initialWorkflowAccount),
            (save, progress) => {
              if (request.type !== MessageType.SubmitFeeReduceFiling) return send()
              if (!progress) throw new Error('费减 WAL 进度不可用。')
              const stillBound = () => sameAccountContext(host.connection.context, initialWorkflowAccount) && isWriteSwitchOpen()
              return withFeeReduceCheckpoint({
                account: initialWorkflowAccount, process: request.payload, progress, save,
                canWrite: async () => {
                  if (!stillBound()) {
                    feeConnectionLost = true
                    return false
                  }
                  const observed = await observeTab(host, target.tabId)
                  const valid = observed?.ok === true && observed.status === 'authenticated' &&
                    sameOperatorId(observed.userId ?? '', initialWorkflowAccount.operatorId) && stillBound()
                  feeConnectionLost ||= !valid
                  return valid
                }
              }, (walToken, resumeFilingId) => {
                feeSent = true
                return host.sendToTab(target.tabId, {
                  type: MessageType.ExecuteFeeReduceFiling,
                  payload: { ...request.payload, walToken, ...(resumeFilingId ? { resumeFilingId } : {}) }
                })
              })
            },
            forwardedCtx.runContext,
            forwardedCtx.operationId
          )
        } else {
          response = await send()
        }
      } finally {
        endTabNet()
        activeForwards.set(host, Math.max(0, (activeForwards.get(host) ?? 0) - 1))
      }
      if (frozen && !sameAccountContext(host.connection.context, frozen)) {
        if (canRecoverTransientSessionDip(host, frozen, action.message.type)) {
          await readBoundSession(host)
        }
        if (!sameAccountContext(host.connection.context, frozen)) {
          return unavailable('账号已经变化，这次查询结果已丢弃。', feeSent ? 'verify' : 'not_sent')
        }
      }
      if (!frozen && host.connection.context.connectionVersion !== version) {
        return workspaceResult({ ok: false, message: '连接已经变化，这次结果已丢弃。', connection: host.connection.context })
      }
      if (!isMessage(response) || response.type === MessageType.Workspace || response.type === MessageType.WorkspaceResult) {
        return unavailable('EASY 页面没有返回可识别的结果。请刷新这个 EASY 标签页后再试。', feeSent ? 'verify' : 'not_sent')
      }
      if (feeConnectionLost) return unavailable('EASY 账号或写开关已变化，请先恢复原连接。', feeSent ? 'verify' : 'not_sent')
      let forwarded = response
      if (frozen && action.message.type === MessageType.SearchFiles) {
        const recorded = await rememberObservedSearch(frozen, action.message, response)
        if (!sameAccountContext(host.connection.context, frozen)) {
          return workspaceResult({ ok: false, message: '账号已经变化，这次查询结果已丢弃。', connection: host.connection.context })
        }
        if (recorded) forwarded = annotateSearch(response, recorded)
      }
      if (frozen && action.message.type === MessageType.LoadDictionary && response.type === MessageType.DictionaryResult && response.payload.ok && response.payload.data.kind === 'fileType') {
        rememberFileTypeTree(frozen, response.payload.data.caseTypeId, response.payload.data.nodes)
      }
      return workspaceResult({ ok: true, message: '', connection: host.connection.context, forwarded })
    } catch (error) {
      const text = error instanceof Error ? error.message : ''
      const gone = /no tab with id|tab was closed|receiving end does not exist|could not establish connection/i.test(text)
      if (gone) {
        host.connection.detach(target.tabId)
        remember(host)
        return unavailable('绑定的 EASY 标签页已失效。', feeSent ? 'verify' : 'not_sent')
      }
      if (feeSubmit && (feeConnectionLost || !isWriteSwitchOpen() || (feeScope && !accountScopeMatches(host.connection.context, feeScope)))) {
        return unavailable(text || 'EASY 连接已中断。', feeSent ? 'verify' : 'not_sent')
      }
      return workspaceResult({ ok: false, message: text || 'EASY 页面没有执行这次查询。', connection: host.connection.context })
    }
  }
  if (action.action === 'runAcceptance') {
    const gate = await recheckBoundSession(host)
    if (gate !== 'same') {
      return workspaceResult({ ok: false, message: gate === 'changed' ? '会话已变化，请重新检测后再验收。' : (host.connection.context.message || '尚未确认 EASY 用户。'), connection: host.connection.context })
    }
    const target = await boundTab(host)
    if (!target.ok) return workspaceResult({ ok: false, message: target.message, connection: host.connection.context })
    const acceptanceContext = { caseTypeId: action.caseTypeId, mailId: action.mailId, flowType: action.flowType, expectedFields: action.expectedFields }
    const blocked = acceptanceBlockReason(action.call, acceptanceContext)
    if (blocked) {
      const row = blockedAcceptance({ origin: host.connection.context.easyOrigin, operatorId: host.connection.context.operatorId, call: action.call, reason: blocked })
      await host.evidence.saveAcceptance(row)
      return workspaceResult({
        ok: true,
        message: `${row.call} ${row.result}`,
        connection: host.connection.context,
        forwarded: { type: MessageType.AcceptanceResult, payload: { records: [row as unknown as Record<string, unknown>] } }
      })
    }
    const version = host.connection.context.connectionVersion
    let response: unknown
    try {
      response = await host.sendToTab(target.tabId, {
        type: MessageType.RunReadonlyAcceptance,
        payload: { call: action.call, expected: action.expectedFields ?? {}, caseTypeId: action.caseTypeId, mailId: action.mailId, flowType: action.flowType }
      })
      if (host.connection.context.connectionVersion !== version) {
        return workspaceResult({ ok: false, message: '连接已经变化，这次验收结果已丢弃。', connection: host.connection.context })
      }
    } catch {
      host.connection.detach(target.tabId)
      return workspaceResult({ ok: false, message: '绑定的 EASY 标签页已失效。', connection: host.connection.context })
    }
    const probe = isMessage(response) && response.type === MessageType.AcceptanceResult ? response.payload.probe : undefined
    if (!isReadonlyProbe(probe)) {
      return workspaceResult({ ok: false, message: '只读验收没有带回可复核的响应。', connection: host.connection.context })
    }
    // eslint-disable-next-line @typescript-eslint/require-await -- 存量豁免：保留 async 接口契约（Promise 返回）
    const runner = new LiveEasyAcceptanceRunner({ kind: 'live', call: async () => probe })
    const row = await runner.run({
      origin: host.connection.context.easyOrigin,
      operatorId: host.connection.context.operatorId,
      call: action.call,
      expected: action.expectedFields ?? {}
    })
    await host.evidence.saveAcceptance(row)
    return workspaceResult({
      ok: true,
      message: `${row.call} ${row.result}`,
      connection: host.connection.context,
      forwarded: { type: MessageType.AcceptanceResult, payload: { records: [row as unknown as Record<string, unknown>], probe } }
    })
  }
  return workspaceResult({ ok: false, message: '后台没有处理这条消息。', connection: host.connection.context })
}

function remember(host: WorkspaceHost): void {
  host.persist?.(host.connection.context)
}

function stillUnbound(host: WorkspaceHost, version: number): boolean {
  return host.connection.context.easyTabId == null && host.connection.context.connectionVersion === version
}

const SESSION_READ_MS = 35_000
const PROBE_SESSION_READ_MS = 8_000
const SESSION_FRESH_MS = 15_000
const sessionReads=new WeakMap<WorkspaceHost,Map<string,Promise<unknown>>>()
function readTabSession(host:WorkspaceHost,tabId:number,timeoutMs=SESSION_READ_MS):Promise<unknown>{
  let reads=sessionReads.get(host)
  if(!reads){reads=new Map();sessionReads.set(host,reads)}
  const key=`${tabId}:${host.connection.context.connectionVersion}`
  const pending=reads.get(key)
  if(pending)return pending
  const work=readTabSessionOnce(host,tabId,timeoutMs).finally(()=>reads.delete(key))
  reads.set(key,work);return work
}

/** 内容脚本没回话时不能一直等，否则后面的登录检测全部排在这一次后面。 */
function readTabSessionOnce(host: WorkspaceHost, tabId: number, timeoutMs = SESSION_READ_MS): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('登录检测超时。')), timeoutMs)
    host.sendToTab(tabId, { type: MessageType.CheckSession }).then(
      value => { clearTimeout(timer); resolve(value) },
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- 存量豁免：保留原始 rejection reason（AbortSignal/DOMException）
      error => { clearTimeout(timer); reject(error) }
    )
  })
}

/**
 * 登录人和现场主人不是同一位时先挂起，不写入新身份。
 * 返回 true 表示这一次没有接上，调用方不要再 beginBind。
 */
function holdForeignLogin(host: WorkspaceHost, tabId: number, userId: string, displayName: string, origin?: string): boolean {
  const targetOrigin = origin || host.connection.context.easyOrigin
  const previous = host.connection.lastOperatorFor(targetOrigin)
  if (resumeLoginChoice(previous.operatorId, userId) !== 'ask') return false
  if (sameOperatorId(host.connection.declinedOperatorFor(targetOrigin), userId)) {
    if (host.connection.context.sessionStatus === 'authenticated' || host.connection.context.accountOffer) {
      host.connection.context = {
        ...host.connection.context,
        easyOrigin: targetOrigin,
        lastOperatorId: previous.operatorId,
        lastDisplayName: previous.displayName,
        operatorId: '',
        displayName: '',
        accountOffer: null,
        sessionStatus: 'unauthenticated',
        message: '仍留在上一位登录人的现场。换回原来的账号即可继续。'
      }
      remember(host)
    }
    return true
  }
  const offer = host.connection.context.accountOffer
  if (offer && sameOperatorId(offer.operatorId, userId) && offer.tabId === tabId) return true
  host.connection.context = {
    ...host.connection.context,
    easyOrigin: targetOrigin,
    lastOperatorId: previous.operatorId,
    lastDisplayName: previous.displayName,
    operatorId: '',
    displayName: '',
    accountOffer: {
      operatorId: userId,
      displayName: displayName.trim().slice(0, 80),
      tabId
    },
    sessionStatus: 'unauthenticated',
    lastCheckedAt: new Date().toISOString(),
    message: '登录人和现场不是同一位。'
  }
  remember(host)
  return true
}

async function observeTab(host: WorkspaceHost, tabId: number, timeoutMs = SESSION_READ_MS): Promise<SessionObservation | null> {
  try {
    const response = await readTabSession(host, tabId, timeoutMs)
    if (!isMessage(response) || response.type !== MessageType.SessionResult) {
      return { ok: false, message: '无法读取该标签页的登录状态。' }
    }
    if (!response.payload.ok) {
      if (response.payload.error.code === 'REQUEST_ABORTED') return null
      return {
        ok: false,
        status: response.payload.error.code === 'SESSION_EXPIRED' ? 'expired' : 'error',
        message: response.payload.error.message
      }
    }
    return {
      ok: true,
      status: response.payload.data.status,
      userId: response.payload.data.userId,
      loginName: response.payload.data.loginName,
      displayName: response.payload.data.displayName,
      deptId: response.payload.data.deptId,
      deptName: response.payload.data.deptName,
      deptFullName: response.payload.data.deptFullName,
      roleNames: response.payload.data.roleNames,
      checkedAt: response.payload.data.checkedAt,
      message: response.payload.data.message
    }
  } catch {
    return null
  }
}

async function modeTabs(host: WorkspaceHost): Promise<EasyTabCandidate[]> {
  const tabs = host.connection.list(await host.queryTabs())
  return tabs.filter(tab => originMatchesMode(tab.origin))
}

function isBoundSessionFresh(host: WorkspaceHost, tabs: readonly EasyTabCandidate[]): boolean {
  const ctx = host.connection.context
  if (ctx.sessionStatus !== 'authenticated' || ctx.easyTabId == null) return false
  if (!tabs.some(tab => tab.id === ctx.easyTabId)) return false
  if (!isConfirmedOperator(ctx.operatorId)) return false
  const checkedMs = Date.parse(ctx.lastCheckedAt)
  if (!Number.isFinite(checkedMs)) return false
  const age = Date.now() - checkedMs
  return age >= 0 && age < SESSION_FRESH_MS
}

/** 工作台打开时跟随已经登录的 EASY 标签页。多个不同账号时不代为选择。 */
async function ensureEasySession(host: WorkspaceHost, options?: { force?: boolean }): Promise<EasyTabCandidate[]> {
  const tabs = await modeTabs(host)
  if (!options?.force && isBoundSessionFresh(host, tabs)) return tabs
  const boundId = host.connection.context.easyTabId
  if (boundId != null) {
    if (tabs.some(tab => tab.id === boundId)) {
      await readBoundSession(host)
      if (host.connection.context.sessionStatus === 'authenticated' || host.connection.context.accountOffer) return tabs
      // 超时、失效、读失败都不要停在旧绑定上。接着看现在到底是谁登录。
      host.connection.detach(boundId)
      remember(host)
    } else {
      host.connection.detach(boundId)
      remember(host)
    }
  }
  const version = host.connection.context.connectionVersion
  const results = await Promise.all(
    tabs.map(async tab => ({ tab, observation: await observeTab(host, tab.id, PROBE_SESSION_READ_MS) }))
  )
  if (!stillUnbound(host, version)) return modeTabs(host)
  const seen = results.filter(
    (item): item is { tab: EasyTabCandidate; observation: SessionObservation } => item.observation !== null
  )
  const loggedIn = seen.filter(item => item.observation.ok && item.observation.status === 'authenticated' && item.observation.userId && isConfirmedOperator(item.observation.userId))
  const operators = new Set(loggedIn.map(item => item.observation.userId))
  if (operators.size === 1 && loggedIn[0]) {
    const found = loggedIn[0]
    const userId = found.observation.userId ?? ''
    if (holdForeignLogin(host, found.tab.id, userId, found.observation.displayName ?? '', found.tab.origin)) return tabs
    const begun = host.connection.beginBind(found.tab)
    if (begun.ok) {
      host.connection.applySession(found.observation, host.connection.context.connectionVersion)
      host.connection.declinedOperatorId = ''
      if (loggedIn.length > 1) host.connection.context = { ...host.connection.context, message: '已连接到当前登录账号。' }
      remember(host)
    }
    return tabs
  }
  if (operators.size > 1) {
    host.connection.context = { ...host.connection.context, message: '发现多个已登录账号，请选择要连接的标签页。' }
    remember(host)
    return tabs
  }
  if (tabs.length === 1 && seen[0]) {
    const begun = host.connection.beginBind(seen[0].tab)
    if (begun.ok) {
      host.connection.applySession(seen[0].observation, host.connection.context.connectionVersion)
      remember(host)
    }
    return tabs
  }
  if (tabs.length > 0) {
    host.connection.context = {
      ...host.connection.context,
      message: seen.length === 0 ? '找到 EASY 页面，但还读不到登录状态。请刷新该页面后再检测。' : '这些 EASY 页面都没有已登录账号。'
    }
    remember(host)
  } else if (host.connection.context.easyTabId == null) {
    const label = modeLabel(customerMode())
    const origin = preferredModeOrigin(customerMode(),host.connection.context.easyOrigin)
    host.connection.context = {
      ...host.connection.context,
      easyOrigin: origin,
      message: `尚未连接${label}。请先打开并登录 ${origin}/ 。`
    }
    remember(host)
  }
  return tabs
}

/** 服务工作线程被浏览器停掉后重新醒来时调用。候选标签还在就重读登录，不在就再找已打开的 EASY 页。 */
export async function resumeEasySession(host: WorkspaceHost): Promise<void> {
  await ensureEasySession(host)
  host.persist?.(host.connection.context)
}

async function readBoundSession(host: WorkspaceHost, attempt = 0, adoptForeign = false, immediateRetry = false): Promise<void> {
  const target = await boundTab(host)
  if (!target.ok) return
  const version = host.connection.context.connectionVersion
  const tabId = target.tabId
  const previous = host.connection.context.operatorId || host.connection.context.lastOperatorId
  const retry = async (): Promise<void> => {
    if (attempt >= 2 || host.connection.context.easyTabId !== tabId) return
    if (!immediateRetry) await new Promise(resolve => setTimeout(resolve, 250))
    if (host.connection.context.easyTabId !== tabId) return
    await readBoundSession(host, attempt + 1, adoptForeign, immediateRetry)
  }
  try {
    const response = await readTabSession(host, tabId)
    if (host.connection.context.easyTabId !== tabId) return
    if (host.connection.context.connectionVersion !== version) {
      await retry()
      return
    }
    if (!isMessage(response) || response.type !== MessageType.SessionResult) {
      host.connection.applySession({ ok: false, message: '无法读取该标签页的登录状态。' }, version)
      remember(host)
      return
    }
    if (!response.payload.ok) {
      if (response.payload.error.code === 'REQUEST_ABORTED') return
      // 瞬时失败（超时、网络、网关）不是掉登录：已连接就保持现状，只把这次检测当成没读到。明确的登录失效才改状态。
      if (response.payload.error.code !== 'SESSION_EXPIRED' && host.connection.context.sessionStatus === 'authenticated') return
      if (response.payload.error.code === 'SESSION_EXPIRED' && host.connection.context.sessionStatus === 'authenticated' && attempt === 0) {
        await retry()
        return
      }
      host.connection.applySession({
        ok: false,
        status: response.payload.error.code === 'SESSION_EXPIRED' ? 'expired' : 'error',
        message: response.payload.error.message
      }, version)
      remember(host)
      return
    }
    const data = response.payload.data
    if (
      host.connection.context.sessionStatus === 'authenticated' &&
      attempt === 0 &&
      (data.status === 'expired' || data.status === 'unauthenticated')
    ) {
      await retry()
      return
    }
    if (!adoptForeign && data.status === 'authenticated' && data.userId && holdForeignLogin(host, tabId, data.userId, data.displayName ?? '', host.connection.context.easyOrigin)) return
    host.connection.applySession({
      ok: true,
      status: data.status,
      userId: data.userId,
      loginName: data.loginName,
      displayName: data.displayName,
      deptId: data.deptId,
      deptName: data.deptName,
      deptFullName: data.deptFullName,
      roleNames: data.roleNames,
      checkedAt: data.checkedAt,
      message: data.message
    }, version)
    if (host.connection.context.sessionStatus === 'authenticated') host.connection.declinedOperatorId = ''
    if (previous && host.connection.context.operatorId && !sameOperatorId(previous, host.connection.context.operatorId)) {
      host.connection.context = { ...host.connection.context, message: '已切换到当前标签页的登录用户。' }
    }
    remember(host)
  } catch {
    if (host.connection.context.easyTabId !== tabId) return
    if (attempt < 2) {
      await retry()
      return
    }
    if (host.connection.context.connectionVersion !== version) return
    host.connection.context = {
      ...host.connection.context,
      operatorId: '',
      displayName: '',
      sessionStatus: 'pending',
      message: '已找到 EASY 页面，但还没有读到登录。请刷新该页面。'
    }
    remember(host)
  }
}

export async function openWorkspaceTab(tabs: BrowserTabRef[], appUrl: string, focus: (id: number, windowId?: number) => Promise<void>, create: () => Promise<number>): Promise<{ tabId: number; created: boolean }> {
  const choice = chooseAppTab(tabs, appUrl)
  if (choice.action === 'focus') {
    const tab = tabs.find(item => item.id === choice.id)
    await focus(choice.id, tab?.windowId)
    return { tabId: choice.id, created: false }
  }
  return { tabId: await create(), created: true }
}

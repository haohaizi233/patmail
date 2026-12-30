import { handleDocumentExport } from './document-export'
import { handleHagueSessionMessage, keepHagueSessionAlive } from './hague-session'
import { handleHagueDraftMessage } from './hague-draft'
import { handleHagueHttp } from './hague-http'
import { handleCnipaSessionMessage } from './cnipa-session'
import { handleCnipaHttpMessage } from './cnipa-http'
import { indexedTransactionStore, ExecutionLedger } from '../automation/ledger'
import { IndexedTaskStore } from '../automation/indexed-store'
import { IndexedEvidenceStore, MemoryEvidenceStore } from '../automation/evidence-store'
import { handleAuthorityMessage } from './authority'
import { deliverAgentAnswer, handleAgentChat } from './agent'
import { scopeExtensionPageMessage } from './scope'
import { EasyConnectionController, sameConnectionSnapshot, tabOrigin, type ConnectionSnapshot } from '../shared/connection'
import { handleWorkspaceMessage, hasActiveForwards, openWorkspaceTab, recheckBoundSession, resumeEasySession, type WorkspaceHost } from './workspace'
import { isRecord } from '../shared/guards'
import { PCT_DELETION_PROGRESS_CHANNEL } from '../shared/pct-notice-run'
import { browserDownloadName } from '../shared/download-file-name'
import { prepareForwardedSearch } from '../api/message-guards'
import { downloadFilesRequestIssue, isMessage, MessageType, type AppMessage, type BackgroundResponse } from '../shared/message'
import { prepareApiDocs } from '../agent/rag-store'
import { hydrateWriteSwitch, isWriteSwitchOpen, watchWriteSwitch } from '../settings/write-switch'
import { customerMode, hydrateCustomerMode, preferredModeOrigin, originMatchesMode, watchCustomerMode } from '../settings/customer-mode'
import { LocalStreamDownloads } from './stream-download'
import { trustedOrigin } from '../api/config'
import { dispatchRecoveryRequest, handleRecoveryMessage } from './recovery'
import { startDesktopBridge } from '../../../patmail-desktop-manager/extension_bridge/native-bridge.js'
import { handleFeeReduceCheckpoint } from './fee-reduce-checkpoint'
import { BrowserStreamDownloads } from './browser-download'
import { createBrowserDownloadStore } from '../browser-download/store'
import { type BrowserFileReply } from '../browser-download/types'
import { createNativeDownloadTarget, type NativeFetchEvent } from './native-download-target'
import { NATIVE_NAVIGATION_CHANNEL } from '../browser-download/native-navigation'
import { handleEasyPageWorld } from './easy-page-world'
import { EASY_PAGE_WORLD_CHANNEL } from '../shared/easy-page-world'
import { createGeelyAutomationHandler } from './geely-proposal-page-world'
import { GEELY_AUTOMATION_CHANNEL } from '../shared/geely-proposal-channel'
import { createCmbAutomationHandler } from './cmb-transfer-page-world'
import { CMB_AUTOMATION_CHANNEL } from '../shared/cmb-transfer-channel'
import { createTclAutomationHandler } from './tcl-transfer-page-world'
import { TCL_AUTOMATION_CHANNEL } from '../shared/tcl-transfer-channel'
import { createEasyFileStatusHandler } from './easy-file-status-page-world'
import { EASY_FILE_STATUS_CHANNEL } from '../shared/easy-file-status-channel'
import { createMideaAutomationHandler } from './midea-oa-page-world'
import { MIDEA_AUTOMATION_CHANNEL } from '../shared/midea-oa-channel'
import { createQihu360AutomationHandler } from './qihu360-automation'
import { createQihu360ProposalAutomationHandler } from './qihu360-proposal-page-world'
import { QIHU360_PROPOSAL_CHANNEL } from '../shared/qihu360-proposal-channel'
import { flushPendingTelemetryIdentity, syncTelemetryIdentityFromConnection } from '../telemetry/core/runtime-singleton'
import { createYunnanGridProposalAutomationHandler } from './yunnan-grid-proposal-page-world'
import { YUNNAN_GRID_PROPOSAL_CHANNEL } from '../shared/yunnan-grid-proposal-channel'
import { createPublicationIntakeHandler } from './publication-intake-page-world'
import { PUBLICATION_INTAKE_CHANNEL } from '../shared/publication-intake-channel'
import { createPublicationEasyHandler, isPublicationEasyAction } from './publication-easy-page-world'
import { handleJihuaMessage } from './jihua-page-world'
import { CALL_CHANNEL, createBackgroundMessageRegistry, RESULT_CHANNEL } from './message-registry'
import { getBundledMeasurementCatalogIdentity } from '../telemetry/measurement/bundled-catalog-identity'
import type { EventCatalogBinding } from '../telemetry/contracts/events'
import { ACTIVITY_PORT_NAME, getPluginActivityCoordinator } from '../activity'
import {
  DEFAULT_REMOTE_SYNC_POLICY,
  DEFAULT_TELEMETRY_FALLBACK_SERVER_URL,
  DEFAULT_TELEMETRY_SERVER_URL,
  DownloadReceiptCoordinator,
  REMOTE_SYNC_POLL_ALARM,
  REMOTE_SYNC_RECHECK_ALARM,
  RemoteSyncCommandPoller,
  TELEMETRY_RECEIPT_CHECK_ALARM,
  TELEMETRY_POLICY_REFRESH_ALARM,
  TELEMETRY_RETRY_ALARM,
  TELEMETRY_SYNC_ALARM,
  autoEnrollInstallation,
  bgNetContext,
  bootstrapTelemetryRuntime,
  buildNetworkTelemetryEvent,
  captureNetworkObservationSnapshot,
  createExcludedTelemetryOriginsTracker,
  createSwObservedExecuteScript,
  createTelemetryAlarmCoordinator,
  emitSwNetworkObservations,
  enrollInstallation,
  ensureTelemetryPolicyRefreshAlarm,
  ensureTelemetrySyncAlarm,
  extractAndStripTelemetryContext,
  getActorSnapshotForEpoch,
  getEffectiveTelemetryPermissions,
  getNetworkObserverStats,
  getTelemetryClient,
  getTelemetryPolicyManager,
  getTelemetryScheduler,
  getTelemetryHealthSnapshot,
  getTelemetryStore,
  ingestContentNetworkBatch,
  installNetworkTelemetryObserver,
  installSwExecuteScriptObserver,
  isBeforeLastActorSwitch,
  isNetworkTelemetryEnabled,
  isWithinSyncWindow,
  loadTelemetryConfig,
  loadTelemetryCredential,
  normalizeNetworkObservation,
  publishTelemetryScopeEpoch,
  recordNetworkObserverStat,
  refreshTelemetrySchedulerConfig,
  reportWorkflowCatalogIfChanged,
  resolveCanonicalWorkflowId,
  saveTelemetryConfig,
  saveTelemetryCredential,
  scheduleTelemetryRetryAlarm,
  setSwExcludedOriginsProvider,
  stopTelemetryForOrgSwitch,
  testTelemetryConnection,
  type TelemetryEventInput,
  type TelemetryScopeEpochSnapshot,
} from '../telemetry'

/**
 * Runtime failover for built-in telemetry endpoint: tries primary HTTPS first,
 * falls back to the configured backup endpoint if unreachable/TLS-blocked, and
 * automatically upgrades back to primary once it becomes reachable again.
 * Never overrides custom URLs explicitly configured by an admin or tests.
 */
async function ensureReachableTelemetryEndpoint(installationId: string, currentUrl: string): Promise<string> {
  if (
    !DEFAULT_TELEMETRY_SERVER_URL ||
    !DEFAULT_TELEMETRY_FALLBACK_SERVER_URL ||
    DEFAULT_TELEMETRY_FALLBACK_SERVER_URL === DEFAULT_TELEMETRY_SERVER_URL
  ) {
    return currentUrl
  }
  const normalizedCurrent = currentUrl.trim().replace(/\/+$/, '')
  if (
    normalizedCurrent &&
    normalizedCurrent !== DEFAULT_TELEMETRY_SERVER_URL &&
    normalizedCurrent !== DEFAULT_TELEMETRY_FALLBACK_SERVER_URL
  ) {
    return currentUrl
  }
  const primaryProbe = await testTelemetryConnection(DEFAULT_TELEMETRY_SERVER_URL)
  if (primaryProbe.ok) {
    if (normalizedCurrent !== DEFAULT_TELEMETRY_SERVER_URL) {
      await saveTelemetryConfig({ installationId, serverBaseUrl: DEFAULT_TELEMETRY_SERVER_URL })
    }
    return DEFAULT_TELEMETRY_SERVER_URL
  }
  const fallbackProbe = await testTelemetryConnection(DEFAULT_TELEMETRY_FALLBACK_SERVER_URL)
  if (fallbackProbe.ok) {
    if (normalizedCurrent !== DEFAULT_TELEMETRY_FALLBACK_SERVER_URL) {
      await saveTelemetryConfig({ installationId, serverBaseUrl: DEFAULT_TELEMETRY_FALLBACK_SERVER_URL })
    }
    return DEFAULT_TELEMETRY_FALLBACK_SERVER_URL
  }
  return currentUrl
}

const streamDownloads = new LocalStreamDownloads(chrome.downloads)
let legacyStreamsUsed = false
const nativeTarget = createNativeDownloadTarget({ openNavigation: (url, request) => new Promise<void>((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('下载工作台没有响应，缓存仍保留。')), 15_000)
  chrome.runtime.sendMessage({ channel: NATIVE_NAVIGATION_CHANNEL, url, taskId: request.taskId, targetId: request.targetId, owner: request.owner }, (response: BrowserFileReply | undefined) => {
    clearTimeout(timer)
    const error = chrome.runtime.lastError?.message
    if (error || !response || !response.ok) reject(new Error(response && !response.ok ? response.error : '请保持下载工作台打开，再继续下载。'))
    else resolve()
  })
}) })
const workerScope = globalThis as unknown as {
  clients: { claim(): Promise<void> }
  addEventListener(type: 'fetch', listener: (event: NativeFetchEvent) => void): void
  addEventListener(type: 'activate', listener: (event: { waitUntil(promise: Promise<void>): void }) => void): void
}
workerScope.addEventListener('fetch', event => { nativeTarget.handleFetch(event) })
workerScope.addEventListener('activate', event => { event.waitUntil(workerScope.clients.claim()) })
// eslint-disable-next-line @typescript-eslint/unbound-method -- 存量豁免：保留原型方法引用
const browserDownloads = new BrowserStreamDownloads(createBrowserDownloadStore(), nativeTarget.host, nativeTarget.status)
const documentDownloads = new BrowserStreamDownloads(createBrowserDownloadStore(), request => nativeTarget.host(request), targetId => nativeTarget.status(targetId))

watchWriteSwitch()
// 扩展 Service Worker 不能用顶层 await，否则 Chrome 直接拒绝启动，工具栏点击没有监听。
void hydrateWriteSwitch()
void hydrateCustomerMode()
void prepareApiDocs()

const swExcludedTelemetryTracker = createExcludedTelemetryOriginsTracker()
const swExcludedTelemetryOrigins = swExcludedTelemetryTracker.getOrigins()
setSwExcludedOriginsProvider(() => swExcludedTelemetryTracker.getOrigins())
installNetworkTelemetryObserver({
  transportPrefix: 'sw',
  isEnabled: isNetworkTelemetryEnabled,
  getExcludedOrigins: () => swExcludedTelemetryTracker.getOrigins(),
  getContext: () => captureNetworkObservationSnapshot(bgNetContext.getUnambiguousSwContext()),
  onRecord: (obs, ctx) => emitSwNetworkObservations([obs], ctx),
})
installSwExecuteScriptObserver()

const geelyExec = createSwObservedExecuteScript(GEELY_AUTOMATION_CHANNEL)
const cmbExec = createSwObservedExecuteScript(CMB_AUTOMATION_CHANNEL)
const tclExec = createSwObservedExecuteScript(TCL_AUTOMATION_CHANNEL)
const pubIntakeExec = createSwObservedExecuteScript(PUBLICATION_INTAKE_CHANNEL)
const easyFileStatusExec = createSwObservedExecuteScript(EASY_FILE_STATUS_CHANNEL)
const mideaExec = createSwObservedExecuteScript(MIDEA_AUTOMATION_CHANNEL)
const qihu360ProposalExec = createSwObservedExecuteScript(QIHU360_PROPOSAL_CHANNEL)
const yunnanGridExec = createSwObservedExecuteScript(YUNNAN_GRID_PROPOSAL_CHANNEL)
const easyPageWorldExec = createSwObservedExecuteScript(EASY_PAGE_WORLD_CHANNEL)

const ownerId = globalThis.crypto.randomUUID()
const transactions = indexedTransactionStore()
const ledger = transactions ? new ExecutionLedger(transactions, ownerId) : null
let activeRequests = 0
let activityRevision = 0
const tasks = globalThis.indexedDB ? new IndexedTaskStore(globalThis.indexedDB) : null
const evidence = globalThis.indexedDB ? new IndexedEvidenceStore(globalThis.indexedDB) : new MemoryEvidenceStore()
const activityCoordinator = getPluginActivityCoordinator()
let telemetryAuthPausedFlag = false
activityCoordinator.configure({
  getUnresolvedCount: async () => {
    const unresolved = ledger ? await ledger.unresolvedCount().catch(() => 0) : 0
    return (
      unresolved +
      browserDownloads.activeCount() +
      documentDownloads.activeCount() +
      streamDownloads.activeCount()
    )
  },
  isPolicyEligible: () => {
    const pol = getTelemetryPolicyManager().current()
    return Boolean(pol.remoteSync?.enabled && pol.sync.enabled)
  },
  isAuthPaused: () => telemetryAuthPausedFlag,
})
void activityCoordinator.hydrateAndRecover()
const connection = new EasyConnectionController()
const handleGeelyAutomation = createGeelyAutomationHandler({
  extensionId: chrome.runtime.id,
  journal: dispatchRecoveryRequest,
  getConnectionContext: () => connection.context,
  isWriteSwitchOpen,
  allowsEasyOrigin: origin => Boolean(trustedOrigin(origin)) && originMatchesMode(origin),
  queryTabs: () => chrome.tabs.query({}),
  getTab: tabId => chrome.tabs.get(tabId),
  warmEasySession,
  focusTab: async tabId => {
    const tab = await chrome.tabs.update(tabId, { active: true })
    if (tab?.windowId != null) {
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => undefined)
    }
  },
  executeScript: injection => geelyExec(injection),
})
const handleCmbAutomation = createCmbAutomationHandler({
  extensionId: chrome.runtime.id,
  journal: dispatchRecoveryRequest,
  getConnectionContext: () => connection.context,
  isWriteSwitchOpen,
  allowsEasyOrigin: origin => Boolean(trustedOrigin(origin)) && originMatchesMode(origin),
  warmEasySession,
  focusTab: async tabId => {
    const tab = await chrome.tabs.update(tabId, { active: true })
    if (tab?.windowId != null) {
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => undefined)
    }
  },
  executeScript: injection => cmbExec(injection),
})
const handleTclAutomation = createTclAutomationHandler({
  extensionId: chrome.runtime.id,
  journal: dispatchRecoveryRequest,
  getConnectionContext: () => connection.context,
  isWriteSwitchOpen,
  allowsEasyOrigin: origin => Boolean(trustedOrigin(origin)) && originMatchesMode(origin),
  warmEasySession,
  queryTabs: info => chrome.tabs.query(info),
  createTab: props => chrome.tabs.create(props),
  focusTab: async tabId => {
    const tab = await chrome.tabs.update(tabId, { active: true })
    if (tab?.windowId != null) {
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => undefined)
    }
  },
  executeScript: injection => tclExec(injection),
})
const handlePublicationIntakeExmail = createPublicationIntakeHandler({
  extensionId: chrome.runtime.id,
  queryTabs: () => chrome.tabs.query({}),
  getTab: tabId => chrome.tabs.get(tabId),
  executeScript: injection => pubIntakeExec(injection),
})
const handlePublicationIntakeEasy = createPublicationEasyHandler({
  extensionId: chrome.runtime.id,
  journal: dispatchRecoveryRequest,
  isWriteSwitchOpen,
  allowsEasyOrigin: origin => Boolean(trustedOrigin(origin)),
  queryTabs: () => chrome.tabs.query({}),
  executeScript: injection => pubIntakeExec(injection),
})
const handleEasyFileStatus = createEasyFileStatusHandler({
  extensionId: chrome.runtime.id,
  journal: dispatchRecoveryRequest,
  getConnectionContext: () => connection.context,
  isWriteSwitchOpen,
  allowsEasyOrigin: origin => Boolean(trustedOrigin(origin)) && originMatchesMode(origin),
  warmEasySession,
  executeScript: injection => easyFileStatusExec(injection),
})
const handleMideaAutomation = createMideaAutomationHandler({
  extensionId: chrome.runtime.id,
  journal: dispatchRecoveryRequest,
  isWriteSwitchOpen,
  getEasyOrigin: () => connection.context.easyOrigin,
  queryTabs: () => chrome.tabs.query({}),
  getTab: tabId => chrome.tabs.get(tabId),
  createTab: url => chrome.tabs.create({ url, active: true }),
  focusTab: async tabId => {
    const updated = await chrome.tabs.update(tabId, { active: true })
    if (updated?.windowId !== undefined) {
      await chrome.windows.update(updated.windowId, { focused: true }).catch(() => undefined)
    }
  },
  executeScript: injection => mideaExec(injection),
})
const handleQihu360Automation = createQihu360AutomationHandler({
  extensionId: chrome.runtime.id,
  journal: dispatchRecoveryRequest,
  getOperatorId: () => connection.context.operatorId,
  isWriteSwitchOpen,
})
const handleQihu360ProposalAutomation = createQihu360ProposalAutomationHandler({
  extensionId: chrome.runtime.id,
  journal: dispatchRecoveryRequest,
  getConnectionContext: () => connection.context,
  isWriteSwitchOpen,
  allowsEasyOrigin: origin => Boolean(trustedOrigin(origin)) && originMatchesMode(origin),
  warmEasySession,
  focusTab: async tabId => {
    const tab = await chrome.tabs.update(tabId, { active: true })
    if (tab?.windowId != null) {
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => undefined)
    }
  },
  executeScript: injection => qihu360ProposalExec(injection),
})
const handleYunnanGridProposalAutomation = createYunnanGridProposalAutomationHandler({
  extensionId: chrome.runtime.id,
  journal: dispatchRecoveryRequest,
  getConnectionContext: () => connection.context,
  isWriteSwitchOpen,
  allowsEasyOrigin: origin => Boolean(trustedOrigin(origin)) && originMatchesMode(origin),
  warmEasySession,
  focusTab: async tabId => {
    const tab = await chrome.tabs.update(tabId, { active: true })
    if (tab?.windowId != null) {
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => undefined)
    }
  },
  executeScript: injection => yunnanGridExec(injection),
})
const CONNECTION_SNAPSHOT = 'patmail.connection.snapshot.v1'
let persistedSnapshot: ConnectionSnapshot | null = null
let connectionRestored = false

function persistConnection(): void {
  if (!connectionRestored) return
  void syncTelemetryIdentityFromConnection(connection.context)
  const next = connection.snapshot()
  if (sameConnectionSnapshot(persistedSnapshot, next)) return
  persistedSnapshot = next
  void chrome.storage.local.set({ [CONNECTION_SNAPSHOT]: next })
  if (connection.context.sessionStatus === 'authenticated' && connection.context.operatorId) {
    const owner = JSON.stringify([connection.context.easyOrigin, connection.context.operatorId])
    browserDownloads.revokeOtherOwners(owner)
    if (legacyStreamsUsed) streamDownloads.revokeOtherOwners(owner)
  } else if (['expired', 'unauthenticated'].includes(connection.context.sessionStatus)) {
    browserDownloads.revokeOtherOwners('')
    if (legacyStreamsUsed) streamDownloads.revokeOtherOwners('')
  }
}

let warming: Promise<void> | null = null
let warmedAt = 0

const reinjected = new Map<number,Promise<void>>()

async function sendToTab(tabId: number, message: AppMessage): Promise<unknown> {
  const version=connection.context.connectionVersion
  const rawSwCtx = bgNetContext.getUnambiguousSwContext()
  const endTabWindow = bgNetContext.trackTabForward(
    tabId,
    rawSwCtx ? captureNetworkObservationSnapshot(rawSwCtx) : undefined,
  )
  try {
    return await chrome.tabs.sendMessage(tabId, message)
  } catch (error) {
    if (message.type === MessageType.SubmitLimitMail || message.type === MessageType.SubmitFileManage) throw error
    const text = error instanceof Error ? error.message : String(error)
    if (!/Receiving end does not exist|Could not establish connection/i.test(text) || !chrome.scripting?.executeScript) throw error
    let injection=reinjected.get(tabId)
    if(!injection){injection=chrome.scripting.executeScript({target:{tabId},files:['content.js']}).then(()=>{});reinjected.set(tabId,injection)}
    try{await injection}finally{if(reinjected.get(tabId)===injection)reinjected.delete(tabId)}
    if(connection.context.connectionVersion!==version)throw new Error('重连期间账号或页面已变化，请按当前账号重新发起操作。')
    return chrome.tabs.sendMessage(tabId, message)
  } finally {
    endTabWindow()
  }
}

const replayRetryTabs = new Set<number>()

async function openReplayRetryTab(origin: string) {
  const { id } = await chrome.tabs.create({ url: 'about:blank', active: false })
  if (id == null) throw new Error('无法打开二次分析临时页。')
  replayRetryTabs.add(id)
  const close = async () => {
    await chrome.tabs.remove(id).catch(() => undefined)
    replayRetryTabs.delete(id)
  }
  try {
    await chrome.tabs.update(id, { url: `${origin}/` })
    for (const deadline = Date.now() + 20_000; Date.now() < deadline;) {
      const tab = await chrome.tabs.get(id)
      if (tab.status === 'complete' && tabOrigin(tab.url) === origin) {
        const frame = await chrome.webNavigation.getFrame({ tabId: id, frameId: 0 })
        if (frame?.documentId && tabOrigin(frame.url) === origin) {
          const documentId = frame.documentId
          return {
            send: async (message: AppMessage): Promise<unknown> => {
              const rawSwCtx = bgNetContext.getUnambiguousSwContext()
              const endTabWindow = bgNetContext.trackTabForward(
                id,
                rawSwCtx ? captureNetworkObservationSnapshot(rawSwCtx) : undefined,
              )
              try {
                const reply: unknown = await chrome.tabs.sendMessage(id, message, { documentId })
                return reply
              } finally {
                endTabWindow()
              }
            },
            close
          }
        }
      }
      await new Promise(resolve => setTimeout(resolve, 250))
    }
    throw new Error('二次分析临时页加载超时。')
  } catch (error) {
    await close()
    throw error
  }
}

const host: WorkspaceHost = {
  connection,
  area: chrome.storage.local,
  tasks,
  evidence,
  queryTabs: async () => (await chrome.tabs.query({})).filter(tab => tab.id == null || !replayRetryTabs.has(tab.id)),
  getTab: (tabId) => chrome.tabs.get(tabId),
  createTab: async (url) => { await chrome.tabs.create({ url, active: true }) },
  focusTab: async (tabId, windowId) => {
    await chrome.tabs.update(tabId, { active: true })
    if (windowId != null) await chrome.windows.update(windowId, { focused: true })
  },
  openApp: async () => {
    const appUrl = chrome.runtime.getURL('app.html')
    const tabs = await chrome.tabs.query({})
    // eslint-disable-next-line @typescript-eslint/unbound-method -- 存量豁免：保留原型方法引用
    return openWorkspaceTab(tabs, appUrl, host.focusTab, async () => {
      const created = await chrome.tabs.create({ url: appUrl, active: true })
      if (created.id == null) throw new Error('没有打开工作台。')
      return created.id
    })
  },
  sendToTab,
  openReplayRetryTab,
  publishPctDeletionProgress: (id, progress) => {
    try {
      chrome.runtime.sendMessage({ channel: PCT_DELETION_PROGRESS_CHANNEL, id, progress }, () => { void chrome.runtime.lastError })
    } catch { /* 工作台已离开，回查仍由 WAL 处理。 */ }
  },
  persist: persistConnection
}

function alignToMode(): void {
  connection.retarget(preferredModeOrigin(customerMode(),connection.context.easyOrigin))
  const tabId = connection.context.easyTabId
  if (tabId != null && !originMatchesMode(connection.context.easyOrigin)) connection.detach(tabId)
}

function warmEasySession(): Promise<void> {
  if (!connectionRestored) return connectionReady
  if (warming) return warming
  if (connection.context.sessionStatus === 'authenticated' && Date.now() - warmedAt < 1500) return Promise.resolve()
  warming = resumeEasySession(host).finally(() => {
    warming = null
    warmedAt = Date.now()
  })
  return warming
}

/** 先把上次的标签页捡回来，再向页面重读登录。这条完成前不回答工作台，避免把空连接当成没登录。 */
const connectionReady = (async () => {
  try {
    await Promise.all([hydrateCustomerMode(), hydrateWriteSwitch()])
    const stored = await chrome.storage.local.get(CONNECTION_SNAPSHOT)
    connection.restoreCandidate(stored[CONNECTION_SNAPSHOT])
    alignToMode()
    persistedSnapshot = connection.snapshot()
  } catch { /* 没有存过连接 */ }
  connectionRestored = true
  await warmEasySession()
})()

chrome.tabs.onRemoved.addListener((tabId) => {
  streamDownloads.cancelTab(tabId)
  browserDownloads.cancelTab(tabId); documentDownloads.cancelTab(tabId)
  reinjected.delete(tabId)
  bgNetContext.forgetTab(tabId)
  connection.detach(tabId)
  persistConnection()
})
// tabs.loading也会因EASY内部mframe加载而出现；只有真正顶层导航才销毁来源文档。
chrome.webNavigation?.onBeforeNavigate.addListener(({ tabId, frameId,url }) => {
  if (frameId === 0) {
    streamDownloads.cancelTab(tabId); browserDownloads.cancelTab(tabId); documentDownloads.cancelTab(tabId)
    reinjected.delete(tabId)
    connection.observeNavigation(tabId,url)
    if(connection.context.easyTabId===tabId&&!originMatchesMode(connection.context.easyOrigin))connection.detach(tabId)
    persistConnection()
  }
})
let sessionReadTimer: ReturnType<typeof setTimeout> | undefined

function scheduleSessionRead(tabId: number): void {
  if (sessionReadTimer != null) clearTimeout(sessionReadTimer)
  sessionReadTimer = setTimeout(() => {
    sessionReadTimer = undefined
    if (connection.context.easyTabId !== tabId || connection.context.sessionStatus === 'authenticated') return
    void recheckBoundSession(host).finally(() => persistConnection())
  }, 400)
}

chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (replayRetryTabs.has(tabId)) return
  if (info.url && tabOrigin(info.url)!==connection.context.easyOrigin) {
    connection.observeNavigation(tabId, info.url ?? tab.url)
    if (connection.context.easyTabId === tabId && !originMatchesMode(connection.context.easyOrigin)) {
      connection.detach(tabId)
      connection.context = { ...connection.context, message: '这个页面不属于当前客户系统。' }
    }
    persistConnection()
  }
  if (connection.context.easyTabId === tabId && connection.context.sessionStatus === 'pending') {
    scheduleSessionRead(tabId)
  }
  const opened = tabOrigin(info.url ?? tab.url)
  if (opened && originMatchesMode(opened) && connection.context.sessionStatus !== 'authenticated') {
    void warmEasySession()
  }
})
watchCustomerMode(() => {
  alignToMode()
  persistConnection()
  void warmEasySession()
})
chrome.action.onClicked.addListener(() => { void host.openApp() })

function formatInvalidMessage(message: unknown): BackgroundResponse {
  const type = message && typeof message === 'object' && 'type' in message ? String((message as { type?: unknown }).type) : '未知'
  const inner = message && typeof message === 'object' && 'payload' in message
    && (message as { payload?: { action?: unknown; message?: { type?: unknown } } }).payload?.action === 'forward'
    // eslint-disable-next-line @typescript-eslint/no-base-to-string -- 存量豁免：外部数据宽松 String() 兜底，保留既有校验行为
    ? String((message as { payload?: { message?: { type?: unknown } } }).payload?.message?.type ?? '')
    : ''
  const envelope = isRecord(message) && isRecord(message.payload) ? message.payload : undefined
  const downloadPayload = type === MessageType.DownloadFiles ? envelope
    : inner === MessageType.DownloadFiles && isRecord(envelope?.message) ? envelope.message.payload : undefined
  if (type === MessageType.DownloadFiles || inner === MessageType.DownloadFiles) {
    const issue = downloadFilesRequestIssue(downloadPayload)
    if (issue) return { type: MessageType.Error, payload: { message: `下载尚未启动：${issue}` } }
  }
  return { type: MessageType.Error, payload: { message: `后台没有接住${inner ? `转发 ${inner}` : type}。请在扩展管理页重新加载后再试。` } }
}

const downloadReceiptCoordinator = new DownloadReceiptCoordinator({
  emit: event => {
    getTelemetryClient('background').emit(event)
  },
  storageGet: key =>
    typeof chrome !== 'undefined' && chrome.storage?.local
      ? chrome.storage.local.get(key)
      : Promise.resolve({}),
  storageSet: items =>
    typeof chrome !== 'undefined' && chrome.storage?.local
      ? chrome.storage.local.set(items)
      : Promise.resolve(),
  searchDownloads: query =>
    typeof chrome !== 'undefined' && chrome.downloads?.search
      ? chrome.downloads.search(query)
      : Promise.resolve([]),
  onScheduleCheck: nextCheckAtMs => {
    if (typeof chrome === 'undefined' || !chrome.alarms) return
    if (nextCheckAtMs === null) {
      void chrome.alarms.clear(TELEMETRY_RECEIPT_CHECK_ALARM)
      return
    }
    const when = Math.max(Date.now() + 1000, nextCheckAtMs)
    void chrome.alarms.create(TELEMETRY_RECEIPT_CHECK_ALARM, { when })
  },
})
const trackedDownloads = new Map<number, { url: string; startedAtMs: number; ctx?: ReturnType<typeof captureNetworkObservationSnapshot> }>()
if (typeof chrome !== 'undefined' && chrome.downloads?.onCreated) {
  chrome.downloads.onCreated.addListener(item => {
    try {
      const url = typeof item.finalUrl === 'string' && item.finalUrl ? item.finalUrl : typeof item.url === 'string' ? item.url : ''
      if (!url || !/^https?:\/\//i.test(url)) return
      const initiatedBySelf = item.byExtensionId === chrome.runtime.id
      const rawCtx = bgNetContext.getUnambiguousSwContext()
      if (!initiatedBySelf && !rawCtx) return
      const ctx = captureNetworkObservationSnapshot(rawCtx)
      if (trackedDownloads.size >= 500) {
        const oldest = trackedDownloads.keys().next().value
        if (oldest !== undefined) trackedDownloads.delete(oldest)
      }
      trackedDownloads.set(item.id, { url, startedAtMs: Date.now(), ctx })
    } catch {
      // Ignore
    }
  })
}
if (typeof chrome !== 'undefined' && chrome.downloads?.onChanged) {
  chrome.downloads.onChanged.addListener(delta => {
    const nextState = delta.state?.current
    if (nextState === 'complete' || nextState === 'interrupted') {
      const info = trackedDownloads.get(delta.id)
      if (info) {
        trackedDownloads.delete(delta.id)
        const norm = normalizeNetworkObservation(
          {
            method: 'GET',
            url: info.url,
            status: nextState === 'complete' ? 200 : null,
            durationMs: Math.max(0, Date.now() - info.startedAtMs),
            startedAtMs: info.startedAtMs,
            errorKind: nextState === 'interrupted' ? 'aborted' : null,
            errorCode: nextState === 'interrupted' ? delta.error?.current || 'DOWNLOAD_INTERRUPTED' : undefined,
            transport: 'chrome-download',
          },
          swExcludedTelemetryOrigins,
        )
        if (norm) getTelemetryClient('background').emit(buildNetworkTelemetryEvent(norm, 'background', info.ctx))
      }
    }
    if (nextState === 'complete') {
      void downloadReceiptCoordinator.applyByDownloadId(delta.id, 'download_completed')
    } else if (nextState === 'interrupted') {
      void downloadReceiptCoordinator.applyByDownloadId(
        delta.id,
        'download_interrupted',
        delta.error?.current || 'DOWNLOAD_INTERRUPTED',
      )
    }
  })
}

const remoteSyncPoller = new RemoteSyncCommandPoller({
  store: getTelemetryStore(),
  scheduler: getTelemetryScheduler(),
  activityCoordinator,
  getRemotePolicy: () => getTelemetryPolicyManager().current().remoteSync ?? DEFAULT_REMOTE_SYNC_POLICY,
  getServerBaseUrl: async () => (await loadTelemetryConfig()).serverBaseUrl,
  getAuthToken: () => loadTelemetryCredential(),
  getAckRetentionMs: () => getTelemetryScheduler().getPolicy().ackRetentionMs,
  canPollNetwork: async () => {
    const perms = await getEffectiveTelemetryPermissions()
    return perms.canUpload
  },
  isNaturalWindowActive: () => isWithinSyncWindow(Date.now(), getTelemetryScheduler().getPolicy()).inWindow,
})
remoteSyncPoller.attachToActivityAndPolicy(getTelemetryPolicyManager())
let lastActiveRemoteCheckAtMs = 0

async function buildRemoteSyncStatus() {
  const remoteState = await getTelemetryStore().getRemoteCommandState().catch(() => null)
  const remotePolicy = getTelemetryPolicyManager().current().remoteSync ?? DEFAULT_REMOTE_SYNC_POLICY
  return {
    enabled: remotePolicy.enabled,
    pollIntervalMinutes: remotePolicy.pollIntervalMinutes,
    lastSuccessfulPollAtMs: remoteState?.lastSuccessfulPollAtMs ?? null,
    nextPollAtMs: remoteState?.nextPollAtMs ?? null,
    hasActiveCommand: Boolean(remoteState?.activeCommand),
    activeCommandType: remoteState?.activeCommand?.type ?? null,
    lastCompletedSummary: remoteState?.lastCompletedSummary ?? null,
  }
}

const messageRegistry = createBackgroundMessageRegistry({
  extensionId: chrome.runtime.id,
  extensionOrigin: chrome.runtime.getURL(''),
  connectionReady,
  getConnectionContext: () => connection.context,
  warmEasySession,
  recheckBoundSession: () => recheckBoundSession(host),
  agentChat: payload => handleAgentChat(payload, host),
  workspace: message => handleWorkspaceMessage(message, host),
  saveDownload: async payload => {
    const downloads = chrome.downloads
    if (!downloads?.download) {
      return { type: MessageType.Error, payload: { message: '扩展缺「下载」权限：到 chrome://extensions 给 PatMail 点一次「重新加载」后再试。' } }
    }
    try {
      const options: chrome.downloads.DownloadOptions = payload.fileName
        ? { url: payload.url, filename: payload.fileName, saveAs: false }
        : { url: payload.url, saveAs: false }
      const downloadId = await downloads.download(options)
      return { type: MessageType.SaveDownloadResult, payload: { ok: true, fileName: payload.fileName, downloadId } }
    } catch (error: unknown) {
      return { type: MessageType.Error, payload: { message: error instanceof Error ? error.message : '浏览器没有接住这次下载。' } }
    }
  },
  queryDownloadState: async downloadId => {
    const downloads = chrome.downloads
    if (!downloads?.search) {
      return { type: MessageType.Error, payload: { message: '扩展缺「下载」权限，读不到下载状态。' } }
    }
    try {
      const items = await downloads.search({ id: downloadId })
      const item = items[0]
      if (!item) return { type: MessageType.Error, payload: { message: '没有在浏览器下载记录里找到这个任务。' } }
      const receivedBytes = Number.isSafeInteger(item.bytesReceived) && item.bytesReceived >= 0 ? item.bytesReceived : 0
      const totalBytes = Number.isSafeInteger(item.totalBytes) && item.totalBytes > 0 ? item.totalBytes : null
      const state = item.state === 'complete' ? 'complete' : item.state === 'interrupted' ? 'interrupted' : 'inProgress'
      const fileName = state === 'complete' ? browserDownloadName(item.filename) : undefined
      return {
        type: MessageType.DownloadStateResult,
        payload: { ok: true, state, receivedBytes, totalBytes, ...(fileName ? { fileName } : {}), ...(item.error ? { error: String(item.error).slice(0, 200) } : {}) }
      }
    } catch (error: unknown) {
      return { type: MessageType.Error, payload: { message: error instanceof Error ? error.message : '浏览器没有回报下载状态。' } }
    }
  },
  notifyTabPause: async (tabId: number, message: AppMessage) => { await chrome.tabs.sendMessage(tabId, message) },
  streamDownloads,
  browserDownloads,
  markLegacyStreamsUsed: () => { legacyStreamsUsed = true },
  scopeExtensionPageMessage,
  handleAuthority: (scoped, ctx) => handleAuthorityMessage(scoped, {
    ledger,
    tasks,
    evidence,
    account: {
      easyOrigin: ctx.easyOrigin,
      operatorId: ctx.operatorId,
      ...(ctx.easyTabId == null ? {} : { easyTabId: ctx.easyTabId, connectionVersion: ctx.connectionVersion })
    }
  }),
  handleRecovery: (message, sender, respond, context) =>
    handleFeeReduceCheckpoint(message, sender, respond) || handleRecoveryMessage(message, sender, respond, context),
  handleDocumentExport: (message, sender) =>
    activityCoordinator.withBackgroundOperation('batch_export', `doc_export_${Date.now()}`, () =>
      handleDocumentExport(message, sender, documentDownloads),
    ),
  handleHagueHttp,
  handleHagueDraft: handleHagueDraftMessage,
  handleHagueSession: handleHagueSessionMessage,
  handleCnipaSession: handleCnipaSessionMessage,
  handleCnipaHttp: handleCnipaHttpMessage,
  handleJihua: handleJihuaMessage,
  handleGeelyAutomation,
  handleCmbAutomation,
  handleTclAutomation,
  handleEasyFileStatus,
  handleMideaAutomation,
  handleQihu360Automation,
  handleQihu360ProposalAutomation,
  handleYunnanGridProposalAutomation,
  handlePublicationIntakeAutomation: (message, sender) => {
    const action = typeof message.action === 'string' ? message.action : ''
    return isPublicationEasyAction(action)
      ? handlePublicationIntakeEasy(message, sender)
      : handlePublicationIntakeExmail(message, sender)
  },
  handleTelemetry: async (message, sender) => {
    if (sender.id !== chrome.runtime.id) return { ok: false, error: 'forbidden' }
    const action = typeof message.action === 'string' ? message.action : ''
    const client = getTelemetryClient('background')
    const scheduler = getTelemetryScheduler()
    if (action === 'health') {
      const health = await client.getHealth()
      const config = await loadTelemetryConfig(health.installationId)
      const runtimeHealth = await getTelemetryHealthSnapshot()
      const remoteSyncStatus = await buildRemoteSyncStatus()
      return {
        ok: true,
        ...runtimeHealth,
        health,
        activitySnapshot: activityCoordinator.getSnapshot(),
        remoteSyncStatus,
        config: {
          serverBaseUrl: config.serverBaseUrl,
          enrollmentStatus: config.enrollmentStatus,
          organizationId: config.organizationId,
          departmentId: config.departmentId,
          enabled: config.enabled,
        },
      }
    }
    if (action === 'check-remote-sync') {
      const manual = message.manual === true
      const nowMs = Date.now()
      const cooldownMs = manual ? 3_000 : 30_000
      if (nowMs - lastActiveRemoteCheckAtMs < cooldownMs) {
        return {
          ok: true,
          throttled: true,
          result: { action: 'skipped_not_due', httpClaimRequests: 0 },
          remoteSyncStatus: await buildRemoteSyncStatus(),
        }
      }
      lastActiveRemoteCheckAtMs = nowMs
      await bootstrapTelemetryRuntime().catch(() => undefined)
      const perms = await getEffectiveTelemetryPermissions().catch(() => null)
      if (perms?.canRefreshPolicy) {
        await getTelemetryPolicyManager().refresh().catch(() => undefined)
      }
      await refreshTelemetrySchedulerConfig().catch(() => undefined)
      if (connection.context.sessionStatus === 'authenticated') {
        void flushPendingTelemetryIdentity()
      }
      const result = await remoteSyncPoller.tick({ forceCheck: true, bypassGrace: manual })
      return {
        ok: true,
        result,
        remoteSyncStatus: await buildRemoteSyncStatus(),
      }
    }
    if (action === 'activity-diagnostics') {
      return { ok: true, ...activityCoordinator.getDiagnostics() }
    }
    if (action === 'configure') {
      const serverBaseUrl = typeof message.serverBaseUrl === 'string' ? message.serverBaseUrl : ''
      const enabled = typeof message.enabled === 'boolean' ? message.enabled : true
      const cfg = await saveTelemetryConfig({ serverBaseUrl, enabled })
      await refreshTelemetrySchedulerConfig()
      return { ok: true, config: { serverBaseUrl: cfg.serverBaseUrl, enrollmentStatus: cfg.enrollmentStatus, enabled: cfg.enabled } }
    }
    if (action === 'test-connection') {
      const requested = typeof message.serverBaseUrl === 'string' ? message.serverBaseUrl.trim().replace(/\/+$/, '') : ''
      const primaryRes = await testTelemetryConnection(requested)
      if (
        !primaryRes.ok &&
        DEFAULT_TELEMETRY_SERVER_URL &&
        DEFAULT_TELEMETRY_FALLBACK_SERVER_URL &&
        DEFAULT_TELEMETRY_FALLBACK_SERVER_URL !== DEFAULT_TELEMETRY_SERVER_URL &&
        (!requested || requested === DEFAULT_TELEMETRY_SERVER_URL)
      ) {
        const fallbackRes = await testTelemetryConnection(DEFAULT_TELEMETRY_FALLBACK_SERVER_URL)
        if (fallbackRes.ok) {
          const health = await client.getHealth()
          await saveTelemetryConfig({ installationId: health.installationId, serverBaseUrl: DEFAULT_TELEMETRY_FALLBACK_SERVER_URL })
          await refreshTelemetrySchedulerConfig()
          return { ...fallbackRes, fallbackActive: true }
        }
      }
      return primaryRes
    }
    if (action === 'enroll') {
      const serverBaseUrl = typeof message.serverBaseUrl === 'string' ? message.serverBaseUrl : ''
      const enrollmentToken = typeof message.enrollmentToken === 'string' ? message.enrollmentToken : ''
      const health = await client.getHealth()
      const res = await enrollInstallation({
        serverBaseUrl,
        installationId: health.installationId,
        enrollmentToken,
        extensionVersion: client.getRelease().extensionVersion,
        compatibilityTarget: client.getRelease().compatibilityTarget,
        store: getTelemetryStore(),
        onBeforeOrgSwitch: stopTelemetryForOrgSwitch,
      })
      if (res.ok) {
        await refreshTelemetrySchedulerConfig()
        await syncTelemetryIdentityFromConnection(connection.context)
        void remoteSyncPoller.ensureAlarms().catch(() => undefined)
        void remoteSyncPoller.tick({ forceCheck: true }).catch(() => undefined)
      }
      return res.ok
        ? {
            ok: true,
            config: {
              serverBaseUrl: res.config.serverBaseUrl,
              enrollmentStatus: res.config.enrollmentStatus,
              organizationId: res.config.organizationId,
              departmentId: res.config.departmentId,
            },
          }
        : res
    }
    if (action === 'sync') {
      const health = await client.getHealth()
      const initialCfg = await loadTelemetryConfig(health.installationId)
      const activeUrl = await ensureReachableTelemetryEndpoint(health.installationId, initialCfg.serverBaseUrl)
      const cfg = activeUrl !== initialCfg.serverBaseUrl ? await loadTelemetryConfig(health.installationId) : initialCfg
      const perms = await getEffectiveTelemetryPermissions()
      if (
        cfg.serverBaseUrl &&
        perms.canAutoEnroll &&
        (cfg.enrollmentStatus === 'unenrolled' || cfg.enrollmentStatus === 'expired' || !(await loadTelemetryCredential()))
      ) {
        const enrolled = await autoEnrollInstallation({
          serverBaseUrl: cfg.serverBaseUrl,
          installationId: health.installationId,
          extensionVersion: client.getRelease().extensionVersion,
          compatibilityTarget: client.getRelease().compatibilityTarget,
          store: getTelemetryStore(),
          onBeforeOrgSwitch: stopTelemetryForOrgSwitch,
        })
        if (enrolled.ok) {
          await syncTelemetryIdentityFromConnection(connection.context)
        }
      }
      if (connection.context.sessionStatus === 'authenticated') {
        await syncTelemetryIdentityFromConnection(connection.context)
      }
      await refreshTelemetrySchedulerConfig()
      let result = await scheduler.runSync('manual')
      if (result.status === 'paused_auth' && cfg.serverBaseUrl && perms.canAutoEnroll) {
        await saveTelemetryCredential(null)
        const reEnrolled = await autoEnrollInstallation({
          serverBaseUrl: cfg.serverBaseUrl,
          installationId: health.installationId,
          extensionVersion: client.getRelease().extensionVersion,
          compatibilityTarget: client.getRelease().compatibilityTarget,
          store: getTelemetryStore(),
          onBeforeOrgSwitch: stopTelemetryForOrgSwitch,
        })
        if (reEnrolled.ok) {
          await syncTelemetryIdentityFromConnection(connection.context)
          await refreshTelemetrySchedulerConfig()
          result = await scheduler.runSync('manual')
        }
      }
      return { ok: true, ...result }
    }
    if (action === 'refreshPolicy') {
      const perms = await getEffectiveTelemetryPermissions()
      if (!perms.canRefreshPolicy) return { ok: false, error: 'policy_refresh_not_permitted' }
      const res = await getTelemetryPolicyManager().refresh()
      await refreshTelemetrySchedulerConfig()
      return { ok: true, ...res }
    }
    if (action === 'track-download-receipt' && isRecord(message.receipt)) {
      const r = message.receipt
      const downloadId = typeof r.downloadId === 'number' && Number.isInteger(r.downloadId) && r.downloadId > 0 ? r.downloadId : undefined
      const operationId = typeof r.operationId === 'string' && r.operationId.trim() ? r.operationId.trim().slice(0, 96) : undefined
      const runId = typeof r.runId === 'string' && r.runId.trim() ? r.runId.trim().slice(0, 96) : undefined
      const traceId = typeof r.traceId === 'string' && r.traceId.trim() ? r.traceId.trim().slice(0, 96) : undefined
      const workflowId = typeof r.workflowId === 'string' && r.workflowId.trim() ? r.workflowId.trim().slice(0, 80) : undefined
      const metricId = typeof r.metricId === 'string' && r.metricId.trim() ? r.metricId.trim().slice(0, 64) : undefined
      const businessUnit = typeof r.businessUnit === 'string' && r.businessUnit.trim() ? r.businessUnit.trim().slice(0, 64) : undefined
      const measurementVersion = typeof r.measurementVersion === 'number' && Number.isInteger(r.measurementVersion) && r.measurementVersion >= 1 ? r.measurementVersion : 1
      const state = r.state === 'generated' ? 'generated' : 'download_started'
      if (!downloadId || !operationId || !runId || !traceId || !workflowId || !metricId || !businessUnit) {
        return { ok: false, error: 'invalid_download_receipt_payload' }
      }
      // R902: Capture trusted catalog binding from background runtime (never trust arbitrary page-supplied digest).
      let catalogBinding: EventCatalogBinding
      try {
        const meta = getBundledMeasurementCatalogIdentity(client.getRelease().extensionVersion)
        catalogBinding = {
          state: 'known',
          ref: {
            schemaVersion: meta.schemaVersion,
            catalogVersion: meta.catalogVersion,
            catalogDigest: meta.catalogDigest,
            extensionVersion: meta.extensionVersion,
          },
          capturedAtMs: Date.now(),
        }
      } catch {
        catalogBinding = {
          state: 'capture_unavailable',
          reason: 'background_receipt_catalog_unavailable',
          capturedAtMs: Date.now(),
        }
      }
      await downloadReceiptCoordinator.registerPending({
        operationId,
        runId,
        traceId,
        workflowId,
        metricId,
        businessUnit,
        measurementVersion,
        catalogBinding,
        ...(catalogBinding.state === 'known' && catalogBinding.ref ? { catalogRef: catalogBinding.ref } : {}),
        downloadId,
        state,
      })
      const reconcile = await downloadReceiptCoordinator.reconcilePending()
      return { ok: true, pendingCount: downloadReceiptCoordinator.getPendingCount(), ...reconcile }
    }
    if (action === 'reevaluate-quarantined') {
      const store = getTelemetryStore()
      const dryRun = Boolean(message.dryRun)
      const workflowIds = Array.isArray(message.workflowIds)
        ? message.workflowIds.filter((v): v is string => typeof v === 'string')
        : undefined
      const errorCodes = Array.isArray(message.errorCodes)
        ? message.errorCodes.filter((v): v is string => typeof v === 'string')
        : undefined
      const result = await store.reevaluateQuarantinedEvents({ dryRun, workflowIds, errorCodes })
      return { ok: true, ...result }
    }
    if (action === 'network-stats') {
      return { ok: true, stats: getNetworkObserverStats() }
    }
    if (action === 'get-scope-epoch') {
      const readiness = await bootstrapTelemetryRuntime()
      const authScope = await getTelemetryStore().hydrateAuthoritativeScope().catch(() => null)
      if (!authScope || readiness.state === 'degraded') {
        return { ok: false, error: 'scope_unavailable' }
      }
      const cfg = await loadTelemetryConfig().catch(() => null)
      const localEnabled = Boolean(cfg ? cfg.enabled && cfg.collectionEnabled !== false : false)
      const policyReady =
        readiness.policyLoaded &&
        readiness.policyCacheStatus !== 'invalid' &&
        readiness.policyCacheStatus !== 'storage_unavailable'
      const remoteEnabled = policyReady && isNetworkTelemetryEnabled()
      const scopeEpoch: TelemetryScopeEpochSnapshot = {
        scopeRef: authScope.scopeRef,
        enrollmentGeneration: authScope.enrollmentGeneration,
        switching: authScope.switching,
        actorEpoch: authScope.actorEpoch,
        policyReady,
        ...(policyReady ? { policyNetworkEnabled: remoteEnabled } : {}),
      }
      await publishTelemetryScopeEpoch(scopeEpoch)
      return { ok: true, scopeEpoch, localEnabled, remoteEnabled }
    }
    if (action === 'emit-network-batch' && Array.isArray(message.records)) {
      recordNetworkObserverStat('contentBatchesReceived')
      const res = await ingestContentNetworkBatch(message.records, sender.tab?.id, {
        ensureRuntimeReady: async () => {
          const readiness = await bootstrapTelemetryRuntime()
          return readiness.collectionReadiness === 'ready'
        },
        hydrateAuthoritativeScope: () => getTelemetryStore().hydrateAuthoritativeScope().catch(() => null),
        isCollectionAllowed: () => isNetworkTelemetryEnabled(),
        matchTabContext: (tId, startedAt) => bgNetContext.matchTabContext(tId, startedAt),
        resolveWorkflowId: rawId => resolveCanonicalWorkflowId(rawId),
        captureSnapshot: baseCtx => captureNetworkObservationSnapshot(baseCtx),
        isBeforeLastActorSwitch: startedAt => isBeforeLastActorSwitch(startedAt),
        getActorForEpoch: epoch => getActorSnapshotForEpoch(epoch),
        excludedOrigins: swExcludedTelemetryOrigins,
        emit: ev => client.emit(ev),
      })
      return { ok: true, ...res }
    }
    if (action === 'emit' && isRecord(message.event)) {
      client.emit(message.event as unknown as TelemetryEventInput)
      return { ok: true }
    }
    return { ok: false, error: 'unknown_telemetry_action' }
  },
  handleActivity: (message, sender) =>
    activityCoordinator.handleBridgeMessage(message, sender, chrome.runtime.id),
  handleEasyPageWorld: (message, sender) => handleEasyPageWorld(message, sender, {
    extensionId: chrome.runtime.id,
    allowsOrigin: origin => Boolean(trustedOrigin(origin)) && originMatchesMode(origin),
    executeScript: injection => easyPageWorldExec(injection)
  })
})

/** 页面和后台用长连接。查询过程中还会调用 EASY 页面，不能占用一次性消息口。 */
async function dispatchExtensionMessage(message: unknown, sender: chrome.runtime.MessageSender): Promise<BackgroundResponse> {
  await connectionReady
  prepareForwardedSearch(message)
  if (!isMessage(message)) return formatInvalidMessage(message)
  return messageRegistry.dispatchAppMessage(message, sender)
}

function publish(response: BackgroundResponse, requestId: string | null, sendResponse: (value: BackgroundResponse) => void): void {
  try { sendResponse(response) } catch { /* 原来的消息口已经关掉 */ }
  if (!requestId) return
  try {
    chrome.runtime.sendMessage({ channel: RESULT_CHANNEL, id: requestId, body: response }, () => {
      void chrome.runtime.lastError
    })
  } catch { /* 页面已经离开 */ }
}

/** 每 20 秒碰一次扩展接口，空闲计时就不会到 30 秒。知易通或工作台还开着时，后台不会被睡过去。 */
const HEARTBEAT_MS = 20_000
function beat(): void {
  void chrome.runtime.getPlatformInfo()
}
beat()
void keepHagueSessionAlive()
setInterval(beat, HEARTBEAT_MS)
if (chrome.alarms) {
  let telemetrySyncBusy = false
  const runCoordinatedTelemetryAlarm = (trigger: 'scheduled' | 'retry'): void => {
    if (telemetrySyncBusy) return
    telemetrySyncBusy = true
    void (async () => {
      try {
        const client = getTelemetryClient('background')
        const health = await client.getHealth()
        const initialCfg = await loadTelemetryConfig(health.installationId)
        const activeUrl = await ensureReachableTelemetryEndpoint(health.installationId, initialCfg.serverBaseUrl)
        const cfg = activeUrl !== initialCfg.serverBaseUrl ? await loadTelemetryConfig(health.installationId) : initialCfg
        const perms = await getEffectiveTelemetryPermissions()
        if (!perms.canUpload && !perms.canAutoEnroll && !perms.canRefreshPolicy) return
        if (
          cfg.serverBaseUrl &&
          perms.canAutoEnroll &&
          (cfg.enrollmentStatus === 'unenrolled' || cfg.enrollmentStatus === 'expired' || !(await loadTelemetryCredential()))
        ) {
          const enrolled = await autoEnrollInstallation({
            serverBaseUrl: cfg.serverBaseUrl,
            installationId: health.installationId,
            extensionVersion: client.getRelease().extensionVersion,
            compatibilityTarget: client.getRelease().compatibilityTarget,
            store: getTelemetryStore(),
            onBeforeOrgSwitch: stopTelemetryForOrgSwitch,
          })
          if (enrolled.ok) {
            await syncTelemetryIdentityFromConnection(connection.context)
          }
        }
        const refreshedPerms = await getEffectiveTelemetryPermissions()
        if (refreshedPerms.canRefreshPolicy) {
          await getTelemetryPolicyManager().refresh()
        }
        if (refreshedPerms.canReportCatalog) {
          await reportWorkflowCatalogIfChanged()
        }
        if (connection.context.sessionStatus === 'authenticated') {
          await syncTelemetryIdentityFromConnection(connection.context)
        }
        await refreshTelemetrySchedulerConfig()
        const syncResult = await getTelemetryScheduler().runCoordinatedSync(trigger)
        telemetryAuthPausedFlag = syncResult.status === 'paused_auth'
        if (syncResult.status === 'paused_auth' && cfg.serverBaseUrl && refreshedPerms.canAutoEnroll) {
          await saveTelemetryCredential(null)
          const reEnrolled = await autoEnrollInstallation({
            serverBaseUrl: cfg.serverBaseUrl,
            installationId: health.installationId,
            extensionVersion: client.getRelease().extensionVersion,
            compatibilityTarget: client.getRelease().compatibilityTarget,
            store: getTelemetryStore(),
            onBeforeOrgSwitch: stopTelemetryForOrgSwitch,
          })
          if (reEnrolled.ok) {
            await syncTelemetryIdentityFromConnection(connection.context)
            await refreshTelemetrySchedulerConfig()
            const retryRes = await getTelemetryScheduler().runCoordinatedSync(trigger)
            telemetryAuthPausedFlag = retryRes.status === 'paused_auth'
          }
        }
      } finally {
        telemetrySyncBusy = false
      }
    })()
  }
  const runControlPlanePolicyRefresh = () => {
    void (async () => {
      try {
        const perms = await getEffectiveTelemetryPermissions()
        if (!perms.canRefreshPolicy && !perms.canReportCatalog) return
        if (perms.canRefreshPolicy) {
          await getTelemetryPolicyManager().refresh()
        }
        if (perms.canReportCatalog) {
          await reportWorkflowCatalogIfChanged()
        }
        await refreshTelemetrySchedulerConfig()
        if (getTelemetryPolicyManager().current().remoteSync?.enabled) {
          void remoteSyncPoller.tick().catch(() => undefined)
        }
      } catch {
        // Offline-first: control plane failure never interrupts business execution.
      }
    })()
  }
  const handleTelemetryAlarm = createTelemetryAlarmCoordinator({
    onPolicyRefreshAlarm: () => runControlPlanePolicyRefresh(),
    onSyncAlarm: trigger => runCoordinatedTelemetryAlarm(trigger),
    onReceiptCheckAlarm: async () => {
      await downloadReceiptCoordinator.hydrate()
      await downloadReceiptCoordinator.reconcilePending()
    },
    onRemoteSyncPollAlarm: async () => {
      await bootstrapTelemetryRuntime().catch(() => undefined)
      await refreshTelemetrySchedulerConfig().catch(() => undefined)
      if (connection.context.sessionStatus === 'authenticated') {
        void flushPendingTelemetryIdentity()
      }
      await remoteSyncPoller.tick()
    },
    onRemoteSyncRecheckAlarm: async () => {
      await bootstrapTelemetryRuntime().catch(() => undefined)
      await refreshTelemetrySchedulerConfig().catch(() => undefined)
      if (connection.context.sessionStatus === 'authenticated') {
        void flushPendingTelemetryIdentity()
      }
      await remoteSyncPoller.tick()
    },
  })
  chrome.alarms.onAlarm.addListener(alarm => {
    if (
      alarm.name === TELEMETRY_POLICY_REFRESH_ALARM ||
      alarm.name === TELEMETRY_SYNC_ALARM ||
      alarm.name === TELEMETRY_RETRY_ALARM ||
      alarm.name === TELEMETRY_RECEIPT_CHECK_ALARM ||
      alarm.name === REMOTE_SYNC_POLL_ALARM ||
      alarm.name === REMOTE_SYNC_RECHECK_ALARM
    ) {
      void handleTelemetryAlarm(alarm.name)
      return
    }
    if (alarm.name !== 'patmail-keepalive') return
    beat()
    void keepHagueSessionAlive()
    if (connection.context.sessionStatus === 'authenticated') {
      if (!hasActiveForwards(host)) void recheckBoundSession(host).finally(() => persistConnection())
    } else {
      void warmEasySession()
    }
  })
  const created = chrome.alarms.create('patmail-keepalive', { periodInMinutes: 0.5 })
  void Promise.resolve(created).catch(() => {
    void chrome.alarms.create('patmail-keepalive', { periodInMinutes: 1 })
  })
  void bootstrapTelemetryRuntime().then(() =>
    downloadReceiptCoordinator.hydrate().then(() => downloadReceiptCoordinator.reconcilePending()),
  ).catch(() => undefined)
  ensureTelemetryPolicyRefreshAlarm(chrome.alarms)
  ensureTelemetrySyncAlarm(chrome.alarms)
  void remoteSyncPoller.ensureAlarms().catch(() => undefined)
  void getTelemetryStore().getSyncState().then(state => {
    if (state.nextRetryAtMs && state.nextRetryAtMs > Date.now()) {
      scheduleTelemetryRetryAlarm(state.nextRetryAtMs, chrome.alarms)
    }
  }).catch(() => undefined)
}

/** 工作台停靠栏连着这条端口时，服务工作线程不会在等模型的空档里被回收。 */
let agentPorts = 0
chrome.runtime.onConnect.addListener(port => {
  if (port.sender?.id !== chrome.runtime.id) {
    port.disconnect()
    return
  }
  if (port.name === ACTIVITY_PORT_NAME || port.name.startsWith(`${ACTIVITY_PORT_NAME}:`)) {
    const suffix = port.name.startsWith(`${ACTIVITY_PORT_NAME}:`)
      ? port.name.slice(ACTIVITY_PORT_NAME.length + 1).trim()
      : ''
    const portContextId = suffix || `tab_${port.sender?.tab?.id ?? 'unknown'}_${Math.random().toString(36).slice(2, 8)}`
    activityCoordinator.trackPort(port, portContextId, port.sender?.tab?.id)
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError
      activityCoordinator.handlePortDisconnect(port)
    })
    return
  }
  if (port.name === 'patmail-page') {
    port.onMessage.addListener(() => { /* 页面心跳，重置空闲计时 */ })
    void connectionReady.then(() => warmEasySession())
    port.onDisconnect.addListener(() => { void chrome.runtime.lastError })
    return
  }
  if (port.name !== 'patmail-agent') {
    port.disconnect()
    return
  }
  agentPorts += 1
  port.onMessage.addListener(() => { /* 停靠栏心跳 */ })
  port.onDisconnect.addListener(() => {
    agentPorts = Math.max(0, agentPorts - 1)
    if (agentPorts === 0) deliverAgentAnswer('跳过')
    void chrome.runtime.lastError
  })
})

/** MV3 Service Worker 是租约、任务和证据的唯一写入方。 */
chrome.runtime.onMessage.addListener((rawMessage: unknown, sender, sendResponse) => {
  const { cleanedMessage: message, context: wireCtx, channel: wireChannel } = extractAndStripTelemetryContext(rawMessage)
  const releaseNetCtx = bgNetContext.trackChannelMessage(wireChannel, wireCtx)
  activeRequests += 1
  let finished = false
  const finish = () => {
    if (!finished) {
      finished = true
      activeRequests -= 1
      releaseNetCtx()
    }
  }
  const trackedResponse = (response: unknown) => {
    try { sendResponse(response) } finally { finish() }
  }
  let routed
  try {
    routed = messageRegistry.dispatchChannel(message, sender, trackedResponse)
  } catch (error) {
    finish()
    throw error
  }
  if (routed === 'ignored') { finish(); return }
  activityRevision += 1
  if (routed === 'handled') return true
  const requestId = isRecord(message) && message.channel === CALL_CHANNEL && typeof message.id === 'string' && message.id.length > 0 && message.id.length <= 80
    ? message.id : null
  const payload = requestId && isRecord(message) ? message.message : message
  void dispatchExtensionMessage(payload, sender).then(
    response => publish(response, requestId, sendResponse),
    (error: unknown) => publish({
      type: MessageType.Error,
      payload: { message: error instanceof Error ? error.message : '后台没有完成。' }
    }, requestId, sendResponse)
  ).finally(finish)
  return true
})

// A native connection alone does not prove business silence. Audit the durable
// execution ledger across all accounts, live handlers and stream sessions.
if (typeof chrome.runtime.connectNative === 'function' && chrome.alarms?.onAlarm) {
  startDesktopBridge(chrome.runtime, chrome.alarms, {
    recoveryTransport: dispatchRecoveryRequest,
    downloadsApi: chrome.downloads,
    storageApi: chrome.storage.local,
    activityRevision: () => activityRevision,
    activeJobs: async () => {
      if (!ledger) throw new Error('Execution ledger unavailable')
      const unresolved = await ledger.unresolvedCount()
      return unresolved + activeRequests + browserDownloads.activeCount() +
        documentDownloads.activeCount() + streamDownloads.activeCount()
    }
  })
}

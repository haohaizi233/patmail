import { MessageType, type BridgeTelemetryContext, type ContentRequest, type ContentResponse, type DualSystemStatusSnapshot, type ForwardTelemetryContext, type MessageBridge } from '../../shared/message'
import type { CustomerMode } from '../../settings/customer-mode'
import { fileSearchTimeoutMs } from '../../api/file-search-params'
import { sendToBackground } from '../../utils/runtime'
import { waitForDownloadJob } from '../../utils/download-job'
import { PCT_NOTICE_WRITE_TIMEOUT_MS } from '../../shared/pct-notice-run'
import {
  emitTelemetryEvent,
  generateTelemetryId,
  getActiveRunContext,
  getTelemetryClient,
  getUnambiguousActiveRunContext,
} from '../../telemetry'
import { getRuntimeWorkflowRegistry } from '../../workflow/registry/runtime-registry'

function resolveCanonicalWorkflowId(rawId?: string): string | undefined {
  if (!rawId) return undefined
  const norm = rawId.toLowerCase().replace(/[^a-z0-9]/g, '')
  const matched = getRuntimeWorkflowRegistry().getSnapshot().workflows.find(wf => {
    const defIdNorm = String(wf.metadata.id).toLowerCase().replace(/[^a-z0-9]/g, '')
    return defIdNorm === norm
  })
  return matched ? matched.metadata.id : rawId
}

function forwardTimeoutMs(message: ContentRequest, workflowId?: string): number {
  if (workflowId === 'pct-notice' && message.type === MessageType.NoticeAction && message.pctRun &&
      (message.payload.action === 'deleteDownloadOa' || message.payload.action === 'downloadTzsList')) {
    return PCT_NOTICE_WRITE_TIMEOUT_MS
  }
  if (message.type === MessageType.ReadLawRemark || message.type === MessageType.WriteLawRemark) return 300_000
  const lookupFlow = message.type === MessageType.LookupIcFlow
  const contactExport = message.type === MessageType.ExportCaseContacts
  // 提交一封信要串完建单、联系人、保存和提交流程，并成几件的信更长。原站高峰期 30 秒不够，放宽到 3 分钟。
  const submitWait = message.type === MessageType.SubmitLimitMail || message.type === MessageType.SubmitFileManage ? 180_000 : 0
  // 新界面只等短受理，最终结果走独立任务消息；旧调用保留原等待预算。
  const downloadWait = message.type === MessageType.DownloadFiles ? (message.payload.detached ? 70_000 : 1_800_000) : 0
  const slow = contactExport || submitWait > 0 || message.type === MessageType.SearchFiles || message.type === MessageType.SearchLimitMonitor
    || message.type === MessageType.ReadHagueCase
    || message.type === MessageType.ListMailProcesses || message.type === MessageType.ListFlowReviewers
    || message.type === MessageType.ReadCaseDemands
    || message.type === MessageType.ReadCaseBusFlow
    || message.type === MessageType.ReadCustomerDemands
    || message.type === MessageType.ReadCustomerDirectory
    || message.type === MessageType.ReadMailContacts
    || message.type === MessageType.DiagnoseExistingMail
    || message.type === MessageType.LoadDictionary || message.type === MessageType.LoadFeeInit || message.type === MessageType.LoadPatentInit || message.type === MessageType.LoadPatentCtrlProc || message.type === MessageType.DownloadPatentExport || message.type === MessageType.LoadNoticeInit || message.type === MessageType.ScanFileSearchForm || message.type === MessageType.ScanFilingForm || message.type === MessageType.InspectFeeReduceCases || message.type === MessageType.ReadFeeReduceReviewers
  const noticeLongTask = message.type === MessageType.NoticeAction || message.type === MessageType.UploadNoticeExcel || message.type === MessageType.SubmitFeeReduceFiling ? 120_000 : 0
  const searchWait = message.type === MessageType.SearchFiles || message.type === MessageType.SearchLimitMonitor || message.type === MessageType.SearchFiling || message.type === MessageType.SearchFee || message.type === MessageType.SearchFeeAmount || message.type === MessageType.SearchPatent || message.type === MessageType.ExportFee || message.type === MessageType.SearchNotice || message.type === MessageType.ExportNotice
    ? fileSearchTimeoutMs(message.payload.timeoutMs) + 15_000 : 0
  return message.type === MessageType.ReadHagueCase || message.type === MessageType.ResolveDownloadNames
    ? 300_000
    : lookupFlow
      ? 300_000
      : contactExport
        ? 180_000
        : submitWait || downloadWait || noticeLongTask || searchWait || (slow ? 70_000 : 30_000)
}

const ABORTED_SENTINEL = Symbol('aborted')

function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | typeof ABORTED_SENTINEL> {
  if (!signal) return promise
  if (signal.aborted) return Promise.resolve(ABORTED_SENTINEL)
  return new Promise<T | typeof ABORTED_SENTINEL>((resolve, reject) => {
    const onAbort = (): void => resolve(ABORTED_SENTINEL)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      err => {
        signal.removeEventListener('abort', onAbort)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    )
  })
}

function buildBridge(targetMode?: CustomerMode, workflowId?: string): MessageBridge {
  const bridge: MessageBridge = {
    async request(message, signal, telemetryContext): Promise<ContentResponse> {
      if (signal?.aborted) {
        return { type: MessageType.Error, payload: { message: '请求已取消。' } }
      }
      if (!workflowId && (message.type === MessageType.DiscardDownload || message.type === MessageType.PauseDownload)) {
        const raced = await raceWithSignal(sendToBackground(message), signal)
        if (raced === ABORTED_SENTINEL) {
          return { type: MessageType.Error, payload: { message: '请求已取消。' } }
        }
        return raced?.type === MessageType.DiscardDownloadResult || raced?.type === MessageType.PauseDownloadResult || raced?.type === MessageType.Error
          ? raced : { type: MessageType.Error, payload: { message: '本机下载任务没有响应。' } }
      }
      if (message.type === MessageType.DownloadFiles && message.payload.progressId && !message.payload.detached) {
        return waitForDownloadJob(message.payload.progressId, () => bridge.request({
          ...message, payload: { ...message.payload, detached: true }
        }), signal)
      }
      const canonicalWorkflowId = resolveCanonicalWorkflowId(workflowId)
      const reqStartMs = Date.now()
      const requestId = generateTelemetryId('req')
      const explicitUnscoped = telemetryContext === 'unscoped'
      const explicitCtx: ForwardTelemetryContext | undefined = explicitUnscoped ? undefined : telemetryContext
      const spanId = explicitCtx?.spanId || generateTelemetryId('spn')
      // Only fall back to stack-top when caller did not supply explicit run context AND did not opt into 'unscoped'.
      const activeRun = explicitUnscoped || explicitCtx
        ? undefined
        : canonicalWorkflowId
          ? getActiveRunContext(canonicalWorkflowId)
          : getUnambiguousActiveRunContext()
      const effectiveWorkflowId = canonicalWorkflowId ?? activeRun?.workflowId
      // Unscoped requests (preload/init/dict) keep diagnostic traceId/spanId/requestId WITHOUT fabricating a synthetic runId.
      const bridgeRunId = explicitCtx?.runId || activeRun?.runId
      const traceId = explicitCtx?.traceId || activeRun?.traceId || requestId
      const attemptId = explicitCtx?.attemptId || activeRun?.attemptId
      const contextSource = explicitUnscoped ? 'unscoped' : explicitCtx ? 'explicit' : activeRun ? 'fallback' : 'unscoped'
      const safeForwardedCtx = bridgeRunId
        ? {
            runId: bridgeRunId.slice(0, 96),
            traceId: traceId.slice(0, 96),
            ...(attemptId ? { attemptId: attemptId.slice(0, 96) } : {}),
            spanId: spanId.slice(0, 96),
            ...(explicitCtx?.parentSpanId ? { parentSpanId: explicitCtx.parentSpanId.slice(0, 96) } : {}),
            ...(explicitCtx?.operationId ? { operationId: explicitCtx.operationId.slice(0, 96) } : {}),
          }
        : undefined
      const bridgeAttrs = {
        module: 'full-page-bridge',
        messageType: message.type,
        contextSource,
        apiHost: 'extension-bridge',
        apiPath: `/bridge/${message.type}`,
        apiAction: message.type,
        transport: 'extension-bridge',
        requestKind: 'bridge-rpc',
        ...(targetMode ? { platform: targetMode } : {}),
      }
      if (effectiveWorkflowId && getTelemetryClient('extension').isDiagnosticModeActive()) {
        emitTelemetryEvent({
          eventType: 'api.request.started',
          eventClass: 'performance',
          severity: 'debug',
          source: 'extension',
          workflow: {
            workflowId: effectiveWorkflowId,
            ...(bridgeRunId ? { runId: bridgeRunId } : {}),
            ...(attemptId ? { attemptId } : {}),
          },
          trace: { traceId, spanId, requestId, ...(explicitCtx?.parentSpanId ? { parentSpanId: explicitCtx.parentSpanId } : {}) },
          attributes: bridgeAttrs,
          outcome: { status: 'started' },
        })
      }
      const raced = await raceWithSignal(
        sendToBackground(
          {
            type: MessageType.Workspace,
            payload: {
              action: 'forward',
              message,
              ...(targetMode ? { targetMode } : {}),
              ...(workflowId ? { workflowId } : {}),
              ...(safeForwardedCtx ? { telemetryContext: safeForwardedCtx } : {}),
            }
          },
          forwardTimeoutMs(message, workflowId)
        ),
        signal
      )
      if (raced === ABORTED_SENTINEL) {
        if (effectiveWorkflowId) {
          emitTelemetryEvent({
            eventType: 'api.request.failed',
            eventClass: 'performance',
            severity: 'info',
            source: 'extension',
            workflow: { workflowId: effectiveWorkflowId, ...(bridgeRunId ? { runId: bridgeRunId } : {}), ...(attemptId ? { attemptId } : {}) },
            trace: { traceId, spanId, requestId },
            attributes: bridgeAttrs,
            outcome: { status: 'cancelled', durationMs: Math.max(0, Date.now() - reqStartMs), errorCategory: 'USER_CANCELLED', errorCode: 'ABORTED' },
          })
        }
        return { type: MessageType.Error, payload: { message: '请求已取消。' } }
      }
      const response = raced
      const feeSubmit = message.type === MessageType.SubmitFeeReduceFiling
      if (response?.type === MessageType.Error) {
        if (effectiveWorkflowId) {
          const isTimeout = /超时|timeout/i.test(response.payload.message || '')
          emitTelemetryEvent({
            eventType: isTimeout ? 'api.request.timeout' : 'api.request.failed',
            eventClass: 'performance',
            severity: 'error',
            source: 'extension',
            workflow: { workflowId: effectiveWorkflowId, ...(bridgeRunId ? { runId: bridgeRunId } : {}), ...(attemptId ? { attemptId } : {}) },
            trace: { traceId, spanId, requestId },
            attributes: bridgeAttrs,
            outcome: {
              status: 'failed',
              durationMs: Math.max(0, Date.now() - reqStartMs),
              errorCategory: isTimeout ? 'TIMEOUT' : 'UPSTREAM_PLATFORM',
              errorCode: isTimeout ? 'BRIDGE_TIMEOUT' : 'BRIDGE_ERROR',
            },
          })
        }
        return feeSubmit
          ? { ...response, payload: { ...response.payload, feeBatchPause: 'verify' } } : response
      }
      const forwarded = response?.type === MessageType.WorkspaceResult ? response.payload.forwarded : null
      if (forwarded && forwarded.type === MessageType.Error) {
        if (effectiveWorkflowId) {
          emitTelemetryEvent({
            eventType: 'api.request.failed',
            eventClass: 'performance',
            severity: 'warning',
            source: 'extension',
            workflow: { workflowId: effectiveWorkflowId, ...(bridgeRunId ? { runId: bridgeRunId } : {}), ...(attemptId ? { attemptId } : {}) },
            trace: { traceId, spanId, requestId },
            attributes: bridgeAttrs,
            outcome: {
              status: 'failed',
              durationMs: Math.max(0, Date.now() - reqStartMs),
              errorCategory: 'UPSTREAM_PLATFORM',
              errorCode: 'FORWARDED_ERROR',
            },
          })
        }
        return forwarded
      }
      if (!response || response.type !== MessageType.WorkspaceResult || !forwarded || forwarded.type === MessageType.WorkspaceResult) {
        const text = response?.type === MessageType.WorkspaceResult ? response.payload.message : ''
        const feeBatchPause = feeSubmit ? response?.type === MessageType.WorkspaceResult ? response.payload.feeBatchPause : 'verify' : undefined
        return { type: MessageType.Error, payload: { message: text || 'EASY 通道没有返回结果。', ...(feeBatchPause ? { feeBatchPause } : {}) } }
      }
      if (effectiveWorkflowId) {
        emitTelemetryEvent({
          eventType: 'api.request.completed',
          eventClass: 'performance',
          severity: 'info',
          source: 'extension',
          workflow: { workflowId: effectiveWorkflowId, ...(bridgeRunId ? { runId: bridgeRunId } : {}), ...(attemptId ? { attemptId } : {}) },
          trace: { traceId, spanId, requestId },
          attributes: bridgeAttrs,
          outcome: { status: 'success', durationMs: Math.max(0, Date.now() - reqStartMs) },
        })
      }
      return forwarded as ContentResponse
    }
  }
  return bridge
}

/** 完整页面只通过后台把有类型的请求送到已绑定的 EASY 标签页。 */
export function createFullPageBridge(): MessageBridge {
  return buildBridge()
}

/** 工作流请求在后台默认经过 WAL，只有明确的只读操作可直通。 */
export function createWorkflowBridge(workflowId: string, targetMode?: CustomerMode): MessageBridge {
  if (!/^[a-z0-9][a-z0-9-]{0,79}$/.test(workflowId)) throw new Error('工作流标识无效。')
  return buildBridge(targetMode, workflowId)
}

/** 绑定固定执行上下文（或显式 'unscoped'）的桥接包装，避免并发运行或预加载串链到栈顶运行。 */
export function createScopedBridge(baseBridge: MessageBridge, defaultContext: BridgeTelemetryContext): MessageBridge {
  return {
    request(message, signal, telemetryContext) {
      return baseBridge.request(message, signal, telemetryContext ?? defaultContext)
    },
  }
}

/** 后台静默检测大客户与中小客户双系统在线状态及写开关。 */
export async function checkDualEasySystems(): Promise<DualSystemStatusSnapshot | null> {
  const response = await sendToBackground({ type: MessageType.Workspace, payload: { action: 'checkDualSystems' } }, 40_000)
  if (response?.type !== MessageType.WorkspaceResult) return null
  return response.payload.dualSystems ?? null
}

/** 打开或聚焦指定客户系统的 EASY 登录页面。 */
export async function openDualEasyLogin(mode: CustomerMode): Promise<boolean> {
  const response = await sendToBackground({ type: MessageType.Workspace, payload: { action: 'openDualLogin', mode } }, 15_000)
  return response?.type === MessageType.WorkspaceResult && response.payload.ok
}

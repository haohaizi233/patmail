import {
  DEFAULT_TELEMETRY_SYNC_POLICY,
  TELEMETRY_DB_VERSION,
  TELEMETRY_SCHEMA_VERSION,
  type EnrollmentScopeSnapshot,
  type EventCatalogBinding,
  type TelemetryActorInfo,
  type TelemetryDiagnosticBundle,
  type TelemetryErrorCategory,
  type TelemetryEventClass,
  type TelemetryEventInput,
  type TelemetryEventType,
  type TelemetryHealthSnapshot,
  type TelemetryOutcome,
  type TelemetryReleaseInfo,
  type TelemetrySeverity,
  type TelemetrySource,
  type TelemetrySyncPolicy,
} from '../contracts/events'
import { TelemetryOutboxStore } from '../persistence/indexed-db'
import { buildErrorFingerprint, extractStackSignature, sanitizeTelemetryEvent } from '../redaction/sanitizer'
import type { CollectionGate, CollectionGateStats } from './collection-gate'
import { getCurrentOrgSwitchEpoch, registerInitiationSnapshotProvider } from './initiation-snapshot'

function genId(prefix: string): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `${prefix}_${globalThis.crypto.randomUUID()}`
  }
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 10)}`
}

export interface ClassifiedError {
  errorCategory: TelemetryErrorCategory
  errorCode: string
  recoverable: boolean
  stackSignature: string
}

export function classifyTelemetryError(error: unknown): ClassifiedError {
  const stackSignature = extractStackSignature(error)
  if (error instanceof DOMException && error.name === 'AbortError') {
    return { errorCategory: 'USER_CANCELLED', errorCode: 'ABORTED', recoverable: true, stackSignature }
  }
  const message = (error instanceof Error ? error.message : typeof error === 'string' ? error : '').toLowerCase()
  const name = error instanceof Error ? error.name.toLowerCase() : ''

  if (name === 'aborterror' || /已取消|用户停止|cancelled|canceled|aborted/.test(message)) {
    return { errorCategory: 'USER_CANCELLED', errorCode: 'USER_CANCELLED', recoverable: true, stackSignature }
  }
  if (/会话.*变化|session.*changed|账号.*切换/.test(message)) {
    return { errorCategory: 'SESSION_CHANGED', errorCode: 'SESSION_CHANGED', recoverable: false, stackSignature }
  }
  if (/登录态|过期|session.*expired|unauthorized|\b401\b/.test(message)) {
    return { errorCategory: 'SESSION_EXPIRED', errorCode: 'SESSION_EXPIRED', recoverable: false, stackSignature }
  }
  if (/forbidden|\b403\b|无权限|认证失败|authentication/.test(message)) {
    return { errorCategory: 'AUTHENTICATION', errorCode: 'AUTH_DENIED', recoverable: false, stackSignature }
  }
  if (/超时|timeout|timed out/.test(message)) {
    return { errorCategory: 'TIMEOUT', errorCode: 'TIMEOUT', recoverable: true, stackSignature }
  }
  if (/\b429\b|rate.?limit|限流/.test(message)) {
    return { errorCategory: 'RATE_LIMITED', errorCode: 'RATE_LIMITED', recoverable: true, stackSignature }
  }
  if (/wal|待核验|上次工作流写入结果未确认/.test(message)) {
    return { errorCategory: 'WAL_PENDING', errorCode: 'WAL_PENDING', recoverable: false, stackSignature }
  }
  if (/写开关|安全门禁|拦截重复|safety/.test(message)) {
    return { errorCategory: 'SAFETY_GATE', errorCode: 'SAFETY_GATE_BLOCKED', recoverable: false, stackSignature }
  }
  if (/回执未知|unknown.*receipt|结果未知/.test(message)) {
    return { errorCategory: 'RECEIPT_UNKNOWN', errorCode: 'RECEIPT_UNKNOWN', recoverable: false, stackSignature }
  }
  if (/network|failed to fetch|offline|net::|网络|断网/.test(message)) {
    return { errorCategory: 'NETWORK', errorCode: 'NETWORK_ERROR', recoverable: true, stackSignature }
  }
  if (/\bhttp\s*[45]\d\d\b|status\s*[45]\d\d/.test(message)) {
    const codeMatch = /\b([45]\d\d)\b/.exec(message)
    return {
      errorCategory: 'HTTP_ERROR',
      errorCode: codeMatch ? `HTTP_${codeMatch[1]}` : 'HTTP_ERROR',
      recoverable: Boolean(codeMatch && codeMatch[1].startsWith('5')),
      stackSignature,
    }
  }
  if (/model|llm|openai|qwen|mimo|视觉模型/.test(message)) {
    return { errorCategory: 'MODEL_ERROR', errorCode: 'MODEL_ERROR', recoverable: true, stackSignature }
  }
  if (/download|下载中断/.test(message)) {
    return { errorCategory: 'DOWNLOAD_INTERRUPTED', errorCode: 'DOWNLOAD_ERROR', recoverable: true, stackSignature }
  }
  if (/parse|json|xml|docx|xlsx|pdf|解析/.test(message)) {
    return { errorCategory: 'PARSER_ERROR', errorCode: 'PARSER_ERROR', recoverable: false, stackSignature }
  }
  if (/校验|无效|invalid|missing|缺少|必填/.test(message)) {
    return { errorCategory: 'INPUT_VALIDATION', errorCode: 'VALIDATION_ERROR', recoverable: false, stackSignature }
  }
  return { errorCategory: 'INTERNAL_ERROR', errorCode: 'INTERNAL_ERROR', recoverable: false, stackSignature }
}

export interface WorkflowTelemetryContext {
  workflowId: string
  categoryId?: string
  workflowVersion?: string
  runId?: string
  parentRunId?: string
  attemptId?: string
  traceId?: string
  businessUnit?: string
  runtimeType?: 'capability' | 'bridge' | 'standalone'
  operationType?: 'readonly' | 'write' | 'hybrid' | 'unknown'
}

export interface ActiveWorkflowRun {
  workflowId: string
  categoryId?: string
  workflowVersion?: string
  runId: string
  attemptId: string
  traceId: string
  startedAtMs: number
  businessUnit?: string
  catalogBinding?: EventCatalogBinding
  enrollmentScope?: EnrollmentScopeSnapshot
}

export interface ActiveSpan {
  spanId: string
  parentSpanId?: string
  traceId: string
  workflowId?: string
  runId?: string
  stepId?: string
  capabilityId?: string
  startedAtMs: number
}

export interface TelemetryClientOptions {
  store: TelemetryOutboxStore
  source?: TelemetrySource
  release?: TelemetryReleaseInfo
  syncPolicy?: Partial<TelemetrySyncPolicy>
  now?: () => number
  maxQueueSize?: number
  maxBatchPersistSize?: number
  onEventPersisted?: (eventId: string) => void
  desktopMirrorStatus?: () => boolean
  collectionGate?: CollectionGate
  getCatalogBinding?: () => EventCatalogBinding
  getDefaultActor?: () => TelemetryActorInfo | undefined
}

/**
 * Fault-isolated Telemetry SDK with bounded write queue, anti-recursion guard,
 * and strict offline-first persistence.
 */
export class TelemetryClient {
  readonly store: TelemetryOutboxStore
  private readonly source: TelemetrySource
  private readonly release: TelemetryReleaseInfo
  private readonly syncPolicy: TelemetrySyncPolicy
  private readonly now: () => number
  private readonly maxQueueSize: number
  private readonly maxBatchPersistSize: number
  private readonly onEventPersisted?: (eventId: string) => void
  private readonly desktopMirrorStatus?: () => boolean

  private readonly runs = new Map<string, ActiveWorkflowRun & { actor?: TelemetryActorInfo }>()
  private readonly runScopes = new Map<string, { organizationId?: string; enrollmentGeneration?: number; switching?: boolean }>()
  private readonly runActors = new Map<string, TelemetryActorInfo>()
  private readonly spans = new Map<string, ActiveSpan>()
  private pendingQueue: TelemetryEventInput[] = []
  private flushPromise: Promise<void> | null = null
  private internalErrorGuard = false
  private healthPersistInFlight = false
  private droppedDebugCount = 0
  private droppedCriticalCount = 0
  private cachedInstallationId = 'pending'
  private debugEnabledUntilMs = 0
  private collectionGate?: CollectionGate
  private readonly getCatalogBinding?: () => EventCatalogBinding
  private readonly getDefaultActor?: () => TelemetryActorInfo | undefined

  constructor(options: TelemetryClientOptions) {
    this.store = options.store
    this.source = options.source ?? 'extension'
    this.release = options.release ?? {}
    this.syncPolicy = { ...DEFAULT_TELEMETRY_SYNC_POLICY, ...(options.syncPolicy ?? {}) }
    this.now = options.now ?? (() => Date.now())
    this.maxQueueSize = options.maxQueueSize ?? 500
    this.maxBatchPersistSize = Math.max(1, Math.min(options.maxBatchPersistSize ?? 50, 200))
    this.onEventPersisted = options.onEventPersisted
    this.desktopMirrorStatus = options.desktopMirrorStatus
    this.collectionGate = options.collectionGate
    this.getCatalogBinding = options.getCatalogBinding
    this.getDefaultActor = options.getDefaultActor
    registerInitiationSnapshotProvider(this, () => {
      let actor: TelemetryActorInfo | undefined
      let actorUnresolved = false
      if (this.getDefaultActor) {
        try {
          const snap = this.getDefaultActor()
          if (snap) actor = { ...snap }
          else actorUnresolved = true
        } catch {
          actorUnresolved = true
        }
      }
      const rawScope =
        typeof (
          this.store as {
            getActiveEnrollmentScope?: () => EnrollmentScopeSnapshot | null
          }
        ).getActiveEnrollmentScope === 'function'
          ? (
              this.store as {
                getActiveEnrollmentScope: () => EnrollmentScopeSnapshot | null
              }
            ).getActiveEnrollmentScope() ?? undefined
          : undefined
      return {
        ...(actor ? { actor } : {}),
        ...(actorUnresolved && !actor ? { actorUnresolved: true } : {}),
        ...(rawScope ? { enrollmentScope: { ...rawScope } } : {}),
        orgSwitchEpoch: getCurrentOrgSwitchEpoch(),
      }
    })
  }

  setCollectionGate(gate: CollectionGate | undefined): void {
    this.collectionGate = gate
  }

  getCollectionGateStats(): CollectionGateStats | null {
    return this.collectionGate ? this.collectionGate.getStats() : null
  }

  enableDiagnosticMode(durationMs: number): void {
    this.debugEnabledUntilMs = this.now() + Math.max(0, Math.min(durationMs, 2 * 60 * 60 * 1000))
  }

  isDiagnosticModeActive(): boolean {
    return this.now() < this.debugEnabledUntilMs
  }

  private isProtectedEvent(input: TelemetryEventInput): boolean {
    if (input.severity === 'error' || input.severity === 'critical' || input.severity === 'warning') return true
    return (
      input.eventType.startsWith('workflow.') ||
      input.eventType.startsWith('business.item.') ||
      input.eventType.startsWith('wal.') ||
      input.eventType.startsWith('recovery.')
    )
  }

  emit(input: TelemetryEventInput): void {
    if (this.internalErrorGuard) return
    // E03 + Phase 12.5: Freeze stable eventId, occurredAt, and actor snapshot upon enqueue
    // so account switch or batch->single fallback before drainQueue() never mutates queued events.
    let eventToQueue: TelemetryEventInput = {
      ...input,
      ...(input.actor ? { actor: { ...input.actor } } : {}),
      ...(input.workflow ? { workflow: { ...input.workflow } } : {}),
      ...(input.attributes ? { attributes: { ...input.attributes } } : {}),
      ...(input.metrics ? { metrics: { ...input.metrics } } : {}),
      eventId: input.eventId || genId('ev'),
      occurredAt: input.occurredAt || new Date(this.now()).toISOString(),
    }
    const initSnap = eventToQueue.initiationSnapshots?.get(this)
    if (eventToQueue.initiationSnapshots) {
      const { initiationSnapshots: _omitInit, ...rest } = eventToQueue
      void _omitInit
      eventToQueue = rest
    }
    const runId = eventToQueue.workflow?.runId
    const activeRun = runId ? this.runs.get(runId) : undefined
    if (!eventToQueue.actor) {
      const frozenRunActor = runId ? (activeRun?.actor ?? this.runActors.get(runId)) : undefined
      if (frozenRunActor) {
        eventToQueue = { ...eventToQueue, actor: { ...frozenRunActor } }
      } else if (initSnap) {
        if (initSnap.actor) {
          eventToQueue = { ...eventToQueue, actor: { ...initSnap.actor } }
        } else if (initSnap.actorUnresolved) {
          eventToQueue = { ...eventToQueue, suppressDefaultActor: true }
        }
      } else if (
        !runId &&
        !eventToQueue.suppressDefaultActor &&
        this.getDefaultActor &&
        (eventToQueue.eventType === 'workflow.opened' ||
          eventToQueue.eventType.startsWith('api.request.') ||
          eventToQueue.eventType.startsWith('agent.request.') ||
          eventToQueue.eventType.startsWith('download.'))
      ) {
        try {
          const defaultActor = this.getDefaultActor()
          if (defaultActor) {
            eventToQueue = { ...eventToQueue, actor: { ...defaultActor } }
          }
        } catch {
          // Offline-first isolation: never fail emit when identity snapshot is unavailable.
        }
      }
    }
    const epochSwitched = initSnap !== undefined && initSnap.orgSwitchEpoch !== getCurrentOrgSwitchEpoch()
    const baseScope =
      eventToQueue.enrollmentScope ??
      initSnap?.enrollmentScope ??
      (runId ? this.runScopes.get(runId) : undefined) ??
      activeRun?.enrollmentScope ??
      (typeof (this.store as { getActiveEnrollmentScope?: () => { organizationId?: string; enrollmentGeneration?: number; switching?: boolean } | null }).getActiveEnrollmentScope === 'function'
        ? (this.store as { getActiveEnrollmentScope: () => { organizationId?: string; enrollmentGeneration?: number; switching?: boolean } | null }).getActiveEnrollmentScope() ?? undefined
        : undefined)
    const frozenScope = epochSwitched ? { ...(baseScope ?? {}), switching: true } : baseScope
    if (frozenScope) {
      eventToQueue = { ...eventToQueue, enrollmentScope: { ...frozenScope } }
      if (runId && !this.runScopes.has(runId)) {
        if (this.runScopes.size >= 2000) {
          const oldestKey = this.runScopes.keys().next().value
          if (oldestKey !== undefined) this.runScopes.delete(oldestKey)
        }
        this.runScopes.set(runId, { ...frozenScope })
      }
    }
    // R901.3: Freeze catalog binding at event creation time (unless explicitly inherited).
    if (eventToQueue.catalogBinding === undefined) {
      if (activeRun?.catalogBinding) {
        eventToQueue = { ...eventToQueue, catalogBinding: activeRun.catalogBinding }
      } else if (this.getCatalogBinding) {
        try {
          eventToQueue = { ...eventToQueue, catalogBinding: this.getCatalogBinding() }
        } catch {
          eventToQueue = {
            ...eventToQueue,
            catalogBinding: { state: 'capture_unavailable', reason: 'client_binding_error', capturedAtMs: this.now() },
          }
        }
      }
    }
    if (this.collectionGate) {
      const decision = this.collectionGate.evaluate(input, {
        nowMs: this.now(),
        localDiagnosticActive: this.isDiagnosticModeActive(),
      })
      if (!decision.allowed) {
        if (input.severity === 'debug') {
          this.droppedDebugCount += 1
        }
        return
      }
      if (decision.diagnosticSessionId || decision.sampleRate !== undefined || decision.samplingMode !== undefined) {
        eventToQueue = {
          ...eventToQueue,
          attributes: {
            ...(eventToQueue.attributes ?? {}),
            ...(decision.diagnosticSessionId ? { diagnosticSessionId: decision.diagnosticSessionId } : {}),
            ...(decision.sampleRate !== undefined ? { sampleRate: decision.sampleRate } : {}),
            ...(decision.samplingMode !== undefined ? { samplingMode: decision.samplingMode } : {}),
          },
        }
      }
    } else if (input.severity === 'debug' && !this.isDiagnosticModeActive()) {
      this.droppedDebugCount += 1
      return
    }
    if (this.pendingQueue.length >= this.maxQueueSize) {
      const protectedEv = this.isProtectedEvent(eventToQueue)
      if (!protectedEv) {
        this.droppedDebugCount += 1
        return
      }
      // Evict the oldest non-protected event first; if full of protected events,
      // stay strictly bounded and record an explicit data gap (Phase 9C).
      const idx = this.pendingQueue.findIndex(item => !this.isProtectedEvent(item))
      if (idx >= 0) {
        this.pendingQueue.splice(idx, 1)
        this.droppedDebugCount += 1
      } else {
        const isWalEvent = eventToQueue.eventType.startsWith('wal.')
        const evictIdx = isWalEvent
          ? this.pendingQueue.findIndex(item => !item.eventType.startsWith('wal.'))
          : -1
        if (evictIdx >= 0) {
          this.pendingQueue.splice(evictIdx, 1)
          this.droppedCriticalCount += 1
        } else {
          this.droppedCriticalCount += 1
          if (this.store.isAvailable && !this.healthPersistInFlight) {
            this.healthPersistInFlight = true
            void this.store
              .updateStorageHealth({
                dataGapDetected: true,
                dataGapReason: 'queue_overflow',
                droppedDebugCount: this.droppedDebugCount,
                droppedCriticalCount: this.droppedCriticalCount,
                lastError: 'pending_queue_overflow',
              })
              .catch(() => undefined)
              .finally(() => {
                this.healthPersistInFlight = false
              })
          }
          return
        }
      }
    }
    this.pendingQueue.push(eventToQueue)
    if (!this.flushPromise) {
      void this.flush()
    }
  }

  flush(): Promise<void> {
    if (!this.store.isAvailable) return Promise.resolve()
    if (this.flushPromise) return this.flushPromise
    this.flushPromise = this.drainQueue().finally(() => {
      this.flushPromise = null
      // E03: Drain any event emitted during the flush-end microtask without stranding it in memory.
      if (this.pendingQueue.length > 0 && this.store.isAvailable && !this.internalErrorGuard) {
        void this.flush()
      }
    })
    return this.flushPromise
  }

  private notifyEventPersisted(eventId: string): void {
    try {
      this.onEventPersisted?.(eventId)
    } catch {
      // Never re-persist committed events because a post-commit listener threw (D06).
    }
  }

  private async drainQueue(): Promise<void> {
    while (this.pendingQueue.length > 0) {
      const chunk = this.pendingQueue.splice(0, this.maxBatchPersistSize)
      if (chunk.length > 1 && typeof this.store.appendEventsBatch === 'function') {
        let recs: Array<{ eventId: string; installationId: string }> | null = null
        try {
          recs = await this.store.appendEventsBatch(chunk)
        } catch {
          // Fall back to single-event persistence ONLY when the batch write itself failed.
          recs = null
        }
        if (recs !== null) {
          for (const rec of recs) {
            this.cachedInstallationId = rec.installationId
            this.notifyEventPersisted(rec.eventId)
          }
          continue
        }
      }
      for (const next of chunk) {
        let rec: { eventId: string; installationId: string } | null = null
        try {
          rec = await this.store.appendEvent(next)
        } catch (err) {
          this.internalErrorGuard = true
          try {
            await this.store.updateStorageHealth({
              dataGapDetected: true,
              dataGapReason: 'persist_failed',
              droppedDebugCount: this.droppedDebugCount,
              droppedCriticalCount: this.droppedCriticalCount,
              lastError: err instanceof Error ? err.message.slice(0, 120) : 'persist_failed',
            })
          } catch {
            // Swallow internal telemetry failure to never impact business execution
          } finally {
            this.internalErrorGuard = false
          }
          continue
        }
        if (rec) {
          this.cachedInstallationId = rec.installationId
          this.notifyEventPersisted(rec.eventId)
        }
      }
    }
  }

  startWorkflow(context: WorkflowTelemetryContext): ActiveWorkflowRun {
    const runId = context.runId || genId('run')
    const attemptId = context.attemptId || genId('att')
    const traceId = context.traceId || genId('trc')
    let capturedBinding: EventCatalogBinding | undefined
    if (this.getCatalogBinding) {
      try {
        capturedBinding = this.getCatalogBinding()
      } catch {
        capturedBinding = { state: 'capture_unavailable', reason: 'run_start_binding_error', capturedAtMs: this.now() }
      }
    }
    const capturedScope =
      typeof (this.store as { getActiveEnrollmentScope?: () => { organizationId?: string; enrollmentGeneration?: number; switching?: boolean } | null }).getActiveEnrollmentScope === 'function'
        ? (this.store as { getActiveEnrollmentScope: () => { organizationId?: string; enrollmentGeneration?: number; switching?: boolean } | null }).getActiveEnrollmentScope() ?? undefined
        : undefined
    let capturedActor: TelemetryActorInfo | undefined
    if (this.getDefaultActor) {
      try {
        const rawActor = this.getDefaultActor()
        if (rawActor) capturedActor = { ...rawActor }
      } catch {
        // Offline-first isolation: never fail run start when identity snapshot is unavailable.
      }
    }
    const run: ActiveWorkflowRun & {
      enrollmentScope?: { organizationId?: string; enrollmentGeneration?: number; switching?: boolean }
      actor?: TelemetryActorInfo
    } = {
      workflowId: context.workflowId,
      categoryId: context.categoryId,
      workflowVersion: context.workflowVersion,
      runId,
      attemptId,
      traceId,
      startedAtMs: this.now(),
      businessUnit: context.businessUnit,
      ...(capturedBinding ? { catalogBinding: capturedBinding } : {}),
      ...(capturedScope ? { enrollmentScope: { ...capturedScope } } : {}),
      ...(capturedActor ? { actor: { ...capturedActor } } : {}),
    }
    this.runs.set(runId, run)
    if (capturedActor) {
      if (this.runActors.size >= 2000) {
        const oldestKey = this.runActors.keys().next().value
        if (oldestKey !== undefined) this.runActors.delete(oldestKey)
      }
      this.runActors.set(runId, { ...capturedActor })
    }
    if (capturedScope) {
      if (this.runScopes.size >= 2000) {
        const oldestKey = this.runScopes.keys().next().value
        if (oldestKey !== undefined) this.runScopes.delete(oldestKey)
      }
      this.runScopes.set(runId, { ...capturedScope })
    }
    this.emit({
      eventType: 'workflow.started',
      eventClass: 'audit',
      severity: 'info',
      source: this.source,
      ...(capturedActor ? { actor: { ...capturedActor } } : {}),
      ...(capturedScope ? { enrollmentScope: { ...capturedScope } } : {}),
      workflow: {
        workflowId: run.workflowId,
        categoryId: run.categoryId,
        workflowVersion: run.workflowVersion,
        runId: run.runId,
        parentRunId: context.parentRunId,
        attemptId: run.attemptId,
      },
      trace: { traceId: run.traceId },
      outcome: { status: 'started', certainty: 'not_applicable' },
      attributes: {
        ...(context.businessUnit ? { businessUnit: context.businessUnit } : {}),
        ...(context.runtimeType ? { runtimeType: context.runtimeType } : {}),
        ...(context.operationType ? { operationType: context.operationType } : {}),
      },
    })
    return run
  }

  completeWorkflow(
    runId: string,
    summary: {
      status?: TelemetryOutcome
      metrics?: Record<string, number>
      error?: unknown
      eventType?: TelemetryEventType
      attributes?: Record<string, string | number | boolean>
    } = {}
  ): void {
    const run = this.runs.get(runId)
    const frozenScope = run?.enrollmentScope ?? this.runScopes.get(runId)
    const nowMs = this.now()
    const durationMs = run ? Math.max(0, nowMs - run.startedAtMs) : undefined
    this.runs.delete(runId)
    if (frozenScope) {
      this.runScopes.set(runId, frozenScope)
    }

    let status: TelemetryOutcome = summary.status ?? 'success'
    let severity: TelemetrySeverity = status === 'failed' ? 'error' : status === 'partial_success' || status === 'blocked' ? 'warning' : 'info'
    let classified: ClassifiedError | undefined
    if (summary.error !== undefined) {
      classified = classifyTelemetryError(summary.error)
      if (!summary.status) {
        status = classified.errorCategory === 'USER_CANCELLED' ? 'cancelled' : 'failed'
      }
      severity = status === 'cancelled' ? 'info' : 'error'
    }

    const eventType: TelemetryEventType =
      summary.eventType ??
      (status === 'cancelled'
        ? 'workflow.cancelled'
        : status === 'blocked'
          ? 'workflow.blocked'
          : status === 'partial_success'
            ? 'workflow.partially_completed'
            : status === 'failed'
              ? 'workflow.failed'
              : status === 'interrupted'
                ? 'workflow.interrupted'
                : 'workflow.completed')

    const attrs: Record<string, string | number | boolean> = {
      ...(run?.businessUnit ? { businessUnit: run.businessUnit } : {}),
      ...(summary.attributes ?? {}),
    }
    if (classified) {
      attrs.stackSignature = classified.stackSignature
      attrs.recoverable = classified.recoverable
    }

    this.emit({
      eventType,
      eventClass: 'audit',
      severity,
      source: this.source,
      ...(frozenScope ? { enrollmentScope: { ...frozenScope } } : {}),
      workflow: run
        ? {
            workflowId: run.workflowId,
            categoryId: run.categoryId,
            workflowVersion: run.workflowVersion,
            runId: run.runId,
            attemptId: run.attemptId,
          }
        : undefined,
      trace: run ? { traceId: run.traceId } : undefined,
      outcome: {
        status,
        durationMs,
        ...(classified ? { errorCode: classified.errorCode, errorCategory: classified.errorCategory } : {}),
        certainty: status === 'unknown' ? 'unconfirmed' : 'confirmed',
      },
      metrics: summary.metrics,
      attributes: Object.keys(attrs).length > 0 ? attrs : undefined,
    })
  }

  startSpan(context: {
    traceId: string
    parentSpanId?: string
    workflowId?: string
    runId?: string
    stepId?: string
    capabilityId?: string
    requestId?: string
    eventType?: TelemetryEventType
    eventClass?: TelemetryEventClass
    attributes?: Record<string, string | number | boolean>
  }): ActiveSpan {
    const span: ActiveSpan = {
      spanId: genId('spn'),
      parentSpanId: context.parentSpanId,
      traceId: context.traceId,
      workflowId: context.workflowId,
      runId: context.runId,
      stepId: context.stepId,
      capabilityId: context.capabilityId,
      startedAtMs: this.now(),
    }
    this.spans.set(span.spanId, span)
    this.emit({
      eventType: context.eventType ?? 'step.started',
      eventClass: context.eventClass ?? 'performance',
      severity: 'info',
      source: this.source,
      workflow: context.workflowId && context.runId ? { workflowId: context.workflowId, runId: context.runId } : undefined,
      trace: {
        traceId: span.traceId,
        spanId: span.spanId,
        parentSpanId: span.parentSpanId,
        stepId: span.stepId,
        capabilityId: span.capabilityId,
        requestId: context.requestId,
      },
      outcome: { status: 'started' },
      attributes: context.attributes,
    })
    return span
  }

  completeSpan(
    spanId: string,
    result: {
      status?: TelemetryOutcome
      eventType?: TelemetryEventType
      metrics?: Record<string, number>
      attributes?: Record<string, string | number | boolean>
      sideEffectState?: 'not_sent' | 'sent' | 'verified' | 'unknown'
    } = {}
  ): void {
    const span = this.spans.get(spanId)
    const durationMs = span ? Math.max(0, this.now() - span.startedAtMs) : undefined
    this.spans.delete(spanId)
    this.emit({
      eventType: result.eventType ?? 'step.completed',
      eventClass: 'performance',
      severity: 'info',
      source: this.source,
      workflow: span?.workflowId && span?.runId ? { workflowId: span.workflowId, runId: span.runId } : undefined,
      trace: span
        ? {
            traceId: span.traceId,
            spanId: span.spanId,
            parentSpanId: span.parentSpanId,
            stepId: span.stepId,
            capabilityId: span.capabilityId,
          }
        : undefined,
      outcome: {
        status: result.status ?? 'success',
        durationMs,
        ...(result.sideEffectState ? { sideEffectState: result.sideEffectState } : {}),
      },
      metrics: result.metrics,
      attributes: result.attributes,
    })
  }

  failSpan(
    spanId: string,
    error: unknown,
    options: {
      eventType?: TelemetryEventType
      componentId?: string
      attributes?: Record<string, string | number | boolean>
    } = {}
  ): void {
    const span = this.spans.get(spanId)
    const durationMs = span ? Math.max(0, this.now() - span.startedAtMs) : undefined
    this.spans.delete(spanId)
    const classified = classifyTelemetryError(error)
    const fingerprint = buildErrorFingerprint({
      workflowId: span?.workflowId,
      errorCategory: classified.errorCategory,
      errorCode: classified.errorCode,
      componentId: options.componentId ?? span?.capabilityId ?? span?.stepId,
      stackSignature: classified.stackSignature,
    })
    this.emit({
      eventType: options.eventType ?? 'step.failed',
      eventClass: 'diagnostic',
      severity: classified.errorCategory === 'USER_CANCELLED' ? 'info' : 'error',
      source: this.source,
      workflow: span?.workflowId && span?.runId ? { workflowId: span.workflowId, runId: span.runId } : undefined,
      trace: span
        ? {
            traceId: span.traceId,
            spanId: span.spanId,
            parentSpanId: span.parentSpanId,
            stepId: span.stepId,
            capabilityId: span.capabilityId,
          }
        : undefined,
      outcome: {
        status: classified.errorCategory === 'USER_CANCELLED' ? 'cancelled' : 'failed',
        durationMs,
        errorCode: classified.errorCode,
        errorCategory: classified.errorCategory,
      },
      attributes: {
        ...(options.attributes ?? {}),
        componentId: options.componentId ?? span?.capabilityId ?? span?.stepId ?? 'unknown',
        stackSignature: classified.stackSignature,
        recoverable: classified.recoverable,
        stage: fingerprint,
      },
    })
  }

  recordMetric(
    name: string,
    value: number,
    dimensions: {
      workflowId?: string
      runId?: string
      traceId?: string
      attributes?: Record<string, string | number | boolean>
    } = {}
  ): void {
    if (!Number.isFinite(value)) return
    this.emit({
      eventType: 'business.item.processed',
      eventClass: 'performance',
      severity: 'info',
      source: this.source,
      workflow:
        dimensions.workflowId && dimensions.runId
          ? { workflowId: dimensions.workflowId, runId: dimensions.runId }
          : undefined,
      trace: dimensions.traceId ? { traceId: dimensions.traceId } : undefined,
      metrics: { [name]: value },
      attributes: dimensions.attributes,
    })
  }

  async getHealth(): Promise<TelemetryHealthSnapshot> {
    if (!this.store.isAvailable) {
      return {
        installationId: this.cachedInstallationId,
        dbVersion: TELEMETRY_DB_VERSION,
        storageStatus: 'unavailable',
        syncStatus: 'offline',
        pendingCount: this.pendingQueue.length,
        inFlightCount: 0,
        acknowledgedCount: 0,
        quarantinedCount: 0,
        estimatedBytes: 0,
        consecutiveFailures: 0,
        dataGapDetected: true,
        dataGapReason: 'indexeddb_unavailable',
        droppedDebugCount: this.droppedDebugCount,
        desktopMirrorAvailable: Boolean(this.desktopMirrorStatus?.()),
        desktopMirroredCount: 0,
        syncPolicy: {
          enabled: this.syncPolicy.enabled,
          timezone: this.syncPolicy.timezone,
          windowStart: this.syncPolicy.windowStart,
          windowEnd: this.syncPolicy.windowEnd,
          maxBatchEvents: this.syncPolicy.maxBatchEvents,
          catchUpMissedWindow: this.syncPolicy.catchUpMissedWindow,
        },
      }
    }

    const [inst, counts, syncState, storageHealth] = await Promise.all([
      this.store.getOrCreateInstallation(),
      this.store.getCounts(),
      this.store.getSyncState(),
      this.store.getStorageHealth(),
    ])
    this.cachedInstallationId = inst.installationId

    const syncStatus: TelemetryHealthSnapshot['syncStatus'] = syncState.authPaused
      ? 'paused_auth'
      : syncState.activeBatchId
        ? 'syncing'
        : syncState.consecutiveFailures > 0
          ? 'error'
          : counts.pendingCount > 0 && !this.syncPolicy.endpointUrl
            ? 'offline'
            : counts.pendingCount > 0
              ? 'window_pending'
              : 'idle'

    return {
      installationId: inst.installationId,
      dbVersion: TELEMETRY_DB_VERSION,
      storageStatus:
        storageHealth.dataGapDetected || counts.estimatedBytes > 40 * 1024 * 1024 ? 'degraded' : 'healthy',
      syncStatus,
      pendingCount: counts.pendingCount,
      inFlightCount: counts.inFlightCount,
      acknowledgedCount: counts.acknowledgedCount,
      quarantinedCount: counts.quarantinedCount,
      estimatedBytes: counts.estimatedBytes,
      oldestPendingAtMs: counts.oldestPendingAtMs,
      lastSuccessfulSyncAtMs: syncState.lastSuccessfulSyncAtMs,
      lastSyncAttemptAtMs: syncState.lastSyncAttemptAtMs,
      lastSyncError: syncState.lastSyncError,
      consecutiveFailures: syncState.consecutiveFailures,
      dataGapDetected: storageHealth.dataGapDetected,
      dataGapReason: storageHealth.dataGapReason,
      droppedDebugCount: Math.max(this.droppedDebugCount, storageHealth.droppedDebugCount),
      droppedCriticalCount: Math.max(this.droppedCriticalCount, storageHealth.droppedCriticalCount ?? 0),
      desktopMirrorAvailable: Boolean(this.desktopMirrorStatus?.()),
      desktopMirroredCount: counts.desktopMirroredCount,
      syncPolicy: {
        enabled: this.syncPolicy.enabled,
        timezone: this.syncPolicy.timezone,
        windowStart: this.syncPolicy.windowStart,
        windowEnd: this.syncPolicy.windowEnd,
        maxBatchEvents: this.syncPolicy.maxBatchEvents,
        catchUpMissedWindow: this.syncPolicy.catchUpMissedWindow,
      },
    }
  }

  async exportSanitizedDiagnostics(limit = 200): Promise<TelemetryDiagnosticBundle> {
    await this.flush()
    const health = await this.getHealth()
    const [recent, dead] = this.store.isAvailable
      ? await Promise.all([this.store.listRecentEvents(limit), this.store.listDeadLetters(50)])
      : [[], []]
    return {
      schemaVersion: TELEMETRY_SCHEMA_VERSION,
      exportedAt: new Date(this.now()).toISOString(),
      health,
      events: recent.map(r => sanitizeTelemetryEvent(r.event)),
      quarantinedSummary: dead.map(d => ({
        eventId: d.eventId,
        errorCode: d.errorCode,
        reason: d.reason,
        quarantinedAtMs: d.quarantinedAtMs,
      })),
    }
  }

  getRelease(): TelemetryReleaseInfo {
    return { ...this.release }
  }
}

export async function withWorkflowTelemetry<T>(
  client: TelemetryClient,
  context: WorkflowTelemetryContext,
  fn: (run: ActiveWorkflowRun) => Promise<T>
): Promise<T> {
  const run = client.startWorkflow(context)
  try {
    const result = await fn(run)
    client.completeWorkflow(run.runId, { status: 'success' })
    return result
  } catch (err) {
    client.completeWorkflow(run.runId, { error: err })
    throw err
  }
}

export async function withSpanTelemetry<T>(
  client: TelemetryClient,
  context: Parameters<TelemetryClient['startSpan']>[0],
  fn: (span: ActiveSpan) => Promise<T>
): Promise<T> {
  const span = client.startSpan(context)
  try {
    const result = await fn(span)
    client.completeSpan(span.spanId, { status: 'success' })
    return result
  } catch (err) {
    client.failSpan(span.spanId, err)
    throw err
  }
}

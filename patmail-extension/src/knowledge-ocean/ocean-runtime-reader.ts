/**
 * Read-only local telemetry replay reader for Knowledge Ocean Phase 14.3.
 * - Reads ONLY locally persisted sanitized events via bounded IDB cursors.
 * - Never calls business workflows, triggers uploads, pulls remote commands, or runs WAL recovery.
 * - Strictly isolates by authorized account scope (subjectRef / organizationId / bindingVersion / sourceSystemId).
 * - Uses an explicit display allowlist (never exposes raw attributes, stacks, emails, case data, or WAL payloads).
 * - Cancels in-flight reads, clears scoped cache, and drops stale async responses immediately on A->B->A switch.
 */

import type { TelemetryEventV1 } from '../telemetry/contracts/events'
import { getTelemetryIdentityManager, getTelemetryReadiness, getTelemetryStore } from '../telemetry/core/runtime-singleton'
import type {
  ReplayAuthScope,
  ReplayEventProvenance,
  ReplayEventsPageResult,
  ReplayRunsPageResult,
  ReplayRunSummary,
} from '../telemetry/persistence/indexed-db'
import type { RunIdentitySnapshot } from '../telemetry/identity/contracts'

export type ReplayAccessState =
  | 'authorized'
  | 'collection_disabled'
  | 'unauthenticated'
  | 'conflict'
  | 'unauthorized'
  | 'storage_unavailable'

export interface ReplayStoreAdapter {
  readonly isAvailable: boolean
  listAuthorizedWorkflowRunsPage(options: {
    workflowId: string
    authScope: ReplayAuthScope
    installationId?: string
    cursorSeq?: number
    snapshotMaxSeq?: number
    pageSize?: number
    maxScanRecords?: number
  }): Promise<ReplayRunsPageResult>
  listAuthorizedRunEventsPage(options: {
    workflowId: string
    runId: string
    authScope: ReplayAuthScope
    installationId?: string
    afterSequence?: number
    snapshotMaxSeq?: number
    pageSize?: number
    maxScanRecords?: number
  }): Promise<ReplayEventsPageResult>
}

export interface ScopedRunQuery {
  workflowId: string
  installationId?: string
  cursorSeq?: number
  snapshotMaxSeq?: number
  pageSize?: number
  signal?: AbortSignal
}

export interface ScopedEventQuery {
  workflowId: string
  runId: string
  installationId?: string
  snapshotMaxSeq?: number
  pageSize?: number
  maxPages?: number
  signal?: AbortSignal
}

export interface OceanRuntimeReaderOptions {
  store?: ReplayStoreAdapter
  getIdentitySnapshot?: () => RunIdentitySnapshot | null
  getOrganizationId?: () => string | null
  isCollectionEnabled?: () => boolean
  maxEventPages?: number
  eventPageSize?: number
  maxCacheEntries?: number
}

export type ReplayRunsLoadResult =
  | {
      ok: true
      accessState: 'authorized'
      runs: ReplayRunSummary[]
      nextCursorSeq: number
      snapshotMaxSeq?: number
      done: boolean
      truncated: boolean
      scannedCount: number
      dataGapDetected: boolean
      dataGapReason?: string
      partiallyExpired: boolean
    }
  | {
      ok: false
      accessState: ReplayAccessState
      reason: string
      runs: []
      done: true
      truncated: false
    }

export type ReplayEventsLoadResult =
  | {
      ok: true
      accessState: 'authorized'
      events: TelemetryEventV1[]
      eventProvenance: Record<string, ReplayEventProvenance>
      snapshotMaxSeq?: number
      truncated: boolean
      pagesRead: number
      dataGapDetected: boolean
      dataGapReason?: string
      partiallyExpired: boolean
    }
  | {
      ok: false
      accessState: ReplayAccessState
      reason: string
      events: []
      eventProvenance: Record<string, never>
      truncated: false
    }

/** Strict display allowlist for runtime replay events (never denylist-only). */
const DISPLAY_ALLOWED_ATTR_KEYS = new Set([
  'httpMethod',
  'httpStatus',
  'apiHost',
  'apiPath',
  'apiAction',
  'targetSystem',
  'sourceSystemId',
  'transport',
  'requestKind',
  'metricId',
  'businessUnit',
  'unitLabel',
  'measurementVersion',
  'walSlot',
  'walState',
  'walStep',
  'walOnce',
  'componentId',
  'recoverable',
  'retryAttempt',
  'maxAttempts',
  'cancelReason',
  'gateReason',
  'reason',
  'contextSource',
  'visitId',
  'operationId',
  'stage',
  'module',
  'platform',
  'assetNodeId',
  'catalogVersion',
])

const CANONICAL_NODE_ID_RE = /^[a-zA-Z]+:[A-Za-z0-9_.:/@-]{1,160}$/
const SECRET_LIKE_RE = /(?:cookie|authorization|bearer\s+|sk-[a-z0-9_-]{8,}|eyJ[a-z0-9_-]{8,})/i

export function redactEventForReplay(ev: TelemetryEventV1): TelemetryEventV1 {
  const safeAttrs: Record<string, string | number | boolean> = {}
  if (ev.attributes && typeof ev.attributes === 'object') {
    for (const [k, v] of Object.entries(ev.attributes)) {
      if (!DISPLAY_ALLOWED_ATTR_KEYS.has(k)) continue
      if (typeof v === 'string') {
        if (SECRET_LIKE_RE.test(v)) continue
        if (k === 'assetNodeId' && !CANONICAL_NODE_ID_RE.test(v)) continue
        safeAttrs[k] = v.length > 160 ? `${v.slice(0, 159)}…` : v
      } else if (typeof v === 'number' && Number.isFinite(v)) {
        safeAttrs[k] = v
      } else if (typeof v === 'boolean') {
        safeAttrs[k] = v
      }
    }
  }
  const safeRelease = ev.release
    ? {
        ...(ev.release.extensionVersion ? { extensionVersion: ev.release.extensionVersion } : {}),
        ...(ev.release.buildId ? { buildId: ev.release.buildId } : {}),
        ...(ev.release.compatibilityTarget ? { compatibilityTarget: ev.release.compatibilityTarget } : {}),
      }
    : {}
  return {
    schemaVersion: ev.schemaVersion,
    eventId: ev.eventId,
    installationId: ev.installationId,
    sequence: ev.sequence,
    occurredAt: ev.occurredAt,
    eventType: ev.eventType,
    ...(ev.eventClass ? { eventClass: ev.eventClass } : {}),
    severity: ev.severity,
    source: ev.source,
    release: safeRelease,
    ...(ev.workflow
      ? {
          workflow: {
            workflowId: ev.workflow.workflowId,
            ...(ev.workflow.workflowVersion ? { workflowVersion: ev.workflow.workflowVersion } : {}),
            ...(ev.workflow.categoryId ? { categoryId: ev.workflow.categoryId } : {}),
            ...(ev.workflow.runId ? { runId: ev.workflow.runId } : {}),
            ...(ev.workflow.parentRunId ? { parentRunId: ev.workflow.parentRunId } : {}),
            ...(ev.workflow.attemptId ? { attemptId: ev.workflow.attemptId } : {}),
          },
        }
      : {}),
    ...(ev.trace
      ? {
          trace: {
            traceId: ev.trace.traceId,
            ...(ev.trace.spanId ? { spanId: ev.trace.spanId } : {}),
            ...(ev.trace.parentSpanId ? { parentSpanId: ev.trace.parentSpanId } : {}),
            ...(ev.trace.stepId ? { stepId: ev.trace.stepId } : {}),
            ...(ev.trace.capabilityId ? { capabilityId: ev.trace.capabilityId } : {}),
          },
        }
      : {}),
    ...(ev.outcome
      ? {
          outcome: {
            status: ev.outcome.status,
            ...(typeof ev.outcome.durationMs === 'number' && Number.isFinite(ev.outcome.durationMs)
              ? { durationMs: ev.outcome.durationMs }
              : {}),
            ...(ev.outcome.errorCode ? { errorCode: ev.outcome.errorCode } : {}),
            ...(ev.outcome.errorCategory ? { errorCategory: ev.outcome.errorCategory } : {}),
            ...(ev.outcome.certainty ? { certainty: ev.outcome.certainty } : {}),
            ...(ev.outcome.sideEffectState ? { sideEffectState: ev.outcome.sideEffectState } : {}),
          },
        }
      : {}),
    ...(Object.keys(safeAttrs).length > 0 ? { attributes: safeAttrs } : {}),
  }
}

function authScopeKey(scope: ReplayAuthScope | null): string {
  if (!scope) return 'none'
  return `${scope.organizationId ?? ''}\u0000${scope.subjectRef}\u0000${scope.sourceSystemId ?? ''}\u0000${scope.bindingVersion ?? ''}`
}

export function resolveReplayAccessState(input: {
  storeAvailable: boolean
  collectionEnabled?: boolean
  identity: RunIdentitySnapshot | null
  organizationId?: string | null
}): { accessState: ReplayAccessState; authScope: ReplayAuthScope | null; reason: string } {
  if (input.collectionEnabled === false) {
    return { accessState: 'collection_disabled', authScope: null, reason: '本地遥测采集已禁用，暂无可回放运行记录' }
  }
  if (!input.storeAvailable) {
    return { accessState: 'storage_unavailable', authScope: null, reason: '本地 IndexedDB 不可用' }
  }
  const id = input.identity
  if (!id) {
    return { accessState: 'unauthenticated', authScope: null, reason: '当前未登录或尚未确认身份' }
  }
  if (id.state === 'conflict') {
    return { accessState: 'conflict', authScope: null, reason: '检测到账号归属冲突，已阻止回放读取' }
  }
  if (id.state === 'unknown' || id.state === 'legacy') {
    return { accessState: 'unauthenticated', authScope: null, reason: '未确认授权账号，无法读取本地回放记录' }
  }
  if (!id.subjectRef || !id.subjectRef.trim()) {
    return { accessState: 'unauthorized', authScope: null, reason: '当前账号缺少有效授权标识' }
  }
  return {
    accessState: 'authorized',
    authScope: {
      subjectRef: id.subjectRef,
      ...(input.organizationId ? { organizationId: input.organizationId } : {}),
      ...(id.bindingVersion !== undefined ? { bindingVersion: id.bindingVersion } : {}),
      ...(id.sourceSystemId ? { sourceSystemId: id.sourceSystemId } : {}),
    },
    reason: '',
  }
}

export function createOceanRuntimeReader(options: OceanRuntimeReaderOptions = {}) {
  const store: ReplayStoreAdapter = options.store ?? getTelemetryStore()
  const getIdentity = options.getIdentitySnapshot ?? (() => getTelemetryIdentityManager().captureRunIdentitySnapshot())
  const getOrgId =
    options.getOrganizationId ??
    (() => {
      try {
        return getTelemetryStore().getAuthoritativeScopeSnapshot()?.organizationId ?? null
      } catch {
        return null
      }
    })
  const checkCollectionEnabled =
    options.isCollectionEnabled ??
    (() => {
      try {
        return getTelemetryReadiness().state !== 'disabled'
      } catch {
        return true
      }
    })
  const maxEventPages = Math.max(1, Math.min(options.maxEventPages ?? 20, 40))
  const eventPageSize = Math.max(50, Math.min(options.eventPageSize ?? 250, 500))
  const maxCacheEntries = Math.max(1, Math.min(options.maxCacheEntries ?? 32, 128))

  let scopeEpoch = 1
  let activeControllers = new Set<AbortController>()
  const scopedRunsCache = new Map<string, ReplayRunsLoadResult>()
  const scopedEventsCache = new Map<string, ReplayEventsLoadResult>()

  function trimCache<T>(map: Map<string, T>): void {
    while (map.size > maxCacheEntries) {
      const oldest = map.keys().next().value
      if (oldest === undefined) break
      map.delete(oldest)
    }
  }

  function trackController(external?: AbortSignal): { controller: AbortController; cleanup: () => void } {
    const controller = new AbortController()
    activeControllers.add(controller)
    const onAbort = () => controller.abort(external?.reason)
    if (external) {
      if (external.aborted) controller.abort(external.reason)
      else external.addEventListener('abort', onAbort, { once: true })
    }
    return {
      controller,
      cleanup: () => {
        activeControllers.delete(controller)
        external?.removeEventListener('abort', onAbort)
      },
    }
  }

  function invalidateScope(reason = 'scope_changed'): number {
    scopeEpoch += 1
    scopedRunsCache.clear()
    scopedEventsCache.clear()
    for (const ac of activeControllers) {
      try {
        ac.abort(reason)
      } catch {
        // ignore abort listener errors
      }
    }
    activeControllers = new Set()
    return scopeEpoch
  }

  function getScopeEpoch(): number {
    return scopeEpoch
  }

  function resolveCurrent() {
    return resolveReplayAccessState({
      storeAvailable: store.isAvailable,
      collectionEnabled: checkCollectionEnabled(),
      identity: getIdentity(),
      organizationId: getOrgId(),
    })
  }

  function isStillAuthorizedFor(startEpoch: number, startScopeKey: string, signal: AbortSignal): boolean {
    if (startEpoch !== scopeEpoch || signal.aborted) return false
    const now = resolveCurrent()
    return now.authScope !== null && authScopeKey(now.authScope) === startScopeKey
  }

  function getAccessStatus(): { accessState: ReplayAccessState; reason: string } {
    const resolved = resolveCurrent()
    return { accessState: resolved.accessState, reason: resolved.reason }
  }

  async function listRunsPage(input: ScopedRunQuery): Promise<ReplayRunsLoadResult> {
    const startEpoch = scopeEpoch
    const resolved = resolveCurrent()
    if (!resolved.authScope) {
      return { ok: false, accessState: resolved.accessState, reason: resolved.reason, runs: [], done: true, truncated: false }
    }
    if (input.signal?.aborted) {
      return { ok: false, accessState: resolved.accessState, reason: 'aborted', runs: [], done: true, truncated: false }
    }
    const startKey = authScopeKey(resolved.authScope)
    const cacheKey = `${startEpoch}|${startKey}|${input.workflowId}|${input.installationId ?? ''}|${input.cursorSeq ?? ''}|${input.snapshotMaxSeq ?? ''}|${input.pageSize ?? ''}`
    if (scopedRunsCache.has(cacheKey)) {
      return scopedRunsCache.get(cacheKey)!
    }

    const { controller, cleanup } = trackController(input.signal)
    try {
      if (controller.signal.aborted) {
        return { ok: false, accessState: resolved.accessState, reason: 'aborted', runs: [], done: true, truncated: false }
      }
      const page = await store.listAuthorizedWorkflowRunsPage({
        workflowId: input.workflowId,
        authScope: resolved.authScope,
        installationId: input.installationId,
        cursorSeq: input.cursorSeq,
        snapshotMaxSeq: input.snapshotMaxSeq,
        pageSize: input.pageSize,
      })
      if (!isStillAuthorizedFor(startEpoch, startKey, controller.signal)) {
        return {
          ok: false,
          accessState: getAccessStatus().accessState,
          reason: startEpoch !== scopeEpoch ? 'scope_changed' : 'aborted',
          runs: [],
          done: true,
          truncated: false,
        }
      }
      const result: ReplayRunsLoadResult = {
        ok: true,
        accessState: 'authorized',
        runs: page.runs,
        nextCursorSeq: page.nextCursorSeq,
        ...(page.snapshotMaxSeq !== undefined ? { snapshotMaxSeq: page.snapshotMaxSeq } : {}),
        done: page.done,
        truncated: page.truncated,
        scannedCount: page.scannedCount,
        dataGapDetected: Boolean(page.dataGapDetected),
        ...(page.dataGapReason ? { dataGapReason: page.dataGapReason } : {}),
        partiallyExpired: Boolean(page.partiallyExpired),
      }
      scopedRunsCache.set(cacheKey, result)
      trimCache(scopedRunsCache)
      return result
    } catch (err) {
      return {
        ok: false,
        accessState: 'storage_unavailable',
        reason: err instanceof Error ? err.message : '读取本地运行记录失败',
        runs: [],
        done: true,
        truncated: false,
      }
    } finally {
      cleanup()
    }
  }

  async function loadRunEvents(input: ScopedEventQuery): Promise<ReplayEventsLoadResult> {
    const startEpoch = scopeEpoch
    const resolved = resolveCurrent()
    if (!resolved.authScope) {
      return { ok: false, accessState: resolved.accessState, reason: resolved.reason, events: [], eventProvenance: {}, truncated: false }
    }
    if (input.signal?.aborted) {
      return { ok: false, accessState: resolved.accessState, reason: 'aborted', events: [], eventProvenance: {}, truncated: false }
    }
    const limitPages = Math.max(1, Math.min(input.maxPages ?? maxEventPages, 40))
    const size = Math.max(50, Math.min(input.pageSize ?? eventPageSize, 500))
    const startKey = authScopeKey(resolved.authScope)
    const cacheKey = `${startEpoch}|${startKey}|${input.workflowId}|${input.runId}|${input.installationId ?? ''}|${input.snapshotMaxSeq ?? ''}|${size}|${limitPages}`
    if (scopedEventsCache.has(cacheKey)) {
      return scopedEventsCache.get(cacheKey)!
    }

    const { controller, cleanup } = trackController(input.signal)
    const collected: TelemetryEventV1[] = []
    const provenance: Record<string, ReplayEventProvenance> = {}
    let afterSequence = 0
    let snapshotMaxSeq = input.snapshotMaxSeq
    let pagesRead = 0
    let truncated = false
    let dataGapDetected = false
    let dataGapReason: string | undefined
    let partiallyExpired = false

    try {
      while (pagesRead < limitPages) {
        if (!isStillAuthorizedFor(startEpoch, startKey, controller.signal)) {
          return {
            ok: false,
            accessState: getAccessStatus().accessState,
            reason: startEpoch !== scopeEpoch ? 'scope_changed' : 'aborted',
            events: [],
            eventProvenance: {},
            truncated: false,
          }
        }
        const page = await store.listAuthorizedRunEventsPage({
          workflowId: input.workflowId,
          runId: input.runId,
          authScope: resolved.authScope,
          installationId: input.installationId,
          afterSequence,
          snapshotMaxSeq,
          pageSize: size,
        })
        if (!isStillAuthorizedFor(startEpoch, startKey, controller.signal)) {
          return {
            ok: false,
            accessState: getAccessStatus().accessState,
            reason: startEpoch !== scopeEpoch ? 'scope_changed' : 'aborted',
            events: [],
            eventProvenance: {},
            truncated: false,
          }
        }
        if (snapshotMaxSeq === undefined && page.snapshotMaxSeq !== undefined) {
          snapshotMaxSeq = page.snapshotMaxSeq
        }
        if (page.dataGapDetected) {
          dataGapDetected = true
          if (page.dataGapReason) dataGapReason = page.dataGapReason
        }
        if (page.partiallyExpired) partiallyExpired = true
        pagesRead += 1
        for (const ev of page.events) {
          collected.push(redactEventForReplay(ev))
        }
        if (page.eventProvenance) {
          Object.assign(provenance, page.eventProvenance)
        }
        if (page.done) break
        if (page.nextAfterSequence <= afterSequence) {
          truncated = true
          break
        }
        afterSequence = page.nextAfterSequence
        if (pagesRead >= limitPages) {
          truncated = true
        }
      }
      const result: ReplayEventsLoadResult = {
        ok: true,
        accessState: 'authorized',
        events: collected,
        eventProvenance: provenance,
        ...(snapshotMaxSeq !== undefined ? { snapshotMaxSeq } : {}),
        truncated,
        pagesRead,
        dataGapDetected,
        ...(dataGapReason ? { dataGapReason } : {}),
        partiallyExpired,
      }
      scopedEventsCache.set(cacheKey, result)
      trimCache(scopedEventsCache)
      return result
    } catch (err) {
      return {
        ok: false,
        accessState: 'storage_unavailable',
        reason: err instanceof Error ? err.message : '读取运行事件失败',
        events: [],
        eventProvenance: {},
        truncated: false,
      }
    } finally {
      cleanup()
    }
  }

  return {
    getAccessStatus,
    getScopeEpoch,
    invalidateScope,
    listRunsPage,
    loadRunEvents,
    // Spec-aligned ReplayReader interface aliases
    listRuns: (query: ScopedRunQuery, signal?: AbortSignal) => listRunsPage({ ...query, signal: signal ?? query.signal }),
    readEvents: (query: ScopedEventQuery, signal?: AbortSignal) => loadRunEvents({ ...query, signal: signal ?? query.signal }),
  }
}

import type { EnrollmentScopeSnapshot, TelemetryActorInfo, TelemetryEventInput } from '../contracts/events'
import type { AuthoritativeEnrollmentScope } from '../persistence/indexed-db'
import {
  buildNetworkTelemetryEvent,
  normalizeNetworkObservation,
  type NetworkCorrelationContext,
  type RawNetworkObservation,
} from './normalizer'
import { recordNetworkObserverStat } from './stats'

export interface ContentNetworkBatchDeps {
  ensureRuntimeReady: () => Promise<boolean>
  hydrateAuthoritativeScope: () => Promise<AuthoritativeEnrollmentScope | null>
  isCollectionAllowed: () => boolean
  matchTabContext: (tabId: number | undefined, startedAtMs?: number) => NetworkCorrelationContext | undefined
  resolveWorkflowId: (rawId?: string) => string | undefined
  captureSnapshot: (baseCtx?: NetworkCorrelationContext) => NetworkCorrelationContext
  isBeforeLastActorSwitch: (startedAtMs?: number) => boolean
  getActorForEpoch?: (epoch: number) => TelemetryActorInfo | undefined
  excludedOrigins: ReadonlySet<string>
  emit: (event: TelemetryEventInput) => void
}

export interface ContentNetworkBatchResult {
  accepted: number
  dropped: number
  reason?: string
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function readPositiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : undefined
}

/**
 * Authoritative Background SW ingestor for content-script network batches (P0 + P1).
 *
 * - Waits for SW runtime bootstrap and authoritative IndexedDB scope hydration BEFORE accepting any record.
 * - Drops any record missing `scopeRef`/`enrollmentGeneration`, or whose scope does not strictly match
 *   the current authoritative scope (survives SW restart, O1->O2->O1, same-ms switches, and clock skew).
 * - Resolves same-org A->B actors using SW-only epoch snapshots or marks `actorUnresolved` after restart
 *   so stale unscoped requests are never attributed to the new account.
 */
export async function ingestContentNetworkBatch(
  records: unknown[],
  tabId: number | undefined,
  deps: ContentNetworkBatchDeps,
): Promise<ContentNetworkBatchResult> {
  const ready = await deps.ensureRuntimeReady()
  if (!ready) {
    return { accepted: 0, dropped: records.length, reason: 'runtime_not_ready' }
  }
  const authScope = await deps.hydrateAuthoritativeScope()
  if (!authScope || authScope.switching || !authScope.scopeRef) {
    return { accepted: 0, dropped: records.length, reason: 'scope_unavailable' }
  }
  if (!deps.isCollectionAllowed()) {
    return { accepted: 0, dropped: records.length, reason: 'collection_disabled' }
  }

  let accepted = 0
  let dropped = 0
  const frozenEnrollmentScope: EnrollmentScopeSnapshot = {
    ...(authScope.organizationId ? { organizationId: authScope.organizationId } : {}),
    enrollmentGeneration: authScope.enrollmentGeneration,
    scopeRef: authScope.scopeRef,
  }

  for (const item of records.slice(0, 100)) {
    if (!isPlainRecord(item) || typeof item.url !== 'string') {
      dropped += 1
      continue
    }
    recordNetworkObserverStat('contentRecordsReceived')

    const recScopeRef = typeof item.scopeRef === 'string' && item.scopeRef.trim() ? item.scopeRef.trim() : undefined
    const recGen = readPositiveInt(item.enrollmentGeneration)
    const recActorEpoch = readPositiveInt(item.actorEpoch)
    if (!recScopeRef || recGen === undefined || recScopeRef !== authScope.scopeRef || recGen !== authScope.enrollmentGeneration) {
      dropped += 1
      continue
    }

    const startedAtMs = typeof item.startedAtMs === 'number' && Number.isFinite(item.startedAtMs) ? item.startedAtMs : undefined
    const rawCtx = deps.matchTabContext(tabId, startedAtMs)
    const canonicalWf = rawCtx?.workflowId ? deps.resolveWorkflowId(rawCtx.workflowId) : undefined
    const scopedCtx = rawCtx
      ? { ...rawCtx, ...(canonicalWf ? { workflowId: canonicalWf } : {}) }
      : undefined

    let resolvedActor: TelemetryActorInfo | undefined = scopedCtx?.actor ? { ...scopedCtx.actor } : undefined
    let actorUnresolved = Boolean(scopedCtx?.actorUnresolved)
    if (!resolvedActor) {
      if (recActorEpoch !== undefined && recActorEpoch !== authScope.actorEpoch) {
        const priorActor = deps.getActorForEpoch?.(recActorEpoch)
        if (priorActor) {
          resolvedActor = { ...priorActor }
        } else {
          actorUnresolved = true
        }
      } else if (recActorEpoch === undefined || (!scopedCtx?.runId && deps.isBeforeLastActorSwitch(startedAtMs))) {
        actorUnresolved = true
      }
    }

    const ctx = deps.captureSnapshot({
      ...(scopedCtx ?? {}),
      ...(resolvedActor ? { actor: resolvedActor } : {}),
      ...(actorUnresolved && !resolvedActor ? { actorUnresolved: true } : {}),
      enrollmentScope: frozenEnrollmentScope,
    })

    const obs: RawNetworkObservation = {
      method: typeof item.method === 'string' ? item.method : 'GET',
      url: item.url,
      ...(typeof item.bodyAction === 'string' ? { bodyAction: item.bodyAction } : {}),
      status: typeof item.status === 'number' ? item.status : null,
      durationMs: typeof item.durationMs === 'number' ? item.durationMs : 0,
      ...(startedAtMs !== undefined ? { startedAtMs } : {}),
      errorKind:
        item.errorKind === 'timeout' || item.errorKind === 'aborted' || item.errorKind === 'network'
          ? item.errorKind
          : null,
      transport: item.transport === 'content-xhr' ? 'content-xhr' : 'content-fetch',
      ...(typeof item.responseBytes === 'number' ? { responseBytes: item.responseBytes } : {}),
    }
    const norm = normalizeNetworkObservation(obs, deps.excludedOrigins)
    if (norm) {
      deps.emit(buildNetworkTelemetryEvent(norm, 'background', ctx))
      accepted += 1
    } else {
      dropped += 1
    }
  }

  return { accepted, dropped }
}

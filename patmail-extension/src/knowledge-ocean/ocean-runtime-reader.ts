/**
 * Read-only local telemetry replay reader for Knowledge Ocean Phase 14.3.
 * - Reads ONLY locally persisted sanitized events via bounded IDB cursors.
 * - Never calls business workflows, triggers uploads, pulls remote commands, or runs WAL recovery.
 * - Strictly isolates by authorized account scope (subjectRef / organizationId / bindingVersion).
 * - Cancels in-flight reads and drops stale async responses immediately on account switch or logout.
 */

import type { TelemetryEventV1 } from '../telemetry/contracts/events'
import { getTelemetryIdentityManager, getTelemetryStore } from '../telemetry/core/runtime-singleton'
import type {
  ReplayAuthScope,
  ReplayEventsPageResult,
  ReplayRunsPageResult,
  ReplayRunSummary,
} from '../telemetry/persistence/indexed-db'
import type { RunIdentitySnapshot } from '../telemetry/identity/contracts'

export type ReplayAccessState =
  | 'authorized'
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
    pageSize?: number
    maxScanRecords?: number
  }): Promise<ReplayRunsPageResult>
  listAuthorizedRunEventsPage(options: {
    workflowId: string
    runId: string
    authScope: ReplayAuthScope
    installationId?: string
    afterSequence?: number
    pageSize?: number
    maxScanRecords?: number
  }): Promise<ReplayEventsPageResult>
}

export interface OceanRuntimeReaderOptions {
  store?: ReplayStoreAdapter
  getIdentitySnapshot?: () => RunIdentitySnapshot | null
  getOrganizationId?: () => string | null
  maxEventPages?: number
  eventPageSize?: number
}

export type ReplayRunsLoadResult =
  | {
      ok: true
      accessState: 'authorized'
      runs: ReplayRunSummary[]
      nextCursorSeq: number
      done: boolean
      truncated: boolean
      scannedCount: number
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
      truncated: boolean
      pagesRead: number
    }
  | {
      ok: false
      accessState: ReplayAccessState
      reason: string
      events: []
      truncated: false
    }

const FORBIDDEN_ATTR_KEYS = new Set([
  'body',
  'emailbody',
  'mailbody',
  'html',
  'raw',
  'rawrequest',
  'rawresponse',
  'requestbody',
  'responsebody',
  'cookie',
  'set-cookie',
  'authorization',
  'token',
  'accesstoken',
  'refreshtoken',
  'password',
  'secret',
  'caseno',
  'customername',
  'idnumber',
  'idcard',
  'phone',
  'email',
])

function redactEventForReplay(ev: TelemetryEventV1): TelemetryEventV1 {
  const safeAttrs: Record<string, string | number | boolean> = {}
  if (ev.attributes && typeof ev.attributes === 'object') {
    for (const [k, v] of Object.entries(ev.attributes)) {
      if (FORBIDDEN_ATTR_KEYS.has(k.toLowerCase())) continue
      if (typeof v === 'string') {
        if (/cookie:|authorization:|bearer\s+/i.test(v)) continue
        safeAttrs[k] = v.length > 160 ? `${v.slice(0, 159)}…` : v
      } else if (typeof v === 'number' || typeof v === 'boolean') {
        safeAttrs[k] = v
      }
    }
  }
  return {
    ...ev,
    ...(Object.keys(safeAttrs).length > 0 ? { attributes: safeAttrs } : { attributes: undefined }),
  }
}

export function resolveReplayAccessState(input: {
  storeAvailable: boolean
  identity: RunIdentitySnapshot | null
  organizationId?: string | null
}): { accessState: ReplayAccessState; authScope: ReplayAuthScope | null; reason: string } {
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
  const getOrgId = options.getOrganizationId ?? (() => null)
  const maxEventPages = Math.max(1, Math.min(options.maxEventPages ?? 20, 40))
  const eventPageSize = Math.max(50, Math.min(options.eventPageSize ?? 250, 500))

  let scopeEpoch = 1
  let activeControllers = new Set<AbortController>()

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

  function getAccessStatus(): { accessState: ReplayAccessState; reason: string } {
    const resolved = resolveReplayAccessState({
      storeAvailable: store.isAvailable,
      identity: getIdentity(),
      organizationId: getOrgId(),
    })
    return { accessState: resolved.accessState, reason: resolved.reason }
  }

  async function listRunsPage(input: {
    workflowId: string
    installationId?: string
    cursorSeq?: number
    pageSize?: number
    signal?: AbortSignal
  }): Promise<ReplayRunsLoadResult> {
    const startEpoch = scopeEpoch
    const resolved = resolveReplayAccessState({
      storeAvailable: store.isAvailable,
      identity: getIdentity(),
      organizationId: getOrgId(),
    })
    if (!resolved.authScope) {
      return { ok: false, accessState: resolved.accessState, reason: resolved.reason, runs: [], done: true, truncated: false }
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
        pageSize: input.pageSize,
      })
      if (startEpoch !== scopeEpoch || controller.signal.aborted) {
        return {
          ok: false,
          accessState: getAccessStatus().accessState,
          reason: startEpoch !== scopeEpoch ? 'scope_changed' : 'aborted',
          runs: [],
          done: true,
          truncated: false,
        }
      }
      return {
        ok: true,
        accessState: 'authorized',
        runs: page.runs,
        nextCursorSeq: page.nextCursorSeq,
        done: page.done,
        truncated: page.truncated,
        scannedCount: page.scannedCount,
      }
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

  async function loadRunEvents(input: {
    workflowId: string
    runId: string
    installationId?: string
    pageSize?: number
    maxPages?: number
    signal?: AbortSignal
  }): Promise<ReplayEventsLoadResult> {
    const startEpoch = scopeEpoch
    const resolved = resolveReplayAccessState({
      storeAvailable: store.isAvailable,
      identity: getIdentity(),
      organizationId: getOrgId(),
    })
    if (!resolved.authScope) {
      return { ok: false, accessState: resolved.accessState, reason: resolved.reason, events: [], truncated: false }
    }
    const { controller, cleanup } = trackController(input.signal)
    const collected: TelemetryEventV1[] = []
    let afterSequence = 0
    let pagesRead = 0
    let truncated = false
    const limitPages = Math.max(1, Math.min(input.maxPages ?? maxEventPages, 40))
    const size = Math.max(50, Math.min(input.pageSize ?? eventPageSize, 500))

    try {
      while (pagesRead < limitPages) {
        if (startEpoch !== scopeEpoch || controller.signal.aborted) {
          return {
            ok: false,
            accessState: getAccessStatus().accessState,
            reason: startEpoch !== scopeEpoch ? 'scope_changed' : 'aborted',
            events: [],
            truncated: false,
          }
        }
        const page = await store.listAuthorizedRunEventsPage({
          workflowId: input.workflowId,
          runId: input.runId,
          authScope: resolved.authScope,
          installationId: input.installationId,
          afterSequence,
          pageSize: size,
        })
        if (startEpoch !== scopeEpoch || controller.signal.aborted) {
          return {
            ok: false,
            accessState: getAccessStatus().accessState,
            reason: startEpoch !== scopeEpoch ? 'scope_changed' : 'aborted',
            events: [],
            truncated: false,
          }
        }
        pagesRead += 1
        for (const ev of page.events) {
          collected.push(redactEventForReplay(ev))
        }
        if (page.truncated) {
          truncated = true
        }
        if (page.done || page.nextAfterSequence <= afterSequence) {
          break
        }
        afterSequence = page.nextAfterSequence
        if (pagesRead >= limitPages && !page.done) {
          truncated = true
        }
      }
      return {
        ok: true,
        accessState: 'authorized',
        events: collected,
        truncated,
        pagesRead,
      }
    } catch (err) {
      return {
        ok: false,
        accessState: 'storage_unavailable',
        reason: err instanceof Error ? err.message : '读取运行事件失败',
        events: [],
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
  }
}

/**
 * Background PluginActivityCoordinator: single authoritative busy/idle state owner in SW.
 * Zero dependency on src/telemetry/ so disabling collection never disables busy protection.
 */

import {
  DEFAULT_ACTIVITY_POLICY_PARAMS,
  isValidActivityBridgeMessage,
  type ActivityCategory,
  type ActivityDiagnosticReport,
  type ActivityPolicyParams,
  type PluginActivitySnapshot,
  type PluginActivityState,
  type SyncActivityState,
} from './contracts'
import {
  createInitialActivityState,
  evaluateActivitySnapshot,
  reduceActivityState,
  type ActivityAction,
  type SnapshotGateOptions,
} from './reducer'
import { ChromeActivityStorageAdapter, type ActivityStorageAdapter } from './storage-adapter'

export type ActivityChangeListener = (snapshot: PluginActivitySnapshot) => void

export interface PluginActivityCoordinatorOptions {
  storage?: ActivityStorageAdapter
  now?: () => number
  params?: Partial<ActivityPolicyParams>
  getUnresolvedCount?: () => Promise<number>
  isOnline?: () => boolean
  isPolicyEligible?: () => boolean
  isAuthPaused?: () => boolean
}

export class PluginActivityCoordinator {
  private state: PluginActivityState
  private readonly storage: ActivityStorageAdapter
  private readonly now: () => number
  private params: ActivityPolicyParams
  private getUnresolvedCount?: () => Promise<number>
  private isOnline: () => boolean
  private isPolicyEligible: () => boolean
  private isAuthPaused: () => boolean
  private readonly listeners = new Set<ActivityChangeListener>()
  private readonly portToContext = new Map<unknown, string>()
  private persistTimer: ReturnType<typeof setTimeout> | null = null
  private lastBusinessState: PluginActivitySnapshot['businessState'] = 'INITIALIZING'

  constructor(options: PluginActivityCoordinatorOptions = {}) {
    this.now = options.now ?? (() => Date.now())
    this.storage = options.storage ?? new ChromeActivityStorageAdapter()
    this.params = { ...DEFAULT_ACTIVITY_POLICY_PARAMS, ...(options.params ?? {}) }
    this.getUnresolvedCount = options.getUnresolvedCount
    this.isOnline = options.isOnline ?? (() => (typeof navigator === 'undefined' ? true : navigator.onLine !== false))
    this.isPolicyEligible = options.isPolicyEligible ?? (() => true)
    this.isAuthPaused = options.isAuthPaused ?? (() => false)
    this.state = createInitialActivityState(this.now())
  }

  updateParams(patch: Partial<ActivityPolicyParams>): void {
    this.params = { ...this.params, ...patch }
  }

  /** Allow singleton consumers (e.g. background/index.ts) to attach live runtime callbacks after creation. */
  configure(options: Partial<Pick<PluginActivityCoordinatorOptions, 'getUnresolvedCount' | 'isOnline' | 'isPolicyEligible' | 'isAuthPaused' | 'params'>>): void {
    if (options.getUnresolvedCount) this.getUnresolvedCount = options.getUnresolvedCount
    if (options.isOnline) this.isOnline = options.isOnline
    if (options.isPolicyEligible) this.isPolicyEligible = options.isPolicyEligible
    if (options.isAuthPaused) this.isAuthPaused = options.isAuthPaused
    if (options.params) this.params = { ...this.params, ...options.params }
  }

  getParams(): Readonly<ActivityPolicyParams> {
    return this.params
  }

  subscribe(listener: ActivityChangeListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private dispatch(action: ActivityAction, persist = true): void {
    const prev = this.state
    this.state = reduceActivityState(prev, action)
    if (this.state === prev) return
    const snap = this.getSnapshot()
    if (snap.businessState !== this.lastBusinessState || this.state.snapshotVersion !== prev.snapshotVersion) {
      this.lastBusinessState = snap.businessState
      for (const listener of this.listeners) {
        try {
          listener(snap)
        } catch {
          // Isolate observer errors
        }
      }
    }
    if (persist) {
      this.schedulePersist()
    }
  }

  private schedulePersist(): void {
    if (this.persistTimer !== null) return
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null
      void this.flushPersistence()
    }, 50)
  }

  async flushPersistence(): Promise<void> {
    await this.storage.save({
      schemaVersion: 1,
      activeRecords: Object.values(this.state.records),
      idleSinceMs: this.state.idleSinceMs,
      savedAtMs: this.now(),
    })
  }

  async hydrateAndRecover(): Promise<PluginActivitySnapshot> {
    const nowMs = this.now()
    this.dispatch({ type: 'set_recovery_in_progress', inProgress: true, nowMs }, false)
    try {
      const saved = await this.storage.load()
      if (saved && saved.activeRecords.length > 0) {
        this.dispatch(
          {
            type: 'hydrate_records',
            records: saved.activeRecords,
            idleSinceMs: saved.idleSinceMs,
            nowMs,
            params: this.params,
          },
          false,
        )
      }
      const unresolved = this.getUnresolvedCount ? await this.getUnresolvedCount().catch(() => 0) : 0
      this.dispatch(
        {
          type: 'mark_initialized',
          nowMs: this.now(),
          persistedUnresolvedCount: unresolved,
        },
        true,
      )
    } catch {
      this.dispatch({ type: 'mark_initialized', nowMs: this.now() }, false)
    }
    return this.getSnapshot()
  }

  /** Direct background-side operation registration (e.g., export, download, recovery). */
  beginBackgroundOperation(category: ActivityCategory, operationId: string): () => void {
    this.dispatch({
      type: 'register',
      kind: 'operation',
      contextInstanceId: 'background',
      id: operationId,
      category,
      nowMs: this.now(),
      params: this.params,
    })
    let released = false
    return () => {
      if (released) return
      released = true
      this.dispatch({
        type: 'release',
        kind: 'operation',
        contextInstanceId: 'background',
        id: operationId,
        nowMs: this.now(),
      })
    }
  }

  async withBackgroundOperation<T>(
    category: ActivityCategory,
    operationId: string,
    fn: () => Promise<T> | T,
  ): Promise<T> {
    const done = this.beginBackgroundOperation(category, operationId)
    try {
      return await fn()
    } finally {
      done()
    }
  }

  setPersistedUnresolvedCount(count: number): void {
    this.dispatch({ type: 'set_persisted_unresolved', count, nowMs: this.now() }, false)
  }

  async refreshPersistedUnresolvedCount(): Promise<number> {
    if (!this.getUnresolvedCount) return this.state.persistedUnresolvedCount
    const count = await this.getUnresolvedCount().catch(() => this.state.persistedUnresolvedCount)
    this.setPersistedUnresolvedCount(count)
    return count
  }

  setSyncState(syncState: SyncActivityState, holderId?: string | null): void {
    this.dispatch({ type: 'set_sync_state', syncState, holderId, nowMs: this.now() }, false)
  }

  recordServerContact(atMs = this.now()): void {
    this.dispatch({ type: 'record_server_contact', atMs }, false)
  }

  sweepLeases(nowMs = this.now()): void {
    this.dispatch({ type: 'sweep_leases', nowMs, params: this.params })
  }

  forceClearRecord(key: string): void {
    this.dispatch({ type: 'force_clear_record', key, nowMs: this.now() })
  }

  handleBridgeMessage(
    raw: unknown,
    sender: { id?: string; tab?: { id?: number } },
    expectedExtensionId?: string,
  ): { ok: boolean; error?: string } {
    if (expectedExtensionId && sender.id !== expectedExtensionId) {
      return { ok: false, error: 'forbidden_sender' }
    }
    if (!isValidActivityBridgeMessage(raw)) {
      return { ok: false, error: 'invalid_activity_message' }
    }
    const nowMs = this.now()
    const tabId = sender.tab?.id
    switch (raw.type) {
      case 'run_started':
        this.dispatch({
          type: 'register',
          kind: 'run',
          contextInstanceId: raw.contextInstanceId,
          id: raw.runId,
          category: 'workflow_run',
          workflowId: raw.workflowId,
          tabId,
          generation: raw.generation,
          nowMs,
          params: this.params,
        })
        return { ok: true }
      case 'run_finished':
        this.dispatch({
          type: 'release',
          kind: 'run',
          contextInstanceId: raw.contextInstanceId,
          id: raw.runId,
          generation: raw.generation,
          nowMs,
        })
        return { ok: true }
      case 'operation_started':
        this.dispatch({
          type: 'register',
          kind: 'operation',
          contextInstanceId: raw.contextInstanceId,
          id: raw.operationId,
          category: raw.category,
          tabId,
          generation: raw.generation,
          nowMs,
          params: this.params,
        })
        return { ok: true }
      case 'operation_finished':
        this.dispatch({
          type: 'release',
          kind: 'operation',
          contextInstanceId: raw.contextInstanceId,
          id: raw.operationId,
          generation: raw.generation,
          nowMs,
        })
        return { ok: true }
      case 'heartbeat':
        this.dispatch({
          type: 'heartbeat',
          contextInstanceId: raw.contextInstanceId,
          tabId,
          activeRunIds: raw.activeRunIds,
          activeOperationIds: raw.activeOperationIds,
          nowMs,
          params: this.params,
        })
        return { ok: true }
      case 'context_closing':
        this.dispatch({
          type: 'context_disconnected',
          contextInstanceId: raw.contextInstanceId,
          confirmDead: true,
          nowMs,
        })
        return { ok: true }
    }
  }

  trackPort(port: unknown, contextInstanceId: string, tabId?: number): void {
    this.portToContext.set(port, contextInstanceId)
    this.dispatch({ type: 'context_connected', contextInstanceId, tabId, nowMs: this.now() }, false)
  }

  handlePortDisconnect(port: unknown): void {
    const ctxId = this.portToContext.get(port)
    if (!ctxId) return
    this.portToContext.delete(port)
    this.dispatch({
      type: 'context_disconnected',
      contextInstanceId: ctxId,
      confirmDead: false,
      nowMs: this.now(),
    })
  }

  getSnapshot(gates: SnapshotGateOptions = {}): PluginActivitySnapshot {
    const nowMs = this.now()
    return evaluateActivitySnapshot(this.state, nowMs, {
      online: gates.online ?? this.isOnline(),
      policyEligible: gates.policyEligible ?? this.isPolicyEligible(),
      authPaused: gates.authPaused ?? this.isAuthPaused(),
      holderId: gates.holderId,
      params: gates.params ?? this.params,
    })
  }

  getDiagnostics(): ActivityDiagnosticReport {
    const nowMs = this.now()
    const snapshot = this.getSnapshot()
    const activeRecords = Object.values(this.state.records)
    const staleRecoveryEligibleKeys = activeRecords
      .filter(r => r.state === 'unknown_probing' && nowMs - r.lastSeenAtMs >= this.params.maxStaleRecoveryMs)
      .map(r => r.key)
    return {
      snapshot,
      activeRecords,
      contextCount: Object.keys(this.state.contexts).length,
      persistedUnresolvedCount: this.state.persistedUnresolvedCount,
      unknownProbingCount: activeRecords.filter(r => r.state === 'unknown_probing').length,
      staleRecoveryEligibleKeys,
    }
  }

  dispose(): void {
    if (this.persistTimer !== null) {
      clearTimeout(this.persistTimer)
      this.persistTimer = null
    }
    this.listeners.clear()
    this.portToContext.clear()
  }
}

let sharedCoordinator: PluginActivityCoordinator | null = null

export function getPluginActivityCoordinator(): PluginActivityCoordinator {
  if (!sharedCoordinator) {
    sharedCoordinator = new PluginActivityCoordinator()
  }
  return sharedCoordinator
}

export function resetPluginActivityCoordinatorForTests(): void {
  if (sharedCoordinator) {
    sharedCoordinator.dispose()
    sharedCoordinator = null
  }
}

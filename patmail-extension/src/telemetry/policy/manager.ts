import type { TelemetrySyncPolicy } from '../contracts/events'
import { invalidateDiscoveryCache } from '../discovery/plan-builder'
import {
  DEFAULT_RUNTIME_POLICY,
  TELEMETRY_POLICY_STORAGE_KEY,
  type ActiveDiagnosticPolicy,
  type TelemetryPolicyV1,
} from './contracts'
import { validateTelemetryPolicy } from './validator'

export const TELEMETRY_POLICY_REFRESH_ALARM = 'patmail.telemetry.policy_refresh'

export interface PolicyRefreshResult {
  status: 'updated' | 'not_modified' | 'offline' | 'rejected' | 'skipped'
  revision: number
  error?: string
}

export interface PolicyManagerOptions {
  fetchImpl?: typeof fetch
  getServerBaseUrl?: () => Promise<string>
  getAuthToken?: () => Promise<string | null>
  isNetworkEnabled?: () => Promise<boolean>
  requestTimeoutMs?: number
  now?: () => number
}

type PolicyListener = (policy: Readonly<TelemetryPolicyV1>) => void

function hasChromeStorage(): boolean {
  return typeof chrome !== 'undefined' && typeof chrome.storage?.local?.get === 'function'
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`
}

function basePolicyDigest(policy: Readonly<TelemetryPolicyV1>): string {
  const { activeDiagnostic: _diag, etag: _etag, ...rest } = policy
  return stableJson(rest)
}

function diagnosticDigest(diag: ActiveDiagnosticPolicy | null | undefined): string {
  return stableJson(diag ?? null)
}

export function ensureTelemetryPolicyRefreshAlarm(
  alarmsApi?: typeof chrome.alarms,
  periodInMinutes = 15
): void {
  const api = alarmsApi ?? (typeof chrome !== 'undefined' ? chrome.alarms : undefined)
  if (!api || !Number.isFinite(periodInMinutes) || periodInMinutes <= 0) return
  try {
    const maybe = api.create(TELEMETRY_POLICY_REFRESH_ALARM, { periodInMinutes })
    void Promise.resolve(maybe).catch(() => undefined)
  } catch {
    // Ignore on restricted environments
  }
}

export type PolicyCacheStatus =
  | 'uninitialized'
  | 'loaded'
  | 'empty'
  | 'invalid'
  | 'storage_unavailable'

export class TelemetryPolicyManager {
  private currentPolicy: Readonly<TelemetryPolicyV1> = DEFAULT_RUNTIME_POLICY
  private policyCacheStatus: PolicyCacheStatus = 'uninitialized'
  private lastCheckAtMs?: number
  private lastError?: string
  private readonly listeners = new Set<PolicyListener>()
  private readonly fetchImpl: typeof fetch
  private readonly getServerBaseUrl?: () => Promise<string>
  private readonly getAuthToken?: () => Promise<string | null>
  private readonly isNetworkEnabled?: () => Promise<boolean>
  private readonly requestTimeoutMs: number
  private readonly now: () => number

  private applyQueue: Promise<unknown> = Promise.resolve()
  private inflightRefresh: Promise<PolicyRefreshResult> | null = null
  private storageListener:
    | ((changes: Record<string, chrome.storage.StorageChange>, areaName: string) => void)
    | null = null
  private disposed = false

  constructor(options: PolicyManagerOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis)
    this.getServerBaseUrl = options.getServerBaseUrl
    this.getAuthToken = options.getAuthToken
    this.isNetworkEnabled = options.isNetworkEnabled
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10_000
    this.now = options.now ?? (() => Date.now())
    this.attachStorageWatcher()
  }

  private attachStorageWatcher(): void {
    if (this.storageListener || typeof chrome === 'undefined' || !chrome.storage?.onChanged) return
    this.storageListener = (changes, areaName) => {
      if (this.disposed || areaName !== 'local' || !(TELEMETRY_POLICY_STORAGE_KEY in changes)) return
      const nextRaw = changes[TELEMETRY_POLICY_STORAGE_KEY]?.newValue
      if (!nextRaw) return
      // Apply from storage change WITHOUT re-persisting to avoid broadcast loops (R08).
      void this.enqueue(() => this.applyCandidateInternal(nextRaw, false))
    }
    try {
      chrome.storage.onChanged.addListener(this.storageListener)
    } catch {
      this.storageListener = null
    }
  }

  dispose(): void {
    this.disposed = true
    if (this.storageListener && typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
      try {
        chrome.storage.onChanged.removeListener(this.storageListener)
      } catch {
        // Ignore teardown failures
      }
      this.storageListener = null
    }
    this.listeners.clear()
  }

  current(): Readonly<TelemetryPolicyV1> {
    return this.currentPolicy
  }

  getCacheStatus(): PolicyCacheStatus {
    return this.policyCacheStatus
  }

  getLastCheckAtMs(): number | undefined {
    return this.lastCheckAtMs
  }

  getLastError(): string | undefined {
    return this.lastError
  }

  subscribe(listener: PolicyListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  isWorkflowEnabled(workflowId: string): boolean {
    if (!this.currentPolicy.collection.enabled) return false
    const override = this.currentPolicy.workflowOverrides?.[workflowId]
    if (override && override.enabled === false) return false
    return true
  }

  getActiveDiagnostic(workflowId?: string): ActiveDiagnosticPolicy | null {
    const diag = this.currentPolicy.activeDiagnostic
    if (!diag) return null
    const expMs = Date.parse(diag.expiresAt)
    if (!Number.isFinite(expMs) || expMs <= this.now()) return null
    if (workflowId && diag.workflowId !== workflowId && diag.workflowId !== '*') return null
    return diag
  }

  toSyncPolicyPatch(): Partial<TelemetrySyncPolicy> {
    const s = this.currentPolicy.sync
    const r = this.currentPolicy.retry
    return {
      enabled: s.enabled,
      timezone: s.timezone,
      windowStart: s.windowStart,
      windowEnd: s.windowEnd,
      jitterMinutes: s.jitterMinutes,
      maxBatchEvents: s.maxBatchEvents,
      maxBatchBytes: s.maxBatchBytes,
      enableCompression: s.compression === 'gzip',
      catchUpMissedWindow: s.catchUpMissedWindow,
      ackRetentionMs: this.currentPolicy.retention.acknowledgedDays * 24 * 60 * 60 * 1000,
      retryPolicy: {
        baseDelayMs: r.initialDelayMs,
        maxDelayMs: r.maxDelayMs,
        maxAttempts: 6,
        jitterRatio: r.jitterRatio,
      },
    }
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.applyQueue.then(fn, fn)
    this.applyQueue = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  async hydrate(): Promise<Readonly<TelemetryPolicyV1>> {
    if (!hasChromeStorage()) {
      this.policyCacheStatus = 'empty'
      return this.currentPolicy
    }
    try {
      const stored = await chrome.storage.local.get(TELEMETRY_POLICY_STORAGE_KEY)
      const raw = stored ? stored[TELEMETRY_POLICY_STORAGE_KEY] : undefined
      if (raw === undefined || raw === null) {
        this.policyCacheStatus = 'empty'
        return this.currentPolicy
      }
      // Read happens outside the queue so a slow storage read never blocks live updates;
      // applying goes through the serialized monotonic guard so stale cache never overwrites newer policy (R07/R202).
      const res = await this.enqueue(() => this.applyCandidateInternal(raw, false))
      if (res.status === 'rejected' && !res.error?.startsWith('stale_policy_revision:')) {
        this.policyCacheStatus = 'invalid'
      } else {
        this.policyCacheStatus = 'loaded'
      }
    } catch (err) {
      this.lastError = err instanceof Error ? err.message.slice(0, 64) : 'policy_storage_error'
      this.policyCacheStatus = 'storage_unavailable'
    }
    return this.currentPolicy
  }

  private async persistPolicy(policy: Readonly<TelemetryPolicyV1>): Promise<void> {
    if (!hasChromeStorage()) return
    try {
      await chrome.storage.local.set({ [TELEMETRY_POLICY_STORAGE_KEY]: policy })
    } catch {
      // Non-fatal: keep validated in-memory snapshot.
    }
  }

  private notifyListeners(): void {
    for (const listener of this.listeners) {
      try {
        listener(this.currentPolicy)
      } catch {
        // Isolate observer errors so policy updates never break runtime.
      }
    }
  }

  private async applyCandidateInternal(raw: unknown, persist: boolean): Promise<PolicyRefreshResult> {
    const validated = validateTelemetryPolicy(raw, this.now())
    if (!validated.ok) {
      this.lastError = validated.reason
      return { status: 'rejected', revision: this.currentPolicy.revision, error: validated.reason }
    }
    const candidate = validated.policy
    const current = this.currentPolicy

    // Monotonic revision guard (R07)
    if (candidate.revision < current.revision) {
      this.lastError = `stale_policy_revision:${candidate.revision}<${current.revision}`
      return { status: 'rejected', revision: current.revision, error: this.lastError }
    }

    if (candidate.revision === current.revision) {
      const sameBase = basePolicyDigest(candidate) === basePolicyDigest(current)
      if (!sameBase) {
        // Allow upgrading from built-in default revision 0 to server revision 0 on cold boot only
        if (current !== DEFAULT_RUNTIME_POLICY || current.revision !== 0) {
          this.lastError = `policy_revision_conflict:${candidate.revision}`
          return { status: 'rejected', revision: current.revision, error: this.lastError }
        }
      } else {
        const sameDiag = diagnosticDigest(candidate.activeDiagnostic) === diagnosticDigest(current.activeDiagnostic)
        if (sameDiag) {
          this.lastError = undefined
          return { status: 'not_modified', revision: current.revision }
        }
        // Same base revision, diagnostic session toggled/updated/revoked/expired -> apply immediately (R09).
      }
    }

    this.currentPolicy = candidate
    this.lastError = undefined
    invalidateDiscoveryCache(candidate.revision)
    if (persist) {
      await this.persistPolicy(candidate)
    }
    this.notifyListeners()
    return { status: 'updated', revision: candidate.revision }
  }

  async applyCandidate(raw: unknown): Promise<PolicyRefreshResult> {
    return this.enqueue(() => this.applyCandidateInternal(raw, true))
  }

  async refresh(): Promise<PolicyRefreshResult> {
    if (this.inflightRefresh) return this.inflightRefresh
    this.inflightRefresh = this.doRefresh().finally(() => {
      this.inflightRefresh = null
    })
    return this.inflightRefresh
  }

  private async doRefresh(): Promise<PolicyRefreshResult> {
    if (this.isNetworkEnabled) {
      const allowed = await this.isNetworkEnabled().catch(() => false)
      if (!allowed) {
        return { status: 'skipped', revision: this.currentPolicy.revision }
      }
    }
    const baseUrl = (await this.getServerBaseUrl?.().catch(() => ''))?.trim().replace(/\/+$/, '') || ''
    const token = await this.getAuthToken?.().catch(() => null)
    if (!baseUrl || !token) {
      return { status: 'skipped', revision: this.currentPolicy.revision }
    }

    this.lastCheckAtMs = this.now()
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      'X-PatMail-Client-Capabilities': 'remote_sync_v1',
    }
    if (this.currentPolicy.etag) {
      headers['If-None-Match'] = this.currentPolicy.etag
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs)
    let resp: Response
    try {
      resp = await this.fetchImpl(`${baseUrl}/api/v1/telemetry/policies/effective`, {
        method: 'GET',
        headers,
        signal: controller.signal,
      })
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : 'policy_network_error'
      return { status: 'offline', revision: this.currentPolicy.revision, error: this.lastError }
    } finally {
      clearTimeout(timer)
    }

    if (resp.status === 304) {
      this.lastError = undefined
      return { status: 'not_modified', revision: this.currentPolicy.revision }
    }
    if (!resp.ok) {
      this.lastError = `HTTP_${resp.status}`
      return { status: 'offline', revision: this.currentPolicy.revision, error: this.lastError }
    }

    let parsed: unknown
    try {
      parsed = await resp.json()
    } catch {
      this.lastError = 'invalid_policy_json'
      await this.reportAck(baseUrl, token, this.currentPolicy.revision, 'rejected', this.lastError)
      return { status: 'rejected', revision: this.currentPolicy.revision, error: this.lastError }
    }

    const attemptedRevision =
      parsed && typeof parsed === 'object' && typeof (parsed as { revision?: unknown }).revision === 'number'
        ? (parsed as { revision: number }).revision
        : this.currentPolicy.revision
    const result = await this.applyCandidate(parsed)
    await this.reportAck(
      baseUrl,
      token,
      attemptedRevision,
      result.status === 'updated' || result.status === 'not_modified' ? 'applied' : 'rejected',
      result.error
    )
    return result
  }

  private async reportAck(
    baseUrl: string,
    token: string,
    attemptedRevision: number,
    state: 'applied' | 'rejected',
    error?: string
  ): Promise<void> {
    // R203: Re-check control-plane permission immediately before sending ACK.
    if (this.isNetworkEnabled) {
      const allowed = await this.isNetworkEnabled().catch(() => false)
      if (!allowed) return
    }
    try {
      await this.fetchImpl(`${baseUrl}/api/v1/telemetry/policies/ack`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          attemptedRevision,
          appliedRevision: this.currentPolicy.revision,
          state,
          ...(error ? { error: error.slice(0, 160) } : {}),
        }),
      })
    } catch {
      // Best-effort ack; never break runtime.
    }
  }
}

import type { TelemetrySyncPolicy } from '../contracts/events'
import { invalidateDiscoveryCache } from '../discovery/plan-builder'
import {
  DEFAULT_RUNTIME_POLICY,
  TELEMETRY_POLICY_STORAGE_KEY,
  type ActiveDiagnosticPolicy,
  type TelemetryPolicyV1,
} from './contracts'
import { validateTelemetryPolicy } from './validator'

export interface PolicyRefreshResult {
  status: 'updated' | 'not_modified' | 'offline' | 'rejected' | 'skipped'
  revision: number
  error?: string
}

export interface PolicyManagerOptions {
  fetchImpl?: typeof fetch
  getServerBaseUrl?: () => Promise<string>
  getAuthToken?: () => Promise<string | null>
  now?: () => number
}

type PolicyListener = (policy: Readonly<TelemetryPolicyV1>) => void

function hasChromeStorage(): boolean {
  return typeof chrome !== 'undefined' && typeof chrome.storage?.local?.get === 'function'
}

export class TelemetryPolicyManager {
  private currentPolicy: Readonly<TelemetryPolicyV1> = DEFAULT_RUNTIME_POLICY
  private lastCheckAtMs?: number
  private lastError?: string
  private readonly listeners = new Set<PolicyListener>()
  private readonly fetchImpl: typeof fetch
  private readonly getServerBaseUrl?: () => Promise<string>
  private readonly getAuthToken?: () => Promise<string | null>
  private readonly now: () => number

  constructor(options: PolicyManagerOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis)
    this.getServerBaseUrl = options.getServerBaseUrl
    this.getAuthToken = options.getAuthToken
    this.now = options.now ?? (() => Date.now())
  }

  current(): Readonly<TelemetryPolicyV1> {
    return this.currentPolicy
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

  async hydrate(): Promise<Readonly<TelemetryPolicyV1>> {
    if (hasChromeStorage()) {
      try {
        const stored = await chrome.storage.local.get(TELEMETRY_POLICY_STORAGE_KEY)
        const raw = stored[TELEMETRY_POLICY_STORAGE_KEY]
        if (raw) {
          const check = validateTelemetryPolicy(raw, this.now())
          if (check.ok) {
            this.currentPolicy = check.policy
            invalidateDiscoveryCache(check.policy.revision)
          }
        }
      } catch {
        // Keep built-in default on storage failure.
      }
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

  async applyCandidate(raw: unknown): Promise<PolicyRefreshResult> {
    const validated = validateTelemetryPolicy(raw, this.now())
    if (!validated.ok) {
      this.lastError = validated.reason
      return { status: 'rejected', revision: this.currentPolicy.revision, error: validated.reason }
    }
    this.currentPolicy = validated.policy
    this.lastError = undefined
    invalidateDiscoveryCache(validated.policy.revision)
    await this.persistPolicy(validated.policy)
    this.notifyListeners()
    return { status: 'updated', revision: validated.policy.revision }
  }

  async refresh(): Promise<PolicyRefreshResult> {
    const baseUrl = (await this.getServerBaseUrl?.().catch(() => ''))?.trim().replace(/\/+$/, '') || ''
    const token = await this.getAuthToken?.().catch(() => null)
    if (!baseUrl || !token) {
      return { status: 'skipped', revision: this.currentPolicy.revision }
    }

    this.lastCheckAtMs = this.now()
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
    }
    if (this.currentPolicy.etag) {
      headers['If-None-Match'] = this.currentPolicy.etag
    }

    let resp: Response
    try {
      resp = await this.fetchImpl(`${baseUrl}/api/v1/telemetry/policies/effective`, {
        method: 'GET',
        headers,
      })
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : 'policy_network_error'
      return { status: 'offline', revision: this.currentPolicy.revision, error: this.lastError }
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
      await this.reportAck(baseUrl, token, 'rejected', this.lastError)
      return { status: 'rejected', revision: this.currentPolicy.revision, error: this.lastError }
    }

    const result = await this.applyCandidate(parsed)
    await this.reportAck(
      baseUrl,
      token,
      result.status === 'updated' ? 'applied' : 'rejected',
      result.error
    )
    return result
  }

  private async reportAck(
    baseUrl: string,
    token: string,
    state: 'applied' | 'rejected',
    error?: string
  ): Promise<void> {
    try {
      await this.fetchImpl(`${baseUrl}/api/v1/telemetry/policies/ack`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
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

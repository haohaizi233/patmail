import type { TelemetryEventInput } from '../contracts/events'
import type { ActiveDiagnosticPolicy, TelemetryPolicyV1 } from '../policy/contracts'
import { DEFAULT_NETWORK_REQUESTS_POLICY, DEFAULT_RUNTIME_POLICY } from '../policy/contracts'
import { matchesExcludedHost } from '../network/host-match'
import { detectContainsSensitiveContent } from '../redaction/sanitizer'

export type CollectionDecisionReason =
  | 'allowed'
  | 'local-disabled'
  | 'global-disabled'
  | 'workflow-disabled'
  | 'event-disabled'
  | 'sampled-out'
  | 'diagnostic-expired'
  | 'privacy-rejected'
  | 'invalid-event'

export interface CollectionDecision {
  readonly allowed: boolean
  readonly reason: CollectionDecisionReason
  readonly policyRevision: number
  readonly diagnosticSessionId?: string
  readonly sampleRate?: number
  readonly samplingMode?: 'full' | 'sampled' | 'forced_error' | 'forced_slow' | 'diagnostic'
}

export interface CollectionContext {
  readonly nowMs?: number
  readonly sampleRoll?: number
  readonly localDiagnosticActive?: boolean
}

export interface CollectionGateStats {
  readonly allowedCount: number
  readonly blockedByLocalCount: number
  readonly blockedByGlobalCount: number
  readonly blockedByWorkflowCount: number
  readonly blockedByEventCount: number
  readonly blockedBySamplingCount: number
  readonly blockedByPrivacyCount: number
  readonly diagnosticExpiredCount: number
  readonly invalidEventCount: number
  readonly lastPolicyRevision: number
}

export interface CollectionGate {
  evaluate(event: TelemetryEventInput, context?: CollectionContext): CollectionDecision
  getStats(): CollectionGateStats
  resetStats(): void
}

export interface DefaultCollectionGateOptions {
  getPolicy: () => Readonly<TelemetryPolicyV1>
  isLocalEnabled?: () => boolean
  isInitialized?: () => boolean
  now?: () => number
  random?: () => number
}

const FORBIDDEN_ATTR_KEY_RE =
  /cookie|authorization|password|passwd|secret|private_key|api_key|apikey|bearer|rawbody|mailbody|clipboard|screenshot/i

function containsPrivacyViolation(event: TelemetryEventInput): boolean {
  if (!event.attributes || typeof event.attributes !== 'object') return false
  for (const [key, value] of Object.entries(event.attributes)) {
    if (FORBIDDEN_ATTR_KEY_RE.test(key)) return true
    if (typeof value === 'string' && detectContainsSensitiveContent(value, { allowWebPath: key === 'apiPath' })) return true
  }
  return false
}

function resolveActiveDiagnostic(
  policy: Readonly<TelemetryPolicyV1>,
  workflowId: string | undefined,
  nowMs: number
): { state: 'none' | 'active' | 'expired'; policy?: ActiveDiagnosticPolicy } {
  const diag = policy.activeDiagnostic
  if (!diag) return { state: 'none' }
  // R104: workflow-scoped diagnostics MUST NOT match events lacking workflowId.
  const matchesWorkflow = diag.workflowId === '*' ? true : Boolean(workflowId && diag.workflowId === workflowId)
  if (!matchesWorkflow) return { state: 'none' }
  const expMs = Date.parse(diag.expiresAt)
  if (!Number.isFinite(expMs) || expMs <= nowMs) {
    return { state: 'expired', policy: diag }
  }
  return { state: 'active', policy: diag }
}

function isDiagnosticScopePermitted(event: TelemetryEventInput, diag: ActiveDiagnosticPolicy): boolean {
  const t = event.eventType
  if (t.startsWith('api.') && !diag.httpStatus) return false
  if (t.startsWith('wal.') && !diag.walState) return false
  if (t.startsWith('step.') && !diag.stepTiming && !diag.failureCategory && !diag.retries) return false
  return true
}

function isEventAllowedByCategory(event: TelemetryEventInput, policy: Readonly<TelemetryPolicyV1>): boolean {
  const c = policy.collection
  const t = event.eventType
  if (t.startsWith('workflow.')) return c.workflowLifecycle
  if (t.startsWith('step.')) return c.stepLifecycle
  if (t.startsWith('business.item.')) return c.businessOutcomes
  if (t.startsWith('wal.')) return c.wal
  // Network/agent/download events are governed cohesively by networkRequests policy (step 7b).
  // Disabling general error events must not selectively drop network failures and skew success rates.
  if (t.startsWith('api.request.') || t.startsWith('agent.request.') || t.startsWith('download.')) {
    return true
  }
  if (event.severity === 'error' || event.severity === 'critical' || t.includes('.failed')) {
    return c.errors
  }
  return true
}

function deterministicRoll(event: TelemetryEventInput, fallbackRandom: () => number): number {
  const seed = event.trace?.traceId || event.workflow?.runId || event.eventId
  if (!seed) return fallbackRandom()
  let h = 0x811c9dc5
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return ((h >>> 0) % 10_000) / 10_000
}

/**
 * Single synchronous in-memory policy enforcement gate evaluated inside TelemetryClient.emit()
 * BEFORE queueing, IndexedDB persistence, or Native Mirror dispatch.
 *
 * Priority order:
 *   local kill switch > invalid/privacy > global disable > workflow disable
 *   > event category disable > diagnostic permission > sampling > allow
 */
export class DefaultCollectionGate implements CollectionGate {
  private readonly getPolicy: () => Readonly<TelemetryPolicyV1>
  private readonly isLocalEnabled: () => boolean
  private readonly isInitialized: () => boolean
  private readonly now: () => number
  private readonly random: () => number

  private allowedCount = 0
  private blockedByLocalCount = 0
  private blockedByGlobalCount = 0
  private blockedByWorkflowCount = 0
  private blockedByEventCount = 0
  private blockedBySamplingCount = 0
  private blockedByPrivacyCount = 0
  private diagnosticExpiredCount = 0
  private invalidEventCount = 0
  private lastPolicyRevision = 0

  constructor(options: DefaultCollectionGateOptions) {
    this.getPolicy = options.getPolicy
    this.isLocalEnabled = options.isLocalEnabled ?? (() => true)
    this.isInitialized = options.isInitialized ?? (() => true)
    this.now = options.now ?? (() => Date.now())
    this.random = options.random ?? (() => Math.random())
  }

  evaluate(event: TelemetryEventInput, context: CollectionContext = {}): CollectionDecision {
    const policy = this.getPolicy() ?? DEFAULT_RUNTIME_POLICY
    const revision = policy.revision
    this.lastPolicyRevision = revision
    const nowMs = context.nowMs ?? this.now()

    // 1. Fail-closed cold start & local non-overridable master switch (R101)
    if (!this.isInitialized() || !this.isLocalEnabled()) {
      this.blockedByLocalCount += 1
      return { allowed: false, reason: 'local-disabled', policyRevision: revision }
    }

    // 2. Structural sanity
    if (!event || typeof event.eventType !== 'string' || event.eventType.trim().length === 0) {
      this.invalidEventCount += 1
      return { allowed: false, reason: 'invalid-event', policyRevision: revision }
    }

    // 3. Privacy invariant (cannot be bypassed by diagnostics)
    if (containsPrivacyViolation(event)) {
      this.blockedByPrivacyCount += 1
      return { allowed: false, reason: 'privacy-rejected', policyRevision: revision }
    }

    // 4. Organization global collection switch
    if (!policy.collection.enabled) {
      this.blockedByGlobalCount += 1
      return { allowed: false, reason: 'global-disabled', policyRevision: revision }
    }

    const workflowId = event.workflow?.workflowId
    const wfOverride = workflowId ? policy.workflowOverrides?.[workflowId] : undefined

    // 5. Workflow-level override (cannot be bypassed by diagnostics)
    if (wfOverride && wfOverride.enabled === false) {
      this.blockedByWorkflowCount += 1
      return { allowed: false, reason: 'workflow-disabled', policyRevision: revision }
    }

    // 6. Event-class policy
    if (!isEventAllowedByCategory(event, policy)) {
      this.blockedByEventCount += 1
      return { allowed: false, reason: 'event-disabled', policyRevision: revision }
    }

    // 7. Scoped diagnostic gating for debug events (R104)
    const diag = resolveActiveDiagnostic(policy, workflowId, nowMs)
    if (event.severity === 'debug') {
      if (diag.state === 'active' && diag.policy) {
        if (!isDiagnosticScopePermitted(event, diag.policy)) {
          this.blockedByEventCount += 1
          return { allowed: false, reason: 'event-disabled', policyRevision: revision }
        }
        this.allowedCount += 1
        return {
          allowed: true,
          reason: 'allowed',
          policyRevision: revision,
          diagnosticSessionId: diag.policy.sessionId,
        }
      }
      if (context.localDiagnosticActive) {
        this.allowedCount += 1
        return { allowed: true, reason: 'allowed', policyRevision: revision }
      }
      if (diag.state === 'expired') {
        this.diagnosticExpiredCount += 1
        return { allowed: false, reason: 'diagnostic-expired', policyRevision: revision }
      }
      this.blockedByEventCount += 1
      return { allowed: false, reason: 'event-disabled', policyRevision: revision }
    }

    // 7b. Dedicated hot-loaded policy for network/agent/download terminal events
    const isNetworkEvent =
      event.eventType.startsWith('api.request.') ||
      event.eventType.startsWith('agent.request.') ||
      event.eventType.startsWith('download.')
    if (isNetworkEvent) {
      const netPolicy = policy.collection.networkRequests ?? DEFAULT_NETWORK_REQUESTS_POLICY
      if (!netPolicy.enabled) {
        this.blockedByEventCount += 1
        return { allowed: false, reason: 'event-disabled', policyRevision: revision }
      }
      if (!netPolicy.recordUnscoped && !event.workflow?.workflowId && !event.workflow?.runId) {
        this.blockedByEventCount += 1
        return { allowed: false, reason: 'event-disabled', policyRevision: revision }
      }
      const apiHost = typeof event.attributes?.apiHost === 'string' ? event.attributes.apiHost.toLowerCase() : ''
      if (apiHost && netPolicy.excludeHosts.length > 0) {
        const excluded = netPolicy.excludeHosts.some(pattern => matchesExcludedHost(apiHost, pattern))
        if (excluded) {
          this.blockedByEventCount += 1
          return { allowed: false, reason: 'event-disabled', policyRevision: revision }
        }
      }
      const isSlow =
        typeof event.outcome?.durationMs === 'number' &&
        event.outcome.durationMs >= netPolicy.slowThresholdMs
      const isError =
        event.severity === 'error' ||
        event.severity === 'critical' ||
        event.eventType.endsWith('.failed') ||
        event.eventType.endsWith('.timeout') ||
        event.eventType.endsWith('.interrupted')
      const rate = wfOverride?.sampleRate ?? netPolicy.sampleRate
      const diagActive = diag.state === 'active' && Boolean(diag.policy?.httpStatus)
      let samplingMode: CollectionDecision['samplingMode'] = 'full'
      if (rate < 1) {
        if (isError) {
          samplingMode = 'forced_error'
        } else if (isSlow) {
          samplingMode = 'forced_slow'
        } else if (diagActive) {
          samplingMode = 'diagnostic'
        } else {
          samplingMode = 'sampled'
          const roll = context.sampleRoll ?? deterministicRoll(event, this.random)
          if (rate <= 0 || roll >= rate) {
            this.blockedBySamplingCount += 1
            return { allowed: false, reason: 'sampled-out', policyRevision: revision }
          }
        }
      }
      this.allowedCount += 1
      return {
        allowed: true,
        reason: 'allowed',
        policyRevision: revision,
        sampleRate: rate,
        samplingMode,
        ...(diag.state === 'active' && diag.policy ? { diagnosticSessionId: diag.policy.sessionId } : {}),
      }
    }

    // 8. Performance sampling (diagnostic session overrides sampling for target workflow)
    if (event.eventClass === 'performance' && !event.eventType.startsWith('workflow.')) {
      if (!policy.collection.performance.enabled) {
        this.blockedByEventCount += 1
        return { allowed: false, reason: 'event-disabled', policyRevision: revision }
      }
      if (diag.state === 'active' && diag.policy?.stepTiming) {
        this.allowedCount += 1
        return {
          allowed: true,
          reason: 'allowed',
          policyRevision: revision,
          diagnosticSessionId: diag.policy.sessionId,
        }
      }
      const isSlow =
        typeof event.outcome?.durationMs === 'number' &&
        event.outcome.durationMs >= policy.collection.performance.slowThresholdMs
      const isError = event.severity === 'error' || event.severity === 'critical'
      if (!isSlow && !isError) {
        const rate = wfOverride?.sampleRate ?? policy.collection.performance.sampleRate
        if (rate < 1) {
          const roll = context.sampleRoll ?? deterministicRoll(event, this.random)
          if (rate <= 0 || roll >= rate) {
            this.blockedBySamplingCount += 1
            return { allowed: false, reason: 'sampled-out', policyRevision: revision }
          }
        }
      }
    }

    this.allowedCount += 1
    return {
      allowed: true,
      reason: 'allowed',
      policyRevision: revision,
      ...(diag.state === 'active' && diag.policy ? { diagnosticSessionId: diag.policy.sessionId } : {}),
    }
  }

  getStats(): CollectionGateStats {
    return {
      allowedCount: this.allowedCount,
      blockedByLocalCount: this.blockedByLocalCount,
      blockedByGlobalCount: this.blockedByGlobalCount,
      blockedByWorkflowCount: this.blockedByWorkflowCount,
      blockedByEventCount: this.blockedByEventCount,
      blockedBySamplingCount: this.blockedBySamplingCount,
      blockedByPrivacyCount: this.blockedByPrivacyCount,
      diagnosticExpiredCount: this.diagnosticExpiredCount,
      invalidEventCount: this.invalidEventCount,
      lastPolicyRevision: this.lastPolicyRevision,
    }
  }

  resetStats(): void {
    this.allowedCount = 0
    this.blockedByLocalCount = 0
    this.blockedByGlobalCount = 0
    this.blockedByWorkflowCount = 0
    this.blockedByEventCount = 0
    this.blockedBySamplingCount = 0
    this.blockedByPrivacyCount = 0
    this.diagnosticExpiredCount = 0
    this.invalidEventCount = 0
    this.lastPolicyRevision = 0
  }
}

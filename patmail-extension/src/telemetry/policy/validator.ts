import {
  DEFAULT_NETWORK_REQUESTS_POLICY,
  DEFAULT_REMOTE_SYNC_POLICY,
  type RemoteSyncCommandType,
  type TelemetryPolicyNetworkRequests,
  type TelemetryPolicyRemoteSync,
  type TelemetryPolicyV1,
} from './contracts'

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/
const FORBIDDEN_POLICY_KEYS = new Set([
  'endpointUrl',
  'serverBaseUrl',
  'token',
  'authorization',
  'cookie',
  'script',
  'code',
  'eval',
  'expression',
  'rawBody',
  'mailBody',
  'captureScreenshots',
  'captureKeystrokes',
  'allowSensitiveFields',
])

export type PolicyValidationResult =
  | { ok: true; policy: Readonly<TelemetryPolicyV1> }
  | { ok: false; reason: string }

function hasForbiddenKey(obj: unknown, depth = 0): string | null {
  if (depth > 6 || !obj || typeof obj !== 'object') return null
  for (const [key, value] of Object.entries(obj)) {
    if (FORBIDDEN_POLICY_KEYS.has(key)) return `forbidden_policy_key:${key}`
    if (value && typeof value === 'object') {
      const nested = hasForbiddenKey(value, depth + 1)
      if (nested) return nested
    }
  }
  return null
}

function parseMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number)
  return h * 60 + m
}

/**
 * Strict schema & security validator for remotely fetched telemetry policies.
 * Rejects invalid schemas, out-of-range parameters, server URL overrides,
 * sensitive field expansion, and executable code patterns.
 */
export function validateTelemetryPolicy(raw: unknown, nowMs = Date.now()): PolicyValidationResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'policy_not_object' }
  }
  const forbidden = hasForbiddenKey(raw)
  if (forbidden) {
    return { ok: false, reason: forbidden }
  }
  const p = raw as Partial<TelemetryPolicyV1>
  if (p.schemaVersion !== 1) {
    return { ok: false, reason: 'unsupported_schema_version' }
  }
  if (typeof p.policyId !== 'string' || !/^[a-zA-Z0-9._-]{2,80}$/.test(p.policyId)) {
    return { ok: false, reason: 'invalid_policy_id' }
  }
  if (typeof p.revision !== 'number' || !Number.isInteger(p.revision) || p.revision < 0) {
    return { ok: false, reason: 'invalid_revision' }
  }
  const c = p.collection
  if (!c || typeof c !== 'object') return { ok: false, reason: 'missing_collection' }
  if (!c.performance || typeof c.performance.sampleRate !== 'number' || !Number.isFinite(c.performance.sampleRate)) {
    return { ok: false, reason: 'invalid_sample_rate' }
  }
  if (c.performance.sampleRate < 0 || c.performance.sampleRate > 1) {
    return { ok: false, reason: 'sample_rate_out_of_range' }
  }
  if (typeof c.performance.slowThresholdMs !== 'number' || c.performance.slowThresholdMs < 100 || c.performance.slowThresholdMs > 300_000) {
    return { ok: false, reason: 'invalid_slow_threshold' }
  }

  let networkRequests: TelemetryPolicyNetworkRequests = {
    ...DEFAULT_NETWORK_REQUESTS_POLICY,
    excludeHosts: [...DEFAULT_NETWORK_REQUESTS_POLICY.excludeHosts],
  }
  if (c.networkRequests !== undefined && c.networkRequests !== null) {
    if (typeof c.networkRequests !== 'object' || Array.isArray(c.networkRequests)) {
      return { ok: false, reason: 'invalid_network_requests_policy' }
    }
    const nr = c.networkRequests as Partial<TelemetryPolicyNetworkRequests>
    const nrSample = nr.sampleRate ?? DEFAULT_NETWORK_REQUESTS_POLICY.sampleRate
    if (typeof nrSample !== 'number' || !Number.isFinite(nrSample) || nrSample < 0 || nrSample > 1) {
      return { ok: false, reason: 'invalid_network_sample_rate' }
    }
    const nrSlow = nr.slowThresholdMs ?? DEFAULT_NETWORK_REQUESTS_POLICY.slowThresholdMs
    if (typeof nrSlow !== 'number' || !Number.isFinite(nrSlow) || nrSlow < 100 || nrSlow > 300_000) {
      return { ok: false, reason: 'invalid_network_slow_threshold' }
    }
    const nrExclude: string[] = []
    if (Array.isArray(nr.excludeHosts)) {
      for (const h of nr.excludeHosts.slice(0, 64)) {
        if (typeof h === 'string') {
          const clean = h.trim().toLowerCase().slice(0, 128)
          if (clean && /^[a-z0-9*.:-]+$/.test(clean)) nrExclude.push(clean)
        }
      }
    }
    networkRequests = {
      enabled: nr.enabled !== undefined ? Boolean(nr.enabled) : DEFAULT_NETWORK_REQUESTS_POLICY.enabled,
      sampleRate: nrSample,
      recordUnscoped:
        nr.recordUnscoped !== undefined ? Boolean(nr.recordUnscoped) : DEFAULT_NETWORK_REQUESTS_POLICY.recordUnscoped,
      slowThresholdMs: Math.round(nrSlow),
      excludeHosts: nrExclude,
    }
  }

  const s = p.sync
  if (!s || typeof s !== 'object') return { ok: false, reason: 'missing_sync' }
  if (typeof s.windowStart !== 'string' || !HHMM_RE.test(s.windowStart)) {
    return { ok: false, reason: 'invalid_window_start' }
  }
  if (typeof s.windowEnd !== 'string' || !HHMM_RE.test(s.windowEnd)) {
    return { ok: false, reason: 'invalid_window_end' }
  }
  if (parseMinutes(s.windowEnd) <= parseMinutes(s.windowStart)) {
    return { ok: false, reason: 'invalid_sync_window_order' }
  }
  if (typeof s.maxBatchEvents !== 'number' || !Number.isInteger(s.maxBatchEvents) || s.maxBatchEvents < 1 || s.maxBatchEvents > 1000) {
    return { ok: false, reason: 'invalid_max_batch_events' }
  }
  if (typeof s.maxBatchBytes !== 'number' || !Number.isInteger(s.maxBatchBytes) || s.maxBatchBytes < 4096 || s.maxBatchBytes > 5 * 1024 * 1024) {
    return { ok: false, reason: 'invalid_max_batch_bytes' }
  }
  if (typeof s.jitterMinutes !== 'number' || s.jitterMinutes < 0 || s.jitterMinutes > 720) {
    return { ok: false, reason: 'invalid_jitter_minutes' }
  }

  const r = p.retry
  if (!r || typeof r !== 'object') return { ok: false, reason: 'missing_retry' }
  if (typeof r.initialDelayMs !== 'number' || r.initialDelayMs < 1000 || r.initialDelayMs > 3_600_000) {
    return { ok: false, reason: 'invalid_retry_initial_delay' }
  }
  if (typeof r.maxDelayMs !== 'number' || r.maxDelayMs < r.initialDelayMs || r.maxDelayMs > 24 * 3_600_000) {
    return { ok: false, reason: 'invalid_retry_max_delay' }
  }

  const ret = p.retention
  if (!ret || typeof ret !== 'object') return { ok: false, reason: 'missing_retention' }
  if (typeof ret.acknowledgedDays !== 'number' || ret.acknowledgedDays < 1 || ret.acknowledgedDays > 365) {
    return { ok: false, reason: 'invalid_retention_days' }
  }

  if (p.workflowOverrides && typeof p.workflowOverrides === 'object') {
    for (const [wfId, override] of Object.entries(p.workflowOverrides)) {
      if (!override || typeof override !== 'object') {
        return { ok: false, reason: `invalid_workflow_override:${wfId}` }
      }
      if (override.sampleRate !== undefined && (typeof override.sampleRate !== 'number' || override.sampleRate < 0 || override.sampleRate > 1)) {
        return { ok: false, reason: `invalid_workflow_sample_rate:${wfId}` }
      }
    }
  }

  // Strip expired diagnostic session even if fetched after expiry (offline-safe).
  let activeDiagnostic = p.activeDiagnostic ?? null
  if (activeDiagnostic) {
    const expMs = Date.parse(activeDiagnostic.expiresAt)
    if (!Number.isFinite(expMs) || expMs <= nowMs) {
      activeDiagnostic = null
    }
  }

  let remoteSync: TelemetryPolicyRemoteSync = {
    ...DEFAULT_REMOTE_SYNC_POLICY,
    allowedCommandTypes: [...DEFAULT_REMOTE_SYNC_POLICY.allowedCommandTypes],
  }
  if (p.remoteSync !== undefined && p.remoteSync !== null) {
    if (typeof p.remoteSync !== 'object' || Array.isArray(p.remoteSync)) {
      return { ok: false, reason: 'invalid_remote_sync' }
    }
    const rs = p.remoteSync as Partial<TelemetryPolicyRemoteSync>
    const pollMin = rs.pollIntervalMinutes ?? DEFAULT_REMOTE_SYNC_POLICY.pollIntervalMinutes
    if (typeof pollMin !== 'number' || !Number.isFinite(pollMin) || pollMin < 5 || pollMin > 240) {
      return { ok: false, reason: 'invalid_remote_sync_poll_interval' }
    }
    const idleSec = rs.idleGraceSeconds ?? DEFAULT_REMOTE_SYNC_POLICY.idleGraceSeconds
    if (typeof idleSec !== 'number' || !Number.isFinite(idleSec) || idleSec < 10 || idleSec > 1800) {
      return { ok: false, reason: 'invalid_remote_sync_idle_grace' }
    }
    const recheckMin = rs.busyRecheckMinutes ?? DEFAULT_REMOTE_SYNC_POLICY.busyRecheckMinutes
    if (typeof recheckMin !== 'number' || !Number.isFinite(recheckMin) || recheckMin < 1 || recheckMin > 60) {
      return { ok: false, reason: 'invalid_remote_sync_busy_recheck' }
    }
    const allowedRaw = Array.isArray(rs.allowedCommandTypes) ? rs.allowedCommandTypes : DEFAULT_REMOTE_SYNC_POLICY.allowedCommandTypes
    const validTypes = allowedRaw.filter((t): t is RemoteSyncCommandType => t === 'FLUSH_PENDING' || t === 'RECONCILE_RETAINED')
    if (validTypes.length !== allowedRaw.length) {
      return { ok: false, reason: 'invalid_remote_sync_command_type' }
    }
    remoteSync = {
      enabled: Boolean(rs.enabled),
      pollIntervalMinutes: Math.round(pollMin),
      idleGraceSeconds: Math.round(idleSec),
      busyRecheckMinutes: Math.round(recheckMin),
      defaultTtlMinutes: Math.max(5, Math.min(1440, Math.round(rs.defaultTtlMinutes ?? DEFAULT_REMOTE_SYNC_POLICY.defaultTtlMinutes))),
      maxRetries: Math.max(0, Math.min(10, Math.round(rs.maxRetries ?? DEFAULT_REMOTE_SYNC_POLICY.maxRetries))),
      allowedCommandTypes: validTypes,
      maxBatchEvents: Math.max(1, Math.min(1000, Math.round(rs.maxBatchEvents ?? DEFAULT_REMOTE_SYNC_POLICY.maxBatchEvents))),
      maxBatchBytes: Math.max(4096, Math.min(5 * 1024 * 1024, Math.round(rs.maxBatchBytes ?? DEFAULT_REMOTE_SYNC_POLICY.maxBatchBytes))),
    }
  }

  const compiled: TelemetryPolicyV1 = {
    schemaVersion: 1,
    policyId: p.policyId,
    revision: p.revision,
    etag: typeof p.etag === 'string' && p.etag ? p.etag : `"policy-revision-${p.revision}"`,
    status: p.status ?? 'published',
    collection: {
      enabled: Boolean(c.enabled),
      workflowLifecycle: Boolean(c.workflowLifecycle),
      stepLifecycle: Boolean(c.stepLifecycle),
      businessOutcomes: Boolean(c.businessOutcomes),
      errors: Boolean(c.errors),
      wal: Boolean(c.wal),
      performance: {
        enabled: Boolean(c.performance.enabled),
        sampleRate: c.performance.sampleRate,
        slowThresholdMs: Math.round(c.performance.slowThresholdMs),
      },
      networkRequests,
    },
    sync: {
      enabled: Boolean(s.enabled),
      timezone: typeof s.timezone === 'string' && s.timezone.trim() ? s.timezone.trim() : 'Asia/Shanghai',
      windowStart: s.windowStart,
      windowEnd: s.windowEnd,
      jitterMinutes: Math.round(s.jitterMinutes),
      maxBatchEvents: Math.round(s.maxBatchEvents),
      maxBatchBytes: Math.round(s.maxBatchBytes),
      compression: s.compression === 'none' ? 'none' : 'gzip',
      catchUpMissedWindow: Boolean(s.catchUpMissedWindow),
    },
    retry: {
      initialDelayMs: Math.round(r.initialDelayMs),
      maxDelayMs: Math.round(r.maxDelayMs),
      multiplier: typeof r.multiplier === 'number' && r.multiplier >= 1 && r.multiplier <= 5 ? r.multiplier : 2,
      jitterRatio: typeof r.jitterRatio === 'number' && r.jitterRatio >= 0 && r.jitterRatio <= 0.5 ? r.jitterRatio : 0.2,
    },
    retention: {
      acknowledgedDays: Math.round(ret.acknowledgedDays),
      diagnosticDays: typeof ret.diagnosticDays === 'number' && ret.diagnosticDays >= 1 && ret.diagnosticDays <= 90 ? Math.round(ret.diagnosticDays) : 7,
    },
    remoteSync,
    workflowOverrides: p.workflowOverrides ? { ...p.workflowOverrides } : {},
    activeDiagnostic: activeDiagnostic ? { ...activeDiagnostic } : null,
  }

  return { ok: true, policy: Object.freeze(compiled) }
}

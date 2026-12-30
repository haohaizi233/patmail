import {
  TELEMETRY_MAX_ATTRIBUTES,
  TELEMETRY_MAX_EVENT_BYTES,
  TELEMETRY_MAX_METRICS,
  TELEMETRY_MAX_STRING_LEN,
  TELEMETRY_SCHEMA_VERSION,
  type TelemetryErrorCategory,
  type TelemetryEventV1,
  type TelemetrySeverity,
} from '../contracts/events'
import {
  BUSINESS_PERIOD_RE,
  OPERATION_SEMANTIC_RE,
  OUTCOME_KEY_RE,
  SOURCE_SYSTEM_ID_RE,
} from './outcome-key'

/**
 * Multi-layer allow-list and redaction engine.
 * Runs BEFORE local persistence AND again BEFORE remote upload/export.
 */

export const ALLOWED_ATTRIBUTE_KEYS = new Set<string>([
  'module',
  'stage',
  'platform',
  'targetSystem',
  'messageType',
  'action',
  'httpMethod',
  'httpStatus',
  'apiHost',
  'apiPath',
  'apiAction',
  'transport',
  'requestKind',
  'retryAttempt',
  'maxAttempts',
  'channel',
  'model',
  'fallbackModel',
  'provider',
  'failoverReason',
  'businessUnit',
  'unitLabel',
  'metricId',
  'measurementAggregation',
  'measurementConfirmation',
  'confirmationId',
  'runtimeType',
  'operationType',
  'walSlot',
  'walState',
  'walStep',
  'walOnce',
  'recoveryReason',
  'componentId',
  'stackSignature',
  'recoverable',
  'syncTrigger',
  'compression',
  'windowKey',
  'compatibilityTarget',
  'batchId',
  'sourcePage',
  'cancelReason',
  'gateReason',
  'fileKind',
  'detectMethod',
  'reviewStatus',
  'diagnosticEnabled',
  'visitId',
  'businessItemId',
  'itemKey',
  'operationId',
  'contextSource',
  'reason',
  'policyRevision',
  'profileId',
  'profileVersion',
  'measurementVersion',
  'resolutionSource',
  'rootRunId',
  'diagnosticSessionId',
  'outcomeKey',
  'operationSemantic',
  'businessPeriod',
  'sourceSystemId',
  'requestStartedAtMs',
  'timestampBasis',
  'sampleRate',
  'samplingMode',
])

const FORBIDDEN_KEY_RE =
  /cookie|auth|token|secret|password|passwd|apikey|api_key|bearer|session|credential|body|content|attachment|mail|subject|recipient|sender|patent|title|abstract|claim|applicant|inventor|filename|file_path|filepath|fullpath|localpath|query|url|href|raw|payload|response|request_body/i

const BASE_SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9_]{16,}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /(?:cookie|set-cookie|authorization|x-api-key|frp_auth_token|token|password|passwd|secret)\s*[:=]\s*[^\s;,&"']+/gi,
  /https?:\/\/[^\s"'<>?]+\?[^\s"'<>]+/gi,
  /[A-Za-z]:\\(?:[^\s\\/:*?"<>|\r\n]+\\)*[^\s\\/:*?"<>|\r\n]*/g,
  /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g,
  /(?<![0-9A-Za-z])1[3-9]\d{9}(?![0-9A-Za-z])/g,
  /\b(?:CN|PCT\/CN|US|EP)\d{6,14}(?:\.\d|[A-Z]\d?)?\b/gi,
  /(?<![0-9A-Za-z])(?:19|20)\d{10}\.[\dX](?![0-9A-Za-z])/gi,
]

const UNIX_LOCAL_PATH_RE = /(?:\/(?:Users|home|var|etc|tmp|opt|srv|root)\/[^\s"'<>]+)/g

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  ...BASE_SECRET_VALUE_PATTERNS,
  UNIX_LOCAL_PATH_RE,
]

const ALLOWED_SEVERITIES = new Set<TelemetrySeverity>(['debug', 'info', 'warning', 'error', 'critical'])

export function sanitizeTelemetryString(
  raw: string,
  maxLen = TELEMETRY_MAX_STRING_LEN,
  options?: { allowWebPath?: boolean },
): string {
  let text = raw.normalize('NFKC').trim()
  const patterns = options?.allowWebPath ? BASE_SECRET_VALUE_PATTERNS : SECRET_VALUE_PATTERNS
  for (const pattern of patterns) {
    text = text.replace(pattern, '[REDACTED]')
  }
  if (text.length > maxLen) {
    text = text.slice(0, maxLen)
  }
  return text
}

export function sanitizeAttributes(
  raw?: Record<string, string | number | boolean>
): Record<string, string | number | boolean> | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const out: Record<string, string | number | boolean> = {}
  let count = 0
  for (const [key, value] of Object.entries(raw)) {
    if (count >= TELEMETRY_MAX_ATTRIBUTES) break
    if (!ALLOWED_ATTRIBUTE_KEYS.has(key)) continue
    if (FORBIDDEN_KEY_RE.test(key)) continue
    if (typeof value === 'string') {
      const cleaned = sanitizeTelemetryString(value, 160, { allowWebPath: key === 'apiPath' })
      if (key === 'outcomeKey' && !OUTCOME_KEY_RE.test(cleaned)) continue
      if (key === 'businessPeriod' && !BUSINESS_PERIOD_RE.test(cleaned)) continue
      if (key === 'operationSemantic' && !OPERATION_SEMANTIC_RE.test(cleaned)) continue
      if (key === 'sourceSystemId' && !SOURCE_SYSTEM_ID_RE.test(cleaned)) continue
      out[key] = cleaned
      count += 1
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      out[key] = value
      count += 1
    } else if (typeof value === 'boolean') {
      out[key] = value
      count += 1
    }
  }
  return count > 0 ? out : undefined
}

export function sanitizeMetrics(raw?: Record<string, number>): Record<string, number> | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const out: Record<string, number> = {}
  let count = 0
  for (const [key, value] of Object.entries(raw)) {
    if (count >= TELEMETRY_MAX_METRICS) break
    if (!/^[a-z][a-zA-Z0-9_]{1,63}$/.test(key)) continue
    if (FORBIDDEN_KEY_RE.test(key)) continue
    if (typeof value === 'number' && Number.isFinite(value)) {
      out[key] = value
      count += 1
    }
  }
  return count > 0 ? out : undefined
}

function sanitizeId(raw: string | undefined, maxLen = 96): string | undefined {
  if (!raw) return undefined
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9._:-]/g, '_')
  if (!cleaned) return undefined
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned
}

export function sanitizeTelemetryEvent(event: TelemetryEventV1): TelemetryEventV1 {
  const severity: TelemetrySeverity = ALLOWED_SEVERITIES.has(event.severity) ? event.severity : 'info'
  const sanitized: TelemetryEventV1 = {
    schemaVersion: TELEMETRY_SCHEMA_VERSION,
    eventId: sanitizeId(event.eventId, 96) ?? 'unknown-event',
    installationId: sanitizeId(event.installationId, 96) ?? 'unknown-installation',
    sequence: Number.isInteger(event.sequence) && event.sequence >= 0 ? event.sequence : 0,
    occurredAt: event.occurredAt,
    eventType: event.eventType,
    severity,
    source: event.source,
    release: {
      ...(event.release.extensionVersion ? { extensionVersion: sanitizeTelemetryString(event.release.extensionVersion, 32) } : {}),
      ...(event.release.desktopVersion ? { desktopVersion: sanitizeTelemetryString(event.release.desktopVersion, 32) } : {}),
      ...(event.release.buildId ? { buildId: sanitizeTelemetryString(event.release.buildId, 64) } : {}),
      ...(typeof event.release.browserMajorVersion === 'number' && Number.isFinite(event.release.browserMajorVersion)
        ? { browserMajorVersion: Math.trunc(event.release.browserMajorVersion) }
        : {}),
      ...(event.release.compatibilityTarget
        ? { compatibilityTarget: sanitizeTelemetryString(event.release.compatibilityTarget, 32) }
        : {}),
    },
  }

  if (typeof event.monotonicOffsetMs === 'number' && Number.isFinite(event.monotonicOffsetMs)) {
    sanitized.monotonicOffsetMs = Math.max(0, Math.round(event.monotonicOffsetMs))
  }
  if (event.eventClass) {
    sanitized.eventClass = event.eventClass
  }
  if (event.actor) {
    const pseudonymousUserId = sanitizeId(event.actor.pseudonymousUserId, 96)
    const departmentId = sanitizeId(event.actor.departmentId, 64)
    const roleId = sanitizeId(event.actor.roleId, 64)
    const sourceSystemId = sanitizeId(event.actor.sourceSystemId, 64)
    const subjectRef = sanitizeId(event.actor.subjectRef, 96)
    const departmentObservationRef = sanitizeId(event.actor.departmentObservationRef, 96)
    const bindingVersion =
      typeof event.actor.bindingVersion === 'number' && Number.isInteger(event.actor.bindingVersion) && event.actor.bindingVersion >= 1
        ? event.actor.bindingVersion
        : undefined
    const attributionState = event.actor.attributionState
    if (
      pseudonymousUserId ||
      departmentId ||
      roleId ||
      sourceSystemId ||
      subjectRef ||
      departmentObservationRef ||
      bindingVersion !== undefined ||
      attributionState
    ) {
      sanitized.actor = {
        ...(pseudonymousUserId ? { pseudonymousUserId } : {}),
        ...(departmentId ? { departmentId } : {}),
        ...(roleId ? { roleId } : {}),
        ...(sourceSystemId ? { sourceSystemId } : {}),
        ...(subjectRef ? { subjectRef } : {}),
        ...(bindingVersion !== undefined ? { bindingVersion } : {}),
        ...(departmentObservationRef ? { departmentObservationRef } : {}),
        ...(attributionState ? { attributionState } : {}),
      }
    }
  }
  if (event.workflow) {
    const workflowId = sanitizeId(event.workflow.workflowId, 80)
    const runId = sanitizeId(event.workflow.runId, 96)
    if (workflowId) {
      sanitized.workflow = {
        workflowId,
        ...(runId ? { runId } : {}),
        ...(event.workflow.workflowVersion ? { workflowVersion: sanitizeTelemetryString(event.workflow.workflowVersion, 32) } : {}),
        ...(event.workflow.categoryId ? { categoryId: sanitizeId(event.workflow.categoryId, 64) } : {}),
        ...(event.workflow.parentRunId ? { parentRunId: sanitizeId(event.workflow.parentRunId, 96) } : {}),
        ...(event.workflow.attemptId ? { attemptId: sanitizeId(event.workflow.attemptId, 96) } : {}),
      }
    }
  }
  if (event.trace) {
    const traceId = sanitizeId(event.trace.traceId, 96)
    if (traceId) {
      sanitized.trace = {
        traceId,
        ...(event.trace.spanId ? { spanId: sanitizeId(event.trace.spanId, 96) } : {}),
        ...(event.trace.parentSpanId ? { parentSpanId: sanitizeId(event.trace.parentSpanId, 96) } : {}),
        ...(event.trace.requestId ? { requestId: sanitizeId(event.trace.requestId, 96) } : {}),
        ...(event.trace.executionId ? { executionId: sanitizeId(event.trace.executionId, 96) } : {}),
        ...(event.trace.stepId ? { stepId: sanitizeId(event.trace.stepId, 80) } : {}),
        ...(event.trace.capabilityId ? { capabilityId: sanitizeId(event.trace.capabilityId, 80) } : {}),
      }
    }
  }
  if (event.outcome) {
    sanitized.outcome = {
      status: event.outcome.status,
      ...(typeof event.outcome.durationMs === 'number' && Number.isFinite(event.outcome.durationMs)
        ? { durationMs: Math.max(0, Math.round(event.outcome.durationMs)) }
        : {}),
      ...(event.outcome.errorCode ? { errorCode: sanitizeId(event.outcome.errorCode, 80) } : {}),
      ...(event.outcome.errorCategory ? { errorCategory: event.outcome.errorCategory } : {}),
      ...(event.outcome.certainty ? { certainty: event.outcome.certainty } : {}),
      ...(event.outcome.sideEffectState ? { sideEffectState: event.outcome.sideEffectState } : {}),
    }
  }

  const metrics = sanitizeMetrics(event.metrics)
  if (metrics) sanitized.metrics = metrics
  const attributes = sanitizeAttributes(event.attributes)
  if (attributes) sanitized.attributes = attributes

  return sanitized
}

export function utf8ByteLength(text: string): number {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text).byteLength
  }
  return text.length * 2
}

export function validateEventSize(event: TelemetryEventV1): { ok: true; byteSize: number } | { ok: false; byteSize: number; reason: string } {
  const encoded = JSON.stringify(event)
  const byteSize = utf8ByteLength(encoded)
  if (byteSize > TELEMETRY_MAX_EVENT_BYTES) {
    return { ok: false, byteSize, reason: `event_too_large:${byteSize}` }
  }
  return { ok: true, byteSize }
}

/**
 * Deterministic, PII-free error fingerprint from structural error dimensions only.
 * Compatible with synchronous execution in Chrome 108+.
 */
export function buildErrorFingerprint(input: {
  workflowId?: string
  errorCategory: TelemetryErrorCategory
  errorCode: string
  componentId?: string
  stackSignature?: string
}): string {
  const normalized = [
    (input.workflowId || 'global').toLowerCase(),
    input.errorCategory,
    input.errorCode.toUpperCase(),
    (input.componentId || 'unknown').toLowerCase(),
    sanitizeTelemetryString(input.stackSignature || 'none', 120),
  ].join('|')

  // FNV-1a 32-bit two-lane hash (deterministic, zero external deps, works everywhere)
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized.charCodeAt(i)
    h1 ^= ch
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= ch + ((i + 1) << 1)
    h2 = Math.imul(h2, 0x85ebca6b)
  }
  return `err_${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`
}

export function extractStackSignature(error: unknown): string {
  if (!(error instanceof Error) || !error.stack) return 'no-stack'
  const lines = error.stack
    .split('\n')
    .slice(1, 5)
    .map(line => line.trim())
    .filter(Boolean)
    .map(line =>
      line
        .replace(/chrome-extension:\/\/[a-p]{32}/g, 'ext://')
        .replace(/[A-Za-z]:\\[^\s)]+/g, '<path>')
        .replace(/https?:\/\/[^\s)]+/g, '<url>')
        .replace(/:\d+:\d+/g, ':0:0')
    )
  return sanitizeTelemetryString(lines.join(' > ') || 'no-stack', 120)
}

export function detectContainsSensitiveContent(value: string, options?: { allowWebPath?: boolean }): boolean {
  const patterns = options?.allowWebPath ? BASE_SECRET_VALUE_PATTERNS : SECRET_VALUE_PATTERNS
  return patterns.some(re => {
    re.lastIndex = 0
    return re.test(value)
  })
}

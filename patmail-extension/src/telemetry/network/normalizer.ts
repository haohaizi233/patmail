import type {
  EnrollmentScopeSnapshot,
  TelemetryActorInfo,
  TelemetryErrorCategory,
  TelemetryEventInput,
  TelemetryEventType,
  TelemetryOutcome,
  TelemetrySeverity,
} from '../contracts/events'
import { generateTelemetryId } from '../core/run-context'
import type { InitiationSnapshotsMap } from '../core/initiation-snapshot'
import { detectContainsSensitiveContent } from '../redaction/sanitizer'

export type NetworkTransport =
  | 'ext-fetch'
  | 'ext-xhr'
  | 'sw-fetch'
  | 'content-fetch'
  | 'content-xhr'
  | 'page-world-fetch'
  | 'page-world-xhr'
  | 'llm-fetch'
  | 'chrome-download'
  | 'extension-bridge'

export type NetworkErrorKind = 'timeout' | 'aborted' | 'network' | 'http_error' | null

export interface NetworkCorrelationContext {
  workflowId?: string
  runId?: string
  traceId?: string
  attemptId?: string
  parentSpanId?: string
  contextSource?: 'explicit' | 'active' | 'fallback' | 'tab-window' | 'channel-window' | 'unscoped'
  actor?: TelemetryActorInfo
  actorUnresolved?: boolean
  enrollmentScope?: EnrollmentScopeSnapshot
  policyRevision?: number
}

export interface RawNetworkObservation {
  method: string
  url: string
  baseUrl?: string
  bodyAction?: string
  status?: number | null
  durationMs: number
  startedAtMs?: number
  errorKind?: NetworkErrorKind
  errorCode?: string
  transport: NetworkTransport
  requestKind?: string
  responseBytes?: number
  model?: string
  provider?: string
  initiationSnapshots?: InitiationSnapshotsMap
}

export interface NormalizedNetworkObservation {
  apiHost: string
  apiPath: string
  apiAction?: string
  httpMethod: string
  httpStatus?: number
  transport: NetworkTransport
  requestKind?: string
  durationMs: number
  requestStartedAtMs?: number
  eventType: TelemetryEventType
  severity: TelemetrySeverity
  outcomeStatus: TelemetryOutcome
  errorCategory?: TelemetryErrorCategory
  errorCode?: string
  responseBytes?: number
  model?: string
  provider?: string
  initiationSnapshots?: InitiationSnapshotsMap
}

const SAFE_ACTION_KEYS = new Set(['Call', 'call', 'funcCode', 'FuncCode', 'action', 'javax.faces.source'])
const SAFE_QUERY_ACTION_KEYS = ['Call', 'call', 'funcCode', 'FuncCode']
const ROUTE_QUERY_ACTION_DICT: ReadonlyArray<{
  host?: string
  pathExact?: string
  pathSuffix?: string
  key: string
  values: ReadonlySet<string>
}> = [
  {
    host: 'exmail.qq.com',
    pathExact: '/cgi-bin/readmail',
    key: 't',
    values: new Set(['readmail', 'readmail_group', 'attach']),
  },
  {
    host: 'exmail.qq.com',
    pathExact: '/cgi-bin/mail_list',
    key: 's',
    values: new Set(['search', 'list', 'inbox', 'sent', 'draft']),
  },
  {
    pathSuffix: '.ashx',
    key: 'flag',
    values: new Set(['file', 'upload', 'download', 'image', 'attach']),
  },
]

function extractRouteScopedQueryAction(parsed: URL): string | undefined {
  for (const key of SAFE_QUERY_ACTION_KEYS) {
    const val = parsed.searchParams.get(key)
    if (isSafeActionValue(val)) {
      return val.trim()
    }
  }
  const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, '')
  const pathname = parsed.pathname.toLowerCase()
  for (const rule of ROUTE_QUERY_ACTION_DICT) {
    if (rule.host && hostname !== rule.host) continue
    if (rule.pathExact && pathname !== rule.pathExact) continue
    if (rule.pathSuffix && !pathname.endsWith(rule.pathSuffix)) continue
    const val = parsed.searchParams.get(rule.key)
    if (isSafeActionValue(val) && rule.values.has(val.trim().toLowerCase())) {
      return val.trim()
    }
  }
  return undefined
}
const SAFE_TOKEN_RE = /^[A-Za-z0-9_.:-]{1,80}$/
const PURE_NUMBER_RE = /^\d+(?:\.\d+)?$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const HEX_ID_RE = /^[0-9a-f]{16,}$/i
const PATENT_NO_RE = /^(?:CN|PCT|US|EP|WO|JP|KR)\d{6,14}(?:\.\d|[A-Z]\d?)?$/i
const CN_APP_NO_RE = /^\d{8,14}(?:\.[\dX]|X)?$/i
const EMBEDDED_APP_NO_RE = /(?:\b(?:CN|PCT|US|EP|WO|JP|KR)\d{6,14}|\d{12,13}\.[\dX])/i
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const SHORT_NUMERIC_ID_RE = /^\d{3,}$/
const DOC_FILE_EXT_RE = /\.(?:pdf|docx?|xlsx?|pptx?|zip|rar|7z|tar|gz|tiff?|jpe?g|png|gif|webp|bmp|csv|txt|xml|eml|msg)$/i
const NON_ASCII_RE = /[^\x20-\x7E]/
const LONG_DIGITS_RE = /^\d{6,}$/
const OPAQUE_TOKEN_RE = /^(?=.*[A-Za-z])(?=.*\d)[A-Za-z0-9_-]{24,}$/

const TELEMETRY_SELF_PATH_RE = /^\/(?:api\/v1\/telemetry\/|api\/v1\/installations\/enroll|healthz$|readyz$)/i

function isSafeActionValue(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!trimmed || !SAFE_TOKEN_RE.test(trimmed)) return false
  if (PURE_NUMBER_RE.test(trimmed) || UUID_RE.test(trimmed) || HEX_ID_RE.test(trimmed)) return false
  return !detectContainsSensitiveContent(trimmed)
}

/**
 * Extracts only allowlisted RPC action tokens from string or URLSearchParams bodies.
 * Never reads FormData binary payloads or JSON business payloads.
 */
export function extractSafeActionFromBody(body: unknown): string | undefined {
  if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
    for (const key of SAFE_ACTION_KEYS) {
      const val = body.get(key)
      if (isSafeActionValue(val)) return val.trim()
    }
    return undefined
  }
  if (typeof body === 'string') {
    if (body.length === 0 || body.length > 65536) return undefined
    const trimmed = body.trimStart()
    if (trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith('<')) return undefined
    try {
      const params = new URLSearchParams(body)
      for (const key of SAFE_ACTION_KEYS) {
        const val = params.get(key)
        if (isSafeActionValue(val)) return val.trim()
      }
    } catch {
      return undefined
    }
  }
  return undefined
}

export function normalizeApiPath(rawPathname: string): string {
  const parts = rawPathname.split('/')
  const normalized = parts.map(seg => {
    if (!seg) return ''
    let decoded = seg
    try {
      decoded = decodeURIComponent(seg)
    } catch {
      decoded = seg
    }
    if (DOC_FILE_EXT_RE.test(decoded)) {
      return ':file'
    }
    if (
      UUID_RE.test(decoded) ||
      HEX_ID_RE.test(decoded) ||
      PATENT_NO_RE.test(decoded) ||
      CN_APP_NO_RE.test(decoded) ||
      ISO_DATE_RE.test(decoded) ||
      SHORT_NUMERIC_ID_RE.test(decoded) ||
      LONG_DIGITS_RE.test(decoded) ||
      EMBEDDED_APP_NO_RE.test(decoded)
    ) {
      return ':id'
    }
    if (OPAQUE_TOKEN_RE.test(decoded)) {
      return ':id'
    }
    if (NON_ASCII_RE.test(decoded)) {
      return ':segment'
    }
    if (detectContainsSensitiveContent(decoded, { allowWebPath: true })) {
      return ':redacted'
    }
    return seg
  })
  const joined = normalized.join('/') || '/'
  return joined.length > 160 ? joined.slice(0, 160) : joined
}

export function isTelemetrySelfRequest(url: URL, excludedOrigins?: ReadonlySet<string>): boolean {
  if (excludedOrigins && excludedOrigins.has(url.origin.toLowerCase())) {
    return true
  }
  return TELEMETRY_SELF_PATH_RE.test(url.pathname)
}

export function normalizeNetworkObservation(
  raw: RawNetworkObservation,
  excludedOrigins?: ReadonlySet<string>,
): NormalizedNetworkObservation | null {
  if (!raw || typeof raw.url !== 'string' || !raw.url.trim()) return null
  let parsed: URL
  try {
    parsed = new URL(raw.url, raw.baseUrl || 'http://localhost')
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  if (raw.transport !== 'llm-fetch' && raw.transport !== 'chrome-download') {
    if (isTelemetrySelfRequest(parsed, excludedOrigins)) return null
  } else if (excludedOrigins && excludedOrigins.has(parsed.origin.toLowerCase())) {
    return null
  }

  const apiHost = parsed.host.toLowerCase().slice(0, 120)
  const apiPath = normalizeApiPath(parsed.pathname)

  let apiAction: string | undefined
  if (isSafeActionValue(raw.bodyAction)) {
    apiAction = raw.bodyAction.trim()
  } else {
    apiAction = extractRouteScopedQueryAction(parsed)
  }

  const httpMethod = (raw.method || 'GET').trim().toUpperCase().slice(0, 16)
  const hasValidStatus = typeof raw.status === 'number' && Number.isFinite(raw.status) && raw.status > 0 && raw.status <= 999
  const httpStatus = hasValidStatus ? Math.trunc(raw.status as number) : undefined
  const durationMs = Math.max(0, Math.round(Number.isFinite(raw.durationMs) ? raw.durationMs : 0))

  const isTimeout = raw.errorKind === 'timeout'
  const isAborted = raw.errorKind === 'aborted'
  const isNetErr = raw.errorKind === 'network'
  const isHttpFail = httpStatus !== undefined && httpStatus >= 400
  const isFail = isTimeout || isNetErr || isHttpFail || raw.errorKind === 'http_error'

  let eventType: TelemetryEventType
  let severity: TelemetrySeverity
  let outcomeStatus: TelemetryOutcome
  let errorCategory: TelemetryErrorCategory | undefined
  let errorCode: string | undefined

  if (raw.transport === 'llm-fetch') {
    if (isAborted) {
      eventType = 'agent.request.failed'
      severity = 'info'
      outcomeStatus = 'cancelled'
      errorCategory = 'USER_CANCELLED'
      errorCode = raw.errorCode || 'USER_CANCELLED'
    } else if (isFail) {
      eventType = 'agent.request.failed'
      severity = 'error'
      outcomeStatus = 'failed'
      errorCategory = isTimeout ? 'TIMEOUT' : raw.errorKind === 'network' ? 'NETWORK' : 'MODEL_ERROR'
      errorCode = raw.errorCode || (isTimeout ? 'REQUEST_TIMEOUT' : httpStatus ? `HTTP_${httpStatus}` : 'MODEL_ERROR')
    } else {
      eventType = 'agent.request.completed'
      severity = 'info'
      outcomeStatus = 'success'
    }
  } else if (raw.transport === 'chrome-download') {
    if (isAborted) {
      eventType = 'download.interrupted'
      severity = 'warning'
      outcomeStatus = 'interrupted'
      errorCategory = 'DOWNLOAD_INTERRUPTED'
      errorCode = raw.errorCode || 'DOWNLOAD_INTERRUPTED'
    } else if (isFail) {
      eventType = 'download.failed'
      severity = 'error'
      outcomeStatus = 'failed'
      errorCategory = 'DOWNLOAD_INTERRUPTED'
      errorCode = raw.errorCode || 'DOWNLOAD_FAILED'
    } else {
      eventType = 'download.completed'
      severity = 'info'
      outcomeStatus = 'success'
    }
  } else if (isTimeout) {
    eventType = 'api.request.timeout'
    severity = 'error'
    outcomeStatus = 'failed'
    errorCategory = 'TIMEOUT'
    errorCode = raw.errorCode || 'REQUEST_TIMEOUT'
  } else if (isAborted) {
    eventType = 'api.request.failed'
    severity = 'info'
    outcomeStatus = 'cancelled'
    errorCategory = 'USER_CANCELLED'
    errorCode = raw.errorCode || 'ABORTED'
  } else if (isFail) {
    eventType = 'api.request.failed'
    severity = httpStatus !== undefined && httpStatus < 500 ? 'warning' : 'error'
    outcomeStatus = 'failed'
    errorCategory =
      httpStatus === 401
        ? 'SESSION_EXPIRED'
        : httpStatus === 403
          ? 'AUTHENTICATION'
          : httpStatus === 429
            ? 'RATE_LIMITED'
            : isHttpFail
              ? 'HTTP_ERROR'
              : 'NETWORK'
    errorCode = raw.errorCode || (httpStatus !== undefined ? `HTTP_${httpStatus}` : 'NETWORK_ERROR')
  } else {
    eventType = 'api.request.completed'
    severity = 'info'
    outcomeStatus = 'success'
  }

  return {
    apiHost,
    apiPath,
    ...(apiAction ? { apiAction } : {}),
    httpMethod,
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    transport: raw.transport,
    ...(raw.requestKind ? { requestKind: raw.requestKind.slice(0, 40) } : {}),
    durationMs,
    ...(typeof raw.startedAtMs === 'number' && Number.isFinite(raw.startedAtMs) && raw.startedAtMs > 0
      ? { requestStartedAtMs: Math.round(raw.startedAtMs) }
      : {}),
    eventType,
    severity,
    outcomeStatus,
    ...(errorCategory ? { errorCategory } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(typeof raw.responseBytes === 'number' && Number.isFinite(raw.responseBytes) && raw.responseBytes > 0
      ? { responseBytes: Math.round(raw.responseBytes) }
      : {}),
    ...(raw.model ? { model: raw.model.slice(0, 120) } : {}),
    ...(raw.provider ? { provider: raw.provider.slice(0, 120) } : {}),
    ...(raw.initiationSnapshots ? { initiationSnapshots: raw.initiationSnapshots } : {}),
  }
}

export function buildNetworkTelemetryEvent(
  normalized: NormalizedNetworkObservation,
  source: 'extension' | 'background',
  context?: NetworkCorrelationContext,
): TelemetryEventInput {
  const spanId = generateTelemetryId('spn')
  const traceId = context?.traceId || generateTelemetryId('trc')
  const attrs: Record<string, string | number | boolean> = {
    apiHost: normalized.apiHost,
    apiPath: normalized.apiPath,
    httpMethod: normalized.httpMethod,
    transport: normalized.transport,
    contextSource: context?.contextSource ?? (context?.runId ? 'active' : 'unscoped'),
  }
  if (normalized.apiAction) attrs.apiAction = normalized.apiAction
  if (normalized.httpStatus !== undefined) attrs.httpStatus = normalized.httpStatus
  if (normalized.requestKind) attrs.requestKind = normalized.requestKind
  if (normalized.model) attrs.model = normalized.model
  if (normalized.provider) attrs.provider = normalized.provider
  if (context?.policyRevision !== undefined) attrs.policyRevision = context.policyRevision
  if (normalized.requestStartedAtMs !== undefined) attrs.requestStartedAtMs = normalized.requestStartedAtMs
  attrs.timestampBasis = 'completed'

  return {
    eventType: normalized.eventType,
    eventClass: normalized.severity === 'error' ? 'diagnostic' : 'performance',
    severity: normalized.severity,
    source,
    ...(context?.actor ? { actor: { ...context.actor } } : {}),
    ...(context?.actorUnresolved && !context?.actor ? { suppressDefaultActor: true } : {}),
    ...(context?.enrollmentScope ? { enrollmentScope: { ...context.enrollmentScope } } : {}),
    ...(normalized.initiationSnapshots ? { initiationSnapshots: normalized.initiationSnapshots } : {}),
    ...(context?.workflowId
      ? {
          workflow: {
            workflowId: context.workflowId,
            ...(context.runId ? { runId: context.runId } : {}),
            ...(context.attemptId ? { attemptId: context.attemptId } : {}),
          },
        }
      : {}),
    trace: {
      traceId,
      spanId,
      ...(context?.parentSpanId ? { parentSpanId: context.parentSpanId } : {}),
    },
    outcome: {
      status: normalized.outcomeStatus,
      durationMs: normalized.durationMs,
      ...(normalized.errorCategory ? { errorCategory: normalized.errorCategory } : {}),
      ...(normalized.errorCode ? { errorCode: normalized.errorCode } : {}),
    },
    ...(normalized.responseBytes ? { metrics: { responseBytes: normalized.responseBytes } } : {}),
    attributes: attrs,
  }
}

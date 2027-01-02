// Strictly typed HTTP client for Phase 15.0 `/api/v1/ocean-control/*` endpoints.
// Memory-only bearer token; zero storage access, zero telemetry imports, zero token logging.

import type {
  EnterpriseAuthorizationReceipt,
  EnterpriseCapabilitiesResponse,
  EnterpriseSubmissionSummary,
} from '../../workflow/enterprise-control/contracts'
import {
  decodeAuthorizationReceipt,
  decodeCapabilitiesResponse,
  decodeSubmissionSummary,
} from '../../workflow/enterprise-control/decoder'

export class EnterpriseControlApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'EnterpriseControlApiError'
    this.status = status
    this.code = code
  }
}

export function normalizeEnterpriseControlOrigin(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  try {
    const parsed = new URL(trimmed)
    const isLocalHttp =
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
    if (parsed.protocol !== 'https:' && !isLocalHttp) {
      return ''
    }
    return parsed.origin
  } catch {
    return ''
  }
}

interface RawApiErrorBody {
  detail?: string | { errorCode?: string; message?: string }
}

async function requestControlJson(
  baseUrl: string,
  path: string,
  token: string,
  init: { method: 'GET' | 'POST'; body?: unknown; signal?: AbortSignal },
): Promise<unknown> {
  const origin = normalizeEnterpriseControlOrigin(baseUrl)
  if (!origin) {
    throw new EnterpriseControlApiError(0, 'OCEAN_AUTH_UNAVAILABLE', '控制面来源地址无效或非受控来源。')
  }
  if (!token) {
    throw new EnterpriseControlApiError(401, 'OCEAN_IDENTITY_UNVERIFIED', '缺少控制面短期会话凭据。')
  }
  let resp: Response
  try {
    resp = await fetch(`${origin}${path}`, {
      method: init.method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      credentials: 'omit',
      signal: init.signal,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    })
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new EnterpriseControlApiError(0, 'ABORTED', '请求已取消。')
    }
    throw new EnterpriseControlApiError(0, 'OCEAN_AUTH_UNAVAILABLE', '暂时无法连接审批控制面，已阻断放行。')
  }

  let parsed: unknown = null
  try {
    parsed = await resp.json()
  } catch {
    parsed = null
  }
  if (!resp.ok) {
    const body = (parsed && typeof parsed === 'object' ? parsed : {}) as RawApiErrorBody
    if (typeof body.detail === 'object' && body.detail !== null) {
      throw new EnterpriseControlApiError(
        resp.status,
        String(body.detail.errorCode ?? `HTTP_${resp.status}`),
        String(body.detail.message ?? `HTTP ${resp.status}`),
      )
    }
    throw new EnterpriseControlApiError(
      resp.status,
      typeof body.detail === 'string' ? body.detail : `HTTP_${resp.status}`,
      typeof body.detail === 'string' ? body.detail : `HTTP ${resp.status}`,
    )
  }
  return parsed
}

export interface CreateSubmissionPayload {
  readonly idempotencyKey: string
  readonly departmentId: string
  readonly sourceReleaseId: string
  readonly sourceCandidateVersion: number
  readonly sourceCandidateRevision: number
  readonly sourceDesignId: string
  readonly sourceDesignVersion: number
  readonly sourceDesignRevision: number
  readonly sourceDesignContentDigest: string
  readonly frozenPlanDigest: string
  readonly evidenceDigest: string
  readonly artifactId: string
  readonly artifactDigest: string
  readonly evidenceTier: 'client_reported_synthetic' | 'server_verified_artifact'
}

export async function fetchEnterpriseCapabilities(
  baseUrl: string,
  token: string,
  signal?: AbortSignal,
): Promise<EnterpriseCapabilitiesResponse> {
  const raw = await requestControlJson(baseUrl, '/api/v1/ocean-control/capabilities', token, {
    method: 'GET',
    signal,
  })
  const decoded = decodeCapabilitiesResponse(raw)
  if (!decoded.ok) {
    throw new EnterpriseControlApiError(502, 'OCEAN_INVALID_PAYLOAD', decoded.reason)
  }
  return decoded.data
}

export async function listEnterpriseSubmissions(
  baseUrl: string,
  token: string,
  params: { page?: number; pageSize?: number; status?: string } = {},
  signal?: AbortSignal,
): Promise<{ items: EnterpriseSubmissionSummary[]; total: number }> {
  const sp = new URLSearchParams()
  if (params.page) sp.set('page', String(params.page))
  if (params.pageSize) sp.set('pageSize', String(params.pageSize))
  if (params.status) sp.set('status', params.status)
  const qs = sp.toString() ? `?${sp.toString()}` : ''
  const raw = await requestControlJson(baseUrl, `/api/v1/ocean-control/submissions${qs}`, token, {
    method: 'GET',
    signal,
  })
  if (!raw || typeof raw !== 'object') {
    throw new EnterpriseControlApiError(502, 'OCEAN_INVALID_PAYLOAD', 'submission_list_invalid')
  }
  const obj = raw as { items?: unknown; total?: unknown }
  if (!Array.isArray(obj.items) || typeof obj.total !== 'number') {
    throw new EnterpriseControlApiError(502, 'OCEAN_INVALID_PAYLOAD', 'submission_list_shape_invalid')
  }
  const items: EnterpriseSubmissionSummary[] = []
  for (const item of obj.items) {
    const dec = decodeSubmissionSummary(item)
    if (!dec.ok) {
      throw new EnterpriseControlApiError(502, 'OCEAN_INVALID_PAYLOAD', dec.reason)
    }
    items.push(dec.data)
  }
  return { items, total: obj.total }
}

export async function createEnterpriseSubmission(
  baseUrl: string,
  token: string,
  payload: CreateSubmissionPayload,
  signal?: AbortSignal,
): Promise<EnterpriseSubmissionSummary> {
  const raw = await requestControlJson(baseUrl, '/api/v1/ocean-control/submissions', token, {
    method: 'POST',
    body: payload,
    signal,
  })
  const dec = decodeSubmissionSummary(raw)
  if (!dec.ok) {
    throw new EnterpriseControlApiError(502, 'OCEAN_INVALID_PAYLOAD', dec.reason)
  }
  return dec.data
}

export async function withdrawEnterpriseSubmission(
  baseUrl: string,
  token: string,
  submissionId: string,
  expectedRevision: number,
  idempotencyKey: string,
  signal?: AbortSignal,
): Promise<EnterpriseSubmissionSummary> {
  const raw = await requestControlJson(
    baseUrl,
    `/api/v1/ocean-control/submissions/${encodeURIComponent(submissionId)}/withdraw`,
    token,
    {
      method: 'POST',
      body: { idempotencyKey, expectedRevision, reasonCode: 'OTHER_DOCUMENTED' },
      signal,
    },
  )
  const dec = decodeSubmissionSummary(raw)
  if (!dec.ok) {
    throw new EnterpriseControlApiError(502, 'OCEAN_INVALID_PAYLOAD', dec.reason)
  }
  return dec.data
}

export async function redeemSyntheticEnterpriseAuthorization(
  baseUrl: string,
  token: string,
  payload: {
    readonly operationId: string
    readonly token: string
    readonly installationId: string
  },
  signal?: AbortSignal,
): Promise<EnterpriseAuthorizationReceipt> {
  const raw = await requestControlJson(
    baseUrl,
    '/api/v1/ocean-control/authorizations/redeem',
    token,
    {
      method: 'POST',
      body: {
        operationId: payload.operationId,
        token: payload.token,
        purpose: 'ocean.authorization.synthetic-redemption.v1',
        installationId: payload.installationId,
      },
      signal,
    },
  )
  const dec = decodeAuthorizationReceipt(raw)
  if (!dec.ok) {
    throw new EnterpriseControlApiError(502, 'OCEAN_INVALID_PAYLOAD', dec.reason)
  }
  return dec.data
}

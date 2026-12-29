/**
 * Unified HTTP client with typed errors and AbortSignal support (Phase 12.1).
 */

export class ApiError extends Error {
  readonly status: number
  readonly code: string
  readonly detail: unknown

  constructor(status: number, message: string, code = 'API_ERROR', detail: unknown = null) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.detail = detail
  }
}

export function buildHeaders(token: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  }
  if (token) headers.Authorization = `Bearer ${token}`
  return headers
}

async function parseErrorResponse(resp: Response): Promise<ApiError> {
  let detail: unknown = null
  let code = `HTTP_${resp.status}`
  let message = `HTTP ${resp.status}`
  try {
    const body = (await resp.json()) as { detail?: unknown; message?: string; errorCode?: string }
    detail = body?.detail ?? body
    if (typeof body?.detail === 'object' && body.detail !== null) {
      const d = body.detail as { errorCode?: string; message?: string }
      if (d.errorCode) code = d.errorCode
      if (d.message) message = `${d.message} (HTTP ${resp.status})`
    } else if (typeof body?.detail === 'string') {
      code = body.detail
      message = `${body.detail} (HTTP ${resp.status})`
    }
  } catch {
    /* ignore non-JSON error body */
  }
  return new ApiError(resp.status, message, code, detail)
}

let unauthorizedHandler: (() => void) | null = null
let requestActivityHooks: { onStart?: () => void; onEnd?: () => void } | null = null

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler
}

export function setRequestActivityHooks(hooks: { onStart?: () => void; onEnd?: () => void } | null): void {
  requestActivityHooks = hooks
}

export async function requestJson<T>(
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  path: string,
  token: string,
  options: { body?: unknown; signal?: AbortSignal } = {},
): Promise<T> {
  requestActivityHooks?.onStart?.()
  try {
    const resp = await fetch(path, {
      method,
      headers: buildHeaders(token),
      signal: options.signal,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    })
    if (!resp.ok) {
      if (resp.status === 401 && token && unauthorizedHandler) {
        unauthorizedHandler()
      }
      throw await parseErrorResponse(resp)
    }
    return (await resp.json()) as T
  } finally {
    requestActivityHooks?.onEnd?.()
  }
}

export function buildQueryString(params: Record<string, string | number | boolean | null | undefined>): string {
  const sp = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v === null || v === undefined || v === '') continue
    sp.set(k, String(v))
  }
  const s = sp.toString()
  return s ? `?${s}` : ''
}

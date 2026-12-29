/**
 * Lightweight, zero-dependency network observer for Content Script (IIFE bundle).
 * Avoids pulling IndexedDB / TelemetryClient / DesktopBridge into content.js.
 */

export interface ContentNetRecord {
  method: string
  url: string
  baseUrl?: string
  bodyAction?: string
  status: number | null
  durationMs: number
  startedAtMs: number
  errorKind: 'timeout' | 'aborted' | 'network' | null
  transport: 'content-fetch' | 'content-xhr'
  responseBytes?: number
}

const INSTALLED_KEY = '__patmailContentNetObsV1'
const SAFE_ACTION_KEYS = new Set(['Call', 'call', 'funcCode', 'FuncCode', 'action', 'javax.faces.source'])
const SAFE_TOKEN_RE = /^[A-Za-z0-9_.:-]{1,80}$/

function readBodyAction(body: unknown): string | undefined {
  try {
    if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
      for (const k of SAFE_ACTION_KEYS) {
        const v = body.get(k)
        if (v && SAFE_TOKEN_RE.test(v.trim())) return v.trim()
      }
    } else if (typeof body === 'string' && body.length > 0 && body.length <= 65536) {
      const lead = body.trimStart()
      if (!lead.startsWith('{') && !lead.startsWith('[') && !lead.startsWith('<')) {
        const sp = new URLSearchParams(body)
        for (const k of SAFE_ACTION_KEYS) {
          const v = sp.get(k)
          if (v && SAFE_TOKEN_RE.test(v.trim())) return v.trim()
        }
      }
    }
  } catch {
    // Ignore
  }
  return undefined
}

function sanitizeContentUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl, location.href)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return ''
    const safe = new URLSearchParams()
    for (const k of ['Call', 'call', 'funcCode', 'FuncCode', 'action', 's', 'flag', 't']) {
      const v = u.searchParams.get(k)
      if (v && SAFE_TOKEN_RE.test(v.trim())) safe.set(k, v.trim())
    }
    const qs = safe.toString()
    return qs ? `${u.origin}${u.pathname}?${qs}` : `${u.origin}${u.pathname}`
  } catch {
    return ''
  }
}

export function installContentNetworkRelay(channel = 'patmail-telemetry'): void {
  const g = globalThis as Record<string, unknown>
  if (g[INSTALLED_KEY]) return
  g[INSTALLED_KEY] = true

  const buffer: ContentNetRecord[] = []
  let flushTimer: ReturnType<typeof setTimeout> | null = null

  const flush = (): void => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer)
      flushTimer = null
    }
    if (buffer.length === 0) return
    const batch = buffer.splice(0, 50)
    try {
      chrome.runtime.sendMessage({ channel, action: 'emit-network-batch', records: batch }, () => {
        void chrome.runtime.lastError
      })
    } catch {
      // Extension reloaded or context invalidated
    }
    if (buffer.length > 0 && flushTimer === null) {
      flushTimer = setTimeout(flush, 150)
    }
  }

  const enqueue = (rec: ContentNetRecord): void => {
    try {
      if (buffer.length >= 200) buffer.shift()
      buffer.push(rec)
      if (buffer.length >= 10) {
        flush()
      } else if (flushTimer === null) {
        flushTimer = setTimeout(flush, 150)
      }
    } catch {
      // Ignore
    }
  }

  if (typeof globalThis.fetch === 'function') {
    const origFetch = globalThis.fetch
    globalThis.fetch = function contentObservedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      let rawUrl = ''
      let method = 'GET'
      try {
        rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        method = init?.method || (typeof Request !== 'undefined' && input instanceof Request ? input.method : 'GET')
      } catch {
        return origFetch.call(globalThis, input, init)
      }
      const safeUrl = sanitizeContentUrl(rawUrl)
      if (!safeUrl) return origFetch.call(globalThis, input, init)
      const startedAtMs = Date.now()
      const bodyAction = readBodyAction(init?.body)
      return origFetch.call(globalThis, input, init).then(
        response => {
          const clRaw = response.headers?.get?.('content-length')
          const cl = clRaw ? Number(clRaw) : NaN
          enqueue({
            method: String(method || 'GET').toUpperCase(),
            url: safeUrl,
            ...(bodyAction ? { bodyAction } : {}),
            status: response.status,
            durationMs: Math.max(0, Date.now() - startedAtMs),
            startedAtMs,
            errorKind: null,
            transport: 'content-fetch',
            ...(Number.isFinite(cl) && cl > 0 ? { responseBytes: cl } : {}),
          })
          return response
        },
        (err: unknown) => {
          const name = err && typeof err === 'object' && 'name' in err ? String((err as { name?: unknown }).name) : ''
          enqueue({
            method: String(method || 'GET').toUpperCase(),
            url: safeUrl,
            ...(bodyAction ? { bodyAction } : {}),
            status: null,
            durationMs: Math.max(0, Date.now() - startedAtMs),
            startedAtMs,
            errorKind: name === 'TimeoutError' ? 'timeout' : name === 'AbortError' ? (init?.signal?.aborted ? 'aborted' : 'timeout') : 'network',
            transport: 'content-fetch',
          })
          throw err
        },
      )
    }
  }

  if (typeof globalThis.addEventListener === 'function') {
    globalThis.addEventListener('pagehide', flush)
  }
}

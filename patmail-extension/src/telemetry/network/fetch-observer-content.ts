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
const CONFIG_KEY = 'patmail_telemetry_config_v1'
const POLICY_KEY = 'patmail_telemetry_policy_cache_v1'
const SAFE_ACTION_KEYS = new Set(['Call', 'call', 'funcCode', 'FuncCode', 'action', 'javax.faces.source'])
const SAFE_TOKEN_RE = /^[A-Za-z0-9_.:-]{1,80}$/
const PURE_NUMBER_RE = /^\d+(?:\.\d+)?$/
const RPC_QUERY_KEYS = ['Call', 'call', 'funcCode', 'FuncCode']
const EXMAIL_READ_VALS = new Set(['readmail', 'readmail_group', 'attach'])
const EXMAIL_LIST_VALS = new Set(['search', 'list', 'inbox', 'sent', 'draft'])
const ASHX_FLAG_VALS = new Set(['file', 'upload', 'download', 'image', 'attach'])

function isSafeAction(v: string | null): v is string {
  if (!v) return false
  const trimmed = v.trim()
  return Boolean(trimmed && SAFE_TOKEN_RE.test(trimmed) && !PURE_NUMBER_RE.test(trimmed))
}

function readBodyAction(body: unknown): string | undefined {
  try {
    if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
      for (const k of SAFE_ACTION_KEYS) {
        const v = body.get(k)
        if (isSafeAction(v)) return v.trim()
      }
    } else if (typeof body === 'string' && body.length > 0 && body.length <= 65536) {
      const lead = body.trimStart()
      if (!lead.startsWith('{') && !lead.startsWith('[') && !lead.startsWith('<')) {
        const sp = new URLSearchParams(body)
        for (const k of SAFE_ACTION_KEYS) {
          const v = sp.get(k)
          if (isSafeAction(v)) return v.trim()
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
    for (const k of RPC_QUERY_KEYS) {
      const v = u.searchParams.get(k)
      if (isSafeAction(v)) safe.set(k, v.trim())
    }
    const host = u.hostname.toLowerCase().replace(/\.+$/, '')
    const p = u.pathname.toLowerCase()
    if (host === 'exmail.qq.com' && p === '/cgi-bin/readmail') {
      const tv = u.searchParams.get('t')
      if (isSafeAction(tv) && EXMAIL_READ_VALS.has(tv.trim().toLowerCase())) safe.set('t', tv.trim())
    } else if (host === 'exmail.qq.com' && p === '/cgi-bin/mail_list') {
      const sv = u.searchParams.get('s')
      if (isSafeAction(sv) && EXMAIL_LIST_VALS.has(sv.trim().toLowerCase())) safe.set('s', sv.trim())
    } else if (p.endsWith('.ashx')) {
      const fv = u.searchParams.get('flag')
      if (isSafeAction(fv) && ASHX_FLAG_VALS.has(fv.trim().toLowerCase())) safe.set('flag', fv.trim())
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
  let localEnabled = true
  let remoteEnabled = true

  const clearBuffer = (): void => {
    buffer.length = 0
    if (flushTimer !== null) {
      clearTimeout(flushTimer)
      flushTimer = null
    }
  }

  const isRelayEnabled = (): boolean => localEnabled && remoteEnabled

  const applyConfigVal = (cfg: unknown): void => {
    if (!cfg || typeof cfg !== 'object') return
    const c = cfg as { enabled?: unknown; collectionEnabled?: unknown }
    localEnabled = c.enabled !== false && c.collectionEnabled !== false
    if (!isRelayEnabled()) clearBuffer()
  }

  const applyPolicyVal = (pol: unknown): void => {
    if (!pol || typeof pol !== 'object') return
    const root = pol as { policy?: { collection?: { enabled?: unknown; networkRequests?: { enabled?: unknown } } }; collection?: { enabled?: unknown; networkRequests?: { enabled?: unknown } } }
    const col = root.collection ?? root.policy?.collection
    if (!col) return
    remoteEnabled = col.enabled !== false && col.networkRequests?.enabled !== false
    if (!isRelayEnabled()) clearBuffer()
  }

  try {
    if (typeof chrome !== 'undefined' && chrome.storage?.local?.get) {
      chrome.storage.local.get([CONFIG_KEY, POLICY_KEY], items => {
        if (items && typeof items === 'object') {
          applyConfigVal((items as Record<string, unknown>)[CONFIG_KEY])
          applyPolicyVal((items as Record<string, unknown>)[POLICY_KEY])
        }
      })
    }
    if (typeof chrome !== 'undefined' && chrome.storage?.onChanged?.addListener) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local') return
        if (CONFIG_KEY in changes) applyConfigVal(changes[CONFIG_KEY]?.newValue)
        if (POLICY_KEY in changes) applyPolicyVal(changes[POLICY_KEY]?.newValue)
      })
    }
  } catch {
    // Ignore storage unavailability
  }

  const flush = (): void => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer)
      flushTimer = null
    }
    if (!isRelayEnabled()) {
      buffer.length = 0
      return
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
      if (!isRelayEnabled()) return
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

  const isSuppressedByPageWorld = (): boolean => {
    const rawTokens = g.__patmailPageNetActiveTokens
    const now = Date.now()
    if (rawTokens && typeof rawTokens === 'object') {
      const tokens = rawTokens as Record<string, number>
      let active = 0
      let maxExp = 0
      for (const k of Object.keys(tokens)) {
        const exp = Number(tokens[k]) || 0
        if (exp <= now) {
          delete tokens[k]
        } else {
          active += 1
          if (exp > maxExp) maxExp = exp
        }
      }
      g.__patmailPageNetActiveCount = active
      g.__patmailPageNetActiveUntil = maxExp
      return active > 0
    }
    return Number(g.__patmailPageNetActiveCount) > 0 && now < Number(g.__patmailPageNetActiveUntil || 0)
  }

  if (typeof globalThis.fetch === 'function') {
    const origFetch = globalThis.fetch
    globalThis.fetch = function contentObservedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      if (!isRelayEnabled() || isSuppressedByPageWorld()) {
        return origFetch.call(globalThis, input, init)
      }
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
          const rawName = err && typeof err === 'object' && 'name' in err ? (err as { name?: unknown }).name : undefined
          const name = typeof rawName === 'string' ? rawName : ''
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

  if (typeof globalThis.XMLHttpRequest === 'function' && globalThis.XMLHttpRequest.prototype) {
    const xhrProto = globalThis.XMLHttpRequest.prototype as XMLHttpRequest & {
      __pmContentNetMeta?: { method: string; url: string; bodyAction?: string; startedAtMs: number }
    }
    const origOpen = Object.getOwnPropertyDescriptor(xhrProto, 'open')?.value as
      | ((this: XMLHttpRequest, ...args: unknown[]) => void)
      | undefined
    const origSend = Object.getOwnPropertyDescriptor(xhrProto, 'send')?.value as
      | ((this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null) => void)
      | undefined
    if (typeof origOpen === 'function' && typeof origSend === 'function') {
      try {
        xhrProto.open = function contentObservedXhrOpen(this: typeof xhrProto, ...args: unknown[]): void {
          try {
            if (!isRelayEnabled() || isSuppressedByPageWorld()) {
              this.__pmContentNetMeta = undefined
            } else {
              const method = typeof args[0] === 'string' && args[0] ? args[0] : 'GET'
              const rawUrl = typeof args[1] === 'string' ? args[1] : args[1] instanceof URL ? args[1].href : ''
              this.__pmContentNetMeta = { method, url: sanitizeContentUrl(rawUrl), startedAtMs: 0 }
            }
          } catch {
            // Ignore
          }
          return origOpen.apply(this, args)
        }
        xhrProto.send = function contentObservedXhrSend(
          this: typeof xhrProto,
          body?: Document | XMLHttpRequestBodyInit | null,
        ): void {
          try {
            const meta = this.__pmContentNetMeta
            if (isRelayEnabled() && !isSuppressedByPageWorld() && meta && meta.url) {
              meta.startedAtMs = Date.now()
              meta.bodyAction = readBodyAction(body)
              let xhrErrKind: 'aborted' | 'timeout' | null = null
              this.addEventListener('abort', () => { xhrErrKind = 'aborted' }, { once: true })
              this.addEventListener('timeout', () => { xhrErrKind = 'timeout' }, { once: true })
              this.addEventListener(
                'loadend',
                () => {
                  try {
                    const status = this.status || 0
                    enqueue({
                      method: meta.method.toUpperCase(),
                      url: meta.url,
                      ...(meta.bodyAction ? { bodyAction: meta.bodyAction } : {}),
                      status: status > 0 ? status : null,
                      durationMs: Math.max(0, Date.now() - meta.startedAtMs),
                      startedAtMs: meta.startedAtMs,
                      errorKind: status === 0 ? (xhrErrKind ?? 'network') : null,
                      transport: 'content-xhr',
                    })
                  } catch {
                    // Ignore
                  }
                },
                { once: true },
              )
            }
          } catch {
            // Ignore
          }
          return origSend.call(this, body)
        }
      } catch {
        // Prototype may be frozen or protected by host page scripts.
      }
    }
  }

  if (typeof globalThis.addEventListener === 'function') {
    globalThis.addEventListener('pagehide', flush)
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flush()
    })
  }
}

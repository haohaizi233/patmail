/**
 * Lightweight network observer for Content Script (IIFE bundle).
 * Imports ONLY zero-dependency shared storage keys — never IndexedDB / TelemetryClient / DesktopBridge.
 *
 * P0 guarantees:
 * - Captures an opaque, non-reversible `scopeRef` + `enrollmentGeneration` + `actorEpoch` at request initiation.
 * - Fails closed before storage hydration, while `switching === true`, or when `scopeRef` rotates.
 * - Invalidates in-flight Fetch and XHR captures on any scope change or pause.
 *
 * P1 guarantees:
 * - Shares `TELEMETRY_POLICY_STORAGE_KEY` (`patmail_telemetry_policy_v1`) directly with `TelemetryPolicyManager`.
 * - Pauses collection until policy state is known (explicit policy key or SW `policyReady`).
 * - Clears buffered records and invalidates in-flight Fetch and XHR captures on hot-disable / removal.
 */
import {
  TELEMETRY_CONFIG_STORAGE_KEY,
  TELEMETRY_POLICY_STORAGE_KEY,
  TELEMETRY_SCOPE_EPOCH_STORAGE_KEY,
  type TelemetryScopeEpochSnapshot,
} from '../contracts/storage-keys'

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
  scopeRef: string
  enrollmentGeneration: number
  actorEpoch: number
}

const INSTALLED_KEY = '__patmailContentNetObsV1'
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

function parseScopeEpoch(raw: unknown): TelemetryScopeEpochSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (typeof r.scopeRef !== 'string' || !r.scopeRef.trim()) return null
  if (typeof r.enrollmentGeneration !== 'number' || !Number.isInteger(r.enrollmentGeneration) || r.enrollmentGeneration < 1) {
    return null
  }
  if (typeof r.switching !== 'boolean') return null
  if (typeof r.actorEpoch !== 'number' || !Number.isInteger(r.actorEpoch) || r.actorEpoch < 1) return null
  if (r.policyReady !== undefined && typeof r.policyReady !== 'boolean') return null
  if (r.policyNetworkEnabled !== undefined && typeof r.policyNetworkEnabled !== 'boolean') return null
  return {
    scopeRef: r.scopeRef.trim(),
    enrollmentGeneration: r.enrollmentGeneration,
    switching: r.switching,
    actorEpoch: r.actorEpoch,
    ...(r.policyReady !== undefined ? { policyReady: r.policyReady } : {}),
    ...(r.policyNetworkEnabled !== undefined ? { policyNetworkEnabled: r.policyNetworkEnabled } : {}),
  }
}

export function installContentNetworkRelay(channel = 'patmail-telemetry'): void {
  const g = globalThis as Record<string, unknown>
  if (g[INSTALLED_KEY]) return
  g[INSTALLED_KEY] = true

  const buffer: ContentNetRecord[] = []
  let flushTimer: ReturnType<typeof setTimeout> | null = null
  let storageHydrated = false
  let localEnabled = false
  let remoteEnabled = false
  let hasExplicitPolicy = false
  let currentScopeEpoch: TelemetryScopeEpochSnapshot | null = null
  let captureEpoch = 1
  let configTouchedByChange = false
  let policyTouchedByChange = false
  let scopeTouchedByChange = false
  let scopeHandshakeInflight = false

  const clearBuffer = (): void => {
    buffer.length = 0
    if (flushTimer !== null) {
      clearTimeout(flushTimer)
      flushTimer = null
    }
  }

  const invalidateInFlightAndClear = (): void => {
    captureEpoch += 1
    clearBuffer()
  }

  const isRelayEnabled = (): boolean =>
    storageHydrated &&
    localEnabled &&
    remoteEnabled &&
    currentScopeEpoch !== null &&
    !currentScopeEpoch.switching

  const isFrozenCaptureStillValid = (
    frozenScope: TelemetryScopeEpochSnapshot,
    frozenCaptureEpoch: number,
  ): boolean =>
    frozenCaptureEpoch === captureEpoch &&
    isRelayEnabled() &&
    currentScopeEpoch !== null &&
    currentScopeEpoch.scopeRef === frozenScope.scopeRef &&
    currentScopeEpoch.enrollmentGeneration === frozenScope.enrollmentGeneration

  const applyConfigVal = (cfg: unknown, isInitial: boolean): void => {
    if (cfg === undefined) {
      if (isInitial) {
        localEnabled = true
      } else {
        localEnabled = false
        invalidateInFlightAndClear()
      }
      return
    }
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
      localEnabled = false
      invalidateInFlightAndClear()
      return
    }
    const c = cfg as { enabled?: unknown; collectionEnabled?: unknown }
    const next = c.enabled !== false && c.collectionEnabled !== false
    if (!next) {
      invalidateInFlightAndClear()
    }
    localEnabled = next
  }

  const applyPolicyVal = (pol: unknown, isInitial: boolean): void => {
    if (pol === undefined) {
      hasExplicitPolicy = false
      if (isInitial) {
        remoteEnabled = Boolean(
          currentScopeEpoch?.policyReady === true && currentScopeEpoch.policyNetworkEnabled !== false,
        )
      } else {
        remoteEnabled = false
        invalidateInFlightAndClear()
      }
      return
    }
    hasExplicitPolicy = true
    if (!pol || typeof pol !== 'object' || Array.isArray(pol)) {
      remoteEnabled = false
      invalidateInFlightAndClear()
      return
    }
    const root = pol as {
      policy?: { collection?: { enabled?: unknown; networkRequests?: { enabled?: unknown } } }
      collection?: { enabled?: unknown; networkRequests?: { enabled?: unknown } }
    }
    const col = root.collection ?? root.policy?.collection
    if (!col || typeof col !== 'object' || Array.isArray(col)) {
      remoteEnabled = false
      invalidateInFlightAndClear()
      return
    }
    const next = col.enabled !== false && col.networkRequests?.enabled !== false
    if (!next) {
      invalidateInFlightAndClear()
    }
    remoteEnabled = next
  }

  const applyScopeEpochVal = (raw: unknown): void => {
    const parsed = parseScopeEpoch(raw)
    if (!parsed || parsed.switching) {
      currentScopeEpoch = parsed
      invalidateInFlightAndClear()
      return
    }
    if (
      currentScopeEpoch &&
      (currentScopeEpoch.scopeRef !== parsed.scopeRef ||
        currentScopeEpoch.enrollmentGeneration !== parsed.enrollmentGeneration)
    ) {
      invalidateInFlightAndClear()
    }
    currentScopeEpoch = parsed
    if (!hasExplicitPolicy && parsed.policyReady === true) {
      const nextRemote = parsed.policyNetworkEnabled !== false
      if (!nextRemote) invalidateInFlightAndClear()
      remoteEnabled = nextRemote
    }
  }

  const requestScopeEpochFromBackground = (): void => {
    if (scopeHandshakeInflight) return
    if (typeof chrome === 'undefined' || typeof chrome.runtime?.sendMessage !== 'function') return
    scopeHandshakeInflight = true
    try {
      chrome.runtime.sendMessage({ channel, action: 'get-scope-epoch' }, (resp: unknown) => {
        scopeHandshakeInflight = false
        void chrome.runtime?.lastError
        if (!resp || typeof resp !== 'object') return
        const r = resp as {
          ok?: unknown
          scopeEpoch?: unknown
          localEnabled?: unknown
          remoteEnabled?: unknown
        }
        if (r.ok !== true) return
        if (!scopeTouchedByChange && r.scopeEpoch !== undefined) {
          applyScopeEpochVal(r.scopeEpoch)
        }
        if (!configTouchedByChange && typeof r.localEnabled === 'boolean') {
          if (!r.localEnabled) invalidateInFlightAndClear()
          localEnabled = r.localEnabled
        }
        if (!policyTouchedByChange && !hasExplicitPolicy && typeof r.remoteEnabled === 'boolean') {
          if (!r.remoteEnabled) invalidateInFlightAndClear()
          remoteEnabled = r.remoteEnabled
        }
      })
    } catch {
      scopeHandshakeInflight = false
    }
  }

  try {
    // Register onChanged FIRST so live changes during initial storage.local.get() win over stale reads.
    if (typeof chrome !== 'undefined' && chrome.storage?.onChanged?.addListener) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local') return
        if (TELEMETRY_CONFIG_STORAGE_KEY in changes) {
          configTouchedByChange = true
          applyConfigVal(changes[TELEMETRY_CONFIG_STORAGE_KEY]?.newValue, false)
        }
        if (TELEMETRY_POLICY_STORAGE_KEY in changes) {
          policyTouchedByChange = true
          applyPolicyVal(changes[TELEMETRY_POLICY_STORAGE_KEY]?.newValue, false)
        }
        if (TELEMETRY_SCOPE_EPOCH_STORAGE_KEY in changes) {
          scopeTouchedByChange = true
          applyScopeEpochVal(changes[TELEMETRY_SCOPE_EPOCH_STORAGE_KEY]?.newValue)
        }
      })
    }
    if (typeof chrome !== 'undefined' && chrome.storage?.local?.get) {
      chrome.storage.local.get(
        [TELEMETRY_CONFIG_STORAGE_KEY, TELEMETRY_POLICY_STORAGE_KEY, TELEMETRY_SCOPE_EPOCH_STORAGE_KEY],
        items => {
          if (chrome.runtime?.lastError || !items || typeof items !== 'object') {
            return
          }
          const rec = items as Record<string, unknown>
          if (!scopeTouchedByChange) applyScopeEpochVal(rec[TELEMETRY_SCOPE_EPOCH_STORAGE_KEY])
          if (!configTouchedByChange) applyConfigVal(rec[TELEMETRY_CONFIG_STORAGE_KEY], true)
          if (!policyTouchedByChange) applyPolicyVal(rec[TELEMETRY_POLICY_STORAGE_KEY], true)
          storageHydrated = true
          if (!currentScopeEpoch || (!hasExplicitPolicy && currentScopeEpoch.policyReady !== true)) {
            requestScopeEpochFromBackground()
          }
        },
      )
    }
  } catch {
    // Fail closed if storage is unavailable
  }

  const flush = (): void => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer)
      flushTimer = null
    }
    if (!isRelayEnabled() || !currentScopeEpoch) {
      clearBuffer()
      return
    }
    if (buffer.length === 0) return
    const activeScope = currentScopeEpoch
    const batch = buffer
      .splice(0, 50)
      .filter(
        item =>
          item.scopeRef === activeScope.scopeRef &&
          item.enrollmentGeneration === activeScope.enrollmentGeneration,
      )
    if (batch.length === 0) {
      if (buffer.length > 0 && flushTimer === null) {
        flushTimer = setTimeout(flush, 150)
      }
      return
    }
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
      if (!isRelayEnabled() || !currentScopeEpoch) return
      if (
        rec.scopeRef !== currentScopeEpoch.scopeRef ||
        rec.enrollmentGeneration !== currentScopeEpoch.enrollmentGeneration
      ) {
        return
      }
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
      if (!isRelayEnabled() || !currentScopeEpoch || isSuppressedByPageWorld()) {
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
      const frozenScope: TelemetryScopeEpochSnapshot = { ...currentScopeEpoch }
      const frozenCaptureEpoch = captureEpoch
      const startedAtMs = Date.now()
      const bodyAction = readBodyAction(init?.body)
      return origFetch.call(globalThis, input, init).then(
        response => {
          if (isFrozenCaptureStillValid(frozenScope, frozenCaptureEpoch)) {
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
              scopeRef: frozenScope.scopeRef,
              enrollmentGeneration: frozenScope.enrollmentGeneration,
              actorEpoch: frozenScope.actorEpoch,
            })
          }
          return response
        },
        (err: unknown) => {
          if (isFrozenCaptureStillValid(frozenScope, frozenCaptureEpoch)) {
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
              scopeRef: frozenScope.scopeRef,
              enrollmentGeneration: frozenScope.enrollmentGeneration,
              actorEpoch: frozenScope.actorEpoch,
            })
          }
          throw err
        },
      )
    }
  }

  if (typeof globalThis.XMLHttpRequest === 'function' && globalThis.XMLHttpRequest.prototype) {
    const xhrProto = globalThis.XMLHttpRequest.prototype as XMLHttpRequest & {
      __pmContentNetMeta?: { method: string; url: string }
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
            const method = typeof args[0] === 'string' && args[0] ? args[0] : 'GET'
            const rawUrl = typeof args[1] === 'string' ? args[1] : args[1] instanceof URL ? args[1].href : ''
            this.__pmContentNetMeta = { method, url: sanitizeContentUrl(rawUrl) }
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
            if (isRelayEnabled() && currentScopeEpoch && !isSuppressedByPageWorld() && meta && meta.url) {
              const frozenScope: TelemetryScopeEpochSnapshot = { ...currentScopeEpoch }
              const frozenCaptureEpoch = captureEpoch
              const startedAtMs = Date.now()
              const bodyAction = readBodyAction(body)
              const reqMethod = meta.method.toUpperCase()
              const reqUrl = meta.url
              let xhrErrKind: 'aborted' | 'timeout' | null = null
              this.addEventListener('abort', () => { xhrErrKind = 'aborted' }, { once: true })
              this.addEventListener('timeout', () => { xhrErrKind = 'timeout' }, { once: true })
              this.addEventListener(
                'loadend',
                () => {
                  try {
                    if (!isFrozenCaptureStillValid(frozenScope, frozenCaptureEpoch)) return
                    const status = this.status || 0
                    enqueue({
                      method: reqMethod,
                      url: reqUrl,
                      ...(bodyAction ? { bodyAction } : {}),
                      status: status > 0 ? status : null,
                      durationMs: Math.max(0, Date.now() - startedAtMs),
                      startedAtMs,
                      errorKind: status === 0 ? (xhrErrKind ?? 'network') : null,
                      transport: 'content-xhr',
                      scopeRef: frozenScope.scopeRef,
                      enrollmentGeneration: frozenScope.enrollmentGeneration,
                      actorEpoch: frozenScope.actorEpoch,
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

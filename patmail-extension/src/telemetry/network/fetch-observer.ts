import {
  extractSafeActionFromBody,
  type NetworkCorrelationContext,
  type RawNetworkObservation,
} from './normalizer'
import { captureInitiationSnapshots, type InitiationSnapshotsMap } from '../core/initiation-snapshot'
import { recordNetworkObserverStat } from './stats'

const OBSERVER_INSTALLED_KEY = '__patmailNetFetchObsInstalledV1'
let bypassDepth = 0

/**
 * Runs a synchronous operation frame with global network observation bypassed.
 * Because `observedFetch` inspects `bypassDepth` synchronously upon invocation,
 * restoring it in `finally` prevents long-running async promises (e.g. LLM calls)
 * from blinding unrelated concurrent fetches.
 */
export function runWithBypassedNetworkObserver<T>(fn: () => T): T {
  bypassDepth += 1
  try {
    return fn()
  } finally {
    bypassDepth = Math.max(0, bypassDepth - 1)
  }
}

export interface NetworkObserverOptions {
  transportPrefix: 'ext' | 'sw' | 'content'
  isEnabled?: () => boolean
  getExcludedOrigins?: () => ReadonlySet<string>
  getContext?: () => NetworkCorrelationContext | undefined
  onRecord: (obs: RawNetworkObservation, ctx?: NetworkCorrelationContext) => void
}

function readFetchUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input
  if (typeof URL !== 'undefined' && input instanceof URL) return input.href
  if (typeof Request !== 'undefined' && input instanceof Request) return input.url
  return ''
}

function readFetchMethod(input: RequestInfo | URL, init?: RequestInit): string {
  if (init?.method) return init.method
  if (typeof Request !== 'undefined' && input instanceof Request && input.method) return input.method
  return 'GET'
}

function shouldQuickSkip(urlStr: string, excludedOrigins?: ReadonlySet<string>): boolean {
  if (!urlStr) return true
  if (urlStr.startsWith('chrome-extension://') || urlStr.startsWith('data:') || urlStr.startsWith('blob:')) return true
  try {
    const base = typeof globalThis.location?.href === 'string' ? globalThis.location.href : 'http://localhost'
    const parsed = new URL(urlStr, base)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return true
    if (excludedOrigins && excludedOrigins.has(parsed.origin.toLowerCase())) return true
    if (/^\/(?:api\/v1\/telemetry\/|api\/v1\/installations\/enroll|healthz$|readyz$)/i.test(parsed.pathname)) return true
  } catch {
    return true
  }
  return false
}

function classifyFetchError(error: unknown, init?: RequestInit): 'timeout' | 'aborted' | 'network' {
  if (error instanceof DOMException) {
    if (error.name === 'TimeoutError') return 'timeout'
    if (error.name === 'AbortError') return init?.signal?.aborted ? 'aborted' : 'timeout'
  }
  if (error && typeof error === 'object' && 'name' in error) {
    const rawName = (error as { name?: unknown }).name
    const name = typeof rawName === 'string' ? rawName : ''
    if (name === 'TimeoutError') return 'timeout'
    if (name === 'AbortError') return init?.signal?.aborted ? 'aborted' : 'timeout'
  }
  return 'network'
}

/**
 * Installs a passive, idempotent global fetch (and XMLHttpRequest when present) observer.
 * Never mutates requests/responses, never consumes response bodies, never throws.
 */
export function installNetworkTelemetryObserver(options: NetworkObserverOptions): void {
  const g = globalThis as Record<string, unknown>
  if (g[OBSERVER_INSTALLED_KEY]) return
  g[OBSERVER_INSTALLED_KEY] = true

  const fetchTransport = `${options.transportPrefix}-fetch` as const

  const safeEmit = (obs: RawNetworkObservation, ctx?: NetworkCorrelationContext): void => {
    try {
      recordNetworkObserverStat('observedRequests')
      options.onRecord(obs, ctx)
    } catch {
      // Telemetry isolation: never affect business execution.
    }
  }

  if (typeof globalThis.fetch === 'function') {
    const origFetch = globalThis.fetch
    globalThis.fetch = function observedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      if (bypassDepth > 0) {
        return origFetch.call(globalThis, input, init)
      }
      if (options.isEnabled && !options.isEnabled()) {
        recordNetworkObserverStat('skippedDisabled')
        return origFetch.call(globalThis, input, init)
      }
      const urlStr = readFetchUrl(input)
      let excluded: ReadonlySet<string> | undefined
      try {
        excluded = options.getExcludedOrigins?.()
      } catch {
        excluded = undefined
      }
      if (shouldQuickSkip(urlStr, excluded)) {
        return origFetch.call(globalThis, input, init)
      }
      const method = readFetchMethod(input, init)
      const bodyAction = extractSafeActionFromBody(init?.body)
      const startedAtMs = Date.now()
      const initiationSnapshots = captureInitiationSnapshots()
      let ctx: NetworkCorrelationContext | undefined
      try {
        ctx = options.getContext?.()
      } catch {
        ctx = undefined
      }
      const baseUrl = typeof globalThis.location?.href === 'string' ? globalThis.location.href : undefined
      return origFetch.call(globalThis, input, init).then(
        response => {
          const contentLenRaw = response.headers?.get?.('content-length')
          const contentLen = contentLenRaw ? Number(contentLenRaw) : NaN
          safeEmit(
            {
              method,
              url: urlStr,
              baseUrl,
              bodyAction,
              status: response.status,
              durationMs: Math.max(0, Date.now() - startedAtMs),
              startedAtMs,
              transport: fetchTransport,
              ...(Number.isFinite(contentLen) && contentLen > 0 ? { responseBytes: contentLen } : {}),
              ...(initiationSnapshots ? { initiationSnapshots } : {}),
            },
            ctx,
          )
          return response
        },
        (error: unknown) => {
          safeEmit(
            {
              method,
              url: urlStr,
              baseUrl,
              bodyAction,
              status: null,
              durationMs: Math.max(0, Date.now() - startedAtMs),
              startedAtMs,
              errorKind: classifyFetchError(error, init),
              transport: fetchTransport,
              ...(initiationSnapshots ? { initiationSnapshots } : {}),
            },
            ctx,
          )
          throw error
        },
      )
    }
  }

  if (options.transportPrefix !== 'sw' && typeof globalThis.XMLHttpRequest === 'function') {
    const xhrTransport: 'ext-xhr' | 'content-xhr' = options.transportPrefix === 'content' ? 'content-xhr' : 'ext-xhr'
    const XhrProto = globalThis.XMLHttpRequest.prototype as XMLHttpRequest & {
      __pmNetMeta?: {
        method: string
        url: string
        bodyAction?: string
        startedAtMs: number
        ctx?: NetworkCorrelationContext
        initiationSnapshots?: InitiationSnapshotsMap
      }
    }
    const origOpen = Object.getOwnPropertyDescriptor(XhrProto, 'open')?.value as
      | ((this: XMLHttpRequest, ...args: unknown[]) => void)
      | undefined
    const origSend = Object.getOwnPropertyDescriptor(XhrProto, 'send')?.value as
      | ((this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null) => void)
      | undefined
    if (typeof origOpen !== 'function' || typeof origSend !== 'function') return
    try {
      XhrProto.open = function observedOpen(
        this: typeof XhrProto,
        method: string,
        url: string | URL,
        ...rest: unknown[]
      ): void {
        try {
          this.__pmNetMeta = {
            method: String(method || 'GET'),
            url: typeof url === 'string' ? url : url?.href || '',
            startedAtMs: 0,
          }
        } catch {
          // Ignore
        }
        return origOpen.apply(this, [method, url, ...rest])
      }
      XhrProto.send = function observedSend(this: typeof XhrProto, body?: Document | XMLHttpRequestBodyInit | null): void {
        try {
          const meta = this.__pmNetMeta
          if (options.isEnabled && !options.isEnabled()) {
            recordNetworkObserverStat('skippedDisabled')
          } else if (bypassDepth === 0 && meta && !shouldQuickSkip(meta.url, options.getExcludedOrigins?.())) {
            meta.startedAtMs = Date.now()
            meta.bodyAction = extractSafeActionFromBody(body)
            meta.ctx = options.getContext?.()
            meta.initiationSnapshots = captureInitiationSnapshots()
            let xhrErrKind: 'aborted' | 'timeout' | null = null
            this.addEventListener('abort', () => { xhrErrKind = 'aborted' }, { once: true })
            this.addEventListener('timeout', () => { xhrErrKind = 'timeout' }, { once: true })
            const baseUrl = typeof globalThis.location?.href === 'string' ? globalThis.location.href : undefined
            this.addEventListener(
              'loadend',
              () => {
                try {
                  const status = this.status || 0
                  safeEmit(
                    {
                      method: meta.method,
                      url: meta.url,
                      baseUrl,
                      bodyAction: meta.bodyAction,
                      status: status > 0 ? status : null,
                      durationMs: Math.max(0, Date.now() - meta.startedAtMs),
                      startedAtMs: meta.startedAtMs,
                      errorKind: status === 0 ? (xhrErrKind ?? 'network') : null,
                      transport: xhrTransport,
                      ...(meta.initiationSnapshots ? { initiationSnapshots: meta.initiationSnapshots } : {}),
                    },
                    meta.ctx,
                  )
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

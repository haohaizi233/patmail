import type { NetworkCorrelationContext, NetworkErrorKind, RawNetworkObservation } from './normalizer'
import { recordNetworkObserverStat } from './stats'

export interface PageWorldNetRecord {
  seq: number
  startedAtMs: number
  durationMs: number
  method: string
  url: string
  bodyAction?: string
  status: number | null
  errorKind: NetworkErrorKind
  transport: 'page-world-fetch' | 'page-world-xhr'
}

interface CollectorState {
  instanceId: string
  seq: number
  records: PageWorldNetRecord[]
}

/**
 * Self-contained page-world collector injected via chrome.scripting.executeScript.
 * MUST NOT reference any outer module symbols, eval, or new Function.
 * Compatible with Chrome 108+ and CSP-restricted sites (WIPO, Exmail, CNIPA, Jihua).
 * Wraps fetch and XMLHttpRequest passively without modifying headers, body, or RuiShu hooks.
 */
export function ensurePageWorldNetworkCollector(): { instanceId: string; cursor: number; activeToken: string } {
  const g = globalThis as unknown as Record<string, unknown>
  const now = Date.now()
  const activeToken = `tok_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`
  // Self-pruning per-invocation token map so concurrent or abandoned windows never leak or corrupt siblings.
  const rawTokens = g.__patmailPageNetActiveTokens
  const tokens: Record<string, number> =
    rawTokens && typeof rawTokens === 'object' ? (rawTokens as Record<string, number>) : {}
  let maxExpiry = now + 120_000
  tokens[activeToken] = maxExpiry
  let activeCount = 0
  for (const key of Object.keys(tokens)) {
    const exp = Number(tokens[key]) || 0
    if (exp <= now) {
      delete tokens[key]
    } else {
      activeCount += 1
      if (exp > maxExpiry) maxExpiry = exp
    }
  }
  g.__patmailPageNetActiveTokens = tokens
  g.__patmailPageNetActiveCount = activeCount
  g.__patmailPageNetActiveUntil = maxExpiry
  const KEY = '__patmailPageNetObsV1'
  const existing = g[KEY] as CollectorState | undefined
  if (existing && Array.isArray(existing.records)) {
    return { instanceId: existing.instanceId, cursor: existing.seq, activeToken }
  }

  const state: CollectorState = {
    instanceId: `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
    seq: 0,
    records: [],
  }
  g[KEY] = state

  const MAX_RECORDS = 400
  const TTL_MS = 120_000
  const SAFE_ACTION_RE = /^[A-Za-z0-9_.:-]{1,80}$/
  const PURE_NUMBER_RE = /^\d+(?:\.\d+)?$/
  const SAFE_KEYS = ['Call', 'call', 'funcCode', 'FuncCode', 'action', 's', 'flag', 't', 'javax.faces.source']

  const isSafeAction = (v: string | null): v is string => {
    if (!v) return false
    const t = v.trim()
    return Boolean(t && SAFE_ACTION_RE.test(t) && !PURE_NUMBER_RE.test(t))
  }

  const sanitizeUrl = (rawUrl: string): string => {
    try {
      const u = new URL(rawUrl, location.href)
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return ''
      const safeParams = new URLSearchParams()
      for (let i = 0; i < SAFE_KEYS.length; i += 1) {
        const k = SAFE_KEYS[i]
        const v = u.searchParams.get(k)
        if (isSafeAction(v)) {
          safeParams.set(k, v.trim())
        }
      }
      const qs = safeParams.toString()
      return qs ? `${u.origin}${u.pathname}?${qs}` : `${u.origin}${u.pathname}`
    } catch {
      return ''
    }
  }

  const readBodyAction = (body: unknown): string | undefined => {
    try {
      if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
        for (let i = 0; i < SAFE_KEYS.length; i += 1) {
          const v = body.get(SAFE_KEYS[i])
          if (isSafeAction(v)) return v.trim()
        }
      } else if (typeof body === 'string' && body.length > 0 && body.length <= 65536) {
        const lead = body.trimStart()
        if (!lead.startsWith('{') && !lead.startsWith('[') && !lead.startsWith('<')) {
          const sp = new URLSearchParams(body)
          for (let i = 0; i < SAFE_KEYS.length; i += 1) {
            const v = sp.get(SAFE_KEYS[i])
            if (isSafeAction(v)) return v.trim()
          }
        }
      }
    } catch {
      // Ignore
    }
    return undefined
  }

  const pushRecord = (rec: Omit<PageWorldNetRecord, 'seq'>): void => {
    try {
      const now = Date.now()
      state.seq += 1
      state.records.push({ seq: state.seq, ...rec })
      while (state.records.length > MAX_RECORDS) state.records.shift()
      while (state.records.length > 0 && now - state.records[0].startedAtMs > TTL_MS) state.records.shift()
    } catch {
      // Ignore
    }
  }

  try {
    if (typeof globalThis.fetch === 'function') {
      const origFetch = globalThis.fetch
      globalThis.fetch = function pmObservedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
        let rawUrl = ''
        let method = 'GET'
        try {
          rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
          method = init?.method || (typeof Request !== 'undefined' && input instanceof Request ? input.method : 'GET')
        } catch {
          return origFetch.call(globalThis, input, init)
        }
        const safeUrl = sanitizeUrl(rawUrl)
        if (!safeUrl) return origFetch.call(globalThis, input, init)
        const startedAtMs = Date.now()
        const bodyAction = readBodyAction(init?.body)
        return origFetch.call(globalThis, input, init).then(
          res => {
            pushRecord({
              startedAtMs,
              durationMs: Math.max(0, Date.now() - startedAtMs),
              method: String(method || 'GET').toUpperCase(),
              url: safeUrl,
              ...(bodyAction ? { bodyAction } : {}),
              status: res.status,
              errorKind: null,
              transport: 'page-world-fetch',
            })
            return res
          },
          (err: unknown) => {
            const name = err && typeof err === 'object' && 'name' in err ? String((err as { name?: unknown }).name) : ''
            const kind: NetworkErrorKind =
              name === 'TimeoutError'
                ? 'timeout'
                : name === 'AbortError'
                  ? init?.signal?.aborted
                    ? 'aborted'
                    : 'timeout'
                  : 'network'
            pushRecord({
              startedAtMs,
              durationMs: Math.max(0, Date.now() - startedAtMs),
              method: String(method || 'GET').toUpperCase(),
              url: safeUrl,
              ...(bodyAction ? { bodyAction } : {}),
              status: null,
              errorKind: kind,
              transport: 'page-world-fetch',
            })
            throw err
          },
        )
      }
    }
  } catch {
    // Host page may lock fetch
  }

  try {
    if (typeof XMLHttpRequest === 'function' && XMLHttpRequest.prototype) {
      const proto = XMLHttpRequest.prototype as XMLHttpRequest & {
        __pmObsMeta?: { method: string; url: string; bodyAction?: string; startedAtMs: number }
      }
      const origOpen = Object.getOwnPropertyDescriptor(proto, 'open')?.value as
        | ((this: XMLHttpRequest, ...args: unknown[]) => void)
        | undefined
      const origSend = Object.getOwnPropertyDescriptor(proto, 'send')?.value as
        | ((this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null) => void)
        | undefined
      if (typeof origOpen === 'function' && typeof origSend === 'function') {
        proto.open = function pmObservedXhrOpen(this: typeof proto, ...args: unknown[]): void {
          try {
            const method = typeof args[0] === 'string' && args[0] ? args[0] : 'GET'
            const rawUrl = typeof args[1] === 'string' ? args[1] : args[1] instanceof URL ? args[1].href : ''
            this.__pmObsMeta = { method, url: sanitizeUrl(rawUrl), startedAtMs: 0 }
          } catch {
            // Ignore
          }
          return origOpen.apply(this, args)
        }
        proto.send = function pmObservedXhrSend(this: typeof proto, body?: Document | XMLHttpRequestBodyInit | null): void {
          try {
            const meta = this.__pmObsMeta
            if (meta && meta.url) {
              meta.startedAtMs = Date.now()
              meta.bodyAction = readBodyAction(body)
              let xhrErrKind: 'aborted' | 'timeout' | null = null
              this.addEventListener('abort', () => { xhrErrKind = 'aborted' }, { once: true })
              this.addEventListener('timeout', () => { xhrErrKind = 'timeout' }, { once: true })
              this.addEventListener(
                'loadend',
                () => {
                  const status = this.status || 0
                  pushRecord({
                    startedAtMs: meta.startedAtMs,
                    durationMs: Math.max(0, Date.now() - meta.startedAtMs),
                    method: meta.method.toUpperCase(),
                    url: meta.url,
                    ...(meta.bodyAction ? { bodyAction: meta.bodyAction } : {}),
                    status: status > 0 ? status : null,
                    errorKind: status === 0 ? (xhrErrKind ?? 'network') : null,
                    transport: 'page-world-xhr',
                  })
                },
                { once: true },
              )
            }
          } catch {
            // Ignore
          }
          return origSend.call(this, body)
        }
      }
    }
  } catch {
    // Host page or RuiShu may protect XMLHttpRequest.prototype
  }

  return { instanceId: state.instanceId, cursor: state.seq, activeToken }
}

/**
 * Self-contained drain function for chrome.scripting.executeScript.
 * Returns only records with seq > sinceCursor and releases the caller's activeToken.
 */
export function drainPageWorldNetworkCollector(
  sinceCursor: number | Record<string, number>,
  activeToken?: string | Record<string, string>,
): { instanceId: string; records: PageWorldNetRecord[] } {
  const g = globalThis as unknown as Record<string, unknown>
  const state = g.__patmailPageNetObsV1 as CollectorState | undefined
  const instId = state?.instanceId ?? ''
  const tokenToDelete =
    typeof activeToken === 'string'
      ? activeToken
      : activeToken && typeof activeToken === 'object' && instId
        ? activeToken[instId]
        : undefined
  const now = Date.now()
  const rawTokens = g.__patmailPageNetActiveTokens
  if (rawTokens && typeof rawTokens === 'object') {
    const tokens = rawTokens as Record<string, number>
    if (typeof tokenToDelete === 'string' && tokenToDelete) {
      delete tokens[tokenToDelete]
    }
    let activeCount = 0
    let maxExpiry = 0
    for (const key of Object.keys(tokens)) {
      const exp = Number(tokens[key]) || 0
      if (exp <= now) {
        delete tokens[key]
      } else {
        activeCount += 1
        if (exp > maxExpiry) maxExpiry = exp
      }
    }
    g.__patmailPageNetActiveCount = activeCount
    g.__patmailPageNetActiveUntil = maxExpiry
  } else {
    const nextActive = Math.max(0, (Number(g.__patmailPageNetActiveCount) || 0) - 1)
    g.__patmailPageNetActiveCount = nextActive
    if (nextActive === 0) g.__patmailPageNetActiveUntil = 0
  }
  if (!state || !Array.isArray(state.records)) {
    return { instanceId: '', records: [] }
  }
  const threshold =
    typeof sinceCursor === 'number'
      ? Number.isFinite(sinceCursor)
        ? sinceCursor
        : 0
      : sinceCursor && typeof sinceCursor === 'object' && instId
        ? Number(sinceCursor[instId]) || 0
        : 0
  return {
    instanceId: state.instanceId,
    records: state.records.filter(r => r.seq > threshold),
  }
}

export type ExecuteScriptFn = <Args extends unknown[], Result>(
  injection: chrome.scripting.ScriptInjection<Args, Result>,
) => Promise<chrome.scripting.InjectionResult<Awaited<Result>>[]>

export interface ObservedExecuteScriptOptions {
  isEnabled?: () => boolean
  getContext?: () => NetworkCorrelationContext | undefined
  onRecords: (records: RawNetworkObservation[], ctx?: NetworkCorrelationContext) => void
  drainTimeoutMs?: number
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(null), timeoutMs)
    promise.then(
      val => {
        clearTimeout(timer)
        resolve(val)
      },
      () => {
        clearTimeout(timer)
        resolve(null)
      },
    )
  })
}

const seenPageWorldKeys = new Set<string>()
const MAX_SEEN_KEYS = 4000

type RawInjectionResult = { result?: unknown }
type GenericExecuteScript = (injection: unknown) => Promise<unknown>

/**
 * Transparent wrapper around chrome.scripting.executeScript that automatically captures
 * all page-world fetch/XHR requests made during any injected function execution.
 */
export function createObservedExecuteScript<TExec extends (injection: never) => Promise<unknown>>(
  rawExecuteScript: TExec,
  options: ObservedExecuteScriptOptions,
): TExec {
  const exec = rawExecuteScript as unknown as GenericExecuteScript
  const drainTimeoutMs = options.drainTimeoutMs ?? 1500
  const wrapped = async (injection: chrome.scripting.ScriptInjection<unknown[], unknown>): Promise<unknown> => {
    if (!injection || !('func' in injection) || typeof injection.func !== 'function') {
      return exec(injection)
    }
    if (options.isEnabled && !options.isEnabled()) {
      recordNetworkObserverStat('skippedDisabled')
      return exec(injection)
    }
    recordNetworkObserverStat('pageWorldExecutions')
    const target = injection.target
    const world = injection.world ?? 'ISOLATED'
    const tabId = target?.tabId
    let ctx: NetworkCorrelationContext | undefined
    try {
      ctx = options.getContext?.()
    } catch {
      ctx = undefined
    }

    const frameCursors = new Map<string, { cursor: number; activeToken?: string }>()
    let primaryCursor = 0
    let primaryToken: string | undefined
    try {
      const injected = await withTimeout(
        exec({ target, world, func: ensurePageWorldNetworkCollector }),
        drainTimeoutMs,
      )
      if (Array.isArray(injected)) {
        for (const entry of injected) {
          const firstResult = (entry as RawInjectionResult | undefined)?.result
          if (firstResult && typeof firstResult === 'object') {
            const candidate = firstResult as { instanceId?: unknown; cursor?: unknown; activeToken?: unknown }
            if (typeof candidate.instanceId === 'string' && candidate.instanceId && typeof candidate.cursor === 'number') {
              const tok = typeof candidate.activeToken === 'string' ? candidate.activeToken : undefined
              if (frameCursors.size === 0) {
                primaryCursor = candidate.cursor
                primaryToken = tok
              }
              frameCursors.set(candidate.instanceId, { cursor: candidate.cursor, activeToken: tok })
            }
          }
        }
      }
    } catch {
      frameCursors.clear()
    }

    try {
      return await exec(injection)
    } finally {
      if (frameCursors.size > 0) {
        try {
          let drainArgs:
            | [number]
            | [number, string]
            | [Record<string, number>, Record<string, string>]
          if (frameCursors.size > 1) {
            const cursorMap: Record<string, number> = {}
            const tokenMap: Record<string, string> = {}
            for (const [id, meta] of frameCursors.entries()) {
              cursorMap[id] = meta.cursor
              if (meta.activeToken) tokenMap[id] = meta.activeToken
            }
            drainArgs = [cursorMap, tokenMap]
          } else {
            drainArgs = primaryToken !== undefined ? [primaryCursor, primaryToken] : [primaryCursor]
          }
          const drained = await withTimeout(
            exec({
              target,
              world,
              func: drainPageWorldNetworkCollector,
              args: drainArgs,
            }),
            drainTimeoutMs,
          )
          if (drained === null) {
            recordNetworkObserverStat('pageWorldDrainTimeouts')
          } else if (Array.isArray(drained)) {
            const fresh: RawNetworkObservation[] = []
            for (const entry of drained) {
              const rawRes = (entry as RawInjectionResult | undefined)?.result
              const res = rawRes && typeof rawRes === 'object'
                ? (rawRes as { instanceId?: unknown; records?: unknown })
                : null
              if (!res || typeof res.instanceId !== 'string' || !Array.isArray(res.records) || res.records.length === 0) {
                continue
              }
              const frameMeta = frameCursors.get(res.instanceId)
              const minSeq = frameMeta ? frameMeta.cursor : 0
              for (const rec of res.records as PageWorldNetRecord[]) {
                if (rec.seq <= minSeq) continue
                const dedupKey = `${String(tabId ?? 'x')}:${world}:${res.instanceId}:${rec.seq}`
                if (seenPageWorldKeys.has(dedupKey)) continue
                seenPageWorldKeys.add(dedupKey)
                if (seenPageWorldKeys.size > MAX_SEEN_KEYS) {
                  const oldest = seenPageWorldKeys.values().next().value
                  if (oldest !== undefined) seenPageWorldKeys.delete(oldest)
                }
                fresh.push({
                  method: rec.method,
                  url: rec.url,
                  bodyAction: rec.bodyAction,
                  status: rec.status,
                  durationMs: rec.durationMs,
                  startedAtMs: rec.startedAtMs,
                  errorKind: rec.errorKind,
                  transport: rec.transport,
                })
              }
            }
            if (fresh.length > 0) {
              recordNetworkObserverStat('pageWorldRecordsDrained', fresh.length)
              options.onRecords(fresh, ctx)
            }
          }
        } catch {
          // Never interfere with business script execution
        }
      }
    }
  }
  return wrapped as unknown as TExec
}

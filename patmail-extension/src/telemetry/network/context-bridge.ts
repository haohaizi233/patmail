import { getUnambiguousActiveRunContext } from '../core/run-context'
import type { NetworkCorrelationContext } from './normalizer'

export const INTERNAL_TELEMETRY_CONTEXT_KEY = '_telemetryContext'
const SKIP_CHANNELS = new Set(['patmail-telemetry', 'patmail-activity'])

export interface WireTelemetryContext {
  workflowId?: string
  runId?: string
  traceId?: string
  attemptId?: string
  parentSpanId?: string
  contextSource?: 'explicit' | 'active' | 'unscoped'
  unscoped?: boolean
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function parseWireContext(raw: unknown): NetworkCorrelationContext | undefined {
  if (!isPlainObject(raw)) return undefined
  if (raw.unscoped === true || raw.contextSource === 'unscoped') {
    return { contextSource: 'unscoped' }
  }
  const workflowId = typeof raw.workflowId === 'string' && raw.workflowId.trim() ? raw.workflowId.trim().slice(0, 80) : undefined
  const runId = typeof raw.runId === 'string' && raw.runId.trim() ? raw.runId.trim().slice(0, 96) : undefined
  const traceId = typeof raw.traceId === 'string' && raw.traceId.trim() ? raw.traceId.trim().slice(0, 96) : undefined
  const attemptId = typeof raw.attemptId === 'string' && raw.attemptId.trim() ? raw.attemptId.trim().slice(0, 96) : undefined
  const parentSpanId = typeof raw.parentSpanId === 'string' && raw.parentSpanId.trim() ? raw.parentSpanId.trim().slice(0, 96) : undefined
  if (!workflowId && !runId && !traceId) return undefined
  const source: 'explicit' | 'active' = raw.contextSource === 'active' ? 'active' : 'explicit'
  return {
    ...(workflowId ? { workflowId } : {}),
    ...(runId ? { runId } : {}),
    ...(traceId ? { traceId } : {}),
    ...(attemptId ? { attemptId } : {}),
    ...(parentSpanId ? { parentSpanId } : {}),
    contextSource: source,
  }
}

function extractWorkspaceForwardContext(message: Record<string, unknown>): NetworkCorrelationContext | undefined {
  const inner =
    message.channel === 'patmail-call' && isPlainObject(message.message)
      ? message.message
      : message
  if (inner.type !== 'WORKSPACE' || !isPlainObject(inner.payload) || inner.payload.action !== 'forward') {
    return undefined
  }
  const rawCtx = inner.payload.telemetryContext
  if (!isPlainObject(rawCtx)) return undefined
  const workflowId =
    typeof inner.payload.workflowId === 'string' && inner.payload.workflowId.trim()
      ? inner.payload.workflowId.trim().slice(0, 80)
      : undefined
  const runId = typeof rawCtx.runId === 'string' && rawCtx.runId.trim() ? rawCtx.runId.trim().slice(0, 96) : undefined
  const traceId = typeof rawCtx.traceId === 'string' && rawCtx.traceId.trim() ? rawCtx.traceId.trim().slice(0, 96) : undefined
  const attemptId =
    typeof rawCtx.attemptId === 'string' && rawCtx.attemptId.trim() ? rawCtx.attemptId.trim().slice(0, 96) : undefined
  const parentSpanId =
    typeof rawCtx.parentSpanId === 'string' && rawCtx.parentSpanId.trim()
      ? rawCtx.parentSpanId.trim().slice(0, 96)
      : typeof rawCtx.spanId === 'string' && rawCtx.spanId.trim()
        ? rawCtx.spanId.trim().slice(0, 96)
        : undefined
  if (!workflowId && !runId && !traceId) return undefined
  return {
    ...(workflowId ? { workflowId } : {}),
    ...(runId ? { runId } : {}),
    ...(traceId ? { traceId } : {}),
    ...(attemptId ? { attemptId } : {}),
    ...(parentSpanId ? { parentSpanId } : {}),
    contextSource: 'explicit',
  }
}

/**
 * Strips `_telemetryContext` cleanly before passing messages to strict schema validators or channel handlers.
 * Priority: explicit `_telemetryContext` (including `unscoped`) > `WORKSPACE.forward` explicit context > auto `active`.
 */
export function extractAndStripTelemetryContext(message: unknown): {
  cleanedMessage: unknown
  context?: NetworkCorrelationContext
  channel?: string
} {
  if (!isPlainObject(message)) return { cleanedMessage: message }
  const channel = typeof message.channel === 'string' ? message.channel : undefined
  if (!(INTERNAL_TELEMETRY_CONTEXT_KEY in message)) {
    return { cleanedMessage: message, context: extractWorkspaceForwardContext(message), channel }
  }
  const wireCtx = parseWireContext(message[INTERNAL_TELEMETRY_CONTEXT_KEY])
  const cleaned: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(message)) {
    if (k === INTERNAL_TELEMETRY_CONTEXT_KEY) continue
    cleaned[k] = v
  }
  const forwardCtx = extractWorkspaceForwardContext(cleaned)
  if (wireCtx?.contextSource === 'unscoped' || wireCtx?.contextSource === 'explicit') {
    return { cleanedMessage: cleaned, context: wireCtx, channel }
  }
  if (forwardCtx) {
    return { cleanedMessage: cleaned, context: forwardCtx, channel }
  }
  return { cleanedMessage: cleaned, context: wireCtx, channel }
}

const BRIDGE_INSTALLED_KEY = '__patmailMsgCtxBridgeInstalledV1'

/**
 * Extension-page wrapper around chrome.runtime.sendMessage.
 * Automatically attaches unambiguous active RunContext metadata without modifying business call sites.
 */
export function installExtensionMessageContextBridge(): void {
  const g = globalThis as Record<string, unknown>
  if (g[BRIDGE_INSTALLED_KEY]) return
  if (typeof chrome === 'undefined' || typeof chrome.runtime?.sendMessage !== 'function') return
  g[BRIDGE_INSTALLED_KEY] = true

  const origSendMessage = chrome.runtime.sendMessage.bind(chrome.runtime) as (...args: unknown[]) => unknown
  chrome.runtime.sendMessage = function observedSendMessage(...args: unknown[]): unknown {
    try {
      const msg = args[0]
      if (isPlainObject(msg) && !(INTERNAL_TELEMETRY_CONTEXT_KEY in msg)) {
        const ch = typeof msg.channel === 'string' ? msg.channel : ''
        if (!SKIP_CHANNELS.has(ch) && !extractWorkspaceForwardContext(msg)) {
          const active = getUnambiguousActiveRunContext()
          if (active) {
            const wireCtx: WireTelemetryContext = {
              workflowId: active.workflowId,
              runId: active.runId,
              traceId: active.traceId,
              attemptId: active.attemptId,
              contextSource: 'active',
            }
            const nextArgs = [...args]
            nextArgs[0] = { ...msg, [INTERNAL_TELEMETRY_CONTEXT_KEY]: wireCtx }
            return origSendMessage(...nextArgs)
          }
        }
      }
    } catch {
      // Never block business IPC
    }
    return origSendMessage(...args)
  } as typeof chrome.runtime.sendMessage
}

interface TimedContextEntry {
  ctx: NetworkCorrelationContext
  startedAtMs: number
  endedAtMs: number | null
}

/**
 * Service Worker correlation tracker mapping active channel messages and tab forward windows
 * to their originating workflow RunContext without mutating business message payloads.
 */
export class BackgroundNetworkContextTracker {
  private readonly channelActive = new Map<string, Array<{ ctx: NetworkCorrelationContext; id: number }>>()
  private readonly channelRecent = new Map<string, TimedContextEntry>()
  private readonly channelConflictAt = new Map<string, number>()
  private readonly tabWindows = new Map<number, TimedContextEntry[]>()
  private readonly globalActive: Array<{ ctx: NetworkCorrelationContext; id: number }> = []
  private globalConflictAt = 0
  private nextId = 1

  trackChannelMessage(channel: string | undefined, ctx: NetworkCorrelationContext | undefined): () => void {
    if (!ctx || ctx.contextSource === 'unscoped') return () => undefined
    const id = this.nextId++
    const now = Date.now()
    const key = channel || '__app__'
    const list = this.channelActive.get(key) ?? []
    list.push({ ctx, id })
    this.channelActive.set(key, list)
    if (list.length > 1) {
      const firstRun = list[0].ctx.runId
      if (list.some(item => item.ctx.runId !== firstRun)) {
        this.channelConflictAt.set(key, now)
      }
    }
    if (!this.channelRecent.has(key) && this.channelRecent.size >= 100) {
      const oldestKey = this.channelRecent.keys().next().value
      if (oldestKey !== undefined) this.channelRecent.delete(oldestKey)
    }
    this.channelRecent.set(key, { ctx, startedAtMs: now, endedAtMs: null })
    this.globalActive.push({ ctx, id })
    if (this.globalActive.length > 1) {
      const firstGlobalRun = this.globalActive[0].ctx.runId
      if (this.globalActive.some(item => item.ctx.runId !== firstGlobalRun)) {
        this.globalConflictAt = now
      }
    }

    let released = false
    return () => {
      if (released) return
      released = true
      const cur = this.channelActive.get(key)
      if (cur) {
        const idx = cur.findIndex(item => item.id === id)
        if (idx >= 0) cur.splice(idx, 1)
        if (cur.length === 0) this.channelActive.delete(key)
      }
      const gIdx = this.globalActive.findIndex(item => item.id === id)
      if (gIdx >= 0) this.globalActive.splice(gIdx, 1)
      this.channelRecent.set(key, { ctx, startedAtMs: now, endedAtMs: Date.now() })
    }
  }

  resolveChannelContext(channel?: string): NetworkCorrelationContext | undefined {
    const key = channel || '__app__'
    const list = this.channelActive.get(key)
    if (list && list.length > 0) {
      const firstRun = list[0].ctx.runId
      for (let i = 1; i < list.length; i += 1) {
        if (list[i].ctx.runId !== firstRun) {
          return undefined
        }
      }
      return { ...list[list.length - 1].ctx, contextSource: 'channel-window' }
    }
    const conflictAt = this.channelConflictAt.get(key)
    if (conflictAt !== undefined && Date.now() - conflictAt <= 5000) {
      return undefined
    }
    const recent = this.channelRecent.get(key)
    if (recent && Date.now() - (recent.endedAtMs ?? recent.startedAtMs) <= 5000) {
      return { ...recent.ctx, contextSource: 'channel-window' }
    }
    return this.getUnambiguousSwContext()
  }

  getUnambiguousSwContext(): NetworkCorrelationContext | undefined {
    if (this.globalActive.length === 0) return undefined
    const firstRun = this.globalActive[0].ctx.runId
    for (let i = 1; i < this.globalActive.length; i += 1) {
      if (this.globalActive[i].ctx.runId !== firstRun) return undefined
    }
    return this.globalActive[this.globalActive.length - 1].ctx
  }

  getActiveOrRecentContext(): NetworkCorrelationContext | undefined {
    if (this.globalActive.length > 0) {
      return this.getUnambiguousSwContext()
    }
    const now = Date.now()
    if (this.globalConflictAt > 0 && now - this.globalConflictAt <= 2000) {
      return undefined
    }
    let newest: TimedContextEntry | undefined
    let firstRun: string | undefined
    for (const [key, entry] of this.channelRecent.entries()) {
      const conflictAt = this.channelConflictAt.get(key)
      if (conflictAt !== undefined && now - conflictAt <= 2000) continue
      const refTime = entry.endedAtMs ?? entry.startedAtMs
      if (now - refTime > 2000) continue
      const rId = entry.ctx.runId
      if (firstRun === undefined) {
        firstRun = rId
      } else if (rId !== firstRun) {
        return undefined
      }
      if (!newest || refTime >= (newest.endedAtMs ?? newest.startedAtMs)) {
        newest = entry
      }
    }
    return newest ? { ...newest.ctx, contextSource: 'channel-window' } : undefined
  }

  forgetTab(tabId: number): void {
    this.tabWindows.delete(tabId)
  }

  trackTabForward(tabId: number, ctx: NetworkCorrelationContext | undefined): () => void {
    if (!ctx || !Number.isFinite(tabId)) return () => undefined
    if (!this.tabWindows.has(tabId) && this.tabWindows.size >= 200) {
      const oldestTab = this.tabWindows.keys().next().value
      if (oldestTab !== undefined) this.tabWindows.delete(oldestTab)
    }
    const entry: TimedContextEntry = { ctx, startedAtMs: Date.now(), endedAtMs: null }
    const list = this.tabWindows.get(tabId) ?? []
    list.push(entry)
    if (list.length > 40) list.shift()
    this.tabWindows.set(tabId, list)
    return () => {
      entry.endedAtMs = Date.now()
    }
  }

  matchTabContext(tabId: number | undefined, eventStartedAtMs?: number): NetworkCorrelationContext | undefined {
    if (tabId === undefined) return this.getUnambiguousSwContext()
    const list = this.tabWindows.get(tabId)
    if (!list || list.length === 0) return undefined
    const ts = eventStartedAtMs ?? Date.now()
    let matched: TimedContextEntry | undefined
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const entry = list[i]
      const endBound = entry.endedAtMs !== null ? entry.endedAtMs + 2000 : Date.now() + 2000
      if (ts >= entry.startedAtMs - 1000 && ts <= endBound) {
        if (!matched) {
          matched = entry
        } else if (entry.ctx.runId !== matched.ctx.runId) {
          return undefined
        }
      }
    }
    return matched ? { ...matched.ctx, contextSource: 'tab-window' } : undefined
  }
}

import {
  captureNetworkObservationSnapshot,
  getTelemetryClient,
  isNetworkTelemetryEnabled,
  resolveCanonicalWorkflowId,
} from '../core/runtime-singleton'
import { BackgroundNetworkContextTracker } from './context-bridge'
import {
  buildNetworkTelemetryEvent,
  normalizeNetworkObservation,
  type NetworkCorrelationContext,
  type RawNetworkObservation,
} from './normalizer'
import { createObservedExecuteScript } from './page-world-observer'

export const bgNetContext = new BackgroundNetworkContextTracker()

let excludedOriginsProvider: () => ReadonlySet<string> = () => new Set<string>()

export function setSwExcludedOriginsProvider(provider: () => ReadonlySet<string>): void {
  excludedOriginsProvider = provider
}

export function emitSwNetworkObservations(
  records: readonly RawNetworkObservation[],
  ctx?: NetworkCorrelationContext,
): void {
  try {
    const client = getTelemetryClient('background')
    const excluded = excludedOriginsProvider()
    const canonicalCtx = ctx?.workflowId
      ? { ...ctx, workflowId: resolveCanonicalWorkflowId(ctx.workflowId) }
      : ctx
    for (const obs of records) {
      const normalized = normalizeNetworkObservation(obs, excluded)
      if (!normalized) continue
      client.emit(buildNetworkTelemetryEvent(normalized, 'background', canonicalCtx))
    }
  } catch {
    // Telemetry isolation: never affect business execution.
  }
}

const SW_EXEC_ORIG_KEY = '__patmailSwExecOrigV1'

type RawExecFn = (injection: chrome.scripting.ScriptInjection<unknown[], unknown>) => Promise<unknown>

function invokeRawExecuteScript(
  injection: chrome.scripting.ScriptInjection<unknown[], unknown>,
): Promise<unknown> {
  const current = chrome.scripting.executeScript as unknown as Record<string, unknown>
  const orig = current?.[SW_EXEC_ORIG_KEY]
  if (typeof orig === 'function') {
    return (orig as RawExecFn)(injection)
  }
  return chrome.scripting.executeScript(injection)
}

/**
 * Globally wraps `chrome.scripting.executeScript` in the Service Worker so any future
 * workflow injecting scripts into a tab is automatically observed without boilerplate.
 * Preserves the original function reference on the wrapper so `createSwObservedExecuteScript`
 * never double-wraps.
 */
export function installSwExecuteScriptObserver(): void {
  if (typeof chrome === 'undefined' || typeof chrome.scripting?.executeScript !== 'function') return
  const current = chrome.scripting.executeScript as unknown as Record<string, unknown>
  if (current[SW_EXEC_ORIG_KEY]) return
  const origExec = chrome.scripting.executeScript.bind(chrome.scripting)
  const wrapped = createObservedExecuteScript(
    (injection: chrome.scripting.ScriptInjection<unknown[], unknown>) => origExec(injection),
    {
      isEnabled: isNetworkTelemetryEnabled,
      getContext: () => captureNetworkObservationSnapshot(bgNetContext.getActiveOrRecentContext()),
      onRecords: (records, ctx) => emitSwNetworkObservations(records, ctx),
    },
  )
  ;(wrapped as unknown as Record<string, unknown>)[SW_EXEC_ORIG_KEY] = origExec
  try {
    chrome.scripting.executeScript = wrapped
  } catch {
    // Ignore if chrome.scripting is frozen/read-only in restricted environments.
  }
}

export function createSwObservedExecuteScript(
  channel?: string,
): typeof chrome.scripting.executeScript {
  const exec = (injection: chrome.scripting.ScriptInjection<unknown[], unknown>) =>
    invokeRawExecuteScript(injection)
  return createObservedExecuteScript(exec, {
    isEnabled: isNetworkTelemetryEnabled,
    getContext: () => captureNetworkObservationSnapshot(bgNetContext.resolveChannelContext(channel)),
    onRecords: (records, ctx) => emitSwNetworkObservations(records, ctx),
  }) as unknown as typeof chrome.scripting.executeScript
}

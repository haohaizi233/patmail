import { getTelemetryClient, resolveCanonicalWorkflowId } from '../core/runtime-singleton'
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

export function createSwObservedExecuteScript(
  channel?: string,
): typeof chrome.scripting.executeScript {
  return createObservedExecuteScript(
    (injection: chrome.scripting.ScriptInjection<unknown[], unknown>) =>
      chrome.scripting.executeScript(injection),
    {
      getContext: () => bgNetContext.resolveChannelContext(channel),
      onRecords: (records, ctx) => emitSwNetworkObservations(records, ctx),
    },
  )
}

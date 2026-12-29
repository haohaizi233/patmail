/**
 * Extension page / sidebar activity bridge.
 * Subscribes directly to WorkflowLifecycleBus (works even when telemetry collection is disabled)
 * and forwards minimal typed activity updates to background via chrome.runtime.sendMessage.
 * Also provides withActivityLease() for shared non-bus operations (import/export, file I/O, WAL recovery).
 */

import { workflowLifecycleBus } from '../workflow/runtime/lifecycle-bus'
import {
  ACTIVITY_BRIDGE_CHANNEL,
  ACTIVITY_PORT_NAME,
  ACTIVITY_PROTOCOL_VERSION,
  type ActivityBridgeMessage,
  type ActivityCategory,
} from './contracts'

const HEARTBEAT_INTERVAL_MS = 30_000

let installed = false
let unsubscribeBus: (() => void) | null = null
let heartbeatTimer: ReturnType<typeof setInterval> | null = null
let pagePort: chrome.runtime.Port | null = null
let localContextId = ''
let localGeneration = 0
const localActiveRuns = new Set<string>()
const localActiveOps = new Set<string>()
let localSender: ((msg: ActivityBridgeMessage) => void) | null = null

function genContextId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `ctx_${globalThis.crypto.randomUUID()}`
  }
  return `ctx_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
}

function defaultSend(msg: ActivityBridgeMessage): void {
  if (localSender) {
    localSender(msg)
    return
  }
  if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) return
  try {
    chrome.runtime.sendMessage(msg, () => {
      void chrome.runtime.lastError
    })
  } catch {
    // Non-blocking: business execution never waits for activity reporting.
  }
}

function ensurePort(): void {
  if (pagePort || typeof chrome === 'undefined' || !chrome.runtime?.connect) return
  try {
    const portName = `${ACTIVITY_PORT_NAME}:${getActivityContextInstanceId()}`
    const port = chrome.runtime.connect({ name: portName })
    pagePort = port
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError
      if (pagePort === port) pagePort = null
    })
  } catch {
    pagePort = null
  }
}

function emitHeartbeat(): void {
  if (!localContextId || (localActiveRuns.size === 0 && localActiveOps.size === 0)) return
  defaultSend({
    channel: ACTIVITY_BRIDGE_CHANNEL,
    protocolVersion: ACTIVITY_PROTOCOL_VERSION,
    type: 'heartbeat',
    contextInstanceId: localContextId,
    activeRunIds: [...localActiveRuns],
    activeOperationIds: [...localActiveOps],
    atMs: Date.now(),
  })
}

export function getActivityContextInstanceId(): string {
  if (!localContextId) localContextId = genContextId()
  return localContextId
}

export interface InstallActivityBridgeOptions {
  contextInstanceId?: string
  send?: (msg: ActivityBridgeMessage) => void
  enableHeartbeat?: boolean
}

export function installActivityPageBridge(options: InstallActivityBridgeOptions = {}): () => void {
  if (installed) {
    return uninstallActivityPageBridge
  }
  installed = true
  localContextId = options.contextInstanceId ?? (localContextId || genContextId())
  localSender = options.send ?? null
  if (!localSender) ensurePort()

  unsubscribeBus = workflowLifecycleBus.subscribe({
    onWorkflowEvent(event) {
      // workflow.opened represents a visit only — never marks busy.
      if (event.type === 'workflow.started') {
        const runId = event.context.runId
        localActiveRuns.add(runId)
        localGeneration += 1
        defaultSend({
          channel: ACTIVITY_BRIDGE_CHANNEL,
          protocolVersion: ACTIVITY_PROTOCOL_VERSION,
          type: 'run_started',
          contextInstanceId: localContextId,
          runId,
          workflowId: event.context.workflowId,
          generation: localGeneration,
          atMs: Date.now(),
        })
        return
      }
      if (
        event.type === 'workflow.completed' ||
        event.type === 'workflow.failed' ||
        event.type === 'workflow.cancelled' ||
        event.type === 'workflow.blocked' ||
        event.type === 'workflow.interrupted' ||
        event.type === 'workflow.partially_completed'
      ) {
        const runId = event.context.runId
        localActiveRuns.delete(runId)
        localGeneration += 1
        defaultSend({
          channel: ACTIVITY_BRIDGE_CHANNEL,
          protocolVersion: ACTIVITY_PROTOCOL_VERSION,
          type: 'run_finished',
          contextInstanceId: localContextId,
          runId,
          workflowId: event.context.workflowId,
          generation: localGeneration,
          atMs: Date.now(),
        })
      }
    },
  })

  if (options.enableHeartbeat !== false && typeof setInterval === 'function') {
    heartbeatTimer = setInterval(emitHeartbeat, HEARTBEAT_INTERVAL_MS)
  }

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('pagehide', onPageHide)
  }

  return uninstallActivityPageBridge
}

function onPageHide(): void {
  if (!localContextId) return
  defaultSend({
    channel: ACTIVITY_BRIDGE_CHANNEL,
    protocolVersion: ACTIVITY_PROTOCOL_VERSION,
    type: 'context_closing',
    contextInstanceId: localContextId,
    atMs: Date.now(),
  })
}

export function uninstallActivityPageBridge(): void {
  if (unsubscribeBus) {
    unsubscribeBus()
    unsubscribeBus = null
  }
  if (heartbeatTimer !== null) {
    clearInterval(heartbeatTimer)
    heartbeatTimer = null
  }
  if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
    window.removeEventListener('pagehide', onPageHide)
  }
  if (pagePort) {
    try {
      pagePort.disconnect()
    } catch {
      /* ignore */
    }
    pagePort = null
  }
  localActiveRuns.clear()
  localActiveOps.clear()
  localSender = null
  installed = false
}

export interface ActivityLeaseHandle {
  release(): void
}

export function beginActivityLease(category: ActivityCategory, operationId: string): ActivityLeaseHandle {
  const ctxId = getActivityContextInstanceId()
  localActiveOps.add(operationId)
  localGeneration += 1
  const gen = localGeneration
  defaultSend({
    channel: ACTIVITY_BRIDGE_CHANNEL,
    protocolVersion: ACTIVITY_PROTOCOL_VERSION,
    type: 'operation_started',
    contextInstanceId: ctxId,
    operationId,
    category,
    generation: gen,
    atMs: Date.now(),
  })
  let released = false
  return {
    release() {
      if (released) return
      released = true
      localActiveOps.delete(operationId)
      localGeneration += 1
      defaultSend({
        channel: ACTIVITY_BRIDGE_CHANNEL,
        protocolVersion: ACTIVITY_PROTOCOL_VERSION,
        type: 'operation_finished',
        contextInstanceId: ctxId,
        operationId,
        generation: localGeneration,
        atMs: Date.now(),
      })
    },
  }
}

/**
 * Wraps shared non-bus operations (batch import/export, file write, WAL recovery, waiting user)
 * with an activity lease guaranteed to release in `finally`.
 */
export async function withActivityLease<T>(
  category: ActivityCategory,
  operationId: string,
  fn: () => Promise<T> | T,
): Promise<T> {
  const lease = beginActivityLease(category, operationId)
  try {
    return await fn()
  } finally {
    lease.release()
  }
}

export * from './contracts/events'
export * from './redaction/sanitizer'
export * from './persistence/indexed-db'
export * from './core/sdk'
export * from './sync/scheduler'
export * from './health/native-mirror'
export * from './adapters/workflow-coverage'
export * from './adapters/workflow-session'
export * from './configuration/config-store'
export * from './enrollment/enrollment-client'

import { TelemetryClient } from './core/sdk'
import { TelemetryOutboxStore } from './persistence/indexed-db'
import { TelemetrySyncScheduler } from './sync/scheduler'
import { loadTelemetryConfig, loadTelemetryCredential } from './configuration/config-store'
import type { TelemetrySource } from './contracts/events'

export const TELEMETRY_CHANNEL = 'patmail-telemetry'

let sharedStore: TelemetryOutboxStore | null = null
let sharedClient: TelemetryClient | null = null
let sharedScheduler: TelemetrySyncScheduler | null = null

function resolveRelease() {
  let extensionVersion = '2.0.0'
  try {
    if (typeof chrome !== 'undefined' && typeof chrome.runtime?.getManifest === 'function') {
      extensionVersion = chrome.runtime.getManifest().version || extensionVersion
    }
  } catch {
    /* ignore */
  }
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : ''
  const majorMatch = /Chrome\/(\d+)/.exec(ua)
  const browserMajorVersion = majorMatch ? Number(majorMatch[1]) : undefined
  return {
    extensionVersion,
    browserMajorVersion,
    compatibilityTarget: browserMajorVersion && browserMajorVersion <= 110 ? 'chrome108' : 'chrome114+',
  }
}

export function getTelemetryStore(): TelemetryOutboxStore {
  if (!sharedStore) {
    sharedStore = new TelemetryOutboxStore({ release: resolveRelease() })
  }
  return sharedStore
}

export function getTelemetryClient(source: TelemetrySource = 'extension'): TelemetryClient {
  if (!sharedClient) {
    sharedClient = new TelemetryClient({
      store: getTelemetryStore(),
      source,
      release: resolveRelease(),
    })
  }
  return sharedClient
}

export function getTelemetryScheduler(): TelemetrySyncScheduler {
  if (!sharedScheduler) {
    sharedScheduler = new TelemetrySyncScheduler({
      store: getTelemetryStore(),
      getAuthToken: () => loadTelemetryCredential(),
    })
    void loadTelemetryConfig().then(cfg => {
      sharedScheduler?.updatePolicy(cfg.syncPolicy)
    }).catch(() => undefined)
  }
  return sharedScheduler
}

export async function refreshTelemetrySchedulerConfig(): Promise<void> {
  const scheduler = getTelemetryScheduler()
  const cfg = await loadTelemetryConfig()
  scheduler.updatePolicy(cfg.syncPolicy)
}

/**
 * Safe helper for UI pages/services: forwards events to background telemetry service
 * or persists locally when running outside background context.
 */
export function emitTelemetryEvent(
  event: Parameters<TelemetryClient['emit']>[0]
): void {
  try {
    getTelemetryClient('extension').emit(event)
  } catch {
    // Offline-first invariant: telemetry failure must never break business execution.
  }
}

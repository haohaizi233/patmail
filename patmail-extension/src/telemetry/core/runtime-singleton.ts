import { loadTelemetryConfig, loadTelemetryCredential } from '../configuration/config-store'
import type { TelemetrySource } from '../contracts/events'
import { TelemetryNativeMirror, type NativeBridgeSender } from '../health/native-mirror'
import { TelemetryOutboxStore } from '../persistence/indexed-db'
import { TelemetrySyncScheduler } from '../sync/scheduler'
import { TelemetryClient } from './sdk'

export const TELEMETRY_CHANNEL = 'patmail-telemetry'
export const PATMAIL_NATIVE_HOST_NAME = 'com.patmail.desktop'

let sharedStore: TelemetryOutboxStore | null = null
let sharedClient: TelemetryClient | null = null
let sharedScheduler: TelemetrySyncScheduler | null = null
let sharedMirror: TelemetryNativeMirror | null = null

function createChromeNativeSender(): NativeBridgeSender | undefined {
  if (typeof chrome === 'undefined' || typeof chrome.runtime?.sendNativeMessage !== 'function') {
    return undefined
  }
  return (command, payload) =>
    new Promise(resolve => {
      try {
        chrome.runtime.sendNativeMessage(
          PATMAIL_NATIVE_HOST_NAME,
          { protocolVersion: 1, command, payload },
          response => {
            if (chrome.runtime.lastError) {
              resolve({ ok: false, error: chrome.runtime.lastError.message })
              return
            }
            resolve((response ?? { ok: false, error: 'empty_native_response' }) as {
              ok?: boolean
              acceptedEventIds?: string[]
              error?: string
              mirroredCount?: number
            })
          }
        )
      } catch (err) {
        resolve({ ok: false, error: err instanceof Error ? err.message : 'native_send_failed' })
      }
    })
}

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

export function getTelemetryNativeMirror(): TelemetryNativeMirror {
  if (!sharedMirror) {
    sharedMirror = new TelemetryNativeMirror({
      store: getTelemetryStore(),
      sendCommand: createChromeNativeSender(),
    })
  }
  return sharedMirror
}

export function getTelemetryClient(source: TelemetrySource = 'extension'): TelemetryClient {
  if (!sharedClient) {
    const mirror = getTelemetryNativeMirror()
    sharedClient = new TelemetryClient({
      store: getTelemetryStore(),
      source,
      release: resolveRelease(),
      desktopMirrorStatus: () => mirror.isAvailable,
      onEventPersisted: () => {
        if (source === 'background') {
          void mirror.mirrorPending().catch(() => undefined)
        }
      },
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
    void loadTelemetryConfig()
      .then(cfg => {
        sharedScheduler?.updatePolicy(cfg.syncPolicy)
      })
      .catch(() => undefined)
  }
  return sharedScheduler
}

export async function refreshTelemetrySchedulerConfig(): Promise<void> {
  const scheduler = getTelemetryScheduler()
  const cfg = await loadTelemetryConfig()
  scheduler.updatePolicy(cfg.syncPolicy)
}

/**
 * Safe helper for UI pages/services: persists locally and never breaks business execution.
 */
export function emitTelemetryEvent(event: Parameters<TelemetryClient['emit']>[0]): void {
  try {
    getTelemetryClient('extension').emit(event)
  } catch {
    // Offline-first invariant: telemetry failure must never break business execution.
  }
}

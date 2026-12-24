import { loadTelemetryConfig, loadTelemetryCredential } from '../configuration/config-store'
import type { TelemetrySource } from '../contracts/events'
import { TelemetryNativeMirror, type NativeBridgeSender } from '../health/native-mirror'
import { TelemetryOutboxStore } from '../persistence/indexed-db'
import { TelemetrySyncScheduler } from '../sync/scheduler'
import { TelemetryClient } from './sdk'

export const TELEMETRY_CHANNEL = 'patmail-telemetry'
export const PATMAIL_NATIVE_HOST_NAME = 'com.patmail.desktop_manager'
const NATIVE_PROTOCOL_VERSION = 2
const NATIVE_REQUEST_TIMEOUT_MS = 10_000

let sharedStore: TelemetryOutboxStore | null = null
let sharedClient: TelemetryClient | null = null
let sharedScheduler: TelemetrySyncScheduler | null = null
let sharedMirror: TelemetryNativeMirror | null = null
let mirrorTimer: ReturnType<typeof setTimeout> | null = null

/**
 * Protocol v2 Native Messaging sender matching patmail-desktop-manager/extension_bridge/native-bridge.js:
 * persistent connectNative port, hello handshake for sessionNonce, requestId correlation, response in payload.
 */
function createChromeNativeSender(): NativeBridgeSender | undefined {
  if (typeof chrome === 'undefined' || typeof chrome.runtime?.connectNative !== 'function') {
    return undefined
  }
  let port: chrome.runtime.Port | null = null
  let sessionNonce = ''
  let requestCounter = 0
  let helloPromise: Promise<string> | null = null
  const pending = new Map<
    string,
    {
      resolve: (value: { ok?: boolean; acceptedEventIds?: string[]; error?: string; mirroredCount?: number }) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()

  const cleanupPort = (reason: string): void => {
    port = null
    sessionNonce = ''
    helloPromise = null
    for (const [reqId, entry] of pending.entries()) {
      clearTimeout(entry.timer)
      entry.resolve({ ok: false, error: reason })
      pending.delete(reqId)
    }
  }

  const nextRequestId = (): string => {
    requestCounter += 1
    return `tel_${Date.now()}_${requestCounter}`
  }

  const ensureConnected = (): Promise<string> => {
    if (port && sessionNonce) return Promise.resolve(sessionNonce)
    if (helloPromise) return helloPromise
    helloPromise = new Promise<string>((resolve, reject) => {
      try {
        const opened = chrome.runtime.connectNative(PATMAIL_NATIVE_HOST_NAME)
        port = opened
        const helloId = nextRequestId()
        const timer = setTimeout(() => {
          pending.delete(helloId)
          cleanupPort('native_hello_timeout')
          reject(new Error('native_hello_timeout'))
        }, NATIVE_REQUEST_TIMEOUT_MS)

        opened.onDisconnect.addListener(() => {
          const msg = chrome.runtime.lastError?.message || 'native_host_disconnected'
          cleanupPort(msg)
        })

        opened.onMessage.addListener((raw: unknown) => {
          if (!raw || typeof raw !== 'object') return
          const msg = raw as {
            requestId?: unknown
            messageType?: unknown
            payload?: { ok?: boolean; acceptedEventIds?: string[]; error?: string; mirroredCount?: number; sessionNonce?: string }
          }
          const reqId = typeof msg.requestId === 'string' ? msg.requestId : ''
          const entry = pending.get(reqId)
          if (!entry) return
          clearTimeout(entry.timer)
          pending.delete(reqId)
          if (msg.messageType === 'hello_result' && msg.payload?.sessionNonce) {
            sessionNonce = String(msg.payload.sessionNonce)
            entry.resolve({ ok: true })
            return
          }
          if (msg.payload && typeof msg.payload === 'object') {
            entry.resolve(msg.payload)
          } else {
            entry.resolve({ ok: false, error: 'empty_native_payload' })
          }
        })

        pending.set(helloId, {
          timer,
          resolve: res => {
            if (res.ok && sessionNonce) {
              resolve(sessionNonce)
            } else {
              reject(new Error(res.error || 'native_hello_failed'))
            }
          },
        })

        opened.postMessage({
          protocolVersion: NATIVE_PROTOCOL_VERSION,
          requestId: helloId,
          messageType: 'hello',
          payload: {},
        })
      } catch (err) {
        cleanupPort(err instanceof Error ? err.message : 'native_connect_failed')
        reject(err instanceof Error ? err : new Error('native_connect_failed'))
      }
    }).finally(() => {
      helloPromise = null
    })
    return helloPromise
  }

  return async (command, payload) => {
    try {
      const nonce = await ensureConnected()
      if (!port) return { ok: false, error: 'native_port_unavailable' }
      const requestId = nextRequestId()
      return await new Promise(resolve => {
        const timer = setTimeout(() => {
          pending.delete(requestId)
          resolve({ ok: false, error: 'native_request_timeout' })
        }, NATIVE_REQUEST_TIMEOUT_MS)
        pending.set(requestId, { resolve, timer })
        try {
          port!.postMessage({
            protocolVersion: NATIVE_PROTOCOL_VERSION,
            requestId,
            sessionNonce: nonce,
            messageType: command,
            payload,
          })
        } catch (err) {
          clearTimeout(timer)
          pending.delete(requestId)
          resolve({ ok: false, error: err instanceof Error ? err.message : 'native_send_failed' })
        }
      })
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'native_connect_failed' }
    }
  }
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
        if (mirrorTimer !== null) return
        mirrorTimer = setTimeout(() => {
          mirrorTimer = null
          void mirror.mirrorPending().catch(() => undefined)
        }, 500)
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

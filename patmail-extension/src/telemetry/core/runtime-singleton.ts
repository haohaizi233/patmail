import { bridgeRequest } from '../../../../patmail-desktop-manager/extension_bridge/native-bridge.js'
import { loadTelemetryConfig, loadTelemetryCredential, TELEMETRY_CONFIG_STORAGE_KEY } from '../configuration/config-store'
import type { TelemetrySource } from '../contracts/events'
import { TelemetryNativeMirror, type NativeBridgeSender } from '../health/native-mirror'
import { TelemetryOutboxStore } from '../persistence/indexed-db'
import { TelemetryPolicyManager } from '../policy/manager'
import { buildWorkflowCatalogSummary } from '../discovery/plan-builder'
import { getRuntimeWorkflowRegistry } from '../../workflow/registry/runtime-registry'
import { TelemetrySyncScheduler } from '../sync/scheduler'
import { workflowLifecycleBus } from '../../workflow/runtime/lifecycle-bus'
import { createTelemetryWorkflowObserver } from '../lifecycle/observer'
import { DefaultCollectionGate, type CollectionGateStats } from './collection-gate'
import { TelemetryClient } from './sdk'

export const TELEMETRY_CHANNEL = 'patmail-telemetry'
export const PATMAIL_NATIVE_HOST_NAME = 'com.patmail.desktop_manager'

let sharedStore: TelemetryOutboxStore | null = null
let sharedClient: TelemetryClient | null = null
let sharedScheduler: TelemetrySyncScheduler | null = null
let sharedMirror: TelemetryNativeMirror | null = null
let sharedPolicyManager: TelemetryPolicyManager | null = null
let sharedCollectionGate: DefaultCollectionGate | null = null
let lifecycleObserverUnsub: (() => void) | null = null
let localTelemetryEnabled = true
let configWatchRegistered = false
let lastReportedCatalogRevision = ''
let mirrorTimer: ReturnType<typeof setTimeout> | null = null

function ensureConfigWatch(): void {
  if (configWatchRegistered) return
  configWatchRegistered = true
  void loadTelemetryConfig()
    .then(cfg => {
      localTelemetryEnabled = cfg.enabled
    })
    .catch(() => undefined)
  if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !(TELEMETRY_CONFIG_STORAGE_KEY in changes)) return
      const next = changes[TELEMETRY_CONFIG_STORAGE_KEY]?.newValue as { enabled?: boolean } | undefined
      if (next && typeof next.enabled === 'boolean') {
        localTelemetryEnabled = next.enabled
      }
    })
  }
}

export function getTelemetryCollectionGate(): DefaultCollectionGate {
  if (!sharedCollectionGate) {
    ensureConfigWatch()
    sharedCollectionGate = new DefaultCollectionGate({
      getPolicy: () => getTelemetryPolicyManager().current(),
      isLocalEnabled: () => localTelemetryEnabled,
    })
  }
  return sharedCollectionGate
}

export function getTelemetryCollectionStats(): CollectionGateStats {
  return getTelemetryCollectionGate().getStats()
}

export function setLocalTelemetryEnabledForTests(enabled: boolean): void {
  localTelemetryEnabled = enabled
}

export function ensureTelemetryLifecycleObserver(): () => void {
  if (lifecycleObserverUnsub) return lifecycleObserverUnsub
  const observer = createTelemetryWorkflowObserver({
    emit: event => emitTelemetryEvent(event),
    getPolicyRevision: () => getTelemetryPolicyManager().current().revision,
  })
  lifecycleObserverUnsub = workflowLifecycleBus.subscribe(observer)
  return lifecycleObserverUnsub
}

export function resetTelemetrySingletonsForTests(): void {
  if (mirrorTimer !== null) {
    clearTimeout(mirrorTimer)
    mirrorTimer = null
  }
  if (lifecycleObserverUnsub) {
    lifecycleObserverUnsub()
    lifecycleObserverUnsub = null
  }
  sharedStore = null
  sharedClient = null
  sharedScheduler = null
  sharedMirror = null
  sharedPolicyManager = null
  sharedCollectionGate = null
  localTelemetryEnabled = true
  lastReportedCatalogRevision = ''
}

/**
 * Reuses the authenticated protocol v2 `bridgeRequest()` from Desktop Manager's
 * extension_bridge/native-bridge.js (Extension ID, sessionNonce, command & timestamp envelope).
 * Never duplicates handshake logic or bypasses security checks.
 */
function createChromeNativeSender(): NativeBridgeSender | undefined {
  if (typeof chrome === 'undefined' || typeof chrome.runtime?.connectNative !== 'function') {
    return undefined
  }
  let helloDone = false
  let helloInflight: Promise<void> | null = null

  const ensureHello = async (force = false): Promise<void> => {
    if (helloDone && !force) return
    if (helloInflight) return helloInflight
    helloInflight = bridgeRequest('hello', chrome.runtime)
      .then(() => {
        helloDone = true
      })
      .finally(() => {
        helloInflight = null
      })
    await helloInflight
  }

  return async (command, payload) => {
    try {
      await ensureHello()
      let reply = (await bridgeRequest(command, chrome.runtime, payload)) as {
        ok?: boolean
        acceptedEventIds?: string[]
        error?: string
        mirroredCount?: number
      }
      if (reply?.error === 'invalid_or_expired_session') {
        await ensureHello(true)
        reply = await bridgeRequest(command, chrome.runtime, payload)
      }
      return reply ?? { ok: false, error: 'empty_native_payload' }
    } catch (err) {
      helloDone = false
      return { ok: false, error: err instanceof Error ? err.message : 'native_bridge_error' }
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
    ensureTelemetryLifecycleObserver()
    const mirror = getTelemetryNativeMirror()
    sharedClient = new TelemetryClient({
      store: getTelemetryStore(),
      source,
      release: resolveRelease(),
      collectionGate: getTelemetryCollectionGate(),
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

export function getTelemetryPolicyManager(): TelemetryPolicyManager {
  if (!sharedPolicyManager) {
    sharedPolicyManager = new TelemetryPolicyManager({
      getServerBaseUrl: async () => (await loadTelemetryConfig()).serverBaseUrl,
      getAuthToken: () => loadTelemetryCredential(),
      isNetworkEnabled: async () => (await loadTelemetryConfig()).enabled,
    })
    sharedPolicyManager.subscribe(() => {
      const patch = sharedPolicyManager!.toSyncPolicyPatch()
      sharedScheduler?.updatePolicy(patch)
    })
    void sharedPolicyManager.hydrate().catch(() => undefined)
  }
  return sharedPolicyManager
}

export async function refreshTelemetrySchedulerConfig(): Promise<void> {
  const scheduler = getTelemetryScheduler()
  const cfg = await loadTelemetryConfig()
  const policyPatch = getTelemetryPolicyManager().toSyncPolicyPatch()
  scheduler.updatePolicy({ ...cfg.syncPolicy, ...policyPatch, endpointUrl: cfg.syncPolicy.endpointUrl })
}

export async function reportWorkflowCatalogIfChanged(): Promise<boolean> {
  const cfg = await loadTelemetryConfig()
  const token = await loadTelemetryCredential()
  if (!cfg.enabled || !cfg.serverBaseUrl || !token) return false
  const runtimeRegistry = getRuntimeWorkflowRegistry()
  await runtimeRegistry.hydrate()
  if (!runtimeRegistry.isHydrated()) return false
  const summary = buildWorkflowCatalogSummary(runtimeRegistry.getSnapshot().registry, resolveRelease().extensionVersion)
  if (summary.catalogRevision === lastReportedCatalogRevision) return false
  try {
    const resp = await fetch(`${cfg.serverBaseUrl}/api/v1/telemetry/catalog`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(summary),
    })
    if (resp.ok) {
      lastReportedCatalogRevision = summary.catalogRevision
      return true
    }
  } catch {
    // Offline-first: retry on next sync window.
  }
  return false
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

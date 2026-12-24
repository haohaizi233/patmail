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
import {
  computeEffectivePermissions,
  type LocalTelemetryPermissions,
  type TelemetryInitializationState,
  type TelemetryRuntimeReadiness,
} from './effective-permissions'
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
let localPermissions: LocalTelemetryPermissions = {
  enabled: true,
  collectionEnabled: true,
  syncEnabled: true,
  controlPlaneEnabled: true,
  nativeMirrorEnabled: true,
}
let localConfigLoaded = false
let localConfigRevision = 0
let policyLoaded = false
let initState: TelemetryInitializationState = 'uninitialized'
let initializedAt: number | undefined
let lastInitErrorCode: string | undefined
let bootstrapPromise: Promise<TelemetryRuntimeReadiness> | null = null
let configWatchRegistered = false
let lastReportedCatalogRevision = ''
let mirrorTimer: ReturnType<typeof setTimeout> | null = null

function hasPersistentStorage(): boolean {
  return typeof chrome !== 'undefined' && typeof chrome.storage?.local?.get === 'function'
}

function isLocalConfigReady(): boolean {
  // R101: When chrome.storage.local exists, fail closed until config is actually loaded.
  // Pure Node unit tests without chrome.storage may proceed immediately.
  return localConfigLoaded || !hasPersistentStorage()
}

function applyLocalConfig(cfg: {
  enabled: boolean
  collectionEnabled?: boolean
  syncEnabled?: boolean
  controlPlaneEnabled?: boolean
  nativeMirrorEnabled?: boolean
  configRevision?: number
}): void {
  const rev = cfg.configRevision ?? 0
  if (localConfigLoaded && rev > 0 && rev < localConfigRevision) {
    return
  }
  localPermissions = {
    enabled: Boolean(cfg.enabled),
    collectionEnabled: cfg.collectionEnabled !== undefined ? Boolean(cfg.collectionEnabled) : true,
    syncEnabled: cfg.syncEnabled !== undefined ? Boolean(cfg.syncEnabled) : true,
    controlPlaneEnabled: cfg.controlPlaneEnabled !== undefined ? Boolean(cfg.controlPlaneEnabled) : true,
    nativeMirrorEnabled: cfg.nativeMirrorEnabled !== undefined ? Boolean(cfg.nativeMirrorEnabled) : true,
  }
  localConfigRevision = Math.max(localConfigRevision, rev)
  localConfigLoaded = true
}

function ensureConfigWatch(): void {
  if (configWatchRegistered) return
  configWatchRegistered = true
  void bootstrapTelemetryRuntime().catch(() => undefined)
  if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !(TELEMETRY_CONFIG_STORAGE_KEY in changes)) return
      const next = changes[TELEMETRY_CONFIG_STORAGE_KEY]?.newValue as
        | {
            enabled?: boolean
            collectionEnabled?: boolean
            syncEnabled?: boolean
            controlPlaneEnabled?: boolean
            nativeMirrorEnabled?: boolean
            configRevision?: number
          }
        | undefined
      if (next && typeof next.enabled === 'boolean') {
        applyLocalConfig({ ...next, enabled: next.enabled })
        void refreshTelemetrySchedulerConfig().catch(() => undefined)
      }
    })
  }
}

export function getTelemetryReadiness(): TelemetryRuntimeReadiness {
  const regSnap = getRuntimeWorkflowRegistry().getSnapshot()
  const polRev = sharedPolicyManager ? sharedPolicyManager.current().revision : 0
  return {
    state: !localPermissions.enabled ? 'disabled' : initState,
    localConfigLoaded: isLocalConfigReady(),
    policyLoaded,
    registryLoaded: regSnap.hydrated,
    localConfigRevision,
    policyRevision: polRev,
    registryRevision: regSnap.revision,
    observerCount: workflowLifecycleBus.observerCount,
    ...(initializedAt !== undefined ? { initializedAt } : {}),
    ...(lastInitErrorCode ? { lastErrorCode: lastInitErrorCode } : {}),
  }
}

export function bootstrapTelemetryRuntime(): Promise<TelemetryRuntimeReadiness> {
  if (bootstrapPromise) return bootstrapPromise
  initState = 'initializing'
  bootstrapPromise = (async () => {
    try {
      ensureTelemetryLifecycleObserver()
      const cfg = await loadTelemetryConfig()
      applyLocalConfig(cfg)
      const mgr = getTelemetryPolicyManager()
      await mgr.hydrate()
      policyLoaded = true
      await getRuntimeWorkflowRegistry().hydrate()
      initializedAt = Date.now()
      initState = localPermissions.enabled ? 'ready' : 'disabled'
      lastInitErrorCode = undefined
    } catch (err) {
      initState = 'degraded'
      lastInitErrorCode = err instanceof Error ? err.message.slice(0, 64) : 'bootstrap_error'
    }
    return getTelemetryReadiness()
  })()
  return bootstrapPromise
}

export function getTelemetryCollectionGate(): DefaultCollectionGate {
  if (!sharedCollectionGate) {
    ensureConfigWatch()
    sharedCollectionGate = new DefaultCollectionGate({
      getPolicy: () => getTelemetryPolicyManager().current(),
      isInitialized: () => isLocalConfigReady(),
      isLocalEnabled: () => localPermissions.enabled && localPermissions.collectionEnabled,
    })
  }
  return sharedCollectionGate
}

export function getTelemetryCollectionStats(): CollectionGateStats {
  return getTelemetryCollectionGate().getStats()
}

export function setLocalTelemetryEnabledForTests(enabled: boolean): void {
  localPermissions = { ...localPermissions, enabled }
  localConfigLoaded = true
}

export function ensureTelemetryLifecycleObserver(): () => void {
  if (lifecycleObserverUnsub) return lifecycleObserverUnsub
  const observer = createTelemetryWorkflowObserver({
    emit: event => emitTelemetryEvent(event),
    getPolicyRevision: () => getTelemetryPolicyManager().current().revision,
  })
  lifecycleObserverUnsub = workflowLifecycleBus.subscribe(observer)
  // R105: proactively hydrate persisted workflow catalog when observer attaches.
  void getRuntimeWorkflowRegistry().hydrate().catch(() => undefined)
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
  localPermissions = {
    enabled: true,
    collectionEnabled: true,
    syncEnabled: true,
    controlPlaneEnabled: true,
    nativeMirrorEnabled: true,
  }
  localConfigLoaded = false
  localConfigRevision = 0
  policyLoaded = false
  initState = 'uninitialized'
  initializedAt = undefined
  lastInitErrorCode = undefined
  bootstrapPromise = null
  configWatchRegistered = false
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
        if (!isLocalConfigReady() || !localPermissions.enabled || !localPermissions.nativeMirrorEnabled) return
        if (mirrorTimer !== null) return
        mirrorTimer = setTimeout(() => {
          mirrorTimer = null
          if (!isLocalConfigReady() || !localPermissions.enabled || !localPermissions.nativeMirrorEnabled) return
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
      canUpload: async () => {
        const cfg = await loadTelemetryConfig()
        applyLocalConfig(cfg)
        const remote = getTelemetryPolicyManager().current()
        const perms = computeEffectivePermissions({
          initialized: isLocalConfigReady(),
          local: localPermissions,
          remote,
          endpointConfigured: Boolean(cfg.syncPolicy.endpointUrl),
          serverBaseUrlConfigured: Boolean(cfg.serverBaseUrl),
          hasAuthToken: true,
        })
        return perms.canUpload
      },
    })
    void refreshTelemetrySchedulerConfig().catch(() => undefined)
  }
  return sharedScheduler
}

export function getTelemetryPolicyManager(): TelemetryPolicyManager {
  if (!sharedPolicyManager) {
    sharedPolicyManager = new TelemetryPolicyManager({
      getServerBaseUrl: async () => (await loadTelemetryConfig()).serverBaseUrl,
      getAuthToken: () => loadTelemetryCredential(),
      isNetworkEnabled: async () => {
        const cfg = await loadTelemetryConfig()
        applyLocalConfig(cfg)
        return cfg.enabled && (cfg.controlPlaneEnabled !== false)
      },
    })
    sharedPolicyManager.subscribe(() => {
      void refreshTelemetrySchedulerConfig().catch(() => undefined)
    })
    void sharedPolicyManager.hydrate().catch(() => undefined)
  }
  return sharedPolicyManager
}

export async function refreshTelemetrySchedulerConfig(): Promise<void> {
  const scheduler = getTelemetryScheduler()
  const cfg = await loadTelemetryConfig()
  applyLocalConfig(cfg)
  const remote = getTelemetryPolicyManager().current()
  const policyPatch = getTelemetryPolicyManager().toSyncPolicyPatch()
  // R102: NEVER let remote sync.enabled override explicit local disable.
  const perms = computeEffectivePermissions({
    initialized: isLocalConfigReady(),
    local: localPermissions,
    remote,
    endpointConfigured: Boolean(cfg.syncPolicy.endpointUrl),
    serverBaseUrlConfigured: Boolean(cfg.serverBaseUrl),
    hasAuthToken: true,
  })
  scheduler.updatePolicy({
    ...cfg.syncPolicy,
    ...policyPatch,
    enabled: perms.canUpload,
    endpointUrl: cfg.syncPolicy.endpointUrl,
  })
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

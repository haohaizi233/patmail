import { bridgeRequest } from '../../../../patmail-desktop-manager/extension_bridge/native-bridge.js'
import {
  loadTelemetryConfig,
  loadTelemetryCredential,
  resolveTelemetryConfig,
  TELEMETRY_CONFIG_STORAGE_KEY,
} from '../configuration/config-store'
import type { TelemetryActorInfo, TelemetrySource } from '../contracts/events'
import {
  TELEMETRY_SCOPE_EPOCH_STORAGE_KEY,
  type TelemetryScopeEpochSnapshot,
} from '../contracts/storage-keys'
import type { NetworkCorrelationContext } from '../network/normalizer'
import { TelemetryNativeMirror, type NativeBridgeSender } from '../health/native-mirror'
import { TelemetryOutboxStore } from '../persistence/indexed-db'
import { TelemetryPolicyManager } from '../policy/manager'
import { buildWorkflowCatalogSummary } from '../discovery/plan-builder'
import { getRuntimeWorkflowRegistry } from '../../workflow/registry/runtime-registry'
import { TelemetrySyncScheduler } from '../sync/scheduler'
import { getBundledMeasurementCatalogIdentity } from '../measurement/bundled-catalog-identity'
import { workflowLifecycleBus } from '../../workflow/runtime/lifecycle-bus'
import { registerIdentitySnapshotProvider } from '../../workflow/runtime/execution-runtime'
import type { EasyConnectionContext } from '../../shared/connection'
import { TelemetryIdentityManager } from '../identity/identity-manager'
import { DepartmentResolver } from '../identity/department-resolver'
import { createEasyDirectoryFetcher } from '../identity/directory-adapter'
import type { IdentityObservationPayload, LocalIdentityBindingRecord } from '../identity/contracts'
import { createTelemetryWorkflowObserver } from '../lifecycle/observer'
import { DefaultCollectionGate, type CollectionGateStats } from './collection-gate'
import {
  computeEffectivePermissions,
  type EffectiveTelemetryPermissions,
  type LocalTelemetryPermissions,
  type TelemetryCacheLoadStatus,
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
let sharedIdentityManager: TelemetryIdentityManager | null = null
let cachedOrganizationId: string | null = null
let cachedEasyOrigin: string | null = null
let lastSyncedConnectionContext: EasyConnectionContext | null = null
let lastActorIdentityKey: string | null = null
let lastActorSwitchAtMs = 0
const actorEpochSnapshots = new Map<number, TelemetryActorInfo>()
const MAX_ACTOR_EPOCH_SNAPSHOTS = 16
let identityFlushInflight: Promise<void> | null = null
let lifecycleObserverUnsub: (() => void) | null = null
let localPermissions: LocalTelemetryPermissions = {
  enabled: true,
  collectionEnabled: true,
  syncEnabled: true,
  controlPlaneEnabled: true,
  nativeMirrorEnabled: true,
}
let localConfigLoaded = false
let localConfigStatus: TelemetryCacheLoadStatus = 'uninitialized'
let localConfigRevision = 0
let policyLoaded = false
let policyCacheStatus: TelemetryCacheLoadStatus = 'uninitialized'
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
  // R101/R201: When chrome.storage.local exists, fail closed until config is actually loaded and trusted.
  // Pure Node unit tests without chrome.storage may proceed immediately.
  return localConfigLoaded || !hasPersistentStorage()
}

function isControlPlaneReady(): boolean {
  return isLocalConfigReady() && localConfigStatus !== 'invalid' && localConfigStatus !== 'storage_unavailable'
}

function isDataPlaneReady(): boolean {
  // R301/R302: ALL data-plane capabilities (collect, upload, mirror) require BOTH trusted local config AND restored policy cache.
  if (!hasPersistentStorage()) return true
  if (!localConfigLoaded || !policyLoaded) return false
  if (localConfigStatus === 'invalid' || localConfigStatus === 'storage_unavailable') return false
  if (policyCacheStatus === 'invalid' || policyCacheStatus === 'storage_unavailable') return false
  return true
}

function isCollectionReady(): boolean {
  return isDataPlaneReady()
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
            organizationId?: string
          }
        | undefined
      if (next && typeof next.enabled === 'boolean') {
        applyLocalConfig({ ...next, enabled: next.enabled })
        void refreshTelemetrySchedulerConfig().catch(() => undefined)
      }
      if (next && typeof next.organizationId === 'string' && next.organizationId.trim()) {
        const nextOrgId = next.organizationId.trim()
        if (nextOrgId !== cachedOrganizationId) {
          cachedOrganizationId = nextOrgId
          if (lastSyncedConnectionContext?.sessionStatus === 'authenticated') {
            void syncTelemetryIdentityFromConnection(lastSyncedConnectionContext)
          }
        }
      }
    })
  }
}

export function getTelemetryReadiness(): TelemetryRuntimeReadiness {
  const regSnap = getRuntimeWorkflowRegistry().getSnapshot()
  const polRev = sharedPolicyManager ? sharedPolicyManager.current().revision : 0
  const collectionReady = isCollectionReady() && localPermissions.enabled && localPermissions.collectionEnabled
  const networkReady = isLocalConfigReady() && localPermissions.enabled && localPermissions.syncEnabled
  return {
    state: initState === 'degraded' ? 'degraded' : !localPermissions.enabled ? 'disabled' : initState,
    localConfigLoaded: isLocalConfigReady(),
    policyLoaded,
    registryLoaded: regSnap.hydrated,
    localConfigStatus,
    policyCacheStatus,
    registryStatus: regSnap.hydrated ? 'ready' : initState === 'degraded' ? 'degraded' : 'uninitialized',
    collectionReadiness: collectionReady ? 'ready' : 'blocked',
    networkReadiness: networkReady ? 'ready' : 'blocked',
    localConfigRevision,
    policyRevision: polRev,
    registryRevision: regSnap.revision,
    observerCount: workflowLifecycleBus.observerCount,
    ...(initializedAt !== undefined ? { initializedAt } : {}),
    ...(lastInitErrorCode ? { lastErrorCode: lastInitErrorCode } : {}),
  }
}

export async function getEffectiveTelemetryPermissions(): Promise<EffectiveTelemetryPermissions> {
  const cfg = await loadTelemetryConfig()
  const token = await loadTelemetryCredential()
  if (localConfigStatus !== 'invalid' && localConfigStatus !== 'storage_unavailable') {
    applyLocalConfig(cfg)
  }
  const remote = getTelemetryPolicyManager().current()
  return computeEffectivePermissions({
    initialized: isControlPlaneReady(),
    policyInitialized: isDataPlaneReady(),
    local: localPermissions,
    remote,
    endpointConfigured: Boolean(cfg.syncPolicy.endpointUrl),
    serverBaseUrlConfigured: Boolean(cfg.serverBaseUrl),
    hasAuthToken: Boolean(token),
  })
}

function isPolicyRuntimeReady(): boolean {
  if (!hasPersistentStorage()) return true
  return policyLoaded && policyCacheStatus !== 'invalid' && policyCacheStatus !== 'storage_unavailable'
}

export function getActorSnapshotForEpoch(epoch: number): TelemetryActorInfo | undefined {
  const snap = actorEpochSnapshots.get(epoch)
  return snap ? { ...snap } : undefined
}

function recordActorSnapshotForEpoch(epoch: number, actor: TelemetryActorInfo | undefined): void {
  if (!actor || !Number.isInteger(epoch) || epoch < 1) return
  if (!actorEpochSnapshots.has(epoch) && actorEpochSnapshots.size >= MAX_ACTOR_EPOCH_SNAPSHOTS) {
    const oldest = actorEpochSnapshots.keys().next().value
    if (oldest !== undefined) actorEpochSnapshots.delete(oldest)
  }
  actorEpochSnapshots.set(epoch, { ...actor })
}

function readCurrentActorInfo(): TelemetryActorInfo | undefined {
  const snap = sharedIdentityManager?.captureRunIdentitySnapshot()
  if (
    !snap ||
    !(
      snap.subjectRef ||
      snap.sourceSystemId ||
      snap.state === 'resolved' ||
      snap.state === 'pending_mapping' ||
      snap.state === 'confirmed_local'
    )
  ) {
    return undefined
  }
  return {
    ...(snap.sourceSystemId ? { sourceSystemId: snap.sourceSystemId } : {}),
    ...(snap.subjectRef ? { subjectRef: snap.subjectRef } : {}),
    ...(snap.bindingVersion !== undefined ? { bindingVersion: snap.bindingVersion } : {}),
    ...(snap.departmentObservationRef ? { departmentObservationRef: snap.departmentObservationRef } : {}),
    attributionState: snap.state,
  }
}

export async function publishTelemetryScopeEpoch(epoch: TelemetryScopeEpochSnapshot): Promise<void> {
  if (!hasPersistentStorage() || typeof chrome.storage?.local?.set !== 'function') return
  const payload: TelemetryScopeEpochSnapshot = {
    scopeRef: epoch.scopeRef,
    enrollmentGeneration: epoch.enrollmentGeneration,
    switching: epoch.switching,
    actorEpoch: epoch.actorEpoch,
    ...(epoch.policyReady !== undefined ? { policyReady: epoch.policyReady } : {}),
    ...(epoch.policyNetworkEnabled !== undefined ? { policyNetworkEnabled: epoch.policyNetworkEnabled } : {}),
  }
  try {
    await chrome.storage.local.set({ [TELEMETRY_SCOPE_EPOCH_STORAGE_KEY]: payload })
  } catch {
    // Non-fatal: content script stays fail-closed until next publish/handshake.
  }
}

function enrichScopeEpochWithPolicy(epoch: TelemetryScopeEpochSnapshot): TelemetryScopeEpochSnapshot {
  const policyReady = isPolicyRuntimeReady()
  return {
    ...epoch,
    policyReady,
    ...(policyReady ? { policyNetworkEnabled: isNetworkTelemetryEnabled() } : {}),
  }
}

export function bootstrapTelemetryRuntime(): Promise<TelemetryRuntimeReadiness> {
  if (bootstrapPromise) return bootstrapPromise
  initState = 'initializing'
  bootstrapPromise = (async () => {
    try {
      ensureTelemetryLifecycleObserver()
      const resolved = await resolveTelemetryConfig()
      localConfigStatus = resolved.status
      if (resolved.status === 'invalid' || resolved.status === 'storage_unavailable') {
        // R201: Fail closed into degraded state; NEVER pretend ready or allow ordinary collection.
        localPermissions = {
          enabled: false,
          collectionEnabled: false,
          syncEnabled: false,
          controlPlaneEnabled: false,
          nativeMirrorEnabled: false,
        }
        localConfigLoaded = false
        policyLoaded = false
        initState = 'degraded'
        lastInitErrorCode = resolved.errorCode
        return getTelemetryReadiness()
      }
      applyLocalConfig(resolved.config)
      if (resolved.config.organizationId) {
        cachedOrganizationId = resolved.config.organizationId
      }
      const mgr = getTelemetryPolicyManager()
      await mgr.hydrate()
      policyCacheStatus = mgr.getCacheStatus()
      if (policyCacheStatus === 'invalid' || policyCacheStatus === 'storage_unavailable') {
        // R202: Corrupt or unreadable policy cache enters degraded fail-closed state.
        policyLoaded = false
        initState = 'degraded'
        lastInitErrorCode = mgr.getLastError() ?? policyCacheStatus
        return getTelemetryReadiness()
      }
      policyLoaded = true
      const store = getTelemetryStore()
      if (store.isAvailable) {
        const authScope = await store.hydrateAuthoritativeScope().catch(() => null)
        if (authScope) {
          await publishTelemetryScopeEpoch(
            enrichScopeEpochWithPolicy({
              scopeRef: authScope.scopeRef,
              enrollmentGeneration: authScope.enrollmentGeneration,
              switching: authScope.switching,
              actorEpoch: authScope.actorEpoch,
            }),
          )
        }
      }
      await getRuntimeWorkflowRegistry().hydrate()
      initializedAt = Date.now()
      initState = localPermissions.enabled ? 'ready' : 'disabled'
      lastInitErrorCode = resolved.status === 'last_known_good' ? resolved.errorCode : undefined
      if (sharedScheduler) {
        await refreshTelemetrySchedulerConfig().catch(() => undefined)
      }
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
      isInitialized: () => isCollectionReady(),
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
  localConfigStatus = 'loaded'
  policyLoaded = true
  policyCacheStatus = 'loaded'
}

export function ensureTelemetryLifecycleObserver(): () => void {
  if (lifecycleObserverUnsub) return lifecycleObserverUnsub
  const observer = createTelemetryWorkflowObserver({
    emit: event => emitTelemetryEvent(event),
    getPolicyRevision: () => getTelemetryPolicyManager().current().revision,
    isWorkflowEnabled: workflowId => {
      if (!localPermissions.enabled || !localPermissions.collectionEnabled) return false
      const policy = getTelemetryPolicyManager().current()
      if (!policy.collection.enabled) return false
      const ov = policy.workflowOverrides?.[workflowId]
      return ov?.enabled !== false
    },
    onTrackDownloadReceipt: receipt => {
      if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
        try {
          const maybePromise = chrome.runtime.sendMessage({
            channel: 'patmail-telemetry',
            action: 'track-download-receipt',
            receipt,
          })
          void Promise.resolve(maybePromise).catch(() => undefined)
        } catch {
          // Offline-first isolation: never disrupt workflow execution.
        }
      }
    },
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
  localConfigStatus = 'uninitialized'
  localConfigRevision = 0
  policyLoaded = false
  policyCacheStatus = 'uninitialized'
  initState = 'uninitialized'
  initializedAt = undefined
  lastInitErrorCode = undefined
  bootstrapPromise = null
  configWatchRegistered = false
  lastReportedCatalogRevision = ''
  lastSyncedConnectionContext = null
  lastActorIdentityKey = null
  lastActorSwitchAtMs = 0
  identityFlushInflight = null
  cachedOrganizationId = null
  cachedEasyOrigin = null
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

export function getTelemetryIdentityManager(): TelemetryIdentityManager {
  if (!sharedIdentityManager) {
    const store = getTelemetryStore()
    sharedIdentityManager = new TelemetryIdentityManager({
      getOrganizationId: () => cachedOrganizationId,
      departmentResolver: new DepartmentResolver({
        fetcher: createEasyDirectoryFetcher(() => cachedEasyOrigin),
      }),
      storage: {
        getBinding: key => store.getIdentityBinding<LocalIdentityBindingRecord>(key),
        saveBinding: record => store.saveIdentityBinding(record),
        enqueueObservation: (obs: IdentityObservationPayload) => store.enqueueIdentityObservation(obs),
      },
    })
    registerIdentitySnapshotProvider(() => sharedIdentityManager?.captureRunIdentitySnapshot())
  }
  return sharedIdentityManager
}

export function flushPendingTelemetryIdentity(): Promise<void> {
  if (identityFlushInflight) return identityFlushInflight
  identityFlushInflight = (async () => {
    try {
      const perms = await getEffectiveTelemetryPermissions()
      if (!perms.canUpload) return
      await refreshTelemetrySchedulerConfig()
      await getTelemetryScheduler().flushIdentityOutbox()
    } catch {
      // Offline-first invariant: identity flush failure must never disrupt business execution.
    } finally {
      identityFlushInflight = null
    }
  })()
  return identityFlushInflight
}

export async function syncTelemetryIdentityFromConnection(ctx: EasyConnectionContext): Promise<void> {
  try {
    const prevActor = readCurrentActorInfo()
    const nextKey =
      ctx.sessionStatus === 'authenticated' && ctx.operatorId
        ? `${ctx.easyOrigin || ''}|${ctx.operatorId}`
        : ctx.sessionStatus === 'expired' || ctx.sessionStatus === 'unauthenticated'
          ? '__unauthenticated__'
          : null
    if (nextKey !== null) {
      const actorChanged = lastActorIdentityKey !== null && lastActorIdentityKey !== nextKey
      if (actorChanged) {
        const priorScope = sharedStore?.getAuthoritativeScopeSnapshot()
        if (priorScope && prevActor) {
          recordActorSnapshotForEpoch(priorScope.actorEpoch, prevActor)
        }
        lastActorSwitchAtMs = Date.now()
        await getTelemetryStore().bumpActorEpoch().catch(() => undefined)
      }
      lastActorIdentityKey = nextKey
    }
    lastSyncedConnectionContext = ctx
    if (ctx.easyOrigin) cachedEasyOrigin = ctx.easyOrigin
    if (ctx.sessionStatus !== 'authenticated') {
      await getTelemetryIdentityManager().onConnectionUpdated(ctx, { directDeptId: ctx.deptId })
      return
    }
    if (!cachedOrganizationId) {
      const cfg = await loadTelemetryConfig()
      if (cfg.organizationId) cachedOrganizationId = cfg.organizationId
    }
    await getTelemetryIdentityManager().onConnectionUpdated(ctx, { directDeptId: ctx.deptId })
    const curScope = sharedStore?.getAuthoritativeScopeSnapshot()
    const nextActor = readCurrentActorInfo()
    if (curScope && nextActor) {
      recordActorSnapshotForEpoch(curScope.actorEpoch, nextActor)
    }
    void flushPendingTelemetryIdentity()
  } catch {
    // Offline-first invariant: identity resolution failure must never break business execution.
  }
}

export function stopTelemetryForOrgSwitch(): void {
  try {
    sharedStore?.beginOrgSwitch()
  } catch {
    // ignore
  }
  try {
    sharedScheduler?.abortActiveSync('org_changed')
  } catch {
    // ignore
  }
  actorEpochSnapshots.clear()
  sharedIdentityManager?.resetForTests()
  lastSyncedConnectionContext = null
  lastActorIdentityKey = null
  lastActorSwitchAtMs = 0
  identityFlushInflight = null
  cachedOrganizationId = null
}

export function getTelemetryStore(): TelemetryOutboxStore {
  if (!sharedStore) {
    sharedStore = new TelemetryOutboxStore({
      release: resolveRelease(),
      getOrganizationId: () => cachedOrganizationId,
      onScopeEpochChanged: epoch => {
        void publishTelemetryScopeEpoch(enrichScopeEpochWithPolicy(epoch))
      },
      getCatalogRef: () => {
        const meta = getBundledMeasurementCatalogIdentity(resolveRelease().extensionVersion)
        return {
          schemaVersion: meta.schemaVersion,
          catalogVersion: meta.catalogVersion,
          catalogDigest: meta.catalogDigest,
          extensionVersion: meta.extensionVersion,
        }
      },
    })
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
    getTelemetryIdentityManager()
    const mirror = getTelemetryNativeMirror()
    sharedClient = new TelemetryClient({
      store: getTelemetryStore(),
      source,
      release: resolveRelease(),
      collectionGate: getTelemetryCollectionGate(),
      desktopMirrorStatus: () => mirror.isAvailable,
      getDefaultActor: () => {
        const snap = sharedIdentityManager?.captureRunIdentitySnapshot()
        if (!snap) return undefined
        return {
          ...(snap.sourceSystemId ? { sourceSystemId: snap.sourceSystemId } : {}),
          ...(snap.subjectRef ? { subjectRef: snap.subjectRef } : {}),
          ...(snap.bindingVersion !== undefined ? { bindingVersion: snap.bindingVersion } : {}),
          ...(snap.departmentObservationRef ? { departmentObservationRef: snap.departmentObservationRef } : {}),
          attributionState: snap.state,
        }
      },
      getCatalogBinding: () => {
        try {
          const meta = getBundledMeasurementCatalogIdentity(resolveRelease().extensionVersion)
          return {
            state: 'known',
            ref: {
              schemaVersion: meta.schemaVersion,
              catalogVersion: meta.catalogVersion,
              catalogDigest: meta.catalogDigest,
              extensionVersion: meta.extensionVersion,
            },
            capturedAtMs: Date.now(),
          }
        } catch {
          return {
            state: 'capture_unavailable',
            reason: 'bundled_catalog_identity_error',
            capturedAtMs: Date.now(),
          }
        }
      },
      onEventPersisted: () => {
        if (!isDataPlaneReady() || !localPermissions.enabled || !localPermissions.nativeMirrorEnabled) return
        if (mirrorTimer !== null) return
        mirrorTimer = setTimeout(() => {
          mirrorTimer = null
          if (!isDataPlaneReady() || !localPermissions.enabled || !localPermissions.nativeMirrorEnabled) return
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
      policy: { enabled: false },
      getAuthToken: () => loadTelemetryCredential(),
      getCatalogIdentity: () => getBundledMeasurementCatalogIdentity(resolveRelease().extensionVersion),
      requireCatalogIdentity: true,
      enableSessionReceipt: true,
      canUpload: async () => {
        const cfg = await loadTelemetryConfig()
        if (localConfigStatus !== 'invalid' && localConfigStatus !== 'storage_unavailable') {
          applyLocalConfig(cfg)
        }
        const remote = getTelemetryPolicyManager().current()
        const perms = computeEffectivePermissions({
          initialized: isControlPlaneReady(),
          policyInitialized: isDataPlaneReady(),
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
      const authScope = sharedStore?.getAuthoritativeScopeSnapshot()
      if (authScope) {
        void publishTelemetryScopeEpoch(
          enrichScopeEpochWithPolicy({
            scopeRef: authScope.scopeRef,
            enrollmentGeneration: authScope.enrollmentGeneration,
            switching: authScope.switching,
            actorEpoch: authScope.actorEpoch,
          }),
        )
      }
    })
    void sharedPolicyManager
      .hydrate()
      .then(() => {
        const status = sharedPolicyManager?.getCacheStatus() ?? 'uninitialized'
        if (!policyLoaded && status !== 'invalid' && status !== 'storage_unavailable') {
          policyCacheStatus = status
          policyLoaded = true
        }
        if (sharedScheduler) {
          void refreshTelemetrySchedulerConfig().catch(() => undefined)
        }
      })
      .catch(() => undefined)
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
    initialized: isControlPlaneReady(),
    policyInitialized: isDataPlaneReady(),
    local: localPermissions,
    remote,
    endpointConfigured: Boolean(cfg.syncPolicy.endpointUrl),
    serverBaseUrlConfigured: Boolean(cfg.serverBaseUrl),
    hasAuthToken: true,
  })
  if (!perms.canUpload) {
    scheduler.abortActiveSync('permission_revoked')
  }
  scheduler.updatePolicy(
    {
      ...cfg.syncPolicy,
      ...policyPatch,
      enabled: perms.canUpload,
      endpointUrl: cfg.syncPolicy.endpointUrl,
    },
    {
      policyId: remote.policyId,
      policyRevision: remote.revision,
    }
  )
}

export async function reportWorkflowCatalogIfChanged(): Promise<boolean> {
  const perms = await getEffectiveTelemetryPermissions()
  // R203: Strictly gate catalog reporting behind unified canReportCatalog permission.
  if (!perms.canReportCatalog) return false
  const cfg = await loadTelemetryConfig()
  const token = await loadTelemetryCredential()
  if (!cfg.serverBaseUrl || !token) return false
  const runtimeRegistry = getRuntimeWorkflowRegistry()
  await runtimeRegistry.hydrate()
  if (!runtimeRegistry.isHydrated()) return false
  const summary = buildWorkflowCatalogSummary(runtimeRegistry.getSnapshot().registry, resolveRelease().extensionVersion)
  if (summary.catalogRevision === lastReportedCatalogRevision) return false
  // Re-check immediately before network send in case permissions flipped while hydrating.
  const latestPerms = await getEffectiveTelemetryPermissions()
  if (!latestPerms.canReportCatalog) return false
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

export type TelemetryHealthState =
  | 'HEALTHY'
  | 'OFFLINE'
  | 'WAITING_FOR_WINDOW'
  | 'SYNC_DISABLED'
  | 'COLLECTION_DISABLED'
  | 'AUTH_REQUIRED'
  | 'CATALOG_MISMATCH'
  | 'CATALOG_IDENTITY_UNAVAILABLE'
  | 'PENDING_RECLASSIFICATION'
  | 'STORAGE_PRESSURE'
  | 'DEGRADED'

export interface TelemetryRuntimeHealthSnapshot {
  runtimeState: TelemetryHealthState
  localCollectionEnabled: boolean
  effectiveCollectionEnabled: boolean
  effectiveUploadEnabled: boolean
  activePolicyRevision: number
  activeCatalogVersion: string
  activeCatalogDigestPrefix: string
  serverCatalogVersion?: string
  serverCatalogDigestPrefix?: string
  catalogCompatibility: string
  pendingEventCount: number
  uploadingEventCount: number
  acknowledgedEventCount: number
  quarantinedEventCount: number
  recoverableQuarantinedCount: number
  knownCatalogCount: number
  legacyUnknownCount: number
  captureUnavailableCount: number
  invalidCatalogReferenceCount: number
  oldestPendingAt?: string
  lastSuccessfulSyncAt?: string
  lastSyncAttemptAt?: string
  nextScheduledSyncAt?: string
  lastSyncErrorCode?: string
  lastReceiptRecoveryAt?: string
}

export async function getTelemetryHealthSnapshot(): Promise<TelemetryRuntimeHealthSnapshot> {
  const perms = await getEffectiveTelemetryPermissions()
  const store = getTelemetryStore()
  const counts = await store.getCounts()
  const syncState = await store.getSyncState()
  const storageHealth = await store.getStorageHealth()
  const recoverableQuarantinedCount = await store.countRecoverableQuarantined()
  const catalogMeta = getBundledMeasurementCatalogIdentity(resolveRelease().extensionVersion)
  const serverDigest = syncState.lastServerCatalogDigest
  const catalogMismatch =
    Boolean(serverDigest && serverDigest !== catalogMeta.catalogDigest) ||
    syncState.lastCatalogStatus === 'client_ahead' ||
    syncState.lastCatalogStatus === 'digest_mismatch'

  let runtimeState: TelemetryHealthState = 'HEALTHY'
  if (initState === 'degraded') runtimeState = 'DEGRADED'
  else if (syncState.catalogIdentityUnavailable) runtimeState = 'CATALOG_IDENTITY_UNAVAILABLE'
  else if (!perms.canCollect) runtimeState = 'COLLECTION_DISABLED'
  else if (syncState.authPaused) runtimeState = 'AUTH_REQUIRED'
  else if (!perms.canUpload) runtimeState = 'SYNC_DISABLED'
  else if (storageHealth.dataGapDetected) runtimeState = 'STORAGE_PRESSURE'
  else if (catalogMismatch) runtimeState = 'CATALOG_MISMATCH'
  else if (recoverableQuarantinedCount > 0) runtimeState = 'PENDING_RECLASSIFICATION'
  else if (syncState.consecutiveFailures > 0) runtimeState = 'OFFLINE'
  else if (counts.pendingCount > 0) runtimeState = 'WAITING_FOR_WINDOW'

  return {
    runtimeState,
    localCollectionEnabled: Boolean(localPermissions.enabled && localPermissions.collectionEnabled),
    effectiveCollectionEnabled: perms.canCollect,
    effectiveUploadEnabled: perms.canUpload,
    activePolicyRevision: getTelemetryPolicyManager().current().revision,
    activeCatalogVersion: catalogMeta.catalogVersion,
    activeCatalogDigestPrefix: catalogMeta.catalogDigest.slice(0, 12),
    ...(syncState.lastServerCatalogVersion ? { serverCatalogVersion: syncState.lastServerCatalogVersion } : {}),
    ...(serverDigest ? { serverCatalogDigestPrefix: serverDigest.slice(0, 12) } : {}),
    catalogCompatibility: syncState.lastCatalogStatus || (catalogMismatch ? 'mismatch' : 'unknown'),
    pendingEventCount: counts.pendingCount,
    uploadingEventCount: counts.inFlightCount,
    acknowledgedEventCount: counts.acknowledgedCount,
    quarantinedEventCount: counts.quarantinedCount,
    recoverableQuarantinedCount,
    knownCatalogCount: counts.knownCatalogCount,
    legacyUnknownCount: counts.legacyUnknownCount,
    captureUnavailableCount: counts.captureUnavailableCount,
    invalidCatalogReferenceCount: counts.invalidCatalogReferenceCount,
    ...(counts.oldestPendingAtMs ? { oldestPendingAt: new Date(counts.oldestPendingAtMs).toISOString() } : {}),
    ...(syncState.lastSuccessfulSyncAtMs ? { lastSuccessfulSyncAt: new Date(syncState.lastSuccessfulSyncAtMs).toISOString() } : {}),
    ...(syncState.lastSyncAttemptAtMs ? { lastSyncAttemptAt: new Date(syncState.lastSyncAttemptAtMs).toISOString() } : {}),
    ...(syncState.nextScheduledSyncAtMs ? { nextScheduledSyncAt: new Date(syncState.nextScheduledSyncAtMs).toISOString() } : {}),
    ...(syncState.lastSyncErrorCode ? { lastSyncErrorCode: syncState.lastSyncErrorCode } : {}),
    ...(syncState.lastReceiptRecoveryAtMs ? { lastReceiptRecoveryAt: new Date(syncState.lastReceiptRecoveryAtMs).toISOString() } : {}),
  }
}

export function isNetworkTelemetryEnabled(): boolean {
  const policy = getTelemetryPolicyManager().current()
  return Boolean(policy.collection.enabled && policy.collection.networkRequests?.enabled !== false)
}

/**
 * Synchronously captures immutable org/generation/actor/policy context at request initiation.
 * Prevents in-flight requests from leaking into a new organization or account after a switch (CR-01).
 */
export function captureNetworkObservationSnapshot(
  baseCtx?: NetworkCorrelationContext,
): NetworkCorrelationContext {
  const scope = baseCtx?.enrollmentScope ?? (sharedStore?.getActiveEnrollmentScope() ?? undefined)
  const policyRevision = baseCtx?.policyRevision ?? (sharedPolicyManager ? sharedPolicyManager.current().revision : undefined)
  let actor = baseCtx?.actor
  let actorUnresolved = Boolean(baseCtx?.actorUnresolved)
  if (!actor && !actorUnresolved) {
    const snap = sharedIdentityManager?.captureRunIdentitySnapshot()
    if (snap && (snap.subjectRef || snap.sourceSystemId || snap.state === 'resolved' || snap.state === 'pending_mapping' || snap.state === 'confirmed_local')) {
      actor = {
        ...(snap.sourceSystemId ? { sourceSystemId: snap.sourceSystemId } : {}),
        ...(snap.subjectRef ? { subjectRef: snap.subjectRef } : {}),
        ...(snap.bindingVersion !== undefined ? { bindingVersion: snap.bindingVersion } : {}),
        ...(snap.departmentObservationRef ? { departmentObservationRef: snap.departmentObservationRef } : {}),
        attributionState: snap.state,
      }
    } else if (!baseCtx?.runId) {
      actorUnresolved = true
    }
  }
  return {
    ...(baseCtx ?? {}),
    ...(actor ? { actor: { ...actor } } : {}),
    ...(actorUnresolved && !actor ? { actorUnresolved: true } : {}),
    ...(scope ? { enrollmentScope: { ...scope } } : {}),
    ...(policyRevision !== undefined ? { policyRevision } : {}),
  }
}

export function isBeforeLastOrgSwitch(startedAtMs?: number): boolean {
  if (!sharedStore || startedAtMs === undefined || !Number.isFinite(startedAtMs)) return false
  const switchedAt = sharedStore.getLastOrgSwitchAtMs()
  return switchedAt > 0 && startedAtMs < switchedAt
}

export function isBeforeLastActorSwitch(startedAtMs?: number): boolean {
  if (lastActorSwitchAtMs <= 0 || startedAtMs === undefined || !Number.isFinite(startedAtMs)) return false
  return startedAtMs < lastActorSwitchAtMs
}

export function resolveCanonicalWorkflowId(rawId?: string): string | undefined {
  if (!rawId) return undefined
  const workflows = getRuntimeWorkflowRegistry().getSnapshot().workflows
  const trimmed = rawId.trim()
  if (!trimmed) return undefined
  const readMetricWorkflowId = (item: unknown): string | undefined => {
    if (!item || typeof item !== 'object') return undefined
    const val = (item as { workflowId?: unknown }).workflowId
    return typeof val === 'string' && val.trim() ? val.trim() : undefined
  }
  for (const wf of workflows) {
    if (wf.metadata.id === trimmed) return wf.metadata.id
    const metrics = wf.metadata.measurement?.metrics as unknown
    if (Array.isArray(metrics)) {
      for (const m of metrics) {
        const mwId = readMetricWorkflowId(m)
        if (mwId === trimmed) return mwId
      }
    }
  }
  const norm = trimmed.toLowerCase().replace(/[^a-z0-9]/g, '')
  if (!norm) return trimmed
  for (const wf of workflows) {
    if (String(wf.metadata.id).toLowerCase().replace(/[^a-z0-9]/g, '') === norm) {
      return wf.metadata.id
    }
    const metrics = wf.metadata.measurement?.metrics as unknown
    if (Array.isArray(metrics)) {
      for (const m of metrics) {
        const mwId = readMetricWorkflowId(m)
        if (mwId && mwId.toLowerCase().replace(/[^a-z0-9]/g, '') === norm) {
          return mwId
        }
      }
    }
  }
  for (const wf of workflows) {
    const aliases = wf.metadata.aliases
    if (Array.isArray(aliases)) {
      for (const alias of aliases) {
        if (String(alias).toLowerCase().replace(/[^a-z0-9]/g, '') === norm) {
          return wf.metadata.id
        }
      }
    }
  }
  return trimmed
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

import type { TelemetryPolicyV1 } from '../policy/contracts'

export type TelemetryInitializationState =
  | 'uninitialized'
  | 'initializing'
  | 'ready'
  | 'degraded'
  | 'disabled'

export type TelemetryCacheLoadStatus =
  | 'uninitialized'
  | 'loaded'
  | 'first_install'
  | 'last_known_good'
  | 'empty'
  | 'invalid'
  | 'storage_unavailable'

export interface TelemetryRuntimeReadiness {
  readonly state: TelemetryInitializationState
  readonly localConfigLoaded: boolean
  readonly policyLoaded: boolean
  readonly registryLoaded: boolean
  readonly localConfigStatus?: TelemetryCacheLoadStatus
  readonly policyCacheStatus?: TelemetryCacheLoadStatus
  readonly registryStatus?: 'uninitialized' | 'ready' | 'degraded'
  readonly collectionReadiness?: 'ready' | 'blocked'
  readonly networkReadiness?: 'ready' | 'blocked'
  readonly localConfigRevision: number
  readonly policyRevision: number
  readonly registryRevision: number
  readonly observerCount: number
  readonly initializedAt?: number
  readonly lastErrorCode?: string
}

export interface LocalTelemetryPermissions {
  readonly enabled: boolean
  readonly collectionEnabled: boolean
  readonly syncEnabled: boolean
  readonly controlPlaneEnabled: boolean
  readonly nativeMirrorEnabled: boolean
}

export interface EffectiveTelemetryPermissions {
  readonly canCollect: boolean
  readonly canUpload: boolean
  readonly canRefreshPolicy: boolean
  readonly canReportCatalog: boolean
  readonly canSendPolicyAck: boolean
  readonly canAutoEnroll: boolean
  readonly canMirror: boolean
  readonly reasons: readonly string[]
}

export interface EffectivePermissionsInput {
  readonly initialized: boolean
  readonly policyInitialized?: boolean
  readonly local: LocalTelemetryPermissions
  readonly remote: Pick<TelemetryPolicyV1, 'collection' | 'sync'>
  readonly endpointConfigured: boolean
  readonly serverBaseUrlConfigured: boolean
  readonly hasAuthToken: boolean
}

/**
 * Single authoritative pure function computing effective telemetry permissions.
 *
 * Invariants (R101, R102, R103, R201–R204):
 * - Uninitialized runtime fails closed (no ordinary collection, upload, or control plane traffic).
 * - Local master switch `local.enabled === false` overrides ALL remote settings.
 * - Remote policy can only further restrict locally granted permissions, never widen them.
 */
export function computeEffectivePermissions(input: EffectivePermissionsInput): EffectiveTelemetryPermissions {
  const reasons: string[] = []
  if (!input.initialized) {
    reasons.push('uninitialized')
    return Object.freeze({
      canCollect: false,
      canUpload: false,
      canRefreshPolicy: false,
      canReportCatalog: false,
      canSendPolicyAck: false,
      canAutoEnroll: false,
      canMirror: false,
      reasons: Object.freeze(reasons),
    })
  }

  if (!input.local.enabled) {
    reasons.push('local_disabled')
    return Object.freeze({
      canCollect: false,
      canUpload: false,
      canRefreshPolicy: false,
      canReportCatalog: false,
      canSendPolicyAck: false,
      canAutoEnroll: false,
      canMirror: false,
      reasons: Object.freeze(reasons),
    })
  }

  const dataPlaneReady = input.policyInitialized ?? input.initialized
  if (!dataPlaneReady) reasons.push('policy_uninitialized')

  const canCollect = dataPlaneReady && input.local.collectionEnabled && input.remote.collection.enabled
  if (!input.local.collectionEnabled) reasons.push('local_collection_disabled')
  if (!input.remote.collection.enabled) reasons.push('remote_collection_disabled')

  const canUpload = dataPlaneReady && input.local.syncEnabled && input.remote.sync.enabled && input.endpointConfigured
  if (!input.local.syncEnabled) reasons.push('local_sync_disabled')
  if (!input.remote.sync.enabled) reasons.push('remote_sync_disabled')
  if (!input.endpointConfigured) reasons.push('endpoint_unconfigured')

  const canAutoEnroll = input.local.controlPlaneEnabled && input.serverBaseUrlConfigured
  const canControlPlane = canAutoEnroll && input.hasAuthToken
  if (!input.local.controlPlaneEnabled) reasons.push('local_control_plane_disabled')
  if (!input.serverBaseUrlConfigured) reasons.push('server_url_unconfigured')
  if (!input.hasAuthToken) reasons.push('missing_auth_token')

  const canMirror = dataPlaneReady && input.local.nativeMirrorEnabled
  if (!input.local.nativeMirrorEnabled) reasons.push('local_mirror_disabled')

  return Object.freeze({
    canCollect,
    canUpload,
    canRefreshPolicy: canControlPlane,
    canReportCatalog: canControlPlane,
    canSendPolicyAck: canControlPlane,
    canAutoEnroll,
    canMirror,
    reasons: Object.freeze(reasons),
  })
}

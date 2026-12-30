import {
  TELEMETRY_CONFIG_STORAGE_KEY,
  TELEMETRY_CREDENTIAL_STORAGE_KEY,
} from '../contracts/storage-keys'
import {
  DEFAULT_TELEMETRY_SYNC_POLICY,
  type TelemetrySyncPolicy,
} from '../contracts/events'

export { TELEMETRY_CONFIG_STORAGE_KEY, TELEMETRY_CREDENTIAL_STORAGE_KEY }

export type EnrollmentStatus =
  | 'unenrolled'
  | 'enrolling'
  | 'enrolled'
  | 'expired'
  | 'revoked'
  | 'blocked'

export interface TelemetryInstallationConfig {
  schemaVersion: 1
  enabled: boolean
  collectionEnabled?: boolean
  syncEnabled?: boolean
  controlPlaneEnabled?: boolean
  nativeMirrorEnabled?: boolean
  serverBaseUrl: string
  installationId: string
  enrollmentStatus: EnrollmentStatus
  organizationId?: string
  departmentId?: string
  credentialRef?: string
  syncPolicy: TelemetrySyncPolicy
  configRevision: number
  lastUpdatedAt: string
}

/**
 * Never hardcode a public plaintext HTTP telemetry server URL in production builds (R03).
 * Configure an HTTPS endpoint via build-time VITE_TELEMETRY_SERVER_URL, deployment policy, or extension settings.
 */
export function resolveDefaultTelemetryServerUrl(rawEnv?: string, options?: { allowInsecureHttp?: boolean }): string {
  const candidate = typeof rawEnv === 'string' ? rawEnv : ''
  return normalizeServerBaseUrl(candidate, options)
}

function readBuildTimeAllowInsecureHttp(): boolean {
  try {
    if (import.meta.env.MODE === 'test') return false
    return import.meta.env.VITE_TELEMETRY_ALLOW_INSECURE_HTTP === 'true'
  } catch {
    return false
  }
}

function readBuildTimeTelemetryServerUrl(allowInsecureHttp: boolean): string {
  try {
    if (import.meta.env.MODE === 'test') return ''
    return resolveDefaultTelemetryServerUrl(import.meta.env.VITE_TELEMETRY_SERVER_URL as string | undefined, {
      allowInsecureHttp,
    })
  } catch {
    return ''
  }
}

function readBuildTimeFallbackTelemetryServerUrl(allowInsecureHttp: boolean): string {
  try {
    if (import.meta.env.MODE === 'test') return ''
    return resolveDefaultTelemetryServerUrl(import.meta.env.VITE_TELEMETRY_FALLBACK_SERVER_URL as string | undefined, {
      allowInsecureHttp,
    })
  } catch {
    return ''
  }
}

const BUILD_TIME_ALLOW_INSECURE_HTTP = readBuildTimeAllowInsecureHttp()
export const DEFAULT_TELEMETRY_SERVER_URL = readBuildTimeTelemetryServerUrl(BUILD_TIME_ALLOW_INSECURE_HTTP)
export const DEFAULT_TELEMETRY_FALLBACK_SERVER_URL = readBuildTimeFallbackTelemetryServerUrl(BUILD_TIME_ALLOW_INSECURE_HTTP)
const BUILD_TIME_ALLOWED_HTTP_ORIGINS: ReadonlySet<string> = (() => {
  const origins = new Set<string>()
  if (!BUILD_TIME_ALLOW_INSECURE_HTTP) return origins
  for (const url of [DEFAULT_TELEMETRY_SERVER_URL, DEFAULT_TELEMETRY_FALLBACK_SERVER_URL]) {
    if (!url.startsWith('http://')) continue
    try {
      origins.add(new URL(url).origin)
    } catch {
      /* ignore invalid */
    }
  }
  return origins
})()

let memoryConfig: TelemetryInstallationConfig | null = null
let memoryCredential: string | null = null
let configSeq = 0

function createDefaultConfig(installationId = ''): TelemetryInstallationConfig {
  return {
    schemaVersion: 1,
    enabled: true,
    serverBaseUrl: DEFAULT_TELEMETRY_SERVER_URL,
    installationId,
    enrollmentStatus: 'unenrolled',
    syncPolicy: {
      ...DEFAULT_TELEMETRY_SYNC_POLICY,
      endpointUrl: buildBatchEndpoint(DEFAULT_TELEMETRY_SERVER_URL),
    },
    configRevision: 1,
    lastUpdatedAt: new Date().toISOString(),
  }
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase()
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]'
}

export function normalizeServerBaseUrl(raw: string, options?: { allowInsecureHttp?: boolean }): string {
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed) return ''
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'https:') {
      return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '')
    }
    if (
      parsed.protocol === 'http:' &&
      (isLoopbackHost(parsed.hostname) ||
        options?.allowInsecureHttp === true ||
        (options?.allowInsecureHttp !== false && BUILD_TIME_ALLOWED_HTTP_ORIGINS.has(parsed.origin)))
    ) {
      return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '')
    }
    return ''
  } catch {
    return ''
  }
}

export function buildBatchEndpoint(serverBaseUrl: string): string {
  const normalized = normalizeServerBaseUrl(serverBaseUrl)
  if (!normalized) return ''
  return normalized.endsWith('/api/v1/telemetry/events/batch')
    ? normalized
    : `${normalized}/api/v1/telemetry/events/batch`
}

function hasChromeStorage(): boolean {
  return typeof chrome !== 'undefined' && typeof chrome.storage?.local?.get === 'function'
}

export type ConfigLoadResult =
  | { status: 'loaded'; config: TelemetryInstallationConfig }
  | { status: 'first_install'; config: TelemetryInstallationConfig }
  | { status: 'last_known_good'; config: TelemetryInstallationConfig; errorCode: string }
  | { status: 'invalid'; errorCode: string }
  | { status: 'storage_unavailable'; errorCode: string }

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key)
}

function isStrictOptionalBool(value: unknown): boolean {
  return value === undefined || typeof value === 'boolean'
}

export async function resolveTelemetryConfig(fallbackInstallationId = ''): Promise<ConfigLoadResult> {
  const startedSeq = configSeq
  if (!hasChromeStorage()) {
    if (!memoryConfig) {
      memoryConfig = createDefaultConfig(fallbackInstallationId)
    }
    return { status: 'first_install', config: { ...memoryConfig, syncPolicy: { ...memoryConfig.syncPolicy } } }
  }

  try {
    const data = await chrome.storage.local.get(TELEMETRY_CONFIG_STORAGE_KEY)
    if (startedSeq !== configSeq && memoryConfig) {
      // A newer saveTelemetryConfig() completed while storage read was in flight (T102-A010).
      return { status: 'loaded', config: { ...memoryConfig, syncPolicy: { ...memoryConfig.syncPolicy } } }
    }
    if (!data || typeof data !== 'object' || !hasOwn(data, TELEMETRY_CONFIG_STORAGE_KEY) || data[TELEMETRY_CONFIG_STORAGE_KEY] === undefined) {
      if (memoryConfig) {
        return { status: 'loaded', config: { ...memoryConfig, syncPolicy: { ...memoryConfig.syncPolicy } } }
      }
      const created = createDefaultConfig(fallbackInstallationId)
      memoryConfig = created
      return { status: 'first_install', config: { ...created, syncPolicy: { ...created.syncPolicy } } }
    }

    const raw = data[TELEMETRY_CONFIG_STORAGE_KEY] as Record<string, unknown> | null
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { status: 'invalid', errorCode: 'config_not_object' }
    }
    if (raw.schemaVersion !== 1) {
      return { status: 'invalid', errorCode: 'unsupported_schema_version' }
    }
    const rawSyncPolicy = raw.syncPolicy
    if (rawSyncPolicy !== undefined && (!rawSyncPolicy || typeof rawSyncPolicy !== 'object' || Array.isArray(rawSyncPolicy))) {
      return { status: 'invalid', errorCode: 'invalid_sync_policy' }
    }
    const syncPolicyObj = (rawSyncPolicy ?? {}) as Record<string, unknown>
    if (
      !isStrictOptionalBool(raw.enabled) ||
      !isStrictOptionalBool(raw.collectionEnabled) ||
      !isStrictOptionalBool(raw.syncEnabled) ||
      !isStrictOptionalBool(raw.controlPlaneEnabled) ||
      !isStrictOptionalBool(raw.nativeMirrorEnabled) ||
      !isStrictOptionalBool(syncPolicyObj.enabled)
    ) {
      return { status: 'invalid', errorCode: 'invalid_permission_boolean' }
    }

    const legacyEnabled = raw.enabled === undefined ? undefined : (raw.enabled as boolean)
    const legacySyncEnabled = syncPolicyObj.enabled === undefined ? undefined : (syncPolicyObj.enabled as boolean)
    const effectiveEnabled = legacyEnabled ?? legacySyncEnabled ?? true
    // R204: Preserve legacy V1 syncPolicy.enabled === false during migration; never widen to true!
    const effectiveSyncEnabled =
      raw.syncEnabled !== undefined
        ? (raw.syncEnabled as boolean)
        : legacySyncEnabled !== undefined
          ? legacySyncEnabled
          : true
    const effectiveCollectionEnabled = raw.collectionEnabled !== undefined ? (raw.collectionEnabled as boolean) : true
    const effectiveControlPlaneEnabled = raw.controlPlaneEnabled !== undefined ? (raw.controlPlaneEnabled as boolean) : true
    const effectiveNativeMirrorEnabled = raw.nativeMirrorEnabled !== undefined ? (raw.nativeMirrorEnabled as boolean) : true

    const rawUrl = typeof raw.serverBaseUrl === 'string' ? raw.serverBaseUrl : ''
    const normalizedUrl =
      normalizeServerBaseUrl(rawUrl) || (effectiveEnabled && DEFAULT_TELEMETRY_SERVER_URL ? DEFAULT_TELEMETRY_SERVER_URL : '')
    const typedRaw = raw as Partial<TelemetryInstallationConfig>
    const merged: TelemetryInstallationConfig = {
      ...createDefaultConfig(fallbackInstallationId),
      ...typedRaw,
      schemaVersion: 1,
      enabled: effectiveEnabled,
      collectionEnabled: effectiveCollectionEnabled,
      syncEnabled: effectiveSyncEnabled,
      controlPlaneEnabled: effectiveControlPlaneEnabled,
      nativeMirrorEnabled: effectiveNativeMirrorEnabled,
      serverBaseUrl: normalizedUrl,
      syncPolicy: {
        ...DEFAULT_TELEMETRY_SYNC_POLICY,
        ...(typedRaw.syncPolicy ?? {}),
        enabled: effectiveEnabled && effectiveSyncEnabled,
        endpointUrl: buildBatchEndpoint(normalizedUrl),
      },
    }
    memoryConfig = merged
    return { status: 'loaded', config: { ...merged, syncPolicy: { ...merged.syncPolicy } } }
  } catch (err) {
    const errorCode = err instanceof Error ? err.message.slice(0, 64) : 'storage_read_failed'
    if (memoryConfig) {
      return {
        status: 'last_known_good',
        config: { ...memoryConfig, syncPolicy: { ...memoryConfig.syncPolicy } },
        errorCode,
      }
    }
    // R201: NEVER invent or persist a default enabled:true config on storage failure.
    return { status: 'storage_unavailable', errorCode }
  }
}

export async function loadTelemetryConfig(fallbackInstallationId = ''): Promise<TelemetryInstallationConfig> {
  const result = await resolveTelemetryConfig(fallbackInstallationId)
  if (result.status === 'loaded' || result.status === 'first_install' || result.status === 'last_known_good') {
    return result.config
  }
  // Safe fail-closed fallback for legacy callers when config cannot be trusted.
  return {
    ...createDefaultConfig(fallbackInstallationId),
    enabled: false,
    collectionEnabled: false,
    syncEnabled: false,
    controlPlaneEnabled: false,
    nativeMirrorEnabled: false,
    syncPolicy: {
      ...DEFAULT_TELEMETRY_SYNC_POLICY,
      enabled: false,
      endpointUrl: '',
    },
  }
}

export async function saveTelemetryConfig(
  patch: Partial<Omit<TelemetryInstallationConfig, 'schemaVersion' | 'configRevision' | 'lastUpdatedAt'>>
): Promise<TelemetryInstallationConfig> {
  const resolved = await resolveTelemetryConfig(patch.installationId)
  const current =
    resolved.status === 'loaded' || resolved.status === 'first_install' || resolved.status === 'last_known_good'
      ? resolved.config
      : {
          ...createDefaultConfig(patch.installationId),
          enabled: false,
          collectionEnabled: false,
          syncEnabled: false,
          controlPlaneEnabled: false,
          nativeMirrorEnabled: false,
        }
  configSeq += 1
  const serverBaseUrl =
    patch.serverBaseUrl !== undefined ? normalizeServerBaseUrl(patch.serverBaseUrl) : current.serverBaseUrl
  const originChanged =
    Boolean(current.serverBaseUrl) &&
    patch.serverBaseUrl !== undefined &&
    serverBaseUrl !== current.serverBaseUrl
  if (originChanged) {
    // Never send old server's credential to a different telemetry server origin (Phase 9E).
    await saveTelemetryCredential(null)
  }
  // R204: Modifying syncPolicy.enabled or syncEnabled MUST NOT overwrite master `enabled` or `collectionEnabled`.
  const effectiveEnabled = typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled
  const effectiveCollectionEnabled =
    typeof patch.collectionEnabled === 'boolean' ? patch.collectionEnabled : current.collectionEnabled ?? true
  const effectiveSyncEnabled =
    typeof patch.syncEnabled === 'boolean'
      ? patch.syncEnabled
      : typeof patch.syncPolicy?.enabled === 'boolean'
        ? patch.syncPolicy.enabled
        : current.syncEnabled ?? current.syncPolicy.enabled
  const effectiveControlPlaneEnabled =
    typeof patch.controlPlaneEnabled === 'boolean' ? patch.controlPlaneEnabled : current.controlPlaneEnabled ?? true
  const effectiveNativeMirrorEnabled =
    typeof patch.nativeMirrorEnabled === 'boolean' ? patch.nativeMirrorEnabled : current.nativeMirrorEnabled ?? true
  const next: TelemetryInstallationConfig = {
    ...current,
    ...patch,
    enabled: effectiveEnabled,
    collectionEnabled: effectiveCollectionEnabled,
    syncEnabled: effectiveSyncEnabled,
    controlPlaneEnabled: effectiveControlPlaneEnabled,
    nativeMirrorEnabled: effectiveNativeMirrorEnabled,
    ...(originChanged
      ? {
          enrollmentStatus: 'unenrolled' as const,
          organizationId: undefined,
          departmentId: undefined,
          credentialRef: undefined,
        }
      : {}),
    serverBaseUrl,
    syncPolicy: {
      ...current.syncPolicy,
      ...(patch.syncPolicy ?? {}),
      enabled: effectiveEnabled && effectiveSyncEnabled,
      endpointUrl: buildBatchEndpoint(serverBaseUrl),
    },
    schemaVersion: 1,
    configRevision: current.configRevision + 1,
    lastUpdatedAt: new Date().toISOString(),
  }
  memoryConfig = next
  if (hasChromeStorage()) {
    try {
      await chrome.storage.local.set({ [TELEMETRY_CONFIG_STORAGE_KEY]: next })
    } catch {
      // Keep memory copy; never break business execution
    }
  }
  return next
}

export async function loadTelemetryCredential(): Promise<string | null> {
  if (hasChromeStorage()) {
    try {
      const data = await chrome.storage.local.get(TELEMETRY_CREDENTIAL_STORAGE_KEY)
      const val = data[TELEMETRY_CREDENTIAL_STORAGE_KEY]
      if (typeof val === 'string' && val.trim().length > 0) {
        memoryCredential = val.trim()
        return memoryCredential
      }
    } catch {
      /* ignore */
    }
  }
  return memoryCredential
}

export async function saveTelemetryCredential(token: string | null): Promise<void> {
  memoryCredential = token ? token.trim() : null
  if (hasChromeStorage()) {
    try {
      if (memoryCredential) {
        await chrome.storage.local.set({ [TELEMETRY_CREDENTIAL_STORAGE_KEY]: memoryCredential })
      } else {
        await chrome.storage.local.remove(TELEMETRY_CREDENTIAL_STORAGE_KEY)
      }
    } catch {
      /* ignore */
    }
  }
}

export function resetTelemetryConfigMemoryForTests(): void {
  memoryConfig = null
  memoryCredential = null
  configSeq = 0
}

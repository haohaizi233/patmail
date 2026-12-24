import {
  DEFAULT_TELEMETRY_SYNC_POLICY,
  type TelemetrySyncPolicy,
} from '../contracts/events'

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

export const TELEMETRY_CONFIG_STORAGE_KEY = 'patmail_telemetry_config_v1'
export const TELEMETRY_CREDENTIAL_STORAGE_KEY = 'patmail_telemetry_cred_v1'
/**
 * Never hardcode a public plaintext HTTP telemetry server URL in production builds (R03).
 * Configure an HTTPS endpoint via deployment policy or extension settings.
 */
export const DEFAULT_TELEMETRY_SERVER_URL = ''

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
    if (parsed.protocol === 'http:' && (isLoopbackHost(parsed.hostname) || options?.allowInsecureHttp === true)) {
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

export async function loadTelemetryConfig(fallbackInstallationId = ''): Promise<TelemetryInstallationConfig> {
  const startedSeq = configSeq
  if (hasChromeStorage()) {
    try {
      const data = await chrome.storage.local.get(TELEMETRY_CONFIG_STORAGE_KEY)
      if (startedSeq !== configSeq && memoryConfig) {
        // A newer saveTelemetryConfig() completed while storage read was in flight (T102-A010).
        return { ...memoryConfig, syncPolicy: { ...memoryConfig.syncPolicy } }
      }
      const raw = data[TELEMETRY_CONFIG_STORAGE_KEY] as Partial<TelemetryInstallationConfig> | undefined
      if (raw && typeof raw === 'object' && raw.schemaVersion === 1) {
        const effectiveEnabled =
          raw.enabled !== undefined ? Boolean(raw.enabled) : raw.syncPolicy?.enabled !== undefined ? Boolean(raw.syncPolicy.enabled) : true
        const normalizedUrl = normalizeServerBaseUrl(typeof raw.serverBaseUrl === 'string' ? raw.serverBaseUrl : '')
        const merged: TelemetryInstallationConfig = {
          ...createDefaultConfig(fallbackInstallationId),
          ...raw,
          enabled: effectiveEnabled,
          ...(raw.collectionEnabled !== undefined ? { collectionEnabled: Boolean(raw.collectionEnabled) } : {}),
          ...(raw.syncEnabled !== undefined ? { syncEnabled: Boolean(raw.syncEnabled) } : {}),
          ...(raw.controlPlaneEnabled !== undefined ? { controlPlaneEnabled: Boolean(raw.controlPlaneEnabled) } : {}),
          ...(raw.nativeMirrorEnabled !== undefined ? { nativeMirrorEnabled: Boolean(raw.nativeMirrorEnabled) } : {}),
          serverBaseUrl: normalizedUrl,
          syncPolicy: {
            ...DEFAULT_TELEMETRY_SYNC_POLICY,
            ...(raw.syncPolicy ?? {}),
            enabled: effectiveEnabled && (raw.syncEnabled !== undefined ? Boolean(raw.syncEnabled) : raw.syncPolicy?.enabled !== undefined ? Boolean(raw.syncPolicy.enabled) : true),
            endpointUrl: buildBatchEndpoint(normalizedUrl),
          },
        }
        memoryConfig = merged
        return merged
      }
    } catch {
      // Fallback to memory state on storage read failure
    }
  }
  if (!memoryConfig) {
    memoryConfig = createDefaultConfig(fallbackInstallationId)
  }
  return { ...memoryConfig, syncPolicy: { ...memoryConfig.syncPolicy } }
}

export async function saveTelemetryConfig(
  patch: Partial<Omit<TelemetryInstallationConfig, 'schemaVersion' | 'configRevision' | 'lastUpdatedAt'>>
): Promise<TelemetryInstallationConfig> {
  const current = await loadTelemetryConfig(patch.installationId)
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
  const effectiveEnabled =
    patch.enabled !== undefined
      ? Boolean(patch.enabled)
      : patch.syncPolicy?.enabled !== undefined
        ? Boolean(patch.syncPolicy.enabled)
        : current.enabled
  const next: TelemetryInstallationConfig = {
    ...current,
    ...patch,
    enabled: effectiveEnabled,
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
      enabled: effectiveEnabled,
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

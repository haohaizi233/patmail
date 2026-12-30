import {
  DEFAULT_TELEMETRY_FALLBACK_SERVER_URL,
  DEFAULT_TELEMETRY_SERVER_URL,
  loadTelemetryConfig,
  TELEMETRY_CONFIG_STORAGE_KEY,
} from '../configuration/config-store'

export interface ExcludedTelemetryOriginsTracker {
  getOrigins(): ReadonlySet<string>
  addOrigin(raw?: string): void
}

/**
 * DRY tracker for telemetry server origins excluded from passive network observation.
 * Automatically stays in sync with `chrome.storage.onChanged` configuration updates.
 */
export function createExcludedTelemetryOriginsTracker(): ExcludedTelemetryOriginsTracker {
  const origins = new Set<string>()
  const addOrigin = (raw?: string): void => {
    if (!raw) return
    try {
      origins.add(new URL(raw).origin.toLowerCase())
    } catch {
      // Ignore invalid URL
    }
  }

  addOrigin(DEFAULT_TELEMETRY_SERVER_URL)
  addOrigin(DEFAULT_TELEMETRY_FALLBACK_SERVER_URL)

  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    void loadTelemetryConfig()
      .then(cfg => addOrigin(cfg.serverBaseUrl))
      .catch(() => undefined)
  }

  if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !(TELEMETRY_CONFIG_STORAGE_KEY in changes)) return
      const next = changes[TELEMETRY_CONFIG_STORAGE_KEY]?.newValue as { serverBaseUrl?: string } | undefined
      addOrigin(next?.serverBaseUrl)
    })
  }

  return {
    getOrigins: () => origins,
    addOrigin,
  }
}

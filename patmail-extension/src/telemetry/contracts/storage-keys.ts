/**
 * Shared chrome.storage.local keys for telemetry configuration, policy, and scope epoch.
 * ZERO runtime imports so content.js (IIFE) stays tiny, cycle-free, and Chrome 108 compatible.
 */

export const TELEMETRY_CONFIG_STORAGE_KEY = 'patmail_telemetry_config_v1'
export const TELEMETRY_CREDENTIAL_STORAGE_KEY = 'patmail_telemetry_cred_v1'
export const TELEMETRY_POLICY_STORAGE_KEY = 'patmail_telemetry_policy_v1'
export const TELEMETRY_SCOPE_EPOCH_STORAGE_KEY = 'patmail_telemetry_scope_epoch_v1'

export interface TelemetryScopeEpochSnapshot {
  /** Opaque non-reversible token rotated atomically on every org/enrollment change (no orgId/account PII). */
  scopeRef: string
  /** Monotonic enrollment generation integer (>= 1). */
  enrollmentGeneration: number
  /** True while an org switch is in progress (content script immediately fails closed). */
  switching: boolean
  /** Monotonic same-org actor/session counter (>= 1, zero PII). */
  actorEpoch: number
  /** True once Background SW finished hydrating policy cache (supports empty-cache default policy). */
  policyReady?: boolean
  /** Effective networkRequests collection boolean from SW policy when explicit policy key is absent. */
  policyNetworkEnabled?: boolean
}

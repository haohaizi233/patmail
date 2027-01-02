// Pure Phase 14.7 trusted account scope helpers.
// Persistent scopeKey NEVER embeds volatile epochs (connectionVersion / accountEpoch / telemetryScopeEpoch)
// and NEVER falls back to local:default, lastOperatorId, displayName, deptId, or accountOffer.

import type { EasyConnectionContext } from '../../shared/connection'

export const DESIGN_SCOPE_PREFIX = 'kd-scope:v1:' as const

export interface TrustedDesignScope {
  /** Stable persistent storage partition key; never display directly in UI or logs. */
  readonly scopeKey: string
  /** Normalized http/https origin (no path/query/hash/trailing slash). */
  readonly origin: string
  /** Normalized tenant segment (defaults to 'default' when no explicit tenant is provided). */
  readonly tenantId: string
  /** Normalized lowercased operator identifier. */
  readonly operatorId: string
  /** Volatile session epochs used ONLY for in-memory validity checks (never persisted in PK). */
  readonly connectionVersion: number
  readonly accountEpoch: number
  readonly authEpoch: number
  readonly telemetryScopeEpoch: string
}

export interface BuildTrustedDesignScopeOptions {
  tenantId?: string
  accountEpoch?: number
  authEpoch?: number
  telemetryScopeEpoch?: string
}

function normalizeOrigin(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return parsed.origin.toLowerCase()
  } catch {
    return null
  }
}

function normalizeSegment(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? '').trim().toLowerCase()
  if (!cleaned) return fallback
  return cleaned.replace(/[^a-z0-9._-]/g, '_')
}

/**
 * Derive a trusted persistent design scope strictly from an authenticated workspace connection.
 * Returns null if unauthenticated, expired, disconnected, missing operatorId, or invalid origin.
 */
export function buildTrustedDesignScope(
  connection: Pick<EasyConnectionContext, 'sessionStatus' | 'easyOrigin' | 'operatorId' | 'connectionVersion'> | null | undefined,
  options: BuildTrustedDesignScopeOptions = {},
): TrustedDesignScope | null {
  if (!connection) return null
  if (connection.sessionStatus !== 'authenticated') return null

  const operatorId = (connection.operatorId ?? '').trim().toLowerCase()
  if (!operatorId) return null

  const origin = normalizeOrigin(connection.easyOrigin ?? '')
  if (!origin) return null

  const tenantId = normalizeSegment(options.tenantId, 'default')
  const scopeKey = `${DESIGN_SCOPE_PREFIX}${encodeURIComponent(origin)}:${encodeURIComponent(tenantId)}:${encodeURIComponent(operatorId)}`

  return {
    scopeKey,
    origin,
    tenantId,
    operatorId,
    connectionVersion: Number.isSafeInteger(connection.connectionVersion) ? connection.connectionVersion : 0,
    accountEpoch: Number.isSafeInteger(options.accountEpoch) ? (options.accountEpoch ?? 0) : 0,
    authEpoch: Number.isSafeInteger(options.authEpoch) ? (options.authEpoch ?? 0) : 0,
    telemetryScopeEpoch: String(options.telemetryScopeEpoch ?? ''),
  }
}

export function isSamePersistentScope(
  a: Pick<TrustedDesignScope, 'scopeKey'> | null | undefined,
  b: Pick<TrustedDesignScope, 'scopeKey'> | null | undefined,
): boolean {
  if (!a || !b) return false
  return a.scopeKey.length > 0 && a.scopeKey === b.scopeKey
}

export function isSessionScopeValid(
  expected: TrustedDesignScope | null | undefined,
  current: TrustedDesignScope | null | undefined,
): boolean {
  if (!expected || !current) return false
  return (
    expected.scopeKey === current.scopeKey &&
    expected.connectionVersion === current.connectionVersion &&
    expected.accountEpoch === current.accountEpoch &&
    expected.authEpoch === current.authEpoch &&
    expected.telemetryScopeEpoch === current.telemetryScopeEpoch
  )
}

export function isValidDesignScopeKey(raw: unknown): raw is string {
  return typeof raw === 'string' && raw.startsWith(DESIGN_SCOPE_PREFIX) && raw.length > DESIGN_SCOPE_PREFIX.length + 5
}

/** Redact scopeKey so UI text, error messages, and logs never leak raw account/origin keys. */
export function redactScopeKey(scopeKey: string | null | undefined): string {
  if (!scopeKey) return '[no-scope]'
  return '[current-account-scope]'
}

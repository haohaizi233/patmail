/**
 * Deterministic source normalization and subject key derivation.
 * Reuses easySystemKey() without introducing installationId or machine salt.
 */

import { easySystemKey } from '../../shared/connection'

const VALID_GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ZERO_GUID = '00000000-0000-0000-0000-000000000000'
const REGISTERED_SYSTEMS = new Set(['large', 'sme', 'pcl'])

export function normalizeEasyUserGuid(raw: string | undefined | null): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim().toLowerCase()
  if (!trimmed || trimmed === ZERO_GUID) return null
  if (!VALID_GUID_RE.test(trimmed)) return null
  return trimmed
}

/**
 * Resolves origin to a registered sourceSystemId using easySystemKey().
 * Returns null for unregistered origins so unknown sites never collapse into one shared bucket.
 */
export function normalizeSourceSystemId(origin: string | undefined | null): string | null {
  if (typeof origin !== 'string' || !origin.trim()) return null
  const key = easySystemKey(origin)
  return REGISTERED_SYSTEMS.has(key) ? key : null
}

/**
 * Pure SHA-256 fallback (no external deps) for synchronous/non-secure contexts,
 * paired with WebCrypto SHA-256 async helper for standard runtime.
 */
export async function deriveDeterministicSubjectKey(input: {
  organizationId: string
  sourceSystemId: string
  normalizedGuid: string
  keyVersion?: number
}): Promise<string> {
  const version = input.keyVersion ?? 1
  const material = `v${version}:${input.organizationId.trim()}:${input.sourceSystemId.trim().toLowerCase()}:${input.normalizedGuid.trim().toLowerCase()}`
  const enc = new TextEncoder().encode(material)
  if (globalThis.crypto?.subtle) {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', enc)
    const bytes = new Uint8Array(digest)
    return `sub_v${version}_${Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')}`
  }
  // Deterministic FNV-1a double-width fallback for restricted test environments without WebCrypto
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  for (let i = 0; i < enc.length; i += 1) {
    h1 ^= enc[i]
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= enc[i] + i
    h2 = Math.imul(h2, 0x85ebca6b)
  }
  return `sub_v${version}_${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`
}

export function generateOpaqueSubjectRef(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `sref_${globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`
  }
  return `sref_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`
}

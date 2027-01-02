// Cross-language canonical JSON serializer & domain-separated SHA-256 digests (Phase 15.0).
// Matches patmail-telemetry-server/app/ocean_control/canonical.py byte-for-byte.

import { sha256Hex } from '../designs/codec'

export const ENTERPRISE_MAX_JSON_DEPTH = 16
export const ENTERPRISE_MAX_JSON_BYTES = 262_144
export const ENTERPRISE_FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
])

export type EnterpriseCanonicalResult =
  | { readonly ok: true; readonly json: string; readonly bytes: number }
  | { readonly ok: false; readonly reason: string }

export type EnterpriseStrictParseResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly reason: string }

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value) as object | null
  return proto === Object.prototype || proto === null
}

/**
 * Lightweight strict JSON scanner that rejects duplicate object keys, forbidden keys,
 * and non-finite numeric literals (NaN/Infinity) before delegating to JSON.parse.
 */
function scanJsonStrict(raw: string): string | null {
  let i = 0
  const len = raw.length

  function skipWs(): void {
    while (i < len) {
      const ch = raw.charCodeAt(i)
      if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) i += 1
      else break
    }
  }

  function readString(): string | null {
    if (raw.charCodeAt(i) !== 0x22) return null
    const start = i
    i += 1
    while (i < len) {
      const ch = raw.charCodeAt(i)
      if (ch === 0x5c) {
        i += 2
        continue
      }
      if (ch === 0x22) {
        i += 1
        try {
          return JSON.parse(raw.slice(start, i)) as string
        } catch {
          return null
        }
      }
      if (ch < 0x20) return null
      i += 1
    }
    return null
  }

  function checkValue(depth: number): string | null {
    if (depth > ENTERPRISE_MAX_JSON_DEPTH) return 'depth_exceeded'
    skipWs()
    if (i >= len) return 'unexpected_eof'
    const ch = raw.charCodeAt(i)
    if (ch === 0x7b) {
      i += 1
      skipWs()
      const keys = new Set<string>()
      if (raw.charCodeAt(i) === 0x7d) {
        i += 1
        return null
      }
      while (i < len) {
        skipWs()
        const key = readString()
        if (key === null) return 'invalid_object_key'
        if (ENTERPRISE_FORBIDDEN_KEYS.has(key)) return `forbidden_key:${key}`
        if (keys.has(key)) return `duplicate_key:${key}`
        keys.add(key)
        skipWs()
        if (raw.charCodeAt(i) !== 0x3a) return 'expected_colon'
        i += 1
        const err = checkValue(depth + 1)
        if (err) return err
        skipWs()
        const sep = raw.charCodeAt(i)
        if (sep === 0x2c) {
          i += 1
          continue
        }
        if (sep === 0x7d) {
          i += 1
          return null
        }
        return 'expected_comma_or_brace'
      }
      return 'unterminated_object'
    }
    if (ch === 0x5b) {
      i += 1
      skipWs()
      if (raw.charCodeAt(i) === 0x5d) {
        i += 1
        return null
      }
      while (i < len) {
        const err = checkValue(depth + 1)
        if (err) return err
        skipWs()
        const sep = raw.charCodeAt(i)
        if (sep === 0x2c) {
          i += 1
          continue
        }
        if (sep === 0x5d) {
          i += 1
          return null
        }
        return 'expected_comma_or_bracket'
      }
      return 'unterminated_array'
    }
    if (ch === 0x22) {
      return readString() === null ? 'invalid_string' : null
    }
    if (raw.startsWith('true', i)) {
      i += 4
      return null
    }
    if (raw.startsWith('false', i)) {
      i += 5
      return null
    }
    if (raw.startsWith('null', i)) {
      i += 4
      return null
    }
    if (raw.startsWith('NaN', i) || raw.startsWith('Infinity', i) || raw.startsWith('-Infinity', i)) {
      return 'non_finite_number'
    }
    const numMatch = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(raw.slice(i))
    if (numMatch) {
      i += numMatch[0].length
      return null
    }
    return 'invalid_token'
  }

  const err = checkValue(0)
  if (err) return err
  skipWs()
  if (i !== len) return 'trailing_characters'
  return null
}

export function parseJsonStrict(raw: string): EnterpriseStrictParseResult {
  if (typeof raw !== 'string') {
    return { ok: false, reason: 'invalid_type' }
  }
  if (utf8ByteLength(raw) > ENTERPRISE_MAX_JSON_BYTES) {
    return { ok: false, reason: 'payload_too_large' }
  }
  const scanErr = scanJsonStrict(raw)
  if (scanErr) {
    return { ok: false, reason: scanErr }
  }
  try {
    return { ok: true, value: JSON.parse(raw) as unknown }
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : 'invalid_json' }
  }
}

function serializeValue(value: unknown, depth: number, seen: Set<object>): string {
  if (depth > ENTERPRISE_MAX_JSON_DEPTH) {
    throw new Error(`depth_exceeded:${depth}`)
  }
  if (value === null) return 'null'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('non_finite_number')
    if (Object.is(value, -0) || value === 0) return '0'
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
      throw new Error(`unsafe_integer:${value}`)
    }
    return JSON.stringify(value)
  }
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value !== 'object') {
    throw new Error(`unsupported_type:${typeof value}`)
  }
  if (seen.has(value)) {
    throw new Error('cyclic_reference')
  }
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      const parts: string[] = []
      for (let i = 0; i < value.length; i += 1) {
        if (!Object.prototype.hasOwnProperty.call(value, i)) {
          throw new Error('sparse_array')
        }
        parts.push(serializeValue(value[i], depth + 1, seen))
      }
      return `[${parts.join(',')}]`
    }
    if (!isPlainObject(value)) {
      throw new Error('non_plain_object')
    }
    const keys = Object.keys(value).sort()
    const entries: string[] = []
    for (const key of keys) {
      if (ENTERPRISE_FORBIDDEN_KEYS.has(key)) {
        throw new Error(`forbidden_key:${key}`)
      }
      const desc = Object.getOwnPropertyDescriptor(value, key)
      if (!desc) continue
      if (desc.get || desc.set) {
        throw new Error(`accessor_property:${key}`)
      }
      if (desc.value === undefined) continue
      entries.push(`${JSON.stringify(key)}:${serializeValue(desc.value, depth + 1, seen)}`)
    }
    return `{${entries.join(',')}}`
  } finally {
    seen.delete(value)
  }
}

export function canonicalizeEnterpriseJson(value: unknown): EnterpriseCanonicalResult {
  try {
    const json = serializeValue(value, 0, new Set<object>())
    const bytes = utf8ByteLength(json)
    if (bytes > ENTERPRISE_MAX_JSON_BYTES) {
      return { ok: false, reason: 'canonical_payload_too_large' }
    }
    return { ok: true, json, bytes }
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : 'canonicalization_failed',
    }
  }
}

export function computeEnterpriseDomainDigest(domainTag: string, value: unknown): string {
  if (!domainTag || domainTag.includes('\n') || domainTag.includes(':')) {
    throw new Error('invalid_domain_tag')
  }
  const canon = canonicalizeEnterpriseJson(value)
  if (!canon.ok) {
    throw new Error(`canonicalization_failed:${canon.reason}`)
  }
  return `${domainTag}:${sha256Hex(`${domainTag}\n${canon.json}`)}`
}

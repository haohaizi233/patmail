// Pure Phase 14.9 canonical JSON serializer, SHA-256 digests, timestamp/string validators,
// and display sanitizers. Zero-cycle foundation imported by both evidence.ts and codec.ts.

import {
  measureSerializedJsonUtf8Bytes,
  measureUtf8Bytes,
  sha256Hex,
} from '../designs/codec'
import { RELEASE_LIMITS } from './contracts'

export { measureSerializedJsonUtf8Bytes, measureUtf8Bytes, sha256Hex }

export const RELEASE_FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
])

const DESIGN_ID_RE = /^kd_[a-zA-Z0-9_-]{2,80}$/
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/

export function isValidDesignId(value: unknown): value is string {
  return typeof value === 'string' && DESIGN_ID_RE.test(value)
}

export type CanonicalizeResult =
  | { readonly ok: true; readonly json: string; readonly bytes: number }
  | { readonly ok: false; readonly reason: string }

export function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value) as object | null
  return proto === Object.prototype || proto === null
}

export function isValidIsoTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_TIMESTAMP_RE.test(value)) return false
  return Number.isFinite(Date.parse(value))
}

export function isNonEmptySafeString(value: unknown, maxLen = 256): value is string {
  if (typeof value !== 'string') return false
  if (value.length === 0 || value.length > maxLen) return false
  if (value.trim().length === 0) return false
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return false
  }
  return true
}

function serializeCanonicalValue(value: unknown, depth: number, seen: Set<object>): string {
  if (depth > RELEASE_LIMITS.maxJsonDepth) {
    throw new Error(`对象嵌套深度超过上限（${RELEASE_LIMITS.maxJsonDepth}）。`)
  }
  if (value === null) return 'null'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('不允许非有限数字（NaN/Infinity）。')
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
      throw new Error('不允许超过安全范围的整数。')
    }
    return JSON.stringify(Object.is(value, -0) ? 0 : value)
  }
  if (typeof value === 'string') return JSON.stringify(value)
  if (
    typeof value === 'undefined' ||
    typeof value === 'function' ||
    typeof value === 'symbol' ||
    typeof value === 'bigint'
  ) {
    throw new Error(`不支持的 JSON 值类型：${typeof value}。`)
  }
  if (typeof value !== 'object') {
    throw new Error('不支持的非 JSON 对象。')
  }
  if (seen.has(value)) {
    throw new Error('检测到循环引用，已拒绝序列化。')
  }
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      const parts: string[] = []
      for (let i = 0; i < value.length; i += 1) {
        if (!Object.prototype.hasOwnProperty.call(value, i)) {
          throw new Error('禁止稀疏数组。')
        }
        const desc = Object.getOwnPropertyDescriptor(value, i)
        if (desc && (desc.get || desc.set)) {
          throw new Error('禁止 getter/setter 属性。')
        }
        parts.push(serializeCanonicalValue(desc ? desc.value : value[i], depth + 1, seen))
      }
      return `[${parts.join(',')}]`
    }
    if (!isPlainJsonObject(value)) {
      throw new Error('仅允许普通 JSON 对象（禁止 Date/File/Blob/ArrayBuffer/自定义类实例）。')
    }
    const keys = Object.keys(value).sort()
    const entries: string[] = []
    for (const key of keys) {
      if (RELEASE_FORBIDDEN_KEYS.has(key)) {
        throw new Error(`禁止危险属性键：${key}。`)
      }
      const desc = Object.getOwnPropertyDescriptor(value, key)
      if (!desc) continue
      if (desc.get || desc.set) {
        throw new Error(`禁止 getter/setter 属性：${key}。`)
      }
      if (desc.value === undefined) continue
      entries.push(`${JSON.stringify(key)}:${serializeCanonicalValue(desc.value, depth + 1, seen)}`)
    }
    return `{${entries.join(',')}}`
  } finally {
    seen.delete(value)
  }
}

export function canonicalizeReleaseJson(value: unknown): CanonicalizeResult {
  try {
    const json = serializeCanonicalValue(value, 0, new Set<object>())
    const bytes = measureUtf8Bytes(json)
    return { ok: true, json, bytes }
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : '规范化 JSON 失败。',
    }
  }
}

function stableDigest(domainTag: string, payload: unknown): string {
  const canon = canonicalizeReleaseJson(payload)
  if (!canon.ok) {
    throw new Error(`无法计算 ${domainTag} 摘要：${canon.reason}`)
  }
  return `${domainTag}:${sha256Hex(`${domainTag}\n${canon.json}`)}`
}

export function computeReleasePolicyDigest(payload: unknown): string {
  return stableDigest('kr-policy', payload)
}

export function computeQualificationPlanDigest(payload: unknown): string {
  return stableDigest('kr-plan', payload)
}

export function computeReleaseCandidateDigest(payload: unknown): string {
  return stableDigest('kr-cand', payload)
}

export function computeReleaseEvidenceDigest(payload: unknown): string {
  return stableDigest('kr-ev', payload)
}

export function computeReleaseAssessmentDigest(payload: unknown): string {
  return stableDigest('kr-assess', payload)
}

export function computeReleaseRequestDigest(payload: unknown): string {
  return stableDigest('kr-req', payload)
}

/**
 * Sanitize user-visible / log / CSV strings:
 * - strip control characters
 * - redact persistent scope keys if accidentally present
 * - prefix CSV formula characters (`=`, `+`, `-`, `@`, `\t`, `\r`)
 */
export function sanitizeReleaseDisplayText(raw: unknown, maxLen = 200): string {
  if (typeof raw !== 'string') return ''
  let cleaned = ''
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    if (code >= 0x20 && code !== 0x7f) cleaned += raw[i]
    else if (code === 0x0a) cleaned += ' '
  }
  cleaned = cleaned.replace(/kd-scope:v1:[^\s"'<>]+/g, '[current-account-scope]').trim()
  if (/^[=+\-@\t\r]/.test(cleaned)) {
    cleaned = `'${cleaned}`
  }
  return cleaned.slice(0, maxLen)
}

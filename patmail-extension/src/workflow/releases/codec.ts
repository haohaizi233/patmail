// Pure Phase 14.9 canonical JSON serializer, SHA-256 digests, strict whitelisted decoders,
// UTF-8 budget helpers (reusing designs/codec.ts), and log/CSV display sanitizers.

import {
  measureSerializedJsonUtf8Bytes,
  measureUtf8Bytes,
  sha256Hex,
} from '../designs/codec'
import {
  RELEASE_KIND,
  RELEASE_LIMITS,
  RELEASE_SCHEMA_VERSION,
  isValidReleaseId,
  isValidReleaseOperationId,
  type PersistedTrialEvidenceSummary,
  type ReleaseHead,
  type ReleaseReceipt,
  type ReleaseRecordHealth,
  type ReleaseTransitionEvent,
  type ReleaseVersionRecord,
} from './contracts'
import { isValidDesignScopeKey } from './scope'

export { measureSerializedJsonUtf8Bytes, measureUtf8Bytes, sha256Hex }

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

const HEAD_ALLOWED_KEYS = new Set([
  'schemaVersion',
  'kind',
  'scopeKey',
  'releaseId',
  'title',
  'designId',
  'headCandidateVersion',
  'revision',
  'state',
  'executionAllowed',
  'designVersion',
  'designRevision',
  'designContentDigest',
  'frozenPlanDigest',
  'policyVersion',
  'policyDigest',
  'catalogSignature',
  'rulesVersion',
  'graphContentId',
  'latestCandidateDigest',
  'evidenceLevel',
  'createdAt',
  'updatedAt',
  'revokedAt',
  'revocationReason',
  'revokedNote',
])

const VERSION_ALLOWED_KEYS = new Set([
  'schemaVersion',
  'kind',
  'scopeKey',
  'releaseId',
  'candidateVersion',
  'revision',
  'parentCandidateVersion',
  'title',
  'designId',
  'designVersion',
  'designRevision',
  'designContentDigest',
  'frozenPlanDigest',
  'policyVersion',
  'policyDigest',
  'catalogSignature',
  'rulesVersion',
  'graphContentId',
  'candidateDigest',
  'state',
  'executionAllowed',
  'createdAt',
  'evidenceSummary',
])

const RECEIPT_ALLOWED_KEYS = new Set([
  'schemaVersion',
  'scopeKey',
  'operationId',
  'intent',
  'releaseId',
  'candidateVersion',
  'revision',
  'requestDigest',
  'resultState',
  'createdAt',
])

const TRANSITION_ALLOWED_KEYS = new Set([
  'schemaVersion',
  'scopeKey',
  'releaseId',
  'transitionSeq',
  'candidateVersion',
  'fromState',
  'toState',
  'reason',
  'note',
  'operationId',
  'createdAt',
])

export type CanonicalizeResult =
  | { readonly ok: true; readonly json: string; readonly bytes: number }
  | { readonly ok: false; readonly reason: string }

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value) as object | null
  return proto === Object.prototype || proto === null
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
  if (typeof value === 'undefined' || typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') {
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
        const desc = Object.getOwnPropertyDescriptor(value, i)
        if (desc && (desc.get || desc.set)) {
          throw new Error('禁止 getter/setter 属性。')
        }
        parts.push(serializeCanonicalValue(value[i], depth + 1, seen))
      }
      return `[${parts.join(',')}]`
    }
    if (!isPlainObject(value)) {
      throw new Error('仅允许普通 JSON 对象（禁止 Date/File/Blob/ArrayBuffer/自定义类实例）。')
    }
    const keys = Object.keys(value).sort()
    const entries: string[] = []
    for (const key of keys) {
      if (FORBIDDEN_KEYS.has(key)) {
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

function checkUnknownAndForbiddenKeys(
  raw: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): { ok: true } | { ok: false; reason: string } {
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_KEYS.has(key)) return { ok: false, reason: `禁止危险键 ${key}` }
    if (!allowed.has(key)) return { ok: false, reason: `存在未授权字段 ${key}` }
    const desc = Object.getOwnPropertyDescriptor(raw, key)
    if (desc && (desc.get || desc.set)) return { ok: false, reason: `禁止 getter/setter 字段 ${key}` }
  }
  return { ok: true }
}

export type DecodeResult<T> =
  | { readonly ok: true; readonly value: T; readonly health: { readonly status: 'ok' } }
  | { readonly ok: false; readonly health: ReleaseRecordHealth }

export function decodeReleaseHead(raw: unknown): DecodeResult<ReleaseHead> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, health: { status: 'corrupted', reason: '候选头记录不是对象。' } }
  }
  const rec = raw as Record<string, unknown>
  if (rec.schemaVersion !== RELEASE_SCHEMA_VERSION) {
    return {
      ok: false,
      health: {
        status: 'unsupported_schema',
        schemaVersion: rec.schemaVersion,
        reason: `不支持的候选记录版本 schemaVersion=${typeof rec.schemaVersion === 'number' ? rec.schemaVersion : 'unknown'}`,
      },
    }
  }
  const keysOk = checkUnknownAndForbiddenKeys(rec, HEAD_ALLOWED_KEYS)
  if (!keysOk.ok) return { ok: false, health: { status: 'corrupted', reason: keysOk.reason } }
  if (rec.kind !== RELEASE_KIND || rec.executionAllowed !== false) {
    return { ok: false, health: { status: 'corrupted', reason: '候选记录违反非执行契约。' } }
  }
  if (!isValidDesignScopeKey(rec.scopeKey) || !isValidReleaseId(rec.releaseId)) {
    return { ok: false, health: { status: 'corrupted', reason: '候选作用域或 ID 非法。' } }
  }
  if (rec.state !== 'qualified' && rec.state !== 'revoked') {
    return { ok: false, health: { status: 'corrupted', reason: '候选状态枚举非法。' } }
  }
  if (!Number.isSafeInteger(rec.headCandidateVersion) || (rec.headCandidateVersion as number) < 1) {
    return { ok: false, health: { status: 'corrupted', reason: '候选版本号非法。' } }
  }
  if (!Number.isSafeInteger(rec.revision) || (rec.revision as number) < 1) {
    return { ok: false, health: { status: 'corrupted', reason: '候选修订号非法。' } }
  }
  return { ok: true, value: rec as unknown as ReleaseHead, health: { status: 'ok' } }
}

export function decodeReleaseVersionRecord(raw: unknown): DecodeResult<ReleaseVersionRecord> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, health: { status: 'corrupted', reason: '候选版本记录不是对象。' } }
  }
  const rec = raw as Record<string, unknown>
  if (rec.schemaVersion !== RELEASE_SCHEMA_VERSION) {
    return {
      ok: false,
      health: {
        status: 'unsupported_schema',
        schemaVersion: rec.schemaVersion,
        reason: `不支持的候选版本 schemaVersion=${typeof rec.schemaVersion === 'number' ? rec.schemaVersion : 'unknown'}`,
      },
    }
  }
  const keysOk = checkUnknownAndForbiddenKeys(rec, VERSION_ALLOWED_KEYS)
  if (!keysOk.ok) return { ok: false, health: { status: 'corrupted', reason: keysOk.reason } }
  if (rec.kind !== RELEASE_KIND || rec.executionAllowed !== false) {
    return { ok: false, health: { status: 'corrupted', reason: '候选版本违反非执行契约。' } }
  }
  if (!isValidDesignScopeKey(rec.scopeKey) || !isValidReleaseId(rec.releaseId)) {
    return { ok: false, health: { status: 'corrupted', reason: '候选版本作用域或 ID 非法。' } }
  }
  const size = measureSerializedJsonUtf8Bytes(rec)
  if (!size.ok || size.bytes > RELEASE_LIMITS.maxContentBytes + RELEASE_LIMITS.maxMetadataBytes) {
    return { ok: false, health: { status: 'corrupted', reason: '候选版本体积超限或不可序列化。' } }
  }
  if (!rec.evidenceSummary || typeof rec.evidenceSummary !== 'object') {
    return { ok: false, health: { status: 'corrupted', reason: '候选版本缺少受控证据摘要。' } }
  }
  const ev = rec.evidenceSummary as PersistedTrialEvidenceSummary
  if (ev.schemaVersion !== 1 || ev.evidenceLevel !== 'synthetic_sandbox_only') {
    return { ok: false, health: { status: 'corrupted', reason: '候选版本证据摘要等级非法。' } }
  }
  return { ok: true, value: rec as unknown as ReleaseVersionRecord, health: { status: 'ok' } }
}

export function decodeReleaseReceipt(raw: unknown): DecodeResult<ReleaseReceipt> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, health: { status: 'corrupted', reason: '回执记录不是对象。' } }
  }
  const rec = raw as Record<string, unknown>
  if (rec.schemaVersion !== RELEASE_SCHEMA_VERSION) {
    return {
      ok: false,
      health: {
        status: 'unsupported_schema',
        schemaVersion: rec.schemaVersion,
        reason: '不支持的回执版本。',
      },
    }
  }
  const keysOk = checkUnknownAndForbiddenKeys(rec, RECEIPT_ALLOWED_KEYS)
  if (!keysOk.ok) return { ok: false, health: { status: 'corrupted', reason: keysOk.reason } }
  if (!isValidDesignScopeKey(rec.scopeKey) || !isValidReleaseOperationId(rec.operationId)) {
    return { ok: false, health: { status: 'corrupted', reason: '回执作用域或操作 ID 非法。' } }
  }
  return { ok: true, value: rec as unknown as ReleaseReceipt, health: { status: 'ok' } }
}

export function decodeReleaseTransitionEvent(raw: unknown): DecodeResult<ReleaseTransitionEvent> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, health: { status: 'corrupted', reason: '状态审计事件不是对象。' } }
  }
  const rec = raw as Record<string, unknown>
  if (rec.schemaVersion !== RELEASE_SCHEMA_VERSION) {
    return {
      ok: false,
      health: {
        status: 'unsupported_schema',
        schemaVersion: rec.schemaVersion,
        reason: '不支持的审计事件版本。',
      },
    }
  }
  const keysOk = checkUnknownAndForbiddenKeys(rec, TRANSITION_ALLOWED_KEYS)
  if (!keysOk.ok) return { ok: false, health: { status: 'corrupted', reason: keysOk.reason } }
  return { ok: true, value: rec as unknown as ReleaseTransitionEvent, health: { status: 'ok' } }
}

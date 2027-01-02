// Pure Phase 14.9 strict whitelisted decoders & re-exports of canonical digest helpers.
// Enforces full structural validation, safe JSON checks, evidence validation, and candidateDigest recomputation.

import {
  RELEASE_KIND,
  RELEASE_LIMITS,
  RELEASE_SCHEMA_VERSION,
  isValidAuthoritativeGraphContentId,
  isValidReleaseId,
  isValidReleaseOperationId,
  type ReleaseHead,
  type ReleaseReceipt,
  type ReleaseRecordHealth,
  type ReleaseRevocationReason,
  type ReleaseTransitionEvent,
  type ReleaseVersionRecord,
} from './contracts'
import {
  RELEASE_FORBIDDEN_KEYS,
  canonicalizeReleaseJson,
  computeQualificationPlanDigest,
  computeReleaseAssessmentDigest,
  computeReleaseCandidateDigest,
  computeReleaseEvidenceDigest,
  computeReleasePolicyDigest,
  computeReleaseRequestDigest,
  isNonEmptySafeString,
  isPlainJsonObject,
  isValidDesignId,
  isValidIsoTimestamp,
  measureSerializedJsonUtf8Bytes,
  measureUtf8Bytes,
  sanitizeReleaseDisplayText,
  sha256Hex,
  type CanonicalizeResult,
} from './digests'
import { validatePersistedEvidenceSummary } from './evidence'
import { isValidDesignScopeKey } from './scope'

export {
  canonicalizeReleaseJson,
  computeQualificationPlanDigest,
  computeReleaseAssessmentDigest,
  computeReleaseCandidateDigest,
  computeReleaseEvidenceDigest,
  computeReleasePolicyDigest,
  computeReleaseRequestDigest,
  measureSerializedJsonUtf8Bytes,
  measureUtf8Bytes,
  sanitizeReleaseDisplayText,
  sha256Hex,
  type CanonicalizeResult,
}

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

const ALLOWED_REVOCATION_REASONS = new Set<ReleaseRevocationReason>([
  'manual_revoke',
  'design_changed',
  'policy_changed',
  'security_concern',
  'superseded',
])

const ALLOWED_RECEIPT_INTENTS = new Set(['create_rc', 'append_rc', 'revoke_rc'])

function checkUnknownAndForbiddenKeys(
  raw: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): { ok: true } | { ok: false; reason: string } {
  for (const key of Object.keys(raw)) {
    if (RELEASE_FORBIDDEN_KEYS.has(key)) return { ok: false, reason: `禁止危险键 ${key}` }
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
  if (!isPlainJsonObject(raw)) {
    return { ok: false, health: { status: 'corrupted', reason: '候选头记录不是普通 JSON 对象。' } }
  }
  const rec = raw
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
  const canon = canonicalizeReleaseJson(rec)
  if (!canon.ok) return { ok: false, health: { status: 'corrupted', reason: canon.reason } }
  if (canon.bytes > RELEASE_LIMITS.maxMetadataBytes) {
    return { ok: false, health: { status: 'corrupted', reason: '候选头记录体积超过上限。' } }
  }
  if (rec.kind !== RELEASE_KIND || rec.executionAllowed !== false) {
    return { ok: false, health: { status: 'corrupted', reason: '候选记录违反非执行契约。' } }
  }
  if (!isValidDesignScopeKey(rec.scopeKey) || !isValidReleaseId(rec.releaseId)) {
    return { ok: false, health: { status: 'corrupted', reason: '候选作用域或 ID 非法。' } }
  }
  if (rec.state !== 'qualified' && rec.state !== 'revoked') {
    return { ok: false, health: { status: 'corrupted', reason: '候选状态枚举非法。' } }
  }
  if (
    !isNonEmptySafeString(rec.title, 120) ||
    !isValidDesignId(rec.designId) ||
    !Number.isSafeInteger(rec.headCandidateVersion) || (rec.headCandidateVersion as number) < 1 ||
    !Number.isSafeInteger(rec.revision) || (rec.revision as number) < 1 ||
    !Number.isSafeInteger(rec.designVersion) || (rec.designVersion as number) < 1 ||
    !Number.isSafeInteger(rec.designRevision) || (rec.designRevision as number) < 1 ||
    !isNonEmptySafeString(rec.designContentDigest, 256) ||
    !isNonEmptySafeString(rec.frozenPlanDigest, 256) ||
    !isNonEmptySafeString(rec.policyVersion, 128) ||
    !isNonEmptySafeString(rec.policyDigest, 256) ||
    !isNonEmptySafeString(rec.catalogSignature, 4096) ||
    !isNonEmptySafeString(rec.rulesVersion, 128) ||
    !isValidAuthoritativeGraphContentId(rec.graphContentId) ||
    !isNonEmptySafeString(rec.latestCandidateDigest, 256) ||
    rec.evidenceLevel !== 'synthetic_sandbox_only' ||
    !isValidIsoTimestamp(rec.createdAt) ||
    !isValidIsoTimestamp(rec.updatedAt)
  ) {
    return { ok: false, health: { status: 'corrupted', reason: '候选头记录缺失必要字段或字段非法。' } }
  }
  if (rec.state === 'revoked') {
    if (
      !isValidIsoTimestamp(rec.revokedAt) ||
      !ALLOWED_REVOCATION_REASONS.has(rec.revocationReason as ReleaseRevocationReason)
    ) {
      return { ok: false, health: { status: 'corrupted', reason: '已撤销候选缺少合法撤销时间或原因。' } }
    }
    if (rec.revokedNote !== undefined && (typeof rec.revokedNote !== 'string' || rec.revokedNote.length > 240)) {
      return { ok: false, health: { status: 'corrupted', reason: '候选撤销备注格式非法。' } }
    }
  } else {
    if (rec.revokedAt !== undefined || rec.revocationReason !== undefined || rec.revokedNote !== undefined) {
      return { ok: false, health: { status: 'corrupted', reason: 'qualified 状态不应包含撤销字段。' } }
    }
  }
  return { ok: true, value: rec as unknown as ReleaseHead, health: { status: 'ok' } }
}

export function decodeReleaseVersionRecord(raw: unknown): DecodeResult<ReleaseVersionRecord> {
  if (!isPlainJsonObject(raw)) {
    return { ok: false, health: { status: 'corrupted', reason: '候选版本记录不是普通 JSON 对象。' } }
  }
  const rec = raw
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
  const canon = canonicalizeReleaseJson(rec)
  if (!canon.ok) return { ok: false, health: { status: 'corrupted', reason: canon.reason } }
  if (canon.bytes > RELEASE_LIMITS.maxContentBytes + RELEASE_LIMITS.maxMetadataBytes) {
    return { ok: false, health: { status: 'corrupted', reason: '候选版本体积超限或不可序列化。' } }
  }
  if (rec.kind !== RELEASE_KIND || rec.executionAllowed !== false) {
    return { ok: false, health: { status: 'corrupted', reason: '候选版本违反非执行契约。' } }
  }
  if (!isValidDesignScopeKey(rec.scopeKey) || !isValidReleaseId(rec.releaseId)) {
    return { ok: false, health: { status: 'corrupted', reason: '候选版本作用域或 ID 非法。' } }
  }
  if (rec.state !== 'qualified' && rec.state !== 'revoked') {
    return { ok: false, health: { status: 'corrupted', reason: '候选版本状态枚举非法。' } }
  }
  const candVer = rec.candidateVersion
  const rev = rec.revision
  const parentVer = rec.parentCandidateVersion
  if (
    !Number.isSafeInteger(candVer) || (candVer as number) < 1 ||
    !Number.isSafeInteger(rev) || (rev as number) < 1 ||
    !(parentVer === null || (Number.isSafeInteger(parentVer) && (parentVer as number) >= 1 && (parentVer as number) < (candVer as number)))
  ) {
    return { ok: false, health: { status: 'corrupted', reason: '候选版本号、修订号或父版本非法。' } }
  }
  if (
    !isNonEmptySafeString(rec.title, 120) ||
    !isValidDesignId(rec.designId) ||
    !Number.isSafeInteger(rec.designVersion) || (rec.designVersion as number) < 1 ||
    !Number.isSafeInteger(rec.designRevision) || (rec.designRevision as number) < 1 ||
    !isNonEmptySafeString(rec.designContentDigest, 256) ||
    !isNonEmptySafeString(rec.frozenPlanDigest, 256) ||
    !isNonEmptySafeString(rec.policyVersion, 128) ||
    !isNonEmptySafeString(rec.policyDigest, 256) ||
    !isNonEmptySafeString(rec.catalogSignature, 4096) ||
    !isNonEmptySafeString(rec.rulesVersion, 128) ||
    !isValidAuthoritativeGraphContentId(rec.graphContentId) ||
    !isNonEmptySafeString(rec.candidateDigest, 256) ||
    !isValidIsoTimestamp(rec.createdAt)
  ) {
    return { ok: false, health: { status: 'corrupted', reason: '候选版本缺少必要字段或字段非法。' } }
  }

  const evCheck = validatePersistedEvidenceSummary(rec.evidenceSummary)
  if (!evCheck.ok) {
    return { ok: false, health: { status: 'corrupted', reason: `候选版本证据摘要无效：${evCheck.reason}` } }
  }
  const ev = evCheck.summary
  if (
    ev.designId !== rec.designId ||
    ev.designVersion !== rec.designVersion ||
    ev.designRevision !== rec.designRevision ||
    ev.designContentDigest !== rec.designContentDigest ||
    ev.planDigest !== rec.frozenPlanDigest ||
    ev.graphContentId !== rec.graphContentId ||
    ev.catalogSignature !== rec.catalogSignature ||
    ev.rulesVersion !== rec.rulesVersion
  ) {
    return { ok: false, health: { status: 'corrupted', reason: '候选版本基线与证据摘要字段不一致。' } }
  }

  const recomputedDigest = computeReleaseCandidateDigest({
    schemaVersion: RELEASE_SCHEMA_VERSION,
    kind: RELEASE_KIND,
    releaseId: rec.releaseId,
    candidateVersion: candVer,
    designId: rec.designId,
    designVersion: rec.designVersion,
    designRevision: rec.designRevision,
    designContentDigest: rec.designContentDigest,
    frozenPlanDigest: rec.frozenPlanDigest,
    policyVersion: rec.policyVersion,
    policyDigest: rec.policyDigest,
    catalogSignature: rec.catalogSignature,
    rulesVersion: rec.rulesVersion,
    graphContentId: rec.graphContentId,
    evidenceDigest: ev.evidenceDigest,
    executionAllowed: false,
  })
  if (recomputedDigest !== rec.candidateDigest) {
    return { ok: false, health: { status: 'corrupted', reason: '候选版本 candidateDigest 校验失败（可能已被篡改）。' } }
  }

  return { ok: true, value: rec as unknown as ReleaseVersionRecord, health: { status: 'ok' } }
}

export function decodeReleaseReceipt(raw: unknown): DecodeResult<ReleaseReceipt> {
  if (!isPlainJsonObject(raw)) {
    return { ok: false, health: { status: 'corrupted', reason: '回执记录不是普通 JSON 对象。' } }
  }
  const rec = raw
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
  const canon = canonicalizeReleaseJson(rec)
  if (!canon.ok) return { ok: false, health: { status: 'corrupted', reason: canon.reason } }
  if (!isValidDesignScopeKey(rec.scopeKey) || !isValidReleaseOperationId(rec.operationId)) {
    return { ok: false, health: { status: 'corrupted', reason: '回执作用域或操作 ID 非法。' } }
  }
  if (
    typeof rec.intent !== 'string' ||
    !ALLOWED_RECEIPT_INTENTS.has(rec.intent) ||
    !isValidReleaseId(rec.releaseId) ||
    !Number.isSafeInteger(rec.candidateVersion) || (rec.candidateVersion as number) < 1 ||
    !Number.isSafeInteger(rec.revision) || (rec.revision as number) < 1 ||
    !isNonEmptySafeString(rec.requestDigest, 256) ||
    (rec.resultState !== 'qualified' && rec.resultState !== 'revoked') ||
    !isValidIsoTimestamp(rec.createdAt)
  ) {
    return { ok: false, health: { status: 'corrupted', reason: '回执记录缺少必要字段或枚举非法。' } }
  }
  return { ok: true, value: rec as unknown as ReleaseReceipt, health: { status: 'ok' } }
}

export function decodeReleaseTransitionEvent(raw: unknown): DecodeResult<ReleaseTransitionEvent> {
  if (!isPlainJsonObject(raw)) {
    return { ok: false, health: { status: 'corrupted', reason: '状态审计事件不是普通 JSON 对象。' } }
  }
  const rec = raw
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
  const canon = canonicalizeReleaseJson(rec)
  if (!canon.ok) return { ok: false, health: { status: 'corrupted', reason: canon.reason } }
  if (
    !isValidDesignScopeKey(rec.scopeKey) ||
    !isValidReleaseId(rec.releaseId) ||
    !Number.isSafeInteger(rec.transitionSeq) || (rec.transitionSeq as number) < 1 ||
    !Number.isSafeInteger(rec.candidateVersion) || (rec.candidateVersion as number) < 1 ||
    (rec.fromState !== 'none' && rec.fromState !== 'qualified' && rec.fromState !== 'revoked') ||
    (rec.toState !== 'qualified' && rec.toState !== 'revoked') ||
    (rec.fromState === 'revoked' && rec.toState === 'qualified') ||
    !isValidReleaseOperationId(rec.operationId) ||
    !isValidIsoTimestamp(rec.createdAt)
  ) {
    return { ok: false, health: { status: 'corrupted', reason: '状态审计事件缺少必要字段或转移非法。' } }
  }
  if (rec.reason !== undefined && !ALLOWED_REVOCATION_REASONS.has(rec.reason as ReleaseRevocationReason)) {
    return { ok: false, health: { status: 'corrupted', reason: '状态审计事件撤销原因非法。' } }
  }
  if (rec.note !== undefined && (typeof rec.note !== 'string' || rec.note.length > 240)) {
    return { ok: false, health: { status: 'corrupted', reason: '状态审计事件备注非法。' } }
  }
  return { ok: true, value: rec as unknown as ReleaseTransitionEvent, health: { status: 'ok' } }
}

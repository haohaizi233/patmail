// Minimal whitelisted trial evidence summary & strict validator for Phase 14.9.
// NEVER persists raw inputs, outputs, samples, notes, stacks, cookies, tokens, or PII.

import {
  RELEASE_HONEST_DISCLAIMER,
  RELEASE_LIMITS,
  RELEASE_MATRIX_VERSION,
  RELEASE_SCHEMA_VERSION,
  isValidAuthoritativeGraphContentId,
  type PersistedTrialEvidenceSummary,
  type ReleaseSandboxMode,
  type ReleaseStepCapabilityEvidence,
} from './contracts'
import {
  canonicalizeReleaseJson,
  computeReleaseEvidenceDigest,
  isNonEmptySafeString,
  isPlainJsonObject,
  isValidDesignId,
  isValidIsoTimestamp,
  measureSerializedJsonUtf8Bytes,
} from './digests'

export interface VerifiedTrialEvidenceSnapshot {
  readonly scopeKey: string
  readonly runId: string
  readonly completedAt: string
  readonly trialPolicyVersion: string
  readonly fixtureVersion: string
  readonly matrixVersion: string
  readonly designId: string
  readonly designVersion: number
  readonly designRevision: number
  readonly designContentDigest: string
  readonly planDigest: string
  readonly trialPlanDigest?: string
  readonly graphContentId: string
  readonly catalogSignature: string
  readonly rulesVersion: string
  readonly terminalStatus: 'succeeded'
  readonly manualConfirmedStepIds: readonly string[]
  readonly stepCapabilities: readonly ReleaseStepCapabilityEvidence[]
}

const ALLOWED_SUMMARY_KEYS = new Set([
  'schemaVersion',
  'evidenceLevel',
  'runId',
  'completedAt',
  'trialPolicyVersion',
  'fixtureVersion',
  'matrixVersion',
  'designId',
  'designVersion',
  'designRevision',
  'designContentDigest',
  'planDigest',
  'trialPlanDigest',
  'graphContentId',
  'catalogSignature',
  'rulesVersion',
  'stepCount',
  'succeededStepCount',
  'manualConfirmedStepIds',
  'stepCapabilities',
  'evidenceDigest',
  'honestDisclaimer',
])

const ALLOWED_STEP_CAP_KEYS = new Set([
  'stepId',
  'capabilityId',
  'capabilityVersion',
  'mode',
  'status',
])

const ALLOWED_MODES = new Set<ReleaseSandboxMode>([
  'pure-local',
  'manual-pause',
  'fixture',
  'artifact-preview',
])

function computeDigestForSummary(payload: {
  trialPolicyVersion: string
  fixtureVersion: string
  matrixVersion: string
  designId: string
  designVersion: number
  designRevision: number
  designContentDigest: string
  planDigest: string
  trialPlanDigest?: string
  graphContentId: string
  catalogSignature: string
  rulesVersion: string
  stepCount: number
  succeededStepCount: number
  manualConfirmedStepIds: readonly string[]
  stepCapabilities: readonly ReleaseStepCapabilityEvidence[]
}): string {
  return computeReleaseEvidenceDigest({
    trialPolicyVersion: payload.trialPolicyVersion,
    fixtureVersion: payload.fixtureVersion,
    matrixVersion: payload.matrixVersion,
    designId: payload.designId,
    designVersion: payload.designVersion,
    designRevision: payload.designRevision,
    designContentDigest: payload.designContentDigest,
    planDigest: payload.planDigest,
    ...(payload.trialPlanDigest ? { trialPlanDigest: payload.trialPlanDigest } : {}),
    graphContentId: payload.graphContentId,
    catalogSignature: payload.catalogSignature,
    rulesVersion: payload.rulesVersion,
    stepCount: payload.stepCount,
    succeededStepCount: payload.succeededStepCount,
    manualConfirmedStepIds: payload.manualConfirmedStepIds,
    stepCapabilities: payload.stepCapabilities,
  })
}

export function buildPersistedTrialEvidenceSummary(
  verified: VerifiedTrialEvidenceSnapshot,
): PersistedTrialEvidenceSummary {
  if (verified.terminalStatus !== 'succeeded') {
    throw new Error('仅允许为终态 succeeded 的受控试运行构建证据摘要。')
  }
  if (!isNonEmptySafeString(verified.runId, 128)) {
    throw new Error('试运行 runId 非法。')
  }
  if (!isValidIsoTimestamp(verified.completedAt)) {
    throw new Error('试运行 completedAt 时间戳非法。')
  }
  if (!isValidDesignId(verified.designId)) {
    throw new Error('试运行 designId 格式非法。')
  }
  if (!Number.isSafeInteger(verified.designVersion) || verified.designVersion < 1) {
    throw new Error('试运行 designVersion 非法。')
  }
  if (!Number.isSafeInteger(verified.designRevision) || verified.designRevision < 1) {
    throw new Error('试运行 designRevision 非法。')
  }
  if (!isValidAuthoritativeGraphContentId(verified.graphContentId)) {
    throw new Error('试运行 graphContentId 非法或为占位值。')
  }
  if (
    !isNonEmptySafeString(verified.trialPolicyVersion, 128) ||
    !isNonEmptySafeString(verified.fixtureVersion, 128) ||
    !isNonEmptySafeString(verified.designContentDigest, 256) ||
    !isNonEmptySafeString(verified.planDigest, 256) ||
    !isNonEmptySafeString(verified.catalogSignature, 4096) ||
    !isNonEmptySafeString(verified.rulesVersion, 128)
  ) {
    throw new Error('试运行证据摘要缺少必要绑定字段。')
  }
  if (verified.trialPlanDigest !== undefined && !isNonEmptySafeString(verified.trialPlanDigest, 256)) {
    throw new Error('试运行 trialPlanDigest 非法。')
  }
  if (
    !Array.isArray(verified.stepCapabilities) ||
    verified.stepCapabilities.length === 0 ||
    verified.stepCapabilities.length > RELEASE_LIMITS.maxSteps
  ) {
    throw new Error('试运行步骤证据列表为空或超出上限。')
  }

  const seenStepIds = new Set<string>()
  const manualPauseStepIds = new Set<string>()
  const rawSteps: readonly ReleaseStepCapabilityEvidence[] = verified.stepCapabilities
  const stepCapabilities: ReleaseStepCapabilityEvidence[] = rawSteps.map(s => {
    if (s.status !== 'succeeded') {
      throw new Error(`步骤 ${s.stepId} 未处于 succeeded 状态，禁止构建证据摘要。`)
    }
    if (!ALLOWED_MODES.has(s.mode)) {
      throw new Error(`步骤 ${s.stepId} 运行模式 ${s.mode} 不允许构建证据摘要。`)
    }
    if (
      !isNonEmptySafeString(s.stepId, 128) ||
      !isNonEmptySafeString(s.capabilityId, 128) ||
      !Number.isSafeInteger(s.capabilityVersion) ||
      s.capabilityVersion < 1
    ) {
      throw new Error('试运行步骤证据字段非法。')
    }
    if (seenStepIds.has(s.stepId)) {
      throw new Error(`试运行步骤证据存在重复 stepId：${s.stepId}。`)
    }
    seenStepIds.add(s.stepId)
    if (s.mode === 'manual-pause') manualPauseStepIds.add(s.stepId)
    return {
      stepId: s.stepId,
      capabilityId: s.capabilityId,
      capabilityVersion: s.capabilityVersion,
      mode: s.mode,
      status: 'succeeded',
    }
  })

  const manualSeen = new Set<string>()
  for (const mid of verified.manualConfirmedStepIds) {
    if (!isNonEmptySafeString(mid, 128) || !manualPauseStepIds.has(mid) || manualSeen.has(mid)) {
      throw new Error(`人工确认步骤记录非法：${mid}。`)
    }
    manualSeen.add(mid)
  }
  const manualConfirmedStepIds = [...manualSeen].sort()
  const matrixVersion = verified.matrixVersion || RELEASE_MATRIX_VERSION
  if (!isNonEmptySafeString(matrixVersion, 128)) {
    throw new Error('试运行 matrixVersion 非法。')
  }

  const basePayload = {
    schemaVersion: RELEASE_SCHEMA_VERSION,
    evidenceLevel: 'synthetic_sandbox_only' as const,
    runId: verified.runId,
    completedAt: verified.completedAt,
    trialPolicyVersion: verified.trialPolicyVersion,
    fixtureVersion: verified.fixtureVersion,
    matrixVersion,
    designId: verified.designId,
    designVersion: verified.designVersion,
    designRevision: verified.designRevision,
    designContentDigest: verified.designContentDigest,
    planDigest: verified.planDigest,
    ...(verified.trialPlanDigest ? { trialPlanDigest: verified.trialPlanDigest } : {}),
    graphContentId: verified.graphContentId,
    catalogSignature: verified.catalogSignature,
    rulesVersion: verified.rulesVersion,
    stepCount: stepCapabilities.length,
    succeededStepCount: stepCapabilities.length,
    manualConfirmedStepIds,
    stepCapabilities,
    honestDisclaimer: RELEASE_HONEST_DISCLAIMER,
  }
  const evidenceDigest = computeDigestForSummary(basePayload)
  return {
    ...basePayload,
    evidenceDigest,
  }
}

export function validatePersistedEvidenceSummary(
  raw: unknown,
): { readonly ok: true; readonly summary: PersistedTrialEvidenceSummary } | { readonly ok: false; readonly reason: string } {
  if (!isPlainJsonObject(raw)) {
    return { ok: false, reason: '证据摘要必须是普通 JSON 对象。' }
  }
  const canon = canonicalizeReleaseJson(raw)
  if (!canon.ok) {
    return { ok: false, reason: `证据摘要未通过安全规范化校验：${canon.reason}` }
  }
  const rec = raw
  for (const key of Object.keys(rec)) {
    if (!ALLOWED_SUMMARY_KEYS.has(key)) {
      return { ok: false, reason: `证据摘要包含未授权字段：${key}。` }
    }
  }
  if (rec.schemaVersion !== RELEASE_SCHEMA_VERSION) {
    return { ok: false, reason: '证据摘要 schemaVersion 不受支持。' }
  }
  if (rec.evidenceLevel !== 'synthetic_sandbox_only') {
    return { ok: false, reason: '证据摘要等级非法。' }
  }
  if (rec.honestDisclaimer !== RELEASE_HONEST_DISCLAIMER) {
    return { ok: false, reason: '证据摘要缺少诚实免责声明。' }
  }
  if (
    !isNonEmptySafeString(rec.runId, 128) ||
    !isNonEmptySafeString(rec.trialPolicyVersion, 128) ||
    !isNonEmptySafeString(rec.fixtureVersion, 128) ||
    !isNonEmptySafeString(rec.matrixVersion, 128) ||
    !isNonEmptySafeString(rec.designContentDigest, 256) ||
    !isNonEmptySafeString(rec.planDigest, 256) ||
    !isNonEmptySafeString(rec.catalogSignature, 4096) ||
    !isNonEmptySafeString(rec.rulesVersion, 128) ||
    !isNonEmptySafeString(rec.evidenceDigest, 256)
  ) {
    return { ok: false, reason: '证据摘要缺少必要绑定字段或格式非法。' }
  }
  if (rec.trialPlanDigest !== undefined && !isNonEmptySafeString(rec.trialPlanDigest, 256)) {
    return { ok: false, reason: '证据摘要 trialPlanDigest 非法。' }
  }
  if (!isValidIsoTimestamp(rec.completedAt)) {
    return { ok: false, reason: '证据摘要 completedAt 时间戳非法。' }
  }
  if (!isValidDesignId(rec.designId)) {
    return { ok: false, reason: '证据摘要 designId 格式非法。' }
  }
  if (!Number.isSafeInteger(rec.designVersion) || (rec.designVersion as number) < 1) {
    return { ok: false, reason: '证据摘要 designVersion 非法。' }
  }
  if (!Number.isSafeInteger(rec.designRevision) || (rec.designRevision as number) < 1) {
    return { ok: false, reason: '证据摘要 designRevision 非法。' }
  }
  if (!isValidAuthoritativeGraphContentId(rec.graphContentId)) {
    return { ok: false, reason: '证据摘要 graphContentId 非法或为占位值。' }
  }
  if (
    !Array.isArray(rec.stepCapabilities) ||
    rec.stepCapabilities.length === 0 ||
    rec.stepCapabilities.length > RELEASE_LIMITS.maxSteps
  ) {
    return { ok: false, reason: '证据摘要步骤列表非法。' }
  }

  const seenStepIds = new Set<string>()
  const manualPauseStepIds = new Set<string>()
  const validatedSteps: ReleaseStepCapabilityEvidence[] = []
  for (const stepRaw of rec.stepCapabilities) {
    if (!isPlainJsonObject(stepRaw)) {
      return { ok: false, reason: '证据摘要步骤项不是普通 JSON 对象。' }
    }
    for (const k of Object.keys(stepRaw)) {
      if (!ALLOWED_STEP_CAP_KEYS.has(k)) {
        return { ok: false, reason: `证据摘要步骤项包含未授权字段：${k}。` }
      }
    }
    if (
      !isNonEmptySafeString(stepRaw.stepId, 128) ||
      !isNonEmptySafeString(stepRaw.capabilityId, 128) ||
      !Number.isSafeInteger(stepRaw.capabilityVersion) ||
      (stepRaw.capabilityVersion as number) < 1
    ) {
      return { ok: false, reason: '证据摘要步骤项核心字段非法。' }
    }
    if (stepRaw.status !== 'succeeded' || !ALLOWED_MODES.has(stepRaw.mode as ReleaseSandboxMode)) {
      return { ok: false, reason: '证据摘要仅接受全部 succeeded 且非 disabled 的受控步骤。' }
    }
    if (seenStepIds.has(stepRaw.stepId)) {
      return { ok: false, reason: `证据摘要存在重复步骤 ID：${stepRaw.stepId}。` }
    }
    seenStepIds.add(stepRaw.stepId)
    if (stepRaw.mode === 'manual-pause') manualPauseStepIds.add(stepRaw.stepId)
    validatedSteps.push({
      stepId: stepRaw.stepId,
      capabilityId: stepRaw.capabilityId,
      capabilityVersion: stepRaw.capabilityVersion as number,
      mode: stepRaw.mode as ReleaseSandboxMode,
      status: 'succeeded',
    })
  }

  if (rec.stepCount !== validatedSteps.length || rec.succeededStepCount !== validatedSteps.length) {
    return { ok: false, reason: '证据摘要步骤计数与步骤清单不一致。' }
  }
  if (!Array.isArray(rec.manualConfirmedStepIds)) {
    return { ok: false, reason: '证据摘要人工确认步骤清单不是数组。' }
  }
  const manualSeen = new Set<string>()
  for (const mid of rec.manualConfirmedStepIds) {
    if (!isNonEmptySafeString(mid, 128) || manualSeen.has(mid) || !manualPauseStepIds.has(mid)) {
      return { ok: false, reason: '证据摘要人工确认步骤 ID 非法、重复或未对应 manual-pause 步骤。' }
    }
    manualSeen.add(mid)
  }

  const recomputedDigest = computeDigestForSummary({
    trialPolicyVersion: rec.trialPolicyVersion,
    fixtureVersion: rec.fixtureVersion,
    matrixVersion: rec.matrixVersion,
    designId: rec.designId,
    designVersion: rec.designVersion as number,
    designRevision: rec.designRevision as number,
    designContentDigest: rec.designContentDigest,
    planDigest: rec.planDigest,
    ...(typeof rec.trialPlanDigest === 'string' ? { trialPlanDigest: rec.trialPlanDigest } : {}),
    graphContentId: rec.graphContentId,
    catalogSignature: rec.catalogSignature,
    rulesVersion: rec.rulesVersion,
    stepCount: validatedSteps.length,
    succeededStepCount: validatedSteps.length,
    manualConfirmedStepIds: rec.manualConfirmedStepIds as string[],
    stepCapabilities: validatedSteps,
  })
  if (recomputedDigest !== rec.evidenceDigest) {
    return { ok: false, reason: '证据摘要 evidenceDigest 校验失败（可能已被篡改）。' }
  }

  const size = measureSerializedJsonUtf8Bytes(rec)
  if (!size.ok || size.bytes > RELEASE_LIMITS.maxMetadataBytes) {
    return { ok: false, reason: '证据摘要体积超过元数据预算。' }
  }
  return { ok: true, summary: rec as unknown as PersistedTrialEvidenceSummary }
}

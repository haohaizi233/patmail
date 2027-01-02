// Minimal whitelisted trial evidence summary & strict validator for Phase 14.9.
// NEVER persists raw inputs, outputs, samples, notes, stacks, cookies, tokens, or PII.

import {
  computeReleaseEvidenceDigest,
  measureSerializedJsonUtf8Bytes,
} from './codec'
import {
  RELEASE_HONEST_DISCLAIMER,
  RELEASE_LIMITS,
  RELEASE_MATRIX_VERSION,
  RELEASE_SCHEMA_VERSION,
  type PersistedTrialEvidenceSummary,
  type ReleaseSandboxMode,
  type ReleaseStepCapabilityEvidence,
} from './contracts'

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
  'disabled',
])

export function buildPersistedTrialEvidenceSummary(
  verified: VerifiedTrialEvidenceSnapshot,
): PersistedTrialEvidenceSummary {
  const stepCapabilities: ReleaseStepCapabilityEvidence[] = verified.stepCapabilities.map(s => ({
    stepId: s.stepId,
    capabilityId: s.capabilityId,
    capabilityVersion: s.capabilityVersion,
    mode: s.mode,
    status: 'succeeded',
  }))
  const manualConfirmedStepIds = [...new Set(verified.manualConfirmedStepIds)].sort()
  const basePayload = {
    schemaVersion: RELEASE_SCHEMA_VERSION,
    evidenceLevel: 'synthetic_sandbox_only' as const,
    runId: verified.runId,
    completedAt: verified.completedAt,
    trialPolicyVersion: verified.trialPolicyVersion,
    fixtureVersion: verified.fixtureVersion,
    matrixVersion: verified.matrixVersion || RELEASE_MATRIX_VERSION,
    designId: verified.designId,
    designVersion: verified.designVersion,
    designRevision: verified.designRevision,
    designContentDigest: verified.designContentDigest,
    planDigest: verified.planDigest,
    graphContentId: verified.graphContentId,
    catalogSignature: verified.catalogSignature,
    rulesVersion: verified.rulesVersion,
    stepCount: stepCapabilities.length,
    succeededStepCount: stepCapabilities.filter(s => s.status === 'succeeded').length,
    manualConfirmedStepIds,
    stepCapabilities,
    honestDisclaimer: RELEASE_HONEST_DISCLAIMER,
  }
  const evidenceDigest = computeReleaseEvidenceDigest({
    trialPolicyVersion: basePayload.trialPolicyVersion,
    fixtureVersion: basePayload.fixtureVersion,
    matrixVersion: basePayload.matrixVersion,
    designId: basePayload.designId,
    designVersion: basePayload.designVersion,
    designRevision: basePayload.designRevision,
    designContentDigest: basePayload.designContentDigest,
    planDigest: basePayload.planDigest,
    graphContentId: basePayload.graphContentId,
    catalogSignature: basePayload.catalogSignature,
    rulesVersion: basePayload.rulesVersion,
    stepCount: basePayload.stepCount,
    succeededStepCount: basePayload.succeededStepCount,
    manualConfirmedStepIds: basePayload.manualConfirmedStepIds,
    stepCapabilities: basePayload.stepCapabilities,
  })
  return {
    ...basePayload,
    evidenceDigest,
  }
}

export function validatePersistedEvidenceSummary(
  raw: unknown,
): { readonly ok: true; readonly summary: PersistedTrialEvidenceSummary } | { readonly ok: false; readonly reason: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: '证据摘要必须是对象。' }
  }
  const rec = raw as Record<string, unknown>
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
    typeof rec.runId !== 'string' || !rec.runId ||
    typeof rec.designId !== 'string' || !rec.designId ||
    typeof rec.designContentDigest !== 'string' || !rec.designContentDigest ||
    typeof rec.planDigest !== 'string' || !rec.planDigest ||
    typeof rec.evidenceDigest !== 'string' || !rec.evidenceDigest
  ) {
    return { ok: false, reason: '证据摘要缺少必要绑定字段。' }
  }
  if (!Array.isArray(rec.stepCapabilities) || rec.stepCapabilities.length === 0 || rec.stepCapabilities.length > RELEASE_LIMITS.maxSteps) {
    return { ok: false, reason: '证据摘要步骤列表非法。' }
  }
  for (const stepRaw of rec.stepCapabilities) {
    if (!stepRaw || typeof stepRaw !== 'object' || Array.isArray(stepRaw)) {
      return { ok: false, reason: '证据摘要步骤项不是对象。' }
    }
    const step = stepRaw as Record<string, unknown>
    for (const k of Object.keys(step)) {
      if (!ALLOWED_STEP_CAP_KEYS.has(k)) {
        return { ok: false, reason: `证据摘要步骤项包含未授权字段：${k}。` }
      }
    }
    if (step.status !== 'succeeded' || !ALLOWED_MODES.has(step.mode as ReleaseSandboxMode)) {
      return { ok: false, reason: '证据摘要仅接受全部 succeeded 的受控步骤。' }
    }
  }
  const size = measureSerializedJsonUtf8Bytes(rec)
  if (!size.ok || size.bytes > RELEASE_LIMITS.maxMetadataBytes) {
    return { ok: false, reason: '证据摘要体积超过元数据预算。' }
  }
  return { ok: true, summary: rec as unknown as PersistedTrialEvidenceSummary }
}

// Single authoritative pure eligibility assessment engine for Phase 14.9.
// Shared by UI preview, host service pre-commit, and repository validation.
// Computes both static RC eligibility and live effective state (stale detection).

import type { CapabilityDefinition } from '../capabilities/types'
import { CAPABILITY_DEFINITIONS } from '../capabilities/registry'
import { computeDesignContentDigest } from '../designs/codec'
import type { DesignHead, DesignRecordHealth, DesignVersion } from '../designs/contracts'
import { TRIAL_FIXTURE_VERSION, TRIAL_POLICY_VERSION } from '../trials/contracts'
import { buildQualificationPlan } from './candidate-plan'
import {
  RELEASE_HONEST_DISCLAIMER,
  RELEASE_SCHEMA_VERSION,
  isValidAuthoritativeGraphContentId,
  type EligibilityAssessment,
  type EligibilityBaseline,
  type ReleaseDiagnostic,
  type ReleaseEffectiveState,
  type ReleaseLiveContext,
  type ReleasePersistedState,
  type ReleaseStaleReason,
  type ReleaseStepAssessment,
} from './contracts'
import { computeReleaseAssessmentDigest } from './digests'
import type { VerifiedTrialEvidenceSnapshot } from './evidence'
import {
  evaluateReleaseCapability,
  getReleaseEligibilityPolicy,
  type ReleaseEligibilityPolicySnapshot,
} from './policy'

export interface AssessReleaseEligibilityInput {
  readonly head: DesignHead | null
  readonly version: DesignVersion | null
  readonly designHealth?: DesignRecordHealth
  readonly catalogCapabilities?: readonly CapabilityDefinition[]
  readonly catalogSignature: string
  readonly rulesVersion: string
  readonly graphContentId: string
  readonly policy?: ReleaseEligibilityPolicySnapshot
  readonly verifiedEvidence: VerifiedTrialEvidenceSnapshot | null
  readonly expectedTrialPolicyVersion?: string
  readonly expectedFixtureVersion?: string
  readonly expectedTrialPlanDigest?: string
}

export function assessReleaseEligibility(
  input: AssessReleaseEligibilityInput,
): EligibilityAssessment {
  const policy = input.policy ?? getReleaseEligibilityPolicy()
  const catalogCaps = input.catalogCapabilities ?? CAPABILITY_DEFINITIONS
  const capMap = new Map<string, CapabilityDefinition>()
  for (const cap of catalogCaps) capMap.set(cap.id, cap)

  const blockingItems: ReleaseDiagnostic[] = []
  const reviewItems: ReleaseDiagnostic[] = []
  const verifiedItems: ReleaseDiagnostic[] = []
  const uncoveredCapabilities = new Set<string>()
  const stepAssessments: ReleaseStepAssessment[] = []
  const effectSummarySet = new Set<EligibilityAssessment['effectSummary'][number]>()

  const makeBaseline = (planDigest: string): EligibilityBaseline => ({
    designId: input.head?.designId ?? input.version?.designId ?? '',
    designVersion: input.version?.version ?? input.head?.headVersion ?? 0,
    designRevision: input.head?.revision ?? 0,
    designContentDigest: input.version?.contentDigest ?? input.head?.contentDigest ?? '',
    planDigest,
    graphContentId: input.graphContentId,
    catalogSignature: input.catalogSignature,
    rulesVersion: input.rulesVersion,
    policyVersion: policy.policyVersion,
    policyDigest: policy.policyDigest,
  })

  if (!isValidAuthoritativeGraphContentId(input.graphContentId)) {
    blockingItems.push({
      code: 'RELEASE_GRAPH_UNAVAILABLE',
      severity: 'error',
      category: 'stale',
      message: '当前知识海洋图谱版本无法核验或为占位值，已阻断候选审核。',
      nextAction: '请确认图谱指针文件可用后重新审阅。',
    })
  }
  if (input.designHealth && input.designHealth.status !== 'ok') {
    blockingItems.push({
      code: 'RELEASE_DESIGN_UNHEALTHY',
      severity: 'error',
      category: 'design',
      message: '当前设计记录健康状态异常，已阻断候选审核。',
      nextAction: '请检查设计版本完整性后重试。',
    })
  }
  if (!input.head || !input.version) {
    blockingItems.push({
      code: 'RELEASE_DESIGN_MISSING',
      severity: 'error',
      category: 'design',
      message: '未读取到权威个人设计版本，无法审核发布候选。',
    })
    return finalizeAssessment(
      blockingItems,
      reviewItems,
      verifiedItems,
      stepAssessments,
      [],
      [],
      'none',
      makeBaseline(''),
    )
  }
  if (input.head.lifecycle !== 'active') {
    blockingItems.push({
      code: 'RELEASE_DESIGN_ARCHIVED',
      severity: 'error',
      category: 'design',
      message: '已归档设计不可创建发布候选。',
      nextAction: '如需审核，请先取消归档。',
    })
  }
  if (input.head.compatibilityStatus !== 'compatible') {
    blockingItems.push({
      code: 'RELEASE_DESIGN_INCOMPATIBLE',
      severity: 'error',
      category: 'design',
      message: '当前设计版本与权威能力目录不兼容，请先重新审阅并保存新版本。',
    })
  }
  if (input.head.scopeKey !== input.version.scopeKey || input.head.designId !== input.version.designId) {
    blockingItems.push({
      code: 'RELEASE_DESIGN_IDENTITY_MISMATCH',
      severity: 'error',
      category: 'design',
      message: '设计头与版本记录的作用域或设计 ID 不一致，已阻断审核。',
    })
  }
  if (input.head.headVersion !== input.version.version) {
    blockingItems.push({
      code: 'RELEASE_DESIGN_VERSION_MISMATCH',
      severity: 'error',
      category: 'stale',
      message: `当前读取的设计版本（v${input.version.version}）与最新头版本（v${input.head.headVersion}）不一致，请刷新后重试。`,
    })
  }
  let recomputedContentDigest = ''
  try {
    recomputedContentDigest = computeDesignContentDigest(input.version.content)
  } catch {
    recomputedContentDigest = ''
  }
  if (
    !recomputedContentDigest ||
    recomputedContentDigest !== input.version.contentDigest ||
    input.version.contentDigest !== input.head.contentDigest
  ) {
    blockingItems.push({
      code: 'RELEASE_DESIGN_DIGEST_MISMATCH',
      severity: 'error',
      category: 'stale',
      message: '当前读取的设计内容摘要与最新头记录不一致，请刷新后重试。',
    })
  }

  // Always rebuild QualificationPlan authoritatively from version.content (no planOverride bypass).
  const planRes = buildQualificationPlan({
    content: input.version.content,
    catalogCapabilities: catalogCaps,
    catalogSignature: input.catalogSignature,
    rulesVersion: input.rulesVersion,
    graphContentId: input.graphContentId,
    policy,
  })

  if (!planRes.ok || !planRes.plan) {
    for (const d of planRes.diagnostics) {
      if (d.severity === 'error') {
        if (!blockingItems.some(b => b.code === d.code && b.stepId === d.stepId && b.path === d.path)) {
          blockingItems.push(d)
        }
      } else {
        reviewItems.push(d)
      }
    }
    return finalizeAssessment(
      blockingItems,
      reviewItems,
      verifiedItems,
      stepAssessments,
      [],
      [],
      'none',
      makeBaseline(''),
    )
  }

  const plan = planRes.plan
  const ev = input.verifiedEvidence
  const expectedTrialPolicyVersion = input.expectedTrialPolicyVersion ?? TRIAL_POLICY_VERSION
  const expectedFixtureVersion = input.expectedFixtureVersion ?? TRIAL_FIXTURE_VERSION
  let evidenceLevel: 'none' | 'synthetic_sandbox_only' = 'none'
  let evidenceMatchesBaseline = false

  if (!ev) {
    blockingItems.push({
      code: 'RELEASE_EVIDENCE_MISSING',
      severity: 'error',
      category: 'evidence',
      message: '缺少当前会话有效的受控沙箱试运行证据。',
      nextAction: '请前往沙箱试运行并完成全部步骤后再进入发布审核。',
    })
  } else {
    const mismatchReasons: string[] = []
    if (ev.terminalStatus !== 'succeeded') mismatchReasons.push('试运行终态非 succeeded')
    if (ev.scopeKey !== input.head.scopeKey) mismatchReasons.push('作用域不一致')
    if (ev.trialPolicyVersion !== expectedTrialPolicyVersion) mismatchReasons.push('试运行策略版本不一致')
    if (ev.fixtureVersion !== expectedFixtureVersion) mismatchReasons.push('试运行夹具版本不一致')
    if (ev.matrixVersion !== policy.matrixVersion) mismatchReasons.push('准入矩阵版本不一致')
    if (ev.designId !== input.head.designId) mismatchReasons.push('设计 ID 不一致')
    if (ev.designVersion !== input.version.version) mismatchReasons.push('设计版本号不一致')
    if (ev.designRevision !== input.head.revision) mismatchReasons.push('设计修订号不一致')
    if (ev.designContentDigest !== input.version.contentDigest) mismatchReasons.push('设计内容摘要不一致')
    if (ev.planDigest !== plan.planDigest) mismatchReasons.push('资格计划摘要不一致')
    if (input.expectedTrialPlanDigest && ev.trialPlanDigest !== input.expectedTrialPlanDigest) {
      mismatchReasons.push('试运行执行计划摘要不一致')
    }
    if (ev.graphContentId !== input.graphContentId) mismatchReasons.push('图谱内容 ID 不一致')
    if (ev.catalogSignature !== input.catalogSignature) mismatchReasons.push('能力目录签名不一致')
    if (ev.rulesVersion !== input.rulesVersion) mismatchReasons.push('规则版本不一致')

    const seenEvSteps = new Set<string>()
    const manualPauseSteps = new Set<string>()
    if (ev.stepCapabilities.length !== plan.steps.length) {
      mismatchReasons.push('步骤数量与试运行证据不一致')
    } else {
      for (let i = 0; i < plan.steps.length; i += 1) {
        const ps = plan.steps[i]
        const es = ev.stepCapabilities[i]
        if (ps.mode === 'manual-pause') manualPauseSteps.add(ps.stepId)
        if (seenEvSteps.has(es.stepId)) {
          mismatchReasons.push(`步骤 ${es.stepId} 证据重复`)
          continue
        }
        seenEvSteps.add(es.stepId)
        if (
          es.stepId !== ps.stepId ||
          es.capabilityId !== ps.capabilityId ||
          es.capabilityVersion !== ps.capabilityVersion ||
          es.mode !== ps.mode ||
          es.mode === 'disabled' ||
          es.status !== 'succeeded'
        ) {
          mismatchReasons.push(`步骤 ${ps.stepId} 证据、模式或状态不匹配`)
        }
      }
    }

    const manualSeen = new Set<string>()
    for (const mid of ev.manualConfirmedStepIds) {
      if (manualSeen.has(mid) || !manualPauseSteps.has(mid)) {
        mismatchReasons.push(`人工确认步骤记录非法：${mid}`)
      }
      manualSeen.add(mid)
    }

    if (mismatchReasons.length > 0) {
      blockingItems.push({
        code: 'RELEASE_EVIDENCE_MISMATCH',
        severity: 'error',
        category: 'evidence',
        message: `受控试运行证据与当前候选基线不一致：${mismatchReasons.join('；')}。`,
        nextAction: '请重新执行一次受控沙箱试运行。',
      })
    } else {
      evidenceLevel = 'synthetic_sandbox_only'
      evidenceMatchesBaseline = true
      verifiedItems.push({
        code: 'RELEASE_TRIAL_EVIDENCE_VERIFIED',
        severity: 'info',
        category: 'evidence',
        message: RELEASE_HONEST_DISCLAIMER,
      })
    }
  }

  for (let i = 0; i < plan.steps.length; i += 1) {
    const planStep = plan.steps[i]
    const rawStep = input.version.content.steps[i]
    const cap = capMap.get(planStep.capabilityId)
    const decision = evaluateReleaseCapability(
      planStep.capabilityId,
      planStep.capabilityVersion,
      cap,
      policy,
    )
    const effects = decision.eligible ? decision.entry.effectSet : decision.effectSet
    for (const eff of effects) effectSummarySet.add(eff)

    if (!decision.eligible) {
      if (
        decision.code === 'RELEASE_CAPABILITY_UNCOVERED' ||
        decision.code === 'RELEASE_CAPABILITY_UNAUDITED' ||
        decision.code === 'RELEASE_CAPABILITY_UNKNOWN'
      ) {
        uncoveredCapabilities.add(`${planStep.capabilityId}@v${planStep.capabilityVersion}`)
      }
      blockingItems.push({
        code: decision.code,
        severity: 'error',
        category: 'policy',
        stepId: planStep.stepId,
        path: `steps.${planStep.stepId}`,
        message: decision.reason,
        nextAction: decision.requiresExtraAudit
          ? '需额外生产审计阶段完成真实接口/产物验证后方可准入。'
          : '请移除或替换为已审核的纯本地能力。',
      })
      stepAssessments.push({
        stepId: planStep.stepId,
        title: planStep.title,
        capabilityId: planStep.capabilityId,
        capabilityVersion: planStep.capabilityVersion,
        mode: decision.mode,
        eligible: false,
        requiresExtraAudit: decision.requiresExtraAudit,
        effectSet: effects,
        verificationLevel: decision.verificationLevel,
        evidenceStatus: evidenceMatchesBaseline ? 'verified' : ev ? 'mismatch' : 'missing',
        conclusionLabel: decision.requiresExtraAudit ? '阻断 · 需额外生产审计' : '阻断',
        reason: decision.reason,
      })
      continue
    }

    let manualBlocked = false
    if (decision.entry.rejectsDefaultTrueConfirmed) {
      const confirmedBinding = rawStep?.bindings?.confirmed
      if (confirmedBinding?.source === 'const' && confirmedBinding.value === true) {
        manualBlocked = true
        blockingItems.push({
          code: 'RELEASE_MANUAL_CONFIRM_DEFAULT_TRUE',
          severity: 'error',
          category: 'manual',
          stepId: planStep.stepId,
          path: `steps.${planStep.stepId}.confirmed`,
          message: '禁止将 manual.confirm 的 confirmed 常量设为 true 或采纳注册表默认值充当人工确认。',
          nextAction: '请移除 confirmed=true 默认绑定，并确保试运行中执行了真实人工暂停确认。',
        })
      } else if (
        evidenceMatchesBaseline &&
        ev &&
        !ev.manualConfirmedStepIds.includes(planStep.stepId)
      ) {
        manualBlocked = true
        blockingItems.push({
          code: 'RELEASE_MANUAL_CONFIRM_MISSING_EVIDENCE',
          severity: 'error',
          category: 'manual',
          stepId: planStep.stepId,
          path: `steps.${planStep.stepId}`,
          message: 'manual.confirm 步骤缺少本会话真实人工暂停确认记录。',
          nextAction: '请在沙箱试运行中人工点击确认后再审核。',
        })
      } else {
        reviewItems.push({
          code: 'RELEASE_MANUAL_CONFIRM_REMINDER',
          severity: 'warning',
          category: 'manual',
          stepId: planStep.stepId,
          message: '包含人工确认步骤：未来生产执行阶段仍需独立人工确认门禁。',
        })
      }
    }

    if (!manualBlocked) {
      verifiedItems.push({
        code: 'RELEASE_STEP_POLICY_VERIFIED',
        severity: 'info',
        category: 'policy',
        stepId: planStep.stepId,
        message: `${planStep.title}（${planStep.capabilityId}@v${planStep.capabilityVersion}）已通过静态策略检查。`,
      })
    }

    stepAssessments.push({
      stepId: planStep.stepId,
      title: planStep.title,
      capabilityId: planStep.capabilityId,
      capabilityVersion: planStep.capabilityVersion,
      mode: decision.entry.mode,
      eligible: !manualBlocked,
      requiresExtraAudit: false,
      effectSet: effects,
      verificationLevel: decision.entry.verificationLevel,
      evidenceStatus: evidenceMatchesBaseline ? 'verified' : ev ? 'mismatch' : 'missing',
      conclusionLabel: manualBlocked ? '阻断 · 人工确认未通过' : '候选可审核',
      reason: manualBlocked ? '人工确认语义未满足要求。' : decision.entry.reason,
    })
  }

  return finalizeAssessment(
    blockingItems,
    reviewItems,
    verifiedItems,
    stepAssessments,
    [...effectSummarySet].sort(),
    [...uncoveredCapabilities].sort(),
    evidenceLevel,
    makeBaseline(plan.planDigest),
  )
}

function finalizeAssessment(
  blockingItems: readonly ReleaseDiagnostic[],
  reviewItems: readonly ReleaseDiagnostic[],
  verifiedItems: readonly ReleaseDiagnostic[],
  stepAssessments: readonly ReleaseStepAssessment[],
  effectSummary: readonly EligibilityAssessment['effectSummary'][number][],
  uncoveredCapabilities: readonly string[],
  evidenceLevel: 'none' | 'synthetic_sandbox_only',
  baseline: EligibilityBaseline,
): EligibilityAssessment {
  const canConfirm = blockingItems.length === 0
  const status = canConfirm ? 'eligible_for_confirmation' : 'blocked'
  const assessmentDigest = computeReleaseAssessmentDigest({
    schemaVersion: RELEASE_SCHEMA_VERSION,
    status,
    canConfirm,
    executionAllowed: false,
    evidenceLevel,
    blockingItems,
    reviewItems,
    verifiedItems,
    uncoveredCapabilities,
    baseline,
  })
  return {
    schemaVersion: RELEASE_SCHEMA_VERSION,
    status,
    canConfirm,
    executionAllowed: false,
    evidenceLevel,
    blockingItems,
    reviewItems,
    verifiedItems,
    stepAssessments,
    effectSummary,
    uncoveredCapabilities,
    baseline,
    assessmentDigest,
  }
}

export interface LiveEffectiveStateInput {
  readonly state: ReleasePersistedState
  readonly designId: string
  readonly designVersion: number
  readonly designRevision: number
  readonly designContentDigest: string
  readonly graphContentId: string
  readonly catalogSignature: string
  readonly rulesVersion: string
  readonly policyVersion: string
  readonly policyDigest: string
}

export interface LiveEffectiveStateResult {
  readonly effectiveState: ReleaseEffectiveState
  readonly staleReasons: readonly ReleaseStaleReason[]
  readonly displayLabel: string
}

/**
 * Compute live effective state dynamically against authoritative design, graph, catalog, rules & policy.
 * Fails closed when authoritative graphContentId is unavailable or a placeholder.
 */
export function computeLiveReleaseEffectiveState(
  record: LiveEffectiveStateInput,
  live: ReleaseLiveContext,
): LiveEffectiveStateResult {
  if (record.state === 'revoked') {
    return {
      effectiveState: 'revoked',
      staleReasons: [],
      displayLabel: '已撤销（不可恢复执行）',
    }
  }

  const staleReasons: ReleaseStaleReason[] = []
  if (live.designHealth.status !== 'ok') {
    staleReasons.push('design_unhealthy')
  }
  if (!live.designHead) {
    staleReasons.push('design_missing')
  } else {
    if (live.designHead.lifecycle !== 'active') staleReasons.push('design_archived')
    if (live.designHead.compatibilityStatus !== 'compatible') staleReasons.push('design_incompatible')
    if (live.designHead.headVersion !== record.designVersion) staleReasons.push('design_version_changed')
    if (live.designHead.revision !== record.designRevision) staleReasons.push('design_revision_changed')
    if (live.designHead.contentDigest !== record.designContentDigest) staleReasons.push('design_digest_changed')
  }
  if (!isValidAuthoritativeGraphContentId(live.graphContentId)) {
    staleReasons.push('graph_unavailable')
  } else if (live.graphContentId !== record.graphContentId) {
    staleReasons.push('graph_changed')
  }
  if (live.catalogSignature !== record.catalogSignature) staleReasons.push('catalog_changed')
  if (live.rulesVersion !== record.rulesVersion) staleReasons.push('rules_changed')
  if (live.policyVersion !== record.policyVersion) staleReasons.push('policy_version_changed')
  if (live.policyDigest !== record.policyDigest) staleReasons.push('policy_digest_changed')

  if (staleReasons.length > 0) {
    const graphUnavailable = staleReasons.includes('graph_unavailable')
    return {
      effectiveState: 'stale',
      staleReasons,
      displayLabel: graphUnavailable ? '当前图谱无法核验' : '历史审核通过 · 当前已失效',
    }
  }

  return {
    effectiveState: 'qualified',
    staleReasons: [],
    displayLabel: '资格已通过 · 未授权执行',
  }
}

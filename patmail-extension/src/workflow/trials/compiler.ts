// Pure TrialPlan compiler for Phase 14.8 controlled sandbox trials.
// Compiles strictly from an immutable saved DesignVersion + DesignHead.
// Produces an isolated TrialPlan (kind: 'ocean-sandbox-trial', executionAllowed: false, trialOnly: true).
// NEVER compiles temp drafts (ko-temp-*), archived heads, corrupt/unsupported versions, or unapproved capabilities.

import {
  DESIGN_SCHEMA_VERSION,
  type DesignHead,
  type DesignVersion,
} from '../designs/contracts'
import {
  evaluateStoredVersionCompatibility,
  sanitizeAndValidateDesignSource,
  sanitizeAndValidateVerificationBasis,
  validateDesignContent,
} from '../designs/validation'
import {
  TRIAL_FIXTURE_VERSION,
  TRIAL_PLAN_SCHEMA_VERSION,
  type TrialCompiledStep,
  type TrialDiagnostic,
  type TrialPlan,
  type TrialPolicySnapshot,
} from './contracts'
import { computeCanonicalDigest } from './fixtures'
import { TRIAL_LIMITS } from './limits'
import { evaluateTrialCapability, getTrialPolicySnapshot } from './policy'

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export interface CompileTrialPlanArgs {
  readonly head: DesignHead
  readonly version: DesignVersion
  readonly policy?: TrialPolicySnapshot
  readonly expectedCatalogSignature?: string
  readonly expectedRulesVersion?: string
  readonly now?: () => string
}

export function compileDesignVersionToTrialPlan(args: CompileTrialPlanArgs): TrialPlan {
  const { head, version } = args
  const policy = args.policy ?? getTrialPolicySnapshot()
  const nowIso = (args.now ?? (() => new Date().toISOString()))()
  const diagnostics: TrialDiagnostic[] = []
  const fixtureIds = new Set<string>()
  let hasManualPause = false
  let hasArtifactPreview = false
  let hasFixtureSteps = false

  const failPlan = (): TrialPlan => ({
    kind: 'ocean-trial-plan',
    schemaVersion: TRIAL_PLAN_SCHEMA_VERSION,
    policyVersion: policy.policyVersion,
    fixtureVersion: TRIAL_FIXTURE_VERSION,
    executionAllowed: false,
    trialOnly: true,
    scopeKey: head.scopeKey,
    designId: head.designId,
    designVersion: version.version,
    designRevision: head.revision,
    contentDigest: version.contentDigest,
    title: version.content?.title ?? head.title,
    source: { ...version.source },
    inputs: version.content?.inputs ? [...version.content.inputs] : [],
    steps: [],
    fixtureIds: [],
    hasManualPause: false,
    hasArtifactPreview: false,
    hasFixtureSteps: false,
    runnable: false,
    planDigest: '',
    diagnostics,
    createdAt: nowIso,
  })

  // 1. Block temp drafts & mismatched identities
  if (!head.designId.startsWith('kd_') || head.designId.startsWith('ko-temp-')) {
    diagnostics.push({
      code: 'TRIAL_TEMP_DRAFT_BLOCKED',
      severity: 'error',
      message: '临时草稿不可直接试运行，请先保存为正式个人设计版本。',
    })
    return failPlan()
  }
  if (head.lifecycle === 'archived') {
    diagnostics.push({
      code: 'TRIAL_DESIGN_ARCHIVED',
      severity: 'error',
      message: '已归档的设计不允许启动试运行，请先恢复归档。',
    })
    return failPlan()
  }
  if (version.schemaVersion !== DESIGN_SCHEMA_VERSION) {
    diagnostics.push({
      code: 'TRIAL_UNSUPPORTED_SCHEMA',
      severity: 'error',
      message: `不支持的设计版本 schemaVersion=${String(version.schemaVersion)}，已阻断试运行。`,
    })
    return failPlan()
  }
  const cleanSource = sanitizeAndValidateDesignSource(version.source)
  if (!cleanSource.ok) {
    diagnostics.push({
      code: 'TRIAL_INVALID_SOURCE',
      severity: 'error',
      message: cleanSource.message,
    })
    return failPlan()
  }
  const cleanBasis = sanitizeAndValidateVerificationBasis(version.verificationBasis)
  if (!cleanBasis.ok) {
    diagnostics.push({
      code: 'TRIAL_INVALID_VERIFICATION_BASIS',
      severity: 'error',
      message: cleanBasis.message,
    })
    return failPlan()
  }
  if (head.scopeKey !== version.scopeKey || head.designId !== version.designId) {
    diagnostics.push({
      code: 'TRIAL_IDENTITY_MISMATCH',
      severity: 'error',
      message: '设计头与版本记录的作用域或设计标识不一致。',
    })
    return failPlan()
  }
  if (head.headVersion !== version.version) {
    diagnostics.push({
      code: 'TRIAL_STALE_VERSION',
      severity: 'error',
      message: `仅允许试运行当前最新版本 v${head.headVersion}；如需试运行历史版本 v${version.version}，请先执行版本恢复。`,
    })
    return failPlan()
  }
  if (head.contentDigest !== version.contentDigest) {
    diagnostics.push({
      code: 'TRIAL_DIGEST_MISMATCH',
      severity: 'error',
      message: '设计头与版本正文的内容摘要不一致，已阻断试运行。',
    })
    return failPlan()
  }

  // 2. Compatibility & validation check
  const compat = evaluateStoredVersionCompatibility(version)
  if (compat.status !== 'compatible') {
    diagnostics.push({
      code: 'TRIAL_INCOMPATIBLE_VERSION',
      severity: 'error',
      message: compat.reasons[0] ?? '当前设计版本与能力目录不兼容，请先在编辑器中修复并重新保存。',
    })
    return failPlan()
  }
  const validated = validateDesignContent(version.content, {
    requireZeroReview: true,
    ...(args.expectedCatalogSignature ? { expectedCatalogSignature: args.expectedCatalogSignature } : {}),
    ...(args.expectedRulesVersion ? { expectedRulesVersion: args.expectedRulesVersion } : {}),
  })
  if (!validated.ok) {
    const remaining = [...validated.blockingItems, ...validated.reviewItems].filter(item => {
      if (item.code !== 'HANDOFF_UNSUPPORTED_OPERATION_TYPE' || !item.stepId) return true
      const step = version.content.steps.find(s => s.stepId === item.stepId)
      if (!step) return true
      // Phase 14.8 TrialPolicy explicitly authorizes admitted fixture / manual-pause capabilities
      // independently of Phase 14.6's pure-only handoff restriction.
      return !evaluateTrialCapability(step.capabilityId, step.capabilityVersion, policy).allowed
    })
    if (remaining.length > 0) {
      for (const item of remaining.slice(0, 8)) {
        diagnostics.push({
          code: item.code,
          severity: 'error',
          message: item.message,
          ...(item.stepId ? { stepId: item.stepId } : {}),
        })
      }
      return failPlan()
    }
  }

  const content = version.content
  // 3. Structural budgets
  if (content.inputs.length > TRIAL_LIMITS.maxInputs) {
    diagnostics.push({
      code: 'TRIAL_INPUTS_LIMIT_EXCEEDED',
      severity: 'error',
      message: `设计输入数量超过试运行上限（最大 ${TRIAL_LIMITS.maxInputs} 项）。`,
    })
    return failPlan()
  }
  if (content.steps.length === 0) {
    diagnostics.push({
      code: 'TRIAL_EMPTY_STEPS',
      severity: 'error',
      message: '设计不包含任何可执行步骤。',
    })
    return failPlan()
  }
  if (content.steps.length > TRIAL_LIMITS.maxSteps) {
    diagnostics.push({
      code: 'TRIAL_STEPS_LIMIT_EXCEEDED',
      severity: 'error',
      message: `设计步骤数量超过试运行上限（最大 ${TRIAL_LIMITS.maxSteps} 步）。`,
    })
    return failPlan()
  }

  let totalBindings = 0
  const seenStepIds = new Set<string>()
  const compiledSteps: TrialCompiledStep[] = []
  const previewOnlyStepIds = new Set<string>()

  for (let i = 0; i < content.steps.length; i += 1) {
    const step = content.steps[i]
    if (DANGEROUS_KEYS.has(step.stepId) || seenStepIds.has(step.stepId)) {
      diagnostics.push({
        code: 'TRIAL_INVALID_STEP_ID',
        severity: 'error',
        stepId: step.stepId,
        message: `步骤标识「${step.stepId}」重复或包含禁止关键字。`,
      })
      continue
    }

    const decision = evaluateTrialCapability(step.capabilityId, step.capabilityVersion, policy)
    if (!decision.allowed) {
      diagnostics.push({
        code: decision.code,
        severity: 'error',
        stepId: step.stepId,
        capabilityId: step.capabilityId,
        message: decision.reason,
      })
      continue
    }

    const bindingEntries = Object.entries(step.bindings ?? {})
    totalBindings += bindingEntries.length
    if (totalBindings > TRIAL_LIMITS.maxBindings) {
      diagnostics.push({
        code: 'TRIAL_BINDINGS_LIMIT_EXCEEDED',
        severity: 'error',
        stepId: step.stepId,
        message: `参数绑定总数超过试运行上限（最大 ${TRIAL_LIMITS.maxBindings} 项）。`,
      })
      break
    }

    for (const [paramKey, binding] of bindingEntries) {
      if (DANGEROUS_KEYS.has(paramKey)) {
        diagnostics.push({
          code: 'TRIAL_DANGEROUS_KEY',
          severity: 'error',
          stepId: step.stepId,
          field: paramKey,
          message: `步骤「${step.title}」参数包含禁止关键字「${paramKey}」。`,
        })
      }
      if (binding.source === 'step') {
        if (binding.stepId === step.stepId) {
          diagnostics.push({
            code: 'TRIAL_SELF_REFERENCE',
            severity: 'error',
            stepId: step.stepId,
            field: paramKey,
            message: `步骤「${step.title}」禁止引用自身输出。`,
          })
        } else if (!seenStepIds.has(binding.stepId)) {
          diagnostics.push({
            code: 'TRIAL_FORWARD_REFERENCE',
            severity: 'error',
            stepId: step.stepId,
            field: paramKey,
            message: `步骤「${step.title}」引用了尚未执行的步骤「${binding.stepId}」。`,
          })
        } else if (previewOnlyStepIds.has(binding.stepId) && binding.path === 'artifactId') {
          diagnostics.push({
            code: 'TRIAL_PREVIEW_ARTIFACT_CONSUMED',
            severity: 'error',
            stepId: step.stepId,
            field: paramKey,
            message: `上游 Excel 步骤仅生成结构预览，不能作为真实文件产物 artifactId 传递给「${step.title}」。`,
          })
        }
      }
    }

    const mode = decision.entry.mode
    if (mode === 'fixture') {
      hasFixtureSteps = true
      if (decision.entry.fixtureId) fixtureIds.add(decision.entry.fixtureId)
    } else if (mode === 'artifact-preview') {
      hasArtifactPreview = true
      previewOnlyStepIds.add(step.stepId)
    } else if (mode === 'manual-pause') {
      hasManualPause = true
    }

    seenStepIds.add(step.stepId)
    const dependsOn = [
      ...new Set(
        bindingEntries
          .filter(([, b]) => b.source === 'step' && seenStepIds.has(b.stepId) && b.stepId !== step.stepId)
          .map(([, b]) => (b as { source: 'step'; stepId: string }).stepId),
      ),
    ]
    compiledSteps.push({
      index: i,
      stepId: step.stepId,
      capabilityId: step.capabilityId,
      capabilityVersion: step.capabilityVersion,
      title: step.title,
      mode,
      dependsOn,
      bindings: { ...step.bindings },
      ...(step.declaredOutputItemFields ? { declaredOutputItemFields: { ...step.declaredOutputItemFields } } : {}),
      ...(decision.entry.fixtureId ? { fixtureId: decision.entry.fixtureId } : {}),
      requiresHumanConfirm: Boolean(decision.entry.requiresHumanConfirm || mode === 'manual-pause'),
    })
  }

  const hasErrors = diagnostics.some(d => d.severity === 'error')
  // Add informative disclosure notices for non-pure modes
  if (!hasErrors) {
    if (hasFixtureSteps) {
      diagnostics.push({
        code: 'TRIAL_NOTICE_SIMULATION',
        severity: 'info',
        message: '本计划包含「模拟查询」步骤，仅使用离线合成夹具，不会访问知易通接口。',
      })
    }
    if (hasArtifactPreview) {
      diagnostics.push({
        code: 'TRIAL_NOTICE_PREVIEW',
        severity: 'info',
        message: '本计划包含「仅产物预览」步骤，不会生成真实 XLSX 文件或触发下载。',
      })
    }
    if (hasManualPause) {
      diagnostics.push({
        code: 'TRIAL_NOTICE_MANUAL_PAUSE',
        severity: 'info',
        message: '本计划包含「人工暂停」步骤，试运行将停在对应节点等待显式确认或拒绝。',
      })
    }
  }

  const plan: TrialPlan = {
    kind: 'ocean-trial-plan',
    schemaVersion: TRIAL_PLAN_SCHEMA_VERSION,
    policyVersion: policy.policyVersion,
    fixtureVersion: TRIAL_FIXTURE_VERSION,
    executionAllowed: false,
    trialOnly: true,
    scopeKey: head.scopeKey,
    designId: head.designId,
    designVersion: version.version,
    designRevision: head.revision,
    contentDigest: version.contentDigest,
    title: content.title,
    source: { ...version.source },
    inputs: [...content.inputs],
    steps: hasErrors ? [] : compiledSteps,
    fixtureIds: [...fixtureIds],
    hasManualPause,
    hasArtifactPreview,
    hasFixtureSteps,
    runnable: !hasErrors && compiledSteps.length > 0,
    planDigest: '',
    diagnostics,
    createdAt: nowIso,
  }
  return {
    ...plan,
    planDigest: plan.runnable ? computeTrialPlanDigest(plan) : '',
  }
}

/**
 * Deterministic digest over the compiled plan structure (excludes createdAt).
 */
export function computeTrialPlanDigest(plan: TrialPlan): string {
  return computeCanonicalDigest(
    {
      designId: plan.designId,
      designVersion: plan.designVersion,
      contentDigest: plan.contentDigest,
      policyVersion: plan.policyVersion,
      fixtureVersion: plan.fixtureVersion,
      steps: plan.steps.map(s => ({
        stepId: s.stepId,
        capabilityId: s.capabilityId,
        capabilityVersion: s.capabilityVersion,
        mode: s.mode,
        bindings: s.bindings,
      })),
    },
    'tpd',
  )
}

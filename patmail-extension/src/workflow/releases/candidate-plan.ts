// Pure QualificationPlan builder (strictly non-executable, NOT a CompiledWorkflowPlan).
// Performs structural bijection, DAG/forward-ref/cycle checks, unknown param rejection,
// prototype-key defense, and authoritative default materialization (never defaulting manual.confirm.confirmed=true).

import type { CapabilityDefinition } from '../capabilities/types'
import { CAPABILITY_DEFINITIONS } from '../capabilities/registry'
import type { DesignBindingV1, DesignContentV1, DesignInputV1, DesignStepV1 } from '../designs/contracts'
import {
  canonicalizeReleaseJson,
  computeQualificationPlanDigest,
} from './codec'
import {
  QUALIFICATION_PLAN_KIND,
  RELEASE_LIMITS,
  RELEASE_SCHEMA_VERSION,
  type QualificationPlan,
  type QualificationPlanStep,
  type ReleaseDiagnostic,
} from './contracts'
import {
  getReleaseEligibilityPolicy,
  type ReleaseEligibilityPolicySnapshot,
} from './policy'

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export interface BuildQualificationPlanInput {
  readonly content: DesignContentV1
  readonly catalogCapabilities?: readonly CapabilityDefinition[]
  readonly catalogSignature: string
  readonly rulesVersion: string
  readonly graphContentId: string
  readonly policy?: ReleaseEligibilityPolicySnapshot
}

export type BuildQualificationPlanResult =
  | { readonly ok: true; readonly plan: QualificationPlan; readonly diagnostics: readonly ReleaseDiagnostic[] }
  | { readonly ok: false; readonly plan: null; readonly diagnostics: readonly ReleaseDiagnostic[] }

export function buildQualificationPlan(
  input: BuildQualificationPlanInput,
): BuildQualificationPlanResult {
  const diagnostics: ReleaseDiagnostic[] = []
  const policy = input.policy ?? getReleaseEligibilityPolicy()
  const catalogCaps = input.catalogCapabilities ?? CAPABILITY_DEFINITIONS
  const capMap = new Map<string, CapabilityDefinition>()
  for (const cap of catalogCaps) {
    capMap.set(cap.id, cap)
  }

  const content = input.content
  if (!content || typeof content !== 'object') {
    return {
      ok: false,
      plan: null,
      diagnostics: [{
        code: 'RELEASE_CONTENT_INVALID',
        severity: 'error',
        category: 'structure',
        message: '设计内容缺失或格式非法。',
      }],
    }
  }

  const canonCheck = canonicalizeReleaseJson(content)
  if (!canonCheck.ok) {
    return {
      ok: false,
      plan: null,
      diagnostics: [{
        code: 'RELEASE_CONTENT_UNSAFE',
        severity: 'error',
        category: 'structure',
        message: `设计内容未通过安全规范化校验：${canonCheck.reason}`,
      }],
    }
  }
  if (canonCheck.bytes > RELEASE_LIMITS.maxContentBytes) {
    return {
      ok: false,
      plan: null,
      diagnostics: [{
        code: 'RELEASE_SIZE_LIMIT_EXCEEDED',
        severity: 'error',
        category: 'structure',
        message: `设计内容体积（${canonCheck.bytes} bytes）超过上限（${RELEASE_LIMITS.maxContentBytes} bytes）。`,
      }],
    }
  }

  if (!Array.isArray(content.steps) || content.steps.length === 0) {
    return {
      ok: false,
      plan: null,
      diagnostics: [{
        code: 'RELEASE_ZERO_STEPS',
        severity: 'error',
        category: 'structure',
        message: '至少需要 1 个步骤才能构建发布候选资格计划。',
      }],
    }
  }
  if (content.steps.length > RELEASE_LIMITS.maxSteps) {
    return {
      ok: false,
      plan: null,
      diagnostics: [{
        code: 'RELEASE_MAX_STEPS_EXCEEDED',
        severity: 'error',
        category: 'structure',
        message: `步骤数量超过上限（${RELEASE_LIMITS.maxSteps}）。`,
      }],
    }
  }

  const inputNames = new Set<string>()
  const inputs: readonly DesignInputV1[] = Array.isArray(content.inputs) ? content.inputs : []
  const steps: readonly DesignStepV1[] = Array.isArray(content.steps) ? content.steps : []
  if (inputs.length > RELEASE_LIMITS.maxInputs) {
    diagnostics.push({
      code: 'RELEASE_MAX_INPUTS_EXCEEDED',
      severity: 'error',
      category: 'structure',
      message: `输入数量超过上限（${RELEASE_LIMITS.maxInputs}）。`,
    })
  }
  for (const inp of inputs) {
    if (!inp.name || FORBIDDEN_KEYS.has(inp.name)) {
      diagnostics.push({
        code: 'RELEASE_INVALID_INPUT_NAME',
        severity: 'error',
        category: 'structure',
        message: `输入名称非法：${inp.name || '(空)'}。`,
      })
      continue
    }
    if (inputNames.has(inp.name)) {
      diagnostics.push({
        code: 'RELEASE_DUPLICATE_INPUT',
        severity: 'error',
        category: 'structure',
        path: `inputs.${inp.name}`,
        message: `存在重复输入名：${inp.name}。`,
      })
    }
    inputNames.add(inp.name)
  }

  const stepIndexById = new Map<string, number>()
  for (let i = 0; i < steps.length; i += 1) {
    const s: DesignStepV1 = steps[i]
    if (!s.stepId || FORBIDDEN_KEYS.has(s.stepId)) {
      diagnostics.push({
        code: 'RELEASE_INVALID_STEP_ID',
        severity: 'error',
        category: 'structure',
        message: `第 ${i + 1} 步缺少合法 stepId。`,
      })
      continue
    }
    if (stepIndexById.has(s.stepId)) {
      diagnostics.push({
        code: 'RELEASE_DUPLICATE_STEP_ID',
        severity: 'error',
        category: 'structure',
        stepId: s.stepId,
        message: `存在重复步骤 ID：${s.stepId}。`,
      })
    }
    stepIndexById.set(s.stepId, i)
  }

  let totalBindings = 0
  const planSteps: QualificationPlanStep[] = []
  const allEffects = new Set<QualificationPlan['effectSet'][number]>()
  const allPermissions = new Set<string>()

  for (let i = 0; i < steps.length; i += 1) {
    const s: DesignStepV1 = steps[i]
    const cap = capMap.get(s.capabilityId)
    const policyEntry = policy.entries.find(
      e => e.capabilityId === s.capabilityId && e.capabilityVersion === s.capabilityVersion,
    )
    const allowedParams = new Map(cap ? cap.parameterSchema.map(p => [p.key, p]) : [])
    const deps = new Set<string>()
    const bindings: Readonly<Record<string, DesignBindingV1>> = s.bindings ?? {}

    for (const [paramKey, binding] of Object.entries(bindings)) {
      totalBindings += 1
      if (FORBIDDEN_KEYS.has(paramKey)) {
        diagnostics.push({
          code: 'RELEASE_FORBIDDEN_PARAM_KEY',
          severity: 'error',
          category: 'structure',
          stepId: s.stepId,
          path: `${s.stepId}.${paramKey}`,
          message: `禁止危险参数键：${paramKey}。`,
        })
        continue
      }
      if (cap && !allowedParams.has(paramKey)) {
        diagnostics.push({
          code: 'RELEASE_UNKNOWN_PARAMETER',
          severity: 'error',
          category: 'structure',
          stepId: s.stepId,
          path: `${s.stepId}.${paramKey}`,
          message: `步骤「${s.title}」包含能力 ${s.capabilityId}@v${s.capabilityVersion} 未声明的参数：${paramKey}。`,
        })
      }
      if (binding.source === 'input') {
        if (!inputNames.has(binding.name)) {
          diagnostics.push({
            code: 'RELEASE_DANGLING_INPUT_REF',
            severity: 'error',
            category: 'structure',
            stepId: s.stepId,
            path: `${s.stepId}.${paramKey}`,
            message: `参数 ${paramKey} 引用了不存在的输入：${binding.name}。`,
          })
        }
      } else if (binding.source === 'step') {
        const refIdx = stepIndexById.get(binding.stepId)
        if (refIdx === undefined) {
          diagnostics.push({
            code: 'RELEASE_DANGLING_STEP_REF',
            severity: 'error',
            category: 'structure',
            stepId: s.stepId,
            path: `${s.stepId}.${paramKey}`,
            message: `参数 ${paramKey} 引用了不存在的步骤：${binding.stepId}。`,
          })
        } else if (refIdx >= i) {
          diagnostics.push({
            code: 'RELEASE_FORWARD_OR_CYCLE_REF',
            severity: 'error',
            category: 'structure',
            stepId: s.stepId,
            path: `${s.stepId}.${paramKey}`,
            message: `参数 ${paramKey} 存在前向或循环依赖（引用步骤 ${binding.stepId}）。`,
          })
        } else {
          deps.add(binding.stepId)
        }
      }
    }

    // Materialize authoritative defaults into digest — NEVER default manual.confirm.confirmed to true!
    const resolvedDefaults: Record<string, unknown> = {}
    if (cap) {
      for (const spec of cap.parameterSchema) {
        if (Object.hasOwn(bindings, spec.key)) continue
        if (spec.defaultValue === undefined) continue
        if (s.capabilityId === 'manual.confirm' && spec.key === 'confirmed') continue
        resolvedDefaults[spec.key] = spec.defaultValue
      }
    }

    const effectSet = policyEntry?.effectSet ?? ['unknown']
    const requiredPermissionCategories = policyEntry?.requiredPermissionCategories ?? []
    for (const eff of effectSet) allEffects.add(eff)
    for (const perm of requiredPermissionCategories) allPermissions.add(perm)

    planSteps.push({
      stepId: s.stepId,
      title: s.title,
      capabilityId: s.capabilityId,
      capabilityVersion: s.capabilityVersion,
      mode: policyEntry?.mode ?? 'disabled',
      dependsOn: [...deps].sort(),
      bindings: { ...bindings },
      resolvedDefaults,
      effectSet: [...effectSet],
      verificationLevel: policyEntry?.verificationLevel ?? 'unverified',
      requiredPermissionCategories: [...requiredPermissionCategories],
      evidenceRef: policyEntry?.evidenceRef ?? 'policy:default-deny',
    })
  }

  if (totalBindings > RELEASE_LIMITS.maxBindings) {
    diagnostics.push({
      code: 'RELEASE_MAX_BINDINGS_EXCEEDED',
      severity: 'error',
      category: 'structure',
      message: `参数绑定总数（${totalBindings}）超过上限（${RELEASE_LIMITS.maxBindings}）。`,
    })
  }

  if (diagnostics.some(d => d.severity === 'error')) {
    return { ok: false, plan: null, diagnostics }
  }

  const orderedInputNames = [...inputNames].sort()
  const orderedEffects = [...allEffects].sort()
  const orderedPermissions = [...allPermissions].sort()
  const digestPayload = {
    schemaVersion: RELEASE_SCHEMA_VERSION,
    kind: QUALIFICATION_PLAN_KIND,
    executionAllowed: false,
    inputNames: orderedInputNames,
    steps: planSteps,
    effectSet: orderedEffects,
    requiredPermissionCategories: orderedPermissions,
    graphContentId: input.graphContentId,
    catalogSignature: input.catalogSignature,
    rulesVersion: input.rulesVersion,
    policyVersion: policy.policyVersion,
    policyDigest: policy.policyDigest,
  }
  const planDigest = computeQualificationPlanDigest(digestPayload)

  return {
    ok: true,
    plan: {
      schemaVersion: RELEASE_SCHEMA_VERSION,
      kind: QUALIFICATION_PLAN_KIND,
      executionAllowed: false,
      designTitle: content.title,
      inputNames: orderedInputNames,
      steps: planSteps,
      effectSet: orderedEffects,
      requiredPermissionCategories: orderedPermissions,
      graphContentId: input.graphContentId,
      catalogSignature: input.catalogSignature,
      rulesVersion: input.rulesVersion,
      policyVersion: policy.policyVersion,
      policyDigest: policy.policyDigest,
      planDigest,
    },
    diagnostics,
  }
}

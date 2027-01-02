// Pure QualificationPlan builder (strictly non-executable, NOT a CompiledWorkflowPlan).
// Performs structural bijection, inputId/name pair validation, required parameter checks,
// DAG/forward-ref/cycle checks, const type/constraint/safety checks, step output path checks,
// prototype-key defense, and authoritative default materialization.

import type { CapabilityDefinition } from '../capabilities/types'
import { CAPABILITY_DEFINITIONS } from '../capabilities/registry'
import type { DesignBindingV1, DesignContentV1, DesignInputV1, DesignStepV1 } from '../designs/contracts'
import { validateDesignConstValue, validateDesignTextField } from '../designs/validation'
import {
  RELEASE_FORBIDDEN_KEYS,
  canonicalizeReleaseJson,
  computeQualificationPlanDigest,
  isNonEmptySafeString,
  isPlainJsonObject,
} from './digests'
import {
  QUALIFICATION_PLAN_KIND,
  RELEASE_LIMITS,
  RELEASE_SCHEMA_VERSION,
  isValidAuthoritativeGraphContentId,
  type QualificationPlan,
  type QualificationPlanInput,
  type QualificationPlanStep,
  type ReleaseDiagnostic,
} from './contracts'
import {
  getReleaseEligibilityPolicy,
  type ReleaseEligibilityPolicySnapshot,
} from './policy'

const VALID_INPUT_TYPES = new Set([
  'string',
  'number',
  'integer',
  'boolean',
  'enum',
  'multi-select',
  'array',
  'object',
  'date',
  'dateRange',
  'fileRef',
  'directoryRef',
  'artifactRef',
  'resourceRef',
  'expressionRef',
])

function isParamTypeCompatible(targetType: string, sourceType: string): boolean {
  const t = targetType.trim().toLowerCase()
  const s = sourceType.trim().toLowerCase()
  if (!t || !s) return true
  if (t === s || t === 'any' || s === 'any' || s === 'unknown' || t === 'unknown') return true
  if ((t === 'number' || t === 'integer') && (s === 'number' || s === 'integer')) return true
  if (t === 'string' && s === 'enum') return true
  if (t === 'enum' && s === 'string') return true
  if (t === 'array' && (s.endsWith('[]') || s.startsWith('array'))) return true
  if (t === 'object' && (s.startsWith('record<') || s.startsWith('object'))) return true
  return false
}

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

  if (!isValidAuthoritativeGraphContentId(input.graphContentId)) {
    return {
      ok: false,
      plan: null,
      diagnostics: [{
        code: 'RELEASE_GRAPH_UNAVAILABLE',
        severity: 'error',
        category: 'stale',
        message: '当前知识海洋图谱内容 ID 不可用或为占位值，已阻断构建资格计划。',
      }],
    }
  }

  const content = input.content
  if (!isPlainJsonObject(content)) {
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

  const titleCheck = validateDesignTextField(content.title, '设计标题', 120, { required: true })
  if (!titleCheck.ok) {
    return {
      ok: false,
      plan: null,
      diagnostics: [{
        code: 'RELEASE_CONTENT_INVALID',
        severity: 'error',
        category: 'structure',
        message: titleCheck.message,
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

  const inputById = new Map<string, DesignInputV1>()
  const inputByName = new Map<string, DesignInputV1>()
  const normalizedInputs: QualificationPlanInput[] = []
  const inputs: readonly DesignInputV1[] = Array.isArray(content.inputs) ? content.inputs : []
  const steps: readonly DesignStepV1[] = content.steps

  if (inputs.length > RELEASE_LIMITS.maxInputs) {
    diagnostics.push({
      code: 'RELEASE_MAX_INPUTS_EXCEEDED',
      severity: 'error',
      category: 'structure',
      message: `输入数量超过上限（${RELEASE_LIMITS.maxInputs}）。`,
    })
  }
  for (const inp of inputs) {
    if (!isPlainJsonObject(inp)) {
      diagnostics.push({
        code: 'RELEASE_INVALID_INPUT',
        severity: 'error',
        category: 'structure',
        message: '输入声明必须是普通对象。',
      })
      continue
    }
    if (!isNonEmptySafeString(inp.inputId, 128) || RELEASE_FORBIDDEN_KEYS.has(inp.inputId)) {
      diagnostics.push({
        code: 'RELEASE_INVALID_INPUT_ID',
        severity: 'error',
        category: 'structure',
        message: `输入 ID 非法：${typeof inp.inputId === 'string' ? inp.inputId : '(空)'}。`,
      })
      continue
    }
    if (!isNonEmptySafeString(inp.name, 128) || RELEASE_FORBIDDEN_KEYS.has(inp.name)) {
      diagnostics.push({
        code: 'RELEASE_INVALID_INPUT_NAME',
        severity: 'error',
        category: 'structure',
        message: `输入名称非法：${typeof inp.name === 'string' ? inp.name : '(空)'}。`,
      })
      continue
    }
    if (inputById.has(inp.inputId)) {
      diagnostics.push({
        code: 'RELEASE_DUPLICATE_INPUT_ID',
        severity: 'error',
        category: 'structure',
        path: `inputs.${inp.inputId}`,
        message: `存在重复输入 ID：${inp.inputId}。`,
      })
      continue
    }
    if (inputByName.has(inp.name)) {
      diagnostics.push({
        code: 'RELEASE_DUPLICATE_INPUT',
        severity: 'error',
        category: 'structure',
        path: `inputs.${inp.name}`,
        message: `存在重复输入名：${inp.name}。`,
      })
      continue
    }
    if (typeof inp.type !== 'string' || !VALID_INPUT_TYPES.has(inp.type)) {
      diagnostics.push({
        code: 'RELEASE_INVALID_INPUT_TYPE',
        severity: 'error',
        category: 'structure',
        path: `inputs.${inp.name}`,
        message: `输入 ${inp.name} 类型不受支持。`,
      })
      continue
    }
    inputById.set(inp.inputId, inp)
    inputByName.set(inp.name, inp)
    normalizedInputs.push({
      inputId: inp.inputId,
      name: inp.name,
      type: inp.type,
      required: inp.required === true,
      ...(inp.defaultValue !== undefined ? { defaultValue: inp.defaultValue } : {}),
    })
  }
  normalizedInputs.sort((a, b) => a.inputId.localeCompare(b.inputId))

  const stepIndexById = new Map<string, number>()
  const stepById = new Map<string, DesignStepV1>()
  for (let i = 0; i < steps.length; i += 1) {
    const s = steps[i]
    if (!isPlainJsonObject(s) || !isNonEmptySafeString(s.stepId, 128) || RELEASE_FORBIDDEN_KEYS.has(s.stepId)) {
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
      continue
    }
    stepIndexById.set(s.stepId, i)
    stepById.set(s.stepId, s)
  }

  let totalBindings = 0
  const planSteps: QualificationPlanStep[] = []
  const allEffects = new Set<QualificationPlan['effectSet'][number]>()
  const allPermissions = new Set<string>()

  for (let i = 0; i < steps.length; i += 1) {
    const s = steps[i]
    if (!isPlainJsonObject(s)) continue
    const cap = capMap.get(s.capabilityId)
    const policyEntry = policy.entries.find(
      e => e.capabilityId === s.capabilityId && e.capabilityVersion === s.capabilityVersion,
    )
    const allowedParams = new Map(cap ? cap.parameterSchema.map(p => [p.key, p]) : [])
    const deps = new Set<string>()

    if (s.bindings !== undefined && !isPlainJsonObject(s.bindings)) {
      diagnostics.push({
        code: 'RELEASE_INVALID_BINDINGS',
        severity: 'error',
        category: 'structure',
        stepId: s.stepId,
        message: `步骤 ${s.stepId} 的 bindings 必须是普通对象。`,
      })
      continue
    }
    const bindings: Readonly<Record<string, DesignBindingV1>> = s.bindings ?? {}

    for (const [paramKey, binding] of Object.entries(bindings)) {
      totalBindings += 1
      if (RELEASE_FORBIDDEN_KEYS.has(paramKey)) {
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
      const paramSpec = allowedParams.get(paramKey)
      if (cap && !paramSpec) {
        diagnostics.push({
          code: 'RELEASE_UNKNOWN_PARAMETER',
          severity: 'error',
          category: 'structure',
          stepId: s.stepId,
          path: `${s.stepId}.${paramKey}`,
          message: `步骤「${s.title}」包含能力 ${s.capabilityId}@v${s.capabilityVersion} 未声明的参数：${paramKey}。`,
        })
        continue
      }
      if (!isPlainJsonObject(binding)) {
        diagnostics.push({
          code: 'RELEASE_INVALID_BINDING',
          severity: 'error',
          category: 'structure',
          stepId: s.stepId,
          path: `${s.stepId}.${paramKey}`,
          message: `参数 ${paramKey} 绑定必须是普通对象。`,
        })
        continue
      }

      if (binding.source === 'input') {
        const bInputId = typeof binding.inputId === 'string' ? binding.inputId : ''
        const bName = typeof binding.name === 'string' ? binding.name : ''
        const specById = bInputId ? inputById.get(bInputId) : undefined
        const specByName = bName ? inputByName.get(bName) : undefined
        if (!specById || !specByName || specById !== specByName) {
          diagnostics.push({
            code: 'RELEASE_INPUT_BINDING_MISMATCH',
            severity: 'error',
            category: 'structure',
            stepId: s.stepId,
            path: `${s.stepId}.${paramKey}`,
            message: `参数 ${paramKey} 的输入绑定（inputId=${bInputId || '(空)'}, name=${bName || '(空)'}）与输入声明不一致或不存在。`,
          })
          continue
        }
        if (paramSpec) {
          if (!isParamTypeCompatible(paramSpec.type, specById.type)) {
            diagnostics.push({
              code: 'RELEASE_INPUT_TYPE_MISMATCH',
              severity: 'error',
              category: 'structure',
              stepId: s.stepId,
              path: `${s.stepId}.${paramKey}`,
              message: `参数 ${paramKey}（${paramSpec.type}）与输入 ${specById.name}（${specById.type}）类型不兼容。`,
            })
          }
        }
      } else if (binding.source === 'const') {
        if (paramSpec) {
          const constCheck = validateDesignConstValue(binding.value, paramSpec)
          if (!constCheck.ok) {
            diagnostics.push({
              code: 'RELEASE_INVALID_CONST_VALUE',
              severity: 'error',
              category: 'structure',
              stepId: s.stepId,
              path: `${s.stepId}.${paramKey}`,
              message: `参数 ${paramKey} 常量值校验失败：${constCheck.message}`,
            })
          }
        }
      } else if (binding.source === 'step') {
        const refStepId = typeof binding.stepId === 'string' ? binding.stepId : ''
        const refPath = typeof binding.path === 'string' ? binding.path : ''
        const refIdx = refStepId ? stepIndexById.get(refStepId) : undefined
        if (refIdx === undefined) {
          diagnostics.push({
            code: 'RELEASE_DANGLING_STEP_REF',
            severity: 'error',
            category: 'structure',
            stepId: s.stepId,
            path: `${s.stepId}.${paramKey}`,
            message: `参数 ${paramKey} 引用了不存在的步骤：${refStepId || '(空)'}。`,
          })
          continue
        }
        if (refIdx >= i) {
          diagnostics.push({
            code: 'RELEASE_FORWARD_OR_CYCLE_REF',
            severity: 'error',
            category: 'structure',
            stepId: s.stepId,
            path: `${s.stepId}.${paramKey}`,
            message: `参数 ${paramKey} 存在前向或循环依赖（引用步骤 ${refStepId}）。`,
          })
          continue
        }
        if (!isNonEmptySafeString(refPath, 128) || refPath.split('.').some(seg => !seg || RELEASE_FORBIDDEN_KEYS.has(seg))) {
          diagnostics.push({
            code: 'RELEASE_UNKNOWN_STEP_OUTPUT_PATH',
            severity: 'error',
            category: 'structure',
            stepId: s.stepId,
            path: `${s.stepId}.${paramKey}`,
            message: `参数 ${paramKey} 引用了非法的上游输出路径：${refPath || '(空)'}。`,
          })
          continue
        }
        const upstreamStep = stepById.get(refStepId)
        const upstreamCap = upstreamStep ? capMap.get(upstreamStep.capabilityId) : undefined
        if (upstreamCap) {
          const outKey = refPath.split('.')[0]
          if (!Object.prototype.hasOwnProperty.call(upstreamCap.outputSchema, outKey)) {
            diagnostics.push({
              code: 'RELEASE_UNKNOWN_STEP_OUTPUT_PATH',
              severity: 'error',
              category: 'structure',
              stepId: s.stepId,
              path: `${s.stepId}.${paramKey}`,
              message: `上游步骤 ${refStepId}（${upstreamCap.id}）未声明输出字段：${outKey}。`,
            })
            continue
          }
          if (paramSpec) {
            if (!isParamTypeCompatible(paramSpec.type, upstreamCap.outputSchema[outKey])) {
              diagnostics.push({
                code: 'RELEASE_STEP_OUTPUT_TYPE_MISMATCH',
                severity: 'error',
                category: 'structure',
                stepId: s.stepId,
                path: `${s.stepId}.${paramKey}`,
                message: `参数 ${paramKey}（${paramSpec.type}）与上游输出 ${refStepId}.${outKey}（${upstreamCap.outputSchema[outKey]}）类型不兼容。`,
              })
            }
          }
        }
        deps.add(refStepId)
      } else {
        diagnostics.push({
          code: 'RELEASE_UNSUPPORTED_BINDING_SOURCE',
          severity: 'error',
          category: 'structure',
          stepId: s.stepId,
          path: `${s.stepId}.${paramKey}`,
          message: `参数 ${paramKey} 使用了不受支持的绑定来源。`,
        })
      }
    }

    // Required parameter check & authoritative defaults materialization (NEVER default manual.confirm.confirmed=true).
    const resolvedDefaults: Record<string, unknown> = {}
    if (cap) {
      for (const spec of cap.parameterSchema) {
        const hasBinding = Object.hasOwn(bindings, spec.key)
        if (s.capabilityId === 'manual.confirm' && spec.key === 'confirmed') continue
        if (!hasBinding) {
          if (spec.defaultValue !== undefined) {
            resolvedDefaults[spec.key] = spec.defaultValue
          } else if (spec.required) {
            diagnostics.push({
              code: 'RELEASE_MISSING_REQUIRED_PARAMETER',
              severity: 'error',
              category: 'structure',
              stepId: s.stepId,
              path: `${s.stepId}.${spec.key}`,
              message: `步骤「${s.title}」缺少必填参数：${spec.key}。`,
            })
          }
        }
      }
    }

    const declaredOutputItemFields =
      s.declaredOutputItemFields && isPlainJsonObject(s.declaredOutputItemFields)
        ? Object.fromEntries(
            Object.entries(s.declaredOutputItemFields)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([k, v]) => [k, Array.isArray(v) ? [...new Set(v.map(String))].sort() : []]),
          )
        : undefined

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
      ...(declaredOutputItemFields ? { declaredOutputItemFields } : {}),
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

  const orderedInputNames = normalizedInputs.map(inp => inp.name).sort()
  const orderedEffects = [...allEffects].sort()
  const orderedPermissions = [...allPermissions].sort()
  const digestPayload = {
    schemaVersion: RELEASE_SCHEMA_VERSION,
    kind: QUALIFICATION_PLAN_KIND,
    executionAllowed: false,
    inputs: normalizedInputs,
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
      designTitle: titleCheck.value,
      inputs: normalizedInputs,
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

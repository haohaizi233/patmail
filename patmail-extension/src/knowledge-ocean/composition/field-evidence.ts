// Pure unified source field-evidence resolver, compatibility decision engine,
// and binding confirmation proposal verifier (Phase 14.5-R2).
// Single source of truth shared by validator.ts, candidates.ts, overlay.ts,
// and all 4 UI connection entrypoints (candidate cards, trial dropdown, input buttons, keyboard).
// Zero runtime execution, DOM, Vue, Three.js, storage, or Chrome API dependencies.

import { validateParameterValue } from '../../workflow/capabilities/resolver'
import type { ParameterBinding } from '../../workflow/capabilities/types'
import { bareCapabilityId } from './catalog-adapter'
import type {
  CapabilityCatalogEntry,
  CapabilityCatalogIndex,
  Compatibility,
  CompositionDiagnostic,
  DraftSnapshot,
  DraftStep,
  LinkRef,
  ReviewState,
} from './types'

const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype'])
const MAX_OUTPUT_PATH_DEPTH = 6
const VALID_BINDING_SOURCES = new Set(['const', 'input', 'variable', 'step', 'context', 'template'])

const TYPE_LABELS_ZH: Record<string, string> = {
  string: '文本',
  number: '数字',
  integer: '整数',
  boolean: '布尔值',
  enum: '枚举',
  'multi-select': '多选数组',
  array: '数组',
  object: '对象',
  date: '日期',
  dateRange: '日期范围',
  fileRef: '文件引用',
  directoryRef: '目录引用',
  artifactRef: '产物引用',
  resourceRef: '资源引用',
  expressionRef: '表达式引用',
}

export function typeLabelZh(type: string): string {
  return TYPE_LABELS_ZH[type] ?? type
}

export function parseSafeOutputPath(
  path: string,
): { ok: true; segments: string[]; topKey: string; isNested: boolean } | { ok: false; reason: string } {
  const raw = String(path ?? '').trim()
  if (!raw) return { ok: false, reason: '输出路径不能为空' }
  const segments = raw.split('.')
  if (segments.some(s => s.length === 0)) {
    return { ok: false, reason: `输出路径「${raw}」包含空段` }
  }
  if (segments.length > MAX_OUTPUT_PATH_DEPTH) {
    return { ok: false, reason: `输出路径「${raw}」嵌套深度超过 ${MAX_OUTPUT_PATH_DEPTH}` }
  }
  for (const seg of segments) {
    if (FORBIDDEN_PATH_SEGMENTS.has(seg)) {
      return { ok: false, reason: `输出路径「${raw}」包含禁止访问的原型链键 ${seg}` }
    }
  }
  return { ok: true, segments, topKey: segments[0], isNested: segments.length > 1 }
}

export function checkTypeCompatibility(
  sourceType: string,
  targetType: string,
): { compatibility: Compatibility; widened?: boolean; reason: string } {
  const s = String(sourceType ?? '').trim()
  const t = String(targetType ?? '').trim()
  if (!s || !t) {
    return { compatibility: 'unknown', reason: '缺少端口类型声明，无法静态判定兼容性' }
  }
  if (s === t) {
    return { compatibility: 'match', reason: `${typeLabelZh(s)}类型精确匹配` }
  }
  if (s === 'integer' && t === 'number') {
    return { compatibility: 'match', widened: true, reason: '整数可单向安全拓宽为数字' }
  }
  if (s === 'enum' && t === 'string') {
    return { compatibility: 'match', widened: true, reason: '枚举值可单向安全拓宽为文本' }
  }
  if (s === 'array' && t === 'multi-select') {
    return { compatibility: 'unknown', reason: '数组与多选数组的选项范围需人工核对' }
  }
  if (s === 'date' && t === 'string') {
    return { compatibility: 'unknown', reason: '日期格式与目标文本约定需人工核对' }
  }
  return {
    compatibility: 'mismatch',
    reason: `源类型是${typeLabelZh(s)}，目标需要${typeLabelZh(t)}`,
  }
}

export type FieldEvidenceOrigin = 'input' | 'variable' | 'step' | 'const' | 'context' | 'template' | 'unknown'
export type FieldCompleteness = 'unknown' | 'partial' | 'complete'

export interface FieldEvidence {
  type: string | null
  knownFields: readonly string[] | null
  completeness: FieldCompleteness
  origin: FieldEvidenceOrigin
  sourceLabel: string
  unresolvedReason?: string
}

export interface RequiredRowFieldsResult {
  fields: readonly string[]
  dynamicUnknown: boolean
  paramName?: string
  note?: string
}

export interface BindingDecision {
  allowed: boolean
  compatibility: Compatibility
  review: ReviewState
  missingFields: readonly string[]
  missingConditions: readonly string[]
  diagnostics: readonly CompositionDiagnostic[]
  reason: string
  isSameBinding: boolean
  requiresConfirmReplace: boolean
  existingBinding: ParameterBinding | null
  skippedIntermediateSteps: readonly { stepId: string; title: string }[]
  replaceImpactSummary: string | null
  sourceEvidence: FieldEvidence
}

export type BindingEntryPoint = 'candidate' | 'trial' | 'input_button' | 'keyboard'

export interface PendingBindingProposal {
  draftRevision: number
  entryPoint: BindingEntryPoint
  sourceStepId: string | null
  outputKey: string | null
  targetCapabilityId: string
  targetStepId: string | null
  targetParameterKey: string
  binding: ParameterBinding
  originalBindingSignature: string
  isNewStep: boolean
  decision: BindingDecision
  sourceLabel: string
  targetLabel: string
}

export function serializeBinding(binding: ParameterBinding | null | undefined): string {
  if (!binding) return 'NONE'
  if (binding.source === 'step') return `step:${binding.stepId}.${binding.path}`
  if (binding.source === 'input') return `input:${binding.name}`
  if (binding.source === 'variable') return `variable:${binding.name}`
  if (binding.source === 'context') return `context:${binding.key}`
  if (binding.source === 'template') return `template:${binding.templateId}.${binding.field}`
  if (binding.source === 'const') {
    try {
      return `const:${JSON.stringify(binding.value)}`
    } catch {
      return `const:${String(binding.value)}`
    }
  }
  const rawSource = (binding as { source?: unknown }).source
  return `unknown:${typeof rawSource === 'string' ? rawSource : 'invalid'}`
}

export function bindingsEqual(
  a: ParameterBinding | null | undefined,
  b: ParameterBinding | null | undefined,
): boolean {
  if (!a && !b) return true
  if (!a || !b) return false
  return serializeBinding(a) === serializeBinding(b)
}

export function describeBindingZh(binding: ParameterBinding | null | undefined): string {
  if (!binding) return '未绑定'
  if (binding.source === 'input') return `输入: ${binding.name}`
  if (binding.source === 'variable') return `变量: ${binding.name}`
  if (binding.source === 'step') return `步骤: ${binding.stepId}.${binding.path}`
  if (binding.source === 'const') {
    return `常量: ${typeof binding.value === 'string' ? (binding.value || '""') : String(binding.value)}`
  }
  if (binding.source === 'context') return `上下文: ${binding.key}`
  if (binding.source === 'template') return `模板: ${binding.templateId}.${binding.field}`
  return '未知来源'
}

/**
 * Single source of truth for row-field requirements of array parameters.
 * Reused by validator, candidates, trial connect, and overlay.
 */
export function resolveRequiredRowFields(
  step: Pick<DraftStep, 'bindings'> | null,
  capEntry: CapabilityCatalogEntry,
  paramKey: string,
): RequiredRowFieldsResult {
  const capId = bareCapabilityId(capEntry.capabilityId)
  if (capId === 'data.filter-records' && paramKey === 'records') {
    const fieldBind = step?.bindings?.field
    if (fieldBind) {
      if (fieldBind.source === 'const' && typeof fieldBind.value === 'string' && fieldBind.value.trim()) {
        return { fields: [fieldBind.value.trim()], dynamicUnknown: false }
      }
      if (fieldBind.source !== 'const') {
        return {
          fields: [],
          dynamicUnknown: true,
          paramName: 'field',
          note: '过滤字段来自非静态常量，无法静态确认所需行内字段',
        }
      }
    }
    return { fields: ['status'], dynamicUnknown: false }
  }
  if (capId === 'data.deduplicate-records' && paramKey === 'records') {
    const keyBind = step?.bindings?.keyField
    if (keyBind) {
      if (keyBind.source === 'const' && typeof keyBind.value === 'string' && keyBind.value.trim()) {
        return { fields: [keyBind.value.trim()], dynamicUnknown: false }
      }
      if (keyBind.source !== 'const') {
        return {
          fields: [],
          dynamicUnknown: true,
          paramName: 'keyField',
          note: '去重主键来自非静态常量，无法静态确认所需行内字段',
        }
      }
    }
    return { fields: ['caseVolume'], dynamicUnknown: false }
  }
  if (capId === 'file.extract-wenhao' && paramKey === 'records') {
    return { fields: ['fileName', 'caseVolume', 'customerVolume'], dynamicUnknown: false }
  }
  return { fields: [], dynamicUnknown: false }
}

function isPureRowShapePreservingStep(capId: string, outputTopKey: string): boolean {
  const bare = bareCapabilityId(capId)
  return (bare === 'data.filter-records' || bare === 'data.deduplicate-records') && outputTopKey === 'records'
}

function hasFieldMatch(knownFields: readonly string[], requiredField: string): boolean {
  return knownFields.includes(requiredField)
}

/**
 * Uniformly resolves static type & row-field evidence for ALL 6 binding sources.
 * Never parses live data, never fabricates fields from rawText: string.
 */
export function resolveBindingFieldEvidence(
  draft: DraftSnapshot,
  binding: ParameterBinding,
  catalogIndex: CapabilityCatalogIndex,
  visited: Set<string> = new Set(),
): FieldEvidence {
  if (!binding || typeof binding !== 'object' || !VALID_BINDING_SOURCES.has(binding.source)) {
    return {
      type: null,
      knownFields: null,
      completeness: 'unknown',
      origin: 'unknown',
      sourceLabel: describeBindingZh(binding),
      unresolvedReason: 'UNSUPPORTED_BINDING_SOURCE',
    }
  }

  if (binding.source === 'input') {
    const decl = draft.inputs.find(i => i.name === binding.name)
    if (!decl) {
      return {
        type: null,
        knownFields: null,
        completeness: 'unknown',
        origin: 'input',
        sourceLabel: `输入: ${binding.name}`,
        unresolvedReason: 'UNDECLARED_WORKFLOW_INPUT',
      }
    }
    const fields = decl.itemFields && decl.itemFields.length > 0 ? [...decl.itemFields] : null
    return {
      type: decl.type,
      knownFields: fields,
      completeness: decl.itemFieldsComplete ? 'complete' : fields ? 'partial' : 'unknown',
      origin: 'input',
      sourceLabel: `输入: ${decl.name}`,
    }
  }

  if (binding.source === 'variable') {
    const decl = draft.variables.find(v => v.name === binding.name)
    if (!decl) {
      return {
        type: null,
        knownFields: null,
        completeness: 'unknown',
        origin: 'variable',
        sourceLabel: `变量: ${binding.name}`,
        unresolvedReason: 'UNDECLARED_VARIABLE',
      }
    }
    const fields = decl.itemFields && decl.itemFields.length > 0 ? [...decl.itemFields] : null
    return {
      type: decl.type,
      knownFields: fields,
      completeness: decl.itemFieldsComplete ? 'complete' : fields ? 'partial' : 'unknown',
      origin: 'variable',
      sourceLabel: `变量: ${decl.name}`,
    }
  }

  if (binding.source === 'const') {
    const val = binding.value
    const inferredType = Array.isArray(val)
      ? 'array'
      : val === null
        ? null
        : typeof val === 'number'
          ? Number.isInteger(val)
            ? 'integer'
            : 'number'
          : typeof val === 'boolean'
            ? 'boolean'
            : typeof val === 'string'
              ? 'string'
              : typeof val === 'object'
                ? 'object'
                : null
    let knownFields: string[] | null = null
    if (Array.isArray(val) && val.length > 0 && val.every(item => item && typeof item === 'object' && !Array.isArray(item))) {
      const keys = Object.keys(val[0] as Record<string, unknown>)
      const common = keys.filter(k =>
        val.every(item => Object.prototype.hasOwnProperty.call(item as Record<string, unknown>, k)),
      )
      knownFields = common.length > 0 ? common : null
    }
    return {
      type: inferredType,
      knownFields,
      completeness: knownFields ? 'partial' : 'unknown',
      origin: 'const',
      sourceLabel: describeBindingZh(binding),
    }
  }

  if (binding.source === 'context') {
    return {
      type: null,
      knownFields: null,
      completeness: 'unknown',
      origin: 'context',
      sourceLabel: `上下文: ${binding.key}`,
      unresolvedReason: 'CONTEXT_REQUIRES_REVIEW',
    }
  }

  if (binding.source === 'template') {
    return {
      type: null,
      knownFields: null,
      completeness: 'unknown',
      origin: 'template',
      sourceLabel: `模板: ${binding.templateId}.${binding.field}`,
      unresolvedReason: 'TEMPLATE_REQUIRES_REVIEW',
    }
  }

  // binding.source === 'step'
  const srcStep = draft.steps.find(s => s.stepId === binding.stepId)
  if (!srcStep) {
    return {
      type: null,
      knownFields: null,
      completeness: 'unknown',
      origin: 'step',
      sourceLabel: `${binding.stepId}.${binding.path}`,
      unresolvedReason: 'MISSING_UPSTREAM_STEP',
    }
  }
  const srcEntry = catalogIndex.byCapabilityId.get(bareCapabilityId(srcStep.capabilityId))
  if (!srcEntry) {
    return {
      type: null,
      knownFields: null,
      completeness: 'unknown',
      origin: 'step',
      sourceLabel: `${srcStep.title}.${binding.path}`,
      unresolvedReason: 'UNKNOWN_CAPABILITY',
    }
  }
  const parsed = parseSafeOutputPath(binding.path)
  if (!parsed.ok) {
    return {
      type: null,
      knownFields: null,
      completeness: 'unknown',
      origin: 'step',
      sourceLabel: `${srcStep.title}.${binding.path}`,
      unresolvedReason: 'FORBIDDEN_OUTPUT_PATH',
    }
  }
  const topType = srcEntry.outputTypeByKey.get(parsed.topKey)
  if (!topType) {
    return {
      type: null,
      knownFields: null,
      completeness: 'unknown',
      origin: 'step',
      sourceLabel: `${srcStep.title}.${binding.path}`,
      unresolvedReason: 'MISSING_OUTPUT_PORT',
    }
  }
  if (parsed.isNested) {
    return {
      type: null,
      knownFields: null,
      completeness: 'unknown',
      origin: 'step',
      sourceLabel: `${srcStep.title}.${binding.path}`,
      unresolvedReason: 'UNDECLARED_NESTED_PATH',
    }
  }

  const visitKey = `${srcStep.stepId}::${parsed.topKey}`
  if (visited.has(visitKey)) {
    return {
      type: topType,
      knownFields: null,
      completeness: 'unknown',
      origin: 'step',
      sourceLabel: `${srcStep.title}.${parsed.topKey}`,
      unresolvedReason: 'CYCLE_DETECTED',
    }
  }
  visited.add(visitKey)

  const explicit = srcStep.declaredOutputItemFields?.[parsed.topKey]
  if (explicit && explicit.length > 0) {
    return {
      type: topType,
      knownFields: [...explicit],
      completeness: 'partial',
      origin: 'step',
      sourceLabel: `${srcStep.title}.${parsed.topKey}`,
    }
  }

  if (isPureRowShapePreservingStep(srcStep.capabilityId, parsed.topKey) && srcStep.bindings.records) {
    const upstreamEv = resolveBindingFieldEvidence(draft, srcStep.bindings.records, catalogIndex, visited)
    return {
      type: topType,
      knownFields: upstreamEv.knownFields,
      completeness: upstreamEv.completeness,
      origin: 'step',
      sourceLabel: `${srcStep.title}.${parsed.topKey}`,
    }
  }

  return {
    type: topType,
    knownFields: null,
    completeness: 'unknown',
    origin: 'step',
    sourceLabel: `${srcStep.title}.${parsed.topKey}`,
  }
}

function wouldIntroduceCycle(
  draft: DraftSnapshot,
  targetStepId: string,
  newUpstreamStepId: string,
): boolean {
  if (targetStepId === newUpstreamStepId) return true
  const stepById = new Map(draft.steps.map(s => [s.stepId, s]))
  const visited = new Set<string>()
  const queue = [newUpstreamStepId]
  while (queue.length > 0) {
    const cur = queue.shift()!
    if (cur === targetStepId) return true
    if (visited.has(cur)) continue
    visited.add(cur)
    const step = stepById.get(cur)
    if (!step) continue
    for (const b of Object.values(step.bindings)) {
      if (b.source === 'step' && !visited.has(b.stepId)) {
        queue.push(b.stepId)
      }
    }
  }
  return false
}

function collectSkippedIntermediateSteps(
  draft: DraftSnapshot,
  oldBinding: ParameterBinding | null,
  newBinding: ParameterBinding,
): Array<{ stepId: string; title: string }> {
  if (!oldBinding || oldBinding.source !== 'step' || newBinding.source !== 'step') return []
  if (oldBinding.stepId === newBinding.stepId) return []
  const stepById = new Map(draft.steps.map(s => [s.stepId, s]))
  const skipped: Array<{ stepId: string; title: string }> = []
  const visited = new Set<string>()
  let cur: string | null = oldBinding.stepId
  while (cur && cur !== newBinding.stepId && !visited.has(cur)) {
    visited.add(cur)
    const s = stepById.get(cur)
    if (!s) break
    skipped.push({ stepId: s.stepId, title: s.title })
    const recBind = s.bindings.records
    cur = recBind?.source === 'step' ? recBind.stepId : null
  }
  return cur === newBinding.stepId ? skipped.reverse() : []
}

function entryReviewFlags(targetEntry: CapabilityCatalogEntry): {
  blocked: boolean
  needsReview: boolean
  conditions: string[]
} {
  const conditions: string[] = []
  const blocked =
    !targetEntry.inRegistry ||
    !targetEntry.definition ||
    targetEntry.operationType === 'write' ||
    targetEntry.operationType === 'internal' ||
    targetEntry.maturity === 'restricted'
  if (targetEntry.operationType === 'manual') conditions.push('需要人工确认')
  if (targetEntry.maturity === 'adaptable' || targetEntry.maturity === 'coupled') {
    conditions.push(`成熟度为 ${targetEntry.maturity}，需人工核对`)
  }
  if (targetEntry.requiredContext.length > 0) {
    conditions.push(`需要上下文 ${targetEntry.requiredContext.join(', ')}`)
  }
  return { blocked, needsReview: conditions.length > 0, conditions }
}

export interface EvaluateTargetBindingParams {
  draft: DraftSnapshot
  targetEntry: CapabilityCatalogEntry
  targetStepId: string | null
  parameterKey: string
  binding: ParameterBinding
  catalogIndex: CapabilityCatalogIndex
  checkOrderAndCycle?: boolean
}

/**
 * Pure unified compatibility & review decision for ANY source binding targeting ANY parameter.
 */
export function evaluateTargetBinding(params: EvaluateTargetBindingParams): BindingDecision {
  const { draft, targetEntry, targetStepId, parameterKey, binding, catalogIndex, checkOrderAndCycle = true } = params
  const diagnostics: CompositionDiagnostic[] = []
  const missingFields: string[] = []
  const missingConditions: string[] = []

  const targetStepIdx = targetStepId ? draft.steps.findIndex(s => s.stepId === targetStepId) : -1
  const targetStep = targetStepIdx >= 0 ? draft.steps[targetStepIdx] : null
  const existingBinding = targetStep?.bindings[parameterKey] ?? null
  const isSameBinding = existingBinding !== null && bindingsEqual(existingBinding, binding)
  const requiresConfirmReplace = existingBinding !== null && !isSameBinding
  const skippedIntermediateSteps = requiresConfirmReplace
    ? collectSkippedIntermediateSteps(draft, existingBinding, binding)
    : []
  const replaceImpactSummary =
    skippedIntermediateSteps.length > 0
      ? `将跳过${skippedIntermediateSteps.map(s => `「${s.title}」`).join('和')}的输出`
      : null

  const sourceEvidence = resolveBindingFieldEvidence(draft, binding, catalogIndex)
  const entryFlags = entryReviewFlags(targetEntry)
  if (entryFlags.blocked) {
    const msg = `目标能力「${targetEntry.title}」受限或为写入/内部操作，禁止加入可确认预演路径。`
    diagnostics.push({
      code: !targetEntry.inRegistry || !targetEntry.definition ? 'MISSING_CAPABILITY_DEFINITION' : 'BLOCKED_OPERATION_TYPE',
      level: 'error',
      ...(targetStepId ? { stepId: targetStepId } : {}),
      parameterKey,
      message: msg,
    })
    return {
      allowed: false,
      compatibility: 'mismatch',
      review: 'blocked',
      missingFields,
      missingConditions,
      diagnostics,
      reason: msg,
      isSameBinding,
      requiresConfirmReplace,
      existingBinding,
      skippedIntermediateSteps,
      replaceImpactSummary,
      sourceEvidence,
    }
  }
  missingConditions.push(...entryFlags.conditions)

  const schema = targetEntry.parameterByKey.get(parameterKey)
  if (!schema) {
    const msg = `步骤「${targetStep?.title ?? targetEntry.title}」绑定了 parameterSchema 中不存在的参数：${parameterKey}`
    diagnostics.push({
      code: 'UNKNOWN_PARAMETER_KEY',
      level: 'error',
      ...(targetStepId ? { stepId: targetStepId } : {}),
      parameterKey,
      message: msg,
      remedy: '目标绑定以 parameterSchema 为准，请改用已声明的参数键。',
    })
    return {
      allowed: false,
      compatibility: 'mismatch',
      review: 'blocked',
      missingFields,
      missingConditions,
      diagnostics,
      reason: msg,
      isSameBinding,
      requiresConfirmReplace,
      existingBinding,
      skippedIntermediateSteps,
      replaceImpactSummary,
      sourceEvidence,
    }
  }
  if (schema.readonly && schema.allowOverride === false) {
    const msg = `步骤「${targetStep?.title ?? targetEntry.title}」的参数「${schema.label}」为只读且不允许覆盖。`
    diagnostics.push({
      code: 'READONLY_PARAMETER_OVERRIDE',
      level: 'error',
      ...(targetStepId ? { stepId: targetStepId } : {}),
      parameterKey,
      message: msg,
    })
    return {
      allowed: false,
      compatibility: 'mismatch',
      review: 'blocked',
      missingFields,
      missingConditions,
      diagnostics,
      reason: msg,
      isSameBinding,
      requiresConfirmReplace,
      existingBinding,
      skippedIntermediateSteps,
      replaceImpactSummary,
      sourceEvidence,
    }
  }

  if (!binding || typeof binding !== 'object' || !VALID_BINDING_SOURCES.has(binding.source)) {
    const badSource = (binding as { source?: unknown } | null)?.source
    const sourceLabel = typeof badSource === 'string' ? badSource : 'unknown'
    const msg = `步骤「${targetStep?.title ?? targetEntry.title}」的参数「${schema.label}」使用了不支持的绑定来源：${sourceLabel}`
    diagnostics.push({
      code: 'UNSUPPORTED_BINDING_SOURCE',
      level: 'error',
      ...(targetStepId ? { stepId: targetStepId } : {}),
      parameterKey,
      message: msg,
      remedy: '仅支持 input / variable / const / step / context / template。',
    })
    return {
      allowed: false,
      compatibility: 'mismatch',
      review: 'blocked',
      missingFields,
      missingConditions,
      diagnostics,
      reason: msg,
      isSameBinding,
      requiresConfirmReplace,
      existingBinding,
      skippedIntermediateSteps,
      replaceImpactSummary,
      sourceEvidence,
    }
  }

  const link: LinkRef | undefined =
    binding.source === 'step' && targetStepId
      ? {
          from: { stepId: binding.stepId, output: binding.path },
          to: { stepId: targetStepId, parameter: parameterKey },
        }
      : undefined

  let compatibility: Compatibility = 'match'
  let review: ReviewState = entryFlags.needsReview ? 'needs_review' : 'clear'
  let reason = ''

  if (binding.source === 'const') {
    const err =
      binding.value === 0 || binding.value === false || binding.value === ''
        ? validateParameterValue({ ...schema, required: false }, binding.value)
        : validateParameterValue(schema, binding.value)
    if (err) {
      const msg = `${targetStep?.title ?? targetEntry.title}：${err}`
      diagnostics.push({
        code: 'INVALID_CONST_VALUE',
        level: 'error',
        ...(targetStepId ? { stepId: targetStepId } : {}),
        parameterKey,
        message: msg,
      })
      return {
        allowed: false,
        compatibility: 'mismatch',
        review: 'blocked',
        missingFields,
        missingConditions,
        diagnostics,
        reason: msg,
        isSameBinding,
        requiresConfirmReplace,
        existingBinding,
        skippedIntermediateSteps,
        replaceImpactSummary,
        sourceEvidence,
      }
    }
    reason = '常量值合法'
  } else if (binding.source === 'context') {
    compatibility = 'unknown'
    review = 'needs_review'
    reason = `参数「${schema.label}」依赖运行上下文 ${binding.key}，预演不读取真实值，需人工核对。`
    diagnostics.push({
      code: 'CONTEXT_REQUIRES_REVIEW',
      level: 'warning',
      ...(targetStepId ? { stepId: targetStepId } : {}),
      parameterKey,
      message: reason,
    })
  } else if (binding.source === 'template') {
    compatibility = 'unknown'
    review = 'needs_review'
    reason = `参数「${schema.label}」引用模板 ${binding.templateId}.${binding.field}，预演不读取模板内容，需人工核对。`
    diagnostics.push({
      code: 'TEMPLATE_REQUIRES_REVIEW',
      level: 'warning',
      ...(targetStepId ? { stepId: targetStepId } : {}),
      parameterKey,
      message: reason,
    })
  } else if (binding.source === 'input' || binding.source === 'variable') {
    const isInput = binding.source === 'input'
    const decl = isInput
      ? draft.inputs.find(i => i.name === binding.name)
      : draft.variables.find(v => v.name === binding.name)
    if (!decl) {
      const msg = isInput
        ? `步骤「${targetStep?.title ?? targetEntry.title}」引用了未声明的输入符号：${binding.name}`
        : `步骤「${targetStep?.title ?? targetEntry.title}」引用了未声明的变量：${binding.name}`
      diagnostics.push({
        code: isInput ? 'UNDECLARED_WORKFLOW_INPUT' : 'UNDECLARED_VARIABLE',
        level: 'error',
        ...(targetStepId ? { stepId: targetStepId } : {}),
        parameterKey,
        message: msg,
        ...(isInput
          ? { remedy: `请在预演输入区声明符号「${binding.name}」（建议类型：${typeLabelZh(schema.type)}）。` }
          : {}),
      })
      return {
        allowed: false,
        compatibility: 'mismatch',
        review: 'blocked',
        missingFields,
        missingConditions,
        diagnostics,
        reason: msg,
        isSameBinding,
        requiresConfirmReplace,
        existingBinding,
        skippedIntermediateSteps,
        replaceImpactSummary,
        sourceEvidence,
      }
    }
    const compat = checkTypeCompatibility(decl.type, schema.type)
    compatibility = compat.compatibility
    reason = compat.reason
    if (compat.compatibility === 'mismatch') {
      const prefix = isInput ? `输入符号 ${decl.name}` : `变量 ${decl.name}`
      const msg = `${prefix}是${typeLabelZh(decl.type)}，${targetEntry.title}的 ${parameterKey} 需要${typeLabelZh(schema.type)}`
      diagnostics.push({
        code: 'TYPE_MISMATCH',
        level: 'error',
        ...(targetStepId ? { stepId: targetStepId } : {}),
        parameterKey,
        message: msg,
      })
      return {
        allowed: false,
        compatibility: 'mismatch',
        review: 'blocked',
        missingFields,
        missingConditions,
        diagnostics,
        reason: msg,
        isSameBinding,
        requiresConfirmReplace,
        existingBinding,
        skippedIntermediateSteps,
        replaceImpactSummary,
        sourceEvidence,
      }
    }
    if (compat.widened) {
      diagnostics.push({
        code: 'SAFE_TYPE_WIDENING',
        level: 'info',
        ...(targetStepId ? { stepId: targetStepId } : {}),
        parameterKey,
        message: `${decl.name} → ${targetStep?.title ?? targetEntry.title}.${parameterKey}：${compat.reason}`,
      })
    } else if (compat.compatibility === 'unknown') {
      review = 'needs_review'
      diagnostics.push({
        code: 'TYPE_COMPATIBILITY_UNKNOWN',
        level: 'warning',
        ...(targetStepId ? { stepId: targetStepId } : {}),
        parameterKey,
        message: `${decl.name} → ${targetStep?.title ?? targetEntry.title}.${parameterKey}：${compat.reason}`,
      })
    }
  } else if (binding.source === 'step') {
    if (targetStepId && binding.stepId === targetStepId) {
      const msg = `步骤「${targetStep?.title ?? targetEntry.title}」不能引用自身输出。`
      diagnostics.push({
        code: 'SELF_REFERENCE',
        level: 'error',
        stepId: targetStepId,
        parameterKey,
        link,
        message: msg,
        remedy: '请改接其他前置步骤或输入符号。',
      })
      return {
        allowed: false,
        compatibility: 'mismatch',
        review: 'blocked',
        missingFields,
        missingConditions,
        diagnostics,
        reason: msg,
        isSameBinding,
        requiresConfirmReplace,
        existingBinding,
        skippedIntermediateSteps,
        replaceImpactSummary,
        sourceEvidence,
      }
    }

    const srcIdx = draft.steps.findIndex(s => s.stepId === binding.stepId)
    const srcStep = srcIdx >= 0 ? draft.steps[srcIdx] : null
    if (!srcStep) {
      const brokenRef = targetStep?.brokenBindings?.[parameterKey]
      const msg = brokenRef
        ? `步骤「${targetStep?.title ?? targetEntry.title}」引用的前置步骤「${brokenRef.previousStepTitle}」（${binding.stepId}）已被移除，失去来源`
        : `步骤「${targetStep?.title ?? targetEntry.title}」引用了不存在的前置步骤：${binding.stepId}`
      diagnostics.push({
        code: 'MISSING_UPSTREAM_STEP',
        level: 'error',
        ...(targetStepId ? { stepId: targetStepId } : {}),
        parameterKey,
        link,
        message: msg,
        remedy: '请重新选择上游步骤或撤销原删除操作。',
      })
      return {
        allowed: false,
        compatibility: 'mismatch',
        review: 'blocked',
        missingFields,
        missingConditions,
        diagnostics,
        reason: msg,
        isSameBinding,
        requiresConfirmReplace,
        existingBinding,
        skippedIntermediateSteps,
        replaceImpactSummary,
        sourceEvidence,
      }
    }

    if (checkOrderAndCycle && targetStepIdx >= 0) {
      if (srcIdx > targetStepIdx) {
        const msg = `步骤「${targetStep?.title ?? targetEntry.title}」引用了位于其后的步骤：${binding.stepId}`
        diagnostics.push({
          code: 'FORWARD_STEP_REFERENCE',
          level: 'error',
          stepId: targetStepId!,
          parameterKey,
          link,
          message: msg,
          remedy: '请调整步骤顺序，确保上游步骤位于下游之前。',
        })
        return {
          allowed: false,
          compatibility: 'mismatch',
          review: 'blocked',
          missingFields,
          missingConditions,
          diagnostics,
          reason: msg,
          isSameBinding,
          requiresConfirmReplace,
          existingBinding,
          skippedIntermediateSteps,
          replaceImpactSummary,
          sourceEvidence,
        }
      }
      if (wouldIntroduceCycle(draft, targetStepId!, binding.stepId)) {
        const msg = `连接「${srcStep.title} → ${targetStep?.title ?? targetEntry.title}」将造成循环依赖。`
        diagnostics.push({
          code: 'CYCLE_DETECTED',
          level: 'error',
          stepId: targetStepId!,
          parameterKey,
          link,
          message: msg,
          remedy: '请选择位于上游且不会回环的步骤。',
        })
        return {
          allowed: false,
          compatibility: 'mismatch',
          review: 'blocked',
          missingFields,
          missingConditions,
          diagnostics,
          reason: msg,
          isSameBinding,
          requiresConfirmReplace,
          existingBinding,
          skippedIntermediateSteps,
          replaceImpactSummary,
          sourceEvidence,
        }
      }
    }

    const pathParsed = parseSafeOutputPath(binding.path)
    if (!pathParsed.ok) {
      diagnostics.push({
        code: 'FORBIDDEN_OUTPUT_PATH',
        level: 'error',
        ...(targetStepId ? { stepId: targetStepId } : {}),
        parameterKey,
        link,
        message: pathParsed.reason,
      })
      return {
        allowed: false,
        compatibility: 'mismatch',
        review: 'blocked',
        missingFields,
        missingConditions,
        diagnostics,
        reason: pathParsed.reason,
        isSameBinding,
        requiresConfirmReplace,
        existingBinding,
        skippedIntermediateSteps,
        replaceImpactSummary,
        sourceEvidence,
      }
    }

    const srcEntry = catalogIndex.byCapabilityId.get(bareCapabilityId(srcStep.capabilityId))
    if (!srcEntry) {
      const msg = `上游步骤「${srcStep.title}」引用的能力未在注册表中找到：${srcStep.capabilityId}`
      return {
        allowed: false,
        compatibility: 'mismatch',
        review: 'blocked',
        missingFields,
        missingConditions,
        diagnostics,
        reason: msg,
        isSameBinding,
        requiresConfirmReplace,
        existingBinding,
        skippedIntermediateSteps,
        replaceImpactSummary,
        sourceEvidence,
      }
    }

    const topType = srcEntry.outputTypeByKey.get(pathParsed.topKey)
    if (!topType) {
      const msg = `${srcEntry.title}没有该输出：${pathParsed.topKey}`
      diagnostics.push({
        code: 'MISSING_OUTPUT_PORT',
        level: 'error',
        ...(targetStepId ? { stepId: targetStepId } : {}),
        parameterKey,
        link,
        message: msg,
        remedy: `可选输出：${[...srcEntry.outputTypeByKey.keys()].join('、') || '无'}`,
      })
      return {
        allowed: false,
        compatibility: 'mismatch',
        review: 'blocked',
        missingFields,
        missingConditions,
        diagnostics,
        reason: msg,
        isSameBinding,
        requiresConfirmReplace,
        existingBinding,
        skippedIntermediateSteps,
        replaceImpactSummary,
        sourceEvidence,
      }
    }

    if (pathParsed.isNested) {
      const msg = `${srcEntry.title}的输出 ${binding.path} 字段结构未声明，无法静态验证内部类型。`
      compatibility = 'unknown'
      review = 'needs_review'
      reason = msg
      diagnostics.push({
        code: 'UNDECLARED_NESTED_PATH',
        level: 'warning',
        ...(targetStepId ? { stepId: targetStepId } : {}),
        parameterKey,
        link,
        message: msg,
        remedy: '请在预演中人工核对内部字段结构。',
      })
      return {
        allowed: true,
        compatibility,
        review,
        missingFields,
        missingConditions: [...missingConditions, '嵌套路径结构未声明，需人工核对'],
        diagnostics,
        reason,
        isSameBinding,
        requiresConfirmReplace,
        existingBinding,
        skippedIntermediateSteps,
        replaceImpactSummary,
        sourceEvidence,
      }
    }

    const compat = checkTypeCompatibility(topType, schema.type)
    compatibility = compat.compatibility
    reason = compat.reason
    if (compat.compatibility === 'mismatch') {
      const msg = `${srcEntry.title}的 ${pathParsed.topKey} 是${typeLabelZh(topType)}，${targetEntry.title}的 ${parameterKey} 需要${typeLabelZh(schema.type)}`
      diagnostics.push({
        code: 'TYPE_MISMATCH',
        level: 'error',
        ...(targetStepId ? { stepId: targetStepId } : {}),
        parameterKey,
        link,
        message: msg,
        remedy: `请选择${typeLabelZh(schema.type)}类型的上游输出端口。`,
      })
      return {
        allowed: false,
        compatibility: 'mismatch',
        review: 'blocked',
        missingFields,
        missingConditions,
        diagnostics,
        reason: msg,
        isSameBinding,
        requiresConfirmReplace,
        existingBinding,
        skippedIntermediateSteps,
        replaceImpactSummary,
        sourceEvidence,
      }
    }
    if (compat.widened) {
      diagnostics.push({
        code: 'SAFE_TYPE_WIDENING',
        level: 'info',
        ...(targetStepId ? { stepId: targetStepId } : {}),
        parameterKey,
        link,
        message: `${srcEntry.title}.${pathParsed.topKey} → ${targetEntry.title}.${parameterKey}：${compat.reason}`,
      })
    } else if (compat.compatibility === 'unknown') {
      review = 'needs_review'
      diagnostics.push({
        code: 'TYPE_COMPATIBILITY_UNKNOWN',
        level: 'warning',
        ...(targetStepId ? { stepId: targetStepId } : {}),
        parameterKey,
        link,
        message: `${srcEntry.title}.${pathParsed.topKey} → ${targetEntry.title}.${parameterKey}：${compat.reason}`,
      })
    }
  }

  // Unified array -> array row-field evidence check across ALL sources (input, variable, step, const)
  if (schema.type === 'array' && sourceEvidence.type === 'array') {
    const req = resolveRequiredRowFields(targetStep, targetEntry, parameterKey)
    if (req.dynamicUnknown) {
      review = 'needs_review'
      const note = req.note ?? '动态字段名无法静态确认'
      missingConditions.push(note)
      diagnostics.push({
        code: 'UNCONFIRMED_ARRAY_ITEM_FIELDS',
        level: 'warning',
        ...(targetStepId ? { stepId: targetStepId } : {}),
        parameterKey,
        ...(link ? { link } : {}),
        message: note,
        remedy: `如需静态消除提醒，请将 ${req.paramName ?? '字段参数'} 设为已知常量，或保持人工核对状态。`,
      })
    } else if (req.fields.length > 0) {
      const known = sourceEvidence.knownFields
      const missing = req.fields.filter(f => !known || !hasFieldMatch(known, f))
      if (missing.length > 0) {
        missingFields.push(...missing)
        if (sourceEvidence.completeness === 'complete') {
          const msg = `源数组已声明完整字段（${(known ?? []).join('、') || '空'}），缺少目标必需字段：${missing.join('、')}`
          diagnostics.push({
            code: 'MISSING_REQUIRED_ROW_FIELD',
            level: 'error',
            ...(targetStepId ? { stepId: targetStepId } : {}),
            parameterKey,
            ...(link ? { link } : {}),
            message: msg,
          })
          return {
            allowed: false,
            compatibility: 'mismatch',
            review: 'blocked',
            missingFields,
            missingConditions,
            diagnostics,
            reason: msg,
            isSameBinding,
            requiresConfirmReplace,
            existingBinding,
            skippedIntermediateSteps,
            replaceImpactSummary,
            sourceEvidence,
          }
        }
        review = 'needs_review'
        const msg = `数组类型匹配，尚未确认 ${missing.join('、')} 字段`
        missingConditions.push(`需确认记录包含 ${missing.join('、')} 字段`)
        diagnostics.push({
          code: 'UNCONFIRMED_ARRAY_ITEM_FIELDS',
          level: 'warning',
          ...(targetStepId ? { stepId: targetStepId } : {}),
          parameterKey,
          ...(link ? { link } : {}),
          message: msg,
          remedy: `请在输入声明或上游输出中补充行内字段（${missing.join('、')}），或保持人工核对状态。`,
        })
      }
    }
  }

  return {
    allowed: true,
    compatibility,
    review,
    missingFields,
    missingConditions,
    diagnostics,
    reason: reason || (compatibility === 'match' ? '端口类型匹配' : '需人工核对'),
    isSameBinding,
    requiresConfirmReplace,
    existingBinding,
    skippedIntermediateSteps,
    replaceImpactSummary,
    sourceEvidence,
  }
}

/**
 * Re-verifies a pending user-confirmation proposal against the latest draft revision
 * so stale double-clicks, post-delete confirms, or step-switch Enter presses cannot commit.
 */
export function verifyPendingProposal(
  proposal: PendingBindingProposal,
  draft: DraftSnapshot & { revision?: number },
  catalogIndex: CapabilityCatalogIndex,
): { ok: true; decision: BindingDecision } | { ok: false; errorCode: string; message: string } {
  const currentRevision = draft.revision ?? 0
  if (proposal.draftRevision !== currentRevision) {
    return {
      ok: false,
      errorCode: 'STALE_PROPOSAL',
      message: '草稿已变更，当前确认框已过期，请重新试连后再确认。',
    }
  }
  const targetEntry = catalogIndex.byCapabilityId.get(bareCapabilityId(proposal.targetCapabilityId))
  if (!targetEntry) {
    return { ok: false, errorCode: 'UNKNOWN_CAPABILITY', message: '目标能力已不可用，请重新选择。' }
  }
  if (!proposal.isNewStep) {
    const targetStep = proposal.targetStepId ? draft.steps.find(s => s.stepId === proposal.targetStepId) : null
    if (!targetStep) {
      return { ok: false, errorCode: 'STEP_NOT_FOUND', message: '目标步骤已被移除，确认已取消。' }
    }
    const currentSig = serializeBinding(targetStep.bindings[proposal.targetParameterKey] ?? null)
    if (currentSig !== proposal.originalBindingSignature) {
      return {
        ok: false,
        errorCode: 'STALE_PROPOSAL',
        message: '目标参数绑定已变更，请重新核对后再确认。',
      }
    }
  }
  const decision = evaluateTargetBinding({
    draft,
    targetEntry,
    targetStepId: proposal.isNewStep ? null : proposal.targetStepId,
    parameterKey: proposal.targetParameterKey,
    binding: proposal.binding,
    catalogIndex,
    checkOrderAndCycle: !proposal.isNewStep,
  })
  if (!decision.allowed) {
    return { ok: false, errorCode: decision.diagnostics[0]?.code ?? 'BINDING_REJECTED', message: decision.reason }
  }
  return { ok: true, decision }
}

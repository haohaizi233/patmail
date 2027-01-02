// Pure Phase 14.6 handoff proposal contract & review builder.
// Zero DOM, Vue, Three.js, storage, compiler, runtime, or editor imports.

import type { CapabilityParameterSchema, ParameterBinding, ParameterType } from '../../workflow/capabilities/types'
import { bareCapabilityId } from './catalog-adapter'
import { evaluateTargetBinding, resolveRequiredRowFields, typeLabelZh } from './field-evidence'
import type {
  CapabilityCatalogEntry,
  CapabilityCatalogIndex,
  CompositionDiagnostic,
  DraftInputDeclaration,
  DraftSnapshot,
  DraftStep,
  PreviewAssessmentState,
} from './types'
import { assessCompositionDraft } from './validator'

export const HANDOFF_SCHEMA_VERSION = '1.0' as const

export const HANDOFF_LIMITS = Object.freeze({
  maxSteps: 32,
  maxBindings: 128,
  maxInputs: 32,
  maxBytes: 262144, // 256 KiB
  maxConstDepth: 4,
  maxConstStringLength: 256,
  maxConstArrayLength: 32,
  maxConstObjectKeys: 32,
  maxItemFields: 64,
  maxFieldNameLength: 64,
})

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

const SECRET_OR_PII_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+\S+/i,
  /\bCookie\s*[:=]/i,
  /\bSet-Cookie\s*[:=]/i,
  /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token)\s*[:=]/i,
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/,
  /\bhttps?:\/\/[^\s?#]+\?[^\s#]+/i,
  /^[A-Za-z]:\\(?:[^\\]+\\)+/,
  /^\/(?:Users|home|etc|var|opt|root)\/\S+/,
  /\b[0-9a-fA-F]{48,}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./,
]

export interface HandoffInputSpec {
  name: string
  label: string
  type: ParameterType
  required: boolean
  itemFields?: readonly string[]
  itemFieldsComplete?: boolean
}

export interface HandoffStepSpec {
  sourceStepId: string
  capabilityId: string
  capabilityVersion: number
  title: string
  bindings: Record<string, ParameterBinding>
  declaredOutputItemFields?: Record<string, readonly string[]>
}

export interface HandoffFieldEvidenceEntry {
  stepId: string
  parameterKey: string
  bindingSource: string
  status: 'ok' | 'review' | 'blocked'
  requiredFields: readonly string[]
  knownFields: readonly string[] | null
  missingFields: readonly string[]
  note: string
}

export function measureUtf8ByteLength(text: string): number {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text).byteLength
  }
  let bytes = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code <= 0x7f) {
      bytes += 1
    } else if (code <= 0x7ff) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        i += 1
      } else {
        bytes += 3
      }
    } else {
      bytes += 3
    }
  }
  return bytes
}

export function measureSerializedJsonUtf8Bytes(
  value: unknown,
): { ok: true; bytes: number } | { ok: false; reason: string } {
  let serialized: string | undefined
  try {
    serialized = JSON.stringify(value)
  } catch {
    return { ok: false, reason: '交接提案无法安全序列化。' }
  }
  if (typeof serialized !== 'string') {
    return { ok: false, reason: '交接提案无法安全序列化。' }
  }
  return { ok: true, bytes: measureUtf8ByteLength(serialized) }
}

function fnv1aHex(input: string, seed: number): string {
  let hash = seed >>> 0
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

function canonicalizeForDigest(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(item => canonicalizeForDigest(item))
  const record = value as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(record).sort()) {
    if (FORBIDDEN_KEYS.has(key)) continue
    out[key] = canonicalizeForDigest(record[key])
  }
  return out
}

export function computeHandoffContentDigest(input: {
  schemaVersion: string
  rulesVersion: string
  catalogSignature: string
  graphContentId: string
  inputs: readonly HandoffInputSpec[]
  steps: readonly HandoffStepSpec[]
}): string {
  const payload = JSON.stringify(
    canonicalizeForDigest({
      schemaVersion: input.schemaVersion,
      rulesVersion: input.rulesVersion,
      catalogSignature: input.catalogSignature,
      graphContentId: input.graphContentId,
      inputs: input.inputs,
      steps: input.steps,
    }),
  )
  return `${fnv1aHex(payload, 0x811c9dc5)}${fnv1aHex(payload, 0x9e3779b9)}`
}

export interface HandoffProposal {
  schemaVersion: typeof HANDOFF_SCHEMA_VERSION
  proposalId: string
  contentDigest: string
  scopeToken: string
  sourceRevision: number
  graphContentId: string
  catalogSignature: string
  rulesVersion: string
  selectedSourceStepId: string | null
  inputs: readonly HandoffInputSpec[]
  steps: readonly HandoffStepSpec[]
  executionAllowed: false
  saved: false
}

export interface HandoffStepBindingLine {
  parameterKey: string
  parameterLabel: string
  sourceSummaryZh: string
  sourceType: string
  targetType: string
  status: 'ok' | 'review' | 'blocked'
  sentenceZh: string
}

export interface HandoffReviewItem {
  id: string
  code: string
  severity: 'blocking' | 'review' | 'info'
  stepId?: string
  stepTitle?: string
  parameterKey?: string
  message: string
  remedy?: string
}

export interface HandoffStepSummary {
  order: number
  stepId: string
  capabilityId: string
  capabilityVersion: number
  title: string
  operationType: string | null
  maturity: string | null
  requiredParamCount: number
  boundParamCount: number
  stepLinkCount: number
  inputRefCount: number
  constCount: number
  status: 'ok' | 'review' | 'blocked'
  note: string
  bindingLines: readonly HandoffStepBindingLine[]
}

export interface HandoffReviewSummary {
  proposal: HandoffProposal
  assessmentState: PreviewAssessmentState
  canOpenTempEditor: boolean
  stepCount: number
  stepLinkCount: number
  inputCount: number
  blockingCount: number
  reviewCount: number
  infoCount: number
  structuralStatusLabel: string
  reviewStatusLabel: string
  savedLabel: '否'
  executableLabel: '否'
  artifactOnlyNotice: string
  stepSummaries: readonly HandoffStepSummary[]
  blockingItems: readonly HandoffReviewItem[]
  reviewItems: readonly HandoffReviewItem[]
  infoItems: readonly HandoffReviewItem[]
  fieldEvidence: readonly HandoffFieldEvidenceEntry[]
  diagnostics: readonly CompositionDiagnostic[]
  executionAllowed: false
  saved: false
}

const REF_PARAM_TYPES = new Set<string>([
  'fileRef',
  'directoryRef',
  'artifactRef',
  'resourceRef',
  'expressionRef',
])

function safeDefaultEquals(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (a === undefined || b === undefined) return false
  try {
    return JSON.stringify(a) === JSON.stringify(b)
  } catch {
    return false
  }
}

export function isSafeHandoffConstValue(
  value: unknown,
  options?: number | { depth?: number; schema?: CapabilityParameterSchema },
): { ok: true } | { ok: false; reason: string } {
  const depth = typeof options === 'number' ? options : (options?.depth ?? 0)
  const schema = typeof options === 'object' ? options?.schema : undefined

  // Explicit parameter-schema safety gates (only at top level)
  if (depth === 0 && schema) {
    if (schema.defaultValue !== undefined && safeDefaultEquals(value, schema.defaultValue)) {
      return { ok: true }
    }
    if (REF_PARAM_TYPES.has(schema.type)) {
      return { ok: false, reason: `参数「${schema.label}」为引用类型（${schema.type}），不允许以常量交接` }
    }
    if (schema.uiWidget === 'textarea') {
      return {
        ok: false,
        reason: `多行正文参数「${schema.label}」不允许作为常量交接，请改为已声明输入符号`,
      }
    }
    if (schema.type === 'array' || schema.type === 'object') {
      if (Array.isArray(value) && value.length === 0) {
        return { ok: true }
      }
      if (value !== null && typeof value === 'object') {
        return {
          ok: false,
          reason: `非默认对象/数组参数「${schema.label}」可能承载业务数据，请改为已声明输入符号`,
        }
      }
    }
  }

  if (depth > HANDOFF_LIMITS.maxConstDepth) {
    return { ok: false, reason: `常量嵌套深度超过上限（${HANDOFF_LIMITS.maxConstDepth}）` }
  }
  if (value === null || typeof value === 'boolean') {
    return { ok: true }
  }
  if (typeof value === 'number') {
    return Number.isFinite(value)
      ? { ok: true }
      : { ok: false, reason: '常量数字不能为 NaN 或 Infinity' }
  }
  if (typeof value === 'string') {
    if (value.length > HANDOFF_LIMITS.maxConstStringLength) {
      return {
        ok: false,
        reason: `常量文本长度超过上限（${HANDOFF_LIMITS.maxConstStringLength} 字符）`,
      }
    }
    if (/[\r\n\t]/.test(value)) {
      return { ok: false, reason: '常量文本不能包含换行或制表符（疑似表格正文/业务内容），请改为输入符号' }
    }
    for (const pattern of SECRET_OR_PII_PATTERNS) {
      if (pattern.test(value)) {
        return { ok: false, reason: '常量文本疑似包含凭证、路径、邮箱或业务敏感内容，已禁止交接' }
      }
    }
    return { ok: true }
  }
  if (Array.isArray(value)) {
    if (value.length > HANDOFF_LIMITS.maxConstArrayLength) {
      return {
        ok: false,
        reason: `常量数组长度超过上限（${HANDOFF_LIMITS.maxConstArrayLength}）`,
      }
    }
    for (let i = 0; i < value.length; i += 1) {
      const check = isSafeHandoffConstValue(value[i], depth + 1)
      if (!check.ok) return check
    }
    return { ok: true }
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value)
    if (keys.length > HANDOFF_LIMITS.maxConstObjectKeys) {
      return {
        ok: false,
        reason: `常量对象键数量超过上限（${HANDOFF_LIMITS.maxConstObjectKeys}）`,
      }
    }
    for (const key of keys) {
      if (FORBIDDEN_KEYS.has(key)) {
        return { ok: false, reason: `常量对象包含禁止的原型链键：${key}` }
      }
      const check = isSafeHandoffConstValue(value[key as keyof typeof value], depth + 1)
      if (!check.ok) return check
    }
    return { ok: true }
  }
  return { ok: false, reason: `常量不支持类型 ${typeof value}` }
}

function cloneSafeValue<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item: unknown) => cloneSafeValue(item)) as unknown as T
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(k)) continue
    out[k] = cloneSafeValue(v)
  }
  return out as T
}

function cloneBinding(binding: ParameterBinding): ParameterBinding {
  if (binding.source === 'const') {
    return { source: 'const', value: cloneSafeValue(binding.value) }
  }
  return { ...binding }
}

export function buildHandoffProposal(
  draft: DraftSnapshot,
  options: {
    scopeToken: string
    sourceRevision: number
    catalogSignature: string
    rulesVersion: string
    graphContentId?: string
    selectedSourceStepId?: string | null
  },
): HandoffProposal {
  const inputs: HandoffInputSpec[] = draft.inputs.map(inp => ({
    name: inp.name,
    label: inp.label,
    type: inp.type,
    required: Boolean(inp.required),
    ...(inp.itemFields ? { itemFields: [...inp.itemFields] } : {}),
    ...(inp.itemFieldsComplete !== undefined ? { itemFieldsComplete: inp.itemFieldsComplete } : {}),
  }))

  const steps: HandoffStepSpec[] = draft.steps.map(step => ({
    sourceStepId: step.stepId,
    capabilityId: bareCapabilityId(step.capabilityId),
    capabilityVersion: step.capabilityVersion,
    title: step.title,
    bindings: Object.fromEntries(
      Object.entries(step.bindings).map(([k, b]) => [k, cloneBinding(b)]),
    ),
    ...(step.declaredOutputItemFields
      ? {
          declaredOutputItemFields: Object.fromEntries(
            Object.entries(step.declaredOutputItemFields).map(([k, arr]) => [k, [...arr]]),
          ),
        }
      : {}),
  }))

  const graphContentId = options.graphContentId ?? ''
  const selectedSourceStepId =
    options.selectedSourceStepId !== undefined
      ? options.selectedSourceStepId
      : (draft.selectedStepId ?? null)
  const contentDigest = computeHandoffContentDigest({
    schemaVersion: HANDOFF_SCHEMA_VERSION,
    rulesVersion: options.rulesVersion,
    catalogSignature: options.catalogSignature,
    graphContentId,
    inputs,
    steps,
  })
  const proposalId = `hop-${options.scopeToken}-${options.sourceRevision}-${contentDigest}`

  return {
    schemaVersion: HANDOFF_SCHEMA_VERSION,
    proposalId,
    contentDigest,
    scopeToken: options.scopeToken,
    sourceRevision: options.sourceRevision,
    graphContentId,
    catalogSignature: options.catalogSignature,
    rulesVersion: options.rulesVersion,
    selectedSourceStepId,
    inputs,
    steps,
    executionAllowed: false,
    saved: false,
  }
}

export function checkV1HandoffEligibility(
  entry: CapabilityCatalogEntry,
): { ok: true } | { ok: false; code: string; message: string; remedy: string } {
  if (!entry.inRegistry || !entry.definition) {
    return {
      ok: false,
      code: 'HANDOFF_MISSING_DEFINITION',
      message: `能力「${entry.title}」缺少注册表定义，禁止交接。`,
      remedy: '请移除该步骤后重试。',
    }
  }
  if (entry.maturity === 'restricted') {
    return {
      ok: false,
      code: 'HANDOFF_RESTRICTED_CAPABILITY',
      message: `能力「${entry.title}」成熟度为 restricted，禁止交接。`,
      remedy: '请移除该受限能力。',
    }
  }
  if (entry.operationType !== 'pure') {
    return {
      ok: false,
      code: 'HANDOFF_UNSUPPORTED_OPERATION_TYPE',
      message: `Phase 14.6 v1 仅允许纯函数（pure）能力交接，步骤「${entry.title}」类型为 ${entry.operationType ?? 'unknown'}。`,
      remedy: '请在预演中移除非 pure 能力（readonly/write/manual/internal）后再交接。',
    }
  }
  if (entry.requiredContext.length > 0) {
    return {
      ok: false,
      code: 'HANDOFF_REQUIRES_CONTEXT',
      message: `能力「${entry.title}」依赖运行上下文（${entry.requiredContext.join('、')}），v1 暂不允许交接。`,
      remedy: '请移除该依赖上下文的能力。',
    }
  }
  if (entry.requiredPermissions.length > 0) {
    return {
      ok: false,
      code: 'HANDOFF_REQUIRES_PERMISSIONS',
      message: `能力「${entry.title}」声明需要权限（${entry.requiredPermissions.join('、')}），v1 暂不允许交接。`,
      remedy: '请移除该需要权限的能力。',
    }
  }
  return { ok: true }
}

function validateDeclaredInput(input: DraftInputDeclaration): string | null {
  const name = String(input.name ?? '').trim()
  if (!name) return '存在空的输入符号名。'
  if (FORBIDDEN_KEYS.has(name)) return `输入符号名包含禁止的原型链键：${name}`
  if (!/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(name)) {
    return `输入符号名「${name}」格式不合法，仅允许字母、数字、下划线、点或短横线。`
  }
  if (input.itemFields) {
    if (input.itemFields.length > HANDOFF_LIMITS.maxItemFields) {
      return `输入「${name}」的字段声明数量超过上限（${HANDOFF_LIMITS.maxItemFields}）。`
    }
    for (const f of input.itemFields) {
      if (!f || f.length > HANDOFF_LIMITS.maxFieldNameLength || FORBIDDEN_KEYS.has(f)) {
        return `输入「${name}」包含非法字段名：${String(f)}`
      }
    }
  }
  return null
}

function mapDiagnosticToReviewItem(
  d: CompositionDiagnostic,
  idx: number,
  stepTitleById: ReadonlyMap<string, string>,
): HandoffReviewItem {
  const severity: 'blocking' | 'review' | 'info' =
    d.level === 'error' ? 'blocking' : d.level === 'warning' ? 'review' : 'info'
  return {
    id: `${d.code}:${d.stepId ?? 'global'}:${d.parameterKey ?? 'none'}:${idx}`,
    code: d.code,
    severity,
    ...(d.stepId ? { stepId: d.stepId, stepTitle: stepTitleById.get(d.stepId) ?? d.stepId } : {}),
    ...(d.parameterKey ? { parameterKey: d.parameterKey } : {}),
    message: d.message,
    ...(d.remedy ? { remedy: d.remedy } : {}),
  }
}

export function buildHandoffReview(
  draft: DraftSnapshot,
  catalogIndex: CapabilityCatalogIndex,
  options: {
    scopeToken: string
    sourceRevision: number
    graphContentId?: string
    selectedSourceStepId?: string | null
  },
): HandoffReviewSummary {
  const proposal = buildHandoffProposal(draft, {
    scopeToken: options.scopeToken,
    sourceRevision: options.sourceRevision,
    catalogSignature: catalogIndex.registrySignature,
    rulesVersion: catalogIndex.rulesVersion,
    graphContentId: options.graphContentId,
    selectedSourceStepId: options.selectedSourceStepId,
  })

  const extraDiagnostics: CompositionDiagnostic[] = []
  const stepTitleById = new Map<string, string>()
  for (const s of draft.steps) {
    stepTitleById.set(s.stepId, s.title)
  }

  // Size / count limits
  if (draft.steps.length > HANDOFF_LIMITS.maxSteps) {
    extraDiagnostics.push({
      code: 'HANDOFF_STEP_LIMIT_EXCEEDED',
      level: 'error',
      message: `步骤数量（${draft.steps.length}）超过交接上限（${HANDOFF_LIMITS.maxSteps}）。`,
      remedy: '请精简步骤后再交接。',
    })
  }
  if (draft.inputs.length > HANDOFF_LIMITS.maxInputs) {
    extraDiagnostics.push({
      code: 'HANDOFF_INPUT_LIMIT_EXCEEDED',
      level: 'error',
      message: `输入数量（${draft.inputs.length}）超过交接上限（${HANDOFF_LIMITS.maxInputs}）。`,
      remedy: '请精简输入声明后再交接。',
    })
  }
  if (draft.variables.length > 0) {
    extraDiagnostics.push({
      code: 'HANDOFF_VARIABLES_UNSUPPORTED',
      level: 'error',
      message: 'Phase 14.6 v1 暂不支持交接草稿级变量（variables）。',
      remedy: '请将变量改为输入符号或移除变量后再交接。',
    })
  }

  // Duplicate & invalid input names
  const seenInputs = new Set<string>()
  for (const inp of draft.inputs) {
    const err = validateDeclaredInput(inp)
    if (err) {
      extraDiagnostics.push({
        code: 'HANDOFF_INVALID_INPUT_DECLARATION',
        level: 'error',
        message: err,
        remedy: '请修正输入符号名称或字段列表。',
      })
    }
    if (seenInputs.has(inp.name)) {
      extraDiagnostics.push({
        code: 'HANDOFF_DUPLICATE_INPUT_NAME',
        level: 'error',
        message: `存在重复的输入符号名：${inp.name}`,
        remedy: '每个输入符号名必须唯一。',
      })
    }
    seenInputs.add(inp.name)
  }

  let totalBindings = 0
  let totalStepLinks = 0
  const fieldEvidence: HandoffFieldEvidenceEntry[] = []

  // Per-step v1 eligibility & binding source / const safety checks
  for (const step of draft.steps) {
    const capId = bareCapabilityId(step.capabilityId)
    const entry = catalogIndex.byCapabilityId.get(capId)
    if (entry) {
      const elig = checkV1HandoffEligibility(entry)
      if (!elig.ok) {
        extraDiagnostics.push({
          code: elig.code,
          level: 'error',
          stepId: step.stepId,
          message: elig.message,
          remedy: elig.remedy,
        })
      }
    }

    // Surface actively detached broken bindings even when the old step ID is no longer in bindings
    if (step.brokenBindings) {
      for (const [paramKey, ref] of Object.entries(step.brokenBindings)) {
        const schema = entry?.parameterByKey.get(paramKey)
        const paramLabel = schema?.label ?? paramKey
        extraDiagnostics.push({
          code: 'MISSING_UPSTREAM_STEP',
          level: 'error',
          stepId: step.stepId,
          parameterKey: paramKey,
          message: `步骤「${step.title}」的参数「${paramLabel}」原来源「${ref.previousStepTitle}.${ref.previousPath}」已删除，需重新选择`,
          remedy: '请明确选择新的上游步骤或输入来源后再确认。',
        })
      }
    }

    const bindings = step.bindings ?? {}
    for (const [paramKey, rawBinding] of Object.entries(bindings)) {
      totalBindings += 1
      if (FORBIDDEN_KEYS.has(paramKey)) {
        extraDiagnostics.push({
          code: 'HANDOFF_FORBIDDEN_KEY',
          level: 'error',
          stepId: step.stepId,
          parameterKey: paramKey,
          message: `步骤「${step.title}」包含禁止的参数键：${paramKey}`,
        })
        continue
      }
      if (!rawBinding || typeof rawBinding !== 'object') {
        extraDiagnostics.push({
          code: 'HANDOFF_INVALID_BINDING',
          level: 'error',
          stepId: step.stepId,
          parameterKey: paramKey,
          message: `步骤「${step.title}」参数「${paramKey}」绑定结构无效。`,
        })
        continue
      }

      if (rawBinding.source === 'step') {
        totalStepLinks += 1
      } else if (rawBinding.source === 'const') {
        const schema = entry?.parameterByKey.get(paramKey)
        const safeCheck = isSafeHandoffConstValue(rawBinding.value, schema ? { schema } : undefined)
        if (!safeCheck.ok) {
          extraDiagnostics.push({
            code: 'HANDOFF_UNSAFE_CONST_VALUE',
            level: 'error',
            stepId: step.stepId,
            parameterKey: paramKey,
            message: `步骤「${step.title}」参数「${paramKey}」的常量不安全：${safeCheck.reason}`,
            remedy: '请替换为简短安全的参数值或改为输入符号引用。',
          })
        }
      } else if (rawBinding.source === 'input') {
        if (!seenInputs.has(rawBinding.name)) {
          extraDiagnostics.push({
            code: 'HANDOFF_UNDECLARED_INPUT',
            level: 'error',
            stepId: step.stepId,
            parameterKey: paramKey,
            message: `步骤「${step.title}」参数「${paramKey}」引用了未声明的输入符号：${rawBinding.name}`,
            remedy: '请在预演中显式声明该输入符号，或改绑到已有输入/上游输出。',
          })
        }
      } else if (
        rawBinding.source === 'variable' ||
        rawBinding.source === 'context' ||
        rawBinding.source === 'template'
      ) {
        extraDiagnostics.push({
          code: 'HANDOFF_UNSUPPORTED_BINDING_SOURCE',
          level: 'error',
          stepId: step.stepId,
          parameterKey: paramKey,
          message: `Phase 14.6 v1 不支持 ${rawBinding.source} 来源绑定（步骤「${step.title} · ${paramKey}」）。`,
          remedy: '请改用上游步骤输出（step）、已声明输入（input）或安全常量（const）。',
        })
      } else {
        extraDiagnostics.push({
          code: 'HANDOFF_UNKNOWN_BINDING_SOURCE',
          level: 'error',
          stepId: step.stepId,
          parameterKey: paramKey,
          message: `步骤「${step.title}」参数「${paramKey}」使用了未知绑定来源。`,
        })
      }

      if (entry && entry.definition) {
        const schema = entry.parameterByKey.get(paramKey)
        if (schema && schema.type === 'array') {
          const decision = evaluateTargetBinding({
            draft,
            targetEntry: entry,
            targetStepId: step.stepId,
            parameterKey: paramKey,
            binding: rawBinding,
            catalogIndex,
            checkOrderAndCycle: false,
          })
          const req = resolveRequiredRowFields(step, entry, paramKey)
          const hasBlock = decision.diagnostics.some(d => d.level === 'error')
          const hasWarn = decision.diagnostics.some(d => d.level === 'warning')
          fieldEvidence.push({
            stepId: step.stepId,
            parameterKey: paramKey,
            bindingSource: rawBinding.source,
            status: hasBlock ? 'blocked' : hasWarn ? 'review' : 'ok',
            requiredFields: req.fields,
            knownFields: decision.sourceEvidence.knownFields,
            missingFields: decision.missingFields,
            note:
              decision.reason ||
              (req.fields.length > 0 ? `需要字段：${req.fields.join('、')}` : '未声明行字段约束'),
          })
        }
      }
    }
  }

  if (totalBindings > HANDOFF_LIMITS.maxBindings) {
    extraDiagnostics.push({
      code: 'HANDOFF_BINDING_LIMIT_EXCEEDED',
      level: 'error',
      message: `绑定数量（${totalBindings}）超过交接上限（${HANDOFF_LIMITS.maxBindings}）。`,
    })
  }

  // Run base structural assessment (validator.ts)
  const assessment = assessCompositionDraft(draft, catalogIndex)
  const allDiagnostics: CompositionDiagnostic[] = [...assessment.diagnostics, ...extraDiagnostics]

  const blockingItems: HandoffReviewItem[] = []
  const reviewItems: HandoffReviewItem[] = []
  const infoItems: HandoffReviewItem[] = []

  allDiagnostics.forEach((d, idx) => {
    const item = mapDiagnosticToReviewItem(d, idx, stepTitleById)
    if (item.severity === 'blocking') blockingItems.push(item)
    else if (item.severity === 'review') reviewItems.push(item)
    else infoItems.push(item)
  })

  // Deduplicate exact message+step+param+code entries across validator + extra checks
  const dedupe = (items: HandoffReviewItem[]): HandoffReviewItem[] => {
    const seen = new Set<string>()
    return items.filter(it => {
      const k = `${it.code}|${it.stepId ?? ''}|${it.parameterKey ?? ''}|${it.message}`
      if (seen.has(k)) return false
      seen.add(k)
      return true
    })
  }

  const dedupedBlocking = dedupe(blockingItems)
  const dedupedReview = dedupe(reviewItems)
  const dedupedInfo = dedupe(infoItems)

  // Ensure proposal size stays within maxBytes (exact UTF-8 byte count)
  const sizeCheck = measureSerializedJsonUtf8Bytes(proposal)
  if (!sizeCheck.ok) {
    dedupedBlocking.push({
      id: `HANDOFF_UNSERIALIZABLE:global:none:size`,
      code: 'HANDOFF_UNSERIALIZABLE',
      severity: 'blocking',
      message: sizeCheck.reason,
      remedy: '请移除不可序列化的常量值后再交接。',
    })
  } else if (sizeCheck.bytes > HANDOFF_LIMITS.maxBytes) {
    dedupedBlocking.push({
      id: `HANDOFF_SIZE_LIMIT_EXCEEDED:global:none:size`,
      code: 'HANDOFF_SIZE_LIMIT_EXCEEDED',
      severity: 'blocking',
      message: `交接提案体积（${sizeCheck.bytes} bytes）超过上限（${HANDOFF_LIMITS.maxBytes} bytes）。`,
      remedy: '请精简步骤或常量后再交接。',
    })
  }

  const canOpenTempEditor = draft.steps.length > 0 && dedupedBlocking.length === 0
  const hasMissingRequired = allDiagnostics.some(d => d.code === 'MISSING_REQUIRED_PARAMETER')

  let finalState: PreviewAssessmentState = assessment.state
  if (dedupedBlocking.length > 0) {
    finalState = 'invalid'
  } else if (hasMissingRequired) {
    finalState = 'incomplete'
  } else if (dedupedReview.length > 0) {
    finalState = 'review'
  } else if (draft.steps.length > 0) {
    finalState = 'structurally_valid'
  }

  const stepOrderById = new Map<string, number>()
  const stepById = new Map<string, DraftStep>()
  draft.steps.forEach((s, idx) => {
    stepOrderById.set(s.stepId, idx + 1)
    stepById.set(s.stepId, s)
  })
  const inputByName = new Map<string, DraftInputDeclaration>()
  for (const inp of draft.inputs) inputByName.set(inp.name, inp)

  const stepSummaries: HandoffStepSummary[] = draft.steps.map((step: DraftStep, i: number) => {
    const capId = bareCapabilityId(step.capabilityId)
    const entry = catalogIndex.byCapabilityId.get(capId)
    const bindings = Object.values(step.bindings ?? {})
    const stepLinkCount = bindings.filter(b => b.source === 'step').length
    const inputRefCount = bindings.filter(b => b.source === 'input').length
    const constCount = bindings.filter(b => b.source === 'const').length
    const hasBlock = dedupedBlocking.some(it => it.stepId === step.stepId)
    const hasRev = dedupedReview.some(it => it.stepId === step.stepId)
    const requiredParamCount = entry?.requiredInputs.length ?? 0

    const bindingLines: HandoffStepBindingLine[] = Object.entries(step.bindings ?? {}).map(([paramKey, b]) => {
      const schema = entry?.parameterByKey.get(paramKey)
      const parameterLabel = schema?.label ?? paramKey
      const targetType = schema ? typeLabelZh(schema.type) : '未知'
      const paramBlock = dedupedBlocking.some(it => it.stepId === step.stepId && it.parameterKey === paramKey)
      const paramRev = dedupedReview.some(it => it.stepId === step.stepId && it.parameterKey === paramKey)
      const status: 'ok' | 'review' | 'blocked' = paramBlock ? 'blocked' : paramRev ? 'review' : 'ok'
      let sourceSummaryZh = '未知来源'
      let sourceType = '未知'
      let sentenceZh = ''

      if (b.source === 'step') {
        const upOrder = stepOrderById.get(b.stepId)
        const upStep = stepById.get(b.stepId)
        const upEntry = upStep ? catalogIndex.byCapabilityId.get(bareCapabilityId(upStep.capabilityId)) : undefined
        const outTypeRaw = upEntry?.outputTypeByKey.get(b.path.split('.')[0])
        sourceType = outTypeRaw ? typeLabelZh(outTypeRaw) : '未知'
        sourceSummaryZh = upOrder && upStep ? `第 ${upOrder} 步「${upStep.title}」的 ${b.path}` : `上游 ${b.stepId} 的 ${b.path}`
        sentenceZh = `第 ${i + 1} 步的「${parameterLabel}」来自${sourceSummaryZh}（${sourceType} → ${targetType}）`
      } else if (b.source === 'input') {
        const inp = inputByName.get(b.name)
        sourceType = inp ? typeLabelZh(inp.type) : '未声明'
        sourceSummaryZh = `声明输入「${b.name}」`
        sentenceZh = `第 ${i + 1} 步的「${parameterLabel}」来自${sourceSummaryZh}（${sourceType} → ${targetType}）`
      } else if (b.source === 'const') {
        sourceType = '配置常量'
        const valText = typeof b.value === 'string' ? (b.value === '' ? '空字符串' : b.value) : String(b.value)
        sourceSummaryZh = `常量「${valText}」`
        sentenceZh = `第 ${i + 1} 步的「${parameterLabel}」使用${sourceSummaryZh}（${targetType}）`
      } else {
        sourceSummaryZh = `不支持的来源（${b.source}）`
        sentenceZh = `第 ${i + 1} 步的「${parameterLabel}」使用${sourceSummaryZh}`
      }

      return { parameterKey: paramKey, parameterLabel, sourceSummaryZh, sourceType, targetType, status, sentenceZh }
    })

    return {
      order: i + 1,
      stepId: step.stepId,
      capabilityId: capId,
      capabilityVersion: step.capabilityVersion,
      title: step.title,
      operationType: entry?.operationType ?? null,
      maturity: entry?.maturity ?? null,
      requiredParamCount,
      boundParamCount: bindings.length,
      stepLinkCount,
      inputRefCount,
      constCount,
      status: hasBlock ? 'blocked' : hasRev ? 'review' : 'ok',
      note: hasBlock
        ? '存在阻断问题，需先在预演中修正'
        : hasRev
          ? `需人工核对（${entry?.requiredInputs.map(p => typeLabelZh(p.type)).slice(0, 2).join('、') || '字段与约束'}）`
          : '结构检查通过（未执行）',
      bindingLines,
    }
  })

  return {
    proposal,
    assessmentState: finalState,
    canOpenTempEditor,
    stepCount: draft.steps.length,
    stepLinkCount: totalStepLinks,
    inputCount: draft.inputs.length,
    blockingCount: dedupedBlocking.length,
    reviewCount: dedupedReview.length,
    infoCount: dedupedInfo.length,
    structuralStatusLabel:
      dedupedBlocking.length > 0
        ? '未通过'
        : draft.steps.length === 0
          ? '未开始'
          : finalState === 'incomplete'
            ? '缺少必需输入'
            : '已通过结构检查',
    reviewStatusLabel: dedupedReview.length > 0 ? '待人工核对' : '无额外核对项',
    savedLabel: '否',
    executableLabel: '否',
    artifactOnlyNotice: '本草稿仅在当前浏览器会话的内存中临时编辑；不会保存到工作流目录，也不会执行或访问原站；仅涉及纯数据处理与 Excel 产物结构检查。',
    stepSummaries,
    blockingItems: dedupedBlocking,
    reviewItems: dedupedReview,
    infoItems: dedupedInfo,
    fieldEvidence,
    diagnostics: allDiagnostics,
    executionAllowed: false,
    saved: false,
  }
}

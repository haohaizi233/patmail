// Pure Phase 14.7 design validation, stricter constant whitelist, PII/control-char checks,
// and stored version compatibility assessment.
// Zero Vue, Three.js, DOM, IndexedDB, chrome.storage, compiler, runtime, or telemetry imports.

import { bareCapabilityId, buildCapabilityCatalog } from '../../knowledge-ocean/composition/catalog-adapter'
import { evaluateTargetBinding, typeLabelZh } from '../../knowledge-ocean/composition/field-evidence'
import {
  checkV1HandoffEligibility,
  isSafeHandoffConstValue,
} from '../../knowledge-ocean/composition/handoff-proposal'
import type {
  CapabilityCatalogIndex,
  DraftInputDeclaration,
  DraftSnapshot,
  DraftStep,
} from '../../knowledge-ocean/composition/types'
import { assessCompositionDraft } from '../../knowledge-ocean/composition/validator'
import { CAPABILITY_DEFINITIONS } from '../capabilities/registry'
import type { CapabilityParameterSchema, ParameterBinding, ParameterType } from '../capabilities/types'
import {
  canonicalizeDesignContent,
  computeDesignContentDigest,
  measureSerializedJsonUtf8Bytes,
} from './codec'
import {
  DESIGN_FORBIDDEN_ENVELOPE_FIELDS,
  DESIGN_FORBIDDEN_KEYS,
  DESIGN_LIMITS,
  type DesignCompatibilityReport,
  type DesignConstValue,
  type DesignInputV1,
  type DesignSourceProvenance,
  type DesignStepV1,
  type DesignValidationIssue,
  type DesignValidationResult,
  type DesignVerificationBasis,
  type DesignVersion,
} from './contracts'
import { DESIGN_SCOPE_PREFIX } from './scope'

const VALID_PARAMETER_TYPES: ReadonlySet<string> = new Set([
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

const INPUT_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/
const FIELD_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/
function hasControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (
      (code >= 0x00 && code <= 0x08) ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) ||
      code === 0x7f
    ) {
      return true
    }
  }
  return false
}
const MULTILINE_OR_TAB_RE = /[\r\n\t]/

// Aligned with server auth.py and extension sanitizer.ts phone boundary ([0-9A-Za-z]).
const DESIGN_SENSITIVE_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+\S+/i,
  /\bCookie\s*[:=]/i,
  /\bSet-Cookie\s*[:=]/i,
  /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token)\s*[:=]/i,
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/,
  /(?<![0-9A-Za-z])1[3-9]\d{9}(?![0-9A-Za-z])/,
  /\b(?:CN|PCT\/CN|US|EP)\d{6,14}(?:\.\d|[A-Z]\d?)?\b/i,
  /(?<![0-9A-Za-z])(?:19|20)\d{10}\.[\dX](?![0-9A-Za-z])/i,
  /\bhttps?:\/\/[^\s?#]+\?[^\s#]+/i,
  /^[A-Za-z]:\\(?:[^\\]+\\)+/,
  /^\/(?:Users|home|etc|var|opt|root)\/\S+/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./,
  /\b[0-9a-fA-F]{48,}\b/,
]

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isBinaryOrSpecialObject(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false
  if (typeof File !== 'undefined' && value instanceof File) return true
  if (typeof Blob !== 'undefined' && value instanceof Blob) return true
  if (typeof Date !== 'undefined' && value instanceof Date) return true
  if (typeof RegExp !== 'undefined' && value instanceof RegExp) return true
  if (typeof Map !== 'undefined' && value instanceof Map) return true
  if (typeof Set !== 'undefined' && value instanceof Set) return true
  if (typeof ArrayBuffer !== 'undefined' && (value instanceof ArrayBuffer || ArrayBuffer.isView(value))) return true
  const tag = Object.prototype.toString.call(value)
  return (
    tag === '[object File]' ||
    tag === '[object Blob]' ||
    tag === '[object Date]' ||
    tag === '[object RegExp]' ||
    tag === '[object Map]' ||
    tag === '[object Set]' ||
    tag === '[object ArrayBuffer]' ||
    tag === '[object Uint8Array]' ||
    tag === '[object Error]' ||
    tag === '[object Function]'
  )
}

function inspectRawSafety(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet(),
): { ok: true } | { ok: false; code: string; message: string } {
  if (typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') {
    return { ok: false, code: 'DESIGN_UNSUPPORTED_VALUE', message: '设计包含不支持的值类型，请移除后重试。' }
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    return { ok: false, code: 'DESIGN_NON_FINITE_NUMBER', message: '设计包含非有限数字（NaN/Infinity），无法保存。' }
  }
  if (value === null || typeof value !== 'object') return { ok: true }
  if (isBinaryOrSpecialObject(value)) {
    return { ok: false, code: 'DESIGN_BINARY_OR_FILE_FORBIDDEN', message: '设计不允许保存文件、二进制或特殊对象实例。' }
  }
  if (depth > 12) {
    return { ok: false, code: 'DESIGN_MAX_DEPTH_EXCEEDED', message: '设计结构嵌套深度超过上限（12）。' }
  }
  if (seen.has(value)) {
    return { ok: false, code: 'DESIGN_CIRCULAR_REFERENCE', message: '设计包含循环引用，无法序列化保存。' }
  }
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      for (const item of value) {
        const res = inspectRawSafety(item, depth + 1, seen)
        if (!res.ok) return res
      }
      return { ok: true }
    }
    const rec = value as Record<string, unknown>
    for (const key of Object.getOwnPropertyNames(rec)) {
      if (DESIGN_FORBIDDEN_KEYS.has(key)) {
        return { ok: false, code: 'DESIGN_FORBIDDEN_KEY', message: '设计包含禁止的原型链键（__proto__/constructor/prototype）。' }
      }
      const res = inspectRawSafety(rec[key], depth + 1, seen)
      if (!res.ok) return res
    }
    return { ok: true }
  } finally {
    seen.delete(value)
  }
}

const DESIGN_SOURCE_ALLOWED_KEYS = new Set(['graphContentId', 'catalogSignature', 'rulesVersion'])
const DESIGN_VERIFICATION_BASIS_ALLOWED_KEYS = new Set([
  'verifiedAt',
  'graphContentId',
  'catalogSignature',
  'rulesVersion',
])
const MAX_PROVENANCE_FIELD_LENGTH = 256
const MAX_CATALOG_SIGNATURE_LENGTH = 4096

function validateProvenanceString(
  raw: unknown,
  label: string,
  maxLength = MAX_PROVENANCE_FIELD_LENGTH,
): { ok: true; value: string } | { ok: false; message: string } {
  if (typeof raw !== 'string') {
    return { ok: false, message: `${label}必须是字符串。` }
  }
  if (raw.length > maxLength) {
    return { ok: false, message: `${label}长度不能超过 ${maxLength} 个字符。` }
  }
  if (hasControlChar(raw) || MULTILINE_OR_TAB_RE.test(raw)) {
    return { ok: false, message: `${label}不能包含控制字符、换行或制表符。` }
  }
  if (raw.includes(DESIGN_SCOPE_PREFIX)) {
    return { ok: false, message: `${label}不能包含内部作用域标识。` }
  }
  for (const pat of DESIGN_SENSITIVE_PATTERNS) {
    if (pat.test(raw)) {
      return { ok: false, message: `${label}疑似包含敏感信息或路径，已拒绝保存。` }
    }
  }
  return { ok: true, value: raw }
}

/**
 * Strict whitelist sanitizer & validator for DesignSourceProvenance (R03).
 * Rejects unknown keys, prototype keys, control chars, sensitive strings, and oversized fields.
 */
export function sanitizeAndValidateDesignSource(
  raw: unknown,
): { ok: true; value: DesignSourceProvenance } | { ok: false; message: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, message: '来源元数据必须是普通对象。' }
  }
  for (const key of Object.getOwnPropertyNames(raw)) {
    if (DESIGN_FORBIDDEN_KEYS.has(key)) {
      return { ok: false, message: '来源元数据包含禁止的原型链键。' }
    }
    if (!DESIGN_SOURCE_ALLOWED_KEYS.has(key)) {
      return { ok: false, message: `来源元数据包含未允许的字段：${key}` }
    }
  }
  const graphContentId = validateProvenanceString(raw.graphContentId, 'graphContentId')
  if (!graphContentId.ok) return graphContentId
  const catalogSignature = validateProvenanceString(
    raw.catalogSignature,
    'catalogSignature',
    MAX_CATALOG_SIGNATURE_LENGTH,
  )
  if (!catalogSignature.ok) return catalogSignature
  const rulesVersion = validateProvenanceString(raw.rulesVersion, 'rulesVersion')
  if (!rulesVersion.ok) return rulesVersion
  return {
    ok: true,
    value: {
      graphContentId: graphContentId.value,
      catalogSignature: catalogSignature.value,
      rulesVersion: rulesVersion.value,
    },
  }
}

/**
 * Strict whitelist sanitizer & validator for DesignVerificationBasis (R03).
 * Rejects unknown keys, prototype keys, invalid ISO timestamps, and sensitive strings.
 */
export function sanitizeAndValidateVerificationBasis(
  raw: unknown,
): { ok: true; value: DesignVerificationBasis } | { ok: false; message: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, message: '验证依据元数据必须是普通对象。' }
  }
  for (const key of Object.getOwnPropertyNames(raw)) {
    if (DESIGN_FORBIDDEN_KEYS.has(key)) {
      return { ok: false, message: '验证依据元数据包含禁止的原型链键。' }
    }
    if (!DESIGN_VERIFICATION_BASIS_ALLOWED_KEYS.has(key)) {
      return { ok: false, message: `验证依据元数据包含未允许的字段：${key}` }
    }
  }
  const verifiedAt = validateProvenanceString(raw.verifiedAt, 'verifiedAt')
  if (!verifiedAt.ok) return verifiedAt
  if (!verifiedAt.value || verifiedAt.value.length < 10 || Number.isNaN(Date.parse(verifiedAt.value))) {
    return { ok: false, message: 'verifiedAt 必须是有效的 ISO 时间戳。' }
  }
  const graphContentId = validateProvenanceString(raw.graphContentId, 'graphContentId')
  if (!graphContentId.ok) return graphContentId
  const catalogSignature = validateProvenanceString(
    raw.catalogSignature,
    'catalogSignature',
    MAX_CATALOG_SIGNATURE_LENGTH,
  )
  if (!catalogSignature.ok) return catalogSignature
  const rulesVersion = validateProvenanceString(raw.rulesVersion, 'rulesVersion')
  if (!rulesVersion.ok) return rulesVersion
  return {
    ok: true,
    value: {
      verifiedAt: verifiedAt.value,
      graphContentId: graphContentId.value,
      catalogSignature: catalogSignature.value,
      rulesVersion: rulesVersion.value,
    },
  }
}

export function validateDesignTextField(
  value: unknown,
  fieldLabel: string,
  maxLength: number,
  options: { required?: boolean; allowEmpty?: boolean } = {},
): { ok: true; value: string } | { ok: false; code: string; message: string } {
  if (typeof value !== 'string') {
    return { ok: false, code: 'DESIGN_INVALID_TEXT', message: `${fieldLabel}必须是文本。` }
  }
  const trimmed = value.trim()
  if ((options.required && !trimmed) || (!options.allowEmpty && !trimmed)) {
    return { ok: false, code: 'DESIGN_REQUIRED_TEXT', message: `${fieldLabel}不能为空。` }
  }
  if (trimmed.length > maxLength) {
    return { ok: false, code: 'DESIGN_TEXT_TOO_LONG', message: `${fieldLabel}长度不能超过 ${maxLength} 个字符。` }
  }
  if (hasControlChar(trimmed) || MULTILINE_OR_TAB_RE.test(trimmed)) {
    return { ok: false, code: 'DESIGN_CONTROL_CHAR', message: `${fieldLabel}不能包含控制字符、换行或制表符。` }
  }
  if (trimmed.includes(DESIGN_SCOPE_PREFIX)) {
    return { ok: false, code: 'DESIGN_SENSITIVE_TEXT', message: `${fieldLabel}不能包含内部作用域标识。` }
  }
  for (const pat of DESIGN_SENSITIVE_PATTERNS) {
    if (pat.test(trimmed)) {
      return { ok: false, code: 'DESIGN_SENSITIVE_TEXT', message: `${fieldLabel}疑似包含敏感信息或路径，已禁止保存。` }
    }
  }
  return { ok: true, value: trimmed }
}

/**
 * Stricter Phase 14.7 per-parameter constant whitelist for formal persistence.
 * Reuses isSafeHandoffConstValue and additionally blocks binary/special objects,
 * free-text/non-empty containers, out-of-range numbers, invalid enums, and PII/secrets.
 */
export function validateDesignConstValue(
  value: unknown,
  schema: CapabilityParameterSchema | undefined,
): { ok: true } | { ok: false; code: string; message: string; remedy?: string } {
  const safety = inspectRawSafety(value)
  if (!safety.ok) {
    return {
      ok: false,
      code: safety.code,
      message: safety.message,
      remedy: '请改用已声明输入符号，勿将文件或运行实值写入设计。',
    }
  }

  const baseCheck = isSafeHandoffConstValue(value, { depth: 0, schema })
  if (!baseCheck.ok) {
    return {
      ok: false,
      code: 'DESIGN_UNSAFE_CONST',
      message: baseCheck.reason,
      remedy: '请改为已声明输入符号，避免将业务实例值保存为常量。',
    }
  }

  if (typeof value === 'string') {
    if (value.length > DESIGN_LIMITS.maxConstStringLength) {
      return {
        ok: false,
        code: 'DESIGN_CONST_TOO_LONG',
        message: `常量文本长度超过正式设计上限（${DESIGN_LIMITS.maxConstStringLength} 字符）。`,
        remedy: '请改为已声明输入符号。',
      }
    }
    if (hasControlChar(value) || MULTILINE_OR_TAB_RE.test(value)) {
      return {
        ok: false,
        code: 'DESIGN_CONTROL_CHAR',
        message: '常量文本不能包含控制字符、换行或制表符。',
        remedy: '请改为已声明输入符号。',
      }
    }
    if (value.includes(DESIGN_SCOPE_PREFIX)) {
      return {
        ok: false,
        code: 'DESIGN_SENSITIVE_CONST',
        message: '常量文本不能包含内部作用域标识。',
      }
    }
    for (const pat of DESIGN_SENSITIVE_PATTERNS) {
      if (pat.test(value)) {
        return {
          ok: false,
          code: 'DESIGN_SENSITIVE_CONST',
          message: '常量文本疑似包含敏感信息、手机号、案号或本地路径，已禁止保存。',
          remedy: '请改为已声明输入符号。',
        }
      }
    }
  }

  if (schema) {
    if (schema.type === 'enum') {
      const allowed = new Set((schema.options ?? []).map(o => o.value))
      if (allowed.size > 0 && (typeof value !== 'string' || !allowed.has(value))) {
        return {
          ok: false,
          code: 'DESIGN_INVALID_ENUM_CONST',
          message: `参数「${schema.label}」的常量值不在允许的枚举范围内。`,
          remedy: '请从下拉选项中选择合法值或改用输入符号。',
        }
      }
    } else if (schema.type === 'boolean' && typeof value !== 'boolean') {
      return { ok: false, code: 'DESIGN_TYPE_MISMATCH', message: `参数「${schema.label}」要求布尔常量。` }
    } else if (schema.type === 'integer' || schema.type === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        return { ok: false, code: 'DESIGN_TYPE_MISMATCH', message: `参数「${schema.label}」要求有效数字常量。` }
      }
      if (schema.type === 'integer' && !Number.isInteger(value)) {
        return { ok: false, code: 'DESIGN_TYPE_MISMATCH', message: `参数「${schema.label}」要求整数常量。` }
      }
      if (schema.constraints?.min !== undefined && value < schema.constraints.min) {
        return { ok: false, code: 'DESIGN_RANGE_VIOLATION', message: `参数「${schema.label}」不能小于 ${schema.constraints.min}。` }
      }
      if (schema.constraints?.max !== undefined && value > schema.constraints.max) {
        return { ok: false, code: 'DESIGN_RANGE_VIOLATION', message: `参数「${schema.label}」不能大于 ${schema.constraints.max}。` }
      }
    } else if (schema.type === 'array') {
      if (!Array.isArray(value) || value.length > 0) {
        return {
          ok: false,
          code: 'DESIGN_DATA_CONST_FORBIDDEN',
          message: `参数「${schema.label}」不允许保存非空数组实例值。`,
          remedy: '请改为已声明输入符号，运行数据不会写入设计库。',
        }
      }
    } else if (schema.type === 'object') {
      if (!isPlainObject(value) || Object.keys(value).length > 0) {
        return {
          ok: false,
          code: 'DESIGN_DATA_CONST_FORBIDDEN',
          message: `参数「${schema.label}」不允许保存非空对象实例值。`,
          remedy: '请改为已声明输入符号。',
        }
      }
    }
  }

  return { ok: true }
}

export function getAuthoritativeDesignCatalog(override?: CapabilityCatalogIndex): CapabilityCatalogIndex {
  return override ?? buildCapabilityCatalog({ capabilities: CAPABILITY_DEFINITIONS })
}

export interface ValidateDesignContentOptions {
  catalogIndex?: CapabilityCatalogIndex
  expectedCatalogSignature?: string
  expectedRulesVersion?: string
  requireZeroReview?: boolean
  brokenBindingCount?: number
  brokenBindingMessages?: readonly string[]
}

export function validateDesignContent(
  rawCandidate: unknown,
  options: ValidateDesignContentOptions = {},
): DesignValidationResult {
  const blocking: DesignValidationIssue[] = []
  const review: DesignValidationIssue[] = []

  const failSingle = (
    code: string,
    message: string,
    extra: Partial<DesignValidationIssue> = {},
    byteLength = 0,
  ): DesignValidationResult => ({
    ok: false,
    canSave: false,
    canExecute: false,
    contentDigest: null,
    byteLength,
    blockingItems: [{ id: `${code}:global`, code, severity: 'blocking', message, ...extra }],
    reviewItems: [],
    normalizedContent: null,
  })

  if (!isPlainObject(rawCandidate)) {
    return failSingle('DESIGN_INVALID_CONTENT', '设计内容不是有效的对象。')
  }

  // Raw safety check BEFORE any stripping or cloning
  const rawSafety = inspectRawSafety(rawCandidate)
  if (!rawSafety.ok) {
    return failSingle(rawSafety.code, rawSafety.message)
  }

  for (const key of Object.getOwnPropertyNames(rawCandidate)) {
    if (DESIGN_FORBIDDEN_ENVELOPE_FIELDS.has(key)) {
      return failSingle('DESIGN_FORBIDDEN_FIELD', `设计内容包含禁止字段：${key}`)
    }
  }

  // Exact UTF-8 byte budget check BEFORE normalization/truncation
  const sizeCheck = measureSerializedJsonUtf8Bytes(rawCandidate)
  if (!sizeCheck.ok) {
    return failSingle('DESIGN_UNSERIALIZABLE', sizeCheck.reason)
  }
  if (sizeCheck.bytes > DESIGN_LIMITS.maxContentBytes) {
    return failSingle(
      'DESIGN_SIZE_LIMIT_EXCEEDED',
      `设计正文体积（${sizeCheck.bytes} bytes）超过上限（${DESIGN_LIMITS.maxContentBytes} bytes）。`,
      { remedy: '请精简步骤、字段声明或说明文字后重试（不会自动截断）。' },
      sizeCheck.bytes,
    )
  }

  const catalogIndex = getAuthoritativeDesignCatalog(options.catalogIndex)
  if (options.expectedCatalogSignature && options.expectedCatalogSignature !== catalogIndex.registrySignature) {
    return failSingle('DESIGN_CATALOG_MISMATCH', '能力目录版本已变更，请重新检查后再保存。', {}, sizeCheck.bytes)
  }
  if (options.expectedRulesVersion && options.expectedRulesVersion !== catalogIndex.rulesVersion) {
    return failSingle('DESIGN_RULES_VERSION_MISMATCH', '校验规则版本已变更，请重新检查后再保存。', {}, sizeCheck.bytes)
  }

  // External broken binding signal from active editor session (covers optional params too)
  if (options.brokenBindingCount && options.brokenBindingCount > 0) {
    const msgs = options.brokenBindingMessages ?? []
    if (msgs.length > 0) {
      msgs.forEach((m, idx) => {
        blocking.push({
          id: `BROKEN_BINDING:${idx}`,
          code: 'BROKEN_BINDING',
          severity: 'blocking',
          message: m,
          remedy: '请显式重新绑定上游来源或改为已声明输入后再保存。',
        })
      })
    } else {
      blocking.push({
        id: 'BROKEN_BINDING:global',
        code: 'BROKEN_BINDING',
        severity: 'blocking',
        message: `仍有 ${options.brokenBindingCount} 处已断开的参数绑定尚未处理（含可选参数）。`,
        remedy: '请定位并重新绑定或清除断链参数。',
      })
    }
  }

  // Title & description checks
  const titleCheck = validateDesignTextField(rawCandidate.title, '设计名称', DESIGN_LIMITS.maxTitleLength, {
    required: true,
  })
  if (!titleCheck.ok) {
    blocking.push({
      id: `${titleCheck.code}:title`,
      code: titleCheck.code,
      severity: 'blocking',
      field: 'title',
      message: titleCheck.message,
    })
  }
  let cleanDesc: string | undefined
  if (rawCandidate.description !== undefined && rawCandidate.description !== '') {
    const descCheck = validateDesignTextField(
      rawCandidate.description,
      '设计说明',
      DESIGN_LIMITS.maxDescriptionLength,
      { allowEmpty: true },
    )
    if (!descCheck.ok) {
      blocking.push({
        id: `${descCheck.code}:description`,
        code: descCheck.code,
        severity: 'blocking',
        field: 'description',
        message: descCheck.message,
      })
    } else if (descCheck.value) {
      cleanDesc = descCheck.value
    }
  }

  if (!Array.isArray(rawCandidate.inputs) || !Array.isArray(rawCandidate.steps)) {
    return failSingle('DESIGN_INVALID_CONTENT', '设计缺少 inputs 或 steps 数组。', {}, sizeCheck.bytes)
  }
  if (rawCandidate.steps.length === 0) {
    blocking.push({
      id: 'DESIGN_EMPTY_STEPS',
      code: 'DESIGN_EMPTY_STEPS',
      severity: 'blocking',
      message: '设计至少需要包含 1 个步骤。',
    })
  }
  if (rawCandidate.steps.length > DESIGN_LIMITS.maxSteps) {
    blocking.push({
      id: 'DESIGN_STEP_LIMIT_EXCEEDED',
      code: 'DESIGN_STEP_LIMIT_EXCEEDED',
      severity: 'blocking',
      message: `步骤数量（${rawCandidate.steps.length}）超过上限（${DESIGN_LIMITS.maxSteps}）。`,
    })
  }
  if (rawCandidate.inputs.length > DESIGN_LIMITS.maxInputs) {
    blocking.push({
      id: 'DESIGN_INPUT_LIMIT_EXCEEDED',
      code: 'DESIGN_INPUT_LIMIT_EXCEEDED',
      severity: 'blocking',
      message: `输入数量（${rawCandidate.inputs.length}）超过上限（${DESIGN_LIMITS.maxInputs}）。`,
    })
  }

  // Validate inputs
  const cleanInputs: DesignInputV1[] = []
  const inputById = new Map<string, DesignInputV1>()
  const inputByName = new Map<string, DesignInputV1>()
  rawCandidate.inputs.forEach((rawInp, idx) => {
    if (!isPlainObject(rawInp)) {
      blocking.push({
        id: `INVALID_INPUT:${idx}`,
        code: 'DESIGN_INVALID_INPUT',
        severity: 'blocking',
        message: `第 ${idx + 1} 个输入声明无效。`,
      })
      return
    }
    const inputId = typeof rawInp.inputId === 'string' ? rawInp.inputId.trim() : ''
    const name = typeof rawInp.name === 'string' ? rawInp.name.trim() : ''
    if (!inputId || inputId.startsWith('ko-temp-')) {
      blocking.push({
        id: `INVALID_INPUT_ID:${idx}`,
        code: 'DESIGN_INVALID_INPUT_ID',
        severity: 'blocking',
        message: `第 ${idx + 1} 个输入缺少稳定 inputId。`,
      })
      return
    }
    if (inputById.has(inputId)) {
      blocking.push({
        id: `DUP_INPUT_ID:${inputId}`,
        code: 'DESIGN_DUPLICATE_INPUT_ID',
        severity: 'blocking',
        inputId,
        message: `存在重复的输入标识：${inputId}`,
      })
      return
    }
    if (!INPUT_NAME_PATTERN.test(name) || DESIGN_FORBIDDEN_KEYS.has(name)) {
      blocking.push({
        id: `INVALID_INPUT_NAME:${idx}`,
        code: 'DESIGN_INVALID_INPUT_NAME',
        severity: 'blocking',
        inputId,
        message: `输入符号名格式不合法：第 ${idx + 1} 项。`,
      })
      return
    }
    if (inputByName.has(name)) {
      blocking.push({
        id: `DUP_INPUT_NAME:${name}`,
        code: 'DESIGN_DUPLICATE_INPUT_NAME',
        severity: 'blocking',
        inputId,
        message: `存在重复的输入符号名「${name}」。`,
      })
      return
    }
    const labelCheck = validateDesignTextField(rawInp.label, `输入「${name}」名称`, 80, { required: true })
    if (!labelCheck.ok) {
      blocking.push({
        id: `${labelCheck.code}:input:${inputId}`,
        code: labelCheck.code,
        severity: 'blocking',
        inputId,
        message: labelCheck.message,
      })
    }
    if (typeof rawInp.type !== 'string' || !VALID_PARAMETER_TYPES.has(rawInp.type)) {
      blocking.push({
        id: `INVALID_INPUT_TYPE:${inputId}`,
        code: 'DESIGN_INVALID_INPUT_TYPE',
        severity: 'blocking',
        inputId,
        message: `输入「${name}」类型不支持。`,
      })
      return
    }
    if (typeof rawInp.required !== 'boolean') {
      blocking.push({
        id: `INVALID_INPUT_REQ:${inputId}`,
        code: 'DESIGN_INVALID_INPUT',
        severity: 'blocking',
        inputId,
        message: `输入「${name}」的 required 字段必须是布尔值。`,
      })
      return
    }

    let itemFields: string[] | undefined
    if (rawInp.itemFields !== undefined) {
      if (!Array.isArray(rawInp.itemFields)) {
        blocking.push({
          id: `INVALID_ITEM_FIELDS:${inputId}`,
          code: 'DESIGN_INVALID_ITEM_FIELDS',
          severity: 'blocking',
          inputId,
          message: `输入「${name}」的字段声明必须是数组。`,
        })
      } else if (rawInp.itemFields.length > DESIGN_LIMITS.maxItemFields) {
        blocking.push({
          id: `ITEM_FIELDS_LIMIT:${inputId}`,
          code: 'DESIGN_ITEM_FIELDS_LIMIT_EXCEEDED',
          severity: 'blocking',
          inputId,
          message: `输入「${name}」的字段声明数量超过上限（${DESIGN_LIMITS.maxItemFields}）。`,
        })
      } else {
        const cleanFields: string[] = []
        for (const f of rawInp.itemFields) {
          if (typeof f !== 'string' || !FIELD_NAME_PATTERN.test(f) || DESIGN_FORBIDDEN_KEYS.has(f)) {
            blocking.push({
              id: `INVALID_FIELD_NAME:${inputId}:${String(f).slice(0, 24)}`,
              code: 'DESIGN_INVALID_FIELD_NAME',
              severity: 'blocking',
              inputId,
              message: `输入「${name}」包含非法字段名。`,
            })
            break
          }
          cleanFields.push(f)
        }
        itemFields = cleanFields
      }
    }
    if (rawInp.itemFieldsComplete !== undefined && typeof rawInp.itemFieldsComplete !== 'boolean') {
      blocking.push({
        id: `INVALID_COMPLETENESS:${inputId}`,
        code: 'DESIGN_INVALID_INPUT',
        severity: 'blocking',
        inputId,
        message: `输入「${name}」的 itemFieldsComplete 必须是布尔值。`,
      })
    }

    const inp: DesignInputV1 = {
      inputId,
      name,
      label: labelCheck.ok ? labelCheck.value : name,
      type: rawInp.type as ParameterType,
      required: rawInp.required,
      ...(itemFields && itemFields.length > 0 ? { itemFields } : {}),
      ...(typeof rawInp.itemFieldsComplete === 'boolean' ? { itemFieldsComplete: rawInp.itemFieldsComplete } : {}),
    }
    cleanInputs.push(inp)
    inputById.set(inp.inputId, inp)
    inputByName.set(inp.name, inp)
  })

  // Validate steps & bindings
  const cleanSteps: DesignStepV1[] = []
  const seenStepIds = new Set<string>()
  let totalBindings = 0
  rawCandidate.steps.forEach((rawStep, idx) => {
    if (!isPlainObject(rawStep)) {
      blocking.push({
        id: `INVALID_STEP:${idx}`,
        code: 'DESIGN_INVALID_STEP',
        severity: 'blocking',
        message: `第 ${idx + 1} 个步骤无效。`,
      })
      return
    }
    for (const key of Object.getOwnPropertyNames(rawStep)) {
      if (DESIGN_FORBIDDEN_ENVELOPE_FIELDS.has(key)) {
        blocking.push({
          id: `FORBIDDEN_STEP_FIELD:${idx}:${key}`,
          code: 'DESIGN_FORBIDDEN_FIELD',
          severity: 'blocking',
          message: `第 ${idx + 1} 个步骤包含禁止字段：${key}`,
        })
        return
      }
    }
    const stepId = typeof rawStep.stepId === 'string' ? rawStep.stepId.trim() : ''
    if (!stepId || stepId.startsWith('ko-temp-')) {
      blocking.push({
        id: `INVALID_STEP_ID:${idx}`,
        code: 'DESIGN_INVALID_STEP_ID',
        severity: 'blocking',
        message: `第 ${idx + 1} 个步骤缺少稳定 stepId。`,
      })
      return
    }
    if (seenStepIds.has(stepId)) {
      blocking.push({
        id: `DUP_STEP_ID:${stepId}`,
        code: 'DESIGN_DUPLICATE_STEP_ID',
        severity: 'blocking',
        stepId,
        message: `存在重复的步骤标识：${stepId}`,
      })
      return
    }
    const capId = typeof rawStep.capabilityId === 'string' ? bareCapabilityId(rawStep.capabilityId.trim()) : ''
    const capEntry = capId ? catalogIndex.byCapabilityId.get(capId) : undefined
    if (!capEntry || !capEntry.definition) {
      blocking.push({
        id: `UNKNOWN_CAP:${stepId}`,
        code: 'DESIGN_UNKNOWN_CAPABILITY',
        severity: 'blocking',
        stepId,
        message: `第 ${idx + 1} 步引用的能力「${capId || '未知'}」不在当前目录中。`,
        remedy: '请移除或替换为当前目录可用能力。',
      })
      return
    }
    const stepCapVersion = capEntry.version ?? 1
    if (rawStep.capabilityVersion !== stepCapVersion) {
      blocking.push({
        id: `CAP_VER_MISMATCH:${stepId}`,
        code: 'DESIGN_CAPABILITY_VERSION_MISMATCH',
        severity: 'blocking',
        stepId,
        message: `步骤引用能力「${capEntry.title}」版本 v${String(rawStep.capabilityVersion)} 与当前目录版本 v${stepCapVersion} 不一致。`,
      })
    }
    const elig = checkV1HandoffEligibility(capEntry)
    if (!elig.ok) {
      blocking.push({
        id: `${elig.code}:${stepId}`,
        code: elig.code,
        severity: 'blocking',
        stepId,
        message: elig.message,
        remedy: elig.remedy,
      })
    }

    const stepTitleCheck = validateDesignTextField(rawStep.title, `第 ${idx + 1} 步标题`, 60, { required: true })
    if (!stepTitleCheck.ok) {
      blocking.push({
        id: `${stepTitleCheck.code}:step:${stepId}`,
        code: stepTitleCheck.code,
        severity: 'blocking',
        stepId,
        message: stepTitleCheck.message,
      })
    }

    const stepTitle = stepTitleCheck.ok ? stepTitleCheck.value : capEntry.title
    const cleanBindings: Record<string, DesignStepV1['bindings'][string]> = {}
    if (!isPlainObject(rawStep.bindings)) {
      blocking.push({
        id: `INVALID_BINDINGS:${stepId}`,
        code: 'DESIGN_INVALID_BINDINGS',
        severity: 'blocking',
        stepId,
        stepTitle,
        message: `步骤「${stepTitle}」的 bindings 必须是对象。`,
      })
    } else {
      for (const [paramKey, rawB] of Object.entries(rawStep.bindings)) {
        totalBindings += 1
        if (totalBindings > DESIGN_LIMITS.maxBindings) {
          blocking.push({
            id: `BINDING_LIMIT:${stepId}:${paramKey}`,
            code: 'DESIGN_BINDING_LIMIT_EXCEEDED',
            severity: 'blocking',
            stepId,
            stepTitle,
            parameterKey: paramKey,
            message: `参数绑定总数超过上限（${DESIGN_LIMITS.maxBindings}）。`,
          })
          break
        }
        const schema = capEntry.parameterByKey.get(paramKey)
        if (!schema) {
          blocking.push({
            id: `UNKNOWN_PARAM:${stepId}:${paramKey}`,
            code: 'DESIGN_UNKNOWN_PARAMETER',
            severity: 'blocking',
            stepId,
            stepTitle,
            parameterKey: paramKey,
            message: `步骤「${stepTitle}」包含能力未声明的参数「${paramKey}」。`,
          })
          continue
        }
        if (!isPlainObject(rawB)) {
          blocking.push({
            id: `INVALID_BINDING:${stepId}:${paramKey}`,
            code: 'DESIGN_INVALID_BINDING',
            severity: 'blocking',
            stepId,
            stepTitle,
            parameterKey: paramKey,
            message: `步骤「${stepTitle}」参数「${schema.label}」的绑定无效。`,
          })
          continue
        }
        if (rawB.source === 'const') {
          const cCheck = validateDesignConstValue(rawB.value, schema)
          if (!cCheck.ok) {
            blocking.push({
              id: `${cCheck.code}:${stepId}:${paramKey}`,
              code: cCheck.code,
              severity: 'blocking',
              stepId,
              stepTitle,
              parameterKey: paramKey,
              message: `步骤「${stepTitle} · ${schema.label}」：${cCheck.message}`,
              remedy: cCheck.remedy,
            })
            continue
          }
          cleanBindings[paramKey] = { source: 'const', value: rawB.value as DesignConstValue }
        } else if (rawB.source === 'input') {
          const refId = typeof rawB.inputId === 'string' ? rawB.inputId.trim() : ''
          const refName = typeof rawB.name === 'string' ? rawB.name.trim() : ''
          const inp = refId ? inputById.get(refId) : undefined
          if (!inp || inp.name !== refName) {
            blocking.push({
              id: `DANGLING_INPUT:${stepId}:${paramKey}`,
              code: 'DESIGN_DANGLING_INPUT_REF',
              severity: 'blocking',
              stepId,
              stepTitle,
              parameterKey: paramKey,
              message: `步骤「${stepTitle} · ${schema.label}」引用的输入不存在或身份不匹配。`,
              remedy: '请重新选择已声明的输入符号。',
            })
            continue
          }
          cleanBindings[paramKey] = { source: 'input', inputId: inp.inputId, name: inp.name }
        } else if (rawB.source === 'step') {
          const upId = typeof rawB.stepId === 'string' ? rawB.stepId.trim() : ''
          const path = typeof rawB.path === 'string' ? rawB.path.trim() : ''
          if (!upId || !seenStepIds.has(upId)) {
            blocking.push({
              id: `DANGLING_STEP:${stepId}:${paramKey}`,
              code: 'DESIGN_DANGLING_STEP_REF',
              severity: 'blocking',
              stepId,
              stepTitle,
              parameterKey: paramKey,
              message: `步骤「${stepTitle} · ${schema.label}」引用了不存在或位于其后的上游步骤。`,
              remedy: '请重新选择排在当前步骤之前的有效上游输出。',
            })
            continue
          }
          if (!path || !FIELD_NAME_PATTERN.test(path)) {
            blocking.push({
              id: `INVALID_PATH:${stepId}:${paramKey}`,
              code: 'DESIGN_INVALID_OUTPUT_PATH',
              severity: 'blocking',
              stepId,
              stepTitle,
              parameterKey: paramKey,
              message: `步骤「${stepTitle} · ${schema.label}」的输出路径无效。`,
            })
            continue
          }
          cleanBindings[paramKey] = { source: 'step', stepId: upId, path }
        } else {
          blocking.push({
            id: `UNSUPPORTED_SOURCE:${stepId}:${paramKey}`,
            code: 'DESIGN_UNSUPPORTED_BINDING_SOURCE',
            severity: 'blocking',
            stepId,
            stepTitle,
            parameterKey: paramKey,
            message: `步骤「${stepTitle} · ${schema.label}」绑定来源不受支持（仅允许 const/input/step）。`,
          })
        }
      }
    }

    // Output item field declarations
    let declaredOutputItemFields: Record<string, readonly string[]> | undefined
    if (rawStep.declaredOutputItemFields !== undefined) {
      if (!isPlainObject(rawStep.declaredOutputItemFields)) {
        blocking.push({
          id: `INVALID_DECL_OUT:${stepId}`,
          code: 'DESIGN_INVALID_OUTPUT_FIELDS',
          severity: 'blocking',
          stepId,
          stepTitle,
          message: `步骤「${stepTitle}」的输出字段声明必须是对象。`,
        })
      } else {
        const outMap: Record<string, readonly string[]> = {}
        for (const [outKey, rawArr] of Object.entries(rawStep.declaredOutputItemFields)) {
          if (!Array.isArray(rawArr) || rawArr.length > DESIGN_LIMITS.maxItemFields) {
            blocking.push({
              id: `INVALID_DECL_OUT_ARR:${stepId}:${outKey}`,
              code: 'DESIGN_INVALID_OUTPUT_FIELDS',
              severity: 'blocking',
              stepId,
              stepTitle,
              message: `步骤「${stepTitle}」输出「${outKey}」的字段声明无效或超限。`,
            })
            break
          }
          if (!rawArr.every(f => typeof f === 'string' && FIELD_NAME_PATTERN.test(f) && !DESIGN_FORBIDDEN_KEYS.has(f))) {
            blocking.push({
              id: `INVALID_DECL_OUT_NAME:${stepId}:${outKey}`,
              code: 'DESIGN_INVALID_FIELD_NAME',
              severity: 'blocking',
              stepId,
              stepTitle,
              message: `步骤「${stepTitle}」输出「${outKey}」包含非法字段名。`,
            })
            break
          }
          outMap[outKey] = rawArr.filter((f): f is string => typeof f === 'string')
        }
        declaredOutputItemFields = outMap
      }
    }

    let provenance: DesignStepV1['provenance']
    if (rawStep.provenance !== undefined && isPlainObject(rawStep.provenance)) {
      if (rawStep.provenance.origin === 'graph' || rawStep.provenance.origin === 'local') {
        provenance = {
          origin: rawStep.provenance.origin,
          ...(typeof rawStep.provenance.sourceNodeId === 'string' && rawStep.provenance.sourceNodeId
            ? { sourceNodeId: rawStep.provenance.sourceNodeId }
            : {}),
          ...(typeof rawStep.provenance.sourceStepId === 'string' && rawStep.provenance.sourceStepId
            ? { sourceStepId: rawStep.provenance.sourceStepId }
            : {}),
        }
      }
    }

    seenStepIds.add(stepId)
    cleanSteps.push({
      stepId,
      capabilityId: capId,
      capabilityVersion: stepCapVersion,
      title: stepTitle,
      bindings: cleanBindings,
      ...(declaredOutputItemFields ? { declaredOutputItemFields } : {}),
      ...(provenance ? { provenance } : {}),
    })
  })

  // Reuse Phase 14.5/14.6 composition assessment + field evidence check
  if (cleanSteps.length > 0 && blocking.length === 0) {
    const draftSnapshot: DraftSnapshot = {
      inputs: cleanInputs.map((inp): DraftInputDeclaration => ({
        name: inp.name,
        label: inp.label,
        type: inp.type,
        required: inp.required,
        ...(inp.itemFields ? { itemFields: [...inp.itemFields] } : {}),
        ...(inp.itemFieldsComplete !== undefined ? { itemFieldsComplete: inp.itemFieldsComplete } : {}),
      })),
      variables: [],
      steps: cleanSteps.map((st): DraftStep => {
        const b: Record<string, ParameterBinding> = {}
        for (const [k, v] of Object.entries(st.bindings)) {
          if (v.source === 'const') b[k] = { source: 'const', value: v.value }
          else if (v.source === 'input') b[k] = { source: 'input', name: v.name }
          else b[k] = { source: 'step', stepId: v.stepId, path: v.path }
        }
        return {
          stepId: st.stepId,
          capabilityId: st.capabilityId,
          capabilityVersion: st.capabilityVersion,
          title: st.title,
          bindings: b,
          ...(st.declaredOutputItemFields ? { declaredOutputItemFields: st.declaredOutputItemFields } : {}),
        }
      }),
    }

    const assessment = assessCompositionDraft(draftSnapshot, catalogIndex)
    for (const d of assessment.diagnostics) {
      if (d.level === 'error') {
        blocking.push({
          id: `${d.code}:${d.stepId ?? 'g'}:${d.parameterKey ?? 'none'}`,
          code: d.code,
          severity: 'blocking',
          stepId: d.stepId,
          parameterKey: d.parameterKey,
          message: d.message,
          remedy: d.remedy,
        })
      } else if (d.level === 'warning') {
        review.push({
          id: `${d.code}:${d.stepId ?? 'g'}:${d.parameterKey ?? 'none'}`,
          code: d.code,
          severity: 'review',
          stepId: d.stepId,
          parameterKey: d.parameterKey,
          message: d.message,
          remedy: d.remedy,
        })
      }
    }

    // Per-binding field-evidence check
    for (const step of draftSnapshot.steps) {
      const capEntry = catalogIndex.byCapabilityId.get(step.capabilityId)
      if (!capEntry) continue
      for (const [paramKey, binding] of Object.entries(step.bindings)) {
        const decision = evaluateTargetBinding({
          draft: draftSnapshot,
          targetEntry: capEntry,
          targetStepId: step.stepId,
          parameterKey: paramKey,
          binding,
          catalogIndex,
        })
        if (decision.compatibility === 'mismatch' || decision.review === 'blocked') {
          blocking.push({
            id: `FIELD_BLOCKED:${step.stepId}:${paramKey}`,
            code: 'FIELD_EVIDENCE_BLOCKED',
            severity: 'blocking',
            stepId: step.stepId,
            stepTitle: step.title,
            parameterKey: paramKey,
            message:
              decision.reason ||
              `步骤「${step.title} · ${paramKey}」字段或类型不兼容（要求 ${typeLabelZh(capEntry.parameterByKey.get(paramKey)?.type ?? 'string')}）。`,
          })
        } else if (decision.review === 'needs_review') {
          review.push({
            id: `FIELD_REVIEW:${step.stepId}:${paramKey}`,
            code: 'FIELD_EVIDENCE_REVIEW',
            severity: 'review',
            stepId: step.stepId,
            stepTitle: step.title,
            parameterKey: paramKey,
            message: decision.reason || `步骤「${step.title} · ${paramKey}」待人工核对字段证据。`,
          })
        }
      }
    }
  }

  // Deduplicate diagnostics by id
  const dedupIssues = (list: DesignValidationIssue[]): DesignValidationIssue[] => {
    const seen = new Set<string>()
    return list.filter(item => {
      if (seen.has(item.id)) return false
      seen.add(item.id)
      return true
    })
  }
  const uniqueBlocking = dedupIssues(blocking)
  const uniqueReview = dedupIssues(review)

  const requireZeroReview = options.requireZeroReview !== false
  const normalizedContent =
    titleCheck.ok && cleanSteps.length > 0 && uniqueBlocking.length === 0
      ? canonicalizeDesignContent({
          title: titleCheck.value,
          ...(cleanDesc ? { description: cleanDesc } : {}),
          inputs: cleanInputs,
          steps: cleanSteps,
        })
      : null

  let finalBytes = sizeCheck.bytes
  if (normalizedContent) {
    const normSize = measureSerializedJsonUtf8Bytes(normalizedContent)
    if (!normSize.ok || normSize.bytes > DESIGN_LIMITS.maxContentBytes) {
      return failSingle(
        'DESIGN_SIZE_LIMIT_EXCEEDED',
        `规范化后设计正文超出上限（${DESIGN_LIMITS.maxContentBytes} bytes）。`,
        {},
        normSize.ok ? normSize.bytes : sizeCheck.bytes,
      )
    }
    finalBytes = normSize.bytes
  }

  const canSave = Boolean(normalizedContent) && uniqueBlocking.length === 0 && (!requireZeroReview || uniqueReview.length === 0)
  return {
    ok: canSave,
    canSave,
    canExecute: false,
    contentDigest: normalizedContent ? computeDesignContentDigest(normalizedContent) : null,
    byteLength: finalBytes,
    blockingItems: uniqueBlocking,
    reviewItems: uniqueReview,
    normalizedContent,
  }
}

/**
 * Evaluate compatibility of a stored design version against current authoritative capabilities.
 * Unrelated graphContentId updates do NOT permanently lock valid versions.
 */
export function evaluateStoredVersionCompatibility(
  version: DesignVersion,
  options: { catalogIndex?: CapabilityCatalogIndex } = {},
): DesignCompatibilityReport {
  const catalogIndex = getAuthoritativeDesignCatalog(options.catalogIndex)
  const missingCapabilities: string[] = []
  const versionMismatches: string[] = []
  const reasons: string[] = []

  for (const step of version.content.steps) {
    const capId = bareCapabilityId(step.capabilityId)
    const entry = catalogIndex.byCapabilityId.get(capId)
    if (!entry || !entry.definition) {
      missingCapabilities.push(capId)
      reasons.push(`能力「${step.title}」（${capId}）已不在当前目录中。`)
      continue
    }
    if (entry.version !== step.capabilityVersion) {
      versionMismatches.push(`${capId}@v${step.capabilityVersion}->v${entry.version}`)
      reasons.push(`能力「${entry.title}」版本已从 v${step.capabilityVersion} 变更为 v${entry.version}，需要重新审阅。`)
    }
    const elig = checkV1HandoffEligibility(entry)
    if (!elig.ok) {
      reasons.push(elig.message)
    }
  }

  if (missingCapabilities.length > 0) {
    return {
      status: 'view_only',
      canEdit: false,
      canContinueCreateVersion: false,
      missingCapabilities: [...new Set(missingCapabilities)],
      versionMismatches: [...new Set(versionMismatches)],
      reasons: [...new Set(reasons)],
    }
  }

  if (
    versionMismatches.length > 0 ||
    version.source.catalogSignature !== catalogIndex.registrySignature ||
    version.source.rulesVersion !== catalogIndex.rulesVersion
  ) {
    if (version.source.catalogSignature !== catalogIndex.registrySignature && versionMismatches.length === 0) {
      reasons.push('能力目录签名已更新，编辑或恢复保存前将使用当前目录重新审阅。')
    }
    if (version.source.rulesVersion !== catalogIndex.rulesVersion) {
      reasons.push('校验规则版本已更新，编辑或恢复保存前将使用当前规则重新审阅。')
    }
    return {
      status: 'needs_review',
      canEdit: true,
      canContinueCreateVersion: true,
      missingCapabilities: [],
      versionMismatches: [...new Set(versionMismatches)],
      reasons: [...new Set(reasons)],
    }
  }

  return {
    status: 'compatible',
    canEdit: true,
    canContinueCreateVersion: true,
    missingCapabilities: [],
    versionMismatches: [],
    reasons: [],
  }
}

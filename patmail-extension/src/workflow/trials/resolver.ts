// Deterministic binding resolver & real output contract validator for Phase 14.8 trials.
// Never uses legacy resolver defaults (especially NEVER defaults manual.confirm confirmed=true).

import type { DesignBindingV1 } from '../designs/contracts'
import type { TrialCompiledStep, TrialDiagnostic } from './contracts'

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function readSafePath(
  root: unknown,
  path: string,
): { ok: true; value: unknown } | { ok: false; message: string } {
  const segments = path
    .split('.')
    .map(s => s.trim())
    .filter(Boolean)
  if (!segments.length) {
    return { ok: false, message: '字段引用路径不能为空。' }
  }
  let cursor: unknown = root
  for (const seg of segments) {
    if (DANGEROUS_KEYS.has(seg)) {
      return { ok: false, message: `禁止访问危险属性路径「${seg}」。` }
    }
    if (!isPlainObject(cursor) && !Array.isArray(cursor)) {
      return { ok: false, message: `引用路径「${path}」无法在非对象值上读取字段「${seg}」。` }
    }
    if (!hasOwn(cursor, seg)) {
      return { ok: false, message: `上游输出缺少字段「${seg}」（路径 ${path}）。` }
    }
    const desc = Object.getOwnPropertyDescriptor(cursor, seg)
    if (desc && (desc.get || desc.set)) {
      return { ok: false, message: `禁止读取含 getter/setter 的属性「${seg}」。` }
    }
    cursor = (cursor as Record<string, unknown>)[seg]
  }
  return { ok: true, value: cursor }
}

export interface ResolveTrialParamsResult {
  ok: true
  params: Record<string, unknown>
}

export interface ResolveTrialParamsError {
  ok: false
  code: string
  message: string
  field: string
}

const REQUIRED_PARAMS_BY_CAPABILITY: Readonly<Record<string, readonly string[]>> = {
  'file.parse-table': ['rawText'],
  'data.filter-records': ['records', 'field'],
  'data.deduplicate-records': ['records', 'keyField'],
  'easy.query-records': [],
  'excel.export-sheet': ['records'],
  'manual.confirm': [],
}

const ALLOWED_PARAMS_BY_CAPABILITY: Readonly<Record<string, ReadonlySet<string>>> = {
  'file.parse-table': new Set(['rawText']),
  'data.filter-records': new Set(['records', 'field', 'equals']),
  'data.deduplicate-records': new Set(['records', 'keyField']),
  'easy.query-records': new Set(['customer', 'keyword', 'limit', 'records']),
  'excel.export-sheet': new Set(['records', 'filename', 'sheetName']),
  'manual.confirm': new Set(['confirmed', 'note']),
}

/**
 * Resolves const/input/step bindings strictly without applying unsafe legacy defaults.
 * Preserves 0, false, and '' as explicitly present values.
 */
export function resolveTrialStepParams(
  step: TrialCompiledStep,
  runtimeInputs: Readonly<Record<string, unknown>>,
  stepOutputs: ReadonlyMap<string, unknown>,
  completedStepIds: ReadonlySet<string>,
  optionalInputNames?: ReadonlySet<string>,
): ResolveTrialParamsResult | ResolveTrialParamsError {
  const allowed = ALLOWED_PARAMS_BY_CAPABILITY[step.capabilityId]
  const params: Record<string, unknown> = {}

  for (const [paramKey, binding] of Object.entries(step.bindings)) {
    if (DANGEROUS_KEYS.has(paramKey)) {
      return {
        ok: false,
        code: 'TRIAL_DANGEROUS_KEY',
        message: `步骤 ${step.title} 参数包含禁止键「${paramKey}」。`,
        field: paramKey,
      }
    }
    if (allowed && !allowed.has(paramKey)) {
      return {
        ok: false,
        code: 'TRIAL_UNKNOWN_PARAM',
        message: `步骤 ${step.title} 包含未声明的参数「${paramKey}」。`,
        field: paramKey,
      }
    }
    if (
      binding.source === 'input' &&
      optionalInputNames?.has(binding.name) &&
      (!hasOwn(runtimeInputs, binding.name) || runtimeInputs[binding.name] === undefined)
    ) {
      const required = REQUIRED_PARAMS_BY_CAPABILITY[step.capabilityId] ?? []
      if (!required.includes(paramKey)) {
        continue
      }
    }
    const resolved = resolveOneBinding(step, paramKey, binding, runtimeInputs, stepOutputs, completedStepIds)
    if (!resolved.ok) return resolved
    params[paramKey] = resolved.value
  }

  // Strictly enforce required parameters; never silently backfill defaults.
  const required = REQUIRED_PARAMS_BY_CAPABILITY[step.capabilityId] ?? []
  for (const reqKey of required) {
    if (!hasOwn(params, reqKey) || params[reqKey] === undefined || params[reqKey] === null) {
      return {
        ok: false,
        code: 'TRIAL_MISSING_REQUIRED_PARAM',
        message: `步骤 ${step.title} 缺少必填参数「${reqKey}」。`,
        field: reqKey,
      }
    }
  }

  // HARD RULE: manual.confirm NEVER inherits default confirmed=true.
  if (step.capabilityId === 'manual.confirm') {
    params.confirmed = false
  }

  return { ok: true, params }
}

function resolveOneBinding(
  step: TrialCompiledStep,
  paramKey: string,
  binding: DesignBindingV1,
  runtimeInputs: Readonly<Record<string, unknown>>,
  stepOutputs: ReadonlyMap<string, unknown>,
  completedStepIds: ReadonlySet<string>,
): { ok: true; value: unknown } | ResolveTrialParamsError {
  if (binding.source === 'const') {
    if (typeof binding.value === 'object' && binding.value !== null && !Array.isArray(binding.value)) {
      if (!isPlainObject(binding.value)) {
        return {
          ok: false,
          code: 'TRIAL_UNSUPPORTED_VALUE',
          message: `步骤 ${step.title} 参数「${paramKey}」必须是普通对象。`,
          field: paramKey,
        }
      }
    }
    return { ok: true, value: binding.value }
  }
  if (binding.source === 'input') {
    if (DANGEROUS_KEYS.has(binding.name)) {
      return {
        ok: false,
        code: 'TRIAL_DANGEROUS_KEY',
        message: `步骤 ${step.title} 引用了禁止输入名「${binding.name}」。`,
        field: paramKey,
      }
    }
    if (!hasOwn(runtimeInputs, binding.name)) {
      return {
        ok: false,
        code: 'TRIAL_MISSING_INPUT',
        message: `步骤 ${step.title} 缺少运行输入「${binding.name}」。`,
        field: paramKey,
      }
    }
    const desc = Object.getOwnPropertyDescriptor(runtimeInputs, binding.name)
    if (desc && (desc.get || desc.set)) {
      return {
        ok: false,
        code: 'TRIAL_UNSUPPORTED_VALUE',
        message: `步骤 ${step.title} 的运行输入「${binding.name}」不能包含 getter/setter。`,
        field: paramKey,
      }
    }
    const val = runtimeInputs[binding.name]
    if (val === undefined || val === null) {
      return {
        ok: false,
        code: 'TRIAL_MISSING_INPUT',
        message: `步骤 ${step.title} 的运行输入「${binding.name}」为空值。`,
        field: paramKey,
      }
    }
    if (typeof val === 'object' && !Array.isArray(val) && !isPlainObject(val)) {
      return {
        ok: false,
        code: 'TRIAL_UNSUPPORTED_VALUE',
        message: `步骤 ${step.title} 的运行输入「${binding.name}」必须是普通对象。`,
        field: paramKey,
      }
    }
    return { ok: true, value: val }
  }
  if (binding.source === 'step') {
    if (binding.stepId === step.stepId) {
      return {
        ok: false,
        code: 'TRIAL_SELF_REFERENCE',
        message: `步骤 ${step.title} 不能引用自身输出。`,
        field: paramKey,
      }
    }
    if (!completedStepIds.has(binding.stepId) || !stepOutputs.has(binding.stepId)) {
      return {
        ok: false,
        code: 'TRIAL_UPSTREAM_UNAVAILABLE',
        message: `步骤 ${step.title} 依赖的上游步骤「${binding.stepId}」尚未产出有效结果。`,
        field: paramKey,
      }
    }
    const pathResult = readSafePath(stepOutputs.get(binding.stepId), binding.path)
    if (!pathResult.ok) {
      return {
        ok: false,
        code: 'TRIAL_OUTPUT_PATH_MISSING',
        message: `步骤 ${step.title} 参数「${paramKey}」：${pathResult.message}`,
        field: paramKey,
      }
    }
    return { ok: true, value: pathResult.value }
  }
  return {
    ok: false,
    code: 'TRIAL_INVALID_BINDING',
    message: `步骤 ${step.title} 参数「${paramKey}」包含不支持的绑定来源。`,
    field: paramKey,
  }
}

export interface OutputContractCheckResult {
  ok: boolean
  diagnostics: TrialDiagnostic[]
}

/**
 * Validates actual runtime output produced by the sandbox step against the capability's
 * real output contract and declared item fields.
 * Never fills in missing fields silently.
 */
export function validateTrialStepOutput(
  step: TrialCompiledStep,
  output: unknown,
  requiredRecordFields: readonly string[] = [],
): OutputContractCheckResult {
  const diagnostics: TrialDiagnostic[] = []
  if (!isPlainObject(output)) {
    diagnostics.push({
      code: 'TRIAL_OUTPUT_INVALID_TYPE',
      severity: 'error',
      stepId: step.stepId,
      capabilityId: step.capabilityId,
      message: `步骤「${step.title}」输出不是普通对象。`,
    })
    return { ok: false, diagnostics }
  }

  const checkInt = (field: string) => {
    const val = output[field]
    if (typeof val !== 'number' || !Number.isInteger(val) || val < 0) {
      diagnostics.push({
        code: 'TRIAL_OUTPUT_FIELD_TYPE',
        severity: 'error',
        stepId: step.stepId,
        capabilityId: step.capabilityId,
        field,
        message: `步骤「${step.title}」输出字段「${field}」必须是大于等于 0 的整数。`,
      })
    }
  }

  const checkRecordsArray = (field: string, itemFields: readonly string[]) => {
    const val = output[field]
    if (!Array.isArray(val)) {
      diagnostics.push({
        code: 'TRIAL_OUTPUT_FIELD_TYPE',
        severity: 'error',
        stepId: step.stepId,
        capabilityId: step.capabilityId,
        field,
        message: `步骤「${step.title}」输出字段「${field}」必须是数组。`,
      })
      return
    }
    if (itemFields.length > 0 && val.length > 0) {
      for (const reqField of itemFields) {
        if (DANGEROUS_KEYS.has(reqField)) continue
        const missingRowIdx = val.findIndex(item => !isPlainObject(item) || !hasOwn(item, reqField))
        if (missingRowIdx >= 0) {
          diagnostics.push({
            code: 'TRIAL_OUTPUT_ITEM_FIELD_MISSING',
            severity: 'error',
            stepId: step.stepId,
            capabilityId: step.capabilityId,
            field: `${field}.${reqField}`,
            message: `步骤「${step.title}」输出的 ${field} 缺少字段「${reqField}」（首条缺失行 #${missingRowIdx + 1}）。`,
          })
        }
      }
    }
  }

  if (step.capabilityId === 'file.parse-table') {
    checkRecordsArray('records', requiredRecordFields)
    checkInt('total')
  } else if (step.capabilityId === 'data.filter-records') {
    checkRecordsArray('records', requiredRecordFields)
    checkInt('matchedCount')
  } else if (step.capabilityId === 'data.deduplicate-records') {
    checkRecordsArray('records', requiredRecordFields)
    checkInt('removedCount')
  } else if (step.capabilityId === 'easy.query-records') {
    checkRecordsArray('records', requiredRecordFields)
    checkInt('total')
  } else if (step.capabilityId === 'excel.export-sheet') {
    if (output.kind !== 'xlsx-preview' || output.bytesGenerated !== 0 || output.downloaded !== false) {
      diagnostics.push({
        code: 'TRIAL_PREVIEW_CONTRACT_VIOLATION',
        severity: 'error',
        stepId: step.stepId,
        capabilityId: step.capabilityId,
        message: `步骤「${step.title}」违反预览契约：禁止生成真实字节或触发下载。`,
      })
    }
    checkInt('rowCount')
    checkInt('columnCount')
  } else if (step.capabilityId === 'manual.confirm') {
    if (typeof output.confirmed !== 'boolean') {
      diagnostics.push({
        code: 'TRIAL_OUTPUT_FIELD_TYPE',
        severity: 'error',
        stepId: step.stepId,
        capabilityId: step.capabilityId,
        field: 'confirmed',
        message: `步骤「${step.title}」输出字段「confirmed」必须是布尔值。`,
      })
    }
  }

  return { ok: diagnostics.length === 0, diagnostics }
}

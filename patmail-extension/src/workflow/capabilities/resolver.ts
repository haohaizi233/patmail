import { isRecord } from '../../shared/guards'
import type {
  CapabilityDefinition,
  CapabilityParameterSchema,
  ParameterBinding,
} from './types'

const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype'])

export function readOwnPath(root: unknown, path: string): unknown {
  if (!path) return root
  const segments = path.split('.').filter(Boolean)
  let cursor: unknown = root
  for (const seg of segments) {
    if (FORBIDDEN_PATH_SEGMENTS.has(seg)) return undefined
    if (Array.isArray(cursor)) {
      const idx = Number(seg)
      if (!Number.isInteger(idx) || idx < 0 || idx >= cursor.length) return undefined
      cursor = cursor[idx]
    } else if (isRecord(cursor) && Object.prototype.hasOwnProperty.call(cursor, seg)) {
      cursor = cursor[seg]
    } else {
      return undefined
    }
  }
  return cursor
}

export function validateParameterValue(
  schema: CapabilityParameterSchema,
  value: unknown
): string | null {
  if (value === undefined || value === null || value === '') {
    return schema.required ? `缺少必填参数「${schema.label}」` : null
  }
  switch (schema.type) {
    case 'string':
    case 'date':
    case 'fileRef':
    case 'directoryRef':
    case 'artifactRef':
    case 'resourceRef':
    case 'expressionRef':
      if (typeof value !== 'string') return `参数「${schema.label}」必须为字符串`
      if (schema.constraints?.minLength !== undefined && value.length < schema.constraints.minLength) {
        return `参数「${schema.label}」长度不能少于 ${schema.constraints.minLength}`
      }
      if (schema.constraints?.maxLength !== undefined && value.length > schema.constraints.maxLength) {
        return `参数「${schema.label}」长度不能超过 ${schema.constraints.maxLength}`
      }
      if (schema.constraints?.pattern && !new RegExp(schema.constraints.pattern).test(value)) {
        return `参数「${schema.label}」格式不符合要求`
      }
      return null
    case 'number':
    case 'integer': {
      const num = typeof value === 'number' ? value : Number(value)
      if (!Number.isFinite(num)) return `参数「${schema.label}」必须为有效数字`
      if (schema.type === 'integer' && !Number.isInteger(num)) return `参数「${schema.label}」必须为整数`
      if (schema.constraints?.min !== undefined && num < schema.constraints.min) {
        return `参数「${schema.label}」不能小于 ${schema.constraints.min}`
      }
      if (schema.constraints?.max !== undefined && num > schema.constraints.max) {
        return `参数「${schema.label}」不能大于 ${schema.constraints.max}`
      }
      return null
    }
    case 'boolean':
      if (typeof value !== 'boolean') return `参数「${schema.label}」必须为布尔值`
      return null
    case 'enum':
      if (typeof value !== 'string' || (schema.options && !schema.options.some(o => o.value === value))) {
        return `参数「${schema.label}」不在允许选项内`
      }
      return null
    case 'multi-select':
    case 'array':
      if (!Array.isArray(value)) return `参数「${schema.label}」必须为数组`
      return null
    case 'object':
    case 'dateRange':
      if (!isRecord(value)) return `参数「${schema.label}」必须为对象`
      return null
    default:
      return null
  }
}

export interface ParameterResolutionContext {
  runtimeInputs: Record<string, unknown>
  runtimeParameterOverrides?: Record<string, unknown>
  workflowVariables: Record<string, unknown>
  stepOutputs: ReadonlyMap<string, unknown>
  trustedContext: Record<string, unknown>
  templateValues?: ReadonlyMap<string, Record<string, unknown>>
  securityOverrides?: Record<string, unknown>
}

export function resolveBindingValue(
  binding: ParameterBinding,
  ctx: ParameterResolutionContext
): unknown {
  switch (binding.source) {
    case 'const':
      return binding.value
    case 'input':
      return Object.prototype.hasOwnProperty.call(ctx.runtimeInputs, binding.name)
        ? ctx.runtimeInputs[binding.name]
        : undefined
    case 'variable':
      return Object.prototype.hasOwnProperty.call(ctx.workflowVariables, binding.name)
        ? ctx.workflowVariables[binding.name]
        : undefined
    case 'step':
      return readOwnPath(ctx.stepOutputs.get(binding.stepId), binding.path)
    case 'context':
      return Object.prototype.hasOwnProperty.call(ctx.trustedContext, binding.key)
        ? ctx.trustedContext[binding.key]
        : undefined
    case 'template':
      return ctx.templateValues?.get(binding.templateId)?.[binding.field]
    default:
      return undefined
  }
}

/**
 * Precedence: security policy > capability fixed constraints (readonly) > scoped runtime
 * parameter override > workflow input binding/runtime input > step binding > defaults.
 */
export function resolveStepParameters(
  capability: CapabilityDefinition,
  stepBindings: Readonly<Record<string, ParameterBinding>>,
  ctx: ParameterResolutionContext,
  workflowDefaults: Readonly<Record<string, unknown>> = {}
): { params: Record<string, unknown>; errors: Array<{ key: string; message: string }> } {
  const params: Record<string, unknown> = {}
  const errors: Array<{ key: string; message: string }> = []

  for (const schema of capability.parameterSchema) {
    let value: unknown = schema.defaultValue
    if (Object.prototype.hasOwnProperty.call(workflowDefaults, schema.key)) {
      value = workflowDefaults[schema.key]
    }
    const binding = stepBindings[schema.key]
    if (binding && (!schema.readonly || schema.allowOverride === true)) {
      const bound = resolveBindingValue(binding, ctx)
      if (bound !== undefined) value = bound
    }
    // Explicit per-step values can override ordinary bindings, but cannot alter
    // fixed parameters. Workflow inputs stay separately scoped to their bindings.
    if (
      ctx.runtimeParameterOverrides &&
      Object.prototype.hasOwnProperty.call(ctx.runtimeParameterOverrides, schema.key) &&
      ctx.runtimeParameterOverrides[schema.key] !== undefined &&
      binding?.source !== 'context' &&
      schema.allowOverride !== false &&
      !schema.readonly
    ) {
      value = ctx.runtimeParameterOverrides[schema.key]
    } else if (
      (!binding || binding.source === 'input') &&
      schema.allowOverride !== false &&
      !schema.readonly &&
      Object.prototype.hasOwnProperty.call(ctx.runtimeInputs, schema.key) &&
      ctx.runtimeInputs[schema.key] !== undefined
    ) {
      value = ctx.runtimeInputs[schema.key]
    }
    if (schema.readonly && schema.defaultValue !== undefined) {
      value = schema.defaultValue
    }
    if (ctx.securityOverrides && Object.prototype.hasOwnProperty.call(ctx.securityOverrides, schema.key)) {
      value = ctx.securityOverrides[schema.key]
    }

    const err = validateParameterValue(schema, value)
    if (err) errors.push({ key: schema.key, message: err })
    params[schema.key] = value === undefined ? undefined : JSON.parse(JSON.stringify(value))
  }

  return { params, errors }
}

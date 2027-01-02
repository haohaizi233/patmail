// Strict resource, payload, and timeout budgets for Phase 14.8 controlled trials.
// Includes shared aggregate runtime input validator and live memory budget ledger (R06, R08).

import type { TrialPlan } from './contracts'

export const TRIAL_LIMITS = {
  /** Maximum steps allowed in a single compiled trial plan. */
  maxSteps: 32,
  /** Maximum declared inputs in a single compiled trial plan. */
  maxInputs: 32,
  /** Maximum total parameter bindings across all steps. */
  maxBindings: 128,
  /** Maximum UTF-8 byte length of aggregate declared runtime inputs (or a single fixture). */
  maxInputBytes: 256 * 1024,
  /** Maximum rows accepted in any record array inside a trial. */
  maxRows: 1000,
  /** Maximum object fields per record. */
  maxFieldsPerRecord: 64,
  /** Maximum UTF-8 byte length of a single string value inside a record. */
  maxStringBytes: 4 * 1024,
  /** Maximum JSON nesting depth for trial inputs/outputs. */
  maxDepth: 8,
  /** Maximum UTF-8 byte length of a single step output. */
  maxStepOutputBytes: 256 * 1024,
  /** Maximum total retained UTF-8 bytes across live step outputs + trace previews in one run. */
  maxTotalRetainedBytes: 1024 * 1024,
  /** Maximum UTF-8 byte length of a single host<->sandbox protocol message. */
  maxProtocolMessageBytes: 512 * 1024,
  /** Per-step execution timeout (ms). */
  stepTimeoutMs: 2_000,
  /** Total pure-chain execution timeout excluding manual pause wait (ms). */
  chainTimeoutMs: 15_000,
  /** Maximum time allowed waiting for manual.confirm human decision (ms). */
  manualConfirmTimeoutMs: 60_000,
  /** Absolute maximum wall-clock duration for a single trial session (ms). */
  sessionTimeoutMs: 90_000,
} as const

export function utf8ByteLength(value: string): number {
  let bytes = 0
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 0x80) {
      bytes += 1
    } else if (code < 0x800) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1
        bytes += 4
      } else {
        bytes += 3
      }
    } else {
      bytes += 3
    }
  }
  return bytes
}

export function measureSerializedUtf8Bytes(
  value: unknown,
): { ok: true; bytes: number } | { ok: false; message: string } {
  let serialized: string | undefined
  try {
    serialized = JSON.stringify(value)
  } catch {
    return { ok: false, message: '试运行数据无法序列化为 JSON。' }
  }
  if (serialized === undefined) {
    return { ok: false, message: '试运行数据必须是可序列化的 JSON 值。' }
  }
  return { ok: true, bytes: utf8ByteLength(serialized) }
}

export interface PayloadBudgetViolation {
  code:
    | 'TRIAL_DEPTH_EXCEEDED'
    | 'TRIAL_ROWS_EXCEEDED'
    | 'TRIAL_FIELDS_EXCEEDED'
    | 'TRIAL_STRING_TOO_LONG'
    | 'TRIAL_BYTES_EXCEEDED'
    | 'TRIAL_UNSUPPORTED_VALUE'
  message: string
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key)
}

export function checkValueBudget(
  value: unknown,
  maxBytes: number = TRIAL_LIMITS.maxInputBytes,
): PayloadBudgetViolation | null {
  const measured = measureSerializedUtf8Bytes(value)
  if (!measured.ok) {
    return { code: 'TRIAL_UNSUPPORTED_VALUE', message: measured.message }
  }
  if (measured.bytes > maxBytes) {
    return {
      code: 'TRIAL_BYTES_EXCEEDED',
      message: `试运行数据超过大小上限（最大 ${Math.floor(maxBytes / 1024)} KiB）。`,
    }
  }

  const visit = (node: unknown, depth: number): PayloadBudgetViolation | null => {
    if (depth > TRIAL_LIMITS.maxDepth) {
      return {
        code: 'TRIAL_DEPTH_EXCEEDED',
        message: `试运行数据嵌套深度超过上限（最大 ${TRIAL_LIMITS.maxDepth} 层）。`,
      }
    }
    if (node === null || node === undefined || typeof node === 'boolean') return null
    if (typeof node === 'number') {
      if (!Number.isFinite(node)) {
        return { code: 'TRIAL_UNSUPPORTED_VALUE', message: '试运行数据包含非有限数值。' }
      }
      return null
    }
    if (typeof node === 'string') {
      if (utf8ByteLength(node) > TRIAL_LIMITS.maxStringBytes) {
        return {
          code: 'TRIAL_STRING_TOO_LONG',
          message: `试运行字段字符串长度超过上限（最大 ${TRIAL_LIMITS.maxStringBytes} 字节）。`,
        }
      }
      return null
    }
    if (Array.isArray(node)) {
      if (node.length > TRIAL_LIMITS.maxRows) {
        return {
          code: 'TRIAL_ROWS_EXCEEDED',
          message: `试运行记录行数超过上限（最大 ${TRIAL_LIMITS.maxRows} 行）。`,
        }
      }
      for (let i = 0; i < node.length; i += 1) {
        const err = visit(node[i], depth + 1)
        if (err) return err
      }
      return null
    }
    if (typeof node === 'object') {
      const keys = Object.getOwnPropertyNames(node)
      if (keys.length > TRIAL_LIMITS.maxFieldsPerRecord) {
        return {
          code: 'TRIAL_FIELDS_EXCEEDED',
          message: `试运行对象字段数超过上限（最大 ${TRIAL_LIMITS.maxFieldsPerRecord} 个）。`,
        }
      }
      for (const k of keys) {
        if (FORBIDDEN_KEYS.has(k)) {
          return { code: 'TRIAL_UNSUPPORTED_VALUE', message: '试运行数据包含禁止的原型链字段。' }
        }
        const err = visit((node as Record<string, unknown>)[k], depth + 1)
        if (err) return err
      }
      return null
    }
    return { code: 'TRIAL_UNSUPPORTED_VALUE', message: '试运行数据包含不支持的值类型。' }
  }

  return visit(value, 0)
}

export interface TrialRuntimeInputsValidationResult {
  readonly ok: boolean
  readonly values: Record<string, unknown>
  readonly fieldErrors: Record<string, string>
  readonly globalError: string
  readonly globalErrorCode?: string
  readonly totalBytes: number
}

/**
 * Shared pure validator for aggregate declared runtime inputs (R06).
 * Enforces declared schema, forbids undeclared/dangerous keys, preserves raw CSV string inputs
 * up to the aggregate 256 KiB UTF-8 budget, and never echoes payload contents in errors.
 */
export function validateTrialRuntimeInputs(
  plan: Pick<TrialPlan, 'inputs'>,
  rawInputs: Readonly<Record<string, unknown>>,
  opts?: { parseStrings?: boolean; maxTotalInputBytes?: number },
): TrialRuntimeInputsValidationResult {
  const parseStrings = opts?.parseStrings === true
  const maxTotalBytes = opts?.maxTotalInputBytes ?? TRIAL_LIMITS.maxInputBytes
  const values: Record<string, unknown> = {}
  const fieldErrors: Record<string, string> = {}

  if (typeof rawInputs !== 'object' || rawInputs === null || Array.isArray(rawInputs)) {
    return {
      ok: false,
      values,
      fieldErrors,
      globalError: '试运行输入必须是普通对象。',
      globalErrorCode: 'TRIAL_INPUT_INVALID',
      totalBytes: 0,
    }
  }

  const declaredNames = new Set(plan.inputs.map(inp => inp.name))
  for (const key of Object.getOwnPropertyNames(rawInputs)) {
    if (FORBIDDEN_KEYS.has(key)) {
      return {
        ok: false,
        values,
        fieldErrors,
        globalError: '试运行输入包含禁止的原型链键。',
        globalErrorCode: 'TRIAL_DANGEROUS_KEY',
        totalBytes: 0,
      }
    }
    const desc = Object.getOwnPropertyDescriptor(rawInputs, key)
    if (desc && (desc.get || desc.set)) {
      return {
        ok: false,
        values,
        fieldErrors,
        globalError: '试运行输入不能包含 getter/setter 属性。',
        globalErrorCode: 'TRIAL_INPUT_INVALID',
        totalBytes: 0,
      }
    }
    if (!declaredNames.has(key)) {
      return {
        ok: false,
        values,
        fieldErrors,
        globalError: `存在未在设计中声明的运行输入键「${key}」。`,
        globalErrorCode: 'TRIAL_UNDECLARED_INPUT',
        totalBytes: 0,
      }
    }
  }

  for (const inp of plan.inputs) {
    const label = inp.label || inp.name
    const present = hasOwn(rawInputs, inp.name)
    const rawVal = present ? rawInputs[inp.name] : undefined

    if (parseStrings) {
      const text =
        rawVal === undefined || rawVal === null
          ? ''
          : typeof rawVal === 'string'
            ? rawVal
            : typeof rawVal === 'number' || typeof rawVal === 'boolean'
              ? String(rawVal)
              : JSON.stringify(rawVal) ?? ''
      if (!text.trim()) {
        if (inp.required) {
          fieldErrors[inp.name] = `请填写合成输入「${label}」。`
        }
        // Optional empty fields are omitted cleanly (explicit missing semantics).
        continue
      }
      if (inp.type === 'string') {
        if (utf8ByteLength(text) > maxTotalBytes) {
          fieldErrors[inp.name] = `「${label}」超过大小上限（最大 ${Math.floor(maxTotalBytes / 1024)} KiB）。`
        } else {
          values[inp.name] = text
        }
      } else if (inp.type === 'number' || inp.type === 'integer') {
        const num = Number(text)
        if (!Number.isFinite(num) || (inp.type === 'integer' && !Number.isInteger(num))) {
          fieldErrors[inp.name] = `「${label}」必须是有效${inp.type === 'integer' ? '整数' : '数字'}。`
        } else {
          values[inp.name] = num
        }
      } else if (inp.type === 'boolean') {
        if (text === 'true' || text === 'false') {
          values[inp.name] = text === 'true'
        } else {
          fieldErrors[inp.name] = `「${label}」必须是 true 或 false。`
        }
      } else {
        try {
          const parsed = JSON.parse(text) as unknown
          if (inp.type === 'array' && !Array.isArray(parsed)) {
            fieldErrors[inp.name] = `「${label}」必须是 JSON 数组。`
          } else {
            const err = checkValueBudget(parsed, maxTotalBytes)
            if (err) fieldErrors[inp.name] = err.message
            else values[inp.name] = parsed
          }
        } catch {
          fieldErrors[inp.name] = `「${label}」不是合法 JSON。`
        }
      }
      continue
    }

    // Typed mode (runner & preflight verification)
    if (!present || rawVal === undefined || rawVal === null) {
      if (inp.required) {
        fieldErrors[inp.name] = `缺少必填运行输入「${label}」。`
      }
      continue
    }
    if (inp.type === 'string') {
      if (typeof rawVal !== 'string') {
        fieldErrors[inp.name] = `「${label}」必须是字符串。`
      } else if (utf8ByteLength(rawVal) > maxTotalBytes) {
        fieldErrors[inp.name] = `「${label}」超过大小上限（最大 ${Math.floor(maxTotalBytes / 1024)} KiB）。`
      } else {
        values[inp.name] = rawVal
      }
    } else if (inp.type === 'number' || inp.type === 'integer') {
      if (typeof rawVal !== 'number' || !Number.isFinite(rawVal) || (inp.type === 'integer' && !Number.isInteger(rawVal))) {
        fieldErrors[inp.name] = `「${label}」必须是有效${inp.type === 'integer' ? '整数' : '数字'}。`
      } else {
        values[inp.name] = rawVal
      }
    } else if (inp.type === 'boolean') {
      if (typeof rawVal !== 'boolean') {
        fieldErrors[inp.name] = `「${label}」必须是布尔值。`
      } else {
        values[inp.name] = rawVal
      }
    } else if (inp.type === 'array') {
      if (!Array.isArray(rawVal)) {
        fieldErrors[inp.name] = `「${label}」必须是数组。`
      } else {
        const err = checkValueBudget(rawVal, maxTotalBytes)
        if (err) fieldErrors[inp.name] = err.message
        else values[inp.name] = rawVal
      }
    } else {
      const err = checkValueBudget(rawVal, maxTotalBytes)
      if (err) fieldErrors[inp.name] = err.message
      else values[inp.name] = rawVal
    }
  }

  const measured = measureSerializedUtf8Bytes(values)
  if (!measured.ok) {
    return {
      ok: false,
      values,
      fieldErrors,
      globalError: measured.message,
      globalErrorCode: 'TRIAL_INPUT_INVALID',
      totalBytes: 0,
    }
  }

  if (measured.bytes > maxTotalBytes) {
    const limitKiB = Math.floor(maxTotalBytes / 1024)
    return {
      ok: false,
      values,
      fieldErrors,
      globalError: `所有运行输入合计 ${measured.bytes} 字节，超过总预算上限（最大 ${limitKiB} KiB / ${maxTotalBytes} 字节）。`,
      globalErrorCode: 'TRIAL_INPUT_TOTAL_BYTES_EXCEEDED',
      totalBytes: measured.bytes,
    }
  }

  return {
    ok: Object.keys(fieldErrors).length === 0,
    values,
    fieldErrors,
    globalError: '',
    totalBytes: measured.bytes,
  }
}

/**
 * Computes for each stepId the highest downstream step index that consumes its output (-1 if unused).
 * Allows runner to eagerly release consumed outputs once their last consumer finishes.
 */
export function computeStepLastConsumerIndex(plan: Pick<TrialPlan, 'steps'>): Map<string, number> {
  const lastConsumer = new Map<string, number>()
  for (const step of plan.steps) {
    lastConsumer.set(step.stepId, -1)
  }
  for (let i = 0; i < plan.steps.length; i += 1) {
    const step = plan.steps[i]
    for (const depId of step.dependsOn) {
      const prev = lastConsumer.get(depId) ?? -1
      if (i > prev) lastConsumer.set(depId, i)
    }
    for (const binding of Object.values(step.bindings)) {
      if (binding.source === 'step') {
        const prev = lastConsumer.get(binding.stepId) ?? -1
        if (i > prev) lastConsumer.set(binding.stepId, i)
      }
    }
  }
  return lastConsumer
}

export interface TrialMemoryBudgetSnapshot {
  readonly currentRetainedBytes: number
  readonly peakRetainedBytes: number
  readonly liveOutputBytes: number
  readonly tracePreviewBytes: number
  readonly diagnosticBytes: number
  readonly maxTotalRetainedBytes: number
}

export interface TrialMemoryBudgetLedger {
  canFitLiveOutput: (bytes: number) => boolean
  reserveLiveOutput: (stepId: string, bytes: number) => boolean
  releaseLiveOutput: (stepId: string) => void
  releaseAllLiveOutputs: () => void
  setTracePreviewBytes: (stepId: string, bytes: number) => boolean
  setDiagnosticBytes: (bytes: number) => void
  snapshot: () => TrialMemoryBudgetSnapshot
}

/**
 * Live runtime memory retention ledger based on serialized UTF-8 byte counts (R08).
 * Tracks both live stepOutputs (needed by downstream consumers) and retained UI trace previews.
 */
export function createTrialMemoryBudgetLedger(
  maxTotalRetainedBytes: number = TRIAL_LIMITS.maxTotalRetainedBytes,
): TrialMemoryBudgetLedger {
  const liveOutputs = new Map<string, number>()
  const tracePreviews = new Map<string, number>()
  let liveOutputBytes = 0
  let tracePreviewBytes = 0
  let diagnosticBytes = 0
  let peakRetainedBytes = 0

  const currentTotal = () => liveOutputBytes + tracePreviewBytes + diagnosticBytes
  const recordPeak = () => {
    const total = currentTotal()
    if (total > peakRetainedBytes) peakRetainedBytes = total
  }

  return {
    canFitLiveOutput(bytes) {
      if (bytes < 0) return false
      return currentTotal() + bytes <= maxTotalRetainedBytes
    },
    reserveLiveOutput(stepId, bytes) {
      if (bytes < 0) return false
      const prev = liveOutputs.get(stepId) ?? 0
      const nextLive = liveOutputBytes - prev + bytes
      if (nextLive + tracePreviewBytes + diagnosticBytes > maxTotalRetainedBytes) {
        return false
      }
      liveOutputs.set(stepId, bytes)
      liveOutputBytes = nextLive
      recordPeak()
      return true
    },
    releaseLiveOutput(stepId) {
      const prev = liveOutputs.get(stepId)
      if (prev === undefined) return
      liveOutputs.delete(stepId)
      liveOutputBytes = Math.max(0, liveOutputBytes - prev)
    },
    releaseAllLiveOutputs() {
      liveOutputs.clear()
      liveOutputBytes = 0
    },
    setTracePreviewBytes(stepId, bytes) {
      const safeBytes = Math.max(0, bytes)
      const prev = tracePreviews.get(stepId) ?? 0
      const nextTrace = tracePreviewBytes - prev + safeBytes
      if (liveOutputBytes + nextTrace + diagnosticBytes > maxTotalRetainedBytes) {
        return false
      }
      tracePreviews.set(stepId, safeBytes)
      tracePreviewBytes = nextTrace
      recordPeak()
      return true
    },
    setDiagnosticBytes(bytes) {
      diagnosticBytes = Math.max(0, bytes)
      recordPeak()
    },
    snapshot() {
      return {
        currentRetainedBytes: currentTotal(),
        peakRetainedBytes,
        liveOutputBytes,
        tracePreviewBytes,
        diagnosticBytes,
        maxTotalRetainedBytes,
      }
    },
  }
}

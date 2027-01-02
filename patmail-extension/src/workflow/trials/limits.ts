// Strict resource, payload, and timeout budgets for Phase 14.8 controlled trials.

export const TRIAL_LIMITS = {
  /** Maximum steps allowed in a single compiled trial plan. */
  maxSteps: 32,
  /** Maximum declared inputs in a single compiled trial plan. */
  maxInputs: 32,
  /** Maximum total parameter bindings across all steps. */
  maxBindings: 128,
  /** Maximum UTF-8 byte length of a single raw input payload or fixture payload. */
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
  /** Maximum total retained UTF-8 bytes across all step traces in one run. */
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
      i += 1
      bytes += 4
    } else {
      bytes += 3
    }
  }
  return bytes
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

export function checkValueBudget(
  value: unknown,
  maxBytes: number = TRIAL_LIMITS.maxInputBytes,
): PayloadBudgetViolation | null {
  let serialized: string
  try {
    serialized = JSON.stringify(value)
  } catch {
    return { code: 'TRIAL_UNSUPPORTED_VALUE', message: '试运行数据无法序列化为 JSON。' }
  }
  if (serialized === undefined) {
    return { code: 'TRIAL_UNSUPPORTED_VALUE', message: '试运行数据必须是可序列化的 JSON 值。' }
  }
  if (utf8ByteLength(serialized) > maxBytes) {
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

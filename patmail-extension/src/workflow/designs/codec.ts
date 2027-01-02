// Pure Phase 14.7 canonicalizer, synchronous SHA-256 digester, random ID allocators,
// and strict storage record decoders. Zero Vue, DOM, storage, compiler, or runtime imports.

import {
  DESIGN_FORBIDDEN_ENVELOPE_FIELDS,
  DESIGN_FORBIDDEN_KEYS,
  DESIGN_ID_PREFIX,
  DESIGN_INPUT_ID_PREFIX,
  DESIGN_KIND,
  DESIGN_LIMITS,
  DESIGN_OP_ID_PREFIX,
  DESIGN_SCHEMA_VERSION,
  DESIGN_STEP_ID_PREFIX,
  type DesignBindingV1,
  type DesignCompatibilityStatus,
  type DesignConstValue,
  type DesignContentV1,
  type DesignHead,
  type DesignInputV1,
  type DesignLifecycle,
  type DesignReceipt,
  type DesignRecordHealth,
  type DesignSourceProvenance,
  type DesignStepProvenanceV1,
  type DesignStepV1,
  type DesignVerificationBasis,
  type DesignVersion,
  type DesignVersionIntent,
} from './contracts'
import { isValidDesignScopeKey } from './scope'
import type { ParameterType } from '../capabilities/types'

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

const VALID_LIFECYCLES: ReadonlySet<string> = new Set(['active', 'archived'])
const VALID_INTENTS: ReadonlySet<string> = new Set(['create', 'edit', 'restore'])
const VALID_COMPAT_STATUSES: ReadonlySet<string> = new Set(['compatible', 'needs_review', 'view_only'])

// ---------------------------------------------------------------------------
// UTF-8 byte length measurement (no Node Buffer dependency)
// ---------------------------------------------------------------------------

export function measureUtf8Bytes(text: string): number {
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
): { ok: true; bytes: number; json: string } | { ok: false; reason: string } {
  let json: string | undefined
  try {
    json = JSON.stringify(value)
  } catch {
    return { ok: false, reason: '内容无法安全序列化为 JSON。' }
  }
  if (typeof json !== 'string') {
    return { ok: false, reason: '内容无法安全序列化为 JSON。' }
  }
  return { ok: true, bytes: measureUtf8Bytes(json), json }
}

// ---------------------------------------------------------------------------
// Synchronous pure-JS SHA-256 (FIPS 180-4) — works identically in Node/Browser/Chrome 108
// ---------------------------------------------------------------------------

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

function utf8Bytes(str: string): Uint8Array {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(str)
  }
  const out: number[] = []
  for (let i = 0; i < str.length; i += 1) {
    let code = str.charCodeAt(i)
    if (code < 0x80) {
      out.push(code)
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f))
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + (((code & 0x3ff) << 10) | (next & 0x3ff))
        out.push(
          0xf0 | (code >> 18),
          0x80 | ((code >> 12) & 0x3f),
          0x80 | ((code >> 6) & 0x3f),
          0x80 | (code & 0x3f),
        )
        i += 1
      } else {
        out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f))
      }
    } else {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f))
    }
  }
  return new Uint8Array(out)
}

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n))
}

export function sha256Hex(input: string): string {
  const bytes = utf8Bytes(input)
  const bitLen = bytes.length * 8
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64
  const padded = new Uint8Array(paddedLen)
  padded.set(bytes)
  padded[bytes.length] = 0x80
  const view = new DataView(padded.buffer)
  const highBits = Math.floor(bitLen / 0x100000000)
  const lowBits = bitLen >>> 0
  view.setUint32(paddedLen - 8, highBits, false)
  view.setUint32(paddedLen - 4, lowBits, false)

  let h0 = 0x6a09e667
  let h1 = 0xbb67ae85
  let h2 = 0x3c6ef372
  let h3 = 0xa54ff53a
  let h4 = 0x510e527f
  let h5 = 0x9b05688c
  let h6 = 0x1f83d9ab
  let h7 = 0x5be0cd19
  const w = new Uint32Array(64)

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false)
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0
    }
    let a = h0
    let b = h1
    let c = h2
    let d = h3
    let e = h4
    let f = h5
    let g = h6
    let h = h7
    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
      const ch = (e & f) ^ (~e & g)
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (S0 + maj) >>> 0
      h = g
      g = f
      f = e
      e = (d + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }
    h0 = (h0 + a) >>> 0
    h1 = (h1 + b) >>> 0
    h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0
    h5 = (h5 + f) >>> 0
    h6 = (h6 + g) >>> 0
    h7 = (h7 + h) >>> 0
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map(v => v.toString(16).padStart(8, '0'))
    .join('')
}

// ---------------------------------------------------------------------------
// Random stable ID allocators (separate domains from ordinary flows/step-N)
// ---------------------------------------------------------------------------

function randomTokenHex(byteCount = 12): string {
  const c = globalThis.crypto
  if (c && typeof c.getRandomValues === 'function') {
    const arr = new Uint8Array(byteCount)
    c.getRandomValues(arr)
    return Array.from(arr, b => b.toString(16).padStart(2, '0')).join('')
  }
  let out = ''
  for (let i = 0; i < byteCount; i += 1) {
    out += Math.floor(Math.random() * 256).toString(16).padStart(2, '0')
  }
  return out
}

function allocateUniqueId(prefix: string, avoid?: ReadonlySet<string>): string {
  let candidate = `${prefix}${randomTokenHex(12)}`
  let guard = 0
  while (avoid?.has(candidate) && guard < 16) {
    candidate = `${prefix}${randomTokenHex(12)}`
    guard += 1
  }
  if (avoid?.has(candidate)) {
    candidate = `${prefix}${randomTokenHex(16)}`
  }
  return candidate
}

export function generateDesignId(avoid?: ReadonlySet<string>): string {
  return allocateUniqueId(DESIGN_ID_PREFIX, avoid)
}

export function generateStableStepId(avoid?: ReadonlySet<string>): string {
  return allocateUniqueId(DESIGN_STEP_ID_PREFIX, avoid)
}

export function generateStableInputId(avoid?: ReadonlySet<string>): string {
  return allocateUniqueId(DESIGN_INPUT_ID_PREFIX, avoid)
}

export function generateOperationId(avoid?: ReadonlySet<string>): string {
  return allocateUniqueId(DESIGN_OP_ID_PREFIX, avoid)
}

// ---------------------------------------------------------------------------
// Canonicalization & deterministic content/request digests
// ---------------------------------------------------------------------------

function canonicalizePlainValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(item => canonicalizePlainValue(item))
  const rec = value as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(rec).sort()) {
    if (DESIGN_FORBIDDEN_KEYS.has(key)) continue
    const v = rec[key]
    if (v === undefined) continue
    out[key] = canonicalizePlainValue(v)
  }
  return out
}

function sortUniqueStrings(values: readonly string[] | undefined): string[] | undefined {
  if (!values) return undefined
  return [...new Set(values.map(s => s.trim()).filter(Boolean))].sort()
}

function canonicalizeBinding(binding: DesignBindingV1): DesignBindingV1 {
  if (binding.source === 'const') {
    return {
      source: 'const',
      value: canonicalizePlainValue(binding.value) as DesignConstValue,
    }
  }
  if (binding.source === 'input') {
    return {
      source: 'input',
      inputId: binding.inputId,
      name: binding.name,
    }
  }
  return {
    source: 'step',
    stepId: binding.stepId,
    path: binding.path,
  }
}

export function canonicalizeDesignContent(content: DesignContentV1): DesignContentV1 {
  const inputs: DesignInputV1[] = content.inputs.map(inp => {
    const itemFields = sortUniqueStrings(inp.itemFields)
    return {
      inputId: inp.inputId,
      name: inp.name,
      label: inp.label,
      type: inp.type,
      required: Boolean(inp.required),
      ...(itemFields && itemFields.length > 0 ? { itemFields } : {}),
      ...(inp.itemFieldsComplete !== undefined ? { itemFieldsComplete: Boolean(inp.itemFieldsComplete) } : {}),
    }
  })

  const steps: DesignStepV1[] = content.steps.map(step => {
    const bindings: Record<string, DesignBindingV1> = {}
    for (const key of Object.keys(step.bindings).sort()) {
      if (DESIGN_FORBIDDEN_KEYS.has(key)) continue
      bindings[key] = canonicalizeBinding(step.bindings[key])
    }

    let declaredOutputItemFields: Record<string, readonly string[]> | undefined
    if (step.declaredOutputItemFields) {
      const entries = Object.keys(step.declaredOutputItemFields)
        .filter(k => !DESIGN_FORBIDDEN_KEYS.has(k))
        .sort()
        .map(k => [k, sortUniqueStrings(step.declaredOutputItemFields?.[k]) ?? []] as const)
        .filter(([, arr]) => arr.length > 0)
      if (entries.length > 0) {
        declaredOutputItemFields = Object.fromEntries(entries)
      }
    }

    const provenance: DesignStepProvenanceV1 | undefined = step.provenance
      ? {
          origin: step.provenance.origin,
          ...(step.provenance.sourceNodeId ? { sourceNodeId: step.provenance.sourceNodeId } : {}),
          ...(step.provenance.sourceStepId ? { sourceStepId: step.provenance.sourceStepId } : {}),
        }
      : undefined

    return {
      stepId: step.stepId,
      capabilityId: step.capabilityId,
      capabilityVersion: step.capabilityVersion,
      title: step.title,
      bindings,
      ...(declaredOutputItemFields ? { declaredOutputItemFields } : {}),
      ...(provenance ? { provenance } : {}),
    }
  })

  const desc = content.description?.trim()
  return {
    title: content.title,
    ...(desc ? { description: desc } : {}),
    inputs,
    steps,
  }
}

/**
 * Deterministic SHA-256 digest of normalized business content.
 * Preserves input & step ordering; sorts unordered object keys & field sets;
 * excludes timestamps, versions, revisions, temp IDs, and scopeKey.
 */
export function computeDesignContentDigest(content: DesignContentV1): string {
  const canonical = canonicalizeDesignContent(content)
  return `sha256_${sha256Hex(JSON.stringify(canonicalizePlainValue(canonical)))}`
}

export function computeDesignRequestDigest(payload: Record<string, unknown>): string {
  return `sha256_${sha256Hex(JSON.stringify(canonicalizePlainValue(payload)))}`
}

// ---------------------------------------------------------------------------
// Strict decoders (never silently strip/repair corrupted or future records)
// ---------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasForbiddenKeysDeep(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet(),
): string | null {
  if (value === null || typeof value !== 'object') return null
  if (depth > 12) return 'max_depth_exceeded'
  if (seen.has(value)) return 'circular_reference'
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      for (const item of value) {
        const hit = hasForbiddenKeysDeep(item, depth + 1, seen)
        if (hit) return hit
      }
      return null
    }
    const obj = value as Record<string, unknown>
    for (const key of Object.getOwnPropertyNames(obj)) {
      if (DESIGN_FORBIDDEN_KEYS.has(key)) return `forbidden_key:${key}`
      const hit = hasForbiddenKeysDeep(obj[key], depth + 1, seen)
      if (hit) return hit
    }
    return null
  } finally {
    seen.delete(value)
  }
}

function checkNoForbiddenEnvelopeFields(obj: Record<string, unknown>): string | null {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (DESIGN_FORBIDDEN_KEYS.has(key)) return `包含禁止的原型链键：${key}`
    if (DESIGN_FORBIDDEN_ENVELOPE_FIELDS.has(key)) return `包含禁止的临时/执行字段：${key}`
  }
  return null
}

function isNonNegativeSafeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
}

function isPositiveSafeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 1
}

function isIsoDateString(v: unknown): v is string {
  return typeof v === 'string' && v.length >= 10 && !Number.isNaN(Date.parse(v))
}

function decodeBinding(raw: unknown): DesignBindingV1 | null {
  if (!isPlainObject(raw)) return null
  const src = raw.source
  if (src === 'const') {
    if (!Object.prototype.hasOwnProperty.call(raw, 'value')) return null
    if (Object.keys(raw).some(k => k !== 'source' && k !== 'value')) return null
    return { source: 'const', value: raw.value as DesignConstValue }
  }
  if (src === 'input') {
    if (typeof raw.inputId !== 'string' || !raw.inputId.trim()) return null
    if (typeof raw.name !== 'string' || !raw.name.trim()) return null
    if (Object.keys(raw).some(k => k !== 'source' && k !== 'inputId' && k !== 'name')) return null
    return { source: 'input', inputId: raw.inputId, name: raw.name }
  }
  if (src === 'step') {
    if (typeof raw.stepId !== 'string' || !raw.stepId.trim()) return null
    if (typeof raw.path !== 'string' || !raw.path.trim()) return null
    if (raw.stepId.startsWith('ko-temp-')) return null
    if (Object.keys(raw).some(k => k !== 'source' && k !== 'stepId' && k !== 'path')) return null
    return { source: 'step', stepId: raw.stepId, path: raw.path }
  }
  return null
}

function decodeDesignContent(raw: unknown): { ok: true; value: DesignContentV1 } | { ok: false; reason: string } {
  if (!isPlainObject(raw)) return { ok: false, reason: '设计正文不是有效对象。' }
  const envErr = checkNoForbiddenEnvelopeFields(raw)
  if (envErr) return { ok: false, reason: envErr }
  const size = measureSerializedJsonUtf8Bytes(raw)
  if (!size.ok) return { ok: false, reason: size.reason }
  if (size.bytes > DESIGN_LIMITS.maxContentBytes) return { ok: false, reason: '设计正文超出 256 KiB 体积上限。' }
  if (typeof raw.title !== 'string' || !raw.title.trim()) return { ok: false, reason: '设计标题缺失或无效。' }
  if (raw.description !== undefined && typeof raw.description !== 'string') {
    return { ok: false, reason: '设计说明字段类型无效。' }
  }
  if (!Array.isArray(raw.inputs) || !Array.isArray(raw.steps)) {
    return { ok: false, reason: '设计缺少 inputs 或 steps 数组。' }
  }
  if (raw.inputs.length > DESIGN_LIMITS.maxInputs || raw.steps.length > DESIGN_LIMITS.maxSteps) {
    return { ok: false, reason: '设计输入或步骤数量超出上限。' }
  }

  const inputs: DesignInputV1[] = []
  for (const rInp of raw.inputs) {
    if (!isPlainObject(rInp)) return { ok: false, reason: '输入声明不是有效对象。' }
    if (typeof rInp.inputId !== 'string' || !rInp.inputId.trim()) return { ok: false, reason: '输入缺少 inputId。' }
    if (typeof rInp.name !== 'string' || !rInp.name.trim()) return { ok: false, reason: '输入缺少 name。' }
    if (typeof rInp.label !== 'string') return { ok: false, reason: '输入缺少 label。' }
    if (typeof rInp.type !== 'string' || !VALID_PARAMETER_TYPES.has(rInp.type)) {
      return { ok: false, reason: '输入类型无效。' }
    }
    if (typeof rInp.required !== 'boolean') return { ok: false, reason: '输入 required 必须为布尔值。' }
    let itemFields: string[] | undefined
    if (rInp.itemFields !== undefined) {
      if (!Array.isArray(rInp.itemFields) || !rInp.itemFields.every(f => typeof f === 'string')) {
        return { ok: false, reason: '输入 itemFields 格式无效。' }
      }
      itemFields = [...rInp.itemFields]
    }
    if (rInp.itemFieldsComplete !== undefined && typeof rInp.itemFieldsComplete !== 'boolean') {
      return { ok: false, reason: '输入 itemFieldsComplete 必须为布尔值。' }
    }
    inputs.push({
      inputId: rInp.inputId,
      name: rInp.name,
      label: rInp.label,
      type: rInp.type as ParameterType,
      required: rInp.required,
      ...(itemFields ? { itemFields } : {}),
      ...(rInp.itemFieldsComplete !== undefined ? { itemFieldsComplete: rInp.itemFieldsComplete } : {}),
    })
  }

  const steps: DesignStepV1[] = []
  for (const rStep of raw.steps) {
    if (!isPlainObject(rStep)) return { ok: false, reason: '步骤不是有效对象。' }
    const stepEnvErr = checkNoForbiddenEnvelopeFields(rStep)
    if (stepEnvErr) return { ok: false, reason: stepEnvErr }
    if (typeof rStep.stepId !== 'string' || !rStep.stepId.trim() || rStep.stepId.startsWith('ko-temp-')) {
      return { ok: false, reason: '步骤 stepId 缺失或无效。' }
    }
    if (typeof rStep.capabilityId !== 'string' || !rStep.capabilityId.trim()) {
      return { ok: false, reason: '步骤缺少 capabilityId。' }
    }
    if (!isPositiveSafeInt(rStep.capabilityVersion)) {
      return { ok: false, reason: '步骤 capabilityVersion 无效。' }
    }
    if (typeof rStep.title !== 'string' || !rStep.title.trim()) {
      return { ok: false, reason: '步骤缺少标题。' }
    }
    if (!isPlainObject(rStep.bindings)) {
      return { ok: false, reason: '步骤 bindings 必须是对象。' }
    }
    const bindings: Record<string, DesignBindingV1> = {}
    for (const [k, rawB] of Object.entries(rStep.bindings)) {
      if (DESIGN_FORBIDDEN_KEYS.has(k)) return { ok: false, reason: `步骤参数名非法：${k}` }
      const decodedB = decodeBinding(rawB)
      if (!decodedB) return { ok: false, reason: `步骤「${rStep.title}」的参数绑定「${k}」损坏或非法。` }
      bindings[k] = decodedB
    }
    let declaredOutputItemFields: Record<string, readonly string[]> | undefined
    if (rStep.declaredOutputItemFields !== undefined) {
      if (!isPlainObject(rStep.declaredOutputItemFields)) {
        return { ok: false, reason: '步骤 declaredOutputItemFields 必须是对象。' }
      }
      const outMap: Record<string, readonly string[]> = {}
      for (const [outKey, arr] of Object.entries(rStep.declaredOutputItemFields)) {
        if (!Array.isArray(arr) || !arr.every(f => typeof f === 'string')) {
          return { ok: false, reason: `步骤输出字段声明「${outKey}」格式无效。` }
        }
        outMap[outKey] = [...arr]
      }
      declaredOutputItemFields = outMap
    }
    let provenance: DesignStepProvenanceV1 | undefined
    if (rStep.provenance !== undefined) {
      if (!isPlainObject(rStep.provenance)) return { ok: false, reason: '步骤 provenance 格式无效。' }
      if (rStep.provenance.origin !== 'graph' && rStep.provenance.origin !== 'local') {
        return { ok: false, reason: '步骤 provenance.origin 无效。' }
      }
      provenance = {
        origin: rStep.provenance.origin,
        ...(typeof rStep.provenance.sourceNodeId === 'string' ? { sourceNodeId: rStep.provenance.sourceNodeId } : {}),
        ...(typeof rStep.provenance.sourceStepId === 'string' ? { sourceStepId: rStep.provenance.sourceStepId } : {}),
      }
    }
    steps.push({
      stepId: rStep.stepId,
      capabilityId: rStep.capabilityId,
      capabilityVersion: rStep.capabilityVersion,
      title: rStep.title,
      bindings,
      ...(declaredOutputItemFields ? { declaredOutputItemFields } : {}),
      ...(provenance ? { provenance } : {}),
    })
  }

  return {
    ok: true,
    value: canonicalizeDesignContent({
      title: raw.title,
      ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
      inputs,
      steps,
    }),
  }
}

export function decodeDesignHead(
  raw: unknown,
): { ok: true; value: DesignHead } | { ok: false; health: DesignRecordHealth } {
  if (!isPlainObject(raw)) {
    return { ok: false, health: { status: 'corrupted', reason: '设计头记录不是有效对象。' } }
  }
  const keyErr = hasForbiddenKeysDeep(raw)
  if (keyErr) return { ok: false, health: { status: 'corrupted', reason: `设计头包含非法结构：${keyErr}` } }
  const envErr = checkNoForbiddenEnvelopeFields(raw)
  if (envErr) return { ok: false, health: { status: 'corrupted', reason: envErr } }

  if (typeof raw.schemaVersion === 'number' && raw.schemaVersion !== DESIGN_SCHEMA_VERSION) {
    return {
      ok: false,
      health: {
        status: 'unsupported_schema',
        schemaVersion: raw.schemaVersion,
        reason: `当前客户端仅支持设计契约 v${DESIGN_SCHEMA_VERSION}，无法安全解析 v${raw.schemaVersion} 记录。`,
      },
    }
  }
  if (raw.kind !== DESIGN_KIND || raw.schemaVersion !== DESIGN_SCHEMA_VERSION) {
    return { ok: false, health: { status: 'corrupted', reason: '设计头标识或版本字段无效。' } }
  }
  if (!isValidDesignScopeKey(raw.scopeKey)) {
    return { ok: false, health: { status: 'corrupted', reason: '设计头作用域键无效。' } }
  }
  if (typeof raw.designId !== 'string' || !raw.designId.startsWith(DESIGN_ID_PREFIX)) {
    return { ok: false, health: { status: 'corrupted', reason: '设计头 designId 无效。' } }
  }
  if (!isPositiveSafeInt(raw.headVersion) || !isPositiveSafeInt(raw.revision)) {
    return { ok: false, health: { status: 'corrupted', reason: '设计头版本号或修订号无效。' } }
  }
  if (typeof raw.lifecycle !== 'string' || !VALID_LIFECYCLES.has(raw.lifecycle)) {
    return { ok: false, health: { status: 'corrupted', reason: '设计头状态字段无效。' } }
  }
  if (typeof raw.title !== 'string' || !raw.title.trim()) {
    return { ok: false, health: { status: 'corrupted', reason: '设计头标题缺失。' } }
  }
  if (raw.description !== undefined && typeof raw.description !== 'string') {
    return { ok: false, health: { status: 'corrupted', reason: '设计头说明类型无效。' } }
  }
  if (!isNonNegativeSafeInt(raw.stepCount) || !isNonNegativeSafeInt(raw.inputCount)) {
    return { ok: false, health: { status: 'corrupted', reason: '设计头统计计数无效。' } }
  }
  if (!Array.isArray(raw.capabilityIds) || !raw.capabilityIds.every(c => typeof c === 'string')) {
    return { ok: false, health: { status: 'corrupted', reason: '设计头能力列表无效。' } }
  }
  if (typeof raw.contentDigest !== 'string' || !raw.contentDigest.startsWith('sha256_')) {
    return { ok: false, health: { status: 'corrupted', reason: '设计头内容摘要缺失或无效。' } }
  }
  if (typeof raw.compatibilityStatus !== 'string' || !VALID_COMPAT_STATUSES.has(raw.compatibilityStatus)) {
    return { ok: false, health: { status: 'corrupted', reason: '设计头兼容性状态无效。' } }
  }
  if (!isIsoDateString(raw.createdAt) || !isIsoDateString(raw.updatedAt)) {
    return { ok: false, health: { status: 'corrupted', reason: '设计头时间戳无效。' } }
  }

  return {
    ok: true,
    value: {
      kind: DESIGN_KIND,
      schemaVersion: DESIGN_SCHEMA_VERSION,
      scopeKey: raw.scopeKey,
      designId: raw.designId,
      headVersion: raw.headVersion,
      revision: raw.revision,
      lifecycle: raw.lifecycle as DesignLifecycle,
      title: raw.title,
      ...(typeof raw.description === 'string' && raw.description.trim() ? { description: raw.description } : {}),
      stepCount: raw.stepCount,
      inputCount: raw.inputCount,
      capabilityIds: [...raw.capabilityIds],
      contentDigest: raw.contentDigest,
      compatibilityStatus: raw.compatibilityStatus as DesignCompatibilityStatus,
      createdAt: raw.createdAt,
      updatedAt: raw.updatedAt,
    },
  }
}

export function decodeDesignVersion(
  raw: unknown,
): { ok: true; value: DesignVersion } | { ok: false; health: DesignRecordHealth } {
  if (!isPlainObject(raw)) {
    return { ok: false, health: { status: 'corrupted', reason: '设计版本记录不是有效对象。' } }
  }
  const keyErr = hasForbiddenKeysDeep(raw)
  if (keyErr) return { ok: false, health: { status: 'corrupted', reason: `设计版本包含非法结构：${keyErr}` } }
  const envErr = checkNoForbiddenEnvelopeFields(raw)
  if (envErr) return { ok: false, health: { status: 'corrupted', reason: envErr } }

  if (typeof raw.schemaVersion === 'number' && raw.schemaVersion !== DESIGN_SCHEMA_VERSION) {
    return {
      ok: false,
      health: {
        status: 'unsupported_schema',
        schemaVersion: raw.schemaVersion,
        reason: `当前客户端仅支持设计契约 v${DESIGN_SCHEMA_VERSION}，无法安全解析 v${raw.schemaVersion} 版本记录。`,
      },
    }
  }
  if (raw.schemaVersion !== DESIGN_SCHEMA_VERSION) {
    return { ok: false, health: { status: 'corrupted', reason: '设计版本 schemaVersion 无效。' } }
  }
  if (!isValidDesignScopeKey(raw.scopeKey)) {
    return { ok: false, health: { status: 'corrupted', reason: '设计版本作用域键无效。' } }
  }
  if (typeof raw.designId !== 'string' || !raw.designId.startsWith(DESIGN_ID_PREFIX)) {
    return { ok: false, health: { status: 'corrupted', reason: '设计版本 designId 无效。' } }
  }
  if (!isPositiveSafeInt(raw.version)) {
    return { ok: false, health: { status: 'corrupted', reason: '设计版本号无效。' } }
  }
  if (raw.parentVersion !== null && !isPositiveSafeInt(raw.parentVersion)) {
    return { ok: false, health: { status: 'corrupted', reason: '设计版本 parentVersion 无效。' } }
  }
  if (raw.restoredFromVersion !== undefined && !isPositiveSafeInt(raw.restoredFromVersion)) {
    return { ok: false, health: { status: 'corrupted', reason: '设计版本 restoredFromVersion 无效。' } }
  }
  if (typeof raw.intent !== 'string' || !VALID_INTENTS.has(raw.intent)) {
    return { ok: false, health: { status: 'corrupted', reason: '设计版本变更类型无效。' } }
  }
  if (!isIsoDateString(raw.createdAt)) {
    return { ok: false, health: { status: 'corrupted', reason: '设计版本时间戳无效。' } }
  }
  if (typeof raw.contentDigest !== 'string' || !raw.contentDigest.startsWith('sha256_')) {
    return { ok: false, health: { status: 'corrupted', reason: '设计版本内容摘要无效。' } }
  }
  if (
    !isPlainObject(raw.source) ||
    typeof raw.source.graphContentId !== 'string' ||
    typeof raw.source.catalogSignature !== 'string' ||
    typeof raw.source.rulesVersion !== 'string'
  ) {
    return { ok: false, health: { status: 'corrupted', reason: '设计版本来源信息缺失或损坏。' } }
  }
  const source: DesignSourceProvenance = {
    graphContentId: raw.source.graphContentId,
    catalogSignature: raw.source.catalogSignature,
    rulesVersion: raw.source.rulesVersion,
  }
  let verificationBasis: DesignVerificationBasis | undefined
  if (raw.verificationBasis !== undefined) {
    if (
      !isPlainObject(raw.verificationBasis) ||
      !isIsoDateString(raw.verificationBasis.verifiedAt) ||
      typeof raw.verificationBasis.graphContentId !== 'string' ||
      typeof raw.verificationBasis.catalogSignature !== 'string' ||
      typeof raw.verificationBasis.rulesVersion !== 'string'
    ) {
      return { ok: false, health: { status: 'corrupted', reason: '设计版本验证依据损坏。' } }
    }
    verificationBasis = {
      verifiedAt: raw.verificationBasis.verifiedAt,
      graphContentId: raw.verificationBasis.graphContentId,
      catalogSignature: raw.verificationBasis.catalogSignature,
      rulesVersion: raw.verificationBasis.rulesVersion,
    }
  }

  const decodedContent = decodeDesignContent(raw.content)
  if (!decodedContent.ok) {
    return { ok: false, health: { status: 'corrupted', reason: decodedContent.reason } }
  }

  // Verify content integrity against stored contentDigest
  const actualDigest = computeDesignContentDigest(decodedContent.value)
  if (actualDigest !== raw.contentDigest) {
    return { ok: false, health: { status: 'corrupted', reason: '设计版本内容摘要与正文不一致，记录可能已损坏。' } }
  }

  return {
    ok: true,
    value: {
      schemaVersion: DESIGN_SCHEMA_VERSION,
      scopeKey: raw.scopeKey,
      designId: raw.designId,
      version: raw.version,
      parentVersion: raw.parentVersion,
      ...(raw.restoredFromVersion !== undefined ? { restoredFromVersion: raw.restoredFromVersion } : {}),
      intent: raw.intent as DesignVersionIntent,
      createdAt: raw.createdAt,
      contentDigest: raw.contentDigest,
      source,
      ...(verificationBasis ? { verificationBasis } : {}),
      content: decodedContent.value,
    },
  }
}

export function decodeDesignReceipt(
  raw: unknown,
): { ok: true; value: DesignReceipt } | { ok: false; reason: string } {
  if (!isPlainObject(raw)) return { ok: false, reason: '回执记录不是有效对象。' }
  if (raw.schemaVersion !== DESIGN_SCHEMA_VERSION) return { ok: false, reason: '回执版本不支持。' }
  if (!isValidDesignScopeKey(raw.scopeKey)) return { ok: false, reason: '回执作用域无效。' }
  if (typeof raw.operationId !== 'string' || !raw.operationId.startsWith(DESIGN_OP_ID_PREFIX)) {
    return { ok: false, reason: '回执 operationId 无效。' }
  }
  if (typeof raw.requestDigest !== 'string' || !raw.requestDigest.startsWith('sha256_')) {
    return { ok: false, reason: '回执 requestDigest 无效。' }
  }
  if (typeof raw.designId !== 'string' || !raw.designId.startsWith(DESIGN_ID_PREFIX)) {
    return { ok: false, reason: '回执 designId 无效。' }
  }
  if (!isPositiveSafeInt(raw.headVersion) || !isPositiveSafeInt(raw.revision)) {
    return { ok: false, reason: '回执版本指针无效。' }
  }
  if (raw.status !== 'committed' && raw.status !== 'unchanged') {
    return { ok: false, reason: '回执状态无效。' }
  }
  if (!isIsoDateString(raw.committedAt)) {
    return { ok: false, reason: '回执时间戳无效。' }
  }
  return {
    ok: true,
    value: {
      schemaVersion: DESIGN_SCHEMA_VERSION,
      scopeKey: raw.scopeKey,
      operationId: raw.operationId,
      operationKind: raw.operationKind as DesignReceipt['operationKind'],
      requestDigest: raw.requestDigest,
      designId: raw.designId,
      headVersion: raw.headVersion,
      revision: raw.revision,
      ...(typeof raw.contentDigest === 'string' ? { contentDigest: raw.contentDigest } : {}),
      status: raw.status,
      committedAt: raw.committedAt,
    },
  }
}

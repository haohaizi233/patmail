// Pure Phase 15.0 ApprovalArtifactV1 builder & strict structural validator.
// Never silently strips business literals while reusing planDigest.

import type { DesignContentV1 } from '../designs/contracts'
import { computeEnterpriseDomainDigest, ENTERPRISE_FORBIDDEN_KEYS } from './canonical'
import {
  ENTERPRISE_ARTIFACT_KIND,
  ID_ARTIFACT_RE,
  type ApprovalArtifactV1,
  type ArtifactBindingV1,
  type ArtifactInputSpecV1,
  type ArtifactStepSpecV1,
} from './contracts'

const INPUT_ID_RE = /^inp_[a-zA-Z0-9_-]{1,64}$/
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/
const STEP_ID_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/
const CAP_ID_RE = /^[a-z][a-z0-9.-]{2,64}$/
const OUTPUT_PATH_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const VALID_INPUT_TYPES = new Set<string>(['string', 'number', 'integer', 'boolean', 'array', 'object', 'enum'])
const VALID_CONST_KINDS = new Set<string>(['field_identifier', 'enum_token'])

const SENSITIVE_RE_LIST: readonly RegExp[] = [
  /bearer\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/,
  /(?<![0-9A-Za-z])1[3-9]\d{9}(?![0-9A-Za-z])/,
  /[A-Za-z]:\\/,
  /https?:\/\/[^\s?#]+\?/,
]

const CAPABILITY_OUTPUTS: Readonly<Record<string, ReadonlySet<string>>> = {
  'file.parse-table@1': new Set(['records', 'total']),
  'data.filter-records@1': new Set(['records', 'matchedCount']),
  'data.deduplicate-records@1': new Set(['records', 'removedCount']),
  'manual.confirm@1': new Set(['confirmed']),
  'easy.query-records@1': new Set(['records', 'total']),
  'excel.export-sheet@1': new Set(['artifactId', 'rowCount', 'filename']),
}

function hasExactKeys(obj: Record<string, unknown>, allowed: readonly string[]): boolean {
  const allowedSet = new Set(allowed)
  return Object.keys(obj).every(k => allowedSet.has(k))
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value) as object | null
  return proto === Object.prototype || proto === null
}

function hasSensitive(text: string): boolean {
  return SENSITIVE_RE_LIST.some(re => re.test(text))
}

export type ArtifactValidationResult =
  | { readonly ok: true; readonly artifact: ApprovalArtifactV1; readonly artifactDigest: string }
  | { readonly ok: false; readonly reason: string }

export function validateApprovalArtifact(raw: unknown): ArtifactValidationResult {
  if (!isPlainRecord(raw)) return { ok: false, reason: 'artifact_not_object' }
  const requiredTop = [
    'schemaVersion',
    'kind',
    'artifactId',
    'graphContentId',
    'catalogSignature',
    'rulesVersion',
    'inputs',
    'steps',
  ]
  if (!hasExactKeys(raw, requiredTop)) return { ok: false, reason: 'artifact_unexpected_keys' }
  if (raw.schemaVersion !== 1 || raw.kind !== ENTERPRISE_ARTIFACT_KIND) {
    return { ok: false, reason: 'artifact_kind_or_version_invalid' }
  }
  if (typeof raw.artifactId !== 'string' || !ID_ARTIFACT_RE.test(raw.artifactId)) {
    return { ok: false, reason: 'artifact_id_invalid' }
  }
  if (typeof raw.graphContentId !== 'string' || raw.graphContentId.length < 4 || raw.graphContentId.length > 128 || hasSensitive(raw.graphContentId)) {
    return { ok: false, reason: 'artifact_graph_id_invalid' }
  }
  if (typeof raw.catalogSignature !== 'string' || raw.catalogSignature.length < 4 || raw.catalogSignature.length > 4096) {
    return { ok: false, reason: 'artifact_catalog_sig_invalid' }
  }
  if (typeof raw.rulesVersion !== 'string' || raw.rulesVersion.length < 1 || raw.rulesVersion.length > 64 || hasSensitive(raw.rulesVersion)) {
    return { ok: false, reason: 'artifact_rules_version_invalid' }
  }
  if (!Array.isArray(raw.inputs) || raw.inputs.length > 32) {
    return { ok: false, reason: 'artifact_inputs_invalid' }
  }
  if (!Array.isArray(raw.steps) || raw.steps.length < 1 || raw.steps.length > 32) {
    return { ok: false, reason: 'artifact_steps_invalid' }
  }

  const inputs: ArtifactInputSpecV1[] = []
  const inputsById = new Map<string, ArtifactInputSpecV1>()
  const seenNames = new Set<string>()
  for (const item of raw.inputs) {
    if (!isPlainRecord(item) || !hasExactKeys(item, ['inputId', 'name', 'type', 'required'])) {
      return { ok: false, reason: 'artifact_input_shape_invalid' }
    }
    if (typeof item.inputId !== 'string' || !INPUT_ID_RE.test(item.inputId)) return { ok: false, reason: 'input_id_invalid' }
    if (typeof item.name !== 'string' || !IDENT_RE.test(item.name) || hasSensitive(item.name)) return { ok: false, reason: 'input_name_invalid' }
    if (typeof item.type !== 'string' || !VALID_INPUT_TYPES.has(item.type)) return { ok: false, reason: 'input_type_invalid' }
    if (typeof item.required !== 'boolean') return { ok: false, reason: 'input_required_invalid' }
    if (inputsById.has(item.inputId) || seenNames.has(item.name)) return { ok: false, reason: 'duplicate_input' }
    const spec: ArtifactInputSpecV1 = {
      inputId: item.inputId,
      name: item.name,
      type: item.type as ArtifactInputSpecV1['type'],
      required: item.required,
    }
    inputs.push(spec)
    inputsById.set(spec.inputId, spec)
    seenNames.add(spec.name)
  }

  const steps: ArtifactStepSpecV1[] = []
  const seenSteps = new Map<string, ArtifactStepSpecV1>()
  for (const s of raw.steps) {
    if (!isPlainRecord(s) || !hasExactKeys(s, ['stepId', 'capabilityId', 'capabilityVersion', 'bindings'])) {
      return { ok: false, reason: 'artifact_step_shape_invalid' }
    }
    if (typeof s.stepId !== 'string' || !STEP_ID_RE.test(s.stepId)) return { ok: false, reason: 'step_id_invalid' }
    if (seenSteps.has(s.stepId)) return { ok: false, reason: 'duplicate_step_id' }
    if (typeof s.capabilityId !== 'string' || !CAP_ID_RE.test(s.capabilityId)) return { ok: false, reason: 'cap_id_invalid' }
    if (typeof s.capabilityVersion !== 'number' || !Number.isInteger(s.capabilityVersion) || s.capabilityVersion < 1 || s.capabilityVersion > 100) {
      return { ok: false, reason: 'cap_version_invalid' }
    }
    if (!isPlainRecord(s.bindings) || Object.keys(s.bindings).length > 32) return { ok: false, reason: 'step_bindings_invalid' }

    const bindings: Record<string, ArtifactBindingV1> = {}
    for (const [k, b] of Object.entries(s.bindings)) {
      if (ENTERPRISE_FORBIDDEN_KEYS.has(k) || !IDENT_RE.test(k) || !isPlainRecord(b)) {
        return { ok: false, reason: 'binding_invalid' }
      }
      if (b.source === 'input') {
        if (!hasExactKeys(b, ['source', 'inputId', 'name'])) return { ok: false, reason: 'input_binding_keys_invalid' }
        if (typeof b.inputId !== 'string' || typeof b.name !== 'string') return { ok: false, reason: 'input_binding_type_invalid' }
        const decl = inputsById.get(b.inputId)
        if (!decl || decl.name !== b.name) return { ok: false, reason: 'input_binding_mismatch' }
        bindings[k] = { source: 'input', inputId: b.inputId, name: b.name }
      } else if (b.source === 'step') {
        if (!hasExactKeys(b, ['source', 'stepId', 'path'])) return { ok: false, reason: 'step_binding_keys_invalid' }
        if (typeof b.stepId !== 'string' || typeof b.path !== 'string' || !OUTPUT_PATH_RE.test(b.path)) {
          return { ok: false, reason: 'step_binding_type_invalid' }
        }
        const upstream = seenSteps.get(b.stepId)
        if (!upstream) return { ok: false, reason: 'cyclic_or_dangling_step_ref' }
        const outs = CAPABILITY_OUTPUTS[`${upstream.capabilityId}@${upstream.capabilityVersion}`]
        if (outs && !outs.has(b.path)) return { ok: false, reason: 'invalid_output_path' }
        bindings[k] = { source: 'step', stepId: b.stepId, path: b.path }
      } else if (b.source === 'const') {
        if (!hasExactKeys(b, ['source', 'valueKind', 'token'])) return { ok: false, reason: 'const_binding_keys_invalid' }
        if (typeof b.valueKind !== 'string' || !VALID_CONST_KINDS.has(b.valueKind)) return { ok: false, reason: 'const_kind_invalid' }
        if (typeof b.token !== 'string' || ENTERPRISE_FORBIDDEN_KEYS.has(b.token) || hasSensitive(b.token) || !IDENT_RE.test(b.token)) {
          return { ok: false, reason: 'invalid_const_token' }
        }
        bindings[k] = {
          source: 'const',
          valueKind: b.valueKind as 'field_identifier' | 'enum_token',
          token: b.token,
        }
      } else {
        return { ok: false, reason: 'unknown_binding_source' }
      }
    }
    const stepSpec: ArtifactStepSpecV1 = {
      stepId: s.stepId,
      capabilityId: s.capabilityId,
      capabilityVersion: s.capabilityVersion,
      bindings,
    }
    steps.push(stepSpec)
    seenSteps.set(stepSpec.stepId, stepSpec)
  }

  const artifact: ApprovalArtifactV1 = {
    schemaVersion: 1,
    kind: ENTERPRISE_ARTIFACT_KIND,
    artifactId: raw.artifactId,
    graphContentId: raw.graphContentId,
    catalogSignature: raw.catalogSignature,
    rulesVersion: raw.rulesVersion,
    inputs,
    steps,
  }
  const artifactDigest = computeEnterpriseDomainDigest('ec-artifact', artifact)
  return { ok: true, artifact, artifactDigest }
}

export function buildApprovalArtifactFromDesign(
  content: DesignContentV1,
  provenance: {
    readonly artifactId: string
    readonly graphContentId: string
    readonly catalogSignature: string
    readonly rulesVersion: string
  },
): ArtifactValidationResult {
  const inputs: ArtifactInputSpecV1[] = []
  const inputIdMap = new Map<string, string>()
  for (const inp of content.inputs) {
    if (!VALID_INPUT_TYPES.has(inp.type)) {
      return { ok: false, reason: `unsupported_input_type_for_server_artifact:${inp.type}` }
    }
    const mappedId = inp.inputId.startsWith('inp_') ? inp.inputId : `inp_${inp.inputId.replace(/^di_/, '')}`
    inputIdMap.set(inp.inputId, mappedId)
    inputs.push({
      inputId: mappedId,
      name: inp.name,
      type: inp.type as ArtifactInputSpecV1['type'],
      required: inp.required,
    })
  }
  const steps: ArtifactStepSpecV1[] = []
  for (const step of content.steps) {
    const bindings: Record<string, ArtifactBindingV1> = {}
    for (const [k, b] of Object.entries(step.bindings)) {
      if (b.source === 'input') {
        bindings[k] = { source: 'input', inputId: inputIdMap.get(b.inputId) ?? b.inputId, name: b.name }
      } else if (b.source === 'step') {
        bindings[k] = { source: 'step', stepId: b.stepId, path: b.path }
      } else if (b.source === 'const') {
        if (typeof b.value !== 'string' || !IDENT_RE.test(b.value) || hasSensitive(b.value)) {
          return { ok: false, reason: `non_token_const_cannot_enter_server_artifact:${step.stepId}.${k}` }
        }
        bindings[k] = {
          source: 'const',
          valueKind: k === 'field' || k === 'keyField' ? 'field_identifier' : 'enum_token',
          token: b.value,
        }
      }
    }
    steps.push({
      stepId: step.stepId,
      capabilityId: step.capabilityId,
      capabilityVersion: step.capabilityVersion,
      bindings,
    })
  }
  return validateApprovalArtifact({
    schemaVersion: 1,
    kind: ENTERPRISE_ARTIFACT_KIND,
    artifactId: provenance.artifactId,
    graphContentId: provenance.graphContentId,
    catalogSignature: provenance.catalogSignature,
    rulesVersion: provenance.rulesVersion,
    inputs,
    steps,
  })
}

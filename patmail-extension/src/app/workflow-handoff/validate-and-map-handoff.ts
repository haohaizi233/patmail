// Strict Phase 14.6-R2 Handoff validator, mapper, semantic equivalence checker,
// and in-memory temporary draft helpers.
// Ignores ALL upstream self-claims (readiness/summary/executionAllowed/saved/etc.)
// and re-resolves capabilities from the authoritative CAPABILITY_DEFINITIONS registry.

import { buildCapabilityCatalog, bareCapabilityId } from '../../knowledge-ocean/composition/catalog-adapter'
import {
  HANDOFF_LIMITS,
  HANDOFF_SCHEMA_VERSION,
  buildHandoffReview,
  isSafeHandoffConstValue,
  measureSerializedJsonUtf8Bytes,
  type HandoffFieldEvidenceEntry,
  type HandoffInputSpec,
  type HandoffProposal,
  type HandoffReviewItem,
  type HandoffReviewSummary,
} from '../../knowledge-ocean/composition/handoff-proposal'
import type {
  BrokenBindingRef,
  CapabilityCatalogIndex,
  DraftInputDeclaration,
  DraftSnapshot,
  DraftStep,
  PreviewAssessmentState,
} from '../../knowledge-ocean/composition/types'
import { compileWorkflowDefinition } from '../../workflow/capabilities/compiler'
import { CAPABILITY_DEFINITIONS } from '../../workflow/capabilities/registry'
import type {
  CompiledWorkflowPlan,
  ParameterBinding,
  ParameterType,
  WorkflowInputSpec,
} from '../../workflow/capabilities/types'
import { RESERVED_TOOL_IDS, isSystemWorkflow, type WorkflowDefinition, type WorkflowStep } from '../../workflow/catalog'

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const INPUT_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/
const MAX_RAW_PROPOSAL_DEPTH = 12

export const VALID_PARAMETER_TYPES: ReadonlySet<string> = new Set<string>([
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

export type HandoffStepOrigin = 'source' | 'local'

export interface HandoffBrokenBindingRef {
  previousStepId: string
  previousStepTitle: string
  previousPath: string
  previousSourceStepId: string | null
  wasRequired: boolean
  reason: 'upstream_removed'
}

export interface HandoffRemovedStepTombstone {
  editorStepId: string
  sourceStepId: string | null
  capabilityId: string
  title: string
  removedAtRevision: number
}

export interface HandoffSemanticEquivalenceResult {
  ok: boolean
  mismatches: string[]
}

export interface HandoffMappedSession {
  tempWorkflowId: string
  proposalId: string
  contentDigest: string
  graphContentId: string
  scopeToken: string
  sourceRevision: number
  sessionRevision: number
  nextStepSeq: number
  issuedStepIds: readonly string[]
  localStepIds: readonly string[]
  stepOriginById: Readonly<Record<string, HandoffStepOrigin>>
  removedStepTombstones: Readonly<Record<string, HandoffRemovedStepTombstone>>
  brokenBindingsByStepId: Readonly<Record<string, Readonly<Record<string, HandoffBrokenBindingRef>>>>
  declaredOutputItemFieldsByStepId: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>
  catalogSignature: string
  rulesVersion: string
  initialSelectedEditorStepId: string
  workflow: WorkflowDefinition
  inputs: HandoffInputSpec[]
  sourceToEditorStepId: Record<string, string>
  editorToSourceStepId: Record<string, string>
  assessmentState: PreviewAssessmentState
  review: HandoffReviewSummary
  blockingItems: HandoffReviewItem[]
  reviewItems: HandoffReviewItem[]
  fieldEvidence: HandoffFieldEvidenceEntry[]
  compilerPlan: CompiledWorkflowPlan
  equivalence: HandoffSemanticEquivalenceResult
  executionAllowed: false
  saved: false
  isTemporary: true
}

export type ValidateAndMapHandoffResult =
  | {
      ok: true
      session: HandoffMappedSession
    }
  | {
      ok: false
      errorCode: string
      message: string
      blockingItems: HandoffReviewItem[]
    }

let tempWorkflowSeq = 0

function nextTempWorkflowId(seed?: number, existingWorkflowIds?: ReadonlySet<string>): string {
  tempWorkflowSeq += 1
  const n = seed !== undefined ? `${seed}-${tempWorkflowSeq}` : `${tempWorkflowSeq}`
  let candidate = `ko-temp-${n}`
  while (
    isSystemWorkflow({ id: candidate }) ||
    RESERVED_TOOL_IDS.has(candidate) ||
    existingWorkflowIds?.has(candidate)
  ) {
    tempWorkflowSeq += 1
    candidate = `ko-temp-safe-${tempWorkflowSeq}`
  }
  return candidate
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function inspectRawProposalSafety(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet(),
): { ok: true } | { ok: false; code: 'HANDOFF_FORBIDDEN_KEY' | 'HANDOFF_MAX_DEPTH_EXCEEDED' | 'HANDOFF_UNSERIALIZABLE'; message: string } {
  if (value === null || typeof value !== 'object') return { ok: true }
  if (depth > MAX_RAW_PROPOSAL_DEPTH) {
    return {
      ok: false,
      code: 'HANDOFF_MAX_DEPTH_EXCEEDED',
      message: `交接提案嵌套深度超过上限（${MAX_RAW_PROPOSAL_DEPTH}）。`,
    }
  }
  const objRef = value
  if (seen.has(objRef)) {
    return {
      ok: false,
      code: 'HANDOFF_UNSERIALIZABLE',
      message: '交接提案包含循环引用，无法安全校验。',
    }
  }
  seen.add(objRef)
  try {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        const res = inspectRawProposalSafety(value[i], depth + 1, seen)
        if (!res.ok) return res
      }
      return { ok: true }
    }
    const obj = value as Record<string, unknown>
    for (const key of Object.getOwnPropertyNames(obj)) {
      if (FORBIDDEN_KEYS.has(key)) {
        return {
          ok: false,
          code: 'HANDOFF_FORBIDDEN_KEY',
          message: '交接提案包含禁止的原型链键（__proto__/constructor/prototype）。',
        }
      }
      const res = inspectRawProposalSafety(obj[key], depth + 1, seen)
      if (!res.ok) return res
    }
    return { ok: true }
  } finally {
    seen.delete(objRef)
  }
}

export function cloneDeclaredOutputFieldsMap(
  map: Readonly<Record<string, readonly string[]>> | undefined,
): Record<string, readonly string[]> | undefined {
  if (!map) return undefined
  const entries = Object.entries(map)
  if (entries.length === 0) return undefined
  const out: Record<string, readonly string[]> = {}
  for (const [k, arr] of entries) {
    out[k] = [...arr]
  }
  return out
}

function canonicalizeDeclaredOutputFields(
  map: Readonly<Record<string, readonly string[]>> | undefined,
): string {
  if (!map) return ''
  const entries = Object.entries(map)
    .map(([k, arr]) => `${k}=[${[...arr].sort().join(',')}]`)
    .sort()
  return entries.join(';')
}

export function cloneDeclaredOutputFieldsByStepId(
  source: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>,
): Record<string, Record<string, readonly string[]>> {
  const out: Record<string, Record<string, readonly string[]>> = {}
  for (const [stepId, fieldsByOut] of Object.entries(source)) {
    const cloned = cloneDeclaredOutputFieldsMap(fieldsByOut)
    if (cloned) out[stepId] = cloned
  }
  return out
}

export function cloneBrokenBindingsByStepId(
  source: Readonly<Record<string, Readonly<Record<string, HandoffBrokenBindingRef>>>>,
): Record<string, Record<string, HandoffBrokenBindingRef>> {
  const out: Record<string, Record<string, HandoffBrokenBindingRef>> = {}
  for (const [stepId, map] of Object.entries(source)) {
    const entries = Object.entries(map)
    if (entries.length === 0) continue
    out[stepId] = Object.fromEntries(entries.map(([k, v]) => [k, { ...v }]))
  }
  return out
}

export function projectWorkflowInputsFromEvidence(inputs: readonly HandoffInputSpec[]): WorkflowInputSpec[] {
  return inputs.map(inp => ({
    name: inp.name,
    label: inp.label,
    type: inp.type,
    required: Boolean(inp.required),
  }))
}

export function isValidHandoffInputName(name: string): { ok: true; name: string } | { ok: false; message: string } {
  const trimmed = name.trim()
  if (!trimmed) return { ok: false, message: '输入符号名不能为空。' }
  if (FORBIDDEN_KEYS.has(trimmed)) return { ok: false, message: `禁止使用输入符号名：${trimmed}` }
  if (!INPUT_NAME_PATTERN.test(trimmed)) {
    return { ok: false, message: `输入符号名「${trimmed}」格式不合法，仅允许字母、数字、下划线、点或短横线。` }
  }
  return { ok: true, name: trimmed }
}

function canonicalBinding(
  binding: ParameterBinding,
  stepIdMap?: Readonly<Record<string, string>>,
): string {
  if (binding.source === 'step') {
    const mapped = stepIdMap ? (stepIdMap[binding.stepId] ?? binding.stepId) : binding.stepId
    return `step:${mapped}#${binding.path}`
  }
  if (binding.source === 'input') return `input:${binding.name}`
  if (binding.source === 'const') return `const:${JSON.stringify(binding.value)}`
  return `unsupported:${(binding as { source?: string }).source ?? 'unknown'}`
}

export function verifyHandoffSemanticEquivalence(
  proposal: HandoffProposal,
  workflow: WorkflowDefinition,
  sourceToEditorStepId: Readonly<Record<string, string>>,
  editorToSourceStepId: Readonly<Record<string, string>>,
  sessionInputs?: readonly HandoffInputSpec[],
  declaredOutputItemFieldsByStepId?: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>,
): HandoffSemanticEquivalenceResult {
  const mismatches: string[] = []

  // 1. Strict bijection check
  const srcKeys = Object.keys(sourceToEditorStepId)
  const edKeys = Object.keys(editorToSourceStepId)
  if (srcKeys.length !== proposal.steps.length || edKeys.length !== proposal.steps.length) {
    mismatches.push(
      `step_id_bijection_size_mismatch: proposal=${proposal.steps.length} src=${srcKeys.length} ed=${edKeys.length}`,
    )
  }
  for (const srcId of srcKeys) {
    const edId = sourceToEditorStepId[srcId]
    if (editorToSourceStepId[edId] !== srcId) {
      mismatches.push(`step_id_bijection_broken: ${srcId} <-> ${edId}`)
    }
  }

  // 2. Inputs equality (including itemFields & itemFieldsComplete when provided)
  const wfInputs = workflow.inputs ?? []
  if (wfInputs.length !== proposal.inputs.length) {
    mismatches.push(`inputs_count_mismatch: proposal=${proposal.inputs.length} workflow=${wfInputs.length}`)
  } else {
    for (let i = 0; i < proposal.inputs.length; i += 1) {
      const pi = proposal.inputs[i]
      const wi = wfInputs[i]
      if (pi.name !== wi.name || pi.type !== wi.type || Boolean(pi.required) !== Boolean(wi.required)) {
        mismatches.push(`input_mismatch_at_${i}: ${pi.name}:${pi.type} vs ${wi.name}:${wi.type}`)
      }
      if (sessionInputs) {
        const si = sessionInputs[i]
        const pFields = [...(pi.itemFields ?? [])].sort().join(',')
        const sFields = [...(si?.itemFields ?? [])].sort().join(',')
        if (!si || pFields !== sFields) {
          mismatches.push(`input_item_fields_mismatch_at_${i}: [${pFields}] vs [${sFields}]`)
        }
        if (Boolean(pi.itemFieldsComplete) !== Boolean(si?.itemFieldsComplete)) {
          mismatches.push(
            `input_completeness_mismatch_at_${i}: ${String(pi.itemFieldsComplete)} vs ${String(si?.itemFieldsComplete)}`,
          )
        }
      }
    }
  }

  // 3. Steps order, capabilityId, version, bindings, and declared output fields mapping
  if (workflow.steps.length !== proposal.steps.length) {
    mismatches.push(`steps_count_mismatch: proposal=${proposal.steps.length} workflow=${workflow.steps.length}`)
    return { ok: false, mismatches }
  }

  for (let i = 0; i < proposal.steps.length; i += 1) {
    const ps = proposal.steps[i]
    const ws = workflow.steps[i]
    const expectedEditorId = sourceToEditorStepId[ps.sourceStepId]
    if (ws.id !== expectedEditorId) {
      mismatches.push(`step_order_or_id_mismatch_at_${i}: expected=${expectedEditorId} actual=${ws.id}`)
    }
    if (bareCapabilityId(ws.capabilityId ?? '') !== bareCapabilityId(ps.capabilityId)) {
      mismatches.push(`capability_id_mismatch_at_${i}: ${ps.capabilityId} vs ${ws.capabilityId}`)
    }
    if (ws.capabilityVersion !== ps.capabilityVersion) {
      mismatches.push(`capability_version_mismatch_at_${i}: ${ps.capabilityVersion} vs ${ws.capabilityVersion}`)
    }

    if (declaredOutputItemFieldsByStepId) {
      const pOut = canonicalizeDeclaredOutputFields(ps.declaredOutputItemFields)
      const sOut = canonicalizeDeclaredOutputFields(declaredOutputItemFieldsByStepId[ws.id])
      if (pOut !== sOut) {
        mismatches.push(`declared_output_fields_mismatch_at_${i}: expected=${pOut} actual=${sOut}`)
      }
    }

    const pBindings = ps.bindings ?? {}
    const wBindings = ws.bindings ?? {}
    const pKeys = Object.keys(pBindings).sort()
    const wKeys = Object.keys(wBindings).sort()
    if (pKeys.length !== wKeys.length || pKeys.some((k, idx) => k !== wKeys[idx])) {
      mismatches.push(`binding_keys_mismatch_at_${i}: [${pKeys.join(',')}] vs [${wKeys.join(',')}]`)
      continue
    }
    for (const k of pKeys) {
      const pSig = canonicalBinding(pBindings[k], sourceToEditorStepId)
      const wSig = canonicalBinding(wBindings[k])
      if (pSig !== wSig) {
        mismatches.push(`binding_value_mismatch_at_${i}.${k}: expected=${pSig} actual=${wSig}`)
      }
    }
  }

  return { ok: mismatches.length === 0, mismatches }
}

export function getAuthoritativeCatalog(catalogOverride?: CapabilityCatalogIndex): CapabilityCatalogIndex {
  return (
    catalogOverride ??
    buildCapabilityCatalog({
      capabilities: CAPABILITY_DEFINITIONS,
    })
  )
}

function toDraftSnapshotFromWorkflow(
  workflow: WorkflowDefinition,
  inputSpecs: readonly HandoffInputSpec[],
  declaredOutputItemFieldsByStepId?: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>,
  brokenBindingsByStepId?: Readonly<Record<string, Readonly<Record<string, HandoffBrokenBindingRef>>>>,
): DraftSnapshot {
  const inputs: DraftInputDeclaration[] = inputSpecs.map(inp => ({
    name: inp.name,
    label: inp.label,
    type: inp.type,
    required: Boolean(inp.required),
    ...(inp.itemFields ? { itemFields: [...inp.itemFields] } : {}),
    ...(inp.itemFieldsComplete !== undefined ? { itemFieldsComplete: inp.itemFieldsComplete } : {}),
  }))

  const steps: DraftStep[] = workflow.steps.map(ws => {
    const declaredOutputItemFields = cloneDeclaredOutputFieldsMap(declaredOutputItemFieldsByStepId?.[ws.id])
    const rawBroken = brokenBindingsByStepId?.[ws.id]
    const brokenBindings: Record<string, BrokenBindingRef> | undefined =
      rawBroken && Object.keys(rawBroken).length > 0
        ? Object.fromEntries(
            Object.entries(rawBroken).map(([k, ref]) => [
              k,
              {
                previousStepId: ref.previousStepId,
                previousStepTitle: ref.previousStepTitle,
                previousPath: ref.previousPath,
                reason: ref.reason,
              },
            ]),
          )
        : undefined
    return {
      stepId: ws.id,
      capabilityId: bareCapabilityId(ws.capabilityId ?? ''),
      capabilityVersion: ws.capabilityVersion ?? 1,
      title: ws.title,
      bindings: Object.fromEntries(
        Object.entries(ws.bindings ?? {}).map(([k, b]) => [
          k,
          b.source === 'const' ? { source: 'const', value: b.value } : { ...b },
        ]),
      ),
      ...(declaredOutputItemFields ? { declaredOutputItemFields } : {}),
      ...(brokenBindings ? { brokenBindings } : {}),
    }
  })

  return {
    inputs,
    variables: [],
    steps,
  }
}

export function validateAndMapHandoff(
  rawProposal: unknown,
  options: {
    expectedScopeToken: string
    expectedGraphContentId?: string
    expectedSourceRevision?: number
    expectedCatalogSignature?: string
    expectedRulesVersion?: string
    expectedContentDigest?: string
    existingWorkflowIds?: ReadonlySet<string>
    catalogIndex?: CapabilityCatalogIndex
    requireHumanConfirmed?: boolean
    humanConfirmed?: boolean
  },
): ValidateAndMapHandoffResult {
  const reject = (errorCode: string, message: string, blockingItems: HandoffReviewItem[] = []): ValidateAndMapHandoffResult => ({
    ok: false,
    errorCode,
    message,
    blockingItems:
      blockingItems.length > 0
        ? blockingItems
        : [
            {
              id: `${errorCode}:global:none:0`,
              code: errorCode,
              severity: 'blocking',
              message,
            },
          ],
  })

  if (options.requireHumanConfirmed && !options.humanConfirmed) {
    return reject('HANDOFF_HUMAN_CONFIRM_REQUIRED', '请先勾选人工确认后再打开临时草稿。')
  }

  if (!isPlainObject(rawProposal)) {
    return reject('HANDOFF_INVALID_ENVELOPE', '交接提案不是有效的对象。')
  }

  // Raw UTF-8 byte size check FIRST on the unstripped payload (never leaks payload text)
  const sizeCheck = measureSerializedJsonUtf8Bytes(rawProposal)
  if (!sizeCheck.ok) {
    return reject('HANDOFF_UNSERIALIZABLE', sizeCheck.reason)
  }
  if (sizeCheck.bytes > HANDOFF_LIMITS.maxBytes) {
    return reject(
      'HANDOFF_SIZE_LIMIT_EXCEEDED',
      `交接提案体积（${sizeCheck.bytes} bytes）超过上限（${HANDOFF_LIMITS.maxBytes} bytes）。`,
    )
  }

  // Raw prototype-pollution key & explicit max-depth check BEFORE reading nested fields
  const safety = inspectRawProposalSafety(rawProposal)
  if (!safety.ok) {
    return reject(safety.code, safety.message)
  }

  if (typeof rawProposal.schemaVersion !== 'string' || rawProposal.schemaVersion !== HANDOFF_SCHEMA_VERSION) {
    return reject(
      'HANDOFF_UNSUPPORTED_VERSION',
      `不支持的交接提案版本：${typeof rawProposal.schemaVersion === 'string' ? rawProposal.schemaVersion : '无效'}（仅支持 ${HANDOFF_SCHEMA_VERSION}）。`,
    )
  }

  const scopeToken = typeof rawProposal.scopeToken === 'string' ? rawProposal.scopeToken.trim() : ''
  if (!scopeToken || scopeToken !== options.expectedScopeToken) {
    return reject('HANDOFF_STALE_SCOPE', '交接提案所属会话或账号已失效，请重新发起检查。')
  }

  const catalogIndex = getAuthoritativeCatalog(options.catalogIndex)

  // Strict rulesVersion presence + type + exact match
  if (typeof rawProposal.rulesVersion !== 'string' || !rawProposal.rulesVersion.trim()) {
    return reject('HANDOFF_MISSING_RULES_VERSION', '交接提案缺少有效的规则版本（rulesVersion），请重新检查。')
  }
  const expectedRulesVersion = options.expectedRulesVersion ?? catalogIndex.rulesVersion
  if (rawProposal.rulesVersion !== catalogIndex.rulesVersion || rawProposal.rulesVersion !== expectedRulesVersion) {
    return reject('HANDOFF_RULES_VERSION_MISMATCH', '交接规则版本已变更或不匹配，请重新检查后再打开。')
  }

  // Strict catalogSignature presence + type + exact match
  if (typeof rawProposal.catalogSignature !== 'string' || !rawProposal.catalogSignature.trim()) {
    return reject('HANDOFF_MISSING_CATALOG_SIGNATURE', '交接提案缺少有效的能力目录签名（catalogSignature），请重新检查。')
  }
  const expectedCatalogSignature = options.expectedCatalogSignature ?? catalogIndex.registrySignature
  if (
    rawProposal.catalogSignature !== catalogIndex.registrySignature ||
    rawProposal.catalogSignature !== expectedCatalogSignature
  ) {
    return reject('HANDOFF_CATALOG_MISMATCH', '能力目录版本已变更，请重新打开检查抽屉核对。')
  }

  // Strict graphContentId handling (cannot omit when host expects a value)
  if (rawProposal.graphContentId !== undefined && typeof rawProposal.graphContentId !== 'string') {
    return reject('HANDOFF_INVALID_GRAPH_CONTENT_ID', '交接提案图谱标识（graphContentId）格式无效。')
  }
  const graphContentId = typeof rawProposal.graphContentId === 'string' ? rawProposal.graphContentId : ''
  if (options.expectedGraphContentId !== undefined) {
    if (typeof rawProposal.graphContentId !== 'string' || rawProposal.graphContentId !== options.expectedGraphContentId) {
      return reject('HANDOFF_GRAPH_CHANGED', '图谱快照已变更，请重新打开检查抽屉核对。')
    }
  }

  // Strict non-negative safe integer sourceRevision (NEVER fallback invalid values to 0)
  if (
    typeof rawProposal.sourceRevision !== 'number' ||
    !Number.isSafeInteger(rawProposal.sourceRevision) ||
    rawProposal.sourceRevision < 0
  ) {
    return reject('HANDOFF_INVALID_SOURCE_REVISION', '交接提案修订号（sourceRevision）必须是非负安全整数。')
  }
  const sourceRevision = rawProposal.sourceRevision
  if (options.expectedSourceRevision !== undefined) {
    if (!Number.isSafeInteger(options.expectedSourceRevision) || options.expectedSourceRevision < 0) {
      return reject('HANDOFF_INVALID_SOURCE_REVISION', '宿主修订号无效，已拒绝交接。')
    }
    if (sourceRevision !== options.expectedSourceRevision) {
      return reject('HANDOFF_STALE_REVISION', '预演草稿已更新，旧的确认已失效，请重新检查后再打开。')
    }
  }

  if (
    rawProposal.selectedSourceStepId !== undefined &&
    rawProposal.selectedSourceStepId !== null &&
    typeof rawProposal.selectedSourceStepId !== 'string'
  ) {
    return reject('HANDOFF_INVALID_ENVELOPE', '交接提案 selectedSourceStepId 类型无效。')
  }
  if (
    rawProposal.proposalId !== undefined &&
    (typeof rawProposal.proposalId !== 'string' || !rawProposal.proposalId.trim())
  ) {
    return reject('HANDOFF_INVALID_ENVELOPE', '交接提案 proposalId 格式无效。')
  }

  if (!Array.isArray(rawProposal.inputs) || !Array.isArray(rawProposal.steps)) {
    return reject('HANDOFF_INVALID_ENVELOPE', '交接提案缺少 inputs 或 steps 数组。')
  }
  if (rawProposal.steps.length === 0) {
    return reject('HANDOFF_EMPTY_STEPS', '预演草稿至少需要一个步骤才能打开临时编辑。')
  }
  if (rawProposal.steps.length > HANDOFF_LIMITS.maxSteps) {
    return reject(
      'HANDOFF_STEP_LIMIT_EXCEEDED',
      `步骤数量（${rawProposal.steps.length}）超过上限（${HANDOFF_LIMITS.maxSteps}）。`,
    )
  }
  if (rawProposal.inputs.length > HANDOFF_LIMITS.maxInputs) {
    return reject(
      'HANDOFF_INPUT_LIMIT_EXCEEDED',
      `输入数量（${rawProposal.inputs.length}）超过上限（${HANDOFF_LIMITS.maxInputs}）。`,
    )
  }

  // Strictly rebuild inputs rejecting invalid types (no silent coercion/filtering)
  const cleanInputs: HandoffInputSpec[] = []
  for (const rawInp of rawProposal.inputs) {
    if (!isPlainObject(rawInp)) {
      return reject('HANDOFF_INVALID_INPUT_DECLARATION', '输入声明结构无效。')
    }
    if (typeof rawInp.name !== 'string') {
      return reject('HANDOFF_INVALID_INPUT_DECLARATION', '输入声明 name 必须是字符串。')
    }
    const nameCheck = isValidHandoffInputName(rawInp.name)
    if (!nameCheck.ok) {
      return reject('HANDOFF_INVALID_INPUT_DECLARATION', nameCheck.message)
    }
    if (typeof rawInp.label !== 'string') {
      return reject('HANDOFF_INVALID_INPUT_DECLARATION', `输入声明「${nameCheck.name}」的 label 必须是字符串。`)
    }
    if (typeof rawInp.type !== 'string' || !VALID_PARAMETER_TYPES.has(rawInp.type)) {
      return reject(
        'HANDOFF_INVALID_INPUT_DECLARATION',
        `输入声明「${nameCheck.name}」类型无效：${typeof rawInp.type === 'string' ? rawInp.type : '非字符串'}`,
      )
    }
    if (typeof rawInp.required !== 'boolean') {
      return reject('HANDOFF_INVALID_INPUT_DECLARATION', `输入声明「${nameCheck.name}」的 required 必须是布尔值。`)
    }

    let itemFields: string[] | undefined
    if (rawInp.itemFields !== undefined) {
      if (!Array.isArray(rawInp.itemFields)) {
        return reject('HANDOFF_INVALID_INPUT_DECLARATION', `输入声明「${nameCheck.name}」的 itemFields 必须是数组。`)
      }
      if (rawInp.itemFields.length > HANDOFF_LIMITS.maxItemFields) {
        return reject(
          'HANDOFF_INVALID_INPUT_DECLARATION',
          `输入声明「${nameCheck.name}」字段数量超过上限（${HANDOFF_LIMITS.maxItemFields}）。`,
        )
      }
      itemFields = []
      for (const f of rawInp.itemFields) {
        if (typeof f !== 'string' || !f.trim() || f.length > HANDOFF_LIMITS.maxFieldNameLength || FORBIDDEN_KEYS.has(f)) {
          return reject('HANDOFF_INVALID_INPUT_DECLARATION', `输入声明「${nameCheck.name}」包含无效字段名。`)
        }
        itemFields.push(f)
      }
    }

    if (rawInp.itemFieldsComplete !== undefined && typeof rawInp.itemFieldsComplete !== 'boolean') {
      return reject(
        'HANDOFF_INVALID_INPUT_DECLARATION',
        `输入声明「${nameCheck.name}」的 itemFieldsComplete 必须是布尔值。`,
      )
    }

    cleanInputs.push({
      name: nameCheck.name,
      label: rawInp.label,
      type: rawInp.type as ParameterType,
      required: rawInp.required,
      ...(itemFields ? { itemFields } : {}),
      ...(rawInp.itemFieldsComplete !== undefined ? { itemFieldsComplete: rawInp.itemFieldsComplete } : {}),
    })
  }

  // Strictly rebuild steps ignoring upstream self-claims
  const cleanSteps: DraftStep[] = []
  const seenSourceStepIds = new Set<string>()
  for (const rawStep of rawProposal.steps) {
    if (!isPlainObject(rawStep)) {
      return reject('HANDOFF_INVALID_STEP', '步骤结构无效。')
    }
    const sourceStepId = typeof rawStep.sourceStepId === 'string' ? rawStep.sourceStepId.trim() : ''
    const capabilityId = typeof rawStep.capabilityId === 'string' ? bareCapabilityId(rawStep.capabilityId) : ''
    const capabilityVersion =
      typeof rawStep.capabilityVersion === 'number' ? rawStep.capabilityVersion : Number.NaN
    const title = typeof rawStep.title === 'string' ? rawStep.title : capabilityId
    if (!sourceStepId) {
      return reject('HANDOFF_INVALID_STEP', '步骤缺少有效的 sourceStepId。')
    }
    if (seenSourceStepIds.has(sourceStepId)) {
      return reject('DUPLICATE_STEP_ID', `存在重复的步骤 ID：${sourceStepId}`)
    }
    seenSourceStepIds.add(sourceStepId)

    if (!isPlainObject(rawStep.bindings)) {
      return reject('HANDOFF_INVALID_BINDING', `步骤「${sourceStepId}」的 bindings 必须是对象。`)
    }
    const cleanBindings: Record<string, ParameterBinding> = {}
    for (const [paramKey, rb] of Object.entries(rawStep.bindings)) {
      if (FORBIDDEN_KEYS.has(paramKey)) {
        return reject('HANDOFF_FORBIDDEN_KEY', `参数键包含禁止名称：${paramKey}`)
      }
      if (!isPlainObject(rb) || typeof rb.source !== 'string') {
        return reject('HANDOFF_INVALID_BINDING', `步骤「${sourceStepId}」参数「${paramKey}」绑定无效。`)
      }
      if (rb.source === 'step') {
        if (typeof rb.stepId !== 'string' || typeof rb.path !== 'string') {
          return reject('HANDOFF_INVALID_BINDING', `步骤「${sourceStepId}」参数「${paramKey}」step 绑定字段缺失。`)
        }
        cleanBindings[paramKey] = { source: 'step', stepId: rb.stepId, path: rb.path }
      } else if (rb.source === 'input') {
        if (typeof rb.name !== 'string') {
          return reject('HANDOFF_INVALID_BINDING', `步骤「${sourceStepId}」参数「${paramKey}」input 绑定字段缺失。`)
        }
        cleanBindings[paramKey] = { source: 'input', name: rb.name }
      } else if (rb.source === 'const') {
        const capEntry = catalogIndex.byCapabilityId.get(capabilityId)
        const schema = capEntry?.parameterByKey.get(paramKey)
        const safe = isSafeHandoffConstValue(rb.value, schema ? { schema } : undefined)
        if (!safe.ok) {
          return reject('HANDOFF_UNSAFE_CONST_VALUE', `步骤「${sourceStepId}」参数「${paramKey}」常量不安全：${safe.reason}`)
        }
        cleanBindings[paramKey] = { source: 'const', value: rb.value }
      } else {
        return reject(
          'HANDOFF_UNSUPPORTED_BINDING_SOURCE',
          `Phase 14.6 v1 不支持 ${rb.source} 来源绑定（步骤「${sourceStepId} · ${paramKey}」）。`,
        )
      }
    }

    let declaredOutputItemFields: Record<string, readonly string[]> | undefined
    if (rawStep.declaredOutputItemFields !== undefined) {
      if (!isPlainObject(rawStep.declaredOutputItemFields)) {
        return reject(
          'HANDOFF_INVALID_OUTPUT_FIELD_DECLARATION',
          `步骤「${sourceStepId}」的 declaredOutputItemFields 必须是对象。`,
        )
      }
      const capEntry = catalogIndex.byCapabilityId.get(capabilityId)
      const parsedOut: Record<string, readonly string[]> = {}
      for (const [outKey, rawArr] of Object.entries(rawStep.declaredOutputItemFields)) {
        if (FORBIDDEN_KEYS.has(outKey)) {
          return reject('HANDOFF_FORBIDDEN_KEY', `输出字段声明键包含禁止名称：${outKey}`)
        }
        const outType = capEntry?.outputTypeByKey.get(outKey)
        if (capEntry && outType !== 'array') {
          return reject(
            'HANDOFF_INVALID_OUTPUT_FIELD_DECLARATION',
            `步骤「${sourceStepId}」的输出「${outKey}」不是已声明的数组输出。`,
          )
        }
        if (!Array.isArray(rawArr)) {
          return reject(
            'HANDOFF_INVALID_OUTPUT_FIELD_DECLARATION',
            `步骤「${sourceStepId}」输出「${outKey}」的字段声明必须是数组。`,
          )
        }
        if (rawArr.length > HANDOFF_LIMITS.maxItemFields) {
          return reject(
            'HANDOFF_INVALID_OUTPUT_FIELD_DECLARATION',
            `步骤「${sourceStepId}」输出「${outKey}」的字段数量超过上限（${HANDOFF_LIMITS.maxItemFields}）。`,
          )
        }
        const cleanFields: string[] = []
        for (const f of rawArr) {
          if (typeof f !== 'string' || !f.trim() || f.length > HANDOFF_LIMITS.maxFieldNameLength || FORBIDDEN_KEYS.has(f)) {
            return reject(
              'HANDOFF_INVALID_OUTPUT_FIELD_DECLARATION',
              `步骤「${sourceStepId}」输出「${outKey}」包含无效字段名。`,
            )
          }
          cleanFields.push(f)
        }
        parsedOut[outKey] = cleanFields
      }
      if (Object.keys(parsedOut).length > 0) declaredOutputItemFields = parsedOut
    }

    cleanSteps.push({
      stepId: sourceStepId,
      capabilityId,
      capabilityVersion,
      title,
      bindings: cleanBindings,
      ...(declaredOutputItemFields ? { declaredOutputItemFields } : {}),
    })
  }

  const draftSnapshot: DraftSnapshot = {
    inputs: cleanInputs,
    variables: [],
    steps: cleanSteps,
  }

  const selectedSourceStepId =
    typeof rawProposal.selectedSourceStepId === 'string' ? rawProposal.selectedSourceStepId : null

  // Authoritative strict review BEFORE legacy compiler!
  const review = buildHandoffReview(draftSnapshot, catalogIndex, {
    scopeToken,
    sourceRevision,
    graphContentId,
    selectedSourceStepId,
  })

  if (!review.canOpenTempEditor || review.blockingCount > 0) {
    const first = review.blockingItems[0]
    return reject(
      first?.code ?? 'HANDOFF_VALIDATION_FAILED',
      first?.message ?? '交接提案未通过严格校验，已阻止打开临时编辑。',
      [...review.blockingItems],
    )
  }

  if (
    options.expectedContentDigest !== undefined &&
    review.proposal.contentDigest !== options.expectedContentDigest
  ) {
    return reject(
      'HANDOFF_CONTENT_MISMATCH',
      '待交接内容已变更，旧确认已失效，请重新检查后再打开。',
    )
  }

  // Deterministic bijection for initial source-graph steps: sourceStepId <-> editorStepId
  const sourceToEditorStepId: Record<string, string> = {}
  const editorToSourceStepId: Record<string, string> = {}
  const stepOriginById: Record<string, HandoffStepOrigin> = {}
  const issuedStepIds: string[] = []
  const declaredOutputItemFieldsByStepId: Record<string, Record<string, readonly string[]>> = {}

  cleanSteps.forEach((step, idx) => {
    const edId = `step-${idx + 1}`
    sourceToEditorStepId[step.stepId] = edId
    editorToSourceStepId[edId] = step.stepId
    stepOriginById[edId] = 'source'
    issuedStepIds.push(edId)
    const clonedOut = cloneDeclaredOutputFieldsMap(step.declaredOutputItemFields)
    if (clonedOut) {
      declaredOutputItemFieldsByStepId[edId] = clonedOut
    }
  })

  const workflowInputs: WorkflowInputSpec[] = projectWorkflowInputsFromEvidence(cleanInputs)

  const workflowSteps: WorkflowStep[] = cleanSteps.map(step => {
    const edId = sourceToEditorStepId[step.stepId]
    const entry = catalogIndex.byCapabilityId.get(bareCapabilityId(step.capabilityId))
    const mappedBindings: Record<string, ParameterBinding> = {}
    for (const [k, b] of Object.entries(step.bindings)) {
      if (b.source === 'step') {
        mappedBindings[k] = {
          source: 'step',
          stepId: sourceToEditorStepId[b.stepId] ?? b.stepId,
          path: b.path,
        }
      } else if (b.source === 'input') {
        mappedBindings[k] = { source: 'input', name: b.name }
      } else if (b.source === 'const') {
        mappedBindings[k] = { source: 'const', value: b.value }
      }
    }
    return {
      id: edId,
      title: entry?.title ?? step.title,
      detail: entry?.description ?? '',
      params: [],
      capabilityId: bareCapabilityId(step.capabilityId),
      capabilityVersion: step.capabilityVersion,
      bindings: mappedBindings,
    }
  })

  const tempWorkflowId = nextTempWorkflowId(sourceRevision, options.existingWorkflowIds)
  const initialSelectedEditorStepId =
    (selectedSourceStepId && sourceToEditorStepId[selectedSourceStepId]) ||
    workflowSteps[0]?.id ||
    ''
  const workflow: WorkflowDefinition = {
    id: tempWorkflowId,
    label: `知识海洋临时草稿（${cleanSteps.length} 步）`,
    summary: '仅在当前会话内存中临时编辑；不会保存到工作流目录，也不会执行或访问原站。',
    inputs: workflowInputs,
    steps: workflowSteps,
    system: false,
  }

  // Verify semantic equivalence (including declaredOutputItemFields mapping!)
  const equivalence = verifyHandoffSemanticEquivalence(
    review.proposal,
    workflow,
    sourceToEditorStepId,
    editorToSourceStepId,
    cleanInputs,
    declaredOutputItemFieldsByStepId,
  )
  if (!equivalence.ok) {
    return reject(
      'HANDOFF_EQUIVALENCE_FAILED',
      `交接映射等价校验失败：${equivalence.mismatches.join('；')}`,
    )
  }

  // Auxiliary legacy compiler check (allowWrite: false, empty context; NEVER grants execution!)
  const compilerPlan = compileWorkflowDefinition(workflow, {
    allowWrite: false,
    availableContext: new Set(),
  })

  return {
    ok: true,
    session: {
      tempWorkflowId,
      proposalId: review.proposal.proposalId,
      contentDigest: review.proposal.contentDigest,
      graphContentId,
      scopeToken,
      sourceRevision,
      sessionRevision: 0,
      nextStepSeq: cleanSteps.length + 1,
      issuedStepIds,
      localStepIds: [],
      stepOriginById,
      removedStepTombstones: {},
      brokenBindingsByStepId: {},
      declaredOutputItemFieldsByStepId,
      catalogSignature: catalogIndex.registrySignature,
      rulesVersion: catalogIndex.rulesVersion,
      initialSelectedEditorStepId,
      workflow,
      inputs: cleanInputs.map(inp => ({
        ...inp,
        ...(inp.itemFields ? { itemFields: [...inp.itemFields] } : {}),
      })),
      sourceToEditorStepId,
      editorToSourceStepId,
      assessmentState: review.assessmentState,
      review,
      blockingItems: [...review.blockingItems],
      reviewItems: [...review.reviewItems],
      fieldEvidence: [...review.fieldEvidence],
      compilerPlan,
      equivalence,
      executionAllowed: false,
      saved: false,
      isTemporary: true,
    },
  }
}

export function reassessHandoffSession(
  session: HandoffMappedSession,
  catalogOverride?: CapabilityCatalogIndex,
): HandoffMappedSession {
  const catalogIndex = getAuthoritativeCatalog(catalogOverride)
  const declaredOutputs = cloneDeclaredOutputFieldsByStepId(session.declaredOutputItemFieldsByStepId)
  const brokenBindings = cloneBrokenBindingsByStepId(session.brokenBindingsByStepId)
  const projectedInputs = projectWorkflowInputsFromEvidence(session.inputs)
  const nextWorkflow: WorkflowDefinition = {
    ...session.workflow,
    inputs: projectedInputs,
  }
  const draft = toDraftSnapshotFromWorkflow(
    nextWorkflow,
    session.inputs,
    declaredOutputs,
    brokenBindings,
  )
  const review = buildHandoffReview(draft, catalogIndex, {
    scopeToken: session.scopeToken,
    sourceRevision: session.sourceRevision,
    graphContentId: session.graphContentId,
  })
  const compilerPlan = compileWorkflowDefinition(nextWorkflow, {
    allowWrite: false,
    availableContext: new Set(),
  })
  return {
    ...session,
    proposalId: review.proposal.proposalId,
    contentDigest: review.proposal.contentDigest,
    workflow: nextWorkflow,
    declaredOutputItemFieldsByStepId: declaredOutputs,
    brokenBindingsByStepId: brokenBindings,
    assessmentState: review.assessmentState,
    review,
    blockingItems: [...review.blockingItems],
    reviewItems: [...review.reviewItems],
    fieldEvidence: [...review.fieldEvidence],
    compilerPlan,
    executionAllowed: false,
    saved: false,
    isTemporary: true,
  }
}

export function renameHandoffInput(
  session: HandoffMappedSession,
  oldName: string,
  newName: string,
): { ok: true; session: HandoffMappedSession } | { ok: false; message: string } {
  const valid = isValidHandoffInputName(newName)
  if (!valid.ok) return { ok: false, message: valid.message }
  const trimmed = valid.name
  if (oldName === trimmed) return { ok: true, session }
  if (!session.inputs.some(i => i.name === oldName)) {
    return { ok: false, message: `未找到输入符号「${oldName}」。` }
  }
  if (session.inputs.some(i => i.name === trimmed)) {
    return { ok: false, message: `输入符号名「${trimmed}」已存在。` }
  }
  const nextInputs = session.inputs.map(i => (i.name === oldName ? { ...i, name: trimmed } : i))
  const nextWorkflow: WorkflowDefinition = {
    ...session.workflow,
    inputs: projectWorkflowInputsFromEvidence(nextInputs),
    steps: session.workflow.steps.map(step => {
      const nextBindings: Record<string, ParameterBinding> = {}
      for (const [k, b] of Object.entries(step.bindings ?? {})) {
        if (b.source === 'input' && b.name === oldName) {
          nextBindings[k] = { source: 'input', name: trimmed }
        } else {
          nextBindings[k] = b.source === 'const' ? { source: 'const', value: b.value } : { ...b }
        }
      }
      return { ...step, bindings: nextBindings }
    }),
  }
  return {
    ok: true,
    session: reassessHandoffSession({
      ...session,
      sessionRevision: session.sessionRevision + 1,
      inputs: nextInputs,
      workflow: nextWorkflow,
    }),
  }
}

export function previewHandoffStepMove(
  workflow: WorkflowDefinition,
  stepId: string,
  targetIndex: number,
): { allowed: boolean; reason: string | null } {
  const fromIdx = workflow.steps.findIndex(s => s.id === stepId)
  if (fromIdx < 0) return { allowed: false, reason: `未找到步骤：${stepId}` }
  const clamped = Math.max(0, Math.min(workflow.steps.length - 1, targetIndex))
  const others = workflow.steps.filter((_, i) => i !== fromIdx)
  const moved = workflow.steps[fromIdx]
  const next = [...others]
  next.splice(clamped, 0, moved)
  const pos = new Map(next.map((s, i) => [s.id, i]))
  const movedPos = pos.get(stepId) ?? 0
  for (const b of Object.values(moved.bindings ?? {})) {
    if (b.source === 'step') {
      const upPos = pos.get(b.stepId)
      if (upPos !== undefined && upPos > movedPos) {
        return {
          allowed: false,
          reason: `无法移动到第 ${clamped + 1} 位：该步骤依赖位于其后的步骤 ${b.stepId}。`,
        }
      }
    }
  }
  for (const other of next) {
    if (other.id === stepId) continue
    const otherPos = pos.get(other.id) ?? 0
    if (otherPos < movedPos) {
      if (Object.values(other.bindings ?? {}).some(b => b.source === 'step' && b.stepId === stepId)) {
        return {
          allowed: false,
          reason: `无法移动到第 ${clamped + 1} 位：下游步骤「${other.title}」依赖当前步骤。`,
        }
      }
    }
  }
  return { allowed: true, reason: null }
}

export function moveHandoffStep(
  session: HandoffMappedSession,
  stepId: string,
  targetIndex: number,
): { ok: true; session: HandoffMappedSession } | { ok: false; message: string } {
  const check = previewHandoffStepMove(session.workflow, stepId, targetIndex)
  if (!check.allowed) return { ok: false, message: check.reason ?? '非法步骤顺序' }
  const fromIdx = session.workflow.steps.findIndex(s => s.id === stepId)
  const clamped = Math.max(0, Math.min(session.workflow.steps.length - 1, targetIndex))
  if (fromIdx === clamped) return { ok: true, session }
  const nextSteps = [...session.workflow.steps]
  const [moved] = nextSteps.splice(fromIdx, 1)
  nextSteps.splice(clamped, 0, moved)
  return {
    ok: true,
    session: reassessHandoffSession({
      ...session,
      sessionRevision: session.sessionRevision + 1,
      workflow: {
        ...session.workflow,
        steps: nextSteps,
      },
    }),
  }
}

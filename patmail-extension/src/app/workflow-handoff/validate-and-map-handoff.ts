// Strict Phase 14.6 Handoff validator, mapper, semantic equivalence checker,
// and in-memory temporary draft helpers.
// Ignores ALL upstream self-claims (readiness/summary/executionAllowed/saved/etc.)
// and re-resolves capabilities from the authoritative CAPABILITY_DEFINITIONS registry.

import { buildCapabilityCatalog, bareCapabilityId } from '../../knowledge-ocean/composition/catalog-adapter'
import {
  HANDOFF_LIMITS,
  HANDOFF_SCHEMA_VERSION,
  buildHandoffReview,
  isSafeHandoffConstValue,
  type HandoffFieldEvidenceEntry,
  type HandoffInputSpec,
  type HandoffProposal,
  type HandoffReviewItem,
  type HandoffReviewSummary,
} from '../../knowledge-ocean/composition/handoff-proposal'
import type {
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

const VALID_PARAMETER_TYPES = new Set<string>([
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

export interface HandoffSemanticEquivalenceResult {
  ok: boolean
  mismatches: string[]
}

export interface HandoffMappedSession {
  tempWorkflowId: string
  proposalId: string
  graphContentId: string
  scopeToken: string
  sourceRevision: number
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

function hasForbiddenKeysDeep(value: unknown, depth = 0): boolean {
  if (depth > 8 || value === null || typeof value !== 'object') return false
  if (Array.isArray(value)) {
    return value.some(item => hasForbiddenKeysDeep(item, depth + 1))
  }
  const obj = value as Record<string, unknown>
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (FORBIDDEN_KEYS.has(key)) return true
    if (hasForbiddenKeysDeep(obj[key], depth + 1)) return true
  }
  return false
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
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

  // 3. Steps order, capabilityId, version, and exact binding mapping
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

function getAuthoritativeCatalog(catalogOverride?: CapabilityCatalogIndex): CapabilityCatalogIndex {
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
  editorToSourceStepId: Readonly<Record<string, string>>,
  sourceStepDeclaredOutputFields?: ReadonlyMap<string, Record<string, readonly string[]>>,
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
    const srcId = editorToSourceStepId[ws.id] ?? ws.id
    const declaredOutputItemFields = sourceStepDeclaredOutputFields?.get(srcId)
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

  // Raw prototype-pollution key check BEFORE reading properties
  if (hasForbiddenKeysDeep(rawProposal)) {
    return reject('HANDOFF_FORBIDDEN_KEY', '交接提案包含禁止的原型链键（__proto__/constructor/prototype）。')
  }

  let serializedBytes = 0
  try {
    serializedBytes = JSON.stringify(rawProposal).length
  } catch {
    return reject('HANDOFF_UNSERIALIZABLE', '交接提案无法安全序列化。')
  }
  if (serializedBytes > HANDOFF_LIMITS.maxBytes) {
    return reject(
      'HANDOFF_SIZE_LIMIT_EXCEEDED',
      `交接提案体积（${serializedBytes} bytes）超过上限（${HANDOFF_LIMITS.maxBytes} bytes）。`,
    )
  }

  if (rawProposal.schemaVersion !== HANDOFF_SCHEMA_VERSION) {
    return reject(
      'HANDOFF_UNSUPPORTED_VERSION',
      `不支持的交接提案版本：${String(rawProposal.schemaVersion)}（仅支持 ${HANDOFF_SCHEMA_VERSION}）。`,
    )
  }

  const scopeToken = typeof rawProposal.scopeToken === 'string' ? rawProposal.scopeToken : ''
  if (!scopeToken || scopeToken !== options.expectedScopeToken) {
    return reject('HANDOFF_STALE_SCOPE', '交接提案所属会话或账号已失效，请重新发起检查。')
  }

  const catalogIndex = getAuthoritativeCatalog(options.catalogIndex)
  if (
    typeof rawProposal.catalogSignature === 'string' &&
    rawProposal.catalogSignature !== catalogIndex.registrySignature
  ) {
    return reject('HANDOFF_CATALOG_MISMATCH', '能力目录版本已变更，请重新打开检查抽屉核对。')
  }

  const graphContentId = typeof rawProposal.graphContentId === 'string' ? rawProposal.graphContentId : ''
  if (
    options.expectedGraphContentId !== undefined &&
    graphContentId !== options.expectedGraphContentId
  ) {
    return reject('HANDOFF_GRAPH_CHANGED', '图谱快照已变更，请重新打开检查抽屉核对。')
  }

  const rawRevision =
    typeof rawProposal.sourceRevision === 'number' && Number.isInteger(rawProposal.sourceRevision)
      ? rawProposal.sourceRevision
      : 0
  if (
    options.expectedSourceRevision !== undefined &&
    rawRevision !== options.expectedSourceRevision
  ) {
    return reject('HANDOFF_STALE_REVISION', '预演草稿已更新，旧的确认已失效，请重新检查后再打开。')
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

  // Strictly rebuild inputs ignoring any extra/self-claimed fields
  const cleanInputs: HandoffInputSpec[] = []
  for (const rawInp of rawProposal.inputs) {
    if (!isPlainObject(rawInp)) {
      return reject('HANDOFF_INVALID_INPUT_DECLARATION', '输入声明结构无效。')
    }
    const name = typeof rawInp.name === 'string' ? rawInp.name.trim() : ''
    const label = typeof rawInp.label === 'string' ? rawInp.label : name
    const type = typeof rawInp.type === 'string' ? rawInp.type : ''
    if (!name || !VALID_PARAMETER_TYPES.has(type)) {
      return reject('HANDOFF_INVALID_INPUT_DECLARATION', `输入声明「${name || '(空)'}」类型无效：${type}`)
    }
    const itemFields = Array.isArray(rawInp.itemFields)
      ? rawInp.itemFields.filter((f): f is string => typeof f === 'string')
      : undefined
    cleanInputs.push({
      name,
      label,
      type: type as ParameterType,
      required: Boolean(rawInp.required),
      ...(itemFields ? { itemFields } : {}),
      ...(typeof rawInp.itemFieldsComplete === 'boolean'
        ? { itemFieldsComplete: rawInp.itemFieldsComplete }
        : {}),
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

    const rawBindings = isPlainObject(rawStep.bindings) ? rawStep.bindings : {}
    const cleanBindings: Record<string, ParameterBinding> = {}
    for (const [paramKey, rb] of Object.entries(rawBindings)) {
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

    const declaredOutputItemFields = isPlainObject(rawStep.declaredOutputItemFields)
      ? Object.fromEntries(
          Object.entries(rawStep.declaredOutputItemFields).map(([k, arr]) => [
            k,
            Array.isArray(arr) ? arr.filter((f): f is string => typeof f === 'string') : [],
          ]),
        )
      : undefined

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

  const sourceRevision = rawRevision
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

  // Deterministic bijection: sourceStepId <-> editorStepId
  const sourceToEditorStepId: Record<string, string> = {}
  const editorToSourceStepId: Record<string, string> = {}
  cleanSteps.forEach((step, idx) => {
    const edId = `step-${idx + 1}`
    sourceToEditorStepId[step.stepId] = edId
    editorToSourceStepId[edId] = step.stepId
  })

  const workflowInputs: WorkflowInputSpec[] = cleanInputs.map(inp => ({
    name: inp.name,
    label: inp.label,
    type: inp.type,
    required: inp.required,
  }))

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

  // Verify semantic equivalence (catches A/B swaps, dropped bindings, order flips, broken bijection, field completeness)
  const equivalence = verifyHandoffSemanticEquivalence(
    review.proposal,
    workflow,
    sourceToEditorStepId,
    editorToSourceStepId,
    cleanInputs,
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
      graphContentId,
      scopeToken,
      sourceRevision,
      catalogSignature: catalogIndex.registrySignature,
      rulesVersion: catalogIndex.rulesVersion,
      initialSelectedEditorStepId,
      workflow,
      inputs: cleanInputs,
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
  const draft = toDraftSnapshotFromWorkflow(
    session.workflow,
    session.inputs,
    session.editorToSourceStepId,
  )
  const review = buildHandoffReview(draft, catalogIndex, {
    scopeToken: session.scopeToken,
    sourceRevision: session.sourceRevision,
  })
  const compilerPlan = compileWorkflowDefinition(session.workflow, {
    allowWrite: false,
    availableContext: new Set(),
  })
  return {
    ...session,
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
  const trimmed = newName.trim()
  if (!trimmed) return { ok: false, message: '输入符号名不能为空。' }
  if (FORBIDDEN_KEYS.has(trimmed)) return { ok: false, message: `禁止使用输入符号名：${trimmed}` }
  if (oldName === trimmed) return { ok: true, session }
  if (session.inputs.some(i => i.name === trimmed)) {
    return { ok: false, message: `输入符号名「${trimmed}」已存在。` }
  }
  const nextInputs = session.inputs.map(i => (i.name === oldName ? { ...i, name: trimmed } : i))
  const nextWorkflow: WorkflowDefinition = {
    ...session.workflow,
    inputs: (session.workflow.inputs ?? []).map(i =>
      i.name === oldName ? { ...i, name: trimmed } : i,
    ),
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
      workflow: {
        ...session.workflow,
        steps: nextSteps,
      },
    }),
  }
}

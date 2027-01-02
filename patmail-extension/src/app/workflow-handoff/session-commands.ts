// Atomic Phase 14.6-R2 temporary handoff session commands & host-side one-shot review authority.
// Strictly in-memory, zero persistence, zero execution, zero circular dependency with validate-and-map-handoff.

import { bareCapabilityId } from '../../knowledge-ocean/composition/catalog-adapter'
import {
  bindingsEqual,
  evaluateTargetBinding,
  type FieldCompleteness,
  typeLabelZh,
} from '../../knowledge-ocean/composition/field-evidence'
import {
  HANDOFF_LIMITS,
  checkV1HandoffEligibility,
  isSafeHandoffConstValue,
  type HandoffInputSpec,
} from '../../knowledge-ocean/composition/handoff-proposal'
import type { CapabilityCatalogIndex, DraftSnapshot, DraftStep } from '../../knowledge-ocean/composition/types'
import type { ParameterBinding, ParameterType, WorkflowInputSpec } from '../../workflow/capabilities/types'
import type { WorkflowStep } from '../../workflow/catalog'
import {
  VALID_PARAMETER_TYPES,
  cloneBrokenBindingsByStepId,
  cloneDeclaredOutputFieldsByStepId,
  getAuthoritativeCatalog,
  isValidHandoffInputName,
  moveHandoffStep,
  projectWorkflowInputsFromEvidence,
  reassessHandoffSession,
  renameHandoffInput,
  type HandoffBrokenBindingRef,
  type HandoffMappedSession,
  type HandoffRemovedStepTombstone,
} from './validate-and-map-handoff'

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export type HandoffCommandResult =
  | {
      ok: true
      session: HandoffMappedSession
      changed: boolean
      createdStepId?: string
      selectedStepId?: string
      notice?: string
    }
  | {
      ok: false
      errorCode: string
      message: string
      session: HandoffMappedSession
    }

export interface HandoffRemoveConsumerImpact {
  stepId: string
  stepTitle: string
  parameterKey: string
  parameterLabel: string
  outputPath: string
  wasRequired: boolean
}

export interface HandoffRemoveStepPreview {
  stepId: string
  stepTitle: string
  affectedConsumers: readonly HandoffRemoveConsumerImpact[]
  summary: string
}

function countTotalBindings(session: HandoffMappedSession): number {
  let total = 0
  for (const step of session.workflow.steps) {
    total += Object.keys(step.bindings ?? {}).length
  }
  return total
}

function buildCandidateDraftSnapshot(
  session: HandoffMappedSession,
  stepsOverride?: readonly WorkflowStep[],
): DraftSnapshot {
  const steps = stepsOverride ?? session.workflow.steps
  return {
    inputs: session.inputs.map(inp => ({
      name: inp.name,
      label: inp.label,
      type: inp.type,
      required: Boolean(inp.required),
      ...(inp.itemFields ? { itemFields: [...inp.itemFields] } : {}),
      ...(inp.itemFieldsComplete !== undefined ? { itemFieldsComplete: inp.itemFieldsComplete } : {}),
    })),
    variables: [],
    steps: steps.map(
      (ws): DraftStep => ({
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
        ...(session.declaredOutputItemFieldsByStepId[ws.id]
          ? { declaredOutputItemFields: session.declaredOutputItemFieldsByStepId[ws.id] }
          : {}),
      }),
    ),
  }
}

export function allocateHandoffStepId(session: HandoffMappedSession): {
  stepId: string
  nextStepSeq: number
  issuedStepIds: readonly string[]
} {
  const used = new Set<string>(session.issuedStepIds)
  for (const s of session.workflow.steps) used.add(s.id)
  for (const id of Object.keys(session.removedStepTombstones)) used.add(id)
  let seq = Math.max(1, session.nextStepSeq)
  let candidate = `step-${seq}`
  while (used.has(candidate)) {
    seq += 1
    candidate = `step-${seq}`
  }
  return {
    stepId: candidate,
    nextStepSeq: seq + 1,
    issuedStepIds: [...used, candidate],
  }
}

export function addHandoffStep(
  session: HandoffMappedSession,
  capabilityId: string,
  catalogOverride?: CapabilityCatalogIndex,
): HandoffCommandResult {
  const catalogIndex = getAuthoritativeCatalog(catalogOverride)
  const capEntry = catalogIndex.byCapabilityId.get(bareCapabilityId(capabilityId))
  if (!capEntry || !capEntry.definition) {
    return {
      ok: false,
      errorCode: 'HANDOFF_UNKNOWN_CAPABILITY',
      message: `未找到能力定义：${capabilityId}`,
      session,
    }
  }
  const elig = checkV1HandoffEligibility(capEntry)
  if (!elig.ok) {
    return {
      ok: false,
      errorCode: elig.code,
      message: elig.message,
      session,
    }
  }
  if (session.workflow.steps.length >= HANDOFF_LIMITS.maxSteps) {
    return {
      ok: false,
      errorCode: 'HANDOFF_STEP_LIMIT_EXCEEDED',
      message: `临时草稿步骤数量已达上限（${HANDOFF_LIMITS.maxSteps}），无法继续添加。`,
      session,
    }
  }

  const alloc = allocateHandoffStepId(session)
  const newStep: WorkflowStep = {
    id: alloc.stepId,
    title: capEntry.title,
    detail: capEntry.description,
    params: [],
    capabilityId: capEntry.capabilityId,
    capabilityVersion: capEntry.version ?? 1,
    bindings: {},
  }
  const nextSession = reassessHandoffSession(
    {
      ...session,
      sessionRevision: session.sessionRevision + 1,
      nextStepSeq: alloc.nextStepSeq,
      issuedStepIds: alloc.issuedStepIds,
      localStepIds: [...session.localStepIds, alloc.stepId],
      stepOriginById: {
        ...session.stepOriginById,
        [alloc.stepId]: 'local',
      },
      workflow: {
        ...session.workflow,
        steps: [...session.workflow.steps, newStep],
      },
    },
    catalogIndex,
  )
  return {
    ok: true,
    session: nextSession,
    changed: true,
    createdStepId: alloc.stepId,
    selectedStepId: alloc.stepId,
  }
}

export function previewRemoveHandoffStep(
  session: HandoffMappedSession,
  stepId: string,
  catalogOverride?: CapabilityCatalogIndex,
): HandoffRemoveStepPreview | null {
  const target = session.workflow.steps.find(s => s.id === stepId)
  if (!target) return null
  const catalogIndex = getAuthoritativeCatalog(catalogOverride)
  const affectedConsumers: HandoffRemoveConsumerImpact[] = []
  for (const step of session.workflow.steps) {
    if (step.id === stepId) continue
    const capEntry = catalogIndex.byCapabilityId.get(bareCapabilityId(step.capabilityId ?? ''))
    for (const [paramKey, binding] of Object.entries(step.bindings ?? {})) {
      if (binding.source === 'step' && binding.stepId === stepId) {
        const schema = capEntry?.parameterByKey.get(paramKey)
        affectedConsumers.push({
          stepId: step.id,
          stepTitle: step.title,
          parameterKey: paramKey,
          parameterLabel: schema?.label ?? paramKey,
          outputPath: binding.path,
          wasRequired: Boolean(schema?.required),
        })
      }
    }
  }
  const summary =
    affectedConsumers.length === 0
      ? `确认移除步骤「${target.title}」？当前没有下游步骤引用它。`
      : `移除「${target.title}」将断开以下 ${affectedConsumers.length} 处下游来源（不会自动改接到其他步骤）：${affectedConsumers
          .map(c => `「${c.stepTitle} · ${c.parameterLabel}」（原读取 ${target.title}.${c.outputPath}）`)
          .join('、')}。`
  return {
    stepId,
    stepTitle: target.title,
    affectedConsumers,
    summary,
  }
}

export function removeHandoffStep(
  session: HandoffMappedSession,
  stepId: string,
  catalogOverride?: CapabilityCatalogIndex,
): HandoffCommandResult {
  const removedIdx = session.workflow.steps.findIndex(s => s.id === stepId)
  if (removedIdx < 0) {
    return {
      ok: false,
      errorCode: 'STEP_NOT_FOUND',
      message: `未找到步骤：${stepId}`,
      session,
    }
  }
  const catalogIndex = getAuthoritativeCatalog(catalogOverride)
  const removed = session.workflow.steps[removedIdx]
  const removedSourceId = session.editorToSourceStepId[stepId] ?? null

  const nextSourceToEditor = { ...session.sourceToEditorStepId }
  const nextEditorToSource = { ...session.editorToSourceStepId }
  delete nextEditorToSource[stepId]
  if (removedSourceId) {
    delete nextSourceToEditor[removedSourceId]
  }

  const nextStepOrigin = { ...session.stepOriginById }
  delete nextStepOrigin[stepId]

  const nextLocalStepIds = session.localStepIds.filter(id => id !== stepId)

  const nextDeclaredOutputs = cloneDeclaredOutputFieldsByStepId(session.declaredOutputItemFieldsByStepId)
  delete nextDeclaredOutputs[stepId]

  const nextBrokenBindings = cloneBrokenBindingsByStepId(session.brokenBindingsByStepId)
  delete nextBrokenBindings[stepId]

  const nextTombstones: Record<string, HandoffRemovedStepTombstone> = {
    ...session.removedStepTombstones,
    [stepId]: {
      editorStepId: stepId,
      sourceStepId: removedSourceId,
      capabilityId: bareCapabilityId(removed.capabilityId ?? ''),
      title: removed.title,
      removedAtRevision: session.sessionRevision + 1,
    },
  }

  // Actively detach deleted stepId from every consumer so it can never participate in resolution
  const nextSteps: WorkflowStep[] = session.workflow.steps
    .filter(s => s.id !== stepId)
    .map(step => {
      const capEntry = catalogIndex.byCapabilityId.get(bareCapabilityId(step.capabilityId ?? ''))
      const nextBindings: Record<string, ParameterBinding> = {}
      let modified = false
      for (const [paramKey, b] of Object.entries(step.bindings ?? {})) {
        if (b.source === 'step' && b.stepId === stepId) {
          modified = true
          const schema = capEntry?.parameterByKey.get(paramKey)
          const consumerBroken: Record<string, HandoffBrokenBindingRef> = nextBrokenBindings[step.id] ?? {}
          consumerBroken[paramKey] = {
            previousStepId: stepId,
            previousStepTitle: removed.title,
            previousPath: b.path,
            previousSourceStepId: removedSourceId,
            wasRequired: Boolean(schema?.required),
            reason: 'upstream_removed',
          }
          nextBrokenBindings[step.id] = consumerBroken
        } else {
          nextBindings[paramKey] = b.source === 'const' ? { source: 'const', value: b.value } : { ...b }
        }
      }
      return modified ? { ...step, bindings: nextBindings } : step
    })

  const nextSelectedStepId =
    nextSteps.length > 0 ? nextSteps[Math.min(removedIdx, nextSteps.length - 1)].id : ''

  const nextSession = reassessHandoffSession(
    {
      ...session,
      sessionRevision: session.sessionRevision + 1,
      issuedStepIds: [...new Set([...session.issuedStepIds, stepId])],
      localStepIds: nextLocalStepIds,
      stepOriginById: nextStepOrigin,
      sourceToEditorStepId: nextSourceToEditor,
      editorToSourceStepId: nextEditorToSource,
      removedStepTombstones: nextTombstones,
      declaredOutputItemFieldsByStepId: nextDeclaredOutputs,
      brokenBindingsByStepId: nextBrokenBindings,
      workflow: {
        ...session.workflow,
        steps: nextSteps,
      },
    },
    catalogIndex,
  )

  return {
    ok: true,
    session: nextSession,
    changed: true,
    selectedStepId: nextSelectedStepId,
  }
}

export function moveHandoffStepCommand(
  session: HandoffMappedSession,
  stepId: string,
  targetIndex: number,
): HandoffCommandResult {
  const fromIdx = session.workflow.steps.findIndex(s => s.id === stepId)
  if (fromIdx < 0) {
    return {
      ok: false,
      errorCode: 'STEP_NOT_FOUND',
      message: `未找到步骤：${stepId}`,
      session,
    }
  }
  const res = moveHandoffStep(session, stepId, targetIndex)
  if (!res.ok) {
    return {
      ok: false,
      errorCode: 'ILLEGAL_STEP_ORDER',
      message: res.message,
      session,
    }
  }
  return {
    ok: true,
    session: res.session,
    changed: res.session.sessionRevision !== session.sessionRevision,
    selectedStepId: stepId,
  }
}

export function bindHandoffStepParameter(
  session: HandoffMappedSession,
  stepId: string,
  parameterKey: string,
  binding: ParameterBinding,
  catalogOverride?: CapabilityCatalogIndex,
): HandoffCommandResult {
  if (FORBIDDEN_KEYS.has(parameterKey)) {
    return {
      ok: false,
      errorCode: 'HANDOFF_FORBIDDEN_KEY',
      message: `参数键包含禁止名称：${parameterKey}`,
      session,
    }
  }
  const stepIdx = session.workflow.steps.findIndex(s => s.id === stepId)
  if (stepIdx < 0) {
    return {
      ok: false,
      errorCode: 'STEP_NOT_FOUND',
      message: `未找到步骤：${stepId}`,
      session,
    }
  }
  const catalogIndex = getAuthoritativeCatalog(catalogOverride)
  const step = session.workflow.steps[stepIdx]
  const capEntry = catalogIndex.byCapabilityId.get(bareCapabilityId(step.capabilityId ?? ''))
  if (!capEntry || !capEntry.definition) {
    return {
      ok: false,
      errorCode: 'HANDOFF_UNKNOWN_CAPABILITY',
      message: `步骤「${step.title}」缺少能力定义。`,
      session,
    }
  }
  const schema = capEntry.parameterByKey.get(parameterKey)
  if (!schema) {
    return {
      ok: false,
      errorCode: 'UNKNOWN_PARAMETER_KEY',
      message: `步骤「${step.title}」不存在参数：${parameterKey}`,
      session,
    }
  }

  // Binding source restriction for v1
  if (binding.source !== 'const' && binding.source !== 'input' && binding.source !== 'step') {
    return {
      ok: false,
      errorCode: 'HANDOFF_UNSUPPORTED_BINDING_SOURCE',
      message: `Phase 14.6 v1 仅支持 const / input / step 来源绑定。`,
      session,
    }
  }
  if (binding.source === 'const') {
    const safe = isSafeHandoffConstValue(binding.value, { schema })
    if (!safe.ok) {
      return {
        ok: false,
        errorCode: 'HANDOFF_UNSAFE_CONST_VALUE',
        message: `参数「${schema.label}」常量不安全：${safe.reason}`,
        session,
      }
    }
  }

  // Enforce 128 binding cap BEFORE writing; replacing an existing key consumes 0 extra slots
  const hadKey = Object.prototype.hasOwnProperty.call(step.bindings ?? {}, parameterKey)
  if (!hadKey && countTotalBindings(session) >= HANDOFF_LIMITS.maxBindings) {
    return {
      ok: false,
      errorCode: 'HANDOFF_BINDING_LIMIT_EXCEEDED',
      message: `绑定数量已达上限（${HANDOFF_LIMITS.maxBindings}），无法新增绑定。`,
      session,
    }
  }

  const candidateBinding: ParameterBinding =
    binding.source === 'const' ? { source: 'const', value: binding.value } : { ...binding }

  // Allow users to type/edit raw filter field strings or bind valid inputs/steps;
  // reject structural violations (self-ref, missing step, forward ref, cycle, unknown/forbidden path, type mismatch)
  const draftSnap = buildCandidateDraftSnapshot(session)
  const decision = evaluateTargetBinding({
    draft: draftSnap,
    targetEntry: capEntry,
    targetStepId: stepId,
    parameterKey,
    binding: candidateBinding,
    catalogIndex,
    checkOrderAndCycle: true,
  })
  if (!decision.allowed) {
    const code = decision.diagnostics[0]?.code ?? 'BINDING_REJECTED'
    return {
      ok: false,
      errorCode: code,
      message: decision.reason,
      session,
    }
  }

  const hadBroken = Boolean(session.brokenBindingsByStepId[stepId]?.[parameterKey])
  if (decision.isSameBinding && !hadBroken) {
    return { ok: true, session, changed: false, selectedStepId: stepId }
  }

  const nextBroken = cloneBrokenBindingsByStepId(session.brokenBindingsByStepId)
  if (nextBroken[stepId] && parameterKey in nextBroken[stepId]) {
    delete nextBroken[stepId][parameterKey]
    if (Object.keys(nextBroken[stepId]).length === 0) {
      delete nextBroken[stepId]
    }
  }

  const nextSteps = session.workflow.steps.map(s =>
    s.id === stepId
      ? { ...s, bindings: { ...(s.bindings ?? {}), [parameterKey]: candidateBinding } }
      : s,
  )

  const nextSession = reassessHandoffSession(
    {
      ...session,
      sessionRevision: session.sessionRevision + 1,
      brokenBindingsByStepId: nextBroken,
      workflow: {
        ...session.workflow,
        steps: nextSteps,
      },
    },
    catalogIndex,
  )

  return {
    ok: true,
    session: nextSession,
    changed: true,
    selectedStepId: stepId,
  }
}

export function updateHandoffStepBindings(
  session: HandoffMappedSession,
  stepId: string,
  nextBindings: Record<string, ParameterBinding>,
  catalogOverride?: CapabilityCatalogIndex,
): HandoffCommandResult {
  const stepIdx = session.workflow.steps.findIndex(s => s.id === stepId)
  if (stepIdx < 0) {
    return {
      ok: false,
      errorCode: 'STEP_NOT_FOUND',
      message: `未找到步骤：${stepId}`,
      session,
    }
  }
  const catalogIndex = getAuthoritativeCatalog(catalogOverride)
  const step = session.workflow.steps[stepIdx]
  const capEntry = catalogIndex.byCapabilityId.get(bareCapabilityId(step.capabilityId ?? ''))
  if (!capEntry || !capEntry.definition) {
    return {
      ok: false,
      errorCode: 'HANDOFF_UNKNOWN_CAPABILITY',
      message: `步骤「${step.title}」缺少能力定义。`,
      session,
    }
  }

  // No-op check: unchanged bindings map with no broken keys cleared does not bump sessionRevision
  const prevBindings = step.bindings ?? {}
  const prevKeys = Object.keys(prevBindings).sort()
  const nextKeys = Object.keys(nextBindings).sort()
  const sameKeysAndValues =
    prevKeys.length === nextKeys.length &&
    prevKeys.every((k, idx) => k === nextKeys[idx] && bindingsEqual(prevBindings[k], nextBindings[k]))
  const clearsBrokenKey = Boolean(
    session.brokenBindingsByStepId[stepId] &&
      nextKeys.some(k => k in session.brokenBindingsByStepId[stepId]),
  )
  if (sameKeysAndValues && !clearsBrokenKey) {
    return { ok: true, session, changed: false, selectedStepId: stepId }
  }

  // Enforce 128 binding cap BEFORE writing
  const otherBindingsCount =
    countTotalBindings(session) - Object.keys(step.bindings ?? {}).length
  if (otherBindingsCount + Object.keys(nextBindings).length > HANDOFF_LIMITS.maxBindings) {
    return {
      ok: false,
      errorCode: 'HANDOFF_BINDING_LIMIT_EXCEEDED',
      message: `绑定数量超过上限（${HANDOFF_LIMITS.maxBindings}），已保留原绑定。`,
      session,
    }
  }

  const candidateSteps = session.workflow.steps.map(s =>
    s.id === stepId ? { ...s, bindings: { ...nextBindings } } : s,
  )
  const draftSnap = buildCandidateDraftSnapshot(session, candidateSteps)

  for (const [paramKey, rawBinding] of Object.entries(nextBindings)) {
    if (FORBIDDEN_KEYS.has(paramKey)) {
      return {
        ok: false,
        errorCode: 'HANDOFF_FORBIDDEN_KEY',
        message: `参数键包含禁止名称：${paramKey}`,
        session,
      }
    }
    const schema = capEntry.parameterByKey.get(paramKey)
    if (!schema) {
      return {
        ok: false,
        errorCode: 'UNKNOWN_PARAMETER_KEY',
        message: `步骤「${step.title}」不存在参数：${paramKey}`,
        session,
      }
    }
    if (rawBinding.source !== 'const' && rawBinding.source !== 'input' && rawBinding.source !== 'step') {
      return {
        ok: false,
        errorCode: 'HANDOFF_UNSUPPORTED_BINDING_SOURCE',
        message: `Phase 14.6 v1 仅支持 const / input / step 来源绑定。`,
        session,
      }
    }
    if (rawBinding.source === 'const') {
      const safe = isSafeHandoffConstValue(rawBinding.value, { schema })
      if (!safe.ok) {
        return {
          ok: false,
          errorCode: 'HANDOFF_UNSAFE_CONST_VALUE',
          message: `参数「${schema.label}」常量不安全：${safe.reason}`,
          session,
        }
      }
    }
    const isAddedOrChanged =
      !Object.prototype.hasOwnProperty.call(prevBindings, paramKey) ||
      !bindingsEqual(prevBindings[paramKey], rawBinding)
    if (isAddedOrChanged) {
      const decision = evaluateTargetBinding({
        draft: draftSnap,
        targetEntry: capEntry,
        targetStepId: stepId,
        parameterKey: paramKey,
        binding: rawBinding,
        catalogIndex,
        checkOrderAndCycle: true,
      })
      if (!decision.allowed) {
        return {
          ok: false,
          errorCode: decision.diagnostics[0]?.code ?? 'BINDING_REJECTED',
          message: decision.reason,
          session,
        }
      }
    }
  }

  // Only clear broken markers for keys that now have an explicit binding
  const nextBroken = cloneBrokenBindingsByStepId(session.brokenBindingsByStepId)
  if (nextBroken[stepId]) {
    for (const k of Object.keys(nextBindings)) {
      delete nextBroken[stepId][k]
    }
    if (Object.keys(nextBroken[stepId]).length === 0) delete nextBroken[stepId]
  }

  const nextSession = reassessHandoffSession(
    {
      ...session,
      sessionRevision: session.sessionRevision + 1,
      brokenBindingsByStepId: nextBroken,
      workflow: {
        ...session.workflow,
        steps: candidateSteps,
      },
    },
    catalogIndex,
  )
  return { ok: true, session: nextSession, changed: true, selectedStepId: stepId }
}

export function updateHandoffStepOutputFields(
  session: HandoffMappedSession,
  stepId: string,
  outputKey: string,
  fields: readonly string[],
  catalogOverride?: CapabilityCatalogIndex,
): HandoffCommandResult {
  if (FORBIDDEN_KEYS.has(outputKey)) {
    return {
      ok: false,
      errorCode: 'HANDOFF_FORBIDDEN_KEY',
      message: `输出端口名包含禁止名称：${outputKey}`,
      session,
    }
  }
  const step = session.workflow.steps.find(s => s.id === stepId)
  if (!step) {
    return { ok: false, errorCode: 'STEP_NOT_FOUND', message: `未找到步骤：${stepId}`, session }
  }
  const catalogIndex = getAuthoritativeCatalog(catalogOverride)
  const capEntry = catalogIndex.byCapabilityId.get(bareCapabilityId(step.capabilityId ?? ''))
  if (!capEntry || !capEntry.outputs.some(o => o.key === outputKey)) {
    return {
      ok: false,
      errorCode: 'UNKNOWN_OUTPUT_KEY',
      message: `步骤「${step.title}」不存在输出端口：${outputKey}`,
      session,
    }
  }
  const cleaned: string[] = []
  const seen = new Set<string>()
  for (const raw of fields) {
    const f = raw.trim()
    if (!f) continue
    if (f.length > HANDOFF_LIMITS.maxFieldNameLength || FORBIDDEN_KEYS.has(f)) {
      return {
        ok: false,
        errorCode: 'HANDOFF_INVALID_OUTPUT_DECLARATION',
        message: `输出「${outputKey}」包含无效字段名：${f}`,
        session,
      }
    }
    if (!seen.has(f)) {
      seen.add(f)
      cleaned.push(f)
    }
  }
  if (cleaned.length > HANDOFF_LIMITS.maxItemFields) {
    return {
      ok: false,
      errorCode: 'HANDOFF_INVALID_OUTPUT_DECLARATION',
      message: `输出「${outputKey}」字段数量超过上限（${HANDOFF_LIMITS.maxItemFields}）。`,
      session,
    }
  }
  const prev = session.declaredOutputItemFieldsByStepId[stepId]?.[outputKey] ?? []
  if (prev.length === cleaned.length && prev.every((f, i) => f === cleaned[i])) {
    return { ok: true, session, changed: false, selectedStepId: stepId }
  }
  const nextDeclared = cloneDeclaredOutputFieldsByStepId(session.declaredOutputItemFieldsByStepId)
  const stepMap: Record<string, readonly string[]> = { ...(nextDeclared[stepId] ?? {}) }
  if (cleaned.length > 0) {
    stepMap[outputKey] = cleaned
  } else {
    delete stepMap[outputKey]
  }
  if (Object.keys(stepMap).length > 0) {
    nextDeclared[stepId] = stepMap
  } else {
    delete nextDeclared[stepId]
  }
  return {
    ok: true,
    changed: true,
    selectedStepId: stepId,
    session: reassessHandoffSession(
      {
        ...session,
        sessionRevision: session.sessionRevision + 1,
        declaredOutputItemFieldsByStepId: nextDeclared,
      },
      catalogIndex,
    ),
  }
}

export function updateHandoffDraftTitle(
  session: HandoffMappedSession,
  nextLabel: string,
): HandoffCommandResult {
  const trimmed = nextLabel.slice(0, 80)
  if (trimmed === session.workflow.label) {
    return { ok: true, session, changed: false }
  }
  return {
    ok: true,
    changed: true,
    session: {
      ...session,
      sessionRevision: session.sessionRevision + 1,
      workflow: { ...session.workflow, label: trimmed },
    },
  }
}

export function updateHandoffStepTitle(
  session: HandoffMappedSession,
  stepId: string,
  nextTitle: string,
): HandoffCommandResult {
  const target = session.workflow.steps.find(s => s.id === stepId)
  if (!target) {
    return { ok: false, errorCode: 'STEP_NOT_FOUND', message: `未找到步骤：${stepId}`, session }
  }
  const trimmed = nextTitle.slice(0, 60)
  if (trimmed === target.title) {
    return { ok: true, session, changed: false, selectedStepId: stepId }
  }
  const nextSteps = session.workflow.steps.map(st =>
    st.id === stepId ? { ...st, title: trimmed } : st,
  )
  return {
    ok: true,
    changed: true,
    selectedStepId: stepId,
    session: reassessHandoffSession({
      ...session,
      sessionRevision: session.sessionRevision + 1,
      workflow: { ...session.workflow, steps: nextSteps },
    }),
  }
}

function nextUniqueInputName(existing: readonly HandoffInputSpec[]): string {
  const used = new Set(existing.map(i => i.name))
  let seq = 1
  while (used.has(`input_${seq}`)) {
    seq += 1
  }
  return `input_${seq}`
}

export function addHandoffInput(
  session: HandoffMappedSession,
  spec?: Partial<Pick<HandoffInputSpec, 'name' | 'label' | 'type' | 'required'>>,
): HandoffCommandResult {
  if (session.inputs.length >= HANDOFF_LIMITS.maxInputs) {
    return {
      ok: false,
      errorCode: 'HANDOFF_INPUT_LIMIT_EXCEEDED',
      message: `输入数量已达上限（${HANDOFF_LIMITS.maxInputs}），无法继续新增。`,
      session,
    }
  }
  const rawName = spec?.name !== undefined ? spec.name : nextUniqueInputName(session.inputs)
  const validName = isValidHandoffInputName(rawName)
  if (!validName.ok) {
    return { ok: false, errorCode: 'HANDOFF_INVALID_INPUT_DECLARATION', message: validName.message, session }
  }
  if (session.inputs.some(i => i.name === validName.name)) {
    return {
      ok: false,
      errorCode: 'HANDOFF_DUPLICATE_INPUT_NAME',
      message: `输入符号名「${validName.name}」已存在。`,
      session,
    }
  }
  const nextType: ParameterType =
    spec?.type && VALID_PARAMETER_TYPES.has(spec.type) ? spec.type : 'string'
  const newInput: HandoffInputSpec = {
    name: validName.name,
    label: spec?.label ?? `运行输入 ${validName.name.replace(/^input_/, '') || session.inputs.length + 1}`,
    type: nextType,
    required: Boolean(spec?.required),
  }
  const nextInputs = [...session.inputs, newInput]
  return {
    ok: true,
    changed: true,
    session: reassessHandoffSession({
      ...session,
      sessionRevision: session.sessionRevision + 1,
      inputs: nextInputs,
      workflow: {
        ...session.workflow,
        inputs: projectWorkflowInputsFromEvidence(nextInputs),
      },
    }),
  }
}

export function updateHandoffInputLabel(
  session: HandoffMappedSession,
  name: string,
  nextLabel: string,
): HandoffCommandResult {
  const target = session.inputs.find(i => i.name === name)
  if (!target) {
    return { ok: false, errorCode: 'INPUT_NOT_FOUND', message: `未找到输入符号：${name}`, session }
  }
  const trimmed = nextLabel.slice(0, 80)
  if (trimmed === target.label) {
    return { ok: true, session, changed: false }
  }
  const nextInputs = session.inputs.map(i => (i.name === name ? { ...i, label: trimmed } : i))
  return {
    ok: true,
    changed: true,
    session: reassessHandoffSession({
      ...session,
      sessionRevision: session.sessionRevision + 1,
      inputs: nextInputs,
      workflow: {
        ...session.workflow,
        inputs: projectWorkflowInputsFromEvidence(nextInputs),
      },
    }),
  }
}

export function updateHandoffInputType(
  session: HandoffMappedSession,
  name: string,
  nextType: ParameterType,
): HandoffCommandResult {
  const target = session.inputs.find(i => i.name === name)
  if (!target) {
    return { ok: false, errorCode: 'INPUT_NOT_FOUND', message: `未找到输入符号：${name}`, session }
  }
  if (!VALID_PARAMETER_TYPES.has(nextType)) {
    return {
      ok: false,
      errorCode: 'HANDOFF_INVALID_INPUT_DECLARATION',
      message: `不支持的输入类型：${String(nextType)}`,
      session,
    }
  }
  if (target.type === nextType) {
    return { ok: true, session, changed: false }
  }
  const clearingArrayFields =
    target.type === 'array' &&
    nextType !== 'array' &&
    (Boolean(target.itemFields?.length) || target.itemFieldsComplete !== undefined)
  const nextInputs: HandoffInputSpec[] = session.inputs.map(i => {
    if (i.name !== name) return i
    if (i.type === 'array' && nextType !== 'array') {
      // Never retain stale array itemFields or completeness across non-array transitions
      return {
        name: i.name,
        label: i.label,
        type: nextType,
        required: i.required,
      }
    }
    return { ...i, type: nextType }
  })
  const notice = clearingArrayFields
    ? `输入「${name}」已切换为${typeLabelZh(nextType)}，原数组行内字段声明与完整性已清空。`
    : undefined
  return {
    ok: true,
    changed: true,
    notice,
    session: reassessHandoffSession({
      ...session,
      sessionRevision: session.sessionRevision + 1,
      inputs: nextInputs,
      workflow: {
        ...session.workflow,
        inputs: projectWorkflowInputsFromEvidence(nextInputs),
      },
    }),
  }
}

export function updateHandoffInputRequired(
  session: HandoffMappedSession,
  name: string,
  required: boolean,
): HandoffCommandResult {
  const target = session.inputs.find(i => i.name === name)
  if (!target) {
    return { ok: false, errorCode: 'INPUT_NOT_FOUND', message: `未找到输入符号：${name}`, session }
  }
  const nextReq = Boolean(required)
  if (Boolean(target.required) === nextReq) {
    return { ok: true, session, changed: false }
  }
  const nextInputs = session.inputs.map(i => (i.name === name ? { ...i, required: nextReq } : i))
  return {
    ok: true,
    changed: true,
    session: reassessHandoffSession({
      ...session,
      sessionRevision: session.sessionRevision + 1,
      inputs: nextInputs,
      workflow: {
        ...session.workflow,
        inputs: projectWorkflowInputsFromEvidence(nextInputs),
      },
    }),
  }
}

export function updateHandoffInputFields(
  session: HandoffMappedSession,
  name: string,
  fields: readonly string[],
  completeness?: FieldCompleteness,
): HandoffCommandResult {
  const target = session.inputs.find(i => i.name === name)
  if (!target) {
    return { ok: false, errorCode: 'INPUT_NOT_FOUND', message: `未找到输入符号：${name}`, session }
  }
  const cleaned: string[] = []
  const seen = new Set<string>()
  for (const raw of fields) {
    const f = raw.trim()
    if (!f) continue
    if (f.length > HANDOFF_LIMITS.maxFieldNameLength || FORBIDDEN_KEYS.has(f)) {
      return {
        ok: false,
        errorCode: 'HANDOFF_INVALID_INPUT_DECLARATION',
        message: `输入「${name}」包含无效字段名：${f}`,
        session,
      }
    }
    if (!seen.has(f)) {
      seen.add(f)
      cleaned.push(f)
    }
  }
  if (cleaned.length > HANDOFF_LIMITS.maxItemFields) {
    return {
      ok: false,
      errorCode: 'HANDOFF_INVALID_INPUT_DECLARATION',
      message: `输入「${name}」字段数量超过上限（${HANDOFF_LIMITS.maxItemFields}）。`,
      session,
    }
  }

  let nextFields: string[] | undefined
  let nextComplete: boolean | undefined
  if (completeness === 'unknown') {
    nextFields = undefined
    nextComplete = undefined
  } else if (completeness === 'partial') {
    nextFields = cleaned.length > 0 ? cleaned : undefined
    nextComplete = cleaned.length > 0 ? false : undefined
  } else if (completeness === 'complete') {
    nextFields = cleaned
    nextComplete = true
  } else {
    // Entering fields NEVER auto-promotes partial declarations to complete
    nextFields = cleaned.length > 0 ? cleaned : undefined
    nextComplete =
      cleaned.length > 0 ? (target.itemFieldsComplete === true ? true : false) : undefined
  }

  const prevFields = target.itemFields
  const sameFields =
    (prevFields === undefined && nextFields === undefined) ||
    (Array.isArray(prevFields) &&
      Array.isArray(nextFields) &&
      prevFields.length === nextFields.length &&
      prevFields.every((f, idx) => f === nextFields[idx]))
  if (sameFields && target.itemFieldsComplete === nextComplete) {
    return { ok: true, session, changed: false }
  }

  const nextInputs = session.inputs.map(i => {
    if (i.name !== name) return i
    return {
      name: i.name,
      label: i.label,
      type: i.type,
      required: i.required,
      ...(nextFields !== undefined ? { itemFields: nextFields } : {}),
      ...(nextComplete !== undefined ? { itemFieldsComplete: nextComplete } : {}),
    }
  })

  return {
    ok: true,
    changed: true,
    session: reassessHandoffSession({
      ...session,
      sessionRevision: session.sessionRevision + 1,
      inputs: nextInputs,
      workflow: {
        ...session.workflow,
        inputs: projectWorkflowInputsFromEvidence(nextInputs),
      },
    }),
  }
}

export function renameHandoffInputCommand(
  session: HandoffMappedSession,
  oldName: string,
  newName: string,
): HandoffCommandResult {
  const res = renameHandoffInput(session, oldName, newName)
  if (!res.ok) {
    return { ok: false, errorCode: 'HANDOFF_INVALID_INPUT_NAME', message: res.message, session }
  }
  return {
    ok: true,
    session: res.session,
    changed: res.session.sessionRevision !== session.sessionRevision,
  }
}

export function syncHandoffInputs(
  session: HandoffMappedSession,
  nextWorkflowInputs: readonly WorkflowInputSpec[],
): HandoffCommandResult {
  if (nextWorkflowInputs.length > HANDOFF_LIMITS.maxInputs) {
    return {
      ok: false,
      errorCode: 'HANDOFF_INPUT_LIMIT_EXCEEDED',
      message: `输入数量超过上限（${HANDOFF_LIMITS.maxInputs}）。`,
      session,
    }
  }
  const prevByName = new Map(session.inputs.map(i => [i.name, i]))
  const seenNames = new Set<string>()
  const nextInputs: HandoffInputSpec[] = []
  let clearedArrayFields = false

  for (const raw of nextWorkflowInputs) {
    const validName = isValidHandoffInputName(raw.name)
    if (!validName.ok) {
      return { ok: false, errorCode: 'HANDOFF_INVALID_INPUT_DECLARATION', message: validName.message, session }
    }
    if (seenNames.has(validName.name)) {
      return {
        ok: false,
        errorCode: 'HANDOFF_DUPLICATE_INPUT_NAME',
        message: `存在重复的输入符号名：${validName.name}`,
        session,
      }
    }
    if (!VALID_PARAMETER_TYPES.has(raw.type)) {
      return {
        ok: false,
        errorCode: 'HANDOFF_INVALID_INPUT_DECLARATION',
        message: `不支持的输入类型：${String(raw.type)}`,
        session,
      }
    }
    seenNames.add(validName.name)
    const prev = prevByName.get(validName.name)
    const droppedArray =
      prev?.type === 'array' &&
      raw.type !== 'array' &&
      (Boolean(prev.itemFields?.length) || prev.itemFieldsComplete !== undefined)
    if (droppedArray) clearedArrayFields = true

    nextInputs.push({
      name: validName.name,
      label: typeof raw.label === 'string' ? raw.label : validName.name,
      type: raw.type,
      required: Boolean(raw.required),
      ...(prev && !droppedArray && raw.type === 'array' && prev.itemFields
        ? { itemFields: [...prev.itemFields] }
        : {}),
      ...(prev && !droppedArray && raw.type === 'array' && prev.itemFieldsComplete !== undefined
        ? { itemFieldsComplete: prev.itemFieldsComplete }
        : {}),
    })
  }

  const unchanged =
    nextInputs.length === session.inputs.length &&
    nextInputs.every((inp, idx) => {
      const p = session.inputs[idx]
      return (
        p &&
        p.name === inp.name &&
        p.label === inp.label &&
        p.type === inp.type &&
        Boolean(p.required) === Boolean(inp.required)
      )
    })
  if (unchanged) {
    return { ok: true, session, changed: false }
  }

  return {
    ok: true,
    changed: true,
    notice: clearedArrayFields ? '输入从数组切换为非数组，原行内字段声明与完整性已清空。' : undefined,
    session: reassessHandoffSession({
      ...session,
      sessionRevision: session.sessionRevision + 1,
      inputs: nextInputs,
      workflow: {
        ...session.workflow,
        inputs: projectWorkflowInputsFromEvidence(nextInputs),
      },
    }),
  }
}

export interface HandoffReviewHostContext {
  scopeToken: string
  sourceRevision: number
  graphContentId: string
  catalogSignature: string
  rulesVersion: string
  contentDigest: string
  hostEpoch: number
}

interface HandoffReviewTicketRecord extends HandoffReviewHostContext {
  ticketId: string
  consumed: boolean
}

export interface HandoffReviewAuthority {
  registerReview: (context: HandoffReviewHostContext) => string
  verifyTicket: (
    ticketId: string,
    currentHostEpoch: number,
  ) => { ok: true; context: HandoffReviewHostContext } | { ok: false; reason: string }
  consumeTicket: (ticketId: string) => void
  invalidateAll: () => void
  getActiveTicketId: () => string
}

export function createHandoffReviewAuthority(): HandoffReviewAuthority {
  let seq = 0
  let activeTicket: HandoffReviewTicketRecord | null = null

  return {
    registerReview(context) {
      seq += 1
      const ticketId = `ko-review-ticket-${seq}`
      activeTicket = {
        ...context,
        ticketId,
        consumed: false,
      }
      return ticketId
    },
    verifyTicket(ticketId, currentHostEpoch) {
      if (!activeTicket || !ticketId || activeTicket.ticketId !== ticketId) {
        return { ok: false, reason: '审阅凭据不存在或已失效，请重新检查后再打开。' }
      }
      if (activeTicket.consumed) {
        return { ok: false, reason: '该审阅确认已使用，请勿重复提交。' }
      }
      if (activeTicket.hostEpoch !== currentHostEpoch) {
        return { ok: false, reason: '账号或会话已切换，旧的审阅凭据已作废，请重新检查。' }
      }
      return {
        ok: true,
        context: {
          scopeToken: activeTicket.scopeToken,
          sourceRevision: activeTicket.sourceRevision,
          graphContentId: activeTicket.graphContentId,
          catalogSignature: activeTicket.catalogSignature,
          rulesVersion: activeTicket.rulesVersion,
          contentDigest: activeTicket.contentDigest,
          hostEpoch: activeTicket.hostEpoch,
        },
      }
    },
    consumeTicket(ticketId) {
      if (activeTicket && activeTicket.ticketId === ticketId) {
        activeTicket.consumed = true
      }
    },
    invalidateAll() {
      activeTicket = null
    },
    getActiveTicketId() {
      return activeTicket && !activeTicket.consumed ? activeTicket.ticketId : ''
    },
  }
}

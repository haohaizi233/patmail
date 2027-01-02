// Pure, immutable, in-memory draft store with monotonic non-recycling step IDs,
// atomic single-action history, and safe move/delete previews.
// Zero persistence (no localStorage, IndexedDB, chrome.storage, URL, or telemetry writes).

import type { ParameterBinding } from '../../workflow/capabilities/types'
import type {
  BrokenBindingRef,
  CapabilityCatalogEntry,
  DraftInputDeclaration,
  DraftLimits,
  DraftSnapshot,
  DraftState,
  DraftStep,
  DraftTransitionResult,
  DraftVariableDeclaration,
  MoveStepBlocker,
  MoveStepPreview,
  RemoveStepConsumer,
  RemoveStepPreview,
  StepIdAllocator,
} from './types'

export const DEFAULT_DRAFT_LIMITS: DraftLimits = Object.freeze({
  maxSteps: 32,
  maxBindings: 128,
  maxHistory: 50,
})

function cloneSnapshot(snap: DraftSnapshot): DraftSnapshot {
  return {
    inputs: snap.inputs.map(i => ({ ...i, ...(i.itemFields ? { itemFields: [...i.itemFields] } : {}) })),
    variables: snap.variables.map(v => ({ ...v, ...(v.itemFields ? { itemFields: [...v.itemFields] } : {}) })),
    steps: snap.steps.map(s => ({
      ...s,
      bindings: Object.fromEntries(
        Object.entries(s.bindings).map(([k, b]) => [k, { ...b }]),
      ),
      ...(s.brokenBindings && Object.keys(s.brokenBindings).length > 0
        ? {
            brokenBindings: Object.fromEntries(
              Object.entries(s.brokenBindings).map(([k, ref]) => [k, { ...ref }]),
            ),
          }
        : {}),
      ...(s.declaredOutputItemFields
        ? {
            declaredOutputItemFields: Object.fromEntries(
              Object.entries(s.declaredOutputItemFields).map(([k, arr]) => [k, [...arr]]),
            ),
          }
        : {}),
    })),
    ...(snap.selectedStepId !== undefined ? { selectedStepId: snap.selectedStepId } : {}),
  }
}

function countBindings(steps: readonly DraftStep[]): number {
  let n = 0
  for (const s of steps) n += Object.keys(s.bindings).length
  return n
}

function bindingsEqual(a: ParameterBinding | undefined, b: ParameterBinding | undefined): boolean {
  if (!a || !b) return false
  if (a.source !== b.source) return false
  if (a.source === 'step' && b.source === 'step') {
    return a.stepId === b.stepId && a.path === b.path
  }
  if (a.source === 'input' && b.source === 'input') {
    return a.name === b.name
  }
  if (a.source === 'variable' && b.source === 'variable') {
    return a.name === b.name
  }
  if (a.source === 'context' && b.source === 'context') {
    return a.key === b.key
  }
  if (a.source === 'template' && b.source === 'template') {
    return a.templateId === b.templateId && a.field === b.field
  }
  if (a.source === 'const' && b.source === 'const') {
    return Object.is(a.value, b.value) || JSON.stringify(a.value) === JSON.stringify(b.value)
  }
  return false
}

function collectIssuedSet(state: DraftState, extraIds: readonly string[] = []): Set<string> {
  const set = new Set<string>(state.issuedStepIds ?? [])
  for (const s of state.steps) set.add(s.stepId)
  for (const id of extraIds) {
    if (id) set.add(id)
  }
  return set
}

function mergeIssuedIds(state: DraftState, nextSnap: DraftSnapshot, extraIds: readonly string[] = []): string[] {
  const set = new Set<string>(state.issuedStepIds ?? [])
  for (const s of state.steps) set.add(s.stepId)
  for (const s of nextSnap.steps) set.add(s.stepId)
  for (const id of extraIds) {
    if (id) set.add(id)
  }
  return [...set]
}

function pushHistory(
  state: DraftState,
  nextSnap: DraftSnapshot,
  options: {
    extraIssuedIds?: readonly string[]
    nextStepSeq?: number
    prevSelectedStepId?: string | null
  } = {},
): DraftState {
  const prevSnap: DraftSnapshot = cloneSnapshot({
    inputs: state.inputs,
    variables: state.variables,
    steps: state.steps,
    selectedStepId: options.prevSelectedStepId !== undefined ? options.prevSelectedStepId : (state.selectedStepId ?? null),
  })
  const nextPast = [...state.past, prevSnap]
  const trimmedPast =
    nextPast.length > state.limits.maxHistory
      ? nextPast.slice(nextPast.length - state.limits.maxHistory)
      : nextPast
  const clonedNext = cloneSnapshot(nextSnap)
  return {
    ...clonedNext,
    past: trimmedPast,
    future: [],
    limits: state.limits,
    dirty: true,
    revision: (state.revision ?? 0) + 1,
    nextStepSeq: Math.max(state.nextStepSeq ?? 1, options.nextStepSeq ?? (state.nextStepSeq ?? 1)),
    issuedStepIds: mergeIssuedIds(state, clonedNext, options.extraIssuedIds),
  }
}

function allocateStepId(
  issuedIds: ReadonlySet<string>,
  nextSeq: number,
  capabilityId: string,
  customAllocator?: StepIdAllocator,
): { stepId: string; nextSeq: number } {
  if (customAllocator) {
    const raw = String(customAllocator(capabilityId, issuedIds, nextSeq) ?? '').trim()
    if (raw && !issuedIds.has(raw)) {
      return { stepId: raw, nextSeq: nextSeq + 1 }
    }
  }
  const prefix = capabilityId.split('.').pop() || 'step'
  let n = 1
  let candidate = `${prefix}-${n}`
  while (issuedIds.has(candidate)) {
    n += 1
    candidate = `${prefix}-${n}`
  }
  return { stepId: candidate, nextSeq: Math.max(nextSeq + 1, n + 1) }
}

function clearBrokenBinding(
  brokenBindings: Record<string, BrokenBindingRef> | undefined,
  parameterKey: string,
): Record<string, BrokenBindingRef> | undefined {
  if (!brokenBindings || !Object.prototype.hasOwnProperty.call(brokenBindings, parameterKey)) {
    return brokenBindings
  }
  const next = { ...brokenBindings }
  delete next[parameterKey]
  return Object.keys(next).length > 0 ? next : undefined
}

export function createEmptyDraft(limits: Partial<DraftLimits> = {}): DraftState {
  return {
    inputs: [],
    variables: [],
    steps: [],
    selectedStepId: null,
    past: [],
    future: [],
    limits: {
      maxSteps: limits.maxSteps ?? DEFAULT_DRAFT_LIMITS.maxSteps,
      maxBindings: limits.maxBindings ?? DEFAULT_DRAFT_LIMITS.maxBindings,
      maxHistory: limits.maxHistory ?? DEFAULT_DRAFT_LIMITS.maxHistory,
    },
    dirty: false,
    revision: 0,
    nextStepSeq: 1,
    issuedStepIds: [],
  }
}

export function addDraftInput(state: DraftState, input: DraftInputDeclaration): DraftTransitionResult {
  const name = input.name.trim()
  if (!name) return { ok: false, state, errorCode: 'EMPTY_INPUT_NAME', message: '输入符号名不能为空。' }
  if (state.inputs.some(i => i.name === name)) {
    const nextSnap = cloneSnapshot(state)
    const idx = nextSnap.inputs.findIndex(i => i.name === name)
    const updated = [...nextSnap.inputs]
    updated[idx] = { ...input, name }
    return { ok: true, state: pushHistory(state, { ...nextSnap, inputs: updated }) }
  }
  return {
    ok: true,
    state: pushHistory(state, {
      ...state,
      inputs: [...state.inputs, { ...input, name }],
    }),
  }
}

export function removeDraftInput(state: DraftState, name: string): DraftTransitionResult {
  return {
    ok: true,
    state: pushHistory(state, {
      ...state,
      inputs: state.inputs.filter(i => i.name !== name),
    }),
  }
}

export function addDraftVariable(state: DraftState, variable: DraftVariableDeclaration): DraftTransitionResult {
  const name = variable.name.trim()
  if (!name) return { ok: false, state, errorCode: 'EMPTY_VARIABLE_NAME', message: '变量名不能为空。' }
  const next = state.variables.filter(v => v.name !== name)
  return {
    ok: true,
    state: pushHistory(state, {
      ...state,
      variables: [...next, { ...variable, name }],
    }),
  }
}

export function addDraftStep(
  state: DraftState,
  entry: CapabilityCatalogEntry,
  options: { stepId?: string; idAllocator?: StepIdAllocator; prevSelectedStepId?: string | null } = {},
): DraftTransitionResult {
  if (!entry.inRegistry || !entry.definition || !entry.connectable) {
    return {
      ok: false,
      state,
      errorCode: 'CAPABILITY_NOT_CONNECTABLE',
      message: `能力「${entry.title}」当前不可加入预演。`,
    }
  }
  if (state.steps.length >= state.limits.maxSteps) {
    return {
      ok: false,
      state,
      errorCode: 'STEP_LIMIT_EXCEEDED',
      message: `预演步骤数量已达上限（${state.limits.maxSteps}），已保留现有草稿。`,
    }
  }
  const livingIds = new Set(state.steps.map(s => s.stepId))
  const issuedSet = collectIssuedSet(state)
  let stepId: string
  let nextSeq = state.nextStepSeq ?? 1
  if (options.stepId !== undefined) {
    const trimmed = options.stepId.trim()
    if (!trimmed) {
      return {
        ok: false,
        state,
        errorCode: 'EMPTY_STEP_ID',
        message: '步骤 ID 不能为空。',
      }
    }
    if (livingIds.has(trimmed)) {
      return {
        ok: false,
        state,
        errorCode: 'DUPLICATE_STEP_ID',
        message: `步骤 ID ${trimmed} 已存在。`,
      }
    }
    if (issuedSet.has(trimmed)) {
      return {
        ok: false,
        state,
        errorCode: 'STEP_ID_ALREADY_ISSUED',
        message: `步骤 ID ${trimmed} 在当前会话已使用过，禁止复用历史 ID。`,
      }
    }
    stepId = trimmed
    nextSeq = nextSeq + 1
  } else {
    const alloc = allocateStepId(issuedSet, nextSeq, entry.capabilityId, options.idAllocator)
    stepId = alloc.stepId
    nextSeq = alloc.nextSeq
  }
  const newStep: DraftStep = {
    stepId,
    capabilityId: entry.capabilityId,
    capabilityVersion: entry.version ?? 1,
    title: entry.title,
    bindings: {},
  }
  return {
    ok: true,
    createdStepId: stepId,
    selectedStepId: stepId,
    state: pushHistory(
      state,
      {
        ...state,
        steps: [...state.steps, newStep],
        selectedStepId: stepId,
      },
      {
        extraIssuedIds: [stepId],
        nextStepSeq: nextSeq,
        prevSelectedStepId: options.prevSelectedStepId,
      },
    ),
  }
}

export function addStepAndBind(
  state: DraftState,
  entry: CapabilityCatalogEntry,
  parameterKey: string,
  binding: ParameterBinding,
  options: {
    stepId?: string
    idAllocator?: StepIdAllocator
    prevSelectedStepId?: string | null
    validateCandidate?: (
      candidate: DraftSnapshot,
      createdStepId: string,
    ) => { ok: boolean; errorCode?: string; message?: string }
  } = {},
): DraftTransitionResult {
  if (!entry.inRegistry || !entry.definition || !entry.connectable) {
    return {
      ok: false,
      state,
      errorCode: 'CAPABILITY_NOT_CONNECTABLE',
      message: `能力「${entry.title}」当前不可加入预演。`,
    }
  }
  if (state.steps.length >= state.limits.maxSteps) {
    return {
      ok: false,
      state,
      errorCode: 'STEP_LIMIT_EXCEEDED',
      message: `预演步骤数量已达上限（${state.limits.maxSteps}），已保留现有草稿。`,
    }
  }
  if (countBindings(state.steps) + 1 > state.limits.maxBindings) {
    return {
      ok: false,
      state,
      errorCode: 'BINDING_LIMIT_EXCEEDED',
      message: `预演绑定数量已达上限（${state.limits.maxBindings}），已保留现有草稿。`,
    }
  }
  const livingIds = new Set(state.steps.map(s => s.stepId))
  const issuedSet = collectIssuedSet(state)
  let stepId: string
  let nextSeq = state.nextStepSeq ?? 1
  if (options.stepId !== undefined) {
    const trimmed = options.stepId.trim()
    if (!trimmed) {
      return { ok: false, state, errorCode: 'EMPTY_STEP_ID', message: '步骤 ID 不能为空。' }
    }
    if (livingIds.has(trimmed)) {
      return { ok: false, state, errorCode: 'DUPLICATE_STEP_ID', message: `步骤 ID ${trimmed} 已存在。` }
    }
    if (issuedSet.has(trimmed)) {
      return {
        ok: false,
        state,
        errorCode: 'STEP_ID_ALREADY_ISSUED',
        message: `步骤 ID ${trimmed} 在当前会话已使用过，禁止复用历史 ID。`,
      }
    }
    stepId = trimmed
    nextSeq = nextSeq + 1
  } else {
    const alloc = allocateStepId(issuedSet, nextSeq, entry.capabilityId, options.idAllocator)
    stepId = alloc.stepId
    nextSeq = alloc.nextSeq
  }

  const newStep: DraftStep = {
    stepId,
    capabilityId: entry.capabilityId,
    capabilityVersion: entry.version ?? 1,
    title: entry.title,
    bindings: { [parameterKey]: { ...binding } },
  }
  const candidate: DraftSnapshot = cloneSnapshot({
    inputs: state.inputs,
    variables: state.variables,
    steps: [...state.steps, newStep],
    selectedStepId: stepId,
  })

  if (options.validateCandidate) {
    const check = options.validateCandidate(candidate, stepId)
    if (!check.ok) {
      return {
        ok: false,
        state,
        errorCode: check.errorCode ?? 'INVALID_CANDIDATE_BINDING',
        message: check.message ?? '无法建立连接，已保留现有草稿。',
      }
    }
  }

  return {
    ok: true,
    createdStepId: stepId,
    selectedStepId: stepId,
    state: pushHistory(state, candidate, {
      extraIssuedIds: [stepId],
      nextStepSeq: nextSeq,
      prevSelectedStepId: options.prevSelectedStepId,
    }),
  }
}

export function duplicateDraftStep(
  state: DraftState,
  stepId: string,
  options: { idAllocator?: StepIdAllocator; prevSelectedStepId?: string | null } = {},
): DraftTransitionResult {
  const idx = state.steps.findIndex(s => s.stepId === stepId)
  if (idx < 0) return { ok: false, state, errorCode: 'STEP_NOT_FOUND', message: `未找到步骤：${stepId}` }
  if (state.steps.length >= state.limits.maxSteps) {
    return {
      ok: false,
      state,
      errorCode: 'STEP_LIMIT_EXCEEDED',
      message: `预演步骤数量已达上限（${state.limits.maxSteps}），无法复制。`,
    }
  }
  const src = state.steps[idx]
  const issuedSet = collectIssuedSet(state)
  const alloc = allocateStepId(issuedSet, state.nextStepSeq ?? 1, src.capabilityId, options.idAllocator)
  const newId = alloc.stepId
  const copy: DraftStep = {
    ...src,
    stepId: newId,
    bindings: Object.fromEntries(Object.entries(src.bindings).map(([k, b]) => [k, { ...b }])),
    ...(src.brokenBindings
      ? {
          brokenBindings: Object.fromEntries(
            Object.entries(src.brokenBindings).map(([k, ref]) => [k, { ...ref }]),
          ),
        }
      : {}),
  }
  if (countBindings([...state.steps, copy]) > state.limits.maxBindings) {
    return {
      ok: false,
      state,
      errorCode: 'BINDING_LIMIT_EXCEEDED',
      message: `复制后绑定数量将超过上限（${state.limits.maxBindings}）。`,
    }
  }
  const nextSteps = [...state.steps]
  nextSteps.splice(idx + 1, 0, copy)
  return {
    ok: true,
    createdStepId: newId,
    selectedStepId: newId,
    state: pushHistory(
      state,
      { ...state, steps: nextSteps, selectedStepId: newId },
      {
        extraIssuedIds: [newId],
        nextStepSeq: alloc.nextSeq,
        prevSelectedStepId: options.prevSelectedStepId,
      },
    ),
  }
}

export function previewMoveStep(
  state: DraftState,
  stepId: string,
  targetIndex: number,
): MoveStepPreview {
  const fromIdx = state.steps.findIndex(s => s.stepId === stepId)
  if (fromIdx < 0) {
    return {
      allowed: false,
      fromIndex: -1,
      targetIndex,
      minAllowedIndex: 0,
      maxAllowedIndex: Math.max(0, state.steps.length - 1),
      affectedUpstream: [],
      affectedDownstream: [],
      upstreamBlockers: [],
      downstreamBlockers: [],
      reason: `未找到步骤：${stepId}`,
    }
  }
  const clamped = Math.max(0, Math.min(state.steps.length - 1, targetIndex))
  const step = state.steps[fromIdx]

  // Compute exact feasible index range relative to remaining steps
  const others = state.steps.filter((_, i) => i !== fromIdx)
  let minAllowedIndex = 0
  let maxAllowedIndex = others.length
  const upIds = new Set<string>()
  for (const b of Object.values(step.bindings)) {
    if (b.source === 'step') upIds.add(b.stepId)
  }
  for (let i = 0; i < others.length; i += 1) {
    const other = others[i]
    if (upIds.has(other.stepId)) {
      minAllowedIndex = Math.max(minAllowedIndex, i + 1)
    }
    if (Object.values(other.bindings).some(b => b.source === 'step' && b.stepId === stepId)) {
      maxAllowedIndex = Math.min(maxAllowedIndex, i)
    }
  }

  const reordered = [...others]
  reordered.splice(clamped, 0, step)
  const newPos = new Map(reordered.map((s, i) => [s.stepId, i]))
  const movedPos = newPos.get(stepId) ?? 0

  const upstreamMap = new Map<string, MoveStepBlocker>()
  for (const [paramKey, b] of Object.entries(step.bindings)) {
    if (b.source !== 'step') continue
    const upPos = newPos.get(b.stepId)
    if (upPos !== undefined && upPos > movedPos) {
      const upStep = state.steps.find(s => s.stepId === b.stepId)
      const entry = upstreamMap.get(b.stepId) ?? {
        stepId: b.stepId,
        title: upStep?.title ?? b.stepId,
        parameterKeys: [],
      }
      entry.parameterKeys.push(paramKey)
      upstreamMap.set(b.stepId, entry)
    }
  }

  const downstreamMap = new Map<string, MoveStepBlocker>()
  for (const s of reordered) {
    if (s.stepId === stepId) continue
    const sPos = newPos.get(s.stepId) ?? 0
    if (sPos >= movedPos) continue
    for (const [paramKey, b] of Object.entries(s.bindings)) {
      if (b.source === 'step' && b.stepId === stepId) {
        const entry = downstreamMap.get(s.stepId) ?? {
          stepId: s.stepId,
          title: s.title,
          parameterKeys: [],
        }
        entry.parameterKeys.push(paramKey)
        downstreamMap.set(s.stepId, entry)
      }
    }
  }

  const upstreamBlockers = [...upstreamMap.values()]
  const downstreamBlockers = [...downstreamMap.values()]
  const affectedUpstream = upstreamBlockers.map(b => b.stepId)
  const affectedDownstream = downstreamBlockers.map(b => b.stepId)
  const allowed = upstreamBlockers.length === 0 && downstreamBlockers.length === 0

  let reason: string | null = null
  if (!allowed) {
    const parts: string[] = []
    if (upstreamBlockers.length > 0) {
      parts.push(
        `依赖上游：${upstreamBlockers.map(b => `「${b.title}」(${b.parameterKeys.join('、')})`).join('、')}`,
      )
    }
    if (downstreamBlockers.length > 0) {
      parts.push(
        `被下游引用：${downstreamBlockers.map(b => `「${b.title}」(${b.parameterKeys.join('、')})`).join('、')}`,
      )
    }
    const rangeHint =
      minAllowedIndex <= maxAllowedIndex
        ? `当前可移动位置为第 ${minAllowedIndex + 1}–${maxAllowedIndex + 1} 位`
        : '当前存在双向冲突，请先调整绑定'
    reason = `无法移动「${step.title}」到第 ${clamped + 1} 位：${parts.join('；')}。${rangeHint}，已保留原顺序。`
  }

  return {
    allowed,
    fromIndex: fromIdx,
    targetIndex: clamped,
    minAllowedIndex,
    maxAllowedIndex,
    affectedUpstream,
    affectedDownstream,
    upstreamBlockers,
    downstreamBlockers,
    reason,
  }
}

export function moveDraftStep(
  state: DraftState,
  stepId: string,
  targetIndex: number,
  options: { prevSelectedStepId?: string | null } = {},
): DraftTransitionResult {
  const fromIdx = state.steps.findIndex(s => s.stepId === stepId)
  if (fromIdx < 0) return { ok: false, state, errorCode: 'STEP_NOT_FOUND', message: `未找到步骤：${stepId}` }
  const preview = previewMoveStep(state, stepId, targetIndex)
  if (!preview.allowed) {
    return {
      ok: false,
      state,
      errorCode: 'ILLEGAL_STEP_ORDER',
      message: preview.reason ?? '移动将破坏步骤依赖顺序，已保留原顺序。',
    }
  }
  if (preview.targetIndex === fromIdx) return { ok: true, state, noop: true }
  const nextSteps = [...state.steps]
  const [moved] = nextSteps.splice(fromIdx, 1)
  nextSteps.splice(preview.targetIndex, 0, moved)
  return {
    ok: true,
    selectedStepId: state.selectedStepId ?? stepId,
    state: pushHistory(
      state,
      { ...state, steps: nextSteps, selectedStepId: state.selectedStepId ?? stepId },
      { prevSelectedStepId: options.prevSelectedStepId },
    ),
  }
}

export function previewRemoveStep(state: DraftState, stepId: string): RemoveStepPreview {
  const target = state.steps.find(s => s.stepId === stepId)
  const affectedConsumers: RemoveStepConsumer[] = []
  for (const s of state.steps) {
    if (s.stepId === stepId) continue
    const parameterKeys = Object.entries(s.bindings)
      .filter(([, b]) => b.source === 'step' && b.stepId === stepId)
      .map(([k]) => k)
    if (parameterKeys.length > 0) {
      affectedConsumers.push({
        stepId: s.stepId,
        stepTitle: s.title,
        parameterKeys,
      })
    }
  }
  const summary =
    affectedConsumers.length === 0
      ? `确认移除「${target?.title ?? stepId}」？当前没有下游步骤引用它。`
      : `移除「${target?.title ?? stepId}」后，${affectedConsumers
          .map(c => `「${c.stepTitle} · ${c.parameterKeys.join('、')}」`)
          .join('、')}将失去上游来源（不会自动改接到其他步骤）。`
  return {
    dependentSteps: affectedConsumers.map(c => c.stepId),
    affectedConsumers,
    summary,
  }
}

/** Never auto-rewires downstream bindings to adjacent same-capability steps! */
export function removeDraftStep(
  state: DraftState,
  stepId: string,
  options: { prevSelectedStepId?: string | null } = {},
): DraftTransitionResult {
  const removedIdx = state.steps.findIndex(s => s.stepId === stepId)
  if (removedIdx < 0) {
    return { ok: false, state, errorCode: 'STEP_NOT_FOUND', message: `未找到步骤：${stepId}` }
  }
  const removed = state.steps[removedIdx]
  const nextSteps = state.steps
    .filter(s => s.stepId !== stepId)
    .map(s => {
      let nextBroken: Record<string, BrokenBindingRef> | undefined = s.brokenBindings
        ? { ...s.brokenBindings }
        : undefined
      for (const [paramKey, b] of Object.entries(s.bindings)) {
        if (b.source === 'step' && b.stepId === stepId) {
          if (!nextBroken) nextBroken = {}
          nextBroken[paramKey] = {
            previousStepId: stepId,
            previousStepTitle: removed.title,
            previousPath: b.path,
            reason: 'upstream_removed',
          }
        }
      }
      return nextBroken ? { ...s, brokenBindings: nextBroken } : s
    })

  const nextSelectedStepId =
    nextSteps.length > 0
      ? nextSteps[Math.min(removedIdx, nextSteps.length - 1)].stepId
      : null

  return {
    ok: true,
    selectedStepId: nextSelectedStepId,
    state: pushHistory(
      state,
      {
        ...state,
        steps: nextSteps,
        selectedStepId: nextSelectedStepId,
      },
      { prevSelectedStepId: options.prevSelectedStepId },
    ),
  }
}

export function bindStepParameter(
  state: DraftState,
  stepId: string,
  parameterKey: string,
  binding: ParameterBinding,
  options: { prevSelectedStepId?: string | null } = {},
): DraftTransitionResult {
  const idx = state.steps.findIndex(s => s.stepId === stepId)
  if (idx < 0) return { ok: false, state, errorCode: 'STEP_NOT_FOUND', message: `未找到步骤：${stepId}` }
  const target = state.steps[idx]
  const existing = target.bindings[parameterKey]
  if (bindingsEqual(existing, binding)) {
    return { ok: true, state, noop: true, selectedStepId: state.selectedStepId ?? stepId }
  }
  const isNewKey = !Object.prototype.hasOwnProperty.call(target.bindings, parameterKey)
  if (isNewKey && countBindings(state.steps) >= state.limits.maxBindings) {
    return {
      ok: false,
      state,
      errorCode: 'BINDING_LIMIT_EXCEEDED',
      message: `预演绑定数量已达上限（${state.limits.maxBindings}），已保留现有草稿。`,
    }
  }
  const nextSteps = state.steps.map((s, i) => {
    if (i !== idx) return s
    const nextBroken = clearBrokenBinding(s.brokenBindings, parameterKey)
    const updated: DraftStep = {
      ...s,
      bindings: { ...s.bindings, [parameterKey]: { ...binding } },
    }
    if (nextBroken) updated.brokenBindings = nextBroken
    else delete updated.brokenBindings
    return updated
  })
  return {
    ok: true,
    selectedStepId: state.selectedStepId ?? stepId,
    state: pushHistory(
      state,
      { ...state, steps: nextSteps, selectedStepId: state.selectedStepId ?? stepId },
      { prevSelectedStepId: options.prevSelectedStepId },
    ),
  }
}

export function unbindStepParameter(
  state: DraftState,
  stepId: string,
  parameterKey: string,
  options: { prevSelectedStepId?: string | null } = {},
): DraftTransitionResult {
  const idx = state.steps.findIndex(s => s.stepId === stepId)
  if (idx < 0) return { ok: false, state, errorCode: 'STEP_NOT_FOUND', message: `未找到步骤：${stepId}` }
  const hasBinding = Object.prototype.hasOwnProperty.call(state.steps[idx].bindings, parameterKey)
  const hasBroken = Boolean(state.steps[idx].brokenBindings?.[parameterKey])
  if (!hasBinding && !hasBroken) {
    return { ok: true, state, noop: true }
  }
  const nextSteps = state.steps.map((s, i) => {
    if (i !== idx) return s
    const nextBindings = { ...s.bindings }
    delete nextBindings[parameterKey]
    const nextBroken = clearBrokenBinding(s.brokenBindings, parameterKey)
    const updated: DraftStep = { ...s, bindings: nextBindings }
    if (nextBroken) updated.brokenBindings = nextBroken
    else delete updated.brokenBindings
    return updated
  })
  return {
    ok: true,
    selectedStepId: state.selectedStepId ?? stepId,
    state: pushHistory(
      state,
      { ...state, steps: nextSteps, selectedStepId: state.selectedStepId ?? stepId },
      { prevSelectedStepId: options.prevSelectedStepId },
    ),
  }
}

export function setStepDeclaredOutputFields(
  state: DraftState,
  stepId: string,
  outputKey: string,
  fields: readonly string[],
  options: { prevSelectedStepId?: string | null } = {},
): DraftTransitionResult {
  const idx = state.steps.findIndex(s => s.stepId === stepId)
  if (idx < 0) return { ok: false, state, errorCode: 'STEP_NOT_FOUND', message: `未找到步骤：${stepId}` }
  const cleanKey = outputKey.trim()
  if (!cleanKey) return { ok: false, state, errorCode: 'EMPTY_OUTPUT_KEY', message: '输出端口名不能为空。' }
  const seen = new Set<string>()
  const normalized: string[] = []
  for (const raw of fields) {
    const f = raw.trim()
    if (!f || f === '__proto__' || f === 'constructor' || f === 'prototype') continue
    if (!seen.has(f)) {
      seen.add(f)
      normalized.push(f)
    }
  }
  const prev = state.steps[idx].declaredOutputItemFields?.[cleanKey] ?? []
  if (prev.length === normalized.length && prev.every((f, i) => f === normalized[i])) {
    return { ok: true, state, noop: true, selectedStepId: state.selectedStepId ?? stepId }
  }
  const nextSteps = state.steps.map((s, i) => {
    if (i !== idx) return s
    const nextMap: Record<string, readonly string[]> = { ...(s.declaredOutputItemFields ?? {}) }
    if (normalized.length > 0) {
      nextMap[cleanKey] = normalized
    } else {
      delete nextMap[cleanKey]
    }
    const updated: DraftStep = { ...s }
    if (Object.keys(nextMap).length > 0) {
      updated.declaredOutputItemFields = nextMap
    } else {
      delete updated.declaredOutputItemFields
    }
    return updated
  })
  return {
    ok: true,
    selectedStepId: state.selectedStepId ?? stepId,
    state: pushHistory(
      state,
      { ...state, steps: nextSteps, selectedStepId: state.selectedStepId ?? stepId },
      { prevSelectedStepId: options.prevSelectedStepId },
    ),
  }
}

export function undoDraft(state: DraftState): DraftTransitionResult {
  if (state.past.length === 0) return { ok: false, state, errorCode: 'NOTHING_TO_UNDO', message: '没有可撤销的操作。' }
  const previous = state.past[state.past.length - 1]
  const currentSnap: DraftSnapshot = cloneSnapshot(state)
  const restored = cloneSnapshot(previous)
  const nextIssued = mergeIssuedIds(state, restored)
  return {
    ok: true,
    selectedStepId: restored.selectedStepId ?? null,
    state: {
      ...restored,
      past: state.past.slice(0, -1),
      future: [currentSnap, ...state.future].slice(0, state.limits.maxHistory),
      limits: state.limits,
      dirty: state.past.length - 1 > 0,
      revision: (state.revision ?? 0) + 1,
      nextStepSeq: state.nextStepSeq ?? 1,
      issuedStepIds: nextIssued,
    },
  }
}

export function redoDraft(state: DraftState): DraftTransitionResult {
  if (state.future.length === 0) return { ok: false, state, errorCode: 'NOTHING_TO_REDO', message: '没有可重做的操作。' }
  const next = state.future[0]
  const currentSnap: DraftSnapshot = cloneSnapshot(state)
  const restored = cloneSnapshot(next)
  const nextIssued = mergeIssuedIds(state, restored)
  return {
    ok: true,
    selectedStepId: restored.selectedStepId ?? null,
    state: {
      ...restored,
      past: [...state.past, currentSnap].slice(-state.limits.maxHistory),
      future: state.future.slice(1),
      limits: state.limits,
      dirty: true,
      revision: (state.revision ?? 0) + 1,
      nextStepSeq: state.nextStepSeq ?? 1,
      issuedStepIds: nextIssued,
    },
  }
}

export function hasEffectiveCompositionContent(draft: DraftSnapshot): boolean {
  return draft.steps.length > 0 || draft.inputs.length > 0 || draft.variables.length > 0
}

export function resetDraft(limits: Partial<DraftLimits> = {}): DraftState {
  return createEmptyDraft(limits)
}

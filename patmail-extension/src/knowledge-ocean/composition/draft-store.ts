// Pure, immutable, in-memory draft store with bounded undo/redo history and limits.
// Zero persistence (no localStorage, IndexedDB, chrome.storage, URL, or telemetry writes).

import type { ParameterBinding } from '../../workflow/capabilities/types'
import type {
  CapabilityCatalogEntry,
  DraftInputDeclaration,
  DraftLimits,
  DraftSnapshot,
  DraftState,
  DraftTransitionResult,
  DraftVariableDeclaration,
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
      ...(s.declaredOutputItemFields
        ? {
            declaredOutputItemFields: Object.fromEntries(
              Object.entries(s.declaredOutputItemFields).map(([k, arr]) => [k, [...arr]]),
            ),
          }
        : {}),
    })),
  }
}

function countBindings(steps: readonly DraftSnapshot['steps'][number][]): number {
  let n = 0
  for (const s of steps) n += Object.keys(s.bindings).length
  return n
}

function pushHistory(state: DraftState, nextSnap: DraftSnapshot): DraftState {
  const prevSnap: DraftSnapshot = cloneSnapshot({
    inputs: state.inputs,
    variables: state.variables,
    steps: state.steps,
  })
  const nextPast = [...state.past, prevSnap]
  const trimmedPast =
    nextPast.length > state.limits.maxHistory
      ? nextPast.slice(nextPast.length - state.limits.maxHistory)
      : nextPast
  return {
    ...cloneSnapshot(nextSnap),
    past: trimmedPast,
    future: [],
    limits: state.limits,
    dirty: true,
  }
}

function makeUniqueStepId(existingIds: Set<string>, capabilityId: string): string {
  const prefix = capabilityId.split('.').pop() || 'step'
  let n = 1
  let candidate = `${prefix}-${n}`
  while (existingIds.has(candidate)) {
    n += 1
    candidate = `${prefix}-${n}`
  }
  return candidate
}

export function createEmptyDraft(limits: Partial<DraftLimits> = {}): DraftState {
  return {
    inputs: [],
    variables: [],
    steps: [],
    past: [],
    future: [],
    limits: {
      maxSteps: limits.maxSteps ?? DEFAULT_DRAFT_LIMITS.maxSteps,
      maxBindings: limits.maxBindings ?? DEFAULT_DRAFT_LIMITS.maxBindings,
      maxHistory: limits.maxHistory ?? DEFAULT_DRAFT_LIMITS.maxHistory,
    },
    dirty: false,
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
  options: { stepId?: string } = {},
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
  const existingIds = new Set(state.steps.map(s => s.stepId))
  const stepId = options.stepId?.trim() || makeUniqueStepId(existingIds, entry.capabilityId)
  if (existingIds.has(stepId)) {
    return {
      ok: false,
      state,
      errorCode: 'DUPLICATE_STEP_ID',
      message: `步骤 ID ${stepId} 已存在。`,
    }
  }
  const newStep = {
    stepId,
    capabilityId: entry.capabilityId,
    capabilityVersion: entry.version ?? 1,
    title: entry.title,
    bindings: {},
  }
  return {
    ok: true,
    createdStepId: stepId,
    state: pushHistory(state, {
      ...state,
      steps: [...state.steps, newStep],
    }),
  }
}

export function duplicateDraftStep(state: DraftState, stepId: string): DraftTransitionResult {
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
  const existingIds = new Set(state.steps.map(s => s.stepId))
  const newId = makeUniqueStepId(existingIds, src.capabilityId)
  const copy = {
    ...src,
    stepId: newId,
    bindings: Object.fromEntries(Object.entries(src.bindings).map(([k, b]) => [k, { ...b }])),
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
    state: pushHistory(state, { ...state, steps: nextSteps }),
  }
}

export function previewMoveStep(
  state: DraftState,
  stepId: string,
  targetIndex: number,
): { affectedDownstream: string[]; affectedUpstream: string[] } {
  const fromIdx = state.steps.findIndex(s => s.stepId === stepId)
  if (fromIdx < 0) return { affectedDownstream: [], affectedUpstream: [] }
  const clamped = Math.max(0, Math.min(state.steps.length - 1, targetIndex))
  const reordered = [...state.steps]
  const [moved] = reordered.splice(fromIdx, 1)
  reordered.splice(clamped, 0, moved)

  const newPos = new Map(reordered.map((s, i) => [s.stepId, i]))
  const affectedDownstream: string[] = []
  const affectedUpstream: string[] = []

  const movedPos = newPos.get(stepId) ?? 0
  for (const b of Object.values(moved.bindings)) {
    if (b.source === 'step') {
      const upPos = newPos.get(b.stepId)
      if (upPos !== undefined && upPos > movedPos) affectedUpstream.push(b.stepId)
    }
  }
  for (const s of reordered) {
    if (s.stepId === stepId) continue
    for (const b of Object.values(s.bindings)) {
      if (b.source === 'step' && b.stepId === stepId && (newPos.get(s.stepId) ?? 0) < movedPos) {
        affectedDownstream.push(s.stepId)
      }
    }
  }
  return {
    affectedDownstream: [...new Set(affectedDownstream)],
    affectedUpstream: [...new Set(affectedUpstream)],
  }
}

export function moveDraftStep(state: DraftState, stepId: string, targetIndex: number): DraftTransitionResult {
  const fromIdx = state.steps.findIndex(s => s.stepId === stepId)
  if (fromIdx < 0) return { ok: false, state, errorCode: 'STEP_NOT_FOUND', message: `未找到步骤：${stepId}` }
  const clamped = Math.max(0, Math.min(state.steps.length - 1, targetIndex))
  if (clamped === fromIdx) return { ok: true, state }
  const nextSteps = [...state.steps]
  const [moved] = nextSteps.splice(fromIdx, 1)
  nextSteps.splice(clamped, 0, moved)
  return {
    ok: true,
    state: pushHistory(state, { ...state, steps: nextSteps }),
  }
}

export function previewRemoveStep(state: DraftState, stepId: string): { dependentSteps: string[] } {
  const deps: string[] = []
  for (const s of state.steps) {
    if (s.stepId === stepId) continue
    if (Object.values(s.bindings).some(b => b.source === 'step' && b.stepId === stepId)) {
      deps.push(s.stepId)
    }
  }
  return { dependentSteps: deps }
}

/** Never auto-rewires downstream bindings to adjacent same-capability steps! */
export function removeDraftStep(state: DraftState, stepId: string): DraftTransitionResult {
  if (!state.steps.some(s => s.stepId === stepId)) {
    return { ok: false, state, errorCode: 'STEP_NOT_FOUND', message: `未找到步骤：${stepId}` }
  }
  return {
    ok: true,
    state: pushHistory(state, {
      ...state,
      steps: state.steps.filter(s => s.stepId !== stepId),
    }),
  }
}

export function bindStepParameter(
  state: DraftState,
  stepId: string,
  parameterKey: string,
  binding: ParameterBinding,
): DraftTransitionResult {
  const idx = state.steps.findIndex(s => s.stepId === stepId)
  if (idx < 0) return { ok: false, state, errorCode: 'STEP_NOT_FOUND', message: `未找到步骤：${stepId}` }
  const target = state.steps[idx]
  const isNewKey = !Object.prototype.hasOwnProperty.call(target.bindings, parameterKey)
  if (isNewKey && countBindings(state.steps) >= state.limits.maxBindings) {
    return {
      ok: false,
      state,
      errorCode: 'BINDING_LIMIT_EXCEEDED',
      message: `预演绑定数量已达上限（${state.limits.maxBindings}），已保留现有草稿。`,
    }
  }
  const nextSteps = state.steps.map((s, i) =>
    i === idx ? { ...s, bindings: { ...s.bindings, [parameterKey]: { ...binding } } } : s,
  )
  return {
    ok: true,
    state: pushHistory(state, { ...state, steps: nextSteps }),
  }
}

export function unbindStepParameter(
  state: DraftState,
  stepId: string,
  parameterKey: string,
): DraftTransitionResult {
  const idx = state.steps.findIndex(s => s.stepId === stepId)
  if (idx < 0) return { ok: false, state, errorCode: 'STEP_NOT_FOUND', message: `未找到步骤：${stepId}` }
  if (!Object.prototype.hasOwnProperty.call(state.steps[idx].bindings, parameterKey)) {
    return { ok: true, state }
  }
  const nextBindings = { ...state.steps[idx].bindings }
  delete nextBindings[parameterKey]
  const nextSteps = state.steps.map((s, i) => (i === idx ? { ...s, bindings: nextBindings } : s))
  return {
    ok: true,
    state: pushHistory(state, { ...state, steps: nextSteps }),
  }
}

export function undoDraft(state: DraftState): DraftTransitionResult {
  if (state.past.length === 0) return { ok: false, state, errorCode: 'NOTHING_TO_UNDO', message: '没有可撤销的操作。' }
  const previous = state.past[state.past.length - 1]
  const currentSnap: DraftSnapshot = cloneSnapshot(state)
  return {
    ok: true,
    state: {
      ...cloneSnapshot(previous),
      past: state.past.slice(0, -1),
      future: [currentSnap, ...state.future].slice(0, state.limits.maxHistory),
      limits: state.limits,
      dirty: state.past.length - 1 > 0,
    },
  }
}

export function redoDraft(state: DraftState): DraftTransitionResult {
  if (state.future.length === 0) return { ok: false, state, errorCode: 'NOTHING_TO_REDO', message: '没有可重做的操作。' }
  const next = state.future[0]
  const currentSnap: DraftSnapshot = cloneSnapshot(state)
  return {
    ok: true,
    state: {
      ...cloneSnapshot(next),
      past: [...state.past, currentSnap].slice(-state.limits.maxHistory),
      future: state.future.slice(1),
      limits: state.limits,
      dirty: true,
    },
  }
}

export function resetDraft(limits: Partial<DraftLimits> = {}): DraftState {
  return createEmptyDraft(limits)
}

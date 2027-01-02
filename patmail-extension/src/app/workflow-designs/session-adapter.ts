// Application-layer adapter bridging Phase 14.6 temporary HandoffMappedSession
// and Phase 14.7 immutable DesignContentV1 / DesignEditingSession.
// Preserves stable stepId (ds_*) and inputId (di_*) across renames, reorders, edits, and restores.

import { bareCapabilityId } from '../../knowledge-ocean/composition/catalog-adapter'
import { buildHandoffReview, type HandoffInputSpec } from '../../knowledge-ocean/composition/handoff-proposal'
import {
  cloneDeclaredOutputFieldsByStepId,
  cloneDeclaredOutputFieldsMap,
  getAuthoritativeCatalog,
  projectWorkflowInputsFromEvidence,
  type HandoffMappedSession,
} from '../workflow-handoff/validate-and-map-handoff'
import {
  canonicalizeDesignContent,
  computeDesignContentDigest,
  generateStableInputId,
  generateStableStepId,
} from '../../workflow/designs/codec'
import type {
  DesignBindingV1,
  DesignCompatibilityReport,
  DesignConstValue,
  DesignContentV1,
  DesignHead,
  DesignInputV1,
  DesignSourceProvenance,
  DesignStepV1,
  DesignVersion,
} from '../../workflow/designs/contracts'
import { evaluateStoredVersionCompatibility } from '../../workflow/designs/validation'
import type { WorkflowDefinition, WorkflowStep } from '../../workflow/catalog'
import type { ParameterBinding } from '../../workflow/capabilities/types'
import { compileWorkflowDefinition } from '../../workflow/capabilities/compiler'

export interface DesignEditingMetadata {
  designId: string
  baseVersion: number
  baseRevision: number
  baseContentDigest: string
  lifecycle: DesignHead['lifecycle']
  originalSource: DesignSourceProvenance
  compatibility: DesignCompatibilityReport
  /** Maps current editor stepId -> persistent stable stepId (`ds_*`). */
  stepIdMap: Record<string, string>
  /** Maps current editor input name -> persistent stable inputId (`di_*`). */
  inputIdMap: Record<string, string>
  /** Preserved graph provenance keyed by persistent stable stepId. */
  stepProvenanceByStableId: Record<string, DesignStepV1['provenance']>
  /** Retired stable step IDs from previous versions or removals (never reused). */
  retiredStepIds: string[]
  description: string
}

export interface DesignEditingSession {
  kind: 'ocean-design-session'
  design: DesignEditingMetadata
  editor: HandoffMappedSession
}

export interface DesignGraphLocateCapabilityRef {
  stepId: string
  title: string
  capabilityId: string
  capabilityVersion: number
  sourceNodeId?: string
  origin: 'graph' | 'local'
}

export interface DesignGraphLocateTarget {
  designId: string
  version: number
  title: string
  graphContentId: string
  capabilities: readonly DesignGraphLocateCapabilityRef[]
}

export function buildDesignCandidateFromEditorSession(
  editor: HandoffMappedSession,
  options: {
    title?: string
    description?: string
    existingStepIdMap?: Readonly<Record<string, string>>
    existingInputIdMap?: Readonly<Record<string, string>>
    existingStepProvenance?: Readonly<Record<string, DesignStepV1['provenance']>>
    retiredStepIds?: readonly string[]
  } = {},
): {
  content: DesignContentV1
  stepIdMap: Record<string, string>
  inputIdMap: Record<string, string>
  stepProvenanceByStableId: Record<string, DesignStepV1['provenance']>
  brokenBindingMessages: string[]
} {
  const usedStableStepIds = new Set<string>(options.retiredStepIds ?? [])
  const usedStableInputIds = new Set<string>()
  const stepIdMap: Record<string, string> = {}
  const inputIdMap: Record<string, string> = {}
  const stepProvenanceByStableId: Record<string, DesignStepV1['provenance']> = {}

  // 1. Allocate stable inputIds preserving existing ones
  for (const existingId of Object.values(options.existingInputIdMap ?? {})) {
    usedStableInputIds.add(existingId)
  }
  const inputs: DesignInputV1[] = editor.inputs.map(inp => {
    const existing = options.existingInputIdMap?.[inp.name]
    const inputId = existing || generateStableInputId(usedStableInputIds)
    usedStableInputIds.add(inputId)
    inputIdMap[inp.name] = inputId
    return {
      inputId,
      name: inp.name,
      label: inp.label,
      type: inp.type,
      required: Boolean(inp.required),
      ...(inp.itemFields && inp.itemFields.length > 0 ? { itemFields: [...inp.itemFields] } : {}),
      ...(inp.itemFieldsComplete !== undefined ? { itemFieldsComplete: Boolean(inp.itemFieldsComplete) } : {}),
    }
  })

  // 2. Allocate stable stepIds preserving existing ones (and never reusing retired IDs)
  for (const ws of editor.workflow.steps) {
    const existing = options.existingStepIdMap?.[ws.id]
    if (existing && !usedStableStepIds.has(existing)) {
      stepIdMap[ws.id] = existing
      usedStableStepIds.add(existing)
    }
  }
  for (const ws of editor.workflow.steps) {
    if (stepIdMap[ws.id]) continue
    const nextStable = generateStableStepId(usedStableStepIds)
    stepIdMap[ws.id] = nextStable
    usedStableStepIds.add(nextStable)
  }

  // 3. Collect broken binding messages (including optional parameters)
  const brokenBindingMessages: string[] = []
  for (const [stepId, map] of Object.entries(editor.brokenBindingsByStepId)) {
    const stepObj = editor.workflow.steps.find(s => s.id === stepId)
    const stepLabel = stepObj?.title ?? stepId
    for (const [paramKey, ref] of Object.entries(map)) {
      brokenBindingMessages.push(
        `步骤「${stepLabel}」参数「${paramKey}」的原上游「${ref.previousStepTitle}.${ref.previousPath}」已移除，尚未重新绑定。`,
      )
    }
  }

  // 4. Map steps and rewrite step/input bindings through stable IDs
  const steps: DesignStepV1[] = editor.workflow.steps.map(ws => {
    const stableId = stepIdMap[ws.id]
    const bindings: Record<string, DesignBindingV1> = {}
    for (const [paramKey, b] of Object.entries(ws.bindings ?? {})) {
      if (b.source === 'const') {
        bindings[paramKey] = {
          source: 'const',
          value: b.value as DesignConstValue,
        }
      } else if (b.source === 'input') {
        const inputId = inputIdMap[b.name] ?? ''
        bindings[paramKey] = {
          source: 'input',
          inputId,
          name: b.name,
        }
      } else if (b.source === 'step') {
        const mappedUp = stepIdMap[b.stepId] ?? b.stepId
        bindings[paramKey] = {
          source: 'step',
          stepId: mappedUp,
          path: b.path,
        }
      }
    }

    const declaredOut = cloneDeclaredOutputFieldsMap(editor.declaredOutputItemFieldsByStepId[ws.id])
    const existingProv = options.existingStepProvenance?.[stableId]
    const sourceStepId = editor.editorToSourceStepId[ws.id]
    const provenance: DesignStepV1['provenance'] = existingProv
      ? { ...existingProv }
      : sourceStepId
        ? { origin: 'graph', sourceStepId }
        : { origin: 'local' }
    stepProvenanceByStableId[stableId] = provenance

    return {
      stepId: stableId,
      capabilityId: bareCapabilityId(ws.capabilityId ?? ''),
      capabilityVersion: ws.capabilityVersion ?? 1,
      title: ws.title,
      bindings,
      ...(declaredOut ? { declaredOutputItemFields: declaredOut } : {}),
      provenance,
    }
  })

  const rawContent: DesignContentV1 = {
    title: (options.title ?? editor.workflow.label).trim(),
    ...(options.description?.trim() ? { description: options.description.trim() } : {}),
    inputs,
    steps,
  }

  return {
    content: canonicalizeDesignContent(rawContent),
    stepIdMap,
    inputIdMap,
    stepProvenanceByStableId,
    brokenBindingMessages,
  }
}

export function createDesignEditingSessionFromVersion(
  head: DesignHead,
  version: DesignVersion,
  options: { retiredStepIds?: readonly string[] } = {},
): DesignEditingSession {
  const catalogIndex = getAuthoritativeCatalog()
  const compat = evaluateStoredVersionCompatibility(version, { catalogIndex })
  const stepIdMap: Record<string, string> = {}
  const inputIdMap: Record<string, string> = {}
  const stepProvenanceByStableId: Record<string, DesignStepV1['provenance']> = {}
  const declaredOutputItemFieldsByStepId: Record<string, Record<string, readonly string[]>> = {}

  const inputs: HandoffInputSpec[] = version.content.inputs.map(inp => {
    inputIdMap[inp.name] = inp.inputId
    return {
      name: inp.name,
      label: inp.label,
      type: inp.type,
      required: Boolean(inp.required),
      ...(inp.itemFields ? { itemFields: [...inp.itemFields] } : {}),
      ...(inp.itemFieldsComplete !== undefined ? { itemFieldsComplete: inp.itemFieldsComplete } : {}),
    }
  })

  const steps: WorkflowStep[] = version.content.steps.map(st => {
    // Use persistent stable stepId directly inside the design editor session
    stepIdMap[st.stepId] = st.stepId
    if (st.provenance) stepProvenanceByStableId[st.stepId] = { ...st.provenance }
    if (st.declaredOutputItemFields) {
      declaredOutputItemFieldsByStepId[st.stepId] = cloneDeclaredOutputFieldsMap(st.declaredOutputItemFields) ?? {}
    }
    const bindings: Record<string, ParameterBinding> = {}
    for (const [k, b] of Object.entries(st.bindings)) {
      if (b.source === 'const') bindings[k] = { source: 'const', value: b.value }
      else if (b.source === 'input') bindings[k] = { source: 'input', name: b.name }
      else bindings[k] = { source: 'step', stepId: b.stepId, path: b.path }
    }
    return {
      id: st.stepId,
      title: st.title,
      detail: '',
      params: [],
      capabilityId: st.capabilityId,
      capabilityVersion: st.capabilityVersion,
      bindings,
    }
  })

  const workflow: WorkflowDefinition = {
    id: head.designId,
    label: version.content.title,
    summary: version.content.description ?? '仅设计 · 暂不可运行',
    steps,
    inputs: projectWorkflowInputsFromEvidence(inputs),
    system: false,
  }

  const review = buildHandoffReview(
    {
      inputs: inputs.map(i => ({
        name: i.name,
        label: i.label,
        type: i.type,
        required: i.required,
        ...(i.itemFields ? { itemFields: [...i.itemFields] } : {}),
        ...(i.itemFieldsComplete !== undefined ? { itemFieldsComplete: i.itemFieldsComplete } : {}),
      })),
      variables: [],
      steps: steps.map(ws => ({
        stepId: ws.id,
        capabilityId: bareCapabilityId(ws.capabilityId ?? ''),
        capabilityVersion: ws.capabilityVersion ?? 1,
        title: ws.title,
        bindings: ws.bindings ?? {},
        ...(declaredOutputItemFieldsByStepId[ws.id]
          ? { declaredOutputItemFields: declaredOutputItemFieldsByStepId[ws.id] }
          : {}),
      })),
    },
    catalogIndex,
    {
      scopeToken: 'design-edit',
      sourceRevision: head.revision,
      graphContentId: version.source.graphContentId,
    },
  )

  const stepOriginById: Record<string, 'source' | 'local'> = {}
  const localStepIds: string[] = []
  const sourceToEditorStepId: Record<string, string> = {}
  const editorToSourceStepId: Record<string, string> = {}
  for (const st of version.content.steps) {
    if (st.provenance?.origin === 'graph' && st.provenance.sourceStepId) {
      stepOriginById[st.stepId] = 'source'
      sourceToEditorStepId[st.provenance.sourceStepId] = st.stepId
      editorToSourceStepId[st.stepId] = st.provenance.sourceStepId
    } else {
      stepOriginById[st.stepId] = 'local'
      localStepIds.push(st.stepId)
    }
  }

  const editor: HandoffMappedSession = {
    tempWorkflowId: head.designId,
    proposalId: `design-${head.designId}-v${version.version}`,
    contentDigest: version.contentDigest,
    graphContentId: version.source.graphContentId,
    scopeToken: 'design-edit',
    sourceRevision: head.revision,
    sessionRevision: 1,
    nextStepSeq: steps.length + 1,
    issuedStepIds: [...steps.map(s => s.id), ...(options.retiredStepIds ?? [])],
    localStepIds,
    stepOriginById,
    removedStepTombstones: {},
    brokenBindingsByStepId: {},
    declaredOutputItemFieldsByStepId: cloneDeclaredOutputFieldsByStepId(declaredOutputItemFieldsByStepId),
    catalogSignature: catalogIndex.registrySignature,
    rulesVersion: catalogIndex.rulesVersion,
    initialSelectedEditorStepId: steps[0]?.id ?? '',
    workflow,
    inputs,
    sourceToEditorStepId,
    editorToSourceStepId,
    assessmentState: review.assessmentState,
    review,
    blockingItems: [...review.blockingItems],
    reviewItems: [...review.reviewItems],
    fieldEvidence: [...review.fieldEvidence],
    compilerPlan: compileWorkflowDefinition(workflow),
    equivalence: { ok: true, mismatches: [] },
    executionAllowed: false,
    saved: false,
    isTemporary: true,
  }

  return {
    kind: 'ocean-design-session',
    design: {
      designId: head.designId,
      baseVersion: version.version,
      baseRevision: head.revision,
      baseContentDigest: computeDesignContentDigest(version.content),
      lifecycle: head.lifecycle,
      originalSource: { ...version.source },
      compatibility: compat,
      stepIdMap,
      inputIdMap,
      stepProvenanceByStableId,
      retiredStepIds: [...new Set(options.retiredStepIds ?? [])],
      description: version.content.description ?? '',
    },
    editor,
  }
}

export function buildDesignGraphLocateTarget(head: DesignHead, version: DesignVersion): DesignGraphLocateTarget {
  return {
    designId: head.designId,
    version: version.version,
    title: version.content.title,
    graphContentId: version.source.graphContentId,
    capabilities: version.content.steps.map(st => ({
      stepId: st.stepId,
      title: st.title,
      capabilityId: bareCapabilityId(st.capabilityId),
      capabilityVersion: st.capabilityVersion,
      ...(st.provenance?.sourceNodeId ? { sourceNodeId: st.provenance.sourceNodeId } : {}),
      origin: st.provenance?.origin ?? 'local',
    })),
  }
}

// Pure, deterministic, explainable candidate recommender for a selected output port.
// Consumes the EXACT same evaluateTargetBinding decision engine as validator.ts,
// trial connect, input buttons, and overlay.ts. Never duplicates row-field rules.

import { bareCapabilityId } from './catalog-adapter'
import { evaluateTargetBinding } from './field-evidence'
import type {
  CandidateConnection,
  CandidateRecommendationResult,
  CapabilityCatalogEntry,
  CapabilityCatalogIndex,
  DraftSnapshot,
  ReviewState,
} from './types'

function compareStable(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function sortCandidates(list: CandidateConnection[]): CandidateConnection[] {
  const rankReview = (r: ReviewState) => (r === 'clear' ? 0 : r === 'needs_review' ? 1 : 2)
  return [...list].sort((a, b) => {
    const rr = rankReview(a.review) - rankReview(b.review)
    if (rr !== 0) return rr
    const rMissing = a.missingConditions.length - b.missingConditions.length
    if (rMissing !== 0) return rMissing
    const rExisting = Number(Boolean(a.targetStepId)) - Number(Boolean(b.targetStepId))
    if (rExisting !== 0) return rExisting
    return (
      compareStable(a.targetCapabilityId, b.targetCapabilityId) ||
      (a.targetCapabilityVersion - b.targetCapabilityVersion) ||
      compareStable(a.targetParameterKey, b.targetParameterKey) ||
      compareStable(a.targetStepId ?? '', b.targetStepId ?? '')
    )
  })
}

export function recommendCandidatesForOutput(params: {
  draft: DraftSnapshot
  sourceStepId: string
  outputKey: string
  catalogIndex: CapabilityCatalogIndex
}): CandidateRecommendationResult {
  const { draft, sourceStepId, outputKey, catalogIndex } = params
  const sourceIdx = draft.steps.findIndex(s => s.stepId === sourceStepId)
  const sourceStep = sourceIdx >= 0 ? draft.steps[sourceIdx] : null
  if (!sourceStep) {
    return { recommended: [], unknown: [], incompatible: [] }
  }
  const sourceEntry = catalogIndex.byCapabilityId.get(bareCapabilityId(sourceStep.capabilityId))
  const sourceType = sourceEntry?.outputTypeByKey.get(outputKey)
  if (!sourceEntry || !sourceType) {
    return { recommended: [], unknown: [], incompatible: [] }
  }

  const recommended: CandidateConnection[] = []
  const unknown: CandidateConnection[] = []
  const incompatible: CandidateConnection[] = []

  const considerTarget = (
    targetEntry: CapabilityCatalogEntry,
    targetStepId: string | null,
  ) => {
    if (!targetEntry.inRegistry || !targetEntry.definition) return
    if (
      targetEntry.operationType === 'write' ||
      targetEntry.operationType === 'internal' ||
      targetEntry.maturity === 'restricted'
    ) {
      incompatible.push({
        sourceStepId,
        outputKey,
        sourceType,
        targetCapabilityId: targetEntry.capabilityId,
        targetCapabilityTitle: targetEntry.title,
        targetCapabilityVersion: targetEntry.version ?? 1,
        targetStepId,
        targetParameterKey: '',
        targetParameterLabel: '',
        targetType: '',
        compatibility: 'mismatch',
        review: 'blocked',
        reason: '目标能力受限或为写入/内部操作，禁止加入可确认预演路径。',
        missingConditions: [],
        existingBinding: null,
        isNewStep: targetStepId === null,
      })
      return
    }

    for (const param of targetEntry.definition.parameterSchema) {
      if (param.readonly && param.allowOverride === false) continue
      const decision = evaluateTargetBinding({
        draft,
        targetEntry,
        targetStepId,
        parameterKey: param.key,
        binding: { source: 'step', stepId: sourceStepId, path: outputKey },
        catalogIndex,
        checkOrderAndCycle: targetStepId !== null,
      })

      const candidate: CandidateConnection = {
        sourceStepId,
        outputKey,
        sourceType,
        targetCapabilityId: targetEntry.capabilityId,
        targetCapabilityTitle: targetEntry.title,
        targetCapabilityVersion: targetEntry.version ?? 1,
        targetStepId,
        targetParameterKey: param.key,
        targetParameterLabel: param.label,
        targetType: param.type,
        compatibility: decision.compatibility,
        review: decision.review,
        reason: decision.reason,
        missingConditions: [...decision.missingConditions],
        existingBinding: decision.existingBinding,
        isNewStep: targetStepId === null,
      }
      if (decision.compatibility === 'match' && decision.allowed) recommended.push(candidate)
      else if (decision.compatibility === 'unknown' && decision.allowed) unknown.push(candidate)
      else incompatible.push(candidate)
    }
  }

  // Existing downstream steps (excluding self & upstream steps to avoid cycles/back-edges)
  for (let i = sourceIdx + 1; i < draft.steps.length; i += 1) {
    const step = draft.steps[i]
    const entry = catalogIndex.byCapabilityId.get(bareCapabilityId(step.capabilityId))
    if (entry) considerTarget(entry, step.stepId)
  }

  // New capability steps from the registry
  for (const entry of catalogIndex.entries) {
    if (!entry.inRegistry || !entry.definition) continue
    considerTarget(entry, null)
  }

  return {
    recommended: sortCandidates(recommended),
    unknown: sortCandidates(unknown),
    incompatible: sortCandidates(incompatible),
  }
}

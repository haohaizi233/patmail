// Pure, deterministic, explainable candidate recommender for a selected output port.
// Ranks exact & clear matches first, then conditional/review items, tie-broken stably by
// capabilityId, version, and parameterKey. Never uses usage telemetry or name similarity.

import { checkTypeCompatibility, typeLabelZh } from './validator'
import type {
  CandidateConnection,
  CandidateRecommendationResult,
  CapabilityCatalogIndex,
  DraftSnapshot,
  ReviewState,
} from './types'

function compareStable(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function reviewForEntry(entry: { operationType: string | null; maturity: string | null; requiredContext: readonly string[] }): ReviewState {
  if (entry.operationType === 'write' || entry.operationType === 'internal' || entry.maturity === 'restricted') {
    return 'blocked'
  }
  if (
    entry.operationType === 'manual' ||
    entry.maturity === 'adaptable' ||
    entry.maturity === 'coupled' ||
    entry.requiredContext.length > 0
  ) {
    return 'needs_review'
  }
  return 'clear'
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
  const sourceEntry = catalogIndex.byCapabilityId.get(sourceStep.capabilityId)
  const sourceType = sourceEntry?.outputTypeByKey.get(outputKey)
  if (!sourceEntry || !sourceType) {
    return { recommended: [], unknown: [], incompatible: [] }
  }

  const recommended: CandidateConnection[] = []
  const unknown: CandidateConnection[] = []
  const incompatible: CandidateConnection[] = []

  const considerTarget = (
    targetEntry: typeof sourceEntry,
    targetStepId: string | null,
    existingBindings: Record<string, import('../../workflow/capabilities/types').ParameterBinding> | null,
  ) => {
    if (!targetEntry.inRegistry || !targetEntry.definition) return
    const review = reviewForEntry(targetEntry)
    if (review === 'blocked') {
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
        reason: `目标能力受限或为写入/内部操作，禁止加入可确认预演路径。`,
        missingConditions: [],
        existingBinding: null,
        isNewStep: targetStepId === null,
      })
      return
    }

    for (const param of targetEntry.definition.parameterSchema) {
      if (param.readonly && param.allowOverride === false) continue
      const compat = checkTypeCompatibility(sourceType, param.type)
      const missingConditions: string[] = []
      if (review === 'needs_review') {
        if (targetEntry.operationType === 'manual') missingConditions.push('需要人工确认')
        if (targetEntry.requiredContext.length > 0) missingConditions.push(`需要上下文 ${targetEntry.requiredContext.join(', ')}`)
      }
      if (sourceType === 'array' && param.type === 'array') {
        if (targetEntry.capabilityId === 'data.filter-records' && param.key === 'records') {
          missingConditions.push('需确认记录包含过滤字段（默认 status）')
        } else if (targetEntry.capabilityId === 'data.deduplicate-records' && param.key === 'records') {
          missingConditions.push('需确认记录包含去重主键（默认 caseVolume）')
        } else if (targetEntry.capabilityId === 'file.extract-wenhao' && param.key === 'records') {
          missingConditions.push('需确认记录包含 fileName / caseVolume / customerVolume')
        }
      }
      const existingBinding = existingBindings?.[param.key] ?? null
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
        compatibility: compat.compatibility,
        review,
        reason:
          compat.compatibility === 'mismatch'
            ? `${sourceEntry.title}的 ${outputKey} 是${typeLabelZh(sourceType)}，${targetEntry.title}的 ${param.key} 需要${typeLabelZh(param.type)}`
            : compat.reason,
        missingConditions,
        existingBinding,
        isNewStep: targetStepId === null,
      }
      if (compat.compatibility === 'match') recommended.push(candidate)
      else if (compat.compatibility === 'unknown') unknown.push(candidate)
      else incompatible.push(candidate)
    }
  }

  // Existing downstream steps (excluding self & upstream steps to avoid cycles/back-edges)
  for (let i = sourceIdx + 1; i < draft.steps.length; i += 1) {
    const step = draft.steps[i]
    const entry = catalogIndex.byCapabilityId.get(step.capabilityId)
    if (entry) considerTarget(entry, step.stepId, step.bindings)
  }

  // New capability steps from the registry
  for (const entry of catalogIndex.entries) {
    if (!entry.inRegistry || !entry.definition) continue
    considerTarget(entry, null, null)
  }

  return {
    recommended: sortCandidates(recommended),
    unknown: sortCandidates(unknown),
    incompatible: sortCandidates(incompatible),
  }
}

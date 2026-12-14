import type { WorkflowRegistry } from '../registry/types'
import { getDefaultPinCandidatePool, resolveTemplateMatch } from '../templates/matcher'
import { defaultTemplateLayout } from '../templates/schema'
import type { TemplateLayout, TemplateMatchResult, WorkflowMatchReason, WorkspaceTemplate } from '../templates/types'
import { computeRegistryFingerprint, computeTemplateRulesFingerprint } from '../templates/version'
import { computeWorkspaceUpdateDiff, emptyUpdateDiff } from './diff'
import { reconcileWorkspaceLayout } from './reconcile'
import {
  defaultTemplateBinding,
  defaultWorkspaceOverrides,
  type ResolvedWorkspace,
  type ResolveWorkspaceInput,
  type WorkspaceConflict,
  type WorkspaceResolutionStatus,
  type WorkspaceTemplateBaseline,
  type WorkspaceUserOverrides,
} from './types'

export function resolveIncrementalDefaultPins(options: {
  registry: WorkflowRegistry
  template: WorkspaceTemplate
  remote: TemplateMatchResult
  baseline: WorkspaceTemplateBaseline | null
  overrides: WorkspaceUserOverrides
  activeSet: ReadonlySet<string>
}): string[] {
  const { registry, template, remote, baseline, overrides, activeSet } = options
  const pool = getDefaultPinCandidatePool(template, registry, remote)
  if (pool.policy === 'none' || pool.maxPins === 0) return []

  const pinUpdatePolicy = template.rules?.pinUpdatePolicy ?? 'preserve-and-fill'
  if (!baseline || pinUpdatePolicy === 'recalculate') {
    return pool.rankedEligibleIds.slice(0, pool.maxPins)
  }

  const priorPins =
    baseline.effectiveDefaultPinnedWorkflowIds ??
    baseline.acceptedDefaultPinnedWorkflowIds ??
    baseline.pinnedWorkflowIds

  if (pinUpdatePolicy === 'manual') {
    return priorPins
      .filter(id => activeSet.has(id) && pool.eligibleSet.has(id))
      .slice(0, pool.maxPins)
  }

  // preserve-and-fill: keep existing effective/accepted default pins that remain active & eligible,
  // then fill any remaining default pin capacity from the unified candidate pool
  // (user pinnedAdditions do NOT consume system slots; user unpin/hide does not drop from kept
  // so it won't trigger cascading auto-fill, and reconcileWorkspaceLayout removes them from display).
  const templateHiddenSet = new Set(remote.resolvedLayout.hiddenWorkflowIds)
  const userHiddenSet = new Set(overrides.hiddenWorkflowIds)
  const userRemovedSet = new Set(overrides.pinnedRemovals)

  const kept = priorPins
    .filter(id => activeSet.has(id) && pool.eligibleSet.has(id))
    .slice(0, pool.maxPins)
  const keptSet = new Set(kept)

  const filled = [...kept]
  for (const id of pool.rankedEligibleIds) {
    if (filled.length >= pool.maxPins) break
    if (
      !keptSet.has(id) &&
      activeSet.has(id) &&
      !templateHiddenSet.has(id) &&
      !userHiddenSet.has(id) &&
      !userRemovedSet.has(id)
    ) {
      keptSet.add(id)
      filled.push(id)
    }
  }
  return filled
}

function layoutFromBaseline(
  baseline: WorkspaceTemplateBaseline,
  effectiveDefaultPins: string[]
): TemplateLayout {
  return {
    preferredLandingView: baseline.preferredLandingView,
    categoryOrder: [...baseline.categoryOrder],
    hiddenCategoryIds: [...baseline.hiddenCategoryIds],
    workflowOrderByCategory: Object.fromEntries(
      Object.entries(baseline.workflowOrderByCategory).map(([k, v]) => [k, [...v]])
    ),
    flatWorkflowOrder: [...baseline.flatWorkflowOrder],
    pinnedWorkflowIds: effectiveDefaultPins,
    favoriteWorkflowIds: [...baseline.favoriteWorkflowIds],
    favoriteOrder: [...baseline.favoriteOrder],
    hiddenWorkflowIds: [...baseline.hiddenWorkflowIds],
    showRecent: baseline.showRecent,
    showRecommendations: baseline.showRecommendations,
  }
}

function baselineMatchReasons(
  baseline: WorkspaceTemplateBaseline,
  activeSet: ReadonlySet<string>,
  registry: WorkflowRegistry
): Record<string, WorkflowMatchReason> {
  const out: Record<string, WorkflowMatchReason> = {}
  if (baseline.matchReasons) {
    for (const [id, reason] of Object.entries(baseline.matchReasons)) {
      if (activeSet.has(id)) {
        out[id] = {
          ...reason,
          reasons: [...reason.reasons],
          matchedDimensions: [...reason.matchedDimensions],
        }
      }
    }
    return out
  }
  // Conservative fallback for legacy V2.0/V2.1 baselines that did not store matchReasons
  for (const id of baseline.matchedWorkflowIds) {
    if (!activeSet.has(id)) continue
    const rec = registry.get(id)
    out[id] = {
      workflowId: id,
      matched: true,
      reasons: ['继承自已生效模板基线'],
      matchedDimensions: ['baseline'],
      recommendationScore: rec?.metadata.recommendation.priority ?? 0,
    }
  }
  return out
}

/**
 * Pure deterministic workspace layout resolver.
 * Never mutates inputs, never accesses Chrome Storage or DOM, and does not depend on wall-clock time.
 */
export function resolveWorkspace(input: ResolveWorkspaceInput): ResolvedWorkspace {
  const { registry, template } = input
  const binding = input.binding ?? defaultTemplateBinding()
  const overrides = input.overrides ?? defaultWorkspaceOverrides()
  const rawBaseline = input.previousBaseline ?? null
  const baseline =
    rawBaseline && (!binding.templateId || rawBaseline.templateId === binding.templateId)
      ? rawBaseline
      : null

  const globalAvailableWorkflowIds = registry.workflows
    .filter(w => w.metadata.recommendation.lifecycle === 'active')
    .map(w => w.metadata.id)
  const activeSet = new Set(globalAvailableWorkflowIds)

  const remote = template ? resolveTemplateMatch(template, registry) : null
  const updateMode = binding.templateId ? binding.updateMode : 'follow'

  let status: WorkspaceResolutionStatus = 'unbound'
  if (binding.templateId) {
    if (!template) status = 'missing-template'
    else status = binding.updateMode
  } else if (template) {
    status = binding.updateMode
  }

  let activeBaseLayout = defaultTemplateLayout()
  let effectiveDefaultPinnedWorkflowIds: string[] = []
  let templateMatchedWorkflowIds: string[] = []
  let recommendedWorkflowIds: string[] = []
  let matchReasons: Record<string, WorkflowMatchReason> = {}

  if (status === 'follow' && remote && template) {
    effectiveDefaultPinnedWorkflowIds = resolveIncrementalDefaultPins({
      registry,
      template,
      remote,
      baseline,
      overrides,
      activeSet,
    })
    activeBaseLayout = {
      ...remote.resolvedLayout,
      pinnedWorkflowIds: effectiveDefaultPinnedWorkflowIds,
    }
    templateMatchedWorkflowIds = remote.matchedWorkflowIds
    recommendedWorkflowIds = remote.recommendedWorkflowIds
    matchReasons = remote.matchReasons
  } else if ((status === 'manual' || status === 'frozen' || status === 'missing-template') && baseline) {
    const priorPins =
      baseline.effectiveDefaultPinnedWorkflowIds ??
      baseline.acceptedDefaultPinnedWorkflowIds ??
      baseline.pinnedWorkflowIds
    effectiveDefaultPinnedWorkflowIds = priorPins.filter(id => activeSet.has(id))
    activeBaseLayout = layoutFromBaseline(baseline, effectiveDefaultPinnedWorkflowIds)
    templateMatchedWorkflowIds = baseline.matchedWorkflowIds.filter(id => activeSet.has(id))
    recommendedWorkflowIds = (baseline.recommendedWorkflowIds ?? baseline.matchedWorkflowIds).filter(id =>
      activeSet.has(id)
    )
    matchReasons = baselineMatchReasons(baseline, activeSet, registry)
  } else if (status === 'missing-template') {
    activeBaseLayout = defaultTemplateLayout()
  } else if (remote) {
    effectiveDefaultPinnedWorkflowIds = [...remote.resolvedLayout.pinnedWorkflowIds]
    activeBaseLayout = remote.resolvedLayout
    templateMatchedWorkflowIds = remote.matchedWorkflowIds
    recommendedWorkflowIds = remote.recommendedWorkflowIds
    matchReasons = remote.matchReasons
  }

  const effectiveLayout = reconcileWorkspaceLayout({
    registry,
    baseLayout: activeBaseLayout,
    overrides,
  })

  const diff =
    status === 'frozen' || status === 'unbound' || status === 'missing-template'
      ? emptyUpdateDiff()
      : computeWorkspaceUpdateDiff({
          registry,
          baseline,
          remote,
          overrides,
          manualMode: status === 'manual',
        })

  const currentTplFingerprint = template
    ? (template.rulesFingerprint ?? computeTemplateRulesFingerprint(template))
    : null
  const currentRegFingerprint = computeRegistryFingerprint(registry)
  const fingerprintChanged = Boolean(
    baseline &&
      ((currentTplFingerprint && baseline.rulesFingerprint !== currentTplFingerprint) ||
        baseline.registryFingerprint !== currentRegFingerprint)
  )

  const hasPendingUpdate =
    status === 'manual' &&
    (diff.hasChanges ||
      (fingerprintChanged &&
        diff.addedWorkflowIds.length + diff.removedWorkflowIds.length + diff.addedDefaultPins.length > 0))

  const unavailableReferences = [
    ...new Set([
      ...overrides.pinnedAdditions,
      ...(overrides.pinnedOrder ?? []),
      ...overrides.favoriteWorkflowIds,
      ...overrides.hiddenWorkflowIds,
      ...overrides.flatWorkflowOrder,
      ...Object.values(overrides.workflowOrderByCategory).flat(),
    ]),
  ].filter(id => !activeSet.has(id))

  const conflicts: WorkspaceConflict[] = [...diff.conflicts]
  if (status === 'missing-template' && binding.templateId) {
    conflicts.push({
      kind: 'missing-template',
      targetId: binding.templateId,
      message: `原绑定模板「${binding.templateId}」已不存在，已保留您当前的个人布局。`,
    })
  }
  for (const id of unavailableReferences) {
    const rec = registry.get(id)
    if (!rec) {
      conflicts.push({
        kind: 'missing-workflow',
        targetId: id,
        message: `工作流引用「${id}」已不存在于当前注册表。`,
      })
    } else if (rec.metadata.recommendation.lifecycle !== 'active') {
      conflicts.push({
        kind: 'disabled-workflow',
        targetId: id,
        message: `工作流「${rec.metadata.title}」当前已停用。`,
      })
    }
  }

  const hiddenCatSet = new Set(effectiveLayout.hiddenCategoryIds)
  const hiddenWfSet = new Set(effectiveLayout.hiddenWorkflowIds)
  const pinnedSet = new Set(effectiveLayout.pinnedWorkflowIds)
  const seenNewSet = new Set(overrides.seenNewWorkflowIds ?? [])

  const effectiveCategories = effectiveLayout.categoryOrder.filter(id => !hiddenCatSet.has(id))
  const effectiveWorkflowIds = globalAvailableWorkflowIds.filter(id => !hiddenWfSet.has(id))

  const roleRecommendedWorkflowIds = recommendedWorkflowIds.filter(
    id => activeSet.has(id) && !hiddenWfSet.has(id) && !pinnedSet.has(id)
  )
  const newWorkflowIds =
    status === 'follow'
      ? diff.addedWorkflowIds.filter(id => activeSet.has(id) && !seenNewSet.has(id))
      : []

  return {
    status,
    templateId: template?.id ?? binding.templateId ?? null,
    templateName: template?.name ?? null,
    updateMode,
    hasPendingUpdate,
    globalAvailableWorkflowIds,
    templateMatchedWorkflowIds,
    recommendedWorkflowIds,
    roleRecommendedWorkflowIds,
    effectiveDefaultPinnedWorkflowIds,
    newWorkflowIds,
    effectiveCategories,
    effectiveWorkflowIds,
    effectivePinnedWorkflowIds: effectiveLayout.pinnedWorkflowIds,
    effectiveFavoriteWorkflowIds: effectiveLayout.favoriteWorkflowIds,
    effectiveLayout,
    matchReasons,
    diff,
    conflicts,
    unavailableReferences,
  }
}

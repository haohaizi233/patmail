import type { WorkflowRegistry } from '../registry/types'
import type { TemplateMatchResult, WorkspaceTemplate } from '../templates/types'
import { computeRegistryFingerprint, computeTemplateRulesFingerprint } from '../templates/version'
import type {
  ResolvedWorkspace,
  ResolvedWorkspaceLayout,
  WorkspaceTemplateBaseline,
  WorkspaceTemplateBinding,
  WorkspaceUpdateRollbackSnapshot,
  WorkspaceUserOverrides,
} from './types'
import { defaultTemplateBinding, defaultWorkspaceOverrides } from './types'

function uniqueOrdered(lists: ReadonlyArray<readonly string[]>): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const list of lists) {
    for (const id of list) {
      if (!seen.has(id)) {
        seen.add(id)
        out.push(id)
      }
    }
  }
  return out
}

export function baselineFromMatch(
  template: WorkspaceTemplate,
  match: TemplateMatchResult,
  registry: WorkflowRegistry,
  capturedAt = new Date().toISOString()
): WorkspaceTemplateBaseline {
  const rulesFingerprint = template.rulesFingerprint ?? computeTemplateRulesFingerprint(template)
  const registryFingerprint = computeRegistryFingerprint(registry)
  const matchedReasonEntries = Object.fromEntries(
    match.matchedWorkflowIds
      .filter(id => Boolean(match.matchReasons[id]))
      .map(id => [
        id,
        {
          ...match.matchReasons[id],
          reasons: [...match.matchReasons[id].reasons],
          matchedDimensions: [...match.matchReasons[id].matchedDimensions],
        },
      ])
  )
  return {
    templateId: template.id,
    templateVersion: template.version,
    rulesFingerprint,
    registryFingerprint,
    matchedWorkflowIds: [...match.matchedWorkflowIds],
    recommendedWorkflowIds: [...match.recommendedWorkflowIds],
    matchReasons: matchedReasonEntries,
    acceptedDefaultPinnedWorkflowIds: [...match.resolvedLayout.pinnedWorkflowIds],
    effectiveDefaultPinnedWorkflowIds: [...match.resolvedLayout.pinnedWorkflowIds],
    effectiveRulesFingerprint: rulesFingerprint,
    effectiveRegistryFingerprint: registryFingerprint,
    categoryOrder: [...match.resolvedLayout.categoryOrder],
    pinnedWorkflowIds: [...match.resolvedLayout.pinnedWorkflowIds],
    hiddenCategoryIds: [...match.resolvedLayout.hiddenCategoryIds],
    hiddenWorkflowIds: [...match.resolvedLayout.hiddenWorkflowIds],
    workflowOrderByCategory: Object.fromEntries(
      Object.entries(match.resolvedLayout.workflowOrderByCategory).map(([k, v]) => [k, [...v]])
    ),
    flatWorkflowOrder: [...match.resolvedLayout.flatWorkflowOrder],
    favoriteWorkflowIds: [...match.resolvedLayout.favoriteWorkflowIds],
    favoriteOrder: [...match.resolvedLayout.favoriteOrder],
    preferredLandingView: match.resolvedLayout.preferredLandingView,
    showRecent: match.resolvedLayout.showRecent,
    showRecommendations: match.resolvedLayout.showRecommendations,
    capturedAt,
  }
}

function sameIdList(a: readonly string[] | undefined, b: readonly string[]): boolean {
  if (!a || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/**
 * Pure helper to advance Follow mode's effective layout baseline when default pins or fingerprints change.
 * Never mutates acceptedDefaultPinnedWorkflowIds, matchedWorkflowIds (used for NEW detection), or userOverrides.
 * Returns null if no effective baseline change occurred (idempotent).
 */
export function advanceFollowBaseline(
  baseline: WorkspaceTemplateBaseline | null | undefined,
  resolved: ResolvedWorkspace,
  template: WorkspaceTemplate,
  registry: WorkflowRegistry
): WorkspaceTemplateBaseline | null {
  if (!baseline || resolved.status !== 'follow' || baseline.templateId !== template.id) return null
  const nextPins = resolved.effectiveDefaultPinnedWorkflowIds
  const nextRulesFp = template.rulesFingerprint ?? computeTemplateRulesFingerprint(template)
  const nextRegFp = computeRegistryFingerprint(registry)

  const pinsUnchanged = sameIdList(baseline.effectiveDefaultPinnedWorkflowIds, nextPins)
  const rulesUnchanged = baseline.effectiveRulesFingerprint === nextRulesFp
  const regUnchanged = baseline.effectiveRegistryFingerprint === nextRegFp
  if (pinsUnchanged && rulesUnchanged && regUnchanged) return null

  return {
    ...baseline,
    effectiveDefaultPinnedWorkflowIds: [...nextPins],
    effectiveRulesFingerprint: nextRulesFp,
    effectiveRegistryFingerprint: nextRegFp,
  }
}

export function reconcileWorkspaceLayout(options: {
  registry: WorkflowRegistry
  baseLayout: {
    preferredLandingView: ResolvedWorkspaceLayout['preferredLandingView']
    categoryOrder: string[]
    hiddenCategoryIds: string[]
    workflowOrderByCategory: Record<string, string[]>
    flatWorkflowOrder: string[]
    pinnedWorkflowIds: string[]
    favoriteWorkflowIds: string[]
    favoriteOrder: string[]
    hiddenWorkflowIds: string[]
    showRecent: boolean
    showRecommendations: boolean
  }
  overrides: WorkspaceUserOverrides
}): ResolvedWorkspaceLayout {
  const { registry, baseLayout, overrides } = options
  const activeIds = new Set(
    registry.workflows
      .filter(w => w.metadata.recommendation.lifecycle === 'active')
      .map(w => w.metadata.id)
  )
  const validCategoryIds = new Set(registry.categories.map(c => c.id))

  // 1. Hidden workflows: (baseHidden + userHidden) - userExplicitlyVisible
  const explicitlyVisibleWf = new Set(overrides.explicitlyVisibleWorkflowIds)
  const hiddenWorkflowIds = uniqueOrdered([
    baseLayout.hiddenWorkflowIds.filter(id => !explicitlyVisibleWf.has(id)),
    overrides.hiddenWorkflowIds.filter(id => !explicitlyVisibleWf.has(id)),
  ])
  const hiddenWfSet = new Set(hiddenWorkflowIds)

  // 2. Hidden categories: (baseHiddenCats + userHiddenCats) - userExplicitlyVisibleCats
  const explicitlyVisibleCat = new Set(overrides.explicitlyVisibleCategoryIds)
  const hiddenCategoryIds = uniqueOrdered([
    baseLayout.hiddenCategoryIds.filter(id => !explicitlyVisibleCat.has(id)),
    overrides.hiddenCategoryIds.filter(id => !explicitlyVisibleCat.has(id)),
  ])

  // 3. Pinned workflows: separate membership from ordering
  // effectivePinnedMembers = union(baseDefaultPins, pinnedAdditions) - pinnedRemovals - hidden - unavailable
  // effectivePinnedOrder = reconcileOrder(effectivePinnedMembers, overrides.pinnedOrder)
  const pinnedRemovals = new Set(overrides.pinnedRemovals)
  const effectivePinnedMembers = uniqueOrdered([
    baseLayout.pinnedWorkflowIds,
    overrides.pinnedAdditions,
  ]).filter(id => activeIds.has(id) && !hiddenWfSet.has(id) && !pinnedRemovals.has(id))
  const memberSet = new Set(effectivePinnedMembers)
  const pinnedWorkflowIds = uniqueOrdered([
    (overrides.pinnedOrder ?? []).filter(id => memberSet.has(id)),
    effectivePinnedMembers,
  ])

  // 4. Category order: user custom order -> template order -> registry default order
  const allRegistryCatIds = registry.categories.map(c => c.id)
  const categoryOrder = uniqueOrdered([
    overrides.categoryOrder.filter(id => validCategoryIds.has(id)),
    baseLayout.categoryOrder.filter(id => validCategoryIds.has(id)),
    allRegistryCatIds,
  ])

  // 5. Workflow order by category: user custom order (valid for current category!) -> template order -> registry order
  const workflowOrderByCategory: Record<string, string[]> = {}
  for (const cat of registry.categories) {
    const catWorkflows = registry
      .byCategory(cat.id)
      .filter(w => w.metadata.recommendation.lifecycle === 'active')
      .sort(
        (a, b) =>
          a.metadata.defaultOrder - b.metadata.defaultOrder ||
          a.metadata.id.localeCompare(b.metadata.id)
      )
      .map(w => w.metadata.id)
    const catValidSet = new Set(catWorkflows)
    const userCatOrder = (overrides.workflowOrderByCategory[cat.id] ?? []).filter(id => catValidSet.has(id))
    const baseCatOrder = (baseLayout.workflowOrderByCategory[cat.id] ?? []).filter(id => catValidSet.has(id))
    workflowOrderByCategory[cat.id] = uniqueOrdered([userCatOrder, baseCatOrder, catWorkflows])
  }

  // 6. Flat workflow order: user custom order -> template order -> registry order
  const allActiveSorted = [...registry.workflows]
    .filter(w => w.metadata.recommendation.lifecycle === 'active')
    .sort((a, b) => a.metadata.defaultOrder - b.metadata.defaultOrder || a.metadata.id.localeCompare(b.metadata.id))
    .map(w => w.metadata.id)
  const flatWorkflowOrder = uniqueOrdered([
    overrides.flatWorkflowOrder.filter(id => activeIds.has(id)),
    baseLayout.flatWorkflowOrder.filter(id => activeIds.has(id)),
    allActiveSorted,
  ])

  // 7. Favorites
  const favoriteWorkflowIds = uniqueOrdered([
    overrides.favoriteWorkflowIds,
    baseLayout.favoriteWorkflowIds,
  ]).filter(id => activeIds.has(id))
  const favSet = new Set(favoriteWorkflowIds)
  const favoriteOrder = uniqueOrdered([
    overrides.favoriteOrder.filter(id => favSet.has(id)),
    baseLayout.favoriteOrder.filter(id => favSet.has(id)),
    favoriteWorkflowIds,
  ])

  return {
    preferredLandingView: overrides.displayOverrides.preferredLandingView ?? baseLayout.preferredLandingView,
    categoryOrder,
    hiddenCategoryIds,
    workflowOrderByCategory,
    flatWorkflowOrder,
    pinnedWorkflowIds,
    favoriteWorkflowIds,
    favoriteOrder,
    hiddenWorkflowIds,
    showRecent: overrides.displayOverrides.showRecent ?? baseLayout.showRecent,
    showRecommendations: overrides.displayOverrides.showRecommendations ?? baseLayout.showRecommendations,
  }
}

export function createRollbackSnapshot(
  binding: WorkspaceTemplateBinding,
  baseline: WorkspaceTemplateBaseline | null,
  overrides: WorkspaceUserOverrides,
  savedAt = new Date().toISOString()
): WorkspaceUpdateRollbackSnapshot {
  return JSON.parse(JSON.stringify({
    binding,
    baseline,
    overrides,
    savedAt,
  })) as WorkspaceUpdateRollbackSnapshot
}

export function resetOverrideField(
  overrides: WorkspaceUserOverrides,
  field:
    | 'pins'
    | 'hiddenWorkflows'
    | 'hiddenCategories'
    | 'categoryOrder'
    | 'workflowOrder'
    | 'favorites'
    | 'display'
): WorkspaceUserOverrides {
  const next = JSON.parse(JSON.stringify(overrides)) as WorkspaceUserOverrides
  if (field === 'pins') {
    next.pinnedAdditions = []
    next.pinnedRemovals = []
    next.pinnedOrder = []
  } else if (field === 'hiddenWorkflows') {
    next.hiddenWorkflowIds = []
    next.explicitlyVisibleWorkflowIds = []
  } else if (field === 'hiddenCategories') {
    next.hiddenCategoryIds = []
    next.explicitlyVisibleCategoryIds = []
  } else if (field === 'categoryOrder') {
    next.categoryOrder = []
  } else if (field === 'workflowOrder') {
    next.workflowOrderByCategory = {}
    next.flatWorkflowOrder = []
  } else if (field === 'favorites') {
    next.favoriteWorkflowIds = []
    next.favoriteOrder = []
  } else if (field === 'display') {
    next.displayOverrides = {}
  }
  return next
}

export function clearPersonalLayoutKeepBinding(): WorkspaceUserOverrides {
  return defaultWorkspaceOverrides()
}

export function createUnboundState(): {
  binding: WorkspaceTemplateBinding
  baseline: null
} {
  return {
    binding: defaultTemplateBinding(),
    baseline: null,
  }
}

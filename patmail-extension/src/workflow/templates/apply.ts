import type { PreferencePatch, UserWorkspacePreferences } from '../preferences/types'
import type { WorkflowRegistry } from '../registry/types'
import { resolveTemplateMatch } from './matcher'
import type {
  HiddenConflictPolicy,
  TemplateApplyDiff,
  TemplateApplyMode,
  TemplateLayout,
  WorkspaceTemplate,
} from './types'

export function templateLayoutFromPreferences(prefs: UserWorkspacePreferences): TemplateLayout {
  return {
    preferredLandingView: prefs.preferredLandingView,
    categoryOrder: [...prefs.categoryOrder],
    hiddenCategoryIds: [...prefs.hiddenCategoryIds],
    workflowOrderByCategory: Object.fromEntries(
      Object.entries(prefs.workflowOrderByCategory).map(([k, v]) => [k, [...v]])
    ),
    flatWorkflowOrder: [...(prefs.flatWorkflowOrder ?? [])],
    pinnedWorkflowIds: [...prefs.pinnedWorkflowIds],
    favoriteWorkflowIds: [...prefs.favoriteWorkflowIds],
    favoriteOrder: [...prefs.favoriteOrder],
    hiddenWorkflowIds: [...prefs.hiddenWorkflowIds],
    showRecent: prefs.showRecent,
    showRecommendations: prefs.showRecommendations,
  }
}

export function previewTemplateApply(
  template: WorkspaceTemplate,
  current: UserWorkspacePreferences,
  registry: WorkflowRegistry,
  mode: TemplateApplyMode = 'merge'
): { diff: TemplateApplyDiff; resolvedLayout: TemplateLayout } {
  const { resolvedLayout } = resolveTemplateMatch(template, registry)
  const nextPinned =
    mode === 'replace'
      ? resolvedLayout.pinnedWorkflowIds
      : [...new Set([...current.pinnedWorkflowIds, ...resolvedLayout.pinnedWorkflowIds])]
  const addedPinned = nextPinned.filter(id => !current.pinnedWorkflowIds.includes(id))
  const removedPinned = current.pinnedWorkflowIds.filter(id => !nextPinned.includes(id))

  const nextHidden =
    mode === 'replace'
      ? resolvedLayout.hiddenWorkflowIds
      : [...new Set([...current.hiddenWorkflowIds, ...resolvedLayout.hiddenWorkflowIds])]
  const nextHiddenCats =
    mode === 'replace'
      ? resolvedLayout.hiddenCategoryIds
      : [...new Set([...current.hiddenCategoryIds, ...resolvedLayout.hiddenCategoryIds])]
  const nextFavs =
    mode === 'replace'
      ? resolvedLayout.favoriteWorkflowIds
      : [...new Set([...current.favoriteWorkflowIds, ...resolvedLayout.favoriteWorkflowIds])]

  const hiddenConflicts = resolvedLayout.pinnedWorkflowIds.filter(id => current.hiddenWorkflowIds.includes(id))

  const nextCategories =
    mode === 'replace'
      ? resolvedLayout.categoryOrder
      : [...new Set([...resolvedLayout.categoryOrder, ...current.categoryOrder])]

  return {
    resolvedLayout,
    diff: {
      addedPinned,
      removedPinned,
      categoryOrderChanged: nextCategories.join(',') !== current.categoryOrder.join(','),
      hiddenWorkflowChanges: {
        added: nextHidden.filter(id => !current.hiddenWorkflowIds.includes(id)),
        removed: current.hiddenWorkflowIds.filter(id => !nextHidden.includes(id)),
      },
      hiddenCategoryChanges: {
        added: nextHiddenCats.filter(id => !current.hiddenCategoryIds.includes(id)),
        removed: current.hiddenCategoryIds.filter(id => !nextHiddenCats.includes(id)),
      },
      favoriteChanges: {
        added: nextFavs.filter(id => !current.favoriteWorkflowIds.includes(id)),
        removed: current.favoriteWorkflowIds.filter(id => !nextFavs.includes(id)),
      },
      landingViewChange:
        resolvedLayout.preferredLandingView !== current.preferredLandingView
          ? { from: current.preferredLandingView, to: resolvedLayout.preferredLandingView }
          : null,
      hiddenConflicts,
    },
  }
}

export function buildTemplateApplyPatch(
  template: WorkspaceTemplate,
  current: UserWorkspacePreferences,
  registry: WorkflowRegistry,
  options: {
    mode?: TemplateApplyMode
    hiddenConflictPolicy?: HiddenConflictPolicy
  } = {}
): PreferencePatch {
  const mode = options.mode ?? 'merge'
  const conflictPolicy = options.hiddenConflictPolicy ?? 'keep-hidden'
  const { resolvedLayout } = resolveTemplateMatch(template, registry)
  const conflicts = new Set(resolvedLayout.pinnedWorkflowIds.filter(id => current.hiddenWorkflowIds.includes(id)))

  let hiddenWorkflowIds: string[]
  if (conflictPolicy === 'use-template') {
    hiddenWorkflowIds =
      mode === 'replace'
        ? [...resolvedLayout.hiddenWorkflowIds]
        : [...new Set([...current.hiddenWorkflowIds, ...resolvedLayout.hiddenWorkflowIds])].filter(
            id => !resolvedLayout.pinnedWorkflowIds.includes(id) || resolvedLayout.hiddenWorkflowIds.includes(id)
          )
  } else if (conflictPolicy === 'unhide-recommended') {
    hiddenWorkflowIds = (
      mode === 'replace'
        ? [...current.hiddenWorkflowIds, ...resolvedLayout.hiddenWorkflowIds]
        : [...new Set([...current.hiddenWorkflowIds, ...resolvedLayout.hiddenWorkflowIds])]
    ).filter(id => !conflicts.has(id))
  } else {
    // keep-hidden (default): never silently unhide workflows the user intentionally hid.
    hiddenWorkflowIds = [...new Set([...current.hiddenWorkflowIds, ...resolvedLayout.hiddenWorkflowIds])]
  }

  if (mode === 'replace') {
    return {
      selectedRoleTemplate: template.id,
      preferredLandingView: resolvedLayout.preferredLandingView,
      categoryOrder: [...resolvedLayout.categoryOrder],
      hiddenCategoryIds: [...resolvedLayout.hiddenCategoryIds],
      workflowOrderByCategory: Object.fromEntries(
        Object.entries(resolvedLayout.workflowOrderByCategory).map(([k, v]) => [k, [...v]])
      ),
      pinnedWorkflowIds: [...resolvedLayout.pinnedWorkflowIds],
      favoriteWorkflowIds: [...resolvedLayout.favoriteWorkflowIds],
      favoriteOrder: [...resolvedLayout.favoriteOrder],
      hiddenWorkflowIds,
      showRecent: resolvedLayout.showRecent,
      showRecommendations: resolvedLayout.showRecommendations,
    }
  }

  const mergedOrderByCat: Record<string, string[]> = { ...current.workflowOrderByCategory }
  for (const [catId, ids] of Object.entries(resolvedLayout.workflowOrderByCategory)) {
    mergedOrderByCat[catId] = [...new Set([...ids, ...(mergedOrderByCat[catId] ?? [])])]
  }

  return {
    selectedRoleTemplate: template.id,
    categoryOrder: [...new Set([...resolvedLayout.categoryOrder, ...current.categoryOrder])],
    hiddenCategoryIds: [...new Set([...current.hiddenCategoryIds, ...resolvedLayout.hiddenCategoryIds])],
    workflowOrderByCategory: mergedOrderByCat,
    pinnedWorkflowIds: [...new Set([...current.pinnedWorkflowIds, ...resolvedLayout.pinnedWorkflowIds])],
    favoriteWorkflowIds: [...new Set([...current.favoriteWorkflowIds, ...resolvedLayout.favoriteWorkflowIds])],
    favoriteOrder: [...new Set([...current.favoriteOrder, ...resolvedLayout.favoriteOrder])],
    hiddenWorkflowIds,
  }
}

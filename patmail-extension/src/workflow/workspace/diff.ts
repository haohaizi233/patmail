import type { WorkflowRegistry } from '../registry/types'
import type { TemplateMatchResult } from '../templates/types'
import type {
  WorkspaceConflict,
  WorkspaceTemplateBaseline,
  WorkspaceUpdateDiff,
  WorkspaceUserOverrides,
} from './types'

export function emptyUpdateDiff(): WorkspaceUpdateDiff {
  return {
    hasChanges: false,
    addedWorkflowIds: [],
    removedWorkflowIds: [],
    addedCategoryIds: [],
    movedCategoryWorkflows: [],
    addedDefaultPins: [],
    removedDefaultPins: [],
    unavailableWorkflowIds: [],
    preservedOverrides: [],
    conflicts: [],
    manualActionRequired: false,
  }
}

export function computeWorkspaceUpdateDiff(options: {
  registry: WorkflowRegistry
  baseline: WorkspaceTemplateBaseline | null | undefined
  remote: TemplateMatchResult | null
  overrides: WorkspaceUserOverrides
  manualMode: boolean
}): WorkspaceUpdateDiff {
  const { registry, baseline, remote, overrides, manualMode } = options
  if (!remote) return emptyUpdateDiff()

  const baseMatched = new Set(baseline?.matchedWorkflowIds ?? [])
  const remoteMatched = new Set(remote.matchedWorkflowIds)
  const baseCats = new Set(baseline?.categoryOrder ?? [])
  const basePins = new Set(
    baseline?.effectiveDefaultPinnedWorkflowIds ??
      baseline?.acceptedDefaultPinnedWorkflowIds ??
      baseline?.pinnedWorkflowIds ??
      []
  )
  const remotePins = new Set(remote.resolvedLayout.pinnedWorkflowIds)

  const addedWorkflowIds = baseline
    ? remote.matchedWorkflowIds.filter(id => !baseMatched.has(id))
    : []
  const removedWorkflowIds = baseline
    ? baseline.matchedWorkflowIds.filter(id => !remoteMatched.has(id))
    : []
  const addedCategoryIds = baseline
    ? remote.resolvedLayout.categoryOrder.filter(id => !baseCats.has(id))
    : []

  const movedCategoryWorkflows: WorkspaceUpdateDiff['movedCategoryWorkflows'] = []
  if (baseline) {
    for (const [oldCatId, wfIds] of Object.entries(baseline.workflowOrderByCategory)) {
      for (const wfId of wfIds) {
        const rec = registry.get(wfId)
        if (rec && rec.metadata.categoryId !== oldCatId) {
          movedCategoryWorkflows.push({
            workflowId: wfId,
            fromCategoryId: oldCatId,
            toCategoryId: rec.metadata.categoryId,
          })
        }
      }
    }
  }

  const addedDefaultPins = baseline
    ? remote.resolvedLayout.pinnedWorkflowIds.filter(id => !basePins.has(id))
    : []
  const removedDefaultPins = baseline
    ? baseline.pinnedWorkflowIds.filter(id => !remotePins.has(id))
    : []

  const hiddenSet = new Set(overrides.hiddenWorkflowIds)
  const unpinnedSet = new Set(overrides.pinnedRemovals)
  const conflicts: WorkspaceConflict[] = []

  for (const id of remote.resolvedLayout.pinnedWorkflowIds) {
    if (hiddenSet.has(id)) {
      const title = registry.get(id)?.metadata.title ?? id
      conflicts.push({
        kind: 'hidden-vs-pinned',
        targetId: id,
        message: `工作流「${title}」已被您隐藏，模板默认置顶不会覆盖您的隐藏设置。`,
      })
    } else if (unpinnedSet.has(id)) {
      const title = registry.get(id)?.metadata.title ?? id
      conflicts.push({
        kind: 'unpinned-vs-default',
        targetId: id,
        message: `工作流「${title}」已被您取消置顶，模板更新不会重新置顶。`,
      })
    }
  }

  for (const id of remote.unavailableWorkflowIds) {
    const title = registry.get(id)?.metadata.title ?? id
    conflicts.push({
      kind: 'disabled-workflow',
      targetId: id,
      message: `工作流「${title}」已停用，已自动标记为不可用。`,
    })
  }

  const preservedOverrides: string[] = []
  if (overrides.categoryOrder.length > 0) preservedOverrides.push('分类顺序')
  if (overrides.pinnedAdditions.length > 0) preservedOverrides.push(`手动置顶 (${overrides.pinnedAdditions.length})`)
  if (overrides.pinnedRemovals.length > 0) preservedOverrides.push(`取消置顶 (${overrides.pinnedRemovals.length})`)
  if (overrides.hiddenWorkflowIds.length > 0) preservedOverrides.push(`隐藏工作流 (${overrides.hiddenWorkflowIds.length})`)
  if (overrides.hiddenCategoryIds.length > 0) preservedOverrides.push(`隐藏分类 (${overrides.hiddenCategoryIds.length})`)
  if (overrides.favoriteWorkflowIds.length > 0) preservedOverrides.push(`收藏 (${overrides.favoriteWorkflowIds.length})`)

  const hasChanges =
    addedWorkflowIds.length > 0 ||
    removedWorkflowIds.length > 0 ||
    addedCategoryIds.length > 0 ||
    movedCategoryWorkflows.length > 0 ||
    addedDefaultPins.length > 0 ||
    removedDefaultPins.length > 0

  return {
    hasChanges,
    addedWorkflowIds,
    removedWorkflowIds,
    addedCategoryIds,
    movedCategoryWorkflows,
    addedDefaultPins,
    removedDefaultPins,
    unavailableWorkflowIds: [...remote.unavailableWorkflowIds],
    preservedOverrides,
    conflicts,
    manualActionRequired: manualMode && hasChanges,
  }
}

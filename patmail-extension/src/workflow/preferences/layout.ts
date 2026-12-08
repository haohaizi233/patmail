import type { PreferencePatch, UserWorkspacePreferences } from './types'

/** Keep stored references, including tools which may return in a later release. */
export function mergeOrder(ids: readonly string[], current: readonly string[]): string[] {
  return [...new Set([...ids, ...current])]
}

export function moveInOrder(ids: readonly string[], id: string, target: string): string[] {
  const targetIndex = ids.indexOf(target)
  if (id === target || targetIndex < 0 || !ids.includes(id)) return [...ids]
  const next = ids.filter(value => value !== id)
  next.splice(targetIndex, 0, id)
  return next
}

export function removeWorkflowReferences(current: UserWorkspacePreferences, removed: string): PreferencePatch {
  const retain = (ids: string[]) => ids.filter(id => id !== removed)
  const usageStatistics = { ...current.usageStatistics }
  delete usageStatistics[removed]
  return {
    pinnedWorkflowIds: retain(current.pinnedWorkflowIds), favoriteWorkflowIds: retain(current.favoriteWorkflowIds),
    favoriteOrder: retain(current.favoriteOrder), hiddenWorkflowIds: retain(current.hiddenWorkflowIds),
    recentWorkflowIds: retain(current.recentWorkflowIds), usageStatistics,
    flatWorkflowOrder: retain(current.flatWorkflowOrder ?? []),
    workflowOrderByCategory: Object.fromEntries(Object.entries(current.workflowOrderByCategory).map(([id, ids]) => [id, retain(ids)]))
  }
}

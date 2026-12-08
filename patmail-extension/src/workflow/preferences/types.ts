export interface UsageStatistic { workflowId: string; openCount: number; lastUsedAt: string; recentOpenEvents: string[] }
export interface UserWorkspacePreferences {
  schemaVersion: 1; userScope: string; revision: number; updatedAt: string
  categoryOrder: string[]; hiddenCategoryIds: string[]; workflowOrderByCategory: Record<string, string[]>; flatWorkflowOrder: string[]
  hiddenWorkflowIds: string[]; pinnedWorkflowIds: string[]; favoriteWorkflowIds: string[]; favoriteOrder: string[]
  recentWorkflowIds: string[]; usageStatistics: Record<string, UsageStatistic>
  preferredLandingView: 'workspace' | 'classic' | 'all' | 'favorites'; showRecent: boolean; showRecommendations: boolean
  selectedRoleTemplate: string | null
}
export type PreferencePatch = Partial<Omit<UserWorkspacePreferences, 'schemaVersion'|'userScope'|'revision'|'updatedAt'>>

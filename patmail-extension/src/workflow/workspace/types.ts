import type { WorkflowRegistry } from '../registry/types'
import type {
  TemplateLandingView,
  TemplateUpdatePolicy,
  WorkflowMatchReason,
  WorkspaceTemplate,
} from '../templates/types'

export interface WorkspaceTemplateBinding {
  templateId: string | null
  updateMode: TemplateUpdatePolicy
  appliedTemplateVersion: number | null
  appliedTemplateFingerprint: string | null
  lastSeenRegistryFingerprint: string | null
  boundAt: string
}

export type WorkspaceAction =
  | { type: 'set-pinned'; workflowId: string; value: boolean }
  | { type: 'set-favorite'; workflowId: string; value: boolean }
  | { type: 'set-hidden'; workflowId: string; value: boolean }
  | { type: 'set-category-hidden'; categoryId: string; value: boolean }

export interface WorkspaceUserOverrides {
  pinnedAdditions: string[]
  pinnedRemovals: string[]
  pinnedOrder: string[]

  hiddenWorkflowIds: string[]
  explicitlyVisibleWorkflowIds: string[]

  hiddenCategoryIds: string[]
  explicitlyVisibleCategoryIds: string[]

  categoryOrder: string[]
  workflowOrderByCategory: Record<string, string[]>
  flatWorkflowOrder: string[]

  favoriteWorkflowIds: string[]
  favoriteOrder: string[]

  seenNewWorkflowIds: string[]

  displayOverrides: {
    preferredLandingView?: TemplateLandingView
    showRecent?: boolean
    showRecommendations?: boolean
  }
}

export interface WorkspaceTemplateBaseline {
  templateId: string
  templateVersion: number
  rulesFingerprint: string
  registryFingerprint: string
  matchedWorkflowIds: string[]
  recommendedWorkflowIds?: string[]
  matchReasons?: Record<string, WorkflowMatchReason>
  acceptedDefaultPinnedWorkflowIds: string[]
  effectiveDefaultPinnedWorkflowIds?: string[]
  effectiveRulesFingerprint?: string
  effectiveRegistryFingerprint?: string
  categoryOrder: string[]
  pinnedWorkflowIds: string[]
  hiddenCategoryIds: string[]
  hiddenWorkflowIds: string[]
  workflowOrderByCategory: Record<string, string[]>
  flatWorkflowOrder: string[]
  favoriteWorkflowIds: string[]
  favoriteOrder: string[]
  preferredLandingView: TemplateLandingView
  showRecent: boolean
  showRecommendations: boolean
  capturedAt: string
}

export interface WorkspaceUpdateRollbackSnapshot {
  binding: WorkspaceTemplateBinding
  baseline: WorkspaceTemplateBaseline | null
  overrides: WorkspaceUserOverrides
  savedAt: string
}

export interface WorkspaceConflict {
  kind: 'hidden-vs-pinned' | 'unpinned-vs-default' | 'missing-workflow' | 'disabled-workflow' | 'missing-template'
  targetId: string
  message: string
}

export interface WorkspaceUpdateDiff {
  hasChanges: boolean
  addedWorkflowIds: string[]
  removedWorkflowIds: string[]
  addedCategoryIds: string[]
  movedCategoryWorkflows: Array<{ workflowId: string; fromCategoryId: string; toCategoryId: string }>
  addedDefaultPins: string[]
  removedDefaultPins: string[]
  unavailableWorkflowIds: string[]
  preservedOverrides: string[]
  conflicts: WorkspaceConflict[]
  manualActionRequired: boolean
}

export interface ResolvedWorkspaceLayout {
  preferredLandingView: TemplateLandingView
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

export type WorkspaceResolutionStatus = 'unbound' | 'follow' | 'manual' | 'frozen' | 'missing-template'

export interface ResolvedWorkspace {
  status: WorkspaceResolutionStatus
  templateId: string | null
  templateName: string | null
  updateMode: TemplateUpdatePolicy
  hasPendingUpdate: boolean
  globalAvailableWorkflowIds: string[]
  templateMatchedWorkflowIds: string[]
  recommendedWorkflowIds: string[]
  roleRecommendedWorkflowIds: string[]
  effectiveDefaultPinnedWorkflowIds: string[]
  newWorkflowIds: string[]
  effectiveCategories: string[]
  effectiveWorkflowIds: string[]
  effectivePinnedWorkflowIds: string[]
  effectiveFavoriteWorkflowIds: string[]
  effectiveLayout: ResolvedWorkspaceLayout
  matchReasons: Record<string, WorkflowMatchReason>
  diff: WorkspaceUpdateDiff
  conflicts: WorkspaceConflict[]
  unavailableReferences: string[]
}

export interface ResolveWorkspaceInput {
  registry: WorkflowRegistry
  template: WorkspaceTemplate | null | undefined
  binding?: WorkspaceTemplateBinding | null
  overrides?: WorkspaceUserOverrides | null
  previousBaseline?: WorkspaceTemplateBaseline | null
}

export function defaultTemplateBinding(): WorkspaceTemplateBinding {
  return {
    templateId: null,
    updateMode: 'follow',
    appliedTemplateVersion: null,
    appliedTemplateFingerprint: null,
    lastSeenRegistryFingerprint: null,
    boundAt: '',
  }
}

export function defaultWorkspaceOverrides(): WorkspaceUserOverrides {
  return {
    pinnedAdditions: [],
    pinnedRemovals: [],
    pinnedOrder: [],
    hiddenWorkflowIds: [],
    explicitlyVisibleWorkflowIds: [],
    hiddenCategoryIds: [],
    explicitlyVisibleCategoryIds: [],
    categoryOrder: [],
    workflowOrderByCategory: {},
    flatWorkflowOrder: [],
    favoriteWorkflowIds: [],
    favoriteOrder: [],
    seenNewWorkflowIds: [],
    displayOverrides: {},
  }
}

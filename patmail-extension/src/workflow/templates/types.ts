import type { WorkflowRoleId } from '../registry/taxonomy'
import type { WorkflowOperationType, WorkflowSource } from '../registry/types'
import type { WorkflowOceanIconId, WorkflowOceanTone } from '../registry/presentation-types'

export const WORKSPACE_TEMPLATE_FORMAT = 'patmail.workspace-template' as const
export const WORKSPACE_TEMPLATE_BUNDLE_FORMAT = 'patmail.workspace-template-bundle' as const
export const WORKSPACE_TEMPLATE_SCHEMA_VERSION = 1 as const
export const WORKSPACE_TEMPLATE_SCHEMA_VERSION_V2 = 2 as const

export type TemplateSource = 'system' | 'custom' | 'imported'
export type TemplateMode = 'snapshot' | 'dynamic'
export type TemplateLandingView = 'workspace' | 'classic' | 'all' | 'favorites'
export type TemplateSortMode = 'personal' | 'name' | 'default'
export type TemplateApplyMode = 'merge' | 'replace'
export type TemplateUpdatePolicy = 'follow' | 'manual' | 'frozen'
export type DefaultPinPolicy = 'ranked' | 'explicit-only' | 'none'
export type PinUpdatePolicy = 'preserve-and-fill' | 'recalculate' | 'manual'
export type HiddenConflictPolicy = 'keep-hidden' | 'unhide-recommended' | 'use-template'
export type ImportConflictPolicy = 'keep-local' | 'copy' | 'overwrite'
export type MissingReferencePolicy = 'keep' | 'remap' | 'ignore'

export interface TemplateLayout {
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

export interface TemplateDynamicRules {
  categoryIds: string[]
  customerIds: string[]
  roleIds?: WorkflowRoleId[]
  applicableRoles: string[]
  platforms: string[]
  tags: string[]
  patentTypes: string[]
  operationTypes: WorkflowOperationType[]
  sources: WorkflowSource[]
  includeWorkflowIds: string[]
  excludeWorkflowIds: string[]
  pinnedWorkflowIds: string[]
  defaultSort: TemplateSortMode
  matchAll?: boolean
  includeCustomWorkflows?: boolean
  maxDefaultPins?: number
  defaultPinPolicy?: DefaultPinPolicy
  pinUpdatePolicy?: PinUpdatePolicy
}

export interface WorkspaceTemplate {
  id: string
  name: string
  description: string
  domain: string
  roleIds?: WorkflowRoleId[]
  applicableRoles: string[]
  customerIds: string[]
  tags: string[]
  icon: WorkflowOceanIconId
  tone: WorkflowOceanTone
  source: TemplateSource
  mode: TemplateMode
  version: number
  schemaVersion: 1 | 2
  readonly: boolean
  createdAt: string
  updatedAt: string
  layout: TemplateLayout
  rules?: TemplateDynamicRules
  defaultUpdateMode?: TemplateUpdatePolicy
  rulesFingerprint?: string
  generatedBy?: 'system-role' | 'customer-factory'
}

export interface WorkspaceTemplateDocument {
  format: typeof WORKSPACE_TEMPLATE_FORMAT
  schemaVersion: 1 | 2
  exportedAt?: string
  template: WorkspaceTemplate
  snapshotLayout?: TemplateLayout
}

export interface WorkspaceTemplateBundle {
  format: typeof WORKSPACE_TEMPLATE_BUNDLE_FORMAT
  schemaVersion: 1 | 2
  exportedAt?: string
  templates: WorkspaceTemplate[]
}

export interface TemplateStoreState {
  schemaVersion: 1
  userScope: string
  revision: number
  updatedAt: string
  templates: WorkspaceTemplate[]
}

export interface TemplateValidationIssue {
  path: string
  code:
    | 'FILE_TOO_LARGE'
    | 'INVALID_JSON'
    | 'INVALID_FORMAT'
    | 'UNSUPPORTED_SCHEMA_VERSION'
    | 'FORBIDDEN_KEY'
    | 'INVALID_FIELD'
    | 'INVALID_ID'
    | 'DUPLICATE_ID'
  message: string
}

export interface TemplateReferenceReport {
  matchedWorkflowIds: string[]
  missingWorkflowIds: string[]
  unknownCategoryIds: string[]
  conflictIds: string[]
}

export interface WorkflowMatchReason {
  workflowId: string
  matched: boolean
  reasons: string[]
  matchedDimensions: string[]
  excludedBy?: string
  recommendationScore: number
}

export interface TemplateMatchResult {
  template: WorkspaceTemplate
  resolvedLayout: TemplateLayout
  matchedWorkflowIds: string[]
  excludedWorkflowIds: string[]
  unavailableWorkflowIds: string[]
  recommendedWorkflowIds: string[]
  missingWorkflowIds: string[]
  unknownCategoryIds: string[]
  matchReasons: Record<string, WorkflowMatchReason>
}

export interface TemplateApplyDiff {
  addedPinned: string[]
  removedPinned: string[]
  categoryOrderChanged: boolean
  hiddenWorkflowChanges: { added: string[]; removed: string[] }
  hiddenCategoryChanges: { added: string[]; removed: string[] }
  favoriteChanges: { added: string[]; removed: string[] }
  landingViewChange: { from: TemplateLandingView; to: TemplateLandingView } | null
  hiddenConflicts: string[]
}

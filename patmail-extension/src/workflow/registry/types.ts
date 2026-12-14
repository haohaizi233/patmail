import type { WorkflowOceanCardView, WorkflowOceanIconId, WorkflowOceanTone, WorkflowToolTarget } from './presentation-types'
import type { WorkflowRoleId } from './taxonomy'

export type WorkflowOperationType = 'readonly' | 'write' | 'hybrid' | 'unknown'
export type WorkflowSource = 'system' | 'custom'
export type WorkflowLifecycle = 'active' | 'deprecated' | 'disabled'

export interface WorkspaceRecommendation {
  priority: number
  recommendedRoleIds: WorkflowRoleId[]
  recommendedCustomerIds: string[]
  defaultPinForRoleIds: WorkflowRoleId[]
  defaultPinForCustomerIds: string[]
  defaultVisible: boolean
  lifecycle: WorkflowLifecycle
}

export interface WorkflowCategory {
  id: string
  name: string
  description: string
  icon: WorkflowOceanIconId
  tone: WorkflowOceanTone
  defaultOrder: number
  defaultVisible: boolean
  builtIn: boolean
}

export interface WorkflowMetadata {
  id: string
  title: string
  shortTitle: string
  description: string
  categoryId: string
  customerIds: string[]
  customerNames: string[]
  tags: string[]
  aliases: string[]
  platforms: string[]
  roleIds: WorkflowRoleId[]
  applicableRoles: string[]
  patentTypes: string[]
  inputs: string[]
  outputs: string[]
  operationType: WorkflowOperationType
  source: WorkflowSource
  icon: WorkflowOceanIconId
  tone: WorkflowOceanTone
  defaultOrder: number
  defaultVisible: boolean
  recommendation: WorkspaceRecommendation
}

export type WorkflowEntry = ({
  entryType: 'catalog'
  target: string
} | {
  entryType: 'tool'
  target: WorkflowToolTarget
}) & {
  workflowId: string
  requiredCapabilities: readonly string[]
  supportsGuide: boolean
  supportsExecution: boolean
  supportsCopy: boolean
  supportsEdit: boolean
  supportsDelete: boolean
}

export interface WorkflowRecord {
  metadata: WorkflowMetadata
  entry: WorkflowEntry
  card: WorkflowOceanCardView
}

export interface WorkflowRegistry {
  categories: readonly WorkflowCategory[]
  workflows: readonly WorkflowRecord[]
  get(id: string): WorkflowRecord | undefined
  byCategory(categoryId: string): readonly WorkflowRecord[]
}

export interface WorkflowSearchFilters {
  categoryId?: string
  customerId?: string
  platform?: string
  tag?: string
  source?: WorkflowSource
  operationType?: WorkflowOperationType
}
export interface WorkflowSearchResult {
  workflow: WorkflowRecord
  score: number
  matchedFields: string[]
}

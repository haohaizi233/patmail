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

export type MeasurementAggregation = 'sum' | 'distinct' | 'count'
export type MeasurementConfirmation =
  | 'immediate'
  | 'receipt_required'
  | 'external_confirmation'
  | 'not_applicable'

export interface MeasurementCountConstraints {
  readonly min: number
  readonly max: number
  readonly integerOnly?: boolean
}

export interface LegacyWorkflowDeclaration {
  /** Historical workflowId retired or merged into the canonical workflow. */
  readonly workflowId: string
  /** Optional canonical metricId on the target workflow for reporting rollup. */
  readonly metricId?: string
  /** Historical business unit preserved verbatim for legacy events. */
  readonly unit: string
  readonly unitLabel?: string
  readonly profile?: string
  readonly measurementVersion?: number
  readonly aggregation?: MeasurementAggregation
  readonly confirmation?: MeasurementConfirmation
  readonly sinceVersion?: string
  readonly notes?: string
}

export interface MeasurementDefinition {
  /** Stable metric identifier scoped to the workflow (e.g. 'workbook_export'). */
  readonly metricId: string
  /** Canonical business unit identifier (e.g. 'billing_workbook'). */
  readonly unit: string
  /** Human-readable label for the business unit. */
  readonly unitLabel: string
  /** Version of this metric's semantics (never mix incompatible versions). */
  readonly measurementVersion: number
  /** How observations should be aggregated. */
  readonly aggregation: MeasurementAggregation
  /** Confirmation level required before counting as verified. */
  readonly confirmation: MeasurementConfirmation
  /** Optional explicit count bounds (derived deterministically when omitted). */
  readonly countConstraints?: MeasurementCountConstraints
  /** Optional supported legacy measurement versions. */
  readonly supportedVersions?: readonly number[]
  readonly description?: string
}

export interface WorkflowMeasurementDescriptor {
  /** Logical measurement profile ID (e.g. 'document-recognition', 'mail-draft', 'transfer'). */
  profile?: string
  /** Canonical business unit identifier (e.g. 'publication_notice', 'hague_draft'). */
  unit?: string
  /** Human-readable label for the business unit. */
  unitLabel?: string
  /** Versioned result contract name. */
  resultContract?: string
  /** Schema version for the unit's semantics (never mix incompatible versions). */
  measurementVersion?: number
  /** Primary metric identifier when multiple metrics are declared. */
  primaryMetric?: string
  /** All registered measurement definitions for this workflow. */
  metrics?: readonly MeasurementDefinition[]
  /** Versioned historical workflow IDs merged or renamed into this workflow. */
  legacyWorkflowIds?: readonly LegacyWorkflowDeclaration[]
  /** Supported outcome kinds emitted by this workflow's domain result contract. */
  supportedOutcomes?: readonly string[]
  /** Execution container type. */
  runtimeType?: 'capability' | 'bridge' | 'standalone'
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
  measurement?: WorkflowMeasurementDescriptor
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

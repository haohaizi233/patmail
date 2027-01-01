// Pure TypeScript contracts for Knowledge Ocean Phase 14.5 read-only capability
// discovery, static compatibility checking, undoable in-memory composition drafts,
// and shared 3D/2D ocean preview overlays.
// Zero runtime, DOM, Vue, Three.js, storage, or Chrome API imports.

import type {
  CapabilityDefinition,
  CapabilityMaturity,
  CapabilityOperationType,
  CapabilityParameterSchema,
  ParameterBinding,
  ParameterType,
} from '../../workflow/capabilities/types'

export type Compatibility = 'match' | 'mismatch' | 'unknown'
export type ReviewState = 'clear' | 'needs_review' | 'blocked'
export type PreviewOrigin = 'declared' | 'suggested' | 'draft'

export interface LinkRef {
  from: { stepId: string; output: string }
  to: { stepId: string; parameter: string }
}

export interface CompositionDiagnostic {
  code: string
  level: 'error' | 'warning' | 'info'
  stepId?: string
  parameterKey?: string
  link?: LinkRef
  message: string
  remedy?: string
}

export type PreviewAssessmentState = 'incomplete' | 'invalid' | 'review' | 'structurally_valid'

export interface PreviewAssessment {
  state: PreviewAssessmentState
  diagnostics: readonly CompositionDiagnostic[]
  executionAllowed: false
  summaryText: string
}

export interface CapabilityPortDescriptor {
  key: string
  label: string
  description: string
  type: string
  required: boolean
  readonly: boolean
  allowOverride: boolean
  hasDefaultValue: boolean
  defaultValueType?: string
  optionValues?: readonly string[]
  constraintsSummary?: string
}

export interface CapabilitySchemaDivergence {
  kind: 'input_only_key' | 'parameter_only_key' | 'type_mismatch'
  key: string
  inputType?: string
  parameterType?: string
  note: string
}

export type CapabilityVersionStatus = 'matched' | 'undeclared_in_graph' | 'mismatch' | 'missing_definition'

export interface CapabilityCatalogEntry {
  capabilityId: string
  graphNodeId: string
  title: string
  description: string
  categoryId: string
  version: number | null
  graphVersion: number | null
  versionStatus: CapabilityVersionStatus
  operationType: CapabilityOperationType | null
  maturity: CapabilityMaturity | null
  inRegistry: boolean
  inGraph: boolean
  inProjection: boolean
  connectable: boolean
  declaredBindingCount: number
  declaredWorkflowIds: readonly string[]
  bindingStatusLabel: string
  requiredInputs: readonly CapabilityPortDescriptor[]
  optionalParameters: readonly CapabilityPortDescriptor[]
  outputs: readonly CapabilityPortDescriptor[]
  inputSchemaKeys: readonly string[]
  schemaDivergences: readonly CapabilitySchemaDivergence[]
  requiredContext: readonly string[]
  requiredPermissions: readonly string[]
  supportsDryRun: boolean
  boundaryNotes: readonly string[]
  needsHumanReview: boolean
  isRestrictedOrBlocked: boolean
  evidenceIds: readonly string[]
  definition: CapabilityDefinition | null
  parameterByKey: ReadonlyMap<string, CapabilityParameterSchema>
  outputTypeByKey: ReadonlyMap<string, string>
}

export interface CapabilityCatalogIndex {
  rulesVersion: string
  registrySignature: string
  sourceDigest: string
  contentId: string
  view: string
  cacheKey: string
  entries: readonly CapabilityCatalogEntry[]
  byCapabilityId: ReadonlyMap<string, CapabilityCatalogEntry>
  byGraphNodeId: ReadonlyMap<string, CapabilityCatalogEntry>
  diagnostics: readonly CompositionDiagnostic[]
}

export type CapabilityFilterMode = 'all' | 'declared' | 'undeclared' | 'manual' | 'restricted'

export interface DraftInputDeclaration {
  name: string
  label: string
  type: ParameterType
  required: boolean
  itemFields?: readonly string[]
  itemFieldsComplete?: boolean
}

export interface DraftVariableDeclaration {
  name: string
  label: string
  type: ParameterType
  itemFields?: readonly string[]
  itemFieldsComplete?: boolean
}

export interface BrokenBindingRef {
  previousStepId: string
  previousStepTitle: string
  previousPath: string
  reason: 'upstream_removed'
}

export interface DraftStep {
  stepId: string
  capabilityId: string
  capabilityVersion: number
  title: string
  bindings: Record<string, ParameterBinding>
  brokenBindings?: Record<string, BrokenBindingRef>
  declaredOutputItemFields?: Record<string, readonly string[]>
}

export type StepIdAllocator = (
  capabilityId: string,
  issuedIds: ReadonlySet<string>,
  nextSeq: number,
) => string

export interface DraftLimits {
  maxSteps: number
  maxBindings: number
  maxHistory: number
}

export interface DraftSnapshot {
  inputs: readonly DraftInputDeclaration[]
  variables: readonly DraftVariableDeclaration[]
  steps: readonly DraftStep[]
  selectedStepId?: string | null
}

export interface DraftState extends DraftSnapshot {
  past: readonly DraftSnapshot[]
  future: readonly DraftSnapshot[]
  limits: DraftLimits
  dirty: boolean
  revision: number
  nextStepSeq: number
  issuedStepIds: readonly string[]
}

export interface DraftTransitionResult {
  ok: boolean
  state: DraftState
  errorCode?: string
  message?: string
  createdStepId?: string
  selectedStepId?: string | null
  noop?: boolean
}

export interface MoveStepBlocker {
  stepId: string
  title: string
  parameterKeys: string[]
}

export interface MoveStepPreview {
  allowed: boolean
  fromIndex: number
  targetIndex: number
  minAllowedIndex: number
  maxAllowedIndex: number
  affectedUpstream: string[]
  affectedDownstream: string[]
  upstreamBlockers: MoveStepBlocker[]
  downstreamBlockers: MoveStepBlocker[]
  reason: string | null
}

export interface RemoveStepConsumer {
  stepId: string
  stepTitle: string
  parameterKeys: string[]
}

export interface RemoveStepPreview {
  dependentSteps: string[]
  affectedConsumers: RemoveStepConsumer[]
  summary: string
}

export interface CandidateConnection {
  sourceStepId: string
  outputKey: string
  sourceType: string
  targetCapabilityId: string
  targetCapabilityTitle: string
  targetCapabilityVersion: number
  targetStepId: string | null
  targetParameterKey: string
  targetParameterLabel: string
  targetType: string
  compatibility: Compatibility
  review: ReviewState
  reason: string
  missingConditions: readonly string[]
  existingBinding: ParameterBinding | null
  isNewStep: boolean
}

export interface CandidateRecommendationResult {
  recommended: readonly CandidateConnection[]
  unknown: readonly CandidateConnection[]
  incompatible: readonly CandidateConnection[]
}

export interface CompositionOverlayStep {
  stepId: string
  order: number
  capabilityId: string
  graphNodeId: string
  title: string
  duplicateIndex: number
  hasGraphAnchor: boolean
  worldPosition: [number, number, number] | null
  status: 'ok' | 'review' | 'error' | 'blocked'
  isSelected: boolean
  isHeld: boolean
  isHighlighted: boolean
}

export interface CompositionOverlayLink {
  id: string
  fromStepId: string
  toStepId: string
  fromGraphNodeId: string
  toGraphNodeId: string
  fromOutput: string
  toParameter: string
  fromPosition: [number, number, number] | null
  toPosition: [number, number, number] | null
  origin: PreviewOrigin
  compatibility: Compatibility
  review: ReviewState
  label: string
  reason?: string
  isHighlighted: boolean
  isBroken?: boolean
}

export interface CompositionVisualOverlay {
  active: boolean
  steps: readonly CompositionOverlayStep[]
  links: readonly CompositionOverlayLink[]
  brokenLinks: readonly CompositionOverlayLink[]
  previewLink: CompositionOverlayLink | null
  heldStepId: string | null
  selectedStepId: string | null
  offGraphSteps: readonly CompositionOverlayStep[]
}

import type { OceanDiagnostic, OceanEvidence, OceanGraph } from '../ocean-schema.mjs'
import type { OceanResolution } from '../ocean-rules.mjs'

export type ProjectionView = 'business' | 'engineering'
export type DisplayRelation = 'dependency' | 'measurement' | 'membership'

export interface ProjectionConfig {
  view: ProjectionView
  depth: number
  visitLimit: number
  maxAlternatives: number
  includeTypeOnly: boolean
  maxHighlightLinks: number
  hubWorkflowThreshold: number
  hubFanInThreshold: number
}

export interface OwnerIndexEntry {
  grade: OceanResolution
  rootPathGrade?: OceanResolution
  segmentGrade?: OceanResolution
  proofRef: string
}

export interface ProofStoreEntry {
  id: string
  workflowId?: string
  resolution: OceanResolution
  sourceEdgeIds: string[]
  evidenceIds: string[]
  hiddenNodeCount: number
}

export interface RouteProof {
  workflowId: string
  sourceEdgeIds: string[]
  evidenceIds: string[]
  resolution: OceanResolution
  hiddenNodeCount: number
  proofRef?: string
  rootPathGrade?: OceanResolution
}

export interface DisplayLink {
  id: string
  source: string
  target: string
  relation: DisplayRelation
  resolution: OceanResolution
  workflowIds: string[]
  ownerIndex: Record<string, OwnerIndexEntry>
  proofs: RouteProof[]
  representativeOnly: boolean
  alternativesTruncated: boolean
  observedProofCount?: number
  displayedProofCount?: number
  omittedProofCount: number
}

export interface ProjectedVisibleNode {
  id: string
  kind: string
  label: string
  categoryId: string
  workflowId?: string
  metricId?: string
  unit?: string
  measurementVersion?: number
  capabilityId?: string
  systemId?: string
  httpMethod?: string
  pathTemplate?: string
  repoRelativePath?: string
  symbol?: string
  aliases?: string[]
}

export interface WorkflowProjectionSummary {
  workflowId: string
  title: string
  categoryId: string
  visibleTargetCount: number
  validPathTargets: number
  metricCount: number
  conditionalPathCount: number
  depthReached: boolean
  visitLimitTruncated: boolean
  fullGraphExplored: boolean
}

export interface AssetIndexEntry {
  id: string
  kind: string
  forwardWorkflowIds: string[]
  reverseWorkflowIds: string[]
  outOfBudgetWorkflowIds: string[]
  directReferenceCount: number
  reverseTruncated: boolean
  scopeCertainty: 'complete' | 'known-scope-only'
  isSharedWithinKnownScope: boolean
  isInfrastructureHub: boolean
  unbound: boolean
}

export interface OutOfBudgetPathEntry {
  workflowId: string
  targetAssetId: string
  sourceEdgeIds: string[]
  evidenceIds: string[]
  resolution: OceanResolution
  hiddenNodeCount: number
}

export interface ProjectionBudgetStatus {
  view: ProjectionView
  depth: number
  visitLimit: number
  maxAlternatives: number
  maxHighlightLinks: number
  depthReachedWorkflowCount: number
  visitLimitTruncatedWorkflowCount: number
  alternativesTruncatedLinkCount: number
  viewHiddenNodeCount: number
}

export interface EvidenceRefCompact {
  id: string
  sourceKind: string
  repoRelativePath: string
  symbol: string
  lineStart: number
  lineEnd: number
  jsonPointer?: string
}

export interface DirectEdgeBaselineStats {
  focusPairs: number
  rawEdgesAcrossViews: number
  withoutDirectGraphPath: number
  parserRuleMissingCount: number
}

export interface OceanProjection {
  schemaVersion: number
  algorithmVersion: string
  sourceCommit: string
  sourceDigest: string
  projectionDigest: string
  config: ProjectionConfig
  categories: string[]
  visibleNodes: ProjectedVisibleNode[]
  displayLinks: DisplayLink[]
  unverifiedLinks: DisplayLink[]
  membershipLinks: DisplayLink[]
  unboundCapabilities: string[]
  legacyMigrations: Array<{
    legacyWorkflowId: string
    canonicalWorkflowId: string
    canonicalNodeId: string
    canonicalMetricId: string
    unit: string
  }>
  workflowSummaries: WorkflowProjectionSummary[]
  assetIndex: Record<string, AssetIndexEntry>
  outOfBudgetPaths: Record<string, OutOfBudgetPathEntry>
  budgetStatus: ProjectionBudgetStatus
  proofStore: Record<string, ProofStoreEntry>
  evidenceRefs: Record<string, EvidenceRefCompact>
  directEdgeGapStats: DirectEdgeBaselineStats
  diagnostics: Array<{
    code: string
    severity: string
    workflowId?: string
    targetId?: string
    reason: string
  }>
  stats: {
    totalSourceNodes: number
    totalSourceEdges: number
    totalSourceEvidence: number
    workflowCount: number
    categoryCount: number
    uniqueVisibleNodes: number
    focusPairs: number
    displayLinkCount: number
    dependencyLinkCount: number
    conditionalLinkCount: number
    measurementLinkCount: number
    membershipLinkCount: number
    unverifiedLinkCount: number
    unboundCapabilityCount: number
    alternativesTruncatedCount: number
    truncatedWorkflowCount: number
    depthReachedWorkflowCount: number
    unexplainedGaps: number
    brokenPathCount: number
    danglingDisplayLinks: number
    containsInConfirmedDeps: number
    sourceUnresolvedCount: number
  }
}

export interface HighlightState {
  heldWorkflowId?: string | null
  lockedAssetId?: string | null
  hoveredId?: string | null
}

export interface HighlightResult {
  mode: 'idle' | 'held' | 'locked' | 'hovered'
  focusId: string | null
  direction: 'none' | 'forward' | 'reverse'
  activeNodeIds: string[]
  activeLinkIds: string[]
  conditionalLinkIds: string[]
  highlightedLinks: Array<{
    id: string
    source: string
    target: string
    relation: DisplayRelation
    ownerWorkflowId: string | null
    ownerGrade: OceanResolution
    rootPathGrade: OceanResolution
    segmentGrade: OceanResolution
    proofRef: string | null
    proofStatus: string
    hiddenNodeCount: number
    isConditional: boolean
    isMeasurement: boolean
    isUnverified: boolean
  }>
  reverseWorkflowIds: string[]
  outOfBudgetWorkflowIds: string[]
  displayedLinkCount: number
  knownLinkCount: number
  capped: boolean
  truncatedReason: string | null
  evidenceIds: string[]
  unverifiedLinkIds: string[]
}

export interface ProjectionSnapshotInput {
  manifest?: { contentDigest?: string; sourceCommit?: string }
  graph: OceanGraph
  evidence: OceanEvidence[]
  diagnostics?: OceanDiagnostic[] | unknown[]
}

export const DEFAULT_PROJECTION_CONFIG: Readonly<ProjectionConfig>

export function computeDirectEdgeBaseline(
  input: ProjectionSnapshotInput,
  options?: Partial<ProjectionConfig>,
): DirectEdgeBaselineStats

export function expandOutOfBudgetPath(
  input: ProjectionSnapshotInput,
  workflowId: string,
  targetAssetId: string,
  options?: { maxDepth?: number; includeTypeOnly?: boolean; credibleOnly?: boolean },
): {
  found: boolean
  workflowId: string
  targetAssetId: string
  nodeIds: string[]
  sourceEdgeIds: string[]
  evidenceIds: string[]
  resolution: OceanResolution
  credibleOnly: boolean
  unverified: boolean
}

export function computeProjectionDigest(projection: Pick<
  OceanProjection,
  | 'schemaVersion'
  | 'algorithmVersion'
  | 'config'
  | 'categories'
  | 'visibleNodes'
  | 'displayLinks'
  | 'unverifiedLinks'
  | 'membershipLinks'
  | 'unboundCapabilities'
  | 'legacyMigrations'
  | 'workflowSummaries'
  | 'stats'
>): string

export function buildProjection(
  input: ProjectionSnapshotInput,
  options?: Partial<ProjectionConfig>,
): OceanProjection

export function getLinkOwnerProof(
  projection: OceanProjection,
  linkId: string,
  workflowId: string,
): {
  status: 'verified' | 'missing-link' | 'not-owner' | 'missing-proof'
  entry: OwnerIndexEntry | null
  proof: ProofStoreEntry | null
  evidence: EvidenceRefCompact[]
}

export function deriveHighlight(
  projection: OceanProjection,
  interaction?: HighlightState,
  options?: { maxHighlightLinks?: number },
): HighlightResult

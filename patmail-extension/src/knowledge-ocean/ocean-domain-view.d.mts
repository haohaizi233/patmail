export interface CategoryColorSwatch {
  base: string
  soft: string
  rim: string
}

export interface OceanOwnerIndexEntry {
  grade: 'confirmed' | 'conditional' | 'candidate' | 'unresolved'
  rootPathGrade: 'confirmed' | 'conditional' | 'candidate' | 'unresolved'
  segmentGrade: 'confirmed' | 'conditional' | 'candidate' | 'unresolved'
  proofRef: string
  alternativeCount: number
}

export interface OceanProofRecord {
  id: string
  workflowId: string
  sourceEdgeIds: string[]
  evidenceIds: string[]
  resolution: 'confirmed' | 'conditional' | 'candidate' | 'unresolved'
  hiddenNodeCount: number
}

export interface OceanVisibleNode {
  id: string
  kind: string
  label: string
  categoryId: string
  workflowId?: string
  unit?: string
  metricId?: string
  measurementVersion?: number
  layer?: string
}

export interface OceanDisplayLink {
  id: string
  source: string
  target: string
  relation: 'dependency' | 'measurement' | 'membership'
  resolution: 'confirmed' | 'conditional' | 'candidate' | 'unresolved'
  workflowIds: string[]
  ownerIndex: Record<string, OceanOwnerIndexEntry>
  proofs: Array<OceanProofRecord & { proofRef?: string }>
  representativeOnly?: boolean
  alternativesTruncated: boolean
  omittedProofCount?: number
  observedProofCount?: number
  displayedProofCount?: number
}

export interface OceanEvidenceRef {
  id: string
  sourceKind: string
  repoRelativePath: string
  symbol: string
  lineStart: number
  lineEnd: number
  jsonPointer?: string
}

export interface OceanAssetIndexEntry {
  id: string
  kind: string
  forwardWorkflowIds: string[]
  reverseWorkflowIds: string[]
  outOfBudgetWorkflowIds: string[]
  directReferenceCount: number
  reverseTruncated: boolean
  scopeCertainty: string
  isSharedWithinKnownScope: boolean
  isInfrastructureHub: boolean
  unbound: boolean
}

export interface OceanProjection {
  schemaVersion: number
  algorithmVersion: string
  sourceCommit: string
  sourceDigest: string
  projectionDigest: string
  config: Record<string, unknown>
  categories: string[]
  visibleNodes: OceanVisibleNode[]
  displayLinks: OceanDisplayLink[]
  unverifiedLinks: OceanDisplayLink[]
  membershipLinks: OceanDisplayLink[]
  unboundCapabilities: string[]
  legacyMigrations: unknown[]
  workflowSummaries: Array<{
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
  }>
  assetIndex: Record<string, OceanAssetIndexEntry>
  outOfBudgetPaths: Record<string, {
    workflowId: string
    targetAssetId: string
    sourceEdgeIds: string[]
    evidenceIds: string[]
    resolution: 'confirmed' | 'conditional' | 'candidate' | 'unresolved'
    hiddenNodeCount: number
  }>
  budgetStatus: Record<string, unknown>
  proofStore: Record<string, OceanProofRecord>
  evidenceRefs: Record<string, OceanEvidenceRef>
  diagnostics: unknown[]
  stats: Record<string, number>
}

export interface OceanLayoutPlacement {
  nodeId: string
  clusterId: string
  position: [number, number, number]
  radius: number
  priority: number
}

export interface OceanLayoutCluster {
  id: string
  categoryId: string
  center: [number, number, number]
  nodeCount: number
}

export interface OceanLayoutAnchor {
  workflowId: string
  clusterId: string
  position: [number, number, number]
}

export interface OceanCameraPilot {
  fovDeg: number
  position: [number, number, number]
  lookAt: [number, number, number]
  near: number
  far: number
  oceanSurfaceY: number
  sceneTransform: {
    translate: [number, number, number]
    scale: number
  }
}

export interface OceanLayoutBundle {
  manifest: {
    schemaVersion: number
    algorithmVersion: string
    contentId?: string
    sourceCommit: string
    sourceDigest: string
    projectionDigest: string
    configDigest: string
    geometryDigest: string
    layoutDigest: string
    view: 'business' | 'engineering'
    seed: string
    mode: 'canonical' | 'incremental'
    requestedMode: 'canonical' | 'incremental'
    fallbackApplied: boolean
    fallbackReason: string | null
    previousLayoutDigest: string | null
    coordinateFrame: {
      handedness: string
      upAxis: string
      forwardAxis: string
      precisionDecimals: number
      oceanSurfaceY: number
    }
    counts: Record<string, number>
    relaxationIterations: number
  }
  projection: OceanProjection
  layout: {
    schemaVersion: number
    algorithmVersion: string
    cameraPilot: OceanCameraPilot
    clusters: OceanLayoutCluster[]
    anchors: OceanLayoutAnchor[]
    placements: OceanLayoutPlacement[]
    qualityMetrics: Record<string, unknown>
  }
}

export interface HighlightedLinkView {
  id: string
  source: string
  target: string
  relation: 'dependency' | 'measurement' | 'membership'
  ownerWorkflowId: string | null
  ownerGrade: 'confirmed' | 'conditional' | 'candidate' | 'unresolved'
  rootPathGrade: 'confirmed' | 'conditional' | 'candidate' | 'unresolved'
  segmentGrade: 'confirmed' | 'conditional' | 'candidate' | 'unresolved'
  proofRef: string | null
  proofStatus: string
  hiddenNodeCount: number
  isConditional: boolean
  isMeasurement: boolean
  isUnverified: boolean
}

export interface OceanHighlightState {
  mode: 'idle' | 'hovered' | 'locked' | 'held'
  focusId: string | null
  direction: 'none' | 'forward' | 'reverse'
  pairedWorkflowId?: string | null
  activeNodeIds: string[]
  activeLinkIds: string[]
  conditionalLinkIds: string[]
  highlightedLinks: HighlightedLinkView[]
  reverseWorkflowIds: string[]
  outOfBudgetWorkflowIds: string[]
  displayedLinkCount: number
  knownLinkCount: number
  capped: boolean
  truncatedReason: string | null
  evidenceIds: string[]
  unverifiedLinkIds: string[]
}

export interface OceanOwnerProofResult {
  status: 'verified' | 'missing-link' | 'not-owner' | 'missing-proof'
  entry: OceanOwnerIndexEntry | null
  proof: OceanProofRecord | null
  evidence: OceanEvidenceRef[]
}

export interface OceanDomainView {
  bundle: OceanLayoutBundle
  manifest: OceanLayoutBundle['manifest']
  projection: OceanProjection
  layout: OceanLayoutBundle['layout']
  nodeById: Map<string, OceanVisibleNode>
  placementById: Map<string, OceanLayoutPlacement>
  clusterById: Map<string, OceanLayoutCluster>
  linkById: Map<string, OceanDisplayLink>
  linksByWorkflow: Map<string, OceanDisplayLink[]>
  linksByAsset: Map<string, OceanDisplayLink[]>
  workflowSummaryById: Map<string, OceanProjection['workflowSummaries'][number]>
  categories: string[]
  categoryPalette: Record<string, CategoryColorSwatch>
  hasDuplicateLabel(label: string): boolean
  getNodeDisplayLabel(node: OceanVisibleNode): string
  getOwnerProof(linkId: string, workflowId: string): OceanOwnerProofResult
}

export declare const LAYOUT_SCHEMA_VERSION: 2
export declare const LAYOUT_ALGORITHM_VERSION: string
export declare const DEFAULT_MAX_HIGHLIGHT_LINKS: number
export declare function buildCategoryPalette(categories: readonly string[]): Record<string, CategoryColorSwatch>
export declare function getLinkOwnerProof(projection: OceanProjection, linkId: string, workflowId: string): OceanOwnerProofResult
export declare function createOceanDomainView(bundle: OceanLayoutBundle): OceanDomainView
export declare function deriveHighlight(
  projection: OceanProjection,
  interaction?: {
    heldWorkflowId?: string | null
    lockedNodeId?: string | null
    lockedAssetId?: string | null
    hoveredId?: string | null
    includeUnverified?: boolean
  },
  options?: { maxHighlightLinks?: number; includeUnverified?: boolean },
): OceanHighlightState
export declare function searchOceanNodes(
  domainView: OceanDomainView,
  query?: string,
  filters?: { categoryId?: string; kind?: string },
): OceanVisibleNode[]

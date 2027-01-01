export type ImpactSide = 'base' | 'head'
export type ImpactCoverage = 'complete' | 'partial' | 'unavailable'
export type ImpactGrade = 'confirmed' | 'conditional'
export type ImpactDisposition =
  | 'analyzed'
  | 'excluded_non_traversable'
  | 'excluded_type_only'
  | 'unverified_candidate'
  | 'target_missing'
export type ImpactTargetStatus =
  | 'unknown_target'
  | 'isolated_no_references'
  | 'candidate_only'
  | 'credible_impact'
  | 'budget_limited'
  | 'excluded_by_rule'
  | 'excluded_type_only'

export interface ImpactBudgets {
  maxDepth: number
  maxVisitedNodes: number
  maxInspectedEdges: number
  maxWitnessesPerWorkflow: number
  maxDrawLinks: number
}

export interface ImpactWitness {
  side: ImpactSide
  workflowId: string
  targetId: string
  grade: ImpactGrade
  nodeIds: string[]
  edgeIds: string[]
  evidenceByEdge: Record<string, string[]>
  conditions: Array<{ edgeId: string; branch?: string; qualifier?: string }>
}

export interface ScopeReport {
  side: ImpactSide
  targetId: string
  disposition: ImpactDisposition
  exclusionReason: string | null
  targetStatus: ImpactTargetStatus
  coverage: ImpactCoverage
  reasons: string[]
  typeDependencyAnalyzed?: boolean
  directReferrerCount: number
  directWorkflowIds: string[]
  confirmedWorkflowIds: string[]
  conditionalOnlyWorkflowIds: string[]
  allCredibleWorkflowIds: string[]
  indirectOnlyWorkflowIds: string[]
  unverifiedWorkflowIds: string[]
  typeOnlyWorkflowIds: string[]
  visitedNodeCount: number
  inspectedEdgeCount: number
  evidenceCount: number
  witnesses: ImpactWitness[]
  witnessesTruncated: boolean
  omittedWitnessCount: number
}

export interface ImpactGraphLike {
  nodes: Array<Record<string, unknown> & { id: string; kind: string; label?: string }>
  edges: Array<
    Record<string, unknown> & {
      id: string
      from: string
      to: string
      kind: string
      resolution?: string
      evidenceIds?: string[]
      branch?: string
      qualifier?: string
    }
  >
}

export interface ImpactEvidenceLike {
  id: string
  repoRelativePath: string
  symbol?: string
  lineStart?: number
  lineEnd?: number
  sourceKind?: string
  jsonPointer?: string
}

export interface GraphImpactIndex {
  nodesById: Map<string, ImpactGraphLike['nodes'][number]>
  edgesById: Map<string, ImpactGraphLike['edges'][number]>
  inEdges: Map<string, ImpactGraphLike['edges']>
  outEdges: Map<string, ImpactGraphLike['edges']>
  evidenceById: Map<string, ImpactEvidenceLike>
  fileToNodeIds: Map<string, string[]>
  workflowIds: string[]
}

export declare const IMPACT_SCHEMA_VERSION: 1
export declare const IMPACT_ANALYSIS_VERSION: string
export declare const DEFAULT_IMPACT_BUDGETS: Readonly<ImpactBudgets>
export declare const TRAVERSABLE_EDGE_KINDS: ReadonlySet<string>

export declare function isImpactTraversableEdge(
  edge: { kind?: string } | null | undefined,
  includeTypeOnly?: boolean,
): boolean

export declare function createGraphImpactIndex(
  graph: ImpactGraphLike,
  evidence?: readonly ImpactEvidenceLike[],
): GraphImpactIndex

export declare function analyzeAssetImpact(
  index: GraphImpactIndex,
  assetId: string,
  options?: Partial<ImpactBudgets> & {
    side?: ImpactSide
    includeTypeOnly?: boolean
  },
): ScopeReport

export declare function analyzeEdgeCallsiteImpact(
  index: GraphImpactIndex,
  edge: {
    id: string
    from: string
    to: string
    kind: string
    resolution?: string
    evidenceIds?: string[]
    branch?: string
    qualifier?: string
  },
  options?: Partial<ImpactBudgets> & {
    side?: ImpactSide
    includeTypeOnly?: boolean
  },
): ScopeReport

export declare function verifyImpactWitness(
  index: GraphImpactIndex,
  witness: ImpactWitness,
  options?: { expectedSide?: ImpactSide; includeTypeOnly?: boolean },
): { ok: boolean; errors: Array<{ code: string; reason: string; safeLocation: string }> }

export declare function verifyImpactReport(
  report: Record<string, unknown>,
  options?: {
    baseSnapshot?: {
      manifest?: Record<string, unknown>
      graph: ImpactGraphLike
      evidence?: readonly ImpactEvidenceLike[]
    } | null
    headSnapshot?: {
      manifest?: Record<string, unknown>
      graph: ImpactGraphLike
      evidence?: readonly ImpactEvidenceLike[]
    } | null
  },
): { ok: boolean; errors: Array<{ code: string; reason: string; safeLocation: string }> }

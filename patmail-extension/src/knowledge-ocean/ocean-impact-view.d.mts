import type { OceanDomainView } from './ocean-domain-view.mjs'

export interface ImpactSummaryReason {
  seedId: string
  kind: string
  granularity: string
  side: string
  filePath?: string
  nodeId?: string
  edgeId?: string
  baseGrade: string | null
  headGrade: string | null
}

export interface ImpactSummaryWorkflowRow {
  workflowId: string
  label: string
  priority: string
  reasonCount: number
  totalReasonCount?: number
  truncatedReasonCount?: number
  reasons: ImpactSummaryReason[]
  testStatus: string
}

export interface ImpactSummaryExcludedChange {
  seedId: string
  kind: string
  side: string
  edgeId?: string
  edgeKind?: string
  disposition: string
  exclusionReason: string | null
  explanation: string
}

export interface ImpactSummaryRemovedEdge {
  seedId: string
  edgeId: string
  fromId: string
  toId: string
  baseWorkflowIds: string[]
}

export interface OceanImpactSummaryPayload {
  schemaVersion: 2
  analysisVersion: string
  view: 'business' | 'engineering'
  contentId: string
  projectionDigest: string
  sourceDigest: string
  reportDigest: string
  summaryDigest: string
  baseCommit: string | null
  headCommit: string | null
  fileAnalysisMode: string
  fileAnalysisNotice: string | null
  totalChangedFiles: number
  graphDiffSummary: Record<string, unknown> | null
  seedAccounting?: Record<string, unknown> | null
  excludedChangesCount?: number
  excludedChanges?: ImpactSummaryExcludedChange[]
  removedEdges: ImpactSummaryRemovedEdge[]
  byWorkflow: ImpactSummaryWorkflowRow[]
  gaps: string[]
  coverageStatus?: 'complete' | 'partial'
  disclaimer: string
}

export interface RankedAssetResult {
  id: string
  kind: string
  label: string
  categoryId: string
  disambiguatedLabel: string
  sourceHint: string
  reverseWorkflowCount: number
  directReferenceCount: number
  hasConditional: boolean
  isChanged: boolean
}

export interface AssetImpactWorkflowItem {
  workflowId: string
  label: string
  categoryId: string
  grade: 'confirmed' | 'conditional'
  inForwardProjection: boolean
  isOutOfBudget: boolean
  linkIds: string[]
  conditions: string[]
  changeReasons: ImpactSummaryReason[]
  evidencePaths: string[]
}

export interface AssetImpactEvidenceSegment {
  linkId: string
  source: string
  sourceLabel: string
  target: string
  targetLabel: string
  relation: string
  grade: 'confirmed' | 'conditional'
  rootPathGrade: string
  segmentGrade: string
  sourceEdgeIds: string[]
  hiddenNodeCount: number
  evidence: Array<{
    id: string
    repoRelativePath: string
    lineStart: number
    lineEnd: number
    symbol: string
  }>
  snapshotSide: 'base' | 'head'
}

export interface AssetImpactDetail {
  impactScope: {
    assetId: string
    label: string
    kind: string
    view: 'business' | 'engineering'
    scopeLabel: string
    directReferenceCount: number
    credibleWorkflowCount: number
    forwardWorkflowCount: number
    outOfBudgetWorkflowCount: number
    conditionalWorkflowCount: number
    unverifiedLinkCount: number
    reverseTruncated: boolean
    scopeCertainty: string
    unbound: boolean
    isInfrastructureHub: boolean
    coverageGaps: string[]
    workflowItems: AssetImpactWorkflowItem[]
    removedPaths: ImpactSummaryRemovedEdge[]
  }
  pathEvidence: Array<{
    workflowId: string
    workflowLabel: string
    grade: 'confirmed' | 'conditional'
    isOutOfBudget: boolean
    oobEdgeIds: string[]
    segments: AssetImpactEvidenceSegment[]
  }>
  reuseReference: {
    reuseWorkflowCount: number
    isInternalInfrastructure: boolean
    internalInfraWarning: string
    representativeWorkflows: Array<{
      workflowId: string
      label: string
      categoryId: string
      grade: 'confirmed' | 'conditional'
      evidencePaths: string[]
    }>
    conditionsAndBoundaries: string[]
    missingEvidenceGaps: string[]
    recommendedModules: Array<{ repoRelativePath: string; refCount: number }>
  }
}

export declare const IMPACT_SUMMARY_SCHEMA_VERSION: 2
export declare const MAX_IMPACT_SUMMARY_BYTES: number
export declare const MAX_SUMMARY_WORKFLOWS: number
export declare const MAX_SUMMARY_REASONS_PER_WORKFLOW: number
export declare const MAX_SUMMARY_REMOVED_EDGES: number
export declare const MAX_SUMMARY_EXCLUDED_CHANGES: number
export declare const MAX_SUMMARY_GAPS: number
export declare const MAX_SUMMARY_DEPTH: number

export declare function getUtf8ByteLength(str: string): number
export declare function isSummarySourceMismatchError(code: string): boolean

export declare function validateImpactSummaryPayload(
  payload: unknown,
  expected?: { view?: string; contentId?: string; projectionDigest?: string; sourceDigest?: string; headCommit?: string },
): { ok: boolean; errors: Array<{ code: string; message: string; path: string }> }

export declare function verifyImpactSummaryDigestAsync(
  payload: unknown,
): Promise<{ ok: boolean; code?: string; message?: string }>

export declare function searchOceanAssetsRanked(
  domainView: OceanDomainView | null | undefined,
  options?: {
    query?: string
    categoryId?: string
    kindFilter?: string
    sharedOnly?: boolean
    credibilityFilter?: 'all' | 'confirmed' | 'conditional'
    changedOnly?: boolean
    impactSummary?: OceanImpactSummaryPayload | null
    limit?: number
  },
): RankedAssetResult[]

export declare function deriveAssetImpactDetail(
  domainView: OceanDomainView | null | undefined,
  assetId: string,
  options?: {
    impactSummary?: OceanImpactSummaryPayload | null
    pairedWorkflowId?: string | null
  },
): AssetImpactDetail | null

export declare const PRIORITY_LABELS_ZH: Readonly<Record<string, string>>
export declare const REASON_KIND_LABELS_ZH: Readonly<Record<string, string>>
export declare const REASON_SIDE_LABELS_ZH: Readonly<Record<string, string>>

export declare function formatPriorityLabelZh(priority: string): string
export declare function formatReasonLabelZh(reason: ImpactSummaryReason): string

export declare function formatDesensitizedRegressionSummaryText(
  impactSummary: OceanImpactSummaryPayload | null | undefined,
): string

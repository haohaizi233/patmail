import type { OceanEvidence, OceanSnapshot } from './ocean-graph-builder.mjs'

export type GitChangeStatus =
  'added' | 'modified' | 'deleted' | 'renamed' | 'copied' | 'type_changed' | 'unmerged' | 'unknown'

export interface NormalizedFileChange {
  status: GitChangeStatus
  rawStatus: string
  path: string
  oldPath?: string
  similarity?: number
}

export interface FileClassificationBucket {
  bucket:
    | 'mapped_src_module'
    | 'evidence_only_src'
    | 'config_or_catalog'
    | 'tests'
    | 'docs'
    | 'ci_or_scripts'
    | 'out_of_scan_scope'
    | 'unmapped_other'
  status: GitChangeStatus
  rawStatus: string
  path: string
  oldPath?: string
  baseNodeIds: string[]
  headNodeIds: string[]
  baseEvidenceIds: string[]
  headEvidenceIds: string[]
  reason: string
}

export type ChangeSeedKind =
  | 'edge_added'
  | 'edge_removed'
  | 'edge_updated'
  | 'node_added'
  | 'node_removed'
  | 'node_updated'
  | 'file_module_modified'
  | 'file_module_added'
  | 'file_module_removed'
  | 'file_module_renamed'
  | 'file_evidence_only'

export interface ChangeSeed {
  seedId: string
  kind: ChangeSeedKind
  granularity: 'semantic_edge' | 'semantic_node' | 'file_level'
  label: string
  sideScope: 'base' | 'head' | 'both'
  filePath?: string
  oldFilePath?: string
  nodeId?: string
  edgeId?: string
  fromId?: string
  toId?: string
  baseNodeIds: string[]
  headNodeIds: string[]
  evidenceIdsBase: string[]
  evidenceIdsHead: string[]
  reason: string
}

export declare function assertAllowedPath(targetPath: string, allowedRoots: readonly string[]): string

export declare function parseGitNameStatusZ(raw: string): NormalizedFileChange[]

export declare function resolveGitCommitSha(repoRoot: string, ref: string): string

export declare function extractGitFileChanges(options: { repoRoot: string; baseRef: string; headRef: string }): {
  baseSha: string
  headSha: string
  fileChanges: NormalizedFileChange[]
}

export declare function loadValidatedChangesManifest(
  manifestPath: string,
  allowedRoots: readonly string[],
): {
  mode: 'manifest'
  fileChanges: NormalizedFileChange[]
}

export declare function validateImpactSnapshotInputs(options: {
  baseSnapshot?: OceanSnapshot | null
  headSnapshot?: OceanSnapshot | null
  baseSha?: string | null
  headSha?: string | null
  requireRefMatch?: boolean
}): {
  ok: boolean
  errors: Array<{ code: string; reason: string; safeLocation: string }>
  warnings: string[]
  catalogChanged: boolean
  baseCatalogDigest: string | null
  headCatalogDigest: string | null
}

export declare function indexEvidenceByPath(evidence: readonly OceanEvidence[]): Map<string, OceanEvidence[]>

export declare function classifyChangedFilesAndSeeds(options: {
  baseSnapshot?: OceanSnapshot | null
  headSnapshot?: OceanSnapshot | null
  fileChanges: readonly NormalizedFileChange[]
  graphDiff?: {
    semanticChanges?: {
      addedNodes?: string[]
      removedNodes?: string[]
      updatedNodes?: Array<{ nodeId: string; changes: Record<string, unknown> }>
      addedEdges?: string[]
      removedEdges?: string[]
      updatedEdges?: Array<{ edgeId: string; from: string; to: string; changes: Record<string, unknown> }>
    }
    displayChanges?: Array<{ nodeId: string; fromLabel: string; toLabel: string }>
    locationChanges?: Array<{ key: string; fromLines: number[]; toLines: number[] }>
  } | null
  fileAnalysisMode: 'git' | 'manifest' | 'graph_only'
}): {
  fileAnalysisMode: 'git' | 'manifest' | 'graph_only'
  fileAnalysisNotice: string | null
  totalChangedFiles: number
  changedFilesWithHeadEvidence: number
  changedFilesWithBaseEvidence: number
  bucketCounts: Record<string, number>
  classifiedFiles: FileClassificationBucket[]
  seeds: ChangeSeed[]
  displayChangeCount: number
  locationChangeCount: number
}

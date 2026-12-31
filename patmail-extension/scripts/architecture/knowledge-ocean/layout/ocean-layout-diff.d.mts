import type { OceanLayoutBundle } from './ocean-layout-core.mjs'

export interface DisplacementStats {
  count: number
  p50Euclidean: number
  p95Euclidean: number
  maxEuclidean: number
  p50Normalized: number
  p95Normalized: number
  maxNormalized: number
}

export interface LayoutDiffResult {
  baseGeometryDigest: string
  headGeometryDigest: string
  baseLayoutDigest: string
  headLayoutDigest: string
  sourceChanged: boolean
  geometryChanged: boolean
  fallbackApplied: boolean
  fallbackReason: string | null
  baseDiagonal: number
  addedNodes: string[]
  removedNodes: string[]
  commonNodeCount: number
  clusterChanges: Array<{ nodeId: string; fromCluster: string; toCluster: string }>
  linkChanges: { addedLinks: string[]; removedLinks: string[] }
  anchorCentroidDrift: number
  workflowAnchorStats: DisplacementStats
  allCommonStats: DisplacementStats
  unaffectedNodeStats: DisplacementStats
}

export function compareLayouts(baseBundle: OceanLayoutBundle, headBundle: OceanLayoutBundle): LayoutDiffResult

import type { KnowledgeOceanSnapshot } from './ocean-graph-builder.mjs'

export interface KnowledgeOceanDiff {
  baseDigest: string
  headDigest: string
  semanticChanges: {
    addedNodes: string[]
    removedNodes: string[]
    addedEdges: string[]
    removedEdges: string[]
  }
  displayChanges: Array<{ nodeId: string; fromLabel: string; toLabel: string }>
  locationChanges: Array<{ key: string; fromLines: number[]; toLines: number[] }>
}

export function diffKnowledgeOceanSnapshots(
  baseSnapshot: KnowledgeOceanSnapshot,
  headSnapshot: KnowledgeOceanSnapshot,
): KnowledgeOceanDiff

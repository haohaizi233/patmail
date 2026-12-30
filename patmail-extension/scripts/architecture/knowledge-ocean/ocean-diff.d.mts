import type { KnowledgeOceanSnapshot } from './ocean-graph-builder.mjs'

export interface KnowledgeOceanDiff {
  baseDigest: string
  headDigest: string
  semanticChanges: {
    addedNodes: string[]
    removedNodes: string[]
    updatedNodes: Array<{ nodeId: string; changes: Record<string, { from: unknown; to: unknown }> }>
    addedEdges: string[]
    removedEdges: string[]
    updatedEdges: Array<{ edgeId: string; from: string; to: string; changes: Record<string, { from: unknown; to: unknown }> }>
  }
  displayChanges: Array<{ nodeId: string; fromLabel: string; toLabel: string }>
  locationChanges: Array<{ key: string; fromLines: number[]; toLines: number[] }>
}

export function diffKnowledgeOceanSnapshots(
  baseSnapshot: KnowledgeOceanSnapshot,
  headSnapshot: KnowledgeOceanSnapshot,
): KnowledgeOceanDiff

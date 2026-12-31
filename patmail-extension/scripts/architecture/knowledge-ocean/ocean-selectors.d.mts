import type { OceanEdge, OceanEvidence, OceanGraph, OceanNode } from './ocean-schema.mjs'

export interface WorkflowFocusResult {
  workflowId: string
  view: 'business' | 'engineering'
  nodeIds: string[]
  edgeIds: string[]
  distances: Record<string, number>
  edgeResolutions: Record<string, string>
  collapsedEdgePaths: Record<string, string[]>
  collapsedCount: number
  truncated: boolean
}

export interface ImpactResult {
  assetId: string
  workflows: string[]
  directCount: number
  transitiveWorkflowCount: number
  visitedNodeCount: number
  truncated: boolean
}

export interface ExplainPathResult {
  fromId: string
  toId: string
  paths: Array<{
    nodes: string[]
    edges: OceanEdge[]
    evidence: OceanEvidence[]
  }>
  truncated: boolean
}

export interface OceanSelectors {
  getNode(id: string): OceanNode | null
  getNeighbors(
    id: string,
    options?: { direction?: 'in' | 'out' | 'both'; kinds?: string[]; depth?: number; limit?: number; includeTypeOnly?: boolean },
  ): { rootId: string; nodes: Array<{ id: string; distance: number }>; edges: OceanEdge[]; truncated: boolean }
  getWorkflowFocus(
    workflowId: string,
    options?: { view?: 'business' | 'engineering'; depth?: number; limit?: number; includeTypeOnly?: boolean; credibleOnly?: boolean },
  ): WorkflowFocusResult
  getImpact(
    assetId: string,
    options?: { includeTypeOnly?: boolean; limit?: number; maxDepth?: number; credibleOnly?: boolean },
  ): ImpactResult
  explainPath(
    fromId: string,
    toId: string,
    options?: { maxDepth?: number; maxPaths?: number; includeTypeOnly?: boolean; credibleOnly?: boolean },
  ): ExplainPathResult
}

export function createOceanSelectors(graph: OceanGraph, evidence?: OceanEvidence[]): OceanSelectors

export function createFocusState(selectors: OceanSelectors): {
  holdWorkflow(workflowId: string, options?: { view?: 'business' | 'engineering'; depth?: number; limit?: number }): WorkflowFocusResult
  releaseWorkflow(): void
  lockAsset(assetId: string): OceanNode | null
  unlockAsset(): void
  getState(): { held: WorkflowFocusResult | null; locked: OceanNode | null }
}

import type { OceanLayoutBundle } from '../ocean-layout-core.mjs'
import type { HighlightResult } from '../ocean-projection.mjs'

export interface PreviewExpansionRecord {
  found: boolean
  workflowId: string
  targetAssetId: string
  nodeIds: string[]
  sourceEdgeIds: string[]
  evidenceIds: string[]
  resolution: string
}

export interface PreviewState {
  bundle: OceanLayoutBundle
  heldWorkflowId: string | null
  lockedAssetId: string | null
  hoveredId: string | null
  expandedProofLinkId: string | null
  expandedOutOfBudget: PreviewExpansionRecord[]
  showUnverified: boolean
  reducedMotion: boolean
  searchQuery: string
  notice: string | null
  generationId: number
  layoutSolveCount: number
  camera: { yaw: number; pitch: number; zoom: number }
  highlight: HighlightResult
}

export interface PreviewController {
  getState(): PreviewState
  subscribe(listener: (state: PreviewState) => void): () => void
  hover(nodeId: string | null): void
  holdWorkflow(workflowId: string): void
  releaseHold(): void
  clickNode(nodeId: string | null, meta?: { dragDistancePx?: number }): boolean
  toggleProofLink(linkId: string): void
  setShowUnverified(flag: boolean): void
  setSearchQuery(q: string): void
  setReducedMotion(flag: boolean): void
  adjustCamera(delta?: { dYaw?: number; dPitch?: number; zoomFactor?: number }): void
  resetCamera(): void
  escape(): 'cleared-hold' | 'cleared-proof' | 'cleared-lock' | 'idle'
  cancelTransient(reason?: string): void
  nextGeneration(): number
  isCurrentGeneration(gen: number): boolean
  recordExpandedPath(gen: number, workflowId: string, targetAssetId: string, expansion: PreviewExpansionRecord): boolean
  loadBundle(nextBundle: OceanLayoutBundle, opts?: { keepLockIfPresent?: boolean }): void
}

export function createPreviewController(
  initialBundle: OceanLayoutBundle,
  options?: { reducedMotion?: boolean; maxHighlightLinks?: number },
): PreviewController

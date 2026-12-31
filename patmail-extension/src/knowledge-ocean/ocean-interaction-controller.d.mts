import type { OceanHighlightState, OceanLayoutBundle } from './ocean-domain-view.mjs'

export interface OceanCameraState {
  yaw: number
  pitch: number
  zoom: number
  panX: number
  panY: number
}

export interface OceanInteractionState {
  bundle: OceanLayoutBundle
  generationId: number
  heldWorkflowId: string | null
  lockedNodeId: string | null
  lockedAssetId: string | null
  hoveredId: string | null
  activePointerId: number | null
  searchQuery: string
  categoryFilter: string
  includeUnverified: boolean
  showUnverified: boolean
  reducedMotion: boolean
  expandedProof: { linkId: string; workflowId: string | null } | null
  expandedProofLinkId: string | null
  expandedOobKeys: string[]
  expandedOutOfBudget: Array<Record<string, unknown>>
  layoutSolveCount: number
  notice: string
  dragThresholdPx: number
  holdThresholdMs: number
  camera: OceanCameraState
  highlight: OceanHighlightState
}

export interface OceanInteractionController {
  getState(): OceanInteractionState
  subscribe(fn: (state: OceanInteractionState) => void): () => void
  nextGeneration(): number
  isCurrentGeneration(gen: number): boolean
  setActivePointer(pointerId: number | null): void
  hover(nodeId: string | null): void
  holdWorkflow(workflowId: string, pointerId?: number | null): void
  releaseHold(pointerId?: number | null): void
  pinNode(nodeId: string): void
  unpin(): void
  clickNode(nodeId: string, meta?: { dragDistancePx?: number; forcePin?: boolean }): void
  openProof(linkId: string | null, workflowId?: string | null): void
  toggleProofLink(linkId: string | null): void
  toggleOobKey(key: string): void
  recordExpandedPath(gen: number, workflowId: string, targetAssetId: string, path: Record<string, unknown>): boolean
  escape(): 'cleared-hold' | 'cleared-proof' | 'cleared-lock' | 'noop'
  cancelTransient(reason?: string): void
  setSearchQuery(q: string): void
  setCategoryFilter(catId: string): void
  setIncludeUnverified(flag: boolean): void
  setShowUnverified(flag: boolean): void
  setReducedMotion(flag: boolean): void
  setCamera(patch: Partial<OceanCameraState>): void
  resetCamera(): void
  loadBundle(nextBundle: OceanLayoutBundle, loadOpts?: { keepLockIfPresent?: boolean; maxHighlightLinks?: number }): number
  setNotice(message: string): void
}

export declare function createOceanInteractionController(
  initialBundle: OceanLayoutBundle,
  options?: {
    reducedMotion?: boolean
    maxHighlightLinks?: number
    dragThresholdPx?: number
    holdThresholdMs?: number
  },
): OceanInteractionController

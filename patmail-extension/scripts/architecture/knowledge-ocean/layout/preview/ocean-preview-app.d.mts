import type { OceanLayoutBundle } from '../ocean-layout-core.mjs'
import type { PreviewController } from './ocean-preview-controller.mjs'

export interface OceanPreviewHandle {
  controller: PreviewController
  getDiagnostics(): {
    disposed: boolean
    activeListeners: number
    activeObservers: number
    activeTimers: number
    activeRafs: number
  }
  dispose(): void
}

export function mountOceanPreview(
  container: HTMLElement,
  initialBundle: OceanLayoutBundle,
  options?: {
    reducedMotion?: boolean
    maxHighlightLinks?: number
    onExpandOutOfBudget?: (
      workflowId: string,
      targetAssetId: string,
    ) => { found?: boolean; sourceEdgeIds: string[]; evidenceIds?: string[]; resolution?: string } | null | undefined
  },
): OceanPreviewHandle

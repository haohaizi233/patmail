import type { KnowledgeOceanSnapshot } from './ocean-graph-builder.mjs'
import type { RuntimeOverlayResult } from './ocean-runtime-adapter.mjs'

export interface ValidationError {
  code: string
  reason: string
  safeLocation: string
}

export interface ValidationResult {
  ok: boolean
  errors: ValidationError[]
}

export function validateKnowledgeOceanSnapshot(
  snapshot: KnowledgeOceanSnapshot,
  options?: { extraSentinels?: readonly string[]; repoRoot?: string },
): ValidationResult

export function validateRuntimeOverlay(
  overlay: RuntimeOverlayResult,
  options?: { extraSentinels?: readonly string[] },
): ValidationResult

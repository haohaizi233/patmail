import type { OceanLayoutBundle, OceanProjection } from './ocean-domain-view.mjs'

export interface OceanValidationIssue {
  code: string
  layer: 'shape' | 'reference' | 'digest' | 'semantics' | 'source'
  path: string
  message: string
  reason: string
  safeLocation: string
}

export interface OceanValidationResult {
  ok: boolean
  errors: OceanValidationIssue[]
}

export declare const MAX_VISIBLE_NODES: number
export declare const MAX_LINKS: number
export declare const MAX_STRING_LENGTH: number
export declare function computeConfigDigestPayload(
  view: string,
  seed: string,
  config: Record<string, unknown>,
): Record<string, unknown>
export declare function computeProjectionDigestPayload(projection: OceanProjection): Record<string, unknown>
export declare function computeGeometryDigestPayload(
  manifest: OceanLayoutBundle['manifest'],
  layout: OceanLayoutBundle['layout'],
): Record<string, unknown>
export declare function computeLayoutDigestPayload(
  manifest: OceanLayoutBundle['manifest'],
  layout: OceanLayoutBundle['layout'],
): Record<string, unknown>
export declare function validateGenerationPointer(
  pointer: unknown,
  expectedView?: 'business' | 'engineering' | null,
): OceanValidationResult
export declare function validatePointerBundleConsistency(input: {
  pointer: unknown
  bundle: unknown
  expectedView?: 'business' | 'engineering' | null
  generationDirName?: string | null
}): OceanValidationResult
export declare function validateBundleStructure(
  bundle: unknown,
  options?: { maxNodes?: number; maxLinks?: number },
): OceanValidationResult
export declare function verifyBundleDigestsAsync(bundle: OceanLayoutBundle): Promise<OceanValidationResult>

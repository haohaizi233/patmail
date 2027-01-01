import type { ImpactBudgets, ScopeReport } from '../../../src/knowledge-ocean/ocean-impact-core.mjs'
import type { OceanSnapshot } from './ocean-graph-builder.mjs'
import type { NormalizedFileChange } from './ocean-impact-changes.mjs'

export interface ImpactReportOptions extends Partial<ImpactBudgets> {
  includeTypeOnly?: boolean
  baseRef?: string | null
  headRef?: string | null
  baseSha?: string | null
  headSha?: string | null
  requireRefMatch?: boolean
  fileChanges?: readonly NormalizedFileChange[]
  fileAnalysisMode?: 'git' | 'manifest' | 'graph_only'
  repoRoot?: string | null
}

export declare function analyzeSingleAssetImpact(
  snapshot: OceanSnapshot,
  assetId: string,
  options?: Partial<ImpactBudgets> & { side?: 'base' | 'head'; includeTypeOnly?: boolean },
): Record<string, unknown>

export declare function compareImpactBetweenSnapshots(
  baseSnapshot: OceanSnapshot | null,
  headSnapshot: OceanSnapshot,
  options?: ImpactReportOptions,
): Record<string, unknown>

export declare function renderImpactMarkdown(report: Record<string, unknown>): string

export declare function buildCompactImpactSummary(report: Record<string, unknown>): Record<string, unknown>

export declare function writeImpactArtifacts(
  report: Record<string, unknown>,
  outDir: string,
  runMeta?: Record<string, unknown>,
): { reportPath: string; markdownPath: string; runReportPath: string }

export declare function hasPartialOrUnavailableCoverage(report: Record<string, unknown>): boolean

export declare function verifyImpactReportIntegrity(
  report: Record<string, unknown>,
  options?: {
    baseSnapshot?: OceanSnapshot | null
    headSnapshot?: OceanSnapshot | null
    requireFullSnapshots?: boolean
  },
): {
  ok: boolean
  errors: Array<{ code: string; reason: string; safeLocation: string }>
  verificationScope: 'full_with_snapshots' | 'partial_with_snapshots' | 'structure_and_digest_only'
  warnings: string[]
}

export type { ScopeReport }

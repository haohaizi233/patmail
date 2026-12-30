import type { OceanGraph } from './ocean-schema.mjs'
import type { KnowledgeOceanSnapshot } from './ocean-graph-builder.mjs'
import type { ValidationResult } from './ocean-validator.mjs'

export type ResolveWorkflowQueryResult =
  | {
      ok: true
      id: string
      matchKind?: 'legacyMigration'
      legacyWorkflowId?: string
      canonicalMetricId?: string
      unit?: string
    }
  | { ok: false; code: 'EMPTY_QUERY' | 'AMBIGUOUS_QUERY' | 'NOT_FOUND'; candidates: string[] }

export function resolveWorkflowQueryId(graph: OceanGraph, query: string): ResolveWorkflowQueryResult

export function resolveAssetQueryId(graph: OceanGraph, query: string): ResolveWorkflowQueryResult

export function publishValidatedSnapshot(
  snapshot: KnowledgeOceanSnapshot,
  outDir: string,
  options?: { extraSentinels?: string[]; repoRoot?: string },
): ValidationResult

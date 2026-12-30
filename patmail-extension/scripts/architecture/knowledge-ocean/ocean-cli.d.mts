import type { OceanGraph } from './ocean-schema.mjs'

export type ResolveWorkflowQueryResult =
  | { ok: true; id: string }
  | { ok: false; code: 'EMPTY_QUERY' | 'AMBIGUOUS_QUERY' | 'NOT_FOUND'; candidates: string[] }

export function resolveWorkflowQueryId(graph: OceanGraph, query: string): ResolveWorkflowQueryResult

export function resolveAssetQueryId(graph: OceanGraph, query: string): ResolveWorkflowQueryResult

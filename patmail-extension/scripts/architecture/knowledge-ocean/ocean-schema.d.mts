export const GRAPH_SCHEMA_VERSION: number
export const OVERLAY_SCHEMA_VERSION: number
export const GENERATOR_VERSION: string

export type OceanNodeKind =
  | 'workflow'
  | 'entry'
  | 'capability'
  | 'module'
  | 'symbol'
  | 'parser'
  | 'rule'
  | 'bridgeMessage'
  | 'system'
  | 'httpOperation'
  | 'metric'
  | 'externalPackage'
  | 'runtimeBoundary'

export type OceanEdgeKind =
  | 'opensEntry'
  | 'requires'
  | 'loads'
  | 'imports'
  | 'importsType'
  | 'reExports'
  | 'calls'
  | 'dispatches'
  | 'handledBy'
  | 'requests'
  | 'measuredBy'
  | 'contains'
  | 'observed'
  | 'crossesBoundary'

export interface OceanNode {
  id: string
  kind: OceanNodeKind
  label: string
  provenance: string
  evidenceIds: string[]
  roles?: string[]
  categoryId?: string
  workflowId?: string
  entryType?: string
  metricId?: string
  unit?: string
  measurementVersion?: number
  capabilityId?: string
  systemId?: string
  httpMethod?: string
  pathTemplate?: string
  action?: string
  transport?: string
  transports?: string[]
  boundaryId?: string
  source?: string
  layer?: string
  repoRelativePath?: string
  symbol?: string
  callsiteCount?: number
  aliases?: string[]
  legacyMigrations?: Array<{
    legacyWorkflowId: string
    canonicalMetricId: string
    unit: string
  }>
}

export interface OceanEdge {
  id: string
  from: string
  to: string
  kind: OceanEdgeKind
  basis: string
  resolution: 'confirmed' | 'conditional' | 'candidate' | 'unresolved'
  evidenceIds: string[]
  branch?: string
  lazy?: boolean
  transport?: string
  callsiteCount?: number
  qualifier?: string
}

export interface OceanEvidence {
  id: string
  sourceKind: string
  repoRelativePath: string
  symbol: string
  lineStart: number
  lineEnd: number
  extractor: string
  jsonPointer?: string
}

export interface OceanDiagnostic {
  code: string
  severity: 'info' | 'warning' | 'error'
  reason: string
  safeLocation: string
  candidateCount: number
  impactScope?: string
  recommendation?: string
}

export interface OceanGraph {
  nodes: OceanNode[]
  edges: OceanEdge[]
}

export const NODE_KINDS: ReadonlySet<string>
export const EDGE_KINDS: ReadonlySet<string>
export const EDGE_RULES: Readonly<
  Record<OceanEdgeKind, { affectsImpact: boolean; fromKinds: readonly string[]; toKinds: readonly string[] }>
>

export function workflowNodeId(id: string): string
export function entryNodeId(id: string): string
export function capabilityNodeId(id: string): string
export function moduleNodeId(relPath: string): string
export function symbolNodeId(relPath: string, symbol: string): string
export function parserNodeId(relPath: string, symbol: string): string
export function ruleNodeId(relPath: string, symbol: string): string
export function metricNodeId(workflowId: string, metricId: string, version: number): string
export function externalNodeId(specifier: string): string
export function bridgeNodeId(msgType: string): string
export function systemNodeId(systemId: string): string
export function boundaryNodeId(boundaryId: string): string
export function httpOpNodeId(systemId: string, method: string, pathTemplate: string, action?: string): string
export function makeEdgeId(from: string, kind: OceanEdgeKind, to: string, qualifier?: string): string
export function makeEvidenceId(sourceKind: string, repoRelativePath: string, lineStart: number, symbol?: string): string
export function normalizePathTemplate(rawPathname: string): string
export function classifySystemFromHost(rawHost: string, port?: string): string
export function computeSnapshotDigest(input: {
  manifestCore: unknown
  graph: OceanGraph
  evidence: OceanEvidence[]
  diagnostics: OceanDiagnostic[]
}): string

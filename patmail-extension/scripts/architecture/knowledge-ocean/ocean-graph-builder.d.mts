import type { FixtureMetadataInput, ReconciliationSummary } from './ocean-metadata-loader.mjs'
import type { OceanDiagnostic, OceanEvidence, OceanGraph } from './ocean-schema.mjs'

export interface KnowledgeOceanManifest {
  schemaVersion: number
  generatorVersion: string
  sourceCommit: string
  catalogDigest: string
  scope: {
    rootMode: string
    moduleScanRoots: string[]
    boundaryOnlyRoots: string[]
  }
  contentDigest: string
  counts: {
    nodes: number
    edges: number
    evidence: number
    diagnostics: number
    workflows: number
    capabilities: number
    httpOperations: number
    bridgeMessages: number
  }
  coverage: {
    scannedFiles: number
    skippedFiles: number
    failedFiles: number
    unresolvedCount: number
  }
}

export interface KnowledgeOceanSnapshot {
  manifest: KnowledgeOceanManifest
  graph: OceanGraph
  evidence: OceanEvidence[]
  diagnostics: OceanDiagnostic[]
  reconciliation: ReconciliationSummary
  inventory: {
    topLevel: Record<string, number>
    extensionSrc: {
      runtimeModules: number
      declarationFiles: number
      assetFiles: number
      excludedFiles: number
      caseConflicts: string[][]
    }
    stages: unknown[]
    excludedCategoryCounts: Record<string, number>
  }
  runReport: {
    generatedAt: string
    nodeVersion: string
    platform: string
    durationMs: number
  }
}

export function buildKnowledgeOceanSnapshot(options?: {
  repoRoot?: string
  extensionRoot?: string
  fixtureMetadata?: FixtureMetadataInput
}): Promise<KnowledgeOceanSnapshot>

export function writeKnowledgeOceanSnapshot(snapshot: KnowledgeOceanSnapshot, outDir: string): void

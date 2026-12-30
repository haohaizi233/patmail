import type { RepositoryInventory } from './ocean-inventory.mjs'

export interface FixtureWorkflowMetric {
  metricId: string
  unit: string
  measurementVersion: number
}

export interface FixtureWorkflowInput {
  id: string
  title: string
  categoryId: string
  source: string
  entryType: string
  target: string
  aliases?: string[]
  requiredCapabilities?: string[]
  metrics?: FixtureWorkflowMetric[]
}

export interface FixtureCapabilityInput {
  id: string
  title: string
  categoryId: string
  version: number
  executorId?: string
  operationType?: string
}

export interface FixtureMeasurementCatalog {
  schemaVersion: number
  catalogVersion: string
  contentDigest: string
  workflows: Array<{
    workflowId: string
    displayName: string
    categoryId: string
    metrics: FixtureWorkflowMetric[]
  }>
}

export interface FixtureMetadataInput {
  workflows: FixtureWorkflowInput[]
  capabilities: FixtureCapabilityInput[]
  measurementCatalog?: FixtureMeasurementCatalog | null
  toolPageMap?: Record<string, string>
}

export interface LegacyWorkflowMigration {
  legacyWorkflowId: string
  canonicalWorkflowId: string
  canonicalMetricId: string
  unit: string
  unitLabel?: string
  sinceVersion?: string
}

export interface SourceLocator {
  repoRelativePath: string
  lineStart: number
  lineEnd: number
}

export interface ReconciliationSummary {
  registryWorkflowIds: string[]
  catalogWorkflowIds: string[]
  missingInCatalog: string[]
  missingInRegistry: string[]
  duplicateRegistryIds: string[]
  capabilityIds: string[]
  declaredCapabilitiesUsed: string[]
  unusedCapabilities: string[]
  entryCount: number
  unresolvedEntryWorkflowIds: string[]
  legacyAliases: Array<{ workflowId: string; alias: string }>
  legacyWorkflowMigrations: LegacyWorkflowMigration[]
}

export interface LoadedExtensionMetadata {
  workflows: FixtureWorkflowInput[]
  capabilities: FixtureCapabilityInput[]
  measurementCatalog: FixtureMeasurementCatalog | null
  measurementCatalogRaw: string
  catalogDigest: string
  toolPageMap: Record<string, string>
  workflowLocators: Record<string, SourceLocator>
  capabilityLocators: Record<string, SourceLocator>
  legacyWorkflowMigrations: LegacyWorkflowMigration[]
  reconciliation: ReconciliationSummary
  metadataSource: string
}

export function loadExtensionMetadata(
  extensionRoot: string,
  repoRoot: string,
  options?: { fixtureMetadata?: FixtureMetadataInput; inventory?: RepositoryInventory },
): Promise<LoadedExtensionMetadata>

export interface CatalogMetricEntry {
  aggregation: string
  allowedOutcomes: string[]
  confirmation: string
  countConstraints: { min: number; max: number; integerOnly: boolean }
  deprecation: null | Record<string, unknown>
  measurementVersion: number
  metricId: string
  supportedVersions: number[]
  unit: string
  unitLabel: string
}

export interface CatalogWorkflowEntry {
  categoryId: string
  displayName: string
  measurementProfile: string
  measurementVersion: number
  metrics: CatalogMetricEntry[]
  primaryMetricId: string
  workflowId: string
  workflowVersion: string
}

export interface GeneratedMeasurementCatalog {
  schemaVersion: number
  catalogVersion: string
  workflows: CatalogWorkflowEntry[]
  metrics: Record<string, CatalogMetricEntry>
  compatibility: {
    allowLegacyMissingUnit: boolean
    legacyStatusClassification: string
    legacyUnitsByWorkflow: Record<string, string[]>
    legacyWorkflows: Record<string, Record<string, unknown>>
  }
  contentDigest: string
}

export function computeCatalogDigest(catalog: Record<string, unknown> | GeneratedMeasurementCatalog): string

export function buildMeasurementCatalogFromRegistry(
  registry: unknown,
  resolvePlan: unknown,
  toInput: unknown,
  options?: { catalogVersion?: string },
): GeneratedMeasurementCatalog

export function buildCatalogManifest(
  catalog: GeneratedMeasurementCatalog,
  options?: { sourceRevision?: string; releaseVersion?: string; generatedAt?: string },
): Record<string, unknown>

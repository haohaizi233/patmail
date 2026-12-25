export interface CatalogDiffChange {
  code: string
  changeType?: string
  severity: 'ADDITIVE' | 'COMPATIBLE' | 'REQUIRES_COMPATIBILITY_RULE' | 'BREAKING' | 'INVALID'
  workflowId?: string
  metricId?: string
  canonicalWorkflowId?: string
  from?: unknown
  to?: unknown
  message?: string
}

export interface CatalogDiffResult {
  ok: boolean
  breaking: boolean
  hasDifferences: boolean
  baselineWorkflowCount?: number
  candidateWorkflowCount?: number
  summary: {
    total: number
    additive: number
    compatible: number
    requiresCompatibilityRule: number
    breaking: number
    invalid: number
  }
  changes: CatalogDiffChange[]
  errors: string[]
}

export function canonicalJson(value: unknown): string
export function diffMeasurementCatalogs(baseline: unknown, candidate: unknown): CatalogDiffResult
export function formatCatalogDiffMarkdown(diff: CatalogDiffResult): string

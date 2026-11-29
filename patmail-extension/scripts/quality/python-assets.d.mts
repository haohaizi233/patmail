export interface AssetChecks {
  ruff?: boolean
  format?: boolean
  mypy?: boolean
  coverage?: boolean
  bandit?: boolean
  dependencyAudit?: boolean
  [key: string]: unknown
}

export interface AssetRule {
  pattern: string
  category: string
  fallback?: boolean
  checks: AssetChecks
  reason?: string
}

export interface AssetPolicy {
  schemaVersion: number
  rules: AssetRule[]
  categoryDependencies: Record<string, string>
  dependencyPolicies?: Record<string, { allowedThirdParty?: Record<string, string>; reason?: string }>
}

export interface AssetEntry {
  path: string
  category: string
  checks: AssetChecks
  dependencyPolicy?: string
  matchedRules: string[]
  reason: string
}

export interface AssetInventory {
  files: AssetEntry[]
  violations: string[]
  scopeDigest: string
  counts: Record<string, number>
}

export interface DependencyAnalysis {
  violations: string[]
  thirdParty: Array<{ file: string; module: string; policy: string }>
  analyzed: number
}

export type AssetScopeKey = 'ruff' | 'format' | 'mypy' | 'coverage' | 'bandit' | 'dependencyAudit'

export interface AssetScopeOptions {
  policy?: AssetPolicy
  files?: string[]
  repoRoot?: string
}

export function matchGlob(pattern: string, relPath: string): boolean
export function loadPolicy(): AssetPolicy
export function listTrackedPythonFiles(repoRoot?: string): string[]
export function resolveInventory(options?: AssetScopeOptions): AssetInventory
export function assetScope(checkKey: AssetScopeKey, options?: AssetScopeOptions): string[]
export function productionScope(options?: AssetScopeOptions): string[]
export function assertBanditScope(
  registeredFiles: readonly string[] | undefined,
  derivedFiles: readonly string[],
): { ok: boolean; message?: string }

export function assertBanditExemptions(
  exemptions:
    ReadonlyArray<{ testId?: string; path?: string; expires?: string; sourceLine?: string }> | undefined | null,
  todayISO: string,
): { violations: string[]; normalized: Map<string, number> }
export function deriveCoverageSources(files: readonly string[]): { sourceDirs: string[]; rootLevel: string[] }
export function checkDependencies(inventory: AssetInventory, repoRoot?: string): DependencyAnalysis

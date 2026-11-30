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
  // basename 是旧基线格式（无 path 身份）：类型上显式接纳、运行时 fail-closed 拒绝，
  // 让故障注入测试可以用普通字面量构造旧格式夹具。
  exemptions:
    | ReadonlyArray<{
        testId?: string
        path?: string
        basename?: string
        expires?: string
        sourceLine?: string
      }>
    | undefined
    | null,
  todayISO: string,
): { violations: string[]; normalized: Map<string, number> }
export function deriveCoverageSources(files: readonly string[]): { sourceDirs: string[]; rootLevel: string[] }
export function checkDependencies(inventory: AssetInventory, repoRoot?: string): DependencyAnalysis

export interface InventoryStageReport {
  stage: string
  input: number
  succeeded: number
  skipped: number
  failed: number
  skipReasons: Record<string, number>
  durationMs: number
}

export interface RepositoryInventory {
  rootMode: string
  topLevel: Record<string, number>
  extensionSrc: {
    runtimeModules: number
    declarationFiles: number
    assetFiles: number
    excludedFiles: number
    caseConflicts: string[][]
  }
  acceptedRepoPaths: string[]
  runtimeModulePaths: string[]
  runtimeModuleRelPaths: string[]
  rejectedBoundaryPaths: Array<{ path: string; reason: string }>
  boundaryOnlyRoots: string[]
  excludedCategoryCounts: Record<string, number>
  stages: InventoryStageReport[]
}

export function getGitCommit(repoRoot: string): string
export function scanRepositoryInventory(
  repoRoot: string,
  options?: Record<string, unknown>,
): RepositoryInventory

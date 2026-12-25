export interface MergeEvidenceEntry {
  workflowId: string
  testId: string
  scenarioId?: string
  layer: string
  gitSha?: string
  executionMode?: string
  result: string
  [key: string]: unknown
}

export interface MergeEvidenceDocument {
  schemaVersion?: number
  gitSha?: string
  workflowRunId?: string
  jobName?: string
  results?: MergeEvidenceEntry[]
}

export interface MergeEvidenceOptions {
  expectedGitSha: string
  expectedWorkflowRunId?: string
  requiredWorkflowIds?: string[]
  requiredBrowserWorkflowIds?: string[]
}

export interface MergeEvidenceResult {
  ok: boolean
  errors: string[]
  merged: {
    schemaVersion: number
    gitSha: string
    workflowRunId: string
    generatedAt: string
    entryCount: number
    results: MergeEvidenceEntry[]
  } | null
}

export function mergeObservabilityEvidence(
  inputs: MergeEvidenceDocument[],
  options: MergeEvidenceOptions,
): MergeEvidenceResult

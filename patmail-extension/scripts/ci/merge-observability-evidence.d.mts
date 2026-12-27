export interface MergeEvidenceEntry {
  workflowId: string
  testId: string
  scenarioId?: string
  layer: string
  gitSha?: string
  executionMode?: string
  result: string
  runAttempt?: number
  sourceJob?: string
  workflowRunId?: string
  [key: string]: unknown
}

export interface MergeEvidenceDoc {
  schemaVersion?: number
  gitSha?: string
  workflowRunId?: string
  runAttempt?: number
  jobName?: string
  results?: MergeEvidenceEntry[]
  [key: string]: unknown
}

export interface TargetRunKey {
  organizationId: string
  installationId: string
  workflowId: string
  runId: string
}

export interface ScenarioContract {
  scenarioId: string
  workflowId?: string
  metricId?: string
  requiredLayer?: string
  allowedBackends?: readonly string[]
  allowedScopeModes?: readonly ('single-run' | 'multi-run')[]
  requiresCompositeTargets?: boolean
  requiresRunId?: boolean
  requiresExpectedCounts?: boolean
  requiresActualCounts?: boolean
  requiredCountKeys?: readonly string[]
  minAssertionCount?: number
}

export interface ScenarioContractsDoc {
  schemaVersion: number
  scenarios: readonly ScenarioContract[]
}

export interface IndependentServerObservation {
  scenarioId: string
  workflowId: string
  runId: string
  gitSha: string
  runAttempt?: number
  source: 'independent-server-db'
  backend: string
  scopeMode?: 'single-run' | 'multi-run'
  installationIds?: readonly string[]
  organizationId?: string
  targetRuns?: readonly TargetRunKey[]
  observedTargetRuns?: readonly TargetRunKey[]
  targetDigest?: string
  observedRunIds?: readonly string[]
  reconciliationConsistent: boolean
  scopedReconciliationConsistent?: boolean
  orgReconciliationConsistent?: boolean
  serverRuns: readonly string[]
  projection: Record<string, number>
}

export interface IndependentServerEvidenceDoc {
  schemaVersion?: number
  evidenceKind: 'independent-server-observation'
  jobName: string
  workflowRunId?: string
  runAttempt?: number
  gitSha: string
  observations: readonly IndependentServerObservation[]
}

export interface MergeEvidenceOptions {
  expectedGitSha: string
  expectedWorkflowRunId?: string
  requiredWorkflowIds?: readonly string[]
  requiredBrowserWorkflowIds?: readonly string[]
  requiredScenarioIds?: readonly string[]
  requiredLayersByWorkflow?: Readonly<Record<string, readonly string[]>>
  scenarioContracts?: ScenarioContractsDoc | null
  independentServerDocs?: readonly IndependentServerEvidenceDoc[] | null
  requireIndependentServerEvidence?: boolean
  allowedJobs?: readonly string[] | null
  allowedServerJobs?: readonly string[] | null
  requireEntries?: boolean
}

export interface AttemptHistoryEntry {
  key: string
  runAttempt: number
  result: string
  sourceJob: string
}

export interface MergeEvidenceResult {
  ok: boolean
  errors: string[]
  merged: {
    schemaVersion: number
    gitSha: string
    workflowRunId: string
    generatedAt: string
    sources: Array<Record<string, unknown>>
    attemptHistory: AttemptHistoryEntry[]
    summary: Record<string, number>
    entryCount: number
    results: MergeEvidenceEntry[]
  } | null
}

export function mergeObservabilityEvidence(
  inputs: readonly MergeEvidenceDoc[],
  options: MergeEvidenceOptions,
): MergeEvidenceResult

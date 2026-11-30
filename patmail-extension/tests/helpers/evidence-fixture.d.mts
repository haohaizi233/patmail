export interface FixtureContext {
  schemaVersion: number
  executionEnvironment: 'github-actions' | 'local'
  repository: string
  commitSha: string
  gitRef: string
  workflow: string
  workflowRef: string
  runId: string
  runAttempt: number
  jobId: string
  jobInstanceId: string
  runnerOs: string
  platform: string
}

export declare const GH_ENV: Record<string, string>
export declare const ghContext: (overrides?: Record<string, unknown>) => FixtureContext
export declare const contextFor: (cwd: string, overrides?: Record<string, unknown>) => FixtureContext
export declare const copyCiReportRuntime: (projectRoot: string, root: string) => void
export declare const writePassEvidence: (params: {
  root: string
  relPath: string
  checkId: string
  context: FixtureContext
  exitCode?: number
  scope?: Record<string, unknown>
  extra?: Record<string, unknown>
}) => Record<string, unknown>
export declare const writeE2EReport: (params: {
  root: string
  relPath: string
  group: string
  status?: string
  suites?: Array<{ name: string; status: string }>
  context: FixtureContext
}) => Record<string, unknown>

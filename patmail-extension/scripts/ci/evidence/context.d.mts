/** 证据身份上下文（由 context.mjs 产出，writer/validator 共用）。 */
export interface EvidenceContext {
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

export declare const EVIDENCE_SCHEMA_VERSION: number
export declare const EVIDENCE_STATUSES: string[]
export declare function isGitHubActions(): boolean
export declare function buildEvidenceContext(overrides?: Partial<EvidenceContext> & Record<string, string>): EvidenceContext

import type { EvidenceRecord } from './writer.mjs'

export interface ExpectedIdentity {
  environment?: string
  repository?: string
  commitSha?: string
  runId?: string
  runAttempt?: number
  allowedAttempts?: Set<number>
  checkId?: string
  jobInstanceIds?: Set<string>
  requireTests?: boolean
}

export declare const TEST_KIND_CHECKS: Set<string>
export declare function validateEvidence(
  record: EvidenceRecord,
  expected: ExpectedIdentity,
): { ok: boolean; violations: string[]; schemaViolations: string[] }
export declare function validateEvidenceCollection(entries: Array<{ record: EvidenceRecord; sourcePath: string }>): {
  ok: boolean
  violations: string[]
}

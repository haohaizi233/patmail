import type { EvidenceContext } from './context.mjs'

export interface EvidenceRecord {
  schemaVersion: number
  checkId: string
  jobInstanceId: string
  command: string
  status: string
  exitCode: number | null
  signal: string | null
  durationMs: number
  startedAt: string
  finishedAt: string
  identity: Record<string, unknown>
  execution: {
    tool: string
    startedAt: string
    finishedAt: string
    durationMs: number
    exitCode: number | null
    signal: string | null
    status: string
  }
  scope: Record<string, unknown>
  artifacts: Array<{ path: string; size?: number; sha256?: string }>
  [key: string]: unknown
}

export interface EvidenceRecordParams {
  checkId: string
  context: EvidenceContext
  exitCode: number | null
  signal?: string | null
  durationMs: number
  startedAt: string
  finishedAt: string
  tool?: string
  command?: string
  scope?: Record<string, unknown>
  artifacts?: Array<{ path: string; size?: number; sha256?: string }>
  extra?: Record<string, unknown>
}

export declare function buildEvidenceRecord(params: EvidenceRecordParams): {
  record: EvidenceRecord
  schemaValid: boolean
  violations: string[]
}
export declare function writeEvidenceRecord(filePath: string, params: EvidenceRecordParams): EvidenceRecord

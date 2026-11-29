import type { EvidenceRecord } from './writer.mjs'

export interface CollectedEntry {
  record: EvidenceRecord
  sourcePath: string
  namespace: string
}

export interface EvidenceCollection {
  entries: CollectedEntry[]
  corrupted: string[]
}

export declare const isEvidenceRecord: (value: unknown) => boolean
export declare function collectEvidence(reportsRoot: string): EvidenceCollection
export declare function validateCollectedEvidence(
  collection: EvidenceCollection,
  expected?: Record<string, unknown>,
): { ok: boolean; violations: string[] }

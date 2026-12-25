/**
 * Pure business-layer mapper for the unified Qihu 360 Workspace (`qihu360Workspace`).
 *
 * ZERO imports from `src/telemetry/` or Chrome APIs.
 *
 * Separates sub-workflow business operations cleanly under `workflowId = 'qihu360Workspace'`:
 * - Proposal creation/submission -> metricId `'proposal_submitted'` (unit `'proposal_case'`), operationType `'proposal'`
 * - CPC document transfer to IPMS -> metricId `'document_forwarded'` (unit `'transfer_notice'`), operationType `'transfer'`
 * - EASY batch mark-completed -> metricId `'official_document_processed'` (unit `'official_notice'`), operationType `'official_document'`
 *
 * Privacy invariants:
 * - Never embeds `managerNo`, `customerVolume`, `caseVolume`, `fileName`, or `fileId` verbatim
 *   in `operationId` or `businessItemId`.
 */

export type Qihu360OperationType = 'proposal' | 'transfer' | 'official_document'

export interface Qihu360MappedItem {
  readonly metricId: 'proposal_submitted' | 'document_forwarded' | 'official_document_processed'
  readonly unit: 'proposal_case' | 'transfer_notice' | 'official_notice'
  readonly operationType: Qihu360OperationType
  readonly status: 'verified' | 'skipped' | 'failed' | 'pending'
  readonly outcome: 'verified' | 'skipped' | 'failed' | 'unknown'
  readonly count: number
  readonly operationId: string
  readonly businessItemId?: string
  readonly reasonCode?: string
}

export function opaque360Id(prefix: string, seed: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  for (let i = 0; i < seed.length; i += 1) {
    const ch = seed.charCodeAt(i)
    h1 ^= ch
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= ch + (i & 0xff)
    h2 = Math.imul(h2, 0x85ebca6b)
  }
  return `${prefix}_${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`
}

export interface Qihu360ProposalOutcomeInput {
  readonly itemId: string
  readonly ok: boolean
  readonly receiptStatus?: string
  readonly errorCode?: string
}

export function mapQihu360ProposalOutcome(input: Qihu360ProposalOutcomeInput): Qihu360MappedItem {
  const opId = opaque360Id('q360p', `proposal|${input.itemId}`)
  const status = input.receiptStatus || ''
  if (input.ok && status === 'created') {
    return {
      metricId: 'proposal_submitted',
      unit: 'proposal_case',
      operationType: 'proposal',
      status: 'verified',
      outcome: 'verified',
      count: 1,
      operationId: opId,
      businessItemId: opId,
    }
  }
  if (status === 'already_submitted' || status === 'duplicate_skipped' || status === 'skipped') {
    return {
      metricId: 'proposal_submitted',
      unit: 'proposal_case',
      operationType: 'proposal',
      status: 'skipped',
      outcome: 'skipped',
      count: 1,
      operationId: opId,
      businessItemId: opId,
      reasonCode: status,
    }
  }
  if (status === 'pending' || status === 'pending_verification' || status === 'uncertain' || status === 'unknown') {
    return {
      metricId: 'proposal_submitted',
      unit: 'proposal_case',
      operationType: 'proposal',
      status: 'pending',
      outcome: 'unknown',
      count: 1,
      operationId: opId,
      businessItemId: opId,
      reasonCode: input.errorCode || status,
    }
  }
  if (!input.ok) {
    return {
      metricId: 'proposal_submitted',
      unit: 'proposal_case',
      operationType: 'proposal',
      status: 'failed',
      outcome: 'failed',
      count: 1,
      operationId: opId,
      businessItemId: opId,
      reasonCode: input.errorCode || 'proposal_failed',
    }
  }
  // Ambiguous ok without explicit created/already_submitted receipt stays unconfirmed.
  return {
    metricId: 'proposal_submitted',
    unit: 'proposal_case',
    operationType: 'proposal',
    status: 'pending',
    outcome: 'unknown',
    count: 1,
    operationId: opId,
    businessItemId: opId,
    reasonCode: status || 'unconfirmed_receipt',
  }
}

export interface Qihu360TransferOutcomeInput {
  readonly taskKey: string
  readonly status: 'success' | 'skipped' | 'error' | 'pending' | 'unknown'
  readonly reasonCode?: string
}

export function mapQihu360TransferOutcome(input: Qihu360TransferOutcomeInput): Qihu360MappedItem {
  const opId = opaque360Id('q360t', `transfer|${input.taskKey}`)
  if (input.status === 'success') {
    return {
      metricId: 'document_forwarded',
      unit: 'transfer_notice',
      operationType: 'transfer',
      status: 'verified',
      outcome: 'verified',
      count: 1,
      operationId: opId,
      businessItemId: opId,
    }
  }
  if (input.status === 'skipped') {
    return {
      metricId: 'document_forwarded',
      unit: 'transfer_notice',
      operationType: 'transfer',
      status: 'skipped',
      outcome: 'skipped',
      count: 1,
      operationId: opId,
      businessItemId: opId,
      ...(input.reasonCode ? { reasonCode: input.reasonCode } : {}),
    }
  }
  if (input.status === 'error') {
    return {
      metricId: 'document_forwarded',
      unit: 'transfer_notice',
      operationType: 'transfer',
      status: 'failed',
      outcome: 'failed',
      count: 1,
      operationId: opId,
      businessItemId: opId,
      reasonCode: input.reasonCode || 'transfer_failed',
    }
  }
  return {
    metricId: 'document_forwarded',
    unit: 'transfer_notice',
    operationType: 'transfer',
    status: 'pending',
    outcome: 'unknown',
    count: 1,
    operationId: opId,
    businessItemId: opId,
    reasonCode: input.reasonCode || 'transfer_pending_verification',
  }
}

export function mapQihu360OfficialMarkOutcome(input: {
  readonly batchSeed: string
  readonly updatedCount: number
  readonly skippedCount: number
}): Qihu360MappedItem[] {
  const out: Qihu360MappedItem[] = []
  if (input.updatedCount > 0) {
    out.push({
      metricId: 'official_document_processed',
      unit: 'official_notice',
      operationType: 'official_document',
      status: 'verified',
      outcome: 'verified',
      count: input.updatedCount,
      operationId: opaque360Id('q360o', `official|${input.batchSeed}|ok`),
    })
  }
  if (input.skippedCount > 0) {
    out.push({
      metricId: 'official_document_processed',
      unit: 'official_notice',
      operationType: 'official_document',
      status: 'skipped',
      outcome: 'skipped',
      count: input.skippedCount,
      operationId: opaque360Id('q360o', `official|${input.batchSeed}|skip`),
    })
  }
  return out
}

import { describe, expect, it } from 'vitest'
import { mapAnnuityRunResults } from '../../../src/annuity/telemetry-mapper'
import type { AnnuityCaseResult, AnnuityVerificationTask } from '../../../src/annuity/store'
import {
  mapQihu360OfficialMarkOutcome,
  mapQihu360ProposalOutcome,
  mapQihu360TransferOutcome,
} from '../../../src/workflow/qihu360-telemetry-mapper'
import { buildWorkflowRegistry } from '../../../src/workflow/registry/registry'
import { resolveTelemetryPlan, workflowRecordToDiscoveryInput } from '../../../src/telemetry/discovery/plan-builder'
import {
  buildMeasurementCatalogFromRegistry,
  computeCatalogDigest,
} from '../../../scripts/ci/generate-measurement-catalog.mjs'
import { diffMeasurementCatalogs } from '../../../scripts/ci/measurement-catalog-diff.mjs'

function makeCaseResult(
  appNo: string,
  executionStatus: AnnuityCaseResult['executionStatus'],
  riskStatus: AnnuityCaseResult['riskStatus'] = 'NORMAL',
  errorCode?: string,
): AnnuityCaseResult {
  return {
    applicationNumber: appNo,
    identity: {
      recordKey: `rk:${appNo}`,
      rawInput: appNo,
      normalizedApplicationNumber: appNo,
      validationStatus: 'VALID',
      source: 'csv',
      warnings: [],
    },
    executionStatus,
    legalStatus: 'UNKNOWN',
    feeStatus: riskStatus === 'URGENT' || riskStatus === 'UPCOMING' ? 'UNPAID' : 'PAID',
    riskStatus,
    cnipaFees: [],
    easyFees: [],
    nearestDueDate: null,
    daysToDue: null,
    payableTotal: null,
    findings: [],
    reconciliationDiffs: [],
    errorCode,
    retryCount: 0,
    observedAt: '2026-12-25T04:00:00Z',
    evidenceRefs: [],
  }
}

describe('Phase 10.3-R3: Catalog determinism, semantic diff & annuity/360 mappers', () => {
  it('generates identical deterministic schemaVersion=2 digest across repeated runs and detects same-count ID swaps', () => {
    const reg = buildWorkflowRegistry()
    const c1 = buildMeasurementCatalogFromRegistry(reg, resolveTelemetryPlan, workflowRecordToDiscoveryInput)
    const c2 = buildMeasurementCatalogFromRegistry(reg, resolveTelemetryPlan, workflowRecordToDiscoveryInput)
    expect(c1.schemaVersion).toBe(2)
    expect(c1.contentDigest).toBe(c2.contentDigest)
    expect(c1.contentDigest).toBe(computeCatalogDigest(c1))
    expect('sourceRevision' in c1).toBe(false)
    expect('generatedAt' in c1).toBe(false)
    expect(c1.workflows).toHaveLength(21)

    // Same count (21 vs 21), swap 2 workflows -> MUST detect identity drift!
    const swapped = structuredClone(c1)
    swapped.workflows = swapped.workflows.filter(
      w => w.workflowId !== 'patent-annuity-verification' && w.workflowId !== 'qihu360Workspace',
    )
    swapped.workflows.push(
      { ...c1.workflows[0], workflowId: 'syntheticAddedA', displayName: '虚拟A' },
      { ...c1.workflows[0], workflowId: 'syntheticAddedB', displayName: '虚拟B' },
    )
    const swapDiff = diffMeasurementCatalogs(c1, swapped)
    expect(swapDiff.hasDifferences).toBe(true)
    expect(swapDiff.changes.some(c => c.code === 'WORKFLOW_ID_SWAP_SAME_COUNT')).toBe(true)
    expect(swapDiff.changes.some(c => c.code === 'WORKFLOW_RETIRED_ON_CLIENT')).toBe(true)
    expect(swapDiff.ok).toBe(false)
  })

  it('classifies unit change without version bump as BREAKING and display name change as COMPATIBLE', () => {
    const reg = buildWorkflowRegistry()
    const base = buildMeasurementCatalogFromRegistry(reg, resolveTelemetryPlan, workflowRecordToDiscoveryInput)

    const renamedTitle = structuredClone(base)
    renamedTitle.workflows[0].displayName = '新的中文展示名称'
    const titleDiff = diffMeasurementCatalogs(base, renamedTitle)
    expect(titleDiff.ok).toBe(true)
    expect(titleDiff.breaking).toBe(false)
    expect(titleDiff.changes.every(c => c.severity === 'COMPATIBLE')).toBe(true)

    const unitBreak = structuredClone(base)
    unitBreak.workflows[0].metrics[0].unit = 'totally_different_unit'
    const unitDiff = diffMeasurementCatalogs(base, unitBreak)
    expect(unitDiff.ok).toBe(false)
    expect(unitDiff.breaking).toBe(true)
    expect(unitDiff.changes.some(c => c.code === 'UNIT_MISMATCH' && c.severity === 'BREAKING')).toBe(true)

    const removedMetric = structuredClone(base)
    const targetWf = removedMetric.workflows.find(w => w.workflowId === 'qihu360Workspace')!
    targetWf.metrics = targetWf.metrics.filter(m => m.metricId !== 'official_document_processed')
    const rmDiff = diffMeasurementCatalogs(base, removedMetric)
    expect(rmDiff.ok).toBe(false)
    expect(rmDiff.changes.some(c => c.code === 'METRIC_REMOVED' && c.severity === 'BREAKING')).toBe(true)

    // Aggregation change from distinct -> sum without version bump is BREAKING
    const aggBreak = structuredClone(base)
    const aggWf = aggBreak.workflows.find(w => w.workflowId === 'patent-annuity-verification')!
    aggWf.metrics.find(m => m.metricId === 'annuity_verified')!.aggregation = 'sum'
    const aggDiff = diffMeasurementCatalogs(base, aggBreak)
    expect(aggDiff.ok).toBe(false)
    expect(aggDiff.changes.some(c => c.code === 'AGGREGATION_MISMATCH' && c.severity === 'BREAKING')).toBe(true)
  })

  it('maps 20-case annuity fixture (12 ok incl. unpaid risk, 3 pending, 2 failed, 3 unprocessed) with zero PII and checkpoint safety', () => {
    const resultsByAppNo: Record<string, AnnuityCaseResult> = {}
    const completedAppNos: string[] = []
    for (let i = 1; i <= 12; i += 1) {
      const appNo = `CN20260000${String(i).padStart(4, '0')}`
      const risk = i <= 3 ? 'URGENT' : 'NORMAL'
      resultsByAppNo[appNo] = makeCaseResult(appNo, 'SUCCEEDED', risk)
      completedAppNos.push(appNo)
    }
    for (let i = 13; i <= 15; i += 1) {
      const appNo = `CN20260000${String(i).padStart(4, '0')}`
      resultsByAppNo[appNo] = makeCaseResult(appNo, 'UNKNOWN', 'UNKNOWN', 'parse_error')
    }
    for (let i = 16; i <= 17; i += 1) {
      const appNo = `CN20260000${String(i).padStart(4, '0')}`
      resultsByAppNo[appNo] = makeCaseResult(appNo, 'FAILED', 'UNKNOWN', 'timeout')
    }
    const pendingAppNos = ['CN202600000018', 'CN202600000019', 'CN202600000020']
    const task: Pick<
      AnnuityVerificationTask,
      'taskId' | 'status' | 'policy' | 'resultsByAppNo' | 'completedAppNos' | 'pendingAppNos' | 'telemetry'
    > = {
      taskId: 'task-synth-20',
      status: 'PARTIAL',
      policy: { mode: 'cnipa_only', annualFeeOnly: true, watchWindowDays: 30, batchSize: 10, saveEvidence: false },
      resultsByAppNo,
      completedAppNos,
      pendingAppNos,
      telemetry: { requestCount: 20, retryCount: 0, authExpiredCount: 0, totalQueryMs: 1200, exportCount: 0 },
    }

    const mapped = mapAnnuityRunResults(task, { previousCompletedAppNos: new Set() })
    expect(mapped.terminalStatus).toBe('partial_success')
    expect(mapped.counts).toEqual({
      newlyVerified: 12,
      pending: 3,
      failed: 2,
      riskDetected: 3,
      skippedPreexisting: 0,
    })
    // Ensure NO raw patent application number appears anywhere in operationId or businessItemId
    for (const item of mapped.items) {
      expect(item.operationId).not.toContain('CN2026')
      expect(item.businessItemId).not.toContain('CN2026')
    }

    // Phase 10.3-R4 (R804): multi-round transition on the SAME operationId (12/3/2/3 -> 18/1/1)
    const r1PendingMap = new Map(mapped.items.filter(i => i.status === 'pending').map(i => [i.businessItemId, i.operationId]))
    const r1FailedMap = new Map(mapped.items.filter(i => i.status === 'failed').map(i => [i.businessItemId, i.operationId]))
    expect(r1PendingMap.size).toBe(3)
    expect(r1FailedMap.size).toBe(2)

    const prevStatuses = new Map<string, AnnuityCaseResult['executionStatus']>()
    for (const [appNo, res] of Object.entries(resultsByAppNo)) prevStatuses.set(appNo, res.executionStatus)

    const r2Results: Record<string, AnnuityCaseResult> = { ...resultsByAppNo }
    // 2 of 3 pending -> SUCCEEDED (13, 14); 15 stays UNKNOWN
    r2Results['CN202600000013'] = makeCaseResult('CN202600000013', 'SUCCEEDED', 'NORMAL')
    r2Results['CN202600000014'] = makeCaseResult('CN202600000014', 'SUCCEEDED', 'NORMAL')
    // 1 of 2 failed -> SUCCEEDED (16); 17 stays FAILED
    r2Results['CN202600000016'] = makeCaseResult('CN202600000016', 'SUCCEEDED', 'NORMAL')
    // 3 previously unprocessed -> SUCCEEDED (18, 19, 20)
    r2Results['CN202600000018'] = makeCaseResult('CN202600000018', 'SUCCEEDED', 'NORMAL')
    r2Results['CN202600000019'] = makeCaseResult('CN202600000019', 'SUCCEEDED', 'NORMAL')
    r2Results['CN202600000020'] = makeCaseResult('CN202600000020', 'SUCCEEDED', 'NORMAL')

    const r2Mapped = mapAnnuityRunResults(
      {
        ...task,
        resultsByAppNo: r2Results,
        completedAppNos: [
          ...completedAppNos,
          'CN202600000013',
          'CN202600000014',
          'CN202600000016',
          'CN202600000018',
          'CN202600000019',
          'CN202600000020',
        ],
        pendingAppNos: ['CN202600000015', 'CN202600000017'],
      },
      { previousCompletedAppNos: new Set(completedAppNos), previousResultStatuses: prevStatuses },
    )
    expect(r2Mapped.counts.newlyVerified).toBe(6)
    expect(r2Mapped.items.every(i => i.metricId === 'annuity_verified' && i.unit === 'checked_record')).toBe(true)
    const transitionedOps = r2Mapped.items.filter(
      i => r1PendingMap.has(i.businessItemId) || r1FailedMap.has(i.businessItemId),
    )
    expect(transitionedOps).toHaveLength(3)
    for (const op of transitionedOps) {
      const prevOpId = r1PendingMap.get(op.businessItemId) ?? r1FailedMap.get(op.businessItemId)
      expect(op.operationId).toBe(prevOpId)
      expect(op.status).toBe('verified')
    }

    // Checkpoint resume: 80 already completed, 20 new -> MUST emit exactly 20, never 100 or 180
    const prevSet = new Set<string>()
    const resumedResults: Record<string, AnnuityCaseResult> = {}
    const resumedCompleted: string[] = []
    for (let i = 1; i <= 100; i += 1) {
      const appNo = `CN202699${String(i).padStart(4, '0')}`
      resumedResults[appNo] = makeCaseResult(appNo, 'SUCCEEDED', 'NORMAL')
      resumedCompleted.push(appNo)
      if (i <= 80) prevSet.add(appNo)
    }
    const resumedMapped = mapAnnuityRunResults(
      { ...task, resultsByAppNo: resumedResults, completedAppNos: resumedCompleted, pendingAppNos: [], status: 'SUCCEEDED' },
      { previousCompletedAppNos: prevSet },
    )
    expect(resumedMapped.counts.newlyVerified).toBe(20)
    expect(resumedMapped.counts.skippedPreexisting).toBe(80)
    expect(resumedMapped.items).toHaveLength(20)

    // AUTH_REQUIRED and CANCELLED never mark completed items as failed
    const authMapped = mapAnnuityRunResults(
      {
        ...task,
        status: 'AUTH_REQUIRED',
        resultsByAppNo: {
          CN20261001: makeCaseResult('CN20261001', 'SUCCEEDED', 'NORMAL'),
          CN20261002: makeCaseResult('CN20261002', 'AUTH_REQUIRED', 'UNKNOWN', 'auth_required'),
        },
        completedAppNos: ['CN20261001'],
      },
      { previousCompletedAppNos: new Set() },
    )
    expect(authMapped.terminalStatus).toBe('blocked')
    expect(authMapped.counts.newlyVerified).toBe(1)
    expect(authMapped.counts.failed).toBe(0)
  })

  it('distinguishes Qihu 360 proposal, transfer, and official mark operations without leaking case numbers', () => {
    const pCreated = mapQihu360ProposalOutcome({ itemId: 'SECRET-MGR-001', ok: true, receiptStatus: 'created' })
    const pSkipped = mapQihu360ProposalOutcome({ itemId: 'SECRET-MGR-002', ok: true, receiptStatus: 'already_submitted' })
    const pFail = mapQihu360ProposalOutcome({ itemId: 'SECRET-MGR-003', ok: false, errorCode: 'easy_500' })
    expect(pCreated.metricId).toBe('proposal_submitted')
    expect(pCreated.outcome).toBe('verified')
    expect(pCreated.operationId).not.toContain('SECRET-MGR')
    expect(pSkipped.outcome).toBe('skipped')
    expect(pFail.outcome).toBe('failed')

    const tOk = mapQihu360TransferOutcome({ taskKey: 'FILE-999-XYZ', status: 'success' })
    const tSkip = mapQihu360TransferOutcome({ taskKey: 'FILE-998-XYZ', status: 'skipped' })
    const tPending = mapQihu360TransferOutcome({ taskKey: 'FILE-997-XYZ', status: 'pending' })
    expect(tOk.metricId).toBe('document_forwarded')
    expect(tOk.operationType).toBe('transfer')
    expect(tOk.operationId).not.toContain('FILE-999')
    expect(tSkip.outcome).toBe('skipped')
    expect(tPending.outcome).toBe('unknown')

    const mark = mapQihu360OfficialMarkOutcome({ batchSeed: 'b1', updatedCount: 4, skippedCount: 2 })
    expect(mark).toHaveLength(2)
    expect(mark[0].metricId).toBe('official_document_processed')
    expect(mark[0].count).toBe(4)
    expect(mark[1].outcome).toBe('skipped')
    expect(mark[1].count).toBe(2)
  })
})

import { describe, expect, it } from 'vitest'
import { mergeObservabilityEvidence } from '../../../scripts/ci/merge-observability-evidence.mjs'

const SHA = '74bc2dbd00dcfac06364bce7c8ceae32cd771081'
const GH_RUN_ID = '51996713752'
const REAL_RUN_ID = 'run_11111111-2222-4333-8444-555555555555'

const CONTRACT = {
  schemaVersion: 2,
  scenarios: [
    {
      scenarioId: 'E2E-QIHU360-TRANSFER-UI',
      workflowId: 'qihu360Workspace',
      metricId: 'document_forwarded',
      requiredLayer: 'browser-e2e',
      allowedBackends: ['postgresql', 'sqlite'],
      minAssertionCount: 1,
      requiresRunId: true,
      requiresExpectedCounts: true,
      requiresActualCounts: true,
      requiredCountKeys: ['verified', 'skipped', 'failed'],
    },
  ],
}

function makeDoc(entryOverrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 3,
    jobName: 'chromium-observability-e2e',
    gitSha: SHA,
    workflowRunId: GH_RUN_ID,
    runAttempt: 1,
    results: [
      {
        workflowId: 'qihu360Workspace',
        scenarioId: 'E2E-QIHU360-TRANSFER-UI',
        testId: 'E2E-QIHU360-TRANSFER-UI',
        metricId: 'document_forwarded',
        layer: 'browser-e2e',
        backend: 'postgresql',
        result: 'passed',
        gitSha: SHA,
        runId: REAL_RUN_ID,
        serverRuns: [REAL_RUN_ID],
        assertionCount: 5,
        expectedCounts: { verified: 2, skipped: 1, failed: 1 },
        actualCounts: { verified: 2, skipped: 1, failed: 1 },
        serverProjection: { verified: 2, skipped: 1, failed: 1 },
        ...entryOverrides,
      },
    ],
  }
}

describe('Phase 10.3-R5.2C C04 evidence integrity gate', () => {
  it('accepts valid evidence bound to real business runId and matching serverProjection', () => {
    const res = mergeObservabilityEvidence([makeDoc()], {
      expectedGitSha: SHA,
      expectedWorkflowRunId: GH_RUN_ID,
      requiredScenarioIds: ['E2E-QIHU360-TRANSFER-UI'],
      scenarioContracts: CONTRACT,
    })
    expect(res.ok).toBe(true)
    expect(res.errors).toEqual([])
  })

  it('E01: rejects GitHub workflowRunId impersonating business runId', () => {
    const res = mergeObservabilityEvidence([makeDoc({ runId: GH_RUN_ID })], {
      expectedGitSha: SHA,
      expectedWorkflowRunId: GH_RUN_ID,
      requiredScenarioIds: ['E2E-QIHU360-TRANSFER-UI'],
      scenarioContracts: CONTRACT,
    })
    expect(res.ok).toBe(false)
    expect(res.errors.join(' ')).toMatch(/impersonates GitHub workflowRunId/)
  })

  it('rejects local- placeholder runId', () => {
    const res = mergeObservabilityEvidence([makeDoc({ runId: 'local-qihu360-transfer-ui' })], {
      expectedGitSha: SHA,
      expectedWorkflowRunId: GH_RUN_ID,
      requiredScenarioIds: ['E2E-QIHU360-TRANSFER-UI'],
      scenarioContracts: CONTRACT,
    })
    expect(res.ok).toBe(false)
    expect(res.errors.join(' ')).toMatch(/placeholder runId rejected/)
  })

  it('E02: rejects runId absent from serverRuns', () => {
    const res = mergeObservabilityEvidence([makeDoc({ serverRuns: ['run_other'] })], {
      expectedGitSha: SHA,
      expectedWorkflowRunId: GH_RUN_ID,
      requiredScenarioIds: ['E2E-QIHU360-TRANSFER-UI'],
      scenarioContracts: CONTRACT,
    })
    expect(res.ok).toBe(false)
    expect(res.errors.join(' ')).toMatch(/not found in serverRuns/)
  })

  it('E05/E06: rejects actualCounts diverging from serverProjection', () => {
    const res = mergeObservabilityEvidence(
      [makeDoc({ serverProjection: { verified: 1, skipped: 1, failed: 1 } })],
      {
        expectedGitSha: SHA,
        expectedWorkflowRunId: GH_RUN_ID,
        requiredScenarioIds: ['E2E-QIHU360-TRANSFER-UI'],
        scenarioContracts: CONTRACT,
      },
    )
    expect(res.ok).toBe(false)
    expect(res.errors.join(' ')).toMatch(/serverProjection mismatch/)
  })

  it('E07: rejects requiredScenarioId missing from scenarioContracts', () => {
    const res = mergeObservabilityEvidence([makeDoc()], {
      expectedGitSha: SHA,
      expectedWorkflowRunId: GH_RUN_ID,
      requiredScenarioIds: ['E2E-QIHU360-TRANSFER-UI', 'E2E-DELETED-CONTRACT'],
      scenarioContracts: CONTRACT,
    })
    expect(res.ok).toBe(false)
    expect(res.errors.join(' ')).toMatch(/required scenario missing contract definition: E2E-DELETED-CONTRACT/)
  })

  it('E13: rejects missing assertionCount', () => {
    const res = mergeObservabilityEvidence([makeDoc({ assertionCount: undefined })], {
      expectedGitSha: SHA,
      expectedWorkflowRunId: GH_RUN_ID,
      requiredScenarioIds: ['E2E-QIHU360-TRANSFER-UI'],
      scenarioContracts: CONTRACT,
    })
    expect(res.ok).toBe(false)
    expect(res.errors.join(' ')).toMatch(/assertionCount/)
  })

  it('E15: rejects server-integration spoofing browser-e2e', () => {
    const res = mergeObservabilityEvidence([makeDoc({ layer: 'server-integration' })], {
      expectedGitSha: SHA,
      expectedWorkflowRunId: GH_RUN_ID,
      requiredScenarioIds: ['E2E-QIHU360-TRANSFER-UI'],
      scenarioContracts: CONTRACT,
    })
    expect(res.ok).toBe(false)
    expect(res.errors.join(' ')).toMatch(/layer=server-integration!=expected:browser-e2e/)
  })

  it('D07: rejects browser-e2e evidence when serverRuns or serverProjection is deleted', () => {
    const rNoRuns = mergeObservabilityEvidence([makeDoc({ serverRuns: undefined })], {
      expectedGitSha: SHA,
      expectedWorkflowRunId: GH_RUN_ID,
      requiredScenarioIds: ['E2E-QIHU360-TRANSFER-UI'],
      scenarioContracts: CONTRACT,
    })
    expect(rNoRuns.ok).toBe(false)
    expect(rNoRuns.errors.join(' ')).toMatch(/missing serverRuns verification evidence/)

    const rNoProj = mergeObservabilityEvidence([makeDoc({ serverProjection: undefined })], {
      expectedGitSha: SHA,
      expectedWorkflowRunId: GH_RUN_ID,
      requiredScenarioIds: ['E2E-QIHU360-TRANSFER-UI'],
      scenarioContracts: CONTRACT,
    })
    expect(rNoProj.ok).toBe(false)
    expect(rNoProj.errors.join(' ')).toMatch(/missing or invalid serverProjection verification evidence/)
  })

  it('E06: rejects self-reported browser fabrication when independent server observation differs', () => {
    const forgedBrowser = makeDoc({
      runId: 'unverified-run',
      serverRuns: ['unverified-run'],
      expectedCounts: { verified: 999, skipped: 80, failed: 9999 },
      actualCounts: { verified: 999, skipped: 80, failed: 9999 },
      serverProjection: { verified: 999, skipped: 80, failed: 9999 },
    })
    const independentServer = {
      schemaVersion: 1,
      evidenceKind: 'independent-server-observation' as const,
      jobName: 'chromium-observability-e2e',
      workflowRunId: GH_RUN_ID,
      runAttempt: 1,
      gitSha: SHA,
      observations: [
        {
          scenarioId: 'E2E-QIHU360-TRANSFER-UI',
          workflowId: 'qihu360Workspace',
          runId: REAL_RUN_ID,
          gitSha: SHA,
          runAttempt: 1,
          source: 'independent-server-db' as const,
          backend: 'postgresql',
          reconciliationConsistent: true,
          serverRuns: [REAL_RUN_ID],
          projection: { verified: 2, skipped: 1, failed: 1 },
        },
      ],
    }
    const res = mergeObservabilityEvidence([forgedBrowser], {
      expectedGitSha: SHA,
      expectedWorkflowRunId: GH_RUN_ID,
      requiredScenarioIds: ['E2E-QIHU360-TRANSFER-UI'],
      scenarioContracts: CONTRACT,
      independentServerDocs: [independentServer],
    })
    expect(res.ok).toBe(false)
    expect(res.errors.join(' ')).toMatch(/independent server observation/)
  })

  it('E06: rejects mismatched gitSha or counts in independent server observation', () => {
    const wrongCounts = {
      schemaVersion: 1,
      evidenceKind: 'independent-server-observation' as const,
      jobName: 'chromium-observability-e2e',
      workflowRunId: GH_RUN_ID,
      runAttempt: 1,
      gitSha: SHA,
      observations: [
        {
          scenarioId: 'E2E-QIHU360-TRANSFER-UI',
          workflowId: 'qihu360Workspace',
          runId: REAL_RUN_ID,
          gitSha: SHA,
          runAttempt: 1,
          source: 'independent-server-db' as const,
          backend: 'postgresql',
          reconciliationConsistent: true,
          serverRuns: [REAL_RUN_ID],
          projection: { verified: 99, skipped: 1, failed: 1 },
        },
      ],
    }
    const resCount = mergeObservabilityEvidence([makeDoc()], {
      expectedGitSha: SHA,
      expectedWorkflowRunId: GH_RUN_ID,
      requiredScenarioIds: ['E2E-QIHU360-TRANSFER-UI'],
      scenarioContracts: CONTRACT,
      independentServerDocs: [wrongCounts],
    })
    expect(resCount.ok).toBe(false)
    expect(resCount.errors.join(' ')).toMatch(/independent server projection mismatch/)

    const wrongSha = {
      schemaVersion: 1,
      evidenceKind: 'independent-server-observation' as const,
      jobName: 'chromium-observability-e2e',
      workflowRunId: GH_RUN_ID,
      runAttempt: 1,
      gitSha: '0'.repeat(40),
      observations: [
        {
          scenarioId: 'E2E-QIHU360-TRANSFER-UI',
          workflowId: 'qihu360Workspace',
          runId: REAL_RUN_ID,
          gitSha: '0'.repeat(40),
          runAttempt: 1,
          source: 'independent-server-db' as const,
          backend: 'postgresql',
          reconciliationConsistent: true,
          serverRuns: [REAL_RUN_ID],
          projection: { verified: 2, skipped: 1, failed: 1 },
        },
      ],
    }
    const resSha = mergeObservabilityEvidence([makeDoc()], {
      expectedGitSha: SHA,
      expectedWorkflowRunId: GH_RUN_ID,
      requiredScenarioIds: ['E2E-QIHU360-TRANSFER-UI'],
      scenarioContracts: CONTRACT,
      independentServerDocs: [wrongSha],
    })
    expect(resSha.ok).toBe(false)
    expect(resSha.errors.join(' ')).toMatch(/gitSha mismatch|independent server observation/)
  })

  it('E06: accepts browser-e2e evidence when independent server observation matches exactly', () => {
    const indep = {
      schemaVersion: 1,
      evidenceKind: 'independent-server-observation' as const,
      jobName: 'chromium-observability-e2e',
      workflowRunId: GH_RUN_ID,
      runAttempt: 1,
      gitSha: SHA,
      observations: [
        {
          scenarioId: 'E2E-QIHU360-TRANSFER-UI',
          workflowId: 'qihu360Workspace',
          runId: REAL_RUN_ID,
          gitSha: SHA,
          runAttempt: 1,
          source: 'independent-server-db' as const,
          backend: 'postgresql',
          reconciliationConsistent: true,
          serverRuns: [REAL_RUN_ID],
          projection: { verified: 2, skipped: 1, failed: 1 },
        },
      ],
    }
    const res = mergeObservabilityEvidence([makeDoc()], {
      expectedGitSha: SHA,
      expectedWorkflowRunId: GH_RUN_ID,
      requiredScenarioIds: ['E2E-QIHU360-TRANSFER-UI'],
      scenarioContracts: CONTRACT,
      independentServerDocs: [indep],
    })
    expect(res.ok).toBe(true)
    expect(res.errors).toEqual([])
  })
})

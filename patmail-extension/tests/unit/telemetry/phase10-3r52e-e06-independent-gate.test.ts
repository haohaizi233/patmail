import { describe, expect, it } from 'vitest'
import { mergeObservabilityEvidence } from '../../../scripts/ci/merge-observability-evidence.mjs'

const SHA = 'a'.repeat(40)
const RUN_ID = '52037872848'

function makeBrowserDoc(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 3,
    jobName: 'chromium-observability-e2e',
    workflowRunId: RUN_ID,
    runAttempt: 1,
    gitSha: SHA,
    results: [
      {
        workflowId: 'patent-annuity-verification',
        scenarioId: 'E2E-ANNUITY-UI',
        testId: 'E2E-ANNUITY-UI',
        layer: 'browser-e2e',
        backend: 'postgresql',
        gitSha: SHA,
        result: 'passed',
        runId: 'run-real-annuity-1',
        serverRuns: ['run-real-annuity-1'],
        assertionCount: 5,
        expectedCounts: { verified: 18, pending: 1, failed: 1 },
        actualCounts: { verified: 18, pending: 1, failed: 1 },
        serverProjection: { verified: 18, pending: 1, failed: 1 },
        ...overrides,
      },
    ],
  }
}

const CONTRACTS = {
  schemaVersion: 2,
  scenarios: [
    {
      scenarioId: 'E2E-ANNUITY-UI',
      workflowId: 'patent-annuity-verification',
      requiredLayer: 'browser-e2e',
      allowedBackends: ['postgresql', 'sqlite'],
      minAssertionCount: 1,
      requiresRunId: true,
      requiresExpectedCounts: true,
      requiresActualCounts: true,
      requiredCountKeys: ['verified', 'pending', 'failed'],
    },
  ],
}

function makeServerDoc(docOverrides: Record<string, unknown> = {}, obsOverrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    evidenceKind: 'independent-server-observation' as const,
    jobName: 'chromium-observability-e2e',
    workflowRunId: RUN_ID,
    runAttempt: 1,
    gitSha: SHA,
    ...docOverrides,
    observations: [
      {
        scenarioId: 'E2E-ANNUITY-UI',
        workflowId: 'patent-annuity-verification',
        runId: 'run-real-annuity-1',
        gitSha: SHA,
        runAttempt: 1,
        source: 'independent-server-db' as const,
        backend: 'postgresql',
        reconciliationConsistent: true,
        serverRuns: ['run-real-annuity-1'],
        projection: { verified: 18, pending: 1, failed: 1 },
        ...obsOverrides,
      },
    ],
  }
}

const BASE_OPTS = {
  expectedGitSha: SHA,
  expectedWorkflowRunId: RUN_ID,
  requiredScenarioIds: ['E2E-ANNUITY-UI'],
  scenarioContracts: CONTRACTS,
  allowedJobs: ['chromium-observability-e2e', 'extension-telemetry'],
  requireIndependentServerEvidence: true,
}

describe('Phase 10.3-R5.2E E06: mandatory independent server evidence gate', () => {
  it('rejects fabricated browser-only matching counts when independent server evidence is omitted', () => {
    const fakeBrowser = makeBrowserDoc({
      runId: 'run-fake-999',
      serverRuns: ['run-fake-999'],
      expectedCounts: { verified: 999, pending: 80, failed: 9999 },
      actualCounts: { verified: 999, pending: 80, failed: 9999 },
      serverProjection: { verified: 999, pending: 80, failed: 9999 },
    })
    const res = mergeObservabilityEvidence([fakeBrowser], BASE_OPTS)
    expect(res.ok).toBe(false)
    expect(res.errors.join('\n')).toMatch(/independent/i)
  })

  it('rejects empty independentServerDocs', () => {
    const res = mergeObservabilityEvidence([makeBrowserDoc()], { ...BASE_OPTS, independentServerDocs: [] })
    expect(res.ok).toBe(false)
  })

  it('rejects mismatched workflowRunId on independent server doc', () => {
    const bad = makeServerDoc({ workflowRunId: '99999999999' })
    const res = mergeObservabilityEvidence([makeBrowserDoc()], { ...BASE_OPTS, independentServerDocs: [bad] })
    expect(res.ok).toBe(false)
    expect(res.errors.join('\n')).toMatch(/workflowRunId/i)
  })

  it('rejects mismatched runAttempt=99 on independent observation', () => {
    const bad = makeServerDoc({}, { runAttempt: 99 })
    const res = mergeObservabilityEvidence([makeBrowserDoc()], { ...BASE_OPTS, independentServerDocs: [bad] })
    expect(res.ok).toBe(false)
    expect(res.errors.join('\n')).toMatch(/attempt|mismatch/i)
  })

  it('rejects untrusted jobName on independent server doc', () => {
    const bad = makeServerDoc({ jobName: 'untrusted' })
    const res = mergeObservabilityEvidence([makeBrowserDoc()], { ...BASE_OPTS, independentServerDocs: [bad] })
    expect(res.ok).toBe(false)
    expect(res.errors.join('\n')).toMatch(/disallowed jobName/i)
  })

  it('rejects non-independent document impersonating server evidence', () => {
    const bad = makeServerDoc({ evidenceKind: 'browser-self-report' })
    const res = mergeObservabilityEvidence([makeBrowserDoc()], { ...BASE_OPTS, independentServerDocs: [bad] })
    expect(res.ok).toBe(false)
    expect(res.errors.join('\n')).toMatch(/evidenceKind/i)
  })

  it('rejects independent observation missing serverRuns', () => {
    const bad = makeServerDoc()
    const { serverRuns: _removed, ...obsWithoutRuns } = bad.observations[0]
    void _removed
    const res = mergeObservabilityEvidence([makeBrowserDoc()], {
      ...BASE_OPTS,
      independentServerDocs: [{ ...bad, observations: [obsWithoutRuns as typeof bad.observations[0]] }],
    })
    expect(res.ok).toBe(false)
    expect(res.errors.join('\n')).toMatch(/serverRuns/i)
  })

  it('rejects outer doc runAttempt=99 diverging from inner obs/browser runAttempt=1', () => {
    const bad = makeServerDoc({ runAttempt: 99 }, { runAttempt: 1 })
    const res = mergeObservabilityEvidence([makeBrowserDoc()], { ...BASE_OPTS, independentServerDocs: [bad] })
    expect(res.ok).toBe(false)
    expect(res.errors.join('\n')).toMatch(/runAttempt/i)
  })

  it('rejects non-server allowed job extension-telemetry impersonating independent server doc', () => {
    const bad = makeServerDoc({ jobName: 'extension-telemetry' })
    const res = mergeObservabilityEvidence([makeBrowserDoc()], { ...BASE_OPTS, independentServerDocs: [bad] })
    expect(res.ok).toBe(false)
    expect(res.errors.join('\n')).toMatch(/disallowed jobName/i)
  })

  it('rejects independent observation backend sqlite when browser evidence claims postgresql', () => {
    const bad = makeServerDoc({}, { backend: 'sqlite' })
    const res = mergeObservabilityEvidence([makeBrowserDoc()], { ...BASE_OPTS, independentServerDocs: [bad] })
    expect(res.ok).toBe(false)
    expect(res.errors.join('\n')).toMatch(/backend mismatch/i)
  })

  it('passes when browser claim and independent DB observation strictly match across all bindings', () => {
    const res = mergeObservabilityEvidence([makeBrowserDoc()], {
      ...BASE_OPTS,
      independentServerDocs: [makeServerDoc()],
    })
    expect(res.ok).toBe(true)
    expect(res.errors).toEqual([])
  })
})

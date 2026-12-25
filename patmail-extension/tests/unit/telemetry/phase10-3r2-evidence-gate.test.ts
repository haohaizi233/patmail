import { describe, expect, it } from 'vitest'
import { mergeObservabilityEvidence } from '../../../scripts/ci/merge-observability-evidence.mjs'

const SHA_OK = '67bd2ee8b60aed158941f36635df18ee1d2a85b5'
const SHA_BAD = '0000000000000000000000000000000000000000'

function makeDoc(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 3,
    gitSha: SHA_OK,
    workflowRunId: 'run-100',
    jobName: 'extension-telemetry',
    results: [
      {
        workflowId: 'billing',
        testId: 'E2E-BILLING',
        layer: 'browser-e2e',
        gitSha: SHA_OK,
        executionMode: 'real-business-ui-e2e',
        result: 'passed',
      },
    ],
    ...overrides,
  }
}

describe('Phase 10.3-R2 R610: Cross-job evidence merge & negative gates', () => {
  it('accepts valid matching current-run evidence', () => {
    const res = mergeObservabilityEvidence([makeDoc()], {
      expectedGitSha: SHA_OK,
      expectedWorkflowRunId: 'run-100',
      requiredWorkflowIds: ['billing'],
      requiredBrowserWorkflowIds: ['billing'],
    })
    expect(res.ok).toBe(true)
    expect(res.merged?.schemaVersion).toBe(3)
    expect(res.merged?.entryCount).toBe(1)
  })

  it('rejects wrong root gitSha, wrong entry gitSha, wrong runId, wildcard *, and empty results', () => {
    expect(mergeObservabilityEvidence([makeDoc({ gitSha: SHA_BAD })], { expectedGitSha: SHA_OK }).ok).toBe(false)
    expect(
      mergeObservabilityEvidence(
        [makeDoc({ results: [{ workflowId: 'billing', testId: 'T1', layer: 'runtime', gitSha: SHA_BAD, result: 'passed' }] })],
        { expectedGitSha: SHA_OK },
      ).ok,
    ).toBe(false)
    expect(
      mergeObservabilityEvidence([makeDoc({ workflowRunId: 'old-run' })], {
        expectedGitSha: SHA_OK,
        expectedWorkflowRunId: 'run-100',
      }).ok,
    ).toBe(false)
    expect(
      mergeObservabilityEvidence(
        [makeDoc({ results: [{ workflowId: '*', testId: 'TW', layer: 'runtime', gitSha: SHA_OK, result: 'passed' }] })],
        { expectedGitSha: SHA_OK },
      ).ok,
    ).toBe(false)
    expect(mergeObservabilityEvidence([makeDoc({ results: [] })], { expectedGitSha: SHA_OK }).ok).toBe(false)
  })

  it('rejects conflicting passed+failed results, layer spoofing, skipped-as-passed, and missing required workflow', () => {
    expect(
      mergeObservabilityEvidence(
        [
          makeDoc({
            results: [
              { workflowId: 'billing', testId: 'T1', layer: 'runtime', gitSha: SHA_OK, result: 'passed' },
              { workflowId: 'billing', testId: 'T1', layer: 'runtime', gitSha: SHA_OK, result: 'failed' },
            ],
          }),
        ],
        { expectedGitSha: SHA_OK },
      ).ok,
    ).toBe(false)
    expect(
      mergeObservabilityEvidence(
        [
          makeDoc({
            results: [
              {
                workflowId: 'billing',
                testId: 'T2',
                layer: 'browser-e2e',
                executionMode: 'unit-adapter-mock',
                gitSha: SHA_OK,
                result: 'passed',
              },
            ],
          }),
        ],
        { expectedGitSha: SHA_OK },
      ).ok,
    ).toBe(false)
    expect(
      mergeObservabilityEvidence(
        [makeDoc({ results: [{ workflowId: 'hague', testId: 'TH', layer: 'runtime', gitSha: SHA_OK, result: 'skipped' }] })],
        { expectedGitSha: SHA_OK, requiredWorkflowIds: ['hague'] },
      ).ok,
    ).toBe(false)
  })
})

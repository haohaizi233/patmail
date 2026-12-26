import { describe, expect, it } from 'vitest'
import { mergeObservabilityEvidence } from '../../../scripts/ci/merge-observability-evidence.mjs'

const SHA = 'a'.repeat(40)
const OTHER_SHA = 'b'.repeat(40)

function makeDoc(overrides: Record<string, unknown> = {}, entryOverrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 3,
    jobName: 'extension-telemetry',
    gitSha: SHA,
    workflowRunId: '100',
    runAttempt: 1,
    results: [
      {
        workflowId: 'billing',
        scenarioId: 'S-BILLING',
        testId: 'T-BILLING',
        layer: 'browser-e2e',
        result: 'passed',
        gitSha: SHA,
        executionMode: 'real-business-ui-e2e',
        assertionCount: 3,
        ...entryOverrides,
      },
    ],
    ...overrides,
  }
}

describe('Phase 10.3-R5 R909: evidence merge gate negative tests (N01-N16)', () => {
  it('N01: rejects invalid/missing expectedGitSha', () => {
    expect(mergeObservabilityEvidence([makeDoc()], { expectedGitSha: 'short' }).ok).toBe(false)
  })
  it('N02: rejects mismatched root gitSha', () => {
    expect(mergeObservabilityEvidence([makeDoc({ gitSha: OTHER_SHA })], { expectedGitSha: SHA }).ok).toBe(false)
  })
  it('N03: rejects missing per-entry gitSha (no doc fallback)', () => {
    expect(mergeObservabilityEvidence([makeDoc({}, { gitSha: undefined })], { expectedGitSha: SHA }).ok).toBe(false)
  })
  it('N04: rejects mismatched per-entry gitSha', () => {
    expect(mergeObservabilityEvidence([makeDoc({}, { gitSha: OTHER_SHA })], { expectedGitSha: SHA }).ok).toBe(false)
  })
  it('N05: rejects wildcard workflowId "*"', () => {
    expect(mergeObservabilityEvidence([makeDoc({}, { workflowId: '*' })], { expectedGitSha: SHA }).ok).toBe(false)
  })
  it('N06: rejects empty results array', () => {
    expect(mergeObservabilityEvidence([makeDoc({ results: [] })], { expectedGitSha: SHA }).ok).toBe(false)
  })
  it('N07: rejects skipped-only results', () => {
    expect(mergeObservabilityEvidence([makeDoc({}, { result: 'skipped' })], { expectedGitSha: SHA }).ok).toBe(false)
  })
  it('N08: rejects layer spoofing (browser-e2e with mock/unit executionMode)', () => {
    expect(mergeObservabilityEvidence([makeDoc({}, { executionMode: 'mock-adapter' })], { expectedGitSha: SHA }).ok).toBe(false)
  })
  it('N09: rejects missing requiredWorkflowIds', () => {
    expect(mergeObservabilityEvidence([makeDoc()], { expectedGitSha: SHA, requiredWorkflowIds: ['hague'] }).ok).toBe(false)
  })
  it('N10: rejects missing requiredBrowserWorkflowIds', () => {
    expect(
      mergeObservabilityEvidence([makeDoc({}, { layer: 'unit' })], {
        expectedGitSha: SHA,
        requiredBrowserWorkflowIds: ['billing'],
      }).ok,
    ).toBe(false)
  })
  it('N11: rejects missing requiredScenarioIds', () => {
    expect(
      mergeObservabilityEvidence([makeDoc()], {
        expectedGitSha: SHA,
        requiredScenarioIds: ['E2E-QIHU360-TRANSFER-UI'],
      }).ok,
    ).toBe(false)
  })
  it('N12: rejects assertionCount <= 0', () => {
    expect(mergeObservabilityEvidence([makeDoc({}, { assertionCount: 0 })], { expectedGitSha: SHA }).ok).toBe(false)
  })
  it('N13: rejects expectedCounts vs actualCounts mismatch', () => {
    const doc = makeDoc({}, { expectedCounts: { verified: 5 }, actualCounts: { verified: 4 } })
    expect(mergeObservabilityEvidence([doc], { expectedGitSha: SHA }).ok).toBe(false)
  })
  it('N14: rejects conflicting passed+failed in same attempt', () => {
    const doc = {
      ...makeDoc(),
      results: [
        { workflowId: 'billing', scenarioId: 'S1', testId: 'T1', layer: 'unit', result: 'passed', gitSha: SHA },
        { workflowId: 'billing', scenarioId: 'S1', testId: 'T1', layer: 'unit', result: 'failed', gitSha: SHA },
      ],
    }
    expect(mergeObservabilityEvidence([doc], { expectedGitSha: SHA }).ok).toBe(false)
  })
  it('N15: rejects disallowed source jobName', () => {
    expect(
      mergeObservabilityEvidence([makeDoc({ jobName: 'untrusted-job' })], {
        expectedGitSha: SHA,
        allowedJobs: ['extension-telemetry'],
      }).ok,
    ).toBe(false)
  })
  it('N16: rejects mismatched workflowRunId', () => {
    expect(
      mergeObservabilityEvidence([makeDoc({ workflowRunId: '999' })], {
        expectedGitSha: SHA,
        expectedWorkflowRunId: '100',
      }).ok,
    ).toBe(false)
  })
})

import { describe, expect, it } from 'vitest'
import {
  mergeObservabilityEvidence,
  type MergeEvidenceDoc,
  type MergeEvidenceEntry,
} from '../../../scripts/ci/merge-observability-evidence.mjs'

type MergeDoc = MergeEvidenceDoc
type MergeEntry = MergeEvidenceEntry

const SHA = 'c'.repeat(40)
const OTHER = 'd'.repeat(40)

function makeDoc(entries: MergeEntry[], overrides: Partial<MergeDoc> = {}): MergeDoc {
  return {
    schemaVersion: 3,
    jobName: 'chromium-observability-e2e',
    gitSha: SHA,
    workflowRunId: '500',
    runAttempt: 1,
    results: entries,
    ...overrides,
  }
}

function makeEntry(overrides: Partial<MergeEntry> = {}): MergeEntry {
  return {
    testId: 'E2E-QIHU360-TRANSFER-UI',
    scenarioId: 'E2E-QIHU360-TRANSFER-UI',
    workflowId: 'qihu360Workspace',
    metricIds: ['document_forwarded'],
    layer: 'browser-e2e',
    backend: 'postgresql',
    runId: 'run-transfer-1',
    assertionCount: 8,
    expectedCounts: { verified: 2, skipped: 1, failed: 1 },
    actualCounts: { verified: 2, skipped: 1, failed: 1 },
    gitSha: SHA,
    result: 'passed',
    executionMode: 'real-business-ui-e2e',
    serverRuns: ['run-transfer-1'],
    serverProjection: { verified: 2, skipped: 1, failed: 1 },
    ...overrides,
  }
}

const TRANSFER_CONTRACT = {
  schemaVersion: 1,
  scenarios: [
    {
      scenarioId: 'E2E-QIHU360-TRANSFER-UI',
      workflowId: 'qihu360Workspace',
      metricId: 'document_forwarded',
      requiredLayer: 'browser-e2e',
      allowedBackends: ['postgresql'],
      requiresRunId: true,
      minAssertionCount: 2,
    },
  ],
}

describe('Phase 10.3-R5.1 B03: declarative scenario contract gate (G01-G20)', () => {
  it('passes when all contract fields match strictly', () => {
    const res = mergeObservabilityEvidence([makeDoc([makeEntry()])], {
      expectedGitSha: SHA,
      expectedWorkflowRunId: '500',
      scenarioContracts: TRANSFER_CONTRACT,
    })
    expect(res.ok).toBe(true)
  })

  it('G01: proposal browser evidence cannot substitute for transfer browser evidence', () => {
    const res = mergeObservabilityEvidence(
      [makeDoc([makeEntry({ scenarioId: 'E2E-QIHU360-PROPOSAL-UI', testId: 'E2E-QIHU360-PROPOSAL-UI', metricIds: ['proposal_submitted'] })])],
      { expectedGitSha: SHA, expectedWorkflowRunId: '500', scenarioContracts: TRANSFER_CONTRACT },
    )
    expect(res.ok).toBe(false)
  })

  it('G02: server-integration MUST NOT satisfy browser-e2e transfer contract', () => {
    const res = mergeObservabilityEvidence([makeDoc([makeEntry({ layer: 'server-integration' })])], {
      expectedGitSha: SHA,
      expectedWorkflowRunId: '500',
      scenarioContracts: TRANSFER_CONTRACT,
    })
    expect(res.ok).toBe(false)
  })

  it('G03: server-integration MUST NOT satisfy browser-e2e Hague 5/3/2 contract', () => {
    const contract = {
      schemaVersion: 1,
      scenarios: [{ scenarioId: 'E2E-HAGUE-DRAFT-5-3-2-UI', workflowId: 'hague', metricId: 'hague_draft_save', requiredLayer: 'browser-e2e' }],
    }
    const res = mergeObservabilityEvidence(
      [makeDoc([makeEntry({ scenarioId: 'E2E-HAGUE-DRAFT-5-3-2-UI', testId: 'E2E-HAGUE-DRAFT-5-3-2-UI', workflowId: 'hague', metricIds: ['hague_draft_save'], layer: 'server-integration' })])],
      { expectedGitSha: SHA, expectedWorkflowRunId: '500', scenarioContracts: contract },
    )
    expect(res.ok).toBe(false)
  })

  it('G04: right workflowId but wrong metricId fails', () => {
    const res = mergeObservabilityEvidence([makeDoc([makeEntry({ metricIds: ['proposal_submitted'] })])], {
      expectedGitSha: SHA,
      expectedWorkflowRunId: '500',
      scenarioContracts: TRANSFER_CONTRACT,
    })
    expect(res.ok).toBe(false)
  })

  it('G05: right metricId but wrong workflowId fails', () => {
    const res = mergeObservabilityEvidence([makeDoc([makeEntry({ workflowId: 'hague' })])], {
      expectedGitSha: SHA,
      expectedWorkflowRunId: '500',
      scenarioContracts: TRANSFER_CONTRACT,
    })
    expect(res.ok).toBe(false)
  })

  it('G06/G08/G09: wrong gitSha, wrong workflowRunId, or sqlite masquerading as postgresql fails', () => {
    expect(
      mergeObservabilityEvidence([makeDoc([makeEntry({ gitSha: OTHER })])], {
        expectedGitSha: SHA,
        scenarioContracts: TRANSFER_CONTRACT,
      }).ok,
    ).toBe(false)
    expect(
      mergeObservabilityEvidence([makeDoc([makeEntry()], { workflowRunId: '999' })], {
        expectedGitSha: SHA,
        expectedWorkflowRunId: '500',
        scenarioContracts: TRANSFER_CONTRACT,
      }).ok,
    ).toBe(false)
    expect(
      mergeObservabilityEvidence([makeDoc([makeEntry({ backend: 'sqlite' })])], {
        expectedGitSha: SHA,
        scenarioContracts: TRANSFER_CONTRACT,
      }).ok,
    ).toBe(false)
  })

  it('G10/G11/G12/G14/G15: assertionCount=0, count mismatch, pass+fail conflict, missing runId, skipped all fail', () => {
    expect(
      mergeObservabilityEvidence([makeDoc([makeEntry({ assertionCount: 0 })])], {
        expectedGitSha: SHA,
        scenarioContracts: TRANSFER_CONTRACT,
      }).ok,
    ).toBe(false)
    expect(
      mergeObservabilityEvidence([makeDoc([makeEntry({ actualCounts: { verified: 1, skipped: 1, failed: 1 } })])], {
        expectedGitSha: SHA,
        scenarioContracts: TRANSFER_CONTRACT,
      }).ok,
    ).toBe(false)
    expect(
      mergeObservabilityEvidence([makeDoc([makeEntry(), makeEntry({ result: 'failed' })])], {
        expectedGitSha: SHA,
        scenarioContracts: TRANSFER_CONTRACT,
      }).ok,
    ).toBe(false)
    expect(
      mergeObservabilityEvidence([makeDoc([makeEntry({ runId: '' })])], {
        expectedGitSha: SHA,
        scenarioContracts: TRANSFER_CONTRACT,
      }).ok,
    ).toBe(false)
    expect(
      mergeObservabilityEvidence([makeDoc([makeEntry({ result: 'skipped' })])], {
        expectedGitSha: SHA,
        scenarioContracts: TRANSFER_CONTRACT,
      }).ok,
    ).toBe(false)
  })
})

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  mergeObservabilityEvidence,
  type MergeEvidenceDoc,
  type MergeEvidenceEntry,
  type ScenarioContract,
  type ScenarioContractsDoc,
} from '../../../scripts/ci/merge-observability-evidence.mjs'

const SHA = 'a'.repeat(40)
const OTHER_SHA = 'b'.repeat(40)
const CONTRACT_PATH = resolve(process.cwd(), 'scripts/ci/observability-scenario-contracts.json')
const CONTRACTS = JSON.parse(readFileSync(CONTRACT_PATH, 'utf8')) as ScenarioContractsDoc

function getContract(scenarioId: string): ScenarioContract {
  const found = CONTRACTS.scenarios.find(s => s.scenarioId === scenarioId)
  if (!found) {
    throw new Error(`Missing scenario contract: ${scenarioId}`)
  }
  return found
}

const ANNUITY_CONTRACT: ScenarioContractsDoc = {
  schemaVersion: 2,
  scenarios: [getContract('E2E-ANNUITY-UI')],
}

function makeDoc(results: Record<string, unknown>[], overrides: Record<string, unknown> = {}): MergeEvidenceDoc {
  return {
    schemaVersion: 3,
    jobName: 'chromium-observability-e2e',
    workflowRunId: '1001',
    runAttempt: 1,
    gitSha: SHA,
    results: results as unknown as MergeEvidenceEntry[],
    ...overrides,
  }
}

function validAnnuityEntry(overrides: Record<string, unknown> = {}) {
  return {
    workflowId: 'patent-annuity-verification',
    layer: 'browser-e2e',
    scenarioId: 'E2E-ANNUITY-UI',
    testId: 'E2E-ANNUITY-UI',
    result: 'passed',
    backend: 'postgresql',
    runId: 'run-annuity-001',
    assertionCount: 6,
    expectedCounts: { verified: 4, pending: 1, failed: 1 },
    actualCounts: { verified: 4, pending: 1, failed: 1 },
    serverRuns: ['run-annuity-001'],
    serverProjection: { verified: 4, pending: 1, failed: 1 },
    gitSha: SHA,
    ...overrides,
  }
}

describe('Phase 10.3-R5.2A A02 evidence completeness gate', () => {
  it('repro (now GREEN): rejects minimal evidence missing assertionCount, expectedCounts, actualCounts, and runId', () => {
    const res = mergeObservabilityEvidence(
      [
        makeDoc([
          {
            workflowId: 'patent-annuity-verification',
            layer: 'browser-e2e',
            scenarioId: 'E2E-ANNUITY-UI',
            testId: 'annuity-ui',
            result: 'passed',
            backend: 'postgresql',
            gitSha: SHA,
          },
        ]),
      ],
      {
        expectedGitSha: SHA,
        requiredScenarioIds: ['E2E-ANNUITY-UI'],
        scenarioContracts: ANNUITY_CONTRACT,
      },
    )
    expect(res.ok).toBe(false)
    expect(res.errors.length).toBeGreaterThan(0)
  })

  it('accepts complete valid evidence for browser-e2e contract', () => {
    const res = mergeObservabilityEvidence([makeDoc([validAnnuityEntry()])], {
      expectedGitSha: SHA,
      requiredScenarioIds: ['E2E-ANNUITY-UI'],
      scenarioContracts: ANNUITY_CONTRACT,
    })
    expect(res.ok).toBe(true)
    expect(res.errors).toEqual([])
  })

  it('accepts complete valid evidence for upgraded browser-e2e transfer contract', () => {
    const transferContract: ScenarioContractsDoc = {
      schemaVersion: 2,
      scenarios: [getContract('E2E-QIHU360-TRANSFER-UI')],
    }
    const res = mergeObservabilityEvidence(
      [
        makeDoc([
          {
            workflowId: 'qihu360Workspace',
            layer: 'browser-e2e',
            scenarioId: 'E2E-QIHU360-TRANSFER-UI',
            testId: 'E2E-QIHU360-TRANSFER-UI',
            metricIds: ['document_forwarded'],
            result: 'passed',
            backend: 'postgresql',
            runId: 'run-transfer-001',
            assertionCount: 7,
            expectedCounts: { verified: 2, skipped: 1, failed: 1 },
            actualCounts: { verified: 2, skipped: 1, failed: 1 },
            serverRuns: ['run-transfer-001'],
            serverProjection: { verified: 2, skipped: 1, failed: 1 },
            gitSha: SHA,
          },
        ]),
      ],
      {
        expectedGitSha: SHA,
        requiredScenarioIds: ['E2E-QIHU360-TRANSFER-UI'],
        scenarioContracts: transferContract,
      },
    )
    expect(res.ok).toBe(true)
    expect(res.errors).toEqual([])
  })

  it('accepts complete valid evidence for server-integration contract', () => {
    const serverIntContract: ScenarioContractsDoc = {
      schemaVersion: 2,
      scenarios: [
        {
          scenarioId: 'INTEGRATION-SYNTHETIC-CHECK',
          workflowId: 'qihu360Workspace',
          metricId: 'document_forwarded',
          requiredLayer: 'server-integration',
          allowedBackends: ['postgresql', 'sqlite'],
          minAssertionCount: 1,
          requiresRunId: true,
          requiresExpectedCounts: true,
          requiresActualCounts: true,
          requiredCountKeys: ['verified'],
        },
      ],
    }
    const res = mergeObservabilityEvidence(
      [
        makeDoc([
          {
            workflowId: 'qihu360Workspace',
            layer: 'server-integration',
            scenarioId: 'INTEGRATION-SYNTHETIC-CHECK',
            testId: 'INTEGRATION-SYNTHETIC-CHECK',
            metricIds: ['document_forwarded'],
            result: 'passed',
            backend: 'postgresql',
            runId: 'run-int-001',
            assertionCount: 3,
            expectedCounts: { verified: 1 },
            actualCounts: { verified: 1 },
            gitSha: SHA,
          },
        ]),
      ],
      {
        expectedGitSha: SHA,
        requiredScenarioIds: ['INTEGRATION-SYNTHETIC-CHECK'],
        scenarioContracts: serverIntContract,
      },
    )
    expect(res.ok).toBe(true)
    expect(res.errors).toEqual([])
  })

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['negative', -1],
    ['zero', 0],
    ['float', 1.5],
    ['string', '6'],
    ['boolean', true],
  ])('rejects invalid assertionCount=%s', (_label, badCount) => {
    const res = mergeObservabilityEvidence([makeDoc([validAnnuityEntry({ assertionCount: badCount })])], {
      expectedGitSha: SHA,
      requiredScenarioIds: ['E2E-ANNUITY-UI'],
      scenarioContracts: ANNUITY_CONTRACT,
    })
    expect(res.ok).toBe(false)
  })

  it('rejects assertionCount below contract minAssertionCount', () => {
    const strictContract = {
      schemaVersion: 2,
      scenarios: [{ ...ANNUITY_CONTRACT.scenarios[0], minAssertionCount: 10 }],
    }
    const res = mergeObservabilityEvidence([makeDoc([validAnnuityEntry({ assertionCount: 6 })])], {
      expectedGitSha: SHA,
      requiredScenarioIds: ['E2E-ANNUITY-UI'],
      scenarioContracts: strictContract,
    })
    expect(res.ok).toBe(false)
  })

  it.each([
    ['undefined', undefined],
    ['empty', ''],
    ['whitespace', '   '],
    ['number', 123],
  ])('rejects missing/invalid runId=%s', (_label, badRunId) => {
    const res = mergeObservabilityEvidence([makeDoc([validAnnuityEntry({ runId: badRunId })])], {
      expectedGitSha: SHA,
      requiredScenarioIds: ['E2E-ANNUITY-UI'],
      scenarioContracts: ANNUITY_CONTRACT,
    })
    expect(res.ok).toBe(false)
  })

  it.each([
    ['missing expectedCounts', { expectedCounts: undefined }],
    ['missing actualCounts', { actualCounts: undefined }],
    ['empty expectedCounts', { expectedCounts: {} }],
    ['array expectedCounts', { expectedCounts: [4, 1, 1] }],
    ['negative count value', { expectedCounts: { verified: -1, pending: 1, failed: 1 }, actualCounts: { verified: -1, pending: 1, failed: 1 } }],
    ['float count value', { expectedCounts: { verified: 4.5, pending: 1, failed: 1 }, actualCounts: { verified: 4.5, pending: 1, failed: 1 } }],
    ['string count value', { expectedCounts: { verified: '4', pending: 1, failed: 1 }, actualCounts: { verified: '4', pending: 1, failed: 1 } }],
    ['missing requiredCountKey', { expectedCounts: { verified: 4, pending: 1 }, actualCounts: { verified: 4, pending: 1 } }],
    ['mismatched counts', { expectedCounts: { verified: 4, pending: 1, failed: 1 }, actualCounts: { verified: 3, pending: 1, failed: 1 } }],
  ])('rejects invalid counts: %s', (_label, override) => {
    const res = mergeObservabilityEvidence([makeDoc([validAnnuityEntry(override)])], {
      expectedGitSha: SHA,
      requiredScenarioIds: ['E2E-ANNUITY-UI'],
      scenarioContracts: ANNUITY_CONTRACT,
    })
    expect(res.ok).toBe(false)
  })

  it('rejects wrong layer, wrong backend, skipped, failed, and mismatched gitSha', () => {
    for (const override of [
      { layer: 'server-integration' },
      { backend: 'in-memory' },
      { result: 'skipped' },
      { result: 'failed' },
      { gitSha: OTHER_SHA },
    ]) {
      const res = mergeObservabilityEvidence([makeDoc([validAnnuityEntry(override)])], {
        expectedGitSha: SHA,
        requiredScenarioIds: ['E2E-ANNUITY-UI'],
        scenarioContracts: ANNUITY_CONTRACT,
      })
      expect(res.ok).toBe(false)
    }
  })

  it('rejects duplicate scenarioId, invalid requiredLayer, and missing scenarios array in contract', () => {
    const dupContract = {
      schemaVersion: 2,
      scenarios: [ANNUITY_CONTRACT.scenarios[0], ANNUITY_CONTRACT.scenarios[0]],
    }
    expect(
      mergeObservabilityEvidence([makeDoc([validAnnuityEntry()])], {
        expectedGitSha: SHA,
        scenarioContracts: dupContract,
      }).ok,
    ).toBe(false)

    const badLayerContract = {
      schemaVersion: 2,
      scenarios: [{ ...ANNUITY_CONTRACT.scenarios[0], requiredLayer: 'fake-layer' }],
    }
    expect(
      mergeObservabilityEvidence([makeDoc([validAnnuityEntry()])], {
        expectedGitSha: SHA,
        scenarioContracts: badLayerContract,
      }).ok,
    ).toBe(false)

    const emptyContract = { schemaVersion: 2 } as unknown as { schemaVersion: number; scenarios: [] }
    expect(
      mergeObservabilityEvidence([makeDoc([validAnnuityEntry()])], {
        expectedGitSha: SHA,
        scenarioContracts: emptyContract,
      }).ok,
    ).toBe(false)
  })
})

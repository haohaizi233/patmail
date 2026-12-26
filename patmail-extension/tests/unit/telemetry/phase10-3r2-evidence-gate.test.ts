import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { mergeObservabilityEvidence } from '../../../scripts/ci/merge-observability-evidence.mjs'

const SHA_OK = '67bd2ee8b60aed158941f36635df18ee1d2a85b5'
const SHA_BAD = '0000000000000000000000000000000000000000'
const MERGE_SCRIPT = resolve(__dirname, '../../../scripts/ci/merge-observability-evidence.mjs')

function makeDoc(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 3,
    gitSha: SHA_OK,
    workflowRunId: 'run-100',
    runAttempt: 1,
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

describe('Phase 10.3-R3 R705: Strict cross-job evidence merge & negative gates', () => {
  it('accepts valid matching current-run evidence and handles higher-attempt reruns while recording history', () => {
    const attempt1 = makeDoc({
      runAttempt: 1,
      jobName: 'chromium-observability-e2e',
      results: [
        {
          workflowId: 'billing',
          testId: 'E2E-BILLING',
          layer: 'browser-e2e',
          gitSha: SHA_OK,
          executionMode: 'real-business-ui-e2e',
          result: 'failed',
        },
      ],
    })
    const attempt2 = makeDoc({
      runAttempt: 2,
      jobName: 'chromium-observability-e2e',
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
    })
    const res = mergeObservabilityEvidence([attempt1, attempt2], {
      expectedGitSha: SHA_OK,
      expectedWorkflowRunId: 'run-100',
      requiredWorkflowIds: ['billing'],
      requiredBrowserWorkflowIds: ['billing'],
      allowedJobs: ['chromium-observability-e2e'],
    })
    expect(res.ok).toBe(true)
    expect(res.merged?.schemaVersion).toBe(3)
    expect(res.merged?.entryCount).toBe(1)
    expect(res.merged?.attemptHistory).toHaveLength(1)
    expect(res.merged?.attemptHistory[0].result).toBe('failed')
  })

  it('rejects single skipped, all skipped, missing per-entry gitSha, disallowed job, and empty inputs', () => {
    expect(
      mergeObservabilityEvidence(
        [makeDoc({ results: [{ workflowId: 'hague', testId: 'TS', layer: 'runtime', gitSha: SHA_OK, result: 'skipped' }] })],
        { expectedGitSha: SHA_OK, expectedWorkflowRunId: 'run-100' },
      ).ok,
    ).toBe(false)

    expect(
      mergeObservabilityEvidence(
        [
          makeDoc({
            results: [
              { workflowId: 'hague', testId: 'TS1', layer: 'runtime', gitSha: SHA_OK, result: 'skipped' },
              { workflowId: 'billing', testId: 'TS2', layer: 'runtime', gitSha: SHA_OK, result: 'skipped' },
            ],
          }),
        ],
        { expectedGitSha: SHA_OK, expectedWorkflowRunId: 'run-100' },
      ).ok,
    ).toBe(false)

    // Missing per-entry gitSha MUST FAIL (no fallback to doc.gitSha!)
    expect(
      mergeObservabilityEvidence(
        [makeDoc({ results: [{ workflowId: 'billing', testId: 'T-NO-SHA', layer: 'runtime', result: 'passed' }] })],
        { expectedGitSha: SHA_OK, expectedWorkflowRunId: 'run-100' },
      ).ok,
    ).toBe(false)

    // Disallowed jobName MUST FAIL
    expect(
      mergeObservabilityEvidence([makeDoc({ jobName: 'untrusted-fork-job' })], {
        expectedGitSha: SHA_OK,
        expectedWorkflowRunId: 'run-100',
        allowedJobs: ['extension-telemetry', 'chromium-observability-e2e'],
      }).ok,
    ).toBe(false)

    // Missing required browser workflow MUST FAIL
    expect(
      mergeObservabilityEvidence(
        [makeDoc({ results: [{ workflowId: 'hague', testId: 'TH', layer: 'runtime', gitSha: SHA_OK, result: 'passed' }] })],
        { expectedGitSha: SHA_OK, requiredWorkflowIds: ['hague'], requiredBrowserWorkflowIds: ['hague'] },
      ).ok,
    ).toBe(false)

    expect(mergeObservabilityEvidence([], { expectedGitSha: SHA_OK }).ok).toBe(false)
    expect(mergeObservabilityEvidence([{}], { expectedGitSha: SHA_OK }).ok).toBe(false)
  })

  it('rejects wrong root/entry SHA, wrong runId, wildcard *, empty results, conflict in same attempt, and layer spoofing', () => {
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
  })

  it('exits non-zero from CLI on skipped-only, missing required workflow, malformed JSON, and exits 0 when complete', () => {
    const dir = mkdtempSync(join(tmpdir(), 'patmail-merge-cli-'))
    try {
      const skippedFile = join(dir, 'skipped.json')
      const badJsonFile = join(dir, 'bad.json')
      const goodFile = join(dir, 'good.json')
      const catalogFile = join(dir, 'catalog.json')
      const outFile = join(dir, 'merged.json')

      writeFileSync(
        skippedFile,
        JSON.stringify(makeDoc({ results: [{ workflowId: 'billing', testId: 'S1', layer: 'runtime', gitSha: SHA_OK, result: 'skipped' }] })),
      )
      writeFileSync(badJsonFile, '{not json')
      writeFileSync(catalogFile, JSON.stringify({ workflows: [{ workflowId: 'billing' }, { workflowId: 'hague' }] }))
      writeFileSync(
        goodFile,
        JSON.stringify(
          makeDoc({
            results: [
              { workflowId: 'billing', testId: 'B1', layer: 'browser-e2e', gitSha: SHA_OK, result: 'passed', executionMode: 'real-ui' },
              { workflowId: 'hague', testId: 'H1', layer: 'runtime', gitSha: SHA_OK, result: 'passed' },
            ],
          }),
        ),
      )

      const rSkip = spawnSync(process.execPath, [MERGE_SCRIPT, '--sha', SHA_OK, '--run-id', 'run-100', '--out', outFile, skippedFile])
      expect(rSkip.status).toBe(1)

      const rBad = spawnSync(process.execPath, [MERGE_SCRIPT, '--sha', SHA_OK, '--run-id', 'run-100', '--out', outFile, badJsonFile])
      expect(rBad.status).toBe(1)

      // Missing hague browser-e2e MUST fail CLI
      const rMissBrowser = spawnSync(process.execPath, [
        MERGE_SCRIPT,
        '--sha',
        SHA_OK,
        '--run-id',
        'run-100',
        '--required-workflows-from-catalog',
        catalogFile,
        '--required-browser-workflows',
        'billing,hague',
        '--out',
        outFile,
        goodFile,
      ])
      expect(rMissBrowser.status).toBe(1)

      // Satisfying catalog + required browser workflow exits 0
      const rOk = spawnSync(process.execPath, [
        MERGE_SCRIPT,
        '--sha',
        SHA_OK,
        '--run-id',
        'run-100',
        '--required-workflows-from-catalog',
        catalogFile,
        '--required-browser-workflows',
        'billing',
        '--enforce-allowed-jobs',
        '--out',
        outFile,
        goodFile,
      ])
      expect(rOk.status).toBe(0)

      // Missing required scenario MUST fail CLI (R806.4)
      const rMissScenario = spawnSync(process.execPath, [
        MERGE_SCRIPT,
        '--sha',
        SHA_OK,
        '--run-id',
        'run-100',
        '--required-workflows-from-catalog',
        catalogFile,
        '--required-browser-workflows',
        'billing',
        '--required-scenarios',
        'E2E-CATALOG-RECOVERY,E2E-QIHU360-TRANSFER-UI',
        '--enforce-allowed-jobs',
        '--out',
        outFile,
        goodFile,
      ])
      expect(rMissScenario.status).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const verifierPath = resolve(import.meta.dirname, '../../../scripts/ci/verify-phase12-2-evidence.mjs')
const TEST_SHA = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef'

function runVerifier(dir: string, mode: string, sha = TEST_SHA): { ok: boolean; output: string } {
  try {
    const out = execFileSync(process.execPath, [verifierPath, '--mode', mode, '--dir', dir, '--sha', sha], {
      encoding: 'utf8',
      stdio: 'pipe',
    })
    return { ok: true, output: out }
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string }
    return { ok: false, output: `${e.stdout ?? ''}${e.stderr ?? ''}` }
  }
}

function writeValidCiSet(dir: string): void {
  const mk = (name: string, obj: Record<string, unknown>) =>
    writeFileSync(join(dir, name), `${JSON.stringify(obj, null, 2)}\n`, 'utf8')
  mk('01-environment.json', { schemaVersion: 2, gitSha: TEST_SHA, assertionCount: 1, skipped: 0, passed: true, actual: { os: 'linux' } })
  mk('05-metric-parity.json', {
    schemaVersion: 2,
    gitSha: TEST_SHA,
    assertionCount: 10,
    skipped: 0,
    passed: true,
    actual: { negativeControlCaughtDrift: true, sqlVsLegacyMismatches: [], sqlVsGroundTruthMismatches: [] },
  })
  mk('11-window-capacity.json', { schemaVersion: 2, gitSha: TEST_SHA, assertionCount: 2, skipped: 0, passed: true, actual: { dailyEvents: 100 } })
  const pytestNames = [
    '12-sync-ack-commit.json',
    '13-dynamic-window-policy.json',
    '14-retry-origin.json',
    '15-data-quality-layers.json',
    '16-history-inspection.json',
    '17-retention-dry-run.json',
    '18-business-accounting-audit.json',
    '19-ops-alerts.json',
    '20-fault-injection.json',
    '21-backup-restore.json',
    '23-dynamic-workflows.json',
  ]
  pytestNames.forEach((n, i) => {
    mk(n, {
      schemaVersion: 2,
      gitSha: TEST_SHA,
      assertionCount: 1,
      skipped: 0,
      passed: true,
      actual: { passedTests: 1, failedTests: 0, tests: [`tests/test_unique_${i}.py::test_case_${i}`] },
    })
  })
  mk('24-field-validation-status.json', {
    schemaVersion: 2,
    gitSha: TEST_SHA,
    assertionCount: 0,
    skipped: 0,
    passed: null,
    fieldVerified: false,
    status: 'PENDING_FIELD',
    actual: { physicalDevicesObserved: 0, naturalWindowVerified: false },
  })
}

describe('Phase 12.2 evidence verifier negative controls', () => {
  it('accepts valid CI artifact set and rejects missing SHA, empty actual, duplicate tests, dishonest PENDING_FIELD, and missed PG targets', () => {
    const dir = mkdtempSync(join(tmpdir(), 'p122-gate-'))
    try {
      writeValidCiSet(dir)
      expect(runVerifier(dir, 'ci').ok).toBe(true)

      // 1. Missing gitSha must fail
      writeFileSync(
        join(dir, '12-sync-ack-commit.json'),
        JSON.stringify({ schemaVersion: 2, assertionCount: 1, skipped: 0, passed: true, actual: { passedTests: 1, failedTests: 0, tests: ['t1'] } })
      )
      expect(runVerifier(dir, 'ci').ok).toBe(false)

      // 2. Empty actual: {} must fail
      writeValidCiSet(dir)
      writeFileSync(
        join(dir, '12-sync-ack-commit.json'),
        JSON.stringify({ schemaVersion: 2, gitSha: TEST_SHA, assertionCount: 1, skipped: 0, passed: true, actual: {} })
      )
      expect(runVerifier(dir, 'ci').ok).toBe(false)

      // 3. Duplicate actual.tests copied across 12 and 13 must fail
      writeValidCiSet(dir)
      const dupPayload = { schemaVersion: 2, gitSha: TEST_SHA, assertionCount: 1, skipped: 0, passed: true, actual: { passedTests: 1, failedTests: 0, tests: ['same::test'] } }
      writeFileSync(join(dir, '12-sync-ack-commit.json'), JSON.stringify(dupPayload))
      writeFileSync(join(dir, '13-dynamic-window-policy.json'), JSON.stringify(dupPayload))
      expect(runVerifier(dir, 'ci').ok).toBe(false)

      // 4. Dishonest PENDING_FIELD with passed: true must fail
      writeValidCiSet(dir)
      writeFileSync(
        join(dir, '24-field-validation-status.json'),
        JSON.stringify({ schemaVersion: 2, gitSha: TEST_SHA, skipped: 0, passed: true, status: 'PENDING_FIELD', actual: { physicalDevicesObserved: 0, naturalWindowVerified: false } })
      )
      expect(runVerifier(dir, 'ci').ok).toBe(false)

      // 5. PG scale with targetsMet < targetsTotal must fail
      writeFileSync(
        join(dir, '07-postgres-scale.json'),
        JSON.stringify({ schemaVersion: 2, gitSha: TEST_SHA, assertionCount: 7, skipped: 0, passed: false, status: 'PARTIAL', actual: { targetsMet: 4, targetsTotal: 7, endpoints: {} } })
      )
      expect(runVerifier(dir, 'pg-scale').ok).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

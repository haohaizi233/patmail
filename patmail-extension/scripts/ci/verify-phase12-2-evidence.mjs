/**
 * Strict fail-closed Phase 12.2 evidence verifier for CI and local acceptance gates.
 *
 * Modes:
 *   --mode ci       : Tier-1 CI artifact set (SQLite isolated checks)
 *   --mode pg-scale : Tier-2 PostgreSQL Enterprise scale benchmark gate
 *   --mode full     : Full local acceptance set (Tier-1 + Tier-2 + baselines)
 *
 * Guarantees:
 *   - Mandatory valid gitSha (rejects missing, "unknown", "local", or mismatch with --sha / EXPECTED_SHA)
 *   - Rejects empty `actual: {}`
 *   - Rejects duplicate `actual.tests` signatures copied across distinct pytest artifacts
 *   - Enforces negative-control verification in 05-metric-parity.json
 *   - Enforces targetsMet === targetsTotal and samples >= 30 in 07-postgres-scale.json
 *   - Enforces honest PENDING_FIELD state (passed !== true) in 24-field-validation-status.json
 */
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const args = process.argv.slice(2)
const dirIdx = args.indexOf('--dir')
const shaIdx = args.indexOf('--sha')
const modeIdx = args.indexOf('--mode')
const mode = modeIdx >= 0 ? args[modeIdx + 1] : 'full'
const evidenceDir = resolve(dirIdx >= 0 ? args[dirIdx + 1] : 'artifacts/observability/phase12-2')
const expectedSha = (shaIdx >= 0 ? args[shaIdx + 1] : process.env.EXPECTED_SHA || '').trim()

const ciRequired = [
  '01-environment.json',
  '05-metric-parity.json',
  '11-window-capacity.json',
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
  '24-field-validation-status.json',
]

const pytestArtifacts = new Set([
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
])

const pgScaleRequired = ['07-postgres-scale.json']

const fullExtra = [
  '02-query-baseline-before.json',
  '03-query-baseline-after.json',
  '04-query-plan-report.json',
  '07-postgres-scale.json',
  '08-concurrent-queries.json',
  '09-ingestion-throughput.json',
  '10-mixed-workload.json',
]

const requiredArtifacts =
  mode === 'ci' ? ciRequired : mode === 'pg-scale' ? pgScaleRequired : [...ciRequired, ...fullExtra]
const baselineArtifacts = new Set(['02-query-baseline-before.json', '03-query-baseline-after.json'])
const invalidShas = new Set(['', 'unknown', 'local', 'none', 'null'])

let verified = 0
const errors = []
const seenTestSigs = new Map()

for (const name of requiredArtifacts) {
  const fullPath = resolve(evidenceDir, name)
  if (!existsSync(fullPath)) {
    errors.push(`Missing required Phase 12.2 artifact: ${name}`)
    continue
  }
  let doc
  try {
    doc = JSON.parse(readFileSync(fullPath, 'utf8'))
  } catch (err) {
    errors.push(`Invalid JSON in ${name}: ${err instanceof Error ? err.message : String(err)}`)
    continue
  }
  if (typeof doc.schemaVersion !== 'number' || doc.schemaVersion < 1) {
    errors.push(`Invalid schemaVersion in ${name}`)
  }
  // Mandatory gitSha validation
  const docSha = typeof doc.gitSha === 'string' ? doc.gitSha.trim() : ''
  if (invalidShas.has(docSha.toLowerCase())) {
    errors.push(`Missing or placeholder gitSha in ${name}: ${JSON.stringify(doc.gitSha)}`)
  } else if (expectedSha && docSha !== expectedSha) {
    errors.push(`SHA mismatch in ${name}: got=${docSha} expected=${expectedSha}`)
  }
  if (!doc.actual || typeof doc.actual !== 'object' || Array.isArray(doc.actual) || Object.keys(doc.actual).length === 0) {
    errors.push(`Missing or empty actual object in ${name}`)
  }
  if (doc.skipped !== 0) {
    errors.push(`Skipped checks found in ${name}: ${doc.skipped}`)
  }

  if (name === '24-field-validation-status.json') {
    if (doc.status === 'PENDING_FIELD') {
      if (doc.passed === true || doc.fieldVerified === true || doc.actual?.naturalWindowVerified === true) {
        errors.push(`Honesty violation in ${name}: PENDING_FIELD must NOT report passed=true or verified=true`)
      }
    } else if (doc.status === 'PASS') {
      if (doc.passed !== true || !(doc.actual?.physicalDevicesObserved > 0) || doc.actual?.naturalWindowVerified !== true) {
        errors.push(`Invalid PASS claim in ${name}: requires physicalDevicesObserved > 0 and naturalWindowVerified === true`)
      }
    } else {
      errors.push(`Unexpected field validation status in ${name}: ${doc.status}`)
    }
    verified += 1
    continue
  }

  if (typeof doc.assertionCount !== 'number' || doc.assertionCount <= 0) {
    errors.push(`Missing positive assertionCount in ${name}`)
  }
  if (baselineArtifacts.has(name)) {
    if (!['PASS', 'PARTIAL', 'FAIL'].includes(doc.status)) {
      errors.push(`Invalid baseline status in ${name}: ${doc.status}`)
    }
  } else if (doc.passed !== true) {
    errors.push(`Artifact did not pass: ${name} (status=${doc.status})`)
  }

  if (name === '05-metric-parity.json') {
    if (doc.actual?.negativeControlCaughtDrift !== true) {
      errors.push(`Negative control missing or failed in ${name}`)
    }
    if (
      Array.isArray(doc.actual?.sqlVsLegacyMismatches) && doc.actual.sqlVsLegacyMismatches.length > 0
    ) {
      errors.push(`SQL vs legacy mismatches in ${name}: ${doc.actual.sqlVsLegacyMismatches.length}`)
    }
    if (
      Array.isArray(doc.actual?.sqlVsGroundTruthMismatches) && doc.actual.sqlVsGroundTruthMismatches.length > 0
    ) {
      errors.push(`SQL vs ground truth mismatches in ${name}: ${doc.actual.sqlVsGroundTruthMismatches.length}`)
    }
  }

  if (name === '07-postgres-scale.json') {
    const met = doc.actual?.targetsMet
    const total = doc.actual?.targetsTotal
    if (typeof met !== 'number' || typeof total !== 'number' || total < 7 || met !== total) {
      errors.push(`PG scale benchmark targets not met in ${name}: targetsMet=${met}/${total}`)
    }
    const eps = doc.actual?.endpoints
    if (!eps || typeof eps !== 'object' || Object.keys(eps).length < 7) {
      errors.push(`PG scale benchmark missing endpoints in ${name}`)
    } else {
      for (const [epName, ep] of Object.entries(eps)) {
        if (typeof ep?.samples !== 'number' || ep.samples < 30) {
          errors.push(`PG scale endpoint ${epName} has insufficient samples: ${ep?.samples} (<30)`)
        }
      }
    }
  }

  if (pytestArtifacts.has(name)) {
    const tests = doc.actual?.tests
    if (!Array.isArray(tests) || tests.length === 0) {
      errors.push(`Missing actual.tests list in ${name}`)
    } else {
      const sig = [...tests].sort().join('|')
      if (seenTestSigs.has(sig)) {
        errors.push(`Duplicate test suite copied across artifacts: ${name} shares exact tests with ${seenTestSigs.get(sig)}`)
      } else {
        seenTestSigs.set(sig, name)
      }
    }
    if (typeof doc.actual?.passedTests !== 'number' || doc.actual.passedTests <= 0 || doc.actual.failedTests !== 0) {
      errors.push(`Invalid pytest counts in ${name}: passed=${doc.actual?.passedTests} failed=${doc.actual?.failedTests}`)
    }
  }

  verified += 1
}

if (errors.length > 0) {
  console.error('[phase12-2-evidence] FAIL:')
  for (const e of errors) console.error('  -', e)
  process.exit(1)
}

console.log(`[phase12-2-evidence] Verified ${verified}/${requiredArtifacts.length} artifacts (mode=${mode}) in ${evidenceDir}`)

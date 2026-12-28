/**
 * Strict Phase 12.2 evidence verifier for CI and local acceptance gates.
 * Supports:
 *   --mode ci   : Tier-1 CI artifact verification
 *   --mode full : full local acceptance verification (default)
 * Enforces valid schemaVersion, positive assertionCount, skipped === 0,
 * matching gitSha (when --sha / EXPECTED_SHA is provided), and honest
 * PENDING_FIELD status for physical employee lunch window validation.
 */
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const args = process.argv.slice(2)
const dirIdx = args.indexOf('--dir')
const shaIdx = args.indexOf('--sha')
const modeIdx = args.indexOf('--mode')
const mode = modeIdx >= 0 ? args[modeIdx + 1] : 'full'
const evidenceDir = resolve(dirIdx >= 0 ? args[dirIdx + 1] : 'artifacts/observability/phase12-2')
const expectedSha = shaIdx >= 0 ? args[shaIdx + 1] : process.env.EXPECTED_SHA || ''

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

const fullExtra = [
  '02-query-baseline-before.json',
  '03-query-baseline-after.json',
  '04-query-plan-report.json',
  '07-postgres-scale.json',
  '08-concurrent-queries.json',
  '09-ingestion-throughput.json',
  '10-mixed-workload.json',
]

const baselineArtifacts = new Set(['02-query-baseline-before.json', '03-query-baseline-after.json'])
const requiredArtifacts = mode === 'ci' ? ciRequired : [...ciRequired, ...fullExtra]

let verified = 0
const errors = []

for (const name of requiredArtifacts) {
  const fullPath = resolve(evidenceDir, name)
  if (!existsSync(fullPath)) {
    errors.push(`Missing required Phase 12.2 artifact: ${name}`)
    continue
  }
  const doc = JSON.parse(readFileSync(fullPath, 'utf8'))
  if (typeof doc.schemaVersion !== 'number' || doc.schemaVersion < 1) {
    errors.push(`Invalid schemaVersion in ${name}`)
  }
  if (typeof doc.assertionCount !== 'number' || doc.assertionCount <= 0) {
    errors.push(`Missing positive assertionCount in ${name}`)
  }
  if (doc.skipped !== 0) {
    errors.push(`Skipped checks found in ${name}: ${doc.skipped}`)
  }
  if (!doc.actual || typeof doc.actual !== 'object') {
    errors.push(`Missing actual evidence object in ${name}`)
  }
  if (baselineArtifacts.has(name)) {
    if (!['PASS', 'PARTIAL', 'FAIL'].includes(doc.status)) {
      errors.push(`Invalid baseline status in ${name}: ${doc.status}`)
    }
  } else if (doc.passed !== true) {
    errors.push(`Artifact did not pass: ${name} (status=${doc.status})`)
  }
  if (expectedSha && doc.gitSha && doc.gitSha !== expectedSha) {
    errors.push(`SHA mismatch in ${name}: got=${doc.gitSha} expected=${expectedSha}`)
  }
  if (name === '24-field-validation-status.json' && doc.status !== 'PENDING_FIELD' && doc.status !== 'PASS') {
    errors.push(`Unexpected field validation status in ${name}: ${doc.status}`)
  }
  verified += 1
}

if (errors.length > 0) {
  console.error('[phase12-2-evidence] FAIL:')
  for (const e of errors) console.error('  -', e)
  process.exit(1)
}

console.log(`[phase12-2-evidence] Verified ${verified}/${requiredArtifacts.length} artifacts (mode=${mode}) in ${evidenceDir}`)

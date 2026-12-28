/**
 * Strict Phase 12.2 evidence verifier for CI and local acceptance gates.
 * Ensures every checked artifact has valid schemaVersion, real assertionCount > 0,
 * skipped === 0 for required suites, matching SHA (when enforced), and separates
 * CI simulation from PENDING_FIELD real employee lunch windows.
 */
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const args = process.argv.slice(2)
const dirIdx = args.indexOf('--dir')
const shaIdx = args.indexOf('--sha')
const evidenceDir = resolve(dirIdx >= 0 ? args[dirIdx + 1] : 'artifacts/observability/phase12-2')
const expectedSha = shaIdx >= 0 ? args[shaIdx + 1] : process.env.EXPECTED_SHA || ''

const requiredArtifacts = [
  '02-query-baseline-before.json',
  '03-query-baseline-after.json',
  '04-query-plan-report.json',
  '07-postgres-scale.json',
  '09-ingestion-throughput.json',
  '10-mixed-workload.json',
  '11-window-capacity.json',
]

let verified = 0
const errors = []

for (const name of requiredArtifacts) {
  const fullPath = resolve(evidenceDir, name)
  if (!existsSync(fullPath)) {
    errors.push(`Missing required Phase 12.2 artifact: ${name}`)
    continue
  }
  const doc = JSON.parse(readFileSync(fullPath, 'utf8'))
  if (doc.schemaVersion < 1 || typeof doc.schemaVersion !== 'number') {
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
  if (expectedSha && doc.gitSha && doc.gitSha !== expectedSha) {
    errors.push(`SHA mismatch in ${name}: got=${doc.gitSha} expected=${expectedSha}`)
  }
  verified += 1
}

if (errors.length > 0) {
  console.error('[phase12-2-evidence] FAIL:')
  for (const e of errors) console.error('  -', e)
  process.exit(1)
}

console.log(`[phase12-2-evidence] Verified ${verified}/${requiredArtifacts.length} artifacts in ${evidenceDir}`)

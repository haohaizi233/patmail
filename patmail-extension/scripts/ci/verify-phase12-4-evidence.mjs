import fs from 'node:fs'
import path from 'node:path'

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith('--')) {
      const k = argv[i].slice(2)
      out[k] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true'
    }
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
const dir = args.dir
const expectedSha = args.sha
if (!dir || !expectedSha) {
  console.error('Usage: node verify-phase12-4-evidence.mjs --dir <artifacts/observability/phase12-4> --sha <git-sha>')
  process.exit(2)
}

const requiredFiles = [
  'unit/unit-summary.json',
  'integration/integration-summary.json',
  'browser/phase12-4-browser-e2e.json',
  'scale/remote-sync-capacity.json',
  'rollback/rollback-summary.json',
  'field/natural-lunch-status.json',
]

let checked = 0
for (const rel of requiredFiles) {
  const full = path.join(dir, rel)
  if (!fs.existsSync(full)) {
    throw new Error(`Missing Phase 12.4 evidence file: ${rel}`)
  }
  const doc = JSON.parse(fs.readFileSync(full, 'utf8'))
  if (doc.gitSha !== expectedSha) {
    throw new Error(`SHA mismatch in ${rel}: got=${doc.gitSha} expected=${expectedSha}`)
  }
  if (rel.startsWith('field/')) {
    if (!['PASS', 'PENDING_FIELD', 'BLOCKED'].includes(doc.status)) {
      throw new Error(`Invalid field status in ${rel}: ${doc.status}`)
    }
  } else if (doc.passed !== true) {
    throw new Error(`Evidence file did not pass: ${rel}`)
  }
  if (!doc.actual || typeof doc.actual !== 'object' || Object.keys(doc.actual).length === 0) {
    throw new Error(`Empty actual object in ${rel}`)
  }
  if (typeof doc.assertionCount !== 'number' || doc.assertionCount < 0) {
    throw new Error(`Missing assertionCount in ${rel}`)
  }
  if (doc.clockMode === 'FIELD' && doc.isLabSimulation === true) {
    throw new Error(`LAB simulation masquerading as FIELD in ${rel}`)
  }
  if (rel === 'browser/phase12-4-browser-e2e.json') {
    if (doc.actual.realExtensionLoaded !== true || doc.actual.realServiceWorkerClaimed !== true) {
      throw new Error('Browser E2E must load real MV3 extension and claim via real Service Worker')
    }
    if (doc.actual.busyClaimRequests !== 0) {
      throw new Error(`Expected 0 busy claim requests, got ${doc.actual.busyClaimRequests}`)
    }
    if (doc.actual.demo3ZeroAcceptedRejected !== 'server_batch_zero_accepted') {
      throw new Error(`Demo 3 must fail with server_batch_zero_accepted, got ${doc.actual.demo3ZeroAcceptedRejected}`)
    }
  }
  checked += 1
}

console.log(`Verified ${checked} Phase 12.4 layered evidence artifact(s) for SHA ${expectedSha.slice(0, 8)}`)

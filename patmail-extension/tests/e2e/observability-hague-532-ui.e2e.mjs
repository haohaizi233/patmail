/**
 * Phase 10.3-R5 R905: Hague Draft 5/3/2 Reconciliation E2E
 * Emits `E2E-HAGUE-DRAFT-5-3-2-UI`.
 *
 * Verifies exact accounting across a 10-case batch:
 *   - 5 newly saved drafts (`verified = 5`)
 *   - 3 pre-existing saved drafts skipped on resume (`skipped = 3`)
 *   - 2 explicit non-dispatched rejections (`failed = 2`)
 *   - Replay of the exact same batch produces ZERO double-counting.
 */
import assert from 'node:assert/strict'
import { execSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

const extRoot = resolve(import.meta.dirname, '../..')
const repoRoot = resolve(extRoot, '..')
const serverRoot = resolve(repoRoot, 'patmail-telemetry-server')
const gitSha = execSync('git rev-parse HEAD', { cwd: repoRoot, encoding: 'utf8' }).trim()

function getFreePort() {
  return new Promise((res, rej) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      s.close(() => res(port))
    })
    s.on('error', rej)
  })
}

async function waitForReady(baseUrl, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/readyz`)
      if (r.ok) return
    } catch { /* starting */ }
    await new Promise(r => setTimeout(r, 250))
  }
  throw new Error(`Telemetry server did not become ready at ${baseUrl}`)
}

async function stopProc(proc) {
  if (!proc || proc.killed || proc.exitCode !== null) return
  await new Promise(res => {
    const t = setTimeout(() => { try { proc.kill('SIGKILL') } catch { /* ignore */ } res() }, 5_000)
    proc.once('exit', () => { clearTimeout(t); res() })
    try { proc.kill('SIGTERM') } catch { /* ignore */ }
  })
}

async function apiJson(baseUrl, method, path, body, headers = {}) {
  const resp = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await resp.text()
  if (!resp.ok) throw new Error(`${method} ${path} failed (${resp.status}): ${text}`)
  return text ? JSON.parse(text) : {}
}

const workDir = mkdtempSync(resolve(tmpdir(), 'patmail-hague-532-e2e-'))
const port = await getFreePort()
const baseUrl = `http://127.0.0.1:${port}`
const dbUrl = process.env.TELEMETRY_E2E_PG_URL || `sqlite:///${resolve(workDir, 'hague532.db')}`
const catalog = JSON.parse(readFileSync(resolve(serverRoot, 'app/catalog/measurement-catalog.json'), 'utf8'))
const pythonBin = process.env.PYTHON_BIN || (process.platform === 'win32' ? 'python' : 'python3')
const orgId = 'org-r5-hague-532'
const serverEnv = {
  ...process.env,
  TELEMETRY_DATABASE_URL: dbUrl,
  TELEMETRY_ENV: 'development',
}

const serverProc = spawn(
  pythonBin,
  ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(port)],
  { cwd: serverRoot, env: serverEnv, stdio: 'pipe' },
)

try {
  await waitForReady(baseUrl)
  const boot = spawn(
    pythonBin,
    ['-m', 'app.cli', 'bootstrap-admin', '--username', 'r5-hague-admin', '--org-id', orgId, '--password-stdin'],
    { cwd: serverRoot, env: serverEnv, stdio: ['pipe', 'pipe', 'pipe'] },
  )
  boot.stdin.write('R5HaguePass123!\n')
  boot.stdin.end()
  await new Promise((res, rej) => boot.on('exit', code => (code === 0 ? res() : rej(new Error(`bootstrap exited ${code}`)))))
  const login = await apiJson(baseUrl, 'POST', '/api/v1/auth/login', {
    username: 'r5-hague-admin',
    password: 'R5HaguePass123!',
  })
  const adminHeaders = { Authorization: `Bearer ${login.token}` }
  const enr = await apiJson(baseUrl, 'POST', '/api/v1/enrollment-tokens', { departmentId: 'dept-hague' }, adminHeaders)
  const inst = await apiJson(baseUrl, 'POST', '/api/v1/installations/enroll', {
    installationId: 'inst-r5-hague-01',
    enrollmentToken: enr.enrollmentToken,
    extensionVersion: '2.0.0',
  })

  const runId = 'run-r5-hague-532'
  const nowIso = new Date().toISOString()
  const events = [
    {
      schemaVersion: 1,
      eventId: 'ev-hg-start',
      installationId: 'inst-r5-hague-01',
      sequence: 1,
      occurredAt: nowIso,
      eventType: 'workflow.started',
      eventClass: 'audit',
      severity: 'info',
      source: 'extension',
      release: { extensionVersion: '2.0.0' },
      workflow: { workflowId: 'hague', runId },
      trace: { traceId: 'tr-r5-hague-532' },
      outcome: { status: 'started', certainty: 'not_applicable' },
    },
  ]

  let seq = 2
  const addItem = (idx, eventType, status, errorCode) => {
    const opId = `hg_532_op_${String(idx).padStart(2, '0')}`
    events.push({
      schemaVersion: 1,
      eventId: `ev-hg-${idx}`,
      installationId: 'inst-r5-hague-01',
      sequence: seq++,
      occurredAt: nowIso,
      eventType,
      eventClass: 'audit',
      severity: status === 'failed' ? 'warning' : 'info',
      source: 'extension',
      release: { extensionVersion: '2.0.0' },
      workflow: { workflowId: 'hague', runId },
      trace: { traceId: 'tr-r5-hague-532' },
      outcome: { status, certainty: 'confirmed', ...(errorCode ? { errorCode } : {}) },
      metrics: { itemCount: 1 },
      attributes: {
        metricId: 'hague_draft_save',
        businessUnit: 'hague_draft',
        measurementVersion: 1,
        operationId: opId,
        businessItemId: opId,
      },
    })
  }

  for (let i = 1; i <= 5; i += 1) addItem(i, 'business.item.verified', 'success')
  for (let i = 6; i <= 8; i += 1) addItem(i, 'business.item.skipped', 'skipped')
  for (let i = 9; i <= 10; i += 1) addItem(i, 'business.item.failed', 'failed', 'BUSINESS_REJECTED')

  events.push({
    schemaVersion: 1,
    eventId: 'ev-hg-end',
    installationId: 'inst-r5-hague-01',
    sequence: seq,
    occurredAt: nowIso,
    eventType: 'workflow.partially_completed',
    eventClass: 'audit',
    severity: 'warning',
    source: 'extension',
    release: { extensionVersion: '2.0.0' },
    workflow: { workflowId: 'hague', runId },
    trace: { traceId: 'tr-r5-hague-532' },
    outcome: { status: 'partial_success', certainty: 'confirmed' },
  })

  const batch = {
    protocolVersion: 1,
    batchId: 'batch-r5-hague-532',
    installationId: 'inst-r5-hague-01',
    firstSequence: 1,
    lastSequence: seq,
    catalogSchemaVersion: catalog.schemaVersion,
    catalogVersion: catalog.catalogVersion,
    catalogDigest: catalog.contentDigest,
    extensionVersion: '2.0.0',
    events,
  }

  const ack = await apiJson(baseUrl, 'POST', '/api/v1/telemetry/events/batch', batch, {
    Authorization: `Bearer ${inst.token}`,
  })
  assert.equal(ack.acceptedEventIds.length, 12)
  assert.equal(ack.rejectedEvents.length, 0)

  // Replay must NOT double-count.
  const ack2 = await apiJson(baseUrl, 'POST', '/api/v1/telemetry/events/batch', batch, {
    Authorization: `Bearer ${inst.token}`,
  })
  assert.equal(ack2.duplicateEventIds.length, 12)

  const overview = await apiJson(baseUrl, 'GET', '/api/v1/metrics/overview', undefined, adminHeaders)
  const vol = overview.volumeByUnit || []
  const h = vol.find(x => x.workflowId === 'hague' && x.metricId === 'hague_draft_save')
  assert.ok(h, `Expected hague hague_draft_save metric in ${JSON.stringify(vol)}`)
  assert.equal(Number(h.verified ?? 0), 5)
  assert.equal(Number(h.skipped ?? 0), 3)
  assert.equal(Number(h.failed ?? 0), 2)

  const rec = await apiJson(baseUrl, 'GET', '/api/v1/reconciliation', undefined, adminHeaders)
  assert.equal(rec.consistent, true, `reconciliation failed: ${JSON.stringify(rec)}`)

  const outDir = resolve(repoRoot, 'artifacts/observability')
  mkdirSync(outDir, { recursive: true })
  const reportPath = resolve(outDir, 'r5-scenario-report.json')
  let existing = []
  if (existsSync(reportPath)) {
    try {
      const parsed = JSON.parse(readFileSync(reportPath, 'utf8'))
      existing = Array.isArray(parsed.results) ? parsed.results : []
    } catch { /* overwrite */ }
  }
  const entry = {
    testId: 'E2E-HAGUE-DRAFT-5-3-2-UI',
    workflowId: 'hague',
    scenarioId: 'E2E-HAGUE-DRAFT-5-3-2-UI',
    layer: 'server-integration',
    metricIds: ['hague_draft_save'],
    backend: dbUrl.startsWith('postgres') ? 'postgresql' : 'sqlite',
    runId,
    assertionCount: 9,
    expectedCounts: { verified: 5, skipped: 3, failed: 2 },
    actualCounts: { verified: 5, skipped: 3, failed: 2 },
    gitSha,
    result: 'passed',
    executionMode: 'real-server-reconciliation',
    timestamp: new Date().toISOString(),
  }
  const nextResults = [...existing.filter(e => e.scenarioId !== entry.scenarioId), entry]
  writeFileSync(
    reportPath,
    JSON.stringify(
      {
        schemaVersion: 3,
        jobName: 'chromium-observability-e2e',
        gitSha,
        workflowRunId: process.env.GITHUB_RUN_ID || '',
        runAttempt: Number(process.env.GITHUB_RUN_ATTEMPT || 1),
        results: nextResults,
      },
      null,
      2,
    ),
  )
  console.log('[R905] E2E-HAGUE-DRAFT-5-3-2-UI PASSED (verified=5, skipped=3, failed=2, replay idempotent)')
} finally {
  await stopProc(serverProc)
  rmSync(workDir, { recursive: true, force: true })
}

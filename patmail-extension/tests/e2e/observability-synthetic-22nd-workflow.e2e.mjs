/**
 * Phase 10.3-R5.2B B4: Synthetic 22nd Workflow Full Browser E2E
 * Emits `E2E-SYNTHETIC-22ND-WORKFLOW` with `layer: 'browser-e2e'`.
 *
 * Proves that a brand-new 22nd workflow activated dynamically in the live FastAPI
 * catalog flows end-to-end through a real Chromium MV3 extension runtime ->
 * IndexedDB -> Scheduler -> FastAPI -> PostgreSQL/SQLite -> Overview + Reconciliation
 * WITHOUT modifying the production `measurement-catalog.json` or public server code.
 */
import assert from 'node:assert/strict'
import { execSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { extensionWorker, launchExtensionContext } from './support/browser.mjs'
import { distDir } from './support/paths.mjs'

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

async function apiJson(baseUrl, method, path, body, token) {
  const headers = { 'Content-Type': 'application/json' }
  if (token) headers.Authorization = `Bearer ${token}`
  const resp = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await resp.text()
  if (!resp.ok) throw new Error(`${method} ${path} failed (${resp.status}): ${text}`)
  return text ? JSON.parse(text) : {}
}

function canonicalJson(val) {
  if (val === null || typeof val !== 'object') return JSON.stringify(val)
  if (Array.isArray(val)) return `[${val.map(canonicalJson).join(',')}]`
  const keys = Object.keys(val).sort()
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(val[k])}`).join(',')}}`
}

function computeCatalogDigest(catalog) {
  const core = {
    schemaVersion: catalog.schemaVersion,
    catalogVersion: catalog.catalogVersion,
    workflows: catalog.workflows,
    metrics: catalog.metrics,
    compatibility: catalog.compatibility,
  }
  if (catalog.schemaVersion === 1 && 'sourceRevision' in catalog) {
    core.sourceRevision = catalog.sourceRevision
  }
  return createHash('sha256').update(canonicalJson(core), 'utf8').digest('hex')
}

const prodCatalogPath = resolve(serverRoot, 'app/catalog/measurement-catalog.json')
const prodRaw = readFileSync(prodCatalogPath, 'utf8')
assert.ok(!prodRaw.includes('synthetic-observability-workflow'), 'production catalog must stay clean')
const prodCatalog = JSON.parse(prodRaw)

const candCatalog = structuredClone(prodCatalog)
candCatalog.schemaVersion = 2
candCatalog.catalogVersion = '10.3r52b-synthetic-22'
candCatalog.workflows.push({
  workflowId: 'synthetic-observability-workflow',
  categoryId: 'synthetic',
  workflowVersion: '1.0.0',
  measurementProfile: 'explicit_item_verified',
  primaryMetricId: 'synthetic_records_processed',
  metrics: [
    {
      metricId: 'synthetic_records_processed',
      unit: 'synthetic_record',
      measurementVersion: 1,
      aggregation: 'sum',
      confirmation: 'immediate',
    },
  ],
})
candCatalog.contentDigest = computeCatalogDigest(candCatalog)

const workDir = mkdtempSync(resolve(tmpdir(), 'patmail-synth-22-e2e-'))
const userDataDir = resolve(workDir, 'profile')
mkdirSync(join(userDataDir, 'Default'), { recursive: true })
const port = await getFreePort()
const baseUrl = `http://127.0.0.1:${port}`
const dbUrl = process.env.TELEMETRY_DATABASE_URL || process.env.TELEMETRY_E2E_PG_URL || `sqlite:///${resolve(workDir, 'synth22.db')}`
const backend = dbUrl.startsWith('postgres') ? 'postgresql' : 'sqlite'
const pythonBin = process.env.PYTHON_BIN || process.env.PYTHON_CMD || (process.platform === 'win32' ? 'python' : 'python3')
const orgId = 'org-r52b-synth-22'
const serverEnv = {
  ...process.env,
  TELEMETRY_DATABASE_URL: dbUrl,
  TELEMETRY_ENV: 'development',
}

let serverProc = null
let context = null
try {
  serverProc = spawn(
    pythonBin,
    ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(port)],
    { cwd: serverRoot, env: serverEnv, stdio: 'pipe' },
  )
  await waitForReady(baseUrl)

  const boot = spawn(
    pythonBin,
    ['-m', 'app.cli', 'bootstrap-admin', '--username', 'synth22-admin', '--org-id', orgId, '--password-stdin'],
    { cwd: serverRoot, env: serverEnv, stdio: ['pipe', 'pipe', 'pipe'] },
  )
  boot.stdin.write('Synth22Pass123!\n')
  boot.stdin.end()
  await new Promise((res, rej) => boot.on('exit', code => (code === 0 ? res() : rej(new Error(`bootstrap exited ${code}`)))))

  const login = await apiJson(baseUrl, 'POST', '/api/v1/auth/login', {
    username: 'synth22-admin',
    password: 'Synth22Pass123!',
  })
  const adminToken = login.token

  // Activate 22-workflow catalog dynamically via official API
  const act = await apiJson(baseUrl, 'POST', '/api/v1/measurement-catalog/activate?expectedRevision=1', candCatalog, adminToken)
  assert.equal(act.ok, true)
  const liveCfg = await apiJson(baseUrl, 'GET', '/api/v1/telemetry/config')
  assert.equal(liveCfg.workflowCount, prodCatalog.workflows.length + 1)
  assert.equal(liveCfg.catalogDigest, candCatalog.contentDigest)

  const enr = await apiJson(baseUrl, 'POST', '/api/v1/enrollment-tokens', { departmentId: 'dept-synth-22' }, adminToken)

  // Launch real built MV3 extension in Chromium
  context = await launchExtensionContext(distDir, { viewport: { width: 1280, height: 900 }, userDataDir })
  const worker = await extensionWorker(context)
  const extId = new URL(worker.url()).host
  const app = await context.newPage()
  await app.goto(`chrome-extension://${extId}/app.html#/workflow`)
  await app.waitForTimeout(500)

  assert.equal(
    (await app.evaluate(({ serverBaseUrl }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'configure', serverBaseUrl, enabled: true }), { serverBaseUrl: baseUrl }))?.ok,
    true,
  )
  assert.equal(
    (await app.evaluate(({ serverBaseUrl, enrollmentToken }) => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'enroll', serverBaseUrl, enrollmentToken }), { serverBaseUrl: baseUrl, enrollmentToken: enr.enrollmentToken }))?.ok,
    true,
  )

  const runId = 'run-r52b-synth-22'
  // Emit through the extension's real background message handler -> sanitizer -> IndexedDB -> Scheduler
  const emitRes = await app.evaluate(
    async ({ rid }) => {
      const events = [
        {
          eventType: 'workflow.started',
          severity: 'info',
          source: 'extension',
          workflow: { workflowId: 'synthetic-observability-workflow', categoryId: 'synthetic', runId: rid },
          trace: { traceId: `trc-${rid}` },
          outcome: { status: 'started' },
        },
        {
          eventType: 'business.item.verified',
          severity: 'info',
          source: 'extension',
          workflow: { workflowId: 'synthetic-observability-workflow', categoryId: 'synthetic', runId: rid },
          trace: { traceId: `trc-${rid}` },
          outcome: { status: 'success', certainty: 'confirmed' },
          metrics: { itemCount: 3 },
          attributes: {
            metricId: 'synthetic_records_processed',
            businessUnit: 'synthetic_record',
            measurementVersion: 1,
            operationId: 'synth_op_01',
            businessItemId: 'synth_op_01',
          },
        },
        {
          eventType: 'workflow.completed',
          severity: 'info',
          source: 'extension',
          workflow: { workflowId: 'synthetic-observability-workflow', categoryId: 'synthetic', runId: rid },
          trace: { traceId: `trc-${rid}` },
          outcome: { status: 'success', durationMs: 250 },
        },
      ]
      for (const ev of events) {
        const r = await chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'emit', event: ev })
        if (!r?.ok) return { ok: false, error: r }
      }
      return { ok: true }
    },
    { rid: runId },
  )
  assert.equal(emitRes?.ok, true, `synthetic emit failed: ${JSON.stringify(emitRes)}`)

  const syncRes = await app.evaluate(() => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'sync' }))
  assert.equal(syncRes?.ok, true, `sync failed: ${JSON.stringify(syncRes)}`)

  // Reclassify if quarantined under bundled 21-workflow identity, verifying server dynamically promotes
  await apiJson(baseUrl, 'POST', '/api/v1/measurements/reclassify', undefined, adminToken)

  const ov = await apiJson(baseUrl, 'GET', '/api/v1/metrics/overview', undefined, adminToken)
  const synthUnit = (ov.volumeByUnit || []).find(
    u => u.workflowId === 'synthetic-observability-workflow' && u.metricId === 'synthetic_records_processed',
  )
  assert.ok(synthUnit, `missing synthetic_records_processed in overview: ${JSON.stringify(ov.volumeByUnit)}`)
  assert.equal(synthUnit.verified, 3)

  const rec = await apiJson(baseUrl, 'GET', '/api/v1/reconciliation', undefined, adminToken)
  assert.equal(rec.consistent, true)

  // Write evidence entry into r5-scenario-report.json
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
  const synRunsResp = await apiJson(baseUrl, 'GET', '/api/v1/workflow-runs?workflowId=synthetic-observability-workflow&limit=50', undefined, adminToken)
  const synRunIds = (synRunsResp.items || []).map(r => String(r.runId || r.run_id || '')).filter(Boolean)
  const ovSyn = await apiJson(baseUrl, 'GET', '/api/v1/metrics/overview', undefined, adminToken)
  const synUnit = (ovSyn.volumeByUnit || []).find(u => u.workflowId === 'synthetic-observability-workflow' && u.metricId === 'synthetic_records_processed')
  const synActual = { verified: Number(synUnit?.verified ?? 0) }
  const synExpected = { verified: 3 }
  assert.deepEqual(synActual, synExpected)

  const entry = {
    testId: 'E2E-SYNTHETIC-22ND-WORKFLOW',
    workflowId: 'synthetic-observability-workflow',
    scenarioId: 'E2E-SYNTHETIC-22ND-WORKFLOW',
    layer: 'browser-e2e',
    metricIds: ['synthetic_records_processed'],
    backend,
    runId: synRunIds[0] || runId,
    runIds: synRunIds.length ? synRunIds : [runId],
    serverRuns: synRunIds.length ? synRunIds : [runId],
    assertionCount: 7,
    expectedCounts: synExpected,
    actualCounts: synActual,
    serverProjection: synActual,
    gitSha,
    result: 'passed',
    executionMode: 'real-chromium-extension-and-server',
    timestamp: new Date().toISOString(),
  }
  writeFileSync(
    reportPath,
    JSON.stringify(
      {
        schemaVersion: 3,
        jobName: 'chromium-observability-e2e',
        gitSha,
        workflowRunId: process.env.GITHUB_RUN_ID || '',
        runAttempt: Number(process.env.GITHUB_RUN_ATTEMPT || 1),
        results: [...existing.filter(e => e.scenarioId !== entry.scenarioId), entry],
      },
      null,
      2,
    ) + '\n',
    'utf8',
  )
  console.log(`[R5.2B B4] E2E-SYNTHETIC-22ND-WORKFLOW PASSED (backend=${backend}, workflowCount=${liveCfg.workflowCount}, verified=3)`)
} finally {
  if (context) await context.close().catch(() => undefined)
  if (serverProc) await stopProc(serverProc)
  rmSync(workDir, { recursive: true, force: true })
}

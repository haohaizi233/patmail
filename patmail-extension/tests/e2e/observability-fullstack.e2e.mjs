/**
 * Phase 10.2-R2 Strengthened Real Full-Stack Observability E2E (R308–R310)
 *
 * Uses:
 *   - Real built MV3 Chrome extension (`patmail-extension/dist`)
 *   - Real Playwright Chromium persistent context + real Service Worker + real chrome.storage.local + real IndexedDB
 *   - Real FastAPI `patmail-telemetry-server` subprocess (PostgreSQL 16/18 when TELEMETRY_DATABASE_URL is set, else isolated SQLite)
 *   - ZERO mocking of CollectionGate, TelemetryClient, IndexedDB, TelemetrySyncScheduler, or FastAPI.
 */
import assert from 'node:assert/strict'
import { spawn, execSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { extensionWorker, launchExtensionContext } from './support/browser.mjs'

const extRoot = resolve(import.meta.dirname, '../..')
const repoRoot = resolve(extRoot, '..')
const serverRoot = resolve(repoRoot, 'patmail-telemetry-server')
const distDir = resolve(extRoot, 'dist')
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

async function waitForReady(baseUrl, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/readyz`)
      if (r.ok) return
    } catch {
      /* server starting */
    }
    await new Promise(r => setTimeout(r, 250))
  }
  throw new Error(`Telemetry server did not become ready at ${baseUrl}`)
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
  if (!resp.ok) {
    throw new Error(`${method} ${path} failed (${resp.status}): ${text}`)
  }
  return text ? JSON.parse(text) : {}
}

function readIndexedDbEvents(worker) {
  return worker.evaluate(() => {
    return new Promise((resolvePromise, rejectPromise) => {
      const req = indexedDB.open('patmail-telemetry')
      req.onerror = () => rejectPromise(req.error)
      req.onsuccess = () => {
        const db = req.result
        if (!db.objectStoreNames.contains('events')) {
          db.close()
          resolvePromise([])
          return
        }
        const tx = db.transaction('events', 'readonly')
        const store = tx.objectStore('events')
        const getAll = store.getAll()
        getAll.onsuccess = () => {
          db.close()
          resolvePromise(getAll.result || [])
        }
        getAll.onerror = () => {
          db.close()
          rejectPromise(getAll.error)
        }
      }
    })
  })
}

const workDir = mkdtempSync(resolve(tmpdir(), 'patmail-obs-e2e-'))
const userDataDir = resolve(workDir, 'chrome-profile')
const dbPath = resolve(workDir, 'telemetry.sqlite3')
const port = await getFreePort()
const baseUrl = `http://127.0.0.1:${port}`
const basePgUrl = process.env.TELEMETRY_DATABASE_URL || ''
const isPg = basePgUrl.startsWith('postgres')
const schemaName = isPg ? `p103_fs_${Date.now()}_${Math.floor(Math.random() * 10000)}` : ''
const dbUrl = isPg
  ? `${basePgUrl}${basePgUrl.includes('?') ? '&' : '?'}options=-csearch_path%3D${schemaName}`
  : `sqlite:///${dbPath.replace(/\\/g, '/')}`
const backend = isPg ? 'postgresql' : 'sqlite'
const pythonCmd = process.env.PYTHON_CMD || 'python'

if (isPg) {
  execSync(
    `${pythonCmd} -c "import psycopg2; c=psycopg2.connect('${basePgUrl}'); c.autocommit=True; cur=c.cursor(); cur.execute('CREATE SCHEMA ${schemaName}'); c.close()"`,
    { stdio: 'pipe' },
  )
}

console.log(`[obs-e2e] starting real FastAPI (${backend}) at ${baseUrl}`)
const serverProc = spawn(
  pythonCmd,
  ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(port)],
  {
    cwd: serverRoot,
    env: {
      ...process.env,
      TELEMETRY_ENV: 'development',
      TELEMETRY_DATABASE_URL: dbUrl,
      TELEMETRY_ORG_ID: 'org-e2e',
      TELEMETRY_ADMIN_KEY: 'e2e-admin-key-not-prod',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }
)

let serverStderr = ''
serverProc.stderr?.on('data', chunk => {
  serverStderr += chunk.toString()
})

const testResults = []
const recordResult = (testId, workflowId, layer, result, detail) => {
  testResults.push({
    testId,
    workflowId,
    scenarioId: testId,
    layer,
    gitSha,
    testFile: 'patmail-extension/tests/e2e/observability-fullstack.e2e.mjs',
    result,
    executionMode: 'transport-integration',
    backend,
    timestamp: new Date().toISOString(),
    detail,
  })
}

let context
try {
  await waitForReady(baseUrl)

  const boot = spawn(
    pythonCmd,
    ['-m', 'app.cli', 'bootstrap-admin', '--username', 'e2e-admin', '--org-id', 'org-e2e', '--password-stdin'],
    {
      cwd: serverRoot,
      env: { ...process.env, TELEMETRY_ENV: 'development', TELEMETRY_DATABASE_URL: dbUrl },
      stdio: ['pipe', 'pipe', 'pipe'],
    }
  )
  boot.stdin.write('E2eStrongPass123!\n')
  boot.stdin.end()
  await new Promise((res, rej) => {
    boot.on('exit', code => (code === 0 ? res() : rej(new Error(`bootstrap-admin exited ${code}`))))
  })

  const login = await apiJson(baseUrl, 'POST', '/api/v1/auth/login', {
    username: 'e2e-admin',
    password: 'E2eStrongPass123!',
  })
  const adminToken = login.token
  const enr = await apiJson(baseUrl, 'POST', '/api/v1/enrollment-tokens', { departmentId: 'dept-e2e' }, adminToken)

  context = await launchExtensionContext(distDir, { userDataDir })
  let worker = await extensionWorker(context)
  const extId = new URL(worker.url()).host
  const appUrl = `chrome-extension://${extId}/app.html`

  const page = await context.newPage()
  await page.goto(appUrl, { waitUntil: 'domcontentloaded' })
  await page.waitForTimeout(800)

  const cfgRes = await page.evaluate(
    ({ serverBaseUrl }) =>
      chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'configure', serverBaseUrl, enabled: true }),
    { serverBaseUrl: baseUrl }
  )
  assert.equal(cfgRes?.ok, true, `configure failed: ${JSON.stringify(cfgRes)}`)

  const enrollRes = await page.evaluate(
    ({ serverBaseUrl, enrollmentToken }) =>
      chrome.runtime.sendMessage({
        channel: 'patmail-telemetry',
        action: 'enroll',
        serverBaseUrl,
        enrollmentToken,
      }),
    { serverBaseUrl: baseUrl, enrollmentToken: enr.enrollmentToken }
  )
  assert.equal(enrollRes?.ok, true, `enroll failed: ${JSON.stringify(enrollRes)}`)

  // E2E-R02 + E2E-R13: emit full Hague run (5 verified, 3 skipped, 2 failed, partial_success) with synthetic sensitive string
  const runId = 'run_e2e_hague_r2'
  const traceId = 'trc_e2e_hague_r2'
  const syntheticSecret = 'secret-mail-body-token-99999'
  const eventsToEmit = [
    {
      eventType: 'workflow.started',
      eventClass: 'business',
      severity: 'info',
      source: 'extension',
      workflow: { workflowId: 'hague', categoryId: 'patent-application', runId, attemptId: 'att_1' },
      trace: { traceId },
      outcome: { status: 'started' },
    },
    ...Array.from({ length: 5 }, (_, i) => ({
      eventType: 'business.item.verified',
      eventClass: 'business',
      severity: 'info',
      source: 'extension',
      workflow: { workflowId: 'hague', categoryId: 'patent-application', runId, attemptId: 'att_1' },
      trace: { traceId },
      outcome: { status: 'success' },
      metrics: { itemCount: 1 },
      attributes: {
        metricId: 'hague_draft_save',
        businessUnit: 'hague_draft',
        measurementVersion: 1,
        operationId: `op_e2e_hague_verified_${i + 1}`,
      },
    })),
    {
      eventType: 'business.item.verified',
      eventClass: 'business',
      severity: 'info',
      source: 'extension',
      workflow: { workflowId: 'hague', categoryId: 'patent-application', runId: `${runId}_sensitive`, attemptId: 'att_1' },
      trace: { traceId: `${traceId}_sensitive` },
      outcome: { status: 'success' },
      metrics: { itemCount: 999 },
      attributes: { note: `customer@example.com ${syntheticSecret}` },
    },
    {
      eventType: 'business.item.verified',
      eventClass: 'business',
      severity: 'info',
      source: 'extension',
      workflow: { workflowId: 'hague', categoryId: 'patent-application', runId: `${runId}_unclassified`, attemptId: 'att_1' },
      trace: { traceId: `${traceId}_unclassified` },
      outcome: { status: 'success' },
      metrics: { itemCount: 999 },
    },
    ...Array.from({ length: 3 }, (_, i) => ({
      eventType: 'business.item.skipped',
      eventClass: 'business',
      severity: 'info',
      source: 'extension',
      workflow: { workflowId: 'hague', categoryId: 'patent-application', runId, attemptId: 'att_1' },
      trace: { traceId },
      outcome: { status: 'skipped' },
      metrics: { itemCount: 1 },
      attributes: {
        metricId: 'hague_draft_save',
        businessUnit: 'hague_draft',
        measurementVersion: 1,
        operationId: `op_e2e_hague_skipped_${i + 1}`,
      },
    })),
    ...Array.from({ length: 2 }, (_, i) => ({
      eventType: 'business.item.failed',
      eventClass: 'business',
      severity: 'warning',
      source: 'extension',
      workflow: { workflowId: 'hague', categoryId: 'patent-application', runId, attemptId: 'att_1' },
      trace: { traceId },
      outcome: { status: 'failed' },
      metrics: { itemCount: 1 },
      attributes: {
        metricId: 'hague_draft_save',
        businessUnit: 'hague_draft',
        measurementVersion: 1,
        operationId: `op_e2e_hague_failed_${i + 1}`,
      },
    })),
    {
      eventType: 'workflow.partially_completed',
      eventClass: 'business',
      severity: 'info',
      source: 'extension',
      workflow: { workflowId: 'hague', categoryId: 'patent-application', runId, attemptId: 'att_1' },
      trace: { traceId },
      outcome: { status: 'partial_success', durationMs: 1200 },
    },
  ]

  for (const ev of eventsToEmit) {
    const emitRes = await page.evaluate(
      payload => chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'emit', event: payload }),
      ev
    )
    assert.equal(emitRes?.ok, true)
  }
  await page.waitForTimeout(500)

  // R308: Strict non-empty IndexedDB assertions BEFORE redaction check
  const idbEventsBefore = await readIndexedDbEvents(worker)
  assert.ok(Array.isArray(idbEventsBefore) && idbEventsBefore.length >= 5, `expected >=5 IndexedDB events, got ${idbEventsBefore.length}`)
  const matchedRun = idbEventsBefore.filter(r => r?.event?.workflow?.runId === runId && r?.event?.workflow?.workflowId === 'hague')
  assert.ok(matchedRun.length >= 5, `expected >=5 persisted events for ${runId}, got ${matchedRun.length}`)
  const idbJson = JSON.stringify(idbEventsBefore)
  assert.ok(!idbJson.includes(syntheticSecret), 'sensitive value leaked into IndexedDB!')
  recordResult('E2E-R13', 'hague', 'browser-e2e', 'passed', '5 real events persisted in IndexedDB and sensitive fixture redacted')

  // R308: Strict sync receipt assertions
  const syncRes = await page.evaluate(() =>
    chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'sync' })
  )
  assert.equal(syncRes?.ok, true, `sync failed: ${JSON.stringify(syncRes)}`)
  assert.equal(syncRes?.status, 'synced', `expected synced status, got ${JSON.stringify(syncRes)}`)
  assert.ok((syncRes?.uploadedBatches ?? 0) >= 1, 'expected at least 1 uploaded batch')
  assert.ok((syncRes?.acceptedCount ?? 0) >= 5, `expected >=5 accepted events, got ${JSON.stringify(syncRes)}`)

  // R308 + R601: Strict server analytics assertions (unclassified 999 event MUST NOT pollute official metrics)
  const overview = await apiJson(baseUrl, 'GET', '/api/v1/metrics/overview', undefined, adminToken)
  assert.equal(overview.organizationId, 'org-e2e')
  assert.ok(overview.totalRuns >= 1, `expected totalRuns >= 1, got ${overview.totalRuns}`)
  assert.ok(overview.workflowPartialCount >= 1, `expected workflowPartialCount >= 1, got ${overview.workflowPartialCount}`)
  const hagueUnit = (overview.volumeByUnit || []).find(u => u.workflowId === 'hague' && u.businessUnit === 'hague_draft')
  assert.ok(hagueUnit, `expected hague_draft in volumeByUnit, got ${JSON.stringify(overview.volumeByUnit)}`)
  assert.equal(hagueUnit.verified, 5, `expected exact hague_draft.verified=5 (unclassified 999 isolated), got ${JSON.stringify(hagueUnit)}`)
  assert.equal(hagueUnit.skipped, 3, `expected exact hague_draft.skipped=3, got ${JSON.stringify(hagueUnit)}`)
  assert.equal(hagueUnit.failed, 2, `expected exact hague_draft.failed=2, got ${JSON.stringify(hagueUnit)}`)
  assert.ok(
    (overview.unclassifiedEventCount ?? 0) >= 1,
    `expected unclassifiedEventCount >= 1 for legacy_unclassified sensitive fixture, got overview=${JSON.stringify({
      unclassifiedEventCount: overview.unclassifiedEventCount,
      incompleteContractEventCount: overview.incompleteContractEventCount,
      unavailableContractEventCount: overview.unavailableContractEventCount,
      syncRes,
    })}`,
  )
  const wfMetrics = await apiJson(baseUrl, 'GET', '/api/v1/metrics/workflows', undefined, adminToken)
  const hagueRow = (wfMetrics.items || []).find(w => w.workflowId === 'hague')
  assert.ok(hagueRow, 'expected hague row in /api/v1/metrics/workflows')
  assert.ok(hagueRow.verifiedItems >= 5 && hagueRow.failedItems >= 2)
  recordResult('E2E-R02', 'hague', 'browser-e2e', 'passed', 'Real Chromium -> IndexedDB -> HTTP -> FastAPI analytics matched (5 verified, 3 skipped, 2 failed, partial_success; 999 unclassified isolated)')

  // E2E-R03: Disable locally, close browser, reopen SAME persistent profile, verify disabled persists
  await page.evaluate(
    ({ serverBaseUrl }) =>
      chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'configure', serverBaseUrl, enabled: false }),
    { serverBaseUrl: baseUrl }
  )
  await context.close()
  context = null

  context = await launchExtensionContext(distDir, { userDataDir })
  worker = await extensionWorker(context)
  const page2 = await context.newPage()
  await page2.goto(appUrl, { waitUntil: 'domcontentloaded' })
  await page2.waitForTimeout(400)
  const storedAfterRestart = await page2.evaluate(async () => {
    const data = await chrome.storage.local.get('patmail_telemetry_config_v1')
    return data.patmail_telemetry_config_v1
  })
  assert.equal(storedAfterRestart?.enabled, false, 'local disabled flag MUST persist across Chromium restart')
  const syncAfterRestart = await page2.evaluate(() =>
    chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'sync' })
  )
  assert.equal(syncAfterRestart?.status, 'skipped_local_disabled', `expected skipped_local_disabled, got ${JSON.stringify(syncAfterRestart)}`)
  recordResult('E2E-R03', 'hague', 'browser-e2e', 'passed', 'Local disable persisted across real Chromium restart; manual sync skipped')

  // E2E-R04: Publish global collection.enabled=false via real admin API
  const draft = await apiJson(
    baseUrl,
    'POST',
    '/api/v1/policies/draft',
    {
      policyId: 'enterprise-default',
      scopeType: 'organization',
      scopeTarget: '*',
      collection: { enabled: false, workflowLifecycle: true, stepLifecycle: true, businessOutcomes: true, errors: true, wal: true, performance: { enabled: true, sampleRate: 0.25, slowThresholdMs: 3000 } },
      sync: { enabled: true, timezone: 'Asia/Shanghai', windowStart: '12:00', windowEnd: '14:00', jitterMinutes: 90, maxBatchEvents: 250, maxBatchBytes: 262144, compression: 'gzip', catchUpMissedWindow: true },
      retention: { acknowledgedDays: 7, diagnosticDays: 7 },
    },
    adminToken
  )
  await apiJson(baseUrl, 'POST', '/api/v1/policies/enterprise-default/publish', { revision: draft.revision }, adminToken)
  const rollout = await apiJson(baseUrl, 'GET', '/api/v1/policies/rollout', undefined, adminToken)
  assert.ok(Array.isArray(rollout.items) && rollout.items.length >= 1, 'enrolled installation must appear in rollout')
  assert.equal(rollout.items[0].target_revision, draft.revision)
  recordResult('E2E-R04', 'hague', 'browser-e2e', 'passed', `Published global disable v${draft.revision} visible on rollout`)

  const outDir = resolve(repoRoot, 'artifacts/observability')
  mkdirSync(outDir, { recursive: true })
  const outPath = resolve(outDir, 'observability-test-results.json')
  let merged = []
  if (existsSync(outPath)) {
    try {
      const parsed = JSON.parse(readFileSync(outPath, 'utf8'))
      if (parsed?.gitSha === gitSha && Array.isArray(parsed.results)) {
        const newIds = new Set(testResults.map(r => `${r.workflowId}:${r.layer}:${r.testId}`))
        merged = parsed.results.filter(r => !newIds.has(`${r.workflowId}:${r.layer}:${r.testId}`))
      }
    } catch {
      merged = []
    }
  }
  writeFileSync(
    outPath,
    JSON.stringify(
      {
        schemaVersion: 3,
        gitSha,
        workflowRunId: process.env.GITHUB_RUN_ID || '',
        runAttempt: Number(process.env.GITHUB_RUN_ATTEMPT || 1),
        jobName: 'chromium-observability-e2e',
        backend,
        generatedAt: new Date().toISOString(),
        results: [...merged, ...testResults],
      },
      null,
      2,
    ) + '\n',
    'utf8',
  )
  console.log(`[obs-e2e] PASS (${testResults.length} transport-integration scenarios, backend=${backend}, sha=${gitSha.slice(0, 8)})`)
} catch (err) {
  console.error('[obs-e2e] FAILED:', err)
  if (serverStderr) console.error('[obs-e2e] server stderr:\n', serverStderr.slice(-2000))
  process.exitCode = 1
} finally {
  if (context) {
    await context.close().catch(() => undefined)
  }
  serverProc.kill('SIGTERM')
  await new Promise(r => setTimeout(r, 300))
  if (!serverProc.killed) serverProc.kill('SIGKILL')
  if (isPg) {
    try {
      execSync(
        `${pythonCmd} -c "import psycopg2; c=psycopg2.connect('${basePgUrl}'); c.autocommit=True; cur=c.cursor(); cur.execute('DROP SCHEMA IF EXISTS ${schemaName} CASCADE'); c.close()"`,
        { stdio: 'pipe' },
      )
    } catch {
      /* ignore cleanup error */
    }
  }
  rmSync(workDir, { recursive: true, force: true })
}

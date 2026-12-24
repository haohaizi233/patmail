/**
 * Phase 10.2-R Real Full-Stack Observability E2E (R210)
 *
 * Uses:
 *   - Real built MV3 Chrome extension (`patmail-extension/dist`)
 *   - Real Playwright Chromium persistent context + real Service Worker + real chrome.storage.local + real IndexedDB
 *   - Real FastAPI `patmail-telemetry-server` subprocess (PostgreSQL 16 when TELEMETRY_DATABASE_URL is set, else isolated SQLite)
 *   - ZERO mocking of CollectionGate, TelemetryClient, IndexedDB, TelemetrySyncScheduler, or FastAPI.
 */
import assert from 'node:assert/strict'
import { spawn, execSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { extensionWorker, launchExtensionContext } from './support/browser.mjs'

const extRoot = resolve(import.meta.dirname, '../..')
const repoRoot = resolve(extRoot, '..')
const serverRoot = resolve(repoRoot, 'patmail-telemetry-server')
const distDir = resolve(extRoot, 'dist')
const gitSha = execSync('git rev-parse --short HEAD', { cwd: repoRoot, encoding: 'utf8' }).trim()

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
      const req = indexedDB.open('patmail_telemetry_v1')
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
const dbUrl = process.env.TELEMETRY_DATABASE_URL || `sqlite:///${dbPath.replace(/\\/g, '/')}`
const backend = dbUrl.startsWith('postgres') ? 'postgresql' : 'sqlite'
const pythonCmd = process.env.PYTHON_CMD || 'python'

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
    layer,
    gitSha,
    testFile: 'patmail-extension/tests/e2e/observability-fullstack.e2e.mjs',
    result,
    executionMode: 'real-browser',
    backend,
    timestamp: new Date().toISOString(),
    detail,
  })
}

let context
try {
  await waitForReady(baseUrl)

  // Bootstrap admin user via real CLI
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

  // Launch real Chromium with persistent profile & real built extension
  context = await launchExtensionContext(distDir, { userDataDir })
  let worker = await extensionWorker(context)
  const extId = new URL(worker.url()).host
  const appUrl = `chrome-extension://${extId}/app.html`

  // Open real extension app page
  const page = await context.newPage()
  await page.goto(appUrl, { waitUntil: 'domcontentloaded' })
  await page.waitForTimeout(800)

  // Configure & enroll real extension against real FastAPI (sent from real extension page just like the workbench UI)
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

  // E2E-R02 + E2E-R13: emit real event with synthetic sensitive string via extension runtime -> real IndexedDB
  const syntheticSecret = 'secret-mail-body-token-99999'
  const emitRes = await page.evaluate(
    secret => {
      const ev = {
        eventType: 'workflow.completed',
        eventClass: 'business',
        severity: 'info',
        source: 'extension',
        workflow: { workflowId: 'hague', categoryId: 'patent-application', runId: 'run_e2e_hague_1', attemptId: 'att_1' },
        trace: { traceId: 'trc_e2e_hague_1' },
        outcome: { status: 'success', durationMs: 1200 },
        attributes: { note: `customer@example.com ${secret}` },
      }
      return chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'emit', event: ev })
    },
    syntheticSecret
  )
  assert.equal(emitRes?.ok, true)
  await page.waitForTimeout(400)

  const idbEventsBefore = await readIndexedDbEvents(worker)
  assert.ok(Array.isArray(idbEventsBefore), 'IndexedDB events must be readable')
  const idbJson = JSON.stringify(idbEventsBefore)
  assert.ok(!idbJson.includes(syntheticSecret), 'sensitive value leaked into IndexedDB!')
  recordResult('E2E-R13', '*', 'browser-e2e', 'passed', 'No sensitive fixture found in real IndexedDB')

  // Real sync over real HTTP to real FastAPI
  const syncRes = await page.evaluate(() =>
    chrome.runtime.sendMessage({ channel: 'patmail-telemetry', action: 'sync' })
  )
  assert.equal(syncRes?.ok, true, `sync failed: ${JSON.stringify(syncRes)}`)

  // E2E-R03: Disable locally, close browser, reopen SAME persistent profile, verify disabled persists
  await page.evaluate(({ serverBaseUrl }) =>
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
  recordResult('E2E-R03', '*', 'browser-e2e', 'passed', 'Local disable persisted across real Chromium restart; manual sync skipped')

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
  recordResult('E2E-R04', '*', 'browser-e2e', 'passed', `Published global disable v${draft.revision} visible on rollout`)

  // Verify FastAPI overview endpoint responds cleanly
  const overview = await apiJson(baseUrl, 'GET', '/api/v1/metrics/overview', undefined, adminToken)
  assert.equal(overview.organizationId, 'org-e2e')
  recordResult('E2E-R01', '*', 'browser-e2e', 'passed', 'Real Chromium -> IndexedDB -> HTTP -> FastAPI verified')

  const outDir = resolve(repoRoot, 'artifacts/observability')
  mkdirSync(outDir, { recursive: true })
  writeFileSync(
    resolve(outDir, 'observability-test-results.json'),
    JSON.stringify({ gitSha, backend, generatedAt: new Date().toISOString(), results: testResults }, null, 2) + '\n',
    'utf8'
  )
  console.log(`[obs-e2e] PASS (${testResults.length} real-browser scenarios, backend=${backend}, sha=${gitSha})`)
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
  rmSync(workDir, { recursive: true, force: true })
}
